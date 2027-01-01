// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import type { MetaDto } from "../shared/dto/common.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(node: ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
}

async function openManage() {
  if (!document.querySelector(".hz-popover.manage-pop")) {
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  }
  return document.querySelector<HTMLElement>(".hz-popover.manage-pop")!;
}

async function closeManage() {
  if (document.querySelector(".hz-popover.manage-pop")) {
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  }
}

async function chooseLanguage(value: "zh-CN" | "en") {
  const had = Boolean(document.querySelector(".hz-popover.manage-pop"));
  await openManage();
  const select = document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  if (!had) await closeManage();
}

async function openSearchModal() {
  if (!document.querySelector(".hz-popover.manage-pop")) {
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-search")?.click());
  }
  return document.querySelector<HTMLInputElement>("input.search")!;
}

async function openNewTask() {
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
}

function task(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "北窗",
    title: "修栏杆",
    description: "",
    status: "backlog",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "阿婵",
    nextAction: "先量尺寸",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    completedAt: null,
    closedAt: null, closedBy: null, closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "running",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageName: "实现",
    currentStagePosition: 1,
    stageCount: 3,
    linkCount: 2,
    ...partial,
    priority: partial.priority ?? "none",
  };
}

function project(): ProjectDto {
  return {
    id: "prj_1",
    name: "北窗",
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    isDefault: false,
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 1, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}

function board(extra: {
  tasks?: TaskDto[];
  mode?: "board" | "list";
  activeId?: string;
  projectId?: string;
  query?: string;
  phase?: "error";
  error?: string;
  onClearFilters?: () => void;
  onlyFinished?: boolean;
  onOnlyFinished?: (finished: boolean) => void;
} = {}) {
  return createElement(Board, {
    tasks: [task()],
    projects: [],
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
    ...extra,
  });
}

function clickNav(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>(".horizon .hz-nav-deck, .horizon .hz-nav-tasks")].find((item) => item.getAttribute("aria-label") === label);
  if (button) {
    act(() => button.click());
    return;
  }
  act(() => document.querySelector<HTMLButtonElement>(".hz-manage")?.click());
  act(() => {
    const item = [...document.querySelectorAll<HTMLButtonElement>(".hz-popover.manage-pop .manage-item")].find((node) => node.getAttribute("aria-label") === label);
    item?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function pressEnter(input: HTMLInputElement | null) {
  act(() => {
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function defer(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("shows awaiting verification instead of running when the current create is unreconciled", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const unreconciled = task({
    status: "in_progress",
    workflowState: "running",
    currentRunId: "run_1",
    currentRunUnreconciled: true,
  });
  localStorage.setItem("folio.interface-language", "zh-CN");
  mount(createElement(LanguageProvider, null, board({ tasks: [unreconciled] })));
  const card = document.querySelector('.task-card .chip[data-kind="needs_check"]');
  expect(card?.textContent).toContain("待对账");
  expect(card?.textContent).not.toContain("运行中");
  view?.unmount();
  document.body.replaceChildren();
  localStorage.setItem("folio.interface-language", "en");
  mount(createElement(LanguageProvider, null, board({ tasks: [unreconciled], mode: "list" })));
  const listed = document.querySelector('.chip[data-kind="needs_check"]');
  expect(listed?.textContent).toContain("Awaiting verification");
  expect(listed?.textContent).not.toContain("Running");
});

it.each(["zh-CN", "en"] as const)("renders five board lanes and six status filters in %s", async (language) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mount(createElement(LanguageProvider, null, createElement(LanguageSelect), board()));
  const select = document.querySelector<HTMLSelectElement>("select[aria-label='界面语言']")!;
  await act(async () => {
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const columns = language === "en"
    ? ["Backlog", "In progress", "Blocked", "Awaiting acceptance", "Finished"]
    : ["待办", "进行中", "受阻", "待验收", "已结单"];
  const statuses = language === "en"
    ? ["Backlog", "In progress", "Blocked", "Awaiting acceptance", "Done", "Closed"]
    : ["待办", "进行中", "受阻", "待验收", "已完成", "已关闭"];
  const lanes = [...document.querySelectorAll(".board .column")];
  expect(lanes.map((lane) => lane.getAttribute("aria-label"))).toEqual(columns);
  expect(lanes.map((lane) => lane.getAttribute("data-status"))).toEqual(["backlog", "in_progress", "blocked", "awaiting_review", "finished"]);
  expect(lanes.at(-1)?.querySelector("p")?.textContent).toBe(language === "en" ? "Done and closed" : "已完成与已关闭");
  expect(lanes.map((lane) => lane.querySelector("header span")?.textContent)).toEqual(["1", "0", "0", "0", "0"]);
  expect(lanes.map((lane) => lane.querySelectorAll(".task-card").length)).toEqual([1, 0, 0, 0, 0]);
  expect([...document.querySelectorAll(".column-empty")].map((node) => node.textContent))
    .toEqual(Array(4).fill(language === "en" ? "No tasks" : "没有任务"));
  expect([...document.querySelectorAll(`select[aria-label='${language === "en" ? "Status" : "状态"}'] option`)]
    .slice(1).map((option) => option.textContent)).toEqual(statuses);
});

async function tick(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("dashboard resources", () => {
  it("keeps the signed-in name out of the horizon and Manage popover", async () => {
    vi.stubGlobal("fetch", async (path: string) => resourceResponse(path));
    mount(createElement(App));
    await tick();

    const horizon = document.querySelector<HTMLElement>(".horizon")!;
    expect(horizon).not.toBeNull();
    expect(horizon.textContent).not.toContain("阿婵");
    expect([...horizon.children].map((child) => child.className)).toEqual(["hz-group", "hz-group", "hz-group"]);
    expect(horizon.querySelector(".hz-brand")?.getAttribute("aria-label")).toBe("Folio");
    await openManage();
    expect(document.querySelector(".hz-popover.manage-pop")?.textContent).not.toContain("阿婵");
  });

  it("lists every destination in Manage and navigates without a stale popover", async () => {
    localStorage.setItem("folio.interface-language", "zh-CN");
    vi.stubGlobal("fetch", async (path: string) => {
      const { pathname } = new URL(path, window.location.origin);
      if (pathname === "/api/event-sources") return Response.json({ sources: [] });
      if (pathname === "/api/schedules") return Response.json({ hosts: [] });
      if (pathname === "/api/insights") {
        return Response.json({
          window: { days: 30, from: "2026-11-23T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" },
          scope: { projectId: null, projectName: null, includeArchived: false, projectCount: 0, activeProjectCount: 0, archivedProjectCount: 0 },
          throughput: { createdCount: 0, completedCount: 0, closedCount: 0, terminalCount: 0, closeRate: null, currentActiveCount: 0 },
          cycle: { wallClockMs: { medianMs: null, p90Ms: null, sampleSize: 0 }, activeRunMs: { medianMs: null, p90Ms: null, sampleSize: 0 }, flowEfficiency: { median: null, p25: null, sampleSize: 0 } },
          quality: { workflowCompletedCount: 0, firstPassCount: 0, firstPassRate: null, avgRejectsPerCompletedTask: null, windowRejectCount: 0, windowRejectedTaskCount: 0, rejectionsByStage: [] },
          telemetry: { totalAgentRuns: 0, tokenReportedRuns: 0, costReportedRuns: 0, contextReportedRuns: 0, tokenCoverageRate: null, costCoverageRate: null, contextCoverageRate: null, inputTokens: null, cachedInputTokens: null, outputTokens: null, totalCostUsd: null, contextRatioMedian: null, contextRatioMax: null },
          modelSwitches: { totalEvents: 0, switchedCount: 0, skippedCount: 0, failedCount: 0, runsWithFallbackCount: 0, retentionLimit: 500, truncated: false, byReason: [], byProvider: [] },
          projects: [],
        });
      }
      if (pathname === "/api/roles") return Response.json({ roles: [] });
      return resourceResponse(pathname);
    });
    mount(<App />);
    await tick();

    const destinations = [
      ["/", "潮汐台面（总览）", "Tidal deck (overview)"],
      ["/tasks", "任务看板与列表", "Task board and list"],
      ["/templates", "流程模板", "Workflow templates"],
      ["/roles", "角色", "Roles"],
      ["/events", "外部事件", "External events"],
      ["/schedules", "定时任务", "Schedules"],
      ["/model-switch", "自动切模型", "Model switch"],
      ["/hosts", "宿主机", "Hosts"],
      ["/insights", "质量度量", "Insights"],
      ["/settings", "设置", "Settings"],
    ] as const;
    const expectMenu = async (language: 1 | 2) => {
      const menu = await openManage();
      const labels = [...menu.querySelectorAll<HTMLElement>(".manage-item[aria-label]")].map((item) => item.getAttribute("aria-label"));
      expect(labels).toEqual([...destinations.map((row) => row[language]), language === 1 ? "只读分享页" : "Read-only share page"]);
      await closeManage();
    };
    await expectMenu(1);
    for (const [path, label] of destinations) {
      clickNav(label);
      await tick();
      expect(window.location.pathname).toBe(path);
      expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();
      if (path === "/") expect(document.querySelector('.hz-nav-deck[aria-current="page"]')?.getAttribute("aria-label")).toBe("台面");
      else if (path === "/tasks") expect(document.querySelector('.hz-nav-tasks[aria-current="page"]')?.getAttribute("aria-label")).toBe("任务");
      else {
        const menu = await openManage();
        expect(menu.querySelector(`.manage-item[aria-label="${label}"]`)?.getAttribute("aria-current")).toBe("page");
        await closeManage();
      }
    }
    await chooseLanguage("en");
    await expectMenu(2);
  });

  it("closes Manage on Escape and outside pointerdown without writing storage", async () => {
    localStorage.setItem("folio.interface-language", "zh-CN");
    vi.stubGlobal("fetch", async (path: string) => resourceResponse(path));
    mount(<App />);
    await tick();
    const trigger = document.querySelector<HTMLButtonElement>(".hz-manage")!;
    await openManage();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await openManage();
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();
    expect(localStorage.getItem("folio.sidebar-collapsed")).toBeNull();
  });

  it("keeps horizon navigation usable when storage reads and writes throw", async () => {
    localStorage.setItem("folio.interface-language", "zh-CN");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("Storage disabled", "SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Storage disabled", "SecurityError"); });
    vi.stubGlobal("fetch", async (path: string) => {
      const { pathname } = new URL(path, window.location.origin);
      if (pathname === "/api/tasks") return Response.json({ tasks: [] });
      return resourceResponse(pathname);
    });
    mount(<App />);
    await tick();
    clickNav("任务");
    await tick();
    expect(window.location.pathname).toBe("/tasks");
    await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('.manage-item[aria-label="设置"]')!.click());
    await tick();
    expect(window.location.pathname).toBe("/settings");
  });

  it("keeps successful projects visible through an independent failure and ignores an older poll", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const delayed = defer();
    let projects = 0;
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/projects") {
        projects += 1;
        if (projects === 2) {
          await delayed.promise;
          return Response.json({ projects: [{ ...project(), name: "落后的项目" }] });
        }
        if (projects === 3) return Response.json({ error: { message: "项目暂不可用" } }, { status: 500 });
        return Response.json({ projects: [{ ...project(), name: projects === 1 ? "当前项目" : "更新后的项目" }] });
      }
      if (path === "/api/inbox") return Response.json({ error: { message: "待办暂不可用" } }, { status: 500 });
      return resourceResponse(path);
    });
    vi.stubGlobal("fetch", fetch);
    mount(createElement(App));
    await tick();
    expect(document.body.textContent).toContain("当前项目");
    expect(document.body.textContent).toContain("待办暂不可用");
    expect(fetch.mock.calls.some(([path]) => path === "/api/tokens")).toBe(false);
    expect(fetch.mock.calls.some(([path]) => path === "/api/templates")).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(document.body.textContent).toContain("项目暂不可用");
    expect(document.body.textContent).toContain("当前项目");
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    delayed.resolve();
    await tick();
    expect(document.body.textContent).toContain("更新后的项目");
    expect(document.body.textContent).not.toContain("落后的项目");
    expect(document.body.textContent).not.toContain("项目暂不可用");
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>(".entry-dock button")].find((item) => item.textContent?.trim() === "完整表单")?.click();
    });
    expect(fetch.mock.calls.filter(([path]) => path === "/api/templates")).toHaveLength(1);
    await act(async () => {
      [...document.querySelectorAll("button")].find((item) => item.textContent === "取消")?.click();
    });
    clickNav("宿主机");
    await tick();
    expect(fetch.mock.calls.filter(([path]) => path === "/api/tokens")).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(fetch.mock.calls.filter(([path]) => path === "/api/tokens")).toHaveLength(1);
  });

  it("clears session data and ignores an old 401 after signing in again", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const oldInbox = defer();
    const newProjects = defer();
    let nextSession = false;
    let signedOut = false;
    let taskBody: Record<string, unknown> | undefined;
    let createdTask: TaskDto | undefined;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === "/api/inbox" && !nextSession) {
        await oldInbox.promise;
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }
      if (path === "/api/projects") {
        const fresh = nextSession;
        if (fresh) await newProjects.promise;
        return Response.json({ projects: [{ ...project(), name: fresh ? "新会话项目" : "旧会话项目" }] });
      }
      if (path === "/api/auth/logout") {
        signedOut = true;
        return Response.json({ ok: true });
      }
      if (path === "/api/auth/me" && signedOut) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      if (path === "/api/auth/login") {
        signedOut = false;
        nextSession = true;
        return Response.json({ humanName: "Next Session", csrf: "new" });
      }
      if (path === "/api/tasks" && init?.method === "POST") {
        taskBody = JSON.parse(String(init.body));
        const actorName = nextSession ? "Next Session" : "阿婵";
        createdTask = task({ ownerName: actorName, reviewerName: actorName, ...taskBody,
          title: String(taskBody?.title), projectName: "新会话项目", workflowState: "idle", stageCount: 0 });
        return Response.json({ task: createdTask }, { status: 201 });
      }
      if (path === "/api/tasks/tsk_1") {
        return Response.json({ task: createdTask, runs: [], stages: [], activity: [], comments: [], attachments: [], artifacts: [], links: [], associations: [], dispatches: [] });
      }
      return resourceResponse(path);
    });
    mount(createElement(App));
    await tick();
    expect(document.body.textContent).toContain("旧会话项目");
    await openManage();
    await act(async () => {
      document.querySelector<HTMLButtonElement>(".manage-utilities .sign-out")?.click();
    });
    expect(document.querySelector("input[type=password]")).toBeTruthy();
    expect(document.querySelector(".horizon")).toBeNull();
    expect(document.querySelector(".hz-manage")).toBeNull();
    await act(async () => {
      document.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(document.querySelector("input[type=password]")).toBeNull();
    const horizon = document.querySelector<HTMLElement>(".horizon");
    expect(horizon).not.toBeNull();
    expect(horizon?.textContent).not.toContain("Next Session");
    expect(document.body.textContent).not.toContain("旧会话项目");
    oldInbox.resolve();
    await tick();
    expect(document.querySelector("input[type=password]")).toBeNull();
    newProjects.resolve();
    await tick();
    expect(document.body.textContent).toContain("新会话项目");
    expect(document.querySelector("input[type=password]")).toBeNull();
    await openNewTask();
    const form = document.querySelector<HTMLFormElement>('[role="dialog"] form')!;
    form.querySelector<HTMLInputElement>('input[name="title"]')!.value = "新会话任务";
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(taskBody).toMatchObject({ title: "新会话任务", projectId: project().id });
    expect(taskBody).not.toHaveProperty("ownerName");
    expect(taskBody).not.toHaveProperty("reviewerName");
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
    });
    await act(async () => {
      [...document.querySelectorAll("button")].find((item) => item.textContent === "属性")?.click();
    });
    const properties = Object.fromEntries([...document.querySelectorAll(".detail-page .read-values dt")]
      .map((label) => [label.textContent, label.nextElementSibling?.textContent]));
    expect(properties).toMatchObject({ 项目: "新会话项目" });
    expect(properties).not.toHaveProperty("负责人");
    expect(properties).not.toHaveProperty("验收人");
  });
});

