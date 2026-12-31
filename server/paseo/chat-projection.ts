import type { ChatBinding, ChatCursor, ChatEntry, ChatEntryImageDto, ChatFrame, ChatPage, ChatRetirement } from "@shared/dto/stage-chat.js";

export type TimelineItem = {
  type?: unknown;
  text?: unknown;
  clientMessageId?: unknown;
  messageId?: unknown;
  attachments?: unknown;
  images?: unknown;
  message?: unknown;
  name?: unknown;
  detail?: unknown;
  mcp?: unknown;
  items?: unknown;
  status?: unknown;
  trigger?: unknown;
  fromProvider?: unknown;
  toProvider?: unknown;
  kind?: unknown;
};

export type RawTimelineEntry = {
  item?: TimelineItem | null;
  timestamp?: unknown;
  turnId?: unknown;
  seq?: unknown;
  seqStart?: unknown;
  seqEnd?: unknown;
  sourceSeqRanges?: ReadonlyArray<{ startSeq?: unknown; endSeq?: unknown }> | null;
};

export type RawTimelinePage = {
  agentId?: unknown;
  agent?: { id?: unknown; archivedAt?: unknown } | null;
  epoch?: unknown;
  reset?: unknown;
  staleCursor?: unknown;
  gap?: unknown;
  window?: { minSeq?: unknown; maxSeq?: unknown; nextSeq?: unknown } | null;
  startCursor?: { epoch?: unknown; seq?: unknown } | null;
  endCursor?: { epoch?: unknown; seq?: unknown } | null;
  hasOlder?: unknown;
  hasNewer?: unknown;
  retirements?: ReadonlyArray<{ retireFromSeq?: unknown; seq?: unknown }> | null;
  entries?: ReadonlyArray<RawTimelineEntry> | null;
  error?: unknown;
};

export type RawTimelineEvent = {
  agentId?: unknown;
  subscriptionId?: unknown;
  timestamp?: unknown;
  seq?: unknown;
  epoch?: unknown;
  event?: {
    type?: unknown;
    item?: TimelineItem | null;
    turnId?: unknown;
    timestamp?: unknown;
    provider?: unknown;
    epoch?: unknown;
    seq?: unknown;
    retireFromSeq?: unknown;
    error?: unknown;
  } | null;
};

export type TimelineSubscription = { ready: Promise<void>; release(): Promise<void> };

export type TimelineHandle = {
  refetch(options: {
    direction: "tail" | "before" | "after";
    cursor?: ChatCursor;
    limit: number;
    projection?: "projected" | "canonical";
    wholeTurns?: boolean;
  }): Promise<RawTimelinePage>;
  subscribe(handler: (event: RawTimelineEvent) => void): TimelineSubscription;
};

export type LiveTimelineOptions = {
  binding: ChatBinding;
  timeline: TimelineHandle;
  isValid: () => boolean;
  isCurrentRun: () => boolean;
  signal: AbortSignal;
  after?: ChatCursor | null;
  redact?: (value: string) => string;
  invalidReason?: () => string;
  onConnectionSignal?: (listener: () => void) => () => void;
};

export type ChatFrameBody =
  | { type: "snapshot" | "page"; page: ChatPage }
  | { type: "reset"; page: ChatPage; reason: string }
  | { type: "entry"; epoch: string; entry: ChatEntry }
  | { type: "rewind"; epoch: string; retirement: ChatRetirement }
  | { type: "closed"; reason: string };

export type FrameQueue = { items: ChatFrame[]; done: boolean; wake: (() => void) | null };

export function pushFrame(queue: FrameQueue, frame: ChatFrame): void {
  if (queue.done) return;
  queue.items.push(frame);
  const wake = queue.wake;
  queue.wake = null;
  wake?.();
}

export function endFrameQueue(queue: FrameQueue): void {
  queue.done = true;
  const wake = queue.wake;
  queue.wake = null;
  wake?.();
}

