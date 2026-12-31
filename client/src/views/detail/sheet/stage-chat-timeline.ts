import type {
  ChatBinding, ChatCursor, ChatEntry, ChatFrame, ChatPage, ChatRetirement, ChatTimeline,
} from "@shared/dto/stage-chat";

export type ChatSeqSpan = { start: number; end: number };

export type ChatTimelineState = {
  epoch: string | null;
  entries: ChatEntry[];
  window: ChatPage["window"] | null;
  startCursor: ChatCursor | null;
  endCursor: ChatCursor | null;
  hasOlder: boolean;
  hasNewer: boolean;
  /** Highest canonical seq covered by committed entries or an accepted retirement. */
  watermark: number;
  /** Explicit reason for the last authoritative reset, if any. */
  resetReason: string | null;
};

export type FrameApply = { state: ChatTimelineState; stale: boolean; gap: boolean };

export type AvailableChatTimeline = Extract<ChatTimeline, { available: true }>;

export function createChatTimelineState(): ChatTimelineState {
  return {
    epoch: null, entries: [], window: null, startCursor: null, endCursor: null,
    hasOlder: false, hasNewer: false, watermark: 0, resetReason: null,
  };
}

export function timelineBindingOf(timeline: ChatTimeline): ChatBinding | null {
  return timeline.available
    ? { connectionId: timeline.connectionId, endpointGeneration: timeline.endpointGeneration, agentId: timeline.agentId }
    : null;
}

export function timelinePageOf(timeline: AvailableChatTimeline): ChatPage {
  return {
    epoch: timeline.epoch, window: timeline.window, startCursor: timeline.startCursor, endCursor: timeline.endCursor,
    hasOlder: timeline.hasOlder, hasNewer: timeline.hasNewer, gap: timeline.gap, staleCursor: timeline.staleCursor,
    reset: timeline.reset, retirements: timeline.retirements, entries: timeline.entries,
  };
}

export function frameBindingOf(frame: ChatFrame): ChatBinding {
  return { connectionId: frame.connectionId, endpointGeneration: frame.endpointGeneration, agentId: frame.agentId };
}

function cleanRange(range: ChatSeqSpan): ChatSeqSpan | null {
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  const start = Math.floor(range.start);
  const end = Math.floor(range.end);
  return end >= start ? { start, end } : null;
}

export function mergeRanges(ranges: readonly ChatSeqSpan[]): ChatSeqSpan[] {
  const cleaned = ranges.map(cleanRange).filter((range): range is ChatSeqSpan => range !== null);
  cleaned.sort((left, right) => left.start - right.start || left.end - right.end);
  const out: ChatSeqSpan[] = [];
  for (const range of cleaned) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end + 1) {
      if (range.end > last.end) last.end = range.end;
    } else {
      out.push({ ...range });
    }
  }
  return out;
}

/** Real (possibly disjoint) source coverage ranges for one entry; never an envelope. */
export function entryRanges(entry: ChatEntry): ChatSeqSpan[] {
  const raw = (entry.sourceSeqRanges ?? []).map((range) => ({ start: range.startSeq, end: range.endSeq }));
  const valid = mergeRanges(raw);
  if (valid.length > 0) return valid;
  const startSeq = entry.startSeq ?? entry.seq;
  return mergeRanges([{ start: Math.min(entry.seq, startSeq), end: Math.max(entry.seq, startSeq) }]);
}

/** Envelope of an entry's real ranges (window membership and max bound only). */
export function entryCoverage(entry: ChatEntry): ChatSeqSpan {
  const ranges = entryRanges(entry);
  return { start: ranges[0]!.start, end: ranges[ranges.length - 1]!.end };
}

export function spansOverlap(left: ChatSeqSpan, right: ChatSeqSpan): boolean {
  return left.start <= right.end && left.end >= right.start;
}

export function coversSpan(outer: ChatSeqSpan, inner: ChatSeqSpan): boolean {
  return outer.start <= inner.start && outer.end >= inner.end;
}

