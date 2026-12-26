import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { PaseoSessionFailure, RuntimeInterruptedCause, RuntimeInterruptedInfo } from "@shared/dto/workflow.js";
import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { ObservationTarget, ObservationTicket, WaitReceipt, WorkflowPaseoPort } from "../ports/paseo.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { ModelSwitchFlow } from "./model-switch-flow.js";
import { parseHistory } from "./model-switch-state.js";
import type { WorkspacePlacement } from "./workspace-placement.js";
import { observedPermissions, OPEN_RUN_STATUS, RETARGETED_RUN, TERMINAL_RUN_STATUS } from "./rules.js";
import { MAX_INTERRUPTED_RESUMES, runtimeInterruptedText } from "../runtime-interrupted.js";

// Terminal receipts and the run-state transitions that answer them. A wait
// receipt or a confirmed directory snapshot is judged here, and only here does a
// run get parked, failed, paused for permission, or put back to running. Every
// transition that touches more than one table stays inside one store.transaction.
//
// Judging a receipt needs the tracker's view of the live turn: the watch serial,
// whether that wait was bound to a turn at start, and the last agent note. Those
// arrive as narrow queries on TerminalCommitHost instead of the containers.

const SESSION_FAILURE: Record<PaseoSessionFailure, string> = {
  archived: "远端代理已归档，原会话不可继续。请打回当前或更早阶段重做。",
  missing: "远端代理已不存在，原会话不可继续。请打回当前或更早阶段重做。",
  not_resumable: "远端代理已关闭：无可用持久化会话或提供方不可用。请打回当前或更早阶段重做。",
  invalid_workspace: "原运行所在工作区无效。请先在 Paseo 恢复工作区，或检查配置后打回重做。",
};

export type RunResult = WaitReceipt;

type AgentNoteView = { turnId: string | null; status: string; permissions: number; waitingOn: number };
type WatchView = { serial: number; turnId: string | null; boundAtStart: boolean; sawIdle?: boolean; wokeAfterIdle?: boolean };

export type TerminalCommitHost = {
  stopped(): boolean;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  turnGenerationOf(runId: string): number;
  runStillOpen(runId: string, status: StageRunRow["status"], candidateIndex: number, generation: number): boolean;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  humanBlockHeld(task: TaskRow): boolean;
  settleLaunchingEvents(): void;
  scheduleSlotDrain(projectId: string): void;
  activity(taskId: string, kind: string, body: string): void;
  stamp(): string;
  observedRun(runId: string): StageRunRow | null;
  ownsObservation(run: StageRunRow, ticket: ObservationTicket): boolean;
  captureCachedUsage(run: StageRunRow): void;
  quotaFailureIsCurrent(run: StageRunRow, agent: NormalizedAgent): boolean;
  follow(runId: string): void;
  requestLiveCheck(target: ObservationTarget, supersede?: boolean): void;
  isTracked(runId: string): boolean;
  untrack(runId: string): void;
  watch(runId: string): WatchView | undefined;
  agentNote(connectionId: string, agentId: string): AgentNoteView | undefined;
  forgetAgentNote(connectionId: string, agentId: string): void;
};

const OUTAGE_DELIVERY_RETRY_PROMPT = 'The host connection to Folio is restored and the communication interruption is cleared. First call get_task_context(mode: "stage") to check the current stage status. If this stage\'s work is already complete, retry deliver_stage now with the current taskId and stageRunId explicitly; do not redo completed work.';

const RUNTIME_INTERRUPTED_RESUME_PROMPT = '上一回合因宿主机重启或进程回收而中断，本阶段尚未交付。请先核查现场再继续：先调用 get_task_context(mode: "stage") 确认当前阶段与交付要求，并检查本地工作区、git 状态和运行日志，确认哪些步骤已经完成。不要盲目重复已完成步骤，也不要重复可能产生外部副作用的操作；确认无误后继续完成本阶段并交付，若无法继续请说明原因后停下。';

function interruptedInfo(
  cause: RuntimeInterruptedCause,
  toolName: string | null,
  detail: string | null,
  attempts: number,
  at: string,
): RuntimeInterruptedInfo {
  return { cause, toolName, detail, attempts, maxAttempts: MAX_INTERRUPTED_RESUMES, at };
}

export type TerminalCommitDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  modelSwitch: ModelSwitchFlow;
  directoryRetryMs: number;
  host: TerminalCommitHost;
};

export class TerminalCommit {
  constructor(private readonly deps: TerminalCommitDeps) {}

