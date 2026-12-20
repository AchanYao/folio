// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskStageDto } from "@shared/dto/workflow";
import { api } from "../client/src/lib/api.js";
import { ActivityPanel } from "../client/src/views/detail/activity.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import { Templates } from "../client/src/views/templates.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup } from "./helpers.js";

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

afterEach(async () => {
  api.csrf = null;
  globalThis.Request = browserRequest;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("agent edit task controls", () => {
  it("keeps the template switch off by default, shows it only for agent stages, and saves the checked value", async () => {
    installSessionRequest();
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const connection = await connectionFor(desk, auth);
    const template = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "评审模板",
        catalogConnectionId: connection.id,
        stages: [{
          position: 0,
          name: "评审",
          kind: "agent",
          allowAgentEditTask: false,
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        }],
      }),
    }));
    expect(template.status).toBe(201);
    route(desk, auth);
    await render(createElement(Templates, { connections: [connection] }));
    await act(async () => {
      button("新建模板").click();
    });
    expect(checkbox("允许阶段 Agent 编辑任务需求正文").checked).toBe(false);
    expect(summaryText()).not.toContain("允许改需求");
    await act(async () => {
      checkbox("允许阶段 Agent 编辑任务需求正文").click();
    });
    expect(summaryText()).toContain("允许改需求");
    await act(async () => {
      setControl("阶段类型", "human_only");
    });
    expect(document.body.textContent ?? "").not.toContain("允许阶段 Agent 编辑任务需求正文");
    await act(async () => {
      setControl("阶段类型", "agent");
    });
    expect(checkbox("允许阶段 Agent 编辑任务需求正文").checked).toBe(true);

    await act(async () => {
      buttonContaining("评审模板").click();
    });
    await act(async () => { button("编辑模板").click(); });
    expect(checkbox("允许阶段 Agent 编辑任务需求正文").checked).toBe(false);
    await act(async () => {
      checkbox("允许阶段 Agent 编辑任务需求正文").click();
      button("保存模板").click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const saved = desk.store.templates.listWorkflowTemplates().find((item) => item.name === "评审模板");
    expect(saved).toBeTruthy();
    expect(desk.store.templates.listWorkflowStages(saved?.id ?? "")[0]?.allow_agent_edit_task).toBe(1);
    await act(async () => { button("编辑模板").click(); });
    expect(summaryText()).toContain("允许改需求");
  });

  it("saves the task stage switch and keeps the audit comment's line breaks", async () => {
    const saved: Array<{ allowAgentEditTask: boolean }> = [];
    const stage = taskStage(false);
    await render(createElement(Pipeline, {
      stages: [stage],
      runs: [],
      currentStageId: stage.id,
      currentRunId: null,
      autoRejectCount: 0,
      reuseStageAgent: false,
      maxRejects: 3,
      onResetRejectCount: async () => {},
      onSavePolicy: async (_stageId, body) => {
        saved.push(body);
      },
    }));
    const configDisclosure = document.querySelector<HTMLDetailsElement>(".stage-config-disclosure")!;
    expect(configDisclosure.open).toBe(false);
    await act(async () => { configDisclosure.querySelector("summary")!.click(); });
    await act(async () => { button("编辑策略").click(); });
    expect(checkbox("允许阶段 Agent 编辑任务需求正文").checked).toBe(false);
    await act(async () => {
      checkbox("允许阶段 Agent 编辑任务需求正文").click();
      button("保存阶段策略").click();
    });
    expect(saved.at(-1)?.allowAgentEditTask).toBe(true);

    const body = "【说明】\n改前：\n旧稿全文\n改后：\n新稿全文";
    await render(createElement(ActivityPanel, {
      taskId: "tsk_1",
      comments: [{
        id: "cmt_1",
        taskId: "tsk_1",
        seq: 1,
        ref: "#C1",
        stageRunId: "run_1",
        actorType: "agent",
        actorName: "评审 #1",
        body,
        createdAt: "2026-11-29T00:00:00.000Z",
        kind: "note", status: null, scope: "task", scopeStageId: null, summary: body.slice(0, 200), items: [],
        parentCommentId: null, targetItemId: null, resolvedBy: null, resolvedAt: null, resolvedByCommentId: null, supersededByCommentId: null,
      }],
      activity: [],
      onChanged: () => undefined,
    }));
    const trail = [...document.querySelectorAll("article p")].find((item) => item.textContent?.includes("改前"));
    expect(trail?.textContent).toBe(body);
    expect(trail?.querySelectorAll("br")).toHaveLength(4);
  });
});

function taskStage(allowAgentEditTask: boolean): TaskStageDto {
  return {
    id: "stg_1",
    taskId: "tsk_1",
    sourceStageId: null,
    position: 0,
    name: "评审",
    kind: "agent",
    promptTemplate: "",
    connectionId: null,
    cwd: null,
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
    allowAgentEditTask,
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

async function connectionFor(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<ConnectionDto> {
  const created = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "目录", url: "ws://127.0.0.1:6767/ws" }),
  }));
  expect(created.status).toBe(201);
  return ((await created.json()) as { connection: ConnectionDto }).connection;
}

function route(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const routed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathName = raw.startsWith("http") ? new URL(raw).pathname : raw;
    const headers = new Headers(init?.headers);
    headers.set("cookie", auth.cookie);
    headers.set("origin", "http://localhost");
    headers.set("x-desk-csrf", auth.csrf);
    const response = await desk.app.request(`http://localhost${pathName}`, {
      method: init?.method,
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
  };
  window.fetch = routed;
  globalThis.fetch = routed;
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

async function render(node: ReactElement) {
  view?.unmount();
  const host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(node);
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!(found instanceof HTMLButtonElement)) throw new Error(label);
  return found;
}

function buttonContaining(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  if (!(found instanceof HTMLButtonElement)) throw new Error(label);
  return found;
}

function checkbox(label: string): HTMLInputElement {
  const found = [...document.querySelectorAll("label")].find((item) => item.textContent?.includes(label));
  const input = found?.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error(label);
  return input;
}

function summaryText(): string {
  return document.querySelector("summary")?.textContent ?? "";
}

function setControl(label: string, value: string) {
  const field = [...document.querySelectorAll("label")].find((item) => item.textContent?.includes(label));
  const control = field?.querySelector("input, select, textarea");
  if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)) throw new Error(label);
  const proto = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

function sessionFor(desk: OpenedFolio): { cookie: string; csrf: string } {
  const now = Date.now();
  const csrf = newId("csrf");
  const sessionId = newId("ses");
  desk.store.auth.insertSession({
    id: sessionId,
    csrf,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
  });
  api.csrf = csrf;
  return { cookie: `folio_session=${sessionId}`, csrf };
}
