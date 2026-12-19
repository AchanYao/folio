import { randomBytes } from "node:crypto";
import type { ModelCandidate, NormalizedAgent } from "@shared/dto/connection.js";
import { effectiveWorktreeEnabled } from "../../project-fields.js";
import { stageEnvMissingText, type StageEnvGap } from "../../stage-env.js";
import type { FolioStore } from "../../store/index.js";
import { isUnreconciledRun, taskBodyHash, type StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { rememberModelSwitchEvent } from "../../model-switch.js";
import { updateUsageHistory } from "../task-cost.js";
import { isTaskClosed } from "../task-closure.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { CommandOutcome, CreatedAgent, WorkflowPaseoPort } from "../ports/paseo.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import { handoffFromPendingSwitch, parseHistory, parsePendingSwitch, respawnHistory, type PendingSwitch } from "./model-switch-state.js";
import { MAX_CREATE_RETRIES, RETARGETED_RUN, stagePromptRecord, UNRECONCILED_SPAWN_KIND, workspaceLost, type StageMaterial } from "./rules.js";
import { CreationLedgerFlow, DEFAULT_CREATE_CONFIRM_DELAYS_MS, matchSpawn, type CreationLedgerHost } from "./creation-ledger.js";
import { CreationWorkspace } from "./creation-workspace.js";
import { CreateSwitchFlow } from "./create-switch.js";
import { workspaceSpawnFields, type WorkspacePlacement } from "./workspace-placement.js";

// Delegated create dispatch: the durable spawn nonce, the receipt binding, the
// directory claim that follows a reconnect, and the startup recovery that lands a
// create whose answer was lost. The engine owns the launch lock and every mutable
// collection; this collaborator only asks for the narrow actions in CreationHost.

const UNRECONCILED_SPAWN_BODY = "重启后暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账；如确认远端未启动，可打回重做。";

export type CreationHost = {
  stopped(): boolean;
  isLaunching(runId: string): boolean;
  lockRun(runId: string): void;
  unlockRun(runId: string): void;
  candidates(stage: TaskStageRow): ModelCandidate[];
  stageEnvGaps(stage: TaskStageRow, project: ProjectRow): StageEnvGap[];
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  observedRun(runId: string): StageRunRow | null;
  humanBlockHeld(task: TaskRow): boolean;
  requireTask(taskId: string): TaskRow;
  deferredToken(runId: string): string | undefined;
  setDeferredToken(runId: string, token: string): void;
  clearDeferredToken(runId: string): void;
  incrementMissingStartProbe(runId: string): number;
  clearMissingStartProbes(runId: string): void;
  advanceTurnGeneration(runId: string): void;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  forgetRun(runId: string): void;
  reconcileReuse(run: StageRunRow, connectionId: string): Promise<void>;
  tryStageAgentReuse(
    task: TaskRow, stage: TaskStageRow, run: StageRunRow, selected: ModelCandidate,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number, token: string,
  ): Promise<{ token: string } | null>;
  reusesExistingWorkspace(task: TaskRow, stage: TaskStageRow): boolean;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch, respawn?: boolean, countRetry?: boolean): Promise<void>;
  materializeStage(
    task: TaskRow, stage: TaskStageRow, project: ProjectRow, actor: { kind: "system"; name: string }, now: string,
    queueWithoutRun: boolean, pinnedConnectionId?: string, rejectionJson?: string | null,
  ): StageMaterial | null;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  drainIfYielded(taskId: string): Promise<void>;
  drainWaitingSlots(projectId: string): Promise<void>;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  failSession(run: StageRunRow, reason: "archived" | "missing" | "not_resumable" | "invalid_workspace", error?: string): void;
  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  clearUnreachable(run: StageRunRow, outcome: string, once?: boolean): void;
  silenceUnreachable(run: StageRunRow): void;
  settleLaunchingEvents(): void;
  settleLaunchingExternalEvents(taskId: string, outcome: "started"): void;
  followCreated(runId: string): void;
  reportReconcile(error: unknown): void;
  activity(taskId: string, kind: string, body: string): void;
  stamp(): string;
};

export type CreationDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  agentBaseUrl: string;
  directoryRetryMs: number;
  missingStartRetries?: number;
  createConfirmDelaysMs?: number[];
  host: CreationHost;
};

export class CreationFlow {
  private readonly workspace: CreationWorkspace;
  private readonly ledger: CreationLedgerFlow;
  private readonly createSwitch: CreateSwitchFlow;
  private readonly missingStartRetries: number;

