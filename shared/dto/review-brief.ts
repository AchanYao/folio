import type {
  HumanAgentActorType,
  ReviewBriefAction,
  ReviewBriefAnnotationAnchor,
  ReviewBriefAnnotationMode,
  ReviewBriefAnnotationStatus,
  ReviewBriefApprovalEffect,
  ReviewBriefKind,
  ReviewBriefRevisionOutcome,
  ReviewBriefStatus,
} from "../vocab.js";
import type { TaskDto } from "./task.js";

export const REVIEW_BRIEF_MAX_BYTES = 128 * 1024;
export const REVIEW_BRIEF_MAX_SECTIONS = 20;
export const REVIEW_BRIEF_MAX_DECISIONS = 10;
export const REVIEW_BRIEF_MAX_OPTIONS = 8;
export const REVIEW_BRIEF_MAX_PROS_CONS = 8;
export const REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP = 30;
export const REVIEW_BRIEF_MAX_OP_ANNOTATIONS_BYTES = 32 * 1024;
export const REVIEW_BRIEF_MAX_ATTACHMENTS = 20;

export type ReviewBriefAttachmentDto = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
};

export type ReviewBriefSectionDto = {
  id: string;
  heading: string;
  body: string;
  summary?: string;
  collapsedByDefault?: boolean;
};

export type ReviewBriefDecisionOptionDto = {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  pros: string[];
  cons: string[];
};

export type ReviewBriefDecisionDto = {
  id: string;
  prompt: string;
  context?: string;
  options: ReviewBriefDecisionOptionDto[];
};

export type ReviewBriefDecisionChoiceDto = {
  decisionId: string;
  optionId: string;
  note: string;
  chosenBy: string;
  actorType: HumanAgentActorType;
  updatedAt: string;
};

export type ReviewBriefAnnotationDto = {
  id: string;
  briefId: string;
  taskId: string;
  shortId: string;
  rev: number;
  anchorType: ReviewBriefAnnotationAnchor;
  sectionId: string | null;
  sectionHeading: string;
  quote: string;
  body: string;
  status: ReviewBriefAnnotationStatus;
  submittedMode: ReviewBriefAnnotationMode;
  submittedCommentId: string | null;
  addressedInRev: number | null;
  addressedAt: string | null;
  addressedBy: string | null;
  actorType: HumanAgentActorType;
  actorName: string;
  createdAt: string;
  updatedAt: string;
};

export type ReviewBriefRevisionSummaryDto = {
  rev: number;
  stageRunId: string | null;
  approvalEffect: ReviewBriefApprovalEffect | null;
  changeSummary: string;
  outcome: ReviewBriefRevisionOutcome | null;
  outcomeBy: string | null;
  outcomeAt: string | null;
  actorType: HumanAgentActorType;
  actorName: string;
  createdAt: string;
  attachmentCount?: number;
};

export type ReviewBriefRevisionDto = {
  briefId: string;
  rev: number;
  stageRunId: string | null;
  approvalEffect: ReviewBriefApprovalEffect | null;
  title: string;
  bottomLine: string;
  sections: ReviewBriefSectionDto[];
  decisions: ReviewBriefDecisionDto[];
  attachmentIds: string[];
  attachments: ReviewBriefAttachmentDto[];
  changeSummary: string;
  addressedAnnotationIds: string[];
  outcome: ReviewBriefRevisionOutcome | null;
  outcomeBy: string | null;
  outcomeAt: string | null;
  outcomeNote: string;
  outcomeCommentId: string | null;
  actorType: HumanAgentActorType;
  actorName: string;
  createdAt: string;
  choices: ReviewBriefDecisionChoiceDto[];
};

export type ReviewBriefSummaryDto = {
  id: string;
  taskId: string;
  taskStageId: string | null;
  stageName: string | null;
  stagePosition: number | null;
  kind: ReviewBriefKind;
  latestRev: number;
  status: ReviewBriefStatus;
  activeRunId: string | null;
  approvalEffect: ReviewBriefApprovalEffect | null;
  title: string;
  bottomLine: string;
  decisionCount: number;
  openAnnotationCount: number;
  totalAnnotationCount: number;
  attachmentCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type ReviewBriefDetailDto = ReviewBriefSummaryDto & {
  rev: number;
  revision: ReviewBriefRevisionDto;
  revisions: ReviewBriefRevisionSummaryDto[];
  annotations: ReviewBriefAnnotationDto[];
};

export type ReviewBriefDeliveryReceiptDto = {
  status: "dispatched" | "queued" | "skipped" | "failed";
  reason?: string;
  hostName?: string | null;
};

export type ReviewBriefDecideInputDto = {
  action: ReviewBriefAction;
  expectedStageId: string | null;
  expectedRunId: string | null;
  expectedRev: number;
  expectedStatus: ReviewBriefStatus;
  idempotencyKey?: string;
  choices?: Array<{ decisionId: string; optionId: string; note?: string }>;
  annotations?: Array<{
    anchorType: ReviewBriefAnnotationAnchor;
    sectionId?: string | null;
    quote?: string;
    body: string;
  }>;
  note?: string;
  targetStageId?: string | null;
  notifyCurrentRun?: boolean;
};

export type ReviewBriefDecideResponseDto = {
  brief: ReviewBriefDetailDto;
  task: TaskDto;
  commentId: string | null;
  createdAnnotations: ReviewBriefAnnotationDto[];
  continuation?: ReviewBriefDeliveryReceiptDto;
  notification?: ReviewBriefDeliveryReceiptDto;
};

export type StageContextApprovalAnnotationDto = {
  shortId: string;
  sectionHeading: string;
  quote: string;
  body: string;
  truncated?: boolean;
};

export type StageContextReviewBriefDto = {
  id: string;
  taskStageId: string | null;
  latestRev: number;
  kind: ReviewBriefKind;
  status: ReviewBriefStatus;
  approvalEffect: ReviewBriefApprovalEffect | null;
  bottomLine: string;
  decisionCount: number;
  openAnnotationCount: number;
  openAnnotationRefs: string[];
  approvalAnnotationCount: number;
  approvalAnnotationRefs: string[];
  approvalAnnotations?: StageContextApprovalAnnotationDto[];
  attachmentCount: number;
};
