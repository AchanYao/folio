// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import type { TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
});

it.each([
  ["zh-CN", "待验收", "等待人工验收或定时等待", "定时等待", "进行中"],
  ["en", "Awaiting acceptance", "Waiting for human acceptance or a timed wait", "Timed wait", "In progress"],
] as const)("places a timed wait in awaiting acceptance and keeps its chip in %s", (language, column, hint, chip, progress) => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  const waiting = task({
    id: "tsk_wait",
    title: "观察窗",
    status: "awaiting_review",
    workflowState: "waiting_timer",
    currentStageName: "试用观察",
    currentStagePosition: 4,
    stageCount: 6,
  });
  const running = task({
    id: "tsk_run",
    title: "正在做",
    status: "in_progress",
    workflowState: "running",
    currentStageName: "实现",
    currentStagePosition: 1,
    stageCount: 6,
  });
  mount(createElement(LanguageProvider, null, board([waiting, running])));

  const review = columnOf("awaiting_review");
  const active = columnOf("in_progress");
  expect(review.getAttribute("aria-label")).toBe(column);
  expect(review.querySelector(":scope > p")?.textContent).toBe(hint);
  expect(review.querySelector(".task-card")?.textContent).toContain("观察窗");
  expect(review.querySelector('.chip[data-kind="waiting_timer"]')?.textContent).toContain(chip);
  expect(active.querySelector(".task-card")?.textContent).toContain("正在做");
  expect(active.textContent).not.toContain("观察窗");
  expect(review.textContent).not.toContain("正在做");

  view?.unmount();
  document.body.replaceChildren();
  mount(createElement(LanguageProvider, null, board([waiting, running], "list")));
  const chips = [...document.querySelectorAll("tbody .chip")].map((node) => node.textContent);
  expect(chips).toEqual(expect.arrayContaining([column, progress]));
  expect(document.body.textContent).toContain(chip);
});

function columnOf(status: string) {
  const node = document.querySelector<HTMLElement>(`.column[data-status="${status}"]`);
  if (!node) throw new Error(`missing column ${status}`);
  return node;
}

function mount(node: ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => {
    view?.render(node);
  });
}

function board(tasks: TaskDto[], mode: "board" | "list" = "board") {
  return createElement(Board, {
    tasks,
    projects: [],
    projectId: "",
    status: "",
    onlyWaiting: false,
    onlyFinished: false,
    inboxCount: 0,
    query: "",
    mode,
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
  });
}

function task(partial: Partial<TaskDto>): TaskDto {
  return {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "北窗",
    title: "任务",
    description: "",
    status: "backlog",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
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
    priority: "none",
    ...partial,
  };
}
