// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { EXECUTION_ERROR_HELP, PASEO_UNREACHABLE_BANNER } from "../client/src/lib/labels.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Overview } from "../client/src/views/overview.js";
import type { AcceptanceAction, InboxItemDto, StageRunDto, TaskDto, TaskStageDto } from "../shared/types.js";

let view: Root | null = null;
const request = api.request.bind(api);

afterEach(() => {
  api.request = request;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

describe("paseo recovery ui", () => {
  it("keeps the four workflow controls visible but disabled while communication is interrupted", async () => {
    const body = payload();
    body.task.status = "blocked";
    body.task.workflowState = "blocked";
    body.runs[0]!.status = "running";
    body.runs[0]!.paseoUnreachableAt = "2026-11-30T06:00:00.000Z";
    body.runs[0]!.paseoUnreachableReason = "transport closed (code 1006)";
    const writes: string[] = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push(path);
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.body.textContent).toContain(PASEO_UNREACHABLE_BANNER);
    expect(document.body.textContent).toContain("通信中断");
    for (const label of ["通过并推进", "验收完成", "打回重做", "重试当前阶段"]) {
      const control = button(label);
      expect(control.disabled).toBe(true);
    }
    await act(async () => { button("重试当前阶段").click(); });
    expect(writes).toEqual([]);
  });

  it("shows the redacted execution error and keeps pass, reject and retry available", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.runs[0]!.error = "disk full（/tmp/folio）";
    body.stages.push({ ...body.stages[0]!, id: "stg_next", position: 1, status: "pending" });
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.body.textContent).toContain("disk full（/tmp/folio）");
    expect(document.body.textContent).toContain(EXECUTION_ERROR_HELP);
    expect(document.body.textContent).toContain("待人工处理");
    for (const label of ["通过并推进", "打回重做", "重试当前阶段"]) {
      expect(button(label).disabled).toBe(false);
    }
    await act(async () => { button("重试当前阶段").click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/retry", body: {} }]);
  });

  it("keeps final acceptance available after an execution error", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.runs[0]!.error = "disk full";
    body.acceptanceAction = { kind: "approve_final_stage", stageId: "stg_1", expectedRunId: "run_1" };
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(button("验收完成").disabled).toBe(false);
    await act(async () => { button("验收完成").click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { summary: "", expectedRunId: "run_1" } }]);
  });

  it("labels inbox rows for an interrupted Paseo connection and an execution error", async () => {
    const inbox: InboxItemDto[] = [
      {
        taskId: "tsk_1",
        title: "通信中断",
        projectName: "Folio",
        status: "blocked",
        reason: "paseo_unreachable",
        detail: "与 Paseo 通信中断，运行保持，恢复后自动查证。",
        updatedAt: "2026-11-30T06:00:00.000Z",
        stageKind: "agent",
        stageName: "开发",
        workflowState: "blocked",
      },
      {
        taskId: "tsk_2",
        title: "执行报错",
        projectName: "Folio",
        status: "in_progress",
        reason: "execution_error",
        detail: "执行报错：disk full。",
        updatedAt: "2026-11-30T06:00:00.000Z",
        stageKind: "agent",
        stageName: "开发",
        workflowState: "awaiting_delivery",
      },
    ];
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      view?.render(createElement(Overview, {
        projects: [],
        templates: [],
        inbox,
        connections: [],
        onOpenTask: () => undefined,
        onOpenProject: () => undefined,
        onOpenStatus: () => undefined,
        onOpenAgents: () => undefined,
        onChanged: () => undefined,
      }));
    });
    expect(document.body.textContent).toContain("通信中断");
    expect(document.body.textContent).toContain("待人工处理");
    expect(document.body.textContent).toContain("下一步 · 等待自动查证，恢复后再操作");
    expect(document.body.textContent).toContain("下一步 · 在 Paseo 继续，或在任务中通过、打回、重试");
  });
});

function props() {
  return {
    taskId: "tsk_1",
    projects: [],
    identities: [],
    connections: [],
    humanName: "负责人",
    revision: 0,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function payload(): { task: TaskDto; acceptanceAction: AcceptanceAction | null; artifacts: []; activity: []; associations: []; dispatches: []; stages: TaskStageDto[]; runs: StageRunDto[]; comments: []; attachments: []; links: []; currentWorkspace: null } {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "断联恢复",
    description: "",
    status: "in_progress",
    ownerType: "human",
    ownerName: "负责人",
    ownerAgentKey: null,
    reviewerName: "",
    nextAction: "",
    acceptanceCriteria: "",
    createdAt,
    updatedAt: createdAt,
    templateId: "tpl_1",
    currentStageId: "stg_1",
    currentRunId: "run_1",
    workflowState: "running",
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    archiveAgentOnStageDeliver: false,
    archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3,
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1",
    taskId: task.id,
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "",
    connectionId: "con_1",
    cwd: "/work/app",
    provider: "omp/viate/grok-4.7",
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    status: "active",
    createdAt,
    updatedAt: createdAt,
  };
  const run: StageRunDto = {
    id: "run_1",
    taskId: task.id,
    taskStageId: stage.id,
    attempt: 1,
    kind: "agent",
    status: "running",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "开发",
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: null,
    deliveredBy: null,
    lastMessage: null,
    error: null,
    startedAt: createdAt,
    finishedAt: null,
    updatedAt: createdAt,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: null,
  };
  return {
    task,
    acceptanceAction: null,
    artifacts: [],
    activity: [],
    associations: [],
    dispatches: [],
    stages: [stage],
    runs: [run],
    comments: [],
    attachments: [],
    links: [],
    currentWorkspace: null,
  };
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found as HTMLButtonElement;
}