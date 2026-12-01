// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { EXECUTION_ERROR_HELP, PASEO_UNREACHABLE_BANNER } from "../client/src/lib/labels.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Overview } from "../client/src/views/overview.js";
import type { AcceptanceAction, ActivityDto, InboxItemDto, StageRunDto, TaskDto, TaskStageDto } from "../shared/types.js";

let view: Root | null = null;
const request = api.request.bind(api);

afterEach(() => {
  api.request = request;
  api.language = "zh-CN";
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
});

describe("paseo recovery ui", () => {
  it("switches workflow chrome without replacing the stored idle collection activity", async () => {
    const body = payload();
    body.task.workflowState = "awaiting_delivery";
    body.runs[0]!.status = "awaiting_delivery";
    const raw = "远端代理进程已闲置回收，原会话保留。历史记录校验。";
    body.activity.push({
      id: "act_collection", taskId: body.task.id, actorType: "system", actorName: "Folio",
      kind: "paseo_runtime_collected", body: raw, createdAt: body.task.createdAt,
    });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    for (const [language, help] of [["en", "Continue in Paseo"], ["zh-CN", "可在 Paseo 继续对话"]]) {
      await act(async () => {
        select.value = language!;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(document.querySelector(".decision-panel")?.textContent).toContain(help);
      expect(document.querySelector(".activity article p")?.textContent).toBe(raw);
    }
  });

  it("keeps only the three remaining workflow controls disabled while communication is interrupted", async () => {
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
    for (const label of ["通过并推进", "验收完成", "打回重做"]) {
      const control = button(label);
      expect(control.disabled).toBe(true);
    }
    expect(document.querySelectorAll(".unavailable-actions button")).toHaveLength(3);
    expect(document.body.textContent).not.toMatch(/重试当前阶段|重建当前阶段/);
    await act(async () => { button("打回重做").click(); });
    expect(writes).toEqual([]);
  });

  it("shows the redacted execution error and keeps pass and reject available", async () => {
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
    for (const label of ["通过并推进", "打回重做"]) {
      expect(button(label).disabled).toBe(false);
    }
    expect(document.body.textContent).not.toMatch(/重试当前阶段|重建当前阶段/);
    await act(async () => { button("通过并推进").click(); });
    expect(writes).toEqual([{ path: "/api/tasks/tsk_1/stages/stg_1/approve", body: { summary: "", expectedRunId: "run_1" } }]);
  });

  it.each([
    ["archived", "was archived", "已归档"],
    ["missing", "no longer exists", "已不存在"],
    ["not_resumable", "no resumable session", "无可用持久化会话"],
    ["invalid_workspace", "Workspace was archived or is missing", "工作区已归档或不存在"],
  ] as const)("shows a bilingual reason, not an outage, for %s", async (reason, en, zh) => {
    const body = payload();
    body.task.workflowState = "failed";
    body.task.status = "blocked";
    Object.assign(body.runs[0]!, { status: "error", error: "raw diagnostic", paseoSessionFailure: reason });
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.textContent).toContain(en);
    expect(panel.textContent).toContain("Send back");
    expect(button("Send back").disabled).toBe(false);
    expect(document.querySelector(".unavailable-actions")).toBeNull();
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "zh-CN";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.textContent).toContain(zh);
    expect(panel.textContent).not.toContain("通信中断");
    expect(button("打回重做").disabled).toBe(false);
  });

  it.each(["structured", "legacy"])("localizes the %s Workspace restore instruction only in the current action", async (format) => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const body = payload();
    body.task.workflowState = "failed";
    body.task.archiveWorkspaceOnWorkflowComplete = true;
    const rawError = "Workspace was not found\nPaseo: ワークスペースが見つかりません";
    const oldHelp = "如该 Workspace 已在 Paseo 归档，请先在 Paseo 恢复后再重试本阶段。";
    const storedError = format === "legacy" ? `${rawError}\n${oldHelp}` : rawError;
    Object.assign(body.runs[0]!, { status: "error", error: storedError });
    if (format === "structured") body.runs[0]!.workspaceRestoreSuggested = true;
    body.activity.push({
      id: "act_failure", taskId: body.task.id, actorType: "system", actorName: "Folio",
      kind: "stage_failed", body: storedError, createdAt: body.task.createdAt,
    });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(LanguageProvider, {
      children: [createElement(LanguageSelect, { key: "language" }), createElement(TaskDetail, { key: "detail", ...props() })],
    })); });
    const panel = document.querySelector(".decision-panel")!;
    expect(panel.querySelector("p")?.textContent).toBe(rawError);
    expect(panel.textContent).toContain("If this Workspace was archived in Paseo, restore it there before sending back the current stage.");
    expect(panel.textContent).not.toContain("先在 Paseo 恢复");
    if (format === "legacy") expect(document.querySelector(".activity")?.textContent).toContain(oldHelp);
    expect(button("Send back").disabled).toBe(false);
    const select = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => {
      select.value = "zh-CN";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(panel.querySelector("p")?.textContent).toBe(rawError);
    expect(panel.textContent).toContain("请先在 Paseo 恢复后再打回当前阶段重做。");
    expect(panel.textContent).not.toContain(oldHelp);
    if (format === "legacy") expect(document.querySelector(".activity")?.textContent).toContain(oldHelp);
    expect(button("打回重做").disabled).toBe(false);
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

  it.each([
    { workflow: "running", status: "starting", unreconciled: true, primary: true, help: "请先在 Paseo 确认远端未启动" },
    { workflow: "failed", status: "error", unreconciled: false, primary: false, help: "确认后可打回当前或更早阶段重做" },
    { workflow: "awaiting_delivery", status: "awaiting_delivery", unreconciled: false, primary: true, help: "可在 Paseo 继续对话" },
    { workflow: "waiting_human", status: "waiting_human", unreconciled: false, primary: true, help: "可在 Paseo 继续对话" },
    { workflow: "blocked", status: "running", unreconciled: false, primary: false, help: "Folio 不会代批" },
  ] as const)("offers only the relevant actions for $workflow / $status", async ({ workflow, status, unreconciled, primary, help }) => {
    const body = payload();
    body.task.workflowState = workflow;
    body.runs[0]!.status = status;
    body.runs[0]!.unreconciled = unreconciled;
    if (unreconciled) {
      body.runs[0]!.spawnNonce = "nonce_1";
      body.runs[0]!.paseoAgentId = null;
    }
    body.stages.push({ ...body.stages[0]!, id: "stg_next", position: 1, status: "pending" });
    api.request = (async () => body) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });

    expect(document.querySelector(".decision-panel")?.textContent).toContain(help);
    expect(document.body.textContent).not.toMatch(/重试|重建当前阶段/);
    expect(button("打回重做").disabled).toBe(false);
    const actions = [...document.querySelectorAll(".workflow-controls button")].map((control) => control.textContent?.trim());
    expect(actions).toEqual(primary ? ["通过并推进", "打回重做"] : ["打回重做"]);
  });

  it("discards a pending reject when the detail refreshes to a replacement run", async () => {
    const unreconciled = payload();
    Object.assign(unreconciled.runs[0]!, { status: "starting", unreconciled: true, spawnNonce: "nonce_1", paseoAgentId: null });
    const replacement = payload();
    replacement.task.currentRunId = "run_2";
    replacement.task.autoRejectCount = 1;
    replacement.runs = [
      { ...unreconciled.runs[0]!, status: "rejected", unreconciled: false },
      { ...replacement.runs[0]!, id: "run_2", attempt: 2 },
    ];
    let detail = unreconciled;
    const writes: { path: string; body: unknown }[] = [];
    api.request = (async (path, init) => {
      if (init?.method === "POST") writes.push({ path, body: JSON.parse(String(init.body)) });
      return detail;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toContain("尚待核对");
    await act(async () => { button("打回重做").click(); });
    await fillRejectReason("已核实尝试 1 未启动");
    detail = structuredClone(unreconciled);
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 1 })); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("已核实尝试 1 未启动");

    detail = replacement;
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 2 })); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toContain("正在运行");
    const staleSubmit = [...document.querySelectorAll("button")].find((control) => control.textContent === "确认打回");
    await act(async () => { staleSubmit?.click(); });
    expect(writes).toEqual([]);
    expect(staleSubmit).toBeUndefined();
    expect(document.querySelector(".decision-panel [role=status]")?.textContent).toContain("原打回草稿已清除");

    await act(async () => { button("打回重做").click(); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("");
    await fillRejectReason("尝试 2 的产出需要返工");
    await act(async () => { button("确认打回").click(); });
    expect(writes).toEqual([{
      path: "/api/tasks/tsk_1/stages/stg_1/reject",
      body: { targetStageId: "stg_1", reason: "尝试 2 的产出需要返工", expectedRunId: "run_2", expectedUnreconciled: false },
    }]);
  });

  it("discards the unreconciled reject when the same run is adopted", async () => {
    const pending = payload();
    Object.assign(pending.runs[0]!, { status: "starting", unreconciled: true, spawnNonce: "nonce_1", paseoAgentId: null });
    let detail = pending;
    const writes: unknown[] = [];
    api.request = (async (_path, init) => {
      if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
      return detail;
    }) as typeof api.request;
    view = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => { view?.render(createElement(TaskDetail, props())); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toContain("尚待核对");
    await act(async () => { button("打回重做").click(); });
    await fillRejectReason("尝试 1 未启动");

    detail = payload(); // The directory has now found the original Agent, not a replacement attempt.
    await act(async () => { view?.render(createElement(TaskDetail, { ...props(), revision: 1 })); });
    expect(document.querySelector(".decision-panel h3")?.textContent).toContain("正在运行");
    const staleSubmit = [...document.querySelectorAll("button")].find((control) => control.textContent === "确认打回");
    await act(async () => { staleSubmit?.click(); });
    expect(writes).toEqual([]);
    expect(staleSubmit).toBeUndefined();
    expect(document.querySelector(".decision-panel [role=status]")?.textContent).toContain("原打回草稿已清除");

    await act(async () => { button("打回重做").click(); });
    expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe("");
    await fillRejectReason("当前尝试的产出需要返工");
    await act(async () => { button("确认打回").click(); });
    expect(writes).toEqual([{
      targetStageId: "stg_1", reason: "当前尝试的产出需要返工", expectedRunId: "run_1", expectedUnreconciled: false,
    }]);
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
    expect(document.body.textContent).toContain("下一步 · 在 Paseo 继续，或在任务中通过或打回");
  });
});

async function fillRejectReason(value: string) {
  const field = document.querySelector<HTMLTextAreaElement>(".reject-form textarea");
  if (!field) throw new Error("Missing reject reason field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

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

function payload(): { task: TaskDto; acceptanceAction: AcceptanceAction | null; artifacts: []; activity: ActivityDto[]; associations: []; dispatches: []; stages: TaskStageDto[]; runs: StageRunDto[]; comments: []; attachments: []; links: []; currentWorkspace: null } {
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