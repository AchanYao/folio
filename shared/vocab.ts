/**
 * Core status vocabularies.
 * Array order is copied into SQLite CHECK text by server/store/migrations/001-base-schema.ts.
 */
export const TASK_STATUSES = [
  "backlog",
  "in_progress",
  "blocked",
  "awaiting_review",
  "done",
  "closed",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_TYPE_BUILTIN_KEYS = ["feature", "bug", "improvement", "research", "chore"] as const;
export type TaskTypeBuiltinKey = (typeof TASK_TYPE_BUILTIN_KEYS)[number];

export const WORKFLOW_STATES = [
  "idle",
  "waiting_dependencies",
  "waiting_slot",
  "waiting_timer",
  "running",
  "waiting_human",
  "awaiting_delivery",
  "blocked",
  "completed",
  "closed",
  "failed",
] as const;
export type WorkflowState = (typeof WORKFLOW_STATES)[number];

export const SCHEDULING_POLICIES = ["continue_current", "earlier_first"] as const;
export type SchedulingPolicy = (typeof SCHEDULING_POLICIES)[number];

export const TIMEOUT_ESCALATION_MODES = ["inbox", "inbox_and_notify"] as const;
export type TimeoutEscalationMode = (typeof TIMEOUT_ESCALATION_MODES)[number];

export const STAGE_KINDS = ["agent", "human_only", "delay"] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

export const TASK_STAGE_STATUSES = ["pending", "active", "delivered", "rejected", "skipped"] as const;
export type TaskStageStatus = (typeof TASK_STAGE_STATUSES)[number];

export const STAGE_RUN_STATUSES = [
  "starting",
  "running",
  "waiting_human",
  "waiting_timer",
  "awaiting_delivery",
  "delivered",
  "rejected",
  "error",
  "canceled",
] as const;
export type StageRunStatus = (typeof STAGE_RUN_STATUSES)[number];

export const OPEN_STAGE_RUN_STATUSES = [
  "starting",
  "running",
  "waiting_human",
  "waiting_timer",
  "awaiting_delivery",
] as const;
export type OpenStageRunStatus = (typeof OPEN_STAGE_RUN_STATUSES)[number];

export const LINK_RELATIONS = ["relates_to", "blocks", "parent_of"] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];

export const ACTOR_TYPES = ["human", "agent", "system"] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const HUMAN_AGENT_ACTOR_TYPES = ["human", "agent"] as const;
export type HumanAgentActorType = (typeof HUMAN_AGENT_ACTOR_TYPES)[number];

export const EVIDENCE_KINDS = ["diff", "check", "review", "note"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_STATUSES = ["pass", "fail", "warn", "skipped", "info"] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const COVERAGE_STATUSES = ["met", "partial", "unmet", "na"] as const;
export type CoverageStatus = (typeof COVERAGE_STATUSES)[number];

export const ATTACHMENT_STORAGE_BACKENDS = ["local", "s3"] as const;
export type AttachmentStorageBackend = (typeof ATTACHMENT_STORAGE_BACKENDS)[number];

export const ADMIN_AUDIT_ENTRIES = ["human_rest", "admin_rest", "mcp"] as const;
export type AdminAuditEntry = (typeof ADMIN_AUDIT_ENTRIES)[number];

export const EXTERNAL_EVENT_STATUSES = ["processed", "deduplicated", "ignored", "error"] as const;
export type ExternalEventStatus = (typeof EXTERNAL_EVENT_STATUSES)[number];

export const MODEL_SWITCH_OUTCOMES = ["switched", "skipped", "failed"] as const;
export type ModelSwitchOutcome = (typeof MODEL_SWITCH_OUTCOMES)[number];

export const STAGE_WAIT_STATUSES = ["active", "satisfied", "canceled"] as const;
export type StageWaitStatus = (typeof STAGE_WAIT_STATUSES)[number];

export const SETUP_PROPOSAL_STATUSES = [
  "pending_confirmation",
  "applying",
  "partial_failed",
  "applied",
  "superseded",
] as const;
export type SetupProposalStatus = (typeof SETUP_PROPOSAL_STATUSES)[number];

export const COMMENT_KINDS = ["note", "decision", "review", "handoff", "question", "change_request"] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number];

export const COMMENT_STATUSES = ["open", "addressed", "superseded"] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export const COMMENT_SCOPES = ["task", "stage"] as const;
export type CommentScope = (typeof COMMENT_SCOPES)[number];

export const COMMENT_ITEM_KINDS = ["question", "change_request", "note"] as const;
export type CommentItemKind = (typeof COMMENT_ITEM_KINDS)[number];

export const COMMENT_ITEM_STATUSES = ["open", "addressed"] as const;
export type CommentItemStatus = (typeof COMMENT_ITEM_STATUSES)[number];

export const COMMENT_ENTITY_REF_KINDS = ["criterion", "stage_run", "artifact", "attachment"] as const;
export type CommentEntityRefKind = (typeof COMMENT_ENTITY_REF_KINDS)[number];

export const REVIEW_BRIEF_KINDS = ["decision", "plan", "review", "handoff", "retro"] as const;
export type ReviewBriefKind = (typeof REVIEW_BRIEF_KINDS)[number];

