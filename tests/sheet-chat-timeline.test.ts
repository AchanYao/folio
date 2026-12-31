import { describe, expect, it } from "vitest";
import type { ChatEntry, ChatPage } from "../shared/dto/stage-chat.js";
import {
  applyChatPage, applyLiveEntry, applyRetirements, applyRewindFrame, applySnapshot, createChatTimelineState,
  entryCoverage, entryRanges, liveEntryCoverage, mergeChatEntries, pageAdvanceSeq, rangesCover, rangesOverlap,
  timelineCursor,
} from "../client/src/views/detail/sheet/stage-chat-timeline.js";
import { normalizeReconcileStatus, normalizeSendResponse, parseChatFrame, parseChatTimeline, statusPath } from "../client/src/views/detail/sheet/stage-chat-api.js";

function entry(seq: number, extra: Partial<ChatEntry> = {}): ChatEntry {
  return {
    seq, startSeq: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    turnId: `turn_${seq}`, kind: "assistant", text: `msg ${seq}`, timestamp: "2026-12-31T10:00:00.000Z",
    ...extra,
  };
}

function page(overrides: Partial<ChatPage> = {}): ChatPage {
  return {
    epoch: "ep_4",
    window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    gap: false,
    staleCursor: false,
    reset: false,
    retirements: [],
    entries: [],
    ...overrides,
  };
}

describe("stage chat timeline cursor and coverage", () => {
  it("uses an empty tail's public bound as watermark and accepts the first live entry", () => {
    const snapshot = applySnapshot(page({ window: { minSeq: 0, maxSeq: 0, nextSeq: 1 } }));
    expect(snapshot.epoch).toBe("ep_4");
    expect(snapshot.watermark).toBe(0);
    expect(timelineCursor(snapshot)).toEqual({ epoch: "ep_4", seq: 0 });
    const applied = applyLiveEntry(snapshot, "ep_4", entry(1));
    expect(applied).toMatchObject({ stale: false, gap: false });
    expect(applied.state.entries.map((item) => item.seq)).toEqual([1]);
    expect(applied.state.watermark).toBe(1);
    expect(applied.state.window).toEqual({ minSeq: 0, maxSeq: 1, nextSeq: 2 });
  });

  it("does not jump to window.maxSeq for an empty after page that still has newer entries", () => {
    const terminal = page({ window: { minSeq: 1, maxSeq: 9, nextSeq: 10 }, hasNewer: false });
    expect(pageAdvanceSeq(terminal, "after")).toBe(9);
    const unprovable = page({ window: { minSeq: 1, maxSeq: 9, nextSeq: 10 }, hasNewer: true });
    expect(pageAdvanceSeq(unprovable, "after")).toBeNull();
    const withCursor = page({ endCursor: { epoch: "ep_4", seq: 6 }, hasNewer: true });
    expect(pageAdvanceSeq(withCursor, "after")).toBe(6);
  });

  it("replaces overlapping projections by source coverage instead of appending duplicates", () => {
    const existing = [entry(5), entry(8), entry(9), entry(12)];
    const projected = entry(11, { startSeq: 8, sourceSeqRanges: [{ startSeq: 8, endSeq: 11 }], kind: "assistant", text: "projected 8-11" });
    const merged = mergeChatEntries(existing, [projected], true);
    expect(merged.map((item) => item.seq)).toEqual([5, 11, 12]);
    expect(merged.find((item) => item.seq === 11)?.text).toBe("projected 8-11");
    expect(entryCoverage(projected)).toEqual({ start: 8, end: 11 });
  });

  it("keeps broader existing coverage and preserves disjoint earlier pages on prepend", () => {
    const existing = [entry(10, { startSeq: 10, sourceSeqRanges: [{ startSeq: 8, endSeq: 10 }] })];
    const narrower = entry(9, { startSeq: 9, sourceSeqRanges: [{ startSeq: 9, endSeq: 10 }], text: "narrow" });
    expect(mergeChatEntries(existing, [narrower], true).map((item) => item.seq)).toEqual([10]);

    const state = applySnapshot(page({ entries: [entry(10)], endCursor: { epoch: "ep_4", seq: 10 }, startCursor: { epoch: "ep_4", seq: 10 }, hasOlder: true }));
    const older = page({
      entries: [entry(8), entry(9), entry(10, { text: "should not replace existing" })],
      startCursor: { epoch: "ep_4", seq: 8 }, endCursor: { epoch: "ep_4", seq: 10 }, hasOlder: false, hasNewer: true,
    });
    const prepended = applyChatPage(state, older, "prepend");
    expect(prepended.entries.map((item) => item.seq)).toEqual([8, 9, 10]);
    expect(prepended.entries.find((item) => item.seq === 10)?.text).toBe("msg 10");
    expect(prepended.startCursor).toEqual({ epoch: "ep_4", seq: 8 });
    expect(prepended.hasOlder).toBe(false);
  });

  it("applies page retirements before entries and advances the watermark from a live rewind", () => {
    const state = applySnapshot(page({
      epoch: "ep_4",
      entries: [entry(1), entry(2), entry(3)],
      endCursor: { epoch: "ep_4", seq: 3 },
    }));
    const next = applyChatPage(state, page({
      epoch: "ep_4",
      retirements: [{ retireFromSeq: 3, seq: 4 }],
      entries: [entry(4), entry(5)],
      endCursor: { epoch: "ep_4", seq: 5 },
      hasNewer: false,
    }), "append");
    expect(next.entries.map((item) => item.seq)).toEqual([1, 2, 4, 5]);
    expect(next.watermark).toBe(5);

    const partial = applyRewindFrame(next, "ep_4", { retireFromSeq: 4, seq: 5 });
    expect(partial).toMatchObject({ stale: false, gap: false });
    expect(partial.state.entries.map((item) => item.seq)).toEqual([1, 2, 5]);
    const rewound = applyRewindFrame(partial.state, "ep_4", { retireFromSeq: 5, seq: 6 });
    expect(rewound).toMatchObject({ stale: false, gap: false });
    expect(rewound.state.entries.map((item) => item.seq)).toEqual([1, 2]);
    expect(rewound.state.watermark).toBe(6);
    const repeated = applyRewindFrame(rewound.state, "ep_4", { retireFromSeq: 6, seq: 6 });
    expect(repeated).toMatchObject({ stale: false, gap: false });
    expect(repeated.state.entries.map((item) => item.seq)).toEqual([1, 2]);
    const nextLive = applyLiveEntry(rewound.state, "ep_4", entry(7));
    expect(nextLive.gap).toBe(false);
    expect(nextLive.state.entries.map((item) => item.seq)).toEqual([1, 2, 7]);
  });

  it("drops overlaps, flags sequence gaps and unknown epochs for the single recovery owner", () => {
    const state = applySnapshot(page({ epoch: "ep_4", entries: [entry(1), entry(2)], endCursor: { epoch: "ep_4", seq: 2 } }));
    expect(applyLiveEntry(state, "ep_4", entry(2)).stale).toBe(true);
    const gap = applyLiveEntry(state, "ep_4", entry(4));
    expect(gap).toMatchObject({ stale: false, gap: true });
    expect(gap.state.entries.map((item) => item.seq)).toEqual([1, 2]);
    const unknownEpoch = applyLiveEntry(state, "ep_9", entry(3));
    expect(unknownEpoch).toMatchObject({ stale: false, gap: true });
    expect(applyRewindFrame(state, "ep_9", { retireFromSeq: 1, seq: 5 })).toMatchObject({ stale: false, gap: true });
    const coverageOverlap = applyLiveEntry(state, "ep_4", entry(4, { startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 4 }] }));
    expect(coverageOverlap).toMatchObject({ stale: false, gap: false });
    expect(coverageOverlap.state.watermark).toBe(4);
    expect(createChatTimelineState().watermark).toBe(0);
  });
});

