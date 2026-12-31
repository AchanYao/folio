import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatCursor, ChatFrame } from "@shared/dto/stage-chat.js";
import {
  projectChatEntry,
  projectChatPage,
  type RawTimelineEntry,
  type RawTimelineEvent,
  type RawTimelinePage,
  type TimelineHandle,
  type TimelineItem,
} from "../server/paseo/chat-projection.js";
import { notifyConnectionRetarget, onConnectionRetarget, streamLiveTimeline, type LiveTimelineStream } from "../server/paseo/live-timeline.js";

const EPOCH = "ep_1";
const BINDING = { connectionId: "con_1", endpointGeneration: 3, agentId: "agt_1" };
const TIMEOUT = Symbol("timeout");

type PendingRefetch = {
  options: Parameters<TimelineHandle["refetch"]>[0];
  resolve: (page: RawTimelinePage) => void;
};

class TestTimeline implements TimelineHandle {
  requests: Array<Parameters<TimelineHandle["refetch"]>[0]> = [];
  pending: PendingRefetch[] = [];
  handler: ((event: RawTimelineEvent) => void) | null = null;
  releases = 0;
  holdReady = false;
  rejectReady = false;
  private readonly ready = Promise.withResolvers<void>();

  constructor(
    private readonly responder?: (options: Parameters<TimelineHandle["refetch"]>[0], index: number) => RawTimelinePage | undefined,
  ) {}

  refetch(options: Parameters<TimelineHandle["refetch"]>[0]): Promise<RawTimelinePage> {
    this.requests.push(options);
    const auto = this.responder?.(options, this.requests.length - 1);
    if (auto !== undefined) return Promise.resolve(auto);
    const deferred = Promise.withResolvers<RawTimelinePage>();
    this.pending.push({ options, resolve: deferred.resolve });
    return deferred.promise;
  }

  subscribe(handler: (event: RawTimelineEvent) => void) {
    this.handler = handler;
    const ready = this.rejectReady
      ? Promise.reject(new Error("subscribe failed"))
      : this.holdReady ? this.ready.promise : Promise.resolve();
    return { ready, release: async () => { this.releases += 1; } };
  }

  emit(event: RawTimelineEvent): void {
    this.handler?.(event);
  }

  releaseReady(): void {
    this.ready.resolve();
  }
}

function page(patch: Partial<RawTimelinePage> = {}): RawTimelinePage {
  return {
    agentId: "agt_1",
    agent: { id: "agt_1" },
    epoch: EPOCH,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    retirements: [],
    entries: [],
    error: null,
    ...patch,
  };
}

function entry(
  seqStart: number,
  seqEnd: number,
  item: TimelineItem = { type: "assistant_message", text: `msg-${seqEnd}` },
  patch: Partial<RawTimelineEntry> = {},
): RawTimelineEntry {
  return {
    item,
    timestamp: "2026-01-01T00:00:00.000Z",
    turnId: "turn_1",
    seqStart,
    seqEnd,
    sourceSeqRanges: [{ startSeq: seqStart, endSeq: seqEnd }],
    ...patch,
  };
}

function liveEvent(seq: number | undefined, patch: Partial<RawTimelineEvent> = {}, item: TimelineItem = { type: "assistant_message", text: `live-${seq}` }): RawTimelineEvent {
  return {
    agentId: "agt_1",
    timestamp: "2026-01-01T00:00:01.000Z",
    ...(seq === undefined ? {} : { seq }),
    epoch: EPOCH,
    event: { type: "timeline", provider: "test", item },
    ...patch,
  };
}

function rewindEvent(seq: number, retireFromSeq: number, epoch = EPOCH): RawTimelineEvent {
  return { agentId: "agt_1", event: { type: "rewind", epoch, seq, retireFromSeq } };
}

function controlEvent(type: string, patch: Record<string, unknown> = {}): RawTimelineEvent {
  return { agentId: "agt_1", event: { type, ...patch } };
}

async function waitUntil(predicate: () => boolean, max = 200): Promise<void> {
  for (let index = 0; index < max; index += 1) {
    if (predicate()) return;
    await setImmediate();
  }
  throw new Error("condition was not reached");
}

async function flushTurns(turns = 12): Promise<typeof TIMEOUT> {
  for (let index = 0; index < turns; index += 1) await setImmediate();
  return TIMEOUT;
}