  markUnreachable(run: StageRunRow, reason: string): void {
    const { store, bridge, host } = this.deps;
    const task = store.tasks.getTask(run.task_id);
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (!task || task.current_run_id !== run.id || task.workflow_state === "waiting_slot"
      || (fresh.status !== "starting" && fresh.status !== "running")) return;
    const now = host.stamp();
    const safe = redactSensitiveText(reason.replace(/\b(?:wss?|https?):\/\/[^\s"'<>]+/gi, "[url redacted]"), bridge.knownSecrets());
    const prefixed = `与 Paseo 通信中断：${safe}`;
    // A lost create is already unreachable. Retarget still has to replace that
    // reason, or a later reconnect can treat the new endpoint's empty ledger as proof.
    if (fresh.paseo_unreachable_at) {
      if (reason !== RETARGETED_RUN || fresh.paseo_unreachable_reason === prefixed) return;
      store.transaction(() => {
        store.runs.updateStageRun(fresh.id, { paseo_unreachable_reason: prefixed, updated_at: now });
        reconcileInboxNotificationTasks(store, [task.id], { now });
      });
      return;
    }
    store.transaction(() => {
      if (host.humanBlockHeld(task)) store.collaboration.noteHumanBlock(run.task_id, now);
      store.runs.updateStageRun(fresh.id, { paseo_unreachable_at: now, paseo_unreachable_reason: prefixed, updated_at: now });
      store.tasks.updateTask(task.id, { status: "blocked", workflow_state: "blocked", updated_at: now });
      host.activity(task.id, "paseo_unreachable", "与 Paseo 通信中断，运行保持，恢复后自动查证。");
      reconcileInboxNotificationTasks(store, [task.id], { now });
    });
    this.logRecovery(run, "unreachable", safe);
  }

  clearUnreachable(run: StageRunRow, outcome: string, once = false, deferReconcile = false): void {
    const { store, host } = this.deps;
    const fresh = store.runs.getStageRun(run.id);
    const task = store.tasks.getTask(run.task_id);
    if (!fresh?.paseo_unreachable_at || !task || task.current_run_id !== run.id) return;
    const now = host.stamp();
    const body = `Paseo 通信已恢复。${outcome}`;
    const repeat = once && store.collaboration.listActivity(task.id).some((row) => row.kind === "paseo_recovered" && row.body === body);
    store.transaction(() => {
      const latest = store.runs.getStageRun(run.id);
      if (!latest?.paseo_unreachable_at) return;
      store.runs.updateStageRun(run.id, {
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        ...shiftClockForOutage(latest, now),
        updated_at: now,
      });
      store.tasks.updateTask(task.id, { workflow_state: "running", status: host.humanBlockHeld(task) ? "blocked" : "in_progress", updated_at: now });
      if (!repeat) host.activity(task.id, "paseo_recovered", body);
      if (!deferReconcile) reconcileInboxNotificationTasks(store, [task.id], { now });
    });
    if (!repeat) this.logRecovery(run, "recovered", outcome);
  }

  silenceUnreachable(run: StageRunRow): void {
    const { store, host } = this.deps;
    const fresh = store.runs.getStageRun(run.id);
    const task = store.tasks.getTask(run.task_id);
    if (!fresh?.paseo_unreachable_at || !task || task.current_run_id !== run.id) return;
    const now = host.stamp();
    store.transaction(() => {
      const latest = store.runs.getStageRun(run.id);
      if (!latest?.paseo_unreachable_at) return;
      store.runs.updateStageRun(run.id, {
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        ...shiftClockForOutage(latest, now),
        updated_at: now,
      });
      store.tasks.updateTask(task.id, { workflow_state: "running", status: host.humanBlockHeld(task) ? "blocked" : "in_progress", updated_at: now });
      reconcileInboxNotificationTasks(store, [task.id], { now });
    });
  }

  clearOutageDeliveryBlock(run: StageRunRow): void {
    const { store, host } = this.deps;
    if (run.outage_delivery_blocked_at == null) return;
    const current = store.runs.getStageRun(run.id);
    if (!current?.outage_delivery_blocked_at) return;
    store.runs.updateStageRun(run.id, { outage_delivery_blocked_at: null, updated_at: host.stamp() });
  }

  async wakeBlockedOutageDelivery(run: StageRunRow, collected: boolean): Promise<boolean> {
    const { store, bridge, host } = this.deps;
    const claim = store.transaction((): { fresh: StageRunRow; blockedOutageAt: string; turnGeneration: number } | null => {
      const current = store.runs.getStageRun(run.id);
      if (!current?.outage_delivery_blocked_at) return null;
      const blockedOutageAt = current.outage_delivery_blocked_at;
      const now = host.stamp();
      // Claim the single wake before any remote call: a crash or send failure must never re-arm it.
      store.runs.updateStageRun(current.id, { outage_delivery_blocked_at: null, updated_at: now });
      const task = store.tasks.getTask(current.task_id);
      const connection = current.connection_id ? store.connections.getConnection(current.connection_id) : null;
      const sendable = Boolean(
        task
        && task.current_run_id === current.id
        && OPEN_RUN_STATUS[current.status]
        && current.external_session !== 1
        && current.auto_reject_parked !== 1
        && !host.humanBlockHeld(task)
        && observedPermissions(store, current).length === 0
        && sameEndpoint(current, connection)
        && current.paseo_agent_id,
      );
      return sendable
        ? { fresh: { ...current, outage_delivery_blocked_at: null, updated_at: now }, blockedOutageAt, turnGeneration: host.turnGenerationOf(current.id) }
        : null;
    });
    if (!claim) return false;
    const { fresh, blockedOutageAt, turnGeneration } = claim;
    const connectionId = fresh.connection_id ?? "";
    const agentId = fresh.paseo_agent_id ?? "";
    try {
      await bridge.send(connectionId, agentId, OUTAGE_DELIVERY_RETRY_PROMPT, {
        messageId: `outage-deliver-retry:${fresh.id}:${blockedOutageAt}`,
        activeTurnBehavior: "steer",
      }, fresh.paseo_endpoint_generation ?? 0);
    } catch (error) {
      const owned = this.recoveryStillOwned(
        fresh.id,
        agentId,
        turnGeneration,
        { running: true, awaiting_delivery: true, starting: true },
        { allowHumanBlock: true },
      );
      if (!owned) return true;
      const detail = error instanceof Error ? redactSensitiveText(error.message, bridge.knownSecrets()) : "";
      host.activity(fresh.task_id, "outage_delivery_resume_failed",
        `宿主机通信已恢复，但自动唤醒原代理失败，已退回待交付收件箱供人工处理。${detail}`);
      this.parkIdle(owned.run, collected);
      return true;
    }
    const owned = this.recoveryStillOwned(fresh.id, agentId, turnGeneration, { running: true, awaiting_delivery: true, starting: true });
    if (!owned) return true;
    host.forgetAgentNote(connectionId, agentId);
    host.advanceTurnGeneration(owned.run.id);
    this.resumeRun(owned.run, false, false, false, { resetActiveClock: true });
    host.follow(owned.run.id);
    host.activity(fresh.task_id, "outage_delivery_resumed", "宿主机通信已恢复，已自动唤醒原代理核对状态并重试交付。");
    return true;
  }

  private recoveryStillOwned(
    runId: string,
    agentId: string,
    expectedGeneration: number,
    allowedStatuses: Readonly<Record<string, true>>,
    options?: { allowHumanBlock?: boolean },
  ): { run: StageRunRow; task: TaskRow } | null {
    const { store, host } = this.deps;
    if (host.stopped()) return null;
    if (host.turnGenerationOf(runId) !== expectedGeneration) return null;
    const latest = store.runs.getStageRun(runId);
    const latestTask = latest ? store.tasks.getTask(latest.task_id) : null;
    const connection = latest?.connection_id ? store.connections.getConnection(latest.connection_id) : null;
    if (
      !latest || !latestTask
      || latestTask.current_run_id !== latest.id
      || !allowedStatuses[latest.status]
      || latest.auto_reject_parked === 1
      || latest.external_session === 1
      || (!options?.allowHumanBlock && host.humanBlockHeld(latestTask))
      || latest.paseo_agent_id !== agentId
      || !sameEndpoint(latest, connection)
    ) {
      return null;
    }
    return { run: latest, task: latestTask };
  }

  /** Cleanly park an interrupted run with an explicit, structured alert. */
  parkInterrupted(
    run: StageRunRow,
    info: RuntimeInterruptedInfo,
    activityKind: "runtime_interrupted" | "runtime_interrupted_resume_failed" = "runtime_interrupted",
  ): void {
    const { store, host } = this.deps;
    const current = store.runs.getStageRun(run.id);
    const task = current ? store.tasks.getTask(current.task_id) : null;
    if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status] || current.auto_reject_parked === 1) return;
    const serialized = JSON.stringify(info);
    if (current.status === "awaiting_delivery" && current.paseo_runtime_collected === 1 && current.runtime_interrupted_json === serialized) return;
    const now = host.stamp();
    const parked = store.transaction(() => {
      const fresh = store.runs.getStageRun(current.id);
      const freshTask = fresh ? store.tasks.getTask(fresh.task_id) : null;
      if (!fresh || !freshTask || freshTask.current_run_id !== fresh.id || !OPEN_RUN_STATUS[fresh.status] || fresh.auto_reject_parked === 1) return null;
      if (fresh.status === "awaiting_delivery" && fresh.paseo_runtime_collected === 1 && fresh.runtime_interrupted_json === serialized) return null;
      this.clearOutageDeliveryBlock(fresh);
      store.runs.updateStageRun(fresh.id, {
        status: "awaiting_delivery",
        error: fresh.status === "awaiting_delivery" ? fresh.error : null,
        paseo_runtime_collected: 1,
        runtime_interrupted_json: serialized,
        updated_at: now,
      });
      store.tasks.updateTask(fresh.task_id, {
        workflow_state: "awaiting_delivery",
        ...(host.humanBlockHeld(freshTask) ? {} : { status: "in_progress" as const }),
        updated_at: now,
      });
      host.activity(fresh.task_id, activityKind, runtimeInterruptedText(info));
      reconcileInboxNotificationTasks(store, [fresh.task_id], { now });
      return freshTask.project_id;
    });
    if (!parked) return;
    host.untrack(current.id);
    host.scheduleSlotDrain(parked);
  }

  /**
   * Atomically claim one bounded automatic resume for an interrupted running
   * turn, then send a deterministic inspect-then-continue message. A crash or
   * send failure never replays the claim.
   */
  async resumeInterrupted(run: StageRunRow, agent: NormalizedAgent): Promise<void> {
    const { store, bridge, host } = this.deps;
    const snapshotAt = agent.updatedAt;
    type Claim =
      | { kind: "claimed"; fresh: StageRunRow; attempt: number; turnGeneration: number }
      | { kind: "alert"; latest: StageRunRow | null; info: RuntimeInterruptedInfo }
      | { kind: "none" };
    const claim = store.transaction((): Claim => {
      const current = store.runs.getStageRun(run.id);
      const task = current ? store.tasks.getTask(current.task_id) : null;
      const now = host.stamp();
      const attempts = current?.interrupted_resume_count ?? 0;
      const alert = (cause: RuntimeInterruptedCause, detail: string | null, latest: StageRunRow | null): Claim => ({
        kind: "alert", latest, info: interruptedInfo(cause, null, detail, attempts, now),
      });
      if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status]
        || (current.status !== "running" && current.status !== "starting")) {
        return alert("blocked_state", "not_current", null);
      }
      if (host.humanBlockHeld(task)) return alert("blocked_state", "human_blocked", current);
      if (current.external_session === 1) return alert("blocked_state", "external_session", current);
      if (current.auto_reject_parked === 1) return alert("blocked_state", "auto_reject_parked", current);
      const connection = current.connection_id ? store.connections.getConnection(current.connection_id) : null;
      if (!current.connection_id || !current.paseo_agent_id || !sameEndpoint(current, connection)) {
        return alert("blocked_state", "endpoint_changed", current);
      }
      if (agent.pendingPermissions.length > 0 || observedPermissions(store, current).length > 0) {
        return alert("blocked_state", "pending_permission", current);
      }
      if (current.interrupted_resume_snapshot_at === snapshotAt) {
        return alert("resume_unconfirmed", null, current);
      }
      if (attempts >= MAX_INTERRUPTED_RESUMES) return alert("resume_limit", null, current);
      const attempt = attempts + 1;
      store.runs.updateStageRun(current.id, {
        interrupted_resume_count: attempt,
        interrupted_resume_snapshot_at: snapshotAt,
        updated_at: now,
      });
      return {
        kind: "claimed",
        fresh: { ...current, interrupted_resume_count: attempt, interrupted_resume_snapshot_at: snapshotAt },
        attempt,
        turnGeneration: host.turnGenerationOf(current.id),
      };
    });
    if (claim.kind === "none") return;
    if (claim.kind === "alert") {
      if (claim.latest) this.parkInterrupted(claim.latest, claim.info);
      return;
    }
    const { fresh, attempt, turnGeneration } = claim;
    const connectionId = fresh.connection_id ?? "";
    const agentId = fresh.paseo_agent_id ?? "";
    try {
      await bridge.send(connectionId, agentId, RUNTIME_INTERRUPTED_RESUME_PROMPT, {
        messageId: `runtime-interrupted-resume:${fresh.id}:${attempt}:${snapshotAt}`,
        activeTurnBehavior: "steer",
      }, fresh.paseo_endpoint_generation ?? 0);
    } catch (error) {
      const owned = this.recoveryStillOwned(
        fresh.id,
        agentId,
        turnGeneration,
        { running: true, starting: true },
        { allowHumanBlock: true },
      );
      if (!owned) return;
      const detail = redactSensitiveText(error instanceof Error ? error.message : "发送失败", bridge.knownSecrets()).slice(0, 160);
      this.parkInterrupted(owned.run, interruptedInfo("resume_failed", null, detail, attempt, host.stamp()), "runtime_interrupted_resume_failed");
      return;
    }
    const owned = this.recoveryStillOwned(fresh.id, agentId, turnGeneration, { running: true, starting: true });
    if (!owned) return;
    host.forgetAgentNote(connectionId, agentId);
    host.advanceTurnGeneration(owned.run.id);
    this.resumeRun(owned.run, false, false, false, { resetActiveClock: true });
    host.follow(owned.run.id);
    host.activity(fresh.task_id, "runtime_interrupted_resumed",
      `运行中回合曾因宿主机重启或进程回收中断，已自动发送续跑指令（第 ${attempt}/${MAX_INTERRUPTED_RESUMES} 次）并恢复跟踪。`);
  }

  holdForRecovery(run: StageRunRow, reason: string, unreachable = true): void {
    if (unreachable) this.markUnreachable(run, reason);
    this.deps.observations.retry(run.id, this.deps.directoryRetryMs);
  }

  private logRecovery(run: StageRunRow, outcome: string, reason: string): void {
    console.info(JSON.stringify({ event: "paseo_run_connection", runId: run.id, connectionId: run.connection_id, outcome, reason, at: this.deps.host.stamp() }));
  }

  async onTerminal(
    ticket: ObservationTicket,
    result: RunResult,
    watchSerial: number | null = null,
    confirmedSnapshot = false,
    note?: AgentNoteView,
  ): Promise<void> {
    const { store, bridge, modelSwitch, host } = this.deps;
    const { runId, candidateIndex, turnGeneration } = ticket;
    await host.exclusive(runId, async () => {
      if (host.stopped()) return;
      if (watchSerial != null && host.watch(runId)?.serial !== watchSerial) return;
      const run = host.observedRun(runId);
      if (!run || !host.ownsObservation(run, ticket)) return;
      if (note && host.agentNote(ticket.connectionId, ticket.agentId) !== note) return;
      if (run.status !== "running" && !(confirmedSnapshot && result.status === "error")) return;
      if (this.receiptRejected(run, result, watchSerial)) {
        if (result.status === "idle" && (result.waitingOn ?? 0) > 0) {
          host.requestLiveCheck(ticket);
        } else {
          this.rewatchLiveTurn(run, watchSerial);
        }
        return;
      }
      const safeLast = result.lastMessage ? redactSensitiveText(result.lastMessage, bridge.knownSecrets()) : null;
      if (result.status !== "error" && safeLast) {
        store.runs.updateStageRun(run.id, { last_message: safeLast, updated_at: host.stamp() });
      }
      if (result.status === "idle") {
        const pending = observedPermissions(store, run);
        if (pending.length > 0) {
          this.clearOutageDeliveryBlock(run);
          this.parkPermission(run, pending[0] || "需要人在 Paseo 里处理权限。");
          return;
        }
        const cached = run.connection_id && run.paseo_agent_id
          ? bridge.cachedAgent(run.connection_id, run.paseo_agent_id) : null;
        const latestNote = run.connection_id && run.paseo_agent_id
          ? host.agentNote(run.connection_id, run.paseo_agent_id) : undefined;
        const waitingOn = result.waitingOn !== undefined
          ? result.waitingOn
          : (latestNote?.waitingOn ?? cached?.waitingOn ?? 0);
        const activeWatch = watchSerial != null ? host.watch(run.id) : undefined;
        if (waitingOn > 0) {
          if (cached != null && (!isAgentWaitingOnWork(cached) || cached.pendingPermissions.length > 0)) {
            host.requestLiveCheck(ticket);
          }
          return;
        }
        if (activeWatch?.wokeAfterIdle) {
          host.requestLiveCheck(ticket);
          return;
        }
        if (await this.wakeBlockedOutageDelivery(run, false)) return;
        this.parkIdle(run);
        return;
      }
      if (result.status === "permission") {
        this.clearOutageDeliveryBlock(run);
        this.parkPermission(run, result.error ?? "需要人在 Paseo 里处理权限。");
        return;
      }
      if (result.status === "timeout") {
        host.activity(run.task_id, "stage_timeout", "等待回合超时，阶段仍在运行。");
        return;
      }
      if (result.status === "error") {
        this.clearOutageDeliveryBlock(run);
        const stage = store.workflow.getTaskStage(run.task_stage_id);
        const maySwitch = modelSwitch.maySwitch(stage, candidateIndex);
        const needsSnapshot = !confirmedSnapshot && (result.turnId || maySwitch);
        const observedError = needsSnapshot ? await this.mergedRunError(run, result.error) : result.error;
        if (!host.runStillOpen(run.id, run.status, candidateIndex, turnGeneration) || !host.ownsObservation(run, ticket)) return;
        if (this.receiptRejected(run, result, watchSerial)) {
          this.rewatchLiveTurn(run, watchSerial);
          return;
        }
        const errorText = needsSnapshot && observedError !== null
          ? redactSensitiveText(observedError, bridge.knownSecrets()) : observedError;
        await modelSwitch.handleFailure({
          run,
          ticket,
          stage,
          errorText,
          observedError,
          lastMessage: result.lastMessage || null,
          safeLastMessage: safeLast,
          turnId: result.turnId ?? null,
        });
      }
    });
  }

  parkIdle(run: StageRunRow, collected = false): void {
    const { store, host } = this.deps;
    const now = host.stamp();
    const parked = store.transaction((): { projectId: string; wasParked: boolean } | null => {
      const current = store.runs.getStageRun(run.id);
      const task = current ? store.tasks.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status] || current.auto_reject_parked === 1) return null;
      this.clearOutageDeliveryBlock(current);
      const alreadyParked = current.status === "awaiting_delivery" && !current.paseo_unreachable_at;
      if (alreadyParked && (!collected || current.paseo_runtime_collected)) return null;
      store.runs.updateStageRun(current.id, { status: "awaiting_delivery", error: current.status === "awaiting_delivery" ? current.error : null,
        ...(collected ? { paseo_runtime_collected: 1 } : {}), updated_at: now });
      store.tasks.updateTask(current.task_id, { workflow_state: "awaiting_delivery", ...(!host.humanBlockHeld(task) ? { status: "in_progress" as const } : {}), updated_at: now });
      if (collected && !current.paseo_runtime_collected) {
        host.activity(current.task_id, "paseo_runtime_collected", "远端代理进程已闲置回收，原会话保留。可在 Paseo 继续对话，或在 Folio 里通过或打回。");
      } else if (!collected) {
        host.activity(current.task_id, "awaiting_delivery", "代理已停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回。");
      }
      reconcileInboxNotificationTasks(store, [current.task_id], { now });
      return { projectId: task.project_id, wasParked: alreadyParked };
    });
    if (!parked) return;
    host.untrack(run.id);
    if (!parked.wasParked) host.scheduleSlotDrain(parked.projectId);
  }

  parkExecutionError(run: StageRunRow, error: string): void {
    const { store, bridge, host } = this.deps;
    const safe = redactSensitiveText(error, bridge.knownSecrets());
    const now = host.stamp();
    const projectId = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      const task = current ? store.tasks.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status] || current.auto_reject_parked === 1) return null;
      this.clearOutageDeliveryBlock(current);
      if (current.status === "awaiting_delivery" && current.error === safe) return null;
      store.runs.updateStageRun(current.id, { status: "awaiting_delivery", error: safe, updated_at: now });
      store.tasks.updateTask(task.id, { workflow_state: "awaiting_delivery", ...(host.humanBlockHeld(task) ? {} : { status: "in_progress" as const }), updated_at: now });
      host.activity(task.id, "execution_error", safe);
      reconcileInboxNotificationTasks(store, [task.id], { now });
      return task.project_id;
    });
    if (!projectId) return;
    host.untrack(run.id);
    host.scheduleSlotDrain(projectId);
  }

  parkPermission(run: StageRunRow, message: string): void {
    const { store, bridge, host } = this.deps;
    const safe = redactSensitiveText(message, bridge.knownSecrets());
    const now = host.stamp();
    store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      const task = current ? store.tasks.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || !OPEN_RUN_STATUS[current.status] || current.auto_reject_parked === 1) return;
      this.clearOutageDeliveryBlock(current);
      // 记在改 workflow_state 之前。之后 resumeRun 只能靠这条记录分辨人工受阻和纯权限阻塞。
      if (
        task
        && task.status === "blocked"
        && task.workflow_state !== "blocked"
        && task.workflow_state !== "failed"
      ) {
        store.collaboration.noteHumanBlock(run.task_id, now);
      }
      store.tasks.updateTask(run.task_id, { status: "blocked", workflow_state: "blocked", updated_at: now });
      host.activity(run.task_id, "permission", safe);
      reconcileInboxNotificationTasks(store, [run.task_id], { now });
    });
  }

  receiptRejected(run: StageRunRow, result: RunResult, watchSerial: number | null): boolean {
    const { host } = this.deps;
    if (watchSerial != null && host.watch(run.id)?.serial !== watchSerial) return true;
    const note = run.connection_id && run.paseo_agent_id ? host.agentNote(run.connection_id, run.paseo_agent_id) : undefined;
    const liveTurn = note && (note.status === "running" || note.permissions > 0) && note.turnId ? note.turnId : null;
    if (result.status === "idle") {
      if ((note?.permissions ?? 0) > 0 || (result.finalActivity?.permissions ?? 0) > 0) return true;
      const finalRunning = result.finalActivity?.status === "running" || result.finalActivity?.status === "initializing";
      if (finalRunning) return true;
      if (result.turnId && liveTurn && result.turnId !== liveTurn) return true;
      const watch = host.watch(run.id);
      if (!result.turnId && liveTurn && watch && (!watch.boundAtStart || watch.turnId !== liveTurn)) return true;
      return false;
    }
    // finishFromWait drops turnId when the beside-snapshot is still live and leaves that fact on
    // finalActivity. A wait receipt (watchSerial set) must not treat that as this turn's permission
    // or failure. Directory observations pass watchSerial null and keep their own turnId check.
    if (watchSerial != null && this.staleWaitReceipt(run, result, liveTurn)) return true;
    return result.turnId != null && liveTurn != null && result.turnId !== liveTurn;
  }

  staleWaitReceipt(run: StageRunRow, result: RunResult, liveTurn: string | null): boolean {
    if (result.status === "error" && result.finalActivity) return true;
    if (result.status !== "permission") return false;
    const watch = this.deps.host.watch(run.id);
    if (!result.turnId && liveTurn && watch && (!watch.boundAtStart || watch.turnId !== liveTurn)) return true;
    const finalTurn = result.finalActivity?.turnId ?? null;
    return Boolean(finalTurn && liveTurn && finalTurn !== liveTurn);
  }

  rewatchLiveTurn(run: StageRunRow, completingSerial: number | null): void {
    const { store, host } = this.deps;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (fresh.auto_reject_parked === 1 || fresh.status !== "running") return;
    const watch = host.watch(fresh.id);
    if (completingSerial != null && watch && watch.serial !== completingSerial) return;
    if (completingSerial == null && watch?.boundAtStart && host.isTracked(fresh.id)) return;
    host.follow(fresh.id);
  }

  async mergedRunError(run: StageRunRow, reported: string | null): Promise<string | null> {
    const { observations, modelSwitch, host } = this.deps;
    const generation = host.turnGenerationOf(run.id);
    let agent: NormalizedAgent | null = null;
    if (run.connection_id && run.paseo_agent_id) {
      const answer = await observations.inspect(run.connection_id, run.paseo_agent_id);
      if (answer.ok) agent = answer.value;
    }
    if (!host.runStillOpen(run.id, "running", run.candidate_index, generation)) return null;
    const snapshot = agent?.lastError ?? null;
    const current = agent ? host.quotaFailureIsCurrent(run, agent) : false;
    return current && modelSwitch.faultMatches(snapshot, run.provider)
      ? snapshot
      : modelSwitch.faultMatches(reported, run.provider)
        ? reported
        : reported ?? (current ? snapshot : null);
  }

  failSession(run: StageRunRow, reason: PaseoSessionFailure, error = SESSION_FAILURE[reason]): void {
    this.clearUnreachable(run, "查证确认原运行不可继续。", false, true);
    this.failRun(run, error, reason === "invalid_workspace", reason);
    reconcileInboxNotificationTasks(this.deps.store, [run.task_id], { now: this.deps.host.stamp() });
  }

  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void {
    if (placement.workspaceInvalid) this.failSession(run, "invalid_workspace", placement.error);
    else this.failRun(run, placement.error);
  }

  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested = false, sessionFailure?: PaseoSessionFailure): void {
    const { store, bridge, host } = this.deps;
    const safe = redactSensitiveText(error, bridge.knownSecrets());
    const now = host.stamp();
    let failedTaskProjectId: string | null = null;
    const failed = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      if (!current || current.auto_reject_parked === 1 || TERMINAL_RUN_STATUS[current.status] === true) return null;
      const task = store.tasks.getTask(current.task_id);
      // 看板上的人工受阻只改 status。写成 failed 之前要记下，避免打回重做或 start 覆盖后直接结单。
      if (
        task
        && task.status === "blocked"
        && task.workflow_state !== "blocked"
        && task.workflow_state !== "failed"
      ) {
        store.collaboration.noteHumanBlock(current.task_id, now, "看板上的受阻在运行失败后保留，直到人把状态改离受阻。");
      }
      host.captureCachedUsage(current);
      store.runs.updateStageRun(current.id, { status: "error", error: safe, workspace_restore_suggested: workspaceRestoreSuggested ? 1 : 0,
        paseo_session_failure: sessionFailure ?? null, reuse_baseline_json: null, pending_switch_json: null, finished_at: now, updated_at: now });
      host.advanceTurnGeneration(current.id);
      store.auth.revokeRunTokens(current.id, now);
      store.tasks.updateTask(current.task_id, { workflow_state: "failed", status: "blocked", updated_at: now });
      host.activity(current.task_id, "stage_failed", safe);
      reconcileInboxNotificationTasks(store, [current.task_id], { now });
      failedTaskProjectId = task?.project_id ?? null;
      return current.id;
    });
    if (!failed) return;
    host.forgetRun(failed);
    host.settleLaunchingEvents();
    if (failedTaskProjectId) host.scheduleSlotDrain(failedTaskProjectId);
  }

  resumeRun(
    run: StageRunRow,
    follow = true,
    keepParkedMessage = false,
    deferReconcile = false,
    options?: { resetActiveClock?: boolean },
  ): void {
    const { store, host } = this.deps;
    if (run.auto_reject_parked === 1) return;
    const now = host.stamp();
    const task = store.tasks.getTask(run.task_id);
    if (!task || task.current_run_id !== run.id) return;
    store.transaction(() => {
      const freshRun = store.runs.getStageRun(run.id);
      const freshTask = store.tasks.getTask(run.task_id);
      if (!freshRun || !freshTask || freshTask.current_run_id !== freshRun.id || freshRun.auto_reject_parked === 1) return;
      // 人工在看板上标的受阻只写 status。目录重新 running，以及权限把 workflow_state 写成 blocked 后再恢复，都不能把这次受阻清掉。
      const humanHeld = host.humanBlockHeld(freshTask);
      // A late first binding can still be in `starting` until a live check.
      // A replacement already has a running origin, recorded before its respawn.
      const firstActivation = freshRun.status === "starting" && !parseHistory(freshRun.fallback_history_json).some(({ mode }) => mode === "respawn");
      const resetActiveClock = Boolean(options?.resetActiveClock)
        || freshRun.status !== "running"
        || freshTask.workflow_state === "blocked";
      const clearLastMessage = !keepParkedMessage && (freshRun.status === "awaiting_delivery" || freshRun.status === "waiting_human");
      store.runs.updateStageRun(freshRun.id, { status: "running", error: null, paseo_runtime_collected: 0,
        ...(clearLastMessage ? { last_message: null } : {}),
        ...(firstActivation ? { started_at: now } : {}),
        ...(resetActiveClock ? { active_running_since: now, timeout_escalated_at: null, timeout_snoozed_until: null } : {}),
        updated_at: now });
      store.tasks.updateTask(freshTask.id, {
        workflow_state: "running",
        ...(humanHeld ? {} : { status: "in_progress" as const }),
        updated_at: now,
      });
      if (!deferReconcile) reconcileInboxNotificationTasks(store, [freshTask.id], { now });
    });
    host.activity(run.task_id, "stage_resumed", "Paseo 里的代理继续运行，阶段恢复跟踪。");
    if (follow && !host.isTracked(run.id)) host.follow(run.id);
  }
}

function shiftClockForOutage(fresh: StageRunRow, now: string): { active_running_since?: string; timeout_snoozed_until?: string } {
  if (!fresh.paseo_unreachable_at || fresh.status !== "running") return {};
  const unreachableMs = Date.parse(fresh.paseo_unreachable_at);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(unreachableMs) || !Number.isFinite(nowMs)) return {};
  const outageMs = Math.max(0, nowMs - unreachableMs);
  if (outageMs === 0) return {};
  const patch: { active_running_since?: string; timeout_snoozed_until?: string } = {};
  const baseMs = Date.parse(fresh.active_running_since ?? fresh.started_at);
  if (Number.isFinite(baseMs)) {
    patch.active_running_since = new Date(Math.min(nowMs, baseMs + outageMs)).toISOString();
  }
  if (fresh.timeout_snoozed_until) {
    const snoozedMs = Date.parse(fresh.timeout_snoozed_until);
    if (Number.isFinite(snoozedMs) && snoozedMs > unreachableMs) {
      patch.timeout_snoozed_until = new Date(snoozedMs + outageMs).toISOString();
    }
  }
  return patch;
}