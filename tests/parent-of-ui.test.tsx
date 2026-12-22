// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { linkLabel } from "../client/src/lib/labels.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { LinksPanel } from "../client/src/views/detail/links.js";
import type { ChildTaskProgressDto, TaskDto, TaskLinkDto, TaskParentRefDto } from "../shared/dto/task.js";

let view: Root | null = null;

afterEach(() => {
  act(() => { view?.unmount(); });
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(node: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => { view?.render(node); });
}

async function tick(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeTask(partial: Partial<TaskDto> & { id: string; title: string }): TaskDto {
  return {
    projectId: "prj_1",
    projectName: "Folio",
    description: "",
    status: "in_progress",
    priority: "none",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: null,
    currentRunId: null,
    workflowState: "running",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
    ...partial,
  };
}

function makeParentLink(id: string, sourceTaskId: string, targetTaskId: string, peerId: string, peerTitle: string): TaskLinkDto {
  return {
    id,
    sourceTaskId,
    targetTaskId,
    relation: "parent_of",
    unlockStageId: null,
    unlockStageName: null,
    createdBy: "human",
    createdAt: "2026-12-21T00:00:00.000Z",
    peer: {
      id: peerId,
      title: peerTitle,
      projectId: "prj_1",
      projectName: "Folio",
      status: "in_progress",
      workflowState: "running",
      currentStageName: null,
      taskTypeId: null,
      taskType: null,
    },
  };
}

describe("parent_of UI direction labels, form semantics, and hierarchy summaries", () => {
  it("renders directional labels in zh-CN and en", () => {
    expect(linkLabel("parent_of", true, "zh-CN")).toBe("子任务");
    expect(linkLabel("parent_of", false, "zh-CN")).toBe("父任务");
    expect(linkLabel("parent_of", true, "en")).toBe("Child task");
    expect(linkLabel("parent_of", false, "en")).toBe("Parent task");
  });

  it("distinguishes parent/child badges, inline select options, new-link directions, progress bar, and cycle error in LinksPanel", async () => {
    const taskId = "tsk_me";
    const childTask = makeTask({ id: "tsk_child", title: "子任务A" });
    const parentTask = makeTask({ id: "tsk_parent", title: "父任务A" });
    const candidate = makeTask({ id: "tsk_cand", title: "候选任务" });
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let failCycle = false;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body });
      if (url === "/api/tasks" && method === "GET") {
        return new Response(JSON.stringify({ tasks: [makeTask({ id: taskId, title: "我" }), candidate] }), { status: 200 });
      }
      if (url === `/api/tasks/${taskId}/links` && method === "POST") {
        if (failCycle) {
          return new Response(JSON.stringify({ error: { code: "link_cycle", message: "父子关联不能形成循环引用。" } }), { status: 400 });
        }
        return new Response(JSON.stringify({ link: makeParentLink("lnk_new", candidate.id, taskId, candidate.id, candidate.title) }), { status: 201 });
      }
      return new Response(JSON.stringify({ error: { code: "unexpected", message: url } }), { status: 500 });
    });

    const links: TaskLinkDto[] = [
      makeParentLink("lnk_out", taskId, childTask.id, childTask.id, childTask.title),
      makeParentLink("lnk_in", parentTask.id, taskId, parentTask.id, parentTask.title),
    ];
    const progress: ChildTaskProgressDto = {
      total: 4,
      done: 1,
      open: 2,
      closed: 1,
      byStatus: { backlog: 0, in_progress: 1, blocked: 1, awaiting_review: 0, done: 1, closed: 1 },
    };

    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mount(
      createElement(LanguageProvider, {
        children: createElement(LinksPanel, {
          taskId,
          links,
          stages: [],
          childProgress: progress,
          onOpen: vi.fn(),
          onChanged: vi.fn(async () => {}),
        }),
      }),
    );
    await tick();

    const rows = [...document.querySelectorAll(".file-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelector(".chip")?.textContent).toBe("子任务");
    expect(rows[1]!.querySelector(".chip")?.textContent).toBe("父任务");
    expect(rows[0]!.querySelector('select option[value="parent_of"]')?.textContent).toBe("子任务");
    expect(rows[1]!.querySelector('select option[value="parent_of"]')?.textContent).toBe("父任务");
    expect(document.body.textContent).not.toContain("父子");

    // Top progress summary + native <progress>
    const prog = document.querySelector(".links-progress progress") as HTMLProgressElement | null;
    expect(prog).not.toBeNull();
    expect(prog?.value).toBe(1);
    expect(prog?.max).toBe(4);
    expect(document.querySelector(".links-progress")?.textContent).toContain("1/4");

    // New-link form has two explicit parent_of directions and parent_of_incoming does NOT fetch stages
    const relSelect = document.querySelector('form select[name="relation"]') as HTMLSelectElement;
    expect(relSelect.querySelector('option[value="parent_of"]')?.textContent).toBe("子任务（本任务是父任务）");
    expect(relSelect.querySelector('option[value="parent_of_incoming"]')?.textContent).toBe("父任务（本任务是子任务）");

    const targetSelect = [...document.querySelectorAll("form select")].find((el) => el.querySelector('option[value="tsk_cand"]')) as HTMLSelectElement;
    act(() => {
      setSelectValue(targetSelect, candidate.id);
      setSelectValue(relSelect, "parent_of_incoming");
    });
    await tick();

    expect(calls.some((c) => c.url.includes("/stages"))).toBe(false);
    expect(document.querySelector('form select[name="unlockStageId"]')).toBeNull();

    // Submit succeeds with relation="parent_of", direction="incoming", unlockStageId=null
    const form = document.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await tick();
    const postCall = calls.find((c) => c.method === "POST");
    expect(postCall?.body).toEqual({
      targetTaskId: candidate.id,
      relation: "parent_of",
      direction: "incoming",
      unlockStageId: null,
    });

    // Cycle error displays inline
    failCycle = true;
    act(() => {
      setSelectValue(targetSelect, candidate.id);
      setSelectValue(relSelect, "parent_of_incoming");
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await tick();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("循环引用");
  });

  it("renders TaskDetail hierarchy meta only when parent or child relations exist, and wires click navigation", async () => {
    const parentRef: TaskParentRefDto = {
      id: "tsk_p",
      title: "主任务",
      projectId: "prj_1",
      projectName: "Folio",
      status: "in_progress",
      workflowState: "running",
      currentStageName: null,
    };
    const makePayload = (task: TaskDto, parents: TaskParentRefDto[], childProgress: ChildTaskProgressDto | null) => ({
      task,
      acceptanceAction: null,
      artifacts: [],
      activity: [],
      associations: [],
      dispatches: [],
      stages: [],
      runs: [],
      comments: [],
      attachments: [],
      links: [],
      currentWorkspace: null,
      costSummary: null,
      stageStopReason: null,
      parents,
      childProgress,
    });

    let activePayload = makePayload(makeTask({ id: "tsk_plain", title: "普通任务" }), [], null);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/tasks") return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
      return new Response(JSON.stringify(activePayload), { status: 200 });
    });

    const onOpenTask = vi.fn();
    // 1. Plain task -> zero .task-detail-hierarchy
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mount(
      createElement(LanguageProvider, {
        children: createElement(TaskDetail, {
          taskId: "tsk_plain",
          projects: [],
          connections: [],
          revision: 0,
          onChanged: vi.fn(),
          onClose: vi.fn(),
          onOpenTask,
        }),
      }),
    );
    await tick();
    expect(document.querySelector(".task-detail-hierarchy")).toBeNull();

    // 2. Task with parent + mixed children -> clickable parent + breakdown + switches to links tab
    act(() => { view?.unmount(); });
    activePayload = makePayload(
      makeTask({ id: "tsk_mid", title: "中间任务" }),
      [parentRef],
      {
        total: 5,
        done: 1,
        open: 3,
        closed: 1,
        byStatus: { backlog: 1, in_progress: 1, blocked: 0, awaiting_review: 1, done: 1, closed: 1 },
      },
    );
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    mount(
      createElement(LanguageProvider, {
        children: createElement(TaskDetail, {
          taskId: "tsk_mid",
          projects: [],
          connections: [],
          revision: 1,
          onChanged: vi.fn(),
          onClose: vi.fn(),
          onOpenTask,
        }),
      }),
    );
    await tick();
    const row = document.querySelector(".task-detail-hierarchy");
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("父任务：");
    expect(row?.textContent).toContain("子任务 1/5 · 1 进行中 · 1 待验收 · 1 待办 · 1 已关闭");

    const buttons = [...row!.querySelectorAll("button")];
    const parentBtn = buttons.find((b) => b.textContent === "主任务")!;
    act(() => { parentBtn.click(); });
    expect(onOpenTask).toHaveBeenCalledWith("tsk_p");

    const childBtn = buttons.find((b) => b.textContent?.includes("子任务 1/5"))!;
    act(() => { childBtn.click(); });
    await tick();
    const linksTab = [...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent?.startsWith("关联"))!;
    expect(linksTab.getAttribute("aria-selected")).toBe("true");

    // 3. English all-done parent task
    act(() => { view?.unmount(); });
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    activePayload = makePayload(
      makeTask({ id: "tsk_done_parent", title: "Done parent" }),
      [],
      {
        total: 2,
        done: 2,
        open: 0,
        closed: 0,
        byStatus: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 2, closed: 0 },
      },
    );
    mount(
      createElement(LanguageProvider, {
        children: createElement(TaskDetail, {
          taskId: "tsk_done_parent",
          projects: [],
          connections: [],
          revision: 2,
          onChanged: vi.fn(),
          onClose: vi.fn(),
          onOpenTask,
        }),
      }),
    );
    await tick();
    expect(document.querySelector(".task-detail-hierarchy")?.textContent).toContain("Subtasks 2/2 done");
  });
});
