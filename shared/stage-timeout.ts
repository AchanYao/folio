import type { StageKind, TimeoutEscalationMode } from "./vocab.js";

/** One 60-second to 30-day window for agent stage timeouts. Callers keep their own error text. */

export const STAGE_TIMEOUT_MIN_SECONDS = 60;
export const STAGE_TIMEOUT_MAX_SECONDS = 30 * 86_400;
export const DEFAULT_SITE_STAGE_TIMEOUT_SECONDS = 3600;
export const TIMEOUT_TRIAGE_STAGE_TIMEOUT_SECONDS = 900;
export const MAX_TIMEOUT_TRIAGE_PROMPT_CHARS = 20_000;

export type TimeoutSource = "stage" | "site_default";

export type TimeoutTriageStatus =
  | "pending"
  | "launching"
  | "running"
  | "delivered"
  | "failed"
  | "skipped"
  | "canceled";

export type TimeoutPolicyDto = {
  defaultTimeoutSeconds: number | null;
  triageEnabled: boolean;
  triagePromptTemplate: string;
  version: number;
  updatedAt: string | null;
};

export type EffectiveStageTimeout = {
  seconds: number;
  source: TimeoutSource;
  escalation: TimeoutEscalationMode;
};

export type TaskTimeoutTriageDto =
  | {
      role: "source";
      triageRunId: string;
      sourceRunId: string;
      escalationCount: number;
      sourceTimeoutSource: TimeoutSource;
      status: TimeoutTriageStatus;
      skipReason: string | null;
      triageTaskId: string | null;
      triageTaskTitle: string | null;
      createdAt: string;
      updatedAt: string;
    }
  | {
      role: "triage";
      triageRunId: string;
      sourceTaskId: string;
      sourceTaskTitle: string | null;
      sourceStageId: string;
      sourceStageName: string | null;
      sourceRunId: string;
      escalationCount: number;
      sourceTimeoutSource: TimeoutSource;
      status: TimeoutTriageStatus;
      createdAt: string;
      updatedAt: string;
    };

export function isStageTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= STAGE_TIMEOUT_MIN_SECONDS
    && value <= STAGE_TIMEOUT_MAX_SECONDS;
}

export function isTimeoutSource(value: unknown): value is TimeoutSource {
  return value === "stage" || value === "site_default";
}

export function resolveEffectiveTimeout(input: {
  stageKind: StageKind;
  stageTimeoutSeconds: number | null;
  stageTimeoutEscalation: TimeoutEscalationMode | null;
  isTriageTask: boolean;
  defaultTimeoutSeconds: number | null;
}): EffectiveStageTimeout | null {
  if (input.stageKind !== "agent") return null;
  if (input.stageTimeoutSeconds !== null) {
    return {
      seconds: input.stageTimeoutSeconds,
      source: "stage",
      escalation: input.stageTimeoutEscalation ?? "inbox",
    };
  }
  if (input.isTriageTask) return null;
  if (input.defaultTimeoutSeconds !== null) {
    return {
      seconds: input.defaultTimeoutSeconds,
      source: "site_default",
      escalation: "inbox",
    };
  }
  return null;
}
