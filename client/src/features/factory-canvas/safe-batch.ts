import type { InboxItemDto } from "@shared/dto/inbox";
import type { ReviewBriefDecideResponseDto, ReviewBriefDeliveryReceiptDto } from "@shared/dto/review-brief";
import type { ReviewBriefApprovalEffect } from "@shared/vocab";
import { ApiError, api } from "@/lib/api";
import { newIdempotencyKey } from "@/lib/format";
import { inboxItemFingerprint } from "@/lib/inbox-session";
import { errorText } from "@/lib/labels";
import type { DisplayText, MessageKey } from "@/lib/messages";
import type { DetailPayload } from "@/views/detail/types";
import type { FactoryCard } from "./swimlanes";

export type BatchBlockReason =
  | "free_agent"
  | "not_awaiting_review"
  | "permission"
  | "paseo_unreachable"
  | "upstream_closed"
  | "stage_wait_blocked"
  | "blocked"
  | "workflow_failed"
  | "execution_error"
  | "runtime_interrupted"
  | "needs_check"
  | "awaiting_delivery"
  | "stage_timeout"
  | "auto_reject_parked"
  | "brief_has_decisions"
  | "brief_has_open_annotations"
  | "brief_not_pending"
  | "unstaged_acceptance"
  | "non_human_stage"
  | "setup_proposal_open"
  | "already_settled"
  | "unreconciled_run"
  | "resource_resume_unknown"
  | "fetch_failed";

export const BATCH_BLOCK_REASON_MESSAGE: Record<BatchBlockReason, MessageKey> = {
  free_agent: "safeBatchBlockFreeAgent",
  not_awaiting_review: "safeBatchBlockNotAwaiting",
  permission: "safeBatchBlockPermission",
  paseo_unreachable: "safeBatchBlockPaseoUnreachable",
  upstream_closed: "safeBatchBlockUpstreamClosed",
  stage_wait_blocked: "safeBatchBlockStageWaitBlocked",
  blocked: "safeBatchBlockBlocked",
  workflow_failed: "safeBatchBlockWorkflowFailed",
  execution_error: "safeBatchBlockExecutionError",
  runtime_interrupted: "safeBatchBlockRuntimeInterrupted",
  needs_check: "safeBatchBlockNeedsCheck",
  awaiting_delivery: "safeBatchBlockAwaitingDelivery",
  stage_timeout: "safeBatchBlockStageTimeout",
  auto_reject_parked: "safeBatchBlockAutoRejectParked",
  brief_has_decisions: "safeBatchBlockBriefDecisions",
  brief_has_open_annotations: "safeBatchBlockBriefAnnotations",
  brief_not_pending: "safeBatchBlockBriefNotPending",
  unstaged_acceptance: "safeBatchBlockUnstaged",
  non_human_stage: "safeBatchBlockNonHumanStage",
  setup_proposal_open: "safeBatchBlockSetupProposal",
  already_settled: "safeBatchBlockAlreadySettled",
  unreconciled_run: "safeBatchBlockUnreconciled",
  resource_resume_unknown: "safeBatchBlockResourceResume",
  fetch_failed: "safeBatchBlockFetchFailed",
};

export type BatchCandidateResult =
  | {
      eligible: true;
      cardId: string;
      taskId: string;
      title: string;
      projectName: string;
      hintKind: "human_stage" | "brief";
      previewFingerprint: string;
      inboxItem: InboxItemDto;
    }
  | {
      eligible: false;
      cardId: string;
      taskId: string | null;
      title: string;
      projectName: string;
      reason: BatchBlockReason;
    };

export type BatchHumanStagePlan = {
  kind: "human_stage_approve";
  cardId: string;
  taskId: string;
  title: string;
  projectName: string;
  stageId: string;
  stageName: string;
  expectedRunId: string;
  isFinalStage: boolean;
  previewFingerprint: string;
};

