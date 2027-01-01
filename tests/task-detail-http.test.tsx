// @vitest-environment happy-dom
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { SHEET_LENS_STORAGE_KEY } from "../client/src/lib/sheet-lens.js";
import type { AcceptanceAction, TaskDto } from "../shared/dto/task.js";
import type { StageRunDto } from "../shared/dto/workflow.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, FakeSession } from "./helpers.js";
import { seedFinalAgentHandoff, seedFinalManualAwaitingDelivery, seedNonFinalAwaitingDelivery, seedTaskDetail, type TaskDetailFixtures } from "./task-detail-fixtures.js";

let view: Root | null = null;
let desk: (OpenedFolio & { root: string }) | undefined;
let server: Server | undefined;

afterEach(async () => {
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  vi.restoreAllMocks();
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

async function openDeskPage<T = TaskDetailFixtures>(seed?: (desk: OpenedFolio, auth: { cookie: string; csrf: string }) => Promise<T>) {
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
  opened.store.auth.insertSession(session);
  const auth = { cookie: `folio_session=${session.id}`, csrf: session.csrf };
  const tasks = await (seed ?? seedTaskDetail)(opened, auth) as T;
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
  const details = new Map<string, { task: TaskDto; runs: StageRunDto[]; acceptanceAction: AcceptanceAction | null }>();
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
  localStorage.setItem(SHEET_LENS_STORAGE_KEY, "hybrid");
  await mount();
  return {
    store: opened.store, engine: opened.engine, tasks, requests, details,
    request: (pathname: string, init?: RequestInit) => opened.app.request(`http://localhost${pathname}`, authed(auth, init)),
  };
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

async function selectOption(selector: string, value: string) {
  const field = () => document.querySelector<HTMLSelectElement>(selector);
  await until(() => expect([...field()?.options ?? []].map((option) => option.value)).toContain(value));
  await act(async () => {
    field()!.value = value;
    field()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("confirms the human handoff once, keeps intervention secondary after reopening, and lets the final Agent close", async () => {
  const { tasks: task, requests, details, store, engine } = await openDeskPage(seedFinalAgentHandoff);
  await openBoardTask(task);
  const path = `/api/tasks/${task.id}`;
  expect(details.get(path)?.task.workflowState).toBe("waiting_human");
  await click(() => button("通过并推进"));
  await until(() => expect(details.get(path)?.task.currentStageId).toBe(task.finalStageId));
  const final = details.get(path)!;
  const run = final.runs.find((run) => run.id === final.task.currentRunId)!;
  expect(requests).toContainEqual({ method: "POST", pathname: `${path}/stages/${task.stageId}/approve`, status: 200,
    body: { expectedRunId: task.runId, summary: "" } });
  expect(final.task).toMatchObject({ workflowState: "running", status: "in_progress" });
  expect(run.status).toBe("running");
  expect(final.acceptanceAction).toEqual({ kind: "approve_final_stage", stageId: task.finalStageId, expectedRunId: run.id });
  const panel = () => document.querySelector(".decision-panel")?.textContent;
  await until(() => expect(panel(), `Toast: ${document.querySelector(".feedback")?.textContent}`).toContain("已通过人工验收，已交给「内容归档与复盘」"));
  expect(panel()).toContain("无需再次验收");
  expect(panel()).not.toContain("验收完成");
  expect(document.querySelector(".workflow-controls textarea")).toBeNull();
  expect(document.body.textContent).not.toContain("已提交阶段通过");

  await mount(); // Refresh the detail URL, not component-local state.
  await until(() => expect(button("流程干预")).toBeTruthy());
  expect(panel()).not.toContain("已通过人工验收");
  expect(panel()).toContain("无需再次验收");
  const fetch = vi.spyOn(globalThis, "fetch");
  await click(() => button("流程干预"));
  expect(button("人工完成当前阶段")).toBeTruthy();
  expect(button("打回重做")).toBeTruthy();
  expect(button("关闭任务")).toBeTruthy();
  expect(button("确认打回")).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRestore();
  expect(store.tasks.getTask(task.id)?.current_run_id).toBe(run.id);
  await engine.deliverStage(task.id, run.id, { kind: "agent", name: "归档代理", stageRunId: run.id }, { summary: "归档已交付" });
  await mount();
  await until(() => expect(panel()).toContain("流程已结束，无需处理"));
  expect(store.tasks.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  expect(button("流程干预")).toBeUndefined();
  expect(button("验收通过")).toBeUndefined();
});

it.each(["409", "500", "network", "refresh failed", "unchanged", "already delivered"] as const)("does not announce a final Agent handoff for %s", async (scenario) => {
  const { tasks: task, engine, store, request } = await openDeskPage(seedFinalAgentHandoff);
  await openBoardTask(task);
  const path = `/api/tasks/${task.id}`;
  const fetch = globalThis.fetch;
  const oldDetail = await fetch(path);
  if (scenario === "409") {
    const rerun = await request(`${path}/stages/${task.stageId}/reject`, { method: "POST",
      body: JSON.stringify({ expectedRunId: task.runId, expectedUnreconciled: false, targetStageId: task.stageId, reason: "调整验收范围" }) });
    expect(rerun.status).toBe(200);
  }
  let submitted = false;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === `${path}/stages/${task.stageId}/approve`) {
      submitted = true;
      if (scenario === "500") return new Response(JSON.stringify({ error: { message: "暂不能推进" } }), { status: 500 });
      if (scenario === "network") throw new Error("connection lost");
      if (scenario === "unchanged") return new Response("{}", { status: 200 });
      const response = await fetch(url, init);
      if (scenario === "already delivered") {
        const runId = store.tasks.getTask(task.id)!.current_run_id!;
        await engine.deliverStage(task.id, runId, { kind: "agent", name: "Agent", stageRunId: runId }, { summary: "归档完成" });
      }
      return response;
    }
    if (submitted && url === path && scenario === "refresh failed") return new Response("{}", { status: 503 });
    if (submitted && url === path && scenario === "unchanged") return oldDetail.clone();
    return fetch(url, init);
  });
  await click(() => button("通过并推进"));
  await until(() => {
    expect(submitted).toBe(true);
    expect(document.querySelector(".workflow-controls")?.getAttribute("aria-busy")).toBe("false");
  });
  expect(document.querySelector(".feedback")?.textContent).toBe("");
  expect(document.querySelector(".decision-panel")?.textContent).not.toContain("已通过人工验收");
  if (scenario === "already delivered") expect(document.querySelector(".task-detail-heading [data-kind=done]")).not.toBeNull();
  else expect(document.querySelector(".decision-panel [role=alert]")?.textContent).toBeTruthy();
});

it("confirms a handoff when the revision reload succeeds after the first detail request fails", async () => {
  const { tasks: task, requests } = await openDeskPage(seedFinalAgentHandoff);
  await openBoardTask(task);
  const path = `/api/tasks/${task.id}`;
  const fetch = globalThis.fetch;
  let approved = false;
  let failedReloads = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === path && approved && failedReloads === 0) {
      failedReloads += 1;
      return new Response("{}", { status: 503 });
    }
    const response = await fetch(url, init);
    if (url === `${path}/stages/${task.stageId}/approve` && response.ok) approved = true;
    return response;
  });
  await click(() => button("通过并推进"));
  await until(() => expect(button("流程干预")).toBeTruthy());
  expect(failedReloads).toBe(1);
  expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
  const panel = document.querySelector(".decision-panel")!;
  expect(panel.textContent).toContain("已通过人工验收，已交给「内容归档与复盘」");
  expect(panel.querySelector("[role=alert]")).toBeNull();
});

it.each(["no MCP", "awaiting delivery", "execution error"] as const)("supports manual close and send-back for %s (without implying automatic completion)", async (scenario) => {
  const { tasks: task, store, requests, details } = await openDeskPage((desk, auth) => seedFinalAgentHandoff(desk, auth, scenario !== "no MCP"));
  await openBoardTask(task);
  const path = `/api/tasks/${task.id}`;
  const finalApprove = `${path}/stages/${task.finalStageId}/approve`;
  async function enterFinalStage() {
    await click(() => button("通过并推进"));
    await until(() => expect(details.get(path)?.task.currentStageId).toBe(task.finalStageId));
    const runId = details.get(path)!.task.currentRunId!;
    if (scenario !== "no MCP") {
      const updated_at = new Date().toISOString();
      store.runs.updateStageRun(runId, { status: "awaiting_delivery", error: scenario === "execution error" ? "disk full" : null, updated_at });
      store.tasks.updateTask(task.id, { workflow_state: "awaiting_delivery", updated_at });
      await mount();
    }
    await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain(
      scenario === "no MCP" ? "未注入 Folio MCP" : "流程不会自动推进"));
    if (scenario !== "no MCP") expect(document.querySelector(".decision-panel")?.textContent).not.toContain("未注入 Folio MCP");
    expect(document.querySelector(".decision-panel")?.textContent).not.toMatch(/无需人工介入|无需再次验收|将自动完成/);
    if (scenario === "execution error") expect(document.querySelector(".raw-diagnostic pre")?.textContent).toBe("disk full");
    await click(() => button("流程干预"));
    return runId;
  }
  const rejected = await enterFinalStage();
  await click(() => button("打回重做"));
  expect(button("确认人工完成")).toBeUndefined();
  await selectOption(".reject-form select", task.finalStageId);
  await selectOption(".reject-form select", task.stageId);
  const reason = document.querySelector<HTMLTextAreaElement>(".reject-form textarea")!;
  expect(reason.required).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason, "复核后重做");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(() => button("确认打回"));
  await until(() => expect(button("通过并推进")).toBeTruthy());
  expect(requests).toContainEqual({ method: "POST", pathname: `${path}/stages/${task.finalStageId}/reject`, status: 200,
    body: { expectedRunId: rejected, expectedUnreconciled: false, reason: "复核后重做", targetStageId: task.stageId } });
  expect(store.tasks.getTask(task.id)).toMatchObject({ auto_reject_count: 1, current_stage_id: task.stageId });
  expect(store.collaboration.listComments(task.id).some((comment) => comment.body === "复核后重做")).toBe(true);

  const finished = await enterFinalStage();
  expect(finished).not.toBe(rejected);
  await click(() => button("人工完成当前阶段"));
  expect(document.querySelector(".decision-panel")?.textContent).toContain("直接结单");
  expect(button("确认打回")).toBeUndefined();
  expect(requests.some((entry) => entry.pathname === finalApprove && entry.method === "POST")).toBe(false);
  const summary = document.querySelector<HTMLTextAreaElement>(".workflow-controls .workflow-summary")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(summary, "人工交付归档");
    summary.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(() => button("确认人工完成"));
  await until(() => expect(document.querySelector(".task-detail-heading [data-kind=done]")).not.toBeNull());
  expect(requests).toContainEqual({ method: "POST", pathname: finalApprove, status: 200,
    body: { expectedRunId: finished, summary: "人工交付归档" } });
  expect(store.tasks.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
});

