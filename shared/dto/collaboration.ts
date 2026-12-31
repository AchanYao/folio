import type {
  ActorType, AttachmentStorageBackend, CommentEntityRefKind, CommentItemKind, CommentItemStatus, CommentKind, CommentScope, CommentStatus,
  CoverageStatus, EvidenceKind, EvidenceStatus, HumanAgentActorType,
} from "../vocab.js";
import type { ChatDelivery } from "./stage-chat.js";

export type EvidenceCriteriaRefDto = {
  /** Key and index at submission time, preserved even when the criteria change. */
  itemKey: string;
  index: number;
  currentItemKey: string | null;
  status: CoverageStatus;
  note: string;
};

export type AcceptanceChecklistItemDto = {
  itemKey: string;
  index: number;
  text: string;
  checked: boolean;
  checkedBy: string | null;
  checkedAt: string | null;
  latestEvidenceStatus: EvidenceCriteriaRefDto["status"] | null;
};

export type TaskEvidenceDto = {
  id: string;
  taskId: string;
  taskStageId: string | null;
  stageName: string | null;
  stageRunId: string | null;
  runAttempt: number | null;
  kind: EvidenceKind;
  title: string;
  status: EvidenceStatus;
  summary: string;
  command: string | null;
  commitSha: string | null;
  filesChanged: string[];
  criteriaRefs: EvidenceCriteriaRefDto[];
  artifactIds: string[];
  attachmentIds: string[];
  actorType: ActorType;
  actorName: string;
  createdAt: string;
  currentCycle: boolean;
};

export type EvidencePackDto = {
  currentCycleSince: string | null;
  evidences: TaskEvidenceDto[];
  missingCategories: Exclude<TaskEvidenceDto["kind"], "note">[];
  hasFailedCheck: boolean;
  counts: { currentEvidences: number; historicalEvidences: number; deliveries: number; artifacts: number; attachments: number };
};

export type ArtifactDto = {
  id: string;
  taskId: string;
  label: string;
  href: string;
  createdBy: string;
  createdAt: string;
};

export type ActivityDto = {
  id: string;
  taskId: string;
  actorType: ActorType;
  actorName: string;
  kind: string;
  body: string;
  createdAt: string;
};

export type CommentNotificationResult =
  | { status: "sent" }
  | { status: "unknown"; reason: "unconfirmed" }
  | { status: "failed"; reason: "rejected" }
  | { status: "skipped"; reason: "no_agent" | "endpoint_changed" | "archiving" | "offline" | "resume_pending" | "inspection_failed"
      | "agent_missing" | "archived" | "permissions" | "agent_closed" | "agent_unknown" | "agent_mismatch"
      | "task_closed" | "target_changed" | "driver_unsupported" };

type CommentNotificationTarget = { stageId: string; stageName: string; stagePosition: number };

export type CommentNotification = CommentNotificationTarget
  & { delivery?: ChatDelivery }
  & (CommentNotificationResult | { status: "pending"; phase: "checking" | "sending" });

/** Half-open UTF-16 range in the stored Markdown, not in the rendered text. */
export type CommentMention = { stageId: string; label: string; start: number; end: number };

export type CommentItemDto = {
  id: string;
  text: string;
  kind: CommentItemKind;
  status: CommentItemStatus;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolvedByCommentId: string | null;
};

export type CommentImageAnnotationDto = {
  id: string;
  attachmentId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  note: string;
};

export type CommentEntityRefDto = {
  kind: CommentEntityRefKind;
  id: string;
  label: string;
};

export type CommentDto = {
  id: string;
  taskId: string;
  seq: number;
  ref: string;
  stageRunId: string | null;
  actorType: ActorType;
  actorName: string;
  body: string;
  createdAt: string;
  kind: CommentKind;
  status: CommentStatus | null;
  scope: CommentScope;
  scopeStageId: string | null;
  summary: string;
  items: CommentItemDto[];
  parentCommentId: string | null;
  targetItemId: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolvedByCommentId: string | null;
  supersededByCommentId: string | null;
  notifications?: CommentNotification[];
  mentions?: CommentMention[];
  attachmentIds?: string[];
  artifactIds?: string[];
  imageAnnotations?: CommentImageAnnotationDto[];
  refs?: CommentEntityRefDto[];
};

export type AttachmentDto = {
  id: string;
  taskId: string;
  stageRunId: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageBackend: AttachmentStorageBackend;
  uploadedByType: HumanAgentActorType;
  uploadedByName: string;
  createdAt: string;
};
