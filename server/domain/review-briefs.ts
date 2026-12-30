import type {
  ReviewBriefAnnotationDto,
  ReviewBriefDetailDto,
  ReviewBriefSummaryDto,
} from "@shared/dto/review-brief.js";
import { isReviewBriefAnnotationStatus, type HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import { requiredRunId, text } from "../http/validate.js";
import { readRedactor, redactBriefAnnotation, redactBriefDeliveryReceipt, redactBriefDetail, redactBriefSummary, type ReadRedactor } from "../read-redact.js";
import type { FolioStore } from "../store/index.js";
import type { ReviewBriefAnnotationRow, ReviewBriefRow } from "../store/review-briefs.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { TaskStageRow } from "../store/workflow.js";
import { protectWebhookCapabilityWrite, redactWebhookRunWrite } from "./webhook-run-write.js";
import { reconcileInboxNotificationTasks } from "./inbox-reconcile.js";
import {
  assertReviewBriefAttachmentsBelongToTask,
  serializeReviewBriefAttachmentIds,
} from "./review-brief-attachments.js";
import {
  decideReviewBrief,
  type BriefDecisionActor,
  type DecideBriefDomainResult,
  type ReviewBriefServiceContext,
} from "./review-brief-decisions.js";
import {
  normalizeBriefPayload,
  presentBriefAnnotation,
  presentBriefDetail,
  presentBriefSummary,
  type NormalizedBriefPayload,
} from "./review-brief-validation.js";
import { assertStageRunCurrent } from "./stage-run-guard.js";
import { assertTaskNotClosed } from "./task-closure.js";
import { acceptWebhookRunInTx } from "./workflow/webhook-run-state.js";
import {
  assertSetupProposalSettled,
  assertStageDecisionGates,
  canAcceptUnstagedTask,
  recordActivity,
  requireTask,
  workflowAlreadyDone,
} from "./workflow/rules.js";

export { decideReviewBrief, type BriefDecisionActor, type DecideBriefDomainResult, type ReviewBriefServiceContext };

export function redactBriefDecisionResult(
  result: DecideBriefDomainResult,
  redactor: ReadRedactor,
): DecideBriefDomainResult {
  return {
    ...result,
    brief: redactBriefDetail(result.brief, redactor),
    createdAnnotations: result.createdAnnotations.map((item) => redactBriefAnnotation(item, redactor)),
    ...(result.continuation ? { continuation: redactBriefDeliveryReceipt(result.continuation, redactor) } : {}),
    ...(result.notification ? { notification: redactBriefDeliveryReceipt(result.notification, redactor) } : {}),
  };
}

export type BriefSubmitActor =
  | { kind: "run"; taskId: string; stageRunId: string; tokenId: string; name: string }
  | { kind: "agent"; name: string; tokenId?: string; canApproveHumanStages?: boolean };

function isSensitiveStage(stage: TaskStageRow | null): boolean {
  return Boolean(stage && (stage.allow_agent_submit_setup_proposal === 1 || stage.allow_agent_dispatch === 1));
}

export function readTaskReviewBriefs(
  store: FolioStore, task: TaskRow, redactor: ReadRedactor,
): { briefs: ReviewBriefSummaryDto[]; activeBrief: ReviewBriefDetailDto | null } {
  const briefs = store.reviewBriefs.listTaskBriefs(task.id).map((row) => redactBriefSummary(presentBriefSummary(store, row), redactor));
  const live = store.reviewBriefs.getBlockingBriefForTask(task.id, task.current_stage_id)
    ?? store.reviewBriefs.getBlockingBriefForTask(task.id);
  return { briefs, activeBrief: live ? redactBriefDetail(presentBriefDetail(store, live), redactor) : null };
}

export function getTaskReviewBrief(
  store: FolioStore,
  taskId: string,
  options: { briefId?: string; rev?: number; annotationFilter?: "all" | "open" | "addressed" } = {},
): ReviewBriefDetailDto {
  requireTask(store, taskId);
  const filter = options.annotationFilter ?? "all";
  if (filter !== "all" && filter !== "open" && filter !== "addressed") {
    throw httpError(400, "bad_field", "review_brief.bad_filter");
  }
  if (options.rev !== undefined && (!Number.isSafeInteger(options.rev) || options.rev < 1)) {
    throw httpError(400, "bad_field", "review_brief.bad_rev");
  }
  let row: ReviewBriefRow | null;
  if (options.briefId) {
    row = store.reviewBriefs.getBrief(options.briefId);
    if (!row || row.task_id !== taskId) throw httpError(404, "not_found", "review_brief.not_found");
  } else {
    const task = store.tasks.getTask(taskId)!;
    row = store.reviewBriefs.getBlockingBriefForTask(taskId, task.current_stage_id)
      ?? store.reviewBriefs.getBlockingBriefForTask(taskId)
      ?? (task.current_stage_id ? store.reviewBriefs.getReusableStageBrief(taskId, task.current_stage_id) : null)
      ?? store.reviewBriefs.listTaskBriefs(taskId)[0]
      ?? null;
    if (!row) throw httpError(404, "not_found", "review_brief.not_found");
  }
  return redactBriefDetail(presentBriefDetail(store, row, options.rev, filter), readRedactor(store));
}

function resolveAddressedAnnotations(
  store: FolioStore,
  existing: ReviewBriefRow | null,
  newRev: number,
  requestedIds: readonly string[],
): ReviewBriefAnnotationRow[] {
  if (requestedIds.length === 0) return [];
  if (!existing) throw httpError(400, "bad_field", "review_brief.bad_addressed_annotation");
  const resolved: ReviewBriefAnnotationRow[] = [];
  const seen = new Set<string>();
  for (const ref of requestedIds) {
    const ann = store.reviewBriefs.getAnnotation(existing.id, ref);
    if (!ann || ann.status !== "open" || ann.rev >= newRev) {
      throw httpError(400, "bad_field", "review_brief.bad_addressed_annotation");
    }
    if (!seen.has(ann.id)) {
      seen.add(ann.id);
      resolved.push(ann);
    }
  }
  return resolved;
}

export function submitReviewBrief(
  store: FolioStore,
  taskId: string,
  actor: BriefSubmitActor,
  body: Record<string, unknown>,
  options?: { resolveDefaultRunId?: (freshTask: TaskRow) => string },
): { brief: ReviewBriefDetailDto; guidance: string } {
  const task = requireTask(store, taskId);
  assertTaskNotClosed(task);
  if (workflowAlreadyDone(task)) throw httpError(409, "already_done", "workflow.already_done");
  assertSetupProposalSettled(store, taskId);
  let runId: string;
  if (actor.kind === "run") {
    const requestedRunId = typeof body.stageRunId === "string" && body.stageRunId.trim() ? body.stageRunId.trim() : undefined;
    if (actor.taskId !== taskId) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    assertStageRunCurrent(store, taskId, actor.stageRunId, actor.tokenId);
    if (requestedRunId && requestedRunId !== actor.stageRunId) {
      throw httpError(403, "forbidden", "agent.stage_token_deliver");
    }
    runId = actor.stageRunId;
  } else {
    if (body.stageRunId !== undefined && (typeof body.stageRunId !== "string" || !body.stageRunId.trim())) {
      throw httpError(400, "bad_field", "agent.stage_run_id_required");
    }
    const requestedRunId = typeof body.stageRunId === "string" ? body.stageRunId.trim() : undefined;
    runId = requestedRunId ?? (options?.resolveDefaultRunId ? options.resolveDefaultRunId(task) : task.current_run_id ?? "");
    if (!runId) throw httpError(409, "not_active", "review_brief.no_open_run");
  }
  const initialRun = store.runs.getStageRun(runId);
  if (!initialRun || initialRun.task_id !== taskId) throw httpError(404, "not_found", "stage_run.not_found");
  if (task.current_run_id !== initialRun.id) throw httpError(409, "not_current", "workflow.run_not_current");
  if (initialRun.paseo_unreachable_at) throw httpError(409, "paseo_unreachable", "paseo.unreachable");
  const webhookRun = initialRun.driver_type === "webhook" ? initialRun : null;
  if (webhookRun && body.approvalEffect === "continue_stage") {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }
  const webhookStartingAllowed = actor.kind === "run" && webhookRun !== null
    && initialRun.status === "starting" && initialRun.spawn_nonce != null
    && body.approvalEffect === "complete_stage";
  if (initialRun.status !== "running" && initialRun.status !== "awaiting_delivery" && !webhookStartingAllowed) {
    throw httpError(409, "not_active", "review_brief.no_open_run");
  }
  const initialStage = store.workflow.getTaskStage(initialRun.task_stage_id);
  if (!initialStage || initialStage.task_id !== taskId) throw httpError(404, "not_found", "stage.not_found");
  if (initialStage.kind !== "agent") throw httpError(409, "bad_stage", "review_brief.stage_must_be_agent");

  const payload = normalizeBriefPayload(protectWebhookCapabilityWrite(store, webhookRun?.id, body), {
    mode: "review",
    defaultTitle: webhookRun ? redactWebhookRunWrite(store, webhookRun, task.title) : task.title,
    redact: webhookRun ? false : isSensitiveStage(initialStage),
    knownSecrets: store.knownSecrets(),
  });
  if (webhookRun && payload.approvalEffect === "continue_stage") {
    throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  }
  if (initialStage.allow_agent_dispatch === 1 && payload.approvalEffect === "complete_stage") {
    throw httpError(400, "bad_field", "review_brief.dispatch_stage_continue_only");
  }

  const now = new Date().toISOString();
  const detail = store.transaction(() => {
    const freshTask = requireTask(store, taskId);
    assertTaskNotClosed(freshTask);
    if (workflowAlreadyDone(freshTask)) throw httpError(409, "already_done", "workflow.already_done");
    assertSetupProposalSettled(store, taskId);
    if (actor.kind === "run") assertStageRunCurrent(store, taskId, actor.stageRunId, actor.tokenId);
    const freshRun = store.runs.getStageRun(runId);
    if (!freshRun || freshRun.task_id !== taskId) throw httpError(404, "not_found", "stage_run.not_found");
    if (freshTask.current_run_id !== freshRun.id) throw httpError(409, "not_current", "workflow.run_not_current");
    if (freshRun.paseo_unreachable_at) throw httpError(409, "paseo_unreachable", "paseo.unreachable");
    if (freshRun.driver_type === "webhook" && payload.approvalEffect === "continue_stage") {
      throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
    }
    const webhookStarting = actor.kind === "run" && freshRun.driver_type === "webhook"
      && freshRun.status === "starting" && freshRun.spawn_nonce != null
      && payload.approvalEffect === "complete_stage";
    if (freshRun.status !== "running" && freshRun.status !== "awaiting_delivery" && !webhookStarting) {
      throw httpError(409, "not_active", "review_brief.no_open_run");
    }
    const freshStage = store.workflow.getTaskStage(freshRun.task_stage_id);
    if (!freshStage || freshStage.kind !== "agent") {
      throw httpError(409, "bad_stage", "review_brief.stage_must_be_agent");
    }
    if (freshStage.allow_agent_dispatch === 1 && payload.approvalEffect === "complete_stage") {
      throw httpError(400, "bad_field", "review_brief.dispatch_stage_continue_only");
    }

    const existing = store.reviewBriefs.getReusableStageBrief(taskId, freshStage.id);
    const newRev = existing ? existing.latest_rev + 1 : 1;
    assertReviewBriefAttachmentsBelongToTask(store, taskId, payload.attachmentIds);
    const toResolve = resolveAddressedAnnotations(store, existing, newRev, payload.addressedAnnotationIds);
    const addressedShortIds = toResolve.map((item) => item.short_id);
    const briefId = existing ? existing.id : newId("brf");

    if (webhookStarting) acceptWebhookRunInTx(store, freshRun, now);
    if (existing) {
      if (existing.status === "pending_review") {
        store.reviewBriefs.updateRevisionOutcome(existing.id, existing.latest_rev, {
          outcome: "superseded",
          outcome_by: actor.name,
          outcome_at: now,
        });
      }
      store.reviewBriefs.updateBrief(existing.id, {
        kind: payload.kind,
        latest_rev: newRev,
        status: "pending_review",
        active_run_id: freshRun.id,
        approval_effect: payload.approvalEffect,
        updated_at: now,
      });
    } else {
      store.reviewBriefs.insertBrief({
        id: briefId,
        task_id: taskId,
        task_stage_id: freshStage.id,
        kind: payload.kind,
        latest_rev: 1,
        next_annotation_seq: 1,
        status: "pending_review",
        active_run_id: freshRun.id,
        approval_effect: payload.approvalEffect,
        created_at: now,
        updated_at: now,
      });
    }

    store.reviewBriefs.insertRevision({
      brief_id: briefId,
      rev: newRev,
      task_id: taskId,
      stage_run_id: freshRun.id,
      approval_effect: payload.approvalEffect,
      title: payload.title,
      bottom_line: payload.bottomLine,
      sections_json: JSON.stringify(payload.sections),
      decisions_json: JSON.stringify(payload.decisions),
      attachment_ids_json: serializeReviewBriefAttachmentIds(payload.attachmentIds),
      change_summary: payload.changeSummary,
      addressed_annotation_ids_json: JSON.stringify(addressedShortIds),
      outcome: null,
      outcome_by: null,
      outcome_at: null,
      outcome_note: "",
      outcome_comment_id: null,
      actor_type: "agent",
      actor_name: actor.name,
      created_at: now,
    });

    for (const ann of toResolve) {
      store.reviewBriefs.updateAnnotationStatus(briefId, ann.id, {
        status: "addressed",
        addressed_in_rev: newRev,
        addressed_at: now,
        addressed_by: actor.name,
        updated_at: now,
      });
    }

    recordActivity(
      store,
      taskId,
      { kind: "agent", name: actor.name },
      "review_brief_submitted",
      `提交了待审简报 ${briefId}（v${newRev}）。`,
      now,
    );
    reconcileInboxNotificationTasks(store, [taskId], { now });
    return presentBriefDetail(store, store.reviewBriefs.getBrief(briefId)!, newRev);
  });

  const guidance = payload.approvalEffect === "continue_stage"
    ? "Review brief submitted (pending human decision to continue this stage). Stop this turn immediately and wait for the human decision; do not call deliver_stage while review is pending."
    : "Review brief submitted (pending human approval to advance/complete this stage). Stop this turn immediately and wait for the human decision; do not call deliver_stage while review is pending.";
  return { brief: redactBriefDetail(detail, readRedactor(store)), guidance };
}

export function parseInformationalDeliveryBrief(
  store: FolioStore,
  run: StageRunRow | null,
  raw: unknown,
  task: TaskRow,
  stage: TaskStageRow | null,
  knownSecrets: readonly string[],
): NormalizedBriefPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "bad_field", "review_brief.bad_section");
  }
  const webhookRun = run?.driver_type === "webhook" ? run : null;
  return normalizeBriefPayload(protectWebhookCapabilityWrite(store, webhookRun?.id, raw as Record<string, unknown>), {
    mode: "informational",
    defaultTitle: webhookRun ? redactWebhookRunWrite(store, webhookRun, task.title) : task.title,
    redact: webhookRun ? false : isSensitiveStage(stage),
    knownSecrets,
  });
}

