// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto } from "@shared/dto/task";
import type { TaskStageDto } from "@shared/dto/workflow";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { Pipeline } from "../client/src/views/detail/pipeline.js";
import { TaskDetail } from "../client/src/views/detail.js";
import { Overview } from "../client/src/views/overview.js";
import { Templates } from "../client/src/views/templates.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession } from "./helpers.js";
import { newId } from "../server/crypto.js";

const opened: Array<Awaited<ReturnType<typeof boot>>> = [];
let view: Root | null = null;
const browserRequest = globalThis.Request;

beforeEach(() => {
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
});

afterEach(async () => {
  api.csrf = null;
  globalThis.Request = browserRequest;
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("task event wait interface", () => {
  it("shows the child-task switch in both languages and only on agent stages", async () => {
    installSessionRequest();
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const connection = await connectionFor(desk, auth);
    route(desk, auth);
    await render(createElement(Templates, { connections: [connection] }));
    await act(async () => { button("新建模板").click(); });
    expect(checkbox("允许阶段 Agent 创建子任务").checked).toBe(false);
    expect(document.body.textContent ?? "").toContain("子任务同样按资源池准入，可能与后续阶段竞争宿主机或共享池容量。");
    await act(async () => { checkbox("允许阶段 Agent 创建子任务").click(); });
    expect(summaryText()).toContain("可创建子任务");
    await act(async () => { setControl("阶段类型", "human_only"); });
    expect(document.body.textContent ?? "").not.toContain("允许阶段 Agent 创建子任务");

    localStorage.setItem(LANGUAGE_STORAGE_KEY, "en");
    await render(createElement(LanguageProvider, null, createElement(Templates, { connections: [connection] })));
    await act(async () => { button("New template").click(); });
    expect(document.body.textContent ?? "").toContain("Allow the stage Agent to create child tasks");
    expect(document.body.textContent ?? "").toContain("Child tasks follow resource-pool admission and can compete with later stages for host or shared pool capacity.");
  });

  it("shows an active stage wait and cancels it from the task detail", async () => {
    installSessionRequest();
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = sessionFor(desk);
    const connection = await connectionFor(desk, auth);
    expect((await desk.app.request(`http://localhost/api/connections/${connection.id}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const project = await (await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "等待界面", defaultConnectionId: connection.id, defaultCwd: "/work/app" }),
    }))).json() as { project: ProjectDto };
    const templateResponse = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "等待模板",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [
          { name: "先做", kind: "agent", position: 0, promptTemplate: "先做", modelCandidates: [{ provider: "omp/test", modeId: null, thinkingOptionId: null }], autoAdvance: true },
          { name: "后做", kind: "agent", position: 1, promptTemplate: "后做", modelCandidates: [{ provider: "omp/test", modeId: null, thinkingOptionId: null }], autoAdvance: true },
        ],
      }),
    }));
    expect(templateResponse.status).toBe(201);
    const template = await templateResponse.json() as { template: { id: string } };
    const upstream = await createTask(desk, auth, project.project.id, "上游任务", template.template.id);
    const waiter = await createTask(desk, auth, project.project.id, "等待任务", template.template.id);
    expect((await desk.app.request(`http://localhost/api/tasks/${upstream}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect((await desk.app.request(`http://localhost/api/tasks/${waiter}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const detail = await (await desk.app.request(`http://localhost/api/tasks/${upstream}`, authed(auth))).json() as {
      stages: Array<{ id: string }>;
    };
    const token = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === waiter)?.options.env?.FOLIO_TOKEN ?? "";
    const waited = await desk.app.request(`http://localhost/api/agent/v1/tasks/${waiter}/stage-wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        reason: "等上游交付",
        conditions: [{ targetTaskId: upstream, targetStageId: detail.stages[0]?.id, eventType: "stage.delivered" }],
      }),
    });
    expect(waited.status).toBe(200);
    route(desk, auth);
    await render(createElement(TaskDetail, {
      taskId: waiter,
      projects: [project.project],
      connections: [connection],
      revision: 1,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }));
    expect(document.body.textContent ?? "").toContain("等上游交付");
    expect(document.body.textContent ?? "").toContain("上游任务");
    expect(document.body.textContent ?? "").toContain("取消等待并继续当前阶段");

    const doomed = await createTask(desk, auth, project.project.id, "会被删除", template.template.id);
    const blockedWaiter = await createTask(desk, auth, project.project.id, "等已删除", template.template.id);
    expect((await desk.app.request(`http://localhost/api/tasks/${doomed}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect((await desk.app.request(`http://localhost/api/tasks/${blockedWaiter}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const doomedDetail = await (await desk.app.request(`http://localhost/api/tasks/${doomed}`, authed(auth))).json() as { stages: Array<{ id: string }> };
    const blockedToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === blockedWaiter)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${blockedWaiter}/stage-wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${blockedToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        conditions: [{ targetTaskId: doomed, targetStageId: doomedDetail.stages[0]?.id, eventType: "stage.delivered" }],
      }),
    })).status).toBe(200);
    expect((await desk.app.request(`http://localhost/api/tasks/${doomed}`, authed(auth, { method: "DELETE" }))).status).toBe(200);
    await render(createElement(TaskDetail, {
      taskId: blockedWaiter,
      projects: [project.project],
      connections: [connection],
      revision: 2,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }));
    const blockedText = document.body.textContent ?? "";
    expect(blockedText).toContain("会被删除");
    expect(blockedText).toContain("这次等待不会完成");
    expect(blockedText).not.toContain("无需人工介入");
    expect(blockedText).not.toContain("前置任务满足解锁条件后会自动启动");
    expect(document.querySelector(".decision-panel")?.textContent ?? "").toContain("取消等待并继续当前阶段");
    const inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: InboxItemDto[] };
    const blockedItem = inbox.items.find((item) => item.taskId === blockedWaiter);
    expect(blockedItem?.reason).toBe("stage_wait_blocked");
    expect(blockedItem?.detail).toContain("会被删除");
    await render(createElement(Overview, {
      projects: [project.project],
      templates: [],
      inbox: blockedItem ? [blockedItem] : [],
      connections: [connection],
      onOpenTask: () => undefined,
      onOpenProject: () => undefined,
      onOpenStatus: () => undefined,
      onOpenAgents: () => undefined,
      onOpenScheduling: () => undefined,
      onNewProject: () => undefined,
      onChanged: () => undefined,
    }));
    const inboxText = document.body.textContent ?? "";
    expect(inboxText).toContain("会被删除");
    expect(document.querySelector("#overview-inbox .inbox-next")).toBeNull();
    expect(inboxText).not.toContain("取消等待并继续当前阶段");
    expect(inboxText).not.toContain("修改依赖或关闭本任务");
    await render(createElement(Pipeline, {
      stages: [stageFixture(true), { ...stageFixture(false), id: "stg_human", kind: "human_only", name: "验收", position: 1 }],
      runs: [],
      currentStageId: "stg_agent",
      currentRunId: null,
      autoRejectCount: 0,
      reuseStageAgent: false,
      maxRejects: 3,
      onResetRejectCount: async () => undefined,
      onSavePolicy: async () => undefined,
    }));
    expect(document.body.textContent ?? "").toContain("创建子任务");
    expect(document.body.textContent ?? "").toContain("允许");
  });
});

