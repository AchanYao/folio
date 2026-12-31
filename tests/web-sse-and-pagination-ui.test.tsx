// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "@shared/dto/task.js";
import { TASK_EVENT_STREAM_TYPES } from "@shared/task-events.js";
import { App } from "../client/src/app";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language";
import { useTaskEvents, type TaskEventSignal } from "../client/src/lib/use-task-events";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(node: ReturnType<typeof createElement>) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(node));
}

function makeTask(id: string, overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title: `Task ${id}`,
    description: "",
    status: "in_progress",
    priority: "medium",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "Owner",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T01:00:00.000Z",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    ...overrides,
  };
}

function makeProject(): ProjectDto {
  return {
    id: "prj_1",
    name: "Folio",
    isDefault: true,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    archivedAt: null,
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    counts: { backlog: 0, in_progress: 1, blocked: 0, awaiting_review: 0, done: 12, closed: 0 },
  };
}

function makeMinimalConnection(): ConnectionDto {
  return {
    id: "con_1",
    name: "Host A",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    place: "local",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2026-12-24T01:00:00.000Z",
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    fleetSummary: {
      total: 14,
      active: 4,
      running: 2,
      attention: 1,
      hasCriticalAttention: true,
      treeCount: 1,
    },
    modelCatalog: null,
  };
}

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emitOpen() {
    this.readyState = FakeEventSource.OPEN;
    for (const listener of this.listeners.get("open") ?? []) listener(new Event("open"));
  }

  emitNamed(type: string, data: Record<string, unknown>) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  emitError(readyState = FakeEventSource.CONNECTING) {
    this.readyState = readyState;
    for (const listener of this.listeners.get("error") ?? []) listener(new Event("error"));
  }
}

