import { parseAcceptanceChecklist } from "@shared/acceptance-checklist.js";
import {
  COMMENT_ANNOTATION_NOTE_MAX,
  COMMENT_ANNOTATIONS_MAX,
  COMMENT_ARTIFACTS_MAX,
  COMMENT_ATTACHMENTS_MAX,
  COMMENT_REF_LABEL_MAX,
  COMMENT_REFS_MAX,
  isPreviewableImageMime,
  normalizeAnnotationBox,
  truncateText,
} from "@shared/comment-semantics.js";
import type { CommentEntityRefDto, CommentImageAnnotationDto } from "@shared/dto/collaboration.js";
import { isCommentEntityRefKind } from "@shared/vocab.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { readRedactor } from "../read-redact.js";
import type { CommentRow } from "../store/collaboration.js";
import type { FolioStore } from "../store/index.js";

function parseStringIdArray(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.length > 0);
  } catch {
    return [];
  }
}

export function commentAttachmentIds(row: Pick<CommentRow, "attachment_ids_json">): string[] {
  return parseStringIdArray(row.attachment_ids_json);
}

export function commentArtifactIds(row: Pick<CommentRow, "artifact_ids_json">): string[] {
  return parseStringIdArray(row.artifact_ids_json);
}

export function commentImageAnnotations(row: Pick<CommentRow, "annotations_json">): CommentImageAnnotationDto[] {
  if (!row.annotations_json) return [];
  try {
    const parsed = JSON.parse(row.annotations_json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const item = entry as Record<string, unknown>;
      if (
        typeof item.id !== "string"
        || typeof item.attachmentId !== "string"
        || typeof item.x !== "number"
        || typeof item.y !== "number"
        || typeof item.width !== "number"
        || typeof item.height !== "number"
        || typeof item.note !== "string"
      ) {
        return [];
      }
      return [{
        id: item.id,
        attachmentId: item.attachmentId,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        note: item.note,
      }];
    });
  } catch {
    return [];
  }
}

export function commentEntityRefs(row: Pick<CommentRow, "refs_json">): CommentEntityRefDto[] {
  if (!row.refs_json) return [];
  try {
    const parsed = JSON.parse(row.refs_json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const item = entry as Record<string, unknown>;
      if (
        typeof item.kind !== "string"
        || !isCommentEntityRefKind(item.kind)
        || typeof item.id !== "string"
        || typeof item.label !== "string"
      ) {
        return [];
      }
      return [{ kind: item.kind, id: item.id, label: item.label }];
    });
  } catch {
    return [];
  }
}

export function serializeJsonArray<T>(items: readonly T[]): string | null {
  return items.length ? JSON.stringify(items) : null;
}

export function parseCommentAttachmentIds(store: FolioStore, taskId: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > COMMENT_ATTACHMENTS_MAX) {
    throw httpError(400, "bad_field", "comment.attachments_invalid");
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw httpError(400, "bad_field", "comment.attachments_invalid");
    const id = raw.trim();
    if (!id || id.length > 120) throw httpError(400, "bad_field", "comment.attachments_invalid");
    const attachment = store.collaboration.getAttachment(id);
    if (!attachment || attachment.task_id !== taskId) {
      throw httpError(400, "bad_field", "comment.attachment_not_found");
    }
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function parseCommentArtifactIds(store: FolioStore, taskId: string, value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > COMMENT_ARTIFACTS_MAX) {
    throw httpError(400, "bad_field", "comment.artifacts_invalid");
  }
  const owned = new Set(store.collaboration.listArtifacts(taskId).map((item) => item.id));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw httpError(400, "bad_field", "comment.artifacts_invalid");
    const id = raw.trim();
    if (!id || id.length > 120) throw httpError(400, "bad_field", "comment.artifacts_invalid");
    if (!owned.has(id)) throw httpError(400, "bad_field", "comment.artifact_not_found");
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function parseCommentImageAnnotations(
  store: FolioStore,
  taskId: string,
  value: unknown,
): CommentImageAnnotationDto[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > COMMENT_ANNOTATIONS_MAX) {
    throw httpError(400, "bad_field", "comment.annotations_invalid");
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw httpError(400, "bad_field", "comment.annotations_invalid");
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.attachmentId !== "string") {
      throw httpError(400, "bad_field", "comment.annotations_invalid");
    }
    const attachmentId = record.attachmentId.trim();
    if (!attachmentId || attachmentId.length > 120) {
      throw httpError(400, "bad_field", "comment.annotations_invalid");
    }
    const attachment = store.collaboration.getAttachment(attachmentId);
    if (!attachment || attachment.task_id !== taskId) {
      throw httpError(400, "bad_field", "comment.attachment_not_found");
    }
    if (!isPreviewableImageMime(attachment.mime_type)) {
      throw httpError(400, "bad_field", "comment.annotation_not_image");
    }
    const box = normalizeAnnotationBox({
      x: record.x,
      y: record.y,
      width: record.width,
      height: record.height,
    });
    if (!box) throw httpError(400, "bad_field", "comment.annotations_invalid");
    if (typeof record.note !== "string") throw httpError(400, "bad_field", "comment.annotations_invalid");
    const note = record.note.trim();
    if (!note || note.length > COMMENT_ANNOTATION_NOTE_MAX) {
      throw httpError(400, "bad_field", "comment.annotations_invalid");
    }
    return {
      id: String(index + 1),
      attachmentId: attachment.id,
      ...box,
      note,
    };
  });
}

