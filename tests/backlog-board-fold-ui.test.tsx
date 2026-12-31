// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Board, type BoardStartResult } from "../client/src/views/board.js";
import type { MetaDto } from "../shared/dto/common.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
});

function mount(node: ReactElement) {
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
}

async function tick(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function project(id: string, name: string): ProjectDto {
  return {
    id,
    name,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    version: 0,
    isDefault: false,
    worktreeEnabled: true,
    worktreeBase: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}

function task(partial: Partial<TaskDto> & Pick<TaskDto, "id">): TaskDto {
  return {
    projectId: "prj_batch",
    projectName: "Batch Project",
    title: partial.id,
    description: "",
    status: "backlog",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "idle",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    ...partial,
  };
}

function batchTasks(projectId: string, projectName: string, count: number, startSec = 500): TaskDto[] {
  return Array.from({ length: count }, (_, idx) => {
    const ts = new Date(Date.UTC(2026, 11, 19, 12, 0, startSec - idx)).toISOString();
    return task({
      id: `${projectId}_${idx + 1}`,
      projectId,
      projectName,
      title: `Batch item ${idx + 1}`,
      updatedAt: ts,
    });
  });
}

function meta(): MetaDto {
  return { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
}

function pointer(type: string, target: EventTarget, init: PointerEventInit = {}) {
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 10,
    clientY: 10,
    ...init,
  }));
}