const identityRedact = (value: string): string => value;
const TOOL_TEXT_MAX = 512;
const STATUS_TEXT_MAX = 1000;

export function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function recordField(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return nonEmptyString(record[key]);
}

function toolSummary(item: TimelineItem): { name: string; summary: string } {
  const name = nonEmptyString(item.name) ?? "tool";
  const detail = item.detail && typeof item.detail === "object" ? item.detail as Record<string, unknown> : {};
  const type = nonEmptyString(detail.type);
  let summary: string;
  if (type === "shell") summary = recordField(detail, "command") ?? "";
  else if (type === "read" || type === "edit" || type === "write") summary = recordField(detail, "filePath") ?? "";
  else if (type === "fetch") summary = recordField(detail, "url") ?? "";
  else if (type === "search") summary = recordField(detail, "query") ?? "";
  else if (type === "worktree_setup") summary = recordField(detail, "worktreePath") ?? "";
  else if (type === "sub_agent") summary = recordField(detail, "description") ?? "";
  else if (type === "plain_text") summary = recordField(detail, "label") ?? recordField(detail, "text") ?? "";
  else if (type === "plan") summary = recordField(detail, "text") ?? "";
  else {
    const server = recordField(item.mcp, "server");
    const tool = recordField(item.mcp, "tool");
    summary = server && tool ? `${server}/${tool}` : tool ?? "";
  }
  return { name, summary };
}

function projectSafeImages(item: TimelineItem, redact: (value: string) => string): ChatEntryImageDto[] | undefined {
  const out: ChatEntryImageDto[] = [];
  const attachments = Array.isArray(item.attachments) ? item.attachments : [];
  for (const att of attachments) {
    if (!att || typeof att !== "object" || Array.isArray(att)) continue;
    const rec = att as Record<string, unknown>;
    if (rec.type !== "uploaded_file") continue;
    const id = nonEmptyString(rec.id);
    const fileName = nonEmptyString(rec.fileName);
    const mimeType = nonEmptyString(rec.mimeType);
    const size = nonNegativeInt(rec.size);
    if (!id || !fileName || !mimeType || size === null) continue;
    const isImage = rec.role === "image" || mimeType.toLowerCase().startsWith("image/");
    if (!isImage) continue;
    out.push({ id, fileName: redact(fileName), mimeType, size });
  }
  return out.length > 0 ? out : undefined;
}

function projectItem(
  item: TimelineItem,
  redact: (value: string) => string,
): { kind: ChatEntry["kind"]; text: string; clientMessageId?: string; messageId?: string; images?: ChatEntryImageDto[] } {
  const type = nonEmptyString(item.type) ?? "";
  if (type === "user_message") {
    const clientMessageId = nonEmptyString(item.clientMessageId);
    const messageId = nonEmptyString(item.messageId);
    const images = projectSafeImages(item, redact);
    return {
      kind: "user",
      text: redact(typeof item.text === "string" ? item.text : ""),
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(images ? { images } : {}),
    };
  }
  if (type === "assistant_message") {
    const messageId = nonEmptyString(item.messageId);
    return {
      kind: "assistant",
      text: redact(typeof item.text === "string" ? item.text : ""),
      ...(messageId ? { messageId } : {}),
    };
  }
  if (type === "reasoning") return { kind: "reasoning", text: redact(typeof item.text === "string" ? item.text : "") };
  if (type === "tool_call") {
    const { name, summary } = toolSummary(item);
    const safe = redact(summary ? `${name}: ${summary}` : name);
    return { kind: "tool", text: clipText(safe.replace(/\s+/g, " ").trim(), TOOL_TEXT_MAX) };
  }
  if (type === "error" || type === "notification") {
    return { kind: "status", text: redact(typeof item.message === "string" ? item.message : "") };
  }
  if (type === "todo") {
    const entries = Array.isArray(item.items) ? item.items : [];
    const lines = entries
      .map((entry) => recordField(entry, "text"))
      .filter((line): line is string => line !== null);
    return { kind: "status", text: clipText(redact(lines.join("\n")), STATUS_TEXT_MAX) };
  }
  if (type === "provider_switch") {
    const from = nonEmptyString(item.fromProvider) ?? "";
    const to = nonEmptyString(item.toProvider) ?? "";
    return { kind: "status", text: clipText(redact(`${from} → ${to}`.trim()), STATUS_TEXT_MAX) };
  }
  if (type === "compaction") return { kind: "status", text: clipText(redact(nonEmptyString(item.trigger) ?? "compaction"), STATUS_TEXT_MAX) };
  if (type === "plugin") return { kind: "status", text: clipText(redact(nonEmptyString(item.kind) ?? "plugin"), STATUS_TEXT_MAX) };
  return { kind: "status", text: "" };
}

