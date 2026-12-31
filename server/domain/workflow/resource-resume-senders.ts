import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ReviewBriefDeliveryReceiptDto } from "@shared/dto/review-brief.js";
import type { RuntimeInterruptedCause, RuntimeInterruptedInfo } from "@shared/dto/workflow.js";
import { parseResourceResumeJson, type ResourceResumeMeta, type ResourceResumeRecord } from "@shared/resource-pools.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { DriverContinuationResult, ExecutionDriverRegistry } from "../ports/execution-driver.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import { commandFailureKind, sameEndpoint } from "../ports/paseo-helpers.js";
import type { AdmissionEligibility } from "../resource-pools/admission.js";
import { settleResumeSendResultInTx } from "../resource-pools/resume.js";
import { MAX_INTERRUPTED_RESUMES } from "../runtime-interrupted.js";
import { isTaskClosed } from "../task-closure.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { parsePendingSwitch, type PendingSwitch } from "./model-switch-state.js";
import { MAX_CREATE_RETRIES } from "./rules.js";

export type ResourceResumeHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  isLaunching(runId: string): boolean;
  hasPendingAgentArchive(runId: string): boolean;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  settleProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<void>;
  turnGenerationOf(runId: string): number;
  advanceTurnGeneration(runId: string): void;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  humanBlockHeld(task: TaskRow): boolean;
  forgetAgentNote(connectionId: string | null, agentId: string): void;
  follow(runId: string): void;
  resumeRun(run: StageRunRow, follow?: boolean, keepParkedMessage?: boolean, deferReconcile?: boolean, options?: { resetActiveClock?: boolean }): void;
  parkIdle(run: StageRunRow, collected?: boolean, options?: { preserveOutageBlock?: boolean }): void;
  parkInterrupted(run: StageRunRow, info: RuntimeInterruptedInfo, activityKind?: "runtime_interrupted" | "runtime_interrupted_resume_failed", options?: { preserveOutageBlock?: boolean }): void;
  scheduleSlotDrain(): void;
  drainWaitingSlots(options?: { deferRemote?: boolean }): Promise<void>;
  eligibility(): AdmissionEligibility;
  spawnAgent(run: StageRunRow, token: string, countRetry?: boolean): Promise<unknown>;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch, reuseChecked?: boolean, countRetry?: boolean): Promise<void>;
  executeQueuedSwitch(run: StageRunRow, record: ResourceResumeRecord): Promise<void>;
  adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean;
  recheckDeferredConflict(runId: string): void;
  reconcileMissingSpawn(run: StageRunRow): Promise<void>;
  reconcileRun(runId: string): Promise<void>;
  deferredToken(runId: string): string | undefined;
  activity(taskId: string, kind: string, body: string): void;
};

export type ResourceResumeDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  drivers: ExecutionDriverRegistry;
  directoryRetryMs?: number;
  host: ResourceResumeHost;
};

export const OUTAGE_DELIVERY_RETRY_PROMPT = 'The host connection to Folio is restored and the communication interruption is cleared. First call get_task_context(mode: "stage") to check the current stage status. If this stage\'s work is already complete, retry deliver_stage now with the current taskId and stageRunId explicitly; do not redo completed work.';

export const RUNTIME_INTERRUPTED_RESUME_PROMPT = '上一回合因宿主机重启或进程回收而中断，本阶段尚未交付。请先核查现场再继续：先调用 get_task_context(mode: "stage") 确认当前阶段与交付要求，并检查本地工作区、git 状态和运行日志，确认哪些步骤已经完成。不要盲目重复已完成步骤，也不要重复可能产生外部副作用的操作；确认无误后继续完成本阶段并交付，若无法继续请说明原因后停下。';

export function interruptedInfo(
  cause: RuntimeInterruptedCause,
  toolName: string | null,
  detail: string | null,
  attempts: number,
  at: string,
): RuntimeInterruptedInfo {
  return { cause, toolName, detail, attempts, maxAttempts: MAX_INTERRUPTED_RESUMES, at };
}

