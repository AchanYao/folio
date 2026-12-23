import type { TaskStatus } from "../vocab.js";

export const ROLE_NAME_MAX_LENGTH = 80;
export const ROLE_DESCRIPTION_MAX_LENGTH = 500;
export const ROLE_SYSTEM_PROMPT_MAX_LENGTH = 20_000;
export const ROLE_MAX_COUNT = 200;

export type RolePromptDelivery = "native" | "prompt_fallback";

export type RoleDto = {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  version: number;
  templateStageCount: number;
  activeTaskStageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type RoleSummaryDto = {
  id: string;
  name: string;
  description: string;
};

export type RoleTemplateStageReferenceDto = {
  templateId: string;
  templateName: string;
  stageId: string;
  stageName: string;
  position: number;
};

export type RoleActiveTaskStageReferenceDto = {
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  stageId: string;
  stageName: string;
  position: number;
};

export type RoleReferencesDto = {
  roleId: string;
  templateStages: RoleTemplateStageReferenceDto[];
  activeTaskStages: RoleActiveTaskStageReferenceDto[];
};

export function roleNameKey(name: string): string {
  return name.trim().toLowerCase();
}

export function hasRoleControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