export const REVIEW_BRIEF_STATUSES = [
  "pending_review",
  "revision_requested",
  "approved",
  "informational",
  "superseded",
] as const;
export type ReviewBriefStatus = (typeof REVIEW_BRIEF_STATUSES)[number];

export const REVIEW_BRIEF_REVISION_OUTCOMES = [
  "approved",
  "revision_requested",
  "superseded",
  "informational",
] as const;
export type ReviewBriefRevisionOutcome = (typeof REVIEW_BRIEF_REVISION_OUTCOMES)[number];

export const REVIEW_BRIEF_APPROVAL_EFFECTS = ["complete_stage", "continue_stage"] as const;
export type ReviewBriefApprovalEffect = (typeof REVIEW_BRIEF_APPROVAL_EFFECTS)[number];

export const REVIEW_BRIEF_ANNOTATION_ANCHORS = ["section", "excerpt"] as const;
export type ReviewBriefAnnotationAnchor = (typeof REVIEW_BRIEF_ANNOTATION_ANCHORS)[number];

export const REVIEW_BRIEF_ANNOTATION_STATUSES = ["open", "addressed", "dismissed"] as const;
export type ReviewBriefAnnotationStatus = (typeof REVIEW_BRIEF_ANNOTATION_STATUSES)[number];

export const REVIEW_BRIEF_ANNOTATION_MODES = ["approve", "reject", "ask"] as const;
export type ReviewBriefAnnotationMode = (typeof REVIEW_BRIEF_ANNOTATION_MODES)[number];

export const REVIEW_BRIEF_ACTIONS = ["approve", "reject", "ask"] as const;
export type ReviewBriefAction = (typeof REVIEW_BRIEF_ACTIONS)[number];

function isListed<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

export function isTaskStatus(value: string): value is TaskStatus {
  return isListed(TASK_STATUSES, value);
}

export function isTaskPriority(value: string): value is TaskPriority {
  return isListed(TASK_PRIORITIES, value);
}

export function isTaskTypeBuiltinKey(value: string): value is TaskTypeBuiltinKey {
  return isListed(TASK_TYPE_BUILTIN_KEYS, value);
}

export function isWorkflowState(value: string): value is WorkflowState {
  return isListed(WORKFLOW_STATES, value);
}

export function isSchedulingPolicy(value: unknown): value is SchedulingPolicy {
  return typeof value === "string" && isListed(SCHEDULING_POLICIES, value);
}

export function isTimeoutEscalationMode(value: string): value is TimeoutEscalationMode {
  return isListed(TIMEOUT_ESCALATION_MODES, value);
}

export function isStageKind(value: string): value is StageKind {
  return isListed(STAGE_KINDS, value);
}

export function isLinkRelation(value: string): value is LinkRelation {
  return isListed(LINK_RELATIONS, value);
}

export function isOpenStageRunStatus(value: string): value is OpenStageRunStatus {
  return isListed(OPEN_STAGE_RUN_STATUSES, value);
}

export function isExternalEventStatus(value: string): value is ExternalEventStatus {
  return isListed(EXTERNAL_EVENT_STATUSES, value);
}

export function isModelSwitchOutcome(value: string): value is ModelSwitchOutcome {
  return isListed(MODEL_SWITCH_OUTCOMES, value);
}

export function isCommentKind(value: string): value is CommentKind {
  return isListed(COMMENT_KINDS, value);
}

export function isCommentStatus(value: string): value is CommentStatus {
  return isListed(COMMENT_STATUSES, value);
}

export function isCommentScope(value: string): value is CommentScope {
  return isListed(COMMENT_SCOPES, value);
}

export function isCommentItemKind(value: string): value is CommentItemKind {
  return isListed(COMMENT_ITEM_KINDS, value);
}

export function isCommentItemStatus(value: string): value is CommentItemStatus {
  return isListed(COMMENT_ITEM_STATUSES, value);
}

export function isCommentEntityRefKind(value: string): value is CommentEntityRefKind {
  return isListed(COMMENT_ENTITY_REF_KINDS, value);
}

export function isReviewBriefKind(value: string): value is ReviewBriefKind {
  return isListed(REVIEW_BRIEF_KINDS, value);
}

export function isReviewBriefStatus(value: string): value is ReviewBriefStatus {
  return isListed(REVIEW_BRIEF_STATUSES, value);
}

export function isReviewBriefApprovalEffect(value: string): value is ReviewBriefApprovalEffect {
  return isListed(REVIEW_BRIEF_APPROVAL_EFFECTS, value);
}

export function isReviewBriefAnnotationAnchor(value: string): value is ReviewBriefAnnotationAnchor {
  return isListed(REVIEW_BRIEF_ANNOTATION_ANCHORS, value);
}

export function isReviewBriefAnnotationStatus(value: string): value is ReviewBriefAnnotationStatus {
  return isListed(REVIEW_BRIEF_ANNOTATION_STATUSES, value);
}

export function isReviewBriefAction(value: string): value is ReviewBriefAction {
  return isListed(REVIEW_BRIEF_ACTIONS, value);
}