export type BatchBriefApprovePlan = {
  kind: "brief_approve";
  cardId: string;
  taskId: string;
  title: string;
  projectName: string;
  briefId: string;
  briefTitle: string;
  bottomLine: string;
  stageName: string | null;
  expectedStageId: string | null;
  expectedRunId: string | null;
  expectedRev: number;
  expectedStatus: "pending_review";
  approvalEffect: ReviewBriefApprovalEffect | null;
  attachmentCount: number;
  isFinalStage: boolean;
  idempotencyKey: string;
  previewFingerprint: string;
};

export type BatchExecutionPlan = BatchHumanStagePlan | BatchBriefApprovePlan;

export type BatchDetailEval =
  | { eligible: true; plan: BatchExecutionPlan }
  | { eligible: false; reason: BatchBlockReason };

export type BatchItemReceipt = {
  plan: BatchExecutionPlan;
  status:
    | "succeeded"
    | "succeeded_delivery_warn"
    | "skipped_stale"
    | "conflict_409"
    | "unknown"
    | "failed"
    | "stopped";
  blockReason?: BatchBlockReason;
  errorCode?: string;
  errorDisplay?: DisplayText;
  deliveryWarning?: {
    source: "continuation" | "notification";
    status: "skipped" | "failed";
    reason: string;
    hostName?: string | null;
  };
};

// A4: Matches client/src/views/detail/detail-view.ts proposalBlocks logic without modifying shared/.
export function isSetupProposalBlocking(status: string | null | undefined): boolean {
  return status === "pending_confirmation" || status === "partial_failed" || status === "applying";
}

// Phase 1 fast screen on card/inbox item before opening preview dialog.
export function classifyBatchCandidate(card: FactoryCard): BatchCandidateResult {
  if (card.kind === "free_agent") {
    return {
      eligible: false,
      cardId: card.id,
      taskId: null,
      title: card.title,
      projectName: card.projectName ?? card.hostName,
      reason: "free_agent",
    };
  }
  const item = card.inboxItem;
  if (!item) {
    return {
      eligible: false,
      cardId: card.id,
      taskId: card.taskId,
      title: card.title,
      projectName: card.projectName,
      reason: "not_awaiting_review",
    };
  }
  if (item.reason !== "awaiting_review") {
    return {
      eligible: false,
      cardId: card.id,
      taskId: card.taskId,
      title: card.title,
      projectName: card.projectName,
      reason: item.reason,
    };
  }
  if (item.rejectRisk?.parked) {
    return {
      eligible: false,
      cardId: card.id,
      taskId: card.taskId,
      title: card.title,
      projectName: card.projectName,
      reason: "auto_reject_parked",
    };
  }
  if (item.briefSummary != null) {
    if (item.briefSummary.decisionCount > 0) {
      return {
        eligible: false,
        cardId: card.id,
        taskId: card.taskId,
        title: card.title,
        projectName: card.projectName,
        reason: "brief_has_decisions",
      };
    }
    if (item.briefSummary.openAnnotationCount > 0) {
      return {
        eligible: false,
        cardId: card.id,
        taskId: card.taskId,
        title: card.title,
        projectName: card.projectName,
        reason: "brief_has_open_annotations",
      };
    }
    return {
      eligible: true,
      cardId: card.id,
      taskId: card.taskId,
      title: card.title,
      projectName: card.projectName,
      hintKind: "brief",
      previewFingerprint: inboxItemFingerprint(item),
      inboxItem: item,
    };
  }
  if (item.stageKind === "human_only") {
    return {
      eligible: true,
      cardId: card.id,
      taskId: card.taskId,
      title: card.title,
      projectName: card.projectName,
      hintKind: "human_stage",
      previewFingerprint: inboxItemFingerprint(item),
      inboxItem: item,
    };
  }
  return {
    eligible: false,
    cardId: card.id,
    taskId: card.taskId,
    title: card.title,
    projectName: card.projectName,
    reason: item.stageKind === null ? "unstaged_acceptance" : "non_human_stage",
  };
}