export function parseCommentEntityRefs(
  store: FolioStore,
  taskId: string,
  value: unknown,
): CommentEntityRefDto[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > COMMENT_REFS_MAX) {
    throw httpError(400, "bad_field", "comment.refs_invalid");
  }
  if (value.length === 0) return [];
  const redactor = readRedactor(store);
  let criteria: ReturnType<typeof parseAcceptanceChecklist> | null = null;
  let artifactsById: Map<string, { id: string; label: string }> | null = null;
  const seen = new Set<string>();
  const result: CommentEntityRefDto[] = [];

  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw httpError(400, "bad_field", "comment.refs_invalid");
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.kind !== "string" || !isCommentEntityRefKind(record.kind)) {
      throw httpError(400, "bad_field", "comment.refs_invalid");
    }
    let resolved: CommentEntityRefDto;
    if (record.kind === "criterion") {
      const hasId = record.id !== undefined && record.id !== null;
      const hasIndex = record.index !== undefined && record.index !== null;
      if (!hasId && !hasIndex) throw httpError(400, "bad_field", "comment.refs_invalid");
      let itemKey: string | undefined;
      if (hasId) {
        if (typeof record.id !== "string" || !record.id.trim() || record.id.trim().length > 120) {
          throw httpError(400, "bad_field", "comment.refs_invalid");
        }
        itemKey = record.id.trim();
      }
      let index: number | undefined;
      if (hasIndex) {
        if (typeof record.index !== "number" || !Number.isInteger(record.index) || record.index < 1) {
          throw httpError(400, "bad_field", "comment.refs_invalid");
        }
        index = record.index;
      }
      if (!criteria) {
        const task = store.tasks.getTask(taskId);
        criteria = task ? parseAcceptanceChecklist(task.acceptance_criteria) : [];
      }
      const match = criteria.find((item) =>
        (itemKey === undefined || item.itemKey === itemKey)
        && (index === undefined || item.index === index),
      );
      if (!match) throw httpError(400, "bad_field", "comment.ref_not_found");
      resolved = {
        kind: "criterion",
        id: match.itemKey,
        label: truncateText(redactor.text(`#${match.index} ${match.text}`), COMMENT_REF_LABEL_MAX),
      };
    } else {
      if (typeof record.id !== "string" || !record.id.trim() || record.id.trim().length > 120) {
        throw httpError(400, "bad_field", "comment.refs_invalid");
      }
      const id = record.id.trim();
      if (record.kind === "stage_run") {
        const run = store.runs.getStageRun(id);
        if (!run || run.task_id !== taskId) throw httpError(400, "bad_field", "comment.ref_not_found");
        const stage = store.workflow.getTaskStage(run.task_stage_id);
        resolved = {
          kind: "stage_run",
          id: run.id,
          label: truncateText(redactor.text(`${stage?.name ?? run.task_stage_id} #${run.attempt}`), COMMENT_REF_LABEL_MAX),
        };
      } else if (record.kind === "artifact") {
        if (!artifactsById) {
          artifactsById = new Map(store.collaboration.listArtifacts(taskId).map((item) => [item.id, item]));
        }
        const artifact = artifactsById.get(id);
        if (!artifact) throw httpError(400, "bad_field", "comment.ref_not_found");
        resolved = {
          kind: "artifact",
          id: artifact.id,
          label: truncateText(redactor.text(artifact.label), COMMENT_REF_LABEL_MAX),
        };
      } else {
        const attachment = store.collaboration.getAttachment(id);
        if (!attachment || attachment.task_id !== taskId) {
          throw httpError(400, "bad_field", "comment.ref_not_found");
        }
        resolved = {
          kind: "attachment",
          id: attachment.id,
          label: truncateText(redactor.text(attachment.filename), COMMENT_REF_LABEL_MAX),
        };
      }
    }
    const dedupeKey = `${resolved.kind}:${resolved.id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(resolved);
  }
  return result;
}

export function redactCommentInputRecord(
  record: Record<string, unknown>,
  knownSecrets: readonly string[],
): void {
  if (typeof record.body === "string") record.body = redactSensitiveText(record.body, knownSecrets);
  if (typeof record.summary === "string") record.summary = redactSensitiveText(record.summary, knownSecrets);
  if (Array.isArray(record.items)) {
    record.items = record.items.map((item) => (
      item && typeof item === "object" && !Array.isArray(item) && typeof (item as Record<string, unknown>).text === "string"
        ? { ...(item as Record<string, unknown>), text: redactSensitiveText((item as Record<string, unknown>).text as string, knownSecrets) }
        : item
    ));
  }
  if (Array.isArray(record.imageAnnotations)) {
    record.imageAnnotations = record.imageAnnotations.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const entry = item as Record<string, unknown>;
      if (typeof entry.note !== "string") return item;
      const rawNote = entry.note;
      const redacted = redactSensitiveText(rawNote, knownSecrets);
      const note = rawNote.trim().length <= COMMENT_ANNOTATION_NOTE_MAX
        ? truncateText(redacted, COMMENT_ANNOTATION_NOTE_MAX)
        : redacted;
      return { ...entry, note };
    });
  }
}
