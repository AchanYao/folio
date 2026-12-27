import type { TaskStatus } from "../vocab.js";

export const PROMPT_TEMPLATE_MAX_COUNT = 200;
export const PROMPT_TEMPLATE_NAME_MAX_LENGTH = 80;
export const PROMPT_TEMPLATE_DESCRIPTION_MAX_LENGTH = 500;

export type SharedPromptMetadata = {
  sharedPromptId?: string | null;
  sharedPromptName?: string | null;
  sharedPromptVersion?: number | null;
};

export type PromptTemplateDto = {
  id: string;
  name: string;
  description: string;
  content: string;
  version: number;
  workflowStageCount: number;
  openTaskStageCount: number;
  outdatedTaskStageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type PromptWorkflowReference = { templateId: string; templateName: string; stageId: string; stageName: string; position: number };
export type PromptTaskReference = {
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  stageId: string;
  stageName: string;
  position: number;
  sharedPromptVersion: number;
  outdated: boolean;
};

export type PromptTemplateReferencesDto = {
  promptTemplateId: string;
  workflowStages: PromptWorkflowReference[];
  openTaskStages: PromptTaskReference[];
};

export type PromptLengthConflicts = {
  conflicts: Array<Omit<PromptWorkflowReference, "position"> & { combinedLength: number; maxLength: number }>;
  omittedCount: number;
};