function projectRanges(
  entry: RawTimelineEntry,
  seqStart: number,
  seqEnd: number,
): { startSeq: number; endSeq: number }[] {
  const ranges: { startSeq: number; endSeq: number }[] = [];
  if (Array.isArray(entry.sourceSeqRanges)) {
    for (const range of entry.sourceSeqRanges) {
      const startSeq = nonNegativeInt(range?.startSeq);
      const endSeq = nonNegativeInt(range?.endSeq);
      if (startSeq === null || endSeq === null || endSeq < startSeq) continue;
      ranges.push({ startSeq, endSeq });
    }
  }
  return ranges.length > 0 ? ranges : [{ startSeq: seqStart, endSeq: seqEnd }];
}

export function projectChatEntry(entry: RawTimelineEntry, redact: (value: string) => string = identityRedact): ChatEntry | null {
  const seqEnd = nonNegativeInt(entry.seqEnd) ?? nonNegativeInt(entry.seq);
  const seqStart = nonNegativeInt(entry.seqStart) ?? seqEnd;
  if (seqEnd === null || seqStart === null || !entry.item || typeof entry.item !== "object") return null;
  const projected = projectItem(entry.item, redact);
  const timestamp = nonEmptyString(entry.timestamp) ?? "";
  const turnId = typeof entry.turnId === "string" ? entry.turnId : null;
  return {
    seq: seqEnd,
    ...(seqStart !== seqEnd ? { startSeq: seqStart } : {}),
    sourceSeqRanges: projectRanges(entry, seqStart, seqEnd),
    turnId,
    kind: projected.kind,
    text: projected.text,
    timestamp,
    ...(projected.clientMessageId ? { clientMessageId: projected.clientMessageId } : {}),
    ...(projected.messageId ? { messageId: projected.messageId } : {}),
    ...(projected.images ? { images: projected.images } : {}),
  };
}

export function projectChatPage(raw: RawTimelinePage, redact: (value: string) => string = identityRedact): ChatPage {
  const epoch = nonEmptyString(raw.epoch) ?? "";
  const window = raw.window && typeof raw.window === "object"
    ? {
      minSeq: nonNegativeInt(raw.window.minSeq) ?? 0,
      maxSeq: nonNegativeInt(raw.window.maxSeq) ?? 0,
      nextSeq: nonNegativeInt(raw.window.nextSeq) ?? 0,
    }
    : { minSeq: 0, maxSeq: 0, nextSeq: 0 };
  const cursor = (value: RawTimelinePage["startCursor"]): ChatCursor | null => {
    if (!value || typeof value !== "object") return null;
    const seq = nonNegativeInt(value.seq);
    return seq === null ? null : { epoch: nonEmptyString(value.epoch) ?? epoch, seq };
  };
  const retirements: ChatRetirement[] = [];
  if (Array.isArray(raw.retirements)) {
    for (const retirement of raw.retirements) {
      const retireFromSeq = nonNegativeInt(retirement?.retireFromSeq);
      const seq = nonNegativeInt(retirement?.seq);
      if (retireFromSeq !== null && seq !== null) retirements.push({ retireFromSeq, seq });
    }
  }
  const entries: ChatEntry[] = [];
  if (Array.isArray(raw.entries)) {
    for (const entry of raw.entries) {
      const projected = entry && typeof entry === "object" ? projectChatEntry(entry, redact) : null;
      if (projected) entries.push(projected);
    }
  }
  return {
    epoch,
    window,
    startCursor: cursor(raw.startCursor),
    endCursor: cursor(raw.endCursor),
    hasOlder: raw.hasOlder === true,
    hasNewer: raw.hasNewer === true,
    gap: raw.gap === true,
    staleCursor: raw.staleCursor === true,
    reset: raw.reset === true,
    retirements,
    entries,
  };
}