it.each([false, true] as const)("names both follow-ups when a non-final stage stops with Folio MCP injection %s", async (inject) => {
  const { tasks } = await openDeskPage((desk, auth) => seedNonFinalAwaitingDelivery(desk, auth, inject));
  await openBoardTask(tasks);
  const detail = () => document.querySelector(".decision-panel > p")?.textContent ?? "";
  expect(button("通过并推进")).toBeUndefined();
  expect(button("打回重做")).toBeTruthy();
  await click(() => button("流程干预"));
  expect(button("通过并推进")).toBeTruthy();
  if (inject) {
    expect(detail()).toContain("可在 Paseo 继续对话，让 Agent 交付。");
    expect(document.querySelector(".decision-panel")?.textContent).not.toContain("未注入 Folio MCP");
    return;
  }
  expect(detail()).toContain("当前宿主机未注入 Folio MCP");
  expect(detail()).toContain("通过并推进");
  expect(detail()).toContain("流程干预");
  expect(detail()).toContain("打回重做");
  expect(detail()).toContain("Paseo");
  expect(detail()).not.toContain("让 Agent 交付");
  await chooseLanguage("en", railFooter());
  expect(detail()).toContain("does not inject Folio MCP");
  expect(detail()).toContain("Workflow actions");
  expect(detail()).toContain("Approve & advance");
  expect(detail()).toContain("Send back");
  expect(detail()).toContain("Paseo");
  expect(detail()).not.toMatch(/\p{Script=Han}/u);
  expect(button("Approve & advance")).toBeTruthy();
  expect(button("Send back")).toBeTruthy();
});

it.each([false, true] as const)("names the real final acceptance action when Folio MCP injection is %s", async (inject) => {
  const { tasks } = await openDeskPage((desk, auth) => seedFinalManualAwaitingDelivery(desk, auth, inject));
  await openBoardTask(tasks);
  const detail = () => document.querySelector(".decision-panel > p")?.textContent ?? "";
  expect(button("验收完成")).toBeTruthy();
  expect(button("打回重做")).toBeTruthy();
  expect(button("通过并推进")).toBeUndefined();
  if (inject) {
    expect(detail()).toContain("可在 Paseo 继续对话，让 Agent 交付。");
    expect(detail()).not.toContain("未注入 Folio MCP");
    expect(detail()).not.toContain("通过并推进");
    return;
  }
  expect(detail()).toContain("当前宿主机未注入 Folio MCP");
  expect(detail()).toContain("验收完成");
  expect(detail()).toContain("打回");
  expect(detail()).toContain("Paseo");
  expect(detail()).not.toContain("通过并推进");
  expect(detail()).not.toContain("让 Agent 交付");
  await chooseLanguage("en", railFooter());
  expect(detail()).toContain("does not inject Folio MCP");
  expect(detail()).toContain("Accept");
  expect(detail()).toContain("Send back");
  expect(detail()).not.toContain("Approve & advance");
  expect(detail()).not.toMatch(/\p{Script=Han}/u);
  expect(button("Accept")).toBeTruthy();
  expect(button("Approve & advance")).toBeUndefined();
  expect(button("Send back")).toBeTruthy();
});