export function rangesOverlap(left: readonly ChatSeqSpan[], right: readonly ChatSeqSpan[]): boolean {
  return left.some((one) => right.some((other) => spansOverlap(one, other)));
}

/** True only when every covered seq of inner lies inside outer's real (merged) ranges. */
export function rangesCover(outer: readonly ChatSeqSpan[], inner: readonly ChatSeqSpan[]): boolean {
  const merged = mergeRanges(outer);
  return mergeRanges(inner).every((part) => {
    let cursor = part.start;
    for (const range of merged) {
      if (range.end < cursor) continue;
      if (range.start > cursor) return false;
      if (range.end >= part.end) return true;
      cursor = range.end + 1;
    }
    return false;
  });
}

export function subtractRanges(ranges: readonly ChatSeqSpan[], remove: readonly ChatSeqSpan[]): ChatSeqSpan[] {
  let current = mergeRanges(ranges);
  for (const cut of mergeRanges(remove)) {
    const next: ChatSeqSpan[] = [];
    for (const range of current) {
      if (cut.end < range.start || cut.start > range.end) {
        next.push(range);
        continue;
      }
      if (cut.start > range.start) next.push({ start: range.start, end: cut.start - 1 });
      if (cut.end < range.end) next.push({ start: cut.end + 1, end: range.end });
    }
    current = mergeRanges(next);
  }
  return current;
}

function sameRanges(left: readonly ChatSeqSpan[], right: readonly ChatSeqSpan[]): boolean {
  return left.length === right.length && left.every((range, index) => range.start === right[index]!.start && range.end === right[index]!.end);
}

function withRanges(entry: ChatEntry, ranges: ChatSeqSpan[]): ChatEntry {
  return {
    ...entry,
    startSeq: ranges[0]!.start,
    sourceSeqRanges: ranges.map((range) => ({ startSeq: range.start, endSeq: range.end })),
  };
}

function sortEntries(entries: ChatEntry[]): ChatEntry[] {
  return entries.sort((left, right) => {
    if (left.seq !== right.seq) return left.seq - right.seq;
    return entryRanges(left)[0]!.start - entryRanges(right)[0]!.start;
  });
}

/**
 * Coverage-aware projection merge on real source ranges: disjoint ranges such as {2,4}
 * never swallow an entry at 3; overlapping ranges replace only the covered parts.
 */
export function mergeChatEntries(existing: readonly ChatEntry[], incoming: readonly ChatEntry[], incomingWins: boolean): ChatEntry[] {
  let result = [...existing];
  for (const next of incoming) {
    const nextRanges = entryRanges(next);
    const overlapping = result.filter((current) => rangesOverlap(entryRanges(current), nextRanges));
    if (overlapping.length === 0) {
      result.push(next);
      continue;
    }
    if (!incomingWins) {
      // Earlier pages lose on overlap but must keep any uncovered leading ranges with corrected projection metadata.
      const covered = result.flatMap((current) => entryRanges(current));
      const uncovered = subtractRanges(nextRanges, covered);
      if (uncovered.length === 0) continue;
      const trimmed = withRanges(next, uncovered);
      result.push({ ...trimmed, seq: uncovered[uncovered.length - 1]!.end });
      continue;
    }
    // Keep a strictly wider existing projection; equal coverage is replaced by the fresh projection.
    if (overlapping.some((current) => {
      const currentRanges = entryRanges(current);
      return rangesCover(currentRanges, nextRanges) && !rangesCover(nextRanges, currentRanges);
    })) continue;
    const remaining: ChatEntry[] = [];
    for (const current of result) {
      const currentRanges = entryRanges(current);
      if (!rangesOverlap(currentRanges, nextRanges)) {
        remaining.push(current);
        continue;
      }
      if (rangesCover(nextRanges, currentRanges)) continue;
      const trimmed = subtractRanges(currentRanges, nextRanges);
      if (trimmed.length > 0) remaining.push(withRanges(current, trimmed));
    }
    remaining.push(next);
    result = remaining;
  }
  return sortEntries(result);
}

