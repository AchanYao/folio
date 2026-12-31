import { describe, expect, it } from "vitest";
import type { ChatEntry, ChatPage } from "../shared/dto/stage-chat.js";
import {
  applyChatPage, applyRetirements, applyRewindFrame, applySnapshot, entryRanges, mergeChatEntries, rangesOverlap,
} from "../client/src/views/detail/sheet/stage-chat-timeline.js";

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

function expectDisjoint(entries: readonly ChatEntry[]) {
  const ranges = entries.flatMap(entryRanges);
  for (let i = 0; i < ranges.length; i += 1) {
    for (let j = i + 1; j < ranges.length; j += 1) {
      expect(rangesOverlap([ranges[i]!], [ranges[j]!])).toBe(false);
    }
  }
}

describe("chat timeline merge semantics", () => {
  it("lets an authoritative equal-range projection win instead of dropping it", () => {
    const older = entry(10, { text: "stale" });
    const fresh = entry(10, { text: "fresh" });
    const merged = mergeChatEntries([older], [fresh], true);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.text).toBe("fresh");

    const olderDisjoint = entry(4, {
      startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }], text: "stale",
    });
    const freshDisjoint = entry(4, {
      startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }], text: "fresh",
    });
    const replaced = mergeChatEntries([olderDisjoint], [freshDisjoint], true);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]!.text).toBe("fresh");
    expect(entryRanges(replaced[0]!)).toEqual([{ start: 2, end: 2 }, { start: 4, end: 4 }]);

    // A strictly wider existing projection still wins over a narrower incoming one.
    const broader = entry(10, { startSeq: 8, sourceSeqRanges: [{ startSeq: 8, endSeq: 10 }], text: "broader" });
    const narrower = entry(10, { startSeq: 9, sourceSeqRanges: [{ startSeq: 9, endSeq: 10 }], text: "narrower" });
    expect(mergeChatEntries([broader], [narrower], true).map((item) => item.text)).toEqual(["broader"]);
  });

  it("preserves uncovered earlier source ranges on prepend with corrected projected metadata", () => {
    const fresh = entry(10, { startSeq: 9, sourceSeqRanges: [{ startSeq: 9, endSeq: 10 }], text: "fresh" });
    const older = entry(10, { startSeq: 7, sourceSeqRanges: [{ startSeq: 7, endSeq: 10 }], text: "older" });
    const merged = mergeChatEntries([fresh], [older], false);
    expect(merged).toHaveLength(2);
    expectDisjoint(merged);
    const keptFresh = merged.find((item) => item.text === "fresh")!;
    const keptOlder = merged.find((item) => item.text === "older")!;
    expect(entryRanges(keptFresh)).toEqual([{ start: 9, end: 10 }]);
    expect(keptFresh.seq).toBe(10);
    expect(entryRanges(keptOlder)).toEqual([{ start: 7, end: 8 }]);
    expect(keptOlder.startSeq).toBe(7);
    expect(keptOlder.seq).toBe(8);
    expect(keptOlder.sourceSeqRanges).toEqual([{ startSeq: 7, endSeq: 8 }]);
    expect(merged.map((item) => item.seq)).toEqual([8, 10]);

    // A fully covered earlier entry is skipped.
    const covered = mergeChatEntries(
      [fresh],
      [entry(10, { startSeq: 9, sourceSeqRanges: [{ startSeq: 9, endSeq: 10 }], text: "dup" })],
      false,
    );
    expect(covered).toHaveLength(1);
    expect(covered[0]!.text).toBe("fresh");

    // Multi-range uncovered pieces stay ordered and disjoint with projected metadata corrected.
    const existingMid = entry(5, { startSeq: 3, sourceSeqRanges: [{ startSeq: 3, endSeq: 5 }], text: "mid" });
    const incomingSplit = entry(6, {
      startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 6 }], text: "split",
    });
    const split = mergeChatEntries([existingMid], [incomingSplit], false);
    expectDisjoint(split);
    const keptSplit = split.find((item) => item.text === "split")!;
    expect(entryRanges(keptSplit)).toEqual([{ start: 2, end: 2 }, { start: 6, end: 6 }]);
    expect(keptSplit.startSeq).toBe(2);
    expect(keptSplit.seq).toBe(6);
    expect(keptSplit.sourceSeqRanges).toEqual([{ startSeq: 2, endSeq: 2 }, { startSeq: 6, endSeq: 6 }]);
  });

  it("updates startSeq after trimming the leading source range and keeps range order", () => {
    const disjoint = entry(4, {
      startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }],
    });
    const afterLeading = applyRetirements([disjoint], [{ retireFromSeq: 2, seq: 3 }]);
    expect(afterLeading).toHaveLength(1);
    expect(afterLeading[0]!.startSeq).toBe(4);
    expect(afterLeading[0]!.seq).toBe(4);
    expect(afterLeading[0]!.sourceSeqRanges).toEqual([{ startSeq: 4, endSeq: 4 }]);

    const range = entry(10, { startSeq: 5, sourceSeqRanges: [{ startSeq: 5, endSeq: 10 }] });
    const trimmed = applyRetirements([range], [{ retireFromSeq: 5, seq: 9 }]);
    expect(trimmed[0]!.startSeq).toBe(9);
    expect(trimmed[0]!.seq).toBe(10);
    expect(trimmed[0]!.sourceSeqRanges).toEqual([{ startSeq: 9, endSeq: 10 }]);

    const threeRanges = entry(8, {
      startSeq: 2,
      sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }, { startSeq: 6, endSeq: 8 }],
    });
    const middle = applyRetirements([threeRanges], [{ retireFromSeq: 4, seq: 5 }]);
    expect(entryRanges(middle[0]!)).toEqual([{ start: 2, end: 2 }, { start: 6, end: 8 }]);
    expect(middle[0]!.startSeq).toBe(2);
    expect(middle[0]!.seq).toBe(8);

    const state = applySnapshot(page({
      entries: [disjoint], endCursor: { epoch: "ep_4", seq: 4 }, window: { minSeq: 2, maxSeq: 4, nextSeq: 5 },
    }));
    const rewound = applyRewindFrame(state, "ep_4", { retireFromSeq: 2, seq: 3 });
    expect(rewound.state.entries[0]!.startSeq).toBe(4);
    expect(rewound.state.entries[0]!.sourceSeqRanges).toEqual([{ startSeq: 4, endSeq: 4 }]);
  });

  it("prepends partial earlier pages without duplicating coverage or resurrecting retired ranges", () => {
    const fresh = entry(10, { startSeq: 9, sourceSeqRanges: [{ startSeq: 9, endSeq: 10 }], text: "fresh" });
    const older = entry(10, { startSeq: 7, sourceSeqRanges: [{ startSeq: 7, endSeq: 10 }], text: "older" });
    const state = applySnapshot(page({
      entries: [fresh], startCursor: { epoch: "ep_4", seq: 9 }, endCursor: { epoch: "ep_4", seq: 10 }, hasOlder: true,
      window: { minSeq: 9, maxSeq: 10, nextSeq: 11 },
    }));
    const prepended = applyChatPage(state, page({
      entries: [older], startCursor: { epoch: "ep_4", seq: 7 }, endCursor: { epoch: "ep_4", seq: 10 },
      hasOlder: false, hasNewer: true, window: { minSeq: 7, maxSeq: 10, nextSeq: 11 },
    }), "prepend");
    expect(prepended.startCursor).toEqual({ epoch: "ep_4", seq: 7 });
    expectDisjoint(prepended.entries);
    expect(prepended.entries.map((item) => item.seq)).toEqual([8, 10]);
    expect(prepended.entries.flatMap(entryRanges)).toEqual([{ start: 7, end: 8 }, { start: 9, end: 10 }]);

    // Repeating the same earlier page neither duplicates coverage nor overwrites the fresh copy.
    const repeated = applyChatPage(prepended, page({
      entries: [entry(10, { startSeq: 7, sourceSeqRanges: [{ startSeq: 7, endSeq: 10 }], text: "older-again" })],
      startCursor: { epoch: "ep_4", seq: 7 }, endCursor: { epoch: "ep_4", seq: 10 },
      hasOlder: false, hasNewer: true, window: { minSeq: 7, maxSeq: 10, nextSeq: 11 },
    }), "prepend");
    expect(repeated.entries.map((item) => item.seq)).toEqual([8, 10]);
    expect(repeated.entries.find((item) => item.seq === 8)?.text).toBe("older");
    expect(repeated.entries.find((item) => item.seq === 10)?.text).toBe("fresh");

    // Retiring the preserved prefix removes it for good; a later append cannot bring it back.
    const retired = applyChatPage(prepended, page({
      epoch: "ep_4", retirements: [{ retireFromSeq: 7, seq: 9 }], entries: [entry(11)],
      endCursor: { epoch: "ep_4", seq: 11 }, window: { minSeq: 9, maxSeq: 11, nextSeq: 12 }, hasNewer: false,
    }), "append");
    expect(retired.entries.map((item) => item.seq)).toEqual([10, 11]);
    expect(retired.entries.flatMap(entryRanges)).toEqual([{ start: 9, end: 10 }, { start: 11, end: 11 }]);
  });
});
