// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { sampleAgent } from "./helpers.js";

let view: Root | null = null;

afterEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
  return host;
}

function project(partial: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    summary: "", defaultTemplateId: null, defaultConnectionId: "con_a", defaultCwd: "/repo", maxConcurrency: 0,
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    worktreeEnabled: false, worktreeBase: null, isDefault: false, version: 0,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
    ...partial,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}, extra: Partial<AgentViewDto> = {}): AgentViewDto {
  return {
    ...sampleAgent({
      id: "free-run", title: "排查构建失败", provider: "claude", model: "claude-sonnet", cwd: "/repo/packages/web",
      status: "idle", updatedAt: "2026-12-07T10:00:00.000Z", ...patch,
    }),
    snapshot: "live", execution: "idle", label: "空闲", activeStageBinding: null,
    paseoUrl: "https://paseo.example/h/srv_a/agent/free-run",
    ...extra,
  };
}

function connection(partial: Partial<ConnectionDto> & { id: string; agents: AgentViewDto[]; name?: string }): ConnectionDto {
  return {
    name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, modelCatalog: null,
    ...partial,
  };
}

function task(partial: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_pkg", projectName: "子包", title: "修栏杆", description: "", status: "in_progress",
    priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "阿婵", ownerAgentKey: null, reviewerName: "", nextAction: "先量尺寸",
    acceptanceCriteria: "", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, templateId: "tpl_1",
    archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
    currentStageId: "stg_1", currentRunId: "run_1", workflowState: "running", externalRef: null, externalUrl: "",
    externalSourceId: null, autoRejectCount: 0, maxRejects: 3, rejectLimitPrompt: "", autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null, currentStageName: "开发", currentStagePosition: 1, stageCount: 2, linkCount: 0,
    ...partial,
  };
}

const projects = [
  project({ id: "prj_default", name: "默认项目", isDefault: true, defaultConnectionId: null, defaultCwd: "" }),
  project({ id: "prj_pkg", name: "子包", defaultConnectionId: "con_a", defaultCwd: "/repo/packages" }),
];

const liveAgents: AgentViewDto[] = [
  agent({ id: "free-run", title: "排查构建失败", status: "running", activeTurn: { turnId: "t1", startedAt: null }, updatedAt: "2026-12-07T10:05:00.000Z" }, { execution: "running" }),
  agent({ id: "free-init", title: null, status: "initializing", updatedAt: "2026-12-07T10:04:00.000Z" }, { execution: "initializing" }),
  agent({ id: "free-perm", title: "等待权限的会话", status: "running", pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "允许", description: null }], updatedAt: "2026-12-07T10:03:00.000Z" }, { execution: "permission" }),
  agent({ id: "free-err", title: "报错会话", status: "error", lastError: "boom", updatedAt: "2026-12-07T10:02:00.000Z" }, { execution: "error" }),
  agent({ id: "free-idle", title: "空闲会话", status: "idle", updatedAt: "2026-12-07T10:01:00.000Z", model: null, provider: "codex", cwd: "/elsewhere" }, { execution: "idle", paseoUrl: null }),
  agent({ id: "free-fin", title: "回合停止会话", status: "idle", updatedAt: "2026-12-07T10:00:00.000Z" }, { execution: "finished_turn" }),
  agent({ id: "free-archived", title: "已归档", archivedAt: "2026-12-01T00:00:00.000Z" }),
  agent({ id: "free-owned", title: "已归属", labels: { "folio.task_id": "tsk_other" } }),
  agent({ id: "free-bound", title: "已绑定" }, { activeStageBinding: { taskId: "tsk_2", taskTitle: "任务", stageId: "stg_2", stageName: "开发", runId: "run_2" } }),
  agent({ id: "free-closed", title: "已关闭", status: "closed" }, { execution: "closed" }),
];

