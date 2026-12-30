import { rejectHardLimit } from "@shared/reject-policy.js";
import type { ModelCandidate } from "@shared/dto/connection.js";
import { newId } from "../../crypto.js";
import { HttpError, httpError } from "../../errors.js";
import { insufficientPermissionError } from "../../token-auth.js";
import { publishComment } from "../../events/bus.js";
import type { CommentRow } from "../../store/collaboration.js";
import type { FolioStore } from "../../store/index.js";
import { isUnreconciledRun, type StageRejection, type StageRunRow } from "../../store/stage-runs.js";
import { webhookAcceptancePatch } from "./webhook-run-state.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { assertStagePoolsValidForTask } from "../resource-pools/guards.js";
import { redactWebhookRunWrite } from "../webhook-run-write.js";
import { optionalNextAction } from "../../http/validate.js";
import { clearTerminalStagePrompt } from "./stage-prompt.js";
import {
  assertExpectedRun,
  assertPaseoAction,
  assertStageRunAligned,
  candidates,
  OPEN_RUN_STATUS,
  requireTask,
  type StageMaterial,
  type WorkflowActor,
  workflowAlreadyDone,
} from "./rules.js";

// Send-back. The human path and the stage-token path share one shape: validate the
// pointed run, write the rejection comment, reset the stages from the target, and
// re-materialize that stage inside the same transaction. Only the hard-limit park
// differs. Re-materialization is delegated because admission lives in scheduling.

export type RejectionsHost = {
  stopped(): boolean;
  track(work: Promise<void>): void;
  stamp(): string;
  isLaunching(runId: string): boolean;
  candidates(stage: TaskStageRow): ModelCandidate[];
  humanBlockHeld(task: TaskRow): boolean;
  activity(taskId: string, actor: WorkflowActor, kind: string, body: string, at?: string): void;
  captureCachedUsage(run: StageRunRow): void;
  prepareLateUsage(run: StageRunRow, status: "delivered" | "rejected"): (() => void) | undefined;
  advanceTurnGeneration(runId: string): void;
  forgetRun(runId: string): void;
  prepareStageInTx(taskId: string, stageId: string, actor: WorkflowActor, options?: { rejectionJson?: string; isContinuation?: boolean }): StageMaterial | null;
  spawnAgent(run: StageRunRow, token: string): Promise<unknown>;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  flushReadyWaits(): Promise<void>;
  drainWaitingSlots(projectId: string): Promise<void>;
};

export type RejectionsDeps = { store: FolioStore; host: RejectionsHost };

export type RejectStageInput = {
  reason: string;
  nextAction?: string;
  expectedRunId?: string | null;
  expectedUnreconciled?: boolean;
  candidateIndex?: number;
  commentBody?: string;
  internalBriefId?: string | null;
  commentStageRunId?: string | null;
  skipSupersedeStageId?: string | null;
  exemptAutoRejectLimit?: boolean;
};

export type PreparedRejectFollowUp = {
  kind: "rejected" | "parked";
  projectId: string;
  comment: CommentRow;
  rejectedRunId: string | null;
  prepared: StageMaterial | null;
  lateUsage?: () => void;
};

type RejectTxResult = {
  kind: "rejected" | "parked";
  comment: CommentRow;
  rejectedRunId: string | null;
  prepared: StageMaterial | null;
  lateUsage?: () => void;
};

export class Rejections {
  constructor(private readonly deps: RejectionsDeps) {}

  private get store(): FolioStore {
    return this.deps.store;
  }

  private get host(): RejectionsHost {
    return this.deps.host;
  }