// Phase 2 & Phase 3 authoritative detail verification (INV-2 + A1 + A4 + A5).
export function evaluateBatchDetail(
  detail: DetailPayload,
  meta: { cardId: string; previewFingerprint: string; preserveIdempotencyKey?: string },
): BatchDetailEval {
  const { task, stages, runs } = detail;
  if (task.status === "done" || task.status === "closed" || task.workflowState === "completed" || task.workflowState === "closed") {
    return { eligible: false, reason: "already_settled" };
  }
  // A1: Authoritative permission signal — never rely on paseoPermissionPending (timeout-only).
  if (detail.permissionContext != null || detail.stageStopReason?.kind === "permission" || task.workflowState === "blocked") {
    return { eligible: false, reason: "permission" };
  }
  // A4: Setup proposal blocking states.
  if (isSetupProposalBlocking(detail.setupProposal?.status)) {
    return { eligible: false, reason: "setup_proposal_open" };
  }
  const currentStage = stages.find((stage) => stage.id === task.currentStageId) ?? null;
  const currentRun = runs.find((run) => run.id === task.currentRunId) ?? null;
  if (currentRun?.paseoUnreachableAt) {
    return { eligible: false, reason: "paseo_unreachable" };
  }
  if (currentRun?.autoRejectParked) {
    return { eligible: false, reason: "auto_reject_parked" };
  }
  if (currentRun?.unreconciled) {
    return { eligible: false, reason: "unreconciled_run" };
  }
  if (detail.resourceResume?.phase === "unknown") {
    return { eligible: false, reason: "resource_resume_unknown" };
  }
  if (detail.stageWait?.blocked) {
    return { eligible: false, reason: "stage_wait_blocked" };
  }
  if ((detail.closedUpstreams?.length ?? 0) > 0) {
    return { eligible: false, reason: "upstream_closed" };
  }

  const lastStage = stages.at(-1) ?? null;
  const isFinalStage = Boolean(
    detail.acceptanceAction?.kind === "approve_final_stage"
    || (currentStage && lastStage && currentStage.id === lastStage.id),
  );

  // Branch B: Pure confirmation brief (decisions.length === 0, openAnnotationCount === 0).
  const activeBrief = detail.activeBrief ?? null;
  if (activeBrief != null) {
    if (activeBrief.status !== "pending_review") {
      return { eligible: false, reason: "brief_not_pending" };
    }
    if (activeBrief.decisionCount > 0 || activeBrief.revision.decisions.length > 0) {
      return { eligible: false, reason: "brief_has_decisions" };
    }
    if (activeBrief.openAnnotationCount > 0) {
      return { eligible: false, reason: "brief_has_open_annotations" };
    }
    const briefStage = activeBrief.taskStageId
      ? stages.find((stage) => stage.id === activeBrief.taskStageId) ?? currentStage
      : currentStage;
    return {
      eligible: true,
      plan: {
        kind: "brief_approve",
        cardId: meta.cardId,
        taskId: task.id,
        title: task.title,
        projectName: task.projectName,
        briefId: activeBrief.id,
        briefTitle: activeBrief.title || activeBrief.revision.title,
        bottomLine: activeBrief.bottomLine || activeBrief.revision.bottomLine || "",
        stageName: activeBrief.stageName ?? briefStage?.name ?? null,
        expectedStageId: activeBrief.taskStageId ?? task.currentStageId ?? null,
        expectedRunId: activeBrief.activeRunId ?? task.currentRunId ?? null,
        expectedRev: activeBrief.latestRev,
        expectedStatus: "pending_review",
        approvalEffect: activeBrief.approvalEffect ?? activeBrief.revision.approvalEffect ?? null,
        attachmentCount: activeBrief.attachmentCount ?? activeBrief.revision.attachments.length,
        isFinalStage: Boolean(
          (activeBrief.approvalEffect ?? activeBrief.revision.approvalEffect) === "complete_stage"
          && briefStage && lastStage && briefStage.id === lastStage.id,
        ),
        idempotencyKey: meta.preserveIdempotencyKey ?? newIdempotencyKey(),
        previewFingerprint: meta.previewFingerprint,
      },
    };
  }

  // Branch A: Pure human_only stage (never unstaged accept_task, never non-human stage).
  if (stages.length === 0 || detail.acceptanceAction?.kind === "accept_task") {
    return { eligible: false, reason: "unstaged_acceptance" };
  }
  if (!currentStage || currentStage.kind !== "human_only") {
    return { eligible: false, reason: "non_human_stage" };
  }
  if (
    currentStage.status === "delivered"
    || task.workflowState !== "waiting_human"
    || !currentRun
    || currentRun.status !== "waiting_human"
    || currentRun.taskStageId !== currentStage.id
  ) {
    return { eligible: false, reason: "not_awaiting_review" };
  }

  return {
    eligible: true,
    plan: {
      kind: "human_stage_approve",
      cardId: meta.cardId,
      taskId: task.id,
      title: task.title,
      projectName: task.projectName,
      stageId: currentStage.id,
      stageName: currentStage.name,
      expectedRunId: currentRun.id,
      isFinalStage,
      previewFingerprint: meta.previewFingerprint,
    },
  };
}