type StreamHarness = {
  stream: LiveTimelineStream;
  next: () => Promise<ChatFrame>;
  expectNone: () => Promise<void>;
  finished: () => Promise<void>;
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function start(options: {
  timeline: TestTimeline;
  after?: ChatCursor;
  isValid?: () => boolean;
  isCurrentRun?: () => boolean;
  registerSignal?: (listener: () => void) => void;
  redact?: (value: string) => string;
}): StreamHarness {
  const controller = new AbortController();
  const stream = streamLiveTimeline({
    binding: BINDING,
    timeline: options.timeline,
    isValid: options.isValid ?? (() => true),
    isCurrentRun: options.isCurrentRun ?? (() => true),
    signal: controller.signal,
    after: options.after,
    redact: options.redact,
    invalidReason: () => "endpoint_changed",
    onConnectionSignal: options.registerSignal
      ? (listener) => {
        options.registerSignal?.(listener);
        return () => {};
      }
      : undefined,
  });
  const iterator = stream[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<ChatFrame>> | null = null;
  const rawNext = (): Promise<IteratorResult<ChatFrame>> => {
    if (pending) {
      const current = pending;
      pending = null;
      return current;
    }
    return iterator.next();
  };
  cleanups.push(() => { controller.abort(); stream.close(); });
  return {
    stream,
    async next() {
      const result = await rawNext();
      if (result.done) throw new Error("stream ended before frame");
      return result.value;
    },
    async expectNone() {
      const result = await Promise.race([rawNext(), flushTurns()]);
      if (result === TIMEOUT) {
        pending = rawNext();
        return;
      }
      if (result.done) return;
      throw new Error(`unexpected frame: ${JSON.stringify(result.value)}`);
    },
    async finished() {
      const result = await rawNext();
      expect(result.done).toBe(true);
    },
  };
}

describe("stage chat timeline projection", () => {
  it("projects safe text, source ranges, anchors and retirements without leaking tool payloads or secrets", () => {
    const secret = ["super", "secret", "value"].join("-");
    const redact = (value: string) => value.replaceAll(secret, "[REDACTED]");
    const projected = projectChatPage(page({
      window: { minSeq: 1, maxSeq: 9, nextSeq: 10 },
      startCursor: { epoch: EPOCH, seq: 1 },
      endCursor: { epoch: EPOCH, seq: 9 },
      hasOlder: true,
      retirements: [{ retireFromSeq: 2, seq: 3 }],
      entries: [
        entry(1, 1, { type: "user_message", text: `hello ${secret}`, clientMessageId: "cm_1" }, { turnId: "turn_7" }),
        entry(2, 4, { type: "assistant_message", text: "merged answer" }, { sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }] }),
        entry(5, 5, { type: "reasoning", text: "thought" }),
        entry(6, 6, {
          type: "tool_call",
          name: "shell",
          detail: { type: "shell", command: `echo ${secret}`, output: "RAW OUTPUT MUST NOT LEAK", cwd: "/tmp" },
          status: "completed",
        }),
        entry(7, 7, { type: "error", message: "failed line" }),
        entry(8, 8, { type: "notification", message: "noted" }),
        entry(9, 9, { type: "unknown_future_item", text: "ignored" }),
      ],
    }), redact);
    expect(Object.keys(projected).slice(-2)).toEqual(["retirements", "entries"]);
    expect(projected.retirements).toEqual([{ retireFromSeq: 2, seq: 3 }]);
    expect(projected.startCursor).toEqual({ epoch: EPOCH, seq: 1 });
    expect(projected.endCursor).toEqual({ epoch: EPOCH, seq: 9 });
    expect(projected.entries.map((item) => item.kind)).toEqual(["user", "assistant", "reasoning", "tool", "status", "status", "status"]);
    expect(projected.entries[0]).toMatchObject({ seq: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], turnId: "turn_7", text: "hello [REDACTED]", clientMessageId: "cm_1" });
    expect(projected.entries[1]).toMatchObject({ seq: 4, startSeq: 2, sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }, { startSeq: 4, endSeq: 4 }] });
    expect(projected.entries[3]!.text).toContain("shell: echo [REDACTED]");
    expect(projected.entries[3]!.text).not.toContain("RAW OUTPUT MUST NOT LEAK");
    expect(JSON.stringify(projected)).not.toContain(secret);

    const ranges = projectChatEntry({
      item: { type: "assistant_message", text: "no ranges" },
      timestamp: "2026-01-01T00:00:00.000Z",
      seqStart: 10,
      seqEnd: 12,
    });
    expect(ranges?.sourceSeqRanges).toEqual([{ startSeq: 10, endSeq: 12 }]);
  });

  it("normalizes malformed cursors and bounds and keeps retirements before entries", () => {
    const projected = projectChatPage({
      epoch: " ep ",
      window: { minSeq: -1, maxSeq: 4, nextSeq: "x" },
      startCursor: { epoch: "", seq: -2 },
      endCursor: { epoch: "ep", seq: 4 },
      retirements: [{ retireFromSeq: 1, seq: 2 }, { retireFromSeq: -1, seq: 3 }],
      entries: [{ item: { type: "assistant_message", text: "ok" }, timestamp: "2026-01-01T00:00:00.000Z", seqStart: 1, seqEnd: 4 }],
    });
    expect(projected.epoch).toBe("ep");
    expect(projected.window).toEqual({ minSeq: 0, maxSeq: 4, nextSeq: 0 });
    expect(projected.startCursor).toBeNull();
    expect(projected.endCursor).toEqual({ epoch: "ep", seq: 4 });
    expect(projected.retirements).toEqual([{ retireFromSeq: 1, seq: 2 }]);
    expect(projected.entries).toHaveLength(1);
  });
});

