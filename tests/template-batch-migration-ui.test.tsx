// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TemplateTaskMigrationPlan, TemplateTaskMigrationReport, WorkflowPatchSummary, WorkflowStageDto, WorkflowTemplateDto } from "../shared/types.js";
import { ApiError, api } from "../client/src/lib/api.js";
import { ChineseManagementBody, LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect, useLanguage } from "../client/src/lib/language.js";
import type { Language } from "../client/src/lib/messages.js";
import { Templates } from "../client/src/views/templates.js";

type Call = { method: string; path: string; body: Record<string, unknown> | null };

const request = api.request.bind(api);
let view: Root | null = null;

afterEach(() => {
  api.request = request;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  api.language = "zh-CN";
});

describe("template save migration prompt", () => {
  it("offers a one-click migration after saving and shows each result", async () => {
    const calls = stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: mixedPlan() };
      if (call.path.endsWith("/task-migration")) return { migration: appliedReport() };
      return {};
    });
    await render(mount(), createElement(Templates, { connections: [] }));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(dialog()?.textContent).toContain("模板已保存"));
    const prompt = dialog()!;
    expect(prompt.textContent).toContain("将应用补丁");
    expect(prompt.textContent).toContain("未启动");
    expect(prompt.textContent).toContain("运行中");
    expect(prompt.textContent).toContain("补丁：更新 2 个阶段，新增 1，移除 0");
    expect(prompt.textContent).toContain("部分变更已跳过，其余补丁仍会应用，且不会中断运行中的会话。");
    expect(prompt.textContent).toContain("暂不能迁移");
    expect(prompt.textContent).toContain("结构变了");
    expect(prompt.textContent).toContain("当前阶段被删");
    expect(prompt.textContent).toContain("已是最新：1 个任务");
    expect(calls.filter((call) => call.path.endsWith("/task-migration") && !call.path.endsWith("/preview"))).toEqual([]);

    await click("一键迁移 2 个任务");
    await until(() => expect(dialog()?.textContent).toContain("已迁移"));
    const apply = calls.find((call) => call.path === "/api/templates/tpl_1/task-migration");
    expect(apply?.body).toEqual({ entries: [
      { taskId: "tsk_full", planToken: "token-full" },
      { taskId: "tsk_prompt", planToken: "token-prompt" },
    ] });
    expect(dialog()?.textContent).toContain("未启动");
    expect(dialog()?.textContent).toContain("运行中");
    expect(dialog()?.textContent).toContain("未迁移");
    expect(dialog()?.textContent).toContain("预览已过期");
    expect(maybeButton("一键迁移 2 个任务")).toBeUndefined();
  });

  it("does not migrate when the save-only button or Escape is used", async () => {
    const calls = stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: mixedPlan() };
      throw new Error(`unexpected ${call.method} ${call.path}`);
    });
    await render(mount(), createElement(Templates, { connections: [] }));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(maybeButton("仅保存，不迁移")).toBeTruthy());
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await until(() => expect(dialog()).toBeNull());
    expect(calls.some((call) => call.path.endsWith("/task-migration") && !call.path.endsWith("/preview"))).toBe(false);

    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(maybeButton("仅保存，不迁移")).toBeTruthy());
    await click("仅保存，不迁移");
    await until(() => expect(dialog()).toBeNull());
    expect(calls.some((call) => call.path.endsWith("/task-migration") && !call.path.endsWith("/preview"))).toBe(false);
  });

  it("only offers close when every listed task is blocked", async () => {
    stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: blockedPlan() };
      return {};
    });
    await render(mount(), createElement(Templates, { connections: [] }));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(dialog()?.textContent).toContain("暂不能迁移"));
    expect(maybeButton("一键迁移 1 个任务")).toBeUndefined();
    expect(maybeButton("仅保存，不迁移")).toBeUndefined();
    await click("关闭");
    await until(() => expect(dialog()).toBeNull());
  });

  it("skips the prompt when nothing would change, when the check fails, and when creating a template", async () => {
    const notices: string[] = [];
    const hear = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      notices.push(typeof detail === "string" ? detail : JSON.stringify(detail));
    };
    window.addEventListener("folio:feedback", hear);
    try {
      const current = stub((call) => {
        if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
        if (call.method === "PATCH") return { template: templateFixture() };
        if (call.path.endsWith("/task-migration/preview")) return { migration: { ...mixedPlan(), results: [mixedPlan().results[3]!], counts: { candidates: 1, migrated: 0, partial: 0, upToDate: 1, skipped: 0 } } };
        return {};
      });
      await render(mount(), createElement(Templates, { connections: [] }));
      await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
      await click("编辑模板");
      await click("保存模板");
      await until(() => expect(notices.some((notice) => notice.includes("模板已保存") && !notice.includes("未能检查"))).toBe(true));
      expect(dialog()).toBeNull();
      expect(current.some((call) => call.path.endsWith("/preview"))).toBe(true);

      notices.length = 0;
      stub((call) => {
        if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
        if (call.method === "PATCH") return { template: templateFixture() };
        if (call.path.endsWith("/task-migration/preview")) throw new ApiError(500, "internal", "检查失败");
        if (call.method === "POST") return { template: { ...templateFixture(), id: "tpl_new", name: "全新模板" } };
        return {};
      });
      await render(mount(), createElement(Templates, { connections: [] }));
      await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
      await click("编辑模板");
      await click("保存模板");
      await until(() => expect(notices.some((notice) => notice.includes("未能检查可迁移任务"))).toBe(true));
      expect(dialog()).toBeNull();

      notices.length = 0;
      await click("新建模板");
      setControl("模板名称", "全新模板");
      setControl("阶段名称", "唯一阶段");
      setControl("阶段类型", "human_only");
      await click("创建模板");
      await until(() => expect(notices.some((notice) => notice.includes("模板已创建"))).toBe(true));
      expect(notices.some((notice) => notice.includes("未能检查"))).toBe(false);
      expect(dialog()).toBeNull();
    } finally {
      window.removeEventListener("folio:feedback", hear);
    }
  });

  it("uses English copy and keeps a long task list inside the dialog", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    const long = blockedPlan();
    long.results = Array.from({ length: 24 }, (_, index) => ({
      taskId: `tsk_${index}`,
      title: `Blocked task ${index} with a long title that should wrap inside the dialog`,
      outcome: "skipped" as const,
      planToken: null,
      patchSummary: patchSummary(0, 0, 0),
      skippedItems: [{ code: "migration_workspace_broken", message: "还在跑", messageByLanguage: { "zh-CN": "还在跑", en: "A stage run is still open" } }],
      reasons: [{ code: "migration_workspace_broken", message: "还在跑", messageByLanguage: { "zh-CN": "还在跑", en: "A stage run is still open" } }],
    }));
    long.counts = { candidates: 24, migrated: 0, partial: 0, upToDate: 0, skipped: 24 };
    stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: long };
      return {};
    });
    await render(mount(), createElement(LanguageProvider, null, createElement(TemplateShell)));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(dialog()?.textContent).toContain("Template saved"));
    expect(dialog()?.getAttribute("lang")).toBe("en");
    expect(document.querySelector("h2")?.textContent).toBe("流程模板");
    expect(dialog()?.textContent).toContain("Cannot migrate now");
    expect(dialog()?.textContent).toContain("A stage run is still open");
    expect(dialog()?.textContent).toContain("Already current: 0 tasks");
    const body = dialog()?.querySelector(".migration-body");
    expect(body?.querySelectorAll("li")).toHaveLength(24);
    expect(body?.textContent).toContain("Blocked task 23");
    const picker = document.querySelector(".language-select") as HTMLSelectElement;
    await act(async () => {
      picker.value = "zh-CN";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => expect(dialog()?.textContent).toContain("模板已保存"));
    expect(dialog()?.getAttribute("lang")).toBe("zh-CN");
    expect(dialog()?.textContent).toContain("暂不能迁移");
    expect(dialog()?.textContent).toContain("还在跑");
    expect(document.querySelector("h2")?.textContent).toBe("流程模板");
    await click("关闭");
    await until(() => expect(dialog()).toBeNull());
  });

  it("disables the migrate button while the request is in flight", async () => {
    const pending = Promise.withResolvers<{ migration: TemplateTaskMigrationReport }>();
    stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: mixedPlan() };
      if (call.path.endsWith("/task-migration")) return pending.promise;
      return {};
    });
    await render(mount(), createElement(Templates, { connections: [] }));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(maybeButton("一键迁移 2 个任务")).toBeTruthy());
    await click("一键迁移 2 个任务");
    await until(() => expect(maybeButton("正在迁移…")?.disabled).toBe(true));
    expect(maybeButton("仅保存，不迁移")?.disabled).toBe(true);
    await act(async () => { pending.resolve({ migration: appliedReport() }); });
    await until(() => expect(dialog()?.textContent).toContain("已迁移"));
  });

  it("shows the bilingual not-found error in the shell language", async () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    stub((call) => {
      if (call.path === "/api/templates" && call.method === "GET") return { templates: [templateFixture()] };
      if (call.method === "PATCH") return { template: templateFixture() };
      if (call.path.endsWith("/task-migration/preview")) return { migration: mixedPlan() };
      if (call.path.endsWith("/task-migration")) throw ApiError.fromResponse(404, {
        error: {
          code: "not_found",
          message: "流程模板不存在。",
          translations: { "zh-CN": { message: "流程模板不存在。" }, en: { message: "Workflow template not found." } },
        },
      }, "请求失败");
      return {};
    });
    await render(mount(), createElement(LanguageProvider, null, createElement(TemplateShell)));
    await until(() => expect(maybeButton("编辑模板")).toBeTruthy());
    await click("编辑模板");
    await click("保存模板");
    await until(() => expect(maybeButton("Migrate 2 tasks")).toBeTruthy());
    await click("Migrate 2 tasks");
    await until(() => expect(dialog()?.textContent).toContain("Workflow template not found."));
    expect(dialog()?.textContent).not.toContain("流程模板不存在。");
    expect(document.querySelector(".page-wrap h2")?.textContent).toBe("流程模板");
    const picker = document.querySelector(".language-select") as HTMLSelectElement;
    await act(async () => {
      picker.value = "zh-CN";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => expect(dialog()?.textContent).toContain("流程模板不存在。"));
    expect(dialog()?.textContent).not.toContain("Workflow template not found.");
    expect(document.querySelector(".page-wrap h2")?.textContent).toBe("流程模板");
  });
});