  rejectStageInTx(
    taskId: string,
    targetStageId: string,
    actor: WorkflowActor,
    input: RejectStageInput,
  ): PreparedRejectFollowUp {
    if (actor.kind !== "human" && actor.allowWorkflowAdmin !== true) {
      throw httpError(403, "forbidden", "workflow.reject_human_only");
    }
    const store = this.store;
    const task = requireTask(store, taskId);
    assertTaskNotClosed(task);
    assertExpectedRun(task, input.expectedRunId);
    const target = store.workflow.getActiveTaskStage(targetStageId);
    if (!target || target.task_id !== taskId) throw httpError(400, "bad_stage", "workflow.reject_target_not_found");
    const current = task.current_stage_id ? store.workflow.getTaskStage(task.current_stage_id) : null;
    if (!current) throw httpError(409, "no_stage", "workflow.reject_no_current_stage");
    assertStageRunAligned(store, task, current.id);
    if (target.position > current.position) throw httpError(400, "bad_stage", "workflow.reject_target_current_or_earlier");
    if (current.position > target.position && target.allow_agent_dispatch === 1) {
      throw httpError(400, "bad_stage", "workflow.reject_dispatch_stage");
    }
    const reason = input.reason.trim();
    if (!reason) throw httpError(400, "bad_field", "workflow.reject_reason_required");
    const pointed = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
    assertPaseoAction(pointed, actor);
    const now = this.host.stamp();
    const outcome: RejectTxResult = store.transaction(() => {
      const freshTask = store.tasks.getTask(taskId);
      if (!freshTask) throw httpError(404, "not_found", "task.not_found");
      const freshTarget = store.workflow.getActiveTaskStage(target.id);
      if (!freshTarget || freshTarget.task_id !== taskId) {
        throw httpError(400, "bad_stage", "workflow.reject_target_not_found");
      }
      assertTaskNotClosed(freshTask);
      assertExpectedRun(freshTask, input.expectedRunId);
      const freshCurrent = freshTask.current_stage_id ? store.workflow.getTaskStage(freshTask.current_stage_id) : null;
      if (!freshCurrent) throw httpError(409, "no_stage", "workflow.reject_no_current_stage");
      assertStageRunAligned(store, freshTask, freshCurrent.id);
      if (freshTarget.position > freshCurrent.position) throw httpError(400, "bad_stage", "workflow.reject_target_current_or_earlier");
      if (freshCurrent.position > freshTarget.position && freshTarget.allow_agent_dispatch === 1) {
        throw httpError(400, "bad_stage", "workflow.reject_dispatch_stage");
      }
      const freshRun = freshTask.current_run_id ? store.runs.getStageRun(freshTask.current_run_id) : null;
      assertPaseoAction(freshRun, actor);
      const index = input.candidateIndex;
      const selected = index === undefined ? undefined : candidates(freshTarget)[index];
      if (index !== undefined && (actor.kind !== "human" || freshTask.current_stage_id !== freshTarget.id || freshTarget.kind !== "agent"
        || !Number.isInteger(index) || index < 0 || !selected)) {
        throw httpError(400, "bad_field", "workflow.reject_candidate_index_invalid");
      }
      if (freshRun?.status === "starting" && this.host.isLaunching(freshRun.id)) {
        throw httpError(409, "already_starting", "workflow.reject_stage_starting");
      }
      // Directory adoption can change what the operator verified without changing the run id.
      if (input.expectedUnreconciled !== undefined && isUnreconciledRun(freshRun) !== input.expectedUnreconciled) {
        throw httpError(409, "stale_reject_context", "workflow.reject_context_stale");
      }
      const resetStageIds = store.workflow.listTaskStages(taskId)
        .filter((stage) => stage.position >= freshTarget.position && stage.id !== input.skipSupersedeStageId)
        .map((stage) => stage.id);
      if (actor.kind === "agent" && actor.allowWorkflowAdmin === true && !actor.stageRunId && actor.allowBriefsDecide === false) {
        const resetSet = new Set(resetStageIds);
        const wouldSupersedeLiveBrief = store.reviewBriefs.listTaskBriefs(taskId).some(
          (brief) => brief.task_stage_id !== null && resetSet.has(brief.task_stage_id)
            && (brief.status === "pending_review" || brief.status === "revision_requested"),
        );
        if (wouldSupersedeLiveBrief) throw insufficientPermissionError(["briefs:decide"]);
      }
      const reopening = workflowAlreadyDone(freshTask);
      const freshProject = typeof store.tasks.getProject === "function" ? store.tasks.getProject(freshTask.project_id) : null;
      if (store.settings && typeof store.settings.getSetting === "function") {
        const reenterableStages = store.workflow.listTaskStages(taskId)
          .filter((stage) => stage.position >= freshTarget.position && stage.kind === "agent");
        for (const stage of reenterableStages) {
          assertStagePoolsValidForTask(store, freshTask, stage, stage.connection_id ?? freshProject?.default_connection_id ?? null);
        }
      }
      const adminLimited = actor.kind === "agent" && actor.allowWorkflowAdmin === true && !input.exemptAutoRejectLimit;
      if (adminLimited && !reopening) {
        const hardLimit = rejectHardLimit(freshTask.max_rejects);
        if (freshTask.auto_reject_count >= hardLimit) {
          if (shouldRejectOnlyAtHardLimit(store, freshTask, freshCurrent, freshRun)) {
            throw httpError(409, "auto_reject_limit", "workflow.auto_reject_limit_rejected");
          }
          const parked = this.parkAtHardLimitInTx(freshTask, freshCurrent, freshRun!, hardLimit, reason, now);
          return { kind: "parked" as const, comment: parked, rejectedRunId: freshRun!.id, prepared: null };
        }
      }
      const openRun = freshRun && freshRun.task_stage_id === freshCurrent.id && OPEN_RUN_STATUS[freshRun.status] === true
        ? freshRun
        : null;
      const comment: CommentRow & { actor_type: "human" | "agent" } = {
        id: newId("cmt"),
        task_id: taskId,
        stage_run_id: input.commentStageRunId !== undefined ? input.commentStageRunId : (openRun?.id ?? null),
        actor_type: actor.kind === "agent" ? "agent" as const : "human" as const,
        actor_name: actor.name,
        body: input.commentBody ?? reason,
        created_at: now,
        kind: "review" as const,
        status: null,
        scope: "stage" as const,
        scope_stage_id: freshCurrent.id,
        ...(input.internalBriefId ? { internal_brief_id: input.internalBriefId } : {}),
      };
      store.workflow.cancelActiveStageWaits(taskId, now);
      store.reviewBriefs.supersedeLiveBriefsForStages(taskId, resetStageIds, now, actor.name);
      let lateUsage: (() => void) | undefined;
      if (openRun) {
        this.host.captureCachedUsage(openRun);
        lateUsage = this.host.prepareLateUsage(openRun, "rejected");
        store.auth.revokeRunTokens(openRun.id, now);
        clearTerminalStagePrompt(store, openRun);
        store.runs.updateStageRun(openRun.id, {
          status: "rejected",
          delivery_summary: reason,
          finished_at: now,
          updated_at: now,
          auto_reject_parked: 0,
          resource_resume_json: null,
        });
        this.host.advanceTurnGeneration(openRun.id);
      }
      store.collaboration.insertComment(comment);
      store.tasks.resetAcceptanceChecks(taskId);
      const candidateNote = selected && index !== undefined ? `（指定候选模型 ${selected.provider}，第 ${index + 1} 项）` : "";
      this.host.activity(taskId, actor, "stage_rejected", `打回到${freshTarget.name}：${reason}${candidateNote}`, now);
      store.workflow.appendTaskEvent({
        type: "stage.rejected",
        taskId,
        projectId: freshTask.project_id,
        stageId: freshCurrent.id,
        stageRunId: openRun?.id ?? null,
        at: now,
        payload: { stageName: freshCurrent.name, targetStageId: freshTarget.id, targetStageName: freshTarget.name, reason },
      });
      store.workflow.resetTaskStagesFrom(taskId, freshTarget.position, now);
      store.tasks.updateTask(taskId, {
        auto_reject_count: reopening ? 1 : freshTask.auto_reject_count + 1,
        next_action: input.nextAction ?? "",
        slot_wait_seq: null,
        slot_continuation: 0,
        ...(reopening ? { status: "in_progress" as const } : {}),
        updated_at: now,
      });
      const prepared = this.host.prepareStageInTx(taskId, freshTarget.id, actor, {
        rejectionJson: stageRejectionJson(comment, freshCurrent, index),
        isContinuation: false,
      });
      reconcileInboxNotificationTasks(store, [taskId], { includeDependents: reopening, now });
      return {
        kind: "rejected" as const,
        comment,
        rejectedRunId: openRun?.id ?? null,
        prepared,
        ...(lateUsage ? { lateUsage } : {}),
      };
    });
    return {
      kind: outcome.kind,
      projectId: task.project_id,
      comment: outcome.comment,
      rejectedRunId: outcome.rejectedRunId,
      prepared: outcome.prepared,
      ...(outcome.lateUsage ? { lateUsage: outcome.lateUsage } : {}),
    };
  }