function board(extra: {
  tasks?: TaskDto[];
  mode?: "board" | "list";
  connections?: ConnectionDto[];
  showFreeSessions?: boolean;
  projectId?: string;
  status?: string;
  priority?: string;
  onlyWaiting?: boolean;
  onlyFinished?: boolean;
  query?: string;
  onOpen?: (id: string) => void;
} = {}) {
  return createElement(LanguageProvider, null, createElement(Board, {
    tasks: extra.tasks ?? [],
    projects,
    connections: extra.connections ?? [connection({ id: "con_a", agents: liveAgents })],
    showFreeSessions: extra.showFreeSessions ?? true,
    projectId: extra.projectId ?? "",
    status: extra.status ?? "",
    priority: extra.priority ?? "",
    onlyWaiting: extra.onlyWaiting ?? false,
    onlyFinished: extra.onlyFinished ?? false,
    inboxCount: 0,
    query: extra.query ?? "",
    mode: extra.mode ?? "board",
    activeId: null,
    phase: "ready",
    error: null,
    onProject: () => {},
    onStatus: () => {},
    onOnlyWaiting: () => {},
    onOpenInbox: () => {},
    onMode: () => {},
    onOnlyFinished: () => {},
    onFinishedHistory: () => {},
    onOpen: extra.onOpen ?? (() => {}),
    onClearQuery: () => {},
    onClearFilters: () => {},
    onRetry: () => {},
  }));
}

function column(root: ParentNode, key: string): HTMLElement {
  return root.querySelector<HTMLElement>(`.column[data-status="${key}"]`)!;
}