export function applyRetirements(entries: readonly ChatEntry[], retirements: readonly ChatRetirement[] | undefined): ChatEntry[] {
  if (!retirements?.length) return [...entries];
  const removals = mergeRanges(
    retirements.filter((retirement) => retirement.retireFromSeq < retirement.seq)
      .map((retirement) => ({ start: retirement.retireFromSeq, end: retirement.seq - 1 })),
  );
  if (removals.length === 0) return [...entries];
  const out: ChatEntry[] = [];
  for (const entry of entries) {
    const original = entryRanges(entry);
    const trimmed = subtractRanges(original, removals);
    if (trimmed.length === 0) continue;
    out.push(sameRanges(original, trimmed) ? entry : withRanges(entry, trimmed));
  }
  return out;
}

/** Canonical cursor advance from a fetched page: server endCursor, or a provable empty terminal bound. */
export function pageAdvanceSeq(page: ChatPage, direction: "tail" | "before" | "after"): number | null {
  if (page.endCursor && Number.isFinite(page.endCursor.seq)) return page.endCursor.seq;
  if (page.entries.length === 0 && !page.hasNewer) {
    if (direction === "tail") return page.window?.maxSeq ?? 0;
    if (direction === "after") return page.window?.maxSeq ?? null;
  }
  return null;
}

export function applySnapshot(page: ChatPage, resetReason: string | null = null): ChatTimelineState {
  const entries = mergeChatEntries([], page.entries, true);
  const endSeq = page.endCursor?.seq;
  const watermark = endSeq ?? (page.entries.length === 0 && !page.hasNewer ? page.window?.maxSeq ?? 0 : 0);
  return {
    epoch: page.epoch,
    entries,
    window: page.window,
    startCursor: page.startCursor,
    endCursor: page.endCursor ?? (watermark > 0 ? { epoch: page.epoch, seq: watermark } : null),
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
    watermark,
    resetReason,
  };
}

export function applyChatPage(state: ChatTimelineState, page: ChatPage, mode: "append" | "prepend"): ChatTimelineState {
  if (state.epoch !== null && page.epoch !== state.epoch) return state;
  if (page.reset || page.staleCursor || page.gap) return state;
  const surviving = applyRetirements(state.entries, page.retirements);
  if (mode === "prepend") {
    const entries = mergeChatEntries(surviving, page.entries, false);
    const window = state.window
      ? {
          minSeq: Math.min(state.window.minSeq, page.window.minSeq),
          maxSeq: Math.max(state.window.maxSeq, page.window.maxSeq),
          nextSeq: Math.max(state.window.nextSeq, page.window.nextSeq),
        }
      : page.window;
    return {
      ...state,
      epoch: state.epoch ?? page.epoch,
      entries,
      window,
      startCursor: page.startCursor ?? state.startCursor,
      hasOlder: page.hasOlder,
      resetReason: null,
    };
  }
  const entries = mergeChatEntries(surviving, page.entries, true);
  const advance = pageAdvanceSeq(page, "after");
  const watermark = advance === null ? state.watermark : Math.max(state.watermark, advance);
  const window = state.window
    ? {
        minSeq: Math.min(state.window.minSeq, page.window.minSeq),
        maxSeq: Math.max(state.window.maxSeq, page.window.maxSeq, watermark),
        nextSeq: Math.max(state.window.nextSeq, page.window.nextSeq, watermark + 1),
      }
    : page.window;
  return {
    ...state,
    epoch: state.epoch ?? page.epoch,
    entries,
    window,
    startCursor: state.startCursor ?? page.startCursor,
    endCursor: page.endCursor ?? state.endCursor,
    hasNewer: page.hasNewer,
    watermark,
    resetReason: null,
  };
}

