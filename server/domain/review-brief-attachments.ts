import {
  REVIEW_BRIEF_MAX_ATTACHMENTS,
  type ReviewBriefAttachmentDto,
} from "@shared/dto/review-brief.js";
import { httpError } from "../errors.js";
import type { AttachmentRow } from "../store/collaboration.js";
import type { FolioStore } from "../store/index.js";

const MAX_ATTACHMENT_ID_LENGTH = 120;

export function parseReviewBriefAttachmentIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > REVIEW_BRIEF_MAX_ATTACHMENTS) {
    throw httpError(400, "bad_field", "review_brief.bad_attachments");
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw httpError(400, "bad_field", "review_brief.bad_attachments");
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > MAX_ATTACHMENT_ID_LENGTH) {
      throw httpError(400, "bad_field", "review_brief.bad_attachments");
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

export function serializeReviewBriefAttachmentIds(ids: readonly string[]): string | null {
  return ids.length === 0 ? null : JSON.stringify(ids);
}

export function parseReviewBriefAttachmentIdsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      ids.push(trimmed);
    }
    return ids;
  } catch {
    return [];
  }
}

export function privateBriefAttachmentIds(store: FolioStore, taskId: string): ReadonlySet<string> | undefined {
  let hidden: Set<string> | undefined;
  for (const snapshot of store.reviewBriefs.taskAttachmentSnapshots(taskId)) {
    for (const id of parseReviewBriefAttachmentIdsJson(snapshot)) (hidden ??= new Set()).add(id);
  }
  return hidden;
}

export function presentReviewBriefAttachment(row: AttachmentRow): ReviewBriefAttachmentDto {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
  };
}

export function assertReviewBriefAttachmentsBelongToTask(
  store: FolioStore,
  taskId: string,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  const rows = store.collaboration.listAttachmentsByIds(taskId, ids);
  const found = new Set(rows.map((row) => row.id));
  for (const id of ids) {
    if (!found.has(id)) {
      throw httpError(400, "bad_field", "review_brief.attachment_not_found");
    }
  }
}

export function resolveReviewBriefAttachments(
  store: FolioStore,
  taskId: string,
  ids: readonly string[],
): ReviewBriefAttachmentDto[] {
  if (ids.length === 0) return [];
  const byId = new Map(
    store.collaboration.listAttachmentsByIds(taskId, ids).map((row) => [row.id, row]),
  );
  const resolved: ReviewBriefAttachmentDto[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row) resolved.push(presentReviewBriefAttachment(row));
  }
  return resolved;
}
