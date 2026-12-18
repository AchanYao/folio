import { commentItemRef, commentRef, effectiveCommentSummary, truncateText, COMMENT_SUMMARY_MAX } from "@shared/comment-semantics.js";
import type { CommentScope } from "@shared/vocab.js";
import type { CommentRow } from "../store/collaboration.js";
import type { FolioStore } from "../store/index.js";
import { commentItems, commentHasOpenItems } from "./comments.js";

export function buildStageCommentContext(store: FolioStore, taskId: string, stageId: string | null) {
  const rows = store.collaboration.listComments(taskId);
  const inScope = (row: CommentRow) => {
    const scope = row.scope ?? "task";
    if (scope === "task") return true;
    return scope === "stage" && stageId !== null && (row.scope_stage_id ?? null) === stageId;
  };
  type OpenEntry = {
    id: string; ref: string; itemId: string | null; kind: string; summary: string; parentRef: string | null;
    scope: CommentScope; scopeStageId: string | null; actorType: string; actorName: string; createdAt: string;
  };
  const decisionCandidates = rows
    .filter((row) => inScope(row) && (row.kind ?? "note") === "decision" && (row.status ?? null) !== "superseded")
    .sort(compareNewestFirst);
  const openEntries: OpenEntry[] = [];
  for (const row of rows.filter(inScope).sort(compareNewestFirst)) {
    const seq = row.seq ?? null;
    if ((row.status ?? null) === "open") {
      openEntries.push({
        id: row.id, ref: commentRef(seq), itemId: null, kind: row.kind ?? "note",
        summary: effectiveCommentSummary(row.summary, row.body), parentRef: null,
        scope: row.scope ?? "task", scopeStageId: row.scope_stage_id ?? null,
        actorType: row.actor_type, actorName: row.actor_name, createdAt: row.created_at,
      });
    }
    for (const item of commentItems(row)) {
      if (item.status !== "open") continue;
      openEntries.push({
        id: row.id, ref: commentItemRef(seq, item.id), itemId: item.id, kind: item.kind,
        summary: truncateText(item.text, COMMENT_SUMMARY_MAX), parentRef: commentRef(seq),
        scope: row.scope ?? "task", scopeStageId: row.scope_stage_id ?? null,
        actorType: row.actor_type, actorName: row.actor_name, createdAt: row.created_at,
      });
    }
  }
  const activeDecisions = decisionCandidates.slice(0, 10).map((row) => ({
    id: row.id,
    ref: commentRef(row.seq ?? null),
    summary: effectiveCommentSummary(row.summary, row.body),
    scope: row.scope ?? "task",
    scopeStageId: row.scope_stage_id ?? null,
    actorType: row.actor_type,
    actorName: row.actor_name,
    createdAt: row.created_at,
  }));
  const openFollowUps = openEntries.slice(0, 15);
  return {
    openCount: openEntries.length,
    activeDecisions,
    openFollowUps,
    omittedDecisions: Math.max(0, decisionCandidates.length - activeDecisions.length),
    omittedOpenFollowUps: Math.max(0, openEntries.length - openFollowUps.length),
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