describe("web SSE, visibility pause, connection pruning, and task pagination", () => {
  it("subscribes to every TASK_EVENT_STREAM_TYPES entry, debounces bursts, and degrades after errors", () => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);

    const batches: TaskEventSignal[][] = [];
    let lastStatus = "";
    function Probe({ enabled }: { enabled: boolean }) {
      lastStatus = useTaskEvents({ enabled, onEvents: (batch) => batches.push(batch) });
      return null;
    }

    mount(createElement(Probe, { enabled: true }));
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe("/api/task-events/stream?tail=1");

    act(() => es.emitOpen());
    expect(lastStatus).toBe("live");

    // Emit multiple distinct named events within 300ms -> single batched callback.
    act(() => {
      es.emitNamed(TASK_EVENT_STREAM_TYPES[0], { type: TASK_EVENT_STREAM_TYPES[0], taskId: "tsk_1" });
      es.emitNamed("stage.delivered", { type: "stage.delivered", taskId: "tsk_2" });
    });
    expect(batches).toHaveLength(0);
    act(() => { vi.advanceTimersByTime(320); });
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([
      { type: TASK_EVENT_STREAM_TYPES[0], taskId: "tsk_1" },
      { type: "stage.delivered", taskId: "tsk_2" },
    ]);

    // Consecutive errors close EventSource and degrade to fallback polling.
    act(() => {
      es.emitError();
      es.emitError();
    });
    expect(es.closed).toBe(true);
    expect(lastStatus).toBe("degraded");
  });

  it("uses fleetSummary on Overview, fetches minimal connections, paginates List, searches with limit=8, and pauses polling when hidden", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    window.history.replaceState(null, "", "/tasks");
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);

    const fetchedUrls: string[] = [];
    const listTasksAll = Array.from({ length: 65 }, (_, index) =>
      makeTask(`tsk_p_${String(index + 1).padStart(2, "0")}`, {
        status: index < 5 ? "in_progress" : "done",
        completedAt: index < 5 ? null : `2026-12-24T01:${String(index % 60).padStart(2, "0")}:00.000Z`,
      }),
    );

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(raw);
      const parsed = new URL(raw, "http://127.0.0.1");
      if (parsed.pathname === "/api/meta") return Response.json({ demo: false, authRequired: true });
      if (parsed.pathname === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
      if (parsed.pathname === "/api/projects") return Response.json({ projects: [makeProject()] });
      if (parsed.pathname === "/api/task-types") return Response.json({ taskTypes: [] });
      if (parsed.pathname === "/api/inbox") return Response.json({ items: [] });
      if (parsed.pathname === "/api/connections") return Response.json({ connections: [makeMinimalConnection()] });
      if (parsed.pathname === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
      if (parsed.pathname === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
      if (parsed.pathname === "/api/tasks") {
        if (parsed.searchParams.has("q")) {
          return Response.json({ tasks: listTasksAll.slice(0, 8), total: 23, hasMore: true });
        }
        if (parsed.searchParams.has("finishedLimit")) {
          return Response.json({
            tasks: listTasksAll.slice(0, 10),
            total: 65,
            activeCount: 5,
            finishedTotal: 60,
            hasMoreFinished: true,
          });
        }
        const limit = Number(parsed.searchParams.get("limit") ?? "50");
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const slice = listTasksAll.slice(offset, offset + limit);
        return Response.json({
          tasks: slice,
          total: listTasksAll.length,
          hasMore: offset + slice.length < listTasksAll.length,
        });
      }
      return Response.json({});
    }));

    mount(createElement(App));
    await vi.waitFor(() => {
      expect(fetchedUrls.some((url) => url.startsWith("/api/tasks?"))).toBe(true);
    });

    // Board fetches layered summary slice + minimal connections.
    expect(fetchedUrls.some((url) => url === "/api/connections?includeAgents=false&includeModelCatalog=false")).toBe(true);
    const boardReq = fetchedUrls.find((url) => url.startsWith("/api/tasks?"))!;
    const boardParams = new URL(boardReq, "http://127.0.0.1").searchParams;
    expect(boardParams.get("summary")).toBe("true");
    expect(boardParams.get("finishedLimit")).toBe("5");
    expect(boardParams.get("sort")).toBe("updated");

    // Finished lane header shows accurate finishedTotal (60) and "View all (55 more)".
    await vi.waitFor(() => {
      expect(document.querySelector('.column[data-status="finished"] header span')?.textContent).toBe("60");
    });
    expect(document.querySelector('.column[data-status="finished"] .done-history')?.textContent).toContain("55");

    // Switch to List mode -> loads page 1 (50 rows) and shows Load more button.
    const listBtn = [...document.querySelectorAll<HTMLButtonElement>(".seg button")].find((btn) => btn.textContent === "列表")!;
    act(() => listBtn.click());
    await vi.waitFor(() => {
      expect(document.querySelector(".list-load-more button")?.textContent).toContain("50");
      expect(document.querySelector(".list-load-more button")?.textContent).toContain("65");
    });

    // Click Load more -> fetches offset=50 and renders all 65 rows without button.
    act(() => {
      document.querySelector<HTMLButtonElement>(".list-load-more button")?.click();
    });
    await vi.waitFor(() => {
      expect(fetchedUrls.some((url) => url.includes("offset=50"))).toBe(true);
      expect(document.querySelectorAll("tbody tr")).toHaveLength(65);
      expect(document.querySelector(".list-load-more")).toBeNull();
    });

    // Navigate to Overview -> renders fleetSummary counts even with agents: [].
    const overviewNav = document.querySelector<HTMLButtonElement>(".hz-nav-deck");
    act(() => overviewNav?.click());
    await vi.waitFor(() => expect(document.querySelector(".host-capsule")).not.toBeNull());
    act(() => document.querySelector<HTMLButtonElement>(".host-capsule")?.click());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("14 个会话");
      expect(document.body.textContent).toContain("2 运行中");
      expect(document.body.textContent).toContain("1 待关注");
    });
    act(() => document.querySelector<HTMLButtonElement>(".host-capsule")?.click());

    // GlobalSearch requests summary=true&limit=8&q=... and displays accurate total (23).
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-search")?.click());
    const searchInput = document.querySelector<HTMLInputElement>("input.search")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      searchInput.focus();
      setter?.call(searchInput, "perf");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(fetchedUrls.some((url) => url.includes("q=perf") && url.includes("limit=8") && url.includes("summary=true"))).toBe(true);
      expect(document.querySelector(".search-foot")?.textContent).toContain("23");
    });

    // Backgrounding closes SSE and pauses periodic polling; returning reconnects SSE and refreshes after cooldown.
    expect(FakeEventSource.instances).toHaveLength(1);
    const firstEs = FakeEventSource.instances[0]!;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(firstEs.closed).toBe(true);

    const beforeResume = fetchedUrls.filter((url) => url === "/api/projects").length;
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await vi.waitFor(() => {
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(fetchedUrls.filter((url) => url === "/api/projects").length).toBeGreaterThan(beforeResume);
    });
  });

  it("keeps modelCatalog when free sessions are shown on the board and a create dialog opens", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    window.history.replaceState(null, "", "/tasks");
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const fetchedUrls: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(raw);
      const parsed = new URL(raw, "http://127.0.0.1");
      if (parsed.pathname === "/api/meta") return Response.json({ demo: false, authRequired: true });
      if (parsed.pathname === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
      if (parsed.pathname === "/api/projects") return Response.json({ projects: [makeProject()] });
      if (parsed.pathname === "/api/task-types") return Response.json({ taskTypes: [] });
      if (parsed.pathname === "/api/inbox") return Response.json({ items: [] });
      if (parsed.pathname === "/api/templates") return Response.json({ templates: [] });
      if (parsed.pathname === "/api/connections") return Response.json({ connections: [makeMinimalConnection()] });
      if (parsed.pathname === "/api/settings/free-sessions") return Response.json({ showOnBoard: true, version: 0, updatedAt: null });
      if (parsed.pathname === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
      if (parsed.pathname === "/api/tasks") return Response.json({ tasks: [], total: 0, activeCount: 0, finishedTotal: 0, hasMoreFinished: false });
      return Response.json({});
    }));

    mount(createElement(App));
    await vi.waitFor(() => {
      expect(fetchedUrls.includes("/api/connections?includeClosedAgents=false&includeModelCatalog=false")).toBe(true);
    });

    await vi.waitFor(async () => {
      await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    });
    await vi.waitFor(() => {
      expect(fetchedUrls.includes("/api/connections?includeClosedAgents=false")).toBe(true);
    });
  });
});
