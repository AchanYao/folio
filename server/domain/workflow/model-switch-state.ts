import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import type { ModelSwitchDecision, ModelSwitchSource } from "@shared/model-switch.js";
import type { ModelCandidate, ModelSwitchEvent, ModelSwitchMode, NormalizedAgent } from "@shared/dto/connection.js";
import type { ModelRespawnHandoff, StageRunRow } from "../../store/stage-runs.js";
import { redactSensitiveText } from "../../redact.js";

// Pure state and formatting for the model-switch subflow: stored switch plans,
// fallback history, handoff payloads and the sentences shown when a switch stops.
// Nothing here reads or mutates the engine, the store or the Paseo port.

export type SwitchMeta = {
  source: ModelSwitchSource;
  ruleId: string | null;
  ruleName: string | null;
  fromModeId: string | null;
  fromThinkingOptionId: string | null;
  toModeId: string | null;
  toThinkingOptionId: string | null;
  toFast?: boolean;
};

// Session baseline kept when a same-session continuation replaces the failed turn.
export type ReuseBaseline = {
  turnId: string | null;
  messageId?: string;
};

export const reuseMessageId = (runId: string, nonce: string) => `reuse:${runId}:${nonce}`;

export type PendingSwitch = {
  nonce: string;
  targetCandidateIndex: number;
  targetProvider: string;
  targetModeId: string | null;
  targetThinkingOptionId: string | null;
  newTokenId: string;
  newTokenHash: string;
  reason: string;
  lastMessage: string | null;
  oldAgentId: string | null;
  transport?: "respawn" | "continue";
  phase?: "intent" | "armed" | "landed";
  messageId?: string | null;
  resumed?: boolean;
  attempts?: number;
  preSwitchOpenerId?: string | null;
} & SwitchMeta;

export function parseHistory(raw: string): ModelSwitchEvent[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? (value as ModelSwitchEvent[]) : [];
  } catch {
    return [];
  }
}

export function parsePendingSwitch(raw: string | null): PendingSwitch | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingSwitch>;
    if (
      !value ||
      typeof value.nonce !== "string" ||
      typeof value.targetProvider !== "string" ||
      typeof value.targetCandidateIndex !== "number" ||
      typeof value.newTokenId !== "string"
    ) {
      return null;
    }
    const transport = value.transport === "continue" ? "continue" : "respawn";
    // A legacy/invalid continue phase must fail closed as armed, never repost as unsent intent.
    const phase = value.phase === "armed" || value.phase === "landed" || value.phase === "intent"
      ? value.phase
      : transport === "continue" ? "armed" : "intent";
    return {
      nonce: value.nonce,
      targetCandidateIndex: value.targetCandidateIndex,
      targetProvider: value.targetProvider,
      targetModeId: typeof value.targetModeId === "string" ? value.targetModeId : null,
      targetThinkingOptionId: typeof value.targetThinkingOptionId === "string" ? value.targetThinkingOptionId : null,
      newTokenId: value.newTokenId,
      newTokenHash: typeof value.newTokenHash === "string" ? value.newTokenHash : "",
      reason: typeof value.reason === "string" ? value.reason : "",
      lastMessage: typeof value.lastMessage === "string" ? value.lastMessage : null,
      oldAgentId: typeof value.oldAgentId === "string" ? value.oldAgentId : null,
      transport,
      phase,
      messageId: typeof value.messageId === "string" ? value.messageId : null,
      resumed: value.resumed === true,
      attempts: typeof value.attempts === "number" && Number.isFinite(value.attempts) ? value.attempts : 0,
      preSwitchOpenerId: typeof value.preSwitchOpenerId === "string" ? value.preSwitchOpenerId : null,
      source: value.source === "mapping" || value.source === "global_fallback" || value.source === "stage_candidate" ? value.source : "stage_candidate",
      ruleId: typeof value.ruleId === "string" ? value.ruleId : null,
      ruleName: typeof value.ruleName === "string" ? value.ruleName : null,
      fromModeId: typeof value.fromModeId === "string" ? value.fromModeId : null,
      fromThinkingOptionId: typeof value.fromThinkingOptionId === "string" ? value.fromThinkingOptionId : null,
      toModeId: typeof value.toModeId === "string" ? value.toModeId : null,
      toThinkingOptionId: typeof value.toThinkingOptionId === "string" ? value.toThinkingOptionId : null,
      ...(typeof value.toFast === "boolean" ? { toFast: value.toFast } : {}),
    };
  } catch {
    return null;
  }
}