function mixedPlan(): TemplateTaskMigrationPlan {
  return {
    templateId: "tpl_1",
    counts: { candidates: 4, migrated: 2, partial: 1, upToDate: 1, skipped: 1 },
    results: [
      { taskId: "tsk_full", title: "未启动", outcome: "migrated", planToken: "token-full", patchSummary: patchSummary(2, 1, 0), skippedItems: [], reasons: [] },
      { taskId: "tsk_prompt", title: "运行中", outcome: "migrated", planToken: "token-prompt", patchSummary: patchSummary(1, 0, 0), skippedItems: [{ code: "migration_workspace_broken", message: "还在跑", messageByLanguage: { "zh-CN": "还在跑", en: "A stage run is still open" } }], reasons: [{ code: "migration_workspace_broken", message: "还在跑", messageByLanguage: { "zh-CN": "还在跑", en: "A stage run is still open" } }] },
      { taskId: "tsk_skip", title: "结构变了", outcome: "skipped", planToken: null, patchSummary: patchSummary(0, 0, 0), skippedItems: [{ code: "migration_current_stage_removed", message: "当前阶段被删" }], reasons: [{ code: "migration_current_stage_removed", message: "当前阶段被删" }] },
      { taskId: "tsk_current", title: "已最新", outcome: "up_to_date", planToken: null, patchSummary: patchSummary(0, 0, 0), skippedItems: [], reasons: [{ code: "migration_no_changes", message: "无需迁移" }] },
    ],
  };
}