export function recordInformationalDeliveryBriefInTx(
  store: FolioStore,
  ctx: { task: TaskRow; run: StageRunRow; stage: TaskStageRow; now: string },
  actor: { type: HumanAgentActorType; name: string },
  payload: NormalizedBriefPayload,
): ReviewBriefDetailDto {
  const existing = store.reviewBriefs.getReusableStageBrief(ctx.task.id, ctx.stage.id);
  const newRev = existing ? existing.latest_rev + 1 : 1;
  assertReviewBriefAttachmentsBelongToTask(store, ctx.task.id, payload.attachmentIds);
  const toResolve = resolveAddressedAnnotations(store, existing, newRev, payload.addressedAnnotationIds);
  const addressedShortIds = toResolve.map((item) => item.short_id);
  const briefId = existing ? existing.id : newId("brf");

  if (existing) {
    store.reviewBriefs.updateBrief(existing.id, {
      kind: payload.kind,
      latest_rev: newRev,
      status: existing.status === "approved" ? "approved" : "informational",
      active_run_id: ctx.run.id,
      approval_effect: null,
      updated_at: ctx.now,
    });
  } else {
    store.reviewBriefs.insertBrief({
      id: briefId,
      task_id: ctx.task.id,
      task_stage_id: ctx.stage.id,
      kind: payload.kind,
      latest_rev: 1,
      next_annotation_seq: 1,
      status: "informational",
      active_run_id: ctx.run.id,
      approval_effect: null,
      created_at: ctx.now,
      updated_at: ctx.now,
    });
  }

  store.reviewBriefs.insertRevision({
    brief_id: briefId,
    rev: newRev,
    task_id: ctx.task.id,
    stage_run_id: ctx.run.id,
    approval_effect: null,
    title: payload.title,
    bottom_line: payload.bottomLine,
    sections_json: JSON.stringify(payload.sections),
    decisions_json: "[]",
    attachment_ids_json: serializeReviewBriefAttachmentIds(payload.attachmentIds),
    change_summary: payload.changeSummary,
    addressed_annotation_ids_json: JSON.stringify(addressedShortIds),
    outcome: "informational",
    outcome_by: actor.name,
    outcome_at: ctx.now,
    outcome_note: "",
    outcome_comment_id: null,
    actor_type: actor.type,
    actor_name: actor.name,
    created_at: ctx.now,
  });

  for (const ann of toResolve) {
    store.reviewBriefs.updateAnnotationStatus(briefId, ann.id, {
      status: "addressed",
      addressed_in_rev: newRev,
      addressed_at: ctx.now,
      addressed_by: actor.name,
      updated_at: ctx.now,
    });
  }
  return presentBriefDetail(store, store.reviewBriefs.getBrief(briefId)!, newRev);
}