  constructor(private readonly deps: CreationDeps) {
    const { store, bridge, observations, agentBaseUrl, createConfirmDelaysMs, host } = deps;
    this.missingStartRetries = deps.missingStartRetries ?? 2;
    this.createSwitch = new CreateSwitchFlow({
      store,
      bridge,
      stamp: () => host.stamp(),
      host: {
        stopped: () => host.stopped(),
        isLaunching: (runId) => host.isLaunching(runId),
        candidates: (stage) => host.candidates(stage),
        runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
        clearDeferredToken: (runId) => host.clearDeferredToken(runId),
        clearMissingStartProbes: (runId) => host.clearMissingStartProbes(runId),
        failRun: (run, error, workspaceRestoreSuggested) => host.failRun(run, error, workspaceRestoreSuggested),
        activity: (taskId, kind, body) => host.activity(taskId, kind, body),
        continuePendingSwitch: (run, stage, task, pending) => {
          void host.continuePendingSwitch(run, stage, task, pending).catch((error: unknown) => host.reportReconcile(error));
        },
      },
    });
    this.workspace = new CreationWorkspace({
      store,
      observations,
      agentBaseUrl,
      host: {
        stopped: () => host.stopped(),
        stamp: () => host.stamp(),
        activity: (taskId, kind, body) => host.activity(taskId, kind, body),
        runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
        failRun: (run, error, workspaceRestoreSuggested) => host.failRun(run, error, workspaceRestoreSuggested),
        requireTask: (taskId) => host.requireTask(taskId),
        issueToken: (run, stage, now) => host.issueToken(run, stage, now),
        setDeferredToken: (runId, token) => host.setDeferredToken(runId, token),
        resumeDeferredSpawn: (run, fallbackToken) => {
          void this.spawnAgent(run, host.deferredToken(run.id) ?? fallbackToken)
            .catch((error: unknown) => host.reportReconcile(error));
        },
        continuePendingSwitch: (run, stage, task, pending) => {
          void host.continuePendingSwitch(run, stage, task, pending).catch((error: unknown) => host.reportReconcile(error));
        },
      },
    });
    this.ledger = new CreationLedgerFlow({
      store,
      bridge,
      observations,
      createConfirmDelaysMs: createConfirmDelaysMs?.length ? createConfirmDelaysMs : DEFAULT_CREATE_CONFIRM_DELAYS_MS,
      host: this.ledgerHost(),
    });
  }

  private ledgerHost(): CreationLedgerHost {
    const { host } = this.deps;
    return {
      stopped: () => host.stopped(),
      isLaunching: (runId) => host.isLaunching(runId),
      runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
      runOnCurrentEndpoint: (run) => host.runOnCurrentEndpoint(run),
      stamp: () => host.stamp(),
      markUnreachable: (run, reason) => host.markUnreachable(run, reason),
      holdForRecovery: (run, reason, unreachable) => host.holdForRecovery(run, reason, unreachable),
      clearUnreachable: (run, outcome, once) => host.clearUnreachable(run, outcome, once),
      noteUnreconciledSpawn: (run, body) => this.noteUnreconciledSpawn(run, body),
      adoptMatchedStart: (run, found) => this.adoptMatchedStart(run, found),
      bindStartedAgent: (run, agentId, title, binding, found) => this.bindStartedAgent(run, agentId, title, binding, found),
      failSession: (run, reason, error) => host.failSession(run, reason, error),
      failRun: (run, error, workspaceRestoreSuggested) => host.failRun(run, error, workspaceRestoreSuggested),
      handleCreateRejected: (run, reason) => this.createSwitch.handleRejected(run, reason),
      resolveSharedWorkspace: (task, stage, run) => this.workspace.resolveSharedWorkspace(task, stage, run),
      schedulePlainFallback: (run, workspaceId, reason) => this.workspace.schedulePlainFallback(run, workspaceId, reason),
      continuePendingSwitch: (run, stage, task, pending, respawn, countRetry) => host.continuePendingSwitch(run, stage, task, pending, respawn, countRetry),
      respawnSpawn: (run) => this.spawnAgent(run, this.deps.host.deferredToken(run.id) ?? "", true),
      reportReconcile: (error) => host.reportReconcile(error),
    };
  }