describe("stage chat live timeline recovery", () => {
  it("V1 catches up after a cursor across pages up to hasNewer=false and then continues live", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction !== "after") return undefined;
      if (options.cursor?.seq === 1) {
        return page({
          window: { minSeq: 1, maxSeq: 70, nextSeq: 71 },
          startCursor: { epoch: EPOCH, seq: 2 },
          endCursor: { epoch: EPOCH, seq: 65 },
          hasNewer: true,
          hasOlder: true,
          retirements: [{ retireFromSeq: 4, seq: 5 }],
          entries: [entry(2, 65, { type: "user_message", text: "first page" })],
        });
      }
      if (options.cursor?.seq === 65) {
        return page({
          window: { minSeq: 1, maxSeq: 70, nextSeq: 71 },
          startCursor: { epoch: EPOCH, seq: 66 },
          endCursor: { epoch: EPOCH, seq: 70 },
          hasNewer: false,
          entries: [entry(66, 70, { type: "assistant_message", text: "second page" })],
        });
      }
      return undefined;
    });
    const harness = start({ timeline, after: { epoch: EPOCH, seq: 1 } });
    const first = await harness.next();
    expect(first).toMatchObject({ type: "page", recoveryVersion: 1, connectionId: "con_1", endpointGeneration: 3, agentId: "agt_1" });
    if (first.type !== "page") throw new Error("expected page");
    expect(first.page.retirements).toEqual([{ retireFromSeq: 4, seq: 5 }]);
    expect(first.page.entries[0]).toMatchObject({ seq: 65, startSeq: 2, text: "first page" });
    const second = await harness.next();
    if (second.type !== "page") throw new Error("expected page");
    expect(second.page.entries[0]).toMatchObject({ seq: 70, startSeq: 66, text: "second page" });
    expect(timeline.requests[0]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 1 }, limit: 64, projection: "projected", wholeTurns: true });
    expect(timeline.requests[1]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 65 }, limit: 64 });
    await harness.expectNone();
    timeline.emit(liveEvent(71, {}, { type: "assistant_message", text: "live next" }));
    const live = await harness.next();
    expect(live).toMatchObject({
      type: "entry",
      recoveryVersion: 1,
      epoch: EPOCH,
      entry: { seq: 71, text: "live next", sourceSeqRanges: [{ startSeq: 71, endSeq: 71 }] },
    });
    expect("startSeq" in (live.type === "entry" ? live.entry : {})).toBe(false);
  });

  it("V2 anchors an empty tail at window.maxSeq=0 and accepts the first live row seq=1", async () => {
    const timeline = new TestTimeline(() => page({ window: { minSeq: 0, maxSeq: 0, nextSeq: 1 }, entries: [] }));
    const harness = start({ timeline });
    const snapshot = await harness.next();
    expect(snapshot).toMatchObject({ type: "snapshot", recoveryVersion: 1 });
    if (snapshot.type !== "snapshot") throw new Error("expected snapshot");
    expect(snapshot.page.window.maxSeq).toBe(0);
    expect(snapshot.page.endCursor).toBeNull();
    expect(timeline.requests[0]).toMatchObject({ direction: "tail", limit: 32, projection: "projected", wholeTurns: true });
    timeline.emit(liveEvent(1));
    const first = await harness.next();
    expect(first).toMatchObject({ type: "entry", epoch: EPOCH, entry: { seq: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }] } });
  });

  it("V3 discards a slow snapshot superseded by replacement and emits an explicit reset", async () => {
    const timeline = new TestTimeline();
    const harness = start({ timeline });
    await waitUntil(() => timeline.pending.length === 1);
    const slow = timeline.pending.shift()!;
    timeline.emit(controlEvent("replacement", { epoch: "ep_2" }));
    slow.resolve(page({ epoch: EPOCH, endCursor: { epoch: EPOCH, seq: 2 }, window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, entries: [entry(1, 2, { type: "assistant_message", text: "OLD MUST NOT APPEAR" })] }));
    await waitUntil(() => timeline.pending.length === 1);
    const next = timeline.pending.shift()!;
    expect(next.options).toMatchObject({ direction: "tail", limit: 32 });
    next.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1, { type: "assistant_message", text: "new epoch" })] }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "replacement", recoveryVersion: 2 });
    if (reset.type !== "reset") throw new Error("expected reset");
    expect(reset.page.epoch).toBe("ep_2");
    expect(JSON.stringify(reset)).not.toContain("OLD MUST NOT APPEAR");
    await harness.expectNone();
  });

  it("V3 discards a slow after-page invalidated by rewind, applies retirement once and never resurrects old rows", async () => {
    let afterCount = 0;
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail") {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "after") {
        afterCount += 1;
        if (afterCount === 1) return undefined;
        return page({
          window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
          startCursor: { epoch: EPOCH, seq: 3 },
          endCursor: { epoch: EPOCH, seq: 4 },
          hasNewer: false,
          retirements: [{ retireFromSeq: 1, seq: 3 }],
          entries: [entry(3, 3, { type: "assistant_message", text: "survivor" })],
        });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("subscription_restored"));
    await waitUntil(() => timeline.pending.length === 1);
    const slow = timeline.pending.shift()!;
    expect(slow.options).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 2 } });
    timeline.emit(rewindEvent(3, 1));
    slow.resolve(page({ window: { minSeq: 1, maxSeq: 3, nextSeq: 4 }, endCursor: { epoch: EPOCH, seq: 3 }, entries: [entry(3, 3, { type: "assistant_message", text: "RETIRED ROW" })] }));
    const recovered = await harness.next();
    expect(recovered).toMatchObject({ type: "page", recoveryVersion: 3 });
    if (recovered.type !== "page") throw new Error("expected page");
    expect(recovered.page.retirements).toEqual([{ retireFromSeq: 1, seq: 3 }]);
    expect(JSON.stringify(recovered)).not.toContain("RETIRED ROW");
    expect(afterCount).toBe(2);
    await harness.expectNone();
    timeline.emit(liveEvent(5));
    const next = await harness.next();
    expect(next).toMatchObject({ type: "entry", recoveryVersion: 3, entry: { seq: 5 } });
  });

  it("V3 rechecks activeVersion at commit when replacement lands in the microtask after tail refetch returns", async () => {
    const timeline = new TestTimeline();
    const harness = start({ timeline });
    await waitUntil(() => timeline.pending.length === 1);
    const old = timeline.pending.shift()!;
    old.resolve(page({
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      endCursor: { epoch: EPOCH, seq: 1 },
      entries: [entry(1, 1, { type: "assistant_message", text: "STALE SNAPSHOT" })],
    }));
    queueMicrotask(() => timeline.emit(controlEvent("replacement", { epoch: "ep_2" })));
    await waitUntil(() => timeline.pending.length === 1);
    const replacement = timeline.pending.shift()!;
    expect(replacement.options).toMatchObject({ direction: "tail", limit: 32 });
    replacement.resolve(page({
      epoch: "ep_2",
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      endCursor: { epoch: "ep_2", seq: 1 },
      entries: [entry(1, 1, { type: "assistant_message", text: "fresh" })],
    }));
    const frame = await harness.next();
    expect(frame).toMatchObject({ type: "reset", reason: "replacement", recoveryVersion: 2 });
    if (frame.type !== "reset") throw new Error("expected reset");
    expect(frame.page.epoch).toBe("ep_2");
    expect(JSON.stringify(frame)).not.toContain("STALE SNAPSHOT");
  });

  it("V3 rechecks activeVersion at commit when replacement lands in the microtask after an after-page refetch returns", async () => {
    const timeline = new TestTimeline();
    const harness = start({ timeline, after: { epoch: EPOCH, seq: 1 } });
    await waitUntil(() => timeline.pending.length === 1);
    const old = timeline.pending.shift()!;
    expect(old.options.direction).toBe("after");
    old.resolve(page({
      window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
      startCursor: { epoch: EPOCH, seq: 2 },
      endCursor: { epoch: EPOCH, seq: 3 },
      entries: [entry(2, 3, { type: "assistant_message", text: "STALE PAGE" })],
    }));
    queueMicrotask(() => timeline.emit(controlEvent("replacement", { epoch: "ep_2" })));
    await waitUntil(() => timeline.pending.length === 1);
    const replacement = timeline.pending.shift()!;
    expect(replacement.options).toMatchObject({ direction: "tail", limit: 32 });
    replacement.resolve(page({
      epoch: "ep_2",
      window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
      endCursor: { epoch: "ep_2", seq: 1 },
      entries: [entry(1, 1, { type: "assistant_message", text: "fresh" })],
    }));
    const frame = await harness.next();
    expect(frame).toMatchObject({ type: "reset", reason: "replacement", recoveryVersion: 2 });
    expect(JSON.stringify(frame)).not.toContain("STALE PAGE");
  });

  it("V4 closes on retarget and drops late session callbacks", async () => {
    const timeline = new TestTimeline(() => page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] }));
    let valid = true;
    const signals: Array<() => void> = [];
    const harness = start({ timeline, isValid: () => valid, registerSignal: (listener) => { signals.push(listener); } });
    await harness.next();
    valid = false;
    signals[0]?.();
    const closed = await harness.next();
    expect(closed).toMatchObject({ type: "closed", reason: "endpoint_changed", recoveryVersion: 1 });
    expect(timeline.releases).toBe(1);
    timeline.emit(liveEvent(3));
    await harness.finished();
  });

  it("handles subscription_restored on the same session with a new recovery version and a catch-up page", async () => {
    let calls = 0;
    const timeline = new TestTimeline((options) => {
      calls += 1;
      if (options.direction === "tail") {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "after") {
        return page({ window: { minSeq: 1, maxSeq: 4, nextSeq: 5 }, startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 }, entries: [entry(4, 4)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("subscription_restored"));
    const pageFrame = await harness.next();
    expect(pageFrame).toMatchObject({ type: "page", recoveryVersion: 2 });
    expect(timeline.requests[1]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 2 } });
    timeline.emit(liveEvent(5));
    expect(await harness.next()).toMatchObject({ type: "entry", recoveryVersion: 2, entry: { seq: 5 } });
    expect(calls).toBe(2);
  });

  it("fences every emitted SSE frame and closes when a late live callback arrives after the session is invalid", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail") {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      return undefined;
    });
    let valid = true;
    const harness = start({ timeline, isValid: () => valid });
    await harness.next();
    valid = false;
    timeline.emit(liveEvent(3));
    expect(await harness.next()).toMatchObject({ type: "closed", reason: "endpoint_changed" });
    expect(timeline.releases).toBe(1);
    await harness.finished();
  });

  it("checks the same-session fence before handling subscription_restored", async () => {
    const timeline = new TestTimeline(() => page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] }));
    let valid = true;
    const harness = start({ timeline, isValid: () => valid });
    await harness.next();
    valid = false;
    timeline.emit(controlEvent("subscription_restored"));
    expect(await harness.next()).toMatchObject({ type: "closed", reason: "endpoint_changed" });
    expect(timeline.requests).toHaveLength(1);
  });

  it("closes on subscribe failure and subscription errors while releasing the subscription", async () => {
    const failing = new TestTimeline();
    failing.rejectReady = true;
    const failed = start({ timeline: failing });
    expect(await failed.next()).toMatchObject({ type: "closed", reason: "subscribe_failed" });
    expect(failing.releases).toBe(1);

    const errorTimeline = new TestTimeline(() => page({ window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: EPOCH, seq: 1 }, entries: [entry(1, 1)] }));
    const errored = start({ timeline: errorTimeline });
    await errored.next();
    errorTimeline.emit(controlEvent("error", { error: "boom" }));
    expect(await errored.next()).toMatchObject({ type: "closed", reason: "subscription_error" });
    expect(errorTimeline.releases).toBe(1);
  });
});

