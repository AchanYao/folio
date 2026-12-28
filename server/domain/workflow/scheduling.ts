import { selectPendingStage } from "@shared/pending-stage.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { newId } from "../../crypto.js";
import { HttpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRejection, StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { evaluateUnifiedAdmission, presentSlotWaitForTask, type AdmissionEligibility } from "../resource-pools/admission.js";
import { assertStagePoolsValidForTask } from "../resource-pools/guards.js";
import type { ClaimedQueuedResume } from "../resource-pools/resume.js";
import { isTaskClosed } from "../task-closure.js";
import { parseHistory } from "./model-switch-state.js";
import {
  candidates,
  computeStageWakeAt,
  humanBlockHeld,
  issueToken,
  markWaiting,
  openRuns,
  recordActivity,
  unmetBlocks,
  type StageMaterial,
  type WorkflowActor,
} from "./rules.js";

// Unified resource-pool admission and cross-project slot draining.
// Every start and same-run resume shares one global ordering and reservation table
// (`evaluateUnifiedAdmission`). Batch holds ensure siblings woken together share
// one `slot_wait_seq` batch before any deferred drain runs.

export type StageEnterOptions = {
  fromQueue?: boolean;
  deferRemote?: boolean;
  flushWaits?: boolean;
  rejectionJson?: string;
  nextAction?: string;
  isContinuation?: boolean;
  batchSeq?: number;
  batchCollectOnly?: boolean;
  excludeTaskIds?: ReadonlySet<string>;
};

export type SchedulingHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  now(): Date;
  eligibility(): AdmissionEligibility;
  deliverDueDelay(taskId: string, runId: string, batchSeq?: number, deferRemote?: boolean): Promise<void>;
  spawnAgent(run: StageRunRow, token: string): Promise<void>;
  claimQueuedResumeInTx(taskId: string, runId: string, eligibility: AdmissionEligibility, now: string): ClaimedQueuedResume | null;
  dispatchClaimedResume(claimed: ClaimedQueuedResume): Promise<void>;
  settleLaunchingExternalEvents(taskId: string, outcome: "started"): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void>;
};

export type SchedulingDeps = { store: FolioStore; host: SchedulingHost };

export class Scheduling {
  private batchHoldDepth = 0;
  private deferredDrain = false;
  private pendingWaitActivities = new Set<string>();

  private holdBatch(): void {
    this.batchHoldDepth += 1;
  }

  private releaseBatch(): boolean {
    this.batchHoldDepth = Math.max(0, this.batchHoldDepth - 1);
    if (this.batchHoldDepth > 0) return false;
    const needed = this.deferredDrain;
    this.deferredDrain = false;
    return needed;
  }

  private async launchOfflineFreeBatchWaiters(ids: readonly string[], options?: { deferRemote?: boolean }): Promise<void> {
    const eligibility = this.host.eligibility();
    if (!eligibility.isConnectionReady) return;
    for (const taskId of ids) {
      if (this.host.stopped()) return;
      if (this.store.tasks.getTask(taskId)?.workflow_state !== "waiting_slot") continue;
      const prepared = this.store.transaction(() => {
        const task = this.store.tasks.getTask(taskId);
        if (!task || isTaskClosed(task) || task.workflow_state !== "waiting_slot" || !task.current_stage_id) return null;
        const stage = this.store.workflow.getActiveTaskStage(task.current_stage_id);
        if (!stage || stage.kind !== "agent") return null;
        const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
        const connectionId = run?.connection_id ?? stage.connection_id ?? this.store.tasks.getProject(task.project_id)?.default_connection_id;
        if (!connectionId || eligibility.isConnectionReady?.(connectionId)) return null;
        if (!run) return this.prepareStageInTx(taskId, stage.id, { kind: "system", name: "Folio" }, { fromQueue: true });
        if (run.task_id !== taskId || run.task_stage_id !== stage.id || run.status !== "starting" || run.paseo_agent_id || run.spawn_nonce || unmetBlocks(this.store, taskId).length) return null;
        const evaluated = evaluateUnifiedAdmission(this.store, { eligibility, forceIncludeTaskId: taskId }).byTaskId.get(taskId);
        return evaluated?.admissible && evaluated.candidate.mode === "start" ? this.claimReservedStartInTx(task, stage, run, this.host.stamp()) : null;
      });
      if (prepared?.kind === "agent") await this.startPreparedAgent(prepared.run, prepared.token, options?.deferRemote);
    }
  }