it.each(["disconnected", "blocked", "failed", "unreconciled", "parked", "stale reject", "stale approval"] as const)("honors final Agent recovery and conflict guards: %s", async (scenario) => {
  const { tasks: task, store, requests, details, request } = await openDeskPage(seedFinalAgentHandoff);
  await openBoardTask(task);
  const path = `/api/tasks/${task.id}`;
  await click(() => button("通过并推进"));
  await until(() => expect(button("流程干预")).toBeTruthy());
  const runId = details.get(path)!.task.currentRunId!;
  const updated_at = new Date().toISOString();
  if (scenario === "failed") {
    store.runs.updateStageRun(runId, { status: "error", error: "disk full", finished_at: updated_at, updated_at });
    store.tasks.updateTask(task.id, { status: "blocked", workflow_state: "failed", updated_at });
  }
  if (scenario === "blocked" || scenario === "disconnected") store.tasks.updateTask(task.id, { status: "blocked", workflow_state: "blocked", updated_at });
  if (scenario === "disconnected") store.runs.updateStageRun(runId, { paseo_unreachable_at: updated_at, updated_at });
  if (scenario === "unreconciled") {
    store.runs.updateStageRun(runId, { status: "starting", spawn_nonce: "preview_nonce", unreconciled_nonce: "preview_nonce", updated_at });
  }
  if (scenario === "parked") {
    store.runs.updateStageRun(runId, { status: "waiting_human", auto_reject_parked: 1, updated_at });
    store.tasks.updateTask(task.id, { workflow_state: "waiting_human", updated_at });
  }
  await mount();
  await until(() => expect(button("流程干预")).toBeTruthy());
  if (scenario === "disconnected") {
    expect(button("流程干预")?.disabled).toBe(false);
    await click(() => button("流程干预"));
    expect(button("打回重做")?.disabled).toBe(true);
    expect(button("验收完成")).toBeUndefined();
    expect(button("关闭任务")?.disabled).toBe(false);
  } else {
    await click(() => button("流程干预"));
    expect(button("打回重做")).toBeTruthy();
  }
  if (scenario === "disconnected" || scenario === "blocked" || scenario === "failed") {
    expect(details.get(path)?.acceptanceAction).toBeNull();
    expect(button("人工完成当前阶段")).toBeUndefined();
  } else expect(button("人工完成当前阶段")).toBeTruthy();
  const panel = document.querySelector(".decision-panel")!;
  if (scenario === "unreconciled") expect(panel.textContent).toContain("请先在 Paseo 核实远端是否已启动");
  if (scenario === "parked") expect(panel.textContent).toContain("仍需人工介入");
  if (!scenario.startsWith("stale")) {
    expect(panel.textContent).not.toContain("无需再次验收");
    expect(requests.filter(({ method }) => method === "POST")).toHaveLength(1);
    return;
  }
  const approve = scenario === "stale approval";
  await click(() => button(approve ? "人工完成当前阶段" : "打回重做"));
  if (approve) {
    const rerun = await request(`${path}/stages/${task.finalStageId}/reject`, { method: "POST",
      body: JSON.stringify({ expectedRunId: runId, expectedUnreconciled: false, targetStageId: task.stageId, reason: "另一处已打回" }) });
    expect(rerun.status).toBe(200);
  } else {
    const reason = document.querySelector<HTMLTextAreaElement>(".reject-form textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason, "旧对账状态下的打回理由");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    store.runs.updateStageRun(runId, { status: "starting", spawn_nonce: "new_nonce", unreconciled_nonce: "new_nonce", updated_at });
  }
  await click(() => button(approve ? "确认人工完成" : "确认打回"));
  await until(() => expect(panel.querySelector("[role=alert]")?.textContent).toContain("已重新读取当前状态"));
  const pathname = `${path}/stages/${task.finalStageId}/${approve ? "approve" : "reject"}`;
  expect(requests).toContainEqual(expect.objectContaining({ method: "POST", pathname, status: 409, body: expect.objectContaining({ expectedRunId: runId }) }));
  expect(panel.querySelector("[role=alert]")?.textContent).toContain(approve ? "不是当前阶段" : "对账状态已变化");
  if (!approve) expect(panel.textContent).toContain("原打回草稿已清除");
  expect(button(approve ? "确认人工完成" : "确认打回")).toBeUndefined();
  expect(document.querySelector(".feedback")?.textContent).toBe("");
  expect(store.tasks.getTask(task.id)).toMatchObject({ auto_reject_count: approve ? 1 : 0, current_stage_id: approve ? task.stageId : task.finalStageId });
});

it("creates an incoming link, loads only the selected upstream stages, and edits the unlock point from both ends", async () => {
  window.history.replaceState(null, "", "/tasks");
  const { store, tasks, requests } = await openDeskPage();
  await openBoardTask(tasks.idle);
  await openDossierTab("links");
  await selectOption(".links-panel form select[name='relation']", "blocks_incoming");
  const target = ".links-panel form select[required]";
  // Hold the first real response until after the second upstream is selected.
  const fetch = globalThis.fetch;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const response = await fetch(path, init);
    if (path === `/api/tasks/${tasks.human.id}/stages`) await gate;
    return response;
  });
  await selectOption(target, tasks.human.id);
  expect(button("添加关联")?.disabled).toBe(true);
  await selectOption(target, tasks.middle.id);
  const createUnlock = ".links-panel form select[name='unlockStageId']";
  const stageId = store.workflow.listTaskStages(tasks.middle.id)[1]!.id;
  await selectOption(createUnlock, stageId);
  await act(async () => release());
  expect(document.querySelector<HTMLSelectElement>(createUnlock)?.value).toBe(stageId);
  await click(() => button("添加关联"));
  await until(() => expect(button("关联 (1)")).toBeTruthy());
  expect(store.tasks.getTask(tasks.idle.id)?.workflow_state).toBe("idle");
  expect(requests).toContainEqual(expect.objectContaining({ method: "POST", status: 201,
    body: { direction: "incoming", relation: "blocks", targetTaskId: tasks.middle.id, unlockStageId: stageId } }));
  const edit = ".links-panel article select[name='unlockStageId']";
  await selectOption(edit, "");
  await until(() => expect(document.querySelector(".links-panel article > .tiny")?.textContent).toBe("整单完成解锁"));
  await click(() => button(tasks.middle.title));
  await openDossierTab("links");
  await until(() => expect(button("关联 (1)")).toBeTruthy());
  await selectOption(edit, stageId);
  await until(() => expect(document.querySelector(".links-panel article > .tiny")?.textContent).toBe("交付「收尾」即解锁"));
  await selectOption(".links-panel article select:not([name='unlockStageId'])", "relates_to");
  await until(() => expect(document.querySelector(edit)).toBeNull());
  await selectOption(".links-panel article select", "blocks");
  await until(() => expect(document.querySelector<HTMLSelectElement>(edit)?.value).toBe(""));
});

it("finds waiting tasks in both views and explains only unmet dependencies without opening the Links tab", async () => {
  window.history.replaceState(null, "", "/tasks");
  const { store, tasks, requests } = await openDeskPage();
  const target = tasks.waitingDependencies.id;
  for (const [i, [source, stageId]] of ([[tasks.middle.id, tasks.middle.stageId], [tasks.auto.id, tasks.auto.stageId], [tasks.plainBacklog.id, null]] as const).entries()) {
    store.tasks.insertTaskLink({ id: newId("lnk"), source_task_id: source, target_task_id: target, relation: "blocks", unlock_stage_id: stageId, created_by: "测试", created_at: new Date(i).toISOString() });
  }
  await click(() => document.querySelector(".toolbar button[aria-pressed='false']"));
  const row = () => document.querySelector(`[data-task-id='${target}']`);
  await until(() => expect(row()?.textContent).toContain("等：中间人工阶段 · 人工验收"));
  expect(row()?.textContent).toContain("等 2 项");
  expect(requests.some(({ pathname }) => pathname.includes("workflowState=waiting_dependencies"))).toBe(true);
  expect(document.querySelectorAll(".task-card")).toHaveLength(1);
  await click(() => button("列表"));
  await until(() => expect(row()?.tagName).toBe("TR"));
  expect(row()?.textContent).toContain("等：中间人工阶段 · 人工验收");
  await click(() => row() as HTMLElement);
  await openDossierTab("overview");
  await until(() => expect(button("关联 (3)")).toBeTruthy());
  const panel = document.querySelector(".decision-panel")!;
  expect(panel.textContent).toContain("交付「人工验收」即解锁");
  expect(panel.textContent).toContain("整单完成解锁");
  expect(panel.textContent).not.toContain(tasks.auto.title);
  await chooseLanguage("en", railFooter());
  expect(button("Links (3)")).toBeTruthy();
  expect(panel.textContent).toContain("Unlocked when the task completes");
  await click(() => button(tasks.middle.title));
  await until(() => expect(window.location.pathname).toBe(`/tasks/${tasks.middle.id}`));
  await click(() => button("Back to tasks"));
  await until(() => expect(document.querySelectorAll(".list tbody tr")).toHaveLength(1));
  await click(() => document.querySelector(".filter-bar .chip-remove"));
  await until(() => expect(document.querySelectorAll(".list tbody tr").length).toBeGreaterThan(1));
});

const CJK_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LANGUAGE_PICKER = ".language-select, [aria-label='界面语言'], [aria-label='Language']";

function languagePicker(scope: ParentNode): HTMLSelectElement {
  const select = scope.querySelector<HTMLSelectElement>("select[aria-label='界面语言'], select[aria-label='Language']");
  if (!select) throw new Error("Missing language selector");
  return select;
}