describe("stage chat api shapes", () => {
  const binding = { connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1" };

  it("parses available and unavailable timelines defensively", () => {
    expect(parseChatTimeline({ available: false, reason: "offline", entries: [] })).toEqual({ available: false, reason: "offline", entries: [] });
    const flat = parseChatTimeline({ available: true, ...binding, ...page() });
    expect(flat).toMatchObject({ available: true, ...binding, epoch: "ep_4", entries: [] });
    expect(parseChatTimeline({ available: true, binding, page: page() })).toMatchObject({ available: true, ...binding });
    expect(parseChatTimeline({})).toEqual({ available: false, reason: "unavailable", entries: [] });
    expect(parseChatTimeline({ available: true, ...binding, ...page(), epoch: 1 })).toEqual({ available: false, reason: "unavailable", entries: [] });
  });

  it("parses typed frames and rejects malformed or unknown ones", () => {
    expect(parseChatFrame(JSON.stringify({ type: "entry", ...binding, recoveryVersion: 2, epoch: "ep_4", entry: entry(3) })))
      .toMatchObject({ type: "entry", ...binding, recoveryVersion: 2, epoch: "ep_4", entry: { seq: 3 } });
    expect(parseChatFrame(JSON.stringify({ type: "closed", ...binding, recoveryVersion: 1, reason: "endpoint_changed" })))
      .toEqual({ type: "closed", ...binding, recoveryVersion: 1, reason: "endpoint_changed" });
    expect(parseChatFrame(JSON.stringify({ type: "rewind", ...binding, recoveryVersion: 1, epoch: "ep_4", retirement: { retireFromSeq: 3, seq: 5 } })))
      .toMatchObject({ type: "rewind", retirement: { retireFromSeq: 3, seq: 5 } });
    expect(parseChatFrame(JSON.stringify({ type: "snapshot", ...binding, recoveryVersion: 1, page: page() })))
      .toMatchObject({ type: "snapshot", ...binding, recoveryVersion: 1 });
    expect(parseChatFrame(JSON.stringify({ type: "mystery", ...binding, recoveryVersion: 1 }))).toBeNull();
    expect(parseChatFrame(JSON.stringify({ type: "entry", recoveryVersion: 1, epoch: "ep_4", entry: entry(3) }))).toBeNull();
    expect(parseChatFrame(JSON.stringify({ type: "closed", reason: "endpoint_changed" }))).toBeNull();
    expect(parseChatFrame("not-json")).toBeNull();
  });

  it("keeps flat send delivery fields and never assumes a delivery status", () => {
    const normalized = normalizeSendResponse({ status: "accepted_queued", messageId: "folio-chat:run_1:abc", ...{ ...binding } }, binding, "folio-chat:run_1:abc");
    expect(normalized.status).toBe("accepted_queued");
    expect(normalized.delivery).toEqual({ ...binding, messageId: "folio-chat:run_1:abc" });
    const missing = normalizeSendResponse({ status: "accepted_queued" }, binding, "folio-chat:run_1:abc");
    expect(missing.delivery.messageId).toBe("folio-chat:run_1:abc");
    const foreign = normalizeSendResponse({ status: "accepted_queued", messageId: "other", connectionId: "con_x", endpointGeneration: 1, agentId: "a" }, binding, "folio-chat:run_1:abc");
    expect(foreign.delivery).toEqual({ ...binding, messageId: "folio-chat:run_1:abc" });
    expect(normalizeReconcileStatus({ status: "confirmed", source: "queue" })).toBe("confirmed_queued");
    expect(normalizeReconcileStatus({ status: "confirmed", source: "timeline" })).toBe("confirmed_timeline");
    expect(normalizeReconcileStatus({ status: "absent_in_window" })).toBe("absent_in_window");
    expect(normalizeReconcileStatus({ status: "nonsense" })).toBe("unknown");
  });

  it("reads status with the exact original binding query parameters", () => {
    const path = statusPath("tsk 1", "run_1", "folio-chat:run_1:abc", binding);
    const url = new URL(path, "http://localhost");
    expect(url.pathname).toBe("/api/tasks/tsk%201/runs/run_1/messages/folio-chat%3Arun_1%3Aabc/status");
    expect(Object.fromEntries(url.searchParams)).toEqual({ connectionId: "con_1", endpointGeneration: "4", agentId: "agt_1" });
  });
});

describe("real disjoint source ranges and server-only watermark", () => {
  const twoAndFour = () => entry(4, { startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }] });

  it("treats {2,4} as disjoint ranges when merging and preserves the entry at 3", () => {
    const disjoint = twoAndFour();
    const three = entry(3);
    expect(entryRanges(disjoint)).toEqual([{ start: 2, end: 2 }, { start: 4, end: 4 }]);
    expect(entryCoverage(disjoint)).toEqual({ start: 2, end: 4 });
    expect(rangesOverlap(entryRanges(disjoint), entryRanges(three))).toBe(false);
    expect(rangesCover(entryRanges(disjoint), entryRanges(three))).toBe(false);
    expect(mergeChatEntries([three], [disjoint], true).map((item) => item.seq)).toEqual([3, 4]);
    expect(mergeChatEntries([disjoint], [three], true).map((item) => item.seq)).toEqual([3, 4]);
    expect(mergeChatEntries([three], [disjoint], false).map((item) => item.seq)).toEqual([3, 4]);
    // A continuous projection [2,4] genuinely covers 3 and replaces it; a disjoint pair never does.
    const continuous = entry(4, { startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 4 }] });
    expect(mergeChatEntries([continuous], [disjoint], true)).toEqual([continuous]);
    expect(mergeChatEntries([three], [continuous], true).map((item) => item.seq)).toEqual([4]);
  });

  it("trims only retired source ranges and never retires or drops 3 for {2,4}", () => {
    const three = entry(3);
    const disjoint = twoAndFour();
    const state = applySnapshot(page({
      epoch: "ep_4", entries: [three, disjoint], endCursor: { epoch: "ep_4", seq: 4 },
      window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
    }));
    const afterTwo = applyChatPage(state, page({
      epoch: "ep_4", retirements: [{ retireFromSeq: 2, seq: 3 }], entries: [], endCursor: { epoch: "ep_4", seq: 4 }, hasNewer: false,
    }), "append");
    expect(afterTwo.entries.map((item) => item.seq)).toEqual([3, 4]);
    expect(entryRanges(afterTwo.entries.find((item) => item.seq === 4)!)).toEqual([{ start: 4, end: 4 }]);
    expect(entryRanges(afterTwo.entries.find((item) => item.seq === 3)!)).toEqual([{ start: 3, end: 3 }]);
    const afterFour = applyChatPage(afterTwo, page({
      epoch: "ep_4", retirements: [{ retireFromSeq: 4, seq: 5 }], entries: [], endCursor: { epoch: "ep_4", seq: 5 }, hasNewer: false,
    }), "append");
    expect(afterFour.entries.map((item) => item.seq)).toEqual([3]);
    expect(applyRetirements([three, disjoint], [{ retireFromSeq: 2, seq: 3 }, { retireFromSeq: 4, seq: 5 }]).map((item) => item.seq)).toEqual([3]);
    // Rewind retires real coverage: range 4 is trimmed away, range 2 survives and entry 3 is untouched.
    const rewound = applyRewindFrame(state, "ep_4", { retireFromSeq: 4, seq: 5 });
    expect(rewound.state.entries.map((item) => item.seq)).toEqual([3, 4]);
    expect(entryRanges(rewound.state.entries.find((item) => item.seq === 4)!)).toEqual([{ start: 2, end: 2 }]);
  });

  it("requires live disjoint ranges to cover every seq above the watermark", () => {
    const live = twoAndFour();
    const withThree = applySnapshot(page({
      epoch: "ep_4", entries: [entry(1), entry(2), entry(3)], endCursor: { epoch: "ep_4", seq: 3 },
      window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
    }));
    const applied = applyLiveEntry(withThree, "ep_4", live);
    expect(applied).toMatchObject({ stale: false, gap: false });
    expect(applied.state.watermark).toBe(4);
    expect(applied.state.entries.map((item) => item.seq)).toEqual([1, 3, 4]);
    expect(entryRanges(applied.state.entries.find((item) => item.seq === 4)!)).toEqual([{ start: 2, end: 2 }, { start: 4, end: 4 }]);

    const withoutThree = applySnapshot(page({
      epoch: "ep_4", entries: [entry(1), entry(2)], endCursor: { epoch: "ep_4", seq: 2 },
      window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
    }));
    const hole = applyLiveEntry(withoutThree, "ep_4", live);
    expect(hole).toMatchObject({ stale: false, gap: true });
    expect(hole.state.watermark).toBe(2);
    expect(liveEntryCoverage([{ start: 2, end: 2 }, { start: 4, end: 4 }], 3)).toEqual({ stale: false, gap: false, nextWatermark: 4 });
    expect(liveEntryCoverage([{ start: 2, end: 2 }, { start: 5, end: 5 }], 2)).toEqual({ stale: false, gap: true, nextWatermark: 2 });
  });

  it("advances the watermark only from the server endCursor or a provable empty bound", () => {
    const state = applySnapshot(page({
      epoch: "ep_4", entries: [entry(1), entry(2)], startCursor: { epoch: "ep_4", seq: 1 }, endCursor: { epoch: "ep_4", seq: 2 },
      window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, hasOlder: true,
    }));
    const rowsOnly = page({
      epoch: "ep_4", entries: [entry(3), entry(4)], endCursor: null, startCursor: { epoch: "ep_4", seq: 3 },
      window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasNewer: false,
    });
    expect(pageAdvanceSeq(rowsOnly, "after")).toBeNull();
    const appended = applyChatPage(state, rowsOnly, "append");
    expect(appended.watermark).toBe(2);
    expect(appended.endCursor).toEqual({ epoch: "ep_4", seq: 2 });
    expect(appended.entries.map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    // Row ranges never become the snapshot watermark either.
    expect(applySnapshot(page({ epoch: "ep_4", entries: [entry(1), entry(2), entry(3)], endCursor: null, hasNewer: false })).watermark).toBe(0);
    const emptyBound = page({ entries: [], endCursor: null, hasNewer: false, window: { minSeq: 1, maxSeq: 7, nextSeq: 8 } });
    expect(pageAdvanceSeq(emptyBound, "tail")).toBe(7);
    expect(pageAdvanceSeq(emptyBound, "after")).toBe(7);
    expect(pageAdvanceSeq(page({ entries: [], endCursor: null, hasNewer: true, window: { minSeq: 1, maxSeq: 7, nextSeq: 8 } }), "after")).toBeNull();
    expect(pageAdvanceSeq(page({ entries: [entry(3)], endCursor: null, hasNewer: false }), "tail")).toBeNull();
  });
});