  settleReject(follow: PreparedRejectFollowUp): void {
    if (follow.kind === "rejected") follow.lateUsage?.();
    publishComment(follow.comment);
    if (follow.rejectedRunId) this.host.forgetRun(follow.rejectedRunId);
    this.settleBackground(follow.projectId, follow.kind === "rejected" ? follow.prepared : null);
    if (follow.kind === "parked") {
      throw httpError(409, "auto_reject_limit", "workflow.auto_reject_limit_parked");
    }
  }

  async rejectStage(
    taskId: string,
    targetStageId: string,
    actor: WorkflowActor,
    input: RejectStageInput,
  ): Promise<void> {
    const follow = this.rejectStageInTx(taskId, targetStageId, actor, input);
    this.settleReject(follow);
  }

  async rejectByRunToken(
    actor: { taskId: string; stageRunId: string; tokenId: string; name: string },
    input: { reason: unknown; nextAction?: unknown; targetStageId?: unknown },
  ): Promise<void> {
    const store = this.store;
    const task = requireTask(store, actor.taskId);
    const run = store.runs.getStageRun(actor.stageRunId);
    const stage = run ? store.workflow.getTaskStage(run.task_stage_id) : null;
    const tokenRow = store.auth.getRunToken(actor.tokenId);
    if (
      !run || !stage || !tokenRow
      || tokenRow.revoked_at !== null
      || tokenRow.stage_run_id !== run.id
      || tokenRow.task_id !== task.id
      || run.task_id !== task.id
      || task.current_run_id !== run.id
    ) {
      throw httpError(401, "agent_auth", "agent.token_invalid");
    }
    if (OPEN_RUN_STATUS[run.status] !== true) throw httpError(409, "not_active", "workflow.run_ended");
    const selected: { reason?: string; nextAction?: string } = {};
    if (typeof input.reason === "string") selected.reason = input.reason;
    if (typeof input.nextAction === "string") selected.nextAction = input.nextAction;
    const redacted = run.driver_type === "webhook" ? redactWebhookRunWrite(store, run, selected) : selected;
    const reason = typeof redacted.reason === "string" ? redacted.reason.trim() : "";
    if (!reason) throw httpError(400, "bad_field", "workflow.reject_reason_required");
    if (reason.length > 4000) throw httpError(400, "bad_field", "workflow.reject_reason_too_long");
    const nextAction = optionalNextAction(typeof input.nextAction === "string" ? redacted.nextAction : input.nextAction) ?? "";
    const now = this.host.stamp();
    const outcome = store.transaction(() => {
      const freshTask = store.tasks.getTask(task.id);
      const freshRun = store.runs.getStageRun(run.id);
      const freshStage = freshRun ? store.workflow.getTaskStage(freshRun.task_stage_id) : null;
      const freshToken = store.auth.getRunToken(actor.tokenId);
      if (
        !freshTask || !freshRun || !freshStage || !freshToken
        || freshToken.revoked_at !== null
        || freshTask.current_run_id !== freshRun.id
        || freshRun.task_id !== task.id
        || freshStage.task_id !== task.id
      ) {
        throw httpError(409, "not_current", "workflow.run_not_current");
      }
      if (OPEN_RUN_STATUS[freshRun.status] !== true) throw httpError(409, "not_active", "workflow.run_ended");
      const target = resolveAgentRejectTarget(freshStage, store.workflow.listTaskStages(task.id), input.targetStageId);
      if (freshStage.position > target.position && target.allow_agent_dispatch === 1) {
        throw httpError(400, "bad_stage", "workflow.reject_dispatch_stage");
      }
      const freshProject = store.tasks.getProject(freshTask.project_id);
      for (const stage of store.workflow.listTaskStages(task.id).filter((s) => s.position >= target.position && s.kind === "agent")) {
        assertStagePoolsValidForTask(store, freshTask, stage, stage.connection_id ?? freshProject?.default_connection_id ?? null);
      }
      const hardLimit = rejectHardLimit(freshTask.max_rejects);
      if (freshTask.auto_reject_count >= hardLimit) {
        if (store.reviewBriefs.getPendingBriefForTask(task.id, freshStage.id) !== null) {
          throw httpError(409, "auto_reject_limit", "workflow.auto_reject_limit_rejected");
        }
        const parked = this.parkAtHardLimitInTx(freshTask, freshStage, freshRun, hardLimit, reason, now);
        return { kind: "parked" as const, comment: parked, prepared: null };
      }
      store.workflow.cancelActiveStageWaits(task.id, now);
      const resetStageIds = store.workflow.listTaskStages(task.id)
        .filter((item) => item.position >= target.position)
        .map((item) => item.id);
      store.reviewBriefs.supersedeLiveBriefsForStages(task.id, resetStageIds, now, actor.name);
      const comment = {
        id: newId("cmt"),
        task_id: task.id,
        stage_run_id: freshRun.id,
        actor_type: "agent" as const,
        actor_name: actor.name,
        body: reason,
        created_at: now,
        kind: "review" as const,
        status: null,
        scope: "stage" as const,
        scope_stage_id: freshStage.id,
      };
      this.host.captureCachedUsage(freshRun);
      const lateUsage = this.host.prepareLateUsage(freshRun, "rejected");
      store.auth.revokeRunTokens(freshRun.id, now);
      clearTerminalStagePrompt(store, freshRun);
      store.runs.updateStageRun(freshRun.id, {
        ...(freshRun.driver_type === "webhook" && freshRun.status === "starting" && freshRun.spawn_nonce ? webhookAcceptancePatch(freshRun) : {}),
        status: "rejected",
        delivery_summary: reason,
        finished_at: now,
        updated_at: now,
        auto_reject_parked: 0,
        resource_resume_json: null,
      });
      this.host.advanceTurnGeneration(freshRun.id);
      store.collaboration.insertComment(comment);
      store.tasks.resetAcceptanceChecks(task.id);
      this.host.activity(task.id, { kind: "agent", name: actor.name }, "stage_rejected", `打回到${target.name}：${reason}`, now);
      store.workflow.appendTaskEvent({
        type: "stage.rejected",
        taskId: task.id,
        projectId: freshTask.project_id,
        stageId: freshStage.id,
        stageRunId: freshRun.id,
        at: now,
        payload: { stageName: freshStage.name, targetStageId: target.id, targetStageName: target.name, reason },
      });
      store.tasks.updateTask(task.id, {
        auto_reject_count: freshTask.auto_reject_count + 1,
        next_action: nextAction,
        slot_wait_seq: null,
        slot_continuation: 0,
        updated_at: now,
      });
      store.workflow.resetTaskStagesFrom(task.id, target.position, now);
      const prepared = this.host.prepareStageInTx(task.id, target.id, { kind: "agent", name: actor.name, stageRunId: freshRun.id, tokenId: actor.tokenId }, {
        rejectionJson: stageRejectionJson(comment, freshStage),
        isContinuation: false,
      });
      reconcileInboxNotificationTasks(store, [task.id], { now });
      return { kind: "rejected" as const, comment, prepared, ...(lateUsage ? { lateUsage } : {}) };
    });
    if (outcome.kind === "rejected") outcome.lateUsage?.();
    publishComment(outcome.comment);
    this.host.forgetRun(run.id);
    this.settleBackground(task.project_id, outcome.kind === "rejected" ? outcome.prepared : null);
    if (outcome.kind === "parked") throw httpError(409, "auto_reject_limit", "workflow.auto_reject_limit");
  }

