import { privateBriefAttachmentIds } from "../../domain/review-brief-attachments.js";
import { previewText } from "../../domain/task-history.js";
import type { ReadRedactor } from "../../read-redact.js";
import type { CommentRow } from "../../store/collaboration.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { presentComment, presentStageRun } from "../present.js";

type LinkedHistoryPrivacy = {
  attachmentIds: ReadonlySet<string> | undefined;
  commentIds: ReadonlySet<string> | undefined;
};

export function linkedHistoryPrivacy(store: FolioStore, taskId: string): LinkedHistoryPrivacy {
  const privateComments = store.collaboration.listInternalBriefCommentIds(taskId);
  return {
    attachmentIds: privateBriefAttachmentIds(store, taskId),
    commentIds: privateComments.length ? new Set(privateComments) : undefined,
  };
}

export function isLinkedCommentVisible(row: CommentRow): boolean {
  return row.internal_brief_id == null;
}

function hostOf(store: FolioStore, connectionId: string | null): string | null {
  return (connectionId ? store.connections.getConnection(connectionId)?.name : null) || null;
}

export function linkedAttachments(store: FolioStore, taskId: string, hidden = privateBriefAttachmentIds(store, taskId)) {
  const rows = store.collaboration.listAttachments(taskId);
  return hidden ? rows.filter(({ id }) => !hidden.has(id)) : rows;
}

export function countLinkedAttachments(store: FolioStore, taskId: string): number {
  const total = store.collaboration.countAttachments(taskId);
  if (total === 0) return 0;
  const hidden = privateBriefAttachmentIds(store, taskId);
  return hidden ? linkedAttachments(store, taskId, hidden).length : total;
}

export function commentView(store: FolioStore, row: CommentRow, full: boolean, redactor: ReadRedactor, privacy?: LinkedHistoryPrivacy) {
  const run = row.stage_run_id ? store.runs.getStageRun(row.stage_run_id) : null;
  const dto = presentComment(row, redactor);
  const hiddenAttachments = privacy?.attachmentIds;
  if (hiddenAttachments) {
    if (dto.attachmentIds) dto.attachmentIds = dto.attachmentIds.filter((id) => !hiddenAttachments.has(id));
    if (dto.imageAnnotations) dto.imageAnnotations = dto.imageAnnotations.filter(({ attachmentId }) => !hiddenAttachments.has(attachmentId));
    if (dto.refs) dto.refs = dto.refs.filter(({ kind, id }) => kind !== "attachment" || !hiddenAttachments.has(id));
    if (dto.attachmentIds?.length === 0) delete dto.attachmentIds;
    if (dto.imageAnnotations?.length === 0) delete dto.imageAnnotations;
    if (dto.refs?.length === 0) delete dto.refs;
  }
  const hiddenComments = privacy?.commentIds;
  if (hiddenComments) {
    if (dto.parentCommentId && hiddenComments.has(dto.parentCommentId)) {
      dto.parentCommentId = null;
      dto.targetItemId = null;
    }
    if (dto.resolvedByCommentId && hiddenComments.has(dto.resolvedByCommentId)) dto.resolvedByCommentId = null;
    if (dto.supersededByCommentId && hiddenComments.has(dto.supersededByCommentId)) dto.supersededByCommentId = null;
    for (const item of dto.items) {
      if (item.resolvedByCommentId && hiddenComments.has(item.resolvedByCommentId)) item.resolvedByCommentId = null;
    }
  }
  const { mentions, ...comment } = dto;
  const preview = full ? { text: comment.body, truncated: false, length: comment.body.length } : previewText(comment.body);
  return {
    ...comment, body: preview.text, ...(!preview.truncated && mentions ? { mentions } : {}),
    truncated: preview.truncated,
    bodyLength: preview.length,
    paseoAgentId: run?.paseo_agent_id ?? null,
    hostName: redactor.nullable(hostOf(store, run?.connection_id ?? null)),
  };
}

export function fieldPreview(value: string | null, full: boolean): { text: string | null; truncated: boolean; length: number | null } {
  if (value == null) return { text: null, truncated: false, length: null };
  if (full) return { text: value, truncated: false, length: value.length };
  return previewText(value);
}

export function namedRun(store: FolioStore, row: StageRunRow, full: boolean, redactor: ReadRedactor) {
  const stage = store.workflow.getTaskStage(row.task_stage_id);
  const presented = presentStageRun(row, redactor);
  const summary = fieldPreview(presented.deliverySummary, full);
  const error = fieldPreview(presented.error, full);
  const last = fieldPreview(presented.lastMessage, full);
  return {
    ...presented,
    deliverySummary: summary.text,
    error: error.text,
    lastMessage: last.text,
    truncated: summary.truncated || error.truncated || last.truncated,
    deliverySummaryLength: summary.length,
    errorLength: error.length,
    lastMessageLength: last.length,
    hostName: redactor.nullable(hostOf(store, row.connection_id)),
    stageName: stage ? redactor.text(stage.name) : row.task_stage_id,
  };
}