/** The run may still own an unsent/armed provider continuation in this exact status. */
export function switchResumeOwnedByRun(run: StageRunRow, resume: ResourceResumeRecord): boolean {
  return resume.kind === "switch_model" && run.paseo_agent_id != null && resume.agentId === run.paseo_agent_id
    && run.connection_id != null && resume.connectionId === run.connection_id
    && (resume.endpointGeneration ?? 0) === (run.paseo_endpoint_generation ?? 0);
}

export function canContinueStatus(run: StageRunRow, expectedMessageId?: string): boolean {
  if (run.status === "running" && !run.resource_resume_json) return true;
  if (run.status !== "awaiting_delivery") return false;
  if (!run.resource_resume_json) return false;
  const parsed = parseResourceResumeJson(run.resource_resume_json);
  if (!parsed.ok || !parsed.resume) return false;
  return switchResumeOwnedByRun(run, parsed.resume)
    && parsed.resume.phase === "sending"
    && (expectedMessageId === undefined || parsed.resume.messageId === expectedMessageId);
}

/**
 * Exact identity/status/intent CAS before replacing a pending plan or resume record.
 * Callers still guard the run's open status; this only compares source identity,
 * matching `sending` admission, and an explicit retained continue intent.
 */
export function matchesReplacementSource(
  fresh: StageRunRow,
  expected: StageRunRow,
  resumeMessageId?: string | null,
  continueIntentId?: string,
): boolean {
  if (fresh.id !== expected.id) return false;
  if (fresh.candidate_index !== expected.candidate_index) return false;
  if ((fresh.paseo_agent_id ?? null) !== (expected.paseo_agent_id ?? null)) return false;
  if ((fresh.connection_id ?? null) !== (expected.connection_id ?? null)) return false;
  if ((fresh.paseo_endpoint_generation ?? 0) !== (expected.paseo_endpoint_generation ?? 0)) return false;
  const parsedResume = parseResourceResumeJson(fresh.resource_resume_json);
  if (!parsedResume.ok) return false;
  if (resumeMessageId != null) {
    const resume = parsedResume.resume;
    if (
      !resume
      || !switchResumeOwnedByRun(fresh, resume)
      || resume.phase !== "sending"
      || resume.messageId !== resumeMessageId
    ) return false;
  } else if (parsedResume.resume) {
    return false;
  }
  const pending = parsePendingSwitch(fresh.pending_switch_json);
  if (continueIntentId !== undefined) {
    if (pending?.transport !== "continue" || pending.phase !== "intent") return false;
    if ((pending.messageId ?? pending.nonce) !== continueIntentId) return false;
  } else if (pending?.transport === "continue") {
    return false;
  }
  return true;
}

export function currentModel(run: StageRunRow, candidates: ModelCandidate[]): ModelCandidate {
  const provider = run.provider ?? candidates[run.candidate_index]?.provider ?? "";
  const stageItem = candidates[run.candidate_index];
  if (stageItem && stageItem.provider === provider) return stageItem;
  const last = parseHistory(run.fallback_history_json).at(-1);
  if (last && last.toProvider === provider) return { provider, modeId: last.toModeId ?? null, thinkingOptionId: last.toThinkingOptionId ?? null };
  return { provider, modeId: null, thinkingOptionId: null };
}

export function pendingModel(pending: PendingSwitch): ModelCandidate {
  return { provider: pending.targetProvider, modeId: pending.targetModeId, thinkingOptionId: pending.targetThinkingOptionId,
    ...(pending.toFast === undefined ? {} : { fast: pending.toFast }) };
}

export function switchMeta(from: ModelCandidate, to: ModelCandidate, plan: Extract<ModelSwitchDecision, { action: "switch" }>): SwitchMeta {
  return {
    source: plan.source,
    ruleId: plan.match.ruleId,
    ruleName: plan.match.ruleName,
    fromModeId: from.modeId ?? null,
    fromThinkingOptionId: from.thinkingOptionId ?? null,
    toModeId: to.modeId ?? null,
    toThinkingOptionId: to.thinkingOptionId ?? null,
    ...(to.fast === undefined ? {} : { toFast: to.fast }),
  };
}

