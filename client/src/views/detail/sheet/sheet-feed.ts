import { GROUP_WINDOW_MS, type CommentRow } from "../comment-timeline-utils";
import { isInterimNarration } from "./sheet-format";
import type { SheetChatItem, SheetLocalItem, SheetTimelineController } from "./sheet-types";

export type SheetFeedBlock =
  | { kind: "commentGroup"; key: string; actorType: CommentRow["actorType"]; actorName: string; rows: CommentRow[] }
  | { kind: "pairedComment"; key: string; row: CommentRow; item: SheetChatItem }
  | { kind: "chat"; key: string; item: SheetChatItem }
  | { kind: "processGroup"; key: string; items: SheetChatItem[]; role: SheetChatItem["role"]; targetRunId: string | null; unprovenReason: string | null }
  | { kind: "local"; key: string; item: SheetLocalItem };

export type SheetChatBlock =
  | { kind: "chat"; key: string; item: SheetChatItem }
  | { kind: "processGroup"; key: string; items: SheetChatItem[]; role: SheetChatItem["role"]; targetRunId: string | null; unprovenReason: string | null };

type Timed =
  | { at: number; rank: number; order: number; kind: "comment"; row: CommentRow }
  | { at: number; rank: number; order: number; kind: "pairedComment"; row: CommentRow; item: SheetChatItem }
  | { at: number; rank: number; order: number; kind: "chat"; item: SheetChatItem }
  | { at: number; rank: number; order: number; kind: "local"; item: SheetLocalItem };