async function openManage() {
  let pop = document.querySelector<HTMLElement>(".hz-popover.manage-pop");
  if (!pop) {
    await click(() => document.querySelector(".hz-manage"));
    pop = document.querySelector<HTMLElement>(".hz-popover.manage-pop");
  }
  if (!pop) throw new Error("Missing manage popover");
  return pop;
}

async function closeManage() {
  if (document.querySelector(".hz-popover.manage-pop")) await click(() => document.querySelector(".hz-manage"));
}

async function chooseLanguage(next: "zh-CN" | "en", _scope?: ParentNode) {
  const opened = !document.querySelector(".hz-popover.manage-pop");
  const select = languagePicker(await openManage());
  expect([...select.options].map((option) => option.text)).toEqual(["简体中文", "English"]);
  await act(async () => {
    select.value = next;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  if (opened) await closeManage();
  expect(document.documentElement.lang).toBe(next);
}

function railFooter(): HTMLElement {
  const pop = document.querySelector<HTMLElement>(".hz-popover.manage-pop");
  const horizonNode = document.querySelector<HTMLElement>(".horizon");
  if (pop) return pop;
  if (horizonNode) return horizonNode;
  throw new Error("Missing horizon shell");
}

function openDialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>("[role='dialog']");
  if (!node) throw new Error("Missing dialog");
  return node;
}

async function expectOnlyManagePicker(label?: string) {
  const select = languagePicker(await openManage());
  expect([...document.querySelectorAll(LANGUAGE_PICKER)]).toEqual([select]);
  if (label) expect(select.getAttribute("aria-label")).toBe(label);
  await closeManage();
}

function expectDialogWithoutPicker() {
  expect(openDialog().querySelector(`${LANGUAGE_PICKER}, .dialog-language`)).toBeNull();
}

it("closes a live task with an honest Paseo notice and retains its history on reload", async () => {
  const { tasks, details, requests } = await openDeskPage();
  await click(() => document.querySelector<HTMLElement>(`[data-task-id="${tasks.unreachable.id}"]`) ?? [...document.querySelectorAll<HTMLButtonElement>(".row-link")].find((item) => item.querySelector(".row-title")?.textContent === tasks.unreachable.title));
  expect(button("关闭任务")).toBeUndefined();
  await click(() => button("流程干预"));
  await click(() => button("关闭任务"));
  expect(openDialog().textContent).toContain("不会自动停止外部 Paseo Agent");
  const reason = openDialog().querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason, "第三方更新已覆盖需求");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(() => button("确认关闭"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("第三方更新已覆盖需求"));
  expect(requests).toContainEqual({ method: "POST", pathname: `/api/tasks/${tasks.unreachable.id}/close`, body: { expectedRunId: tasks.unreachable.runId, reason: "第三方更新已覆盖需求" }, status: 200 });
  await mount();
  await until(() => expect(document.querySelector(".task-detail-heading [data-kind=closed]")?.textContent).toBe("已关闭"));
  expect(details.get(`/api/tasks/${tasks.unreachable.id}`)?.acceptanceAction).toBeNull();
  expect(document.querySelector(".decision-panel")?.textContent).toContain("外部 Paseo Agent 未自动停止");
  expect(button("关闭任务")).toBeUndefined();
  expect(button("打回")).toBeUndefined();
  await openDossierTab("props");
  expect(document.querySelector(".history-run")?.textContent).toContain("取消");
  await chooseLanguage("en", railFooter());
  expect(document.querySelector(".task-detail-heading [data-kind=closed]")?.textContent).toBe("Closed");
  expect(document.querySelector(".decision-panel")?.textContent).toContain("第三方更新已覆盖需求");
});

it("explains configured Workspace cleanup in both languages before and after closing", async () => {
  const { tasks, store } = await openDeskPage();
  const task = tasks.unreachable;
  store.tasks.updateTask(task.id, { archive_workspace_on_workflow_complete: 1, updated_at: store.tasks.getTask(task.id)!.updated_at });
  await openBoardTask(task);
  await click(() => button("流程干预"));
  await click(() => button("关闭任务"));
  expect(openDialog().textContent).toContain("Agent 与终端");
  expect(openDialog().textContent).toContain("未提交改动");
  expect(openDialog().textContent).not.toContain("不会自动停止外部 Paseo Agent");
  await click(() => button("取消"));
  await chooseLanguage("en", railFooter());
  await click(() => button("Close task"));
  expect(openDialog().textContent).toContain("Agents and terminals");
  await act(async () => setTextarea(openDialog().querySelector<HTMLTextAreaElement>("textarea")!, "Keep the decision"));
  await click(() => button("Confirm close"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("Keep the decision"));
  await mount();
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("See Properties → Activity log"));
  expect(document.querySelector(".decision-panel")?.textContent).not.toContain("was not stopped automatically");
  await chooseLanguage("zh-CN", railFooter());
  expect(document.querySelector(".decision-panel")?.textContent).toContain("属性 → 活动记录");
  expect(document.querySelector(".decision-panel")?.textContent).not.toContain("已归档");
});

it("shows the newly posted comment directly in the purified comments tab", async () => {
  const { tasks, store, requests } = await openDeskPage();
  const { id } = tasks.unreachable;
  await openBoardTask(tasks.unreachable);
  expect(document.querySelector(".seg")).toBeNull();
  const field = document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
  const text = "纯评论页发出的新评论";
  await act(async () => setTextarea(field, text));
  const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(async () => field.dispatchEvent(plainEnter));
  expect(plainEnter.defaultPrevented).toBe(false);
  expect(requests.filter((entry) => entry.method === "POST" && entry.pathname === `/api/tasks/${id}/comments`)).toHaveLength(0);
  await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })));
  await until(() => expect(requests).toContainEqual({
    method: "POST", pathname: `/api/tasks/${id}/comments`, status: 201,
    body: { body: text, submissionId: expect.any(String) },
  }));
  await until(() => expect(document.querySelector(".activity > .activity-group:last-child > .activity-entry:last-child")?.textContent ?? "").toContain(text));
  expect(field.value).toBe("");
  expect(store.collaboration.listComments(id).filter((comment) => comment.body === text)).toHaveLength(1);
});

it("posts inline mention offsets and renders the saved mention range", async () => {
  const { tasks, store, requests } = await openDeskPage();
  const { id, stageId } = tasks.unreachable;
  const stage = store.workflow.listTaskStages(id).find((row) => row.id === stageId)!;
  const label = `@#${stage.position + 1} ${stage.name}`;
  const body = `Note ${label}`;
  await openBoardTask(tasks.unreachable);
  const field = document.querySelector<HTMLTextAreaElement>(".comment-composer textarea")!;
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "Note @");
    field.setSelectionRange(7, 7);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await until(() => expect(document.querySelector(`[role="option"][data-stage-id="${stageId}"]`)).not.toBeNull());
  await click(() => document.querySelector<HTMLButtonElement>(`[role="option"][data-stage-id="${stageId}"]`));
  expect(field.value).toBe(body);

  await click(() => button("发送备忘"));
  await until(() => expect(requests).toContainEqual({
    method: "POST", pathname: `/api/tasks/${id}/comments`, status: 201,
    body: {
      body, notifyStageIds: [stageId], submissionId: expect.any(String),
      mentions: [{ stageId, label, start: 5, end: 5 + label.length }],
    },
  }));
  await until(() => expect(document.querySelector(`.activity-markdown [data-stage-id="${stageId}"]`)?.textContent).toBe(label));
});

