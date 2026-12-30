import { HttpError, httpError } from "../../errors.js";
import { emitFolioEvent } from "../../events/bus.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { webhookAcceptancePatch } from "./webhook-run-state.js";
import type { FolioStore } from "../../store/index.js";
import type { ProjectRow, TaskLinkRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { WorkflowArchive } from "../workflow-archive.js";
import type { CreationFlow } from "./creation.js";
import {
  assertNoBlockingReviewBrief,
  assertPaseoAction,
  ownUnreachableRun,
  requireTask,
  resolveWorkflowClose,
  workflowAlreadyDone,
  workflowCloseBlocked,
  type StageMaterial,
  type WorkflowActor,
} from "./rules.js";

// One delivery, one write. commit() lands the whole transition — run delivered,
// tokens revoked, stage delivered, next stage materialized or the task parked —
// inside a single store.transaction, and returns what must happen after that
// transaction is durable. settle() then emits the event, starts the successor,
// archives, and drains slots. Nothing here decides whether a delivery is allowed;
// the engine and the workflow rules own that.

export type DeliveryFollowUp = {
  taskId: string;
  projectId: string;
  stageEvent: { stageRunId: string; summary: string; at: string } | null;
  launch: { run: StageRunRow; token: string } | null;
  dueDelayRunId: string | null;
  unlockBatchSeq?: number;
  lateUsage?: () => void;
};

export type DeliverySettlement =
  | { kind: "advanced"; follow: DeliveryFollowUp }
  | {
      kind: "completed";
      taskId: string;
      projectId: string;
      completionId: string;
      stageEvent: { stageRunId: string; summary: string; at: string } | null;
      completedAt: string;
    };

export type DeliveryCommitHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  spawnAgent(run: StageRunRow, token: string): Promise<unknown>;
  assertCanDeliver(run: StageRunRow, actor: WorkflowActor): void;
  unmetBlocks(taskId: string): TaskLinkRow[];
  markWaiting(task: TaskRow, links: TaskLinkRow[], stageId?: string): void;
  humanBlockHeld(task: TaskRow): boolean;
  captureCachedUsage(run: StageRunRow): void;
  prepareLateUsage(run: StageRunRow, status: "delivered" | "rejected"): (() => void) | undefined;
  forgetRun(runId: string): void;
  advanceTurnGeneration(runId: string): void;
  activity(taskId: string, actor: WorkflowActor, kind: string, body: string): void;
  recordActivity(taskId: string, actor: WorkflowActor, kind: string, body: string, at: string): string;
  materializeStage(
    task: TaskRow, stage: TaskStageRow, project: ProjectRow, actor: WorkflowActor, now: string, queueWithoutRun: boolean,
    options?: { isContinuation?: boolean; batchSeq?: number; batchCollectOnly?: boolean },
  ): StageMaterial | null;
  deliverDueDelay(taskId: string, runId: string, responseFinished?: Promise<boolean>, batchSeq?: number, deferRemote?: boolean): Promise<void>;
  evaluateBlockedDependents(taskId: string, batchSeq?: number): Promise<void>;
  flushReadyWaits(): Promise<void>;
  wakeUnlockedAndDrain?(taskId: string, projectId: string, options?: { batchSeq?: number; deferRemote?: boolean }): Promise<void>;
  drainWaitingSlots(projectId: string): Promise<void>;
  settleLaunchingExternalEvents(taskId: string, outcome: "started"): void;
  stamp(): string;
};

export type CompleteWorkflowInput = {
  summary?: string;
  stageRunId?: string;
  expectedRunId?: string | null;
  responseFinished?: Promise<boolean>;
  deferRemote?: boolean;
  bypassReviewBriefGate?: boolean;
  requireDeliveredFinalStage?: boolean;
  onDeliveredInTx?: (ctx: { task: TaskRow; run: StageRunRow; stage: TaskStageRow; now: string }) => void;
};

export type CompleteWorkflowFollowUp = {
  taskId: string;
  projectId: string;
  now: string;
  completionId: string;
  emittedStage: { stageRunId: string; summary: string } | null;
  lateUsage?: () => void;
};

export type DeliveryCommitDeps = {
  store: FolioStore;
  archive: WorkflowArchive;
  creation: CreationFlow;
  host: DeliveryCommitHost;
};

