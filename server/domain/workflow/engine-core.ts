import type { StageRunRow } from "../../store/stage-runs.js";
import type { ExecutionDriverRegistry } from "../ports/execution-driver.js";
import type { WebhookBoundConfig } from "../ports/webhook-execution.js";
import type { WorkflowActor } from "./rules.js";
import type { AgentReuseFlow } from "./agent-reuse.js";
import type { Closure } from "./closure.js";
import type { CreationFlow } from "./creation.js";
import type { DeliveryCommit } from "./delivery-commit.js";
import type { ModelSwitchFlow } from "./model-switch-flow.js";
import type { ObservationsCommit } from "./observations-commit.js";
import type { Rejections } from "./rejections.js";
import type { ResourceResumeFlow } from "./resource-resume-flow.js";
import type { Scheduling } from "./scheduling.js";
import type { StageControls } from "./stage-controls.js";
import type { TaskContent } from "./task-content.js";
import type { TaskDispatchFlow } from "./task-dispatch.js";
import type { Timers } from "./timers.js";

// The engine's own primitives, as the collaborators see them. Everything here is
// process-local coordination — the launch lock, the turn generation, the per-run
// chain, the startup reconcile — that no collaborator may duplicate. Flows are
// reached through the registry below, never through an import of engine.ts, so
// the dependency graph stays one-way: engine -> collaborators -> leaf modules.

export type EngineCore = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  now(): Date;
  isLaunching(runId: string): boolean;
  lockRun(runId: string): void;
  unlockRun(runId: string): void;
  withLaunchLock<T>(runId: string, fn: () => Promise<T>): Promise<T | undefined>;
  exclusive<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  reconcileRun(runId: string): Promise<void>;
  reportReconcile(error: unknown): void;
  turnGenerationOf(runId: string): number;
  advanceTurnGeneration(runId: string): void;
  runStillOpen(runId: string, status: StageRunRow["status"], candidateIndex: number, generation: number): boolean;
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  forgetRun(runId: string): void;
  hasPendingAgentArchive(runId: string): boolean;
  deferredToken(runId: string): string | undefined;
  setDeferredToken(runId: string, token: string): void;
  clearDeferredToken(runId: string): void;
  incrementMissingStartProbe(runId: string): number;
  clearMissingStartProbes(runId: string): void;
  flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void>;
  wakeUnlockedAndDrain(sourceTaskId: string, projectId: string, options?: { batchSeq?: number; deferRemote?: boolean }): Promise<void>;
  deliverDueDelay(taskId: string, runId: string, responseFinished?: Promise<boolean>, batchSeq?: number, deferRemote?: boolean): Promise<void>;
  startWorkflow(taskId: string, actor: WorkflowActor, options?: { deferRemote?: boolean }): Promise<void>;
};

/** Collaborators, filled once the constructors of the ones they call have returned. */
export type WorkflowFlows = {
  modelSwitch: ModelSwitchFlow;
  agentReuse: AgentReuseFlow;
  creation: CreationFlow;
  observationsCommit: ObservationsCommit;
  resourceResume: ResourceResumeFlow;
  delivery: DeliveryCommit;
  scheduling: Scheduling;
  rejections: Rejections;
  stageControls: StageControls;
  content: TaskContent;
  closure: Closure;
  taskDispatch: TaskDispatchFlow;
  timers: Timers;
};

export type WorkflowEngineOptions = {
  now?: () => Date;
  timerPollMs?: number;
  connectionGraceMs?: number;
  directoryRetryMs?: number;
  missingStartRetries?: number;
  createConfirmDelaysMs?: number[];
  demo?: boolean;
  onPaseoReconnect?: () => void;
  drivers: ExecutionDriverRegistry;
  readWebhookConfig: (connectionId: string) => WebhookBoundConfig | null;
};