describe("stage chat C10 recovery guards", () => {
  it("uses the public upper bound only for a terminal empty after page and repairs hasNewer without a cursor", async () => {
    const terminal = new TestTimeline((options) => options.direction === "after"
      ? page({ window: { minSeq: 1, maxSeq: 5, nextSeq: 6 }, startCursor: null, endCursor: null, hasNewer: false, entries: [] })
      : undefined);
    const terminalHarness = start({ timeline: terminal, after: { epoch: EPOCH, seq: 5 } });
    const append = await terminalHarness.next();
    expect(append).toMatchObject({ type: "page", recoveryVersion: 1 });
    if (append.type !== "page") throw new Error("expected page");
    expect(append.page.entries).toEqual([]);
    terminal.emit(liveEvent(6));
    expect(await terminalHarness.next()).toMatchObject({ type: "entry", entry: { seq: 6 } });

    let tailCalls = 0;
    const repair = new TestTimeline((options) => {
      if (options.direction === "after") {
        return page({ window: { minSeq: 1, maxSeq: 5, nextSeq: 6 }, hasNewer: true, endCursor: null, entries: [] });
      }
      tailCalls += 1;
      return page({ window: { minSeq: 1, maxSeq: 5, nextSeq: 6 }, endCursor: { epoch: EPOCH, seq: 5 }, entries: [entry(1, 5)] });
    });
    const repairHarness = start({ timeline: repair, after: { epoch: EPOCH, seq: 1 } });
    const reset = await repairHarness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "non_advancing_cursor", recoveryVersion: 2 });
    expect(tailCalls).toBe(1);
  });

  it("repairs a non-advancing cursor after the bounded catch-up limit", async () => {
    const repair = new TestTimeline((options) => {
      if (options.direction === "after") {
        return page({ window: { minSeq: 1, maxSeq: 9, nextSeq: 10 }, endCursor: { epoch: EPOCH, seq: 5 }, hasNewer: true, entries: [] });
      }
      return page({ window: { minSeq: 1, maxSeq: 9, nextSeq: 10 }, endCursor: { epoch: EPOCH, seq: 9 }, entries: [entry(1, 9)] });
    });
    const repairHarness = start({ timeline: repair, after: { epoch: EPOCH, seq: 5 } });
    expect(await repairHarness.next()).toMatchObject({ type: "reset", reason: "non_advancing_cursor", recoveryVersion: 2 });

    const limitTimeline = new TestTimeline((options) => {
      if (options.direction === "after") {
        const seq = options.cursor?.seq ?? 0;
        return page({
          window: { minSeq: 1, maxSeq: 100, nextSeq: 101 },
          startCursor: { epoch: EPOCH, seq: seq + 1 },
          endCursor: { epoch: EPOCH, seq: seq + 1 },
          hasNewer: true,
          entries: [entry(seq + 1, seq + 1)],
        });
      }
      return page({ window: { minSeq: 1, maxSeq: 100, nextSeq: 101 }, endCursor: { epoch: EPOCH, seq: 100 }, entries: [entry(1, 100)] });
    });
    const limitHarness = start({ timeline: limitTimeline, after: { epoch: EPOCH, seq: 1 } });
    for (let index = 0; index < 16; index += 1) {
      expect(await limitHarness.next()).toMatchObject({ type: "page", recoveryVersion: 1 });
    }
    const reset = await limitHarness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "catchup_limit", recoveryVersion: 2 });
  });

  it("accepts overlapping source ranges from after pages and retirement-only pages", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "after" && options.cursor?.seq === 5) {
        return page({
          window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
          startCursor: { epoch: EPOCH, seq: 4 },
          endCursor: { epoch: EPOCH, seq: 6 },
          hasNewer: false,
          entries: [entry(4, 6, { type: "assistant_message", text: "merged across cursor" }, { sourceSeqRanges: [{ startSeq: 4, endSeq: 6 }] })],
        });
      }
      return undefined;
    });
    const harness = start({ timeline, after: { epoch: EPOCH, seq: 5 } });
    const append = await harness.next();
    if (append.type !== "page") throw new Error("expected page");
    expect(append.page.entries[0]).toMatchObject({ seq: 6, startSeq: 4, sourceSeqRanges: [{ startSeq: 4, endSeq: 6 }] });
    timeline.emit(liveEvent(7));
    expect(await harness.next()).toMatchObject({ type: "entry", entry: { seq: 7 } });

    const retirementOnly = new TestTimeline((options) => options.direction === "after"
      ? page({ window: { minSeq: 1, maxSeq: 6, nextSeq: 7 }, endCursor: { epoch: EPOCH, seq: 6 }, hasNewer: false, retirements: [{ retireFromSeq: 2, seq: 6 }], entries: [] })
      : undefined);
    const retirementHarness = start({ timeline: retirementOnly, after: { epoch: EPOCH, seq: 5 } });
    const retirement = await retirementHarness.next();
    if (retirement.type !== "page") throw new Error("expected page");
    expect(retirement.page.entries).toEqual([]);
    expect(retirement.page.retirements).toEqual([{ retireFromSeq: 2, seq: 6 }]);
    retirementOnly.emit(liveEvent(7));
    expect(await retirementHarness.next()).toMatchObject({ type: "entry", entry: { seq: 7 } });
  });

  it("drops same-epoch live overlap and ignored unsequenced events, and recovers on live gaps", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail") {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "after") {
        return page({ window: { minSeq: 1, maxSeq: 5, nextSeq: 6 }, startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 5 }, entries: [entry(3, 5)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(liveEvent(2));
    timeline.emit(liveEvent(undefined));
    await harness.expectNone();
    timeline.emit(liveEvent(3));
    expect(await harness.next()).toMatchObject({ type: "entry", entry: { seq: 3 } });
    timeline.emit(liveEvent(6));
    await waitUntil(() => timeline.requests.length === 2);
    expect(timeline.requests[1]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 3 }, limit: 64 });
    const recovered = await harness.next();
    expect(recovered).toMatchObject({ type: "page", recoveryVersion: 2 });
  });

  it("resets with epoch_changed on an unknown epoch and honors live rewind sequencing", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail" && timeline.requests.length === 1) {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "tail") {
        return page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1, { type: "assistant_message", text: "new" })] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(liveEvent(3, { epoch: "ep_2" }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "epoch_changed", recoveryVersion: 2 });
    if (reset.type !== "reset") throw new Error("expected reset");
    expect(reset.page.epoch).toBe("ep_2");
    timeline.emit(rewindEvent(2, 1, "ep_2"));
    const rewound = await harness.next();
    expect(rewound).toMatchObject({ type: "rewind", epoch: "ep_2", recoveryVersion: 2, retirement: { retireFromSeq: 1, seq: 2 } });
    timeline.emit(liveEvent(3, { epoch: "ep_2" }));
    expect(await harness.next()).toMatchObject({ type: "entry", entry: { seq: 3 }, recoveryVersion: 2 });
  });

  it("recovers via reset when the live buffer overflows during an in-flight read", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail" && timeline.requests.length === 1) {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "tail") {
        return page({ window: { minSeq: 1, maxSeq: 10, nextSeq: 11 }, endCursor: { epoch: EPOCH, seq: 10 }, entries: [entry(1, 10)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("subscription_restored"));
    await waitUntil(() => timeline.pending.length === 1);
    const slow = timeline.pending.shift()!;
    for (let seq = 3; seq < 3 + 300; seq += 1) timeline.emit(liveEvent(seq));
    slow.resolve(page({ window: { minSeq: 1, maxSeq: 20, nextSeq: 21 }, endCursor: { epoch: EPOCH, seq: 20 }, entries: [entry(3, 20)] }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "buffer_overflow" });
    expect(timeline.requests.some((request) => request.direction === "tail" && request.limit === 32)).toBe(true);
  });

  it("notifies retarget listeners per connection only", async () => {
    const seen: string[] = [];
    const unsubscribeA = onConnectionRetarget("con_a", () => seen.push("a"));
    const unsubscribeB = onConnectionRetarget("con_b", () => seen.push("b"));
    try {
      notifyConnectionRetarget("con_a");
      expect(seen).toEqual(["a"]);
    } finally {
      unsubscribeA();
      unsubscribeB();
    }
  });
});

