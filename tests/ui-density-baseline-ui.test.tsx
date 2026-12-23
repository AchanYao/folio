// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import { Overview } from "../client/src/views/overview.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import type { ProjectDto, TaskCurrentAgentDto, TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("folio.interface-language", "zh-CN");
  const host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
  act(() => {
    view?.render(createElement(LanguageProvider, null, node));
  });
}

function inboxItem(partial: Partial<InboxItemDto>): InboxItemDto {
  return {
    taskId: "tsk_1",
    title: "修栏杆",
    projectName: "北窗",
    status: "in_progress",
    priority: "none",
    reason: "permission",
    detail: "等待处理权限",
    updatedAt: "2026-01-02T00:00:00.000Z",
    workflowState: "blocked",
    stageKind: "agent",
    stageName: "开发",
    waitingSince: "2026-01-02T00:00:00.000Z",
    blockedDependentsCount: 0,
    blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "代理" },
    ...partial,
  };
}

function task(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "北窗",
    title: "修栏杆",
    description: "",
    status: "in_progress",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "先量尺寸",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: "tpl_1",
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    externalRef: "GH-1",
    externalUrl: "",
    externalSourceId: null,
    autoRejectCount: 0,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    currentStageName: "开发",
    currentStagePosition: 1,
    stageCount: 2,
    linkCount: 2,
    ...partial,
  };
}

