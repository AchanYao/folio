// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AcceptanceAction, TaskDto } from "@shared/dto/task";
import type { CurrentWorkspaceDto } from "@shared/dto/connection";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { api } from "../client/src/lib/api.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";

let view: Root | null = null;

beforeEach(() => {
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
});

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  api.csrf = null;
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
});

type Detail = {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  artifacts: never[];
  activity: never[];
  associations: never[];
  dispatches: never[];
  stages: TaskStageDto[];
  runs: StageRunDto[];
  comments: never[];
  attachments: never[];
  links: never[];
  currentWorkspace: CurrentWorkspaceDto | null;
  costSummary: null;
};

function payload(snoozed = false): Detail {
  const createdAt = "2026-12-03T08:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "长时任务",
    description: "",
    status: "in_progress",
    priority: "none",
    completedAt: null,
    taskTypeId: null,
    taskType: null,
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
    closedAt: null, closedBy: null, closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 0,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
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
    modelCandidates: [
      { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
      { provider: "omp/viate/gpt-5", modeId: null, thinkingOptionId: null },
    ],
    isolateWorkspace: false,
    autoAdvance: false,
    delaySeconds: null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    hostWeight: null,
    resourceClaims: [],
    timeoutSeconds: 7200,
    timeoutEscalation: "inbox_and_notify",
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
    paseoWorkspaceId: "ws_1",
    usage: {
      inputTokens: 1200,
      cachedInputTokens: 0,
      outputTokens: 300,
      totalCostUsd: 0,
      contextWindowUsedTokens: 1500,
      contextWindowMaxTokens: 200_000,
      observedAt: createdAt,
    },
    timeoutEscalatedAt: snoozed ? null : "2026-12-03T10:00:00.000Z",
    timeoutSnoozedUntil: snoozed ? "2026-12-03T12:00:00.000Z" : null,
    timeoutEscalationCount: 1,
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
    currentWorkspace: { url: "https://paseo.example/ws/1", workspaceId: "ws_1", connectionId: "con_1", connectionName: "本机", stageRunId: "run_1" },
    costSummary: null,
  };
}

async function renderWith(handler: (path: string, method: string, body: unknown) => Response) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  globalThis.fetch = window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });
    return handler(path, method, body);
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(TaskDetail, {
      taskId: "tsk_1", projects: [], connections: [], revision: 0,
      onChanged: () => undefined, onClose: () => undefined, onOpenTask: () => undefined,
    }));
  });
  return { host, calls };
}

async function until(check: () => void) {
  for (let i = 0; i < 80; i += 1) {
    try {
      check();
      return;
    } catch {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
  }
  check();
}

function button(root: ParentNode, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found;
}

function control(root: ParentNode, label: string) {
  const field = [...root.querySelectorAll(".field")].find((item) => item.querySelector(".field-label")?.textContent?.trim() === label);
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setValue(found: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = found instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : found instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}

it("warns on an escalated run and reuses the existing send-back flow with the current run id", async () => {
  let current = payload();
  const { host, calls } = await renderWith((path, method) => {
    if (path === "/api/tasks/tsk_1" && method === "GET") return Response.json(current);
    if (path.endsWith("/reject")) return Response.json({ task: current.task });
    if (path.endsWith("/timeout/snooze")) return Response.json({ task: current.task });
    return Response.json({});
  });
  await until(() => {
    expect(host.textContent).toContain("阶段运行超过设定阈值");
  });
  const warning = host.querySelector(".timeout-warning");
  expect(warning).not.toBeNull();
  expect(warning?.textContent).toContain("阈值为 2h 0m");
  expect(warning?.textContent).toContain("Folio 未自动取消、重跑或通过该阶段。");
  expect(warning?.textContent).toContain("超时提醒始于");
  expect(warning?.textContent).toContain("超时升级 1 次");
  expect(warning?.querySelector("a[href='https://paseo.example/ws/1']")).not.toBeNull();
  expect(warning?.textContent).toContain("未自动取消");

  await act(async () => {
    button(warning!, "打回 / 重派").click();
  });
  const form = host.querySelector<HTMLFormElement>(".reject-form");
  expect(form).not.toBeNull();
  expect(control(form!, "打回到").value).toBe("stg_1");
  const candidate = control(form!, "重派候选模型");
  expect(candidate.querySelectorAll("option")).toHaveLength(2);
  expect(candidate.value).toBe("");
  await act(async () => setValue(candidate, "1"));
  await act(async () => setValue(control(form!, "打回原因"), "候选模型仍无法推进"));
  await act(async () => button(form!, "确认打回").click());
  await until(() => {
    expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/reject"))).toBe(true);
  });
  const reject = calls.find((call) => call.method === "POST" && call.path.endsWith("/reject"));
  expect(reject?.body).toEqual({
    targetStageId: "stg_1",
    reason: "候选模型仍无法推进",
    expectedRunId: "run_1",
    expectedUnreconciled: false,
    candidateIndex: 1,
  });

  current = payload(true);
  await act(async () => {
    button(host.querySelector(".timeout-warning")!, "继续等待").click();
  });
  await until(() => {
    expect(host.textContent).not.toContain("阶段运行超过设定阈值");
  });
  const snooze = calls.find((call) => call.method === "POST" && call.path.endsWith("/timeout/snooze"));
  expect(snooze?.body).toEqual({ expectedRunId: "run_1" });
});

it("stays quiet while Paseo is unreachable", async () => {
  const current = payload();
  const run = current.runs[0]!;
  run.paseoUnreachableAt = "2026-12-03T10:05:00.000Z";
  const { host } = await renderWith((path, method) => method === "GET" && path === "/api/tasks/tsk_1" ? Response.json(current) : Response.json({}));
  await until(() => {
    expect(host.textContent).toContain("通信中断");
  });
  expect(host.querySelector(".timeout-warning")).toBeNull();
});