function classifySendError(error: unknown): "not_sent" | "rejected" | "unknown" {
  if (error instanceof Error && error.name === "DaemonProtocolError") return "unknown";
  return commandFailureKind(error);
}

export function parkRunForQueuedResumeInTx(
  deps: ResourceResumeDeps,
  task: TaskRow,
  run: StageRunRow,
  collected: boolean,
  now: string,
): void {
  deps.store.runs.updateStageRun(run.id, {
    status: "awaiting_delivery",
    ...(collected ? { paseo_runtime_collected: 1 } : {}),
    updated_at: now,
  });
  deps.store.tasks.updateTask(task.id, {
    workflow_state: "awaiting_delivery",
    ...(deps.host.humanBlockHeld(task) ? {} : { status: "in_progress" as const }),
    updated_at: now,
  });
  reconcileInboxNotificationTasks(deps.store, [task.id], { now });
}

function clearBriefContinueResume(
  deps: ResourceResumeDeps,
  taskId: string,
  runId: string,
  record: ResourceResumeRecord,
  outcome: "accepted" | "not_sent" | "rejected" | "unknown",
): void {
  const { store, host } = deps;
  if (!store.isOpen()) return;
  store.transaction(() => {
    settleResumeSendResultInTx(store, taskId, runId, record.messageId, outcome, host.stamp());
  });
  if (outcome !== "unknown" && !host.stopped()) {
    host.scheduleSlotDrain();
    if (outcome === "not_sent" || outcome === "rejected") host.recheckDeferredConflict(runId);
  }
}

export type BriefContinueApprovalAnnotations = { count: number; refs: string[] };

export function approvalAnnotationsFromMeta(meta: ResourceResumeMeta | undefined): BriefContinueApprovalAnnotations | undefined {
  const count = meta?.approvalAnnotationCount;
  if (typeof count !== "number" || !Number.isInteger(count) || count <= 0) return undefined;
  const rawRefs = Array.isArray(meta?.approvalAnnotationRefs) ? meta.approvalAnnotationRefs : [];
  const refs = rawRefs.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 15);
  return { count, refs };
}

export async function sendBriefContinuePayload(
  deps: ResourceResumeDeps,
  taskId: string,
  runId: string,
  record: ResourceResumeRecord,
  briefId: string,
  rev: number,
  decisionCount: number,
  approvalAnnotations?: BriefContinueApprovalAnnotations,
): Promise<ReviewBriefDeliveryReceiptDto> {
  const { store } = deps;
  const run = store.runs.getStageRun(runId);
  const connection = run?.connection_id ? store.connections.getConnection(run.connection_id) : null;
  const hostName = connection?.name?.trim() || null;
  const result: DriverContinuationResult<ReviewBriefDeliveryReceiptDto> = await deps.drivers
    .require(run?.driver_type ?? "paseo")
    .sendContinuation("brief_continue", () => sendBriefContinueWithPaseo(deps, taskId, runId, record, briefId, rev, decisionCount, approvalAnnotations));
  if (result.kind === "delegated") return result.value;
  clearBriefContinueResume(deps, taskId, runId, record, "not_sent");
  return { status: "skipped", reason: "driver_unsupported", hostName };
}

