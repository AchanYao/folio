import { commentItemRef, commentRef, truncateText, COMMENT_SUMMARY_MAX } from "@shared/comment-semantics.js";
import type { CommentEntityRefDto, CommentImageAnnotationDto } from "@shared/dto/collaboration.js";
import type { CommentScope } from "@shared/vocab.js";
import type { CommentRow } from "../store/collaboration.js";
import type { FolioStore } from "../store/index.js";
import { redactCommentSummary, type ReadRedactor } from "../read-redact.js";
import { commentItems, commentHasOpenItems } from "./comments.js";
import {
  commentArtifactIds,
  commentAttachmentIds,
  commentEntityRefs,
  commentImageAnnotations,
} from "./comment-attachments.js";

const STAGE_CONTEXT_MEDIA_MAX = 10;
const STAGE_CONTEXT_ANNOTATIONS_PER_COMMENT_MAX = 5;
const STAGE_CONTEXT_ANNOTATIONS_GLOBAL_MAX = 20;
const STAGE_CONTEXT_ANNOTATION_NOTE_MAX = 120;
const STAGE_CONTEXT_REFS_MAX = 5;
const STAGE_CONTEXT_REF_LABEL_MAX = 80;

type BoundedCommentExtras = {
  attachmentIds?: string[];
  omittedAttachments?: number;
  artifactIds?: string[];
  omittedArtifacts?: number;
  annotations?: CommentImageAnnotationDto[];
  omittedAnnotations?: number;
  refs?: CommentEntityRefDto[];
  omittedRefs?: number;
};

function boundedCommentExtras(
  row: CommentRow,
  annotationBudget: { remaining: number },
  redactor: ReadRedactor,
): BoundedCommentExtras {
  const result: BoundedCommentExtras = {};
  const attachments = commentAttachmentIds(row);
  if (attachments.length > 0) {
    result.attachmentIds = attachments.slice(0, STAGE_CONTEXT_MEDIA_MAX);
    const omitted = attachments.length - result.attachmentIds.length;
    if (omitted > 0) result.omittedAttachments = omitted;
  }
  const artifacts = commentArtifactIds(row);
  if (artifacts.length > 0) {
    result.artifactIds = artifacts.slice(0, STAGE_CONTEXT_MEDIA_MAX);
    const omitted = artifacts.length - result.artifactIds.length;
    if (omitted > 0) result.omittedArtifacts = omitted;
  }
  const annotations = commentImageAnnotations(row);
  if (annotations.length > 0) {
    const allowed = Math.min(STAGE_CONTEXT_ANNOTATIONS_PER_COMMENT_MAX, annotationBudget.remaining);
    const shown = annotations.slice(0, allowed).map((item) => ({
      ...item,
      note: truncateText(redactor.text(item.note), STAGE_CONTEXT_ANNOTATION_NOTE_MAX),
    }));
    annotationBudget.remaining = Math.max(0, annotationBudget.remaining - shown.length);
    if (shown.length > 0) result.annotations = shown;
    const omitted = annotations.length - shown.length;
    if (omitted > 0) result.omittedAnnotations = omitted;
  }
  const refs = commentEntityRefs(row);
  if (refs.length > 0) {
    result.refs = refs.slice(0, STAGE_CONTEXT_REFS_MAX).map((item) => ({
      ...item,
      label: truncateText(redactor.text(item.label), STAGE_CONTEXT_REF_LABEL_MAX),
    }));
    const omitted = refs.length - result.refs.length;
    if (omitted > 0) result.omittedRefs = omitted;
  }
  return result;
}

function redactedSummary(row: CommentRow, redactor: ReadRedactor): string {
  return redactCommentSummary(row.summary, row.summary?.trim() ? "" : redactor.text(row.body), redactor);
}

