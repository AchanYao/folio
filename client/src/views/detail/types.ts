import type { AcceptanceAction, AcceptanceChecklistItemDto, ActivityDto, ArtifactDto, AssociationDto, AttachmentDto, CommentDto, CurrentWorkspaceDto, DispatchDto, EvidencePackDto, InboxItemDto, StageRunDto, StageStopReasonDto, TaskCostSummaryDto, TaskDto, TaskLinkDto, TaskStageDto } from "@shared/types";
import type { SetupProposalDto } from "@shared/types";
import type { StageWaitDto } from "@shared/types";
import type { SlotWaitDto } from "@shared/types";
import type { ClosePreview } from "./close-task";

export type DetailPayload = {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  acceptanceChecklist?: AcceptanceChecklistItemDto[];
  acceptanceChecklistRevision?: number;
  evidencePack?: EvidencePackDto;
  artifacts: ArtifactDto[];
  activity: ActivityDto[];
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  stages: TaskStageDto[];
  archivedStages?: TaskStageDto[];
  runs: StageRunDto[];
  comments: CommentDto[];
  commentStageIds?: string[];
  attachments: AttachmentDto[];
  links: TaskLinkDto[];
  currentWorkspace: CurrentWorkspaceDto | null;
  costSummary: TaskCostSummaryDto | null;
  paseoPermissionPending?: boolean;
  closePreview?: ClosePreview;
  closedUpstreams?: { taskId: string; title: string }[];
  stageWait?: StageWaitDto | null;
  stageStopReason: StageStopReasonDto | null;
  slotWait?: SlotWaitDto | null;
  setupProposal?: SetupProposalDto | null;
};

export type Tab = "activity" | "files" | "links" | "props";
export type TaskDetailSnapshot = DetailPayload;

export type InboxDetailBridge = {
  wide: boolean;
  item: InboxItemDto | null;
  handled: boolean;
  departed: boolean;
  index: number | null;
  total: number;
  canPrevious: boolean;
  canNext: boolean;
  decisionsLocked: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onExpand: () => void;
  onInboxAction: (event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean }) => void;
  readCache: (taskId: string) => TaskDetailSnapshot | null;
  writeCache: (taskId: string, payload: TaskDetailSnapshot) => void;
  onFresh: (taskId: string) => void;
  onFreshFailed?: (taskId: string) => void;
  onBindLeaveGuard: (guard: (action: () => void) => void) => void;
  resetScroll: () => void;
};

export type RejectDraft = {
  taskId: string;
  stageId: string;
  expectedRunId: string | null;
  expectedUnreconciled: boolean;
  reason: string;
};
