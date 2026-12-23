// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../client/src/lib/language.js";
import { PropertiesPanel } from "../client/src/views/detail/properties.js";
import type { ProjectDto, TaskDto } from "../shared/dto/task.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";

let view: Root | null = null;

afterEach(() => {
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("bound task project change confirmation", () => {
  it("asks before saving a bound task's project change and does nothing when cancelled", async () => {
    const calls = mockFetch();
    mount(panel({ stages: [stage()] }));
    openEdit();
    chooseProject("prj_b");
    await submitForm();
    expect(calls).toHaveLength(0);
    const dialog = document.querySelector("[role='dialog']");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("不会更换已有阶段与执行环境");

    await act(async () => { dialogButton("取消").click(); });
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("sends keepBoundWorkflow only after the bound project-change dialog is confirmed", async () => {
    const calls = mockFetch();
    mount(panel({ stages: [stage()] }));
    openEdit();
    chooseProject("prj_b");
    await submitForm();
    expect(calls).toHaveLength(0);
    await act(async () => { dialogButton("确认更换").click(); });
    await waitFor(() => calls.length === 1);
    expect(calls[0]?.url).toBe("/api/tasks/tsk_1");
    expect(calls[0]?.init?.method).toBe("PATCH");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ projectId: "prj_b", keepBoundWorkflow: true });
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("saves a bound task without the dialog when the project does not change", async () => {
    const calls = mockFetch();
    mount(panel({ stages: [stage()] }));
    openEdit();
    await submitForm();
    await waitFor(() => calls.length === 1);
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.projectId).toBe("prj_a");
    expect(body).not.toHaveProperty("keepBoundWorkflow");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("moves an unbound task to another project without confirmation", async () => {
    const calls = mockFetch();
    mount(panel({ stages: [] }));
    openEdit();
    chooseProject("prj_b");
    await submitForm();
    await waitFor(() => calls.length === 1);
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.projectId).toBe("prj_b");
    expect(body).not.toHaveProperty("keepBoundWorkflow");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});

function panel({ stages }: { stages: TaskStageDto[] }): ReactElement {
  return createElement(LanguageProvider, null, createElement(PropertiesPanel, {
    task: task(),
    stages,
    projects: [project("prj_a", "项目甲"), project("prj_b", "项目乙")],
    connections: [],
    associations: [],
    dispatches: [],
    idempotencyKey: "idem",
    onChanged: () => {},
  }));
}

function mount(node: ReactElement) {
  view?.unmount();
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  act(() => { view?.render(node); });
}

function openEdit() {
  const edit = [...document.querySelectorAll("button")].find((button) => button.textContent === "编辑属性");
  expect(edit).toBeTruthy();
  act(() => { edit?.click(); });
}

function chooseProject(projectId: string) {
  const select = document.querySelector<HTMLSelectElement>('select[name="projectId"]');
  expect(select).not.toBeNull();
  act(() => {
    select!.value = projectId;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select?.value).toBe(projectId);
}

async function submitForm() {
  const form = document.querySelector("form");
  expect(form).not.toBeNull();
  await act(async () => {
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("[role='dialog'] button")].find((button) => button.textContent === label);
  if (!found) throw new Error(`missing dialog button ${label}`);
  return found;
}

function mockFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ task: {} }), { status: 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 50 && !predicate(); attempt += 1) {
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
    });
  }
  expect(predicate()).toBe(true);
}

function task(): TaskDto {
  return {
    id: "tsk_1",
    title: "绑定任务",
    description: "",
    acceptanceCriteria: "",
    nextAction: "",
    status: "in_progress",
    workflowState: "waiting_human",
    priority: "none",
    projectId: "prj_a",
    projectName: "项目甲",
    taskTypeId: null,
    taskType: null,
    ownerType: "human",
    ownerName: "负责人",
    ownerAgentKey: null,
    reviewerName: "验收人",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    templateId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    reuseStageAgent: false,
    currentStageId: "stg_1",
    currentRunId: null,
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

function project(id: string, name: string): ProjectDto {
  return {
    id,
    name,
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
    version: 0,
    worktreeBase: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  };
}

function stage(): TaskStageDto {
  return {
    id: "stg_1",
    taskId: "tsk_1",
    sourceStageId: null,
    position: 0,
    name: "人审",
    kind: "human_only",
    promptTemplate: "看",
    connectionId: null,
    cwd: null,
    provider: null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: false,
    delaySeconds: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    maxConcurrency: null,
    concurrencyKey: null,
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}