it("hides the composer and comment actions after close while keeping the history read-only", async () => {
  const { tasks, store, requests } = await openDeskPage();
  const { id } = tasks.unreachable;
  const commentsPath = `/api/tasks/${id}/comments`;
  const original = "立项记录 · Original scoping note";
  await openBoardTask(tasks.unreachable);
  await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea")!, original));
  await click(() => button("发送备忘"));
  await until(() => expect(document.querySelector(".activity")?.textContent).toContain(original));
  expect(requests).toContainEqual({
    method: "POST", pathname: commentsPath, status: 201,
    body: { body: original, submissionId: expect.any(String) },
  });
  const commentPath = `${commentsPath}/${store.collaboration.listComments(id).find((row) => row.body === original)!.id}`;
  const actions = ".activity button[aria-label='编辑评论'], .activity button[aria-label='删除评论']";
  expect(document.querySelectorAll(actions)).toHaveLength(0);

  await click(() => button("流程干预"));
  await click(() => button("关闭任务"));
  await act(async () => setTextarea(openDialog().querySelector<HTMLTextAreaElement>("textarea")!, "立项评估无需做"));
  await click(() => button("确认关闭"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("立项评估无需做"));
  await mount();
  await until(() => expect(document.querySelector(".activity")?.textContent).toContain(original));
  expect.soft(document.querySelectorAll(actions)).toHaveLength(0);
  expect.soft(document.querySelector(".comment-composer")).toBeNull();
  expect.soft(document.querySelector(".activity textarea")).toBeNull();
  expect.soft(document.querySelector("fieldset.activity-panel")?.getAttribute("data-read-only")).toBe("true");
  expect.soft(button("发送备忘")).toBeUndefined();

  await expect.soft(api.request(commentsPath, { method: "POST", body: JSON.stringify({ body: "补记 · Follow-up after closure" }) }))
    .rejects.toMatchObject({ status: 409, code: "task_closed" });
  await expect.soft(api.request(commentPath, { method: "PATCH", body: JSON.stringify({ body: "changed after close" }) }))
    .rejects.toMatchObject({ status: 409, code: "task_closed" });
  await expect.soft(api.request(commentPath, { method: "DELETE" })).rejects.toMatchObject({ status: 409, code: "task_closed" });
  expect(store.collaboration.listComments(id).map((comment) => comment.body)).toEqual([original]);
});

it("keeps an unsent detail comment while Manage opens and the language changes", async () => {
  const { tasks, requests } = await openDeskPage();
  await openBoardTask(tasks.unreachable);
  const draftBox = () => document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea");
  await until(() => expect(draftBox()).not.toBeNull());
  await act(async () => setTextarea(draftBox()!, "仅保留为草稿"));
  const pathname = window.location.pathname;
  const requestMark = requests.length;
  await openManage();
  await closeManage();
  await chooseLanguage("en", railFooter());
  await openManage();
  expect(document.querySelectorAll(".horizon .appearance-trigger")).toHaveLength(1);
  await closeManage();
  expect(window.location.pathname).toBe(pathname);
  expect(draftBox()?.value).toBe("仅保留为草稿");
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("keeps old attachments visible and downloadable when a client tries to delete them after close", async () => {
  const { tasks, request } = await openDeskPage();
  const { id } = tasks.unreachable;
  const attachmentsPath = `/api/tasks/${id}/attachments`;
  const filename = "closure-history.txt";
  const content = "Original attachment bytes\n";
  const form = new FormData();
  form.set("file", new File([content], filename, { type: "text/plain" }));
  const uploaded = await request(attachmentsPath, { method: "POST", body: form });
  expect(uploaded.status).toBe(201);
  const { attachment } = await uploaded.json();
  const path = `${attachmentsPath}/${attachment.id}`;

  await openBoardTask(tasks.unreachable);
  await click(() => button("流程干预"));
  await click(() => button("关闭任务"));
  await act(async () => setTextarea(openDialog().querySelector<HTMLTextAreaElement>("textarea")!, "保留原始附件"));
  await click(() => button("确认关闭"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("保留原始附件"));
  await mount();
  await openDossierTab("files");
  await until(() => expect(document.querySelector(".file-row")?.textContent).toContain(filename));
  const actions = [...document.querySelectorAll(".file-row button")].map((node) => node.textContent);
  expect(actions).toContain("下载");
  expect(actions).not.toContain("删除");

  await expect.soft(api.request(path, { method: "DELETE" })).rejects.toMatchObject({ status: 409, code: "task_closed" });
  const download = await request(path);
  expect.soft(download.status).toBe(200);
  expect.soft(await download.text()).toBe(content);
  const reloaded = await (await request(`/api/tasks/${id}`)).json();
  expect(reloaded.attachments).toContainEqual(attachment);
});

type DetailChrome = {
  tabs: string[];
  caption: string;
  status: string;
  actions: string[];
  fields: string[];
  decisionLabel: string;
};

function detailChrome(): DetailChrome {
  const text = (selector: string) => document.querySelector(selector)?.textContent?.trim() ?? "";
  return {
    tabs: [...document.querySelectorAll<HTMLButtonElement>(".tabs button")].map((node) => node.textContent?.trim() ?? ""),
    caption: text(".decision-caption"),
    status: text(".chips .chip[data-kind]"),
    actions: [...document.querySelectorAll<HTMLButtonElement>(".workflow-controls button")].map((node) => node.textContent?.trim() ?? ""),
    fields: [...document.querySelectorAll(".workflow-controls .field-label")].map((node) => node.textContent?.trim() ?? ""),
    decisionLabel: text(".console-index button[aria-current='step'] small"),
  };
}

function expectEnglishChrome(tabCount: number) {
  const chrome = detailChrome();
  expect(chrome.tabs).toHaveLength(tabCount);
  for (const value of [...chrome.tabs, chrome.caption, chrome.status, ...chrome.actions, ...chrome.fields, chrome.decisionLabel]) {
    expect(value).not.toMatch(CJK_TEXT);
  }
  expect(document.querySelector(".decision-panel")?.getAttribute("aria-label")).not.toMatch(CJK_TEXT);
  for (const note of document.querySelectorAll(".decision-panel .note")) {
    expect(note.textContent ?? "").not.toMatch(CJK_TEXT);
  }
}

function setTextarea(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) throw new Error("Missing textarea value setter");
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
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
  await click(() => document.querySelector(".hz-nav-tasks"));
  await click(() => document.querySelector<HTMLElement>(`[data-task-id="${task.id}"]`));
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(task.title));
}

const bodyDescription = "说明 Original brief\n\n  第二段 <plain text>\n" + "Identifier".repeat(240);
const bodyCriteria = "验收 Original criteria\n1. 第一项\n2. 第二项";
const checklistText = ["1. 验收 Original criteria", "2. 第一项", "3. 第二项"];

async function openDossierTab(tab: "overview" | "files" | "links" | "props") {
  if (!document.querySelector(".dossier-pane")) {
    await click(() => document.querySelector<HTMLButtonElement>('[data-dossier-toggle="true"]'));
  }
  await click(() => document.querySelector<HTMLButtonElement>(`[data-dossier-tab="${tab}"]`));
}

function detailBodySections(description: string, hasChecklist: boolean, lang: "zh-CN" | "en" = "zh-CN") {
  const body = document.querySelector('[data-dossier-panel="overview"]');
  expect([...body?.querySelectorAll(".dossier-block h3, .acceptance-checklist h3") ?? []].map((heading) => heading.textContent)).toEqual([
    ...(description ? [lang === "en" ? "Description" : "说明"] : []),
    ...(hasChecklist ? [lang === "en" ? "Acceptance checklist" : "逐条验收核对清单"] : []),
  ]);
  expect(body?.querySelector(".dossier-block > p")?.textContent ?? "").toBe(description);
  expect([...body?.querySelectorAll(".acceptance-check-text") ?? []].map((line) => line.textContent)).toEqual(hasChecklist ? checklistText : []);
  expect(body?.querySelectorAll('input[type="checkbox"]').length ?? 0).toBe(hasChecklist ? checklistText.length : 0);
}

it("shows the original task body by default and omits blank fields", async () => {
  const { store, tasks: { mixed, plainBacklog, idle, auto }, requests } = await openDeskPage();
  const cases = [
    [mixed, bodyDescription, bodyCriteria, true],
    [plainBacklog, bodyDescription, " \n ", false],
    [idle, "", bodyCriteria, true],
    [auto, "\n\t", "", false],
  ] as const;
  for (const [task, description, acceptance_criteria, hasChecklist] of cases) {
    store.tasks.updateTask(task.id, { description, acceptance_criteria, updated_at: new Date().toISOString() });
    await openBoardTask(task);
    expect(document.querySelector(".detail.sheet-paper")?.getAttribute("data-sheet-lens")).toBe("hybrid");
    await openDossierTab("overview");
    detailBodySections(description.trim() ? description : "", hasChecklist);
    expect(store.tasks.getTask(task.id)?.acceptance_criteria).toBe(acceptance_criteria);
    expect(document.querySelector(".detail form [name='description']")).toBeNull();
  }
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("updates the visible task body as soon as the properties edit is saved", async () => {
  const { tasks: { mixed }, requests } = await openDeskPage();
  await openBoardTask(mixed);
  await openDossierTab("props");
  await click(() => button("编辑属性"));
  await act(async () => {
    setTextarea(document.querySelector<HTMLTextAreaElement>("textarea[name='description']")!, bodyDescription);
    setTextarea(document.querySelector<HTMLTextAreaElement>("textarea[name='acceptanceCriteria']")!, bodyCriteria);
  });
  await click(() => button("保存修改"));
  await until(() => expect(document.querySelector(".detail form [name='description']")).toBeNull());
  expect(document.querySelector('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");
  await openDossierTab("overview");
  await until(() => detailBodySections(bodyDescription, true));
  expect(requests.filter(({ method }) => method === "PATCH")).toEqual([
    expect.objectContaining({ pathname: `/api/tasks/${mixed.id}`, status: 200, body: expect.objectContaining({
      description: bodyDescription, acceptanceCriteria: bodyCriteria,
    }) }),
  ]);
});

it("keeps send-back count on failure, then refreshes and records a successful reset", async () => {
  const { store, tasks: { human }, requests } = await openDeskPage();
  const path = `/api/tasks/${human.id}/reject-count/reset`;
  const reset = () => button("重置打回次数");
  await openBoardTask(human);
  await openDossierTab("props");
  expect(reset()).toBeUndefined();
  store.tasks.updateTask(human.id, { auto_reject_count: 2, updated_at: new Date().toISOString() });
  await mount();
  await openDossierTab("props");
  await until(() => expect(reset()?.parentElement?.textContent).toMatch(/打回次数：已用 2 次（提示阈值 \d+ \/ 硬上限 \d+）/));

  const forward = fetch;
  const gate = Promise.withResolvers<void>();
  const failedReset = vi.fn(async () => {
    await gate.promise;
    return Response.json({ error: { message: "没有清零权限" } }, { status: 403 });
  });
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => url === path ? failedReset() : forward(url, init));
  await click(reset);
  expect(reset()?.disabled).toBe(true);
  await click(reset);
  expect(failedReset).toHaveBeenCalledTimes(1);
  await act(async () => gate.resolve());
  await until(() => expect(document.querySelector('.detail [role="alert"]')?.textContent).toBe("没有清零权限"));
  expect(reset()?.disabled).toBe(false);
  expect(store.tasks.getTask(human.id)?.auto_reject_count).toBe(2);

  vi.stubGlobal("fetch", forward);
  await click(reset);
  await until(() => expect(reset()).toBeUndefined());
  expect(document.querySelector(".console-top")?.textContent).not.toContain("打回次数");
  expect(document.body.textContent).toContain("打回次数已重置");
  expect(requests).toContainEqual({ method: "POST", pathname: path, body: {}, status: 200 });
  expect(store.collaboration.listActivity(human.id)).toContainEqual(expect.objectContaining({ kind: "reject_count_reset" }));
});

it("returns focus to the edit-project delete entry when confirmation is cancelled", async () => {
  const { requests } = await openDeskPage();
  await click(() => document.querySelector<HTMLButtonElement>(".project-table .row-actions button"));
  expectDialogWithoutPicker();
  await click(() => button("删除项目"));
  expect(openDialog().querySelector("h2")?.textContent).toBe("删除项目");
  expectDialogWithoutPicker();
  expect(button("确认删除项目")).toBeDefined();
  await click(() => button("取消"));
  await until(() => expect(openDialog().querySelector("h2")?.textContent).toBe("编辑项目"));
  await until(() => expect(document.activeElement).toBe(button("删除项目")));
  expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
});

it.each([false, true])("counts closed tasks in project deletion confirmation (mixed statuses: %s)", async (mixed) => {
  const { request, requests, store } = await openDeskPage();
  async function post<T>(pathname: string, body: object, status = 201): Promise<T> {
    const response = await request(pathname, { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(status);
    return await response.json() as T;
  }
  const name = "Project deletion count";
  const { project } = await post<{ project: { id: string } }>("/api/projects", { name });
  const { task: closed } = await post<{ task: { id: string } }>("/api/tasks", { projectId: project.id, title: "Kept as history" });
  await post(`/api/tasks/${closed.id}/close`, { reason: "No longer needed", expectedRunId: null }, 200);
  expect(store.tasks.getTask(closed.id)?.status).toBe("closed");
  const otherIds: string[] = [];
  if (mixed) {
    for (const status of ["backlog", "in_progress"] as const) {
      const { task } = await post<{ task: { id: string } }>("/api/tasks", { projectId: project.id, title: `Other ${status}`, status });
      otherIds.push(task.id);
    }
  }

  await mount();
  await click(() => {
    const row = [...document.querySelectorAll(".project-table tbody tr")].find((item) => item.querySelector("td button")?.textContent === name);
    return row?.querySelector<HTMLButtonElement>(".row-actions button:first-child");
  });
  await click(() => button("删除项目"));
  await until(() => expect(openDialog().querySelector("h2")?.textContent).toBe("删除项目"));
  expect(openDialog().textContent).toContain(mixed ? "共包含 3 个任务" : "共包含 1 个任务");
  expectDialogWithoutPicker();
  // Dispatch to the top bar to exercise live translation separately from modal input trapping.
  await chooseLanguage("en", railFooter());
  expect(openDialog().textContent).toContain(mixed ? "and its 3 task" : "and its 1 task");

  const path = `/api/projects/${project.id}`;
  expect(requests.some(({ method, pathname }) => method === "DELETE" && pathname === path)).toBe(false);
  await click(() => button("Confirm project deletion"));
  await until(() => expect(requests).toContainEqual({ method: "DELETE", pathname: path, body: null, status: 200 }));
  expect(store.tasks.getProject(project.id)).toBeNull();
  for (const id of [closed.id, ...otherIds]) expect(store.tasks.getTask(id)).toBeNull();
});

it("accepts an unstaged task from the inbox and saves only its new title without reopening it", async () => {
  const { store, tasks: { plain }, requests } = await openDeskPage();
  const path = `/api/tasks/${plain.id}`;
  await openInboxTask(plain.title);
  await click(() => button("验收通过"));
  await until(() => expect(requests).toContainEqual({ method: "POST", pathname: `${path}/accept`, body: { expectedRunId: null }, status: 200 }));
  expect(store.tasks.getTask(plain.id)?.status).toBe("done");
  await until(() => expect(document.querySelector(".detail [data-kind='done']")?.textContent).toBe("已完成"));

  await openDossierTab("props");
  await click(() => button("编辑属性"));
  const state = () => document.querySelector<HTMLSelectElement>("select[name='status']")!;
  const statusBeforeSave = state().value;
  const title = "无流程已改标题";
  document.querySelector<HTMLInputElement>("input[name='title']")!.value = title;
  await click(() => button("保存修改"));
  await until(() => expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)).toMatchObject({ status: 200, body: { title } }));
  expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)?.body).not.toHaveProperty("status");
  expect(store.tasks.getTask(plain.id)).toMatchObject({ title, status: "done" });
  expect(statusBeforeSave).toBe("done");

  await mount(); // A fresh app at the same detail URL, not the form's local state.
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(title));
  expect(`${window.location.pathname}${window.location.search}`).toBe(`/?inbox=${encodeURIComponent(plain.id)}`);
  expect(document.querySelector(".detail [data-kind='done']")?.textContent).toBe("已完成");
  await openDossierTab("props");
  expect(document.querySelector(".read-values")?.textContent).toContain("状态已完成");

  await click(() => button("编辑属性"));
  expect(state().selectedOptions[0]?.disabled).toBe(true);
  expect([...state().options].map(({ value }) => value)).toEqual(["done", "backlog", "in_progress", "blocked", "awaiting_review"]);
  await act(async () => {
    state().value = "backlog";
    state().dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click(() => button("保存修改"));
  await until(() => expect(requests.filter((request) => request.method === "PATCH" && request.pathname === path).at(-1)).toMatchObject({ status: 200, body: { status: "backlog" } }));
  expect(store.tasks.getTask(plain.id)).toMatchObject({ title, status: "backlog" });
  await until(() => expect(document.querySelector(".detail [data-kind='backlog']")).not.toBeNull());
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
    expect(store.tasks.getTask(task.id)).toMatchObject({ status, workflow_state: "waiting_human" });
    await openInboxTask(task.title);
    expect(details.get(path)?.acceptanceAction).toEqual({ kind, stageId: task.stageId, expectedRunId: task.runId });
    if (task === tasks.agent) {
      // A workflow-managed status must not be echoed into a title-only PATCH either.
      await openDossierTab("props");
      await click(() => button("编辑属性"));
      const title = "末段代理待验收（已改标题）";
      document.querySelector<HTMLInputElement>("input[name='title']")!.value = title;
      await click(() => button("保存修改"));
      await until(() => expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)).toMatchObject({ status: 200, body: { title } }));
      expect(requests.find((request) => request.method === "PATCH" && request.pathname === path)?.body).not.toHaveProperty("status");
      expect(store.tasks.getTask(task.id)).toMatchObject({ title, status });
      await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(title));
    }
    await click(() => button(kind === "approve_final_stage" ? "验收完成" : "验收通过"));
    const pathname = kind === "approve_final_stage" ? `${path}/stages/${task.stageId}/approve` : `${path}/accept`;
    await until(() => expect(requests).toContainEqual(expect.objectContaining({
      method: "POST", pathname, status: 200, body: expect.objectContaining({ expectedRunId: task.runId }),
    })));
    expect(store.tasks.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    await until(() => expect(document.querySelector(".detail [data-kind='done']")).not.toBeNull());
    expect(details.get(path)?.acceptanceAction).toBeNull();
    expect(button("验收通过")).toBeUndefined();
    expect(button("验收完成")).toBeUndefined();
    await click(() => document.querySelector(".hz-nav-deck"));
    await until(() => {
      expect(document.getElementById("overview-inbox")).not.toBeNull();
      expect(inboxTask(store.tasks.getTask(task.id)!.title)).toBeUndefined();
    });
  }
  await openBoardTask(tasks.human);
  await openDossierTab("props");
  await click(() => button("编辑属性"));
  expect(document.querySelector("select[name='status']")).toBeNull();
});

it("does not offer acceptance when the server supplies no action, including automatic final completion", async () => {
  const { store, tasks, requests, details } = await openDeskPage();
  for (const task of [tasks.auto, tasks.delay]) {
    expect(store.tasks.getTask(task.id)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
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

it("switches the interface in place from the top bar without losing detail tabs or user text", async () => {
  const { store, tasks, requests } = await openDeskPage();
  const task = tasks.executionError;
  store.tasks.updateTask(task.id, { acceptance_criteria: bodyCriteria, updated_at: new Date().toISOString() });
  await openBoardTask(task);
  await until(() => expect(document.querySelector(".decision-panel")).not.toBeNull());
  const runError = store.runs.getStageRun(task.runId)?.error ?? "";
  expect(runError).toContain("upstream exploded");
  const comment = "打回原因 Reject reason：保留原文 100%";
  const description = "说明 Description：切换前后逐字一致。";
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  expect(document.body.textContent).toContain(comment);
  expect(document.querySelector(".decision-panel")?.textContent).toContain(runError);
  await openDossierTab("overview");
  detailBodySections(description, true);

  await openDossierTab("props");
  await until(() => expect(document.querySelector('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true"));
  const chinese = detailChrome();
  expect(chinese.tabs).toEqual(["概览", "文件", "关联", "属性"]);
  expect(document.querySelector(".activity-log")).not.toBeNull();
  expect(document.querySelector<HTMLDetailsElement>(".activity-log")?.open).toBe(false);
  expect(document.body.textContent).not.toContain("流程任务由工作流引擎派发");
  const requestMark = requests.length;

  await chooseLanguage("en", railFooter());
  await expectOnlyManagePicker("Language");
  expect(document.querySelector('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");
  expectEnglishChrome(4);
  expect(detailChrome().tabs).toEqual(["Overview", "Files", "Links", "Properties"]);
  expect(document.querySelector(".activity-log .ui-disclosure-title")?.textContent).toBe("Activity log");
  await act(async () => { document.querySelector<HTMLElement>(".activity-log > summary")?.click(); });
  expect(document.querySelector<HTMLDetailsElement>(".activity-log")?.open).toBe(true);
  expect(document.body.textContent).not.toContain("Manual dispatch to old sessions is unavailable");
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  expect(document.querySelector(".decision-panel")?.textContent).toContain(runError);
  await openDossierTab("overview");
  expect(document.body.textContent).toContain(description);
  detailBodySections(description, true, "en");
  await openDossierTab("props");

  await chooseLanguage("zh-CN", railFooter());
  await expectOnlyManagePicker("界面语言");
  expect(detailChrome()).toEqual(chinese);
  expect(document.querySelector('[data-dossier-tab="props"]')?.getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  await openDossierTab("overview");
  expect(document.body.textContent).toContain(description);
  detailBodySections(description, true);

  expect(document.body.textContent).toContain(comment);

  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
  expect(store.tasks.getTask(task.id)?.title).toBe(task.title);
  expect(store.collaboration.listComments(task.id).map((item) => item.body)).toContain(comment);
});

it("keeps comment and reject drafts while the interface language round-trips", async () => {
  const { tasks, requests } = await openDeskPage();
  await openBoardTask(tasks.executionError);
  await click(() => button("打回重做"));
  await until(() => expect(document.querySelector(".reject-form")).not.toBeNull());
  const rejectDraft = "打回原因 Draft：keep me 原文";
  const commentDraft = "评论 Draft：keep me too 原文";
  await act(async () => {
    setTextarea(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")!, rejectDraft);
    setTextarea(document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea")!, commentDraft);
  });
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea")?.value).toBe(commentDraft);
  const requestMark = requests.length;

  await chooseLanguage("en", railFooter());
  await until(() => expect(document.querySelector(".reject-form")).not.toBeNull());
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea")?.value).toBe(commentDraft);
  expect(button("Send back")).toBeTruthy();
  expect([...document.querySelectorAll(".reject-form .field-label")].some((node) => node.textContent?.trim().startsWith("Send-back reason"))).toBe(true);
  expect(button("重试当前阶段")).toBeUndefined();
  expect(button("Retry current stage")).toBeUndefined();

  await chooseLanguage("zh-CN", railFooter());
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("form.comment-composer textarea")?.value).toBe(commentDraft);
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("renders every seeded workflow state in the selected language", async () => {
  const { tasks, requests } = await openDeskPage();
  const states = [
    [tasks.unreachable, "通信中断"],
    [tasks.unreconciled, "待对账"],
    [tasks.timedWait, "定时等待"],
    [tasks.awaitingDelivery, "待补交付"],
    [tasks.executionError, "待人工处理"],
    [tasks.parked, "待人工"],
  ] as const;
  for (const [task, label] of states) {
    await openBoardTask(task);
    await openDossierTab("props");
    await until(() => expect(document.querySelector(".console-index button[aria-current='step'] small")?.textContent).toContain(label));
    const chinese = detailChrome();
    expect(document.querySelector(".detail.sheet-paper")).not.toBeNull();
    expect(chinese.tabs).toEqual(["概览", "文件", "关联", "属性"]);
    const requestMark = requests.length;

    await chooseLanguage("en", railFooter());
    expectEnglishChrome(4);
    expect(detailChrome().tabs).toEqual(["Overview", "Files", "Links", "Properties"]);
    expect(detailChrome().decisionLabel).not.toBe(chinese.decisionLabel);
    expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);

    await chooseLanguage("zh-CN", railFooter());
    expect(detailChrome()).toEqual(chinese);
    expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
    expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
  }
});

it.each([
  ["zh-CN", ["潮汐台面（总览）", "任务看板与列表", "流程模板", "角色", "外部事件", "定时任务", "自动切模型", "宿主机", "质量度量", "设置", "只读分享页"], "宿主机与令牌", "自动切模型"],
  ["en", ["Tidal deck (overview)", "Task board and list", "Workflow templates", "Roles", "External events", "Schedules", "Model switch", "Hosts", "Insights", "Settings", "Read-only share page"], "Hosts and tokens", "Model switch"],
] as const)("keeps the Manage popover for navigation and system utilities (%s)", async (language, labels, hostsHeading, switchHeading) => {
  localStorage.setItem("folio.interface-language", language);
  window.history.replaceState(null, "", "/tasks");
  await openDeskPage();
  const toggle = () => document.querySelector<HTMLButtonElement>(".hz-manage");
  await click(toggle);
  await until(() => expect(document.querySelector(".hz-popover.manage-pop")).not.toBeNull());
  const dialog = openDialog();
  expect(dialog.classList.contains("manage-pop")).toBe(true);
  expect(dialog.getAttribute("aria-label")).toBe(language === "en" ? "Manage pages and system tools" : "管理页面与系统工具");
  expect(dialog.querySelector(".manage-utilities .language-select")).not.toBeNull();
  expect(dialog.querySelector(".manage-utilities .appearance-trigger")).toBeNull();
  expect(document.querySelectorAll(".horizon .appearance-trigger")).toHaveLength(1);
  expect(dialog.querySelector(".manage-utilities .github-link")).not.toBeNull();
  expect(dialog.querySelector(".manage-utilities .sign-out")).not.toBeNull();
  expect([...dialog.querySelectorAll(".manage-item")].map((node) => node.getAttribute("aria-label"))).toEqual(labels);
  await click(toggle);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(window.location.pathname).toBe("/tasks");

  for (const [label, pathname, heading] of [
    [labels[2], "/templates", language === "en" ? "Templates" : "模板"],
    [labels[3], "/roles", language === "en" ? "Roles" : "角色"],
    [labels[4], "/events", language === "en" ? "External events" : "外部事件"],
    [labels[5], "/schedules", language === "en" ? "Schedules" : "定时任务"],
    [labels[6], "/model-switch", switchHeading],
    [labels[7], "/hosts", hostsHeading],
    [labels[8], "/insights", language === "en" ? "Insights" : "质量度量"],
  ]) {
    await click(toggle);
    await click(() => openDialog().querySelector<HTMLButtonElement>(`.manage-item[aria-label='${label}']`));
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(window.location.pathname).toBe(pathname);
    await until(() => expect(document.querySelector(".content h2")?.textContent).toBe(heading));
    await expectOnlyManagePicker();
  }
});

it("switches board headings and horizon navigation without writes", async () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  window.history.replaceState(null, "", "/tasks");
  const { requests } = await openDeskPage();
  const backlog = ".column[data-status='backlog'] header strong";
  function expectBoardLabels(heading: string, labels: readonly string[]) {
    expect(document.querySelector(backlog)?.textContent).toBe(heading);
    const horizonNode = document.querySelector<HTMLElement>(".horizon")!;
    expect([...horizonNode.querySelectorAll<HTMLButtonElement>(".hz-nav-deck, .hz-nav-tasks, .hz-manage")].map((node) => node.textContent?.trim())).toEqual(labels);
    expect(horizonNode.querySelector(".language-select, .github-link, .sign-out")).toBeNull();
  }
  await until(() => expectBoardLabels("待办", ["台面", "任务", "管理"]));
  const requestMark = requests.length;

  for (const [language, heading, labels] of [
    ["en", "Backlog", ["Deck", "Tasks", "Manage"]],
    ["zh-CN", "待办", ["台面", "任务", "管理"]],
  ] as const) {
    await chooseLanguage(language, railFooter());
    expectBoardLabels(heading, labels);
    await expectOnlyManagePicker();
    expect(localStorage.getItem("folio.interface-language")).toBe(language);
    expect(window.location.pathname).toBe("/tasks");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  }
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("keeps the language selector in Manage and out of both create dialogs", async () => {
  const { requests } = await openDeskPage();
  await until(() => expect(document.querySelector(".horizon")).not.toBeNull());
  await expectOnlyManagePicker();
  const requestMark = requests.length;
  for (const [language, pickerLabel, ...actions] of [
    ["en", "Language", "New project", "New task"],
    ["zh-CN", "界面语言", "新建项目", "新建任务"],
  ] as const) {
    await chooseLanguage(language, railFooter());
    await expectOnlyManagePicker(pickerLabel);
    for (const action of actions) {
      if (action === "New task" || action === "新建任务") {
        await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
      } else {
        await until(() => expect(button(action)?.disabled).toBe(false));
        await click(() => button(action));
      }
      await until(() => expect(openDialog().querySelector(".dialog-title")?.textContent).toBe(action));
      expectDialogWithoutPicker();
      expect(document.querySelectorAll(LANGUAGE_PICKER)).toHaveLength(0);
      await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      await until(() => expect(document.querySelector("[role='dialog']")).toBeNull());
    }
  }
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("keeps shared form tooltips in Chinese inside the out-of-scope management body", async () => {
  await openDeskPage();
  await until(() => expect(document.querySelector(".horizon")).not.toBeNull());
  await chooseLanguage("en", railFooter());
  await click(() => document.querySelector(".hz-manage"));
  await click(() => document.querySelector(".hz-popover.manage-pop .manage-item[aria-label='Workflow templates']"));
  await click(() => button("New template"));
  expect(document.querySelector(".content .req")?.getAttribute("title")).toBe("Required");
  expect(document.querySelector("#reuse-stage-agent-label")?.textContent).toBe("Prefer reusing the stage Agent");
  await expectOnlyManagePicker("Language");
});

it.each([
  ["New project", "name", "summary"],
  ["New task", "title", "description"],
])("localizes the live %s required error in place, without submitting", async (action, requiredName, draftName) => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"]);
  const { requests } = await openDeskPage();
  await until(() => expect(document.querySelector(".horizon")).not.toBeNull());
  await chooseLanguage("en", railFooter());
  if (action === "New task") {
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })));
  } else {
    await until(() => expect(button(action)?.disabled).toBe(false));
    await click(() => button(action));
  }
  await until(() => expect(openDialog().querySelector(".dialog-title")?.textContent).toBe(action));
  const dialog = openDialog();
  const field = dialog.querySelector<HTMLInputElement>(`input[name='${requiredName}']`)!;
  const draft = dialog.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name='${draftName}']`)!;
  draft.value = "预览 Draft 下書き";
  const start = requests.length;

  await click(() => button("Save"));
  expect(field.validity.valueMissing).toBe(true);
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(field);
  const associatedError = () => document.getElementById(field.getAttribute("aria-describedby") ?? "")?.textContent;
  expect(associatedError()).toBe("Enter a value.");
  expectDialogWithoutPicker();
  // The modal traps real input; this synthetic change checks that live errors still track context.
  await chooseLanguage("zh-CN", railFooter());
  expect(associatedError()).toBe("请填写此项。");
  await chooseLanguage("en", railFooter());
  expect(associatedError()).toBe("Enter a value.");
  expect(draft.value).toBe("预览 Draft 下書き");

  await act(async () => {
    field.value = "预览 Draft 下書き";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field.validity.valid).toBe(true);
  expect(field.getAttribute("aria-invalid")).toBeNull();
  expect(associatedError()).toBeUndefined();
  expect(requests.slice(start).filter((request) => request.method !== "GET")).toEqual([]);
});
