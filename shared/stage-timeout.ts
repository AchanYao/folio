import type { StageKind, TimeoutEscalationMode } from "./vocab.js";

/** One 60-second to 30-day window for agent stage timeouts. Callers keep their own error text. */

export const STAGE_TIMEOUT_MIN_SECONDS = 60;
export const STAGE_TIMEOUT_MAX_SECONDS = 30 * 86_400;
export const DEFAULT_SITE_STAGE_TIMEOUT_SECONDS = 3600;

export type TimeoutSource = "stage" | "site_default";

export type TimeoutPolicyDto = {
  defaultTimeoutSeconds: number | null;
  version: number;
  updatedAt: string | null;
};

export type EffectiveStageTimeout = {
  seconds: number;
  source: TimeoutSource;
  escalation: TimeoutEscalationMode;
};

export type StageTimeoutDiagnosticToolCallDto = {
  kind: string;
  name: string;
  status: string;
  startedAt: string | null;
  summary: string;
};

export type StageTimeoutDiagnosticSnippetDto = {
  text: string;
  at: string | null;
};

export type StageTimeoutDiagnosticDto = {
  capturedAt: string;
  agentStatus: string;
  activeTurnId: string | null;
  activeTurnStartedAt: string | null;
  elapsedSeconds: number | null;
  agentUpdatedAt: string | null;
  pendingPermissionCount: number;
  toolCalls: StageTimeoutDiagnosticToolCallDto[];
  assistantSnippets: StageTimeoutDiagnosticSnippetDto[];
};

export type StageTimeoutDiagnosticUnavailableReason =
  | "demo_mode"
  | "connection_offline"
  | "unsupported"
  | "unavailable";

export type StageTimeoutDiagnosticResponseDto =
  | { available: true; reason: null; diagnostic: StageTimeoutDiagnosticDto }
  | { available: false; reason: StageTimeoutDiagnosticUnavailableReason; diagnostic: null };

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
  if (input.defaultTimeoutSeconds !== null) {
    return {
      seconds: input.defaultTimeoutSeconds,
      source: "site_default",
      escalation: "inbox",
    };
  }
  return null;
}