function resourceResponse(path: string) {
  const meta: MetaDto = { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
  if (path === "/api/meta") return Response.json(meta);
  if (path === "/api/auth/me") return Response.json({ humanName: "阿婵", csrf: "csrf" });
  if (path === "/api/inbox") return Response.json({ items: [] });
  const field = path.split("/").at(-1) ?? "";
  return Response.json({ [field]: [] });
}

it("updates the overview empty states when the interface language changes", async () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  vi.stubGlobal("fetch", async (path: string) => resourceResponse(path));
  mount(<App />);
  await tick();
  expect(document.querySelector("#overview-inbox .empty h2")?.textContent).toBe("当前没有待处理事项");
  expect(document.querySelector("#overview-inbox .empty p")).toBeNull();
  expect(document.body.textContent).not.toContain("不表示某个代理的心跳");
  expect(document.querySelector("#overview-projects .empty p")?.textContent).toBe("当前没有项目。刷新后再查看；如果仍然是空的，再用「项目」区块的「新建项目」。");
  await chooseLanguage("en");
  expect(document.querySelector("#overview-inbox .empty h2")?.textContent).toBe("Nothing needs your attention right now");
  expect(document.querySelector("#overview-inbox .empty p")).toBeNull();
  expect(document.body.textContent).not.toContain("not an Agent heartbeat");
  expect(document.querySelector("#overview-projects .empty p")?.textContent).toBe("No project is loaded. Refresh and look again. Use New project in the Projects section only if the list is still empty.");
});

