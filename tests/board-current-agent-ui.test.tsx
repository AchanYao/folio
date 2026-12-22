// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { message } from "../client/src/lib/messages.js";
import { Board } from "../client/src/views/board.js";
import type { TaskCurrentAgentDto, TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
});

function mount(node: ReactElement) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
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
    externalRef: null,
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
    linkCount: 0,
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

function board(extra: {
  tasks?: TaskDto[];
  mode?: "board" | "list";
  error?: ReturnType<typeof message> | null;
  phase?: "loading" | "ready" | "error";
  onOpen?: (id: string) => void;
} = {}) {
  return createElement(LanguageProvider, null, createElement(Board, {
    tasks: extra.tasks ?? [task({ currentAgent: agent() })],
    projects: [],
    projectId: "",
    status: "",
    onlyWaiting: false,
    inboxCount: 0,
    query: "",
    mode: extra.mode ?? "board",
    activeId: null,
    phase: extra.phase ?? "ready",
    error: extra.error ?? null,
    onProject: () => {},
    onStatus: () => {},
    onOnlyWaiting: () => {},
    onOpenInbox: () => {},
    onMode: () => {},
    onlyFinished: false,
    onOnlyFinished: () => {},
    onFinishedHistory: () => {},
    onOpen: extra.onOpen ?? (() => {}),
    onClearQuery: () => {},
    onClearFilters: () => {},
    onRetry: () => {},
  }));
}

describe("board current agent row", () => {
  it("shows the host, model, and session link on the card without nesting it in the button", () => {
    mount(board());
    const card = document.querySelector<HTMLButtonElement>(".task-card")!;
    expect(card.tagName).toBe("BUTTON");
    expect(card.querySelector("a")).toBeNull();
    const link = document.querySelector<HTMLAnchorElement>(".task-card-shell a.task-agent-link")!;
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link.getAttribute("href")).toBe("https://app.paseo.sh/h/srv_alpha/agent/agt_1");
    expect(link.getAttribute("aria-label")).toContain("正在执行");
    expect(link.getAttribute("aria-label")).toContain("在 Paseo 中打开会话");
    const row = document.querySelector(".task-agent-row")!;
    expect(row.textContent).toContain("正在执行");
    expect(row.textContent).toContain("Mac 本机");
    expect(row.textContent).toContain("grok-4.7");
    expect(card.textContent).toContain("1/2 开发 · 运行中");
  });

  it("keeps the same row in the list and does not open the task from the session link", async () => {
    const opened: string[] = [];
    mount(board({ mode: "list", onOpen: (id) => opened.push(id) }));
    const link = document.querySelector<HTMLAnchorElement>("a.task-agent-link")!;
    expect(document.querySelector(".task-card")).toBeNull();
    expect(link.closest("td")?.textContent).toContain("grok-4.7");
    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(opened).toEqual([]);
    await act(async () => {
      document.querySelector("tbody tr")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(opened).toEqual(["tsk_1"]);
  });

  it("does not open the task when the card link is clicked, and still opens from the card button", () => {
    const opened: string[] = [];
    mount(board({ onOpen: (id) => opened.push(id) }));
    document.querySelector("a.task-agent-link")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(opened).toEqual([]);
    document.querySelector<HTMLButtonElement>(".task-card")!.click();
    expect(opened).toEqual(["tsk_1"]);
  });

  it("replaces a stale running label on the card and the stage chip", () => {
    const cases: Array<[Partial<TaskCurrentAgentDto>, string, string]> = [
      [{ state: "disconnected" }, "通信中断", "1/2 开发 · 通信中断"],
      [{ state: "unknown" }, "状态未知", "1/2 开发 · 状态未知"],
      [{ state: "permission" }, "等待权限", "1/2 开发 · 等待权限"],
      [{ state: "awaiting_delivery" }, "已停下等待交付", "1/2 开发 · 待补交付"],
    ];
    for (const [partial, rowText, chip] of cases) {
      mount(board({ tasks: [task({ currentAgent: agent(partial) })] }));
      const text = document.querySelector(".task-card-shell")!.textContent ?? "";
      expect(text).toContain(rowText);
      expect(text).toContain(chip);
      expect(text).not.toContain("正在执行");
      expect(text).not.toContain("执行中");
      expect(text).not.toContain("运行中");
    }
    mount(board({
      tasks: [task({ currentAgent: agent({ state: "running" }) })],
      phase: "error",
      error: message("couldNotLoadTasks"),
    }));
    const stale = document.querySelector(".task-card-shell")!.textContent ?? "";
    expect(stale).toContain("状态未知");
    expect(stale).not.toContain("正在执行");
    expect(stale).not.toContain("执行中");
    expect(stale).not.toContain("运行中");
  });

  it("hides the row when no agent is bound and keeps a link slot when the url is missing", () => {
    mount(board({ tasks: [task({ status: "backlog", workflowState: "idle", currentAgent: null })] }));
    expect(document.querySelector(".task-agent-row")).toBeNull();
    mount(board({ tasks: [task({ currentAgent: agent({ url: null, state: "disconnected" }) })] }));
    expect(document.querySelector(".task-card a")).toBeNull();
    expect(document.querySelector(".task-card-shell a")).toBeNull();
    expect(document.querySelectorAll(".task-agent-link")).toHaveLength(1);
    expect(document.querySelector(".task-agent-row")!.textContent).toContain("通信中断");
  });
});
