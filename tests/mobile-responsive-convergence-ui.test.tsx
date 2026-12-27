// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskCostSummaryDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { TaskDetailSnapshot } from "../client/src/views/detail.js";
import { TOUCH_LONG_PRESS_MS } from "../client/src/features/board/touch-autoscroll.js";
import { LanguageProvider, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { BoardToolbar } from "../client/src/features/board/board-toolbar.js";
import { Board } from "../client/src/views/board.js";
import { CostCard } from "../client/src/views/detail/cost-card.js";
import { InboxChrome, ReviewChrome } from "../client/src/views/detail/inbox-chrome.js";
import { TaskDetail } from "../client/src/views/detail.js";

let view: Root | null = null;
const originalInnerWidth = window.innerWidth;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
}

async function mount(node: ReturnType<typeof createElement>, language = "zh-CN") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, node));
  });
  return host;
}

beforeEach(() => {
  setViewportWidth(1024);
});

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.unstubAllGlobals();
  setViewportWidth(originalInnerWidth);
});

const projects: ProjectDto[] = [
  {
    id: "prj_1",
    name: "Folio",
    isDefault: false,
    archivedAt: null,
    summary: "",
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: null,
    defaultExecutionMode: "template",
    defaultExecutionPrompt: null,
    defaultModelCandidates: [],
    defaultPromptTemplate: null,
    maxConcurrency: 2,
    worktreeBase: null,
    paseoProjectId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as ProjectDto,
];

const taskTypes: TaskTypeDto[] = [
  {
    id: "tt_bug",
    builtinKey: "bug",
    name: "缺陷",
    isCustomName: false,
    enabled: true,
    taskCount: 1,
  } as unknown as TaskTypeDto,
];

function makeTask(id: string): TaskDto {
  return {
    id,
    projectId: "prj_1",
    projectName: "Folio",
    title: "Mobile polish",
    description: "",
    acceptanceCriteria: "",
    priority: "high",
    taskTypeId: null,
    taskType: null,
    status: "awaiting_review",
    workflowState: "waiting_human",
    currentStageId: null,
    currentRunId: null,
    templateId: null,
    reuseStageAgent: false,
    maxRejects: 3,
    autoRejectCount: 0,
    nextAction: "",
    externalRef: null,
    externalUrl: null,
    externalSourceId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as TaskDto;
}

function makeDetail(id: string): TaskDetailSnapshot {
  return {
    task: makeTask(id),
    stages: [],
    archivedStages: [],
    runs: [],
    comments: [],
    commentStageIds: [],
    links: [],
    parents: [],
    childProgress: null,
    attachments: [],
    artifacts: [],
    associations: [],
    dispatches: [],
    activity: [],
    briefs: [],
    activeBrief: null,
    costSummary: null,
    evidencePack: null,
    checklist: [],
    closePreview: { dependents: [], ownedWorkspaces: [] },
    setupProposal: null,
    stageWait: null,
  } as unknown as TaskDetailSnapshot;
}

describe("BoardToolbar responsive convergence", () => {
  it("collapses secondary filters into an inline panel on <= 960px and excludes project/sort from badge count", async () => {
    setViewportWidth(375);
    const onStatus = vi.fn();
    const onSort = vi.fn();
    const host = await mount(createElement(BoardToolbar, {
      projects,
      taskTypes,
      projectId: "prj_1",
      status: "awaiting_review",
      taskTypeId: "",
      priority: "high",
      onlyWaiting: true,
      inboxCount: 3,
      sort: "priority",
      onProject: vi.fn(),
      onStatus,
      onTaskType: vi.fn(),
      onPriority: vi.fn(),
      onOnlyWaiting: vi.fn(),
      onOpenInbox: vi.fn(),
      onSort,
    }));

    const toolbar = host.querySelector<HTMLElement>(".board-toolbar");
    expect(toolbar).not.toBeNull();
    expect(toolbar?.classList.contains("toolbar")).toBe(true);
    expect(toolbar?.getAttribute("data-compact")).toBe("true");
    // Only project select is rendered initially.
    const initialSelects = [...toolbar!.querySelectorAll("select")];
    expect(initialSelects).toHaveLength(1);
    expect(initialSelects[0]?.getAttribute("aria-label")).toBe("项目");

    const toggle = toolbar!.querySelector<HTMLButtonElement>(".board-filter-toggle");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.querySelector(".board-filter-badge")?.textContent).toBe("3");

    // Expand inline panel.
    await act(async () => toggle!.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    const expandedSelects = [...toolbar!.querySelectorAll("select")];
    expect(expandedSelects).toHaveLength(5);
    expect(expandedSelects.every((item) => item.classList.contains("ui-select"))).toBe(true);
    const inboxBtn = [...toolbar!.querySelectorAll("button")].find((btn) => btn.textContent?.includes("需要我处理 (3)"));
    expect(inboxBtn).toBeTruthy();
    expect(inboxBtn?.classList.contains("ui-button")).toBe(true);
    expect(inboxBtn?.classList.contains("quiet-action")).toBe(false);

    // Filter changes take effect immediately.
    const statusSelect = expandedSelects[1]!;
    await act(async () => {
      statusSelect.value = "blocked";
      statusSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onStatus).toHaveBeenCalledWith("blocked");

    // Clicking toggle again collapses panel.
    await act(async () => toggle!.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toolbar!.querySelectorAll("select")).toHaveLength(1);
  });

  it("hides the badge when only project and sort are set", async () => {
    setViewportWidth(768);
    const host = await mount(createElement(BoardToolbar, {
      projects,
      taskTypes,
      projectId: "prj_1",
      status: "",
      taskTypeId: "",
      priority: "",
      onlyWaiting: false,
      inboxCount: 0,
      sort: "priority",
      onProject: vi.fn(),
      onStatus: vi.fn(),
      onTaskType: vi.fn(),
      onPriority: vi.fn(),
      onOnlyWaiting: vi.fn(),
      onOpenInbox: vi.fn(),
      onSort: vi.fn(),
    }), "en");

    const toggle = host.querySelector<HTMLButtonElement>(".board-filter-toggle");
    expect(toggle?.textContent).toContain("Filters");
    expect(toggle?.querySelector(".board-filter-badge")).toBeNull();
  });

  it("keeps desktop > 960px toolbar flat with no toggle button", async () => {
    setViewportWidth(961);
    const host = await mount(createElement(BoardToolbar, {
      projects,
      taskTypes,
      projectId: "",
      status: "",
      taskTypeId: "",
      priority: "",
      onlyWaiting: false,
      inboxCount: 1,
      sort: "updated",
      onProject: vi.fn(),
      onStatus: vi.fn(),
      onTaskType: vi.fn(),
      onPriority: vi.fn(),
      onOnlyWaiting: vi.fn(),
      onOpenInbox: vi.fn(),
      onSort: vi.fn(),
    }));

    expect(host.querySelector(".board-filter-toggle")).toBeNull();
    expect(host.querySelector(".board-toolbar")?.hasAttribute("data-compact")).toBe(false);
    expect([...host.querySelectorAll(".board-toolbar select")].map((s) => s.getAttribute("aria-label"))).toEqual(["项目", "状态", "类型", "优先级", "排序"]);
  });

  it("wraps removable filter chips with inner pill span for safe scroll focus ring", async () => {
    const host = await mount(createElement(Board, {
      tasks: [makeTask("t1")],
      projects,
      taskTypes,
      projectId: "prj_1",
      status: "awaiting_review",
      onlyWaiting: false,
      onlyFinished: false,
      inboxCount: 0,
      query: "",
      mode: "board",
      activeId: null,
      phase: "ready",
      error: null,
      onProject: vi.fn(),
      onStatus: vi.fn(),
      onOnlyWaiting: vi.fn(),
      onOnlyFinished: vi.fn(),
      onOpenInbox: vi.fn(),
      onMode: vi.fn(),
      onFinishedHistory: vi.fn(),
      onOpen: vi.fn(),
      onClearQuery: vi.fn(),
      onClearFilters: vi.fn(),
      onRetry: vi.fn(),
    }));
    const chips = [...host.querySelectorAll(".filter-bar button.chip-remove")];
    expect(chips.length).toBe(2);
    expect(chips.every((chip) => chip.querySelector(".chip-remove-pill") !== null)).toBe(true);
  });
});

describe("ReviewChrome and InboxChrome compact structure", () => {
  it("keeps full accessible labels, exact position text, and native checkbox switch in ReviewChrome", async () => {
    const host = await mount(createElement(ReviewChrome, {
      review: {
        index: 12,
        total: 99,
        canPrevious: true,
        canNext: true,
        autoNext: true,
        handled: false,
        departed: false,
        decisionsLocked: false,
        title: "Demo",
        onPrevious: vi.fn(),
        onNext: vi.fn(),
        onAutoNextChange: vi.fn(),
        onSettleAction: vi.fn(),
      } as never,
      onClose: vi.fn(),
      backRef: { current: null },
    }));

    expect(host.querySelector(".inbox-position")?.textContent).toBe("待验收 12 / 99");
    expect(host.querySelector(".inbox-position-prefix")?.textContent).toBe("待验收");
    expect(host.querySelectorAll(".inbox-chrome-icon").length).toBeGreaterThanOrEqual(2);
    expect(host.querySelectorAll(".inbox-chrome-label").length).toBe(3);
    const autoLabel = host.querySelector<HTMLLabelElement>(".review-auto-next")!;
    expect(autoLabel.querySelector<HTMLInputElement>("input[type='checkbox']")?.checked).toBe(true);
    expect(autoLabel.querySelector(".review-auto-next-track")).not.toBeNull();
    expect(autoLabel.querySelector(".review-auto-next-full")?.textContent).toBe("处理后自动下一条");
    expect(autoLabel.querySelector(".review-auto-next-short")?.textContent).toBe("自动");
  });

  it("renders icon/label wrappers in InboxChrome", async () => {
    const host = await mount(createElement(InboxChrome, {
      inbox: {
        wide: false,
        index: 2,
        total: 8,
        canPrevious: true,
        canNext: true,
        handled: false,
        departed: false,
        decisionsLocked: false,
        item: null,
        onPrevious: vi.fn(),
        onNext: vi.fn(),
        onExpand: vi.fn(),
      } as never,
      onClose: vi.fn(),
      backRef: { current: null },
    }));
    expect(host.querySelector(".inbox-position")?.textContent).toBe("2 / 8");
    expect(host.querySelectorAll(".inbox-chrome-label").length).toBe(3);
    expect(host.querySelectorAll(".inbox-chrome-icon").length).toBeGreaterThanOrEqual(2);
  });
});

describe("TaskDetail ShareLinks placement", () => {
  it("moves ShareLinks into .task-detail-meta and removes orphan heading .chips when hasChrome && authRequired on <= 640px", async () => {
    setViewportWidth(375);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeDetail("t_share"))));
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_share",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue: {
        index: 1,
        total: 2,
        canPrevious: false,
        canNext: true,
        autoNext: false,
        handled: false,
        departed: false,
        decisionsLocked: false,
        title: "Mobile polish",
        onPrevious: vi.fn(),
        onNext: vi.fn(),
        onAutoNextChange: vi.fn(),
        onReviewAction: vi.fn(),
        readCache: vi.fn(() => null),
        writeCache: vi.fn(),
        onFresh: vi.fn(),
        onBindLeaveGuard: vi.fn(),
        resetScroll: vi.fn(),
      },
    }));
    await vi.waitFor(() => expect(host.querySelector(".task-detail-meta")).not.toBeNull());
    expect(host.querySelector(".task-detail-heading > .chips:first-child")).toBeNull();
    expect(host.querySelector(".task-detail-meta .task-detail-meta-items")).not.toBeNull();
    expect(host.querySelector(".task-detail-meta button")?.textContent).toContain("分享");
  });

  it("keeps ShareLinks above the heading on desktop > 640px even when hasChrome && authRequired", async () => {
    setViewportWidth(1440);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeDetail("t_share_desk"))));
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_share_desk",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue: {
        index: 1,
        total: 2,
        canPrevious: false,
        canNext: true,
        autoNext: false,
        handled: false,
        departed: false,
        decisionsLocked: false,
        title: "Mobile polish",
        onPrevious: vi.fn(),
        onNext: vi.fn(),
        onAutoNextChange: vi.fn(),
        onReviewAction: vi.fn(),
        readCache: vi.fn(() => null),
        writeCache: vi.fn(),
        onFresh: vi.fn(),
        onBindLeaveGuard: vi.fn(),
        resetScroll: vi.fn(),
      },
    }));
    await vi.waitFor(() => expect(host.querySelector(".task-detail-meta")).not.toBeNull());
    expect(host.querySelector(".task-detail-heading > .chips:first-child button")?.textContent).toContain("分享");
    expect(host.querySelector(".task-detail-meta button")).toBeNull();
  });

  it("scrolls .task-detail-tabs horizontally when a tab is selected programmatically off-screen", async () => {
    setViewportWidth(320);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeDetail("t_tab_scroll"))));
    let focusCommentFn: (() => void) | null = null;
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_tab_scroll",
      projects,
      connections: [],
      revision: 0,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      onBindFocusComment: (fn) => { focusCommentFn = fn; },
    }), "en");
    await vi.waitFor(() => expect(host.querySelector(".task-detail-tabs")).not.toBeNull());
    const strip = host.querySelector<HTMLDivElement>(".task-detail-tabs")!;
    const tabs = [...strip.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 296 });
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 420 });
    strip.scrollLeft = 106;
    strip.getBoundingClientRect = () => ({ left: 12, right: 308, top: 200, bottom: 244, width: 296, height: 44, x: 12, y: 200, toJSON: () => ({}) });
    tabs[0]!.getBoundingClientRect = () => ({ left: -94, right: -10, top: 200, bottom: 244, width: 84, height: 44, x: -94, y: 200, toJSON: () => ({}) });
    tabs[3]!.getBoundingClientRect = () => ({ left: 220, right: 308, top: 200, bottom: 244, width: 88, height: 44, x: 220, y: 200, toJSON: () => ({}) });

    await act(async () => tabs[3]!.click());
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
    // Simulate shortcut R -> focusCommentFn switches tab back to Comments.
    expect(focusCommentFn).not.toBeNull();
    await act(async () => focusCommentFn!());
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(strip.scrollLeft).toBe(0);
  });

  it("scrolls .task-detail-tabs horizontally when viewport narrows with Properties selected", async () => {
    setViewportWidth(1280);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeDetail("t_tab_resize"))));
    const resizeCallbacks: Array<() => void> = [];
    const OriginalRO = globalThis.ResizeObserver;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resizeCallbacks.push(cb); }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    try {
      const host = await mount(createElement(TaskDetail, {
        taskId: "t_tab_resize",
        projects,
        connections: [],
        revision: 0,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
      }), "en");
      await vi.waitFor(() => expect(host.querySelector(".task-detail-tabs")).not.toBeNull());
      const strip = host.querySelector<HTMLDivElement>(".task-detail-tabs")!;
      const tabs = [...strip.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      await act(async () => tabs[3]!.click());
      expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");

      // Simulate shrinking from 1280 -> 320 where Properties is clipped past right edge.
      Object.defineProperty(strip, "clientWidth", { configurable: true, value: 296 });
      Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 395 });
      strip.scrollLeft = 0;
      strip.getBoundingClientRect = () => ({ left: 12, right: 308, top: 200, bottom: 244, width: 296, height: 44, x: 12, y: 200, toJSON: () => ({}) });
      tabs[3]!.getBoundingClientRect = () => ({ left: 315, right: 395, top: 200, bottom: 244, width: 80, height: 44, x: 315, y: 200, toJSON: () => ({}) });
      await act(async () => {
        setViewportWidth(320);
        for (const cb of resizeCallbacks) cb();
      });
      expect(strip.scrollLeft).toBe(87);
    } finally {
      if (OriginalRO) vi.stubGlobal("ResizeObserver", OriginalRO);
    }
  });

  it("preserves open ShareLinks dialog and one-time URL across 640/641px rotation without leaking to another task", async () => {
    setViewportWidth(375);
    const fakeShareToken = ["demo", "share", "tok"].join("_");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/shares") && init?.method === "POST") {
        return Response.json({
          share: { id: "shr_1", createdAt: "2026-01-01T00:00:00Z", expiresAt: "2026-01-02T00:00:00Z", includeComments: false, includeWorkflow: false, status: "active" },
          token: fakeShareToken,
        });
      }
      if (url.endsWith("/shares")) return Response.json({ shares: [] });
      const match = url.match(/\/api\/tasks\/([^/?]+)/);
      return Response.json(makeDetail(match?.[1] ?? "t_rot_1"));
    }));
    const reviewQueue = {
      index: 1,
      total: 2,
      canPrevious: false,
      canNext: true,
      autoNext: false,
      handled: false,
      departed: false,
      decisionsLocked: false,
      title: "Mobile polish",
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      onAutoNextChange: vi.fn(),
      onReviewAction: vi.fn(),
      readCache: vi.fn(() => null),
      writeCache: vi.fn(),
      onFresh: vi.fn(),
      onBindLeaveGuard: vi.fn(),
      resetScroll: vi.fn(),
    };
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_rot_1",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
      reviewQueue,
    }));
    await vi.waitFor(() => expect(host.querySelector(".task-detail-meta")).not.toBeNull());
    await act(async () => host.querySelector<HTMLButtonElement>(".task-detail-meta button")!.click());
    await vi.waitFor(() => expect(document.querySelector(".share-form")).not.toBeNull());
    await act(async () => {
      document.querySelector<HTMLFormElement>(".share-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(document.querySelector("[data-share-secret]")?.textContent).toContain(fakeShareToken));

    // Rotate 375 -> 844 (crosses 640/641px): dialog + one-time URL must stay mounted.
    await act(async () => setViewportWidth(844));
    expect(document.querySelector("[data-share-secret]")?.textContent).toContain(fakeShareToken);
    expect(host.querySelector(".task-detail-heading > .chips:first-child button")?.textContent).toContain("分享");
    expect(host.querySelector(".task-detail-meta button")).toBeNull();

    // Rotate back 844 -> 375: still preserved, trigger moves back inline.
    await act(async () => setViewportWidth(375));
    expect(document.querySelector("[data-share-secret]")?.textContent).toContain(fakeShareToken);
    expect(host.querySelector(".task-detail-heading > .chips:first-child")).toBeNull();
    expect(host.querySelector(".task-detail-meta button")?.textContent).toContain("分享");

    // Switching task must NOT leak previous task's one-time share URL.
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(TaskDetail, {
        taskId: "t_rot_2",
        projects,
        connections: [],
        revision: 0,
        authRequired: true,
        onChanged: vi.fn(),
        onClose: vi.fn(),
        onOpenTask: vi.fn(),
        reviewQueue,
      })));
    });
    await vi.waitFor(() => expect(host.querySelector("[data-task-id='t_rot_2']")).not.toBeNull());
    expect(document.querySelector("[data-share-secret]")).toBeNull();
  });

  it("keeps ShareLinks in the heading chips row alongside back button when !hasChrome", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(makeDetail("t_share_std"))));
    const host = await mount(createElement(TaskDetail, {
      taskId: "t_share_std",
      projects,
      connections: [],
      revision: 0,
      authRequired: true,
      onChanged: vi.fn(),
      onClose: vi.fn(),
      onOpenTask: vi.fn(),
    }));
    await vi.waitFor(() => expect(host.querySelector(".task-detail-meta")).not.toBeNull());
    expect(host.querySelector(".task-detail-heading > .chips:first-child button")?.textContent).toContain("返回任务");
    expect(host.querySelector(".task-detail-heading > .chips:first-child")?.textContent).toContain("分享");
    expect(host.querySelector(".task-detail-meta button")).toBeNull();
  });
});