function timeOf(value: string | undefined | null): number {
  if (!value) return Number.NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function chatScopeKey(item: Pick<SheetChatItem, "role" | "targetRunId" | "unprovenReason">): string {
  return `${item.role}\0${item.targetRunId ?? ""}\0${item.unprovenReason ?? ""}`;
}

function isProcessKind(item: SheetChatItem): boolean {
  return item.entry.kind === "tool" || item.entry.kind === "reasoning";
}

function hasUpcomingProcessInRun(items: readonly SheetChatItem[], startIndex: number, scope: string): boolean {
  for (let i = startIndex; i < items.length; i += 1) {
    const candidate = items[i]!;
    if (chatScopeKey(candidate) !== scope) return false;
    if (isProcessKind(candidate)) return true;
    if (candidate.entry.kind === "assistant" && isInterimNarration(candidate.entry.text)) continue;
    return false;
  }
  return false;
}

function makeProcessBlock(items: SheetChatItem[]): SheetChatBlock {
  const first = items[0]!;
  return {
    kind: "processGroup",
    key: `proc:${first.key}:${items.length}`,
    items,
    role: first.role,
    targetRunId: first.targetRunId,
    unprovenReason: first.unprovenReason,
  };
}

/**
 * Collapses contiguous reasoning/tool steps (plus sandwiched short single-paragraph
 * interim assistant narration) within the same attribution scope into one process group.
 */
export function groupChatBlocks(items: readonly SheetChatItem[]): SheetChatBlock[] {
  const out: SheetChatBlock[] = [];
  let buffer: SheetChatItem[] = [];
  let bufferScope = "";

  const flush = () => {
    if (buffer.length === 0) return;
    out.push(makeProcessBlock(buffer));
    buffer = [];
    bufferScope = "";
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const scope = chatScopeKey(item);
    if (isProcessKind(item)) {
      if (buffer.length > 0 && bufferScope !== scope) flush();
      buffer.push(item);
      bufferScope = scope;
      continue;
    }
    const turn = item.entry.turnId?.trim() || "";
    if (
      buffer.length === 0
      && item.entry.kind === "assistant"
      && turn
      && isInterimNarration(item.entry.text)
    ) {
      const next = items[i + 1];
      if (next && chatScopeKey(next) === scope && (next.entry.turnId?.trim() || "") === turn && isProcessKind(next)) {
        buffer.push(item);
        bufferScope = scope;
        continue;
      }
    }
    if (
      buffer.length > 0
      && bufferScope === scope
      && item.entry.kind === "assistant"
      && isInterimNarration(item.entry.text)
      && hasUpcomingProcessInRun(items, i + 1, scope)
    ) {
      buffer.push(item);
      continue;
    }
    flush();
    out.push({ kind: "chat", key: `chat:${item.key}`, item });
  }
  flush();
  return out;
}

/**
 * Interleaves chat entries with Folio comments for the single sheet timeline.
 * Chat entries keep their canonical seq order; only the display position uses time.
 */
export function buildSheetFeed(
  rows: readonly CommentRow[],
  controller: Pick<SheetTimelineController, "activeItems" | "localItems">,
  allRows: readonly CommentRow[] = rows,
): SheetFeedBlock[] {
  const merged: Timed[] = [];
  const ids = new Set(controller.activeItems.flatMap((item) => item.commentId ? [item.commentId] : []));
  const matched = new Map<string, CommentRow>();
  if (ids.size > 0) for (const row of allRows) if (ids.has(row.commentId)) matched.set(row.commentId, row);
  const rendered = new Set<string>();
  let lastTime = 0;
  rows.forEach((row, index) => {
    if (matched.has(row.commentId)) return;
    const parsed = timeOf(row.at);
    if (Number.isFinite(parsed)) lastTime = parsed;
    merged.push({ at: Number.isFinite(parsed) ? parsed : lastTime, rank: 1, order: index, kind: "comment", row });
  });
  let chatTime = 0;
  controller.activeItems.forEach((item, index) => {
    const parsed = timeOf(item.entry.timestamp);
    if (Number.isFinite(parsed) && parsed >= chatTime) chatTime = parsed;
    const row = item.commentId ? matched.get(item.commentId) : undefined;
    if (row && item.commentId) {
      if (!rendered.has(item.commentId)) merged.push({ at: chatTime, rank: 0, order: index, kind: "pairedComment", row, item });
      rendered.add(item.commentId);
    } else {
      merged.push({ at: chatTime, rank: 0, order: index, kind: "chat", item });
    }
  });
  controller.localItems.filter((item) => item.source === "chat").forEach((item, index) => {
    const parsed = timeOf(item.at);
    merged.push({
      at: Number.isFinite(parsed) ? parsed : (chatTime || lastTime),
      rank: 2,
      order: index,
      kind: "local",
      item,
    });
  });
  merged.sort((left, right) => left.at - right.at || left.rank - right.rank || left.order - right.order);

  const blocks: SheetFeedBlock[] = [];
  let chatRun: SheetChatItem[] = [];
  const flushChatRun = () => {
    if (chatRun.length === 0) return;
    blocks.push(...groupChatBlocks(chatRun));
    chatRun = [];
  };

  for (const entry of merged) {
    if (entry.kind === "chat") {
      chatRun.push(entry.item);
      continue;
    }
    flushChatRun();
    if (entry.kind !== "comment") {
      blocks.push(entry.kind === "pairedComment"
        ? { kind: "pairedComment", key: `pair:${entry.item.key}`, row: entry.row, item: entry.item }
        : { kind: "local", key: `local:${entry.item.key}`, item: entry.item });
      continue;
    }
    const previous = blocks.at(-1);
    if (previous && previous.kind === "commentGroup"
      && previous.actorType === entry.row.actorType && previous.actorName === entry.row.actorName) {
      const last = previous.rows.at(-1)!;
      if (Date.parse(entry.row.at) - Date.parse(last.at) <= GROUP_WINDOW_MS) {
        previous.rows.push(entry.row);
        continue;
      }
    }
    blocks.push({
      kind: "commentGroup",
      key: `group:${entry.row.rowKey}`,
      actorType: entry.row.actorType,
      actorName: entry.row.actorName,
      rows: [entry.row],
    });
  }
  flushChatRun();
  return blocks;
}