async function sendBriefContinueWithPaseo(
  deps: ResourceResumeDeps,
  taskId: string,
  runId: string,
  record: ResourceResumeRecord,
  briefId: string,
  rev: number,
  decisionCount: number,
  approvalAnnotations?: BriefContinueApprovalAnnotations,
): Promise<ReviewBriefDeliveryReceiptDto> {
  const { store, bridge, host } = deps;
  const clearAndDrain = (outcome: "accepted" | "not_sent" | "rejected" | "unknown"): void => {
    clearBriefContinueResume(deps, taskId, runId, record, outcome);
  };

  const run = store.runs.getStageRun(runId);
  const task = store.tasks.getTask(taskId);
  if (!run || !task || isTaskClosed(task) || !run.paseo_agent_id) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: task && isTaskClosed(task) ? "task_closed" : "no_agent" };
  }
  const connection = run.connection_id ? store.connections.getConnection(run.connection_id) : null;
  const hostName = connection?.name?.trim() || null;
  if (!sameEndpoint(run, connection)) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: "endpoint_changed", hostName };
  }
  if (host.hasPendingAgentArchive(run.id)) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: "archiving", hostName };
  }
  if (!bridge.isLive(connection.id)) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: "offline", hostName };
  }

  let agent: NormalizedAgent | null;
  try {
    agent = await bridge.inspectLive(connection.id, run.paseo_agent_id);
  } catch (error) {
    if (!store.isOpen()) return { status: "skipped", reason: "closed", hostName };
    clearAndDrain("not_sent");
    if (!sameEndpoint(run, store.connections.getConnection(connection.id))) {
      return { status: "skipped", reason: "endpoint_changed", hostName };
    }
    return { status: "skipped", reason: commandFailureKind(error) === "not_sent" ? "offline" : "inspection_failed", hostName };
  }
  if (!store.isOpen()) return { status: "skipped", reason: "closed", hostName };

  const skipReason = !agent ? "agent_missing"
    : agent.archivedAt != null ? "archived"
    : agent.pendingPermissions.length > 0 ? "permissions"
    : agent.status === "closed" && agent.resumable === false ? "agent_closed"
    : agent.status === "unknown" ? "agent_unknown"
    : agent.id !== run.paseo_agent_id || (agent.labels?.["folio.task_id"]?.trim() && agent.labels["folio.task_id"].trim() !== taskId) ? "agent_mismatch"
    : null;
  if (skipReason) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: skipReason, hostName };
  }

  const freshTask = store.tasks.getTask(taskId);
  const freshRun = store.runs.getStageRun(runId);
  const freshConnection = store.connections.getConnection(connection.id);
  if (!freshTask || isTaskClosed(freshTask)) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: "task_closed", hostName };
  }
  if (!freshRun || !sameEndpoint(freshRun, freshConnection) || freshTask.current_run_id !== freshRun.id
    || (freshRun.status !== "running" && freshRun.status !== "awaiting_delivery") || !freshRun.paseo_agent_id) {
    clearAndDrain("not_sent");
    return { status: "skipped", reason: "target_changed", hostName };
  }

  const inject = freshConnection.inject_folio_mcp !== 0;
  const hasApprovalAnns = Boolean(approvalAnnotations && approvalAnnotations.count > 0);
  const annRefs = hasApprovalAnns ? approvalAnnotations!.refs.slice(0, 15) : [];
  const guidanceSuffix = hasApprovalAnns ? " and non-blocking approval annotations" : "";
  const lines = [
    `Folio review brief ${briefId} (rev v${rev}) was approved to continue this stage.`,
    `Task: ${freshTask.title} (${freshTask.id})`,
    `Recorded decisions: ${decisionCount}`,
    ...(hasApprovalAnns
      ? [`Approval annotations (non-blocking guidance): ${approvalAnnotations!.count}${annRefs.length > 0 ? ` (${annRefs.join(", ")})` : ""}`]
      : []),
    inject
      ? `Action: Call get_review_brief (briefId: "${briefId}", rev: ${rev}) to read the recorded decisions${guidanceSuffix}, then continue and complete this stage.`
      : `Action: Read the recorded decisions${guidanceSuffix} for brief ${briefId} (rev v${rev}) in Folio, then continue and complete this stage.`,
  ];
  const prompt = redactSensitiveText(lines.join("\n"), bridge.knownSecrets());
  try {
    await bridge.send(
      freshConnection.id,
      freshRun.paseo_agent_id,
      prompt,
      { messageId: record.messageId, activeTurnBehavior: "steer" },
      freshConnection.endpoint_generation,
    );
  } catch (error) {
    const outcome = classifySendError(error);
    if (outcome === "unknown") {
      clearAndDrain("unknown");
      return { status: "failed", reason: "unconfirmed", hostName };
    }
    clearAndDrain(outcome);
    if (outcome === "not_sent") {
      return {
        status: "skipped",
        reason: store.isOpen() && sameEndpoint(freshRun, store.connections.getConnection(freshConnection.id))
          ? "offline"
          : store.isOpen() ? "endpoint_changed" : "closed",
        hostName,
      };
    }
    return { status: "failed", reason: "rejected", hostName };
  }

  if (!store.isOpen()) return { status: "dispatched", hostName };
  const settled = store.transaction(() =>
    settleResumeSendResultInTx(store, taskId, runId, record.messageId, "accepted", host.stamp(), { skipReconcile: true }),
  );
  if (settled) {
    const latestRun = store.runs.getStageRun(runId);
    if (latestRun && latestRun.status === "awaiting_delivery") {
      host.forgetAgentNote(freshConnection.id, freshRun.paseo_agent_id);
      host.advanceTurnGeneration(latestRun.id);
      host.resumeRun(latestRun, false, false, false, { resetActiveClock: true });
      host.follow(latestRun.id);
    } else {
      store.reconcileInbox([taskId]);
    }
  }
  return { status: "dispatched", hostName };
}

