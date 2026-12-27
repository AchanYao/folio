import type { HumanAgentActorType, LinkRelation, StageKind, TaskPriority, TaskStatus, TaskTypeBuiltinKey, WorkflowState } from "../vocab.js";
import type { AgentUsageDto, ModelCandidate } from "./connection.js";
import type { TaskStageDto } from "./workflow.js";

/** Higher rank is more important. Ties fall through to updatedAt, then id. */
export const TASK_PRIORITY_RANK: Record<TaskPriority, number> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
};

export function compareTaskPriority(
  a: { priority: TaskPriority; updatedAt: string; id: string },
  b: { priority: TaskPriority; updatedAt: string; id: string },
): number {
  const byRank = TASK_PRIORITY_RANK[b.priority] - TASK_PRIORITY_RANK[a.priority];
  if (byRank !== 0) return byRank;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type TaskCostSummaryDto = Pick<AgentUsageDto, "inputTokens" | "cachedInputTokens" | "outputTokens" | "totalCostUsd"> & {
  usageCoverage: { totalAgentRuns: number; reportedTokenRuns: number; reportedCostRuns: number };
  contextWindow: { usedTokens: number; maxTokens: number | null; ratio: number | null; runId: string; stageName: string; observedAt: string | null } | null;
  duration: { activeRunMs: number; wallClockMs: number | null };
  rejects: { totalRejects: number; currentAutoRejectCount: number; softLimit: number; hardLimit: number };
};

export type TaskTypeRefDto = {
  id: string;
  builtinKey: TaskTypeBuiltinKey | null;
  name: string;
  isCustomName: boolean;
  enabled: boolean;
};

export type TaskTypeDto = TaskTypeRefDto & {
  disabledAt: string | null;
  sortOrder: number;
  taskCount?: number;
  createdAt: string;
  updatedAt: string;
};

export type TaskDto = {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  taskTypeId: string | null;
  taskType: TaskTypeRefDto | null;
  ownerType: HumanAgentActorType;
  ownerName: string;
  ownerAgentKey: string | null;
  reviewerName: string;
  nextAction: string;
  acceptanceCriteria: string;
  createdAt: string;
  updatedAt: string;
  templateId: string | null;
  resourceTemplateId?: string | null;
  archiveAgentOnStageDeliver: boolean;
  archiveWorkspaceOnWorkflowComplete: boolean;
  reuseStageAgent: boolean;
  currentStageId: string | null;
  currentRunId: string | null;
  /** Current run is `starting` and its spawn was left unreconciled. Board and list use this instead of a plain running chip. */
  currentRunUnreconciled?: boolean;
  /** Human task list only. Absent on task detail and agent APIs. */
  currentAgent?: TaskCurrentAgentDto | null;
  workflowState: WorkflowState;
  completedAt: string | null;
  closedAt: string | null;
  closedBy: string | null;
  closeReason: string | null;
  externalRef: string | null;
  externalUrl: string;
  externalSourceId: string | null;
  maxRejects: number;
  rejectLimitPrompt: string;
  autoRejectCount: number;
  autoRejectSourceStageId: string | null;
  worktreeEnabled: boolean | null;
  worktreeBase: string | null;
  currentStageName?: string | null;
  currentStageKind?: StageKind | null;
  currentStagePosition?: number | null;
  stageCount?: number;
  linkCount?: number;
  waitingOn?: Array<{ taskId: string; title: string; unlockStageName: string | null }>;
};

export type TaskListSort = "updated" | "priority" | "finished";

export type TaskSummaryDto = Omit<TaskDto, "description" | "acceptanceCriteria" | "rejectLimitPrompt">;

export type TaskListResponseDto = {
  tasks: TaskDto[];
  total?: number;
  hasMore?: boolean;
  activeCount?: number;
  finishedTotal?: number;
  hasMoreFinished?: boolean;
};

export type TaskCurrentAgentState =
  | "running"
  | "awaiting_delivery"
  | "permission"
  | "disconnected"
  | "unknown";

export type TaskCurrentAgentDto = {
  state: TaskCurrentAgentState;
  hostName: string;
  label: string;
  connectionId: string;
  stageRunId: string;
  url: string | null;
};

export type CloseRemoteNotice = {
  hadActiveAgent: boolean;
  agentId: string | null;
  hostName: string | null;
  remoteStopped: false;
  /** Policy for an open task; whether the close requested an archive check for a closed task. Not a Paseo receipt. */
  workspaceArchiveOnClose: boolean;
};

export type BlockedDependent = {
  taskId: string;
  title: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  unlockStageName: string | null;
};

export type CloseTaskResult = {
  task: TaskDto;
  canceledRunIds: string[];
  remoteNotice: CloseRemoteNotice;
  blockedDependents: BlockedDependent[];
};

export type AcceptanceAction =
  | { kind: "accept_task"; stageId: string | null; expectedRunId: string | null }
  | { kind: "approve_final_stage"; stageId: string; expectedRunId: string };

export type DefaultTemplateStageSummaryDto = {
  id: string;
  position: number;
  name: string;
  kind: StageKind;
  isolateWorkspace: boolean;
  autoAdvance: boolean;
};

export type ProjectDto = {
  id: string;
  name: string;
  isDefault: boolean;
  summary: string;
  defaultTemplateId: string | null;
  defaultTemplateStages?: DefaultTemplateStageSummaryDto[];
  defaultConnectionId: string | null;
  defaultCwd: string;
  defaultModelCandidates: ModelCandidate[];
  defaultPromptTemplate: string;
  worktreeBase: string | null;
  worktreeEnabled: boolean;
  version: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  counts: Record<TaskStatus, number>;
};

type TaskLinkPeerDto = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  currentStageName: string | null;
  taskTypeId: string | null;
  taskType: TaskTypeRefDto | null;
};

export type TaskLinkDto = {
  id: string;
  sourceTaskId: string;
  targetTaskId: string;
  relation: LinkRelation;
  unlockStageId: string | null;
  unlockStageName: string | null;
  createdBy: string;
  createdAt: string;
  peer: TaskLinkPeerDto;
  satisfied?: boolean;
  sourceStages?: LinkStageDto[];
};

export type LinkStageDto = Pick<TaskStageDto, "id" | "name" | "position">;

export type TaskParentRefDto = {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  currentStageName: string | null;
};

export type ChildTaskProgressDto = {
  total: number;
  done: number;
  open: number;
  closed: number;
  byStatus: Record<TaskStatus, number>;
};
