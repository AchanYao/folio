// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail.js";
import type { AcceptanceAction, TaskDto } from "../shared/dto/task.js";
import type { ActivityDto } from "../shared/dto/collaboration.js";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { StageRunDto, TaskStageDto } from "../shared/dto/workflow.js";

let view: Root | null = null;
const request = api.request.bind(api);

beforeEach(() => {
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
});

afterEach(() => {
  api.request = request;
  api.language = "zh-CN";
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

type Stop = { kind: string; text: string | null; message: string | null; collected: boolean };

describe("stage stop reason panel", () => {
  it.each([
    ["turn_finished", "助手原文\n第二行", null, false, "回合结束", "Turn finished"],
    ["runtime_collected", null, null, true, "进程回收", "Process collected"],
    ["unrecorded", null, null, false, "未记录原因", "Reason not recorded"],
    ["permission", null, null, false, "等待权限", "Waiting for permission"],
    ["execution_error", "disk full", "同时的输出", true, "执行报错", "Execution error"],
  ] as const)("labels %s in both languages without inventing text", async (kind, text, message, collected, zh, en) => {
    const body = payload();
    body.task.workflowState = kind === "permission" ? "blocked" : "awaiting_delivery";
    body.runs[0]!.status = kind === "permission" ? "running" : "awaiting_delivery";
    if (kind === "execution_error") body.runs[0]!.error = text;
    body.stageStopReason = { kind, text, message, collected };
    await render(body);
    const block = () => document.querySelector<HTMLElement>(".stop-reason")!;
    const label = () => block().querySelector("[data-stop-label]")?.textContent;
    expect(block().dataset.kind).toBe(kind);
    expect(label()).toBe(zh);
    expect(block().textContent).not.toContain("最新助手消息");
    expect(block().textContent).not.toContain("未记录最新助手消息");
    if (kind === "execution_error") {
      expect(block().textContent).toContain("disk full");
      expect(block().textContent).not.toContain("同时的输出");
      expect(block().textContent).toContain("闲置回收");
      expect(block().querySelectorAll(".raw-diagnostic pre")).toHaveLength(1);
      expect(block().querySelector(".raw-diagnostic pre")?.textContent).toBe("disk full");
    }
    if (kind === "turn_finished" || kind === "runtime_collected") {
      expect(block().querySelector(".raw-diagnostic")).toBeNull();
      if (text) expect(block().textContent).not.toContain(text);
    }
    if (kind === "unrecorded") expect(block().textContent).toContain("未记录原因。");
    if (kind === "permission") expect(block().textContent).toContain("未记录具体权限说明");
    if (message) expect(block().textContent).not.toContain(message);
    if (kind !== "execution_error" && text) expect(block().textContent).not.toContain(text);
    await choose("en");
    expect(label()).toBe(en);
    expect(label()).not.toMatch(/\p{Script=Han}/u);
    if (text === null && message === null) expect(block().textContent).not.toMatch(/\p{Script=Han}/u);
    if (kind === "execution_error") {
      expect(block().textContent).toContain(text);
      expect(block().textContent).not.toContain(message);
    }
    expect([...document.querySelectorAll(".decision-panel button")].some((button) => button.textContent === "Send back")).toBe(true);
    expect(document.body.textContent).not.toMatch(/approve permission|代批权限|批准权限/i);
  });

  it("renders recorded permission text as text and keeps the Paseo hand-off", async () => {
    const body = payload();
    const html = `<img src="x" onerror="alert(1)">`;
    body.task.workflowState = "blocked";
    body.task.status = "blocked";
    body.runs[0]!.status = "running";
    body.stageStopReason = { kind: "permission", text: html, message: null, collected: false };
    await render(body);
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain("自动化流程不会代批");
    expect(panel.textContent).toContain("等待权限");
    expect(panel.querySelector(".stop-reason img")).toBeNull();
    expect(panel.querySelector(".stop-reason pre")?.textContent).toBe(html);
    expect([...panel.querySelectorAll("button")].map((button) => button.textContent)).toContain("打回重做");
  });

  it("keeps the missing-MCP hint beside the stop category", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.stageStopReason = { kind: "turn_finished", text: "已写完", message: null, collected: false };
    await render(body, false);
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain("未注入 Folio MCP");
    expect(panel.querySelector(".stop-reason")?.textContent).toContain("回合结束");
    expect(panel.querySelector(".stop-reason pre")).toBeNull();
    expect(panel.querySelector(".stop-reason")?.textContent).not.toContain("已写完");
    expect(panel.querySelector(".stop-reason")?.textContent).not.toContain("最新助手消息");
  });

  it("does not show a stop reason while a final agent is still running under a manual board block", async () => {
    const body = payload();
    body.stages[0]!.autoAdvance = true;
    body.task.status = "blocked";
    body.task.workflowState = "running";
    body.runs[0]!.status = "running";
    body.stageStopReason = null;
    await render(body);
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector(".stop-reason")).toBeNull();
    expect(panel.textContent).toContain("Agent 正在执行当前阶段");
    expect(panel.textContent).not.toContain("等待权限");
    expect(panel.textContent).not.toContain("如有权限请求");
  });

  it.each(["starting", "running", "waiting_timer", "completed", "closed"] as const)("hides the stop block for %s", async (state) => {
    const body = payload();
    body.task.workflowState = state === "starting" ? "running" : state;
    body.runs[0]!.status = state === "completed" || state === "closed" ? "delivered" : state === "starting" ? "starting" : state;
    if (state === "closed") body.task.status = "closed";
    if (state === "completed") body.task.status = "done";
    body.stageStopReason = null;
    await render(body);
    expect(document.querySelector(".stop-reason")).toBeNull();
  });

  it("treats a still-running turn with a pending permission as blocked, in both languages", async () => {
    const body = payload();
    body.task.workflowState = "running";
    body.task.status = "in_progress";
    body.runs[0]!.status = "running";
    body.stageStopReason = { kind: "permission", text: "需要读目录", message: null, collected: false };
    await render(body, false);
    const heading = () => document.querySelector(".decision-status h3")?.textContent;
    const panel = () => document.querySelector(".decision-panel")?.textContent ?? "";
    expect(heading()).toBe("受阻");
    expect(panel()).toContain("等待权限");
    expect(panel()).toContain("自动化流程不会代批");
    expect(panel()).toContain("未注入 Folio MCP");
    expect(panel()).not.toContain("正在执行");
    await choose("en");
    expect(heading()).toBe("Blocked");
    expect(panel()).toContain("Waiting for permission");
    expect(panel()).toContain("will not approve");
    expect(panel()).toContain("does not inject Folio MCP");
    expect(panel()).not.toContain("is working");
  });

  it("keeps the missing-MCP hint beside a non-final execution error and a legacy human wait", async () => {
    const body = payload();
    body.stages[0]!.autoAdvance = false;
    body.stages.push({ ...body.stages[0]!, id: "stg_2", position: 1, name: "验收", status: "pending" });
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.runs[0]!.error = "disk full";
    body.stageStopReason = { kind: "execution_error", text: "disk full", message: null, collected: false };
    await render(body, false);
    const panel = () => document.querySelector(".decision-panel")?.textContent ?? "";
    expect(panel()).toContain("执行报错");
    expect(panel()).toContain("disk full");
    expect(panel()).toContain("未注入 Folio MCP");
    expect(panel()).toContain("打回");
    expect([...document.querySelectorAll("button")].some((button) => button.textContent === "通过并推进")).toBe(false);
    const intervention = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "流程干预");
    await act(async () => { intervention?.click(); });
    expect([...document.querySelectorAll("button")].some((button) => button.textContent === "通过并推进")).toBe(true);
    await choose("en");
    expect(panel()).toContain("Execution error");
    expect(panel()).toContain("does not inject Folio MCP");
    expect(panel()).toContain("Send back");

    body.task.workflowState = "waiting_human";
    body.runs[0]!.status = "waiting_human";
    body.runs[0]!.error = null;
    body.stageStopReason = { kind: "turn_finished", text: null, message: null, collected: false };
    await render(body, false);
    await choose("zh-CN");
    const legacy = document.querySelector(".decision-panel")?.textContent ?? "";
    expect(legacy).toContain("未注入 Folio MCP");
    expect(document.querySelector(".stop-reason")?.textContent).toContain("回合结束");
    expect(document.querySelector(".stop-reason")?.textContent).not.toContain("未记录最新助手消息");
    expect(document.querySelector(".stop-reason pre")).toBeNull();
    expect(legacy).not.toContain("让 Agent 交付");
  });

  it("shows the redacted execution error once when the stored diagnostic is older than the secret list", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    body.runs[0]!.error = "disk full fixture-late-secret";
    body.stageStopReason = { kind: "execution_error", text: "disk full [REDACTED]", message: null, collected: false };
    await render(body);
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain("disk full [REDACTED]");
    expect(panel.textContent).not.toContain("fixture-late-secret");
    expect(panel.querySelectorAll(".raw-diagnostic pre")).toHaveLength(1);
  });

  it("keeps an independent terminal diagnostic when there is no stop reason", async () => {
    const body = payload();
    body.task.workflowState = "failed";
    body.task.status = "blocked";
    body.runs[0]!.status = "error";
    body.runs[0]!.error = "disk full";
    body.stageStopReason = null;
    await render(body);
    expect(document.querySelector(".stop-reason")).toBeNull();
    expect(document.querySelector(".decision-panel .raw-diagnostic pre")?.textContent).toBe("disk full");
  });
});