export function isArchivedTimelineAgent(raw: RawTimelinePage): boolean {
  return nonEmptyString(raw.agent?.archivedAt) !== null;
}

export function projectLiveEntry(raw: RawTimelineEvent, seq: number, redact: (value: string) => string = identityRedact): ChatEntry | null {
  const event = raw.event;
  if (!event || event.type !== "timeline" || !event.item || typeof event.item !== "object") return null;
  const projected = projectItem(event.item, redact);
  const timestamp = nonEmptyString(raw.timestamp) ?? nonEmptyString(event.timestamp) ?? new Date().toISOString();
  const turnId = typeof event.turnId === "string" ? event.turnId : null;
  return {
    seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    turnId,
    kind: projected.kind,
    text: projected.text,
    timestamp,
    ...(projected.clientMessageId ? { clientMessageId: projected.clientMessageId } : {}),
    ...(projected.messageId ? { messageId: projected.messageId } : {}),
    ...(projected.images ? { images: projected.images } : {}),
  };
}

const retargetListeners = new Map<string, Set<() => void>>();

/** Narrow per-connection signal for committed connection retargets and deletions. */
export function notifyConnectionRetarget(connectionId: string): void {
  const listeners = retargetListeners.get(connectionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* A dead stream must not block the connection write. */ }
  }
}

export function onConnectionRetarget(connectionId: string, listener: () => void): () => void {
  let listeners = retargetListeners.get(connectionId);
  if (!listeners) {
    listeners = new Set();
    retargetListeners.set(connectionId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = retargetListeners.get(connectionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) retargetListeners.delete(connectionId);
  };
}

export function tailCoverage(page: ChatPage): ChatCursor | null {
  if (!page.epoch) return null;
  if (page.endCursor) return page.endCursor.epoch === page.epoch ? page.endCursor : null;
  if (page.entries.length === 0 && !page.hasNewer) return { epoch: page.epoch, seq: page.window.maxSeq };
  return null;
}

export function afterCoverage(page: ChatPage, cursor: ChatCursor): { cursor: ChatCursor } | { fallback: string } {
  if (!page.epoch || page.epoch !== cursor.epoch) return { fallback: "epoch_changed" };
  if (page.staleCursor) return { fallback: "stale_cursor" };
  if (page.gap) return { fallback: "gap" };
  if (page.reset) return { fallback: "reset" };
  if (page.endCursor) {
    if (page.endCursor.epoch !== page.epoch) return { fallback: "epoch_changed" };
    if (page.endCursor.seq < cursor.seq) return { fallback: "non_advancing_cursor" };
    if (page.endCursor.seq === cursor.seq && (page.hasNewer || page.entries.length > 0)) {
      return { fallback: "non_advancing_cursor" };
    }
    return { cursor: { epoch: page.epoch, seq: page.endCursor.seq } };
  }
  if (page.entries.length === 0 && !page.hasNewer) {
    return { cursor: { epoch: page.epoch, seq: Math.max(cursor.seq, page.window.maxSeq) } };
  }
  return { fallback: "non_advancing_cursor" };
}
