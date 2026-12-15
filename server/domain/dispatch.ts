import { alreadySent, buildDispatchPrompt, gateDispatch, mapRunResult } from "@shared/dispatch.js";
import type { DispatchState, NormalizedAgent } from "@shared/types.js";
import { newId } from "../crypto.js";
import type { DeskStore } from "../store/index.js";
import type { DispatchRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";
import { isUnknownDelivery } from "./ports/paseo-helpers.js";
import type { DispatchPaseoPort } from "./ports/paseo.js";
import { assertTaskNotClosed, isTaskClosed } from "./task-closure.js";

const REJECTED: ReadonlySet<DispatchState> = new Set([
  "rejected_busy",
  "rejected_permission",
  "rejected_closed",
  "rejected_unsafe",
  "send_failed",
]);

const locks = new Set<string>();

export async function dispatchTask(input: {
  store: DeskStore;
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
    throw new HttpError(400, "bad_key", "缺少稳定的幂等键。重复点击必须带同一个键，才不会多发一次。");
  }
  if (locks.has(key)) {
    const current = input.store.tasks.getDispatchByKey(key);
    if (current) return current;
    throw new HttpError(409, "in_progress", "同一次派发还在处理，没有再次发送。");
  }
  locks.add(key);
  try {
    return await runDispatch({ ...input, idempotencyKey: key });
  } finally {
    locks.delete(key);
  }
}

async function runDispatch(input: {
  store: DeskStore;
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
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  assertTaskNotClosed(task);
  if (task.status === "done") throw new HttpError(409, "already_done", "任务已验收，不能再派发。");
  if (input.store.workflow.taskHasStages(task.id)) {
    throw new HttpError(409, "workflow_managed", "流程任务由工作流引擎自动派发，不支持手工旧派发。");
  }
  const association = input.store.tasks.getAssociation(task.id, input.connectionId, input.agentId);
  if (!association) {
    throw new HttpError(400, "not_associated", "请先把这个 Paseo 会话关联到任务，再单独派发。关联本身不会发送提示。");
  }

  const existing = input.store.tasks.getDispatchByKey(input.idempotencyKey);
  if (existing && alreadySent(existing.state)) return existing;
  if (existing && existing.state === "reserved") return existing;
  if (!input.bridge.isLive(input.connectionId)) {
    throw new HttpError(409, "not_live", "这条连接不是实时的。请先测试并开始观察，Folio 不会凭空填写代理状态，也不会发送。");
  }

  const agent = await input.bridge.inspect(input.connectionId, input.agentId);
  const afterInspect = input.store.tasks.getTask(task.id);
  if (!afterInspect) throw new HttpError(404, "not_found", "任务不存在。");
  assertTaskNotClosed(afterInspect);
  if (afterInspect.status === "done") throw new HttpError(409, "already_done", "任务已验收，不能再派发。");
  if (input.store.workflow.taskHasStages(afterInspect.id)) {
    throw new HttpError(409, "workflow_managed", "流程任务由工作流引擎自动派发，不支持手工旧派发。");
  }
  if (!agent) throw new HttpError(404, "agent_missing", "实时目录里没有这个会话。没有发送。");

  const gate = gateDispatch(agent, input.allowInterrupt);
  const now = new Date().toISOString();
  if (!gate.ok) {
    return rememberRejection(input, association.agent_title, gate.state, gate.message, now, existing);
  }

  const inflight = input.store.tasks.findInflight(task.id, input.agentId);
  if (inflight && inflight.idempotency_key !== input.idempotencyKey) {
    throw new HttpError(409, "inflight", "这条任务对这个会话已有尚未结束的派发，没有再次发送。");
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
    input.store.tasks.updateDispatch(row.id, {
      state: "reserved",
      error: null,
      allow_interrupt: input.allowInterrupt ? 1 : 0,
      updated_at: now,
    });
    row = input.store.tasks.getDispatch(row.id) ?? row;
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
    input.store.tasks.updateDispatch(row.id, {
      state: unknown ? "unknown" : "send_failed",
      error: clip(message),
      updated_at: new Date().toISOString(),
    });
    addActivity(input.store, task.id, unknown
      ? "发送结果未知。没有自动重试，以免同一条提示送出两次。"
      : `提示没有被守护进程接受：${clip(message)}`);
    const failed = input.store.tasks.getDispatch(row.id);
    if (!failed) throw error;
    if (unknown) return failed;
    throw new HttpError(502, "send_failed", "守护进程没有接受这次提示。", clip(message));
  }

  const acceptedAt = new Date().toISOString();
  const fresh = input.store.tasks.getTask(task.id);
  if (fresh) assertTaskNotClosed(fresh);
  input.store.tasks.updateDispatch(row.id, { state: "running", error: null, updated_at: acceptedAt });
  if (fresh && fresh.status !== "done" && fresh.workflow_state !== "completed" && !input.store.workflow.taskHasStages(fresh.id)) {
    input.store.tasks.updateTask(fresh.id, { status: "in_progress", updated_at: acceptedAt });
  }
  addActivity(input.store, task.id, `已把提示派发给「${row.agent_title}」。这是一次发送，不是验收。`);
  const running = input.store.tasks.getDispatch(row.id);
  if (!running) throw new HttpError(500, "internal", "派发记录丢失。");
  input.bridge.track(followTurn(input, running.id, agent));
  return running;
}

function rememberRejection(
  input: {
    store: DeskStore;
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
  if (existing) {
    input.store.tasks.updateDispatch(existing.id, { state, error: message, updated_at: now, allow_interrupt: input.allowInterrupt ? 1 : 0 });
    addActivity(input.store, input.taskId, message);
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
  return row;
}

async function followTurn(
  input: {
    store: DeskStore;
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
  store: DeskStore,
  dispatchId: string,
  result: { status: "idle" | "error" | "permission" | "timeout"; error: string | null; lastMessage: string | null },
): void {
  store.transaction(() => {
    const row = store.tasks.getDispatch(dispatchId);
    if (!row || (alreadySent(row.state) && row.state !== "running")) return;
    const task = store.tasks.getTask(row.task_id);
    if (!task || isTaskClosed(task)) return;
    const mapped = mapRunResult(result);
    const now = new Date().toISOString();
    store.tasks.updateDispatch(row.id, {
      state: mapped.dispatchState,
      paseo_status: result.status,
      last_message: result.lastMessage ? result.lastMessage.slice(0, 100_000) : null,
      error: result.error,
      updated_at: now,
    });
    if (store.workflow.taskHasStages(task.id)) {
      addActivity(store, task.id, "旧派发结果已记入历史；任务已由流程接管，任务状态未更改。", false);
      return;
    }
    if (task.status === "done") {
      addActivity(store, task.id, "回合结果晚到。任务已由人验收，状态没有被改回去。");
      return;
    }
    if (mapped.taskStatus) {
      store.tasks.updateTask(task.id, { status: mapped.taskStatus, updated_at: now });
    }
    addActivity(store, task.id, mapped.activity);
  });
}

function markUnknown(store: DeskStore, row: DispatchRow, error: unknown): void {
  const task = store.tasks.getTask(row.task_id);
  if (!task || isTaskClosed(task)) return;
  const message = error instanceof Error ? error.message : "连接中断，回合结果未知";
  const now = new Date().toISOString();
  store.tasks.updateDispatch(row.id, { state: "unknown", error: clip(message), updated_at: now });
  addActivity(store, row.task_id, "连接中断，未能确认回合结果。这不是超时取消，也不是完成，没有自动重发。");
}

function addActivity(store: DeskStore, taskId: string, body: string, touchTask = true): void {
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

function clip(value: string): string {
  return value.replace(/\s+/g, " ").slice(0, 500);
}

export function reconcileUnfinishedDispatches(store: DeskStore): void {
  const rows = store.tasks.listDispatchesByStates(["reserved", "running"]);
  const now = new Date().toISOString();
  for (const row of rows) {
    const task = store.tasks.getTask(row.task_id);
    if (!task || isTaskClosed(task)) continue;
    store.tasks.updateDispatch(row.id, {
      state: "unknown",
      error: "应用重启时这次派发还没有确认结果。没有自动重发。",
      updated_at: now,
    });
    addActivity(store, row.task_id, "应用重启时派发结果未知。没有把它当成完成或取消，也没有重发提示。");
  }
}
