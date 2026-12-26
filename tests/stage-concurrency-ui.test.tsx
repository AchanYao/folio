// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto } from "@shared/dto/workflow";
import { translate, type MessageKey } from "../client/src/lib/messages.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Templates } from "../client/src/views/templates.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import { detailStatus } from "../client/src/views/detail/status.js";

let view: Root | null = null;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
});

const connection: ConnectionDto = {
  id: "con_1", name: "本机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "local",
  hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
  connection: "connected", subscription: "healthy", freshness: "live", observedAt: null,
  retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
};

function t(language: "zh-CN" | "en") {
  return (key: MessageKey, ...values: unknown[]) => translate(language, key, ...values);
}

function task(): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "排队", description: "", status: "in_progress",
    priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "人", ownerAgentKey: null, reviewerName: "", nextAction: "",
    acceptanceCriteria: "", createdAt: "2026-12-14T00:00:00.000Z", updatedAt: "2026-12-14T00:00:00.000Z",
    templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: "stg_1", currentRunId: null, workflowState: "waiting_slot", completedAt: null, closedAt: null,
    closedBy: null, closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null, maxRejects: 3,
    rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
  };
}

function stage(extra: Partial<TaskStageDto> = {}): TaskStageDto {
  const createdAt = "2026-12-14T00:00:00.000Z";
  return {
    id: "stg_1", taskId: "tsk_1", sourceStageId: "wst_1", position: 0, name: "部署", kind: "agent", promptTemplate: "",
    connectionId: null, cwd: null, provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null,
    modelCandidates: [], isolateWorkspace: false, autoAdvance: true, delaySeconds: null, timeoutSeconds: null,
    timeoutEscalation: null, waitUntil: null, waitUntilTime: null, waitTimezone: null, defaultRejectPosition: null,
    allowAgentEditTask: false, allowAgentSpawnTasks: false, allowAgentEditFutureStages: false,
    maxConcurrency: 1, concurrencyKey: "push-main", status: "pending", createdAt, updatedAt: createdAt, ...extra,
  };
}

it("explains a stage queue in Chinese and English", () => {
  const base = { task: task(), stage: stage(), run: null, latest: undefined, stageCount: 1, primary: null, sendBack: false, paseoUnreachable: false, finalAgent: null, mcpInjected: null, permissionPending: false };
  const zh = detailStatus({ ...base, language: "zh-CN", t: t("zh-CN"), slotWait: { reason: "concurrency_key", limit: 1, concurrencyKey: "push-main", activeCount: 1 } });
  expect(zh.detail).toContain("push-main");
  expect(zh.detail).toContain("上限 1 个");
  expect(zh.detail).toContain("占用");
  const enKey = detailStatus({ ...base, language: "en", t: t("en"), slotWait: { reason: "concurrency_key", limit: 1, concurrencyKey: "push-main", activeCount: 1 } });
  expect(enKey.detail).toContain("push-main");
  expect(enKey.detail).toContain("holding");
  const en = detailStatus({ ...base, language: "en", t: t("en"), slotWait: { reason: "stage_limit", limit: 1, concurrencyKey: null, activeCount: 1 } });
  expect(en.detail).toContain("this stage allows 1");
  const earlier = detailStatus({ ...base, language: "zh-CN", t: t("zh-CN"), slotWait: { reason: "earlier_first", limit: 2, concurrencyKey: null, activeCount: 1 } });
  expect(earlier.detail).toContain("更早提交");
  const project = detailStatus({ ...base, language: "en", t: t("en"), slotWait: { reason: "project_limit", limit: 2, concurrencyKey: null, activeCount: 2 } });
  expect(project.detail).toContain("project limit is 2");
});

it("shows a configured concurrency key on the read-only stage policy and hides it when unset", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Pipeline, {
      stages: [stage()], runs: [], currentStageId: "stg_1", currentRunId: null, autoRejectCount: 0,
      reuseStageAgent: false, maxRejects: 3, onResetRejectCount: async () => undefined, resetPending: false,
      onSavePolicy: async () => undefined, readOnly: true,
    })));
  });
  expect(host.textContent).toContain("push-main");
  expect(host.textContent).toContain("最多 1 个");
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Pipeline, {
      stages: [stage({ maxConcurrency: null, concurrencyKey: null })], runs: [], currentStageId: "stg_1", currentRunId: null,
      autoRejectCount: 0, reuseStageAgent: false, maxRejects: 3, onResetRejectCount: async () => undefined, resetPending: false,
      onSavePolicy: async () => undefined, readOnly: true,
    })));
  });
  expect(host.textContent).not.toContain("共享并发键");
  expect(host.textContent).not.toContain("阶段并发");
});

it("saves a stage limit and shared key from the template editor", async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  globalThis.fetch = window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, path, body });
    if (path === "/api/templates" && method === "GET") return Response.json({ templates: [] });
    if (path === "/api/connections/con_1/catalog") return Response.json({ providers: [], workspaces: [], projects: [] });
    if (path === "/api/templates" && method === "POST") return Response.json({ template: { id: "tpl_new", ...(body ?? {}), stages: body?.stages ?? [] } });
    return Response.json({});
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
  await act(async () => { view?.render(createElement(Templates, { connections: [connection] })); });
  const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label) as HTMLButtonElement;
  await act(async () => button("新建模板").click());
  const field = (label: string) => {
    const found = [...host.querySelectorAll(".field")].find((item) => item.querySelector(".field-label")?.textContent?.replace(/\*$/, "").trim() === label);
    const input = found?.querySelector("input, select, textarea");
    if (!input) throw new Error(`missing ${label}`);
    return input as HTMLInputElement;
  };
  const setValue = (input: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  await act(async () => {
    const hostSelect = host.querySelector<HTMLSelectElement>('select[aria-label="选择宿主机以加载模型列表"]');
    if (!hostSelect) throw new Error("missing host");
    hostSelect.value = "con_1";
    hostSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => {
    setValue(field("模板名称"), "部署");
    setValue(field("阶段名称"), "推送");
    setValue(field("模型 1"), "omp/viate/grok-4.7");
    setValue(field("阶段并发上限"), "1");
    setValue(field("互斥 / 共享并发键"), "push-main");
  });
  expect(host.querySelector("details.stage-advanced summary")?.textContent).toContain("并发键: push-main (≤ 1)");
  await act(async () => button("创建模板").click());
  const created = calls.find((call) => call.method === "POST" && call.path === "/api/templates");
  const stages = created?.body?.stages as Array<Record<string, unknown>> | undefined;
  expect(stages?.[0]).toMatchObject({ maxConcurrency: 1, concurrencyKey: "push-main" });
});

