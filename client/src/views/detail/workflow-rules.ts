import { selectPendingStage } from "@shared/pending-stage";
import type { MessageKey } from "@/lib/messages";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";

export const APPROVE_STATES: Record<string, true> = {
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  running: true,
};
export const REJECT_STATES: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  blocked: true,
  failed: true,
  completed: true,
  waiting_dependencies: true,
};

export const workflowNotices: Partial<Record<string, MessageKey>> = {
  start: "workflowStartRequested", approve: "stageApprovalSubmitted", reject: "sendBackSubmitted", accept: "taskAccepted",
  snooze: "stageTimeoutSnoozed",
  cancel: "stageWaitCanceled",
};

export const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

export function isAutoClosingFinalAgent(task: TaskDto, current: TaskStageDto | null, last: TaskStageDto | undefined) {
  return current?.id === last?.id && current?.kind === "agent" && current.autoAdvance && current.status !== "delivered"
    && task.status !== "closed" && task.status !== "done" && task.workflowState !== "closed" && task.workflowState !== "completed";
}

export function linkableAgentStage(task: TaskDto, stages: TaskStageDto[]): TaskStageDto | null {
  if (task.workflowState !== "idle" && task.workflowState !== "waiting_slot" && task.workflowState !== "failed") return null;
  const target = selectPendingStage(task.currentStageId, stages);
  return target?.kind === "agent" ? target : null;
}

export function firstTemplateStage(templates: WorkflowTemplateDto[], templateId: string) {
  return templates.find((template) => template.id === templateId)?.stages.slice().sort((left, right) => left.position - right.position)[0];
}
