import type { CommentKind, CommentStatus } from "./vocab.js";

export const COMMENT_BODY_MAX = 20000;
export const COMMENT_SUMMARY_MAX = 200;
export const COMMENT_ITEMS_MAX = 30;
export const COMMENT_ATTACHMENTS_MAX = 20;
export const COMMENT_ARTIFACTS_MAX = 20;
export const COMMENT_ANNOTATIONS_MAX = 20;
export const COMMENT_REFS_MAX = 20;
export const COMMENT_ANNOTATION_NOTE_MAX = 500;
export const COMMENT_REF_LABEL_MAX = 120;
export const COMMENT_ANNOTATION_MIN_BOX = 0.005;
export const COMMENT_ANNOTATION_EPSILON = 1e-6;
export const COMMENT_PREVIEWABLE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export function isPreviewableImageMime(mimeType: string): boolean {
  return (COMMENT_PREVIEWABLE_IMAGE_MIMES as readonly string[]).includes(mimeType);
}

export type NormalizedAnnotationBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Validate and normalize a rectangular annotation box in [0, 1] coordinates.
 * Rounds to 4 decimal places (1e-4 grid) and clamps 1e-6 boundary rounding error to 1.
 */
export function normalizeAnnotationBox(raw: {
  x: unknown;
  y: unknown;
  width: unknown;
  height: unknown;
}): NormalizedAnnotationBox | null {
  const { x, y, width, height } = raw;
  if (
    typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)
  ) {
    return null;
  }
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
  if (width < COMMENT_ANNOTATION_MIN_BOX || width > 1 || height < COMMENT_ANNOTATION_MIN_BOX || height > 1) return null;
  if (x + width > 1 + COMMENT_ANNOTATION_EPSILON || y + height > 1 + COMMENT_ANNOTATION_EPSILON) return null;

  const scale = 10000;
  const minUnits = Math.round(COMMENT_ANNOTATION_MIN_BOX * scale);
  const xUnits = Math.round(x * scale);
  const yUnits = Math.round(y * scale);
  if (xUnits < 0 || xUnits >= scale || yUnits < 0 || yUnits >= scale) return null;
  let wUnits = Math.round(width * scale);
  let hUnits = Math.round(height * scale);
  if (xUnits + wUnits > scale) wUnits = scale - xUnits;
  if (yUnits + hUnits > scale) hUnits = scale - yUnits;
  if (wUnits < minUnits || hUnits < minUnits) return null;
  return {
    x: xUnits / scale || 0,
    y: yUnits / scale || 0,
    width: wUnits / scale || 0,
    height: hUnits / scale || 0,
  };
}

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
