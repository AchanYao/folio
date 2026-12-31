// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentDto } from "../shared/dto/collaboration.js";
import { chatDeliveryKey, type ChatBinding, type ChatEntry, type ChatPage, type ChatTimeline } from "../shared/dto/stage-chat.js";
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

function available(p: ChatPage, target: ChatBinding = binding): ChatTimeline {
  return { available: true, ...target, ...p };
}

type Route = { match: (url: string, method: string) => boolean; reply: (url: string, init?: RequestInit) => unknown | Promise<unknown> };

let routes: Route[] = [];
let calls: { url: string; method: string; body: unknown }[] = [];
const originalRequest = api.request.bind(api);
let view: Root | null = null;
let controller: SheetTimelineController | null = null;

beforeEach(() => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  FakeEventSource.instances = [];
  routes = [];
  calls = [];
  controller = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  api.request = (async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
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

function postMessage(handler: (url: string, init?: RequestInit) => unknown) {
  routes.push({
    match: (url, method) => method === "POST" && url.endsWith("/messages"),
    reply: (url, init) => handler(url, init),
  });
}

function getStatus(handler: (url: string) => unknown) {
  routes.push({
    match: (url, method) => method === "GET" && url.includes("/status?"),
    reply: (url) => handler(url),
  });
}

function requestedStatusMessageId(url: string): string {
  const parsed = new URL(url, "http://localhost");
  return decodeURIComponent(parsed.pathname.split("/messages/")[1]!.replace(/\/status$/, ""));
}

/** Status replies must carry the exact 4 binding fields to be taken seriously by fetchMessageStatus. */
function statusReply(url: string, status: string, extra: Record<string, unknown> = {}) {
  return { status, ...binding, messageId: requestedStatusMessageId(url), ...extra };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function commentDto(id: string, notifications: CommentDto["notifications"]): CommentDto {
  return {
    id, taskId, seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "Achan", body: `Comment ${id}`, createdAt: "2026-12-31T10:00:00.000Z",
    kind: "note", status: null, scope: "task", scopeStageId: null, summary: `Comment ${id}`, items: [], parentCommentId: null, targetItemId: null,
    resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null, notifications,
  };
}

async function mount(props: {
  runs: SheetRun[];
  stages?: { id: string; name: string; position: number; status?: string; kind?: string }[];
  comments?: CommentDto[];
  currentRunId?: string | null;
  currentStageId?: string | null;
  closed?: boolean;
  visible?: boolean;
} = { runs: [run({ id: "run_a" })] }) {
  const stages = props.stages ?? [{ id: "stg_run_a", name: "Build", position: 0, status: "active", kind: "agent" }];
  function Harness() {
    controller = useStageChat({
      taskId,
      runs: props.runs,
      stages,
      comments: props.comments ?? [],
      currentRunId: props.currentRunId === undefined ? "run_a" : props.currentRunId,
      currentStageId: props.currentStageId === undefined ? "stg_run_a" : props.currentStageId,
      closed: props.closed ?? false,
      visible: props.visible ?? true,
    });
    return createElement("div", { "data-testid": "harness" }, String(controller.streamStatus));
  }
  await act(async () => view?.unmount());
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Harness)));
  });
  return {
    current: () => controller!,
    rerender: async (next: Parameters<typeof mount>[0]) => mount(next),
  };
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

