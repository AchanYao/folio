import { truncateText } from "@shared/comment-semantics.js";
import type { StageContextApprovalAnnotationDto, StageContextReviewBriefDto } from "@shared/dto/review-brief.js";
import type { ReadRedactor } from "../read-redact.js";
import type { FolioStore } from "../store/index.js";
import type { ReviewBriefAnnotationRow } from "../store/review-briefs.js";
import { parseReviewBriefAttachmentIdsJson } from "./review-brief-attachments.js";

const STAGE_CONTEXT_MAX_REFS = 15;
const APPROVAL_PREVIEW_MAX_HEADING = 120;
const APPROVAL_PREVIEW_MAX_QUOTE = 200;
const APPROVAL_PREVIEW_MAX_BODY = 300;

function boundedPreviewField(raw: string, max: number, redactor: ReadRedactor): { text: string; truncated: boolean } {
  const redacted = redactor.text(raw);
  if (redacted.length <= max) return { text: redacted, truncated: false };
  return { text: truncateText(redacted, max), truncated: true };
}

function presentApprovalAnnotationPreview(
  row: ReviewBriefAnnotationRow,
  redactor: ReadRedactor,
): StageContextApprovalAnnotationDto {
  const heading = boundedPreviewField(row.section_heading, APPROVAL_PREVIEW_MAX_HEADING, redactor);
  const quote = boundedPreviewField(row.quote, APPROVAL_PREVIEW_MAX_QUOTE, redactor);
  const body = boundedPreviewField(row.body, APPROVAL_PREVIEW_MAX_BODY, redactor);
  const truncated = heading.truncated || quote.truncated || body.truncated;
  return {
    shortId: row.short_id,
    sectionHeading: heading.text,
    quote: quote.text,
    body: body.text,
    ...(truncated ? { truncated: true } : {}),
  };
}

function parseDecisionCount(raw: string): number {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export function buildStageContextReviewBrief(
  store: FolioStore,
  taskId: string,
  stageId: string | null,
  redactor: ReadRedactor,
): StageContextReviewBriefDto | null {
  const brief = (stageId ? store.reviewBriefs.getReusableStageBrief(taskId, stageId) : null)
    ?? store.reviewBriefs.getBlockingBriefForTask(taskId)
    ?? store.reviewBriefs.getLatestApprovedBriefWithOpenApprovalAnnotations(taskId, stageId)
    ?? null;
  if (!brief) return null;
  const latest = store.reviewBriefs.getRevision(brief.id, brief.latest_rev);
  if (!latest) return null;
  const allOpen = store.reviewBriefs.listAnnotations(brief.id, "open");
  const blockingOpen = allOpen.filter((item) => item.submitted_mode !== "approve");
  const approvalOpen = allOpen.filter((item) => item.submitted_mode === "approve");
  return {
    id: brief.id,
    taskStageId: brief.task_stage_id,
    latestRev: brief.latest_rev,
    kind: brief.kind,
    status: brief.status,
    approvalEffect: brief.approval_effect,
    bottomLine: truncateText(redactor.text(latest.bottom_line), 200),
    decisionCount: parseDecisionCount(latest.decisions_json),
    openAnnotationCount: blockingOpen.length,
    openAnnotationRefs: blockingOpen.slice(0, STAGE_CONTEXT_MAX_REFS).map((item) => item.short_id),
    approvalAnnotationCount: approvalOpen.length,
    approvalAnnotationRefs: approvalOpen.slice(0, STAGE_CONTEXT_MAX_REFS).map((item) => item.short_id),
    ...(approvalOpen.length > 0
      ? {
          approvalAnnotations: approvalOpen
            .slice(0, STAGE_CONTEXT_MAX_REFS)
            .map((item) => presentApprovalAnnotationPreview(item, redactor)),
        }
      : {}),
    attachmentCount: parseReviewBriefAttachmentIdsJson(latest.attachment_ids_json).length,
  };
}