export function updateReviewBriefAnnotationStatus(
  store: FolioStore,
  taskId: string,
  briefId: string,
  annotationId: string,
  actor: BriefDecisionActor,
  body: Record<string, unknown>,
): { annotation: ReviewBriefAnnotationDto; brief: ReviewBriefDetailDto } {
  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "review_brief.annotation_update_forbidden");
  }
  if (typeof body.status !== "string" || !isReviewBriefAnnotationStatus(body.status)) {
    throw httpError(400, "bad_field", "review_brief.bad_annotation_status");
  }
  const nextStatus = body.status;
  const now = new Date().toISOString();
  const result = store.transaction(() => {
    const task = requireTask(store, taskId);
    assertTaskNotClosed(task);
    const brief = store.reviewBriefs.getBrief(briefId);
    if (!brief || brief.task_id !== taskId) throw httpError(404, "not_found", "review_brief.not_found");
    const existing = store.reviewBriefs.getAnnotation(briefId, annotationId);
    if (!existing) throw httpError(404, "not_found", "review_brief.annotation_not_found");
    const updated = store.reviewBriefs.updateAnnotationStatus(briefId, existing.id, {
      status: nextStatus,
      addressed_in_rev: nextStatus === "open" ? null : existing.addressed_in_rev,
      addressed_at: nextStatus === "open" ? null : now,
      addressed_by: nextStatus === "open" ? null : actor.name,
      updated_at: now,
    });
    if (!updated) throw httpError(404, "not_found", "review_brief.annotation_not_found");
    return {
      annotation: presentBriefAnnotation(updated),
      brief: presentBriefDetail(store, store.reviewBriefs.getBrief(briefId)!, existing.rev),
    };
  });
  const redactor = readRedactor(store);
  return { annotation: redactBriefAnnotation(result.annotation, redactor), brief: redactBriefDetail(result.brief, redactor) };
}

