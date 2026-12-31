import type { TokenPermission } from "@shared/token-permissions.js";
import {
  REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES,
  type ReviewBriefAnnotationDto,
  type ReviewBriefDeliveryReceiptDto,
  type ReviewBriefDetailDto,
} from "@shared/dto/review-brief.js";
import type { HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { requirePermissionSet } from "../token-auth.js";
import { publishComment } from "../events/bus.js";
import type { CommentRow } from "../store/collaboration.js";
import type { ReviewBriefAnnotationRow, ReviewBriefRow } from "../store/review-briefs.js";
import type { TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import { notifyReviewBriefRun, type ReviewBriefNotifyContext } from "./review-brief-notify.js";
import {
  normalizeDecidePayload,
  parseDecideEnvelope,
  parseDecisionsJson,
  parseSectionsJson,
  presentBriefAnnotation,
  presentBriefDetail,
} from "./review-brief-validation.js";
import { assertTaskNotClosed } from "./task-closure.js";
import type { CompleteWorkflowFollowUp, DeliveryFollowUp } from "./workflow/delivery-commit.js";
import type { PreparedRejectFollowUp } from "./workflow/rejections.js";
import type { BriefContinuePlan } from "./workflow/resource-resume-flow.js";
import {
  assertSetupProposalSettled,
  OPEN_RUN_STATUS,
  recordActivity,
  requireTask,
  type WorkflowActor,
} from "./workflow/rules.js";

export type BriefDecisionActor =
  | { kind: "human"; name: string }
  | { kind: "agent"; name: string; tokenId?: string; canApproveHumanStages?: boolean; permissionSet?: ReadonlySet<TokenPermission> }
  | { kind: "run"; taskId: string; stageRunId: string; tokenId: string; name: string };

export type ReviewBriefServiceContext = ReviewBriefNotifyContext & {
  knownSecrets: () => readonly string[];
};

export type DecideBriefDomainResult = {
  brief: ReviewBriefDetailDto;
  task: TaskRow;
  commentId: string | null;
  createdAnnotations: ReviewBriefAnnotationDto[];
  continuation?: ReviewBriefDeliveryReceiptDto;
  notification?: ReviewBriefDeliveryReceiptDto;
  replayed?: boolean;
};

function isSensitiveStage(stage: TaskStageRow | null): boolean {
  return Boolean(stage && (stage.allow_agent_submit_setup_proposal === 1 || stage.allow_agent_dispatch === 1));
}

function actorKeyOf(actor: { kind: "human" | "agent"; name: string; tokenId?: string }): string {
  return actor.kind === "human" ? `human:${actor.name}` : `agent:${actor.tokenId ?? actor.name}`;
}

export async function decideReviewBrief(
  ctx: ReviewBriefServiceContext,
  taskId: string,
  briefId: string,
  actor: BriefDecisionActor,
  body: Record<string, unknown>,
): Promise<DecideBriefDomainResult> {
  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "review_brief.decide_forbidden");
  }
  const { store, engine } = ctx;
  const envelope = parseDecideEnvelope(body);
  const actorType: HumanAgentActorType = actor.kind === "human" ? "human" : "agent";
  const wfActor: WorkflowActor = actor.kind === "human"
    ? { kind: "human", name: actor.name }
    : {
        kind: "agent",
        name: actor.name,
        allowWorkflowAdmin: true,
        allowHumanStage: actor.canApproveHumanStages === true,
        allowTasksAccept: actor.permissionSet ? actor.permissionSet.has("tasks:accept") : true,
        allowBriefsDecide: actor.permissionSet ? actor.permissionSet.has("briefs:decide") : true,
        tokenPermissions: actor.permissionSet,
      };
  const actorKey = actorKeyOf(actor);
  const { delivery, rejections, resourceResume, stamp } = engine.briefDecisionFlows();

  type TxOutcome =
    | { kind: "replayed"; stored: DecideBriefDomainResult }
    | {
        kind: "committed";
        result: DecideBriefDomainResult;
        idempotencyKey: string | null;
        freshTask: TaskRow;
        freshBrief: ReviewBriefRow;
        commentToPublish: CommentRow | null;
        deliveryFollow: DeliveryFollowUp | null;
        completionFollow: CompleteWorkflowFollowUp | null;
        rejectFollow: PreparedRejectFollowUp | null;
        continuePlan: BriefContinuePlan | null;
        notifyAsk: { rev: number; openAnnotationCount: number; eventId: string } | null;
      };

  const tx = store.transaction((): TxOutcome => {
    const freshTask = requireTask(store, taskId);
    const freshBrief = store.reviewBriefs.getBrief(briefId);
    if (!freshBrief || freshBrief.task_id !== taskId) {
      throw httpError(404, "not_found", "review_brief.not_found");
    }

    const exactRevRow = store.reviewBriefs.getRevision(briefId, envelope.expectedRev);
    if (!exactRevRow) {
      if (envelope.idempotencyKey && store.reviewBriefs.getOp(briefId, envelope.idempotencyKey)) {
        throw httpError(409, "idempotency_conflict", "review_brief.idempotency_conflict");
      }
      throw httpError(409, "stale_brief", "review_brief.stale_rev");
    }
    const sourceStage = freshBrief.task_stage_id ? store.workflow.getTaskStage(freshBrief.task_stage_id) : null;
    const parsed = normalizeDecidePayload(
      body,
      {
        sections: parseSectionsJson(exactRevRow.sections_json),
        decisions: parseDecisionsJson(exactRevRow.decisions_json),
      },
      { redact: isSensitiveStage(sourceStage), knownSecrets: ctx.knownSecrets() },
    );

    if (actor.kind === "agent" && actor.permissionSet && parsed.action === "approve" && freshBrief.approval_effect === "complete_stage") {
      const targetStage = freshBrief.task_stage_id ? store.workflow.getActiveTaskStage(freshBrief.task_stage_id) : null;
      if (targetStage) {
        const allStages = store.workflow.listTaskStages(taskId);
        const nextStage = allStages.find((item) => item.position > targetStage.position) ?? null;
        const briefRun = freshTask.current_run_id ? store.runs.getStageRun(freshTask.current_run_id) : null;
        const needed: TokenPermission[] = ["briefs:decide"];
        if (!nextStage) needed.push("tasks:accept");
        if (targetStage.kind === "human_only" || briefRun?.status === "waiting_human" || (nextStage && targetStage.auto_advance === 0)) {
          needed.push("workflow:approve_human");
        }
        requirePermissionSet(actor.permissionSet, ...needed);
      }
    }

    if (parsed.idempotencyKey) {
      const existingOp = store.reviewBriefs.getOp(briefId, parsed.idempotencyKey);
      if (existingOp) {
        if (
          existingOp.actor_key !== actorKey
          || existingOp.action !== parsed.action
          || existingOp.payload_hash !== parsed.payloadHash
        ) {
          throw httpError(409, "idempotency_conflict", "review_brief.idempotency_conflict");
        }
        const saved = JSON.parse(existingOp.response_json) as Omit<DecideBriefDomainResult, "task">;
        return {
          kind: "replayed",
          stored: { ...saved, task: freshTask, replayed: true },
        };
      }
    }

    if (parsed.batchBytes > REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES) {
      throw httpError(400, "bad_field", "review_brief.annotations_too_large");
    }
    assertTaskNotClosed(freshTask);
    const currentRun = freshTask.current_run_id ? store.runs.getStageRun(freshTask.current_run_id) : null;
    if (currentRun?.paseo_unreachable_at) {
      throw httpError(409, "paseo_unreachable", "paseo.unreachable");
    }
    assertSetupProposalSettled(store, taskId);

    if (parsed.expectedRev !== freshBrief.latest_rev) {
      throw httpError(409, "stale_brief", "review_brief.stale_rev");
    }
    if (parsed.expectedStatus !== freshBrief.status) {
      throw httpError(409, "stale_brief", "review_brief.stale_status");
    }
    if ((freshTask.current_stage_id ?? null) !== parsed.expectedStageId) {
      throw httpError(409, "not_current", "review_brief.stale_stage");
    }
    if ((freshTask.current_run_id ?? null) !== parsed.expectedRunId) {
      throw httpError(409, "stale_run", "workflow.run_not_current");
    }

    const rev = freshBrief.latest_rev;
    const revDecisions = parseDecisionsJson(exactRevRow.decisions_json);
    const now = stamp();

    let commentId: string | null;
    let commentToPublish: CommentRow | null = null;
    const createdAnnotations: ReviewBriefAnnotationDto[] = [];
    let deliveryFollow: DeliveryFollowUp | null = null;
    let completionFollow: CompleteWorkflowFollowUp | null = null;
    let rejectFollow: PreparedRejectFollowUp | null = null;
    let continuePlan: BriefContinuePlan | null = null;
    let notifyAsk: { rev: number; openAnnotationCount: number; eventId: string } | null = null;

    if (parsed.action === "approve") {
      if (freshBrief.status !== "pending_review") {
        throw httpError(409, "invalid_brief_state", "review_brief.action_not_allowed");
      }
      if (revDecisions.length > 0 && parsed.choices.length < revDecisions.length) {
        throw httpError(400, "decisions_incomplete", "review_brief.decisions_incomplete");
      }
      for (const choice of parsed.choices) {
        store.reviewBriefs.upsertDecision({
          brief_id: briefId,
          rev,
          task_id: taskId,
          decision_id: choice.decisionId,
          option_id: choice.optionId,
          note: choice.note,
          chosen_by: actor.name,
          actor_type: actorType,
          updated_at: now,
        });
      }
      const shortIds = store.reviewBriefs.allocateAnnotationShortIds(briefId, parsed.annotations.length);
      const annSummary = shortIds.length > 0 ? `; approval annotations: ${shortIds.join(", ")}` : "";
      const auditComment: CommentRow = {
        id: newId("cmt"),
        task_id: taskId,
        stage_run_id: freshBrief.active_run_id,
        actor_type: actorType,
        actor_name: actor.name,
        body: `Review brief ${briefId} (v${rev}) approved (${parsed.choices.length} decisions${annSummary}).`,
        created_at: now,
        kind: "decision",
        status: null,
        scope: "stage",
        scope_stage_id: freshBrief.task_stage_id,
        internal_brief_id: briefId,
      };
      store.collaboration.insertComment(auditComment);
      commentId = auditComment.id;
      commentToPublish = auditComment;

      for (let i = 0; i < parsed.annotations.length; i += 1) {
        const annInput = parsed.annotations[i]!;
        const annRow: ReviewBriefAnnotationRow = {
          id: newId("bann"),
          brief_id: briefId,
          task_id: taskId,
          short_id: shortIds[i]!,
          rev,
          anchor_type: annInput.anchorType,
          section_id: annInput.sectionId,
          section_heading: annInput.sectionHeading,
          quote: annInput.quote,
          body: annInput.body,
          status: "open",
          submitted_mode: "approve",
          submitted_comment_id: auditComment.id,
          addressed_in_rev: null,
          addressed_at: null,
          addressed_by: null,
          actor_type: actorType,
          actor_name: actor.name,
          created_at: now,
          updated_at: now,
        };
        store.reviewBriefs.insertAnnotation(annRow);
        createdAnnotations.push(presentBriefAnnotation(annRow));
      }

      store.reviewBriefs.updateRevisionOutcome(briefId, rev, {
        outcome: "approved",
        outcome_by: actor.name,
        outcome_at: now,
        outcome_note: parsed.note,
        outcome_comment_id: auditComment.id,
      });
      store.reviewBriefs.updateBrief(briefId, {
        status: "approved",
        updated_at: now,
      });
      recordActivity(
        store,
        taskId,
        wfActor,
        "review_brief_approved",
        createdAnnotations.length > 0
          ? `${actor.name} 拍板通过了简报 ${briefId}（v${rev}），并附 ${createdAnnotations.length} 条批注。`
          : `${actor.name} 拍板通过了简报 ${briefId}（v${rev}）。`,
        now,
      );

      if (freshBrief.approval_effect === "complete_stage") {
        const stageId = freshBrief.task_stage_id;
        const stage = stageId ? store.workflow.getActiveTaskStage(stageId) : null;
        if (!stage || stage.task_id !== taskId || freshTask.current_stage_id !== stage.id) {
          throw httpError(409, "not_current", "review_brief.stale_stage");
        }
        const run = freshBrief.active_run_id ? store.runs.getStageRun(freshBrief.active_run_id) : null;
        if (!run || run.task_id !== taskId || run.id !== freshTask.current_run_id || OPEN_RUN_STATUS[run.status] !== true) {
          throw httpError(409, "not_active", "review_brief.no_open_run");
        }
        const stages = store.workflow.listTaskStages(taskId);
        const next = stages.find((item) => item.position > stage.position) ?? null;
        const safeSummary = "Structured review brief approved.";
        if (!next) {
          completionFollow = delivery.completeWorkflowTaskInTx(taskId, wfActor, {
            stageRunId: run.id,
            expectedRunId: run.id,
            summary: safeSummary,
            bypassReviewBriefGate: true,
          });
        } else {
          deliveryFollow = delivery.commit(
            freshTask,
            run,
            stage,
            next,
            true,
            wfActor,
            safeSummary,
            "",
            { bypassReviewBriefGate: true },
          );
        }
      } else {
        const approvalAnnotations = createdAnnotations.length > 0
          ? { count: createdAnnotations.length, refs: createdAnnotations.slice(0, 15).map((item) => item.shortId) }
          : undefined;
        continuePlan = resourceResume.prepareBriefContinueInTx(freshTask, freshBrief, rev, parsed.choices.length, now, approvalAnnotations);
      }
    } else if (parsed.action === "reject") {
      if (freshBrief.status !== "pending_review") {
        throw httpError(409, "invalid_brief_state", "review_brief.action_not_allowed");
      }
      if (parsed.annotations.length === 0 && parsed.note.length === 0 && parsed.choices.length === 0) {
        throw httpError(400, "bad_field", "review_brief.reject_feedback_required");
      }
      const currentStage = freshTask.current_stage_id ? store.workflow.getActiveTaskStage(freshTask.current_stage_id) : null;
      if (!currentStage) throw httpError(409, "no_stage", "workflow.reject_no_current_stage");
      const targetStageId = parsed.targetStageId ?? freshBrief.task_stage_id ?? currentStage.id;
      const targetStage = store.workflow.getActiveTaskStage(targetStageId);
      if (!targetStage || targetStage.task_id !== taskId || targetStage.position > currentStage.position) {
        throw httpError(400, "bad_stage", "review_brief.reject_target_invalid");
      }
      if (currentStage.position > targetStage.position && targetStage.allow_agent_dispatch === 1) {
        throw httpError(400, "bad_stage", "review_brief.reject_target_dispatch");
      }
      const sameStage = targetStage.id === freshBrief.task_stage_id;

      for (const choice of parsed.choices) {
        store.reviewBriefs.upsertDecision({
          brief_id: briefId,
          rev,
          task_id: taskId,
          decision_id: choice.decisionId,
          option_id: choice.optionId,
          note: choice.note,
          chosen_by: actor.name,
          actor_type: actorType,
          updated_at: now,
        });
      }

      const shortIds = store.reviewBriefs.allocateAnnotationShortIds(briefId, parsed.annotations.length);
      const safeReason = "Structured review brief revision requested.";
      const auditCommentBody = `Review brief ${briefId} (v${rev}) revision requested${shortIds.length > 0 ? ` (${shortIds.join(", ")})` : ""}.`;

      store.reviewBriefs.updateBrief(briefId, {
        status: sameStage ? "revision_requested" : "superseded",
        updated_at: now,
      });

      rejectFollow = rejections.rejectStageInTx(taskId, targetStage.id, wfActor, {
        reason: safeReason,
        commentBody: auditCommentBody,
        expectedRunId: parsed.expectedRunId,
        internalBriefId: briefId,
        commentStageRunId: freshBrief.active_run_id,
        skipSupersedeStageId: sameStage ? freshBrief.task_stage_id : null,
        exemptAutoRejectLimit: true,
      });
      commentId = rejectFollow.comment.id;

      store.reviewBriefs.updateRevisionOutcome(briefId, rev, {
        outcome: "revision_requested",
        outcome_by: actor.name,
        outcome_at: now,
        outcome_note: parsed.note,
        outcome_comment_id: rejectFollow.comment.id,
      });

      for (let i = 0; i < parsed.annotations.length; i += 1) {
        const annInput = parsed.annotations[i]!;
        const annRow: ReviewBriefAnnotationRow = {
          id: newId("bann"),
          brief_id: briefId,
          task_id: taskId,
          short_id: shortIds[i]!,
          rev,
          anchor_type: annInput.anchorType,
          section_id: annInput.sectionId,
          section_heading: annInput.sectionHeading,
          quote: annInput.quote,
          body: annInput.body,
          status: "open",
          submitted_mode: "reject",
          submitted_comment_id: rejectFollow.comment.id,
          addressed_in_rev: null,
          addressed_at: null,
          addressed_by: null,
          actor_type: actorType,
          actor_name: actor.name,
          created_at: now,
          updated_at: now,
        };
        store.reviewBriefs.insertAnnotation(annRow);
        createdAnnotations.push(presentBriefAnnotation(annRow));
      }
      recordActivity(
        store,
        taskId,
        wfActor,
        "review_brief_revision_requested",
        `${actor.name} 带 ${createdAnnotations.length} 条批注打回简报 ${briefId}（v${rev}）。`,
        now,
      );
    } else {
      if (freshBrief.status !== "pending_review" && freshBrief.status !== "approved" && freshBrief.status !== "informational") {
        throw httpError(409, "invalid_brief_state", "review_brief.action_not_allowed");
      }
      if (parsed.annotations.length === 0 && parsed.note.length === 0) {
        throw httpError(400, "bad_field", "review_brief.ask_feedback_required");
      }
      const askItems = [
        ...parsed.annotations,
        ...(parsed.note.length > 0
          ? [{
              anchorType: "section" as const,
              sectionId: null,
              sectionHeading: "",
              quote: "",
              body: parsed.note,
            }]
          : []),
      ];
      const shortIds = store.reviewBriefs.allocateAnnotationShortIds(briefId, askItems.length);
      const askComment: CommentRow = {
        id: newId("cmt"),
        task_id: taskId,
        stage_run_id: freshBrief.active_run_id,
        actor_type: actorType,
        actor_name: actor.name,
        body: `Review brief ${briefId} (v${rev}) follow-up question${shortIds.length > 0 ? ` (${shortIds.join(", ")})` : ""}.`,
        created_at: now,
        kind: "question",
        status: "open",
        scope: "stage",
        scope_stage_id: freshBrief.task_stage_id,
        internal_brief_id: briefId,
      };
      store.collaboration.insertComment(askComment);
      commentId = askComment.id;
      commentToPublish = askComment;

      for (let i = 0; i < askItems.length; i += 1) {
        const annInput = askItems[i]!;
        const annRow: ReviewBriefAnnotationRow = {
          id: newId("bann"),
          brief_id: briefId,
          task_id: taskId,
          short_id: shortIds[i]!,
          rev,
          anchor_type: annInput.anchorType,
          section_id: annInput.sectionId,
          section_heading: annInput.sectionHeading,
          quote: annInput.quote,
          body: annInput.body,
          status: "open",
          submitted_mode: "ask",
          submitted_comment_id: askComment.id,
          addressed_in_rev: null,
          addressed_at: null,
          addressed_by: null,
          actor_type: actorType,
          actor_name: actor.name,
          created_at: now,
          updated_at: now,
        };
        store.reviewBriefs.insertAnnotation(annRow);
        createdAnnotations.push(presentBriefAnnotation(annRow));
      }
      recordActivity(
        store,
        taskId,
        wfActor,
        "review_brief_asked",
        `${actor.name} 对简报 ${briefId}（v${rev}）发起追问。`,
        now,
      );
      if (parsed.notifyCurrentRun) {
        notifyAsk = {
          rev,
          openAnnotationCount: store.reviewBriefs.countAnnotations(briefId).open,
          eventId: askComment.id,
        };
      }
    }

    const updatedBrief = store.reviewBriefs.getBrief(briefId)!;
    const updatedTask = store.tasks.getTask(taskId)!;
    const detail = presentBriefDetail(store, updatedBrief, rev);
    const immediateContinuation: ReviewBriefDeliveryReceiptDto | undefined = continuePlan?.kind === "queued"
      ? { status: "queued", reason: "resource_pool_waiting", hostName: continuePlan.hostName }
      : continuePlan?.kind === "skip"
        ? { status: "skipped", reason: continuePlan.reason, hostName: continuePlan.hostName }
        : undefined;
    const result: DecideBriefDomainResult = {
      brief: detail,
      task: updatedTask,
      commentId,
      createdAnnotations,
      ...(immediateContinuation ? { continuation: immediateContinuation } : {}),
    };
    if (parsed.idempotencyKey) {
      store.reviewBriefs.insertOp({
        brief_id: briefId,
        task_id: taskId,
        idempotency_key: parsed.idempotencyKey,
        action: parsed.action,
        actor_key: actorKey,
        payload_hash: parsed.payloadHash,
        response_json: JSON.stringify({
          brief: detail,
          commentId,
          createdAnnotations,
          ...(immediateContinuation ? { continuation: immediateContinuation } : {}),
        }),
        created_at: now,
      });
    }
    return {
      kind: "committed",
      result,
      idempotencyKey: parsed.idempotencyKey,
      freshTask: updatedTask,
      freshBrief: updatedBrief,
      commentToPublish,
      deliveryFollow,
      completionFollow,
      rejectFollow,
      continuePlan,
      notifyAsk,
    };
  });

  if (tx.kind === "replayed") return tx.stored;

  if (tx.commentToPublish) publishComment(tx.commentToPublish);
  if (tx.deliveryFollow) delivery.settle(tx.deliveryFollow);
  if (tx.completionFollow) delivery.settleCompletion(tx.completionFollow);
  if (tx.rejectFollow) rejections.settleReject(tx.rejectFollow);

  const finalResult: DecideBriefDomainResult = { ...tx.result };
  if (tx.continuePlan?.kind === "send_now") {
    finalResult.continuation = await resourceResume.executeBriefContinue(tx.freshTask, tx.freshBrief, tx.continuePlan);
    if (store.isOpen()) {
      const latestTask = store.tasks.getTask(taskId);
      const latestRun = latestTask?.current_run_id ? store.runs.getStageRun(latestTask.current_run_id) : null;
      // Avoid emitting a false awaiting_delivery inbox alert when wakeup was dispatched
      // and ObservationsCommit is about to resume the run to running.
      if (finalResult.continuation.status !== "dispatched" || !latestRun || latestRun.status !== "awaiting_delivery") {
        reconcileInboxNotificationTasks(store, [taskId], { now: stamp() });
      }
    }
  } else if (tx.continuePlan && store.isOpen()) {
    reconcileInboxNotificationTasks(store, [taskId], { now: stamp() });
  }
  if (tx.notifyAsk) {
    finalResult.notification = await notifyReviewBriefRun(ctx, tx.freshTask, tx.freshBrief, {
      kind: "ask",
      rev: tx.notifyAsk.rev,
      openAnnotationCount: tx.notifyAsk.openAnnotationCount,
      eventId: tx.notifyAsk.eventId,
    });
  }
  if (!store.isOpen()) return finalResult;
  if (tx.idempotencyKey && (finalResult.continuation || finalResult.notification)) {
    store.reviewBriefs.updateOpResponse(briefId, tx.idempotencyKey, JSON.stringify({
      brief: finalResult.brief,
      commentId: finalResult.commentId,
      createdAnnotations: finalResult.createdAnnotations,
      ...(finalResult.continuation ? { continuation: finalResult.continuation } : {}),
      ...(finalResult.notification ? { notification: finalResult.notification } : {}),
    }));
  }
  finalResult.task = store.tasks.getTask(taskId) ?? finalResult.task;
  return finalResult;
}
