// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import type { TaskStageDto } from "@shared/dto/workflow";
import type { StageResourceReadoutDto } from "@shared/resource-pools";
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

function task(extra: Partial<TaskDto> = {}): TaskDto {
  return {
    id: "tsk_1", projectId: "prj_1", projectName: "Folio", title: "排队", description: "", status: "in_progress",
    priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "人", ownerAgentKey: null, reviewerName: "", nextAction: "",
    acceptanceCriteria: "", createdAt: "2026-12-14T00:00:00.000Z", updatedAt: "2026-12-14T00:00:00.000Z",
    templateId: "tpl_1", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false,
    currentStageId: "stg_1", currentRunId: null, workflowState: "waiting_slot", completedAt: null, closedAt: null,
    closedBy: null, closeReason: null, externalRef: null, externalUrl: "", externalSourceId: null, maxRejects: 3,
    rejectLimitPrompt: "", autoRejectCount: 0, autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
    ...extra,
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
    hostWeight: 2, resourceClaims: [{ poolId: "rpl_deploy", cost: 1 }], status: "pending", createdAt, updatedAt: createdAt, ...extra,
  };
}

it("explains unified start shortfalls, order yield, resume wait, and unknown reconcile in Chinese and English", () => {
  const base = { task: task(), stage: stage(), run: null, latest: undefined, stageCount: 1, primary: null, sendBack: false, paseoUnreachable: false, finalAgent: null, mcpInjected: null, permissionPending: false };

  const zhCap = detailStatus({
    ...base,
    language: "zh-CN",
    t: t("zh-CN"),
    slotWait: {
      mode: "start",
      held: [],
      missing: [
        { poolId: "rpl_host", partitionId: null, name: "Mac Studio", scope: "host", targetName: "Mac Studio", release: "run", capacity: 6, used: 5, remaining: 1, required: 3, cause: "capacity" },
        { poolId: "rpl_deploy", partitionId: null, name: "生产部署", scope: "global", targetName: null, release: "stage", capacity: 1, used: 1, remaining: 0, required: 1, cause: "capacity" },
      ],
    },
  });
  expect(zhCap.label).toBe("排队中");
  expect(zhCap.detail).toContain("2 项资源余量不足");

  const enOrder = detailStatus({
    ...base,
    language: "en",
    t: t("en"),
    slotWait: {
      mode: "start",
      held: [],
      missing: [
        { poolId: "rpl_host", partitionId: null, name: "Mac Studio", scope: "host", targetName: "Mac Studio", release: "run", capacity: 6, used: 5, remaining: 1, required: 1, cause: "order" },
      ],
    },
  });
  expect(enOrder.detail).toContain("queue order");

  const zhResume = detailStatus({
    ...base,
    task: task({ workflowState: "awaiting_delivery" }),
    language: "zh-CN",
    t: t("zh-CN"),
    resourceResume: { kind: "brief_continue", messageId: "m1", phase: "queued", updatedAt: "t0", unknownSince: null, hostName: "Mac Studio", canReconcile: false, blockReason: null },
    slotWait: {
      mode: "resume",
      held: [{ poolId: "rpl_deploy", partitionId: null, name: "生产部署", scope: "global", targetName: null, release: "stage", capacity: 1, used: 1, remaining: 0, held: 1 }],
      missing: [{ poolId: "rpl_host", partitionId: null, name: "Mac Studio", scope: "host", targetName: "Mac Studio", release: "run", capacity: 6, used: 5, remaining: 1, required: 2, cause: "capacity" }],
    },
  });
  expect(zhResume.label).toBe("等待恢复");
  expect(zhResume.detail).toContain("交付名额已保留");

  const enUnknown = detailStatus({
    ...base,
    task: task({ workflowState: "awaiting_delivery" }),
    language: "en",
    t: t("en"),
    resourceResume: { kind: "brief_continue", messageId: "m1", phase: "unknown", updatedAt: "t0", unknownSince: "t0", hostName: "Mac Studio", canReconcile: true, blockReason: null },
  });
  expect(enUnknown.label).toBe("Needs verification");
  expect(enUnknown.detail).toContain("auto-resend");
});

it("shows read-only stage resources on Pipeline and reflects non-default weight in stage configuration meta", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
  const readout: Record<string, StageResourceReadoutDto> = {
    stg_1: {
      hostWeight: 2,
      hostName: "Mac Studio",
      hostPoolConfigured: true,
      items: [
        { poolId: "rpl_host", name: "Mac Studio", scope: "host", targetName: "Mac Studio", partitionId: null, release: "run", required: 2, held: 0, source: "host" },
        { poolId: "rpl_deploy", name: "生产部署", scope: "global", targetName: null, partitionId: null, release: "stage", required: 1, held: 1, source: "claim" },
      ],
    },
  };
  await act(async () => {
    view?.render(createElement(LanguageProvider, null, createElement(Pipeline, {
      stages: [stage()], runs: [], currentStageId: "stg_1", currentRunId: null, autoRejectCount: 0,
      reuseStageAgent: false, maxRejects: 3, onResetRejectCount: async () => undefined, resetPending: false,
      onSavePolicy: async () => undefined, readOnly: true, stageResources: readout, resourceWaitActive: true,
    })));
  });
  expect(host.textContent).toContain("阶段资源");
  expect(host.textContent).toContain("生产部署");
  expect(host.textContent).toContain("本机 2 点 · Mac Studio");
  expect(host.textContent).toContain("本机 2 点");
  expect(host.textContent).not.toContain("共享并发键");
});

it("saves hostWeight and explicit resourceClaims from the template editor without legacy concurrency fields", async () => {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  globalThis.fetch = window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ method, path, body });
    if (path === "/api/templates" && method === "GET") return Response.json({ templates: [] });
    if (path === "/api/roles") return Response.json({ roles: [] });
    if (path === "/api/settings/scheduling") {
      return Response.json({
        schedulingPolicy: "continue_current",
        version: 1,
        updatedAt: null,
        resourcePools: [
          { id: "rpl_deploy", name: "生产部署", scope: "global", targetId: null, capacity: 1, release: "stage" },
        ],
      });
    }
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
    const weight3 = [...host.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find((b) => b.textContent?.includes("3 点"));
    weight3?.click();
  });
  await act(async () => {
    const addPoolBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("添加池"));
    addPoolBtn?.click();
  });
  expect(host.querySelector("details.stage-advanced summary")?.textContent).toContain("本机 3 点");
  expect(host.querySelector("details.stage-advanced summary")?.textContent).toContain("声明 1 个池");
  await act(async () => button("创建模板").click());
  const created = calls.find((call) => call.method === "POST" && call.path === "/api/templates");
  const stages = created?.body?.stages as Array<Record<string, unknown>> | undefined;
  expect(stages?.[0]).toMatchObject({ hostWeight: 3, resourceClaims: [{ poolId: "rpl_deploy", cost: 1 }] });
  expect(stages?.[0]).not.toHaveProperty("maxConcurrency");
  expect(stages?.[0]).not.toHaveProperty("concurrencyKey");
});