function blockedPlan(): TemplateTaskMigrationPlan {
  return {
    templateId: "tpl_1",
    counts: { candidates: 1, migrated: 0, partial: 0, upToDate: 0, skipped: 1 },
    results: [{ taskId: "tsk_skip", title: "结构变了", outcome: "skipped", planToken: null, patchSummary: patchSummary(0, 0, 0), skippedItems: [{ code: "migration_unlock_stage_broken", message: "还在跑" }], reasons: [{ code: "migration_unlock_stage_broken", message: "还在跑" }] }],
  };
}

function appliedReport(): TemplateTaskMigrationReport {
  return {
    templateId: "tpl_1",
    counts: { candidates: 2, migrated: 1, partial: 0, upToDate: 0, skipped: 1 },
    results: [
      { taskId: "tsk_full", title: "未启动", outcome: "migrated", patchSummary: patchSummary(2, 1, 0), skippedItems: [], reasons: [] },
      { taskId: "tsk_prompt", title: "运行中", outcome: "skipped", patchSummary: patchSummary(0, 0, 0), skippedItems: [{ code: "migration_stale_plan", message: "预览已过期" }], reasons: [{ code: "migration_stale_plan", message: "预览已过期" }] },
    ],
  };
}

function patchSummary(updated: number, inserted: number, removed: number): WorkflowPatchSummary {
  return {
    updatedStages: Array.from({ length: updated }, (_, index) => ({ id: `stg_${index}`, name: `阶段 ${index}`, fields: ["prompt_template"] })),
    insertedStages: Array.from({ length: inserted }, (_, index) => ({ name: `新阶段 ${index}`, kind: "human_only" as const })),
    removedStages: Array.from({ length: removed }, (_, index) => ({ id: `old_${index}`, name: `旧阶段 ${index}` })),
    reordered: false,
    policies: [],
  };
}