  private flushPendingWaitActivities(): void {
    if (this.pendingWaitActivities.size === 0 || this.host.stopped()) return;
    const ids = [...this.pendingWaitActivities];
    this.pendingWaitActivities.clear();
    const now = this.host.stamp();
    for (const taskId of ids) {
      const task = this.store.tasks.getTask(taskId);
      if (!task || task.workflow_state !== "waiting_slot") continue;
      const wait = presentSlotWaitForTask(this.store, task, this.host.eligibility());
      const body = wait && wait.missing.length > 0
        ? wait.missing.some((m) => m.cause === "capacity")
          ? `资源池「${wait.missing.filter((m) => m.cause === "capacity").map((m) => m.name).join("、")}」余量不足，任务在排队。`
          : `前方有更优先的任务在等「${wait.missing.map((m) => m.name).join("、")}」，任务在排队。`
        : "资源池容量不足，任务在排队。";
      recordActivity(this.store, taskId, { kind: "system", name: "Folio" }, "waiting_slot", body, now);
    }
  }

  private logIsolated(scope: string, error: unknown): void {
    console.error(`[folio] ${scope}`, error instanceof HttpError ? `${error.status} ${error.code}` : error instanceof Error ? error.name : "error");
  }

  private async runPostStep(scope: string, work: () => Promise<void>, isolate?: boolean): Promise<void> {
    try { await work(); } catch (error: unknown) { if (!isolate) throw error; this.logIsolated(scope, error); }
  }

  constructor(private readonly deps: SchedulingDeps) {}

  private get store(): FolioStore {
    return this.deps.store;
  }

  private get host(): SchedulingHost {
    return this.deps.host;
  }

  async evaluateBlockedDependents(sourceTaskId: string, batchSeq?: number): Promise<void> {
    await this.wakeTasks(this.dependentTaskIds(sourceTaskId), batchSeq !== undefined ? { batchSeq } : undefined);
  }

  dependentTaskIds(sourceTaskId: string): string[] {
    const ids = this.store
      .tasks.listBlockLinks()
      .filter((link) => link.source_task_id === sourceTaskId)
      .map((link) => link.target_task_id);
    return [...new Set(ids)];
  }

  async wakeTasks(taskIds: string[], options?: { deferRemote?: boolean; flushWaits?: boolean; batchSeq?: number }): Promise<void> {
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) return;

    // Sort by task creation order so siblings woken in one batch enter in deterministic age order.
    const ranked = [...ids].sort((leftId, rightId) => this.compareTaskAge(leftId, rightId));
    const batchMode = ranked.length > 1 || this.batchHoldDepth > 0 || options?.batchSeq !== undefined;
    let sharedBatchSeq: number | undefined = options?.batchSeq;
    if (batchMode && sharedBatchSeq === undefined && ranked.some((id) => this.store.tasks.getTask(id)?.workflow_state === "waiting_dependencies")) {
      sharedBatchSeq = this.store.transaction(() => this.store.resources.nextSlotWaitSeq());
    }
    const allocateBatchSeq = (): number | undefined => {
      if (!batchMode) return undefined;
      if (sharedBatchSeq === undefined) {
        sharedBatchSeq = this.store.transaction(() => this.store.resources.nextSlotWaitSeq());
      }
      return sharedBatchSeq;
    };