export async function acceptTaskByAdmin(
  ctx: ReviewBriefServiceContext,
  taskId: string,
  actor: BriefDecisionActor,
  body: Record<string, unknown>,
): Promise<TaskRow> {
  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "review_brief.admin_accept_run_forbidden");
  }
  const { store, engine } = ctx;
  const task = requireTask(store, taskId);
  const runId = task.current_run_id;
  if (runId && store.runs.getStageRun(runId)?.paseo_unreachable_at) {
    throw httpError(409, "paseo_unreachable", "paseo.unreachable");
  }
  assertTaskNotClosed(task);
  if (store.workflow.taskHasStages(task.id)) {
    const expectedRunId = requiredRunId(body.expectedRunId);
    await engine.acceptTask(
      task.id,
      actor.kind === "human"
        ? { kind: "human", name: actor.name }
        : {
            kind: "agent",
            name: actor.name,
            allowWorkflowAdmin: true,
            allowHumanStage: actor.canApproveHumanStages === true,
            allowTasksAccept: actor.permissionSet ? actor.permissionSet.has("tasks:accept") : true,
            tokenPermissions: actor.permissionSet,
          },
      expectedRunId,
      { requireDeliveredFinalStage: actor.kind === "agent" },
    );
    return store.tasks.getTask(task.id)!;
  }
  const now = new Date().toISOString();
  const actorType: HumanAgentActorType = actor.kind === "human" ? "human" : "agent";
  store.transaction(() => {
    const fresh = requireTask(store, task.id);
    assertTaskNotClosed(fresh);
    if (store.workflow.taskHasStages(fresh.id)) {
      throw httpError(409, "workflow_managed", "task.accept_via_stage");
    }
    if (!canAcceptUnstagedTask(fresh)) {
      throw httpError(409, "not_awaiting", "task.accept_awaiting_only");
    }
    assertStageDecisionGates(store, fresh.id);
    store.tasks.updateTask(task.id, {
      status: "done",
      completed_at: now,
      auto_reject_count: 0,
      auto_reject_source_stage_id: null,
      updated_at: now,
    });
    recordActivity(store, task.id, { kind: actorType, name: actor.name }, "accepted", `${actor.name} 验收通过。`, now);
    reconcileInboxNotificationTasks(store, [task.id], { includeDependents: true, now });
  });
  engine.settleAcceptedTask(task.id, task.project_id);
  return store.tasks.getTask(task.id)!;
}

export function rejectUnstagedTaskByAdmin(
  store: FolioStore,
  taskId: string,
  actor: BriefDecisionActor,
  body: Record<string, unknown>,
): TaskRow {
  if (actor.kind === "run") {
    throw httpError(403, "forbidden", "review_brief.admin_reject_unstaged_run_forbidden");
  }
  const note = text(body.note, "退回说明", 1, 4000);
  const now = new Date().toISOString();
  const actorType: HumanAgentActorType = actor.kind === "human" ? "human" : "agent";
  return store.transaction(() => {
    const task = requireTask(store, taskId);
    assertTaskNotClosed(task);
    if (task.status !== "awaiting_review") throw httpError(409, "not_awaiting", "task.send_back_awaiting_only");
    if (store.workflow.taskHasStages(task.id)) throw httpError(409, "workflow_managed", "task.send_back_stage");
    store.tasks.updateTask(task.id, { status: "in_progress", updated_at: now });
    store.tasks.resetAcceptanceChecks(task.id);
    recordActivity(store, task.id, { kind: actorType, name: actor.name }, "rejected", `退回：${note}`, now);
    reconcileInboxNotificationTasks(store, [task.id], { now });
    return store.tasks.getTask(taskId)!;
  });
}