function templateFixture(): WorkflowTemplateDto {
  const createdAt = "2026-11-30T00:00:00.000Z";
  const stage = (id: string, position: number, name: string): WorkflowStageDto => ({
    id, templateId: "tpl_1", position, name, kind: "human_only", promptTemplate: "", connectionId: null, cwd: null,
    provider: null, modeId: null, thinkingOptionId: null, modelCandidates: [], isolateWorkspace: false, autoAdvance: false,
    delaySeconds: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    timeoutSeconds: null, timeoutEscalation: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false, createdAt, updatedAt: createdAt,
    maxConcurrency: null, concurrencyKey: null,
  });
  return {
    id: "tpl_1", name: "研发", description: "", catalogConnectionId: null, maxRejects: 3, rejectLimitPrompt: "",
    archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    createdAt, updatedAt: createdAt, stages: [stage("wst_1", 0, "澄清"), stage("wst_2", 1, "验收")],
  };
}

function stub(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  api.request = (async (path: string, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", path, body: typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : null };
    calls.push(call);
    return await handler(call);
  }) as typeof api.request;
  return calls;
}

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  view = createRoot(host);
  return view;
}

async function render(root: Root, element: ReactElement) {
  await act(async () => { root.render(element); });
}

function maybeButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

function button(label: string): HTMLButtonElement {
  const found = maybeButton(label);
  if (!found) throw new Error(`missing button ${label}; saw ${[...document.querySelectorAll("button")].map((node) => node.textContent?.trim()).join(", ")}`);
  return found;
}

async function click(label: string) {
  await act(async () => { button(label).click(); });
}

function dialog(): HTMLElement | null {
  return document.querySelector("[role='dialog']");
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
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

function TemplateShell() {
  const language: Language = useLanguage();
  return <>
    <LanguageSelect />
    <ChineseManagementBody><Templates policyLanguage={language} connections={[]} /></ChineseManagementBody>
  </>;
}

