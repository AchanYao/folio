import { selectPendingStage } from "@shared/pending-stage.js";
import { stageAdmission, stageBucket, type StageConcurrencyFields } from "@shared/stage-concurrency.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { newId } from "../../crypto.js";
import { HttpError } from "../../errors.js";
import { readSchedulingPolicy } from "../../scheduling-settings.js";
import type { FolioStore } from "../../store/index.js";
import { isUnreconciledRun, type StageRejection, type StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { isTaskClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { parseHistory } from "./model-switch-state.js";
import {
  candidates,
  computeStageWakeAt,
  humanBlockHeld,
  issueToken,
  markWaiting,
  openRuns,
  recordActivity,
  stageLimitOf,
  unmetBlocks,
  type StageMaterial,
  type WorkflowActor,
} from "./rules.js";

// Admission and wake-up. Everything here answers one question: may this task hold
// a slot right now, and if not, who is ahead of it. The batch containers below
// (batchHoldCount / deferredSlotProjects / batchCompetitors) are the only mutable
// state a batch needs, so they live here instead of in the engine.
//
// Stage materialization is the write half of the same decision: it creates the
// run row and parks the task in waiting_slot when admission says no. The engine
// owns the transaction it is called inside; this module never opens its own.

type StageEnterOptions = { fromQueue?: boolean; deferRemote?: boolean; flushWaits?: boolean; rejectionJson?: string; nextAction?: string; skipEarlierIds?: ReadonlySet<string> };

export type SchedulingHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  now(): Date;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  spawnAgent(run: StageRunRow, token: string): Promise<void>;
  settleLaunchingExternalEvents(taskId: string, outcome: "started"): void;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  flushReadyWaits(options?: { deferRemote?: boolean }): Promise<void>;
};

export type SchedulingDeps = { store: FolioStore; host: SchedulingHost };

export class Scheduling {
  // earlier_first holds admission for a project until every sibling of the batch is
  // admitted. Without the hold a later sibling could take the slot the batch is
  // about to hand to an older task.
  private readonly batchHoldCount = new Map<string, number>();
  private readonly deferredSlotProjects = new Set<string>();
  private readonly batchCompetitors = new Map<string, number>();

  private addBatchCompetitor(taskId: string): void { this.batchCompetitors.set(taskId, (this.batchCompetitors.get(taskId) ?? 0) + 1); }
  private removeBatchCompetitor(taskId: string): void {
    const left = (this.batchCompetitors.get(taskId) ?? 0) - 1;
    if (left > 0) this.batchCompetitors.set(taskId, left); else this.batchCompetitors.delete(taskId);
  }
  private holdProjectBatch(projectId: string): void { this.batchHoldCount.set(projectId, (this.batchHoldCount.get(projectId) ?? 0) + 1); }
  private releaseProjectBatch(projectId: string): boolean {
    const left = (this.batchHoldCount.get(projectId) ?? 1) - 1;
    if (left > 0) { this.batchHoldCount.set(projectId, left); return false; }
    this.batchHoldCount.delete(projectId);
    return this.deferredSlotProjects.delete(projectId);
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

  async evaluateBlockedDependents(sourceTaskId: string): Promise<void> {
    await this.wakeTasks(this.dependentTaskIds(sourceTaskId));
  }

  dependentTaskIds(sourceTaskId: string): string[] {
    const ids = this.store
      .tasks.listBlockLinks()
      .filter((link) => link.source_task_id === sourceTaskId)
      .map((link) => link.target_task_id);
    return [...new Set(ids)];
  }

  async wakeTasks(taskIds: string[], options?: { deferRemote?: boolean; flushWaits?: boolean }): Promise<void> {
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) return;
    // earlier_first must rank a batch by task age, not by the order the blocks links were inserted.
    const ranked: string[] = [];
    const failedIds = new Set<string>();
    const ages = new Map<string, { createdAt: string; id: string } | null>();
    const projectIds = new Map<string, string>();
    for (const taskId of ids) {
      try {
        if (this.earlierFirstAgentWake(taskId)) {
          ranked.push(taskId);
          const task = this.store.tasks.getTask(taskId);
          ages.set(taskId, task ? { createdAt: task.created_at, id: task.id } : null);
          if (task?.project_id) projectIds.set(taskId, task.project_id);
        }
      } catch (error: unknown) {
        if (!options?.deferRemote) throw error;
        failedIds.add(taskId);
        this.logIsolated("wake", error);
      }
    }
    ranked.sort((leftId, rightId) => {
      const l = ages.get(leftId), r = ages.get(rightId);
      if (!l || !r) return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
      return l.createdAt !== r.createdAt ? (l.createdAt < r.createdAt ? -1 : 1) : (l.id < r.id ? -1 : l.id > r.id ? 1 : 0);
    });
    const rankedIds = new Set(ranked);
    for (const taskId of ranked) this.addBatchCompetitor(taskId);
    const heldProjects = new Set<string>();
    for (const taskId of ranked) {
      const projectId = projectIds.get(taskId);
      if (!projectId || heldProjects.has(projectId)) continue;
      heldProjects.add(projectId);
      this.holdProjectBatch(projectId);
    }
    try {
      for (const taskId of [...ranked, ...ids.filter((taskId) => !rankedIds.has(taskId) && !failedIds.has(taskId))]) {
        if (this.host.stopped()) return;
        try {
          await this.wake(taskId, options);
        } catch (error: unknown) {
          // 上游结单事务已经提交。一张下游拒绝结单不能取消其余下游，也不能让调用方跳过随后的槽位清理。
          this.logIsolated("wake", error);
        }
      }
    } finally {
      for (const taskId of ranked) this.removeBatchCompetitor(taskId);
      const released: string[] = [];
      for (const projectId of heldProjects) {
        if (this.releaseProjectBatch(projectId)) released.push(projectId);
      }
      for (const projectId of released) {
        if (this.host.stopped()) continue;
        await this.runPostStep("slot", () => this.drainWaitingSlots(projectId, options), options?.deferRemote);
      }
      if (options?.flushWaits !== false && !this.host.stopped()) await this.runPostStep("wait", () => this.host.flushReadyWaits(options?.deferRemote ? { deferRemote: true } : undefined), options?.deferRemote);
    }
  }

  private earlierFirstAgentWake(taskId: string): boolean {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_dependencies" || unmetBlocks(this.store, taskId).length > 0) return false;
    const project = this.store.tasks.getProject(task.project_id);
    if (!project || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const stage = this.agentStageReachedThisTurn(task);
    if (!stage) return false;
    if (project.max_concurrency > 0) return true;
    return stageBucket(stageLimitOf(stage)) != null;
  }

  private agentStageReachedThisTurn(task: TaskRow): TaskStageRow | null {
    const stages = [...this.store.workflow.listTaskStages(task.id)].sort((left, right) => left.position - right.position);
    let stage = selectPendingStage(task.current_stage_id, stages);
    const seen = new Set<string>();
    const now = this.host.stamp();
    while (stage?.kind === "delay" && !seen.has(stage.id)) {
      seen.add(stage.id);
      let wakeAt: string;
      try {
        wakeAt = computeStageWakeAt(stage, new Date(now));
      } catch {
        return null;
      }
      if (wakeAt > now) return null;
      stage = stages.find((item) => item.position > stage!.position) ?? null;
    }
    return stage?.kind === "agent" ? stage : null;
  }

  private compareTaskAge(leftId: string, rightId: string): number {
    const left = this.store.tasks.getTask(leftId);
    const right = this.store.tasks.getTask(rightId);
    if (!left || !right) return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  }

  async drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void> {
    if ((this.batchHoldCount.get(projectId) ?? 0) > 0) {
      this.deferredSlotProjects.add(projectId);
      return;
    }
    if (this.host.stopped()) return;
    const tried = new Set<string>();
    const failed = new Set<string>();
    try {
      for (;;) {
        if (this.host.stopped()) return;
        // A create that was already in flight can resume this loop while a batch is still admitting siblings.
        if ((this.batchHoldCount.get(projectId) ?? 0) > 0) {
          this.deferredSlotProjects.add(projectId);
          return;
        }
        let claimingId: string | null = null;
        let claimed: { mode: "held" } | { mode: "released"; taskId: string } | { mode: "launch"; taskId: string } | { mode: "spawn"; taskId: string; run: StageRunRow; token: string } | null;
        try {
          claimed = this.store.transaction(() => {
            const project = this.store.tasks.getProject(projectId);
            if (!project) return null;
            if (project.max_concurrency > 0 && this.store.runs.countRunningTasks(projectId) >= project.max_concurrency) return null;
            let next: TaskRow | undefined;
            for (const candidate of this.store.tasks.listTasksByWorkflow(projectId, "waiting_slot")) {
              if (tried.has(candidate.id)) continue;
              claimingId = candidate.id;
              try {
                const queuedStage = candidate.current_stage_id ? this.store.workflow.getTaskStage(candidate.current_stage_id) : null;
                if (!queuedStage || !this.stageBucketFull(queuedStage, projectId, candidate.id)) { next = candidate; break; }
              } catch (error: unknown) {
                if (!options?.deferRemote) throw error;
                this.logIsolated("slot", error);
                tried.add(candidate.id);
                failed.add(candidate.id);
                claimingId = null;
              }
            }
            if (!next) return null;
            const task = this.store.tasks.getTask(next.id);
            const run = task?.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
            if (task && run && run.task_id === task.id && run.status === "starting") {
              const stage = this.store.workflow.getTaskStage(run.task_stage_id);
              if (!stage) return null;
              if (this.olderBatchCompetitorWaiting(task, stage)) return { mode: "held" as const };
              const now = this.host.stamp();
              const unmet = unmetBlocks(this.store, task.id);
              if (unmet.length > 0) {
                this.store.auth.revokeRunTokens(run.id, now);
                this.store.runs.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
                this.host.advanceTurnGeneration(run.id);
                this.host.forgetRun(run.id);
                markWaiting(this.store, task, unmet, now, stage.id, run.rejection_json ?? null);
                reconcileInboxNotificationTasks(this.store, [task.id], { now });
                // The head can no longer take the slot. Keep walking the queue or the free slot stays empty.
                return { mode: "released" as const, taskId: task.id };
              }
              const humanHeld = humanBlockHeld(this.store, task);
              this.store.tasks.updateTask(task.id, {
                workflow_state: "running",
                ...(humanHeld ? {} : { status: "in_progress" as const }),
                updated_at: now,
              });
              // A run row can be reserved by delivery before it has a slot to run.
              this.store.runs.updateStageRun(run.id, { started_at: now, updated_at: now });
              this.store.auth.revokeRunTokens(run.id, now);
              reconcileInboxNotificationTasks(this.store, [task.id], { now });
              return { mode: "spawn" as const, taskId: task.id, run: { ...run, started_at: now, updated_at: now }, token: issueToken(this.store, run, stage, now) };
            }
            return { mode: "launch" as const, taskId: next.id };
          });
        } catch (error: unknown) {
          if (!options?.deferRemote || !claimingId) throw error;
          this.logIsolated("slot", error);
          tried.add(claimingId);
          failed.add(claimingId);
          continue;
        }
        if (!claimed) return;
        if (claimed.mode === "held") {
          this.deferredSlotProjects.add(projectId);
          return;
        }
        if (claimed.mode === "released") continue;
        try {
          if (claimed.mode === "spawn") await this.startPreparedAgent(claimed.run, claimed.token, options?.deferRemote);
          else await this.launch(claimed.taskId, { kind: "system", name: "Folio" }, { fromQueue: true, deferRemote: options?.deferRemote, skipEarlierIds: failed });
        } catch (error: unknown) {
          if (!options?.deferRemote) throw error;
          this.logIsolated("slot", error);
          tried.add(claimed.taskId);
          failed.add(claimed.taskId);
          continue;
        }
        if (this.host.stopped()) return;
        const after = this.store.tasks.getTask(claimed.taskId);
        if (after?.workflow_state === "waiting_slot") {
          const stage = after.current_stage_id ? this.store.workflow.getTaskStage(after.current_stage_id) : null;
          if (stage && this.stageBucketFull(stage, projectId, after.id)) {
            tried.add(after.id);
            continue;
          }
          const head = this.store.tasks.listTasksByWorkflow(projectId, "waiting_slot")[0];
          // Full slot: this task is still the head. An older waiter that appeared mid-drain is not.
          if (!head || head.id === claimed.taskId) return;
          tried.add(claimed.taskId);
        }
      }
    } finally {
      if (!this.host.stopped()) await this.runPostStep("wait", () => this.host.flushReadyWaits(options), options?.deferRemote);
    }
  }

  async drainIfYielded(taskId: string, options?: { deferRemote?: boolean }): Promise<void> {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_slot") return;
    const project = this.store.tasks.getProject(task.project_id);
    if (!project) return;
    if (project.max_concurrency > 0 && this.store.runs.countRunningTasks(project.id) >= project.max_concurrency) return;
    await this.drainWaitingSlots(project.id, options);
  }

  async noteConcurrency(projectId: string, before: number, after: number): Promise<void> {
    if (after !== before && (after === 0 || after > before)) await this.drainWaitingSlots(projectId);
  }

  async noteProjectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<void> {
    if (fromProjectId === toProjectId) return;
    this.enforceCapacity(taskId);
    await this.drainWaitingSlots(fromProjectId);
    await this.drainWaitingSlots(toProjectId);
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

  async wake(taskId: string, options?: { deferRemote?: boolean }): Promise<void> {
    const task = this.store.tasks.getTask(taskId);
    if (!task || task.workflow_state !== "waiting_dependencies") return;
    if (unmetBlocks(this.store, taskId).length > 0) return;
    if (this.store.workflow.hasUnsatisfiedStageWait(taskId)) return;
    if (this.store.workflow.activeWaitFullySatisfied(taskId)) {
      await this.resumeStageWait(taskId, options);
      return;
    }
    await this.launch(taskId, { kind: "system", name: "Folio" }, options);
  }

  private async resumeStageWait(taskId: string, options?: { deferRemote?: boolean }): Promise<void> {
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
      return this.prepareStageInTx(taskId, stage.id, { kind: "system", name: "Folio" });
    });
    if (prepared) await this.settleStageEntry(taskId, prepared, options?.deferRemote, options);
    if (this.host.stopped()) return;
    const after = this.store.tasks.getTask(taskId);
    if (after?.workflow_state === "waiting_slot") await this.drainWaitingSlots(after.project_id, options);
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
      if (!deferRemote) { await finish(() => this.host.deliverDueDelay(taskId, prepared.run.id)); return; }
      const task = this.store.tasks.getTask(taskId);
      const holdBatch = Boolean(task && this.dueDelayCompetitorStage(task, prepared.run.task_stage_id, nowIso));
      if (holdBatch && task) { this.addBatchCompetitor(taskId); this.holdProjectBatch(task.project_id); }
      await finish(async () => {
        try {
          try { await this.host.deliverDueDelay(taskId, prepared.run.id); }
          catch (error: unknown) {
            if (!(error instanceof HttpError) || error.status !== 409) throw error;
            console.error("[folio] timer", `${error.status} ${error.code}`);
          }
        } finally {
          if (holdBatch && task) {
            this.removeBatchCompetitor(taskId);
            if (this.releaseProjectBatch(task.project_id) && !this.host.stopped()) await this.drainWaitingSlots(task.project_id, wakeOpts);
          }
        }
      });
      return;
    }
    const task = this.store.tasks.getTask(taskId);
    if (!deferRemote || task || flushWaits) {
      await finish(async () => { if (task) await this.drainWaitingSlots(task.project_id, wakeOpts); });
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
    const materialized = this.materializeStage(task, stage, project, actor, now, true, undefined, rejectionJson, options?.skipEarlierIds);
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
    skipEarlierIds?: ReadonlySet<string>,
  ): StageMaterial | null {
    const human = stage.kind === "human_only";
    const delay = stage.kind === "delay";
    const needsSlot = !human && !delay;
    const bucket = needsSlot ? stageBucket(stageLimitOf(stage)) : null;
    const admission = bucket ? stageAdmission(stageLimitOf(stage), this.slotOccupants(project.id, task.id)) : null;
    const stageFull = admission != null && !admission.ok;
    const full = needsSlot && project.max_concurrency > 0 && this.store.runs.countRunningTasks(project.id, task.id) >= project.max_concurrency;
    // earlier_first also waits when an older same-project task is already queued, even if a slot is free.
    const yieldToBatch = !full && !stageFull && needsSlot && this.olderBatchCompetitorWaiting(task, stage);
    const yieldToEarlier = !full && !stageFull && !yieldToBatch && this.hasEarlierWaitingTask(project, task, stage, needsSlot, skipEarlierIds);
    const wait = full || stageFull || yieldToEarlier || yieldToBatch;
    const slotBody = full
      ? `项目同时运行上限是 ${project.max_concurrency}，任务在排队。`
      : stageFull && bucket?.concurrencyKey
        ? `共享并发键「${bucket.concurrencyKey}」同时只能跑 ${bucket.limit} 个，当前已有 ${admission?.activeCount ?? 0} 个，任务在排队。`
      : stageFull
        ? `阶段同时运行上限是 ${bucket?.limit ?? 0}，当前已有 ${admission?.activeCount ?? 0} 个，任务在排队。`
      : yieldToBatch
        ? "同批更早的任务还没入队，任务在排队。"
        : "有更早提交的任务在等槽，任务在排队。";
    if (wait && queueWithoutRun) {
      // 失败、权限和中断写下的 blocked 不是人工受阻。原样带进 waiting_slot 后，humanBlockHeld 会把它当成人工受阻，出队和对账都清不掉，末段交付被 workflow_blocked 挡住。delay / human_only 留下的 awaiting_review 也不能留在这条队列里，否则离开定时等待后会停在待验收并误进收件箱。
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
        updated_at: now,
      });
      if (task.workflow_state !== "waiting_slot") {
        recordActivity(this.store, task.id, actor, "waiting_slot", slotBody, now);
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
      connection_id: delay ? null : (pinnedConnectionId ?? stage.connection_id ?? project.default_connection_id),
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
      recordActivity(this.store, task.id, actor, "waiting_slot", slotBody, now);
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

  private hasEarlierWaitingTask(project: ProjectRow, task: TaskRow, stage: TaskStageRow, needsSlot: boolean, skipEarlierIds?: ReadonlySet<string>): boolean {
    if (!needsSlot || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const mine = stageBucket(stageLimitOf(stage));
    const competeOnProject = project.max_concurrency > 0;
    if (!competeOnProject && !mine) return false;
    const occupants = this.slotOccupants(project.id, task.id);
    return this.store.tasks.listTasksByWorkflow(project.id, "waiting_slot").some((other) => {
      if (other.id === task.id || skipEarlierIds?.has(other.id)) return false;
      if (other.created_at > task.created_at || (other.created_at === task.created_at && other.id >= task.id)) return false;
      const otherStage = other.current_stage_id ? this.store.workflow.getTaskStage(other.current_stage_id) : null;
      if (!otherStage) return false;
      const otherLimit = stageBucket(stageLimitOf(otherStage));
      if (otherLimit && !stageAdmission(stageLimitOf(otherStage), occupants).ok) return false;
      const sameBucket = mine != null && otherLimit != null && mine.bucket === otherLimit.bucket;
      return competeOnProject || sameBucket;
    });
  }

  private dueDelayCompetitorStage(task: TaskRow, currentStageId: string, nowIso: string): TaskStageRow | null {
    if (!this.store.settings || !this.store.runs || !this.store.workflow) return null;
    if (readSchedulingPolicy(this.store) !== "earlier_first") return null;
    const project = this.store.tasks.getProject(task.project_id);
    if (!project) return null;
    const stage = this.agentStageAfterDueDelay(task, currentStageId, nowIso);
    return stage && (project.max_concurrency > 0 || stageBucket(stageLimitOf(stage)) != null) ? stage : null;
  }

  private agentStageAfterDueDelay(task: TaskRow, currentStageId?: string, nowIso = this.host.now().toISOString()): TaskStageRow | null {
    const run = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
    if (!run || run.kind !== "delay" || run.status !== "waiting_timer" || !run.wake_at || run.wake_at > nowIso) return null;
    const stages = [...this.store.workflow.listTaskStages(task.id)].sort((left, right) => left.position - right.position);
    const current = stages.find((item) => item.id === (currentStageId ?? run.task_stage_id));
    if (!current) return null;
    let stage: TaskStageRow | null = stages.find((item) => item.position > current.position) ?? null;
    const seen = new Set<string>([current.id]);
    while (stage?.kind === "delay" && !seen.has(stage.id)) {
      seen.add(stage.id);
      try {
        if (computeStageWakeAt(stage, new Date(nowIso)) > nowIso) return null;
      } catch { return null; }
      stage = stages.find((item) => item.position > stage!.position) ?? null;
    }
    return stage?.kind === "agent" ? stage : null;
  }

  private olderBatchCompetitorWaiting(task: TaskRow, stage: TaskStageRow): boolean {
    const project = this.store.tasks.getProject(task.project_id);
    if (!project || readSchedulingPolicy(this.store) !== "earlier_first") return false;
    const mine = stageBucket(stageLimitOf(stage));
    const competeOnProject = project.max_concurrency > 0;
    if (!competeOnProject && !mine) return false;
    for (const otherId of this.batchCompetitors.keys()) {
      if (otherId === task.id) continue;
      const other = this.store.tasks.getTask(otherId);
      if (!other || other.project_id !== task.project_id) continue;
      if (other.workflow_state !== "waiting_dependencies" && other.workflow_state !== "waiting_timer") continue;
      if (this.compareTaskAge(other.id, task.id) >= 0) continue;
      const otherStage = other.workflow_state === "waiting_timer" ? this.agentStageAfterDueDelay(other) : this.agentStageReachedThisTurn(other);
      if (other.workflow_state === "waiting_timer" && !otherStage) continue;
      if (competeOnProject) return true;
      const otherLimit = otherStage ? stageBucket(stageLimitOf(otherStage)) : null;
      if (mine && otherLimit && mine.bucket === otherLimit.bucket) return true;
    }
    return false;
  }

  private slotOccupants(projectId: string, exceptTaskId?: string): StageConcurrencyFields[] {
    return this.store.runs.listStageSlotOccupants(projectId, exceptTaskId).map((row) => ({
      kind: row.kind,
      id: row.stage_id,
      sourceStageId: row.source_stage_id,
      maxConcurrency: row.max_concurrency,
      concurrencyKey: row.concurrency_key,
    }));
  }

  private stageBucketFull(stage: TaskStageRow, projectId: string, exceptTaskId?: string): boolean {
    const fields = stageLimitOf(stage);
    if (!stageBucket(fields)) return false;
    return !stageAdmission(fields, this.slotOccupants(projectId, exceptTaskId)).ok;
  }

  enforceCapacity(taskId: string): void {
    const task = this.store.tasks.getTask(taskId);
    if (!task || !this.occupiesSlot(task)) return;
    const project = this.store.tasks.getProject(task.project_id);
    if (!project) return;
    const projectFull = project.max_concurrency > 0 && this.store.runs.countRunningTasks(project.id, task.id) >= project.max_concurrency;
    const stage = task.current_stage_id ? this.store.workflow.getTaskStage(task.current_stage_id) : null;
    const bucket = stage ? stageBucket(stageLimitOf(stage)) : null;
    const stageFull = stage != null && this.stageBucketFull(stage, project.id, task.id);
    if (!projectFull && !stageFull) return;
    const now = this.host.stamp();
    this.store.transaction(() => {
      const fresh = this.store.tasks.getTask(task.id);
      if (!fresh) return;
      this.cancelOpenRuns(task.id, now);
      this.store.auth.revokeTaskRunTokens(task.id, now);
      // 换到满槽项目会取消当前运行。看板上的人工受阻要留到人自己改状态，否则新运行交付会直接结单。
      const humanHeld = humanBlockHeld(this.store, fresh);
      this.store.tasks.updateTask(task.id, {
        workflow_state: "waiting_slot",
        status: fresh.status === "done" ? "backlog" : humanHeld ? "blocked" : "in_progress",
        current_run_id: null,
        updated_at: now,
      });
      const body = projectFull
        ? "换到的项目已经满槽，任务重新排队。"
        : bucket?.concurrencyKey
          ? `换到的项目里共享并发键「${bucket.concurrencyKey}」已满，任务重新排队。`
          : "换到的项目里该阶段并发已满，任务重新排队。";
      recordActivity(this.store, task.id, { kind: "system", name: "Folio" }, "waiting_slot", body, now);
      reconcileInboxNotificationTasks(this.store, [task.id], { now });
    });
  }

  private occupiesSlot(task: TaskRow): boolean {
    const current = task.current_run_id ? this.store.runs.getStageRun(task.current_run_id) : null;
    if (current && isUnreconciledRun(current) && !current.paseo_agent_id) return false;
    if (task.workflow_state === "running") return true;
    if (task.workflow_state === "blocked" && current) {
      return current.status === "running" || current.status === "starting";
    }
    return false;
  }

  private cancelOpenRuns(taskId: string, now: string): void {
    for (const run of openRuns(this.store, taskId)) {
      this.store.runs.updateStageRun(run.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
      this.host.advanceTurnGeneration(run.id);
      this.store.auth.revokeRunTokens(run.id, now);
      this.host.forgetRun(run.id);
    }
    this.store.auth.revokeTaskRunTokens(taskId, now);
  }
}