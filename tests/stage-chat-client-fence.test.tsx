// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatBinding, ChatEntry, ChatPage, ChatTimeline } from "../shared/dto/stage-chat.js";
import { ApiError, api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { useStageChat } from "../client/src/views/detail/sheet/use-stage-chat.js";
import type { SheetRun } from "../client/src/views/detail/sheet/stage-chat-types.js";
import type { SheetTimelineController } from "../client/src/views/detail/sheet/sheet-types.js";

const binding: ChatBinding = { connectionId: "con_1", endpointGeneration: 4, agentId: "agt_1" };
const EPOCH = "ep_4";
const taskId = "tsk_1";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  closed = false;
  listeners = new Map<string, Set<(event: Event) => void>>();
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, fn: (event: Event) => void) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(fn);
  }
  removeEventListener(name: string, fn: (event: Event) => void) {
    this.listeners.get(name)?.delete(fn);
  }
  close() { this.closed = true; }
  emit(name: string, payload: unknown) {
    const event = new MessageEvent(name, { data: typeof payload === "string" ? payload : JSON.stringify(payload) });
    for (const fn of [...(this.listeners.get(name) ?? [])]) fn(event);
  }
}

function run(overrides: Partial<SheetRun> & { id: string }): SheetRun {
  return {
    taskStageId: `stg_${overrides.id}`, status: "running", connectionId: binding.connectionId, paseoAgentId: binding.agentId,
    paseoEndpointGeneration: binding.endpointGeneration, spawnNonce: `nonce_${overrides.id}`, startedAt: "2026-12-31T10:00:00.000Z",
    paseoAgentTitle: "Builder", provider: "omp/viate/grok", ...overrides,
  };
}

function entry(seq: number, extra: Partial<ChatEntry> = {}): ChatEntry {
  return {
    seq, startSeq: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], turnId: `turn_${seq}`,
    kind: "assistant", text: `text ${seq}`, timestamp: `2026-12-31T10:00:${String(seq).padStart(2, "0")}.000Z`,
    ...extra,
  };
}

function page(overrides: Partial<ChatPage> = {}): ChatPage {
  return {
    epoch: EPOCH, window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, startCursor: { epoch: EPOCH, seq: 1 }, endCursor: { epoch: EPOCH, seq: 2 },
    hasOlder: false, hasNewer: false, gap: false, staleCursor: false, reset: false, retirements: [], entries: [entry(1), entry(2)],
    ...overrides,
  };
}

function available(p: ChatPage): ChatTimeline {
  return { available: true, ...binding, ...p };
}

type Route = { match: (url: string, method: string) => boolean; reply: (url: string, init?: RequestInit) => unknown | Promise<unknown> };

let routes: Route[] = [];
let view: Root | null = null;
let controller: SheetTimelineController | null = null;
const originalRequest = api.request.bind(api);

beforeEach(() => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  FakeEventSource.instances = [];
  routes = [];
  controller = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  api.request = (async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const route = routes.find((item) => item.match(url, method));
    if (!route) throw new ApiError(404, "not_found", { "zh-CN": "not found", en: "not found" });
    return await route.reply(url, init);
  }) as typeof api.request;
});

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  api.request = originalRequest;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function getTimeline(handler: (url: string, init?: RequestInit) => unknown) {
  routes.push({
    match: (url, method) => method === "GET" && url.includes("/timeline?"),
    reply: (url, init) => handler(url, init),
  });
}

function deferred<T>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

async function mount(runs: SheetRun[] = [run({ id: "run_a" })]) {
  const stages = [{ id: "stg_run_a", name: "Build", position: 0, status: "active", kind: "agent" }];
  function Harness() {
    controller = useStageChat({
      taskId, runs, stages, comments: [],
      currentRunId: "run_a", currentStageId: "stg_run_a", closed: false, visible: true,
    });
    return createElement("div", null, String(controller.streamStatus));
  }
  await act(async () => view?.unmount());
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Harness)));
  });
  return { current: () => controller! };
}

async function settle() {
  await act(async () => { await Promise.resolve(); });
}

async function waitForSource(count: number) {
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(count), { timeout: 2000, interval: 5 });
  return FakeEventSource.instances[count - 1]!;
}

function frame(type: string, payload: Record<string, unknown> = {}) {
  return { type, ...binding, recoveryVersion: 2, ...payload };
}

const beforePage = () => available(page({
  entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
  window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
}));