export class DeliveryCommit {
  constructor(private readonly deps: DeliveryCommitDeps) {}

  commit(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    next: TaskStageRow | null,
    advance: boolean,
    actor: WorkflowActor,
    summary: string,
    nextAction: string,
    options?: {
      bypassReviewBriefGate?: boolean;
      expectedRunId?: string | null;
      batchSeq?: number;
      onDeliveredInTx?: (ctx: { task: TaskRow; run: StageRunRow; stage: TaskStageRow; now: string }) => void;
    },
  ): DeliveryFollowUp {
    const { store, host } = this.deps;
    this.deps.creation.adoptCachedSpawn(run.id);
    const now = host.stamp();
    return store.transaction(() => {
      const freshTask = store.tasks.getTask(task.id);
      const freshRun = store.runs.getStageRun(run.id);
      if (!freshTask || !freshRun || freshRun.task_id !== task.id) throw httpError(404, "not_found", "stage_run.not_found");
      if (options?.expectedRunId !== undefined && (freshTask.current_run_id ?? null) !== options.expectedRunId) {
        throw httpError(409, "not_current", "workflow.run_not_current");
      }
      if (freshTask.current_run_id && freshTask.current_run_id !== freshRun.id) {
        throw httpError(409, "not_current", "workflow.run_not_current");
      }
      if (actor.stageRunId && !actor.allowWorkflowAdmin && actor.tokenId) {
        const token = store.auth.getRunToken(actor.tokenId);
        if (!token || token.revoked_at !== null || token.task_id !== task.id || token.stage_run_id !== freshRun.id) {
          throw httpError(401, "agent_auth", "agent.token_invalid");
        }
      }
      assertTaskNotClosed(freshTask);
      if (!options?.bypassReviewBriefGate) {
        assertNoBlockingReviewBrief(store, freshTask.id, stage.id);
      }
      host.assertCanDeliver(freshRun, actor);
      // 末段停靠要在写入和 forgetRun 之前拒绝。事务回滚盖不住内存里的跟踪。
      const ownOutageDelivery = ownUnreachableRun(freshRun, actor) && !store.collaboration.humanBlockMarked(task.id);
      if (!next && !ownOutageDelivery && workflowCloseBlocked(store, freshTask, freshRun)) {
        throw httpError(409, "workflow_blocked", "workflow.close_blocked");
      }
      host.captureCachedUsage(freshRun);
      const lateUsage = host.prepareLateUsage(freshRun, "delivered");
      store.runs.updateStageRun(freshRun.id, {
        ...(freshRun.driver_type === "webhook" && freshRun.status === "starting" && freshRun.spawn_nonce && actor.stageRunId === freshRun.id && actor.tokenId && !actor.allowWorkflowAdmin
          ? webhookAcceptancePatch(freshRun) : {}),
        status: "delivered",
        error: null,
        delivery_summary: summary,
        delivered_by: actor.name,
        finished_at: now,
        updated_at: now,
        auto_reject_parked: 0,
        reuse_baseline_json: null,
        resource_resume_json: null,
      });
      store.auth.revokeRunTokens(freshRun.id, now);
      store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
      options?.onDeliveredInTx?.({ task: freshTask, run: freshRun, stage, now });
      host.activity(task.id, actor, "stage_delivered", `${stage.name} 已交付。${summary ? ` ${summary}` : ""}`.trim());
      store.workflow.appendTaskEvent({
        type: "stage.delivered",
        taskId: freshTask.id,
        projectId: freshTask.project_id,
        stageId: stage.id,
        stageRunId: freshRun.id,
        at: now,
        payload: { stageName: stage.name, summary },
      });
      store.events.markLaunchingEventsStarted(task.id, "started");
      const { launch, dueDelayRunId, unlockBatchSeq } = this.materializeOrParkInTx(freshTask, stage, next, advance, actor, nextAction, now, options?.batchSeq);
      host.advanceTurnGeneration(freshRun.id);
      return {
        taskId: task.id,
        projectId: task.project_id,
        stageEvent: { stageRunId: freshRun.id, summary, at: now },
        launch,
        dueDelayRunId,
        ...(unlockBatchSeq !== undefined ? { unlockBatchSeq } : {}),
        ...(lateUsage ? { lateUsage } : {}),
      };
    });
  }

