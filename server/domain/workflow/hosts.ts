import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow } from "../../store/tasks.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import type { AdmissionEligibility } from "../resource-pools/admission.js";
import type { WorkflowArchive } from "../workflow-archive.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { AgentReuseHost } from "./agent-reuse.js";
import { aliasEndpointsForAttach, attachAgentLockKey } from "../attach-session-workspace.js";
import type { ClosureHost, ExternalSessionLabelClear } from "./closure.js";
import type { CreationHost } from "./creation.js";
import type { DeliveryCommitHost } from "./delivery-commit.js";
import type { EngineCore, WorkflowFlows } from "./engine-core.js";
import type { ModelSwitchHost } from "./model-switch-host.js";
import type { ObservationsCommitHost } from "./observations-commit.js";
import type { RejectionsHost } from "./rejections.js";
import type { ResourceResumeHost } from "./resource-resume-flow.js";
import {
  assertCanDeliver,
  candidates,
  hasPendingReviewBrief,
  humanBlockHeld,
  issueToken,
  markWaiting,
  MAX_CREATE_RETRIES,
  recordActivity,
  requireTask,
  runOnCurrentEndpoint,
  stageEnvGaps,
  unmetBlocks,
  type WorkflowActor,
} from "./rules.js";
import type { SchedulingHost } from "./scheduling.js";
import type { StageControlsHost } from "./stage-controls.js";
import type { TaskContentHost } from "./task-content.js";
import type { TaskDispatchHost } from "./task-dispatch.js";
import type { TimersHost } from "./timers.js";
import { LateUsageSettlement } from "./late-usage-settlement.js";

const SYSTEM: WorkflowActor = { kind: "system", name: "Folio" };

// Every collaborator's narrow host, in one place. Each entry is either an engine
// primitive (launch lock, turn generation, chains, reconcile), a free function
// from rules.ts, or a call into another collaborator. Nothing here holds state:
// the flows are read at call time, so a host built before its collaborators exist
// still reaches them once the constructor returns.

export type Hosts = {
  switch: ModelSwitchHost;
  reuse: AgentReuseHost;
  creation: CreationHost;
  observations: ObservationsCommitHost;
  resourceResume: ResourceResumeHost;
  delivery: DeliveryCommitHost;
  scheduling: SchedulingHost;
  rejections: RejectionsHost;
  stageControls: StageControlsHost;
  content: TaskContentHost;
  closure: ClosureHost;
  taskDispatch: TaskDispatchHost;
  timers: TimersHost;
  lateUsage: LateUsageSettlement;
  eligibility: () => AdmissionEligibility;
};

export type HostDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  core: EngineCore;
  flows: () => WorkflowFlows;
  knownSecrets: () => string[];
  archive: WorkflowArchive;
  spawnAgent(run: StageRunRow, token: string, countRetry?: boolean): Promise<unknown>;
  isConnectionReady(connectionId: string): boolean;
  resolveProjectModels: (project: ProjectRow, connectionId?: string | null) => Promise<ModelCandidate[]>;
};