describe("backlog project folding UI", () => {
  it("folds >=5 backlog tasks in all-projects board while keeping real total and ordinary cards", () => {
    const batch = batchTasks("prj_batch", "Colab 批处理", 6, 500).map((item, idx) =>
      idx === 2 ? { ...item, workflowState: "waiting_dependencies" as const } : item);
    const daily = [
      task({ id: "daily_1", projectId: "prj_daily", projectName: "日常项目", title: "普通待办 1", updatedAt: "2026-12-19T12:06:00.000Z" }),
      task({ id: "daily_2", projectId: "prj_daily", projectName: "日常项目", title: "普通待办 2", updatedAt: "2026-12-19T12:05:00.000Z" }),
    ];
    mount(createElement(LanguageProvider, null, createElement(Board, {
      tasks: [...batch, ...daily],
      projects: [project("prj_batch", "Colab 批处理"), project("prj_daily", "日常项目")],
      projectId: "",
      status: "",
      onlyWaiting: false,
      onlyFinished: false,
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
    })));

    const lane = document.querySelector<HTMLElement>('.column[data-status="backlog"]')!;
    expect(lane.querySelector("header span")?.textContent).toBe("8");
    const groupCard = lane.querySelector<HTMLButtonElement>('.backlog-group-card[data-project-id="prj_batch"]');
    expect(groupCard).not.toBeNull();
    expect(groupCard?.tagName).toBe("BUTTON");
    expect(groupCard?.classList.contains("task-card")).toBe(false);
    expect(groupCard?.textContent).toContain("Colab 批处理");
    expect(groupCard?.textContent).toContain("6 条");
    expect(groupCard?.textContent).toContain("Batch item 1");
    expect(groupCard?.textContent).toContain("含 1 条等前置");
    expect(lane.querySelectorAll(".task-card")).toHaveLength(2);
    expect(lane.querySelector(".done-history")).toBeNull();
  });

  it("renders English group card copy and updates relative order on priority sort", () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const batch = batchTasks("prj_batch", "Colab Batch", 5, 500).map((item, idx) =>
      idx === 4 ? { ...item, priority: "urgent" as const, title: "Urgent batch lead" } : item);
    const other = task({
      id: "other_1",
      projectId: "prj_other",
      projectName: "Other",
      title: "High priority item",
      priority: "high",
      updatedAt: "2026-12-19T12:10:00.000Z",
    });

    mount(createElement(LanguageProvider, null, createElement(Board, {
      tasks: [other, ...batch],
      projects: [project("prj_batch", "Colab Batch"), project("prj_other", "Other")],
      projectId: "",
      status: "",
      onlyWaiting: false,
      onlyFinished: false,
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
    })));

    const lane = document.querySelector<HTMLElement>('.column[data-status="backlog"]')!;
    const cardIds = () => [...lane.querySelectorAll(".cards > *")].map((node) =>
      node.classList.contains("backlog-group-card") ? `group:${node.getAttribute("data-project-id")}` : node.querySelector(".task-card")?.getAttribute("data-task-id"));
    expect(cardIds()).toEqual(["other_1", "group:prj_batch"]);
    expect(lane.querySelector(".backlog-group-card")?.textContent).toContain("5 tasks");
    expect(lane.querySelector(".backlog-group-card")?.textContent).toContain("View project backlog");

    act(() => {
      const sort = document.querySelector<HTMLSelectElement>('select.task-sort')!;
      sort.value = "priority";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(cardIds()).toEqual(["group:prj_batch", "other_1"]);
    expect(lane.querySelector(".backlog-group-card")?.textContent).toContain("Urgent batch lead");
  });

  it("caps single-project backlog at 10 cards and routes overflow click to onBacklogHistory", () => {
    const historyClicks: number[] = [];
    const twelve = batchTasks("prj_batch", "Batch", 12, 500);
    mount(createElement(LanguageProvider, null, createElement(Board, {
      tasks: twelve,
      projects: [project("prj_batch", "Batch")],
      projectId: "prj_batch",
      status: "",
      onlyWaiting: false,
      onlyFinished: false,
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onBacklogHistory: () => { historyClicks.push(1); },
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
    })));

    const lane = document.querySelector<HTMLElement>('.column[data-status="backlog"]')!;
    expect(lane.querySelector("header span")?.textContent).toBe("12");
    expect(lane.querySelectorAll(".backlog-group-card")).toHaveLength(0);
    expect(lane.querySelectorAll(".task-card")).toHaveLength(10);
    const overflow = lane.querySelector<HTMLButtonElement>(".done-history")!;
    expect(overflow.textContent).toBe("查看全部（还有 2 条）");

    act(() => { overflow.click(); });
    expect(historyClicks).toEqual([1]);
    expect(document.activeElement?.textContent).toBe("列表");
  });

  it("prevents dragging the group card while keeping ordinary backlog cards draggable", async () => {
    const starts: string[] = [];
    const batch = batchTasks("prj_batch", "Batch", 5, 500);
    const daily = task({ id: "daily_1", projectId: "prj_daily", projectName: "Daily", title: "Draggable", updatedAt: "2026-12-19T12:10:00.000Z" });
    const onStartTask = async (id: string): Promise<BoardStartResult> => {
      starts.push(id);
      return { ok: true, task: { ...daily, status: "in_progress", workflowState: "running" } };
    };
    mount(createElement(LanguageProvider, null, createElement(Board, {
      tasks: [daily, ...batch],
      projects: [project("prj_batch", "Batch"), project("prj_daily", "Daily")],
      projectId: "",
      status: "",
      onlyWaiting: false,
      onlyFinished: false,
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: () => {},
      onStatus: () => {},
      onOnlyWaiting: () => {},
      onOnlyFinished: () => {},
      onOpenInbox: () => {},
      onMode: () => {},
      onFinishedHistory: () => {},
      onOpen: () => {},
      onClearQuery: () => {},
      onClearFilters: () => {},
      onRetry: () => {},
      onStartTask,
    })));

    const groupCard = document.querySelector<HTMLButtonElement>(".backlog-group-card")!;
    const inProgress = document.querySelector<HTMLElement>('.column[data-status="in_progress"]')!;
    vi.spyOn(document, "elementFromPoint").mockImplementation(() => inProgress);
    await act(async () => {
      pointer("pointerdown", groupCard, { clientX: 10, clientY: 10 });
      pointer("pointermove", window, { clientX: 120, clientY: 10 });
      pointer("pointerup", window, { clientX: 120, clientY: 10 });
    });
    expect(starts).toEqual([]);
    expect(groupCard.getAttribute("data-dragging")).toBeNull();
    expect(inProgress.querySelector(".drop-hint")).toBeNull();

    const ordinary = document.querySelector<HTMLButtonElement>('.task-card[data-task-id="daily_1"]')!;
    await act(async () => {
      pointer("pointerdown", ordinary, { clientX: 10, clientY: 10 });
      pointer("pointermove", window, { clientX: 120, clientY: 10 });
      pointer("pointerup", window, { clientX: 120, clientY: 10 });
    });
    expect(starts).toEqual(["daily_1"]);
  });

  it("switches to filtered list keeping query/priority/onlyWaiting and URL /tasks, then restores focus on return", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    localStorage.setItem("folio.onboarding.v1", "skipped");
    window.history.replaceState(null, "", "/tasks");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });

    const batch = batchTasks("prj_batch", "Colab 批处理", 6, 500).map((item) => ({
      ...item,
      priority: "high" as const,
      workflowState: "waiting_dependencies" as const,
      title: `生图 ${item.id}`,
    }));
    const other = task({
      id: "other_1",
      projectId: "prj_other",
      projectName: "日常",
      priority: "high",
      workflowState: "waiting_dependencies",
      title: "生图 日常",
      updatedAt: "2026-12-19T12:10:00.000Z",
    });
    const allTasks = [other, ...batch];
    const requestedUrls: string[] = [];

    vi.stubGlobal("fetch", async (raw: string) => {
      const url = new URL(raw, window.location.origin);
      if (url.pathname === "/api/meta") return Response.json(meta());
      if (url.pathname === "/api/auth/me") return Response.json({ humanName: "Tester", csrf: "csrf" });
      if (url.pathname === "/api/inbox") return Response.json({ items: [] });
      if (url.pathname === "/api/projects") return Response.json({ projects: [project("prj_batch", "Colab 批处理"), project("prj_other", "日常")] });
      if (url.pathname === "/api/tasks") {
        requestedUrls.push(`${url.pathname}${url.search}`);
        const q = url.searchParams.get("q") ?? "";
        const pid = url.searchParams.get("projectId") ?? "";
        const st = url.searchParams.get("status") ?? "";
        const pr = url.searchParams.get("priority") ?? "";
        const wf = url.searchParams.get("workflowState") ?? "";
        const filtered = allTasks.filter((item) =>
          (!q || item.title.includes(q))
          && (!pid || item.projectId === pid)
          && (!st || item.status === st)
          && (!pr || item.priority === pr)
          && (!wf || item.workflowState === wf));
        return Response.json({ tasks: filtered });
      }
      if (url.pathname.startsWith("/api/tasks/")) {
        const id = url.pathname.split("/")[3]!;
        const found = allTasks.find((item) => item.id === id) ?? allTasks[0]!;
        return Response.json({ task: found, stages: [], runs: [], comments: [], links: [], attachments: [], artifacts: [] });
      }
      return Response.json({});
    });

    mount(createElement(App));
    await tick(20);

    // Apply priority, onlyWaiting, and search filters.
    const prioritySelect = document.querySelector<HTMLSelectElement>('select[aria-label="优先级"]')!;
    act(() => {
      prioritySelect.value = "high";
      prioritySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const waitingBtn = [...document.querySelectorAll<HTMLButtonElement>("button.waiting-filter")][0]!;
    act(() => { waitingBtn.click(); });
    act(() => { document.querySelector<HTMLButtonElement>(".hz-search")!.click(); });
    const searchInput = document.querySelector<HTMLInputElement>("input.search")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchInput, "生图");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick(350);
    act(() => { document.querySelector<HTMLButtonElement>(".cmd-close")!.click(); });

    const groupCard = document.querySelector<HTMLButtonElement>('.backlog-group-card[data-project-id="prj_batch"]')!;
    expect(groupCard).not.toBeNull();
    act(() => { groupCard.click(); });
    await tick(30);

    expect(window.location.pathname).toBe("/tasks");
    expect(window.location.search).toBe("");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_batch");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="状态"]')?.value).toBe("backlog");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="优先级"]')?.value).toBe("high");
    expect(document.querySelector<HTMLButtonElement>("button.waiting-filter")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".filter-bar")?.textContent).toContain("生图");
    expect(document.querySelectorAll(".task-list tbody tr")).toHaveLength(6);
    expect(requestedUrls.at(-1)).toContain("projectId=prj_batch");
    expect(requestedUrls.at(-1)).toContain("status=backlog");
    expect(requestedUrls.at(-1)).toContain("priority=high");
    expect(requestedUrls.at(-1)).toContain("workflowState=waiting_dependencies");

    const row = document.querySelector<HTMLTableRowElement>('.task-list tr[data-task-id="prj_batch_2"]')!;
    act(() => { row.click(); });
    await tick(30);
    expect(window.location.pathname).toBe("/tasks/prj_batch_2");

    // Return via page back button.
    const backBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === "返回任务")!;
    act(() => { backBtn.click(); });
    await tick(30);
    expect(window.location.pathname).toBe("/tasks");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_batch");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="状态"]')?.value).toBe("backlog");
    expect(document.activeElement?.getAttribute("data-task-id")).toBe("prj_batch_2");

    // Open again and return via browser Back.
    act(() => { document.querySelector<HTMLTableRowElement>('.task-list tr[data-task-id="prj_batch_2"]')!.click(); });
    await tick(30);
    expect(window.location.pathname).toBe("/tasks/prj_batch_2");
    await act(async () => {
      window.history.back();
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await tick(30);
    expect(window.location.pathname).toBe("/tasks");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="项目"]')?.value).toBe("prj_batch");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="状态"]')?.value).toBe("backlog");
    expect(document.activeElement?.getAttribute("data-task-id")).toBe("prj_batch_2");
  });
});