export async function sendOutagePayload(
  deps: ResourceResumeDeps,
  fresh: StageRunRow,
  record: ResourceResumeRecord,
  collected: boolean,
  turnGeneration: number,
): Promise<void> {
  const { store, bridge, host } = deps;
  const connectionId = record.connectionId ?? fresh.connection_id ?? "";
  const agentId = record.agentId ?? fresh.paseo_agent_id ?? "";
  try {
    await bridge.send(connectionId, agentId, OUTAGE_DELIVERY_RETRY_PROMPT, {
      messageId: record.messageId,
      activeTurnBehavior: "steer",
    }, record.endpointGeneration ?? fresh.paseo_endpoint_generation ?? 0);
  } catch (error) {
    if (host.stopped() || !store.isOpen() || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
    const outcome = classifySendError(error);
    if (outcome === "unknown") {
      store.transaction(() => {
        const latest = store.runs.getStageRun(fresh.id);
        const task = latest ? store.tasks.getTask(latest.task_id) : null;
        if (!latest || !task || task.current_run_id !== latest.id || latest.auto_reject_parked === 1) return;
        const parsed = parseResourceResumeJson(latest.resource_resume_json);
        if (!parsed.ok || parsed.resume?.messageId !== record.messageId || parsed.resume.phase !== "sending") return;
        if (latest.status !== "awaiting_delivery") {
          parkRunForQueuedResumeInTx(deps, task, latest, collected, host.stamp());
        }
        settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, "unknown", host.stamp());
      });
      return;
    }
    const settled = store.transaction(() => {
      const latest = store.runs.getStageRun(fresh.id);
      if (!latest || latest.auto_reject_parked === 1) return false;
      return settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, outcome, host.stamp(), { skipReconcile: true });
    });
    if (!settled || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
    const detail = error instanceof Error ? redactSensitiveText(error.message, bridge.knownSecrets()) : "";
    host.activity(fresh.task_id, "outage_delivery_resume_failed",
      `宿主机通信已恢复，但自动唤醒原代理失败，已退回待交付收件箱供人工处理。${detail}`);
    const latest = store.runs.getStageRun(fresh.id);
    if (latest && latest.auto_reject_parked !== 1) host.parkIdle(latest, collected, { preserveOutageBlock: true });
    host.scheduleSlotDrain();
    host.recheckDeferredConflict(fresh.id);
    return;
  }

  if (host.stopped() || !store.isOpen()) return;
  const settled = store.transaction(() =>
    settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, "accepted", host.stamp(), { skipReconcile: true }),
  );
  if (!settled || host.stopped() || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
  const latest = store.runs.getStageRun(fresh.id);
  const task = latest ? store.tasks.getTask(latest.task_id) : null;
  if (!latest || !task || task.current_run_id !== latest.id || latest.auto_reject_parked === 1 || host.humanBlockHeld(task)) {
    store.reconcileInbox([fresh.task_id]);
    return;
  }
  host.forgetAgentNote(connectionId, agentId);
  host.advanceTurnGeneration(latest.id);
  host.resumeRun(latest, false, false, false, { resetActiveClock: true });
  host.follow(latest.id);
  host.activity(fresh.task_id, "outage_delivery_resumed", "宿主机通信已恢复，已自动唤醒原代理核对状态并重试交付。");
}