export function planLocksMatch(planned: BatchExecutionPlan, fresh: BatchExecutionPlan): boolean {
  if (planned.kind !== fresh.kind || planned.taskId !== fresh.taskId) return false;
  if (planned.kind === "human_stage_approve" && fresh.kind === "human_stage_approve") {
    return planned.stageId === fresh.stageId && planned.expectedRunId === fresh.expectedRunId;
  }
  if (planned.kind === "brief_approve" && fresh.kind === "brief_approve") {
    return planned.briefId === fresh.briefId
      && planned.expectedStageId === fresh.expectedStageId
      && planned.expectedRunId === fresh.expectedRunId
      && planned.expectedRev === fresh.expectedRev
      && planned.expectedStatus === fresh.expectedStatus
      && planned.approvalEffect === fresh.approvalEffect;
  }
  return false;
}

export type HydratedBatchPreview = {
  plans: BatchExecutionPlan[];
  blocked: Array<{
    cardId: string;
    taskId: string | null;
    title: string;
    projectName: string;
    reason: BatchBlockReason;
  }>;
};

export async function hydrateBatchPreview(
  cards: readonly FactoryCard[],
  options: {
    signal?: AbortSignal;
    concurrency?: number;
    fetchDetail?: (taskId: string, signal?: AbortSignal) => Promise<DetailPayload>;
    onExpired?: () => void;
  } = {},
): Promise<HydratedBatchPreview> {
  const fetchDetail = options.fetchDetail
    ?? ((taskId: string, signal?: AbortSignal) => api.request<DetailPayload>(`/api/tasks/${encodeURIComponent(taskId)}`, { signal }));
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 3));

  const candidates: Array<Extract<BatchCandidateResult, { eligible: true }>> = [];
  const blocked: HydratedBatchPreview["blocked"] = [];

  for (const card of cards) {
    const classified = classifyBatchCandidate(card);
    if (classified.eligible) candidates.push(classified);
    else blocked.push(classified);
  }

  const plans: BatchExecutionPlan[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < candidates.length) {
      if (options.signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const candidate = candidates[index]!;
      try {
        const detail = await fetchDetail(candidate.taskId, options.signal);
        if (options.signal?.aborted) return;
        const verdict = evaluateBatchDetail(detail, {
          cardId: candidate.cardId,
          previewFingerprint: candidate.previewFingerprint,
        });
        if (verdict.eligible) {
          plans.push(verdict.plan);
        } else {
          blocked.push({
            cardId: candidate.cardId,
            taskId: candidate.taskId,
            title: candidate.title,
            projectName: candidate.projectName,
            reason: verdict.reason,
          });
        }
      } catch (err) {
        if (options.signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          options.onExpired?.();
          return;
        }
        blocked.push({
          cardId: candidate.cardId,
          taskId: candidate.taskId,
          title: candidate.title,
          projectName: candidate.projectName,
          reason: "fetch_failed",
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker());
  await Promise.all(workers);

  // Preserve original card order for deterministic UI presentation.
  const order = new Map(cards.map((card, idx) => [card.id, idx]));
  plans.sort((a, b) => (order.get(a.cardId) ?? 0) - (order.get(b.cardId) ?? 0));
  blocked.sort((a, b) => (order.get(a.cardId) ?? 0) - (order.get(b.cardId) ?? 0));

  return { plans, blocked };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findDeliveryWarning(res: ReviewBriefDecideResponseDto): BatchItemReceipt["deliveryWarning"] | undefined {
  const check = (
    source: "continuation" | "notification",
    receipt: ReviewBriefDeliveryReceiptDto | undefined,
  ): BatchItemReceipt["deliveryWarning"] | undefined => {
    if (!receipt) return undefined;
    if (receipt.status === "skipped" || receipt.status === "failed") {
      return {
        source,
        status: receipt.status,
        reason: receipt.reason || receipt.status,
        hostName: receipt.hostName,
      };
    }
    return undefined;
  };
  return check("continuation", res.continuation) ?? check("notification", res.notification);
}

export async function executeBatchItem(
  plan: BatchExecutionPlan,
  deps: {
    getLiveInboxItem?: (taskId: string) => InboxItemDto | undefined;
    fetchDetail?: (taskId: string) => Promise<DetailPayload>;
    approveStage?: (taskId: string, stageId: string, body: { summary: string; expectedRunId: string }) => Promise<unknown>;
    decideBrief?: (taskId: string, briefId: string, body: Record<string, unknown>) => Promise<unknown>;
    onExpired?: () => void;
    skipPrecheck?: boolean;
  } = {},
): Promise<{ receipt: BatchItemReceipt; expired?: boolean }> {
  const fetchDetail = deps.fetchDetail
    ?? ((taskId: string) => api.request<DetailPayload>(`/api/tasks/${encodeURIComponent(taskId)}`));
  const approveStage = deps.approveStage
    ?? ((taskId: string, stageId: string, body: { summary: string; expectedRunId: string }) =>
      api.request<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/stages/${encodeURIComponent(stageId)}/approve`, {
        method: "POST",
        body: JSON.stringify(body),
      }));
  const decideBrief = deps.decideBrief
    ?? ((taskId: string, briefId: string, body: Record<string, unknown>) =>
      api.request<unknown>(`/api/tasks/${encodeURIComponent(taskId)}/briefs/${encodeURIComponent(briefId)}/decide`, {
        method: "POST",
        body: JSON.stringify(body),
      }));

  if (!deps.skipPrecheck) {
    // Defense 1: Live inbox fingerprint check.
    if (deps.getLiveInboxItem) {
      const liveItem = deps.getLiveInboxItem(plan.taskId);
      if (!liveItem || inboxItemFingerprint(liveItem) !== plan.previewFingerprint) {
        return { receipt: { plan, status: "skipped_stale" } };
      }
    }

    // Defense 2 (A1): Mandatory fresh GET /api/tasks/:id for EVERY plan (complete_stage, continue_stage, human_stage_approve).
    try {
      const fresh = await fetchDetail(plan.taskId);
      const reeval = evaluateBatchDetail(fresh, {
        cardId: plan.cardId,
        previewFingerprint: plan.previewFingerprint,
        preserveIdempotencyKey: plan.kind === "brief_approve" ? plan.idempotencyKey : undefined,
      });
      if (!reeval.eligible) {
        return { receipt: { plan, status: "skipped_stale", blockReason: reeval.reason } };
      }
      if (!planLocksMatch(plan, reeval.plan)) {
        return { receipt: { plan, status: "skipped_stale" } };
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        deps.onExpired?.();
        return { receipt: { plan, status: "stopped" }, expired: true };
      }
      return { receipt: { plan, status: "skipped_stale", blockReason: "fetch_failed" } };
    }
  }

  // Phase 3: Optimistic-lock human endpoint execution (never bypasses approval gates).
  try {
    if (plan.kind === "human_stage_approve") {
      const raw = await approveStage(plan.taskId, plan.stageId, {
        summary: "",
        expectedRunId: plan.expectedRunId,
      });
      // A3: 2xx with unparseable/empty payload must be treated as unknown, never silently succeeded.
      if (!isObjectRecord(raw) || Object.keys(raw).length === 0) {
        return { receipt: { plan, status: "unknown" } };
      }
      return { receipt: { plan, status: "succeeded" } };
    }

    const raw = await decideBrief(plan.taskId, plan.briefId, {
      action: "approve",
      expectedStageId: plan.expectedStageId,
      expectedRunId: plan.expectedRunId,
      expectedRev: plan.expectedRev,
      expectedStatus: plan.expectedStatus,
      idempotencyKey: plan.idempotencyKey,
    });
    // A3: 2xx with unparseable/empty body -> unknown.
    if (!isObjectRecord(raw) || !isObjectRecord(raw.brief) || !isObjectRecord(raw.task)) {
      return { receipt: { plan, status: "unknown" } };
    }
    // A2: Inspect continuation / notification receipts for skipped or failed delivery.
    const deliveryWarning = findDeliveryWarning(raw as unknown as ReviewBriefDecideResponseDto);
    if (deliveryWarning) {
      return { receipt: { plan, status: "succeeded_delivery_warn", deliveryWarning } };
    }
    return { receipt: { plan, status: "succeeded" } };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 401) {
        deps.onExpired?.();
        return { receipt: { plan, status: "stopped" }, expired: true };
      }
      if (err.status === 409) {
        return {
          receipt: {
            plan,
            status: "conflict_409",
            errorCode: err.code,
            errorDisplay: err.displayText,
          },
        };
      }
      // A3: 5xx or status 0 -> outcome unknown, never failed, never auto-retried.
      if (err.status >= 500 || err.status === 0) {
        return {
          receipt: {
            plan,
            status: "unknown",
            errorCode: err.code,
            errorDisplay: err.displayText,
          },
        };
      }
      return {
        receipt: {
          plan,
          status: "failed",
          errorCode: err.code,
          errorDisplay: err.displayText,
        },
      };
    }
    // A3: Non-ApiError (network failure, TypeError, abort after send) -> unknown.
    return {
      receipt: {
        plan,
        status: "unknown",
        errorDisplay: errorText(err),
      },
    };
  }
}

export async function executeBatchPlans(
  plans: readonly BatchExecutionPlan[],
  deps: {
    isStopRequested?: () => boolean;
    getLiveInboxItem?: (taskId: string) => InboxItemDto | undefined;
    fetchDetail?: (taskId: string) => Promise<DetailPayload>;
    approveStage?: (taskId: string, stageId: string, body: { summary: string; expectedRunId: string }) => Promise<unknown>;
    decideBrief?: (taskId: string, briefId: string, body: Record<string, unknown>) => Promise<unknown>;
    onExpired?: () => void;
    onProgress?: (completed: number, total: number, receipt: BatchItemReceipt) => void;
  } = {},
): Promise<BatchItemReceipt[]> {
  const receipts: BatchItemReceipt[] = [];
  let aborted = false;

  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i]!;
    if (aborted || deps.isStopRequested?.()) {
      const stoppedReceipt: BatchItemReceipt = { plan, status: "stopped" };
      receipts.push(stoppedReceipt);
      deps.onProgress?.(i + 1, plans.length, stoppedReceipt);
      continue;
    }
    const result = await executeBatchItem(plan, deps);
    receipts.push(result.receipt);
    deps.onProgress?.(i + 1, plans.length, result.receipt);
    if (result.expired) {
      aborted = true;
    }
  }

  return receipts;
}