export function metaOf(pending: PendingSwitch): SwitchMeta {
  return {
    source: pending.source,
    ruleId: pending.ruleId,
    ruleName: pending.ruleName,
    fromModeId: pending.fromModeId,
    fromThinkingOptionId: pending.fromThinkingOptionId,
    toModeId: pending.toModeId,
    toThinkingOptionId: pending.toThinkingOptionId,
    ...(pending.toFast === undefined ? {} : { toFast: pending.toFast }),
  };
}

export function faultHistory(from: ModelCandidate, to: ModelCandidate, reason: string, switchedAt: string, mode: ModelSwitchMode, meta: SwitchMeta): ModelSwitchEvent {
  return {
    fromProvider: from.provider,
    toProvider: to.provider,
    fromModeId: meta.fromModeId,
    fromThinkingOptionId: meta.fromThinkingOptionId,
    toModeId: meta.toModeId,
    toThinkingOptionId: meta.toThinkingOptionId,
    ...(meta.toFast === undefined ? {} : { toFast: meta.toFast }),
    reason,
    switchedAt,
    mode,
    source: meta.source,
    ruleId: meta.ruleId,
    ruleName: meta.ruleName,
  };
}

export function respawnHistory(fromProvider: string, pending: PendingSwitch, reason: string, switchedAt: string): ModelSwitchEvent {
  return faultHistory(
    { provider: fromProvider, modeId: pending.fromModeId, thinkingOptionId: pending.fromThinkingOptionId },
    { provider: pending.targetProvider, modeId: pending.toModeId, thinkingOptionId: pending.toThinkingOptionId },
    reason,
    switchedAt,
    "respawn",
    metaOf(pending),
  );
}

export function skipSentence(reason: "disabled" | "no_target" | "max_switches_reached" | "all_targets_in_cooldown", ruleName: string): string {
  const rule = `命中规则「${ruleName}」`;
  if (reason === "disabled") return `${rule}，自动切模型已关闭，阶段停靠。`;
  if (reason === "no_target") return `${rule}，没有可切换的目标模型，阶段停靠。`;
  if (reason === "max_switches_reached") return `${rule}，已达本次运行自动切换上限，阶段停靠。`;
  return `${rule}，候选模型都在冷却中，阶段停靠。`;
}

export function continuationText(reason: string, lastMessage: string | null, inject: boolean): string {
  return [
    `The previous model was interrupted by quota or rate limits: ${reason}`,
    lastMessage ? `Output before the interruption:\n${lastMessage}` : "",
    inject ? "Resume from where you left off, complete this stage and call deliver_stage." : "Resume from where you left off and complete this stage.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function agentOnTarget(agent: NormalizedAgent, target: string): boolean {
  if (agent.provider === target) return true;
  const prefix = target.split("/")[0] ?? "";
  return prefix.length > 0 && (agent.provider === prefix || target.startsWith(`${agent.provider}/`));
}

export function storedHandoff(run: StageRunRow): ModelRespawnHandoff | null {
  if (!run.handoff_json) return null;
  try {
    const value = JSON.parse(run.handoff_json) as Partial<ModelRespawnHandoff>;
    if (value?.kind !== "model_switch_respawn" || typeof value.toProvider !== "string") return null;
    return value as ModelRespawnHandoff;
  } catch {
    return null;
  }
}

export function handoffFromPendingSwitch(
  run: StageRunRow,
  pending: PendingSwitch,
  switchedAt: string,
  secrets: Iterable<string | null | undefined>,
): ModelRespawnHandoff {
  // ProviderContinueFlow sanitizes both fields before persisting an intent, even
  // on old builds. Re-processing that text can consume adjacent JSON or prose.
  const fromContinue = pending.transport === "continue";
  return {
    kind: "model_switch_respawn",
    fromProvider: run.provider ?? "",
    toProvider: pending.targetProvider,
    fromCandidateIndex: run.candidate_index,
    toCandidateIndex: pending.targetCandidateIndex,
    reason: fromContinue ? pending.reason : redactSensitiveText(pending.reason, secrets, "model_handoff"),
    // The generic last_message may belong to a different turn, not this switch.
    lastMessage: fromContinue || pending.lastMessage === null ? pending.lastMessage : redactSensitiveText(pending.lastMessage, secrets, "model_handoff"),
    previousAgentId: pending.oldAgentId,
    switchedAt,
  };
}