export async function sendInterruptedPayload(
  deps: ResourceResumeDeps,
  fresh: StageRunRow,
  record: ResourceResumeRecord,
  attempt: number,
  turnGeneration: number,
): Promise<void> {
  const { store, bridge, host } = deps;
  const connectionId = record.connectionId ?? fresh.connection_id ?? "";
  const agentId = record.agentId ?? fresh.paseo_agent_id ?? "";
  try {
    await bridge.send(connectionId, agentId, RUNTIME_INTERRUPTED_RESUME_PROMPT, {
      messageId: record.messageId,
      activeTurnBehavior: "steer",
    }, record.endpointGeneration ?? fresh.paseo_endpoint_generation ?? 0);
  } catch (error) {
    if (host.stopped() || !store.isOpen() || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
    const outcome = classifySendError(error);
    if (outcome === "unknown") {
      store.transaction(() => {
        const latest = store.runs.getStageRun(fresh.id);
        const task = latest ? store.tasks.getTask(latest.task_id) : null;
        if (!latest || !task || task.current_run_id !== latest.id || latest.auto_reject_parked === 1) return;
        const parsed = parseResourceResumeJson(latest.resource_resume_json);
        if (!parsed.ok || parsed.resume?.messageId !== record.messageId || parsed.resume.phase !== "sending") return;
        if (latest.status !== "awaiting_delivery") {
          parkRunForQueuedResumeInTx(deps, task, latest, true, host.stamp());
        }
        settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, "unknown", host.stamp());
      });
      return;
    }
    const settled = store.transaction(() => {
      const latest = store.runs.getStageRun(fresh.id);
      if (!latest || latest.auto_reject_parked === 1) return false;
      return settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, outcome, host.stamp(), { skipReconcile: true });
    });
    if (!settled || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
    const latest = store.runs.getStageRun(fresh.id);
    if (latest && latest.auto_reject_parked !== 1) {
      const detail = redactSensitiveText(error instanceof Error ? error.message : "发送失败", bridge.knownSecrets()).slice(0, 160);
      host.parkInterrupted(latest, interruptedInfo("resume_failed", null, detail, attempt, host.stamp()), "runtime_interrupted_resume_failed", { preserveOutageBlock: true });
    }
    host.scheduleSlotDrain();
    host.recheckDeferredConflict(fresh.id);
    return;
  }

  if (host.stopped() || !store.isOpen()) return;
  const settled = store.transaction(() =>
    settleResumeSendResultInTx(store, fresh.task_id, fresh.id, record.messageId, "accepted", host.stamp(), { skipReconcile: true }),
  );
  if (!settled || host.stopped() || host.turnGenerationOf(fresh.id) !== turnGeneration) return;
  const latest = store.runs.getStageRun(fresh.id);
  const task = latest ? store.tasks.getTask(latest.task_id) : null;
  if (!latest || !task || task.current_run_id !== latest.id || latest.auto_reject_parked === 1 || host.humanBlockHeld(task)) {
    store.reconcileInbox([fresh.task_id]);
    return;
  }
  host.forgetAgentNote(connectionId, agentId);
  host.advanceTurnGeneration(latest.id);
  host.resumeRun(latest, false, false, false, { resetActiveClock: true });
  host.follow(latest.id);
  host.activity(fresh.task_id, "runtime_interrupted_resumed",
    `运行中回合曾因宿主机重启或进程回收中断，已自动发送续跑指令（第 ${attempt}/${MAX_INTERRUPTED_RESUMES} 次）并恢复跟踪。`);
}