describe("stage chat reset ownership and SDK identity guards", () => {
  it("preserves a pending catchup_limit hard reset when subscription_restored supersedes the in-flight tail", async () => {
    let afterCalls = 0;
    const timeline = new TestTimeline((options) => {
      if (options.direction === "after") {
        afterCalls += 1;
        const seq = options.cursor?.seq ?? 0;
        return page({
          window: { minSeq: 1, maxSeq: 100, nextSeq: 101 },
          startCursor: { epoch: EPOCH, seq: seq + 1 },
          endCursor: { epoch: EPOCH, seq: seq + 1 },
          hasNewer: true,
          entries: [entry(seq + 1, seq + 1)],
        });
      }
      return undefined;
    });
    const harness = start({ timeline, after: { epoch: EPOCH, seq: 1 } });
    for (let index = 0; index < 16; index += 1) {
      expect(await harness.next()).toMatchObject({ type: "page", recoveryVersion: 1 });
    }
    await waitUntil(() => timeline.pending.length === 1);
    const firstTail = timeline.pending.shift()!;
    expect(firstTail.options).toMatchObject({ direction: "tail", limit: 32 });
    timeline.emit(controlEvent("subscription_restored"));
    firstTail.resolve(page({ window: { minSeq: 1, maxSeq: 100, nextSeq: 101 }, endCursor: { epoch: EPOCH, seq: 100 }, entries: [entry(1, 100, { type: "assistant_message", text: "DISCARDED RESET" })] }));
    await waitUntil(() => timeline.pending.length === 1);
    const retryTail = timeline.pending.shift()!;
    expect(retryTail.options).toMatchObject({ direction: "tail", limit: 32 });
    expect(afterCalls).toBe(16);
    retryTail.resolve(page({ window: { minSeq: 1, maxSeq: 101, nextSeq: 102 }, endCursor: { epoch: EPOCH, seq: 101 }, entries: [entry(1, 101, { type: "assistant_message", text: "FRESH RESET" })] }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "catchup_limit", recoveryVersion: 3 });
    expect(JSON.stringify(reset)).not.toContain("DISCARDED RESET");
    expect(JSON.stringify(reset)).toContain("FRESH RESET");
  });

  it("preserves a pending replacement hard reset when rewind supersedes the in-flight tail", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail" && timeline.requests.length === 1) {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("replacement", { epoch: "ep_2" }));
    await waitUntil(() => timeline.pending.length === 1);
    const firstReset = timeline.pending.shift()!;
    expect(firstReset.options).toMatchObject({ direction: "tail", limit: 32 });
    timeline.emit(rewindEvent(3, 1, "ep_2"));
    firstReset.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: "ep_2", seq: 2 }, entries: [entry(1, 2, { type: "assistant_message", text: "STALE TAIL" })] }));
    await waitUntil(() => timeline.pending.length === 1);
    const secondReset = timeline.pending.shift()!;
    expect(secondReset.options).toMatchObject({ direction: "tail", limit: 32 });
    secondReset.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 3, nextSeq: 4 }, endCursor: { epoch: "ep_2", seq: 3 }, entries: [entry(3, 3, { type: "assistant_message", text: "POST REWIND" })] }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "replacement", recoveryVersion: 3 });
    if (reset.type !== "reset") throw new Error("expected reset");
    expect(reset.page.epoch).toBe("ep_2");
    expect(JSON.stringify(reset)).not.toContain("STALE TAIL");
    expect(JSON.stringify(reset)).toContain("POST REWIND");
  });

  it("invalidates stale older-epoch buffers without reset loops and keeps legitimate new-epoch entries", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail" && timeline.requests.length === 1) {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("subscription_restored"));
    await waitUntil(() => timeline.pending.length === 1);
    const afterReq = timeline.pending.shift()!;
    expect(afterReq.options.direction).toBe("after");
    timeline.emit(liveEvent(3, { epoch: EPOCH }));
    timeline.emit(liveEvent(4, { epoch: EPOCH }));
    timeline.emit(liveEvent(5, { epoch: EPOCH }));
    afterReq.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1)] }));
    await waitUntil(() => timeline.pending.length === 1);
    const resetReq = timeline.pending.shift()!;
    expect(resetReq.options).toMatchObject({ direction: "tail", limit: 32 });
    timeline.emit(liveEvent(6, { epoch: EPOCH }));
    timeline.emit(liveEvent(2, { epoch: "ep_2" }, { type: "assistant_message", text: "NEW AUTHORITY NEXT" }));
    resetReq.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1, { type: "assistant_message", text: "authority" })] }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "epoch_changed" });
    if (reset.type !== "reset") throw new Error("expected reset");
    expect(reset.page.epoch).toBe("ep_2");
    const next = await harness.next();
    expect(next).toMatchObject({ type: "entry", epoch: "ep_2", entry: { seq: 2, text: "NEW AUTHORITY NEXT" } });
    timeline.emit(liveEvent(7, { epoch: EPOCH }));
    await harness.expectNone();
    expect(timeline.requests.filter((request) => request.direction === "tail")).toHaveLength(2);
  });

  it("clears remaining stale buffer rows when drain hits an unknown epoch", async () => {
    const timeline = new TestTimeline();
    const harness = start({ timeline });
    await waitUntil(() => timeline.pending.length === 1);
    const initialTail = timeline.pending.shift()!;
    timeline.emit(liveEvent(1, { epoch: "ep_2" }));
    timeline.emit(liveEvent(3, { epoch: EPOCH }));
    timeline.emit(liveEvent(4, { epoch: EPOCH }));
    timeline.emit(liveEvent(5, { epoch: EPOCH }));
    initialTail.resolve(page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] }));
    await waitUntil(() => timeline.pending.length === 1);
    const resetTail = timeline.pending.shift()!;
    resetTail.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1)] }));
    expect(await harness.next()).toMatchObject({ type: "snapshot" });
    expect(await harness.next()).toMatchObject({ type: "reset", reason: "epoch_changed", page: { epoch: "ep_2" } });
    await harness.expectNone();
    expect(timeline.requests.filter((request) => request.direction === "tail")).toHaveLength(2);
  });

  it("rejects raw pages with null agent, missing or mismatched agentId/agent.id, or empty epoch", async () => {
    const cases: Array<{ label: string; raw: RawTimelinePage; reason: string }> = [
      { label: "null agent", raw: page({ agent: null }), reason: "agent_mismatch" },
      { label: "missing agentId", raw: page({ agentId: undefined }), reason: "agent_mismatch" },
      { label: "mismatched agentId", raw: page({ agentId: "agt_other" }), reason: "agent_mismatch" },
      { label: "mismatched agent.id", raw: page({ agent: { id: "agt_other" } }), reason: "agent_mismatch" },
      { label: "empty epoch", raw: page({ epoch: "" }), reason: "timeline_error" },
    ];
    for (const item of cases) {
      const timeline = new TestTimeline(() => item.raw);
      const harness = start({ timeline });
      const closed = await harness.next();
      expect(closed, item.label).toMatchObject({ type: "closed", reason: item.reason });
      expect(timeline.releases, item.label).toBe(1);
    }
  });

  it("ignores live events with missing or mismatched agentId and malformed control events", async () => {
    const timeline = new TestTimeline(() => page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] }));
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(liveEvent(3, { agentId: "agt_other" }));
    timeline.emit(liveEvent(3, { agentId: undefined }));
    timeline.emit({ ...rewindEvent(3, 1), agentId: "agt_other" });
    timeline.emit({ ...controlEvent("replacement", { epoch: "ep_2" }), agentId: "agt_other" });
    timeline.emit({ ...controlEvent("subscription_restored"), agentId: undefined });
    timeline.emit({ ...controlEvent("error", { error: "foreign" }), agentId: "agt_other" });
    timeline.emit(controlEvent("replacement", { epoch: "" }));
    timeline.emit(rewindEvent(3, 1, ""));
    timeline.emit(rewindEvent(1, 3, EPOCH));
    await harness.expectNone();
    expect(timeline.requests).toHaveLength(1);
    timeline.emit(liveEvent(3));
    expect(await harness.next()).toMatchObject({ type: "entry", recoveryVersion: 1, entry: { seq: 3 } });
  });

  it("does not abort an in-flight refetch for invalid or retired-epoch rewind events", async () => {
    const timeline = new TestTimeline((options) => {
      if (options.direction === "tail" && timeline.requests.length === 1) {
        return page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] });
      }
      if (options.direction === "tail") {
        return page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, endCursor: { epoch: "ep_2", seq: 1 }, entries: [entry(1, 1)] });
      }
      return undefined;
    });
    const harness = start({ timeline });
    await harness.next();
    timeline.emit(controlEvent("replacement", { epoch: "ep_2" }));
    const reset = await harness.next();
    expect(reset).toMatchObject({ type: "reset", reason: "replacement", recoveryVersion: 2 });
    timeline.emit(controlEvent("subscription_restored"));
    await waitUntil(() => timeline.pending.length === 1);
    const afterReq = timeline.pending.shift()!;
    timeline.emit(rewindEvent(2, 1, EPOCH));
    timeline.emit(rewindEvent(2, 1, ""));
    timeline.emit(rewindEvent(1, 3, "ep_2"));
    afterReq.resolve(page({ epoch: "ep_2", window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, startCursor: { epoch: "ep_2", seq: 2 }, endCursor: { epoch: "ep_2", seq: 2 }, entries: [entry(2, 2)] }));
    expect(await harness.next()).toMatchObject({ type: "page", recoveryVersion: 3 });
    expect(timeline.requests.filter((request) => request.direction === "after")).toHaveLength(1);
  });

  it("skips refetch when already invalid and fences replacement and error events before handling them", async () => {
    const preInvalid = new TestTimeline();
    preInvalid.holdReady = true;
    let preValid = true;
    const preHarness = start({ timeline: preInvalid, isValid: () => preValid });
    await waitUntil(() => preInvalid.handler !== null);
    preValid = false;
    preInvalid.releaseReady();
    expect(await preHarness.next()).toMatchObject({ type: "closed", reason: "endpoint_changed" });
    expect(preInvalid.requests).toHaveLength(0);

    for (const ev of [controlEvent("replacement", { epoch: "ep_2" }), controlEvent("error", { error: "boom" })]) {
      const timeline = new TestTimeline(() => page({ window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, endCursor: { epoch: EPOCH, seq: 2 }, entries: [entry(1, 2)] }));
      let valid = true;
      const harness = start({ timeline, isValid: () => valid });
      await harness.next();
      valid = false;
      timeline.emit(ev);
      expect(await harness.next()).toMatchObject({ type: "closed", reason: "endpoint_changed" });
      expect(timeline.requests).toHaveLength(1);
    }
  });
});
