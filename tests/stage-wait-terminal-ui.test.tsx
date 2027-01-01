// @vitest-environment happy-dom
import { createElement, type ReactElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto } from "@shared/dto/task";
import { newId } from "../server/crypto.js";
import { api } from "../client/src/lib/api";
import { LanguageProvider } from "../client/src/lib/language";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import { TaskDetail } from "../client/src/views/detail";
import { Overview } from "../client/src/views/overview";
import { authed, boot, cleanup, FakeSession } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const browserRequest = globalThis.Request;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  window.localStorage.removeItem(SHEET_LENS_STORAGE_KEY);
  globalThis.Request = browserRequest;
  vi.unstubAllGlobals();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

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

async function render(node: ReactElement, language: "zh-CN" | "en" = "zh-CN") {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  window.localStorage.setItem("folio.interface-language", language);
  window.localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
  await act(async () => {
    root?.render(createElement(LanguageProvider, { key: language, children: node }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

function stubFetch(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, language: "zh-CN" | "en" = "zh-CN") {
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const target = url.startsWith("http") ? new URL(url).pathname + new URL(url).search : url;
      const headers = new Headers(init?.headers);
      headers.set("cookie", auth.cookie);
      headers.set("x-folio-language", language);
      if (init?.method && !["GET", "HEAD"].includes(init.method.toUpperCase())) {
        headers.set("x-desk-csrf", auth.csrf);
        headers.set("origin", "http://localhost");
      }
      const res = await desk.app.request(`http://localhost${target}`, {
        method: init?.method,
        headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    };
}

describe("stage wait task.terminal and blockedReason UI", () => {
  it("renders task.terminal label and distinct bilingual blockedReason messages in TaskDetail and Overview", async () => {
    installSessionRequest();
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = sessionFor(desk);
    const createdConn = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Local", url: "ws://127.0.0.1:6767/ws", password: ["pw", "ui", "test", "123"].join("-") }),
    }));
    expect(createdConn.status).toBe(201);
    const connectionId = ((await createdConn.json()) as { connection: { id: string } }).connection.id;
    expect((await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const project = await (await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "WaitUI", defaultConnectionId: connectionId, defaultCwd: "/work/app" }),
    }))).json() as { project: ProjectDto };
    const template = await (await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Wait",
        catalogConnectionId: connectionId,
        stages: [{
          name: "Do",
          position: 0,
          kind: "agent",
          autoAdvance: true,
          promptTemplate: "Do",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        }],
      }),
    }))).json() as { template: { id: string } };

    const make = async (title: string) => {
      const res = await desk.app.request("http://localhost/api/tasks", authed(auth, {
        method: "POST",
        body: JSON.stringify({ projectId: project.project.id, title, templateId: template.template.id }),
      }));
      return ((await res.json()) as { task: { id: string } }).task.id;
    };

    const targetOpen = await make("目标进行中");
    const waiterTerminal = await make("等待终态");
    const targetDone = await make("已完成目标");
    const waiterDoneBlocked = await make("等关闭受阻");

    for (const id of [targetOpen, waiterTerminal, targetDone, waiterDoneBlocked]) {
      await desk.app.request(`http://localhost/api/tasks/${id}/start`, authed(auth, { method: "POST", body: "{}" }));
    }

    const terminalToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === waiterTerminal)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${waiterTerminal}/stage-wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${terminalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ conditions: [{ targetTaskId: targetOpen, eventType: "task.terminal" }] }),
    })).status).toBe(200);

    const blockedToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === waiterDoneBlocked)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${waiterDoneBlocked}/stage-wait`, {
      method: "POST",
      headers: { authorization: `Bearer ${blockedToken}`, "content-type": "application/json" },
      body: JSON.stringify({ conditions: [{ targetTaskId: targetDone, eventType: "task.closed" }] }),
    })).status).toBe(200);

    const targetDoneToken = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === targetDone)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${targetDone}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${targetDoneToken}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "done" }),
    })).status).toBe(200);
    await desk.bridge.drain();

    const connections = await (await desk.app.request("http://localhost/api/connections", authed(auth))).json() as { connections: [] };
    stubFetch(desk, auth, "zh-CN");
    await render(createElement(TaskDetail, {
      taskId: waiterTerminal,
      projects: [project.project],
      connections: connections.connections,
      revision: 1,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }), "zh-CN");
    expect(document.body.textContent ?? "").toContain("任务完成或关闭");

    await render(createElement(TaskDetail, {
      taskId: waiterDoneBlocked,
      projects: [project.project],
      connections: connections.connections,
      revision: 2,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }), "zh-CN");
    expect(document.body.textContent ?? "").toContain("已完成");
    expect(document.body.textContent ?? "").toContain("不会再发生");
    expect(document.body.textContent ?? "").toContain("取消等待并继续当前阶段");

    const inboxZh = await (await desk.app.request("http://localhost/api/inbox", {
      headers: { cookie: auth.cookie, "x-folio-language": "zh-CN" },
    })).json() as { items: InboxItemDto[] };
    const blockedZh = inboxZh.items.find((item) => item.taskId === waiterDoneBlocked);
    expect(blockedZh?.detail).toContain("已完成");
    await render(createElement(Overview, {
      projects: [project.project],
      templates: [],
      inbox: blockedZh ? [blockedZh] : [],
      connections: connections.connections,
      onOpenTask: () => undefined,
      onOpenProject: () => undefined,
      onOpenStatus: () => undefined,
      onOpenAgents: () => undefined,
      onOpenScheduling: () => undefined,
      onNewProject: () => undefined,
      onChanged: () => undefined,
    }), "zh-CN");
    expect(document.body.textContent ?? "").toContain("已完成");

    // English check
    stubFetch(desk, auth, "en");
    await render(createElement(TaskDetail, {
      taskId: waiterTerminal,
      projects: [project.project],
      connections: connections.connections,
      revision: 3,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }), "en");
    expect(document.body.textContent ?? "").toContain("Task completed or closed");

    await render(createElement(TaskDetail, {
      taskId: waiterDoneBlocked,
      projects: [project.project],
      connections: connections.connections,
      revision: 4,
      onChanged: () => undefined,
      onClose: () => undefined,
      onOpenTask: () => undefined,
    }), "en");
    expect(document.body.textContent ?? "").toContain("already completed");
    expect(document.body.textContent ?? "").toContain("task.closed");
  });
});
