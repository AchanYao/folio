import { randomBytes } from "node:crypto";
import type { ModelCandidate, NormalizedAgent } from "@shared/dto/connection.js";
import { stageEnvMissingText, type StageEnvGap } from "../../stage-env.js";
import type { FolioStore } from "../../store/index.js";
import { taskBodyHash, type StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { CommandOutcome, CreatedAgent, WorkflowPaseoPort } from "../ports/paseo.js";
import type { DriverDispatchResult } from "../ports/execution-driver.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { readDispatchAutoEnv } from "../dispatch-env.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { resolveStagePromptDelivery } from "@shared/system-prompt-support.js";
import { isTaskClosed } from "../task-closure.js";
import { evaluateHostRebindInTx, type AdmissionEligibility } from "../resource-pools/admission.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { parsePendingSwitch, type PendingSwitch } from "./model-switch-state.js";
import { MAX_CREATE_RETRIES, RETARGETED_RUN, stagePromptRecord, workspaceLost, type StageMaterial } from "./rules.js";
import { CreationLedgerFlow, DEFAULT_CREATE_CONFIRM_DELAYS_MS, type CreationLedgerHost } from "./creation-ledger.js";
import { CreationWorkspace } from "./creation-workspace.js";
import { CreateSwitchFlow } from "./create-switch.js";
import { CreationBindingFlow, type SpawnBinding } from "./creation-binding.js";
import { CreationRecoveryFlow } from "./creation-recovery.js";
import {
  noteRolePromptFallbackActivity,
  resolveStageRoleForSpawn,
  stageRunRolePatch,
  type FrozenStageRole,
} from "./role-prompt.js";
import { workspaceSpawnFields, type WorkspacePlacement } from "./workspace-placement.js";
import { MISSING_STAGE_PROMPT_SNAPSHOT, resolveTaskStageEffectivePrompt, stageRunPromptSnapshot } from "./stage-prompt.js";

// Delegated create dispatch: coordinates the launch lock, workspace resolution,
// durable spawn nonce, receipt handling, and failure policy while delegating
// atomic binding/backfill and startup reconciliation to sibling collaborators.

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
  eligibility(): AdmissionEligibility;
  requestCreateRetry(run: StageRunRow): Promise<void>;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  drainIfYielded(taskId: string): Promise<void>;
  scheduleSlotDrain(projectId?: string): void;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  failSession(run: StageRunRow, reason: "archived" | "missing" | "not_resumable" | "invalid_workspace", error?: string): void;
  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  clearUnreachable(run: StageRunRow, outcome: string, once?: boolean, deferReconcile?: boolean): void;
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
  private readonly binding: CreationBindingFlow;
  private readonly recovery: CreationRecoveryFlow;

  constructor(private readonly deps: CreationDeps) {
    const { store, bridge, observations, agentBaseUrl, directoryRetryMs, createConfirmDelaysMs, host } = deps;
    this.createSwitch = new CreateSwitchFlow({
      store,
      bridge,
      stamp: () => host.stamp(),
      host: {
        stopped: () => host.stopped(),
        isLaunching: (runId) => host.isLaunching(runId),
        candidates: (stage) => host.candidates(stage),
        runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
        humanBlockHeld: (task) => host.humanBlockHeld(task),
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
    this.binding = new CreationBindingFlow({
      store,
      bridge,
      host: {
        runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
        humanBlockHeld: (task) => host.humanBlockHeld(task),
        advanceTurnGeneration: (runId) => host.advanceTurnGeneration(runId),
        clearDeferredToken: (runId) => host.clearDeferredToken(runId),
        clearMissingStartProbes: (runId) => host.clearMissingStartProbes(runId),
        settleLaunchingEvents: () => host.settleLaunchingEvents(),
        followCreated: (runId) => host.followCreated(runId),
        stamp: () => host.stamp(),
      },
    });
    this.ledger = new CreationLedgerFlow({
      store,
      bridge,
      observations,
      createConfirmDelaysMs: createConfirmDelaysMs?.length ? createConfirmDelaysMs : DEFAULT_CREATE_CONFIRM_DELAYS_MS,
      host: this.ledgerHost(),
    });
    this.recovery = new CreationRecoveryFlow({
      store,
      bridge,
      observations,
      directoryRetryMs,
      missingStartRetries: deps.missingStartRetries ?? 2,
      host: {
        stopped: () => host.stopped(),
        isLaunching: (runId) => host.isLaunching(runId),
        runIsCurrent: (runId, status, candidateIndex) => host.runIsCurrent(runId, status, candidateIndex),
        runOnCurrentEndpoint: (run) => host.runOnCurrentEndpoint(run),
        deferredToken: (runId) => host.deferredToken(runId),
        setDeferredToken: (runId, token) => host.setDeferredToken(runId, token),
        incrementMissingStartProbe: (runId) => host.incrementMissingStartProbe(runId),
        clearMissingStartProbes: (runId) => host.clearMissingStartProbes(runId),
        advanceTurnGeneration: (runId) => host.advanceTurnGeneration(runId),
        issueToken: (run, stage, now) => host.issueToken(run, stage, now),
        forgetRun: (runId) => host.forgetRun(runId),
        reconcileReuse: (run, connectionId) => host.reconcileReuse(run, connectionId),
        reconcileMissingSpawn: (run) => this.ledger.reconcileMissingSpawn(run),
        continuePendingSwitch: (run, stage, task, pending) => host.continuePendingSwitch(run, stage, task, pending),
        materializeStage: (task, stage, project, actor, now, queueWithoutRun, pinnedConnectionId, rejectionJson) =>
          host.materializeStage(task, stage, project, actor, now, queueWithoutRun, pinnedConnectionId, rejectionJson),
        deliverDueDelay: (taskId, runId) => host.deliverDueDelay(taskId, runId),
        drainIfYielded: (taskId) => host.drainIfYielded(taskId),
        scheduleSlotDrain: (projectId) => host.scheduleSlotDrain(projectId),
        spawnAgent: (run, token) => this.spawnAgent(run, token),
        bindStartedAgent: (run, agentId, title, binding, found) => this.binding.bindStartedAgent(run, agentId, title, binding, found),
        backfillDeliveredSpawn: (expected, found) => this.binding.backfillDeliveredSpawn(expected, found),
        failRun: (run, error, workspaceRestoreSuggested) => host.failRun(run, error, workspaceRestoreSuggested),
        holdForRecovery: (run, reason, unreachable) => host.holdForRecovery(run, reason, unreachable),
        markUnreachable: (run, reason) => host.markUnreachable(run, reason),
        silenceUnreachable: (run) => host.silenceUnreachable(run),
        activity: (taskId, kind, body) => host.activity(taskId, kind, body),
        stamp: () => host.stamp(),
      },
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
      clearUnreachable: (run, outcome, once, deferReconcile) => host.clearUnreachable(run, outcome, once, deferReconcile),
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
      requestCreateRetry: (run) => host.requestCreateRetry(run),
      reportReconcile: (error) => host.reportReconcile(error),
    };
  }

  reconcileMissingSpawn(run: StageRunRow): Promise<void> {
    return this.ledger.reconcileMissingSpawn(run);
  }

  recoverStarting(run: StageRunRow, connectionId: string): Promise<void> {
    return this.recovery.recoverStarting(run, connectionId);
  }

  adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean {
    return this.recovery.adoptMatchedStart(run, found);
  }

  adoptCachedSpawn(runId: string): void {
    this.recovery.adoptCachedSpawn(runId);
  }

  bindStartedAgent(
    run: StageRunRow,
    agentId: string,
    title: string | null,
    binding: SpawnBinding,
    found?: NormalizedAgent,
  ): boolean {
    return this.binding.bindStartedAgent(run, agentId, title, binding, found);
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
    if (current && this.binding.acceptedSpawn(connectionId, created.agentId, nonce)) {
      const sameGeneration = !host.stopped() && observations.currentConnection(connectionId, generation);
      if (!sameGeneration) host.markUnreachable(run, "创建回执跨连接代，等待查证。");
      if (this.bindStartedAgent(run, created.agentId, created.title, this.workspace.workspaceBinding(run, created, placement))) return true;
    }
    if (run?.status === "delivered") {
      if (this.binding.backfillDeliveredCreate(
        expected,
        connectionId,
        nonce,
        created,
        (fresh) => this.workspace.workspaceBinding(fresh, created, placement),
      )) return true;
      this.noteOrphan(expected.task_id, created.agentId);
      return false;
    }
    const terminal = run?.status === "canceled" || run?.status === "rejected" || run?.status === "error";
    if (terminal || run?.paseo_agent_id !== created.agentId) this.noteOrphan(expected.task_id, created.agentId);
    return false;
  }

  claimDirectoryStarts(connectionId: string, agents: NormalizedAgent[]): void {
    this.recovery.claimDirectoryStarts(connectionId, agents);
  }

  noteUnreconciledSpawn(run: StageRunRow, body?: string): void {
    this.recovery.noteUnreconciledSpawn(run, body);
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

  async spawnAgent(run: StageRunRow, suppliedToken: string, countRetry = false): Promise<DriverDispatchResult> {
    const { store, bridge, observations, host } = this.deps;
    let token = suppliedToken;
    const fresh = host.observedRun(run.id);
    // The durable reservation survives the in-memory launch lock. Only recovery
    // may settle an outstanding dispatch; starting alone doesn't permit a new one.
    if (host.stopped() || fresh?.status !== "starting" || host.isLaunching(fresh.id)
      || fresh.paseo_agent_id || (!countRetry && fresh.spawn_nonce) || fresh.reuse_dispatch_json) return { kind: "delegated" };
    const task = store.tasks.getTask(fresh.task_id);
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    if (!task || !stage) return { kind: "delegated" };
    const pendingSwitch = parsePendingSwitch(fresh.pending_switch_json);
    if (pendingSwitch && pendingSwitch.transport !== "continue") {
      await host.continuePendingSwitch(fresh, stage, task, pendingSwitch, false, countRetry);
      return { kind: "delegated" };
    }
    const expectedStatus = "starting" as const;
    const expectedIndex = fresh.candidate_index;
    const currentGen = fresh.connection_id ? store.connections.getConnection(fresh.connection_id)?.endpoint_generation : undefined;
    if (!countRetry && dispatchAutoEnvMismatch(store, task, stage, fresh, fresh.connection_id, currentGen, fresh.cwd ?? "")) {
      if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) host.failRun(fresh, STALE_DISPATCH_AUTO_ENV_REASON);
      return { kind: "delegated" };
    }
    if (fresh.connection_id && !observations.ready(fresh.connection_id) && !host.reusesExistingWorkspace(task, stage)) {
      if (!countRetry) host.setDeferredToken(fresh.id, token);
      host.markUnreachable(fresh, "连接尚未就绪，创建尚未发出。");
      return { kind: "delegated" };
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
        return { kind: "delegated" };
      }
      const placement = await this.workspace.resolveSharedWorkspace(task, stage, fresh);
      if (host.stopped()) return { kind: "delegated" };
      if (!placement) return { kind: "delegated" };
      if (placement.mode === "unverified") {
        if (!host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return { kind: "delegated" };
        if (!countRetry) host.setDeferredToken(fresh.id, token);
        host.holdForRecovery(store.runs.getStageRun(fresh.id) ?? fresh, placement.error, placement.unreachable);
        return { kind: "delegated" };
      }
      if (placement.mode === "fail") {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) host.failWorkspacePlacement(store.runs.getStageRun(fresh.id) ?? fresh, placement);
        return { kind: "delegated" };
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
        return { kind: "delegated" };
      }
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : store.connections.getConnection(connectionId)?.endpoint_generation;
      if (endpointGeneration === undefined) {
        if (host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) host.failRun(fresh, stageEnvMissingText(["connection"]).zh);
        return { kind: "delegated" };
      }
      let activeRun = fresh;
      if (connectionId !== fresh.connection_id) {
        const rebind = this.rebindHostAdmissionInTx(fresh, task, stage, connectionId, endpointGeneration, countRetry);
        if (rebind === "stale") return { kind: "delegated" };
        host.scheduleSlotDrain();
        if (rebind === "queued") return { kind: "delegated" };
        activeRun = store.runs.getStageRun(fresh.id) ?? fresh;
      }
      if (!observations.ready(connectionId)) {
        if (!countRetry) host.setDeferredToken(activeRun.id, token);
        host.markUnreachable(activeRun, "连接尚未就绪，创建尚未发出。");
        return { kind: "delegated" };
      }
      if (task.reuse_stage_agent === 1) {
        const reused = await host.tryStageAgentReuse(task, stage, activeRun, selected, placement, connectionId, endpointGeneration, token);
        if (host.stopped()) return { kind: "delegated" };
        if (!reused) return { kind: "delegated" };
        token = reused.token;
      }
      const nonce = randomBytes(16).toString("base64url");
      const armedAt = host.stamp();
      const armed = store.transaction((): { kind: "armed"; promptTemplate: string; role: FrozenStageRole | null } | { kind: "invalid"; error: string } | null => {
        const current = store.runs.getStageRun(fresh.id);
        if (!current || current.paseo_agent_id || !host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) return null;
        const latestStage = store.workflow.getTaskStage(fresh.task_stage_id) ?? stage;
        const promptTemplate = resolveTaskStageEffectivePrompt(latestStage);
        if (promptTemplate === null) return { kind: "invalid", error: MISSING_STAGE_PROMPT_SNAPSHOT };
        const retryCount = current.create_retry_count ?? 0;
        if (countRetry) {
          if (current.spawn_nonce !== fresh.spawn_nonce || retryCount >= MAX_CREATE_RETRIES) return null;
          store.auth.revokeRunTokens(current.id, armedAt);
          host.clearDeferredToken(fresh.id);
          token = host.issueToken(current, stage, armedAt);
        } else if (current.spawn_nonce) return null;
        if (!countRetry && placement.mode !== "reuse" && dispatchAutoEnvMismatch(store, task, stage, current, connectionId, endpointGeneration, cwd)) {
          return { kind: "invalid", error: STALE_DISPATCH_AUTO_ENV_REASON };
        }
        const roleResolution = resolveStageRoleForSpawn(store, stage, selected.provider);
        if (roleResolution.kind === "missing") {
          return { kind: "invalid", error: roleResolution.error };
        }
        const frozenRole = roleResolution.kind === "ok" ? roleResolution.role : null;
        store.runs.updateStageRun(fresh.id, {
          spawn_nonce: nonce,
          ...workspaceSpawnFields(current, placement, nonce, cwd),
          ...stageRunRolePatch(frozenRole),
          ...stageRunPromptSnapshot(latestStage),
          connection_id: connectionId,
          paseo_endpoint_generation: endpointGeneration,
          ...(countRetry ? {
            create_retry_count: retryCount + 1,
            unreconciled_nonce: null,
            resource_resume_json: null,
            paseo_unreachable_at: null,
            paseo_unreachable_reason: null,
          } : {}),
          updated_at: armedAt,
        });
        noteRolePromptFallbackActivity(
          (taskId, kind, body) => host.activity(taskId, kind, body),
          fresh.task_id,
          frozenRole,
          selected.provider,
        );
        if (countRetry) {
          const taskNow = store.tasks.getTask(fresh.task_id);
          if (taskNow && taskNow.current_run_id === fresh.id) {
            store.tasks.updateTask(fresh.task_id, {
              workflow_state: "running",
              status: host.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
              slot_wait_seq: null,
              slot_continuation: 0,
              updated_at: armedAt,
            });
          }
          host.activity(fresh.task_id, "spawn_retry",
            `远端确认未受理这次创建，已自动重试（${retryCount + 1}/${MAX_CREATE_RETRIES}）。`);
          reconcileInboxNotificationTasks(store, [fresh.task_id], { now: armedAt });
        }
        store.runs.setPendingStagePrompt(fresh.id, stagePromptRecord(promptTemplate), {
          delivery: resolveStagePromptDelivery(selected.provider),
          bodyHash: taskBodyHash(store.tasks.getTask(fresh.task_id) ?? task),
        });
        return { kind: "armed", promptTemplate, role: frozenRole };
      });
      if (armed === null) return { kind: "delegated" };
      if (armed.kind === "invalid") {
        host.failRun(store.runs.getStageRun(fresh.id) ?? fresh, armed.error);
        return { kind: "delegated" };
      }
      if (countRetry) observations.clearRetry(fresh.id);
      const generation = observations.connectionGeneration(connectionId);
      const outcome = await observations.command(() => bridge.createAgent(
          connectionId,
          this.workspace.agentOptions(stage, fresh, token, selected, false, nonce, connectionId, placement, cwd, armed.promptTemplate, armed.role),
          endpointGeneration,
      ));
      if (host.stopped()) return { kind: "delegated" };
      if (!this.finishCreate(fresh, connectionId, nonce, generation, placement, token, outcome)
        && outcome.kind === "accepted" && !host.runIsCurrent(fresh.id, expectedStatus, expectedIndex)) {
        host.settleLaunchingExternalEvents(task.id, "started");
      }
    } finally {
      host.unlockRun(fresh.id);
    }
    return { kind: "delegated" };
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
      store.transaction(() => {
        store.runs.updateStageRun(run.id, { spawn_nonce: null, updated_at: host.stamp() });
        store.runs.clearPendingStagePrompt(run.id);
      });
      host.setDeferredToken(run.id, token);
    } else {
      host.clearDeferredToken(run.id);
    }
    host.holdForRecovery(run, outcome.reason);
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
    role: FrozenStageRole | null = null,
  ) {
    return this.workspace.agentOptions(stage, run, token, model, respawn, nonce, connectionId, placement, cwd, prompt, role);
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

  /**
   * Re-admits an undispatched starting run when shared workspace reuse switches its
   * execution host from A to B. Persists B atomically; if B lacks capacity, revokes
   * the token and parks the run in `waiting_slot` pinned to B (never reverts to A).
   */
  private rebindHostAdmissionInTx(
    fresh: StageRunRow,
    task: TaskRow,
    stage: TaskStageRow,
    nextConnectionId: string,
    nextEndpointGeneration: number,
    countRetry = false,
  ): "admitted" | "queued" | "stale" {
    const { store, host } = this.deps;
    const now = host.stamp();
    return store.transaction((): "admitted" | "queued" | "stale" => {
      const current = store.runs.getStageRun(fresh.id);
      const freshTask = store.tasks.getTask(task.id);
      if (
        !current || !freshTask || isTaskClosed(freshTask)
        || freshTask.current_run_id !== current.id
        || current.status !== "starting"
        || current.paseo_agent_id
        || current.reuse_dispatch_json
        || (countRetry ? (!current.spawn_nonce || current.spawn_nonce !== fresh.spawn_nonce) : Boolean(current.spawn_nonce))
      ) {
        return "stale";
      }
      const rebind = evaluateHostRebindInTx(store, {
        task: freshTask,
        stage,
        nextConnectionId,
        nextEndpointGeneration,
        mode: countRetry ? "resume" : "start",
        eligibility: host.eligibility(),
      });
      if (!rebind.ok) return "stale";

      const parsedResume = countRetry ? parseResourceResumeJson(current.resource_resume_json) : { ok: true as const, resume: null };
      const resume = parsedResume.ok ? parsedResume.resume : null;

      if (rebind.admissible) {
        store.runs.updateStageRun(current.id, {
          connection_id: nextConnectionId,
          paseo_endpoint_generation: nextEndpointGeneration,
          ...(countRetry && resume ? {
            resource_resume_json: JSON.stringify({
              ...resume,
              connectionId: nextConnectionId,
              endpointGeneration: nextEndpointGeneration,
              updatedAt: now,
            }),
          } : {}),
          updated_at: now,
        });
        return "admitted";
      }

      if (countRetry) {
        const waitSeq = freshTask.slot_wait_seq ?? store.resources.nextSlotWaitSeq();
        const queuedResume = resume
          ? {
            ...resume,
            connectionId: nextConnectionId,
            endpointGeneration: nextEndpointGeneration,
            phase: "queued" as const,
            updatedAt: now,
          }
          : {
            kind: "create_retry" as const,
            messageId: `create-retry:${current.id}:${current.spawn_nonce}`,
            sourceRef: current.spawn_nonce,
            connectionId: nextConnectionId,
            endpointGeneration: nextEndpointGeneration,
            agentId: null,
            phase: "queued" as const,
            updatedAt: now,
          };
        store.runs.updateStageRun(current.id, {
          connection_id: nextConnectionId,
          paseo_endpoint_generation: nextEndpointGeneration,
          unreconciled_nonce: current.spawn_nonce,
          paseo_unreachable_at: null,
          paseo_unreachable_reason: null,
          resource_resume_json: JSON.stringify(queuedResume),
          updated_at: now,
        });
        store.tasks.updateTask(freshTask.id, {
          ...(freshTask.workflow_state === "blocked" ? {
            workflow_state: "running" as const,
            status: host.humanBlockHeld(freshTask) ? "blocked" as const : "in_progress" as const,
          } : {}),
          slot_wait_seq: waitSeq,
          slot_continuation: 0,
          updated_at: now,
        });
        host.activity(freshTask.id, "waiting_slot", "复用工作区切到目标宿主机，但目标宿主机资源池余量不足，重试已在队列等待。");
        reconcileInboxNotificationTasks(store, [freshTask.id], { now });
        return "queued";
      }

      store.runs.updateStageRun(current.id, {
        connection_id: nextConnectionId,
        paseo_endpoint_generation: nextEndpointGeneration,
        updated_at: now,
      });
      store.auth.revokeRunTokens(current.id, now);
      host.clearDeferredToken(current.id);
      const waitSeq = freshTask.slot_wait_seq ?? store.resources.nextSlotWaitSeq();
      store.tasks.updateTask(freshTask.id, {
        workflow_state: "waiting_slot",
        slot_wait_seq: waitSeq,
        status: host.humanBlockHeld(freshTask) ? "blocked" : "in_progress",
        updated_at: now,
      });
      host.activity(freshTask.id, "waiting_slot", "复用工作区切到目标宿主机，但目标宿主机资源池余量不足，任务在排队。");
      reconcileInboxNotificationTasks(store, [freshTask.id], { now });
      return "queued";
    });
  }
}

const STALE_DISPATCH_AUTO_ENV_REASON = "宿主机端点已变更，自动解析的分发目录未在当前端点验证，已停止创建代理以避免进入未确认或代码仓目录。请确认当前配置后关闭并重建任务。";

function dispatchAutoEnvMismatch(
  store: FolioStore,
  task: TaskRow,
  stage: TaskStageRow,
  run: StageRunRow,
  connectionId: string | null,
  endpointGeneration: number | undefined,
  cwd: string,
): boolean {
  if (stage.allow_agent_dispatch !== 1 || run.paseo_agent_id || run.spawn_nonce) return false;
  const bound = readDispatchAutoEnv(store, task.id, stage.id);
  if (!bound) return false;
  return bound.connectionId !== connectionId || bound.endpointGeneration !== endpointGeneration || bound.cwd !== cwd;
}