export function buildStageCommentContext(
  store: FolioStore,
  taskId: string,
  stageId: string | null,
  redactor: ReadRedactor,
) {
  const rows = store.collaboration.listComments(taskId);
  const inScope = (row: CommentRow) => {
    const scope = row.scope ?? "task";
    if (scope === "task") return true;
    return scope === "stage" && stageId !== null && (row.scope_stage_id ?? null) === stageId;
  };
  type OpenEntry = {
    id: string; ref: string; itemId: string | null; kind: string; summary: string; parentRef: string | null;
    scope: CommentScope; scopeStageId: string | null; actorType: string; actorName: string; createdAt: string;
  } & BoundedCommentExtras;
  const decisionCandidates = rows
    .filter((row) => inScope(row) && (row.kind ?? "note") === "decision" && (row.status ?? null) !== "superseded")
    .sort(compareNewestFirst);
  const openRaw: Array<{ entry: Omit<OpenEntry, keyof BoundedCommentExtras>; row: CommentRow }> = [];
  for (const row of rows.filter(inScope).sort(compareNewestFirst)) {
    const seq = row.seq ?? null;
    if ((row.status ?? null) === "open") {
      openRaw.push({
        row,
        entry: {
          id: row.id, ref: commentRef(seq), itemId: null, kind: row.kind ?? "note",
          summary: redactedSummary(row, redactor), parentRef: null,
          scope: row.scope ?? "task", scopeStageId: row.scope_stage_id ?? null,
          actorType: row.actor_type, actorName: redactor.text(row.actor_name), createdAt: row.created_at,
        },
      });
    }
    for (const item of commentItems(row)) {
      if (item.status !== "open") continue;
      openRaw.push({
        row,
        entry: {
          id: row.id, ref: commentItemRef(seq, item.id), itemId: item.id, kind: item.kind,
          summary: truncateText(redactor.text(item.text), COMMENT_SUMMARY_MAX), parentRef: commentRef(seq),
          scope: row.scope ?? "task", scopeStageId: row.scope_stage_id ?? null,
          actorType: row.actor_type, actorName: redactor.text(row.actor_name), createdAt: row.created_at,
        },
      });
    }
  }
  const annotationBudget = { remaining: STAGE_CONTEXT_ANNOTATIONS_GLOBAL_MAX };
  const openFollowUps: OpenEntry[] = openRaw.slice(0, 15).map(({ entry, row }) => (
    entry.itemId === null
      ? { ...entry, ...boundedCommentExtras(row, annotationBudget, redactor) }
      : entry
  ));
  const activeDecisions = decisionCandidates.slice(0, 10).map((row) => ({
    id: row.id,
    ref: commentRef(row.seq ?? null),
    summary: redactedSummary(row, redactor),
    scope: row.scope ?? "task",
    scopeStageId: row.scope_stage_id ?? null,
    actorType: row.actor_type,
    actorName: redactor.text(row.actor_name),
    createdAt: row.created_at,
    ...boundedCommentExtras(row, annotationBudget, redactor),
  }));
  return {
    openCount: openRaw.length,
    activeDecisions,
    openFollowUps,
    omittedDecisions: Math.max(0, decisionCandidates.length - activeDecisions.length),
    omittedOpenFollowUps: Math.max(0, openRaw.length - openFollowUps.length),
    // Neutral boundary wording: stays valid when the host did not inject the Folio server.
    note: "Only active decisions and open follow-ups in the current scope are summarized here. Resolved, superseded, other-scope, and older discussion is omitted; read the full comment list when needed.",
  };
}

function compareNewestFirst(left: CommentRow, right: CommentRow): number {
  const byTime = right.created_at.localeCompare(left.created_at);
  if (byTime !== 0) return byTime;
  return (right.seq ?? 0) - (left.seq ?? 0);
}

export function selectContextComments(rows: CommentRow[], limit: number): CommentRow[] {
  if (rows.length <= limit) return rows.slice();
  const ranked = rows.map((row, index) => ({ row, index, priority: commentContextPriority(row) }));
  const chosen = new Set<number>();
  const byPriority = [...ranked].sort((left, right) => right.priority - left.priority || right.index - left.index);
  for (const item of byPriority) {
    if (chosen.size >= limit) break;
    chosen.add(item.index);
  }
  return ranked.filter((item) => chosen.has(item.index)).map((item) => item.row);
}

function commentContextPriority(row: CommentRow): number {
  const status = row.status ?? null;
  if (status === "open" || commentHasOpenItems(row)) return 3;
  if ((row.kind ?? "note") === "decision" && status !== "superseded") return 2;
  if (status === "addressed" || status === "superseded") return 0;
  return 1;
}

export function lowestPriorityCommentIndex(views: Array<{ kind?: string; status?: string | null; items?: Array<{ status: string }> }>): number {
  let best = 0;
  let bestRank = Number.POSITIVE_INFINITY;
  for (let index = 0; index < views.length; index += 1) {
    const view = views[index]!;
    const status = view.status ?? null;
    const hasOpen = status === "open" || (view.items ?? []).some((item) => item.status === "open");
    const rank = hasOpen ? 3 : (view.kind === "decision" && status !== "superseded") ? 2 : (status === "addressed" || status === "superseded") ? 0 : 1;
    if (rank < bestRank) {
      best = index;
      bestRank = rank;
    }
  }
  return best;
}