function agent(partial: Partial<TaskCurrentAgentDto> = {}): TaskCurrentAgentDto {
  return {
    state: "running",
    hostName: "Mac 本机",
    label: "grok-4.7",
    connectionId: "con_alpha",
    stageRunId: "run_1",
    url: "https://app.paseo.sh/h/srv_alpha/agent/agt_1",
    ...partial,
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
    maxConcurrency: 0,
    isDefault: false,
    worktreeBase: null,
    worktreeEnabled: true,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 1, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}

function board(extra: Partial<ComponentProps<typeof Board>> = {}) {
  return createElement(Board, {
    tasks: [task({ currentAgent: agent() })],
    projects: [project()],
    projectId: "",
    status: "",
    onlyWaiting: false,
    onlyFinished: false,
    priority: "",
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
    onPriority: () => {},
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

describe("overview inbox density baseline", () => {
  it("renders two-line rows with a third impact line only when downstream tasks are blocked", () => {
    const items = [
      inboxItem({ taskId: "plain", title: "普通待办", projectName: "北窗", stageName: "开发", waitingActor: { kind: "stage_agent", label: "代理" }, detail: "等待处理权限" }),
      inboxItem({
        taskId: "risk",
        title: "风险待办",
        stageName: "验收",
        waitingActor: undefined,
        reason: "awaiting_review",
        stageKind: "human_only",
        detail: "等待人工验收。",
        rejectRisk: { level: "soft_limit", count: 3, softLimit: 3, hardLimit: 6, parked: false },
      }),
      inboxItem({
        taskId: "blocked",
        title: "阻塞待办",
        reason: "awaiting_delivery",
        detail: "等待补齐交付。",
        blockedDependentsCount: 2,
        blockedDependents: [{ taskId: "d1", title: "迁移", unlockStageName: null }, { taskId: "d2", title: "发布", unlockStageName: null }],
      }),
      inboxItem({ taskId: "handled", title: "已处理待办", detail: "已经处理。", updatedAt: "2026-01-02T00:00:00.000Z", waitingSince: "2026-01-02T00:00:00.000Z" }),
    ];
    mount(createElement(Overview, {
      projects: [],
      templates: [],
      inbox: items,
      connections: [],
      onOpenTask: () => {},
      onOpenProject: () => {},
      onOpenStatus: () => {},
      onOpenAgents: () => {},
      onOpenScheduling: () => {},
      onNewProject: () => {},
      onChanged: () => {},
      inboxView: {
        entries: [
          { item: items[0]!, handled: false, departed: false },
          { item: items[1]!, handled: false, departed: false },
          { item: items[2]!, handled: false, departed: false },
          { item: items[3]!, handled: true, departed: false },
        ],
        pendingCount: 0,
        selectedId: null,
        onSelect: () => {},
        onSort: () => {},
        onRefresh: () => {},
      },
    }));
    const rows = [...document.querySelectorAll<HTMLButtonElement>("#overview-inbox .row-link")];
    expect(rows).toHaveLength(4);
    expect(document.querySelector("#overview-inbox .inbox-next")).toBeNull();
    expect(rows.every((row) => row.querySelector(".inbox-row-head") && row.querySelector(".inbox-row-status") && row.querySelector(".inbox-meta"))).toBe(true);

    const plain = document.querySelector<HTMLButtonElement>('#overview-inbox .row-link[data-task-id="plain"]')!;
    expect(plain.querySelector(".row-title")?.textContent).toBe("普通待办");
    expect(plain.querySelector(".inbox-row-status .chip[data-kind='permission']")).not.toBeNull();
    expect(plain.querySelector(".inbox-row-status time.inbox-wait")).not.toBeNull();
    expect(plain.querySelector(".inbox-meta")?.textContent).toContain("北窗");
    expect(plain.querySelector(".inbox-meta")?.textContent).toContain("开发 · 代理");
    expect(plain.querySelector(".inbox-meta")?.textContent).toContain("等待处理权限");
    expect(plain.querySelector(".inbox-impact")).toBeNull();
    expect(plain.querySelector('[data-kind$="_limit"]')).toBeNull();

    const risk = document.querySelector<HTMLButtonElement>('#overview-inbox .row-link[data-task-id="risk"]')!;
    expect(risk.querySelector(".inbox-meta .chip[data-kind='soft_limit']")?.textContent).toContain("高打回风险");
    expect(risk.querySelector(".inbox-impact")).toBeNull();

    const blocked = document.querySelector<HTMLButtonElement>('#overview-inbox .row-link[data-task-id="blocked"]')!;
    expect(blocked.querySelector(".inbox-impact")?.textContent).toContain("阻塞 2 个下游");
    expect([...blocked.querySelectorAll(".inbox-impact")]).toHaveLength(1);

    const handled = document.querySelector<HTMLButtonElement>('#overview-inbox .row-link[data-task-id="handled"]')!;
    expect(handled.getAttribute("data-handled")).toBe("true");
    expect(handled.querySelector(".inbox-row-status")?.textContent).toContain("已处理");
  });
});

describe("board density baseline", () => {
  it("keeps each card to at most two badges, drops the next-action wall, and keeps the agent row outside the card button", () => {
    const active = task({ id: "active", priority: "high", currentAgent: agent(), nextAction: "先量尺寸", externalRef: "GH-1" });
    const finished = task({
      id: "finished",
      status: "done",
      workflowState: "completed",
      priority: "low",
      nextAction: "不该出现",
      completedAt: "2026-01-03T00:00:00.000Z",
      currentAgent: null,
    });
    const waiting = task({
      id: "waiting",
      status: "backlog",
      workflowState: "waiting_dependencies",
      priority: "none",
      nextAction: "等待依赖下一步",
      currentAgent: null,
      waitingOn: [{ taskId: "up", title: "前置任务", unlockStageName: "验收" }],
    });
    mount(board({ tasks: [active, finished, waiting] }));

    expect(document.querySelectorAll(".task-next")).toHaveLength(0);

    const activeCard = document.querySelector<HTMLButtonElement>('.task-card[data-task-id="active"]')!;
    const activeShell = activeCard.closest<HTMLElement>(".task-card-shell")!;
    expect(activeCard.textContent).not.toContain("先量尺寸");
    expect(activeCard.textContent).not.toContain("GH-1");
    expect(activeCard.textContent?.match(/北窗/g)).toEqual(["北窗"]);
    expect(activeCard.querySelector(".priority-mark")?.getAttribute("data-priority")).toBe("high");
    expect(activeCard.querySelectorAll(".chip").length).toBeLessThanOrEqual(2);
    expect(activeCard.querySelector(".chips .chip")?.textContent).toContain("1/2 开发 · 运行中");
    expect(activeCard.querySelector("a")).toBeNull();
    const link = activeShell.querySelector<HTMLAnchorElement>("a.task-agent-link");
    expect(link?.getAttribute("href")).toBe("https://app.paseo.sh/h/srv_alpha/agent/agt_1");
    expect(activeShell.textContent).toContain("Mac 本机");

    const finishedCard = document.querySelector<HTMLButtonElement>('.task-card[data-task-id="finished"]')!;
    expect(finishedCard.querySelector(".task-outcome")?.textContent).toBe("已完成");
    expect(finishedCard.querySelectorAll(".chip").length).toBeLessThanOrEqual(2);
    expect(finishedCard.querySelector(".chips .chip[data-kind='done'], .chips .chip[data-kind='completed'], .chips .chip[data-kind='closed']")).toBeNull();
    expect(finishedCard.textContent).not.toContain("不该出现");

    const waitingCard = document.querySelector<HTMLButtonElement>('.task-card[data-task-id="waiting"]')!;
    expect(waitingCard.querySelector(".chips .waiting-summary")?.textContent).toContain("等：前置任务 · 验收");
    expect(waitingCard.querySelectorAll(".chip").length).toBeLessThanOrEqual(2);
    expect(waitingCard.textContent).not.toContain("等待依赖下一步");
  });

  it("uses the shared Select primitive for every toolbar filter and sort control and a plain outline inbox button", () => {
    const onProject = vi.fn();
    const onStatus = vi.fn();
    const onTaskType = vi.fn();
    const onPriority = vi.fn();
    const onSort = vi.fn();
    mount(board({ inboxCount: 2, onProject, onStatus, onTaskType, onPriority, onSort }));
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".toolbar select")];
    expect(selects).toHaveLength(5);
    expect(selects.map((item) => item.getAttribute("aria-label"))).toEqual(["项目", "状态", "类型", "优先级", "排序"]);
    expect(selects.every((item) => item.classList.contains("ui-select"))).toBe(true);
    expect(document.querySelector(".toolbar select:not(.ui-select)")).toBeNull();

    const inboxButton = [...document.querySelectorAll<HTMLButtonElement>(".toolbar button")].find((item) => item.textContent?.includes("需要我处理"));
    expect(inboxButton).toBeTruthy();
    expect(inboxButton?.classList.contains("ui-button")).toBe(true);
    expect(inboxButton?.classList.contains("quiet-action")).toBe(false);
    expect([...document.querySelectorAll(".toolbar .quiet-action")]).toHaveLength(0);

    const [projectSelect, statusSelect, taskTypeSelect, prioritySelect, sortSelect] = selects;
    act(() => {
      projectSelect!.value = "prj_1";
      projectSelect!.dispatchEvent(new Event("change", { bubbles: true }));
      statusSelect!.value = "in_progress";
      statusSelect!.dispatchEvent(new Event("change", { bubbles: true }));
      taskTypeSelect!.value = "none";
      taskTypeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
      prioritySelect!.value = "high";
      prioritySelect!.dispatchEvent(new Event("change", { bubbles: true }));
      sortSelect!.value = "priority";
      sortSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onProject).toHaveBeenCalledWith("prj_1");
    expect(onStatus).toHaveBeenCalledWith("in_progress");
    expect(onTaskType).toHaveBeenCalledWith("none");
    expect(onPriority).toHaveBeenCalledWith("high");
    expect(onSort).toHaveBeenCalledWith("priority");
  });
});

describe("density stylesheet guards", () => {
  it("keeps board lanes comfortably wide, scrolls inside the board, and clamps card titles to two lines", () => {
    const css = readFileSync("client/src/styles/board.css", "utf8");
    expect(css).toMatch(/\.board\s*\{[^}]*grid-auto-columns:\s*minmax\(240px,\s*1fr\)/);
    expect(css).toMatch(/\.board\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).not.toContain(".task-next");
    expect(css).toMatch(/\.task-card h3\s*\{[^}]*-webkit-line-clamp:\s*2/);
    expect(css).toMatch(/\.task-card \.chips\s*\{[^}]*flex-wrap:\s*nowrap/);
    expect(css).toMatch(/\.task-card \.chips \.chip\s*\{[^}]*flex:\s*none[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.task-card \.chips > \.tiny:not\(\.waiting-summary\)\s*\{[^}]*flex:\s*none[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.task-card \.waiting-summary\s*\{[^}]*flex:\s*1 1 0%/);
  });

  it("keeps narrow toolbar buttons at a 44px touch target and inbox rows compact", () => {
    const responsive = readFileSync("client/src/styles/responsive.css", "utf8");
    expect(responsive).toMatch(/@media \(max-width: 960px\)[\s\S]*\.toolbar button[^{]*\{[^}]*min-height:\s*44px/);
    const consoleCss = readFileSync("client/src/styles/workflow-console.css", "utf8");
    expect(consoleCss).toContain(".inbox-row-head");
    expect(consoleCss).toContain(".inbox-meta");
    expect(consoleCss).not.toMatch(/#overview-inbox \.inbox-next/);
    expect(consoleCss).toMatch(/\.inbox-meta-item\s*\{[^}]*flex:0 1 auto[^}]*min-width:2\.5em/);
    expect(consoleCss).toMatch(/\.inbox-meta \.chip\s*\{[^}]*flex:none[^}]*white-space:nowrap/);
    expect(consoleCss).toMatch(/\.inbox-reason\s*\{[^}]*min-width:4em/);
  });
});
