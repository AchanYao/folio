import { httpError } from "./errors.js";
import type { ModelCandidate } from "@shared/dto/connection.js";

/** Project bodies no longer carry a scheduling rule. An explicit value is a mistake, not a default. */
export function rejectRetiredSchedulingPolicy(body: Record<string, unknown>): void {
  if (Object.hasOwn(body, "schedulingPolicy") && body.schedulingPolicy !== undefined) {
    throw httpError(400, "bad_field", "service.retired_scheduling_policy");
  }
}

/** Omitted skips the compare. Present values must be the caller's last-seen project limit. */
export function parseExpectedMaxConcurrency(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw httpError(400, "bad_field", "service.expected_concurrency_range");
  }
  return value;
}

/** `undefined` means the caller omitted the field. `null` clears it. The ref is stored unchanged. */
export function parseWorktreeBase(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "service.worktree_base_text");
  if (value.length > 200) throw httpError(400, "bad_field", "service.worktree_base_too_long");
  return value;
}

/** Project switch is boolean only. `undefined` leaves the stored value alone. */
export function parseProjectWorktreeEnabled(value: unknown): 0 | 1 | undefined {
  if (value === undefined) return undefined;
  if (value === true) return 1;
  if (value === false) return 0;
  throw httpError(400, "bad_field", "service.worktree_toggle_boolean");
}

/** Task preference: omit, `null` (follow the project), or a boolean override. */
function parseTaskWorktreeEnabled(value: unknown): 0 | 1 | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === true) return 1;
  if (value === false) return 0;
  throw httpError(400, "bad_field", "service.worktree_toggle_boolean_or_null");
}

export type StartWorktree = {
  enabled?: 0 | 1 | null;
  base?: string | null;
};

export function startWorktreeFromBody(body: Record<string, unknown>): StartWorktree {
  const worktree: StartWorktree = {};
  if (Object.hasOwn(body, "worktreeEnabled")) worktree.enabled = parseTaskWorktreeEnabled(body.worktreeEnabled) ?? null;
  if (Object.hasOwn(body, "worktreeBase")) worktree.base = parseWorktreeBase(body.worktreeBase) ?? null;
  return worktree;
}

export function taskWorktreeColumns(body: Record<string, unknown>): { worktree_enabled?: number | null; worktree_base?: string | null } {
  const patch: { worktree_enabled?: number | null; worktree_base?: string | null } = {};
  if (Object.hasOwn(body, "worktreeEnabled")) patch.worktree_enabled = parseTaskWorktreeEnabled(body.worktreeEnabled) ?? null;
  if (Object.hasOwn(body, "worktreeBase")) patch.worktree_base = parseWorktreeBase(body.worktreeBase) ?? null;
  return patch;
}

export function assertWorktreePreferenceEditable(
  task: { closed_at: string | null; status: string; workflow_state: string },
  hasStages: boolean,
  body: Record<string, unknown>,
): void {
  if (!Object.hasOwn(body, "worktreeEnabled") && !Object.hasOwn(body, "worktreeBase")) return;
  if (task.closed_at || task.status === "closed" || task.status === "done" || task.workflow_state !== "idle" || hasStages) {
    throw httpError(409, "already_bound", "service.worktree_locked");
  }
}

export function effectiveWorktreeEnabled(
  task: { worktree_enabled: number | null },
  project: { worktree_enabled: number } | null | undefined,
): boolean {
  return task.worktree_enabled !== null ? task.worktree_enabled === 1 : (project?.worktree_enabled ?? 1) === 1;
}

export function effectiveWorktreeBase(
  task: { worktree_base: string | null | undefined },
  project: { worktree_base: string | null } | null | undefined,
): string | null {
  return task.worktree_base || project?.worktree_base || null;
}

const MAX_PROJECT_MODELS = 16;

/** `undefined` keeps the stored pool; `[]` clears it. */
export function parseProjectModelCandidates(value: unknown): ModelCandidate[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw httpError(400, "bad_field", "project.model_candidates_list");
  if (value.length > MAX_PROJECT_MODELS) throw httpError(400, "bad_field", "project.model_candidates_too_many");
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, "bad_field", "project.model_candidate_invalid");
    }
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) {
      throw httpError(400, "bad_field", "project.model_candidate_provider");
    }
    const provider = record.provider.trim();
    const slash = provider.indexOf("/");
    if (slash <= 0 || !provider.slice(0, slash).trim() || !provider.slice(slash + 1).trim()) {
      throw httpError(400, "bad_field", "project.model_candidate_provider");
    }
    const candidate: ModelCandidate = {
      provider,
      modeId: nullableCandidateText(record.modeId),
      thinkingOptionId: nullableCandidateText(record.thinkingOptionId),
    };
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen.has(key)) throw httpError(400, "bad_field", "project.model_candidate_duplicate");
    seen.add(key);
    return candidate;
  });
}

/** `undefined` keeps the stored prompt; `""` or `null` clears it. */
export function parseProjectPromptTemplate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value !== "string") throw httpError(400, "bad_field", "project.prompt_template_text");
  if (value.length > 20000) throw httpError(400, "bad_field", "project.prompt_template_long");
  return value;
}

function nullableCandidateText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "project.model_candidate_invalid");
  const trimmed = value.trim();
  if (trimmed.length > 2000) throw httpError(400, "bad_field", "project.model_candidate_invalid");
  return trimmed || null;
}
