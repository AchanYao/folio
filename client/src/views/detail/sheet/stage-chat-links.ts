import type { CommentDto } from "@shared/dto/collaboration";
import type { ChatBinding, ChatEntry } from "@shared/dto/stage-chat";
import {
  isReuseAnchorEntry, linkCommentRoutes, parseFolioChatClientId, type SessionAttribution,
} from "./stage-chat-attribution";
import {
  commentDeliveries, entryDeliveryKey, runBinding, sameBinding, sessionKey, type SheetRun,
} from "./stage-chat-types";
import type { HistoryState } from "./sheet-stage-folds";
import type { SheetChatItem } from "./sheet-types";

export type RouteLinks = {
  linkedCommentIds: Set<string>;
  pairedCommentIds: Set<string>;
  commentTargetRunIds: Map<string, string>;
  hiddenBySession: Map<string, Set<number>>;
  commentBySeqBySession: Map<string, Map<number, string>>;
};

/** Exact 4-tuple comment/chat links, scoped by session binding and exact seq + comment ID. */
export function buildRouteLinks({
  comments, runs, activeBinding, activeEntries, historyBySession,
}: {
  comments: CommentDto[];
  runs: SheetRun[];
  activeBinding: ChatBinding | null;
  activeEntries: ChatEntry[];
  historyBySession: Record<string, HistoryState>;
}): RouteLinks {
  const linkedCommentIds = new Set<string>();
  const pairedCommentIds = new Set<string>();
  const commentTargetRunIds = new Map<string, string>();
  const hiddenBySession = new Map<string, Set<number>>();
  const commentBySeqBySession = new Map<string, Map<number, string>>();
  for (const comment of comments) {
    const deliveries = commentDeliveries(comment);
    if (deliveries.length > 0) linkedCommentIds.add(comment.id);
    for (const delivery of deliveries) {
      const parsed = parseFolioChatClientId(delivery.messageId);
      if (!parsed) continue;
      const target = runs.find((run) => run.id === parsed.runId && sameBinding(runBinding(run), delivery));
      if (target) {
        commentTargetRunIds.set(comment.id, target.id);
        break;
      }
    }
  }
  const scan = (binding: ChatBinding, entries: ChatEntry[]) => {
    if (entries.length === 0) return;
    const key = sessionKey(binding);
    const result = linkCommentRoutes(comments, entries, binding);
    hiddenBySession.set(key, result.hiddenChatSeqs);
    const bySeq = new Map<number, string>();
    for (const link of result.links) {
      if (link.chatSeq === null) continue;
      pairedCommentIds.add(link.commentId);
      if (!bySeq.has(link.chatSeq)) bySeq.set(link.chatSeq, link.commentId);
    }
    commentBySeqBySession.set(key, bySeq);
  };
  if (activeBinding) scan(activeBinding, activeEntries);
  for (const history of Object.values(historyBySession)) {
    if (history.binding) scan(history.binding, history.entries);
  }
  return { linkedCommentIds, pairedCommentIds, commentTargetRunIds, hiddenBySession, commentBySeqBySession };
}

/**
 * Active-session feed: entries attributed to the active run, late targets inside its window, and
 * unproven records. A proven comment pair stays visible at its native seq through `commentId`
 * (never duplicated as both comment card and chat row); folds still hide proven pairs.
 */
export function buildActiveChatItems({
  activeBinding, activeRunId, entries, attribution, links,
}: {
  activeBinding: ChatBinding | null;
  activeRunId: string | null;
  entries: ChatEntry[];
  attribution: SessionAttribution | null;
  links: RouteLinks;
}): SheetChatItem[] {
  if (!activeBinding || !attribution || !activeRunId) return [];
  const activeKey = sessionKey(activeBinding);
  const hidden = links.hiddenBySession.get(activeKey) ?? new Set<number>();
  const commentBySeq = links.commentBySeqBySession.get(activeKey);
  const items: SheetChatItem[] = [];
  for (const entry of entries) {
    if (isReuseAnchorEntry(entry)) continue;
    if (!entry.text.trim() && entry.kind === "status") continue;
    const proof = attribution.bySeq.get(entry.seq);
    if (!proof) continue;
    let commentId: string | undefined;
    if (hidden.has(entry.seq)) {
      commentId = commentBySeq?.get(entry.seq);
      if (!commentId) continue;
    }
    let role: SheetChatItem["role"];
    let targetRunId: string | null = null;
    let windowRunId: string | null = null;
    let unprovenReason: string | null = null;
    if (proof.kind === "run") {
      if (proof.runId !== activeRunId) continue;
      role = "active";
      targetRunId = proof.runId;
      windowRunId = proof.runId;
    } else if (proof.kind === "late-target") {
      if (proof.windowRunId !== activeRunId) continue;
      role = "late";
      targetRunId = proof.runId;
      windowRunId = proof.windowRunId;
    } else {
      role = "unproven";
      unprovenReason = proof.reason;
    }
    const item: SheetChatItem = { key: `chat:${activeRunId}:${entry.seq}`, entry, role, targetRunId, windowRunId, unprovenReason };
    if (commentId) item.commentId = commentId;
    items.push(item);
  }
  return items;
}

export function buildKnownDeliveryKeys(
  activeBinding: ChatBinding | null,
  activeEntries: readonly ChatEntry[],
  historyBySession: Record<string, HistoryState>,
): Set<string> {
  const keys = new Set<string>();
  if (activeBinding) {
    for (const entry of activeEntries) {
      const key = entryDeliveryKey(activeBinding, entry);
      if (key) keys.add(key);
    }
  }
  for (const history of Object.values(historyBySession)) {
    if (!history.binding) continue;
    for (const entry of history.entries) {
      const key = entryDeliveryKey(history.binding, entry);
      if (key) keys.add(key);
    }
  }
  return keys;
}
