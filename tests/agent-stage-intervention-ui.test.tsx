// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { TaskDto } from "../shared/dto/task.js";
import type { DetailPayload } from "../client/src/views/detail/types.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

let view: Root | null = null;
const request = api.request.bind(api);

beforeEach(() => {
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
});

afterEach(() => {
  api.request = request;
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

async function click(find: () => HTMLButtonElement | undefined) {
  const target = find();
  expect(target, "missing button").toBeTruthy();
  await act(async () => target!.click());
}

function props(taskId = "tsk_1", revision = 0) {
  return {
    taskId,
    projects: [],
    connections: [],
    humanName: "负责人",
    revision,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

async function mount(body: DetailPayload | { current: DetailPayload }, revision = 0, taskId = "tsk_1") {
  const current = "current" in body ? body.current : body;
  api.request = (async () => current) as typeof api.request;
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props(taskId, revision) })],
    }));
  });
  return view;
}

function basePayload(id = "tsk_1", title = "Agent 阶段干预"): DetailPayload {
  const createdAt = "2026-12-17T00:00:00.000Z";
  const task: TaskDto = {
    id, projectId: "prj_1", projectName: "Folio", title, description: "",
    status: "in_progress", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "负责人", ownerAgentKey: null,
    reviewerName: "", nextAction: "", acceptanceCriteria: "", createdAt, updatedAt: createdAt, templateId: "tpl_1",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: "stg_1", currentRunId: "run_1", workflowState: "awaiting_delivery",
    completedAt: null, closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null,
    worktreeEnabled: null, worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1", taskId: task.id, sourceStageId: null, position: 0, name: "开发", kind: "agent", promptTemplate: "",
    connectionId: "con_1", cwd: "/work/app", provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: null, waitUntil: null,
    waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null, allowAgentEditTask: false,
    allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, hostWeight: null, resourceClaims: [],
    timeoutSeconds: null, timeoutEscalation: null, status: "active", createdAt, updatedAt: createdAt,
  };
  const run: StageRunDto = {
    id: "run_1", taskId: task.id, taskStageId: stage.id, attempt: 1, kind: "agent", status: "awaiting_delivery",
    connectionId: "con_1", paseoAgentId: "agt_1", paseoAgentTitle: "开发", provider: "omp/viate/grok-4.7",
    candidateIndex: 0, fallbackHistory: [], cwd: "/work/app", wakeAt: null, deliverySummary: null, deliveredBy: null,
    lastMessage: null, error: null, startedAt: createdAt, finishedAt: null, updatedAt: createdAt,
    spawnNonce: null, unreconciled: false, autoRejectParked: false, paseoUnreachableAt: null, paseoUnreachableReason: null,
    paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null, timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
  const nextStage: TaskStageDto = { ...stage, id: "stg_2", position: 1, name: "人工验收", kind: "human_only", status: "pending", autoAdvance: false };
  return {
    task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [],
    stages: [stage, nextStage], runs: [run], comments: [], attachments: [], links: [], currentWorkspace: null,
    costSummary: null, stageStopReason: null,
  };
}

describe("agent stage workflow intervention", () => {
  it("keeps approve, notes, and close behind workflow actions in non-final agent stages", async () => {
    const body = basePayload();
    await mount(body);
    expect(button("通过并推进")).toBeUndefined();
    expect(button("关闭任务")).toBeUndefined();
    expect(document.querySelector(".workflow-controls textarea")).toBeNull();
    const actions = [...document.querySelectorAll<HTMLButtonElement>(".workflow-controls button")].map((node) => node.textContent?.trim());
    expect(actions).toEqual(["打回重做", "流程干预"]);
    const fetch = api.request;
    let calls = 0;
    api.request = (async () => { calls += 1; return body; }) as typeof api.request;
    try {
      await click(() => button("流程干预"));
      expect(button("通过并推进")).toBeTruthy();
      expect(button("关闭任务")).toBeTruthy();
      expect(button("确认通过并推进")).toBeUndefined();
      expect(calls).toBe(0);
    } finally {
      api.request = fetch;
    }
    await click(() => button("通过并推进"));
    expect(document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")?.value).toBe("");
    expect(button("取消")).toBeTruthy();
    expect(button("确认通过并推进")).toBeTruthy();
  });

  it.each([
    { name: "running", workflowState: "running", status: "in_progress", runStatus: "running", autoRejectParked: false, reject: true },
    { name: "awaiting delivery", workflowState: "awaiting_delivery", status: "in_progress", runStatus: "awaiting_delivery", autoRejectParked: false, reject: true },
    { name: "failed", workflowState: "failed", status: "blocked", runStatus: "error", autoRejectParked: false, reject: true },
    { name: "parked", workflowState: "waiting_human", status: "awaiting_review", runStatus: "waiting_human", autoRejectParked: true, reject: true },
  ] as const)("hides approve and close for non-final agent state: $name", async ({ workflowState, status, runStatus, autoRejectParked, reject }) => {
    const body = basePayload();
    body.task.workflowState = workflowState;
    body.task.status = status;
    body.runs[0]!.status = runStatus;
    body.runs[0]!.autoRejectParked = autoRejectParked;
    if (workflowState === "failed") body.runs[0]!.error = "disk full";
    await mount(body);
    expect(button("通过并推进")).toBeUndefined();
    expect(button("关闭任务")).toBeUndefined();
    expect(document.querySelector(".workflow-controls textarea")).toBeNull();
    const main = [...document.querySelectorAll<HTMLButtonElement>(".workflow-controls button")].map((node) => node.textContent?.trim());
    expect(main).toEqual(reject ? ["打回重做", "流程干预"] : ["流程干预"]);
    await click(() => button("流程干预"));
    expect(button("关闭任务")).toBeTruthy();
    if (workflowState === "failed") expect(button("通过并推进")).toBeUndefined();
    else expect(button("通过并推进")).toBeTruthy();
  });

  it("keeps close in workflow actions for agent states without a primary action", async () => {
    const body = basePayload();
    body.task.workflowState = "waiting_slot";
    body.runs[0]!.status = "starting";
    body.runs[0]!.paseoAgentId = null;
    await mount(body);
    expect([...document.querySelectorAll<HTMLButtonElement>(".workflow-controls button")].map((node) => node.textContent?.trim())).toEqual(["流程干预"]);
    await click(() => button("流程干预"));
    expect(button("关闭任务")).toBeTruthy();
    expect(button("通过并推进")).toBeUndefined();
  });

  it("keeps explicit manual-gate completion exposed while close stays in workflow actions", async () => {
    const body = basePayload();
    body.stages = [{ ...body.stages[0]!, autoAdvance: false, status: "delivered" }];
    body.task.workflowState = "waiting_human";
    body.task.status = "awaiting_review";
    body.runs[0]!.status = "waiting_human";
    body.acceptanceAction = { kind: "approve_final_stage", stageId: "stg_1", expectedRunId: "run_1" };
    await mount(body);
    expect(button("验收完成")?.disabled).toBe(false);
    expect(button("通过并推进")).toBeUndefined();
    expect(button("打回重做")).toBeTruthy();
    expect(button("关闭任务")).toBeUndefined();
    expect(document.querySelector(".workflow-controls textarea")).not.toBeNull();
    await click(() => button("流程干预"));
    expect(button("关闭任务")).toBeTruthy();
    expect(button("通过并推进")).toBeUndefined();
  });

  it("keeps manual-gate advance exposed while close stays in workflow actions", async () => {
    const body = basePayload();
    body.stages[0]!.autoAdvance = false;
    body.stages[0]!.status = "delivered";
    body.task.workflowState = "waiting_human";
    body.runs[0]!.status = "waiting_human";
    await mount(body);
    expect(button("进入下一阶段")?.disabled).toBe(false);
    expect(button("通过并推进")).toBeUndefined();
    expect(button("打回重做")).toBeTruthy();
    expect(button("关闭任务")).toBeUndefined();
    expect(document.querySelector(".workflow-controls textarea")).not.toBeNull();
    await click(() => button("流程干预"));
    expect(button("关闭任务")).toBeTruthy();
    expect(button("通过并推进")).toBeUndefined();
  });

  it("confirms manual approve with an optional note once and cancels back to the trigger", async () => {
    const body = basePayload();
    const writes: Array<{ path: string; body: unknown }> = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    await click(() => button("流程干预"));
    await click(() => button("通过并推进"));
    await click(() => button("取消"));
    expect(writes).toEqual([]);
    expect(document.activeElement).toBe(button("通过并推进"));

    await click(() => button("通过并推进"));
    const field = document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "人工交付说明");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(() => button("确认通过并推进"));
    expect(writes).toEqual([{
      path: "/api/tasks/tsk_1/stages/stg_1/approve",
      body: { summary: "人工交付说明", expectedRunId: "run_1" },
    }]);
  });

  it("reloads the detail after a 409 conflict without losing the conflict notice", async () => {
    const body = basePayload();
    const refreshed = basePayload();
    refreshed.task.currentRunId = "run_2";
    refreshed.runs[0] = { ...refreshed.runs[0]!, id: "run_2", attempt: 2 };
    let loads = 0;
    api.request = (async (_path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        throw new ApiError(409, "stale_run", { "zh-CN": "运行已更换", en: "Run changed" });
      }
      loads += 1;
      return loads === 1 ? body : refreshed;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    await click(() => button("流程干预"));
    await click(() => button("通过并推进"));
    await click(() => button("确认通过并推进"));
    await vi.waitFor(() => expect(document.querySelector(".decision-panel [role=alert]")?.textContent).toContain("运行已更换"));
    expect(document.querySelector(".decision-panel [role=alert]")?.textContent).toContain("已重新读取当前状态");
    expect(loads).toBe(2);
    expect(button("确认通过并推进")).toBeUndefined();
    expect(button("流程干预")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("disables approve and send-back during an outage while keeping workflow actions and close available", async () => {
    const body = basePayload();
    body.task.status = "blocked";
    body.runs[0]!.status = "running";
    body.runs[0]!.paseoUnreachableAt = "2026-12-17T00:00:00.000Z";
    body.runs[0]!.paseoUnreachableReason = "transport closed (code 1006)";
    const writes: string[] = [];
    api.request = (async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") writes.push(path);
      return body;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(button("流程干预")?.disabled).toBe(false);
    expect(button("打回重做")).toBeUndefined();
    expect(button("关闭任务")).toBeUndefined();
    await click(() => button("流程干预"));
    expect(button("通过并推进")?.disabled).toBe(true);
    expect(button("打回重做")?.disabled).toBe(true);
    expect(document.querySelectorAll(".unavailable-actions button")).toHaveLength(2);
    await click(() => button("通过并推进"));
    expect(writes).toEqual([]);
    await click(() => button("关闭任务"));
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("关闭任务");
    await click(() => button("取消"));
    await vi.waitFor(() => expect(document.activeElement).toBe(button("关闭任务")));
    expect(button("流程干预")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("blocks manual approve while a setup proposal is pending confirmation", async () => {
    const body = basePayload();
    body.setupProposal = {
      id: "sp_1", taskId: "tsk_1", revision: 1, status: "pending_confirmation", summary: "创建工作区",
      templates: [], projects: [], submittedByName: "Agent", appliedByName: null, appliedAt: null,
      createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
    };
    await mount(body);
    expect(button("通过并推进")).toBeUndefined();
    await click(() => button("流程干预"));
    expect(button("通过并推进")).toBeUndefined();
    expect(button("关闭任务")).toBeTruthy();
  });

  it("collapses workflow actions and clears the draft when the stage state changes", async () => {
    const body = basePayload();
    const current = { current: body };
    await mount(current);
    await click(() => button("流程干预"));
    await click(() => button("通过并推进"));
    const field = document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "旧草稿");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

    body.task.workflowState = "running";
    body.runs[0]!.status = "running";
    await act(async () => {
      view?.render(createElement(LanguageProvider, {
        children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props("tsk_1", 1) })],
      }));
    });
    expect(button("流程干预")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".workflow-intervention")).toBeNull();
    await click(() => button("流程干预"));
    expect(button("确认通过并推进")).toBeUndefined();
    await click(() => button("通过并推进"));
    expect(document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")?.value).toBe("");
  });

  it("collapses workflow actions and clears the draft when switching tasks", async () => {
    const first = basePayload("tsk_1", "任务甲");
    const second = basePayload("tsk_2", "任务乙");
    let current = first;
    api.request = (async (path: string) => path.endsWith("tsk_2") ? second : current) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props("tsk_1"))); });
    await click(() => button("流程干预"));
    await click(() => button("通过并推进"));
    const field = document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "甲任务草稿");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    current = second;
    await act(async () => { view?.render(createElement(TaskDetail, props("tsk_2", 1))); });
    await vi.waitFor(() => expect(document.querySelector(".detail h2")?.textContent).toBe("任务乙"));
    expect(button("流程干预")?.getAttribute("aria-expanded")).toBe("false");
    await click(() => button("流程干预"));
    expect(button("确认通过并推进")).toBeUndefined();
    await click(() => button("通过并推进"));
    expect(document.querySelector<HTMLTextAreaElement>(".workflow-intervention textarea")?.value).toBe("");
  });

  it("guides unreconciled runs and missing MCP delivery to workflow actions in both languages", async () => {
    const unreconciled = basePayload();
    unreconciled.task.workflowState = "running";
    unreconciled.runs[0]!.status = "starting";
    unreconciled.runs[0]!.unreconciled = true;
    unreconciled.runs[0]!.spawnNonce = "nonce_1";
    unreconciled.runs[0]!.paseoAgentId = null;
    await mount(unreconciled);
    const next = () => document.querySelector(".decision-next")?.textContent ?? "";
    expect(next()).toContain("「流程干预」");
    expect(next()).toContain("通过并推进");
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "en";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(next()).toContain("Workflow actions");
    expect(next()).toContain("Approve & advance");

    await act(async () => view?.unmount());
    view = null;
    document.body.replaceChildren();
    const missingMcp = basePayload();
    missingMcp.task.workflowState = "awaiting_delivery";
    missingMcp.task.status = "in_progress";
    missingMcp.runs[0]!.status = "awaiting_delivery";
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    api.request = (async () => missingMcp) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => {
      view?.render(createElement(LanguageProvider, {
        children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props(), connections: [{ id: "con_1", injectFolioMcp: false }] as never })],
      })); });
    const panel = () => document.querySelector(".decision-panel")?.textContent ?? "";
    expect(panel()).toContain("打开「流程干预」点击「通过并推进」");
    expect(panel()).toContain("打回重做");
    expect(panel()).not.toContain("可在此点击「通过并推进」");
  });
});