  async recoverStarting(run: StageRunRow, connectionId: string): Promise<void> {
    const { store, observations, host } = this.deps;
    if (host.stopped()) return;
    if (run.reuse_dispatch_json) {
      await host.reconcileReuse(run, connectionId);
      return;
    }
    const stage = store.workflow.getTaskStage(run.task_stage_id);
    const task = store.tasks.getTask(run.task_id);
    if (!stage || !task) {
      host.failRun(run, "阶段已经不在，无法对账这次运行。");
      return;
    }
    const deferred = host.deferredToken(run.id);
    const directPending = parsePendingSwitch(run.pending_switch_json);
    if (!run.spawn_nonce && (deferred || run.paseo_unreachable_at || task.reuse_stage_agent === 1
      || (directPending && directPending.transport !== "continue"))) {
      if (directPending) {
        await host.continuePendingSwitch(run, stage, task, directPending);
        return;
      }
      const token = deferred ?? store.transaction(() => {
        store.auth.revokeRunTokens(run.id, host.stamp());
        return host.issueToken(run, stage, host.stamp());
      });
      host.setDeferredToken(run.id, token);
      await this.spawnAgent(run, token);
      return;
    }
    const answer = await observations.directory(connectionId);
    if (host.stopped() || !host.runIsCurrent(run.id, "starting", run.candidate_index)) return;
    if (!answer.ok) {
      host.holdForRecovery(store.runs.getStageRun(run.id) ?? run, answer.reason, answer.unreachable);
      return;
    }
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (fresh.spawn_nonce !== run.spawn_nonce || fresh.connection_id !== connectionId || host.isLaunching(fresh.id)) return;
    if (fresh.spawn_nonce && !host.runOnCurrentEndpoint(fresh)) {
      host.markUnreachable(fresh, RETARGETED_RUN);
      return;
    }
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const remote = matchSpawn(answer.value, fresh, pending);
    const tokens = store.auth.activeRunTokens(fresh.id);
    const tokenOk = pending ? tokens.some((row) => row.id === pending.newTokenId) : tokens.length > 0;
    if (remote) {
      if (tokenOk) this.adoptMatchedStart(fresh, remote);
      return;
    }
    if (!remote && tokenOk) {
      if (isUnreconciledRun(fresh)) {
        host.silenceUnreachable(fresh);
        observations.clearRetry(fresh.id);
        return;
      }
      if (!fresh.spawn_nonce && !pending) {
        observations.clearRetry(fresh.id);
        host.clearMissingStartProbes(fresh.id);
        const token = store.transaction(() => {
          store.auth.revokeRunTokens(fresh.id, host.stamp());
          return host.issueToken(fresh, stage, host.stamp());
        });
        host.setDeferredToken(fresh.id, token);
        await this.spawnAgent(fresh, token);
        return;
      }
      const seen = host.incrementMissingStartProbe(fresh.id);
      if (seen < this.missingStartRetries) {
        observations.retry(fresh.id, this.deps.directoryRetryMs);
        return;
      }
      observations.clearRetry(fresh.id);
      await this.ledger.reconcileMissingSpawn(fresh);
      return;
    }
    host.clearMissingStartProbes(fresh.id);
    if (!remote && pending) {
      await host.continuePendingSwitch(fresh, stage, task, pending);
      return;
    }
    const prepared = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      const freshTask = current ? store.tasks.getTask(current.task_id) : null;
      const freshStage = current ? store.workflow.getTaskStage(current.task_stage_id) : null;
      const project = freshTask ? store.tasks.getProject(freshTask.project_id) : null;
      if (!current || !freshTask || !freshStage || !project) return null;
      if (current.status !== "starting" || freshTask.current_run_id !== current.id) return null;
      const now = host.stamp();
      store.auth.revokeRunTokens(current.id, now);
      store.runs.updateStageRun(current.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
      host.advanceTurnGeneration(current.id);
      host.forgetRun(current.id);
      // Stay on this run's host. A later project default must not receive the rebuilt agent.
      return host.materializeStage(
        freshTask,
        freshStage,
        project,
        { kind: "system", name: "Folio" },
        now,
        false,
        current.connection_id || connectionId,
        current.rejection_json ?? null,
      );
    });
    if (prepared?.kind === "human") return;
    if (!prepared || prepared.kind === "queued") {
      await host.drainIfYielded(run.task_id);
      return;
    }
    if (prepared.kind === "agent") {
      await this.spawnAgent(prepared.run, prepared.token);
      return;
    }
    if (prepared.run.wake_at && prepared.run.wake_at <= host.stamp()) {
      await host.deliverDueDelay(prepared.run.task_id, prepared.run.id);
    }
  }

  adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean {
    const connection = run.connection_id ? this.deps.store.connections.getConnection(run.connection_id) : null;
    if (!sameEndpoint(run, connection) || matchSpawn([found], run, parsePendingSwitch(run.pending_switch_json))?.id !== found.id) return false;
    return this.bindStartedAgent(run, found.id, found.title, {
      ...spawnWorkspaceBinding(run, found.workspaceId),
      paseo_endpoint_generation: connection.endpoint_generation,
    }, found);
  }

  // A fast agent can deliver before createAgent returns. Bind from the cached
  // directory snapshot before delivery materializes a follower that reuses worktree.
  adoptCachedSpawn(runId: string): void {
    const { store } = this.deps;
    const run = store.runs.getStageRun(runId);
    if (!run || run.status !== "starting" || run.paseo_agent_id || run.reuse_dispatch_json
      || !run.connection_id || !run.spawn_nonce) return;
    const connection = store.connections.getConnection(run.connection_id);
    if (!sameEndpoint(run, connection)) return;
    const remote = matchSpawn(
      this.deps.bridge.cachedAgents(run.connection_id),
      run,
      parsePendingSwitch(run.pending_switch_json),
    );
    if (remote) this.adoptMatchedStart(run, remote);
  }

  // A spawn identity (ACK or nonce match) locates the remote agent. Once a run
  // has lost communication, only a live check may change its execution state.
  bindStartedAgent(
    run: StageRunRow,
    agentId: string,
    title: string | null,
    binding: Partial<Pick<StageRunRow, "paseo_workspace_id" | "paseo_endpoint_generation" | "workspace_created_by_folio" | "workspace_creation_cwd" | "cwd">>,
    found?: NormalizedAgent,
  ): boolean {
    const { store, bridge, host } = this.deps;
    const now = host.stamp();
    const adopted = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      if (!current || current.paseo_agent_id || !host.runIsCurrent(run.id, "starting", run.candidate_index)
        || current.connection_id !== run.connection_id || current.spawn_nonce !== run.spawn_nonce) return false;
      const connection = current.connection_id ? store.connections.getConnection(current.connection_id) : null;
      if (!sameEndpoint(current, connection)) return false;
      const switchPlan = parsePendingSwitch(current.pending_switch_json);
      const tokens = store.auth.activeRunTokens(current.id);
      const tokenOk = switchPlan ? tokens.some((row) => row.id === switchPlan.newTokenId) : tokens.length > 0;
      if (!tokenOk) return false;
      const recoveredHandoff = switchPlan && !current.handoff_json ? handoffFromPendingSwitch(current, switchPlan, now, bridge.knownSecrets()) : null;
      const history = parseHistory(current.fallback_history_json);
      if (switchPlan) {
        const switchReason = recoveredHandoff?.reason ?? switchPlan.reason;
        history.push(respawnHistory(current.provider ?? "", switchPlan, switchReason, now));
        rememberModelSwitchEvent(store, {
          outcome: "switched",
          taskId: current.task_id,
          stageName: store.workflow.getTaskStage(current.task_stage_id)?.name ?? "",
          fromProvider: current.provider ?? "",
          toProvider: switchPlan.targetProvider,
          source: switchPlan.source,
          mode: "respawn",
          ruleId: switchPlan.ruleId,
          ruleName: switchPlan.ruleName,
          reasonCode: "switched",
          errorExcerpt: switchReason,
        }, now, bridge.knownSecrets());
        for (const row of tokens) {
          if (row.id !== switchPlan.newTokenId) store.auth.revokeRunToken(row.id, now);
        }
      }
      const snapshot = found ?? bridge.cachedAgent(connection.id, agentId);
      const usageHistory = updateUsageHistory({ ...current, ...binding, paseo_agent_id: agentId }, snapshot?.lastUsage
        ? { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt, observedAt: now } : null);
      store.runs.updateStageRun(current.id, {
        ...(current.paseo_unreachable_at ? {} : { status: "running" as const, ...(switchPlan ? {} : { started_at: now }) }),
        paseo_agent_id: agentId,
        paseo_agent_title: title,
        unreconciled_nonce: null,
        ...binding,
        provider: switchPlan?.targetProvider ?? current.provider,
        agent_token_id: switchPlan?.newTokenId ?? tokens[0]?.id ?? null,
        reuse_baseline_json: null,
        candidate_index: switchPlan?.targetCandidateIndex ?? current.candidate_index,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: null,
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        ...(recoveredHandoff ? { handoff_json: JSON.stringify(recoveredHandoff) } : {}),
        updated_at: now,
      });
      if (current.connection_id) {
        store.runs.confirmPendingStagePrompt(current.id, now, {
          connectionId: current.connection_id,
          endpointGeneration: binding.paseo_endpoint_generation ?? current.paseo_endpoint_generation ?? 0,
          agentId,
        });
      }
      if (!current.paseo_unreachable_at) {
        const task = store.tasks.getTask(current.task_id);
        store.tasks.updateTask(current.task_id, {
          workflow_state: "running",
          ...(task && host.humanBlockHeld(task) ? {} : { status: "in_progress" as const }),
          updated_at: now,
        });
      }
      if (switchPlan) host.advanceTurnGeneration(current.id);
      return true;
    });
    if (!adopted) return false;
    host.clearDeferredToken(run.id);
    host.clearMissingStartProbes(run.id);
    host.settleLaunchingEvents();
    host.followCreated(run.id);
    return true;
  }

  finishCreate(
    expected: StageRunRow,
    connectionId: string,
    nonce: string,
    generation: number,
    placement: WorkspacePlacement,
    token: string,
    outcome: CommandOutcome<CreatedAgent & { endpointGeneration: number }>,
  ): boolean {
    const { store, observations, host } = this.deps;
    if (host.stopped()) return false;
    const run = store.runs.getStageRun(expected.id);
    const current = run?.spawn_nonce === nonce && run.connection_id === connectionId
      && host.runIsCurrent(run.id, "starting", expected.candidate_index);
    if (current && !host.runOnCurrentEndpoint(run)) {
      // The edited connection no longer observes this spawn. Keep its nonce,
      // token and slot; even a late "not sent" classification must not re-arm it on the new host.
      host.markUnreachable(run, RETARGETED_RUN);
      return false;
    }
    if (outcome.kind !== "accepted") {
      if (current && !host.stopped()) {
        if (outcome.kind === "rejected" && !observations.currentConnection(connectionId, generation)) {
          observations.retry(run.id, this.deps.directoryRetryMs);
        } else {
          this.handleCreateFailure(run, outcome, token, placement);
        }
      }
      return false;
    }
    const created = outcome.value;
    if (current && created.endpointGeneration !== (run.paseo_endpoint_generation ?? 0)) {
      host.markUnreachable(run, RETARGETED_RUN);
      return false;
    }
    if (current && this.acceptedSpawn(connectionId, created.agentId, nonce)) {
      const sameGeneration = !host.stopped() && observations.currentConnection(connectionId, generation);
      if (!sameGeneration) host.markUnreachable(run, "创建回执跨连接代，等待查证。");
      if (this.bindStartedAgent(run, created.agentId, created.title, this.workspace.workspaceBinding(run, created, placement))) return true;
    }
    if (run?.status === "delivered") {
      if (this.backfillDeliveredCreate(expected, connectionId, nonce, created, placement)) return true;
      this.noteOrphan(expected.task_id, created.agentId);
      return false;
    }
    const terminal = run?.status === "canceled" || run?.status === "rejected" || run?.status === "error";
    if (terminal || run?.paseo_agent_id !== created.agentId) this.noteOrphan(expected.task_id, created.agentId);
    return false;
  }

  private backfillDeliveredCreate(
    expected: StageRunRow,
    connectionId: string,
    nonce: string,
    created: CreatedAgent & { endpointGeneration: number },
    placement: WorkspacePlacement,
  ): boolean {
    const { store } = this.deps;
    if (!this.acceptedSpawn(connectionId, created.agentId, nonce)) return false;
    return store.transaction(() => {
      const run = store.runs.getStageRun(expected.id);
      if (!run || run.status !== "delivered") return false;
      if (run.spawn_nonce !== nonce || run.connection_id !== connectionId
        || run.candidate_index !== expected.candidate_index) return false;
      if (created.endpointGeneration !== (run.paseo_endpoint_generation ?? 0)) return false;
      const connection = store.connections.getConnection(connectionId);
      if (!sameEndpoint(run, connection)) return false;
      const task = store.tasks.getTask(run.task_id);
      if (!task || isTaskClosed(task)) return false;
      return this.writeDeliveredBinding(
        run,
        connectionId,
        connection.endpoint_generation,
        created.agentId,
        created.title,
        this.workspace.workspaceBinding(run, created, placement),
      );
    });
  }

  private backfillDeliveredSpawn(expected: StageRunRow, found: NormalizedAgent): boolean {
    const { store } = this.deps;
    const connectionId = expected.connection_id;
    if (!connectionId) return false;
    return store.transaction(() => {
      const run = store.runs.getStageRun(expected.id);
      if (!run || run.status !== "delivered" || !run.spawn_nonce
        || run.connection_id !== connectionId) return false;
      const task = store.tasks.getTask(run.task_id);
      if (!task || isTaskClosed(task)) return false;
      const connection = store.connections.getConnection(connectionId);
      if (!sameEndpoint(run, connection)) return false;
      if (matchSpawn([found], run, parsePendingSwitch(run.pending_switch_json))?.id !== found.id) return false;
      return this.writeDeliveredBinding(
        run,
        connection.id,
        connection.endpoint_generation,
        found.id,
        found.title,
        { ...spawnWorkspaceBinding(run, found.workspaceId), paseo_endpoint_generation: connection.endpoint_generation },
        found,
      );
    });
  }

  // Late receipt/directory backfill for a normally delivered run: metadata only.
  // Never touches status, task state, tokens, tracking, or activity.
  private writeDeliveredBinding(
    run: StageRunRow,
    connectionId: string,
    endpointGeneration: number,
    agentId: string,
    title: string | null,
    binding: Partial<Pick<StageRunRow, "paseo_workspace_id" | "paseo_endpoint_generation" | "workspace_created_by_folio" | "workspace_creation_cwd" | "cwd">>,
    found?: NormalizedAgent,
  ): boolean {
    const { store, bridge, host } = this.deps;
    if (run.paseo_agent_id && run.paseo_agent_id !== agentId) return false;
    const now = host.stamp();
    const snapshot = found ?? bridge.cachedAgent(connectionId, agentId);
    const nextRun = { ...run, ...binding, paseo_agent_id: agentId };
    const usageHistory = snapshot?.lastUsage
      ? updateUsageHistory(nextRun, { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt, observedAt: now })
      : null;
    if (run.paseo_agent_id === agentId && (run.paseo_workspace_id || !binding.paseo_workspace_id)) {
      if (!usageHistory) return true;
      store.runs.updateStageRun(run.id, { usage_json: usageHistory, updated_at: now });
      return true;
    }
    store.runs.updateStageRun(run.id, {
      paseo_agent_id: agentId,
      paseo_agent_title: title,
      ...binding,
      paseo_endpoint_generation: binding.paseo_endpoint_generation ?? endpointGeneration,
      ...(usageHistory ? { usage_json: usageHistory } : {}),
      updated_at: now,
    });
    store.runs.confirmPendingStagePrompt(run.id, now, { connectionId, endpointGeneration, agentId });
    return true;
  }

  claimDirectoryStarts(connectionId: string, agents: NormalizedAgent[]): void {
    const { store, host } = this.deps;
    for (const run of store.runs.listStageRunsByStatus(["starting"])) {
      if (host.isLaunching(run.id)) continue;
      if (run.connection_id !== connectionId || run.paseo_agent_id || run.reuse_dispatch_json) continue;
      const task = store.tasks.getTask(run.task_id);
      if (!task || task.current_run_id !== run.id) continue;
      const pending = parsePendingSwitch(run.pending_switch_json);
      const remote = matchSpawn(agents, run, pending);
      if (!remote) continue;
      this.adoptMatchedStart(run, remote);
    }
    for (const run of store.runs.listStageRunsByStatus(["delivered"])) {
      if (run.connection_id !== connectionId || !run.spawn_nonce || (run.paseo_agent_id && run.paseo_workspace_id)) continue;
      const remote = matchSpawn(agents, run, parsePendingSwitch(run.pending_switch_json));
      if (!remote) continue;
      this.backfillDeliveredSpawn(run, remote);
    }
  }

  noteUnreconciledSpawn(run: StageRunRow, body = UNRECONCILED_SPAWN_BODY): void {
    const { store, host } = this.deps;
    const current = store.runs.getStageRun(run.id) ?? run;
    let releasedSlot = false;
    if (current.status === "starting" && !current.paseo_agent_id && current.spawn_nonce && current.unreconciled_nonce !== current.spawn_nonce) {
      store.runs.updateStageRun(current.id, { unreconciled_nonce: current.spawn_nonce, updated_at: host.stamp() });
      releasedSlot = true;
    }
    if (!store.collaboration.listActivity(run.task_id).some((row) => row.kind === UNRECONCILED_SPAWN_KIND && row.body === body)) {
      host.activity(run.task_id, UNRECONCILED_SPAWN_KIND, body);
    }
    if (releasedSlot) {
      const task = store.tasks.getTask(current.task_id);
      if (task) void host.drainWaitingSlots(task.project_id);
    }
  }

  private noteOrphan(taskId: string, agentId: string): void {
    const { store, host } = this.deps;
    if (!store.tasks.getTask(taskId)) {
      console.warn(`[folio] 远端代理 ${agentId} 已建立，但任务 ${taskId} 已删除，未写活动。`);
      return;
    }
    try {
      host.activity(taskId, "orphan_agent", `远端代理 ${agentId} 已建立，但阶段运行已结束或被替换，令牌已吊销，未回写。`);
    } catch (error) {
      console.warn(`[folio] 远端代理 ${agentId} 已建立，但任务 ${taskId} 已删除，未写活动。`, error instanceof Error ? error.name : "error");
    }
  }

  async spawnAgent(run: StageRunRow, suppliedToken: string, countRetry = false): Promise<void> {
    const { store, bridge, observations, host } = this.deps;
    let token = suppliedToken;
    const fresh = host.observedRun(run.id);
    // The durable reservation survives the in-memory launch lock. Only recovery
    // may settle an outstanding dispatch; starting alone doesn't permit a new one.
    if (host.stopped() || fresh?.status !== "starting" || host.isLaunching(fresh.id)
      || fresh.paseo_agent_id || (!countRetry && fresh.spawn_nonce) || fresh.reuse_dispatch_json) return;
    const task = store.tasks.getTask(fresh.task_id);
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    if (!task || !stage) return;
    const expectedStatus = "starting" as const;
    const expectedIndex = fresh.candidate_index;
    if (fresh.connection_id && !observations.ready(fresh.connection_id)) {
      host.setDeferredToken(fresh.id, token);
      host.markUnreachable(fresh, "连接尚未就绪，创建尚未发出。");
      return;
    }
    host.lockRun(fresh.id);
    try {
      const candidates = host.candidates(stage);
      const selected = candidates[expectedIndex];
      if (!selected?.provider) {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
          const project = store.tasks.getProject(task.project_id);
          const gaps: StageEnvGap[] = ["model"];
          if (project && !host.reusesExistingWorkspace(task, stage)) {
            for (const gap of host.stageEnvGaps(stage, project)) {
              if (gap !== "model") gaps.push(gap);
            }
          }
          host.failRun(fresh, stageEnvMissingText(gaps).zh);
        }
        return;
      }
      const placement = await this.workspace.resolveSharedWorkspace(task, stage, fresh);
      if (host.stopped()) return;
      if (!placement) return;
      if (placement.mode === "unverified") {
        if (!host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return;
        host.setDeferredToken(fresh.id, token);
        host.holdForRecovery(store.runs.getStageRun(fresh.id) ?? fresh, placement.error, placement.unreachable);
        return;
      }
      if (placement.mode === "fail") {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) host.failWorkspacePlacement(store.runs.getStageRun(fresh.id) ?? fresh, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : fresh.connection_id;
      const cwd = fresh.cwd ?? "";
      // Paseo selects an existing workspace by ID; only launches by path require a cwd.
      if (!connectionId || (placement.mode !== "reuse" && !cwd)) {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
          const gaps: StageEnvGap[] = [];
          if (!connectionId) gaps.push("connection");
          if (placement.mode !== "reuse" && !cwd) gaps.push("cwd");
          host.failRun(fresh, stageEnvMissingText(gaps).zh);
        }
        return;
      }
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : store.connections.getConnection(connectionId)?.endpoint_generation;
      if (endpointGeneration === undefined) {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) host.failRun(fresh, stageEnvMissingText(["connection"]).zh);
        return;
      }
      if (!observations.ready(connectionId)) {
        host.setDeferredToken(fresh.id, token);
        host.markUnreachable(fresh, "连接尚未就绪，创建尚未发出。");
        return;
      }
      if (task.reuse_stage_agent === 1) {
        const reused = await host.tryStageAgentReuse(task, stage, fresh, selected, placement, connectionId, endpointGeneration, token);
        if (host.stopped()) return;
        if (!reused) return;
        token = reused.token;
      }
      const nonce = randomBytes(16).toString("base64url");
      const armedAt = host.stamp();
      const frozenPrompt = store.transaction(() => {
        const current = store.runs.getStageRun(fresh.id);
        if (!current || current.paseo_agent_id || !host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return null;
        const retryCount = current.create_retry_count ?? 0;
        if (countRetry) {
          if (current.spawn_nonce !== fresh.spawn_nonce || retryCount >= MAX_CREATE_RETRIES) return null;
          store.auth.revokeRunTokens(current.id, armedAt);
          host.clearDeferredToken(fresh.id);
          token = host.issueToken(current, stage, armedAt);
        } else if (current.spawn_nonce) return null;
        const promptTemplate = store.workflow.getTaskStage(fresh.task_stage_id)?.prompt_template ?? stage.prompt_template;
        store.runs.updateStageRun(fresh.id, {
          spawn_nonce: nonce,
          ...workspaceSpawnFields(current, placement, nonce, cwd, effectiveWorktreeEnabled(task, store.tasks.getProject(task.project_id))),
          connection_id: connectionId,
          paseo_endpoint_generation: endpointGeneration,
          ...(countRetry ? {
            create_retry_count: retryCount + 1,
            unreconciled_nonce: null,
            paseo_unreachable_at: null,
            paseo_unreachable_reason: null,
          } : {}),
          updated_at: armedAt,
        });
        if (countRetry) {
          const taskNow = store.tasks.getTask(fresh.task_id);
          if (taskNow && taskNow.current_run_id === fresh.id) {
            store.tasks.updateTask(fresh.task_id, {
              workflow_state: "running",
              status: host.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
              updated_at: armedAt,
            });
          }
          host.activity(fresh.task_id, "spawn_retry",
            `远端确认未受理这次创建，已自动重试（${retryCount + 1}/${MAX_CREATE_RETRIES}）。`);
        }
        store.runs.setPendingStagePrompt(fresh.id, stagePromptRecord(promptTemplate), { bodyHash: taskBodyHash(store.tasks.getTask(fresh.task_id) ?? task) });
        return promptTemplate;
      });
      if (frozenPrompt === null) return;
      const generation = observations.connectionGeneration(connectionId);
      const outcome = await observations.command(() => bridge.createAgent(
          connectionId,
          this.workspace.agentOptions(stage, fresh, token, selected, false, nonce, connectionId, placement, cwd, frozenPrompt),
          endpointGeneration,
      ));
      if (host.stopped()) return;
      if (!this.finishCreate(fresh, connectionId, nonce, generation, placement, token, outcome)
        && outcome.kind === "accepted" && !host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
        host.settleLaunchingExternalEvents(task.id, "started");
      }
    } finally {
      host.unlockRun(fresh.id);
    }
  }

  private handleCreateFailure(run: StageRunRow, outcome: { kind: "rejected" | "not_sent" | "unknown"; reason: string }, token: string, placement: WorkspacePlacement): void {
    const { store, host } = this.deps;
    if (outcome.kind === "rejected") {
      store.runs.clearPendingStagePrompt(run.id);
      // The pinned SDK also turns negative create replies into plain Errors.
      // An arbitrary create rejection does not establish that the workspace is gone.
      if ((placement.mode === "reuse" || placement.mode === "branch-off")
        && workspaceLost(outcome.reason)) {
        if (placement.mode === "reuse" && placement.plain && !run.paseo_agent_id) {
          this.workspace.schedulePlainFallback(run, placement.workspaceId, outcome.reason);
          return;
        }
        host.failSession(run, "invalid_workspace", outcome.reason);
        return;
      }
      const workspaceRestoreSuggested = placement.mode === "reuse" && !placement.plain
        && store.tasks.getTask(run.task_id)?.archive_workspace_on_workflow_complete === 1;
      if (this.createSwitch.handleRejected(run, outcome.reason, workspaceRestoreSuggested)) return;
      host.failRun(run, outcome.reason, workspaceRestoreSuggested);
      return;
    }
    if (outcome.kind === "not_sent") {
      store.runs.updateStageRun(run.id, { spawn_nonce: null, updated_at: host.stamp() });
      store.runs.clearPendingStagePrompt(run.id);
      host.setDeferredToken(run.id, token);
    } else {
      host.clearDeferredToken(run.id);
    }
    host.holdForRecovery(run, outcome.reason);
  }

  private acceptedSpawn(connectionId: string, agentId: string, nonce: string): boolean {
    const agent = this.deps.bridge.cachedAgent(connectionId, agentId);
    const label = agent?.labels?.["folio.spawn_nonce"];
    if (typeof label !== "string" || label.length === 0) return true;
    return label === nonce;
  }

  /** Engine delegations for the creation collaborators. */
  resolveSharedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow): Promise<WorkspacePlacement | null> {
    return this.workspace.resolveSharedWorkspace(task, stage, run);
  }

  agentOptions(
    stage: TaskStageRow,
    run: StageRunRow,
    token: string,
    model: ModelCandidate,
    respawn: boolean,
    nonce: string,
    connectionId: string,
    placement: WorkspacePlacement,
    cwd: string,
    prompt: string,
  ) {
    return this.workspace.agentOptions(stage, run, token, model, respawn, nonce, connectionId, placement, cwd, prompt);
  }

  injectsFolioMcp(connectionId: string): boolean {
    return this.workspace.injectsFolioMcp(connectionId);
  }

  clearConfirm(runId: string): void {
    this.ledger.clearCreateConfirm(runId);
  }

  clearConfirms(): void {
    this.ledger.clearCreateConfirms();
  }
}