export async function dispatchQueuedCreateRetry(
  deps: ResourceResumeDeps,
  run: StageRunRow,
  stage: TaskStageRow,
  task: TaskRow,
  record: ResourceResumeRecord,
): Promise<void> {
  const { store, bridge, host, observations } = deps;
  const connectionId = record.connectionId ?? run.connection_id;
  const conn = connectionId ? store.connections.getConnection(connectionId) : null;
  if (!connectionId || !conn || !sameEndpoint(run, conn) || !run.spawn_nonce || !observations.ready(connectionId)) {
    requeueCreateRetry(deps, task.id, run.id, record);
    return;
  }
  // 1) Re-check live agent directory first to confirm spawn_nonce is still absent before consulting ledger.
  try {
    const liveAgents = await bridge.listAgentsLive(connectionId);
    if (host.stopped()) return;
    const hit = liveAgents.find((agent) => agent.labels?.["folio.spawn_nonce"] === run.spawn_nonce);
    if (hit) {
      const adopted = host.adoptMatchedStart(store.runs.getStageRun(run.id) ?? run, hit);
      if (adopted) {
        observations.clearRetry(run.id);
      } else {
        store.transaction(() => {
          settleResumeSendResultInTx(store, task.id, run.id, record.messageId, "not_sent", host.stamp());
        });
      }
      host.scheduleSlotDrain();
      return;
    }
  } catch {
    requeueCreateRetry(deps, task.id, run.id, record, true);
    return;
  }

  // 2) Re-verify creation ledger still proves original create was never accepted.
  try {
    const check = await bridge.inspectCreation(connectionId, `${run.id}:${run.spawn_nonce}`, conn.endpoint_generation);
    if (host.stopped()) return;
    if (!check.supported) {
      observations.clearRetry(run.id);
      store.transaction(() => {
        settleResumeSendResultInTx(store, task.id, run.id, record.messageId, "not_sent", host.stamp());
      });
      await host.reconcileMissingSpawn(store.runs.getStageRun(run.id) ?? run);
      if (!host.stopped()) host.scheduleSlotDrain();
      return;
    }
    if (check.error) {
      requeueCreateRetry(deps, task.id, run.id, record, true);
      return;
    }
    if (check.snapshot) {
      observations.clearRetry(run.id);
      const stamp = host.stamp();
      store.transaction(() => {
        const latestRun = store.runs.getStageRun(run.id);
        if (latestRun && latestRun.spawn_nonce === run.spawn_nonce) {
          store.runs.updateStageRun(latestRun.id, { unreconciled_nonce: null, updated_at: stamp });
        }
        settleResumeSendResultInTx(store, task.id, run.id, record.messageId, "accepted", stamp);
      });
      await host.reconcileMissingSpawn(store.runs.getStageRun(run.id) ?? run);
      host.scheduleSlotDrain();
      return;
    }
  } catch {
    requeueCreateRetry(deps, task.id, run.id, record, true);
    return;
  }

  const fresh = store.runs.getStageRun(run.id);
  const freshTask = fresh ? store.tasks.getTask(fresh.task_id) : null;
  if (!fresh || !freshTask || isTaskClosed(freshTask) || freshTask.current_run_id !== fresh.id || fresh.status !== "starting" || fresh.paseo_agent_id || fresh.spawn_nonce !== run.spawn_nonce) {
    store.transaction(() => {
      settleResumeSendResultInTx(store, task.id, run.id, record.messageId, "not_sent", host.stamp());
    });
    host.scheduleSlotDrain();
    return;
  }

  await runCreateRetryWithSafetyNet(deps, fresh, stage, freshTask, record);
}

