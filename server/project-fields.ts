import { HttpError } from "./errors.js";

/** Project bodies no longer carry a scheduling rule. An explicit value is a mistake, not a default. */
export function rejectRetiredSchedulingPolicy(body: Record<string, unknown>): void {
  if (Object.hasOwn(body, "schedulingPolicy") && body.schedulingPolicy !== undefined) {
    throw new HttpError(
      400,
      "bad_field",
      "调度规则已改为全站设置，请改用全局调度设置。",
      undefined,
      "Scheduling is now a site-wide setting. Use the global scheduling settings.",
    );
  }
}

/** Omitted skips the compare. Present values must be the caller's last-seen project limit. */
export function parseExpectedMaxConcurrency(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_field", "预期并发上限必须是 0 到 100 的整数。", undefined, "Expected concurrency must be an integer from 0 to 100.");
  }
  return value;
}

/** `undefined` means the caller omitted the field. `null` clears it. The ref is stored unchanged. */
export function parseWorktreeBase(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new HttpError(400, "bad_field", "worktree 基线需要是文字。");
  if (value.length > 200) throw new HttpError(400, "bad_field", "worktree 基线太长。");
  return value;
}

/** Project switch is boolean only. `undefined` leaves the stored value alone. */
export function parseProjectWorktreeEnabled(value: unknown): 0 | 1 | undefined {
  if (value === undefined) return undefined;
  if (value === true) return 1;
  if (value === false) return 0;
  throw new HttpError(400, "bad_field", "worktree 开关需要是布尔值。");
}

/** Task preference: omit, `null` (follow the project), or a boolean override. */
export function parseTaskWorktreeEnabled(value: unknown): 0 | 1 | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === true) return 1;
  if (value === false) return 0;
  throw new HttpError(400, "bad_field", "worktree 开关需要是布尔值或 null。");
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
    throw new HttpError(409, "already_bound", "只有尚未绑定且未完成或关闭的任务才能修改 worktree 设置。", undefined,
      "Only open, unfinished tasks that have not bound a workflow can change worktree settings.");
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