  private parkAtHardLimitInTx(
    task: TaskRow,
    stage: TaskStageRow,
    run: StageRunRow,
    hardLimit: number,
    reason: string,
    now: string,
  ): CommentRow {
    const store = this.store;
    const limitMessage = `自动打回已达硬上限（${task.auto_reject_count}/${hardLimit}）`;
    const parked: CommentRow = {
      id: newId("cmt"),
      task_id: task.id,
      stage_run_id: run.id,
      actor_type: "system" as const,
      actor_name: "Folio",
      body: `${limitMessage}。本次未打回。原因：${reason}`,
      created_at: now,
      kind: "review" as const,
      status: null,
      scope: "stage" as const,
      scope_stage_id: stage.id,
    };
    store.auth.revokeRunTokens(run.id, now);
    store.runs.updateStageRun(run.id, {
      status: "waiting_human",
      auto_reject_parked: 1,
      resource_resume_json: null,
      finished_at: null,
      updated_at: now,
    });
    this.host.advanceTurnGeneration(run.id);
    // 看板上的人工受阻只改 status。触顶停靠不能把它盖成待验收，否则批准会直接结单。
    const humanHeld = this.host.humanBlockHeld(task);
    store.tasks.updateTask(task.id, {
      workflow_state: "waiting_human",
      ...(humanHeld ? {} : { status: "awaiting_review" as const }),
      current_stage_id: stage.id,
      slot_wait_seq: null,
      slot_continuation: 0,
      next_action: "",
      updated_at: now,
    });
    store.collaboration.insertComment(parked);
    this.host.activity(task.id, { kind: "system", name: "Folio" }, "auto_reject_limited", `${limitMessage}。本次未打回：${reason}`, now);
    reconcileInboxNotificationTasks(store, [task.id], { now });
    return parked;
  }