it("distinguishes board failures, empty boards and no filter matches in both languages", () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  const raw = "读取接口原文 · Raw server error";
  mount(<LanguageProvider>
    <LanguageSelect />
    <div id="board-error">{board({ tasks: [], phase: "error", error: raw })}</div>
    <div id="board-empty">{board({ tasks: [] })}</div>
    <div id="board-filtered">{board({ tasks: [], query: "原文" })}</div>
    <div id="board-lanes">{board()}</div>
  </LanguageProvider>);
  const expected = [
    ["#board-error .empty h2", "任务列表读取失败", "Could not load tasks"],
    ["#board-error .empty p", raw, raw],
    ["#board-empty .empty p", "当前还没有任务。有项目后，可点击顶部「新建任务」创建。", "There are no tasks yet. Once you have a project, use New task in the top bar."],
    ["#board-filtered .empty p", "没有符合当前筛选条件的任务。可清除筛选查看全部，或新建任务。", "No tasks match the current filters. Clear filters to view all tasks, or create a new one."],
    ['#board-lanes [data-status="backlog"] > p', "尚未排入当前工作", "Not yet scheduled for current work"],
    ['#board-lanes [data-status="blocked"] > p', "需要人工处理才能继续", "Needs human action to unblock"],
    ['#board-lanes [data-status="awaiting_review"] > p', "等待人工验收或定时等待", "Waiting for human acceptance or a timed wait"],
  ];
  for (const [selector, zh] of expected) expect(document.querySelector(selector)?.textContent).toBe(zh);
  expect(document.querySelector("#board-lanes .page-head p")).toBeNull();
  act(() => {
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    select.value = "en";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (const [selector, , en] of expected) expect(document.querySelector(selector)?.textContent).toBe(en);
  expect(document.querySelector("#board-lanes .page-head p")).toBeNull();
});

describe("board search and filters", () => {
  it.each([
    ["zh-CN", "新建任务", "属性", "编辑属性", "列表", "负责人", "验收人", ["状态", "任务", "下一步", "更新"]],
    ["en", "New task", "Properties", "Edit properties", "List", "Owner", "Reviewer", ["Status", "Tasks", "Next step", "Updated"]],
  ] as const)("keeps legacy task names out of the task UI and edits in %s", async (language, create, properties, edit, list, owner, reviewer, columns) => {
    void create;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem("folio.interface-language", language);
    localStorage.setItem("folio.onboarding.v1", "skipped");
    history.replaceState(null, "", "/tasks");
    const currentTask = task({ ownerName: "Legacy owner ALPHA", reviewerName: "Legacy reviewer BETA" });
    const patches: unknown[] = [];
    vi.stubGlobal("fetch", async (raw: string, init?: RequestInit) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (pathname === "/api/tasks") return Response.json({ tasks: [currentTask] });
      if (pathname === `/api/tasks/${currentTask.id}`) {
        if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
        return Response.json({ task: currentTask, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
      }
      return resourceResponse(pathname);
    });
    const click = async (label: string) => {
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
      expect(button, label).toBeDefined();
      await act(async () => button!.click());
    };
    const noNames = (node: Element | null) => {
      expect(node).not.toBeNull();
      expect(node!.textContent).not.toContain(currentTask.ownerName);
      expect(node!.textContent).not.toContain(currentTask.reviewerName);
      const labels = [...node!.querySelectorAll("label, dt, th")].map((element) => element.textContent?.trim());
      expect(labels).not.toContain(owner);
      expect(labels).not.toContain(reviewer);
      expect(node!.querySelector('[name="ownerName"], [name="reviewerName"]')).toBeNull();
    };

    mount(<App />);
    await tick();
    await openNewTask();
    noNames(document.querySelector('[role="dialog"] form'));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const card = document.querySelector(".task-card");
    expect(card?.textContent).toContain(currentTask.projectName);
    expect(card?.textContent).toContain(currentTask.currentStageName);
    noNames(card);
    await click(list);
    const table = document.querySelector(".task-list")!;
    expect([...table.querySelectorAll("th")].map((node) => node.textContent?.trim())).toEqual(columns);
    expect(table.querySelectorAll("tbody td")).toHaveLength(columns.length);
    noNames(table);

    clickNav(language === "en" ? "Deck" : "台面");
    const search = await openSearchModal();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, currentTask.title);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick(300);
    const result = document.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(result.textContent).toContain(currentTask.projectName);
    noNames(result);
    await act(async () => result.click());
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]')?.click();
    });
    await click(properties);
    noNames(document.querySelector(".detail-page .read-values"));
    await click(edit);
    const form = document.querySelector<HTMLInputElement>(".detail-page input[name=title]")!.form!;
    noNames(form);
    form.querySelector<HTMLInputElement>('input[name="title"]')!.value = "Edited task title";
    await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(patches).toEqual([{ title: "Edited task title", projectId: currentTask.projectId, description: "", nextAction: currentTask.nextAction, acceptanceCriteria: "", priority: "none" }]);
  });

  it("preserves the open task, search text, and comment draft without fetching when opening GitHub", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const currentTask = task();
    const fetch = vi.fn(async (raw: string) => {
      const { pathname } = new URL(raw, window.location.origin);
      if (pathname === "/api/tasks") return Response.json({ tasks: [currentTask] });
      if (pathname === `/api/tasks/${currentTask.id}`) {
        return Response.json({ task: currentTask, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
      }
      return resourceResponse(pathname);
    });
    vi.stubGlobal("fetch", fetch);
    const type = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    mount(createElement(App));
    await tick();
    const search = await openSearchModal();
    type(search, currentTask.title);
    await tick(300);
    expect(document.querySelector('[role="option"]')?.textContent).toContain(currentTask.title);
    act(() => document.querySelector<HTMLButtonElement>('[role="option"]')!.click());
    await tick();
    const url = window.location.href;
    expect(window.location.pathname).toBe(`/tasks/${currentTask.id}`);
    const draft = document.querySelector<HTMLTextAreaElement>(".detail-page textarea")!;
    type(draft, "Keep this unsent comment");
    const calls = fetch.mock.calls.length;

    await openManage();
    const link = document.querySelector<HTMLAnchorElement>('.manage-pop a[href="https://github.com/AchanYao/folio"]');
    expect(link).not.toBeNull();
    // Let app handlers run, but leave the browser's new-tab navigation to the browser check.
    window.addEventListener("click", (event) => event.preventDefault(), { once: true });
    await act(async () => link!.click());
    await closeManage();

    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(window.location.href).toBe(url);
    expect(document.querySelector(".detail-page h2")?.textContent).toBe(currentTask.title);
    expect((await openSearchModal()).value).toBe(currentTask.title);
    expect(document.querySelector<HTMLTextAreaElement>(".detail-page textarea")?.value).toBe("Keep this unsent comment");
  });

  it.each([0, 1, 5, 6, 44])("previews the five most recently finished tasks (%i done)", (total) => {
    const done = Array.from({ length: total }, (_, i) => task({
      id: `done-${i + 1}`, status: "done",
      completedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
      updatedAt: i === 0 ? "2026-03-01T00:00:00.000Z" : new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
    }));
    mount(board({ tasks: [...done, task()] }));
    const column = document.querySelector('.column[data-status="finished"]')!;
    expect(column.querySelector("header span")?.textContent).toBe(String(total));
    expect([...column.querySelectorAll(".task-card")].map((card) => card.getAttribute("data-task-id")))
      .toEqual(Array.from({ length: Math.min(total, 5) }, (_, i) => `done-${total - i}`));
    expect(column.querySelector(".column-empty")?.textContent ?? null).toBe(total === 0 ? "没有任务" : null);
    expect([...column.querySelectorAll("button:not(.task-card)")].map((button) => button.textContent))
      .toEqual(total > 5 ? [`查看全部（还有 ${total - 5} 条）`] : []);
    expect(document.querySelector('.column[data-status="done"], .column[data-status="closed"]')).toBeNull();
  });

  it("labels done and closed cards and does not let a later edit outrank a recorded finish time", () => {
    const tasks = [
      task({ id: "done-old-edited", status: "done", title: "旧完成", completedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z", nextAction: "仍显示" }),
      task({ id: "closed-newer", status: "closed", title: "新关闭", closedAt: "2026-03-01T00:00:00.000Z", updatedAt: "2026-03-01T00:00:00.000Z", nextAction: "不要出现" }),
      task({ id: "done-tie", status: "done", completedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-02T00:00:00.000Z", nextAction: "" }),
      task({ id: "closed-tie", status: "closed", closedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-02T00:00:00.000Z", nextAction: "不要出现" }),
      task({ id: "done-earlier-edit", status: "done", completedAt: "2026-02-01T00:00:00.000Z", updatedAt: "2026-02-01T00:00:00.000Z", nextAction: "" }),
      task({ id: "missing-newest-edit", status: "done", completedAt: null, updatedAt: "2026-09-01T00:00:00.000Z", nextAction: "" }),
      task({ id: "missing-b", status: "closed", closedAt: "", updatedAt: "2026-04-01T00:00:00.000Z" }),
      task(),
    ];
    mount(board({ tasks }));
    const column = document.querySelector('.column[data-status="finished"]')!;
    expect(column.querySelector("header span")?.textContent).toBe("7");
    expect([...column.querySelectorAll(".task-card")].map((card) => card.getAttribute("data-task-id"))).toEqual([
      "closed-newer", "done-tie", "closed-tie", "done-earlier-edit", "done-old-edited",
    ]);
    const closed = column.querySelector('[data-task-id="closed-newer"]')!;
    expect(closed.querySelector(".task-outcome")?.textContent).toBe("已关闭");
    expect(closed.querySelector(".task-outcome")?.getAttribute("data-kind")).toBe("closed");
    expect(closed.textContent).not.toContain("不要出现");
    const done = column.querySelector('[data-task-id="done-old-edited"]')!;
    expect(done.querySelector(".task-outcome")?.textContent).toBe("已完成");
    expect(done.querySelector(".task-outcome")?.getAttribute("data-kind")).toBe("done");
    expect(done.textContent).not.toContain("仍显示");
    expect(done.querySelector(".task-next")).toBeNull();
    expect(column.querySelector("button.done-history")?.textContent).toBe("查看全部（还有 2 条）");
    expect(document.querySelectorAll(".column")).toHaveLength(5);
  });

  it("offers clear filters for a finished-history chip on its own", () => {
    const onOnlyFinished = vi.fn();
    const onClearFilters = vi.fn();
    mount(board({ tasks: [], onlyFinished: true, onOnlyFinished, onClearFilters }));
    const chip = [...document.querySelectorAll<HTMLButtonElement>(".chip-remove")].find((item) => item.textContent?.includes("已结单"));
    expect(chip?.getAttribute("aria-label")).toBe("移除筛选 已结单");
    act(() => { chip?.click(); });
    expect(onOnlyFinished).toHaveBeenCalledWith(false);
    const clear = [...document.querySelectorAll<HTMLButtonElement>(".filter-bar button")].find((item) => item.textContent === "清除筛选");
    expect(clear).toBeTruthy();
    act(() => { clear?.click(); });
    expect(onClearFilters).toHaveBeenCalledOnce();
  });

  it("opens all matching Done tasks and restores list context and focus on either detail return path", async () => {
    const done = Array.from({ length: 44 }, (_, i) => task({
      id: `done-${i + 1}`, title: `历史 ${i + 1}`, status: "done", workflowState: "waiting_dependencies",
      completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }));
    const backlog = task();
    const other = task({ id: "other", title: "其他项目 历史", status: "done", projectId: "prj_2" });
    const fetch = vi.fn(async (raw: string) => {
      const { pathname, searchParams } = new URL(raw, window.location.origin);
      if (pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (pathname === "/api/tasks") return Response.json({ tasks: [backlog, ...done, other].filter((item) =>
        (!searchParams.has("projectId") || item.projectId === searchParams.get("projectId")) &&
        (!searchParams.has("status") || item.status === searchParams.get("status")) &&
        (!searchParams.has("workflowState") || item.workflowState === searchParams.get("workflowState")) &&
        item.title.includes(searchParams.get("q") ?? "")) });
      if (pathname === "/api/tasks/done-1") return Response.json({ task: done[0], artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
      return resourceResponse(pathname);
    });
    window.history.replaceState(null, "", "/tasks");
    vi.stubGlobal("fetch", fetch);
    mount(createElement(App));
    await tick();
    const input = await openSearchModal();
    const projectSelect = document.querySelector<HTMLSelectElement>("select[aria-label='项目']")!;
    const statusSelect = () => document.querySelector<HTMLSelectElement>("select[aria-label='状态']")!;
    const waiting = () => document.querySelector<HTMLButtonElement>(".waiting-filter")!;
    const overflow = () => document.querySelector<HTMLButtonElement>('.column[data-status="finished"] button:not(.task-card)');
    const setSearch = async (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await tick(300);
    };
    act(() => {
      projectSelect.value = "prj_1";
      projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
      waiting().click();
    });
    await setSearch("历史 1");
    expect(document.querySelector('.column[data-status="finished"] header span')?.textContent).toBe("11");
    expect(overflow()?.textContent).toBe("查看全部（还有 6 条）");
    await setSearch("历史 44");
    expect(document.querySelectorAll('.column[data-status="finished"] .task-card')).toHaveLength(1);
    expect(overflow()).toBeNull();
    await setSearch("历史");
    expect(overflow()?.textContent).toBe("查看全部（还有 39 条）");
    expect(document.querySelector('[data-task-id="done-1"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>(".cmd-close")!.click());

    const historyDepth = window.history.length;
    act(() => overflow()?.click());
    await tick();
    const row = () => document.querySelector<HTMLElement>('tr[data-task-id="done-1"]');
    const expectList = () => {
      expect(window.location.pathname + window.location.search).toBe("/tasks");
      expect(statusSelect().value).toBe("");
      expect([...document.querySelectorAll(".chip-remove")].some((chip) => chip.textContent?.includes("已结单"))).toBe(true);
      expect(document.querySelector<HTMLSelectElement>("select[aria-label='项目']")?.value).toBe("prj_1");
      expect(waiting().getAttribute("aria-pressed")).toBe("true");
      expect(input.value).toBe("历史");
      expect(document.querySelectorAll(".list tbody tr")).toHaveLength(44);
    };
    expectList();
    expect(window.history.length).toBe(historyDepth);
    expect(document.activeElement?.textContent).toBe("列表");
    const requestsBeforeCollapse = fetch.mock.calls.length;
    await openManage();
    expectList();
    await closeManage();
    expectList();
    expect(fetch.mock.calls).toHaveLength(requestsBeforeCollapse);
    for (const useBrowserBack of [false, true]) {
      act(() => row()?.click());
      await tick();
      expect(window.location.pathname).toBe("/tasks/done-1");
      act(() => {
        if (useBrowserBack) window.history.back();
        else [...document.querySelectorAll("button")].find((button) => button.textContent === "返回任务")?.click();
      });
      await tick();
      expectList();
      expect(document.activeElement).toBe(row());
    }
  });

  it("shows the project name once on a card", () => {
    mount(board());
    const card = document.querySelector(".task-card");
    expect(card?.textContent?.match(/北窗/g)).toEqual(["北窗"]);
    expect(card?.textContent).toContain("修栏杆");
    expect(card?.textContent).not.toContain("先量尺寸");
    expect(card?.querySelector(".task-next")).toBeNull();
  });

  it("reopens done and closed history together, then leaves that filter from the status menu or clear", async () => {
    const fills = [1, 2, 3, 4].map((n) => task({
      id: `fill-${n}`, status: "done", title: `填充 ${n}`, nextAction: "",
      completedAt: `2026-05-0${n}T00:00:00.000Z`, updatedAt: `2026-05-0${n}T00:00:00.000Z`,
    }));
    const closedNew = task({ id: "closed-new", status: "closed", title: "新关闭", nextAction: "不要出现", closedAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z" });
    const doneOld = task({ id: "done-old", status: "done", title: "旧完成", completedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z" });
    const closedOld = task({ id: "closed-old", status: "closed", title: "旧关闭", closedAt: null, updatedAt: "2026-09-01T00:00:00.000Z", nextAction: "不要出现" });
    const backlog = task({ id: "backlog", title: "待办事项" });
    const all = [backlog, closedNew, ...fills, doneOld, closedOld];
    const detail = (item: TaskDto) => Response.json({ task: item, artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
    const fetch = vi.fn(async (raw: string) => {
      const url = new URL(raw, window.location.origin);
      if (url.pathname === "/api/projects") return Response.json({ projects: [project()] });
      if (url.pathname === "/api/tasks") {
        return Response.json({ tasks: all.filter((item) =>
          (!url.searchParams.has("projectId") || item.projectId === url.searchParams.get("projectId")) &&
          (!url.searchParams.has("status") || item.status === url.searchParams.get("status")) &&
          item.title.includes(url.searchParams.get("q") ?? "")) });
      }
      if (url.pathname === "/api/tasks/closed-old") return detail(closedOld);
      if (url.pathname === "/api/tasks/done-old") return detail(doneOld);
      return resourceResponse(url.pathname);
    });
    window.history.replaceState(null, "", "/tasks");
    vi.stubGlobal("fetch", fetch);
    mount(createElement(App));
    await tick();
    const projectSelect = document.querySelector<HTMLSelectElement>("select[aria-label='项目']")!;
    act(() => {
      projectSelect.value = "prj_1";
      projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await tick();
    const column = document.querySelector('.column[data-status="finished"]')!;
    expect([...column.querySelectorAll(".task-card")].map((card) => card.getAttribute("data-task-id"))).toEqual([
      "closed-new", "fill-4", "fill-3", "fill-2", "fill-1",
    ]);
    expect(column.querySelector('[data-task-id="closed-new"] .task-outcome')?.textContent).toBe("已关闭");
    expect(column.querySelector('[data-task-id="closed-new"]')?.textContent).not.toContain("不要出现");
    expect(document.querySelector('[data-task-id="done-old"]')).toBeNull();
    expect(document.querySelector('[data-task-id="closed-old"]')).toBeNull();
    const overflow = column.querySelector<HTMLButtonElement>("button.done-history")!;
    expect(overflow.textContent).toBe("查看全部（还有 2 条）");
    expect(overflow.type).toBe("button");
    const depth = window.history.length;
    const content = document.querySelector<HTMLElement>(".content")!;
    content.scrollTop = 48;
    act(() => { overflow.click(); });
    await tick();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".list tbody tr")];
    const row = (id: string) => document.querySelector<HTMLElement>(`tr[data-task-id="${id}"]`);
    expect(window.history.length).toBe(depth);
    expect(window.location.pathname + window.location.search).toBe("/tasks");
    expect(content.scrollTop).toBe(0);
    expect(document.activeElement?.textContent).toBe("列表");
    expect(document.querySelector<HTMLSelectElement>("select[aria-label='状态']")?.value).toBe("");
    expect(document.querySelector<HTMLSelectElement>("select[aria-label='项目']")?.value).toBe("prj_1");
    expect(rows().map((item) => item.getAttribute("data-task-id"))).toEqual(expect.arrayContaining(["done-old", "closed-old", "closed-new"]));
    expect(rows().some((item) => item.getAttribute("data-task-id") === "backlog")).toBe(false);
    expect(row("done-old")?.querySelector(".chip")?.textContent).toBe("已完成");
    expect(row("closed-old")?.querySelector(".chip")?.textContent).toBe("已关闭");
    expect(fetch.mock.calls.map((call) => String(call[0])).some((url) => url.includes("status="))).toBe(false);

    const openAndReturn = async (id: string, browserBack: boolean) => {
      act(() => { row(id)?.click(); });
      await tick();
      expect(window.location.pathname).toBe(`/tasks/${id}`);
      act(() => {
        if (browserBack) window.history.back();
        else [...document.querySelectorAll("button")].find((button) => button.textContent === "返回任务")?.click();
      });
      await tick();
      expect(document.activeElement).toBe(row(id));
      expect(document.querySelector<HTMLSelectElement>("select[aria-label='状态']")?.value).toBe("");
      expect([...document.querySelectorAll(".chip-remove")].some((chip) => chip.textContent?.includes("已结单"))).toBe(true);
    };
    await openAndReturn("closed-old", false);
    await openAndReturn("done-old", true);

    const statusSelect = document.querySelector<HTMLSelectElement>("select[aria-label='状态']")!;
    act(() => {
      statusSelect.value = "closed";
      statusSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await tick();
    expect(statusSelect.value).toBe("closed");
    expect([...document.querySelectorAll(".chip-remove")].some((chip) => chip.textContent?.includes("已结单"))).toBe(false);
    expect(rows().map((item) => item.getAttribute("data-task-id")).sort()).toEqual(["closed-new", "closed-old"]);
    expect(fetch.mock.calls.map((call) => String(call[0])).some((url) => url.includes("status=closed"))).toBe(true);
    expect(fetch.mock.calls.map((call) => String(call[0])).some((url) => url.includes("status=finished"))).toBe(false);

    act(() => { [...document.querySelectorAll("button")].find((button) => button.textContent === "看板")?.click(); });
    await tick();
    const doneOnly = document.querySelector<HTMLButtonElement>('.column[data-status="finished"] button.done-history');
    expect(doneOnly).toBeNull();
    act(() => {
      statusSelect.value = "";
      statusSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await tick();
    const again = document.querySelector<HTMLButtonElement>('.column[data-status="finished"] button.done-history')!;
    act(() => { again.click(); });
    await tick();
    const clear = [...document.querySelectorAll("button")].find((button) => button.textContent === "清除筛选");
    expect(clear).toBeTruthy();
    act(() => { clear?.click(); });
    await tick();
    expect(document.querySelector('tr[data-task-id="backlog"]')).not.toBeNull();
    expect([...document.querySelectorAll(".chip-remove")].some((chip) => chip.textContent?.includes("已结单"))).toBe(false);
    expect(document.querySelector<HTMLSelectElement>("select[aria-label='项目']")?.value).toBe("");
  });

  it("marks only the selected board card as active", () => {
    mount(board({ tasks: [task(), task({ id: "tsk_2", status: "done" })], activeId: "tsk_2" }));
    const active = [...document.querySelectorAll(".task-card[data-active='true']")];
    expect(active.map((card) => card.getAttribute("data-task-id"))).toEqual(["tsk_2"]);
  });

  it("shows the project name once in the list", () => {
    mount(board({ mode: "list" }));
    const row = document.querySelector("tbody tr");
    expect(row?.textContent?.match(/北窗/g)).toEqual(["北窗"]);
    expect(row?.textContent).toContain("先量尺寸");
  });

  it("offers a way back when filters match nothing", () => {
    const onClearFilters = vi.fn();
    mount(board({ tasks: [], projectId: "prj_1", query: "不存在", onClearFilters }));
    const clear = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "清除筛选");
    expect(clear).toBeTruthy();
    act(() => {
      clear?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClearFilters).toHaveBeenCalledOnce();
  });

  it("does not offer clear when the board is simply empty", () => {
    mount(board({ tasks: [] }));
    expect([...document.querySelectorAll("button")].some((item) => item.textContent?.includes("清除筛选"))).toBe(false);
  });

  it("hides the previous board rows while a new filter is in flight or failed", async () => {
    const gates: Array<{ promise: Promise<void>; resolve: () => void }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = raw.split("?")[0] ?? raw;
      const body = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const meta: MetaDto = { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
      if (path.endsWith("/api/meta")) return body(meta);
      if (path.endsWith("/api/auth/me")) return body({ humanName: "阿婵", csrf: "csrf" });
      if (path.endsWith("/api/projects")) return body({ projects: [project()] });
      if (path.endsWith("/api/inbox")) return body({ items: [] });
      if (path.endsWith("/api/connections")) return body({ connections: [] });
      if (path.endsWith("/api/tokens")) return body({ tokens: [] });
      if (path.endsWith("/api/templates")) return body({ templates: [] });
      if (path.endsWith("/api/tasks")) {
        const decoded = decodeURIComponent(raw);
        if (!decoded.includes("q=") && !decoded.includes("status=")) return body({ tasks: [task({ id: "tsk_old", title: "旧任务" })] });
        const gate = defer();
        gates.push(gate);
        await gate.promise;
        return body({ error: { message: "列表失败" } }, 500);
      }
      return body({});
    });
    mount(createElement(App));
    for (let i = 0; i < 20 && !document.body.textContent?.includes("待拍板队列"); i += 1) await tick();
    clickNav("任务");
    for (let i = 0; i < 20 && !document.body.textContent?.includes("旧任务"); i += 1) await tick();
    expect(document.querySelector(".task-card")?.textContent).toContain("旧任务");

    const input = await openSearchModal();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "失败");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick();
    expect(document.body.textContent).not.toContain("旧任务");
    expect(document.querySelector(".task-card")).toBeNull();

    const status = document.querySelector<HTMLSelectElement>("select[aria-label='状态']");
    await act(async () => {
      if (!status) return;
      status.value = "done";
      status.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await tick();
    expect(document.body.textContent).not.toContain("旧任务");
    await tick(320);
    expect(document.body.textContent).not.toContain("旧任务");
    gates.at(-1)?.resolve();
    for (let i = 0; i < 20 && !document.body.textContent?.includes("列表失败"); i += 1) await tick();
    expect(document.body.textContent).not.toContain("旧任务");
    expect(document.querySelector(".task-card")).toBeNull();
    expect(document.body.textContent).toContain("列表失败");
  });

  it("searches from the overview without a hidden project filter, stale hit, or IME enter", async () => {
    const paths: string[] = [];
    const taskGates: Array<{ promise: Promise<void>; resolve: () => void }> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      paths.push(raw);
      const path = raw.split("?")[0] ?? raw;
      const body = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const meta: MetaDto = { name: "Folio", demo: true, authRequired: true, dataDirName: "demo", sdkVersion: "0", sdkPin: "0", sdkOk: true, suggestedUrl: "ws://127.0.0.1" };
      if (path.endsWith("/api/meta")) return body(meta);
      if (path.endsWith("/api/auth/me")) return body({ humanName: "阿婵", csrf: "csrf" });
      if (path.endsWith("/api/projects")) return body({ projects: [project()] });
      if (path.endsWith("/api/tasks") && raw.includes("q=")) {
        if (decodeURIComponent(raw).includes("q=坏")) return body({ error: { message: "搜索失败" } }, 500);
        const gate = defer();
        taskGates.push(gate);
        await gate.promise;
        const title = decodeURIComponent(raw).includes("新栏杆") ? "新栏杆" : "旧栏杆";
        return body({ tasks: [task({ id: title === "新栏杆" ? "tsk_new" : "tsk_old", title, projectId: "prj_2", projectName: "南窗" })] });
      }
      if (path.endsWith("/api/tasks")) return body({ tasks: [task()] });
      if (path.endsWith("/api/inbox")) return body({ items: [] });
      if (path.endsWith("/api/connections")) return body({ connections: [] });
      if (path.endsWith("/api/tokens")) return body({ tokens: [] });
      if (path.endsWith("/api/templates")) return body({ templates: [] });
      if (path.includes("/api/tasks/")) return body({ task: task(), artifacts: [], activity: [], associations: [], dispatches: [], stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null });
      return body({});
    });
    mount(createElement(App));
    for (let i = 0; i < 20 && !paths.some((item) => item.endsWith("/api/projects")); i += 1) await tick();
    const projectsBefore = paths.filter((item) => item.endsWith("/api/projects")).length;
    expect(document.querySelector("h2")?.textContent).toBe("待拍板队列");

    clickNav("任务");
    const projectSelect = document.querySelector<HTMLSelectElement>("select[aria-label='项目']");
    expect(projectSelect).toBeTruthy();
    await act(async () => {
      if (!projectSelect) return;
      projectSelect.value = "prj_1";
      projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    clickNav("台面");
    expect(document.querySelector("h2")?.textContent).toBe("待拍板队列");

    const input = await openSearchModal();
    expect(input).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      for (const value of ["旧", "旧栏", "旧栏杆"]) {
        setter?.call(input, value);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(document.getElementById("global-search-results")?.textContent).toContain("正在搜索");
    await tick(80);
    expect(paths.filter((item) => item.includes("q="))).toHaveLength(0);
    await tick(280);
    const searched = paths.filter((item) => item.includes("/api/tasks?") && item.includes("q="));
    expect(decodeURIComponent(searched.at(-1) ?? "")).toContain("q=旧栏杆");
    expect(searched.at(-1)).not.toContain("projectId=");
    expect(paths.filter((item) => item.endsWith("/api/projects"))).toHaveLength(projectsBefore);
    expect(document.getElementById("global-search-results")?.textContent).not.toContain("旧栏杆");
    pressEnter(input);
    expect(paths.some((item) => item.includes("/api/tasks/tsk_"))).toBe(false);

    taskGates[0]?.resolve();
    for (let i = 0; i < 10 && !document.getElementById("global-search-results")?.textContent?.includes("旧栏杆"); i += 1) await tick();
    expect(document.getElementById("global-search-results")?.textContent).toContain("南窗");

    await act(async () => {
      setter?.call(input, "新栏杆");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick(320);
    expect(document.getElementById("global-search-results")?.textContent).not.toContain("旧栏杆");
    pressEnter(input);
    expect(paths.some((item) => item.includes("/api/tasks/tsk_old"))).toBe(false);
    taskGates.at(-1)?.resolve();
    for (let i = 0; i < 10 && !document.getElementById("global-search-results")?.textContent?.includes("新栏杆"); i += 1) await tick();

    input?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input?.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    pressEnter(input);
    expect(paths.some((item) => item.includes("/api/tasks/tsk_new"))).toBe(false);
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    pressEnter(input);
    expect(paths.some((item) => item.includes("/api/tasks/tsk_new"))).toBe(true);

    clickNav("台面");
    const failedInput = await openSearchModal();
    await act(async () => {
      setter?.call(failedInput, "坏");
      failedInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await tick(320);
    for (let i = 0; i < 10 && !document.getElementById("global-search-results")?.textContent?.includes("搜索失败"); i += 1) await tick();
    const detailCalls = paths.filter((item) => item.includes("/api/tasks/tsk_")).length;
    pressEnter(failedInput);
    expect(paths.filter((item) => item.includes("/api/tasks/tsk_"))).toHaveLength(detailCalls);
    expect(document.getElementById("global-search-results")?.textContent).toContain("搜索失败");
  });
});
