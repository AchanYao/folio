// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider, LanguageSelect } from "../client/src/lib/language.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import { Templates } from "../client/src/views/templates.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import type { TaskStageDto } from "../shared/dto/workflow.js";
import { boot, cleanup } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
let view: Root | null = null;
const browserRequest = globalThis.Request;

function installSessionRequest() {
  globalThis.Request = class SessionRequest extends browserRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      if (!init?.headers) return;
      new Headers(init.headers).forEach((value, key) => {
        if (this.headers.get(key) == null) this.headers.set(key, value);
      });
    }
  };
}

beforeEach(installSessionRequest);
afterEach(async () => {
  api.csrf = null;
  globalThis.Request = browserRequest;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("reject policy ui", () => {
  async function chooseTemplateLanguage(language: "en" | "zh-CN") {
    const picker = document.querySelector(".language-select") as HTMLSelectElement;
    await act(async () => {
      picker.value = language;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("does not offer a switch to disable agent reject on a template", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const calls: Array<{ method: string; body: Record<string, unknown> | null }> = [];
    const routed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathName = raw.startsWith("http") ? new URL(raw).pathname : raw;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
      calls.push({ method, body });
      return forward(desk, auth, pathName, method, init);
    };
    window.fetch = routed;
    globalThis.fetch = routed;

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    await act(async () => {
      view?.render(createElement(LanguageProvider, null, createElement(LanguageSelect), createElement(Templates, { connections: [] })));
    });
    await act(async () => {
      button("新建模板").click();
    });
    expect(document.body.textContent ?? "").not.toContain("允许阶段 Agent 打回前序阶段");
    expect(document.body.textContent ?? "").not.toContain("不允许打回");
    expect(document.querySelector('[aria-label="模板阶段"] input[type="number"]')).toBeNull();
    expect(control("打回提示阈值").value).toBe("3");
    expect(document.body.textContent).toContain("硬上限 6 次，届时暂停交人工");
    expect(document.body.textContent).not.toMatch(/共用计数|不受限|新启动的 Agent|该模板还未保存/);
    expect(host.querySelector('form a[href$="workflow-templates.zh-CN.md"]')).not.toBeNull();
    expect(host.querySelector('form a[href$="workflow-templates.zh-CN.md#send-back"]')).not.toBeNull();
    expect(control("超限引导提示词")).toBeInstanceOf(HTMLTextAreaElement);
    expect(control("超限引导提示词").getAttribute("placeholder")).toBe("留空用内置英文引导");
    expect(document.body.textContent).not.toContain("留空时使用内置");
    await chooseTemplateLanguage("en");
    expect(control("Send-back guidance threshold").value).toBe("3");
    expect(control("Send-back guidance").getAttribute("placeholder")).toBe("Blank uses built-in English guidance");
    expect(document.body.textContent).not.toMatch(/optional|Leave blank|One count per task|new Agent stages receive guidance/i);
    expect(document.body.textContent).toContain("Hard limit: 6 (pauses for human)");
    expect(host.querySelector('form a[href$="workflow-templates.md"]')).not.toBeNull();
    expect(host.querySelector('form a[href$="workflow-templates.md#send-back"]')).not.toBeNull();
    const reuse = host.querySelector<HTMLInputElement>('input[aria-labelledby="reuse-stage-agent-label"]')!;
    const archiveAgent = host.querySelector<HTMLInputElement>('input[aria-labelledby="archiveAgentOnStageDeliver-label"]')!;
    expect(reuse.hasAttribute("aria-describedby")).toBe(false);
    expect(host.textContent).not.toContain("pending permissions");
    await act(async () => reuse.click());
    expect(host.textContent).toMatch(/stage Agent on re-entry.*if confirmed unavailable.*offline/);
    expect(host.textContent).not.toMatch(/pending permissions|Archived Agents are not reused/);
    await act(async () => archiveAgent.click());
    expect(host.textContent).toContain("Archived Agents are not reused");
    await act(async () => { reuse.click(); archiveAgent.click(); });
    expect(host.textContent).not.toContain("Archived Agents are not reused");
    expect(reuse.hasAttribute("aria-describedby")).toBe(false);
    await act(async () => setControl("Send-back guidance threshold", "21"));
    expect(document.body.textContent).toContain("integer from 1 to 20");
    expect(document.body.textContent).not.toContain("Hard limit: 42");
    await act(async () => setControl("Send-back guidance threshold", "3"));
    expect(document.body.textContent).not.toContain("integer from 1 to 20");
    await chooseTemplateLanguage("zh-CN");

    await act(async () => {
      setControl("阶段类型", "delay");
    });
    expect(control("打回提示阈值").value).toBe("3");
    expect(document.body.textContent ?? "").not.toContain("不允许打回");

    await act(async () => {
      setControl("阶段类型", "human_only");
      setControl("模板名称", "无开关");
      setControl("阶段名称", "验收");
      setControl("打回提示阈值", "21");
    });
    await act(async () => button("创建模板").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("1 到 20 的整数");
    await act(async () => {
      setControl("打回提示阈值", "5");
      setControl("超限引导提示词", "返".repeat(4001));
    });
    await act(async () => button("创建模板").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("不能超过 4000 个字符");
    expect(calls.some(({ method }) => method === "POST")).toBe(false);
    await act(async () => {
      setControl("超限引导提示词", "先确认要验收的字段。");
    });
    expect(document.body.textContent).toContain("硬上限 10 次");
    expect(document.body.textContent ?? "").not.toContain("保存打回策略");
    await act(async () => {
      button("创建模板").click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const created = calls.find((call) => call.method === "POST");
    const stages = created?.body?.stages;
    expect(Array.isArray(stages)).toBe(true);
    if (!Array.isArray(stages)) return;
    const first = stages[0] as { kind?: string; maxRejects?: number; defaultRejectPosition?: number | null };
    expect(created?.body?.maxRejects).toBe(5);
    expect(created?.body?.rejectLimitPrompt).toBe("先确认要验收的字段。");
    expect(first).toMatchObject({ kind: "human_only", defaultRejectPosition: null });
    expect(first).not.toHaveProperty("maxRejects");
    expect(first).not.toHaveProperty("allowAgentReject");
    expect(JSON.stringify(created?.body)).not.toContain("allowAgentReject");
    expect(document.body.textContent).toContain("先确认要验收的字段。");
    expect(document.body.textContent).toContain("硬上限 10 次");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { button("编辑模板").click(); });
    await act(async () => { button("复制").click(); });
    expect(control("模板名称").value).toBe("无开关 副本");
    expect(control("打回提示阈值").value).toBe("5");
    expect(control("超限引导提示词").value).toBe("先确认要验收的字段。");
  });

  it("saves a task stage policy without a reject switch", async () => {
    const saved: Array<{ stageId: string; body: { allowAgentEditTask: boolean } }> = [];
    let resets = 0;
    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(Pipeline, {
        stages: [stage("agent", 1), stage("human_only", 0)],
        runs: [],
        currentStageId: "stg_agent",
        currentRunId: null,
        autoRejectCount: 1,
        reuseStageAgent: false,
        maxRejects: 2,
        onResetRejectCount: async () => { resets += 1; },
        onSavePolicy: async (stageId, body) => {
          saved.push({ stageId, body });
        },
      }));
    });
    expect(document.querySelector(".console-top")?.textContent).toContain("打回次数：已用 1 次（提示阈值 2 / 硬上限 4）");
    await act(async () => { button("重置打回次数").click(); });
    expect(resets).toBe(1);
    expect(document.querySelector("form")).toBeNull();
    const configDisclosure = document.querySelector<HTMLDetailsElement>(".stage-config-disclosure")!;
    expect(configDisclosure.open).toBe(false);
    await act(async () => { configDisclosure.querySelector("summary")!.click(); });
    expect(configDisclosure.open).toBe(true);
    await act(async () => { button("编辑策略").click(); });
    expect(document.querySelectorAll("form input")).toHaveLength(2);
    expect(document.querySelector("form select")).toBeNull();
    await act(async () => { button("取消").click(); });
    expect(saved).toEqual([]);
    await act(async () => { button("编辑策略").click(); });
    expect(document.body.textContent ?? "").not.toContain("允许阶段 Agent 打回前序阶段");
    expect(document.body.textContent ?? "").not.toContain("不允许打回");
    await act(async () => {
      button("保存阶段策略").click();
    });
    expect(saved).toEqual([{ stageId: "stg_agent", body: { allowAgentEditTask: false, allowAgentEditFutureStages: false } }]);
    expect(saved[0]?.body).not.toHaveProperty("allowAgentReject");

    await act(async () => {
      buttonContaining("验收").click();
    });
    expect(document.body.textContent ?? "").not.toContain("保存打回策略");
    expect(document.body.textContent ?? "").not.toContain("自动打回上限");

    await act(async () => {
      view?.render(createElement(Pipeline, {
        stages: [stage("delay", 0)],
        runs: [],
        currentStageId: "stg_delay",
        currentRunId: null,
        autoRejectCount: 0,
        reuseStageAgent: false,
        maxRejects: 2,
        onResetRejectCount: async () => {},
        onSavePolicy: async () => {},
      }));
    });
    expect(document.body.textContent ?? "").not.toContain("保存打回策略");
    expect(document.body.textContent ?? "").not.toContain("不允许打回");
    expect(document.body.textContent ?? "").not.toContain("重置打回次数");
  });
});

function stage(kind: TaskStageDto["kind"], position: number): TaskStageDto {
  const id = kind === "agent" ? "stg_agent" : kind === "delay" ? "stg_delay" : "stg_human";
  return {
    id,
    taskId: "tsk_1",
    sourceStageId: null,
    position,
    name: kind === "agent" ? "审查" : kind === "delay" ? "等待" : "验收",
    kind,
    promptTemplate: "",
    connectionId: null,
    cwd: null,
    provider: null,
    modeId: null,
    thinkingOptionId: null,
    modelCandidates: [],
    isolateWorkspace: false,
    autoAdvance: true,
    delaySeconds: kind === "delay" ? 60 : null,
    waitUntil: null,
    waitUntilTime: null,
    waitTimezone: null,
    defaultRejectPosition: kind === "agent" ? 0 : null,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    maxConcurrency: null,
    concurrencyKey: null,
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "active",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  };
}

function sessionFor(desk: OpenedFolio): { cookie: string; csrf: string } {
  const now = Date.now();
  const sessionId = newId("ses");
  const csrf = newId("csrf");
  desk.store.auth.insertSession({
    id: sessionId,
    csrf,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
  });
  api.csrf = csrf;
  return { cookie: `folio_session=${sessionId}`, csrf };
}

async function forward(desk: OpenedFolio, auth: { cookie: string; csrf: string }, pathName: string, method: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  const response = await desk.app.request(`http://localhost${pathName}`, {
    method,
    headers,
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing button ${label}`);
  return found as HTMLButtonElement;
}

function buttonContaining(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`missing button containing ${label}`);
  return found as HTMLButtonElement;
}

function control(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const fields = [...document.querySelectorAll("label.field")];
  const field = fields.find((item) => item.querySelector(".field-label")?.textContent?.replace(/\*$/, "").trim() === label);
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setControl(label: string, value: string) {
  const found = control(label);
  const prototype = found instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : found instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}