  private settleBackground(projectId: string, prepared: StageMaterial | null): void {
    if (this.host.stopped()) return;
    const launch = prepared?.kind === "agent" ? this.host.spawnAgent(prepared.run, prepared.token) : undefined;
    const dueDelay = prepared?.kind === "delay" && prepared.run.wake_at && prepared.run.wake_at <= this.host.stamp()
      ? prepared.run
      : null;
    this.host.track((async () => {
      if (launch) {
        try {
          await launch;
        } catch (error: unknown) {
          console.error("[folio] launch", error instanceof Error ? error.name : "error");
        }
      }
      if (this.host.stopped()) return;
      if (dueDelay) {
        try {
          await this.host.deliverDueDelay(dueDelay.task_id, dueDelay.id);
        } catch (error: unknown) {
          if (!(error instanceof HttpError) || error.status !== 409) throw error;
          console.error("[folio] timer", `${error.status} ${error.code}`);
        }
      }
      if (this.host.stopped()) return;
      await this.host.flushReadyWaits();
      if (this.host.stopped()) return;
      await this.host.drainWaitingSlots(projectId);
    })());
  }

  resetRejectCount(taskId: string, actor: WorkflowActor, inputReason?: unknown): TaskRow {
    const store = this.store;
    if (inputReason !== undefined && (typeof inputReason !== "string" || inputReason.length > 4000)) {
      throw httpError(400, "bad_field", "workflow.reject_count_reset_reason_invalid");
    }
    const reason = inputReason?.trim();
    return store.transaction(() => {
      const task = requireTask(store, taskId);
      assertTaskNotClosed(task);
      store.tasks.updateTask(task.id, { auto_reject_count: 0, auto_reject_source_stage_id: null, updated_at: this.host.stamp() });
      if (task.auto_reject_count > 0) {
        this.host.activity(task.id, actor, "reject_count_reset", `已重置打回次数（${task.auto_reject_count} → 0）。${reason ? `原因：${reason}` : ""}`);
      }
      reconcileInboxNotificationTasks(store, [task.id]);
      return requireTask(store, taskId);
    });
  }
}