describe("useStageChat first page, single SSE owner and recovery", () => {
  it("loads the HTTP tail snapshot first, opens one SSE owner from the committed cursor and drops stale frames", async () => {
    getTimeline((url) => {
      expect(url).toContain("direction=tail");
      return available(page());
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    expect(calls.filter((call) => call.url.includes("/timeline?")).map((call) => call.url)).toEqual([
      `/api/tasks/${taskId}/runs/run_a/timeline?direction=tail&limit=32&wholeTurns=true`,
    ]);
    expect(source.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=ep_4&afterSeq=2`);
    expect(current().chatRoute).toBe(true);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2]);

    await act(async () => source.emit("open", ""));
    expect(current().streamStatus).toBe("live");

    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3), recoveryVersion: 2 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);

    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3), recoveryVersion: 3 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    // A frame from an old binding or a regressed recovery version is ignored.
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(4), recoveryVersion: 4, agentId: "agt_other" })));
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(4), recoveryVersion: 1 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(4), recoveryVersion: 5 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4]);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("catches up with bounded after pages on a live gap and reopens a new owner from the new cursor", async () => {
    getTimeline((url) => {
      if (url.includes("direction=tail")) return available(page());
      if (url.includes("direction=after")) {
        expect(url).toContain("epoch=ep_4");
        expect(url).toContain("seq=2");
        expect(url).toContain("limit=64");
        return available(page({
          entries: [entry(3), entry(4), entry(5)],
          endCursor: { epoch: EPOCH, seq: 5 },
          window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
          startCursor: { epoch: EPOCH, seq: 3 },
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(6) })));
    await settle();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 2000, interval: 5 });
    const second = FakeEventSource.instances[1]!;
    expect(first.closed).toBe(true);
    // The catch-up page covers through seq 5; the held live entry is re-delivered by the new stream.
    expect(second.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=ep_4&afterSeq=5`);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(current().gap).toBe(false);
    await act(async () => second.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(6), recoveryVersion: 1 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("falls back to an explicit tail reset when an after page cannot prove progress", async () => {
    let tailCount = 0;
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        tailCount += 1;
        return available(tailCount === 1 ? page() : page({ epoch: "ep_7", entries: [entry(1)], window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, startCursor: { epoch: "ep_7", seq: 1 }, endCursor: { epoch: "ep_7", seq: 1 } }));
      }
      if (url.includes("direction=after")) {
        return available(page({ epoch: EPOCH, entries: [], endCursor: null, hasNewer: true, window: { minSeq: 1, maxSeq: 9, nextSeq: 10 } }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(5) })));
    await settle();
    await vi.waitFor(() => expect(tailCount).toBe(2), { timeout: 2000, interval: 5 });
    expect(current().resetReason).toBe("gap");
    expect(current().gap).toBe(true);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1]);
  });

  it("reconnects with a fresh owner and accepts a new recovery version that resets per HTTP request", async () => {
    getTimeline((url) => {
      if (url.includes("direction=tail")) return available(page());
      if (url.includes("direction=after")) {
        return available(page({ entries: [], endCursor: { epoch: EPOCH, seq: 3 }, startCursor: { epoch: EPOCH, seq: 3 }, window: { minSeq: 1, maxSeq: 3, nextSeq: 4 } }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3), recoveryVersion: 9 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    await act(async () => first.emit("error", ""));
    expect(current().streamStatus).toBe("reconnecting");
    const second = await waitForSource(2);
    expect(first.closed).toBe(true);
    expect(second.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=ep_4&afterSeq=3`);
    // New owner restarts recovery versions: a version lower than the retired owner's must be accepted.
    await act(async () => second.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(4), recoveryVersion: 1 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4]);
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(5), recoveryVersion: 20 })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4]);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("paginates earlier entries from the before cursor without changing the newer window", async () => {
    let beforeCalls = 0;
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(5), entry(6)], startCursor: { epoch: EPOCH, seq: 5 }, endCursor: { epoch: EPOCH, seq: 6 },
          window: { minSeq: 5, maxSeq: 6, nextSeq: 7 }, hasOlder: true,
        }));
      }
      if (url.includes("direction=before")) {
        beforeCalls += 1;
        expect(url).toContain("epoch=ep_4");
        expect(url).toContain("seq=5");
        if (beforeCalls === 1) {
          return available(page({
            entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
            window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
          }));
        }
        return available(page({ entries: [entry(2)], staleCursor: true }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    await waitForSource(1);
    expect(current().hasOlder).toBe(true);
    await act(async () => current().loadEarlier());
    await vi.waitFor(() => expect(current().activeItems.map((item) => item.entry.seq)).toEqual([3, 4, 5, 6]), { timeout: 2000, interval: 5 });
    expect(current().hasOlder).toBe(false);
  });

  it("does not open SSE for a closed task or non-interactive driver and reports comment-only mode", async () => {
    getTimeline(() => available(page()));
    const webhook = await mount({ runs: [run({ id: "run_a", driverType: "webhook", capabilities: { interactiveChat: false } })] });
    expect(webhook.current().chatRoute).toBe(false);
    expect(webhook.current().interactive).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(calls.filter((call) => call.url.includes("/timeline?"))).toHaveLength(0);
    await act(async () => webhook.rerender({ runs: [run({ id: "run_a" })], closed: true }));
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});

describe("useStageChat comments routing, unknown lock and reconciliation", () => {
  it("sends direct chat with a run-scoped message id, dedupes the queued row with the live entry and never resends unknown", async () => {
    let sent = 0;
    getTimeline(() => available(page()));
    postMessage((_url, init) => {
      sent += 1;
      const body = JSON.parse(String(init?.body)) as { text: string; clientMessageId: string };
      if (body.text === "retry me") throw new TypeError("network down");
      return { status: "accepted_queued", messageId: `folio-chat:run_a:${body.clientMessageId}`, ...binding };
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));
    let outcome: unknown;
    await act(async () => { outcome = await current().sendChat("hello agent"); });
    expect(outcome).toEqual({ kind: "accepted" });
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ text: "hello agent", clientMessageId: expect.any(String) });
    const queued = current().localItems[0]!;
    expect(queued).toMatchObject({ state: "queued", source: "chat" });
    expect(queued.messageId).toBe(`folio-chat:run_a:${queued.clientMessageId}`);
    expect(queued.messageId).toMatch(/^folio-chat:run_a:[0-9a-f-]{36}$/);

    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3, { kind: "user", clientMessageId: queued.messageId, text: "hello agent" }) })));
    expect(current().localItems).toHaveLength(0);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);

    await act(async () => { outcome = await current().sendChat("retry me"); });
    expect(outcome).toEqual({ kind: "unknown" });
    expect(current().unknownItems).toHaveLength(1);
    expect(current().localItems[0]).toMatchObject({ state: "unknown", source: "chat", text: "retry me" });
    const postsBefore = calls.filter((call) => call.method === "POST").length;
    const unknownItem = current().unknownItems[0]!;

    getStatus((url) => {
      const parsed = new URL(url, "http://localhost");
      expect(Object.fromEntries(parsed.searchParams)).toEqual({ connectionId: "con_1", endpointGeneration: "4", agentId: "agt_1" });
      return statusReply(url, "confirmed_queued", { source: "queue" });
    });
    await act(async () => current().reconcile(unknownItem));
    await vi.waitFor(() => expect(current().unknownItems).toHaveLength(0), { timeout: 2000, interval: 5 });
    expect(current().localItems[0]).toMatchObject({ state: "confirmed_queued", reconcile: "confirmed_queued" });
    expect(current().reconciledReceipts?.get(chatDeliveryKey({ ...binding, messageId: unknownItem.messageId }))).toBe("confirmed_queued");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(postsBefore);
    expect(sent).toBe(2);
  });

  it("keeps absent_in_window unknown, clears unknown once the entry arrives and reports explicit rejections", async () => {
    getTimeline(() => available(page()));
    let mode: "accepted" | "unknown" | "reject" = "unknown";
    postMessage((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { text: string; clientMessageId: string };
      if (mode === "reject") throw new ApiError(409, "stage_chat.run_changed", { "zh-CN": "当前运行已切换。", en: "The active run changed." });
      if (mode === "accepted") return { status: "accepted_queued", messageId: `folio-chat:run_a:${body.clientMessageId}`, ...binding };
      return { status: "unknown", reason: "unconfirmed", messageId: `folio-chat:run_a:${body.clientMessageId}`, ...binding };
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));
    await act(async () => { await current().sendChat("maybe sent"); });
    expect(current().unknownItems).toHaveLength(1);
    const item = current().unknownItems[0]!;
    getStatus((url) => statusReply(url, "absent_in_window"));
    await act(async () => current().reconcile(item));
    await vi.waitFor(() => expect(current().unknownItems[0]?.reconcile).toBe("absent_in_window"), { timeout: 2000, interval: 5 });
    expect(current().unknownItems).toHaveLength(1);
    // The entry arriving later proves timeline presence and merges with the unknown receipt.
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3, { kind: "user", clientMessageId: item.messageId, text: "maybe sent" }) })));
    expect(current().unknownItems).toHaveLength(0);
    expect(current().activeItems.some((chat) => chat.entry.seq === 3)).toBe(true);

    mode = "reject";
    let outcome: unknown;
    await act(async () => { outcome = await current().sendChat("changed"); });
    expect(outcome).toMatchObject({ kind: "rejected", displayText: { "zh-CN": "当前运行已切换。" } });
    expect(current().localItems).toHaveLength(0);
  });

  it("detects unknown comment receipts only with a complete delivery and reconciles them read-only", async () => {
    getTimeline(() => available(page()));
    const delivery = { ...binding, messageId: "folio-chat:run_a:comment:cmt_1" };
    const baseComment = (id: string, notifications: CommentDto["notifications"]): CommentDto => ({
      id, taskId, seq: 1, ref: "#C1", stageRunId: null, actorType: "human", actorName: "Achan", body: "note", createdAt: "2026-12-31T10:00:00.000Z",
      kind: "note", status: null, scope: "task", scopeStageId: null, summary: "note", items: [], parentCommentId: null, targetItemId: null,
      resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null, notifications,
    });
    const oldReceipt = baseComment("cmt_old", [{ stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "unknown", reason: "unconfirmed" }]);
    const unknownComment = baseComment("cmt_1", [{ stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "unknown", reason: "unconfirmed", delivery }]);
    const { current, rerender } = await mount({ runs: [run({ id: "run_a" })], comments: [oldReceipt, unknownComment] });
    await waitForSource(1);
    expect(current().unknownItems.map((item) => item.key)).toEqual(["comment:cmt_1:folio-chat:run_a:comment:cmt_1"]);
    expect(current().linkedCommentIds.has("cmt_1")).toBe(true);
    getStatus((url) => {
      expect(url).toContain(`/runs/run_a/messages/${encodeURIComponent(delivery.messageId)}/status?`);
      return statusReply(url, "confirmed_timeline", { source: "timeline" });
    });
    await act(async () => current().reconcile(current().unknownItems[0]!));
    await vi.waitFor(() => expect(current().unknownItems).toHaveLength(0), { timeout: 2000, interval: 5 });
    expect(current().localItems[0]).toMatchObject({ source: "comment", state: "confirmed_timeline" });
    expect(current().reconciledReceipts?.get(chatDeliveryKey(delivery))).toBe("confirmed_timeline");

    // A refreshed comment carrying the same delivery merges its live entry into the comment record.
    await act(async () => {
      await rerender({ runs: [run({ id: "run_a" })], comments: [baseComment("cmt_1", [{ stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "sent", delivery }])] });
    });
    const source = FakeEventSource.instances.at(-1)!;
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3, { kind: "user", clientMessageId: delivery.messageId, text: "note" }) })));
    // Paired active entries stay visible at native seq through commentId so the comment renders once, never twice.
    expect(current().activeItems.find((item) => item.entry.seq === 3)).toMatchObject({ commentId: "cmt_1", role: "active", targetRunId: "run_a" });
    expect(current().localItems).toHaveLength(0);
    expect(current().linkedCommentIds.has("cmt_1")).toBe(true);
  });

  it("keeps an unresolved unknown receipt locked across stage switches and visibility changes without resending", async () => {
    getTimeline(() => available(page({ epoch: EPOCH, window: { minSeq: 0, maxSeq: 0, nextSeq: 1 }, startCursor: null, endCursor: null, entries: [] })));
    let posts = 0;
    postMessage(() => {
      posts += 1;
      return { status: "unknown", reason: "unconfirmed", ...binding, messageId: "folio-chat:run_a:00000000-0000-4000-8000-000000000001" };
    });
    const runA = run({ id: "run_a", taskStageId: "stg_a" });
    const runB = run({ id: "run_b", taskStageId: "stg_b", startedAt: "2026-12-31T10:10:00.000Z" });
    const stages = [
      { id: "stg_a", name: "Build", position: 0, status: "active", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "pending", kind: "agent" },
    ];
    function Harness({ currentRunId, currentStageId, visible = true }: { currentRunId: string; currentStageId: string; visible?: boolean }) {
      controller = useStageChat({
        taskId, runs: [runA, runB], stages, comments: [], currentRunId, currentStageId, closed: false, visible,
      });
      return null;
    }
    await act(async () => view?.unmount());
    view = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (props: { currentRunId: string; currentStageId: string; visible?: boolean }) => act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(Harness, props)));
    });
    await render({ currentRunId: "run_a", currentStageId: "stg_a" });
    await waitForSource(1);
    await act(async () => { await controller!.sendChat("unconfirmed text"); });
    expect(controller!.unknownItems).toHaveLength(1);
    expect(posts).toBe(1);

    await render({ currentRunId: "run_b", currentStageId: "stg_b" });
    await waitForSource(2);
    expect(controller!.unknownItems).toHaveLength(1);
    expect(controller!.localItems.some((item) => item.source === "chat" && item.state === "unknown")).toBe(true);
    expect(posts).toBe(1);

    await render({ currentRunId: "run_b", currentStageId: "stg_b", visible: false });
    await render({ currentRunId: "run_b", currentStageId: "stg_b", visible: true });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(3), { timeout: 2000, interval: 5 });
    expect(posts).toBe(1);
    expect(controller!.unknownItems).toHaveLength(1);

    // A fresh mount (login/session boundary) starts empty and still never auto-sends.
    const fresh = await mount({ runs: [runA, runB], stages, currentRunId: "run_b", currentStageId: "stg_b" });
    await waitForSource(4);
    expect(fresh.current().unknownItems).toHaveLength(0);
    expect(posts).toBe(1);
  });

  it("shares one session copy across reuse stages, loads older pages for anchors and renders late targets once", async () => {
    const runA = run({ id: "run_a", taskStageId: "stg_a", status: "delivered", finishedAt: "2026-12-31T10:02:00.000Z", spawnNonce: "na" });
    const runB = run({ id: "run_b", taskStageId: "stg_b", startedAt: "2026-12-31T10:05:00.000Z", spawnNonce: "nb" });
    const stages = [
      { id: "stg_a", name: "Build", position: 0, status: "delivered", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "active", kind: "agent" },
    ];
    let beforeCount = 0;
    getTimeline((url) => {
      if (url.includes("/runs/run_a/")) throw new Error("historical shared session must not create another read/SSE");
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(4, { kind: "user", clientMessageId: "member-late" }), entry(5), entry(6, { kind: "user", clientMessageId: "folio-chat:run_a:late" })],
          startCursor: { epoch: EPOCH, seq: 4 }, endCursor: { epoch: EPOCH, seq: 6 }, window: { minSeq: 4, maxSeq: 6, nextSeq: 7 }, hasOlder: true,
        }));
      }
      if (url.includes("direction=before")) {
        beforeCount += 1;
        return available(page({
          entries: [entry(2), entry(3, { kind: "user", clientMessageId: "reuse:run_b:nb" })],
          startCursor: { epoch: EPOCH, seq: 2 }, endCursor: { epoch: EPOCH, seq: 3 }, window: { minSeq: 2, maxSeq: 3, nextSeq: 4 }, hasOlder: false, hasNewer: true,
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount({ runs: [runA, runB], stages, comments: [], currentRunId: "run_b", currentStageId: "stg_b" });
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));
    await vi.waitFor(() => expect(beforeCount).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
    expect(FakeEventSource.instances).toHaveLength(1);
    await vi.waitFor(() => expect(current().activeItems.map((item) => item.entry.seq)).toEqual([4, 5, 6]), { timeout: 2000, interval: 5 });
    const late = current().activeItems.find((item) => item.entry.seq === 6)!;
    expect(late).toMatchObject({ role: "late", targetRunId: "run_a", windowRunId: "run_b" });
    expect(current().activeItems.some((item) => item.entry.clientMessageId === "reuse:run_b:nb")).toBe(false);
    const foldA = current().folds.find((fold) => fold.stageId === "stg_a")!;
    await act(async () => foldA.onExpand());
    const expandedA = current().folds.find((fold) => fold.stageId === "stg_a")!;
    expect(expandedA.expanded).toBe(true);
    // Entry 2 belongs to A by the proven native window; the late target at seq 6 is shown once in the active feed only.
    expect(expandedA.entries.map((item) => item.entry.seq)).toEqual([2]);
  });

  it("reads historical sessions lazily without SSE and shows unproven attachments once", async () => {
    const activeRun = run({ id: "run_active", taskStageId: "stg_b", paseoAgentId: "agt_active" });
    const historyBinding: ChatBinding = { connectionId: "con_2", endpointGeneration: 1, agentId: "agt_hist" };
    const historyRun = run({ id: "run_hist", taskStageId: "stg_a", status: "delivered", finishedAt: "2026-12-31T09:00:00.000Z", connectionId: "con_2", paseoEndpointGeneration: 1, paseoAgentId: "agt_hist", spawnNonce: "nh" });
    const stages = [
      { id: "stg_a", name: "Build", position: 0, status: "delivered", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "active", kind: "agent" },
    ];
    getTimeline((url) => {
      if (url.includes("/runs/run_active/") || url.includes("/runs/run_attach/")) {
        return available(page({ entries: [entry(1)], startCursor: { epoch: EPOCH, seq: 1 }, endCursor: { epoch: EPOCH, seq: 1 }, window: { minSeq: 1, maxSeq: 1, nextSeq: 2 } }), { ...binding, agentId: "agt_active" });
      }
      if (url.includes("/runs/run_hist/")) {
        return available(page({ epoch: "ep_2", entries: [entry(1), entry(2, { kind: "user", clientMessageId: "member" })], startCursor: { epoch: "ep_2", seq: 1 }, endCursor: { epoch: "ep_2", seq: 2 }, window: { minSeq: 1, maxSeq: 2, nextSeq: 3 } }), historyBinding);
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount({ runs: [historyRun, activeRun], stages, comments: [], currentRunId: "run_active", currentStageId: "stg_b" });
    await waitForSource(1);
    expect(calls.filter((call) => call.url.includes("/runs/run_hist/"))).toHaveLength(0);
    const fold = current().folds.find((item) => item.stageId === "stg_a")!;
    await act(async () => fold.onExpand());
    await vi.waitFor(() => expect(current().folds.find((item) => item.stageId === "stg_a")?.loaded).toBe(true), { timeout: 2000, interval: 5 });
    const loaded = current().folds.find((item) => item.stageId === "stg_a")!;
    expect(loaded.entries.map((item) => item.entry.seq)).toEqual([1, 2]);
    expect(FakeEventSource.instances).toHaveLength(1);

    const firstShared = run({
      id: "run_first", taskStageId: "stg_a", status: "delivered", finishedAt: "2026-12-31T09:30:00.000Z",
      connectionId: binding.connectionId, paseoEndpointGeneration: binding.endpointGeneration, paseoAgentId: "agt_active", spawnNonce: "nf",
    });
    const attachedRun = run({ id: "run_attach", taskStageId: "stg_b", paseoAgentId: "agt_active", spawnNonce: null });
    // Reuse the same active session with an attached (anchor-free) second run: no boundary can be proven.
    const attached = await mount({ runs: [firstShared, attachedRun], stages, comments: [], currentRunId: "run_attach", currentStageId: "stg_b" });
    await waitForSource(2);
    await vi.waitFor(() => expect(attached.current().activeItems.length).toBeGreaterThan(0), { timeout: 2000, interval: 5 });
    expect(attached.current().folds.find((item) => item.stageId === "stg_b")?.runId).toBe("run_attach");
    expect(attached.current().activeItems.every((item) => item.role === "unproven" && item.unprovenReason === "anchor-missing")).toBe(true);
  });


describe("useStageChat state rework guarantees", () => {
  type DynamicProps = {
    taskId?: string;
    runs: SheetRun[];
    stages?: { id: string; name: string; position: number; status?: string; kind?: string }[];
    comments?: CommentDto[];
    currentRunId?: string | null;
    currentStageId?: string | null;
    closed?: boolean;
    visible?: boolean;
  };
  const defaultStages = [{ id: "stg_run_a", name: "Build", position: 0, status: "active", kind: "agent" }];

  async function mountDynamic(initial: DynamicProps) {
    let latest = initial;
    function Harness() {
      controller = useStageChat({
        taskId: latest.taskId ?? taskId,
        runs: latest.runs,
        stages: latest.stages ?? (initial.stages ?? defaultStages),
        comments: latest.comments ?? [],
        currentRunId: latest.currentRunId === undefined ? "run_a" : latest.currentRunId,
        currentStageId: latest.currentStageId === undefined ? "stg_run_a" : latest.currentStageId,
        closed: latest.closed ?? false,
        visible: latest.visible ?? true,
      });
      return null;
    }
    await act(async () => view?.unmount());
    view = createRoot(document.body.appendChild(document.createElement("div")));
    const render = async (next: DynamicProps) => {
      latest = next;
      await act(async () => { view?.render(createElement(LanguageProvider, null, createElement(Harness))); });
    };
    await render(initial);
    return { render, current: () => controller! as SheetTimelineController & { retry?: () => void } };
  }

  it("fences before pages against in-flight rewind and same-epoch reset", async () => {
    let beforeCalls = 0;
    let beforeGate = deferred<ChatTimeline>();
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(1), entry(2), entry(5), entry(6)], startCursor: { epoch: EPOCH, seq: 5 }, endCursor: { epoch: EPOCH, seq: 6 },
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
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 5, 6]);

    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(1), { timeout: 2000, interval: 5 });
    await act(async () => source.emit("rewind", frame("rewind", { epoch: EPOCH, retirement: { retireFromSeq: 5, seq: 7 } })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2]);
    beforeGate.resolve(available(page({
      entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
      window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
    })));
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2]);
    expect(current().loadingEarlier).toBe(false);

    beforeGate = deferred<ChatTimeline>();
    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(2), { timeout: 2000, interval: 5 });
    // Same epoch, same owner, new snapshot: this is a same-epoch rebind that must discard the older read.
    await act(async () => source.emit("reset", frame("reset", {
      page: page({
        epoch: EPOCH, entries: [entry(9)], startCursor: { epoch: EPOCH, seq: 9 }, endCursor: { epoch: EPOCH, seq: 9 },
        window: { minSeq: 9, maxSeq: 9, nextSeq: 10 }, hasOlder: true,
      }),
      reason: "rewind",
    })));
    expect(current().resetReason).toBe("rewind");
    beforeGate.resolve(available(page({
      entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
      window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
    })));
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([9]);
  });

  it("keeps the cached timeline across visibility hide/restore and resumes from the committed after cursor", async () => {
    let tailCount = 0;
    const afterUrls: string[] = [];
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        tailCount += 1;
        return available(page({
          entries: [entry(1), entry(2)], startCursor: { epoch: EPOCH, seq: 1 }, endCursor: { epoch: EPOCH, seq: 2 },
          window: { minSeq: 1, maxSeq: 2, nextSeq: 3 }, hasOlder: false,
        }));
      }
      if (url.includes("direction=after")) {
        afterUrls.push(url);
        return available(page({
          entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
          window: { minSeq: 1, maxSeq: 4, nextSeq: 5 }, hasOlder: false,
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { render, current } = await mountDynamic({ runs: [run({ id: "run_a" })], visible: true });
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3) })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);

    await render({ runs: [run({ id: "run_a" })], visible: false });
    expect(first.closed).toBe(true);
    expect(current().streamStatus).toBe("idle");
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    expect(tailCount).toBe(1);
    expect(afterUrls).toHaveLength(0);

    await render({ runs: [run({ id: "run_a" })], visible: true });
    await vi.waitFor(() => expect(afterUrls).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(afterUrls[0]).toContain(`direction=after`);
    expect(afterUrls[0]).toContain(`epoch=${EPOCH}`);
    expect(afterUrls[0]).toContain("seq=3");
    const second = await waitForSource(2);
    expect(second.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=${EPOCH}&afterSeq=4`);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3, 4]);
    expect(current().streamStatus).toBe("live");
    expect(tailCount).toBe(1);
  });

  it("fences before pages across visibility owner changes and binding rebinds", async () => {
    let beforeCalls = 0;
    let beforeGate = deferred<ChatTimeline>();
    const runOtherBinding = run({ id: "run_b", taskStageId: "stg_b", connectionId: "con_2", paseoEndpointGeneration: 1, paseoAgentId: "agt_2", startedAt: "2026-12-31T10:10:00.000Z" });
    getTimeline((url) => {
      if (url.includes("/runs/run_b/")) {
        return available(page({
          epoch: "ep_b", entries: [entry(9)], startCursor: { epoch: "ep_b", seq: 9 }, endCursor: { epoch: "ep_b", seq: 9 },
          window: { minSeq: 9, maxSeq: 9, nextSeq: 10 },
        }), { connectionId: "con_2", endpointGeneration: 1, agentId: "agt_2" });
      }
      if (url.includes("direction=tail")) {
        return available(page({
          entries: [entry(5), entry(6)], startCursor: { epoch: EPOCH, seq: 5 }, endCursor: { epoch: EPOCH, seq: 6 },
          window: { minSeq: 5, maxSeq: 6, nextSeq: 7 }, hasOlder: true,
        }));
      }
      if (url.includes("direction=before")) {
        beforeCalls += 1;
        return beforeGate.promise;
      }
      if (url.includes("direction=after")) {
        return available(page({
          entries: [], startCursor: { epoch: EPOCH, seq: 6 }, endCursor: { epoch: EPOCH, seq: 6 },
          window: { minSeq: 1, maxSeq: 6, nextSeq: 7 }, hasOlder: true, hasNewer: false,
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const stages = [
      { id: "stg_run_a", name: "Build", position: 0, status: "active", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "pending", kind: "agent" },
    ];
    const { render, current } = await mountDynamic({ runs: [run({ id: "run_a" })], stages, visible: true });
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(1), { timeout: 2000, interval: 5 });
    // Hide and restore: a new SSE owner/version is created while the before read is in flight.
    await render({ runs: [run({ id: "run_a" })], stages, visible: false });
    await render({ runs: [run({ id: "run_a" })], stages, visible: true });
    await vi.waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2), { timeout: 2000, interval: 5 });
    beforeGate.resolve(available(page({
      entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
      window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
    })));
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([5, 6]);

    // Binding rebind while another before read is pending: the stale page must not leak into the new session.
    beforeGate = deferred<ChatTimeline>();
    await act(async () => { current().loadEarlier(); });
    await vi.waitFor(() => expect(beforeCalls).toBe(2), { timeout: 2000, interval: 5 });
    await render({ runs: [run({ id: "run_a" }), runOtherBinding], stages, currentRunId: "run_b", currentStageId: "stg_b" });
    await vi.waitFor(() => expect(current().activeItems.map((item) => item.entry.seq)).toEqual([9]), { timeout: 2000, interval: 5 });
    beforeGate.resolve(available(page({
      entries: [entry(3), entry(4)], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 4 },
      window: { minSeq: 3, maxSeq: 4, nextSeq: 5 }, hasOlder: false, hasNewer: true,
    })));
    await settle();
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([9]);
  });

  it("keeps the chat route and cache through transient offline with bounded retries and explicit retry", async () => {
    let online = true;
    let afterCalls = 0;
    getTimeline((url) => {
      if (url.includes("direction=tail")) return available(page());
      if (url.includes("direction=after")) {
        afterCalls += 1;
        if (!online) return { available: false, reason: "offline", entries: [] };
        return available(page({
          entries: [], startCursor: { epoch: EPOCH, seq: 3 }, endCursor: { epoch: EPOCH, seq: 3 },
          window: { minSeq: 1, maxSeq: 3, nextSeq: 4 }, hasNewer: false,
        }));
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    const first = await waitForSource(1);
    await act(async () => first.emit("open", ""));
    await act(async () => first.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(3) })));
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);

    online = false;
    await act(async () => first.emit("closed", frame("closed", { reason: "offline" })));
    expect(current().chatRoute).toBe(true);
    expect(current().streamStatus).toBe("reconnecting");
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);

    await vi.waitFor(() => expect(current().streamStatus).toBe("unavailable"), { timeout: 7000, interval: 20 });
    expect(afterCalls).toBe(2);
    expect(current().chatRoute).toBe(true);
    expect(current().streamUnavailableReason).toBe("offline");
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
    expect(current().resetReason).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(afterCalls).toBe(2);

    online = true;
    await act(async () => { current().retry?.(); });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(FakeEventSource.instances[1]!.url).toBe(`/api/tasks/${taskId}/runs/run_a/stream?afterEpoch=${EPOCH}&afterSeq=3`);
    expect(current().streamStatus).toBe("live");
    expect(current().chatRoute).toBe(true);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1, 2, 3]);
  }, 12000);

  it("keeps initial offline on explicit comment fallback and degrades terminal closures to comments", async () => {
    let online = false;
    let tails = 0;
    getTimeline((url) => {
      if (url.includes("direction=tail")) {
        tails += 1;
        return online ? available(page()) : { available: false, reason: "offline", entries: [] };
      }
      throw new Error(`unexpected ${url}`);
    });
    const { current } = await mount();
    await vi.waitFor(() => expect(current().streamStatus).toBe("unavailable"), { timeout: 2000, interval: 5 });
    expect(tails).toBe(1);
    expect(current().chatRoute).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(tails).toBe(1);
    await act(async () => { current().retry?.(); });
    await vi.waitFor(() => expect(tails).toBe(2), { timeout: 2000, interval: 5 });
    expect(current().chatRoute).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(0);

    online = true;
    await act(async () => { current().retry?.(); });
    await vi.waitFor(() => expect(tails).toBe(3), { timeout: 2000, interval: 5 });
    const source = await waitForSource(1);
    await act(async () => source.emit("open", ""));
    expect(current().chatRoute).toBe(true);
    expect(current().streamStatus).toBe("live");

    await act(async () => source.emit("closed", frame("closed", { reason: "endpoint_changed" })));
    expect(current().chatRoute).toBe(false);
    expect(current().streamStatus).toBe("unavailable");
    expect(current().streamUnavailableReason).toBe("endpoint_changed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(tails).toBe(3);
  }, 12000);

  it("scopes receipts to the task across binding switches, background outcomes and later tasks", async () => {
    const otherBinding: ChatBinding = { connectionId: "con_2", endpointGeneration: 1, agentId: "agt_2" };
    const statusGate = deferred<unknown>();
    const runA = run({ id: "run_a", taskStageId: "stg_a" });
    const runB = run({
      id: "run_b", taskStageId: "stg_b", connectionId: "con_2", paseoEndpointGeneration: 1, paseoAgentId: "agt_2",
      startedAt: "2026-12-31T10:10:00.000Z",
    });
    const stages = [
      { id: "stg_a", name: "Build", position: 0, status: "active", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "pending", kind: "agent" },
    ];
    let posts = 0;
    getTimeline((url) => {
      if (url.includes("/runs/run_b/")) {
        return available(page({
          epoch: "ep_b", entries: [], startCursor: null, endCursor: null, window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
        }), otherBinding);
      }
      return available(page({
        epoch: EPOCH, entries: [], startCursor: null, endCursor: null, window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      }));
    });
    postMessage((_url, init) => {
      posts += 1;
      const body = JSON.parse(String(init?.body)) as { clientMessageId: string };
      return { status: "unknown", reason: "unconfirmed", ...binding, messageId: `folio-chat:run_a:${body.clientMessageId}` };
    });
    const { render, current } = await mountDynamic({ runs: [runA, runB], stages, currentRunId: "run_a", currentStageId: "stg_a" });
    await waitForSource(1);
    await act(async () => { await current().sendChat("unconfirmed done"); });
    const unknown = current().unknownItems[0]!;
    expect(unknown).toMatchObject({ source: "chat", state: "unknown", runId: "run_a" });
    expect(posts).toBe(1);

    // Switching active run to a different binding clears the timeline cache but must keep the task's receipt.
    await render({ runs: [runA, runB], stages, currentRunId: "run_b", currentStageId: "stg_b" });
    await vi.waitFor(() => expect(current().activeRunId).toBe("run_b"), { timeout: 2000, interval: 5 });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 2000, interval: 5 });
    expect(current().unknownItems).toHaveLength(1);
    expect(current().unknownItems[0]!.binding).toEqual(binding);
    expect(posts).toBe(1);

    getStatus(() => statusGate.promise);
    await act(async () => { current().reconcile(current().unknownItems[0]!); });
    // Outcome arrives while the tab is hidden and a different binding is active.
    await render({ runs: [runA, runB], stages, currentRunId: "run_b", currentStageId: "stg_b", visible: false });
    statusGate.resolve({ status: "confirmed_queued", source: "queue", ...binding, messageId: unknown.messageId });
    await vi.waitFor(() => expect(current().unknownItems).toHaveLength(0), { timeout: 2000, interval: 5 });
    expect(current().reconciledReceipts?.get(chatDeliveryKey({ ...binding, messageId: unknown.messageId }))).toBe("confirmed_queued");
    expect(current().localItems[0]).toMatchObject({ state: "confirmed_queued", binding });
    await render({ runs: [runA, runB], stages, currentRunId: "run_b", currentStageId: "stg_b", visible: true });
    expect(current().unknownItems).toHaveLength(0);
    expect(posts).toBe(1);

    // A different task starts with a clean receipt store.
    await render({ taskId: "tsk_2", runs: [runB], stages, currentRunId: "run_b", currentStageId: "stg_b" });
    await vi.waitFor(() => expect(current().localItems).toHaveLength(0), { timeout: 2000, interval: 5 });
    expect(current().unknownItems).toHaveLength(0);
    expect(posts).toBe(1);
  }, 12000);

  it("records unknown checked submissions, follows alias delivery ids and closes not_sent without resend", async () => {
    getTimeline(() => available(page({ epoch: EPOCH, entries: [], startCursor: null, endCursor: null, window: { minSeq: 0, maxSeq: 0, nextSeq: 1 } })));
    const submissionId = "a".repeat(32);
    const actualId = "folio-chat:run_a:comment:cmt_99";
    const provisionalId = `folio-chat:run_a:submission:${submissionId}`;
    let reply: { status: string; messageId?: string } = { status: "unknown", messageId: actualId };
    let statusCalls = 0;
    getStatus((url) => {
      statusCalls += 1;
      return { status: reply.status, ...binding, messageId: reply.messageId ?? requestedStatusMessageId(url), ...(reply.status === "confirmed_timeline" ? { source: "timeline" } : {}) };
    });
    const { current } = await mount();
    const source = await waitForSource(1);
    await act(async () => { current().recordUnknownSubmission?.({ submissionId, runId: "run_a", text: "checked note" }); });
    expect(current().unknownItems).toHaveLength(1);
    const provisional = current().unknownItems[0]!;
    expect(provisional).toMatchObject({ source: "chat", state: "unknown", messageId: provisionalId, clientMessageId: submissionId, text: "checked note" });
    await act(async () => { current().recordUnknownSubmission?.({ submissionId, runId: "run_a", text: "checked note" }); });
    expect(current().localItems).toHaveLength(1);

    await act(async () => current().reconcile(provisional));
    await vi.waitFor(() => expect(current().unknownItems[0]).toMatchObject({ messageId: actualId, state: "unknown" }), { timeout: 2000, interval: 5 });
    // A still-checking alias resolves to a real ID; the corresponding live row can clear the lock.
    await act(async () => source.emit("entry", frame("entry", { epoch: EPOCH, entry: entry(1, { kind: "user", clientMessageId: actualId, text: "checked note" }) })));
    expect(current().localItems).toHaveLength(0);
    expect(current().activeItems.map((item) => item.entry.seq)).toEqual([1]);

    const secondSubmission = "b".repeat(32);
    reply = { status: "not_sent" };
    await act(async () => { current().recordUnknownSubmission?.({ submissionId: secondSubmission, runId: "run_a", text: "definitely skipped" }); });
    expect(current().unknownItems).toHaveLength(1);
    await act(async () => current().reconcile(current().unknownItems[0]!));
    await vi.waitFor(() => expect(current().unknownItems).toHaveLength(0), { timeout: 2000, interval: 5 });
    expect(current().localItems).toHaveLength(0);
    expect(current().reconciledReceipts?.get(chatDeliveryKey({ ...binding, messageId: `folio-chat:run_a:submission:${secondSubmission}` }))).toBe("not_sent");
    expect(statusCalls).toBe(2);
  });

  it("records a checked submission against the captured binding even after its run rebinds", async () => {
    getTimeline(() => available(page({ epoch: EPOCH, entries: [], startCursor: null, endCursor: null, window: { minSeq: 0, maxSeq: 0, nextSeq: 1 } })));
    const { current, render } = await mountDynamic({ runs: [run({ id: "run_a" })] });
    await waitForSource(1);
    const captured = current().recordUnknownSubmission!;
    const rebound = run({ id: "run_a", paseoAgentId: "agt_rebound" });
    await render({ runs: [rebound], currentRunId: "run_a" });
    await act(async () => { captured({ submissionId: "d".repeat(32), runId: "run_a", text: "original" }); });
    expect(current().unknownItems[0]).toMatchObject({ runId: "run_a", binding });
  });

  it("shares one historical session copy across runs bound to the same session and attributes per anchor", async () => {
    const sharedBinding: ChatBinding = { connectionId: "con_2", endpointGeneration: 1, agentId: "agt_hist" };
    const hist1 = run({
      id: "run_h1", taskStageId: "stg_a", status: "delivered", finishedAt: "2026-12-31T09:05:00.000Z",
      connectionId: "con_2", paseoEndpointGeneration: 1, paseoAgentId: "agt_hist", spawnNonce: "n1", startedAt: "2026-12-31T09:00:00.000Z",
    });
    const hist2 = run({
      id: "run_h2", taskStageId: "stg_b", status: "delivered", finishedAt: "2026-12-31T09:20:00.000Z",
      connectionId: "con_2", paseoEndpointGeneration: 1, paseoAgentId: "agt_hist", spawnNonce: "n2", startedAt: "2026-12-31T09:10:00.000Z",
    });
    const activeRun = run({ id: "run_active", taskStageId: "stg_c", paseoAgentId: "agt_active" });
    const stages = [
      { id: "stg_a", name: "Build", position: 0, status: "delivered", kind: "agent" },
      { id: "stg_b", name: "Review", position: 1, status: "delivered", kind: "agent" },
      { id: "stg_c", name: "Ship", position: 2, status: "active", kind: "agent" },
    ];
    const historyUrls: string[] = [];
    getTimeline((url) => {
      if (url.includes("/runs/run_h1/") || url.includes("/runs/run_h2/")) {
        historyUrls.push(url);
        return available(page({
          epoch: "ep_2", entries: [entry(1), entry(2), entry(3, { kind: "user", clientMessageId: "reuse:run_h2:n2" }), entry(4)],
          startCursor: { epoch: "ep_2", seq: 1 }, endCursor: { epoch: "ep_2", seq: 4 }, window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        }), sharedBinding);
      }
      return available(page({
        epoch: EPOCH, entries: [entry(10)], startCursor: { epoch: EPOCH, seq: 10 }, endCursor: { epoch: EPOCH, seq: 10 },
        window: { minSeq: 10, maxSeq: 10, nextSeq: 11 },
      }), { ...binding, agentId: "agt_active" });
    });
    const { current } = await mount({
      runs: [hist1, hist2, activeRun], stages, currentRunId: "run_active", currentStageId: "stg_c",
    });
    await waitForSource(1);
    const foldA = current().folds.find((fold) => fold.stageId === "stg_a")!;
    await act(async () => foldA.onExpand());
    await vi.waitFor(() => expect(current().folds.find((fold) => fold.stageId === "stg_a")?.loaded).toBe(true), { timeout: 2000, interval: 5 });
    expect(historyUrls).toHaveLength(1);
    expect(historyUrls[0]).toContain("/runs/run_h1/timeline");
    const foldB = current().folds.find((fold) => fold.stageId === "stg_b")!;
    await act(async () => foldB.onExpand());
    await vi.waitFor(() => expect(current().folds.find((fold) => fold.stageId === "stg_b")?.loaded).toBe(true), { timeout: 2000, interval: 5 });
    expect(historyUrls).toHaveLength(1);
    expect(current().folds.find((fold) => fold.stageId === "stg_a")?.entries.map((item) => item.entry.seq)).toEqual([1, 2]);
    expect(current().folds.find((fold) => fold.stageId === "stg_b")?.entries.map((item) => item.entry.seq)).toEqual([4]);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("keeps paired active entries at native seq with commentId and excludes skipped receipts from pairing", async () => {
    const deliveryMessageId = "folio-chat:run_a:comment:cmt_1";
    const skippedMessageId = "folio-chat:run_a:comment:cmt_skip";
    getTimeline(() => available(page({
      entries: [
        entry(1),
        entry(2, { kind: "user", clientMessageId: deliveryMessageId, text: "paired note" }),
        entry(3, { kind: "user", clientMessageId: skippedMessageId, text: "skipped note" }),
      ],
      startCursor: { epoch: EPOCH, seq: 1 }, endCursor: { epoch: EPOCH, seq: 3 }, window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
    })));
    const sent = commentDto("cmt_1", [{
      stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "sent",
      delivery: { ...binding, messageId: deliveryMessageId },
    }]);
    const skipped = commentDto("cmt_skip", [{
      stageId: "stg_run_a", stageName: "Build", stagePosition: 0, status: "skipped", reason: "target_changed",
      delivery: { ...binding, messageId: skippedMessageId },
    }]);
    const { current } = await mount({ runs: [run({ id: "run_a" })], comments: [sent, skipped] });
    await waitForSource(1);
    const paired = current().activeItems.find((item) => item.entry.seq === 2)!;
    expect(paired).toMatchObject({ commentId: "cmt_1", role: "active", targetRunId: "run_a", windowRunId: "run_a" });
    expect(current().activeItems.find((item) => item.entry.seq === 3)?.commentId).toBeUndefined();
    expect(current().pairedCommentIds.has("cmt_1")).toBe(true);
    expect(current().pairedCommentIds.has("cmt_skip")).toBe(false);
    expect(current().linkedCommentIds.has("cmt_1")).toBe(true);
    expect(current().linkedCommentIds.has("cmt_skip")).toBe(false);
  });
});
});
