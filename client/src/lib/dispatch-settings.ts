import type { DispatchModelCandidate } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";

export type DispatchConfig = {
  enabled: boolean;
  connectionId: string | null;
  cwd: string;
  modelCandidates: DispatchModelCandidate[];
  promptTemplate: string;
  conversationalPromptTemplate?: string;
  version: number;
  updatedAt: string | null;
};

function isCandidateText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isModelCandidate(value: unknown): value is DispatchModelCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.provider === "string" && record.provider.trim().length > 0
    && isCandidateText(record.modeId) && isCandidateText(record.thinkingOptionId)
    && isCandidateText(record.connectionId);
}

export function isDispatchConfig(value: unknown): value is DispatchConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.enabled === "boolean"
    && (record.connectionId === null || typeof record.connectionId === "string")
    && typeof record.cwd === "string"
    && Array.isArray(record.modelCandidates)
    && record.modelCandidates.every(isModelCandidate)
    && typeof record.promptTemplate === "string"
    && (record.conversationalPromptTemplate === undefined || typeof record.conversationalPromptTemplate === "string")
    && typeof record.version === "number"
    && Number.isInteger(record.version)
    && record.version >= 0
    && (record.updatedAt === null || typeof record.updatedAt === "string");
}

type ProjectExecutionFields = Pick<
  ProjectDto,
  "isDefault" | "defaultTemplateId" | "defaultConnectionId" | "defaultCwd" | "defaultModelCandidates"
>;

export type ExecutionMode =
  | { kind: "template"; templateId: string }
  | { kind: "dispatch" }
  | { kind: "direct"; model: string | null }
  | { kind: "unset" };

export function hasProjectDirectRunEnv(project: Partial<ProjectExecutionFields> | null | undefined): boolean {
  return Boolean(
    project?.defaultConnectionId?.trim()
    && (project.defaultCwd ?? "").trim(),
  );
}

/** Mirrors the server's start priority for display: template, default-project dispatch, direct run, unset. */
export function resolveProjectExecutionMode(
  project: Partial<ProjectExecutionFields> | null | undefined,
  dispatchEnabled: boolean,
  explicitTemplateId?: string | null,
): ExecutionMode {
  if (explicitTemplateId) return { kind: "template", templateId: explicitTemplateId };
  if (project?.defaultTemplateId) return { kind: "template", templateId: project.defaultTemplateId };
  if (project?.isDefault && dispatchEnabled) return { kind: "dispatch" };
  if (hasProjectDirectRunEnv(project)) {
    return { kind: "direct", model: project?.defaultModelCandidates?.[0]?.provider ?? null };
  }
  return { kind: "unset" };
}