function shouldRejectOnlyAtHardLimit(
  store: FolioStore,
  task: TaskRow,
  stage: TaskStageRow,
  run: StageRunRow | null,
): boolean {
  if (!run || run.task_stage_id !== stage.id) return true;
  if (run.kind !== "agent") return true;
  if (run.auto_reject_parked === 1) return true;
  if (run.status !== "running" && run.status !== "awaiting_delivery") return true;
  if (
    task.workflow_state === "waiting_dependencies"
    || task.workflow_state === "waiting_slot"
    || task.workflow_state === "waiting_timer"
    || task.workflow_state === "waiting_human"
    || task.workflow_state === "failed"
  ) {
    return true;
  }
  if (store.workflow.activeStageWait(task.id) !== null) return true;
  if (store.reviewBriefs.getPendingBriefForTask(task.id, stage.id) !== null) return true;
  return false;
}

function resolveAgentRejectTarget(stage: TaskStageRow, stages: TaskStageRow[], raw: unknown): TaskStageRow {
  const omitted = raw === undefined || raw === null || raw === "";
  if (!omitted) {
    if (typeof raw !== "string") throw httpError(400, "bad_stage", "workflow.reject_target_not_found");
    const target = stages.find((item) => item.id === raw.trim());
    if (!target || target.task_id !== stage.task_id) throw httpError(400, "bad_stage", "workflow.reject_target_not_found");
    if (target.position >= stage.position) throw httpError(400, "bad_stage", "workflow.reject_target_earlier_only");
    return target;
  }
  if (stage.default_reject_position == null) throw httpError(400, "reject_target_required", "workflow.reject_target_required");
  const target = stages.find((item) => item.position === stage.default_reject_position);
  if (!target || target.position >= stage.position) throw httpError(400, "bad_stage", "workflow.reject_target_earlier_only");
  return target;
}

function stageRejectionJson(comment: CommentRow & { actor_type: StageRejection["actorType"] }, sourceStage: TaskStageRow, candidateIndex?: number): string {
  return JSON.stringify({
    commentId: comment.id,
    sourceRunId: comment.stage_run_id,
    sourceStageId: sourceStage.id,
    sourceStageName: sourceStage.name,
    actorType: comment.actor_type,
    actorName: comment.actor_name,
    reason: comment.body,
    at: comment.created_at,
    ...(candidateIndex === undefined ? {} : { candidateIndex }),
  } satisfies StageRejection);
}