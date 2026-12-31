import { alreadySent, buildDispatchPrompt, gateDispatch, mapRunResult } from "@shared/dispatch.js";
import type { DispatchState, NormalizedAgent } from "@shared/dto/connection.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { DispatchRow } from "../store/tasks.js";
import { httpError } from "../errors.js";
import { readRedactor, type ReadRedactor } from "../read-redact.js";
import { isUnknownDelivery } from "./ports/paseo-helpers.js";
import type { DispatchPaseoPort } from "./ports/paseo.js";
import { assertTaskNotClosed, isTaskClosed } from "./task-closure.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";

const REJECTED: ReadonlySet<DispatchState> = new Set([
  "rejected_busy",
  "rejected_permission",
  "rejected_closed",
  "rejected_unsafe",
  "send_failed",
]);

const locks = new Set<string>();
const activeFollows = new Set<string>();

export async function dispatchTask(input: {
  store: FolioStore;
  bridge: DispatchPaseoPort;
  taskId: string;
  connectionId: string;
  agentId: string;
  idempotencyKey: string;
  allowInterrupt: boolean;
  apiBase: string;
  actorName: string;
  waitTimeoutMs: number;
}): Promise<DispatchRow> {
  const key = input.idempotencyKey.trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) {
    throw httpError(400, "bad_key", "dispatch.idempotency_key");
  }
  if (locks.has(key)) {
    const current = input.store.tasks.getDispatchByKey(key);
    if (current) return current;
    throw httpError(409, "in_progress", "dispatch.in_progress");
  }
  locks.add(key);
  try {
    return await runDispatch({ ...input, idempotencyKey: key });
  } finally {
    locks.delete(key);
  }
}

