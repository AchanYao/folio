import { selectPendingStage } from "@shared/pending-stage.js";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { CloseTaskResult } from "@shared/dto/task.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import type { ExecutionDriverType } from "@shared/dto/execution-driver.js";
import { newId } from "../../crypto.js";
import { HttpError, httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { StartWorktree } from "../../project-fields.js";
import { assertAgentApproveRunGate, assertAgentDeliverGate, assertPrivilegedStagesPermissions, assertWorkflowTopologyPermissions, requirePermissionSet, topologyAfterStage } from "../../token-auth.js";
import { stageEnvError } from "../../stage-env.js";
import type { DeskAgentActor } from "../../actors.js";
import { performAttachExternalSession, performCreateAndAttachExternalSession, type AttachContext, type AttachSessionInput, type AttachSessionResult } from "../attach-session.js";
import { performSessionDispatch, type SessionDispatchOutcome } from "../session-dispatch.js";
import type { TargetSourceHeaders } from "../session-watch-target.js";
import { attachAgentLockKey, freezeWorktree } from "../attach-session-workspace.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import type { ExecutionDriver } from "../ports/execution-driver.js";
import type { WebhookBoundConfig } from "../ports/webhook-execution.js";
import { performArchiveUnmanagedAgent, type ArchiveUnmanagedAgentResult } from "../unmanaged-archive.js";
import { ensureSetupTaskEnvironment } from "../setup-task.js";
import { readDispatchConfig } from "../../dispatch-settings.js";
import { dispatchPromptOf, recordDispatchAutoEnv, resolveDispatchEnv, type DispatchSourceHeaders, type ResolvedDispatch } from "../dispatch-env.js";
import { resolveDirectStart, resolveProjectDirectRunCandidates, startDirectRunWorkflow } from "../project-direct-run.js";
import { assertTaskNotClosed, isTaskClosed } from "../task-closure.js";
import { attachInboxReconciler, reconcileAllInboxNotifications } from "../inbox-reconcile.js";
import { assertCustomStartStagesResourceAuthority, assertStageResourceWriteAuthority } from "../resource-pools/guards.js";
import { validateStagesResourceClaims } from "../resource-pools/settings.js";
import { assertPendingStagesEnv } from "../stage-env-validation.js";
import { customStartActivity, remapTemplatePatchOps, type StartCustomization } from "../task-workflow.js";
import { WorkflowArchive } from "../workflow-archive.js";
import { WorkflowObservations } from "../workflow-observations.js";
import { applyWorkflowPatch, tryCompileWorkflowPatch, validateWorkflowPatchResources } from "../workflow-patch.js";
import { AgentReuseFlow } from "./agent-reuse.js";
import { Closure } from "./closure.js";
import { CreationFlow } from "./creation.js";
import { DeliveryCommit } from "./delivery-commit.js";
import { WebhookDispatchFlow } from "./driver-dispatch.js";
import { EngineDrivers, reconcileEnginePaseo } from "./driver-runtime.js";
import type { EngineCore, WorkflowEngineOptions, WorkflowFlows } from "./engine-core.js";
import { buildHosts, type Hosts } from "./hosts.js";
import { ModelSwitchFlow } from "./model-switch-flow.js";
import { ObservationsCommit } from "./observations-commit.js";
import { Rejections } from "./rejections.js";
import { ResourceResumeFlow } from "./resource-resume-flow.js";
import {
  assertCanDeliver, assertExpectedRun, assertPaseoAction, assertStageDecisionGates, assertStageRunAligned,
  humanBlockHeld, markWaiting, OPEN_RUN_STATUS, observedPermissions, recordActivity, requireTask,
  runOnCurrentEndpoint, unmetBlocks, workflowAlreadyDone, workflowCloseBlocked,
  type WorkflowActor,
} from "./rules.js";
import { Scheduling } from "./scheduling.js";
import { StageControls } from "./stage-controls.js";
import { TaskContent } from "./task-content.js";
import { TaskDispatchFlow } from "./task-dispatch.js";
import { Timers } from "./timers.js";

// WorkflowEngine is a facade. It owns the process-local coordination every
// collaborator shares (launch lock, turn generation, per-run chain, startup
// reconcile, ready-task list) and the request-shaped entry points. Everything a
// step actually does lives in a collaborator under this directory; the engine only
// opens the transaction and hands the prepared result to the next step.

export class WorkflowEngine {
  private stopped = false;
  private closed = false;
  private started = false;
  private readonly launching = new Set<string>();
  private readonly turnGeneration = new Map<string, number>();
  private readonly missingStartProbes = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly deferredTokens = new Map<string, string>();
  private readonly observations: WorkflowObservations;
  private readonly clock: () => Date;
  private readonly directoryRetryMs: number;
  private readonly archive: WorkflowArchive;
  private readonly readyTaskIds: string[] = [];
  private unsubServerId: (() => void) | null = null;
  private readonly flows = {} as WorkflowFlows;
  private readonly drivers: EngineDrivers;
  private readonly webhook: WebhookDispatchFlow;
  private readonly readWebhookConfig: (connectionId: string) => WebhookBoundConfig | null;
  private readonly hosts: Hosts;

  constructor(
    private store: FolioStore,
    private bridge: WorkflowPaseoPort,
    agentBaseUrl: string,
    private waitTimeoutMs = 10 * 60 * 1000,
    options?: WorkflowEngineOptions,
  ) {
    if (!options || !options.drivers) throw new Error("WorkflowEngine requires execution drivers");
    this.readWebhookConfig = options.readWebhookConfig;
    this.drivers = new EngineDrivers(options.drivers, (input) => this.flows.creation.spawnAgent(input.run, input.token, input.countRetry ?? false));
    this.clock = options.now ?? (() => new Date());
    this.archive = new WorkflowArchive(store, bridge, () => this.stamp(), this.drivers.registry, (cid, aid, gen) => this.hosts.lateUsage.invalidateAgent(cid, aid, gen));
    const directoryRetryMs = options?.directoryRetryMs ?? 25;
    this.directoryRetryMs = directoryRetryMs;
    this.observations = new WorkflowObservations(
      bridge,
      (event) => this.flows.observationsCommit.onObservation(event),
      { onReconnect: options?.onPaseoReconnect },
    );
    this.hosts = buildHosts({
      store,
      bridge,
      observations: this.observations,
      core: this.core(),
      flows: () => this.flows,
      knownSecrets: () => bridge.knownSecrets(),
      archive: this.archive,
      spawnAgent: (run, token, countRetry) => this.drivers.spawnAgent(run, token, countRetry),
      isConnectionReady: (connectionId) => this.drivers.connectionReady(store, this.observations, connectionId),
      resolveProjectModels: (project, connectionId) => resolveProjectDirectRunCandidates(this.store, this.bridge, project, connectionId),
    });

    this.flows.modelSwitch = new ModelSwitchFlow({
      store,
      bridge,
      observations: this.observations,
      stamp: () => this.stamp(),
      host: this.hosts.switch,
    });
    this.flows.agentReuse = new AgentReuseFlow({
      store,
      bridge,
      observations: this.observations,
      lateUsage: this.hosts.lateUsage,
      stamp: () => this.stamp(),
      directoryRetryMs,
      host: this.hosts.reuse,
    });
    this.flows.creation = new CreationFlow({
      store,
      bridge,
      observations: this.observations,
      agentBaseUrl,
      directoryRetryMs,
      missingStartRetries: options?.missingStartRetries,
      createConfirmDelaysMs: options?.createConfirmDelaysMs,
      host: this.hosts.creation,
    });
    this.flows.observationsCommit = new ObservationsCommit({
      store,
      bridge,
      observations: this.observations,
      modelSwitch: this.flows.modelSwitch,
      creation: this.flows.creation,
      lateUsage: this.hosts.lateUsage,
      waitTimeoutMs: this.waitTimeoutMs,
      directoryRetryMs,
      host: this.hosts.observations,
    });
    this.flows.resourceResume = new ResourceResumeFlow({ store, bridge, observations: this.observations, directoryRetryMs, drivers: this.drivers.registry, host: this.hosts.resourceResume });
    this.flows.delivery = new DeliveryCommit({
      store,
      archive: this.archive,
      creation: this.flows.creation,
      host: this.hosts.delivery,
    });
    this.flows.scheduling = new Scheduling({ store, host: this.hosts.scheduling });
    this.flows.timers = new Timers({
      store,
      clock: this.clock,
      timerPollMs: options?.timerPollMs ?? 15_000,
      demo: options?.demo,
      host: this.hosts.timers,
    });
    this.flows.rejections = new Rejections({ store, host: this.hosts.rejections });
    this.flows.stageControls = new StageControls({ store, host: this.hosts.stageControls });
    this.flows.content = new TaskContent({ store, host: this.hosts.content });
    this.flows.closure = new Closure({ store, host: this.hosts.closure });
    this.flows.taskDispatch = new TaskDispatchFlow({ store, host: this.hosts.taskDispatch });

    this.webhook = new WebhookDispatchFlow(store, agentBaseUrl, {
      stamp: () => this.stamp(),
      withLaunchLock: (runId, work) => this.withLaunchLock(runId, work),
      failRun: (run, reason) => this.flows.observationsCommit.failRun(run, reason),
      readConfig: (connectionId) => this.readWebhookConfig(connectionId),
      settleLaunchingEvents: () => this.flows.timers.settleLaunchingEvents(),
      drain: () => { if (!this.stopped) this.track(this.flows.scheduling.drainWaitingSlots(undefined, { deferRemote: true })); },
      stopped: () => this.stopped,
      demo: options.demo,
    });
    this.drivers.attachWebhook(this.webhook);

    this.store.setKnownSecrets(() => this.bridge.knownSecrets());
    attachInboxReconciler(this.store);
    this.store.onCommit((batch) => {
      for (const taskId of batch.readyTaskIds) {
        if (!this.readyTaskIds.includes(taskId)) this.readyTaskIds.push(taskId);
      }
    });
    this.unsubServerId = this.bridge.onServerIdChanged?.(() => {
      if (!this.stopped) this.track(this.flows.scheduling.drainWaitingSlots(undefined, { deferRemote: true }));
    }) ?? null;
  }

  // The primitives collaborators are allowed to reach. Each one is either state
  // this class alone may mutate or a decision that has to be serialized across
  // every collaborator; the flows they call are read lazily so a host built before
  // its collaborators exist still sees them after the constructor returns.
  private core(): EngineCore {
    return {
      stopped: () => this.stopped,
      track: (work) => this.bridge.track(work),
      stamp: () => this.stamp(),
      now: () => this.now(),
      isLaunching: (runId) => this.launching.has(runId),
      lockRun: (runId) => {
        this.launching.add(runId);
      },
      unlockRun: (runId) => {
        this.launching.delete(runId);
      },
      withLaunchLock: (runId, fn) => this.withLaunchLock(runId, fn),
      exclusive: (runId, fn) => this.exclusive(runId, fn),
      reconcileRun: (runId) => this.reconcileRun(runId),
      reportReconcile: (error) => this.reportReconcile(error),
      turnGenerationOf: (runId) => this.turnGenerationOf(runId),
      advanceTurnGeneration: (runId) => this.advanceTurnGeneration(runId),
      runStillOpen: (runId, status, candidateIndex, generation) => this.runStillOpen(runId, status, candidateIndex, generation),
      runIsCurrent: (runId, status, candidateIndex) => this.runIsCurrent(runId, status, candidateIndex),
      forgetRun: (runId) => this.forgetRun(runId),
      hasPendingAgentArchive: (runId) => this.archive.hasPendingAgentArchive(runId),
      deferredToken: (runId) => this.deferredTokens.get(runId),
      setDeferredToken: (runId, token) => {
        this.deferredTokens.set(runId, token);
      },
      clearDeferredToken: (runId) => {
        this.deferredTokens.delete(runId);
      },
      incrementMissingStartProbe: (runId) => {
        const seen = (this.missingStartProbes.get(runId) ?? 0) + 1;
        this.missingStartProbes.set(runId, seen);
        return seen;
      },
      clearMissingStartProbes: (runId) => {
        this.missingStartProbes.delete(runId);
      },
      flushReadyWaits: (options?: { deferRemote?: boolean }) => this.flushReadyWaits(options),
      wakeUnlockedAndDrain: (sourceTaskId, projectId, options) => this.wakeUnlockedAndDrain(sourceTaskId, projectId, options),
      deliverDueDelay: (taskId, runId, responseFinished, batchSeq, deferRemote) =>
        this.deliverStage(taskId, runId, { kind: "system", name: "定时器" }, { summary: "定时等待已到期", responseFinished, batchSeq, deferRemote }),
      startWorkflow: (taskId, actor, options) => this.startWorkflow(taskId, actor, options),
    };
  }

  isRunLaunching(runId: string): boolean { return this.launching.has(runId); }
  hasPendingAgentArchive(runId: string): boolean { return this.archive.hasPendingAgentArchive(runId); }
  isStopped(): boolean { return this.stopped; }
  trackBackground(work: Promise<void>): void { this.track(work); }
  knownSecrets(): readonly string[] { return this.bridge.knownSecrets(); }
  driver(type: ExecutionDriverType): ExecutionDriver { return this.drivers.require(type); }

  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    await this.reconcileAfterConnect();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopped = true;
    this.webhook.close();
    this.unsubServerId?.();
    this.unsubServerId = null;
    this.observations.close();
    this.hosts.lateUsage.close();
    this.deferredTokens.clear();
    this.archive.close();
    this.missingStartProbes.clear();
    this.flows.creation.clearConfirms();
    await this.flows.timers.close();
  }

  private now(): Date {
    return this.clock();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private preserveWorktreePreference(task: TaskRow, worktree: StartWorktree | undefined): void {
    if (!worktree) return;
    const patch: { worktree_enabled?: number | null; worktree_base?: string | null; updated_at: string } = { updated_at: this.stamp() };
    if (Object.hasOwn(worktree, "enabled")) patch.worktree_enabled = worktree.enabled ?? null;
    if (Object.hasOwn(worktree, "base")) patch.worktree_base = worktree.base ?? null;
    if (Object.keys(patch).length > 1) this.store.tasks.updateTask(task.id, patch);
  }

  private dispatchSelected(task: TaskRow | null, hasSnapshot: boolean, override: string | null | undefined, custom: StartCustomization | null): boolean {
    if (!task || hasSnapshot || custom || override || task.template_id) return false;
    if (task.project_id !== DEFAULT_PROJECT_ID) return false;
    const project = this.store.tasks.getProject(task.project_id);
    if (project?.default_template_id) return false;
    return readDispatchConfig(this.store).enabled;
  }

  async startWorkflow(taskId: string, actor: WorkflowActor, options?: { templateId?: string | null; deferRemote?: boolean; worktree?: StartWorktree; custom?: StartCustomization | null; dispatchSource?: DispatchSourceHeaders }): Promise<void> {
    if (actor.stageRunId || (actor.kind === "agent" && !actor.allowWorkflowAdmin)) {
      throw httpError(403, "forbidden", "workflow.start_token_forbidden");
    }
    await ensureSetupTaskEnvironment(this.store, this.bridge, taskId);
    const preTask = this.store.tasks.getTask(taskId);
    const preCustom = options?.custom ?? null;
    const preHasSnapshot = this.store.workflow.taskHasStages(taskId);
    const needsDispatchEnv = !preHasSnapshot
      && this.dispatchSelected(preTask, preHasSnapshot, options?.templateId, preCustom)
      && preTask?.workflow_state === "idle";
    const resolvedDispatch = needsDispatchEnv ? await resolveDispatchEnv(this.store, this.bridge, options?.dispatchSource ? { source: options.dispatchSource } : undefined) : null;
    const resolvedDirect = await resolveDirectStart(this.store, this.bridge, preTask, {
      hasSnapshot: preHasSnapshot, hasCustom: Boolean(preCustom), hasTemplateOverride: Boolean(options?.templateId), dispatchPending: needsDispatchEnv,
    });
    const prepared = this.store.transaction(() => {
      const task = requireTask(this.store, taskId);
      assertTaskNotClosed(task);
      if (workflowAlreadyDone(task)) {
        throw httpError(409, "already_done", "workflow.already_done");
      }
      const hasSnapshot = this.store.workflow.taskHasStages(taskId);
      if (actor.kind === "agent" && !actor.stageRunId && actor.tokenPermissions && !hasSnapshot && task.status === "awaiting_review") {
        requirePermissionSet(actor.tokenPermissions, "tasks:accept");
      }
      const override = options?.templateId;
      const custom = options?.custom ?? null;
      if (custom && hasSnapshot) {
        throw httpError(409, "already_bound", "workflow.start_custom_bound");
      }
      if (hasSnapshot && override && override !== task.template_id) {
        throw httpError(409, "already_bound", "workflow.start_template_bound");
      }
      if (task.workflow_state === "failed") {
        throw httpError(409, "send_back_required", "workflow.start_run_failed");
      }
      if (task.workflow_state !== "idle") {
        throw httpError(409, "workflow_busy", "workflow.start_already_started");
      }
      const dispatch = this.dispatchSelected(task, hasSnapshot, override, custom);
      if (dispatch) {
        if (!resolvedDispatch || readDispatchConfig(this.store).version !== resolvedDispatch.config.version) {
          throw httpError(409, "conflict", "service.dispatch_conflict");
        }
        const envConn = resolvedDispatch.env.connectionId ? this.store.connections.getConnection(resolvedDispatch.env.connectionId) : null;
        if (resolvedDispatch.env.endpointGeneration != null && envConn && envConn.endpoint_generation !== resolvedDispatch.env.endpointGeneration) {
          throw httpError(409, "endpoint_changed", "host.endpoint_changed");
        }
        const connectionMissing = Boolean(resolvedDispatch.env.connectionId && !envConn);
        const gaps = connectionMissing ? [...new Set([...resolvedDispatch.gaps, "connection" as const])] : resolvedDispatch.gaps;
        if (gaps.length > 0) throw stageEnvError(gaps);
        this.preserveWorktreePreference(task, options?.worktree);
        if (!hasSnapshot) this.insertDispatchStage(task, resolvedDispatch, this.stamp());
      } else {
        if (task.worktree_frozen === 0) freezeWorktree(this.store, task, this.store.tasks.getProject(task.project_id), options?.worktree, this.stamp());
        if (!hasSnapshot) {
          this.bindStartingWorkflow(task, actor, override, custom, resolvedDirect);
        }
      }
      const latestTask = this.store.tasks.getTask(taskId) ?? task;
      const project = this.store.tasks.getProject(latestTask.project_id);
      const allStages = this.store.workflow.listTaskStages(taskId);
      assertPendingStagesEnv(this.store, latestTask, project, allStages, this.store.runs.listStageRuns(taskId));
      const unmet = unmetBlocks(this.store, taskId);
      if (unmet.length > 0) {
        markWaiting(this.store, latestTask, unmet, this.stamp(), latestTask.current_stage_id ?? undefined);
        return null;
      }
      const stage = selectPendingStage(latestTask.current_stage_id, allStages);
      return stage ? this.flows.scheduling.prepareStageInTx(taskId, stage.id, actor) : null;
    });
    if (options?.deferRemote) {
      await this.flows.scheduling.settleStageEntry(taskId, prepared, true, { flushWaits: true });
      return;
    }
    await this.flows.scheduling.settleStageEntry(taskId, prepared, options?.deferRemote);
    await this.flushReadyWaits();
  }

  private insertDispatchStage(task: TaskRow, resolved: ResolvedDispatch, timestamp: string): void {
    const first = resolved.env.candidates[0]!;
    this.store.workflow.insertCustomTaskStages(task.id, [{
      position: 0,
      name: "任务分发",
      kind: "agent",
      prompt_template: dispatchPromptOf(resolved.config),
      connection_id: resolved.env.connectionId,
      cwd: resolved.env.cwd,
      provider: first.provider,
      mode_id: first.modeId ?? null,
      thinking_option_id: first.thinkingOptionId ?? null,
      model_candidates_json: JSON.stringify(resolved.env.candidates),
      isolate_workspace: 0,
      delay_seconds: null,
      wait_until: null,
      wait_until_time: null,
      wait_timezone: null,
      auto_advance: 1,
      default_reject_position: null,
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
      allow_agent_dispatch: 1,
      host_weight: 0,
      resource_claims_json: "[]",
    }], timestamp);
    if (resolved.env.cwdSource === "auto" && resolved.env.connectionId && resolved.env.cwd && resolved.env.endpointGeneration != null) {
      const inserted = this.store.workflow.listTaskStages(task.id).find((item) => item.position === 0 && item.allow_agent_dispatch === 1);
      if (inserted) {
        recordDispatchAutoEnv(this.store, task.id, inserted.id, {
          connectionId: resolved.env.connectionId,
          endpointGeneration: resolved.env.endpointGeneration,
          cwd: resolved.env.cwd,
        }, timestamp);
      }
    }
  }

  private bindStartingWorkflow(
    task: TaskRow,
    actor: WorkflowActor,
    override: string | null | undefined,
    custom: StartCustomization | null,
    resolvedDirect: { connectionId: string | null; candidates: ModelCandidate[] } | null,
  ): void {
    const stamp = this.stamp();
    const actorType = actor.kind === "human" ? "human" : actor.kind === "system" ? "system" : "agent";
    const adminPerms = actor.kind === "agent" && !actor.stageRunId ? actor.tokenPermissions : undefined;
    const resActor = actor.stageRunId ? { kind: "run" as const } : { kind: actor.kind, permissions: actor.tokenPermissions };
    if (custom?.mode === "stages") {
      if (adminPerms) assertPrivilegedStagesPermissions(adminPerms, custom.stages);
      assertCustomStartStagesResourceAuthority(this.store, resActor, task, custom.stages);
      validateStagesResourceClaims(this.store, custom.stages, task.project_id);
      this.store.workflow.insertCustomTaskStages(task.id, custom.stages, stamp);
      this.store.tasks.updateTask(task.id, { ...custom.policy, template_id: null, resource_template_id: null, updated_at: stamp });
      this.store.collaboration.insertActivity({
        id: newId("act"), task_id: task.id, actor_type: actorType, actor_name: actor.name, kind: "workflow_customized", created_at: stamp,
        body: customStartActivity({ mode: "stages", stageCount: this.store.workflow.listTaskStages(task.id).length, reason: custom.reason }),
      });
      return;
    }
    const templateId = override || task.template_id || this.store.tasks.getProject(task.project_id)?.default_template_id;
    if (templateId) {
      this.store.workflow.bindTaskTemplate(task.id, templateId, stamp);
      if (custom?.mode !== "patches") return;
      const template = this.store.templates.getWorkflowTemplate(templateId);
      const beforeStages = this.store.workflow.listTaskStages(task.id);
      const map = new Map(beforeStages.flatMap((item) => item.source_stage_id ? [[item.source_stage_id, item.id] as const] : []));
      const ops = remapTemplatePatchOps(custom.ops, map);
      const compiled = tryCompileWorkflowPatch(this.store, task.id, ops, { skipResourceDbValidation: true });
      if (!compiled.ok) throw new HttpError(409, compiled.issue.code, compiled.issue.zh, undefined, compiled.issue.en);
      if (adminPerms) assertWorkflowTopologyPermissions(adminPerms, beforeStages, compiled.stages.map(topologyAfterStage));
      assertStageResourceWriteAuthority(this.store, resActor, { stages: beforeStages, projectId: task.project_id, resourceTemplateId: templateId }, {
        stages: compiled.stages.map((s) => ({ id: s.id, kind: String(s.config.kind), host_weight: (s.config.host_weight as number | null) ?? null, resource_claims_json: String(s.config.resource_claims_json ?? "[]"), allow_agent_dispatch: Number(s.config.allow_agent_dispatch ?? 0) })), projectId: task.project_id, resourceTemplateId: templateId,
      });
      validateWorkflowPatchResources(this.store, ops, task.project_id);
      const body = customStartActivity({ mode: "patches", stageCount: compiled.stages.length, reason: custom.reason, templateName: template?.name });
      const applied = applyWorkflowPatch(this.store, task.id, ops, { kind: actorType, name: actor.name }, { activityBody: body, activityKind: "workflow_customized" });
      this.store.tasks.updateTask(task.id, { template_id: null, updated_at: stamp });
      if (!applied.changed) {
        this.store.collaboration.insertActivity({
          id: newId("act"), task_id: task.id, actor_type: actorType, actor_name: actor.name, kind: "workflow_customized", created_at: stamp, body,
        });
      }
      return;
    }
    if (custom?.mode === "patches") {
      throw httpError(400, "no_template", "template.none_available");
    }
    startDirectRunWorkflow(this.store, task, resolvedDirect, stamp);
  }

  async attachExternalSession(taskId: string, actor: WorkflowActor, input: AttachSessionInput): Promise<AttachSessionResult> {
    return performAttachExternalSession(this.attachContext(), taskId, actor, input);
  }

  async createTaskAndAttachSession(actor: WorkflowActor, createBody: Record<string, unknown>, input: AttachSessionInput, options?: { allowCreationWatchIntent?: boolean; beforeInsertInTx?: () => void; beforeAttachInTx?: (info: { taskId: string; connectionId: string; endpointGeneration: number; serverId: string; agentId: string }) => void }): Promise<AttachSessionResult> {
    return performCreateAndAttachExternalSession(this.attachContext(), actor, createBody, input, options);
  }

  async archiveUnmanagedAgent(connectionId: string, agentId: string, actor: WorkflowActor): Promise<ArchiveUnmanagedAgentResult> {
    if (actor.kind !== "human") throw httpError(403, "forbidden", "session.archive_human_only");
    const lockKey = attachAgentLockKey(this.store, (id) => this.bridge.liveServerId(id), connectionId, agentId);
    return this.exclusive(lockKey, () => performArchiveUnmanagedAgent({ store: this.store, bridge: this.bridge, actor, connectionId, agentId,
      ready: (id) => this.observations.ready(id), inspect: (id, target) => this.observations.inspect(id, target),
      onArchived: (cid, aid, gen) => this.hosts.lateUsage.invalidateAgent(cid, aid, gen) }));
  }

  runUnderAgentLocks<T>(connectionId: string, agentIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(agentIds.map((id) => attachAgentLockKey(this.store, (cid) => this.bridge.liveServerId(cid), connectionId, id)))].sort();
    return this.exclusiveKeys(keys, fn);
  }

  private exclusiveKeys<T>(keys: readonly string[], fn: () => Promise<T>, index = 0): Promise<T> {
    return index >= keys.length ? fn() : this.exclusive(keys[index]!, () => this.exclusiveKeys(keys, fn, index + 1));
  }

  private attachContext(): AttachContext {
    return {
      store: this.store, stamp: () => this.stamp(), knownSecrets: () => this.bridge.knownSecrets(),
      ready: (id) => this.observations.ready(id), inspect: (id, aid) => this.observations.inspect(id, aid), cachedAgent: (id, aid) => this.bridge.cachedAgent(id, aid),
      liveServerId: (id) => this.bridge.liveServerId(id), exclusive: (keys, fn) => this.exclusiveKeys(keys, fn),
      primeAndFollowRunning: (cid, agent, runId, follow = true) => { this.flows.observationsCommit.primeAttachedAgent(cid, agent, 0); if (follow) this.flows.observationsCommit.followCreated(runId); else this.flows.observationsCommit.verifyAttachedWaiting(runId); },
      advanceAfterDeliveryInTx: (t, r, s, a, sum, na, now) => this.flows.delivery.advanceAfterDeliveryInTx(t, r, s, a, sum, na, now),
      settleDelivery: (settlement) => this.flows.delivery.settleDelivery(settlement),
      onBind: (cid, aid, gen) => this.hosts.lateUsage.invalidateAgent(cid, aid, gen),
      eligibility: () => this.hosts.eligibility(),
      scheduleSlotDrain: () => {
        if (!this.stopped) this.track(this.flows.scheduling.drainWaitingSlots(undefined, { deferRemote: true }));
      },
      updateAgentLabels: (cid, aid, labels, gen) => this.bridge.updateAgentLabels(cid, aid, labels, gen),
    };
  }

  async deliverStage(taskId: string, stageRunId: string, actor: WorkflowActor, input: { summary: string; nextAction?: string; expectedRunId?: string | null; responseFinished?: Promise<boolean>; batchSeq?: number; deferRemote?: boolean; onDeliveredInTx?: (ctx: { task: TaskRow; run: StageRunRow; stage: TaskStageRow; now: string }) => void }): Promise<void> {
    const task = requireTask(this.store, taskId);
    assertTaskNotClosed(task);
    const run = this.store.runs.getStageRun(stageRunId);
    if (!run || run.task_id !== taskId) throw httpError(404, "not_found", "stage_run.not_found");
    if (input.expectedRunId !== undefined && (task.current_run_id ?? null) !== input.expectedRunId) {
      throw httpError(409, "not_current", "workflow.run_not_current");
    }
    if (task.current_run_id && task.current_run_id !== run.id) {
      throw httpError(409, "not_current", "workflow.run_not_current");
    }
    const stage = this.store.workflow.getTaskStage(run.task_stage_id);
    if (!stage) throw httpError(404, "not_found", "stage.not_found");
    const stages = this.store.workflow.listTaskStages(taskId);
    const next = stages.find((item) => item.position > stage.position);
    assertAgentDeliverGate(actor, stage, run.status, !next);
    assertCanDeliver(run, actor);
    if (actor.kind === "agent" && stage.allow_agent_dispatch === 1 && !next) {
      throw httpError(409, "dispatch_required", "workflow.dispatch_required");
    }
    const passesHumanGate = actor.kind === "human" || (actor.allowHumanStage === true && stage.kind === "human_only");
    const canAutoComplete = !next && (passesHumanGate || stage.kind === "delay" || stage.auto_advance === 1);
    if (canAutoComplete) {
      this.flows.delivery.completeWorkflowTask(taskId, actor, { ...input, stageRunId: run.id });
      return;
    }
    const advance = stage.kind === "delay" ? Boolean(next) : stage.auto_advance === 1 || passesHumanGate;
    const follow = this.flows.delivery.commit(task, run, stage, next ?? null, advance, actor, input.summary.trim(), input.nextAction ?? "", { expectedRunId: input.expectedRunId, batchSeq: input.batchSeq, onDeliveredInTx: input.onDeliveredInTx });
    this.flows.delivery.settle(follow, input.responseFinished, input.deferRemote);
  }

  noteOutageDeliveryBlocked(runId: string): void {
    const run = this.store.runs.getStageRun(runId);
    if (!run?.paseo_unreachable_at) return;
    const task = this.store.tasks.getTask(run.task_id);
    if (!task || task.current_run_id !== run.id || OPEN_RUN_STATUS[run.status] !== true) return;
    if (run.kind !== "agent" || run.external_session === 1 || run.auto_reject_parked === 1) return;
    if (!run.connection_id) return;
    const connection = this.store.connections.getConnection(run.connection_id);
    if (!connection || connection.inject_folio_mcp !== 0) return;
    if (!runOnCurrentEndpoint(this.store, run)) return;
    if (!run.paseo_agent_id && !run.spawn_nonce) return;
    if (humanBlockHeld(this.store, task) || observedPermissions(this.store, run).length > 0) return;
    const blockedOutageAt = run.paseo_unreachable_at;
    const now = this.stamp();
    this.store.transaction(() => {
      const fresh = this.store.runs.getStageRun(run.id);
      if (!fresh || fresh.paseo_unreachable_at !== blockedOutageAt || fresh.outage_delivery_blocked_at === blockedOutageAt) return;
      this.store.runs.updateStageRun(run.id, { outage_delivery_blocked_at: blockedOutageAt, updated_at: now });
      recordActivity(this.store, task.id, { kind: "system", name: "Folio" }, "outage_delivery_blocked",
        "通信中断期间收到阶段交付请求，已记录，将在恢复查证后自动唤醒重交。", now);
    });
    if (this.observations.ready(run.connection_id) && !this.observations.verifying(run.id)) {
      this.observations.clearRetry(run.id);
      void this.reconcileRun(run.id).catch((error: unknown) => this.reportReconcile(error));
    }
  }

  closePreview(task: TaskRow, runs?: StageRunRow[]): Pick<CloseTaskResult, "remoteNotice" | "blockedDependents"> {
    return this.flows.closure.closePreview(task, runs);
  }

  async closeTask(taskId: string, actor: WorkflowActor, input: Record<string, unknown>): Promise<Omit<CloseTaskResult, "task"> & { task: TaskRow }> {
    return this.flows.closure.closeTask(taskId, actor, input);
  }

  async acceptTask(taskId: string, actor: WorkflowActor, expectedRunId: string | null, options?: { requireDeliveredFinalStage?: boolean }): Promise<void> {
    if (actor.kind !== "human" && (actor.kind !== "agent" || actor.allowWorkflowAdmin !== true || actor.stageRunId)) {
      throw httpError(403, "human_accept_required", "workflow.accept_human_only");
    }
    const task = requireTask(this.store, taskId);
    assertPaseoAction(task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null, actor);
    assertStageDecisionGates(this.store, taskId);
    this.flows.delivery.completeWorkflowTask(taskId, actor, { expectedRunId, requireDeliveredFinalStage: options?.requireDeliveredFinalStage });
  }

  async approveStage(taskId: string, stageId: string, actor: WorkflowActor, input: { summary: string; nextAction?: string; expectedRunId?: string | null }): Promise<void> {
    const task = requireTask(this.store, taskId);
    assertTaskNotClosed(task);
    assertPaseoAction(task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null, actor);
    assertStageDecisionGates(this.store, taskId, stageId);
    assertExpectedRun(task, input.expectedRunId);
    const stage = this.store.workflow.getActiveTaskStage(stageId);
    if (!stage || stage.task_id !== taskId) throw httpError(404, "not_found", "stage.not_found");
    const next = this.store.workflow.listTaskStages(taskId).find((item) => item.position > stage.position);
    if (stage.status === "delivered" && next) {
      if (actor.kind === "agent") requirePermissionSet(actor.tokenPermissions, "workflow:approve_human");
      if (next.status === "pending" && task.current_stage_id === stage.id) {
        await this.flows.scheduling.enterStage(taskId, next.id, actor, { nextAction: input.nextAction ?? "", deferRemote: true, isContinuation: true });
        this.track(this.flushReadyWaits());
      }
      return;
    }
    assertStageRunAligned(this.store, task, stage.id);
    const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
    if (!run || run.task_stage_id !== stageId || OPEN_RUN_STATUS[run.status] !== true) {
      throw httpError(409, "not_active", "workflow.stage_no_passing_run");
    }
    if (actor.kind === "agent") {
      if (actor.tokenPermissions) assertAgentApproveRunGate(actor, run, !next, workflowCloseBlocked(this.store, task, run));
      else if (run.kind === "human_only" && actor.allowHumanStage !== true) throw httpError(403, "forbidden", "workflow.human_stage_token_forbidden");
    }
    await this.deliverStage(taskId, run.id, actor, input);
  }

  async reconcileAfterConnect(): Promise<void> {
    this.store.transaction(() => this.store.workflow.refreshStageWaitStates(this.stamp()));
    await this.flows.resourceResume.recoverSendingResumesOnStartup();
    if (this.stopped) return;
    for (const run of this.store.runs.listStageRunsByStatus(["starting", "running"])) {
      if (this.stopped) return;
      if (this.flows.observationsCommit.isTracked(run.id)) continue;
      await this.reconcileRun(run.id);
    }
    this.flows.timers.settleLaunchingEvents();
    if (this.stopped) return;
    await this.flows.timers.processDueTimers();
    this.flows.timers.arm();
    await this.flows.timers.resumePendingExternalStarts();
    if (this.stopped) return;
    for (const task of this.store.tasks.listTasksByWorkflowState("waiting_dependencies")) {
      if (this.stopped) return;
      try {
        await this.flows.scheduling.wake(task.id);
      } catch (error: unknown) {
        const detail = error instanceof HttpError ? `${error.status} ${error.code}` : error instanceof Error ? error.name : "error";
        console.error("[folio] wake", detail);
      }
    }
    if (!this.stopped) await this.flows.scheduling.drainWaitingSlots();
    if (this.stopped) return;
    await this.flushReadyWaits();
    reconcileAllInboxNotifications(this.store, this.stamp());
  }

  async processDueTimers(nowDate?: Date): Promise<void> {
    return this.flows.timers.processDueTimers(nowDate);
  }

  async declareStageWait(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.flows.stageControls.declareStageWait(taskId, actor, body);
  }

  async cancelStageWait(taskId: string, actor: WorkflowActor, expectedRunId: string | null | undefined): Promise<Record<string, unknown>> {
    return this.flows.stageControls.cancelStageWait(taskId, actor, expectedRunId);
  }

  async spawnChildTasks(taskId: string, actor: WorkflowActor, body: Record<string, unknown>): Promise<{ taskIds: string[] }> {
    return this.flows.stageControls.spawnChildTasks(taskId, actor, body);
  }

  async dispatchTask(taskId: string, actor: WorkflowActor, body: Record<string, unknown>, responseFinished?: Promise<boolean>) {
    return this.flows.taskDispatch.run(taskId, actor, body, responseFinished);
  }
  async dispatchFromSession(actor: DeskAgentActor, dispatchActor: WorkflowActor, body: Record<string, unknown>, options?: { sourceHeaders?: TargetSourceHeaders; responseFinished?: Promise<boolean>; beforeCommitInTx?: () => void }): Promise<SessionDispatchOutcome> {
    return performSessionDispatch({ ...this.attachContext(), bridge: this.bridge, taskDispatch: this.flows.taskDispatch, exclusive: (keys, fn) => this.exclusiveKeys(keys, fn), knownSecrets: () => this.bridge.knownSecrets() }, actor, dispatchActor, body, options);
  }

  async snoozeTimeout(taskId: string, stageId: string, actor: WorkflowActor, input: { expectedRunId: string; extendSeconds?: number }): Promise<void> {
    return this.flows.timers.snoozeTimeout(taskId, stageId, actor, input);
  }

  async rejectStage(taskId: string, targetStageId: string, actor: WorkflowActor, input: { reason: string; nextAction?: string; expectedRunId?: string | null; expectedUnreconciled?: boolean; candidateIndex?: number }): Promise<void> {
    return this.flows.rejections.rejectStage(taskId, targetStageId, actor, input);
  }

  async rejectByRunToken(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    input: { reason: unknown; nextAction?: unknown; targetStageId?: unknown },
  ): Promise<void> {
    return this.flows.rejections.rejectByRunToken(actor, input);
  }

  resetRejectCount(taskId: string, actor: WorkflowActor, inputReason?: unknown): TaskRow {
    return this.flows.rejections.resetRejectCount(taskId, actor, inputReason);
  }

  async updateTaskContentByRun(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    body: Record<string, unknown>,
  ): Promise<{ task: TaskRow; changedFields: string[]; revisionCommentId: string }> {
    return this.flows.content.updateTaskContentByRun(actor, body);
  }

  briefDecisionFlows(): { delivery: DeliveryCommit; rejections: Rejections; resourceResume: ResourceResumeFlow; stamp: () => string } { return { delivery: this.flows.delivery, rejections: this.flows.rejections, resourceResume: this.flows.resourceResume, stamp: () => this.stamp() }; }
  slotWaitEligibility() { return this.hosts.eligibility(); }
  reconcileUnknownResume(taskId: string, actorName: string, body: Record<string, unknown>) { return this.flows.resourceResume.reconcileUnknown(taskId, actorName, body); }
  evaluateBlockedDependents(sourceTaskId: string): Promise<void> { return this.flows.scheduling.evaluateBlockedDependents(sourceTaskId); }
  dependentTaskIds(sourceTaskId: string): string[] { return this.flows.scheduling.dependentTaskIds(sourceTaskId); }
  wakeTasks(taskIds: string[], options?: { deferRemote?: boolean }): Promise<void> { return this.flows.scheduling.wakeTasks(taskIds, options); }
  drainWaitingSlots(projectId?: string, options?: { deferRemote?: boolean }): Promise<void> { return this.flows.scheduling.drainWaitingSlots(projectId, options); }
  settleAcceptedTask(taskId: string, projectId: string): void {
    this.track(this.wakeUnlockedAndDrain(taskId, projectId));
  }
  noteSchedulingChanged(): Promise<void> { return this.flows.scheduling.noteSchedulingChanged(); }
  noteProjectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<void> { return this.flows.scheduling.noteProjectMove(taskId, fromProjectId, toProjectId); }

  private async wakeUnlockedAndDrain(sourceTaskId: string, projectId: string, options?: { batchSeq?: number; deferRemote?: boolean }): Promise<void> {
    if (this.stopped) return;
    const dependents = this.flows.scheduling.dependentTaskIds(sourceTaskId);
    const ready = this.readyTaskIds.splice(0);
    const combined = [...new Set([...dependents, ...ready])];
    if (combined.length > 0) {
      await this.flows.scheduling.wakeTasks(combined, { ...options, flushWaits: true });
    }
    if (this.stopped) return;
    await this.flushReadyWaits(options?.deferRemote ? { deferRemote: true } : undefined);
    if (this.stopped) return;
    await this.flows.scheduling.drainWaitingSlots(projectId, options?.deferRemote ? { deferRemote: true } : undefined);
  }

  private async flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const ids = this.readyTaskIds.splice(0);
      if (ids.length === 0) return;
      await this.flows.scheduling.wakeTasks(ids, { ...options, flushWaits: false });
    }
  }

  private track(work: Promise<void>): void {
    this.bridge.track(work);
  }

  private turnGenerationOf(runId: string): number { return this.turnGeneration.get(runId) ?? 0; }
  private advanceTurnGeneration(runId: string): void { this.turnGeneration.set(runId, this.turnGenerationOf(runId) + 1); }
  private reportReconcile(error: unknown): void { console.error("[folio] workflow reconcile", error instanceof Error ? error.name : "error"); }

  private runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean {
    const run = this.store.runs.getStageRun(runId);
    const task = run ? this.store.tasks.getTask(run.task_id) : null;
    return Boolean(run && task && !isTaskClosed(task) && task.current_run_id === run.id && run.status === status && run.candidate_index === candidateIndex);
  }

  private runStillOpen(runId: string, status: StageRunRow["status"], candidateIndex: number, generation: number): boolean {
    if (this.turnGenerationOf(runId) !== generation) return false;
    const run = this.store.runs.getStageRun(runId);
    if (!run || run.auto_reject_parked === 1 || run.status !== status || run.candidate_index !== candidateIndex) return false;
    return this.store.tasks.getTask(run.task_id)?.current_run_id === run.id;
  }

  private forgetRun(runId: string): void {
    this.flows.observationsCommit.forgetRun(runId);
    this.flows.resourceResume.clearDeferredConflict(runId);
    this.observations.forget(runId);
    this.deferredTokens.delete(runId);
    this.missingStartProbes.delete(runId);
    this.flows.creation.clearConfirm(runId);
  }

  private exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(() => undefined, () => undefined);
    this.chains.set(runId, settled);
    void settled.then(() => { if (this.chains.get(runId) === settled) this.chains.delete(runId); });
    return next;
  }

  private async withLaunchLock<T>(runId: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.launching.has(runId)) return undefined;
    this.launching.add(runId);
    try { return await fn(); } finally { this.launching.delete(runId); }
  }

  private async reconcileRun(runId: string): Promise<void> {
    if (this.stopped || this.launching.has(runId)) return;
    // Startup scans await other runs; a retry may have dispatched this run meanwhile.
    // Only runs admitted to the current task slot are reconciled; each driver owns its checks.
    const run = this.flows.observationsCommit.observedRun(runId);
    if (!run) return;
    await this.drivers.reconcileRun(run, () => reconcileEnginePaseo(run, {
      store: this.store,
      observations: this.observations,
      flows: this.flows,
      exclusive: (id, fn) => this.exclusive(id, fn),
      directoryRetryMs: this.directoryRetryMs,
    }));
  }
}