import { HttpError } from "./errors.js";

/** `undefined` means the caller omitted the field. `null` clears it. The ref is stored unchanged. */
export function parseWorktreeBase(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new HttpError(400, "bad_field", "worktree 基线需要是文字。");
  if (value.length > 200) throw new HttpError(400, "bad_field", "worktree 基线太长。");
  return value;
}