export async function runCreateRetryWithSafetyNet(
  deps: ResourceResumeDeps,
  fresh: StageRunRow,
  stage: TaskStageRow,
  task: TaskRow,
  record: ResourceResumeRecord,
): Promise<void> {
  const { store, host } = deps;
  try {
    await executeCreateRetry(deps, fresh, stage, task);
  } finally {
    // Safety net: if spawnAgent/continuePendingSwitch exited early (e.g., !ready, unverified, isLaunching, reused,
    // stale, armed===null), never leave resource_resume_json stuck in phase="sending".
    if (store.isOpen()) {
      const afterRun = store.runs.getStageRun(fresh.id);
      const afterTask = afterRun ? store.tasks.getTask(afterRun.task_id) : null;
      const parsed = afterRun ? parseResourceResumeJson(afterRun.resource_resume_json) : { ok: true as const, resume: null };
      if (afterRun && parsed.ok && parsed.resume?.messageId === record.messageId && parsed.resume.phase === "sending") {
        const stillRetryable = Boolean(
          afterTask
          && !isTaskClosed(afterTask)
          && afterTask.current_run_id === afterRun.id
          && afterRun.status === "starting"
          && !afterRun.paseo_agent_id
          && !afterRun.reuse_dispatch_json
          && afterRun.spawn_nonce === fresh.spawn_nonce
          && (afterRun.create_retry_count ?? 0) < MAX_CREATE_RETRIES,
        );
        if (stillRetryable) {
          requeueCreateRetry(deps, task.id, fresh.id, record, true);
        } else {
          deps.observations.clearRetry(fresh.id);
          store.transaction(() => {
            settleResumeSendResultInTx(store, task.id, fresh.id, record.messageId, "not_sent", host.stamp());
          });
          if (!host.stopped()) host.scheduleSlotDrain();
        }
      }
    }
  }
}

function requeueCreateRetry(
  deps: ResourceResumeDeps,
  taskId: string,
  runId: string,
  record: ResourceResumeRecord,
  scheduleBackoff = false,
): void {
  const { store, host, observations } = deps;
  if (!store.isOpen()) return;
  const now = host.stamp();
  let requeuedConnectionId: string | null = null;
  store.transaction(() => {
    const fresh = store.runs.getStageRun(runId);
    const task = store.tasks.getTask(taskId);
    if (!fresh || !task || task.current_run_id !== fresh.id) return;
    const parsed = parseResourceResumeJson(fresh.resource_resume_json);
    if (!parsed.ok || parsed.resume?.messageId !== record.messageId) return;
    const requeued: ResourceResumeRecord = { ...parsed.resume, phase: "queued", updatedAt: now };
    store.runs.updateStageRun(fresh.id, { resource_resume_json: JSON.stringify(requeued), updated_at: now });
    if (task.slot_wait_seq == null) {
      store.tasks.updateTask(task.id, { slot_wait_seq: store.resources.nextSlotWaitSeq(), updated_at: now });
    }
    requeuedConnectionId = requeued.connectionId ?? fresh.connection_id ?? null;
  });
  if (scheduleBackoff && !host.stopped() && requeuedConnectionId && observations.ready(requeuedConnectionId)) {
    observations.retry(runId, deps.directoryRetryMs ?? 25);
  }
}

export async function executeCreateRetry(
  deps: ResourceResumeDeps,
  fresh: StageRunRow,
  stage: TaskStageRow,
  task: TaskRow,
): Promise<void> {
  const pending = parsePendingSwitch(fresh.pending_switch_json);
  if (pending?.targetProvider) {
    await deps.host.continuePendingSwitch(fresh, stage, task, pending, false, true);
    return;
  }
  await deps.host.spawnAgent(fresh, deps.host.deferredToken(fresh.id) ?? "", true);
}
