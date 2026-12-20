import type { CommentKind, CommentStatus } from "./vocab.js";

export const COMMENT_SUMMARY_MAX = 200;
export const COMMENT_ITEMS_MAX = 30;

/**
 * Deterministic one-line conclusion. Never calls a model: uses the first
 * non-empty prose line, strips Markdown heading/list prefixes and truncates
 * on code-point boundaries so surrogate pairs stay intact.
 */
export function extractCommentSummary(body: string, max = COMMENT_SUMMARY_MAX): string {
  const line = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((value) => value.trim())
    .find((value) => value.length > 0) ?? "";
  const plain = line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~`]+/g, "")
    .trim();
  return truncateText(plain, max);
}

export function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return "…".slice(0, max);
  let end = max - 1;
  const last = value.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

export function commentRef(seq: number | null | undefined): string {
  return `#C${seq ?? 0}`;
}

export function commentItemRef(seq: number | null | undefined, itemId: string): string {
  return `${commentRef(seq)}.${itemId}`;
}

export type CommentStatusViolation =
  | "comment.status_open_todo_only"
  | "comment.status_addressed_todo_only"
  | "comment.status_null_non_todo_only"
  | "comment.supersede_not_decision";

export function isFollowUpCommentKind(kind: CommentKind): boolean {
  return kind === "question" || kind === "change_request";
}

export function defaultCommentStatus(kind: CommentKind): CommentStatus | null {
  return isFollowUpCommentKind(kind) ? "open" : null;
}

export function commentStatusViolation(kind: CommentKind, status: CommentStatus | null): CommentStatusViolation | null {
  if (isFollowUpCommentKind(kind)) {
    if (status === null) return "comment.status_null_non_todo_only";
    if (status === "superseded") return "comment.supersede_not_decision";
    return null;
  }
  if (status === "open") return "comment.status_open_todo_only";
  if (status === "addressed") return "comment.status_addressed_todo_only";
  if (status === "superseded" && kind !== "decision") return "comment.supersede_not_decision";
  return null;
}

export function effectiveCommentSummary(summary: string | null | undefined, body: string): string {
  const explicit = summary?.trim();
  return explicit ? truncateText(explicit, COMMENT_SUMMARY_MAX) : extractCommentSummary(body);
}