async function runDispatch(input: {
  store: FolioStore;
  bridge: DispatchPaseoPort;
  taskId: string;
  connectionId: string;
  agentId: string;
  idempotencyKey: string;
  allowInterrupt: boolean;
  apiBase: string;
  actorName: string;
  waitTimeoutMs: number;
}): Promise<DispatchRow> {
  const task = input.store.tasks.getTask(input.taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  assertTaskNotClosed(task);
  if (task.status === "done") throw httpError(409, "already_done", "dispatch.already_accepted");
  if (input.store.workflow.taskHasStages(task.id)) {
    throw httpError(409, "workflow_managed", "task.workflow_dispatch");
  }
  const association = input.store.tasks.getAssociation(task.id, input.connectionId, input.agentId);
  if (!association) {
    throw httpError(400, "not_associated", "dispatch.not_associated");
  }

  const existing = input.store.tasks.getDispatchByKey(input.idempotencyKey);
  if (existing && alreadySent(existing.state)) return existing;
  if (existing && existing.state === "reserved") return existing;
  if (!input.bridge.isLive(input.connectionId)) {
    throw httpError(409, "not_live", "dispatch.not_live");
  }

  const agent = await input.bridge.inspect(input.connectionId, input.agentId);
  const afterInspect = input.store.tasks.getTask(task.id);
  if (!afterInspect) throw httpError(404, "not_found", "task.not_found");
  assertTaskNotClosed(afterInspect);
  if (afterInspect.status === "done") throw httpError(409, "already_done", "dispatch.already_accepted");
  if (input.store.workflow.taskHasStages(afterInspect.id)) {
    throw httpError(409, "workflow_managed", "task.workflow_dispatch");
  }
  if (!agent) throw httpError(404, "agent_missing", "dispatch.agent_missing");

  const gate = gateDispatch(agent, input.allowInterrupt);
  const now = new Date().toISOString();
  if (!gate.ok) {
    return rememberRejection(input, association.agent_title, gate.state, gate.message, now, existing);
  }

  const inflight = input.store.tasks.findInflight(task.id, input.agentId);
  if (inflight && inflight.idempotency_key !== input.idempotencyKey) {
    throw httpError(409, "inflight", "dispatch.inflight");
  }

  const projectName = task.project_name ?? input.store.tasks.getProject(task.project_id)?.name ?? "Unnamed project";
  const prompt = buildDispatchPrompt({
    taskId: task.id,
    title: task.title,
    projectName,
    description: task.description,
    nextAction: task.next_action,
    acceptanceCriteria: task.acceptance_criteria,
    apiBase: input.apiBase,
  });

  let row = existing;
  if (!row) {
    row = {
      id: newId("dsp"),
      task_id: task.id,
      connection_id: input.connectionId,
      agent_id: input.agentId,
      agent_title: agent.title || association.agent_title,
      idempotency_key: input.idempotencyKey,
      message_id: input.idempotencyKey,
      prompt,
      state: "reserved",
      paseo_status: null,
      last_message: null,
      error: null,
      allow_interrupt: input.allowInterrupt ? 1 : 0,
      created_at: now,
      updated_at: now,
    };
    try {
      input.store.tasks.insertDispatch(row);
    } catch (error) {
      if (!String(error).includes("UNIQUE")) throw error;
      const winner = input.store.tasks.getDispatchByKey(input.idempotencyKey);
      if (winner) return winner;
      throw error;
    }
  } else if (!REJECTED.has(row.state)) {
    return row;
  } else {
    const existingId = row.id;
    input.store.transaction(() => {
      input.store.tasks.updateDispatch(existingId, {
        state: "reserved",
        error: null,
        allow_interrupt: input.allowInterrupt ? 1 : 0,
        updated_at: now,
      });
      reconcileInboxNotificationTasks(input.store, [task.id], { now });
    });
    row = input.store.tasks.getDispatch(existingId) ?? row;
  }

  try {
    await input.bridge.send(input.connectionId, input.agentId, prompt, {
      messageId: row.message_id,
      activeTurnBehavior: gate.behavior,
    });
  } catch (error) {
    const closed = input.store.tasks.getTask(task.id);
    if (closed) assertTaskNotClosed(closed);
    const unknown = isUnknownDelivery(error);
    const message = error instanceof Error ? error.message : "发送失败";
    const safeMessage = clip(message, readRedactor(input.store));
    const failedAt = new Date().toISOString();
    const failed = input.store.transaction(() => {
      input.store.tasks.updateDispatch(row.id, {
        state: unknown ? "unknown" : "send_failed",
        error: safeMessage,
        updated_at: failedAt,
      });
      addActivity(input.store, task.id, unknown
        ? "发送结果未知。没有自动重试，以免同一条提示送出两次。"
        : `提示没有被守护进程接受：${safeMessage}`);
      reconcileInboxNotificationTasks(input.store, [task.id], { now: failedAt });
      return input.store.tasks.getDispatch(row.id);
    });
    if (!failed) throw error;
    if (unknown) return failed;
    throw httpError(502, "send_failed", "dispatch.send_failed", { detail: safeMessage });
  }

  const acceptedAt = new Date().toISOString();
  const running = input.store.transaction(() => {
    const fresh = input.store.tasks.getTask(task.id);
    if (fresh) assertTaskNotClosed(fresh);
    input.store.tasks.updateDispatch(row.id, { state: "running", error: null, updated_at: acceptedAt });
    if (fresh && fresh.status !== "done" && fresh.workflow_state !== "completed" && !input.store.workflow.taskHasStages(fresh.id)) {
      input.store.tasks.updateTask(fresh.id, { status: "in_progress", updated_at: acceptedAt });
    }
    addActivity(input.store, task.id, `已把提示派发给「${row.agent_title}」。这是一次发送，不是验收。`);
    reconcileInboxNotificationTasks(input.store, [task.id], { now: acceptedAt });
    return input.store.tasks.getDispatch(row.id);
  });
  if (!running) throw httpError(500, "internal", "dispatch.record_missing");
  input.bridge.track(followTurnOnce(input, running.id, agent));
  return running;
}

function rememberRejection(
  input: {
    store: FolioStore;
    taskId: string;
    connectionId: string;
    agentId: string;
    idempotencyKey: string;
    allowInterrupt: boolean;
  },
  agentTitle: string,
  state: DispatchState,
  message: string,
  now: string,
  existing: DispatchRow | null,
): DispatchRow {
  return input.store.transaction(() => {
    if (existing) {
      input.store.tasks.updateDispatch(existing.id, { state, error: message, updated_at: now, allow_interrupt: input.allowInterrupt ? 1 : 0 });
      addActivity(input.store, input.taskId, message);
      reconcileInboxNotificationTasks(input.store, [input.taskId], { now });
      return input.store.tasks.getDispatch(existing.id) ?? existing;
    }
    const row: DispatchRow = {
      id: newId("dsp"),
      task_id: input.taskId,
      connection_id: input.connectionId,
      agent_id: input.agentId,
      agent_title: agentTitle,
      idempotency_key: input.idempotencyKey,
      message_id: input.idempotencyKey,
      prompt: "",
      state,
      paseo_status: null,
      last_message: null,
      error: message,
      allow_interrupt: input.allowInterrupt ? 1 : 0,
      created_at: now,
      updated_at: now,
    };
    input.store.tasks.insertDispatch(row);
    addActivity(input.store, input.taskId, message);
    reconcileInboxNotificationTasks(input.store, [input.taskId], { now });
    return row;
  });
}

async function followTurnOnce(
  input: {
    store: FolioStore;
    bridge: DispatchPaseoPort;
    connectionId: string;
    agentId: string;
    waitTimeoutMs: number;
  },
  dispatchId: string,
  agent: NormalizedAgent,
): Promise<void> {
  if (activeFollows.has(dispatchId)) return;
  activeFollows.add(dispatchId);
  try {
    await followTurn(input, dispatchId, agent);
  } finally {
    activeFollows.delete(dispatchId);
  }
}

/**
 * Observation-driven recovery for an unstaged dispatch previously parked in `permission`.
 * Only advances when live observation proves no pending permissions remain and the agent
 * is still active (`running` or `initializing`).
 */
export function reconcileDispatchAfterPermission(input: {
  store: FolioStore;
  bridge: DispatchPaseoPort;
  taskId: string;
  dispatchId: string;
  connectionId: string;
  agentId: string;
  observedAgent: NormalizedAgent | null;
  waitTimeoutMs: number;
}): boolean {
  const agent = input.observedAgent;
  if (!agent) return false;
  if (agent.pendingPermissions.length > 0) return false;
  if (agent.status !== "running" && agent.status !== "initializing") return false;
  const now = new Date().toISOString();
  const advanced = input.store.transaction(() => {
    const row = input.store.tasks.getDispatch(input.dispatchId);
    if (!row || row.task_id !== input.taskId || row.connection_id !== input.connectionId || row.agent_id !== input.agentId) {
      return false;
    }
    const ok = input.store.tasks.resumeLatestPermissionDispatchCas(input.taskId, input.dispatchId, now);
    if (!ok) return false;
    const task = input.store.tasks.getTask(input.taskId);
    if (
      task
      && !isTaskClosed(task)
      && task.status === "blocked"
      && !input.store.workflow.taskHasStages(task.id)
      && !input.store.collaboration.humanBlockMarked(task.id)
    ) {
      input.store.tasks.updateTask(task.id, { status: "in_progress", updated_at: now });
    }
    reconcileInboxNotificationTasks(input.store, [input.taskId], { now });
    return true;
  });
  if (!advanced) return false;
  input.bridge.track(followTurnOnce({
    store: input.store,
    bridge: input.bridge,
    connectionId: input.connectionId,
    agentId: input.agentId,
    waitTimeoutMs: input.waitTimeoutMs,
  }, input.dispatchId, agent));
  return true;
}

async function followTurn(
  input: {
    store: FolioStore;
    bridge: DispatchPaseoPort;
    connectionId: string;
    agentId: string;
    waitTimeoutMs: number;
  },
  dispatchId: string,
  _agent: NormalizedAgent,
): Promise<void> {
  const row = input.store.tasks.getDispatch(dispatchId);
  if (!row || row.state !== "running") return;
  try {
    const result = await input.bridge.wait(input.connectionId, input.agentId, input.waitTimeoutMs);
    applyResult(input.store, row.id, result);
  } catch (error) {
    const task = input.store.tasks.getTask(row.task_id);
    if (!task || isTaskClosed(task)) return;
    if (isUnknownDelivery(error) && input.bridge.isLive(input.connectionId)) {
      try {
        const result = await input.bridge.wait(input.connectionId, input.agentId, input.waitTimeoutMs);
        applyResult(input.store, row.id, result);
        return;
      } catch (retryError) {
        markUnknown(input.store, row, retryError);
        return;
      }
    }
    markUnknown(input.store, row, error);
  }
}

function applyResult(
  store: FolioStore,
  dispatchId: string,
  result: { status: "idle" | "error" | "permission" | "timeout"; error: string | null; lastMessage: string | null },
): void {
  store.transaction(() => {
    const row = store.tasks.getDispatch(dispatchId);
    if (!row || (alreadySent(row.state) && row.state !== "running")) return;
    const task = store.tasks.getTask(row.task_id);
    if (!task || isTaskClosed(task)) return;
    const redactor = result.error !== null || Boolean(result.lastMessage) ? readRedactor(store) : null;
    const error = redactor && result.error !== null ? redactor.text(result.error) : result.error;
    // Keep the unbounded activity row raw; its presenter applies read redaction.
    const mapped = mapRunResult(result);
    const now = new Date().toISOString();
    store.tasks.updateDispatch(row.id, {
      state: mapped.dispatchState,
      paseo_status: result.status,
      last_message: result.lastMessage && redactor ? redactor.text(result.lastMessage).slice(0, 100_000) : null,
      error,
      updated_at: now,
    });
    if (store.workflow.taskHasStages(task.id)) {
      addActivity(store, task.id, "旧派发结果已记入历史；任务已由流程接管，任务状态未更改。", false);
      reconcileInboxNotificationTasks(store, [task.id], { now });
      return;
    }
    if (task.status === "done") {
      addActivity(store, task.id, "回合结果晚到。任务已由人验收，状态没有被改回去。");
      reconcileInboxNotificationTasks(store, [task.id], { now });
      return;
    }
    if (mapped.dispatchState === "permission" && task.status === "blocked") {
      store.collaboration.noteHumanBlock(task.id, now);
    }
    if (mapped.taskStatus) {
      store.tasks.updateTask(task.id, { status: mapped.taskStatus, updated_at: now });
    }
    addActivity(store, task.id, mapped.activity);
    reconcileInboxNotificationTasks(store, [task.id], { now });
  });
}

function markUnknown(store: FolioStore, row: DispatchRow, error: unknown): void {
  store.transaction(() => {
    const task = store.tasks.getTask(row.task_id);
    if (!task || isTaskClosed(task)) return;
    const message = error instanceof Error ? error.message : "连接中断，回合结果未知";
    const now = new Date().toISOString();
    const redactor = readRedactor(store);
    store.tasks.updateDispatch(row.id, { state: "unknown", error: clip(message, redactor), updated_at: now });
    addActivity(store, row.task_id, "连接中断，未能确认回合结果。这不是超时取消，也不是完成，没有自动重发。");
    reconcileInboxNotificationTasks(store, [row.task_id], { now });
  });
}

function addActivity(store: FolioStore, taskId: string, body: string, touchTask = true): void {
  const now = new Date().toISOString();
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: "system",
    actor_name: "Folio",
    kind: "dispatch",
    body,
    created_at: now,
  });
  if (touchTask) store.tasks.updateTask(taskId, { updated_at: now });
}

function clip(value: string, redactor: ReadRedactor): string {
  return redactor.text(value).replace(/\s+/g, " ").slice(0, 500);
}

export function reconcileUnfinishedDispatches(store: FolioStore): void {
  const rows = store.tasks.listDispatchesByStates(["reserved", "running"]);
  const now = new Date().toISOString();
  for (const row of rows) {
    store.transaction(() => {
      const task = store.tasks.getTask(row.task_id);
      if (!task || isTaskClosed(task)) return;
      store.tasks.updateDispatch(row.id, {
        state: "unknown",
        error: "应用重启时这次派发还没有确认结果。没有自动重发。",
        updated_at: now,
      });
      addActivity(store, row.task_id, "应用重启时派发结果未知。没有把它当成完成或取消，也没有重发提示。");
      reconcileInboxNotificationTasks(store, [row.task_id], { now });
    });
  }
}