function stageFixture(allowAgentSpawnTasks: boolean): TaskStageDto {
  return {
    id: "stg_agent",
    taskId: "tsk_1",
    sourceStageId: null,
    position: 0,
    name: "开发",
    kind: "agent",
    promptTemplate: "",
    connectionId: null,
    cwd: null,
    provider: "omp/test",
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
    allowAgentSpawnTasks,
    allowAgentEditFutureStages: false,
    hostWeight: null,
    resourceClaims: [],
    timeoutSeconds: null,
    timeoutEscalation: null,
    status: "active",
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
  };
}

async function createTask(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string) {
  const response = await desk.app.request("http://localhost/api/tasks", authed(auth, {
    method: "POST",
    body: JSON.stringify({ projectId, title, templateId }),
  }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function connectionFor(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }): Promise<ConnectionDto> {
  const created = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "目录", url: "ws://127.0.0.1:6767/ws" }),
  }));
  expect(created.status).toBe(201);
  return ((await created.json()) as { connection: ConnectionDto }).connection;
}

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

function route(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }) {
  const routed = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathName = raw.startsWith("http") ? new URL(raw).pathname + new URL(raw).search : raw;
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
  installSessionRequest();
}

async function render(node: ReactElement) {
  view?.unmount();
  const host = document.createElement("div");
  document.body.append(host);
  view = createRoot(host);
  await act(async () => {
    view?.render(node);
    // Detail data arrives through a real fetch started by the effect. Fake timers would stall that request.
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

function sessionFor(desk: Awaited<ReturnType<typeof boot>>): { cookie: string; csrf: string } {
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

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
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
  return [...document.querySelectorAll("summary")].map((item) => item.textContent ?? "").join(" ");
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
