import type { AcceptanceAction, ChildTaskProgressDto, TaskCostSummaryDto, TaskDto, TaskLinkDto, TaskParentRefDto } from "@shared/dto/task";
import type { AcceptanceChecklistItemDto, ActivityDto, ArtifactDto, AttachmentDto, CommentDto, EvidencePackDto } from "@shared/dto/collaboration";
import type { AssociationDto, CurrentWorkspaceDto, DispatchDto, HistoricalAgentDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { StageRunDto, StageStopReasonDto, TaskStageDto, StageWaitDto, SlotWaitDto } from "@shared/dto/workflow";
import type { ResourceResumeDto, StageResourceReadoutDto } from "@shared/resource-pools";
import type { SetupProposalDto } from "@shared/dto/setup";
import type { ReviewBriefDetailDto, ReviewBriefSummaryDto } from "@shared/dto/review-brief";
import type { HumanPermissionContextDto } from "@shared/permission-proxy";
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
  parents?: TaskParentRefDto[];
  childProgress?: ChildTaskProgressDto | null;
  currentWorkspace: CurrentWorkspaceDto | null;
  latestHistoricalAgent?: HistoricalAgentDto | null;
  costSummary: TaskCostSummaryDto | null;
  paseoPermissionPending?: boolean;
  permissionContext?: HumanPermissionContextDto | null;
  closePreview?: ClosePreview;
  closedUpstreams?: { taskId: string; title: string }[];
  stageWait?: StageWaitDto | null;
  stageStopReason: StageStopReasonDto | null;
  slotWait?: SlotWaitDto | null;
  stageResources?: Record<string, StageResourceReadoutDto>;
  resourceResume?: ResourceResumeDto | null;
  setupProposal?: SetupProposalDto | null;
  activeBrief?: ReviewBriefDetailDto | null;
  briefs?: ReviewBriefSummaryDto[];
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
  onInboxAction: (event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean; actedFingerprint?: string }) => void;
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
