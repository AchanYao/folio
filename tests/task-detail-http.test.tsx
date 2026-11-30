// @vitest-environment happy-dom
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import type { AcceptanceAction } from "../shared/types.js";
import { newId } from "../server/crypto.js";
import type { OpenedDesk } from "../server/open.js";
import { boot, cleanup, FakeSession } from "./helpers.js";
import { seedTaskDetail } from "./task-detail-fixtures.js";

let view: Root | null = null;
let desk: (OpenedDesk & { root: string }) | undefined;
let server: Server | undefined;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  api.csrf = null;
  if (server) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  if (desk) {
    await desk.close();
    await cleanup(desk.root);
    desk = undefined;
  }
});

async function openDeskPage() {
  // happy-dom strips browser-forbidden headers when constructing a Request.
  const BrowserRequest = globalThis.Request;
  vi.stubGlobal("Request", class ServerRequest extends BrowserRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      if (init?.headers) new Headers(init.headers).forEach((value, key) => this.headers.set(key, value));
    }
  });
  const fake = new FakeSession();
  fake.holdWaits = true;
  const opened = desk = await boot({ session: fake });
  const session = { id: newId("ses"), csrf: newId("csrf"), created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() };
  opened.store.insertSession(session);
  const auth = { cookie: `folio_session=${session.id}`, csrf: session.csrf };
  const tasks = await seedTaskDetail(opened, auth);
  // Materialize the adapter's lazy headers/body as a happy-dom Request before Hono routes it.
  const listener = server = createServer(getRequestListener(async (request) => opened.app.fetch(new Request(request.url, {
    method: request.method,
    headers: Object.fromEntries(request.headers),
    body: request.method === "GET" ? undefined : await request.arrayBuffer(),
  })), { overrideGlobalObjects: false })).listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback HTTP port");
  const origin = `http://127.0.0.1:${address.port}`;
  const requests: { method: string; pathname: string; body: unknown; status: number }[] = [];
  const details = new Map<string, { acceptanceAction: AcceptanceAction | null }>();
  // Give the DOM client a same-origin base and session cookie; no API responses are stubbed.
  vi.stubGlobal("fetch", async (pathname: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", auth.cookie);
    headers.set("origin", origin);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    const request = httpRequest(`${origin}${pathname}`, { method, headers: Object.fromEntries(headers), agent: false });
    const pending = once(request, "response");
    request.end(body);
    const [response] = await pending as [IncomingMessage];
    response.setEncoding("utf8");
    let data = "";
    for await (const chunk of response) data += chunk;
    const status = response.statusCode ?? 500;
    requests.push({ method, pathname, body: body ? JSON.parse(body) : null, status });
    if (method === "GET" && /^\/api\/tasks\/[^/]+$/.test(pathname) && status === 200) details.set(pathname, JSON.parse(data));
    return new Response(data, { status });
  });
  await mount();
  return { store: opened.store, tasks, requests, details };
}

async function mount() {
  await act(async () => view?.unmount());
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = view = createRoot(host);
  await act(async () => root.render(createElement(App)));
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
}

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === label);
}

async function click(find: () => HTMLElement | null | undefined) {
  await until(() => expect(find()).toBeTruthy());
  await act(async () => find()!.click());
}

function inboxTask(title: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("#overview-inbox button")]
    .find((row) => row.querySelector(".row-title")?.textContent === title);
}

async function openInboxTask(title: string) {
  await click(() => inboxTask(title));
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(title));
}

async function openBoardTask(task: { id: string; title: string }) {
  await click(() => document.querySelector("nav[aria-label='主导航'] button[aria-label='任务']"));
  await click(() => document.querySelector<HTMLElement>(`[data-task-id="${task.id}"]`));
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(task.title));
}

