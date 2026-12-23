// @vitest-environment happy-dom
import { act, createElement, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Board } from "../client/src/views/board.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { TaskPriority } from "../shared/vocab.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
});

describe("task priority ui", () => {
  it("marks ranked tasks, stays quiet for none, and sorts unfinished work without touching the finished column", () => {
    const tasks = [
      task("low", "low", "backlog", "2026-04-03T00:00:00.000Z"),
      task("urgent", "urgent", "backlog", "2026-04-01T00:00:00.000Z"),
      task("plain", "none", "backlog", "2026-04-04T00:00:00.000Z"),
      task("done-late", "none", "done", "2026-01-01T00:00:00.000Z", "2026-06-02T00:00:00.000Z"),
      task("done-early", "urgent", "done", "2026-05-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"),
    ];
    mount(createElement(Board, boardProps(tasks)));
    expect(document.querySelector('[data-task-id="plain"] [data-priority]')).toBeNull();
    expect(document.querySelector('[data-task-id="urgent"] [data-priority="urgent"]')?.textContent).toBe("紧急");
    expect([...document.querySelectorAll('.column[data-status="backlog"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["low", "urgent", "plain"]);
    expect([...document.querySelectorAll('.column[data-status="finished"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["done-late", "done-early"]);

    act(() => { sortBy("priority"); });
    expect([...document.querySelectorAll('.column[data-status="backlog"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["urgent", "low", "plain"]);
    expect([...document.querySelectorAll('.column[data-status="finished"] .task-card')].map((card) => card.getAttribute("data-task-id")))
      .toEqual(["done-late", "done-early"]);

    mount(createElement(SortedList, { tasks }));
    act(() => { sortBy("priority"); });
    act(() => { button("列表").click(); });
    const rows = [...document.querySelectorAll(".task-list tbody tr")].map((row) => row.getAttribute("data-task-id"));
    expect(rows).toEqual(["done-early", "urgent", "low", "plain", "done-late"]);
    expect(document.querySelector('[data-task-id="plain"] .priority-quiet')?.getAttribute("aria-label")).toBe("无");
    expect(document.querySelector('[data-task-id="plain"] .priority-quiet')?.textContent).toBe("—");
  });

  it("uses English labels and removes a priority chip", () => {
    localStorage.setItem("folio.interface-language", "en");
    let cleared = "";
    mount(createElement(LanguageProvider, null, createElement(Board, boardProps(
      [task("urgent", "urgent", "backlog", "2026-04-01T00:00:00.000Z")],
      { priority: "urgent", onPriority: (value) => { cleared = value; } },
    ))));
    expect(document.querySelector('[data-priority="urgent"]')?.textContent).toBe("Urgent");
    expect(document.querySelector<HTMLSelectElement>('[aria-label="Priority"]')?.value).toBe("urgent");
    const chip = [...document.querySelectorAll(".chip-remove")].find((item) => item.textContent?.includes("Urgent"));
    expect(chip).toBeTruthy();
    act(() => { (chip as HTMLButtonElement).click(); });
    expect(cleared).toBe("");
    expect(document.querySelector<HTMLSelectElement>("select.task-sort")?.value).toBe("updated");
  });

  it("shows No priority in the property list and offers every rank while editing", () => {
    localStorage.setItem("folio.interface-language", "en");
    const item = task("quiet", "none", "backlog", "2026-04-01T00:00:00.000Z");
    mount(createElement(LanguageProvider, null, createElement(PropertiesPanel, {
      task: item,
      stages: [],
      projects: [project()],
      connections: [],
      associations: [],
      dispatches: [],
      idempotencyKey: "idem",
      onChanged: () => {},
    })));
    expect(document.querySelector(".read-values")?.textContent).toContain("Priority");
    expect(document.querySelector(".read-values")?.textContent).toContain("No priority");
    act(() => { button("Edit properties").click(); });
    const select = document.querySelector<HTMLSelectElement>('select[name="priority"]');
    expect(select?.value).toBe("none");
    expect([...(select?.options ?? [])].map((option) => option.value)).toEqual(["urgent", "high", "medium", "low", "none"]);
    expect([...(select?.options ?? [])].map((option) => option.textContent)).toEqual(["Urgent", "High", "Medium", "Low", "No priority"]);
  });
});

function mount(node: ReactElement) {
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => { view?.render(node); });
}

function SortedList({ tasks }: { tasks: TaskDto[] }) {
  const [mode, setMode] = useState<"board" | "list">("board");
  return createElement(Board, { ...boardProps(tasks), mode, onMode: setMode });
}

function sortBy(value: "updated" | "priority") {
  const select = document.querySelector<HTMLSelectElement>("select.task-sort");
  if (!select) throw new Error("missing sort select");
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found as HTMLButtonElement;
}

function boardProps(tasks: TaskDto[], extra: { priority?: string; onPriority?: (priority: string) => void } = {}) {
  return {
    tasks,
    projects: [project()],
    projectId: "",
    status: "",
    onlyWaiting: false,
    onlyFinished: false,
    inboxCount: 0,
    query: "",
    mode: "board" as const,
    activeId: null,
    phase: "ready" as const,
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
  };
}

function task(id: string, priority: TaskPriority, status: TaskDto["status"], updatedAt: string, completedAt: string | null = null): TaskDto {
  return {
    id, priority, status, updatedAt, completedAt,
    projectId: "prj_1",
    projectName: "北窗",
    title: id,
    description: "",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "阿婵",
    ownerAgentKey: null,
    reviewerName: "阿婵",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-01-01T00:00:00.000Z",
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
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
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
    worktreeEnabled: true,
    worktreeBase: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}
