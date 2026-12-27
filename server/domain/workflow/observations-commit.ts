import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import type { PaseoSessionFailure, RuntimeInterruptedInfo } from "@shared/dto/workflow.js";
import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { isTaskClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { updateUsageHistory } from "../task-cost.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { ClosedTurnInspection, ObservationTarget, ObservationTicket, WaitReceipt, WorkflowObservation, WorkflowPaseoPort } from "../ports/paseo.js";
import type { CreationFlow } from "./creation.js";
import { classifyInterruptedTurn } from "./interrupted-tools.js";
import type { LateUsageSettlement } from "./late-usage-settlement.js";
import type { ModelSwitchFlow } from "./model-switch-flow.js";
import { parseHistory, parsePendingSwitch, reuseMessageId, type ReuseBaseline } from "./model-switch-state.js";
import {
  buildInterruptedAlert,
  consumeAgentErrorNote,
  directoryTerminalKey,
  isQuotaFailureCurrent,
  nextAgentNote,
  recoveryOutcomeText,
  verifyingFingerprint,
  type AgentNote,
  type TurnBaseline,
} from "./observation-notes.js";
import { OPEN_RUN_STATUS, observedPermissions } from "./rules.js";
import { TerminalCommit, type RunResult, type TerminalCommitHost } from "./terminal-commit.js";
import type { WorkspacePlacement } from "./workspace-placement.js";

// Post-observation commit: consumes normalized WorkflowObservations and commits
// local workflow transitions (park, resume, fail, deliver) via narrow host callbacks.
type Watch = { serial: number; turnId: string | null; boundAtStart: boolean; sawIdle?: boolean; wokeAfterIdle?: boolean };

export type ObservationsCommitHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  isLaunching(runId: string): boolean;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  reconcileRun(runId: string): Promise<void>;
  reportReconcile(error: unknown): void;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  turnGenerationOf(runId: string): number;
  runStillOpen(runId: string, status: StageRunRow["status"], candidateIndex: number, generation: number): boolean;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  humanBlockHeld(task: TaskRow): boolean;
  settleLaunchingEvents(): void;
  scheduleSlotDrain(projectId?: string): void;
  requestOutageDeliveryWake(run: StageRunRow, collected: boolean): Promise<boolean>;
  requestInterruptedResume(run: StageRunRow, agent: NormalizedAgent): Promise<void>;
  onObservedAgentState(run: StageRunRow, agent: NormalizedAgent): Promise<void>;
  activity(taskId: string, kind: string, body: string): void;
  stamp(): string;
};

export type ObservationsCommitDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  modelSwitch: ModelSwitchFlow;
  creation: CreationFlow;
  lateUsage: LateUsageSettlement;
  waitTimeoutMs: number;
  directoryRetryMs: number;
  host: ObservationsCommitHost;
};

export class ObservationsCommit {
  private readonly tracked = new Set<string>();
  // One waitForFinish belongs to one Paseo turn. Ownership is only the turnId
  // already visible when that wait started (boundAtStart). A later first sighting
  // is remembered so a different turn can replace the wait; it does not make the
  // in-flight receipt belong to that turn. The old completion must not clear the
  // replacement's tracked bit or park the run.
  private readonly watches = new Map<string, Watch>();
  private readonly agentNotes = new Map<string, AgentNote>();
  private readonly baselines = new Map<string, TurnBaseline>();
  private readonly unresolvedCommentProofs = new Map<string, string>();
  private readonly directoryTerminal = new Map<string, string>();
  private readonly verifyingBaselines = new Map<string, { generation: number; fingerprint: string }>();
  private readonly terminal: TerminalCommit;

  constructor(private readonly deps: ObservationsCommitDeps) {
    this.terminal = new TerminalCommit({
      store: deps.store,
      bridge: deps.bridge,
      observations: deps.observations,
      modelSwitch: deps.modelSwitch,
      directoryRetryMs: deps.directoryRetryMs,
      host: this.terminalHost(),
    });
  }

  private terminalHost(): TerminalCommitHost {
    return {
      ...this.deps.host,
      observedRun: (runId) => this.observedRun(runId),
      ownsObservation: (run, ticket) => this.ownsObservation(run, ticket),
      captureCachedUsage: (run) => this.captureCachedUsage(run),
      quotaFailureIsCurrent: (run, agent) => isQuotaFailureCurrent(this.baselines.get(run.id), run, agent),
      follow: (runId) => this.follow(runId),
      requestLiveCheck: (target, supersede) => { void this.requestLiveCheck(target, supersede); },
      isTracked: (runId) => this.tracked.has(runId),
      untrack: (runId) => {
        this.tracked.delete(runId);
      },
      watch: (runId) => this.watches.get(runId),
      agentNote: (connectionId, agentId) => this.agentNotes.get(`${connectionId}:${agentId}`),
      forgetAgentNote: (connectionId, agentId) => this.forgetAgentNote(connectionId, agentId),
    };
  }