it("accepts an unstaged task from the inbox and saves only its new title without reopening it", async () => {
  const { store, tasks: { plain }, requests } = await openDeskPage();
  const path = `/api/tasks/${plain.id}`;
  await openInboxTask(plain.title);
  await click(() => button("验收通过"));
  await until(() => expect(requests).toContainEqual({ method: "POST", pathname: `${path}/accept`, body: { expectedRunId: null }, status: 200 }));
  expect(store.getTask(plain.id)?.status).toBe("done");
  await until(() => expect(document.querySelector(".detail [data-kind='done']")?.textContent).toBe("已完成"));

  await click(() => button("属性"));
  await click(() => button("编辑属性"));
  const state = () => document.querySelector<HTMLSelectElement>("select[name='status']")!;
  const statusBeforeSave = state().value;
  const title = "无流程已改标题";
  document.querySelector<HTMLInputElement>("input[name='title']")!.value = title;
  await click(() => button("保存修改"));
  await until(() => expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)).toMatchObject({ status: 200, body: { title } }));
  expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)?.body).not.toHaveProperty("status");
  expect(store.getTask(plain.id)).toMatchObject({ title, status: "done" });
  expect(statusBeforeSave).toBe("done");

  await mount(); // A fresh app, not the form's local state.
  await openBoardTask({ ...plain, title });
  expect(document.querySelector(".detail [data-kind='done']")?.textContent).toBe("已完成");
  await click(() => button("属性"));
  expect(document.querySelector(".read-values")?.textContent).toContain("状态已完成");

  await click(() => button("编辑属性"));
  expect(state().selectedOptions[0]?.disabled).toBe(true);
  await act(async () => {
    state().value = "ready";
    state().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(() => button("保存修改"));
  await until(() => expect(requests.filter((request) => request.method === "PATCH" && request.pathname === path).at(-1)).toMatchObject({ status: 200, body: { status: "ready" } }));
  expect(store.getTask(plain.id)).toMatchObject({ title, status: "ready" });
  await until(() => expect(document.querySelector(".detail [data-kind='ready']")).not.toBeNull());
  await click(() => button("编辑属性"));
  expect(state().querySelector("option[value='done']")).toBeNull();
});

it("closes final human and delivered final agent stages from the inbox using the server's action and run", async () => {
  const { store, tasks, requests, details } = await openDeskPage();
  for (const [task, kind, status] of [
    [tasks.human, "approve_final_stage", "awaiting_review"],
    [tasks.agent, "accept_task", "awaiting_review"],
    [tasks.historical, "accept_task", "in_progress"],
  ] as const) {
    const path = `/api/tasks/${task.id}`;
    expect(store.getTask(task.id)).toMatchObject({ status, workflow_state: "waiting_human" });
    await openInboxTask(task.title);
    expect(details.get(path)?.acceptanceAction).toEqual({ kind, stageId: task.stageId, expectedRunId: task.runId });
    if (task === tasks.agent) {
      // A workflow-managed status must not be echoed into a title-only PATCH either.
      await click(() => button("属性"));
      await click(() => button("编辑属性"));
      const title = "末段代理待验收（已改标题）";
      document.querySelector<HTMLInputElement>("input[name='title']")!.value = title;
      await click(() => button("保存修改"));
      await until(() => expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)).toMatchObject({ status: 200, body: { title } }));
      expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)?.body).not.toHaveProperty("status");
      expect(store.getTask(task.id)).toMatchObject({ title, status });
      await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(title));
    }
    await click(() => button(kind === "approve_final_stage" ? "验收完成" : "验收通过"));
    const pathname = kind === "approve_final_stage" ? `${path}/stages/${task.stageId}/approve` : `${path}/accept`;
    await until(() => expect(requests).toContainEqual(expect.objectContaining({
      method: "POST", pathname, status: 200, body: expect.objectContaining({ expectedRunId: task.runId }),
    })));
    expect(store.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    await until(() => expect(document.querySelector(".detail [data-kind='done']")).not.toBeNull());
    expect(details.get(path)?.acceptanceAction).toBeNull();
    expect(button("验收通过")).toBeUndefined();
    expect(button("验收完成")).toBeUndefined();
    await click(() => document.querySelector("nav[aria-label='主导航'] button[aria-label='总览']"));
    await until(() => {
      expect(document.getElementById("overview-inbox")).not.toBeNull();
      expect(inboxTask(store.getTask(task.id)!.title)).toBeUndefined();
    });
  }
  await openBoardTask(tasks.human);
  await click(() => button("属性"));
  await click(() => button("编辑属性"));
  expect(document.querySelector("select[name='status']")).toBeNull();
});

it("does not offer acceptance when the server supplies no action, including automatic final completion", async () => {
  const { store, tasks, requests, details } = await openDeskPage();
  for (const task of [tasks.auto, tasks.delay]) {
    expect(store.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  }
  await until(() => expect(inboxTask(tasks.human.title)).toBeTruthy());
  expect(inboxTask(tasks.auto.title)).toBeUndefined();
  expect(inboxTask(tasks.delay.title)).toBeUndefined();

  for (const task of [tasks.blocked, tasks.failed, tasks.idle, tasks.middle, tasks.plainBacklog,
    tasks.waitingDependencies, tasks.waitingSlot, tasks.permission, tasks.auto, tasks.delay]) {
    await openBoardTask(task);
    expect(details.get(`/api/tasks/${task.id}`)?.acceptanceAction, task.title).toBeNull();
    expect(button("验收通过"), task.title).toBeUndefined();
    expect(button("验收完成"), task.title).toBeUndefined();
    if (task === tasks.middle) expect(button("通过并推进")?.disabled).toBe(false);
  }
  expect(requests.every((request) => request.method === "GET")).toBe(true);
});
