import { ApiError } from "@/lib/api";
import type { InboxItemDto, LinkRelation, StageKind, StageRunStatus, TaskStageStatus, WorkflowState } from "@shared/types";

export const WORKFLOW_LABEL: Record<WorkflowState, string> = {
  idle: "未启动",
  waiting_dependencies: "等前置",
  waiting_slot: "等槽位",
  waiting_timer: "定时等待",
  running: "运行中",
  waiting_human: "待人工",
  awaiting_delivery: "待补交付",
  blocked: "受阻",
  completed: "已完成",
  failed: "失败",
};

export const STAGE_KIND_LABEL: Record<StageKind, string> = {
  agent: "Agent",
  human_only: "纯人工",
  delay: "定时等待",
};

export const STAGE_STATUS_LABEL: Record<TaskStageStatus, string> = {
  pending: "待开始",
  active: "进行中",
  delivered: "已交付",
  rejected: "被打回",
  skipped: "已跳过",
};

export const RUN_STATUS_LABEL: Record<StageRunStatus, string> = {
  starting: "启动中",
  running: "运行中",
  waiting_human: "待人工",
  waiting_timer: "定时等待",
  awaiting_delivery: "待补交付",
  delivered: "已交付",
  rejected: "被打回",
  error: "失败",
  canceled: "已取消",
};

export const PASEO_UNREACHABLE_BANNER = "与 Paseo 通信中断，运行保持，恢复后自动查证。期间不能通过、打回或重试。";
export const PASEO_UNREACHABLE_DETAIL = "Folio 尚未收到当前运行的远端状态。";
export const EXECUTION_ERROR_HELP = "可以在 Paseo 里继续，或在 Folio 里通过、打回、重试。";

export function inboxBadge(item: InboxItemDto): string {
  if (item.reason === "paseo_unreachable") return "通信中断";
  if (item.reason === "execution_error") return "待人工处理";
  if (item.reason === "awaiting_delivery") return "待补交付";
  if (item.reason === "permission") return "权限阻塞";
  if (item.reason === "workflow_failed") return "流程失败";
  if (item.reason === "awaiting_review" && item.stageKind === "human_only") return "待人工审核";
  if (item.reason === "awaiting_review") return "待验收";
  if (item.reason === "blocked") return "受阻";
  return "要确认";
}

export function linkLabel(relation: LinkRelation, outgoing: boolean): string {
  if (relation === "relates_to") return "相关";
  if (relation === "parent_of") return outgoing ? "父子" : "父子";
  return outgoing ? "阻塞" : "被阻塞";
}

export function explainError(err: unknown): string {
  if (err instanceof ApiError) return err.hint ? `${err.message} ${err.hint}` : err.message;
  return "操作失败";
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function workflowChip(task: {
  workflowState: WorkflowState;
  stageCount?: number;
  currentStageName?: string | null;
  currentStagePosition?: number | null;
}): string | null {
  if (!task.stageCount) return null;
  const state = WORKFLOW_LABEL[task.workflowState];
  if (task.currentStageName && task.currentStagePosition) {
    return `${task.currentStagePosition}/${task.stageCount} ${task.currentStageName} · ${state}`;
  }
  return `${task.stageCount} 阶段 · ${state}`;
}