  /** Pure in-transaction advancement after a stage run has already been persisted as delivered. */
  advanceAfterDeliveryInTx(
    task: TaskRow,
    run: StageRunRow,
    stage: TaskStageRow,
    actor: WorkflowActor,
    summary: string,
    nextAction: string,
    now: string,
  ): DeliverySettlement {
    const { store, host } = this.deps;
    assertNoBlockingReviewBrief(store, task.id, stage.id);
    const stages = store.workflow.listTaskStages(task.id);
    const next = stages.find((item) => item.position > stage.position) ?? null;
    const passesHumanGate = actor.kind === "human" || (actor.allowHumanStage === true && stage.kind === "human_only");
    const canAutoComplete = !next && (passesHumanGate || stage.kind === "delay" || stage.auto_advance === 1);
    if (canAutoComplete) {
      if (workflowCloseBlocked(store, task)) {
        throw httpError(409, "workflow_blocked", "workflow.close_blocked");
      }
      store.auth.revokeTaskRunTokens(task.id, now);
      store.tasks.updateTask(task.id, {
        status: "done",
        completed_at: now,
        workflow_state: "completed",
        current_stage_id: stage.id,
        current_run_id: null,
        next_action: "",
        auto_reject_count: 0,
        auto_reject_source_stage_id: null,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      const humanClose = actor.kind === "human" || (actor.allowHumanStage === true && stage.kind === "human_only");
      const completionId = host.recordActivity(
        task.id,
        actor,
        "accepted",
        humanClose ? `${actor.name} 验收通过。` : `${actor.name} 完成最后阶段，流程已完成。`,
        now,
      );
      store.workflow.appendTaskEvent({
        type: "workflow.completed",
        taskId: task.id,
        projectId: task.project_id,
        stageId: stage.id,
        stageRunId: null,
        at: now,
        payload: {},
      });
      host.settleLaunchingExternalEvents(task.id, "started");
      reconcileInboxNotificationTasks(store, [task.id], { includeDependents: true, now });
      return {
        kind: "completed",
        taskId: task.id,
        projectId: task.project_id,
        completionId,
        stageEvent: { stageRunId: run.id, summary, at: now },
        completedAt: now,
      };
    }
    const advance = stage.kind === "delay" ? Boolean(next) : stage.auto_advance === 1 || passesHumanGate;
    if (!next && workflowCloseBlocked(store, task)) {
      throw httpError(409, "workflow_blocked", "workflow.close_blocked");
    }
    store.events.markLaunchingEventsStarted(task.id, "started");
    const { launch, dueDelayRunId, unlockBatchSeq } = this.materializeOrParkInTx(task, stage, next, advance, actor, nextAction, now);
    return {
      kind: "advanced",
      follow: {
        taskId: task.id,
        projectId: task.project_id,
        stageEvent: { stageRunId: run.id, summary, at: now },
        launch,
        dueDelayRunId,
        ...(unlockBatchSeq !== undefined ? { unlockBatchSeq } : {}),
      },
    };
  }

  settleDelivery(settlement: DeliverySettlement, responseFinished?: Promise<boolean>): void {
    if (settlement.kind === "advanced") {
      this.settle(settlement.follow, responseFinished);
      return;
    }
    const { archive, host } = this.deps;
    if (settlement.stageEvent) {
      emitFolioEvent({
        type: "stage_delivered",
        taskId: settlement.taskId,
        stageRunId: settlement.stageEvent.stageRunId,
        at: settlement.stageEvent.at,
        payload: { summary: settlement.stageEvent.summary },
      });
    }
    emitFolioEvent({ type: "workflow.completed", taskId: settlement.taskId, at: settlement.completedAt });
    archive.enqueue(settlement.taskId, settlement.stageEvent?.stageRunId ?? null, settlement.completionId, responseFinished);
    host.track(this.wakeUnlockedAndDrain(settlement.taskId, settlement.projectId));
  }

  private materializeOrParkInTx(
    freshTask: TaskRow,
    stage: TaskStageRow,
    next: TaskStageRow | null,
    advance: boolean,
    actor: WorkflowActor,
    nextAction: string,
    now: string,
    incomingBatchSeq?: number,
  ): { launch: DeliveryFollowUp["launch"]; dueDelayRunId: string | null; unlockBatchSeq?: number } {
    const { store, host } = this.deps;
    let launch: DeliveryFollowUp["launch"] = null;
    let dueDelayRunId: string | null = null;
    let unlockBatchSeq: number | undefined = incomingBatchSeq;
    // Clear any stale wait order from the delivered stage before materializing the next stage or parking.
    store.tasks.updateTask(freshTask.id, { slot_wait_seq: null, slot_continuation: 0, updated_at: now });
    const clearedTask = store.tasks.getTask(freshTask.id) ?? { ...freshTask, slot_wait_seq: null, slot_continuation: 0 };
    if (next && advance) {
      const unmet = host.unmetBlocks(clearedTask.id);
      if (unmet.length > 0) {
        host.markWaiting(clearedTask, unmet, next.id);
      } else {
        const project = store.tasks.getProject(clearedTask.project_id);
        if (!project) throw httpError(404, "not_found", "project.not_found");
        const hasUnlockedStageWaits = store.workflow.listSatisfiedActiveWaitTaskIds(clearedTask.id).some((downstreamId) => (
          store.tasks.getTask(downstreamId)?.workflow_state === "waiting_dependencies"
        ));
        const hasUnlockedBlocks = store.tasks.listBlockLinks().some((link) => (
          link.source_task_id === clearedTask.id
          && link.unlock_stage_id === stage.id
          && store.tasks.getTask(link.target_task_id)?.workflow_state === "waiting_dependencies"
        ));
        const hasUnlockedDependents = hasUnlockedStageWaits || hasUnlockedBlocks;
        const collectForBatch = next.kind === "agent" && (hasUnlockedDependents || incomingBatchSeq !== undefined);
        if (collectForBatch && unlockBatchSeq === undefined) {
          unlockBatchSeq = store.resources.nextSlotWaitSeq();
        }
        const materialized = host.materializeStage(clearedTask, next, project, actor, now, false, {
          isContinuation: true,
          ...(collectForBatch && unlockBatchSeq !== undefined ? { batchSeq: unlockBatchSeq, batchCollectOnly: true } : {}),
        });
        if (materialized?.kind === "agent") launch = { run: materialized.run, token: materialized.token };
        if (materialized?.kind === "delay" && materialized.run.wake_at && materialized.run.wake_at <= now) {
          dueDelayRunId = materialized.run.id;
          if (hasUnlockedDependents && unlockBatchSeq === undefined) {
            unlockBatchSeq = store.resources.nextSlotWaitSeq();
          }
        }
      }
    } else if (next) {
      const humanHeld = host.humanBlockHeld(clearedTask);
      store.tasks.updateTask(clearedTask.id, {
        workflow_state: "waiting_human",
        ...(humanHeld ? {} : { status: "awaiting_review" as const }),
        current_stage_id: stage.id,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
    } else {
      store.tasks.updateTask(clearedTask.id, {
        status: "awaiting_review",
        workflow_state: "waiting_human",
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      const note = actor.kind === "system" ? "定时等待已到期，等人类确认完成。" : "最后阶段已由代理交付，等人类确认完成。";
      host.activity(clearedTask.id, { kind: "system", name: "Folio" }, "awaiting_review", note);
    }
    store.tasks.updateTask(clearedTask.id, { next_action: nextAction, updated_at: now });
    reconcileInboxNotificationTasks(store, [clearedTask.id], { now });
    return { launch, dueDelayRunId, unlockBatchSeq };
  }

  // The trailing close: a workflow task whose last non-human stage finished goes
  // straight to done/completed, and an explicit human acceptance lands here too.
  // Every terminal write, the token revocation and the stage event are one
  // transaction; archive, dependents and slots run after it commits.
  completeWorkflowTaskInTx(
    taskId: string,
    actor: WorkflowActor,
    input: CompleteWorkflowInput,
  ): CompleteWorkflowFollowUp {
    const { store, host } = this.deps;
    const task = requireTask(store, taskId);
    assertTaskNotClosed(task);
    if (!store.workflow.taskHasStages(taskId)) throw httpError(400, "no_stages", "workflow.no_stages");
    if (task.current_run_id && (input.stageRunId === undefined || input.stageRunId === task.current_run_id)) {
      this.deps.creation.adoptCachedSpawn(task.current_run_id);
    }
    const now = host.stamp();
    const emitted: { stage: { stageRunId: string; summary: string } | null; lateUsage?: () => void } = { stage: null };
    const completionId = store.transaction(() => {
      const freshTask = store.tasks.getTask(taskId);
      if (!freshTask) throw httpError(404, "not_found", "task.not_found");
      assertTaskNotClosed(freshTask);
      if (workflowAlreadyDone(freshTask)) {
        throw httpError(409, "already_done", "workflow.already_done");
      }
      if (input.expectedRunId !== undefined && (freshTask.current_run_id ?? null) !== input.expectedRunId) {
        throw httpError(409, "stale_run", "workflow.run_not_current");
      }
      assertPaseoAction(freshTask.current_run_id ? store.runs.getStageRun(freshTask.current_run_id) : null, actor);
      if (!input.bypassReviewBriefGate) {
        assertNoBlockingReviewBrief(store, freshTask.id, freshTask.current_stage_id);
      }
      const close = resolveWorkflowClose(store, freshTask, store.workflow.listTaskStages(taskId), { stageRunId: input.stageRunId, actor });
      if (close.kind !== "ready") {
        if (close.kind === "workflow_blocked") {
          throw httpError(409, "workflow_blocked", "workflow.close_blocked");
        }
        throw httpError(409, "stages_open", "workflow.stages_open");
      }
      const { stage: last, run: candidate } = close;
      if (input.requireDeliveredFinalStage && candidate !== null) {
        throw httpError(409, "stages_open", "workflow.stages_open");
      }
      if (candidate) {
        if (actor.stageRunId && !actor.allowWorkflowAdmin && actor.tokenId) {
          const token = store.auth.getRunToken(actor.tokenId);
          if (!token || token.revoked_at !== null || token.task_id !== taskId || token.stage_run_id !== candidate.id) {
            throw httpError(401, "agent_auth", "agent.token_invalid");
          }
        }
        host.assertCanDeliver(candidate, actor);
        const humanSummary = actor.kind === "human" || last.kind === "human_only";
        const raw = (input.summary ?? "").trim();
        const summary = humanSummary ? (raw || "验收通过") : raw;
        host.captureCachedUsage(candidate);
        emitted.lateUsage = host.prepareLateUsage(candidate, "delivered");
        store.runs.updateStageRun(candidate.id, {
          ...(candidate.driver_type === "webhook" && candidate.status === "starting" && candidate.spawn_nonce && actor.stageRunId === candidate.id && actor.tokenId && !actor.allowWorkflowAdmin
            ? webhookAcceptancePatch(candidate) : {}),
          status: "delivered",
          error: null,
          delivery_summary: summary,
          delivered_by: actor.name,
          finished_at: now,
          updated_at: now,
          auto_reject_parked: 0,
          reuse_baseline_json: null,
          resource_resume_json: null,
        });
        host.advanceTurnGeneration(candidate.id);
        store.workflow.updateTaskStage(last.id, { status: "delivered", updated_at: now });
        input.onDeliveredInTx?.({ task: freshTask, run: candidate, stage: last, now });
        host.activity(taskId, actor, "stage_delivered", `${last.name} 已交付。${summary ? ` ${summary}` : ""}`.trim());
        store.workflow.appendTaskEvent({
          type: "stage.delivered",
          taskId,
          projectId: freshTask.project_id,
          stageId: last.id,
          stageRunId: candidate.id,
          at: now,
          payload: { stageName: last.name, summary },
        });
        emitted.stage = { stageRunId: candidate.id, summary };
      }
      store.auth.revokeTaskRunTokens(taskId, now);
      store.tasks.updateTask(taskId, {
        status: "done",
        completed_at: now,
        workflow_state: "completed",
        current_stage_id: last.id,
        current_run_id: null,
        next_action: "",
        auto_reject_count: 0,
        auto_reject_source_stage_id: null,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      const humanClose = actor.kind === "human" || (actor.allowHumanStage === true && last.kind === "human_only");
      const id = host.recordActivity(taskId, actor, "accepted", humanClose ? `${actor.name} 验收通过。` : `${actor.name} 完成最后阶段，流程已完成。`, now);
      store.workflow.appendTaskEvent({
        type: "workflow.completed",
        taskId,
        projectId: freshTask.project_id,
        stageId: last.id,
        stageRunId: null,
        at: now,
        payload: {},
      });
      host.settleLaunchingExternalEvents(taskId, "started");
      reconcileInboxNotificationTasks(store, [taskId], { includeDependents: true, now });
      return id;
    });
    return {
      taskId,
      projectId: task.project_id,
      now,
      completionId,
      emittedStage: emitted.stage,
      ...(emitted.lateUsage ? { lateUsage: emitted.lateUsage } : {}),
    };
  }

  settleCompletion(follow: CompleteWorkflowFollowUp, responseFinished?: Promise<boolean>, deferRemote?: boolean): void {
    const { archive, host } = this.deps;
    follow.lateUsage?.();
    if (follow.emittedStage) {
      host.forgetRun(follow.emittedStage.stageRunId);
      emitFolioEvent({ type: "stage_delivered", taskId: follow.taskId, stageRunId: follow.emittedStage.stageRunId, at: follow.now, payload: { summary: follow.emittedStage.summary } });
    }
    emitFolioEvent({ type: "workflow.completed", taskId: follow.taskId, at: follow.now });
    archive.enqueue(follow.taskId, follow.emittedStage?.stageRunId ?? null, follow.completionId, responseFinished);
    host.track(this.wakeUnlockedAndDrain(follow.taskId, follow.projectId, { deferRemote }));
  }

  completeWorkflowTask(
    taskId: string,
    actor: WorkflowActor,
    input: CompleteWorkflowInput,
  ): void {
    const follow = this.completeWorkflowTaskInTx(taskId, actor, input);
    this.settleCompletion(follow, input.responseFinished, input.deferRemote);
  }

  settle(follow: DeliveryFollowUp, responseFinished?: Promise<boolean>, deferRemote?: boolean): void {
    const { store, archive, host } = this.deps;
    follow.lateUsage?.();
    if (follow.stageEvent) {
      host.forgetRun(follow.stageEvent.stageRunId);
      emitFolioEvent({
        type: "stage_delivered",
        taskId: follow.taskId,
        stageRunId: follow.stageEvent.stageRunId,
        at: follow.stageEvent.at,
        payload: { summary: follow.stageEvent.summary },
      });
    }
    const launch = follow.launch ? host.spawnAgent(follow.launch.run, follow.launch.token) : undefined;
    archive.enqueue(follow.taskId, follow.stageEvent?.stageRunId ?? null, null, responseFinished, launch);
    const remote = (async () => {
      if (launch) {
        try {
          await launch;
        } catch (error: unknown) {
          console.error("[folio] launch", error instanceof Error ? error.name : "error");
        }
      }
      if (host.stopped()) return;
      if (follow.dueDelayRunId) {
        const delayRun = store.runs.getStageRun(follow.dueDelayRunId);
        if (delayRun?.status === "waiting_timer") {
          try {
            await host.deliverDueDelay(delayRun.task_id, delayRun.id, responseFinished, follow.unlockBatchSeq, deferRemote);
          } catch (error: unknown) {
            // 前一阶段已经提交。到期 delay 的任何 409 竞态都不能把已交付的阶段报成失败，也不能阻断后续唤醒。
            if (!(error instanceof HttpError) || error.status !== 409) throw error;
            console.error("[folio] timer", `${error.status} ${error.code}`);
          }
        }
      }
      if (host.stopped()) return;
      await this.wakeUnlockedAndDrain(follow.taskId, follow.projectId, { batchSeq: follow.unlockBatchSeq, deferRemote });
    })();
    host.track(remote);
  }

  private async wakeUnlockedAndDrain(taskId: string, projectId: string, options?: { batchSeq?: number; deferRemote?: boolean }): Promise<void> {
    const { host } = this.deps;
    if (host.wakeUnlockedAndDrain) {
      await host.wakeUnlockedAndDrain(taskId, projectId, options);
      return;
    }
    if (host.stopped()) return;
    await host.evaluateBlockedDependents(taskId, options?.batchSeq);
    if (host.stopped()) return;
    await host.flushReadyWaits();
    if (host.stopped()) return;
    await host.drainWaitingSlots(projectId);
  }
}