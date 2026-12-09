// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Templates } from "../client/src/views/templates.js";
import type { StageRunDto, TaskDto, TaskStageDto, WorkflowStageDto, WorkflowTemplateDto } from "../shared/types.js";
import type { TaskTemplateMigrationPreview } from "../shared/types.js";

type Call = { method: string; path: string; body: { scope?: Preview["scope"]; planToken?: string; stages?: Array<Record<string, unknown>> } | null };
type Preview = TaskTemplateMigrationPreview;

const request = api.request.bind(api);
let view: Root | null = null;

afterEach(() => {
  api.request = request;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  api.language = "zh-CN";
  document.documentElement.lang = "zh-CN";
});

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  return view;
}

async function render(root: Root, element: ReactElement) {
  await act(async () => { root.render(element); });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}; saw ${[...document.querySelectorAll("button")].map((node) => node.textContent?.trim()).join(", ")}`);
  return found;
}

function maybeButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

async function click(label: string) {
  await act(async () => { button(label).click(); });
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
}

function dialog(): Element | null {
  return document.querySelector("[role='dialog']");
}

function detailProps(onChanged: () => void = () => undefined) {
  return {
    taskId: "tsk_1",
    projects: [],
    connections: [],
    humanName: "负责人",
    revision: 0,
    onChanged,
    onClose: () => undefined,
    onOpenTask: () => undefined,
  };
}

function body(): {
  task: TaskDto;
  acceptanceAction: null;
  artifacts: [];
  activity: [];
  associations: [];
  dispatches: [];
  stages: TaskStageDto[];
  archivedStages?: TaskStageDto[];
  runs: StageRunDto[];
  comments: [];
  attachments: [];
  links: [];
  currentWorkspace: null;
} {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const task: TaskDto = {
    id: "tsk_1",
    projectId: "prj_1",
    projectName: "Folio",
    title: "模板迁移",
    description: "",
    status: "in_progress",
    priority: "none",
    completedAt: null,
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
    workflowState: "waiting_human",
    closedAt: null, closedBy: null, closeReason: null,
    externalRef: null,
    externalUrl: "",
    externalSourceId: null,
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    maxRejects: 3,
    rejectLimitPrompt: "",
    autoRejectCount: 1,
    autoRejectSourceStageId: null,
    worktreeEnabled: null,
    worktreeBase: null,
  };
  const stage: TaskStageDto = {
    id: "stg_1",
    taskId: task.id,
    sourceStageId: "wst_1",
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
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "delivered",
    createdAt,
    updatedAt: createdAt,
  };
  const run: StageRunDto = {
    id: "run_1",
    taskId: task.id,
    taskStageId: stage.id,
    attempt: 1,
    kind: "agent",
    status: "delivered",
    connectionId: "con_1",
    paseoAgentId: "agt_1",
    paseoAgentTitle: "开发",
    provider: "omp/viate/grok-4.7",
    candidateIndex: 0,
    fallbackHistory: [],
    cwd: "/work/app",
    wakeAt: null,
    deliverySummary: "已交付",
    deliveredBy: "开发",
    lastMessage: null,
    error: null,
    startedAt: createdAt,
    finishedAt: createdAt,
    updatedAt: createdAt,
    spawnNonce: null,
    unreconciled: false,
    autoRejectParked: false,
    paseoUnreachableAt: null,
    paseoUnreachableReason: null,
    paseoWorkspaceId: null,
    usage: null,
    timeoutEscalatedAt: null,
    timeoutSnoozedUntil: null,
    timeoutEscalationCount: 0,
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

function preview(overrides: Partial<Preview> = {}): Preview {
  return {
    scope: "full",
    canMigrate: true,
    hasChanges: true,
    planToken: "plan_1",
    taskCategory: "in_progress",
    blockingReasons: [],
    stageDiff: [
      {
        action: "unchanged",
        previous: { id: "stg_1", position: 0, name: "开发", kind: "agent", status: "delivered" },
        next: { id: "stg_1", position: 0, name: "开发", kind: "agent" },
        configurationChanged: false,
        otherConfigurationChanged: false,
        promptDiff: null,
        resultStatus: "delivered",
      },
      {
        action: "updated",
        previous: { id: "stg_2", position: 1, name: "审查", kind: "human_only", status: "pending" },
        next: { id: "stg_2", position: 1, name: "独立审查", kind: "human_only" },
        configurationChanged: true,
        otherConfigurationChanged: true,
        promptDiff: null,
        resultStatus: "pending",
      },
      {
        action: "added",
        previous: null,
        next: { id: "stg_3", position: 2, name: "验收", kind: "human_only" },
        configurationChanged: false,
        otherConfigurationChanged: false,
        promptDiff: null,
        resultStatus: null,
      },
      {
        action: "removed",
        previous: { id: "stg_0", position: 3, name: "旧阶段", kind: "delay", status: "skipped" },
        next: null,
        configurationChanged: false,
        otherConfigurationChanged: false,
        promptDiff: null,
        resultStatus: "archived_history",
      },
      {
        action: "ambiguous",
        previous: { id: "stg_4", position: 4, name: "收尾", kind: "agent", status: "delivered" },
        next: { id: "stg_4", position: 4, name: "收尾", kind: "agent" },
        configurationChanged: false,
        otherConfigurationChanged: false,
        promptDiff: null,
        resultStatus: null,
      },
      {
        action: "reordered",
        previous: { id: "stg_5", position: 5, name: "发布", kind: "delay", status: "pending" },
        next: { id: "stg_5", position: 6, name: "发布", kind: "delay" },
        configurationChanged: false,
        otherConfigurationChanged: false,
        promptDiff: null,
        resultStatus: "pending",
      },
    ],
    nextStage: { id: "stg_2", position: 1, name: "独立审查", kind: "human_only" },
    policyDiff: {
      maxRejects: { before: 3, after: 5 },
      rejectLimitPrompt: { before: "", after: "先对齐验收标准。\nReview the original requirements." },
      archiveAgentOnStageDeliver: { before: false, after: true },
      reuseStageAgent: { before: false, after: true },
      archiveWorkspaceOnWorkflowComplete: { before: false, after: false },
      autoRejectCount: { before: 1, after: 1 },
    },
    affectedUnlockLinks: [
      { id: "lnk_1", targetTaskId: "tsk_2", targetTaskTitle: "被阻塞任务", previousStageName: "开发", nextStageName: "独立审查", compatible: true },
      { id: "lnk_2", targetTaskId: "tsk_3", targetTaskTitle: "待调整任务", previousStageName: "旧阶段", nextStageName: null, compatible: false },
    ],
    warnings: ["被移除阶段的运行记录会归档到流程下方。"],
    ...overrides,
  };
}

function stub(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  api.request = (async (path: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path, body: typeof init?.body === "string" && init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    return await handler(call);
  }) as typeof api.request;
  return calls;
}

function migrateCalls(calls: Call[]) {
  return calls.filter((call) => call.path === "/api/tasks/tsk_1/template-migration");
}

describe("template migration ui", () => {
  it("discards out-of-order previews and retries a stale plan in the selected scope", async () => {
    const full = Promise.withResolvers<Preview>();
    const scoped = Promise.withResolvers<Preview>();
    let attempts = 0;
    const calls = stub((call) => {
      if (call.path.endsWith("/template-migration/preview")) {
        if (call.body?.scope === "full") return full.promise;
        attempts += 1;
        return attempts === 1 ? scoped.promise : preview({ scope: "prompts_only", planToken: "prompt-fresh" });
      }
      if (call.path.endsWith("/template-migration")) {
        if (attempts === 1) throw new ApiError(409, "migration_stale_plan", "预览已过期");
        return body();
      }
      return body();
    });
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());
    await click("迁移模板版本");
    const select = dialog()!.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe("full");
    expect(button("确认迁移").disabled).toBe(true);
    await act(async () => { select.value = "prompts_only"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(button("确认迁移").disabled).toBe(true);
    await act(async () => scoped.resolve(preview({ scope: "prompts_only", planToken: "prompt-old" })));
    await until(() => expect(button("确认迁移").disabled).toBe(false));
    await act(async () => full.resolve(preview({ canMigrate: false, planToken: null })));
    expect(button("确认迁移").disabled).toBe(false);
    expect(dialog()?.textContent).not.toContain("策略变化");
    expect(dialog()?.textContent).not.toContain("待解锁依赖");
    await click("确认迁移");
    await until(() => expect(dialog()?.textContent).toContain("预览已过期"));
    expect(button("确认迁移").disabled).toBe(true);
    await click("重新预览");
    await until(() => expect(button("确认迁移").disabled).toBe(false));
    await click("确认迁移");
    await until(() => expect(dialog()).toBeNull());
    expect(migrateCalls(calls).map(({ body }) => body)).toEqual([
      { scope: "prompts_only", planToken: "prompt-old" }, { scope: "prompts_only", planToken: "prompt-fresh" },
    ]);
    expect(calls.filter(({ path }) => path.endsWith("/template-migration/preview")).map(({ body }) => body)).toEqual([
      { scope: "full" }, { scope: "prompts_only" }, { scope: "prompts_only" },
    ]);
  });

  it("scopes before/after prompt text to changed stages and switches labels without changing the original text", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const plan = preview({ warnings: ["已交付阶段「开发」的配置有更新，不会重跑；原交付保留在历史中。"] });
    const longPrompt = "角色说明\n\t  <literal>  \n\n" + "x".repeat(19_976) + "END";
    plan.stageDiff[0] = { ...plan.stageDiff[0]!, action: "updated", configurationChanged: true,
      otherConfigurationChanged: false, promptDiff: { before: longPrompt, after: "" } };
    plan.stageDiff[5] = { ...plan.stageDiff[5]!, configurationChanged: true,
      otherConfigurationChanged: true, promptDiff: { before: "", after: "  New role\n  indented  \nEND" } };
    const calls = stub((call) => call.path.endsWith("/template-migration/preview") ? plan : body());
    await render(mount(), createElement(LanguageProvider, null, createElement(LanguageSelect), createElement(TaskDetail, detailProps())));
    await until(() => expect(maybeButton("Migrate template version")).toBeTruthy());
    await click("Migrate template version");
    await until(() => expect(dialog()?.querySelectorAll("summary")).toHaveLength(2));
    const summaries = Array.from(dialog()!.querySelectorAll("summary"));
    expect(summaries.map((node) => node.textContent)).toEqual(["Stage prompt changed", "Stage prompt changed"]);
    await act(async () => { summaries.forEach((node) => node.click()); });
    const delivered = summaries[0]!.closest("li")!;
    const moved = summaries[1]!.closest("li")!;
    expect(delivered.textContent).toContain("开发 · Delivered");
    expect(delivered.textContent).toContain("Keep delivered");
    expect(delivered.textContent).not.toContain("Configuration updated");
    expect(moved.textContent).toContain("Reordered");
    expect(moved.textContent).toContain("Configuration updated");
    expect(delivered.querySelector("pre")?.textContent).toBe(longPrompt);
    expect(moved.querySelector("pre")?.textContent).toBe("  New role\n  indented  \nEND");
    expect(delivered.textContent).toContain("Previous stage prompt");
    expect(delivered.textContent).toContain("Updated stage prompt");
    expect(delivered.textContent).toContain("No stage prompt");
    expect(moved.textContent).toContain("No stage prompt");
    expect(button("Confirm migration").disabled).toBe(false);

    const language = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => { language.value = "zh-CN"; language.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(summaries[0]?.textContent).toBe("阶段提示词已变更");
    for (const label of ["原阶段提示词", "新版阶段提示词", "无阶段提示词"]) expect(delivered.textContent).toContain(label);
    expect(delivered.querySelector("pre")?.textContent).toBe(longPrompt);
    expect(dialog()?.textContent).toContain("不会重跑");
    await click("取消");
    expect(migrateCalls(calls)).toEqual([]);
  });

  it("switches migration guidance and archived history without translating stage names or run content", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const current = body();
    current.archivedStages = [{ ...current.stages[0]!, id: "old", name: "原始阶段" }];
    current.runs.push({ ...current.runs[0]!, id: "old_run", taskStageId: "old", status: "error", error: "宿主原始报错" });
    const calls = stub((call) => call.path.endsWith("/template-migration/preview") ? preview({
      canMigrate: false, planToken: null,
      blockingReasons: [{ code: "migration_unsafe_state", message: "仍有开放运行。", messageByLanguage: { "zh-CN": "仍有开放运行。", en: "There is still an open run." } }],
      warnings: [],
    }) : current);
    await render(mount(), createElement(LanguageProvider, null, createElement(LanguageSelect), createElement(TaskDetail, detailProps())));
    await until(() => expect(maybeButton("Migrate template version")).toBeTruthy());
    const history = document.querySelector('[aria-label="Archived stage history"]');
    expect(history?.textContent).toContain("Previous workflow stage: 原始阶段");
    expect(history?.textContent).toContain("Failed");
    expect(history?.textContent).toContain("宿主原始报错");
    expect(document.querySelector('nav[aria-label="Workflow stages"]')?.textContent).not.toContain("原始阶段");

    await click("Migrate template version");
    await until(() => expect(dialog()?.textContent).toContain("There is still an open run."));
    expect(dialog()?.textContent).toContain("Stage changes");
    expect(dialog()?.textContent).toContain("Hard limit");
    expect(dialog()?.textContent).toContain("6 → 10");
    expect(dialog()?.textContent).toContain("Built-in English guidance");
    expect(dialog()?.textContent).toContain("先对齐验收标准。\nReview the original requirements.");
    expect(dialog()?.textContent).toMatch(/Prefer reusing the stage Agent\s*No → Yes/);
    expect(dialog()?.textContent).toContain("独立审查 · Human only");
    expect(button("Confirm migration").disabled).toBe(true);
    const language = document.querySelector<HTMLSelectElement>(".language-select")!;
    await act(async () => { language.value = "zh-CN"; language.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(dialog()?.textContent).toContain("仍有开放运行。");
    expect(dialog()?.textContent).toContain("内置默认英文引导");
    expect(dialog()?.textContent).toContain("先对齐验收标准。\nReview the original requirements.");
    expect(dialog()?.textContent).toMatch(/优先复用同阶段 Agent\s*否 → 是/);
    expect(dialog()?.textContent).toContain("独立审查 · 纯人工");
    expect(button("确认迁移").disabled).toBe(true);
    expect(calls.filter(({ method }) => method !== "GET").map(({ path }) => path)).toEqual(["/api/tasks/tsk_1/template-migration/preview"]);
  });

  it("blocks confirmation and lists every blocking reason without writing", async () => {
    const calls = stub((call) => {
      if (call.path.endsWith("/template-migration/preview")) {
        return preview({ canMigrate: false, planToken: null, blockingReasons: [{ code: "active_run", message: "当前阶段仍在运行，请先结束或等待。" }] });
      }
      return body();
    });
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());

    await click("迁移模板版本");
    await until(() => expect(document.body.textContent).toContain("当前阶段仍在运行，请先结束或等待。"));
    expect(document.body.textContent).toContain("迁移受阻");
    expect(button("确认迁移").disabled).toBe(true);
    await act(async () => { button("确认迁移").click(); });
    expect(migrateCalls(calls)).toEqual([]);
  });

  it("writes nothing on cancel and fetches a fresh preview every time it opens", async () => {
    const calls = stub((call) => call.path.endsWith("/template-migration/preview") ? preview() : body());
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());

    await click("迁移模板版本");
    await until(() => expect(dialog()?.textContent).toContain("阶段差异"));
    expect(calls.filter((call) => call.path.endsWith("/template-migration/preview"))).toHaveLength(1);
    await click("取消");
    await until(() => expect(dialog()).toBeNull());
    expect(migrateCalls(calls)).toEqual([]);

    await click("迁移模板版本");
    await until(() => expect(dialog()?.textContent).toContain("阶段差异"));
    expect(calls.filter((call) => call.path.endsWith("/template-migration/preview"))).toHaveLength(2);
    expect(migrateCalls(calls)).toEqual([]);
  });

  it("shows the compact diff, policy, dependencies, warnings and next stage, then confirms with the plan token", async () => {
    let changed = 0;
    const calls = stub((call) => {
      if (call.path.endsWith("/template-migration/preview")) return preview();
      if (call.path === "/api/tasks/tsk_1/template-migration") return { task: body().task, stages: body().stages };
      const current = body();
      current.task.autoRejectCount = 0;
      return current;
    });
    await render(mount(), createElement(TaskDetail, detailProps(() => { changed += 1; })));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());
    const readsBefore = calls.filter((call) => call.method === "GET" && call.path === "/api/tasks/tsk_1").length;

    await click("迁移模板版本");
    await until(() => expect(dialog()?.textContent).toContain("阶段差异"));
    const text = dialog()!.textContent ?? "";
    for (const label of ["未变", "更新", "新增", "移除", "对应不唯一", "重排"]) expect(text).toContain(label);
    expect(text).toContain("开发 · 已交付");
    expect(text).toContain("独立审查 · 纯人工");
    expect(text).toContain("配置已更新");
    expect(text).toContain("归档为历史");
    expect(text).toContain("策略变化");
    expect(text).toContain("3 → 5");
    expect(text).toContain("已用打回次数1 次（不重置）");
    expect(text).toContain("阶段交付后归档 Agent");
    expect(text).toContain("待解锁依赖");
    expect(text).toContain("被阻塞任务");
    expect(text).toContain("开发 → 独立审查");
    expect(text).toContain("需人工处理");
    expect(text).toContain("被移除阶段的运行记录会归档到流程下方。");
    expect(text).toContain("下一阶段：独立审查 · 纯人工");

    await click("确认迁移");
    await until(() => expect(migrateCalls(calls)).toHaveLength(1));
    expect(migrateCalls(calls)[0]).toEqual({ method: "POST", path: "/api/tasks/tsk_1/template-migration", body: { planToken: "plan_1", scope: "full" } });
    await until(() => expect(dialog()).toBeNull());
    await until(() => expect(changed).toBe(1));
    expect(calls.filter((call) => call.method === "GET" && call.path === "/api/tasks/tsk_1")).toHaveLength(readsBefore + 1);
  });

  it("shows the 409 reason, and requires an explicit fresh preview and confirmation", async () => {
    let confirmations = 0;
    const calls = stub((call) => {
      if (call.path.endsWith("/template-migration/preview")) {
        const seen = calls.filter((item) => item.path.endsWith("/template-migration/preview")).length;
        return preview({ planToken: seen === 1 ? "plan_1" : "plan_2" });
      }
      if (call.path === "/api/tasks/tsk_1/template-migration") {
        confirmations += 1;
        if (confirmations === 1) throw new ApiError(409, "migration_stale_plan", "预览后模板已修改，请重新预览。");
        return { task: body().task, stages: body().stages };
      }
      return body();
    });
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());

    await click("迁移模板版本");
    await until(() => expect(dialog()?.textContent).toContain("阶段差异"));
    await click("确认迁移");
    await until(() => expect(dialog()?.textContent).toContain("预览后模板已修改，请重新预览。"));
    expect(calls.filter((call) => call.path.endsWith("/template-migration/preview"))).toHaveLength(1);
    expect(button("确认迁移").disabled).toBe(true);
    await click("重新预览");
    await until(() => expect(button("确认迁移").disabled).toBe(false));
    expect(calls.filter((call) => call.path.endsWith("/template-migration/preview"))).toHaveLength(2);
    expect(dialog()).not.toBeNull();
    expect(button("确认迁移").disabled).toBe(false);

    await click("确认迁移");
    await until(() => expect(migrateCalls(calls)).toHaveLength(2));
    expect(migrateCalls(calls)[1]?.body).toEqual({ planToken: "plan_2", scope: "full" });
    await until(() => expect(dialog()).toBeNull());
  });

  it("previews kept rows for the tail scope and confirms with that token", async () => {
    const calls = stub((call) => {
      if (call.path.endsWith("/template-migration/preview")) {
        const tail = call.body?.scope === "tail";
        return preview({
          scope: tail ? "tail" : "full",
          planToken: tail ? "tail-token" : "plan_1",
          ...(tail ? {
            stageDiff: [{
              action: "unchanged" as const,
              previous: { id: "stg_1", position: 0, name: "开发", kind: "agent" as const, status: "active" as const },
              next: { id: "stg_1", position: 0, name: "开发", kind: "agent" as const },
              configurationChanged: false, otherConfigurationChanged: false, promptDiff: null, resultStatus: null, kept: true,
            }, {
              action: "added" as const, previous: null,
              next: { id: "stg_x", position: 1, name: "推送", kind: "agent" as const },
              configurationChanged: false, otherConfigurationChanged: false, promptDiff: null, resultStatus: "pending" as const,
            }],
            nextStage: { id: "stg_x", position: 1, name: "推送", kind: "agent" as const },
          } : {}),
        });
      }
      if (call.path === "/api/tasks/tsk_1/template-migration") return { task: body().task, stages: body().stages };
      return body();
    });
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(maybeButton("迁移模板版本")).toBeTruthy());
    await click("迁移模板版本");
    await until(() => expect(dialog()?.querySelector("select")).toBeTruthy());
    const select = dialog()!.querySelector("select")!;
    expect([...select.options].map((option) => option.value)).toEqual(["full", "prompts_only", "tail"]);
    expect([...select.options].map((option) => option.textContent)).toEqual(["全量迁移（节点、配置与策略）", "仅迁移阶段提示词", "仅替换后续未开始阶段"]);
    await act(async () => { select.value = "tail"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => expect(dialog()?.textContent).toContain("保留，不改"));
    expect(dialog()?.textContent).toContain("保留已交付阶段和当前阶段及其运行");
    expect(dialog()?.textContent).toContain("推送");
    await click("确认迁移");
    await until(() => expect(migrateCalls(calls).some((call) => call.body?.scope === "tail")).toBe(true));
    expect(migrateCalls(calls).at(-1)?.body).toEqual({ planToken: "tail-token", scope: "tail" });
  });

  it("renders archived stage history below the active pipeline", async () => {
    const archived: TaskStageDto = {
      ...body().stages[0]!,
      id: "stg_archived",
      sourceStageId: null,
      position: 1,
      name: "旧审查",
      status: "skipped",
    };
    const archivedRun: StageRunDto = {
      ...body().runs[0]!,
      id: "run_archived",
      taskStageId: archived.id,
      attempt: 1,
      status: "canceled",
      provider: "omp/viate/grok-4.7",
      deliverySummary: "迁移时归档",
    };
    const current = body();
    current.archivedStages = [archived];
    current.runs = [...current.runs, archivedRun];
    const calls = stub(() => current);
    await render(mount(), createElement(TaskDetail, detailProps()));
    await until(() => expect(document.body.textContent).toContain("已归档阶段历史"));

    const history = document.querySelector("[aria-label='已归档阶段历史']");
    expect(history).not.toBeNull();
    expect(history?.textContent).toContain("旧审查");
    expect(history?.textContent).toContain("迁移时：已跳过 · 已归档 · 1 次运行");
    expect(history?.textContent).toContain("已取消");
    const nav = document.querySelector("nav[aria-label='流程阶段']");
    expect(nav?.textContent).toContain("开发");
    expect(nav?.textContent).not.toContain("旧审查");
    expect(calls.filter((call) => call.path.endsWith("/template-migration/preview"))).toEqual([]);
  });
});

describe("template editor stage identity", () => {
  it("sends original stage ids when editing, and omits them for copies and new templates", async () => {
    const template = templateFixture();
    const created: WorkflowTemplateDto = {
      ...template,
      id: "tpl_new",
      name: "研发 副本",
      stages: template.stages.map((stage, index) => ({ ...stage, id: `wst_new_${index + 1}`, templateId: "tpl_new" })),
    };
    const calls = stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [template] };
      if (call.path === "/api/templates" && call.method === "POST") return { template: created };
      if (call.method === "PATCH") return { template: call.path === `/api/templates/${template.id}` ? template : created };
      return {};
    });
    await render(mount(), createElement(Templates, { connections: [] }));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());

    await click("编辑模板");
    await until(() => expect(maybeButton("保存模板")).toBeTruthy());
    await click("保存模板");
    await until(() => expect(calls.some((call) => call.method === "PATCH")).toBe(true));
    const edit = calls.find((call) => call.method === "PATCH")!;
    expect(edit.body?.stages?.map((stage) => stage.id)).toEqual(["wst_1", "wst_2"]);

    await click("编辑模板");
    await click("复制");
    await until(() => expect(maybeButton("创建模板")).toBeTruthy());
    await click("创建模板");
    const creates = () => calls.filter((call) => call.method === "POST" && call.path === "/api/templates");
    await until(() => expect(creates()).toHaveLength(1));
    const create = creates()[0]!;
    for (const stage of create.body?.stages ?? []) expect(stage).not.toHaveProperty("id");

    // Editing the created copy sends the new template's own stage ids, not the source ones.
    await click("编辑模板");
    await until(() => expect(maybeButton("保存模板")).toBeTruthy());
    await click("保存模板");
    await until(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));
    const secondEdit = calls.filter((call) => call.method === "PATCH")[1]!;
    expect(secondEdit.path).toBe("/api/templates/tpl_new");
    expect(secondEdit.body?.stages?.map((stage) => stage.id)).toEqual(["wst_new_1", "wst_new_2"]);

    await click("新建模板");
    await until(() => expect(maybeButton("创建模板")).toBeTruthy());
    setControl("模板名称", "全新模板");
    setControl("阶段名称", "唯一阶段");
    setControl("阶段类型", "human_only");
    await click("创建模板");
    await until(() => expect(creates()).toHaveLength(2));
    const blank = creates()[1]!;
    for (const stage of blank.body?.stages ?? []) expect(stage).not.toHaveProperty("id");
  });
});

function templateFixture(): WorkflowTemplateDto {
  const createdAt = "2026-11-30T00:00:00.000Z";
  function stage(id: string, position: number, name: string): WorkflowStageDto {
    return {
      id,
      templateId: "tpl_1",
      position,
      name,
      kind: "human_only",
      promptTemplate: "",
      connectionId: null,
      cwd: null,
      provider: null,
      modeId: null,
      thinkingOptionId: null,
      modelCandidates: [],
      isolateWorkspace: false,
      autoAdvance: false,
      delaySeconds: null,
      waitUntil: null,
      waitUntilTime: null,
      waitTimezone: null,
      defaultRejectPosition: null,
      allowAgentEditTask: false,
      timeoutSeconds: null,
      timeoutEscalation: null,
      createdAt,
      updatedAt: createdAt,
    };
  }
  return {
    id: "tpl_1",
    name: "研发",
    description: "",
    catalogConnectionId: null,
    maxRejects: 3,
    rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false,
    reuseStageAgent: false,
    archiveWorkspaceOnWorkflowComplete: false,
    createdAt,
    updatedAt: createdAt,
    stages: [stage("wst_1", 0, "澄清"), stage("wst_2", 1, "验收")],
  };
}

function control(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const field = [...document.querySelectorAll("label.field")].find((item) => item.querySelector(".field-label")?.textContent?.includes(label));
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setControl(label: string, value: string) {
  const found = control(label);
  const prototype = found instanceof HTMLSelectElement ? HTMLSelectElement.prototype : found instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}