  onObservation(event: WorkflowObservation): void | Promise<void> {
    const { store, observations, host } = this.deps;
    if (host.stopped()) return;
    switch (event.kind) {
      case "connection": {
        const { connectionId, generation, state } = event;
        if (state.ready && !observations.currentConnection(connectionId, generation)) return;
        this.deps.lateUsage.onConnection(connectionId, generation, state.ready);
        for (const run of store.runs.listStageRunsByStatus(["starting", "running", "awaiting_delivery", "waiting_human"])) {
          if (run.connection_id !== connectionId) continue;
          if (state.ready) {
            this.directoryTerminal.delete(run.id);
            this.verifyingBaselines.delete(run.id);
            if (!host.isLaunching(run.id)) observations.clearRetry(run.id);
            void host.reconcileRun(run.id).catch((error: unknown) => host.reportReconcile(error));
          } else {
            this.terminal.markUnreachable(run, state.reason ?? "连接尚未就绪。");
          }
        }
        if (state.ready || store.tasks.listTasks({ workflowState: "waiting_slot" }).length > 0
          || store.resources.listOpenRunsWithResumeIntent().length > 0) host.scheduleSlotDrain();
        return;
      }
      case "directory":
        if (observations.currentConnection(event.connectionId, event.generation)) this.onAgents(event.connectionId, event.generation, event.agents, event.first);
        return;
      case "retry": return host.reconcileRun(event.runId);
      case "wait": return this.commitWait(event);
      case "check": return this.commitCheck(event);
    }
  }

  isTracked(runId: string): boolean {
    return this.tracked.has(runId);
  }

  markUnreachable(run: StageRunRow, reason: string): void {
    this.terminal.markUnreachable(run, reason);
  }

  clearUnreachable(run: StageRunRow, outcome: string, once = false, deferReconcile = false): void {
    this.terminal.clearUnreachable(run, outcome, once, deferReconcile);
  }

  silenceUnreachable(run: StageRunRow): void {
    this.terminal.silenceUnreachable(run);
  }

  holdForRecovery(run: StageRunRow, reason: string, unreachable = true): void {
    this.terminal.holdForRecovery(run, reason, unreachable);
  }

