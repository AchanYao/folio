// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as FinishedLane from "../client/src/lib/finished-lane.js";

const { compareFinishedDesc } = vi.hoisted(() => ({ compareFinishedDesc: vi.fn() }));

vi.mock("../client/src/lib/finished-lane.js", async (importOriginal) => {
  const actual = await importOriginal<typeof FinishedLane>();
  compareFinishedDesc.mockImplementation(actual.compareFinishedDesc);
  return { ...actual, compareFinishedDesc };
});

import { Board } from "../client/src/views/board.js";
import type { TaskDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  compareFinishedDesc.mockClear();
});

function task(partial: Partial<TaskDto> & Pick<TaskDto, "id" | "status">): TaskDto {
  return {
    projectId: "prj_1",
    projectName: "北窗",
    title: partial.id,
    description: "",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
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
    currentStageName: null,
    currentStagePosition: null,
    stageCount: 0,
    linkCount: 0,
    ...partial,
    priority: partial.priority ?? "none",
  };
}

const history = [
  task({ id: "done-old", status: "done", completedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z" }),
  task({ id: "closed-new", status: "closed", closedAt: "2026-06-01T00:00:00.000Z" }),
  task({ id: "done-2", status: "done", completedAt: "2026-02-01T00:00:00.000Z" }),
  task({ id: "done-3", status: "done", completedAt: "2026-03-01T00:00:00.000Z" }),
  task({ id: "done-4", status: "done", completedAt: "2026-04-01T00:00:00.000Z" }),
  task({ id: "done-5", status: "done", completedAt: "2026-05-01T00:00:00.000Z" }),
  task({ id: "backlog", status: "backlog" }),
];

function mount(mode: "board" | "list", tasks = history) {
  if (!view) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
  }
  act(() => {
    view?.render(createElement(Board, {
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
    }));
  });
}

describe("finished preview work", () => {
  it("does not sort finished tasks while the list is showing, including after a new result arrives", () => {
    mount("list");
    expect(document.querySelector(".board")).toBeNull();
    expect(document.querySelectorAll(".list tbody tr")).toHaveLength(history.length);
    expect(compareFinishedDesc).not.toHaveBeenCalled();

    compareFinishedDesc.mockClear();
    mount("list", [...history].reverse());
    expect(document.querySelector(".board")).toBeNull();
    expect(compareFinishedDesc).not.toHaveBeenCalled();

    compareFinishedDesc.mockClear();
    mount("board");
    expect(compareFinishedDesc).toHaveBeenCalled();
    expect(document.querySelector('.column[data-status="finished"] header span')?.textContent).toBe("6");
    expect([...document.querySelectorAll('.column[data-status="finished"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["closed-new", "done-5", "done-4", "done-3", "done-2"]);
    expect(document.querySelector(".done-history")?.textContent).toBe("查看全部（还有 1 条）");
  });

  it("sorts only when the board is rendered and still previews the five latest", () => {
    mount("board");
    expect(compareFinishedDesc).toHaveBeenCalled();
    expect(document.querySelector('.column[data-status="finished"] header span')?.textContent).toBe("6");
    expect([...document.querySelectorAll('.column[data-status="finished"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["closed-new", "done-5", "done-4", "done-3", "done-2"]);
    expect(document.querySelector(".done-history")?.textContent).toBe("查看全部（还有 1 条）");
  });
});
