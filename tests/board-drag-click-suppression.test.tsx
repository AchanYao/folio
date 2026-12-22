// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Board, type BoardStartResult } from "../client/src/views/board.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { WorkflowState } from "../shared/vocab.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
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
    reviewerName: "",
    nextAction: "先量尺寸",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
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
    currentStageName: null,
    currentStagePosition: null,
    stageCount: 0,
    linkCount: 0,
    ...partial,
    priority: partial.priority ?? "none",
  };
}

function board(extra: {
  tasks?: TaskDto[];
  onOpen?: (id: string) => void;
  onStartTask?: (taskId: string) => Promise<BoardStartResult>;
  onRetry?: () => void;
  onMode?: (mode: "board" | "list") => void;
} = {}) {
  return createElement(LanguageProvider, null, createElement(Board, {
    tasks: extra.tasks ?? [task()],
    projects: [] as ProjectDto[],
    projectId: "",
    status: "",
    onlyWaiting: false,
    inboxCount: 0,
    query: "",
    mode: "board",
    activeId: null,
    phase: "ready",
    error: null,
    onProject: () => {},
    onStatus: () => {},
    onOnlyWaiting: () => {},
    onOpenInbox: () => {},
    onMode: extra.onMode ?? (() => {}),
    onlyFinished: false,
    onOnlyFinished: () => {},
    onFinishedHistory: () => {},
    onOpen: extra.onOpen ?? (() => {}),
    onClearQuery: () => {},
    onClearFilters: () => {},
    onRetry: extra.onRetry ?? (() => {}),
    onStartTask: extra.onStartTask,
  }));
}

function card(id = "tsk_1") {
  const node = document.querySelector<HTMLButtonElement>(`.task-card[data-task-id="${id}"]`);
  if (!node) throw new Error(`missing card ${id}`);
  return node;
}

function column(status: string) {
  const node = document.querySelector<HTMLElement>(`.column[data-status="${status}"]`);
  if (!node) throw new Error(`missing column ${status}`);
  return node;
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

async function beginDrag(target: HTMLElement, over: Element | null) {
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => over);
  await act(async () => {
    pointer("pointerdown", target, { clientX: 10, clientY: 10 });
  });
  await act(async () => {
    pointer("pointermove", window, { clientX: 48, clientY: 12 });
  });
}

async function dragToInProgress() {
  await beginDrag(card(), column("in_progress"));
  await act(async () => {
    pointer("pointerup", window, { clientX: 48, clientY: 12 });
  });
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find((node) => node.textContent === label);
  if (!button) throw new Error(`missing button ${label}`);
  await act(async () => {
    button.click();
  });
}

function started(state: WorkflowState, status: TaskDto["status"] = "in_progress"): BoardStartResult {
  return { ok: true, task: task({ workflowState: state, status, updatedAt: "2026-02-01T00:00:00.000Z" }) };
}

describe("board drag click suppression", () => {
  it("keeps start-result actions clickable immediately after a drop without advancing timers", async () => {
    const opened: string[] = [];
    const retries: number[] = [];
    const cases: BoardStartResult[] = [
      started("blocked", "blocked"),
      { ok: false, status: 400, code: "no_template", message: { "zh-CN": "没有可用流程模板，请先选择模板。", en: "No workflow template is configured. Choose a template first." } },
      { ok: false, status: 409, code: "workflow_busy", message: { "zh-CN": "流程已经启动。", en: "The workflow has already started." }, refreshFailed: true },
    ];
    let index = 0;
    mount(board({
      onOpen: (id) => opened.push(id),
      onRetry: () => retries.push(1),
      onStartTask: async () => cases[index++] ?? cases[0]!,
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await dragToInProgress();
    expect(document.querySelector(".board-start-note")?.textContent).toContain("打开详情");
    await clickButton("打开详情");

    await dragToInProgress();
    expect(document.querySelector(".board-start-note")?.textContent).toContain("打开详情选择模板");
    await clickButton("打开详情选择模板");

    await dragToInProgress();
    expect(document.querySelector(".board-start-note")?.textContent).toContain("重试");
    await clickButton("重试");

    expect(opened).toEqual(["tsk_1", "tsk_1"]);
    expect(retries).toEqual([1]);
  });

  it("leaves other page controls clickable immediately after a drop", async () => {
    const modes: string[] = [];
    mount(board({
      onStartTask: async () => started("running"),
      onMode: (mode) => modes.push(mode),
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await dragToInProgress();
    await clickButton("列表");

    expect(modes).toEqual(["list"]);
  });

  it("swallows the release click on the dragged card and opens it on the next deliberate click", async () => {
    const opened: string[] = [];
    mount(board({
      onOpen: (id) => opened.push(id),
      onStartTask: async () => started("running"),
    }));

    await beginDrag(card(), column("in_progress"));
    await act(async () => {
      pointer("pointerup", window, { clientX: 48, clientY: 12 });
      card().click();
    });
    expect(opened).toEqual([]);

    await act(async () => {
      pointer("pointerdown", card(), { clientX: 10, clientY: 10 });
      pointer("pointerup", card(), { clientX: 10, clientY: 10 });
      card().click();
    });
    expect(opened).toEqual(["tsk_1"]);
  });

  it("does not leave a stale suppression after a drop whose release produced no click", async () => {
    const opened: string[] = [];
    mount(board({
      onOpen: (id) => opened.push(id),
      onStartTask: async () => started("running"),
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await dragToInProgress();
    await act(async () => {
      pointer("pointerdown", card(), { clientX: 10, clientY: 10 });
      pointer("pointerup", card(), { clientX: 10, clientY: 10 });
      card().click();
    });

    expect(opened).toEqual(["tsk_1"]);
  });

  it("still swallows the Escape release click and opens on the next deliberate click", async () => {
    const opened: string[] = [];
    mount(board({
      onOpen: (id) => opened.push(id),
      onStartTask: async () => started("running"),
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await beginDrag(card(), column("in_progress"));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      pointer("pointerup", window, { clientX: 48, clientY: 12 });
      card().click();
    });
    expect(opened).toEqual([]);

    await act(async () => {
      pointer("pointerdown", card(), { clientX: 10, clientY: 10 });
      pointer("pointerup", card(), { clientX: 10, clientY: 10 });
      card().click();
    });
    expect(opened).toEqual(["tsk_1"]);
  });
});