describe("board read-only free session projection", () => {
  it("shows live unmanaged sessions as read-only cards in fixed columns and skips empty state when tasks are empty", () => {
    const host = mount(board());
    expect(host.querySelector(".empty")).toBeNull();
    expect(column(host, "in_progress").querySelector("header span")?.textContent).toBe("2");
    expect(column(host, "blocked").querySelector("header span")?.textContent).toBe("2");
    expect(column(host, "awaiting_review").querySelector("header span")?.textContent).toBe("2");
    expect(column(host, "backlog").querySelector("header span")?.textContent).toBe("0");
    expect(column(host, "finished").querySelector("header span")?.textContent).toBe("0");

    const cards = [...host.querySelectorAll<HTMLElement>(".free-session-card")];
    expect(cards).toHaveLength(6);
    expect(cards.every((card) => card.dataset.freeSession === "true")).toBe(true);
    expect(cards.every((card) => card.querySelector("button") === null)).toBe(true);
    expect(cards.every((card) => !card.hasAttribute("draggable"))).toBe(true);
    expect(host.textContent).not.toContain("转为任务");
    expect(host.textContent).not.toContain("作为任务");
    for (const hidden of ["已归档", "已归属", "已绑定", "已关闭"]) {
      expect(cards.some((item) => item.textContent?.includes(hidden)), hidden).toBe(false);
    }

    for (const card of cards) {
      expect(card.children).toHaveLength(3);
      expect(card.querySelectorAll(".chip")).toHaveLength(2);
      expect(card.querySelectorAll(".chip")[0]?.textContent).toBe("游离会话");
      expect(card.querySelectorAll(".chip")[0]?.hasAttribute("data-kind")).toBe(false);
      expect(card.querySelector(".task-agent-row")).not.toBeNull();
    }

    const card = (title: string) => cards.find((item) => item.textContent?.includes(title))!;
    const runCard = card("排查构建失败");
    expect(runCard.tagName).toBe("A");
    expect(runCard.getAttribute("href")).toBe("https://paseo.example/h/srv_a/agent/free-run");
    expect(runCard.getAttribute("target")).toBe("_blank");
    expect(runCard.getAttribute("rel")).toBe("noopener noreferrer");
    expect(runCard.textContent).toContain("子包");
    expect(runCard.querySelector(".chip[data-kind]")?.getAttribute("data-kind")).toBe("running");
    expect(runCard.querySelector(".task-agent-row")?.textContent).toContain("开发宿主机");
    expect(runCard.querySelector(".task-agent-row")?.textContent).toContain("claude-sonnet");

    expect(card("free-ini").querySelector("h3")?.textContent).toBe("free-ini");
    expect(card("free-ini").querySelector(".chip[data-kind]")?.getAttribute("data-kind")).toBe("starting");
    expect(card("等待权限的会话").querySelector(".chip[data-kind]")?.getAttribute("data-kind")).toBe("permission");
    expect(card("报错会话").querySelector(".chip[data-kind]")?.getAttribute("data-kind")).toBe("execution_error");
    expect(card("回合停止会话").querySelector(".chip[data-kind]")?.getAttribute("data-kind")).toBe("awaiting_review");

    const idle = card("空闲会话");
    expect(idle.tagName).toBe("ARTICLE");
    expect(idle.dataset.readonly).toBe("true");
    expect(idle.querySelector("a")).toBeNull();
    expect(idle.textContent).toContain("默认项目");
    expect(idle.querySelector(".task-agent-row")?.textContent).toContain("codex");
  });

  it("renders the list view rows read-only with status, title, metadata, dash next step, and updated time", () => {
    const onOpen = vi.fn();
    const host = mount(board({ mode: "list", onOpen }));
    expect(host.querySelector(".empty")).toBeNull();
    const rows = [...host.querySelectorAll<HTMLTableRowElement>("tr.free-session-row")];
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.dataset.freeSession === "true")).toBe(true);
    const runRow = rows.find((row) => row.textContent?.includes("排查构建失败"))!;
    const cells = [...runRow.querySelectorAll("td")];
    expect(cells).toHaveLength(4);
    expect(cells[0]?.querySelector(".chip")?.textContent).toBe("正在执行");
    expect(cells[0]?.querySelector(".chip")?.getAttribute("data-kind")).toBe("running");
    expect(cells[1]?.textContent).toContain("游离会话");
    expect(cells[1]?.textContent).toContain("开发宿主机");
    expect(cells[1]?.textContent).toContain("claude-sonnet");
    expect(cells[2]?.textContent).toBe("—");
    expect(cells[3]?.textContent).not.toBe("");
    const link = cells[1]?.querySelector<HTMLAnchorElement>("a.free-session-row-link");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("https://paseo.example/h/srv_a/agent/free-run");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");

    const idleRow = rows.find((row) => row.textContent?.includes("空闲会话"))!;
    expect(idleRow.querySelector("a")).toBeNull();
    expect(idleRow.querySelector("[data-readonly='true']")).not.toBeNull();
    act(() => { runRow.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("adds free session counts beside real tasks and keeps disabled or filtered views empty", () => {
    const withTask = mount(board({ tasks: [task()] }));
    expect(column(withTask, "in_progress").querySelector("header span")?.textContent).toBe("3");
    expect(column(withTask, "in_progress").querySelector("button.task-card")).not.toBeNull();
    expect(column(withTask, "in_progress").querySelectorAll(".free-session-card")).toHaveLength(2);

    const disabled = mount(board({ showFreeSessions: false, tasks: [] }));
    expect(disabled.querySelectorAll(".free-session-card")).toHaveLength(0);
    expect(disabled.querySelector(".empty")).not.toBeNull();

    const disabledList = mount(board({ showFreeSessions: false, mode: "list", tasks: [] }));
    expect(disabledList.querySelectorAll(".free-session-row")).toHaveLength(0);
    expect(disabledList.querySelector(".empty")).not.toBeNull();

    const filteredByProject = mount(board({ projectId: "prj_pkg" }));
    expect(filteredByProject.querySelectorAll(".free-session-card")).toHaveLength(5);
    expect(column(filteredByProject, "awaiting_review").querySelector("header span")?.textContent).toBe("1");

    const filteredByStatus = mount(board({ status: "blocked" }));
    expect(filteredByStatus.querySelectorAll(".free-session-card")).toHaveLength(2);
    expect(column(filteredByStatus, "in_progress").querySelector("header span")?.textContent).toBe("0");

    const searched = mount(board({ query: "报错" }));
    expect(searched.querySelectorAll(".free-session-card")).toHaveLength(1);
    expect(searched.textContent).toContain("报错会话");

    for (const hidden of [{ onlyWaiting: true }, { onlyFinished: true }, { priority: "high" }]) {
      const empty = mount(board(hidden));
      expect(empty.querySelectorAll(".free-session-card")).toHaveLength(0);
      expect(empty.querySelector(".empty")).not.toBeNull();
    }

    const offline = mount(board({
      connections: [connection({ id: "con_a", freshness: "stale", agents: liveAgents })],
    }));
    expect(offline.querySelectorAll(".free-session-card")).toHaveLength(0);
    expect(offline.querySelector(".empty")).not.toBeNull();
  });
});