describe("CostCard summary missing markers", () => {
  it("marks missing cost/context with data-missing while keeping labels for reported values", async () => {
    const missingSummary: TaskCostSummaryDto = {
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      totalCostUsd: null,
      usageCoverage: { totalAgentRuns: 1, reportedTokenRuns: 0, reportedCostRuns: 0 },
      contextWindow: null,
      duration: { activeRunMs: 60_000, wallClockMs: 60_000 },
      rejects: { totalRejects: 0, currentAutoRejectCount: 0, softLimit: 3, hardLimit: 6 },
    };
    const host = await mount(createElement(CostCard, { summary: missingSummary, currentRunId: null }));
    const metrics = [...host.querySelectorAll(".cost-metrics .cost-metric")];
    expect(metrics).toHaveLength(4);
    expect(metrics[0]?.getAttribute("data-missing")).toBe("true");
    expect(metrics[1]?.getAttribute("data-missing")).toBe("true");
    expect(metrics[2]?.hasAttribute("data-missing")).toBe(false);
    expect(host.querySelectorAll(".cost-metric-label")).toHaveLength(3);
  });
});

describe("mobile stylesheet contracts", () => {
  it("locks responsive layout rules without breaking desktop baselines", () => {
    const responsive = readFileSync("client/src/styles/responsive.css", "utf8");
    const board = readFileSync("client/src/styles/board.css", "utf8");
    const inbox = readFileSync("client/src/styles/inbox.css", "utf8");
    const detail = readFileSync("client/src/styles/detail.css", "utf8");
    const detailWorkflow = readFileSync("client/src/styles/detail-workflow.css", "utf8");
    const consoleCss = readFileSync("client/src/styles/workflow-console.css", "utf8");

    expect(board).toMatch(/\.column\s*\{[^}]*min-height:\s*140px/);
    expect(responsive).toContain('.column:not(:has(.task-card, .backlog-group-card)):not([data-drop-target="true"]) { display: none; }');
    expect(responsive).toContain('.column:not([data-drop-target="true"]) { min-height: 0; }');
    expect(responsive).toMatch(/\.filter-bar button\.chip-remove\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/);
    expect(responsive).toMatch(/\.filter-bar button\.chip-remove\s*\{[^}]*justify-content:\s*center/);
    expect(responsive).toMatch(/\.task-detail-tabs\s*\{[^}]*flex-wrap:\s*nowrap[^}]*overflow-x:\s*auto/);
    expect(responsive).toContain(".task-detail-tabs button:focus-visible { outline-offset: -2px; }");
    expect(responsive).toContain(".board-toolbar");
    expect(responsive).toMatch(/\.filter-bar\s*\{[^}]*flex-wrap:\s*nowrap[^}]*overflow-x:\s*auto/);
    expect(inbox).toContain(".content:has(> .review-page) { padding-top: 0; }");
    expect(inbox).toMatch(/@media \(max-width: 640px\)/);
    expect(inbox).toMatch(/@media \(max-width: 340px\)/);
    expect(detail).toMatch(/\.task-detail-meta\s*\{[^}]*justify-content:\s*space-between/);
    expect(detailWorkflow).toMatch(/\.cost-card > \.ui-disclosure-summary\s*\{[^}]*grid-template-columns:\s*auto minmax\(0,\s*1fr\)/);
    expect(detailWorkflow).toMatch(/@media \(max-width: 640px\)[\s\S]*\.cost-metrics\s*\{[^}]*position:\s*relative[^}]*overflow:\s*hidden/);
    expect(detailWorkflow).toMatch(/\.cost-metric:not\(\[data-missing="true"\]\) \.cost-metric-label\s*\{[^}]*top:\s*0;[^}]*left:\s*0;/);
    expect(consoleCss).toMatch(/@media \(max-width: 640px\)[\s\S]*\.stage-config-disclosure \.ui-disclosure-meta[\s\S]*text-overflow:\s*ellipsis/);
  });

  it("requires real touch movement before auto-scrolling or archiving a free session on drop", async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const onArchiveFreeSession = vi.fn(async () => ({ ok: true as const, alreadyArchived: false }));
    const connection = {
      id: "con_1",
      name: "Mac",
      url: "http://127.0.0.1:19999",
      transport: "direct",
      freshness: "live",
      agents: [{
        id: "free_1",
        title: "Fixture session",
        cwd: "/tmp/fixture",
        provider: "codex",
        model: "test",
        status: "idle",
        execution: "idle",
        archivedAt: null,
        updatedAt: "2026-01-01T00:00:00Z",
        paseoUrl: null,
        labels: {},
        activeStageBinding: null,
        activeTurn: null,
        pendingPermissions: [],
      }],
    } as unknown as ConnectionDto;

    try {
      const host = await mount(createElement(Board, {
        tasks: [makeTask("t1")],
        projects,
        connections: [connection],
        showFreeSessions: true,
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
        onProject: vi.fn(),
        onStatus: vi.fn(),
        onOnlyWaiting: vi.fn(),
        onOnlyFinished: vi.fn(),
        onOpenInbox: vi.fn(),
        onMode: vi.fn(),
        onFinishedHistory: vi.fn(),
        onOpen: vi.fn(),
        onClearQuery: vi.fn(),
        onClearFilters: vi.fn(),
        onRetry: vi.fn(),
        onArchiveFreeSession,
      }));
      const card = host.querySelector<HTMLElement>(".free-session-card")!;
      const finishedCol = host.querySelector<HTMLElement>('.column[data-status="finished"]')!;
      expect(card).not.toBeNull();
      expect(finishedCol).not.toBeNull();

      // Stub hit-test to always point at the Finished lane (simulating RAF scrolling Finished under stationary finger).
      const origHit = document.elementFromPoint;
      document.elementFromPoint = () => finishedCol;
      try {
        // Case A: Stationary long-press + release -> MUST NOT archive!
        await act(async () => {
          card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 100, clientY: 600 }));
          await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
          for (let i = 0; i < 3 && rafQueue.length > 0; i++) rafQueue.shift()!(16);
          window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 100, clientY: 600 }));
        });
        expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);

        // Case B: Active drag >= 5px + release over Finished -> opens confirm dialog first, archives once on confirm!
        await act(async () => {
          card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 100, clientY: 600 }));
          await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
          window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 100, clientY: 620 }));
          window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 100, clientY: 620 }));
        });
        expect(onArchiveFreeSession).toHaveBeenCalledTimes(0);
        const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>(".dialog-content button")].find((btn) => btn.textContent === "确认归档");
        expect(confirmBtn).toBeTruthy();
        await act(async () => confirmBtn!.click());
        expect(onArchiveFreeSession).toHaveBeenCalledTimes(1);
        expect(onArchiveFreeSession).toHaveBeenCalledWith("con_1", "free_1", "Fixture session");

        // Case C: Active drag cancelled via pointercancel -> MUST NOT archive!
        await act(async () => {
          card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 100, clientY: 600 }));
          await vi.advanceTimersByTimeAsync(TOUCH_LONG_PRESS_MS + 20);
          window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 100, clientY: 620 }));
          window.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 3, pointerType: "touch", clientX: 100, clientY: 620 }));
        });
        expect(onArchiveFreeSession).toHaveBeenCalledTimes(1);
      } finally {
        document.elementFromPoint = origHit;
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