    if (batchMode) this.holdBatch();
    try {
      for (const taskId of ranked) {
        if (this.host.stopped()) return;
        try {
          await this.wake(taskId, { ...options, allocateBatchSeq });
        } catch (error: unknown) {
          // 上游结单事务已经提交。一张下游拒绝结单不能取消其余下游，也不能让调用方跳过随后的槽位清理。
          this.logIsolated("wake", error);
        }
      }
    } finally {
      await this.finishBatchRelease(batchMode && this.releaseBatch(), options);
      if (options?.flushWaits !== false && !this.host.stopped()) {
        await this.runPostStep("wait", () => this.host.flushReadyWaits(options?.deferRemote ? { deferRemote: true } : undefined), options?.deferRemote);
      }
    }
  }

  private async finishBatchRelease(needDrain: boolean, options?: { deferRemote?: boolean }): Promise<void> {
    if (needDrain && !this.host.stopped()) await this.runPostStep("slot", () => this.drainWaitingSlots(undefined, options), options?.deferRemote);
    if (this.batchHoldDepth > 0 || this.host.stopped() || this.pendingWaitActivities.size === 0) return;
    const ids = [...this.pendingWaitActivities];
    await this.runPostStep("slot", () => this.launchOfflineFreeBatchWaiters(ids, options), options?.deferRemote);
    if (this.batchHoldDepth === 0) this.flushPendingWaitActivities();
  }

  private compareTaskAge(leftId: string, rightId: string): number {
    const left = this.store.tasks.getTask(leftId);
    const right = this.store.tasks.getTask(rightId);
    if (!left || !right) return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  }

  async drainWaitingSlots(_projectId?: string, options?: { deferRemote?: boolean }): Promise<void> {
    if (this.batchHoldDepth > 0) {
      this.deferredDrain = true;
      return;
    }
    if (this.host.stopped()) return;
    const deferRemote = Boolean(options?.deferRemote);
    const MAX_CLAIMS = 500;
    const tried = new Set<string>();
    const failed = new Set<string>();
    const pendingWork: Array<() => Promise<void>> = [];
    let claims = 0;
    try {
      while (claims < MAX_CLAIMS) {
        claims += 1;
        if (this.host.stopped()) return;
        if (this.batchHoldDepth > 0) {
          this.deferredDrain = true;
          return;
        }
        let claimingId: string | null = null;
        type Claimed =
          | { mode: "released"; taskId: string }
          | { mode: "spawn"; taskId: string; run: StageRunRow; token: string }
          | { mode: "settled"; taskId: string; prepared: StageMaterial }
          | { mode: "resume"; taskId: string; claimed: ClaimedQueuedResume };
        let claimed: Claimed | null;
        try {
          claimed = this.store.transaction((): Claimed | null => {
            const now = this.host.stamp();
            for (const waiting of this.store.tasks.listTasks({ workflowState: "waiting_slot" })) {
              const unmet = unmetBlocks(this.store, waiting.id);
              if (unmet.length > 0) {
                const reservedRun = waiting.current_run_id ? this.store.runs.getStageRun(waiting.current_run_id) : null;
                let stageId = waiting.current_stage_id ?? undefined;
                let rejectionJson = waiting.pending_stage_rejection_json ?? null;
                if (reservedRun && reservedRun.task_id === waiting.id && reservedRun.status === "starting" && !reservedRun.paseo_agent_id && !reservedRun.spawn_nonce) {
                  this.store.auth.revokeRunTokens(reservedRun.id, now);
                  this.store.runs.updateStageRun(reservedRun.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null, resource_resume_json: null });
                  this.host.advanceTurnGeneration(reservedRun.id);
                  this.host.forgetRun(reservedRun.id);
                  stageId = reservedRun.task_stage_id;
                  rejectionJson = reservedRun.rejection_json ?? rejectionJson;
                }
                markWaiting(this.store, waiting, unmet, now, stageId, rejectionJson);
                reconcileInboxNotificationTasks(this.store, [waiting.id], { now });
                continue;
              }
              if (!tried.has(waiting.id) && !failed.has(waiting.id)) {
                const nextStage = this.pendingStage(waiting);
                if (nextStage && nextStage.kind !== "agent") {
                  claimingId = waiting.id;
                  const prepared = this.prepareStageInTx(waiting.id, nextStage.id, { kind: "system", name: "Folio" }, { fromQueue: true, excludeTaskIds: failed });
                  if (!prepared) {
                    tried.add(waiting.id);
                    failed.add(waiting.id);
                    return { mode: "released", taskId: waiting.id };
                  }
                  return { mode: "settled", taskId: waiting.id, prepared };
                }
              }
            }
            const eligibility = this.host.eligibility();
            const evaluation = evaluateUnifiedAdmission(this.store, {
              eligibility,
              excludeTaskIds: failed,
            });
            const nextEval = evaluation.ordered.find((item) => item.admissible && !tried.has(item.candidate.taskId));
            if (!nextEval) return null;
            const { candidate } = nextEval;
            claimingId = candidate.taskId;

            if (candidate.mode === "resume" && candidate.runId) {
              const resumed = this.host.claimQueuedResumeInTx(candidate.taskId, candidate.runId, eligibility, now);
              if (!resumed) {
                tried.add(candidate.taskId);
                failed.add(candidate.taskId);
                return { mode: "released", taskId: candidate.taskId };
              }
              return { mode: "resume", taskId: candidate.taskId, claimed: resumed };
            }

            const task = this.store.tasks.getTask(candidate.taskId);
            if (!task || task.workflow_state !== "waiting_slot") {
              tried.add(candidate.taskId);
              failed.add(candidate.taskId);
              return { mode: "released", taskId: candidate.taskId };
            }
            const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
            if (run && run.task_id === task.id && run.status === "starting" && !run.paseo_agent_id && !run.spawn_nonce) {
              const stage = this.store.workflow.getTaskStage(run.task_stage_id);
              if (!stage) {
                tried.add(task.id);
                failed.add(task.id);
                return { mode: "released", taskId: task.id };
              }
              const unmet = unmetBlocks(this.store, task.id);
              if (unmet.length > 0) {
                this.store.auth.revokeRunTokens(run.id, now);
                this.store.runs.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null, resource_resume_json: null });
                this.host.advanceTurnGeneration(run.id);
                this.host.forgetRun(run.id);
                markWaiting(this.store, task, unmet, now, stage.id, run.rejection_json ?? null);
                reconcileInboxNotificationTasks(this.store, [task.id], { now });
                return { mode: "released", taskId: task.id };
              }
              return { mode: "spawn", taskId: task.id, ...this.claimReservedStartInTx(task, stage, run, now) };
            }
            const nextStage = this.pendingStage(task);
            if (!nextStage) {
              tried.add(task.id);
              failed.add(task.id);
              return { mode: "released", taskId: task.id };
            }
            const prepared = this.prepareStageInTx(task.id, nextStage.id, { kind: "system", name: "Folio" }, { fromQueue: true, excludeTaskIds: failed });
            if (!prepared) {
              tried.add(task.id);
              failed.add(task.id);
              return { mode: "released", taskId: task.id };
            }
            if (prepared.kind === "agent") {
              return { mode: "spawn", taskId: task.id, run: prepared.run, token: prepared.token };
            }
            return { mode: "settled", taskId: task.id, prepared };
          });
        } catch (error: unknown) {
          if (!claimingId) throw error;
          this.logIsolated("slot", error);
          tried.add(claimingId);
          failed.add(claimingId);
          continue;
        }
        if (!claimed) break;
        if (claimed.mode === "released") continue;
        const executeClaim = async (): Promise<void> => {
          if (claimed.mode === "resume") {
            await this.runClaimedResume(claimed.claimed, deferRemote);
          } else if (claimed.mode === "spawn") {
            await this.startPreparedAgent(claimed.run, claimed.token, deferRemote);
          } else {
            await this.settleStageEntry(claimed.taskId, claimed.prepared, deferRemote, { fromQueue: true });
          }
        };
        if (claimed.mode === "resume") tried.add(claimed.taskId);
        if (deferRemote) {
          try {
            await executeClaim();
          } catch (error: unknown) {
            this.logIsolated("slot", error);
            tried.add(claimed.taskId);
            failed.add(claimed.taskId);
          }
        } else {
          pendingWork.push(executeClaim);
        }
      }
      if (pendingWork.length > 0 && !this.host.stopped()) {
        await Promise.all(pendingWork.map(async (work) => {
          try {
            await work();
          } catch (error: unknown) {
            this.logIsolated("slot", error);
          }
        }));
      }
    } finally {
      if (!this.host.stopped()) await this.runPostStep("wait", () => this.host.flushReadyWaits(deferRemote ? { deferRemote: true } : undefined), deferRemote);
    }
  }

  private async runClaimedResume(claimed: ClaimedQueuedResume, deferRemote?: boolean): Promise<void> {
    if (deferRemote) {
      this.host.track((async () => {
        try {
          await this.host.dispatchClaimedResume(claimed);
        } catch (error: unknown) {
          this.logIsolated("resume", error);
        }
      })());
      return;
    }
    await this.host.dispatchClaimedResume(claimed);
  }

  private claimReservedStartInTx(task: TaskRow, stage: TaskStageRow, run: StageRunRow, now: string): StageMaterial {
    const store = this.store;
    const status = humanBlockHeld(store, task) ? task.status : "in_progress";
    store.tasks.updateTask(task.id, { workflow_state: "running", slot_wait_seq: null, slot_continuation: 0, updated_at: now, status });
    store.runs.updateStageRun(run.id, { started_at: now, updated_at: now });
    store.auth.revokeRunTokens(run.id, now);
    reconcileInboxNotificationTasks(store, [task.id], { now });
    return { kind: "agent", run: { ...run, started_at: now, updated_at: now }, token: issueToken(store, run, stage, now) };
  }

  async drainIfYielded(taskId: string, options?: { deferRemote?: boolean }): Promise<void> {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_slot") return;
    await this.drainWaitingSlots(undefined, options);
  }

  async noteSchedulingChanged(): Promise<void> {
    await this.drainWaitingSlots();
  }

  async noteProjectMove(_taskId: string, fromProjectId: string, toProjectId: string): Promise<void> {
    if (fromProjectId === toProjectId) return;
    await this.drainWaitingSlots();
  }

  private async launch(taskId: string, actor: WorkflowActor, options?: StageEnterOptions): Promise<void> {
    const task = this.store.tasks.getTask(taskId);
    if (!task || isTaskClosed(task)) return;
    const unmet = unmetBlocks(this.store, taskId);
    if (unmet.length > 0) {
      const now = this.host.stamp();
      this.store.transaction(() => {
        markWaiting(this.store, task, unmet, now, task.current_stage_id ?? undefined);
        reconcileInboxNotificationTasks(this.store, [task.id], { now });
      });
      return;
    }
    const stage = this.pendingStage(task);
    if (!stage) return;
    await this.enterStage(taskId, stage.id, actor, options);
  }

  private pendingStage(task: TaskRow): TaskStageRow | null {
    return selectPendingStage(task.current_stage_id, this.store.workflow.listTaskStages(task.id));
  }

  async wake(taskId: string, options?: { deferRemote?: boolean; allocateBatchSeq?: () => number | undefined }): Promise<void> {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_dependencies") return;
    if (unmetBlocks(this.store, taskId).length > 0) return;
    if (this.store.workflow.hasUnsatisfiedStageWait(taskId)) return;
    const batchSeq = options?.allocateBatchSeq?.();
    if (this.store.workflow.activeWaitFullySatisfied(taskId)) {
      await this.resumeStageWait(taskId, { deferRemote: options?.deferRemote, batchSeq });
      return;
    }
    await this.launch(taskId, { kind: "system", name: "Folio" }, { deferRemote: options?.deferRemote, batchSeq, isContinuation: false });
  }

  private async resumeStageWait(taskId: string, options?: { deferRemote?: boolean; batchSeq?: number }): Promise<void> {
    const prepared = this.store.transaction(() => {
      const task = this.store.tasks.getTask(taskId);
      if (!task || isTaskClosed(task) || task.workflow_state !== "waiting_dependencies") return null;
      if (!this.store.workflow.activeWaitFullySatisfied(taskId) || unmetBlocks(this.store, taskId).length > 0) return null;
      const wait = this.store.workflow.activeStageWait(taskId);
      const stage = wait ? this.store.workflow.getActiveTaskStage(wait.task_stage_id) : null;
      if (!wait || !stage || stage.task_id !== task.id || stage.status === "delivered" || stage.status === "skipped") return null;
      if (openRuns(this.store, taskId).length > 0) return null;
      const now = this.host.stamp();
      this.store.workflow.markStageWait(wait.id, "satisfied", now);
      this.store.workflow.appendTaskEvent({
        type: "stage.wait_satisfied",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: null,
        at: now,
        payload: { waitId: wait.id },
      });
      return this.prepareStageInTx(taskId, stage.id, { kind: "system", name: "Folio" }, { batchSeq: options?.batchSeq, isContinuation: false });
    });
    if (prepared) await this.settleStageEntry(taskId, prepared, options?.deferRemote, options);
    if (this.host.stopped()) return;
    const after = this.store.tasks.getTask(taskId);
    if (after?.workflow_state === "waiting_slot") await this.drainWaitingSlots(undefined, options);
  }

  async enterStage(taskId: string, taskStageId: string, actor: WorkflowActor, options?: StageEnterOptions): Promise<void> {
    const prepared = this.store.transaction(() => this.prepareStageInTx(taskId, taskStageId, actor, options));
    await this.settleStageEntry(taskId, prepared, options?.deferRemote, options);
  }

  async settleStageEntry(taskId: string, prepared: StageMaterial | null, deferRemote?: boolean, options?: StageEnterOptions): Promise<void> {
    if (this.host.stopped()) return;
    const flushWaits = options?.flushWaits === true;
    const wakeOpts = deferRemote ? { deferRemote: true } : undefined;
    const finish = async (work: () => Promise<void>) => {
      if (deferRemote) {
        this.host.track((async () => {
          if (this.host.stopped()) return;
          await work();
          if (flushWaits && !this.host.stopped()) await this.host.flushReadyWaits(wakeOpts);
        })());
        return;
      }
      await work();
      if (flushWaits && !this.host.stopped()) await this.host.flushReadyWaits();
    };
    if (!prepared || prepared.kind === "queued") {
      if (!deferRemote || !options?.fromQueue || flushWaits) {
        await finish(async () => { if (!options?.fromQueue) await this.drainIfYielded(taskId, wakeOpts); });
      }
      return;
    }
    if (prepared.kind === "agent") {
      await this.startPreparedAgent(prepared.run, prepared.token, deferRemote, flushWaits);
      return;
    }
    this.host.settleLaunchingExternalEvents(taskId, "started");
    const nowIso = this.host.now().toISOString();
    if (prepared.kind === "delay" && prepared.run.wake_at && prepared.run.wake_at <= nowIso) {
      if (!deferRemote) { await finish(() => this.host.deliverDueDelay(taskId, prepared.run.id, options?.batchSeq)); return; }
      this.holdBatch();
      await finish(async () => {
        try {
          try { await this.host.deliverDueDelay(taskId, prepared.run.id, options?.batchSeq, true); }
          catch (error: unknown) {
            if (!(error instanceof HttpError) || error.status !== 409) throw error;
            console.error("[folio] timer", `${error.status} ${error.code}`);
          }
        } finally {
          await this.finishBatchRelease(this.releaseBatch(), wakeOpts);
        }
      });
      return;
    }
    const task = this.store.tasks.getTask(taskId);
    if (!options?.fromQueue && (!deferRemote || task || flushWaits)) {
      await finish(async () => { if (task) await this.drainWaitingSlots(undefined, wakeOpts); });
    } else if (flushWaits) {
      await finish(async () => undefined);
    }
  }

  private async startPreparedAgent(run: StageRunRow, token: string, deferRemote?: boolean, flushWaits = false): Promise<void> {
    if (deferRemote) {
      const launch = this.host.spawnAgent(run, token);
      this.host.track((async () => {
        try {
          await launch;
        } catch (error: unknown) {
          console.error("[folio] launch", error instanceof Error ? error.name : "error");
        }
        if (this.host.stopped()) return;
        if (flushWaits) await this.host.flushReadyWaits({ deferRemote: true });
      })());
      return;
    }
    await this.host.spawnAgent(run, token);
    if (flushWaits && !this.host.stopped()) await this.host.flushReadyWaits();
  }

  runTransaction<T>(fn: () => T): T {
    const deferredDrain = this.deferredDrain;
    const pending = this.pendingWaitActivities.size > 0 ? new Set(this.pendingWaitActivities) : null;
    try { return this.store.transaction(fn); } catch (error) {
      this.deferredDrain = deferredDrain;
      for (const id of this.pendingWaitActivities) if (!pending?.has(id)) this.pendingWaitActivities.delete(id);
      throw error;
    }
  }

  prepareStageInTx(
    taskId: string,
    taskStageId: string,
    actor: WorkflowActor,
    options?: StageEnterOptions,
  ): StageMaterial | null {
    const task = this.store.tasks.getTask(taskId);
    const stage = this.store.workflow.getActiveTaskStage(taskStageId);
    if (!task || isTaskClosed(task) || !stage || stage.task_id !== taskId) return null;
    const project = this.store.tasks.getProject(task.project_id);
    if (!project) return null;
    const now = this.host.stamp();
    if (options?.fromQueue && task.workflow_state !== "waiting_slot") return null;
    const rejectionJson = options?.rejectionJson ?? (task.current_stage_id === stage.id ? task.pending_stage_rejection_json ?? null : null);
    const unmet = unmetBlocks(this.store, taskId);
    if (unmet.length > 0) {
      markWaiting(this.store, task, unmet, now, taskStageId, rejectionJson);
      if (options?.nextAction !== undefined) this.store.tasks.updateTask(taskId, { next_action: options.nextAction, updated_at: now });
      return null;
    }
    if (openRuns(this.store, taskId).length > 0) return null;
    const materialized = this.materializeStage(task, stage, project, actor, now, true, undefined, rejectionJson, {
      isContinuation: options?.isContinuation,
      batchSeq: options?.batchSeq,
      batchCollectOnly: options?.batchCollectOnly,
      excludeTaskIds: options?.excludeTaskIds,
    });
    if (options?.nextAction !== undefined) this.store.tasks.updateTask(taskId, { next_action: options.nextAction, updated_at: now });
    if (!materialized || materialized.kind === "queued") return null;
    return materialized;
  }

  materializeStage(
    task: TaskRow,
    stage: TaskStageRow,
    project: ProjectRow,
    actor: WorkflowActor,
    now: string,
    queueWithoutRun: boolean,
    pinnedConnectionId?: string,
    rejectionJson: string | null = null,
    options?: { isContinuation?: boolean; batchSeq?: number; batchCollectOnly?: boolean; excludeTaskIds?: ReadonlySet<string> },
  ): StageMaterial | null {
    const human = stage.kind === "human_only";
    const delay = stage.kind === "delay";
    const needsSlot = !human && !delay;
    const connectionId = delay ? null : (pinnedConnectionId ?? stage.connection_id ?? project.default_connection_id);

    let wait = false;
    let slotBody = "资源池容量不足，任务在排队。";
    const slotContinuation = options?.isContinuation !== undefined
      ? Boolean(options.isContinuation)
      : (task.slot_continuation ?? 0) === 1;
    const collectDeferred = Boolean(options?.batchCollectOnly || this.batchHoldDepth > 0);

    if (needsSlot) {
      assertStagePoolsValidForTask(this.store, task, stage, connectionId);
      if (collectDeferred) {
        wait = true;
        this.deferredDrain = true;
      } else {
        const evaluation = evaluateUnifiedAdmission(this.store, {
          eligibility: this.host.eligibility(),
          excludeTaskIds: options?.excludeTaskIds,
          prospective: {
            taskId: task.id,
            projectId: task.project_id,
            resourceTemplateId: task.resource_template_id ?? null,
            createdAt: task.created_at,
            stage,
            connectionId,
            mode: "start",
            slotWaitSeq: options?.batchSeq ?? task.slot_wait_seq ?? (task.workflow_state === "waiting_slot" ? 0 : Number.POSITIVE_INFINITY),
            slotContinuation,
            replaceOwnHoldings: true,
            bypassOfflineEligibility: true,
          },
        });
        const evaluated = evaluation.prospective;
        wait = !evaluated?.admissible;
        if (wait && evaluated) {
          const capMissing = evaluated.missing.filter((m) => m.cause === "capacity").map((m) => m.item.pool.name);
          if (capMissing.length > 0) {
            slotBody = `资源池「${capMissing.join("、")}」余量不足，任务在排队。`;
          } else {
            const orderMissing = evaluated.missing.map((m) => m.item.pool.name);
            slotBody = orderMissing.length > 0
              ? `前方有更优先的任务在等「${orderMissing.join("、")}」，任务在排队。`
              : "前方有更优先的任务在等资源，任务在排队。";
          }
        }
      }
    }

    const assignedWaitSeq = wait ? (options?.batchSeq ?? task.slot_wait_seq ?? this.store.resources.nextSlotWaitSeq()) : null;
    const assignedContinuation = wait ? (slotContinuation ? 1 : 0) : 0;

    if (wait && queueWithoutRun) {
      // 失败、权限和中断写下的 blocked 不是人工受阻。原样带进 waiting_slot 后，humanBlockHeld 会把它当成人工受阻，出队和对账都清不掉，末段交付被 workflow_blocked 挡住。
      const queued = task.status === "done"
        ? "backlog"
        : humanBlockHeld(this.store, task)
          ? "blocked"
          : task.status === "blocked" || task.status === "awaiting_review"
            ? "in_progress"
            : task.status;
      this.store.tasks.updateTask(task.id, {
        workflow_state: "waiting_slot",
        status: queued,
        current_stage_id: stage.id,
        current_run_id: null,
        pending_stage_rejection_json: rejectionJson,
        slot_wait_seq: assignedWaitSeq,
        slot_continuation: assignedContinuation,
        updated_at: now,
      });
      if (task.workflow_state !== "waiting_slot") {
        if (collectDeferred) {
          this.pendingWaitActivities.add(task.id);
        } else {
          recordActivity(this.store, task.id, actor, "waiting_slot", slotBody, now);
        }
      }
      reconcileInboxNotificationTasks(this.store, [task.id], { now });
      return null;
    }

    const attempt = this.store.workflow.maxStageAttempt(stage.id) + 1;
    const runId = newId("run");
    const wakeAt = delay ? computeStageWakeAt(stage, new Date(now)) : null;
    const selection = rejectionJson ? (JSON.parse(rejectionJson) as StageRejection).candidateIndex : undefined;
    const candidateIndex = needsSlot ? selection ?? this.reentryCandidateIndex(task.id, stage) : 0;
    const run: StageRunRow = {
      id: runId,
      task_id: task.id,
      task_stage_id: stage.id,
      attempt,
      kind: stage.kind,
      status: delay ? "waiting_timer" : human ? "waiting_human" : "starting",
      connection_id: connectionId,
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      workspace_created_by_folio: 0,
      workspace_creation_nonce: null,
      workspace_creation_cwd: null,
      provider: human || delay ? null : (candidates(stage)[candidateIndex]?.provider ?? stage.provider),
      candidate_index: candidateIndex,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      create_retry_count: 0,
      pending_switch_json: null,
      rejection_json: rejectionJson,
      cwd: delay ? null : (stage.cwd || project.default_cwd || null),
      wake_at: wakeAt,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
      resource_resume_json: null,
    };
    this.store.runs.insertStageRun(run);
    this.store.workflow.bindSatisfiedWaitRun(task.id, stage.id, runId);
    this.store.workflow.updateTaskStage(stage.id, { status: "active", updated_at: now });
    const queuedStatus = task.status === "done" ? "backlog" : "in_progress";
    const progressed = delay || human ? "awaiting_review" as const : wait ? queuedStatus : "in_progress" as const;
    this.store.tasks.updateTask(task.id, {
      current_stage_id: stage.id,
      current_run_id: runId,
      workflow_state: wait ? "waiting_slot" : delay ? "waiting_timer" : human ? "waiting_human" : "running",
      slot_wait_seq: assignedWaitSeq,
      slot_continuation: assignedContinuation,
      // 看板上的人工受阻只改 status。进入下一阶段不能把它盖掉，否则下一段到期或交付会直接结单。
      status: humanBlockHeld(this.store, task) ? "blocked" : progressed,
      updated_at: now,
    });
    recordActivity(this.store, task.id, actor, "stage_entered", `进入${stage.name}（第 ${attempt} 次）。`, now);
    this.store.workflow.appendTaskEvent({
      type: "stage.entered",
      taskId: task.id,
      projectId: task.project_id,
      stageId: stage.id,
      stageRunId: runId,
      at: now,
      payload: { stageName: stage.name, attempt, kind: stage.kind },
    });
    if (delay && wakeAt) recordActivity(this.store, task.id, { kind: "system", name: "定时器" }, "stage_waiting_timer", `定时等待至 ${wakeAt}。`, now);
    if (wait) {
      if (collectDeferred) {
        this.pendingWaitActivities.add(task.id);
      } else {
        recordActivity(this.store, task.id, actor, "waiting_slot", slotBody, now);
      }
      reconcileInboxNotificationTasks(this.store, [task.id], { now });
      return { kind: "queued", run, token: "" };
    }
    const token = human || delay ? "" : issueToken(this.store, run, stage, now);
    reconcileInboxNotificationTasks(this.store, [task.id], { now });
    return { kind: delay ? "delay" : human ? "human" : "agent", run, token };
  }

  private reentryCandidateIndex(taskId: string, stage: TaskStageRow): number {
    const list = candidates(stage);
    if (!list.length) return 0;
    const previous = this.store.runs.latestBoundStageAgent(taskId, stage.id);
    if (!previous) return 0;
    const provider = previous.provider?.trim() ?? "";
    if (!provider) return 0;
    const last = parseHistory(previous.fallback_history_json).at(-1);
    let config: { modeId: string | null; thinkingOptionId: string | null } | null = null;
    if (last && last.toProvider === provider) {
      config = { modeId: last.toModeId ?? null, thinkingOptionId: last.toThinkingOptionId ?? null };
    } else {
      const previousStage = previous.task_stage_id === stage.id ? stage : this.store.workflow.getTaskStage(previous.task_stage_id);
      const oldCandidate = previousStage ? candidates(previousStage)[previous.candidate_index] : undefined;
      if (oldCandidate?.provider === provider) {
        config = { modeId: oldCandidate.modeId ?? null, thinkingOptionId: oldCandidate.thinkingOptionId ?? null };
      }
    }
    const sameConfig = (item: ModelCandidate | undefined) => config !== null && item?.provider === provider
      && (item.modeId ?? null) === config.modeId && (item.thinkingOptionId ?? null) === config.thinkingOptionId;
    const sameIndex = Number.isInteger(previous.candidate_index) && previous.candidate_index >= 0 && previous.candidate_index < list.length
      ? previous.candidate_index : -1;
    if (sameIndex >= 0 && sameConfig(list[sameIndex])) return sameIndex;
    if (config !== null) {
      const exact = list.findIndex((item) => sameConfig(item));
      if (exact >= 0) return exact;
    }
    if (sameIndex >= 0 && list[sameIndex]?.provider === provider) return sameIndex;
    const byProvider = list.findIndex((item) => item.provider === provider);
    return byProvider >= 0 ? byProvider : 0;
  }
}