export function buildHosts(deps: HostDeps): Hosts {
  const { store, bridge, observations, core, flows, knownSecrets, archive, spawnAgent, isConnectionReady, resolveProjectModels } = deps;
  const lateUsage = new LateUsageSettlement({ store, bridge, observations, clock: () => core.now(),
    stopped: () => core.stopped(), exclusive: (key, fn) => core.exclusive(key, fn) });
  const prepareLateUsage: DeliveryCommitHost["prepareLateUsage"] = (run, status) => flows().observationsCommit.prepareLateUsage(run, status);
  const activity = (taskId: string, actor: WorkflowActor, kind: string, body: string, at?: string): void => {
    recordActivity(store, taskId, actor, kind, body, at ?? core.stamp());
  };

  let slotDrainQueued = false;
  const scheduleSlotDrain = (_projectId?: string): void => {
    if (core.stopped() || slotDrainQueued) return;
    slotDrainQueued = true;
    core.track(Promise.resolve().then(async () => {
      slotDrainQueued = false;
      if (core.stopped()) return;
      await flows().scheduling.drainWaitingSlots(undefined, { deferRemote: true });
    }));
  };

  const eligibility = (): AdmissionEligibility => ({
    isConnectionReady: (connectionId) => isConnectionReady(connectionId),
    isHumanBlocked: (taskId) => {
      const task = store.tasks.getTask(taskId);
      return task ? humanBlockHeld(store, task) : false;
    },
    hasUnmetBlocks: (taskId) => unmetBlocks(store, taskId).length > 0,
    hasPendingBrief: (taskId, stageId) => hasPendingReviewBrief(store, taskId, stageId),
    hasPendingPermissions: (connectionId, agentId) => {
      const cached = bridge.cachedAgent(connectionId, agentId);
      return Boolean(cached && cached.pendingPermissions.length > 0);
    },
    maxCreateRetries: MAX_CREATE_RETRIES,
  });

  return {
    lateUsage,
    // The model-switch collaborator never sees launching or any run-tracking state
    // or any other mutable container. Everything it may do is one of these closures.
    switch: {
      stopped: () => core.stopped(),
      candidates: (stage) => candidates(stage),
      turnGenerationOf: (runId) => core.turnGenerationOf(runId),
      runStillOpen: (runId, status, candidateIndex, generation) => core.runStillOpen(runId, status, candidateIndex, generation),
      runIsCurrent: (runId, status, candidateIndex) => core.runIsCurrent(runId, status, candidateIndex),
      isLaunching: (runId) => core.isLaunching(runId),
      runOnCurrentEndpoint: (run) => runOnCurrentEndpoint(store, run),
      ownsObservation: (run, ticket) => flows().observationsCommit.ownsObservation(run, ticket),
      injectsFolioMcp: (connectionId) => flows().creation.injectsFolioMcp(connectionId),
      stageAgentWasReused: (run) => flows().agentReuse.stageAgentWasReused(run),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      eligibility,
      switchBaseline: (runId) => flows().observationsCommit.switchBaseline(runId),
      deferredToken: (runId) => core.deferredToken(runId),
      clearDeferredToken: (runId) => core.clearDeferredToken(runId),
      clearMissingStartProbes: (runId) => core.clearMissingStartProbes(runId),
      forgetAgentNote: (connectionId, agentId) => flows().observationsCommit.forgetAgentNote(connectionId, agentId),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      consumeAgentError: (run, error) => flows().observationsCommit.consumeAgentError(run, error),
      rememberBaseline: (run, error) => flows().observationsCommit.rememberBaseline(run, error),
      resumeRun: (run, follow, keepParkedMessage) => flows().observationsCommit.resumeRun(run, follow, keepParkedMessage),
      issueToken: (run, stage, now) => issueToken(store, run, stage, now),
      agentOptions: (input) => flows().creation.agentOptions(
        input.stage, input.run, input.token, input.model, input.respawn,
        input.nonce, input.connectionId, input.placement, input.cwd, input.prompt, input.role ?? null,
      ),
      finishCreate: (input) => flows().creation.finishCreate(
        input.expected, input.connectionId, input.nonce, input.generation,
        input.placement, input.token, input.outcome,
      ),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      captureUsage: (run, usage, updatedAt, usageScopeKey) => flows().observationsCommit.captureUsage(run, usage, updatedAt, usageScopeKey),
      resolveSharedWorkspace: (task, stage, run) => flows().creation.resolveSharedWorkspace(task, stage, run),
      attemptFallbackReuse: (input) => flows().agentReuse.attemptFallbackReuse(
        input.run, input.task, input.stage, input.selected, input.targetIndex, input.placement,
        input.connectionId, input.endpointGeneration, input.sourceAgentId, input.handoff, input.meta, input.resumeMessageId, input.continueIntentId,
      ),
      failRun: (run, reason) => flows().observationsCommit.failRun(run, reason),
      failWorkspacePlacement: (run, placement) => flows().observationsCommit.failWorkspacePlacement(run, placement),
      holdForRecovery: (run, reason, unreachable) => flows().observationsCommit.holdForRecovery(run, reason, unreachable),
      markUnreachable: (run, reason) => flows().observationsCommit.markUnreachable(run, reason),
      clearUnreachable: (run, outcome) => flows().observationsCommit.clearUnreachable(run, outcome),
      parkExecutionError: (run, error, options) => flows().observationsCommit.parkExecutionError(run, error, options),
      parkPermission: (run, message) => flows().observationsCommit.parkPermission(run, message),
      followCreated: (runId) => flows().observationsCommit.followCreated(runId),
      activity: (taskId, kind, body) => activity(taskId, SYSTEM, kind, body),
      exclusive: (runId, fn) => core.exclusive(runId, fn),
      lockRun: (runId) => core.lockRun(runId),
      unlockRun: (runId) => core.unlockRun(runId),
      withLaunchLock: (runId, fn) => core.withLaunchLock(runId, fn),
      scheduleSlotDrain,
      recheckDeferredConflict: (runId) => flows().resourceResume.recheckDeferredConflict(runId),
      clearDeferredConflict: (runId) => flows().resourceResume.clearDeferredConflict(runId),
    },

    // The reuse collaborator gets the same treatment as the model switch: narrow
    // queries, the launch lock, and the engine actions a reuse attempt must settle.
    reuse: {
      stopped: () => core.stopped(),
      candidates: (stage) => candidates(stage),
      runIsCurrent: (runId, status, candidateIndex) => core.runIsCurrent(runId, status, candidateIndex),
      runOnCurrentEndpoint: (run) => runOnCurrentEndpoint(store, run),
      observedRun: (runId) => flows().observationsCommit.observedRun(runId),
      hasPendingAgentArchive: (runId) => core.hasPendingAgentArchive(runId),
      setDeferredToken: (runId, token) => core.setDeferredToken(runId, token),
      clearDeferredToken: (runId) => core.clearDeferredToken(runId),
      forgetAgentNote: (connectionId, agentId) => flows().observationsCommit.forgetAgentNote(connectionId, agentId),
      clearBaseline: (runId) => flows().observationsCommit.clearBaseline(runId),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      issueToken: (run, stage, now) => issueToken(store, run, stage, now),
      settleLaunchingEvents: () => flows().timers.settleLaunchingEvents(),
      followCreated: (runId) => flows().observationsCommit.followCreated(runId),
      noteUnreconciledSpawn: (run, body) => flows().creation.noteUnreconciledSpawn(run, body),
      holdForRecovery: (run, reason, unreachable) => flows().observationsCommit.holdForRecovery(run, reason, unreachable),
      failRun: (run, reason) => flows().observationsCommit.failRun(run, reason),
      markUnreachable: (run, reason) => flows().observationsCommit.markUnreachable(run, reason),
      clearUnreachable: (run, outcome, deferReconcile) => flows().observationsCommit.clearUnreachable(run, outcome, false, deferReconcile),
      activity: (taskId, kind, body) => activity(taskId, SYSTEM, kind, body),
      lockRun: (runId) => core.lockRun(runId),
      unlockRun: (runId) => core.unlockRun(runId),
      eligibility,
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      scheduleSlotDrain,
    },

    // The creation collaborator holds the spawn nonce, the directory claim and the
    // ledger confirmation. The launch lock, the probe counters and every action that
    // settles a run stay in the engine, behind these narrow closures.
    creation: {
      stopped: () => core.stopped(),
      isLaunching: (runId) => core.isLaunching(runId),
      lockRun: (runId) => core.lockRun(runId),
      unlockRun: (runId) => core.unlockRun(runId),
      candidates: (stage) => candidates(stage),
      stageEnvGaps: (stage, project) => stageEnvGaps(stage, project),
      runIsCurrent: (runId, status, candidateIndex) => core.runIsCurrent(runId, status, candidateIndex),
      runOnCurrentEndpoint: (run) => runOnCurrentEndpoint(store, run),
      observedRun: (runId) => flows().observationsCommit.observedRun(runId),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      requireTask: (taskId) => requireTask(store, taskId),
      deferredToken: (runId) => core.deferredToken(runId),
      setDeferredToken: (runId, token) => core.setDeferredToken(runId, token),
      clearDeferredToken: (runId) => core.clearDeferredToken(runId),
      incrementMissingStartProbe: (runId) => core.incrementMissingStartProbe(runId),
      clearMissingStartProbes: (runId) => core.clearMissingStartProbes(runId),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      issueToken: (run, stage, now) => issueToken(store, run, stage, now),
      forgetRun: (runId) => core.forgetRun(runId),
      reconcileReuse: (run, connectionId) => flows().agentReuse.reconcileReuse(run, connectionId),
      tryStageAgentReuse: (task, stage, run, selected, placement, connectionId, endpointGeneration, token) =>
        flows().agentReuse.tryStageAgentReuse(task, stage, run, selected, placement, connectionId, endpointGeneration, token),
      reusesExistingWorkspace: (task, stage) => flows().agentReuse.reusesExistingWorkspace(task, stage),
      continuePendingSwitch: (run, stage, task, pending, respawn, countRetry) =>
        flows().modelSwitch.continuePendingSwitch(run, stage, task, pending, respawn, countRetry),
      materializeStage: (task, stage, project, actor, now, queueWithoutRun, pinnedConnectionId, rejectionJson) =>
        flows().scheduling.materializeStage(task, stage, project, actor, now, queueWithoutRun, pinnedConnectionId, rejectionJson),
      eligibility,
      requestCreateRetry: (run) => flows().resourceResume.requestCreateRetry(run),
      deliverDueDelay: (taskId, runId) => core.deliverDueDelay(taskId, runId),
      drainIfYielded: (taskId) => flows().scheduling.drainIfYielded(taskId),
      scheduleSlotDrain,
      failRun: (run, error, workspaceRestoreSuggested) => flows().observationsCommit.failRun(run, error, workspaceRestoreSuggested),
      failSession: (run, reason, error) => flows().observationsCommit.failSession(run, reason, error),
      failWorkspacePlacement: (run, placement) => flows().observationsCommit.failWorkspacePlacement(run, placement),
      holdForRecovery: (run, reason, unreachable) => flows().observationsCommit.holdForRecovery(run, reason, unreachable),
      markUnreachable: (run, reason) => flows().observationsCommit.markUnreachable(run, reason),
      clearUnreachable: (run, outcome, once, deferReconcile) => flows().observationsCommit.clearUnreachable(run, outcome, once, deferReconcile),
      silenceUnreachable: (run) => flows().observationsCommit.silenceUnreachable(run),
      settleLaunchingEvents: () => flows().timers.settleLaunchingEvents(),
      settleLaunchingExternalEvents: (taskId, outcome) => flows().timers.settleLaunchingExternalEvents(taskId, outcome),
      followCreated: (runId) => flows().observationsCommit.followCreated(runId),
      reportReconcile: (error) => core.reportReconcile(error),
      activity: (taskId, kind, body) => activity(taskId, SYSTEM, kind, body),
      stamp: () => core.stamp(),
    },

    // The observation-commit collaborator routes observations and tracking; the
    // engine keeps the launch lock, the turn generation, the per-run chain and the
    // startup reconcile it must coordinate across all collaborators.
    observations: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      isLaunching: (runId) => core.isLaunching(runId),
      exclusive: (runId, fn) => core.exclusive(runId, fn),
      reconcileRun: (runId) => core.reconcileRun(runId),
      reportReconcile: (error) => core.reportReconcile(error),
      runOnCurrentEndpoint: (run) => runOnCurrentEndpoint(store, run),
      turnGenerationOf: (runId) => core.turnGenerationOf(runId),
      runStillOpen: (runId, status, candidateIndex, generation) => core.runStillOpen(runId, status, candidateIndex, generation),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      settleLaunchingEvents: () => flows().timers.settleLaunchingEvents(),
      scheduleSlotDrain,
      requestOutageDeliveryWake: (run, collected) => flows().resourceResume.requestOutageDeliveryWake(run, collected),
      requestInterruptedResume: (run, agent) => flows().resourceResume.requestInterruptedResume(run, agent),
      onObservedAgentState: (run, agent) => flows().resourceResume.onObservedAgentState(run, agent),
      activity: (taskId, kind, body) => activity(taskId, SYSTEM, kind, body),
      stamp: () => core.stamp(),
    },

    resourceResume: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      stamp: () => core.stamp(),
      isLaunching: (runId) => core.isLaunching(runId),
      hasPendingAgentArchive: (runId) => core.hasPendingAgentArchive(runId),
      exclusive: (runId, fn) => core.exclusive(runId, fn),
      settleProviderContinue: (run, agent, pending) => flows().modelSwitch.settleObservedProviderContinue(run, agent, pending),
      turnGenerationOf: (runId) => core.turnGenerationOf(runId),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      runOnCurrentEndpoint: (run) => runOnCurrentEndpoint(store, run),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      forgetAgentNote: (connectionId, agentId) => flows().observationsCommit.forgetAgentNote(connectionId, agentId),
      follow: (runId) => flows().observationsCommit.followCreated(runId),
      resumeRun: (run, follow, keepParkedMessage, deferReconcile, options) =>
        flows().observationsCommit.resumeRun(run, follow, keepParkedMessage, deferReconcile, options),
      parkIdle: (run, collected, options) => flows().observationsCommit.parkIdle(run, collected, options),
      parkInterrupted: (run, info, activityKind, options) => flows().observationsCommit.parkInterrupted(run, info, activityKind, options),
      scheduleSlotDrain,
      drainWaitingSlots: (options) => flows().scheduling.drainWaitingSlots(undefined, options),
      eligibility,
      spawnAgent: (run, token, countRetry) => spawnAgent(run, token, countRetry),
      continuePendingSwitch: (run, stage, task, pending, reuseChecked, countRetry) =>
        flows().modelSwitch.continuePendingSwitch(run, stage, task, pending, reuseChecked, countRetry),
      executeQueuedSwitch: (run, record) => flows().modelSwitch.executeQueuedSwitch(run, record),
      adoptMatchedStart: (run, found) => flows().creation.adoptMatchedStart(run, found),
      recheckDeferredConflict: (runId) => flows().resourceResume.recheckDeferredConflict(runId),
      reconcileMissingSpawn: (run) => flows().creation.reconcileMissingSpawn(run),
      reconcileRun: (runId) => core.reconcileRun(runId),
      deferredToken: (runId) => core.deferredToken(runId),
      activity: (taskId, kind, body) => activity(taskId, SYSTEM, kind, body),
    },

    delivery: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      spawnAgent: (run, token) => spawnAgent(run, token),
      assertCanDeliver: (run, actor) => assertCanDeliver(run, actor),
      unmetBlocks: (taskId) => unmetBlocks(store, taskId),
      markWaiting: (task, links, stageId) => markWaiting(store, task, links, core.stamp(), stageId),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      prepareLateUsage,
      forgetRun: (runId) => core.forgetRun(runId),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      activity: (taskId, actor, kind, body) => activity(taskId, actor, kind, body),
      recordActivity: (taskId, actor, kind, body, at) => recordActivity(store, taskId, actor, kind, body, at),
      materializeStage: (task, stage, project, actor, now, queueWithoutRun, options) =>
        flows().scheduling.materializeStage(task, stage, project, actor, now, queueWithoutRun, undefined, null, options),
      deliverDueDelay: (taskId, runId, responseFinished, batchSeq, deferRemote) => core.deliverDueDelay(taskId, runId, responseFinished, batchSeq, deferRemote),
      evaluateBlockedDependents: (taskId, batchSeq) => flows().scheduling.evaluateBlockedDependents(taskId, batchSeq),
      flushReadyWaits: () => core.flushReadyWaits(),
      wakeUnlockedAndDrain: (taskId, projectId, options) => core.wakeUnlockedAndDrain(taskId, projectId, options),
      drainWaitingSlots: (projectId) => flows().scheduling.drainWaitingSlots(projectId),
      settleLaunchingExternalEvents: (taskId, outcome) => flows().timers.settleLaunchingExternalEvents(taskId, outcome),
      stamp: () => core.stamp(),
    },

    scheduling: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      stamp: () => core.stamp(),
      now: () => core.now(),
      eligibility,
      deliverDueDelay: (taskId, runId, batchSeq, deferRemote) => core.deliverDueDelay(taskId, runId, undefined, batchSeq, deferRemote),
      spawnAgent: (run, token) => spawnAgent(run, token),
      claimQueuedResumeInTx: (taskId, runId, elig, now) => flows().resourceResume.claimQueuedInTx(taskId, runId, elig, now),
      dispatchClaimedResume: (claimed) => flows().resourceResume.dispatchClaimedResume(claimed),
      settleLaunchingExternalEvents: (taskId, outcome) => flows().timers.settleLaunchingExternalEvents(taskId, outcome),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      flushReadyWaits: (options) => core.flushReadyWaits(options),
    },

    rejections: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      stamp: () => core.stamp(),
      isLaunching: (runId) => core.isLaunching(runId),
      candidates: (stage) => candidates(stage),
      humanBlockHeld: (task) => humanBlockHeld(store, task),
      activity: (taskId, actor, kind, body, at) => activity(taskId, actor, kind, body, at),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      prepareLateUsage,
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      prepareStageInTx: (taskId, stageId, actor, options) => flows().scheduling.prepareStageInTx(taskId, stageId, actor, options),
      spawnAgent: (run, token) => spawnAgent(run, token),
      deliverDueDelay: (taskId, runId) => core.deliverDueDelay(taskId, runId),
      flushReadyWaits: () => core.flushReadyWaits(),
      drainWaitingSlots: (projectId) => flows().scheduling.drainWaitingSlots(projectId),
    },

    stageControls: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      stamp: () => core.stamp(),
      knownSecrets: () => knownSecrets(),
      isLaunching: (runId) => core.isLaunching(runId),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      drainWaitingSlots: (projectId, options) => flows().scheduling.drainWaitingSlots(projectId, options),
      flushReadyWaits: (options) => core.flushReadyWaits(options),
      runAdmissionTx: (fn) => flows().scheduling.runTransaction(fn),
      prepareStageInTx: (taskId, stageId, actor) => flows().scheduling.prepareStageInTx(taskId, stageId, actor),
      settleStageEntry: (taskId, prepared, deferRemote, options) => flows().scheduling.settleStageEntry(taskId, prepared, deferRemote, options),
      spawnAgent: (run, token) => spawnAgent(run, token),
      deliverDueDelay: (taskId, runId) => core.deliverDueDelay(taskId, runId),
      resolveProjectModels: (project, connectionId) => resolveProjectModels(project, connectionId),
    },

    content: { stamp: () => core.stamp() },

    taskDispatch: {
      stopped: () => core.stopped(),
      track: (work) => core.track(work),
      stamp: () => core.stamp(),
      knownSecrets: () => knownSecrets(),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      prepareLateUsage,
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      adoptCachedSpawn: (runId) => flows().creation.adoptCachedSpawn(runId),
      materializeStage: (task, stage, project, actor, now, queueWithoutRun) =>
        flows().scheduling.materializeStage(task, stage, project, actor, now, queueWithoutRun, undefined, null, { isContinuation: false }),
      deliverDueDelay: (taskId, runId, responseFinished) => core.deliverDueDelay(taskId, runId, responseFinished),
      spawnAgent: (run, token) => spawnAgent(run, token),
      startWorkflow: (taskId, actor, options) => core.startWorkflow(taskId, actor, options),
      evaluateBlockedDependents: (taskId) => flows().scheduling.evaluateBlockedDependents(taskId),
      flushReadyWaits: () => core.flushReadyWaits(),
      wakeUnlockedAndDrain: (taskId, projectId, options) => core.wakeUnlockedAndDrain(taskId, projectId, options),
      drainWaitingSlots: (projectId, options) => flows().scheduling.drainWaitingSlots(projectId, options),
      enqueueArchive: (taskId, deliveredRunId, completionId, response, nextLaunch) =>
        archive.enqueue(taskId, deliveredRunId, completionId, response, nextLaunch),
      enqueueClose: (taskId) => archive.enqueueClose(taskId),
      activity: (taskId, actor, kind, body, at) => activity(taskId, actor, kind, body, at),
      resolveProjectModels: (project, connectionId) => resolveProjectModels(project, connectionId),
    },

    closure: {
      stamp: () => core.stamp(),
      track: (work) => core.track(work),
      captureCachedUsage: (run) => flows().observationsCommit.captureCachedUsage(run),
      advanceTurnGeneration: (runId) => core.advanceTurnGeneration(runId),
      forgetRun: (runId) => core.forgetRun(runId),
      enqueueClose: (taskId) => archive.enqueueClose(taskId),
      clearExternalSessionLabel: async ({ taskId, connectionId, agentId, endpointGeneration }: ExternalSessionLabelClear) => {
        if (core.stopped() || !store.isOpen() || !bridge.isLive(connectionId)) return;
        const lockKey = attachAgentLockKey(store, (id) => bridge.liveServerId(id), connectionId, agentId);
        await core.exclusive(lockKey, async () => {
          if (core.stopped() || !store.isOpen() || !bridge.isLive(connectionId)) return;
          const connection = store.connections.getConnection(connectionId);
          if (!connection || connection.endpoint_generation !== endpointGeneration) return;
          const endpoints = aliasEndpointsForAttach(store, connection, null, (id) => bridge.liveServerId(id));
          if (endpoints.some((ep) => store.runs.openStageBindings(ep.connectionId, ep.endpointGeneration).some((b) => b.agentId === agentId))) return;
          if (store.runs.agentBoundToOtherTask({
            taskId,
            agentId,
            endpoints: endpoints.map((ep) => ({ connectionId: ep.connectionId, endpointGeneration: ep.verifiedHost ? null : ep.endpointGeneration })),
          })) return;
          const answer = await observations.inspect(connectionId, agentId);
          if (!answer.ok || !answer.value || answer.value.labels?.["folio.task_id"]?.trim() !== taskId) return;
          if (core.stopped() || !store.isOpen() || !bridge.isLive(connectionId)) return;
          if (store.connections.getConnection(connectionId)?.endpoint_generation !== endpointGeneration) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const update = bridge.updateAgentLabels(connectionId, agentId, { "folio.task_id": "" }, endpointGeneration);
          void update.catch(() => undefined);
          const timeout = new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error("label_clear_timeout")), 5000); timer.unref?.(); });
          try { await Promise.race([update, timeout]); } finally { if (timer) clearTimeout(timer); }
          if (core.stopped() || !store.isOpen() || !bridge.isLive(connectionId)) return;
          if (store.connections.getConnection(connectionId)?.endpoint_generation !== endpointGeneration) return;
          bridge.acceptWorkflowObservation(connectionId, { ...answer.value, labels: { ...(answer.value.labels ?? {}), "folio.task_id": "" } });
        });
      },
      flushReadyWaits: (options) => core.flushReadyWaits(options),
      drainWaitingSlots: (projectId, options) => flows().scheduling.drainWaitingSlots(projectId, options),
    },

    timers: {
      stopped: () => core.stopped(),
      now: () => core.now(),
      stamp: () => core.stamp(),
      knownSecrets: () => knownSecrets(),
      activity: (taskId, actor, kind, body, at) => activity(taskId, actor, kind, body, at),
      exclusive: (runId, fn) => core.exclusive(runId, fn),
      commitDelivery: (task, run, stage, next, advance, actor, summary, nextAction) =>
        flows().delivery.commit(task, run, stage, next, advance, actor, summary, nextAction),
      settleDelivery: (follow) => flows().delivery.settle(follow),
      completeWorkflowTask: (taskId, actor, input) => flows().delivery.completeWorkflowTask(taskId, actor, input),
      startWorkflow: (taskId, actor, options) => core.startWorkflow(taskId, actor, options),
    },
    eligibility,
  };
}