describe("useStageChat owner-local recoveryVersion fence and invalid page recovery", () => {
  it("resumes the bounded search for reuse anchors after a higher SSE page fences the initial before request", async () => {
    const firstBefore = deferred<ChatTimeline>();
    const anchor = entry(4, { kind: "user", clientMessageId: "reuse:run_a:nonce_run_a" });
    const older = page({ entries: [anchor, entry(5)], startCursor: { epoch: EPOCH, seq: 4 }, endCursor: { epoch: EPOCH, seq: 5 } });
    const calls: string[] = [];
    getTimeline((url) => {
      if (url.includes("direction=tail")) return available(page({ entries: [entry(6)], startCursor: { epoch: EPOCH, seq: 6 }, endCursor: { epoch: EPOCH, seq: 6 }, hasOlder: true }));
      calls.push(url);
      return calls.length === 1 ? firstBefore.promise : available(older);
    });
    const { current } = await mount([run({ id: "run_previous", status: "delivered", startedAt: "2026-12-31T09:00:00Z" }), run({ id: "run_a" })]);
    const source = await waitForSource(1);
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2000, interval: 5 });
    await act(async () => source.emit("page", frame("page", { recoveryVersion: 2, page: page({
      entries: [], startCursor: null, endCursor: null, window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
    }) })));
    firstBefore.resolve(available(older));
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(new URL(calls[1]!, "http://localhost").searchParams.get("seq")).toBe("6");
    expect(current().activeItems.some((item) => item.entry.seq === 5)).toBe(true);
  });

  it("keeps history readable but disables chat routing for an auto-reject parked run", async () => {
    getTimeline(() => available(page()));
    const parked = Object.assign(run({ id: "run_a", kind: "agent", status: "waiting_human" }), { autoRejectParked: true });
    const { current } = await mount([parked]);
    await waitForSource(1);
    expect(current().activeItems).toHaveLength(2);
    expect(current().chatRoute).toBe(false);
    await expect(current().sendChat("must not send")).resolves.toMatchObject({ kind: "rejected" });
  });

  it("fences an in-flight before page on any higher recoveryVersion frame and rejects regressed frames", async () => {
    let beforeCalls = 0;
    let beforeGate = deferred<ChatTimeline>();
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(1), entry(2), entry(5), entry(6)],
          startCursor: { epoch: EPOCH, seq: 5 }, endCursor: { epoch: EPOCH, seq: 6 },
          window: { minSeq: 1, maxSeq: 6, nextSeq: 7 }, hasOlder: true,
        }));
      }
      if (url.includes("direction=before")) {
        beforeCalls += 1;
        return beforeGate.promise;
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));

    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(1), { timeout: 2000, interval: 5 });
    // A higher recoveryVersion on a live entry invalidates the in-flight before read.
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(7), recoveryVersion: 2 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7]);
    beforeGate.resolve(beforePage());
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7]);
    expect(current().loadingEarlier).toBe(false);

    beforeGate = deferred<ChatTimeline>();
    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(2), { timeout: 2000, interval: 5 });
    // The same scenario via a catch-up page with no retirements and a higher recoveryVersion.
    await act(async () => source.emit("page", frame("page", {
      recoveryVersion: 3,
      page: page({
        epoch: EPOCH, entries: [entry(8)], startCursor: { epoch: EPOCH, seq: 8 }, endCursor: { epoch: EPOCH, seq: 8 },
        window: { minSeq: 1, maxSeq: 8, nextSeq: 9 }, hasOlder: true, hasNewer: false,
      }),
    })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7, 8]);
    beforeGate.resolve(beforePage());
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7, 8]);

    // Regressed versions are rejected inside one owner; a higher version still applies.
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(9), recoveryVersion: 2 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7, 8]);
    await act(async () => source.emit("entry", frame("entry", { agentId: "foreign-agent", epoch: EPOCH, entry: entry(9), recoveryVersion: 99 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7, 8]);
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(9), recoveryVersion: 4 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7, 8, 9]);
  });

  it("keeps a same-version append page non-fencing while still merging the in-flight before read", async () => {
    let beforeCalls = 0;
    const beforeGate = deferred<ChatTimeline>();
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(1), entry(2), entry(5), entry(6)],
          startCursor: { epoch: EPOCH, seq: 5 }, endCursor: { epoch: EPOCH, seq: 6 },
          window: { minSeq: 1, maxSeq: 6, nextSeq: 7 }, hasOlder: true,
        }));
      }
      if (url.includes("direction=before")) {
        beforeCalls += 1;
        return beforeGate.promise;
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(7), recoveryVersion: 4 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6, 7]);
    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(1), { timeout: 2000, interval: 5 });
    await act(async () => source.emit("page", frame("page", {
      recoveryVersion: 4,
      page: page({
        epoch: EPOCH, entries: [entry(8)], startCursor: { epoch: EPOCH, seq: 8 }, endCursor: { epoch: EPOCH, seq: 8 },
        window: { minSeq: 1, maxSeq: 8, nextSeq: 9 }, hasOlder: true, hasNewer: false,
      }),
    })));
    beforeGate.resolve(beforePage());
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  const invalidPages: { label: string; patch: Partial<ChatPage> }[] = [
    { label: "epoch mismatch", patch: { epoch: "ep_9" } },
    { label: "gap", patch: { gap: true } },
    { label: "staleCursor", patch: { staleCursor: true } },
    { label: "reset", patch: { reset: true } },
  ];

  it.each(invalidPages)("recovers from the owned cursor when a page frame carries $label", async ({ patch }) => {
    const afterUrls: string[] = [];
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(1), entry(2)], startCursor: { epoch: EPOCH, seq: 1 }, endCursor: { epoch: EPOCH, seq: 2 },
          window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        }));
      }
      if (url.includes("direction=after")) {
        afterUrls.push(url);
        return available(page({
          entries: [entry(3)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 3 },
          window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    const badEpoch = patch.epoch ?? EPOCH;
    await act(async () => first.emit("page", frame("page", {
      recoveryVersion: 2,
      page: page({
        epoch: badEpoch, entries: [entry(9)], startCursor: { epoch: badEpoch, seq: 9 }, endCursor: { epoch: badEpoch, seq: 9 },
        window: { minSeq: 9, maxSeq: 9, nextSeq: 10 },
        ...patch,
      }),
    })));
    await vi.waitFor(() => expect(afterUrls).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(afterUrls[0]).toContain("direction=after");
    expect(afterUrls[0]).toContain(`epoch=${EPOCH}`);
    expect(afterUrls[0]).toContain("seq=2");
    const second = await waitForSource(2);
    expect(first.closed).toBe(true);
    expect(second.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=${EPOCH}&afterSeq=3`);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    expect(current().gap).toBe(false);
    expect(current().streamStatus).toBe("live");
  });
});