async function render(body: ReturnType<typeof payload>, inject = true): Promise<void> {
  api.request = (async () => body) as typeof api.request;
  view = createRoot(document.body.appendChild(document.createElement("div")));
  const connections = inject ? [] : [{ id: "con_1", injectFolioMcp: false } as ConnectionDto];
  await act(async () => {
    view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props(connections) })],
    }));
  });
}

async function choose(language: "zh-CN" | "en"): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>(".language-select")!;
  await act(async () => {
    select.value = language;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function props(connections: ConnectionDto[] = []) {
  return {
    taskId: "tsk_1",
    projects: [],
    connections,
    revision: 0,
    onChanged: () => undefined,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function payload(): {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  artifacts: [];
  activity: ActivityDto[];
  associations: [];
  dispatches: [];
  stages: TaskStageDto[];
  runs: StageRunDto[];
  comments: [];
  attachments: [];
  links: [];
  currentWorkspace: null;
  stageStopReason: Stop | null;
} {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "停下", description: "", status: "in_progress", priority: "none",
    completedAt: null, taskTypeId: null, taskType: null, ownerType: "human", ownerName: "负责人", ownerAgentKey: null, reviewerName: "", nextAction: "",
    acceptanceCriteria: "", createdAt, updatedAt: createdAt, templateId: "tpl_1", currentStageId: "stg_1", currentRunId: "run_1",
    workflowState: "awaiting_delivery", closedAt: null, closedBy: null, closeReason: null, externalRef: null, externalUrl: "",
    externalSourceId: null, archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3, rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1", taskId: task.id, sourceStageId: null, position: 0, name: "开发", kind: "agent", promptTemplate: "",
    connectionId: "con_1", cwd: "/work/app", provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: false, delaySeconds: null, timeoutSeconds: null,
    timeoutEscalation: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, status: "active", createdAt, updatedAt: createdAt,
    hostWeight: null, resourceClaims: [],
  };
  const run: StageRunDto = {
    id: "run_1", taskId: task.id, taskStageId: stage.id, attempt: 1, kind: "agent", status: "awaiting_delivery",
    connectionId: "con_1", paseoAgentId: "agt_1", paseoAgentTitle: "开发", provider: "omp/viate/grok-4.7", candidateIndex: 0,
    fallbackHistory: [], cwd: "/work/app", wakeAt: null, deliverySummary: null, deliveredBy: null, lastMessage: null, error: null,
    startedAt: createdAt, finishedAt: null, updatedAt: createdAt, spawnNonce: null, unreconciled: false, autoRejectParked: false,
    paseoUnreachableAt: null, paseoUnreachableReason: null, paseoWorkspaceId: null, usage: null, timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null, timeoutEscalationCount: 0,
  };
  return {
    task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [], stages: [stage], runs: [run],
    comments: [], attachments: [], links: [], currentWorkspace: null, stageStopReason: null,
  };
}
