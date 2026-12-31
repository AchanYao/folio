// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "../client/src/app.js";
import { DECK_MODE_STORAGE_KEY } from "../client/src/features/factory-canvas/deck-mode.js";

class TrackingEventSource {
  static CLOSED = 2;
  static instances: TrackingEventSource[] = [];
  readyState = 1;
  url: string;
  closed = false;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    TrackingEventSource.instances.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      for (const fn of this.listeners.get("open") ?? []) fn(new Event("open"));
    });
  }

  addEventListener(type: string, listener: EventListener) {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closed = true;
    this.readyState = TrackingEventSource.CLOSED;
  }
}

describe("App A9/A10/INV-1 polling, deep-link priority, and hidden-tab 0 SSE", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    vi.useFakeTimers();
    TrackingEventSource.instances = [];
    vi.stubGlobal("EventSource", TrackingEventSource);
    vi.stubGlobal("matchMedia", vi.fn((q: string) => ({
      matches: q.includes("1024") || q.includes("641") || q.includes("min-width"),
      addEventListener: () => {},
      removeEventListener: () => {},
    })));
    host = document.createElement("div");
    document.body.appendChild(host);
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function installBaseFetch(recordedUrls: string[]) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      recordedUrls.push(url);
      if (url.startsWith("/api/auth/me")) {
        return new Response(JSON.stringify({
          authRequired: false,
          signedIn: true,
          humanName: "User",
          csrfToken: "csrf_1",
          meta: { demo: false, version: "0.1.1", capabilities: {} },
          onboarding: "completed",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.startsWith("/api/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      if (url.startsWith("/api/task-types")) return new Response(JSON.stringify({ taskTypes: [] }), { status: 200 });
      if (url.startsWith("/api/inbox")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (url.startsWith("/api/tasks/tsk_paper")) {
        return new Response(JSON.stringify({
          task: {
            id: "tsk_paper",
            projectId: "prj_1",
            projectName: "Folio",
            title: "Paper Task",
            description: "",
            status: "in_progress",
            priority: "none",
            taskTypeId: null,
            taskType: null,
            ownerType: "human",
            ownerName: "User",
            ownerAgentKey: null,
            reviewerName: "",
            nextAction: "",
            acceptanceCriteria: "",
            createdAt: "2026-12-31T08:00:00.000Z",
            updatedAt: "2026-12-31T10:00:00.000Z",
            templateId: null,
            archiveAgentOnStageDeliver: false,
            archiveWorkspaceOnWorkflowComplete: false,
            reuseStageAgent: false,
            currentStageId: "stg_1",
            currentRunId: "run_1",
            workflowState: "running",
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
          },
          acceptanceAction: null,
          artifacts: [],
          activity: [],
          associations: [],
          dispatches: [],
          stages: [{
            id: "stg_1", taskId: "tsk_paper", position: 0, name: "Dev", kind: "agent", status: "running",
            connectionId: "conn_1", cwd: "/repo", provider: "claude", modeId: null, thinkingOptionId: null,
            modelCandidates: [], promptTemplate: "", delaySeconds: 0, autoAdvance: true, isolateWorkspace: false,
            allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false,
            defaultRejectPosition: null, concurrencyKey: null, maxConcurrent: null, roleId: null, roleVersion: null,
            createdAt: "2026-12-31T08:00:00.000Z", updatedAt: "2026-12-31T08:00:00.000Z",
          }],
          runs: [{
            id: "run_1", taskId: "tsk_paper", taskStageId: "stg_1", attempt: 1, kind: "agent", driverType: "webhook",
            status: "running", connectionId: "conn_1", paseoWorkspaceId: null, paseoAgentId: null, paseoAgentTitle: null,
            paseoEndpointGeneration: null, provider: null, fallbackHistory: [], error: null,
            startedAt: "2026-12-31T09:00:00.000Z", finishedAt: null, updatedAt: "2026-12-31T09:00:00.000Z",
          }],
          comments: [],
          attachments: [],
          links: [],
          currentWorkspace: null,
          costSummary: null,
          stageStopReason: null,
        }), { status: 200 });
      }
      if (url.startsWith("/api/tasks?")) return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
      if (url.startsWith("/api/connections")) return new Response(JSON.stringify({ connections: [] }), { status: 200 });
      if (url.startsWith("/api/templates")) return new Response(JSON.stringify({ templates: [] }), { status: 200 });
      if (url.startsWith("/api/settings/")) return new Response(JSON.stringify({ showOnBoard: false, enabled: true }), { status: 200 });
      if (url.startsWith("/api/workspaces/recent")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
      if (url.startsWith("/api/schedules")) return new Response(JSON.stringify({ hosts: [] }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    }));
  }

  it("A10: Factory Canvas polls /api/connections at 30s (NO 10s poll) and closes all SSE when tab is hidden", async () => {
    const urls: string[] = [];
    installBaseFetch(urls);
    window.localStorage.setItem(DECK_MODE_STORAGE_KEY, "factory");

    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Factory mode upgrades connections URL to includeClosedAgents=false&includeModelCatalog=false
    const initialConnCalls = urls.filter((u) => u === "/api/connections?includeClosedAgents=false&includeModelCatalog=false");
    expect(initialConnCalls.length).toBeGreaterThanOrEqual(1);

    // Advance 15s -> must NOT have polled at 10s!
    const countBefore = urls.filter((u) => u.startsWith("/api/connections")).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(urls.filter((u) => u.startsWith("/api/connections")).length).toBe(countBefore);

    // Advance another 16s (total 31s) -> 30s poll fires!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(urls.filter((u) => u.startsWith("/api/connections")).length).toBeGreaterThan(countBefore);

    // Hidden tab -> 0 open SSE!
    expect(TrackingEventSource.instances.filter((es) => !es.closed).length).toBe(1);
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(TrackingEventSource.instances.filter((es) => !es.closed).length).toBe(0);
  });

  it("A10: Layer 2 /tasks/:id with Side Chat open fetches connections once with ZERO periodic polling on connections or activeTasks", async () => {
    const urls: string[] = [];
    installBaseFetch(urls);
    window.history.replaceState({}, "", "/tasks/tsk_paper");

    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Click Side Chat toggle button in paper header
    const toggleBtn = Array.from(host.querySelectorAll<HTMLButtonElement>(".task-detail-paper-actions button"))
      .find((b) => b.textContent?.includes("副聊") || b.textContent?.includes("Side chat"));
    expect(toggleBtn).toBeTruthy();

    await act(async () => {
      toggleBtn!.click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    // Upgraded connections & activeTasks fetched once
    expect(urls.some((u) => u === "/api/connections?includeClosedAgents=false&includeModelCatalog=false")).toBe(true);
    expect(urls.some((u) => u === "/api/tasks?activeOnly=true&summary=true&limit=100&sort=updated")).toBe(true);

    const connAfterOpen = urls.filter((u) => u.startsWith("/api/connections")).length;
    const activeAfterOpen = urls.filter((u) => u.startsWith("/api/tasks?activeOnly=true")).length;

    // Advance 65s -> ZERO periodic polling on Layer 2 for both connections and activeTasks!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65_000);
    });
    expect(urls.filter((u) => u.startsWith("/api/connections")).length).toBe(connAfterOpen);
    expect(urls.filter((u) => u.startsWith("/api/tasks?activeOnly=true")).length).toBe(activeAfterOpen);
  });

  it("A9: opening /?inbox=tsk_1 overrides stored factory preference and renders Tide Deck", async () => {
    const urls: string[] = [];
    installBaseFetch(urls);
    window.localStorage.setItem(DECK_MODE_STORAGE_KEY, "factory");
    window.history.replaceState({}, "", "/?inbox=tsk_1");

    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(window.localStorage.getItem(DECK_MODE_STORAGE_KEY)).toBe("tide");
    expect(host.querySelector(".fc-root")).toBeNull();
    expect(host.querySelector("#overview-inbox")).toBeTruthy();
  });
});