/** Live frame continuity over real ranges: no overlaps with the watermark and no uncovered holes. */
export function liveEntryCoverage(ranges: readonly ChatSeqSpan[], watermark: number): { stale: boolean; gap: boolean; nextWatermark: number } {
  const merged = mergeRanges(ranges);
  const maxEnd = merged.reduce((max, range) => Math.max(max, range.end), 0);
  if (maxEnd <= watermark) return { stale: true, gap: false, nextWatermark: watermark };
  const above = mergeRanges(
    merged.filter((range) => range.end > watermark)
      .map((range) => ({ start: Math.max(range.start, watermark + 1), end: range.end })),
  );
  let expected = watermark + 1;
  for (const range of above) {
    if (range.start > expected) return { stale: false, gap: true, nextWatermark: watermark };
    if (range.end >= expected) expected = range.end + 1;
  }
  if (expected !== maxEnd + 1) return { stale: false, gap: true, nextWatermark: watermark };
  return { stale: false, gap: false, nextWatermark: maxEnd };
}

export function applyLiveEntry(state: ChatTimelineState, epoch: string, entry: ChatEntry): FrameApply {
  if (state.epoch === null || epoch !== state.epoch) return { state, stale: false, gap: true };
  const verdict = liveEntryCoverage(entryRanges(entry), state.watermark);
  if (verdict.stale) return { state, stale: true, gap: false };
  if (verdict.gap) return { state, stale: false, gap: true };
  const coverage = entryCoverage(entry);
  const entries = mergeChatEntries(state.entries, [entry], true);
  const window = state.window
    ? {
        minSeq: Math.min(state.window.minSeq, coverage.start),
        maxSeq: Math.max(state.window.maxSeq, verdict.nextWatermark),
        nextSeq: Math.max(state.window.nextSeq, verdict.nextWatermark + 1),
      }
    : { minSeq: coverage.start, maxSeq: verdict.nextWatermark, nextSeq: verdict.nextWatermark + 1 };
  return {
    state: {
      ...state,
      entries,
      window,
      endCursor: { epoch, seq: verdict.nextWatermark },
      watermark: verdict.nextWatermark,
      resetReason: null,
    },
    stale: false,
    gap: false,
  };
}

export function applyRewindFrame(state: ChatTimelineState, epoch: string, retirement: ChatRetirement): FrameApply {
  if (state.epoch === null || epoch !== state.epoch) return { state, stale: false, gap: true };
  const removals = retirement.retireFromSeq < retirement.seq
    ? [{ start: retirement.retireFromSeq, end: retirement.seq - 1 }]
    : [];
  const entries: ChatEntry[] = [];
  for (const entry of state.entries) {
    if (removals.length === 0) {
      entries.push(entry);
      continue;
    }
    const original = entryRanges(entry);
    const trimmed = subtractRanges(original, removals);
    if (trimmed.length === 0) continue;
    entries.push(sameRanges(original, trimmed) ? entry : withRanges(entry, trimmed));
  }
  const watermark = Math.max(state.watermark, retirement.seq);
  const window = state.window
    ? {
        minSeq: state.window.minSeq,
        maxSeq: Math.max(state.window.maxSeq, retirement.seq),
        nextSeq: Math.max(state.window.nextSeq, retirement.seq + 1),
      }
    : { minSeq: retirement.retireFromSeq, maxSeq: retirement.seq, nextSeq: retirement.seq + 1 };
  return {
    state: { ...state, entries, window, watermark, endCursor: { epoch, seq: watermark }, resetReason: null },
    stale: false,
    gap: false,
  };
}

export function timelineCursor(state: ChatTimelineState): ChatCursor | null {
  if (state.epoch === null) return null;
  return { epoch: state.epoch, seq: state.watermark };
}

export function tailCursor(state: ChatTimelineState): ChatCursor | null {
  if (state.epoch === null || !state.startCursor) return null;
  return state.startCursor;
}
