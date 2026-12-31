import type { StageKind, TaskPriority, TaskStatus, TimeoutEscalationMode, WorkflowState } from "../vocab.js";
import type { HumanPermissionContextDto } from "../permission-proxy.js";
import type { ReviewBriefSummaryDto } from "./review-brief.js";

type InboxBlockedDependentDto = {
  taskId: string;
  title: string;
  unlockStageName: string | null;
};

export type InboxRejectRiskDto = {
  count: number;
  softLimit: number;
  hardLimit: number;
  parked: boolean;
  level: "none" | "soft_limit" | "hard_limit";
};

export type InboxWaitingActorDto = {
  kind: "stage_agent" | "human_stage" | "dispatch_agent" | "reviewer" | "system";
  label: string | null;
};

export type InboxItemDto = {
  taskId: string;
  title: string;
  projectName: string;
  status: TaskStatus;
  priority: TaskPriority;
  reason: "permission" | "blocked" | "needs_check" | "awaiting_review" | "awaiting_delivery" | "workflow_failed" | "execution_error" | "runtime_interrupted" | "paseo_unreachable" | "upstream_closed" | "stage_wait_blocked" | "stage_timeout";
  timeout?: { runId: string; escalatedAt: string; mode: TimeoutEscalationMode };
  detail: string;
  /** Present only for an explicit supported language header on `/api/inbox`. */
  detailByLanguage?: { "zh-CN": string; en: string };
  updatedAt: string;
  stageKind: StageKind | null;
  stageName: string | null;
  currentStageId?: string | null;
  currentRunId?: string | null;
  briefSummary?: ReviewBriefSummaryDto | null;
  workflowState: WorkflowState;
  waitingSince: string;
  blockedDependentsCount: number;
  blockedDependents: InboxBlockedDependentDto[];
  rejectRisk: InboxRejectRiskDto;
  waitingActor: InboxWaitingActorDto;
  /** Human-only permission proxy context; absent on Agent/MCP projections. */
  permissionContext?: HumanPermissionContextDto | null;
};