  failSession(run: StageRunRow, reason: PaseoSessionFailure, error?: string): void {
    this.terminal.failSession(run, reason, error);
  }

  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void { this.terminal.failWorkspacePlacement(run, placement); }
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested = false, sessionFailure?: PaseoSessionFailure): void { this.terminal.failRun(run, error, workspaceRestoreSuggested, sessionFailure); }
  parkIdle(run: StageRunRow, collected = false, options?: { preserveOutageBlock?: boolean }): void { this.terminal.parkIdle(run, collected, options); }
  parkInterrupted(run: StageRunRow, info: RuntimeInterruptedInfo, activityKind?: "runtime_interrupted" | "runtime_interrupted_resume_failed", options?: { preserveOutageBlock?: boolean }): void { this.terminal.parkInterrupted(run, info, activityKind, options); }
  parkExecutionError(run: StageRunRow, error: string, options?: { preserveOutageBlock?: boolean }): void { this.terminal.parkExecutionError(run, error, options); }
  parkPermission(run: StageRunRow, message: string): void { this.terminal.parkPermission(run, message); }
  resumeRun(run: StageRunRow, follow = true, keepParkedMessage = false, deferReconcile = false, options?: { resetActiveClock?: boolean }): void { this.terminal.resumeRun(run, follow, keepParkedMessage, deferReconcile, options); }

  switchBaseline(runId: string): TurnBaseline | null {
    return this.baselines.get(runId) ?? null;
  }

  clearBaseline(runId: string): void {
    this.baselines.delete(runId);
  }

  forgetAgentNote(connectionId: string | null, agentId: string): void {
    this.agentNotes.delete(`${connectionId}:${agentId}`);
  }

  forgetRun(runId: string): void {
    this.tracked.delete(runId);
    this.watches.delete(runId);
    this.baselines.delete(runId);
    this.unresolvedCommentProofs.delete(runId);
    this.directoryTerminal.delete(runId);
    this.verifyingBaselines.delete(runId);
    const run = this.deps.store.runs.getStageRun(runId);
    if (run?.connection_id && run.paseo_agent_id) this.agentNotes.delete(`${run.connection_id}:${run.paseo_agent_id}`);
  }

  rememberBaseline(run: StageRunRow, error: string): void {
    const note = run.connection_id && run.paseo_agent_id ? this.agentNotes.get(`${run.connection_id}:${run.paseo_agent_id}`) : undefined;
    this.baselines.set(run.id, {
      turnId: note?.turnId ?? null,
      updatedAt: note?.updatedAt ?? this.deps.host.stamp(),
      lastError: error,
      switchCount: parseHistory(run.fallback_history_json).length,
    });
  }

  observationTarget(run: StageRunRow): ObservationTarget | null {
    if (!run.connection_id || !run.paseo_agent_id) return null;
    return { runId: run.id, connectionId: run.connection_id, agentId: run.paseo_agent_id,
      candidateIndex: run.candidate_index, turnGeneration: this.deps.host.turnGenerationOf(run.id) };
  }

  requestLiveCheck(target: ObservationTarget, supersede = false, finish?: WaitReceipt): Promise<void> {
    const { bridge, observations, directoryRetryMs, host } = this.deps;
    const beforeCheck = observations.ticket(target).check;
    const cached = bridge.cachedAgent(target.connectionId, target.agentId);
    const pending = observations.verify(target, supersede, finish);
    if (observations.ticket(target).check !== beforeCheck) {
      if (cached) this.verifyingBaselines.set(target.runId, { generation: observations.connectionGeneration(target.connectionId), fingerprint: verifyingFingerprint(cached) });
      else this.verifyingBaselines.delete(target.runId);
    }
    return pending.then((outcome) => {
      if (outcome === "not_ready" && !host.stopped()) observations.retry(target.runId, directoryRetryMs);
    });
  }

  observedRun(runId: string): StageRunRow | null {
    const { store } = this.deps;
    const run = store.runs.getStageRun(runId);
    if (!run || run.kind !== "agent" || run.auto_reject_parked === 1 || !OPEN_RUN_STATUS[run.status]) return null;
    const task = store.tasks.getTask(run.task_id);
    return task?.current_run_id === runId && task.workflow_state !== "waiting_slot" && !isTaskClosed(task) ? run : null;
  }

  ownsObservation(run: StageRunRow, ticket: ObservationTicket): boolean {
    return this.deps.observations.current(ticket) && this.matchesSessionBinding(run, ticket)
      && run.candidate_index === ticket.candidateIndex && this.deps.host.turnGenerationOf(run.id) === ticket.turnGeneration;
  }

  private matchesSessionBinding(run: StageRunRow, ticket: ObservationTarget): boolean {
    return this.deps.host.runOnCurrentEndpoint(run)
      && run.connection_id === ticket.connectionId && run.paseo_agent_id === ticket.agentId;
  }

  captureUsage(run: StageRunRow, usage: AgentUsageDto, updatedAt?: string, usageScopeKey?: string | null): void {
    const { store, host } = this.deps;
    const current = store.runs.getStageRun(run.id);
    if (!current || current.paseo_agent_id !== run.paseo_agent_id || current.connection_id !== run.connection_id
      || current.paseo_endpoint_generation !== run.paseo_endpoint_generation || !host.runOnCurrentEndpoint(current)
      || !OPEN_RUN_STATUS[current.status] || store.tasks.getTask(run.task_id)?.current_run_id !== current.id) return;
    const history = updateUsageHistory(current, { usage, updatedAt, observedAt: host.stamp(), usageScopeKey: usageScopeKey ?? null });
    if (history) store.runs.updateStageRun(current.id, { usage_json: history, updated_at: current.updated_at });
  }

  captureCachedUsage(run: StageRunRow): void {
    const { bridge } = this.deps;
    if (!run.connection_id || !run.paseo_agent_id) return;
    const snapshot = bridge.cachedAgent(run.connection_id, run.paseo_agent_id);
    if (snapshot?.lastUsage) this.captureUsage(run, snapshot.lastUsage, snapshot.updatedAt, snapshot.usageScopeKey ?? null);
  }

  prepareLateUsage(run: StageRunRow, status: "delivered" | "rejected") {
    return this.deps.lateUsage.prepare(run, status, this.agentNotes.get(`${run.connection_id}:${run.paseo_agent_id}`), this.watches.get(run.id)?.turnId);
  }

  private async commitWait({ ticket, serial, answer }: Extract<WorkflowObservation, { kind: "wait" }>): Promise<void> {
    const { observations, host } = this.deps;
    const run = this.observedRun(ticket.runId);
    if (!run) { if (answer.ok && answer.value.lastUsage) this.deps.lateUsage.onWaitHint(ticket, answer.value.lastUsage); return; }
    // Cumulative counters belong to the session binding, not to the check
    // sequence or to the prompt that happened to end. Execution still needs both.
    if (answer.ok && answer.value.lastUsage && this.matchesSessionBinding(run, ticket)
      && observations.currentConnection(ticket.connectionId, ticket.generation)) {
      this.captureUsage(run, answer.value.lastUsage, answer.value.usageUpdatedAt, answer.value.usageScopeKey ?? null);
    }
    if (!this.ownsObservation(run, ticket) || this.watches.get(run.id)?.serial !== serial) {
      // The wait already ended. A generation change used to return here without arming another
      // check, and the run stayed in `tracked`, so a later startup scan skipped it too.
      if (this.watches.get(run.id)?.serial === serial) {
        const woke = Boolean(this.watches.get(run.id)?.wokeAfterIdle);
        this.tracked.delete(run.id);
        const fresh = this.observedRun(run.id);
        if (fresh && host.runOnCurrentEndpoint(fresh) && (fresh.status === "starting" || fresh.status === "running")
          && !observations.verifying(fresh.id) && !observations.retryPending(fresh.id)) {
          if (!answer.ok) {
            this.terminal.holdForRecovery(fresh, answer.reason, answer.unreachable);
          } else {
            const cached = fresh.connection_id && fresh.paseo_agent_id ? this.deps.bridge.cachedAgent(fresh.connection_id, fresh.paseo_agent_id) : null;
            if (woke || !cached || !isAgentWaitingOnWork(cached) || cached.pendingPermissions.length > 0 || answer.value.status !== "idle" || (answer.value.waitingOn ?? 0) === 0) {
              const target = this.observationTarget(fresh);
              if (target) void this.requestLiveCheck(target);
            }
          }
        }
      }
      return;
    }
    if (!answer.ok) {
      await host.exclusive(run.id, async () => {
        if (host.stopped()) return;
        const fresh = this.observedRun(run.id);
        if (!fresh || !this.ownsObservation(fresh, ticket) || this.watches.get(run.id)?.serial !== serial) return;
        this.terminal.holdForRecovery(fresh, answer.reason, answer.unreachable);
      });
    } else if ((run.reuse_baseline_json || run.resource_resume_json) && answer.value.status !== "timeout") {
      await this.requestLiveCheck(ticket, false, answer.value);
    } else {
      await this.terminal.onTerminal(ticket, answer.value, serial);
    }
    if (!host.stopped() && this.watches.get(run.id)?.serial === serial) this.tracked.delete(run.id);
  }

  private async commitCheck({ ticket, answer, finish }: Extract<WorkflowObservation, { kind: "check" }>): Promise<void> {
    const { store, bridge, observations, modelSwitch, directoryRetryMs, host } = this.deps;
    let receipt: RunResult | null = null;
    let settlesStart = false;
    await host.exclusive(ticket.runId, async () => {
      if (host.stopped()) return;
      const run = this.observedRun(ticket.runId);
      if (!run) { if (answer.ok) this.deps.lateUsage.onCheck(ticket, answer.value); return; }
      if (answer.ok && answer.value?.id === ticket.agentId && answer.value.lastUsage && this.matchesSessionBinding(run, ticket)
        && observations.currentConnection(ticket.connectionId, ticket.generation)) {
        this.captureUsage(run, answer.value.lastUsage, answer.value.updatedAt, answer.value.usageScopeKey ?? null);
      }
      if (!this.ownsObservation(run, ticket)) {
        // A newer check suppresses another read only while that check or its retry is still
        // outstanding. A finished check whose retry was lost has to be replaced, or the outage sticks.
        const abandoned = Boolean(run.paseo_unreachable_at)
          && !observations.verifying(run.id) && !observations.retryPending(run.id);
        if (abandoned || !observations.newerCheck(ticket)) {
          const target = this.observationTarget(run);
          if (target && host.runOnCurrentEndpoint(run)) {
            void this.requestLiveCheck(target);
          }
        }
        return;
      }
      if (!answer.ok) {
        this.terminal.holdForRecovery(run, answer.reason, answer.unreachable);
        return;
      }
      const agent = answer.value;
      const stale = () => {
        const directory = bridge.cachedAgent(ticket.connectionId, ticket.agentId);
        return agent && directory && agent.updatedAt < directory.updatedAt;
      };
      if (stale()) {
        // A current request can still return a snapshot older than one already received.
        observations.retry(run.id, directoryRetryMs);
        return;
      }
      const pendingContinue = parsePendingSwitch(run.pending_switch_json);
      const parsedRes = parseResourceResumeJson(run.resource_resume_json);
      if (agent && !(parsedRes.ok && parsedRes.resume && parsedRes.resume.kind !== "switch_model")
        && pendingContinue?.transport === "continue" && pendingContinue.phase !== "intent") {
        await modelSwitch.settleObservedProviderContinue(run, agent, pendingContinue);
        return;
      }
      if (agent && this.needsCommentTurnProof(run, agent)) {
        const proof = await observations.openingPrompt(ticket.connectionId, agent, run.paseo_endpoint_generation ?? 0);
        const fresh = this.observedRun(run.id);
        if (host.stopped() || !fresh || !this.ownsObservation(fresh, ticket)) return;
        if (stale()) {
          if (!observations.newerCheck(ticket)) observations.retry(run.id, directoryRetryMs);
          return;
        }
        // A directory status alone does not distinguish a comment turn from a human resume.
        const messageId = proof.ok ? proof.value?.messageId : null;
        if (!messageId) {
          if (!observations.newerCheck(ticket)) observations.retry(run.id, directoryRetryMs);
          return;
        }
        if (observations.newerCheck(ticket)) return;
        this.unresolvedCommentProofs.delete(run.id);
        observations.clearRetry(run.id);
        if (store.collaboration.hasCommentTurnDispatch(fresh, messageId)) {
          observations.accept(ticket, agent);
          this.verifyingBaselines.delete(run.id);
          this.noteAgent(ticket.connectionId, agent, run.candidate_index, ticket.generation);
          return;
        }
      }
      const baseline = run.reuse_baseline_json ? JSON.parse(run.reuse_baseline_json) as ReuseBaseline : null;
      let turnId = agent?.activeTurn?.turnId ?? null;
      if (baseline && agent && !agent.archivedAt && agent.pendingPermissions.length === 0
        && (agent.status === "unknown" || (turnId && turnId === baseline.turnId))) {
        observations.retry(run.id, directoryRetryMs);
        return;
      }
      if (baseline && agent && !agent.archivedAt && !(agent.status === "closed" && agent.resumable === false)
        && (agent.status === "error" || agent.status === "idle" || agent.status === "closed" || agent.pendingPermissions.length > 0)) {
        // Authority over session status is not authority over which prompt
        // ended. Only the exact admitted dispatch may change this run's state.
        const messageId = baseline.messageId ?? (run.spawn_nonce && reuseMessageId(run.id, run.spawn_nonce));
        const proof = messageId && run.paseo_endpoint_generation != null
          ? await observations.matchPromptTurn(ticket.connectionId, ticket.agentId, messageId,
            { kind: "observed", previousTurnId: baseline.turnId, snapshot: agent }, run.paseo_endpoint_generation)
          : null;
        const fresh = this.observedRun(run.id);
        if (host.stopped() || !fresh || !this.ownsObservation(fresh, ticket)) return;
        if (!proof?.ok || !proof.value || stale()) {
          observations.retry(run.id, directoryRetryMs);
          return;
        }
        turnId = proof.value;
        store.runs.updateStageRun(run.id, { reuse_baseline_json: null, updated_at: host.stamp() });
      }
      observations.clearRetry(run.id);
      if (!agent) return this.terminal.failSession(run, "missing");
      if (agent.archivedAt) return this.terminal.failSession(run, "archived");
      if (agent.status === "closed" && agent.resumable === false) return this.terminal.failSession(run, "not_resumable");
      const currentTask = store.tasks.getTask(run.task_id);
      const keepOutage = Boolean(run.outage_delivery_blocked_at)
        && run.external_session !== 1
        && run.auto_reject_parked !== 1
        && host.runOnCurrentEndpoint(run)
        && agent.pendingPermissions.length === 0
        && agent.status !== "error"
        && !agent.archivedAt
        && !(agent.status === "closed" && agent.resumable === false)
        && Boolean(currentTask && !host.humanBlockHeld(currentTask));
      const waitingOnWork = isAgentWaitingOnWork(agent);
      const interruptedCandidate = agent.status === "closed"
        && (run.status === "running" || (run.status === "starting" && run.paseo_agent_id != null))
        && agent.pendingPermissions.length === 0
        && !waitingOnWork
        && !keepOutage;
      let inspectedTurn: ClosedTurnInspection | null = null;
      if (interruptedCandidate) {
        const inspection = await observations.inspectClosedTurn(ticket.connectionId, agent, run.paseo_endpoint_generation ?? 0);
        const fresh = this.observedRun(run.id);
        if (host.stopped() || !fresh || !this.ownsObservation(fresh, ticket)) return;
        if (stale()) {
          if (!observations.newerCheck(ticket)) observations.retry(run.id, directoryRetryMs);
          return;
        }
        if (!inspection.ok) {
          this.terminal.holdForRecovery(fresh, inspection.reason, inspection.unreachable);
          return;
        }
        if (inspection.value.kind === "retry") {
          if (!observations.newerCheck(ticket)) observations.retry(run.id, directoryRetryMs);
          return;
        }
        inspectedTurn = inspection.value;
      }
      settlesStart = run.status === "starting";
      const clearedUnreachable = Boolean(run.paseo_unreachable_at);
      const hadPendingPermission = observedPermissions(store, run).length > 0;
      this.terminal.clearUnreachable(run, recoveryOutcomeText(agent, waitingOnWork), false, true);
      if (run.outage_delivery_blocked_at && !keepOutage) this.terminal.clearOutageDeliveryBlock(run);
      observations.accept(ticket, agent);
      this.verifyingBaselines.delete(run.id);
      if (run.connection_id) this.noteAgent(run.connection_id, agent, run.candidate_index, ticket.generation);
      const pending = agent.pendingPermissions[0];
      const lastMessage = finish && !finish.finalActivity && finish.status === agent.status
        && (finish.turnId === turnId || (!baseline && finish.turnId == null)) && (finish.status !== "error" || finish.error === agent.lastError)
        ? finish.lastMessage : null;
      if (pending) {
        this.terminal.clearOutageDeliveryBlock(run);
        this.terminal.resumeRun(run, false, false, true);
        this.terminal.parkPermission(run, pending.title ?? "需要人在 Paseo 里处理权限。");
        this.follow(run.id);
      } else if (agent.status === "error") {
        this.terminal.clearOutageDeliveryBlock(run);
        receipt = { status: "error", error: agent.lastError, lastMessage, turnId };
      } else if (waitingOnWork) {
        if (run.paseo_unreachable_at || run.status !== "running" || currentTask?.workflow_state === "blocked" || hadPendingPermission) {
          this.terminal.resumeRun(run, false, false, false, hadPendingPermission ? { resetActiveClock: true } : undefined);
        }
      } else if (agent.status === "closed") {
        if (inspectedTurn?.kind === "finished") {
          const finishedReply = inspectedTurn.lastMessage?.trim()
            ? redactSensitiveText(inspectedTurn.lastMessage, bridge.knownSecrets()) : null;
          if (!run.last_message?.trim() && finishedReply) {
            store.runs.updateStageRun(run.id, { last_message: finishedReply, updated_at: host.stamp() });
          }
          this.terminal.parkIdle(run, true);
        } else if (inspectedTurn?.kind === "unverified") {
          this.terminal.parkInterrupted(run, buildInterruptedAlert(run, "unverified_timeline", null, null, host.stamp()));
        } else if (inspectedTurn?.kind === "interrupted") {
          const verdict = classifyInterruptedTurn(inspectedTurn);
          if (verdict.safe) {
            await this.terminal.resumeInterrupted(run, agent);
          } else {
            const toolName = redactSensitiveText(verdict.toolName, bridge.knownSecrets()).slice(0, 80);
            const detail = redactSensitiveText(verdict.detail, bridge.knownSecrets()).slice(0, 160);
            this.terminal.parkInterrupted(run, buildInterruptedAlert(run, "unsafe_tool", toolName, detail, host.stamp()));
          }
        } else if (!(await this.terminal.wakeBlockedOutageDelivery(run, true))) {
          this.terminal.parkIdle(run, true);
        }
      } else if (agent.status === "idle") {
        if (lastMessage) store.runs.updateStageRun(run.id, { last_message: redactSensitiveText(lastMessage, bridge.knownSecrets()), updated_at: host.stamp() });
        if (!(await this.terminal.wakeBlockedOutageDelivery(run, false))
          && (run.status !== "awaiting_delivery" || run.paseo_unreachable_at)) this.terminal.parkIdle(run);
      } else {
        if (run.paseo_unreachable_at || run.status !== "running" || currentTask?.workflow_state === "blocked" || hadPendingPermission) {
          this.terminal.resumeRun(run, false, false, false, hadPendingPermission ? { resetActiveClock: true } : undefined);
        }
        this.follow(run.id);
      }
      const freshAfterState = store.runs.getStageRun(run.id);
      if (freshAfterState?.resource_resume_json) await host.onObservedAgentState(freshAfterState, agent);
      if (!host.stopped() && clearedUnreachable && !receipt) reconcileInboxNotificationTasks(store, [run.task_id], { now: host.stamp() });
    });
    if (receipt) {
      await this.terminal.onTerminal(ticket, receipt, null, true);
      if (!host.stopped()) {
        const reconciledRun = store.runs.getStageRun(ticket.runId);
        if (reconciledRun) reconcileInboxNotificationTasks(store, [reconciledRun.task_id], { now: host.stamp() });
      }
    }
    if (settlesStart && !host.stopped()) host.settleLaunchingEvents();
  }

  followCreated(runId: string): void {
    const run = this.observedRun(runId);
    if (run?.paseo_unreachable_at) {
      const target = this.observationTarget(run);
      if (target) void this.requestLiveCheck(target);
    } else {
      this.follow(runId);
    }
  }

  primeAttachedAgent(connectionId: string, agent: NormalizedAgent, candidateIndex = 0): void {
    const cached = this.deps.bridge.cachedAgent(connectionId, agent.id);
    const generation = this.deps.observations.connectionGeneration(connectionId);
    if (cached && cached.updatedAt >= agent.updatedAt) {
      this.noteAgent(connectionId, cached, candidateIndex, generation);
      return;
    }
    this.deps.bridge.acceptWorkflowObservation(connectionId, agent);
    this.noteAgent(connectionId, agent, candidateIndex, generation);
  }

  verifyAttachedWaiting(runId: string): void {
    const run = this.observedRun(runId);
    if (!run) return;
    const target = this.observationTarget(run);
    if (target) void this.requestLiveCheck(target);
  }

  private follow(runId: string): void {
    const { store, observations, host } = this.deps;
    if (host.stopped()) return;
    const run = store.runs.getStageRun(runId);
    if (!run?.paseo_agent_id || !run.connection_id || run.status !== "running" || !host.runOnCurrentEndpoint(run)
      || !observations.ready(run.connection_id)) return;
    this.followTurn(runId, run.connection_id, run.paseo_agent_id, run.candidate_index, host.turnGenerationOf(runId));
  }

  private followTurn(
    runId: string,
    connectionId: string,
    agentId: string,
    expectedCandidateIndex: number,
    expectedGeneration: number,
  ): void {
    const { observations } = this.deps;
    const serial = (this.watches.get(runId)?.serial ?? 0) + 1;
    const turnId = this.agentNotes.get(`${connectionId}:${agentId}`)?.turnId ?? null;
    this.watches.set(runId, { serial, turnId, boundAtStart: turnId != null });
    this.tracked.add(runId);
    observations.wait({ runId, connectionId, agentId, candidateIndex: expectedCandidateIndex, turnGeneration: expectedGeneration }, serial, this.deps.waitTimeoutMs);
  }

  private onAgents(connectionId: string, generation: number, agents: NormalizedAgent[], first: boolean): void {
    const { store, observations, creation, lateUsage } = this.deps;
    if (lateUsage.hasPendingForConnection(connectionId)) lateUsage.onDirectoryAgents(connectionId, generation, agents);
    creation.claimDirectoryStarts(connectionId, agents);
    const openRuns = store.runs.listOpenCurrentRunsForConnection(connectionId);
    if (openRuns.length === 0) return;
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const runByAgentId = new Map<string, StageRunRow>();
    for (const candidate of openRuns) {
      if (candidate.paseo_agent_id && !runByAgentId.has(candidate.paseo_agent_id)) {
        runByAgentId.set(candidate.paseo_agent_id, candidate);
      }
      if (candidate.status === "waiting_timer" || !candidate.paseo_agent_id) continue;
      const run = this.observedRun(candidate.id);
      if (!run || !this.deps.host.runOnCurrentEndpoint(run)) continue;
      const target = this.observationTarget(run);
      if (!target) continue;
      const agent = byId.get(target.agentId);
      const needsCheck = directoryTerminalKey(agent);
      const key = needsCheck ? `${generation}:${needsCheck}` : null;
      const abandoned = Boolean(run.paseo_unreachable_at)
        && !observations.verifying(run.id) && !observations.retryPending(run.id);
      if (key && (this.directoryTerminal.get(run.id) !== key || abandoned)) {
        this.directoryTerminal.set(run.id, key);
        void this.requestLiveCheck(target, !first);
      } else if (!key && this.directoryTerminal.delete(run.id) && observations.verifying(run.id)) {
        void this.requestLiveCheck(target, true);
      }
    }
    if (runByAgentId.size === 0) return;
    const connection = store.connections.getConnection(connectionId);
    for (const agent of agents) {
      const run = runByAgentId.get(agent.id);
      if (!run || !sameEndpoint(run, connection)) continue;
      if (agent.lastUsage && this.observedRun(run.id)) this.captureUsage(run, agent.lastUsage, agent.updatedAt, agent.usageScopeKey ?? null);
      if (agent.archivedAt || agent.status === "closed") continue;
      const target = this.observationTarget(run);
      if (!target) continue;
      if (this.needsCommentTurnProof(run, agent)) {
        const fingerprint = `${agent.status}\0${agent.updatedAt}\0${agent.activeTurn?.turnId ?? ""}\0${agent.waitingOn ?? 0}\0${agent.pendingPermissions.map((permission) => permission.id).join(",")}`;
        const changed = this.noteAgent(connectionId, agent, run.candidate_index, generation);
        const unresolved = this.unresolvedCommentProofs.get(run.id) === fingerprint;
        if (changed || (unresolved && !observations.verifying(run.id))) {
          this.unresolvedCommentProofs.set(run.id, fingerprint);
          observations.clearRetry(run.id);
          void this.requestLiveCheck(target, changed);
        }
        continue;
      }
      if (observations.verifying(run.id)) {
        const fingerprint = verifyingFingerprint(agent);
        const baseline = this.verifyingBaselines.get(run.id);
        if (!baseline || baseline.generation !== generation) {
          this.verifyingBaselines.set(run.id, { generation, fingerprint });
          if (!first) {
            this.noteAgent(connectionId, agent, run.candidate_index, generation);
            void this.requestLiveCheck(target, true);
          }
          continue;
        }
        if (baseline.fingerprint !== fingerprint) {
          this.verifyingBaselines.set(run.id, { generation, fingerprint });
          this.noteAgent(connectionId, agent, run.candidate_index, generation);
          void this.requestLiveCheck(target, true);
        }
        continue;
      }
      this.verifyingBaselines.delete(run.id);
      if (run.paseo_unreachable_at) {
        // Directory rows can only ask for a live check. They must not clear the outage themselves.
        if (!observations.retryPending(run.id)) void this.requestLiveCheck(target);
        continue;
      }
      const ticket = observations.ticket(target);
      this.backfillWorkspace(run, agent, connection.endpoint_generation);
      if (run.auto_reject_parked === 1) continue;
      const previousNote = this.agentNotes.get(`${connectionId}:${agent.id}`);
      const noteChanged = this.noteAgent(connectionId, agent, run.candidate_index, generation);
      const waitingOn = agent.waitingOn ?? 0;
      const idleWaitingZero = run.status === "running"
        && agent.status === "idle"
        && agent.pendingPermissions.length === 0
        && waitingOn === 0;
      const waitingDropped = (previousNote?.waitingOn ?? 0) > 0 && waitingOn === 0;
      if (!noteChanged) {
        if (!this.tracked.has(run.id)) this.observeLiveTurn(run, agent);
        if (idleWaitingZero && !this.tracked.has(run.id)) void this.requestLiveCheck(target);
        continue;
      }
      if (run.reuse_baseline_json && (agent.status === "error" || agent.status === "idle" || agent.pendingPermissions.length > 0)) {
        void this.requestLiveCheck(target);
        continue;
      }
      const note = this.agentNotes.get(`${connectionId}:${agent.id}`);
      this.observeLiveTurn(run, agent);
      const task = store.tasks.getTask(run.task_id);
      if (this.trackParkedAgent(run, agent, ticket, note)) continue;
      if (agent.pendingPermissions.length > 0) {
        if (run.status !== "running" && run.status !== "waiting_human") continue;
        const title = agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。";
        void this.terminal.onTerminal(ticket, { status: "permission", error: title, lastMessage: null }, null, true, note);
        continue;
      }
      if (task?.workflow_state === "blocked" && run.status === "running" && agent.status !== "error") {
        this.terminal.resumeRun(run, agent.status !== "idle" && !isAgentWaitingOnWork(agent));
        if (idleWaitingZero && (waitingDropped || !this.tracked.has(run.id))) void this.requestLiveCheck(target);
        continue;
      }
      if (agent.status === "error") {
        if (this.deps.modelSwitch.faultMatches(agent.lastError, run.provider) && !isQuotaFailureCurrent(this.baselines.get(run.id), run, agent)) continue;
        void this.terminal.onTerminal(
          ticket,
          { status: "error", error: agent.lastError, lastMessage: null, turnId: agent.activeTurn?.turnId ?? null },
          null,
          true,
          note,
        );
        continue;
      }
      if (idleWaitingZero && (waitingDropped || !this.tracked.has(run.id))) {
        void this.requestLiveCheck(target);
      }
    }
  }

  private needsCommentTurnProof(run: StageRunRow, agent: NormalizedAgent): boolean {
    return (run.status === "awaiting_delivery" || run.status === "waiting_human")
      && !agent.archivedAt && agent.status !== "closed"
      && (agent.status !== "idle" || agent.pendingPermissions.length > 0 || (agent.waitingOn ?? 0) > 0)
      && this.deps.store.collaboration.hasCommentTurnDispatch(run);
  }

  private trackParkedAgent(run: StageRunRow, agent: NormalizedAgent, ticket: ObservationTicket, note: AgentNote | undefined): boolean {
    if (run.kind !== "agent") return false;
    if (run.status !== "awaiting_delivery" && run.status !== "waiting_human") return false;
    if (agent.pendingPermissions.length > 0) {
      this.terminal.resumeRun(run, true, false, true);
      if (run.resource_resume_json) {
        this.deps.host.track(this.deps.host.exclusive(run.id, () => this.deps.host.onObservedAgentState(run, agent)));
      }
      const title = agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。";
      void this.terminal.onTerminal(ticket, { status: "permission", error: title, lastMessage: null }, null, true, note)
        .catch((err: unknown) => this.deps.host.reportReconcile(err))
        .finally(() => {
          if (!this.deps.host.stopped()) reconcileInboxNotificationTasks(this.deps.store, [run.task_id], { now: this.deps.host.stamp() });
        });
      return true;
    }
    if (agent.status === "running") {
      this.terminal.resumeRun(run);
      if (run.resource_resume_json) {
        this.deps.host.track(this.deps.host.exclusive(run.id, () => this.deps.host.onObservedAgentState(run, agent)));
      }
      return true;
    }
    if (isAgentWaitingOnWork(agent)) {
      this.terminal.resumeRun(run, false);
      if (run.resource_resume_json) {
        this.deps.host.track(this.deps.host.exclusive(run.id, () => this.deps.host.onObservedAgentState(run, agent)));
      }
      return true;
    }
    if (agent.status === "error") {
      if (this.deps.modelSwitch.faultMatches(agent.lastError, run.provider) && !isQuotaFailureCurrent(this.baselines.get(run.id), run, agent)) return true;
      void this.terminal.onTerminal(
        ticket,
        { status: "error", error: agent.lastError, lastMessage: null, turnId: agent.activeTurn?.turnId ?? null },
        null,
        true,
        note,
      );
      return true;
    }
    return true;
  }

  private observeLiveTurn(run: StageRunRow, agent: NormalizedAgent): void {
    if (run.status !== "running") return;
    const watch = this.watches.get(run.id);
    if (agent.status === "idle" && this.tracked.has(run.id) && watch) {
      watch.sawIdle = true;
      return;
    }
    const live = agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions.length > 0;
    if (!live) return;
    if (!this.tracked.has(run.id)) {
      this.follow(run.id);
      return;
    }
    if (!watch) return;
    if (watch.sawIdle) watch.wokeAfterIdle = true;
    const turnId = agent.activeTurn?.turnId ?? null;
    if (!turnId) return;
    if (watch.turnId === null) {
      watch.turnId = turnId;
      return;
    }
    if (watch.turnId === turnId) return;
    this.follow(run.id);
  }

  private backfillWorkspace(run: StageRunRow, agent: NormalizedAgent, endpointGeneration: number): void {
    const { store, host } = this.deps;
    if (run.paseo_workspace_id?.trim()) return;
    const workspaceId = agent.workspaceId?.trim() ?? "";
    if (!workspaceId) return;
    store.runs.updateStageRun(run.id, { ...spawnWorkspaceBinding(run, workspaceId), paseo_endpoint_generation: endpointGeneration, updated_at: host.stamp() });
  }

  private noteAgent(connectionId: string, agent: NormalizedAgent, candidateIndex: number, generation: number): boolean {
    const key = `${connectionId}:${agent.id}`;
    const next = nextAgentNote(this.agentNotes.get(key), agent, candidateIndex, generation);
    if (!next) return false;
    this.agentNotes.set(key, next);
    return true;
  }

  consumeAgentError(run: StageRunRow, error: string): void {
    if (!run.connection_id || !run.paseo_agent_id) return;
    const key = `${run.connection_id}:${run.paseo_agent_id}`;
    this.agentNotes.set(key, consumeAgentErrorNote(this.agentNotes.get(key), error, run.candidate_index, this.deps.host.stamp()));
  }
}