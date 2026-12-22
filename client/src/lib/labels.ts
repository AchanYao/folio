import type { DispatchState } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { LinkRelation, StageKind, StageRunStatus, TaskPriority, TaskStageStatus, TaskStatus, WorkflowState } from "@shared/vocab";
import type { TaskTypeRefDto } from "@shared/dto/task";
import { displayTaskTypeName } from "@shared/task-types";
import { ApiError } from "@/lib/api";
import { message, translate, type DisplayText, type Language, type MessageKey } from "@/lib/messages";

const workflow: Record<WorkflowState, MessageKey> = {
  idle: "notStarted",
  waiting_dependencies: "waitingOnDependencies",
  waiting_slot: "waitingForASlot",
  waiting_timer: "timedWait",
  running: "running",
  waiting_human: "needsHuman",
  awaiting_delivery: "awaitingDelivery",
  blocked: "blocked",
  completed: "completed",
  closed: "closed",
  failed: "failed",
};

const task: Record<TaskStatus, MessageKey> = {
  backlog: "backlog", in_progress: "inProgress", blocked: "blocked", awaiting_review: "awaitingAcceptance", done: "done", closed: "closed",
};
const priority: Record<TaskPriority, MessageKey> = {
  urgent: "priorityUrgent",
  high: "priorityHigh",
  medium: "priorityMedium",
  low: "priorityLow",
  none: "priorityNone",
};
const hints: Record<TaskStatus, MessageKey> = {
  backlog: "backlogHint", in_progress: "inProgressHint", blocked: "blockedHint",
  awaiting_review: "awaitingAcceptanceHint", done: "doneHint", closed: "closedHint",
};
const stageKind: Record<StageKind, MessageKey> = { agent: "agent", human_only: "humanOnly", delay: "timedWait" };
const stageStatus: Record<TaskStageStatus, MessageKey> = {
  pending: "pending", active: "inProgress", delivered: "delivered", rejected: "sentBack", skipped: "skipped",
};
const runStatus: Record<StageRunStatus, MessageKey> = {
  starting: "starting", running: "running", waiting_human: "needsHuman", waiting_timer: "timedWait", awaiting_delivery: "awaitingDelivery",
  delivered: "delivered", rejected: "sentBack", error: "failed", canceled: "canceled",
};
const dispatch: Record<DispatchState, MessageKey> = {
  reserved: "dispatchReserved", running: "dispatchRunning", turn_finished: "dispatchFinished", permission: "dispatchPermission",
  error: "dispatchError", timeout: "dispatchTimeout", send_failed: "dispatchSendFailed", unknown: "dispatchUnknown", rejected_busy: "dispatchBusy",
  rejected_permission: "dispatchRejectedPermission", rejected_closed: "dispatchClosed", rejected_unsafe: "dispatchUnsafe",
};
const inbox: Record<InboxItemDto["reason"], MessageKey> = {
  paseo_unreachable: "connectionInterrupted", execution_error: "needsManualAction", runtime_interrupted: "runtimeInterrupted", awaiting_delivery: "awaitingDelivery", permission: "permissionBlocked",
  workflow_failed: "workflowFailed", awaiting_review: "awaitingAcceptance", blocked: "blocked", needs_check: "needsConfirmation",
  upstream_closed: "upstreamClosed", stage_wait_blocked: "stageWaitBlockedBadge", stage_timeout: "stageTimeoutBadge",
};

export const taskStatusLabel = (status: TaskStatus, language: Language) => translate(language, task[status]);
export const taskPriorityLabel = (value: TaskPriority, language: Language) => translate(language, priority[value]);
export function taskTypeLabel(
  type: Pick<TaskTypeRefDto, "builtinKey" | "name" | "isCustomName">,
  language: Language,
): string {
  return displayTaskTypeName(type, language);
}
export function taskTypeOptionLabel(
  type: Pick<TaskTypeRefDto, "builtinKey" | "name" | "isCustomName" | "enabled">,
  language: Language,
): string {
  const name = displayTaskTypeName(type, language);
  return type.enabled ? name : translate(language, "taskTypeDisabledMark", name);
}
export const taskStatusHint = (status: TaskStatus, language: Language) => translate(language, hints[status]);
export const workflowLabel = (state: WorkflowState, language: Language) => translate(language, workflow[state]);
export const stageKindLabel = (kind: StageKind, language: Language) => translate(language, stageKind[kind]);
export const stageStatusLabel = (status: TaskStageStatus, language: Language) => translate(language, stageStatus[status]);
export const runStatusLabel = (status: StageRunStatus, language: Language) => translate(language, runStatus[status]);
export const dispatchLabel = (state: DispatchState, language: Language) => translate(language, dispatch[state]);

export const PASEO_UNREACHABLE_BANNER = translate("zh-CN", "paseoUnreachableBanner");

export function inboxBadge(item: Pick<InboxItemDto, "reason" | "stageKind">, language: Language = "zh-CN"): string {
  return translate(language, item.reason === "awaiting_review" && item.stageKind === "human_only" ? "needsHumanReview" : inbox[item.reason]);
}

export function linkLabel(relation: LinkRelation, outgoing: boolean, language: Language): string {
  return translate(
    language,
    relation === "relates_to" ? "related" : relation === "parent_of" ? (outgoing ? "childTask" : "parentTask") : outgoing ? "blocks" : "blockedBy",
  );
}

export function errorText(err: unknown): DisplayText {
  return err instanceof ApiError ? err.displayText : message("actionFailed");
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
}, language: Language): string | null {
  if (!task.stageCount) return null;
  const state = workflowLabel(task.workflowState, language);
  if (task.currentStageName && task.currentStagePosition) {
    return `${task.currentStagePosition}/${task.stageCount} ${task.currentStageName} · ${state}`;
  }
  return translate(language, "workflowChipWithoutStage", task.stageCount, state);
}
