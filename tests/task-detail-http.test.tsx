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
import { authed, boot, cleanup, FakeSession } from "./helpers.js";
import { seedTaskDetail } from "./task-detail-fixtures.js";

let view: Root | null = null;
let desk: (OpenedDesk & { root: string }) | undefined;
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
  return {
    store: opened.store, tasks, requests, details,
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

it("creates an incoming link, loads only the selected upstream stages, and edits the unlock point from both ends", async () => {
  window.history.replaceState(null, "", "/tasks");
  const { store, tasks, requests } = await openDeskPage();
  await openBoardTask(tasks.idle);
  await click(() => button("关联"));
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
  const stageId = store.listTaskStages(tasks.middle.id)[1]!.id;
  await selectOption(createUnlock, stageId);
  await act(async () => release());
  expect(document.querySelector<HTMLSelectElement>(createUnlock)?.value).toBe(stageId);
  await click(() => button("添加关联"));
  await until(() => expect(button("关联 (1)")).toBeTruthy());
  expect(store.getTask(tasks.idle.id)?.workflow_state).toBe("idle");
  expect(requests).toContainEqual(expect.objectContaining({ method: "POST", status: 201,
    body: { direction: "incoming", relation: "blocks", targetTaskId: tasks.middle.id, unlockStageId: stageId } }));
  const edit = ".links-panel article select[name='unlockStageId']";
  await selectOption(edit, "");
  await until(() => expect(document.querySelector(".links-panel article > .tiny")?.textContent).toBe("整单完成解锁"));
  await click(() => button(tasks.middle.title));
  await click(() => button("关联 (1)"));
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
    store.insertTaskLink({ id: newId("lnk"), source_task_id: source, target_task_id: target, relation: "blocks", unlock_stage_id: stageId, created_by: "测试", created_at: new Date(i).toISOString() });
  }
  await click(() => document.querySelector(".toolbar button[aria-pressed='false']"));
  const row = () => document.querySelector(`[data-task-id='${target}']`);
  await until(() => expect(row()?.textContent).toContain("等：中间人工阶段 · 人工验收"));
  expect(row()?.textContent).toContain("等 2 项");
  expect(requests.some(({ pathname }) => pathname.includes("workflowState=waiting_dependencies"))).toBe(true);
  expect(document.querySelectorAll(".task-card")).toHaveLength(1);
  await click(() => button("列表"));
  expect(row()?.tagName).toBe("TR");
  expect(row()?.textContent).toContain("等：中间人工阶段 · 人工验收");
  await click(() => row() as HTMLElement);
  await until(() => expect(button("关联 (3)")).toBeTruthy());
  const panel = document.querySelector(".decision-panel")!;
  expect(panel.textContent).toContain("交付「人工验收」即解锁");
  expect(panel.textContent).toContain("整单完成解锁");
  expect(panel.textContent).not.toContain(tasks.auto.title);
  await chooseLanguage("en", topbar());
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

function languagePicker(scope: ParentNode): HTMLSelectElement {
  const select = scope.querySelector<HTMLSelectElement>("select[aria-label='界面语言'], select[aria-label='Language']");
  if (!select) throw new Error("Missing language selector");
  return select;
}

async function chooseLanguage(next: "zh-CN" | "en", scope: ParentNode) {
  const select = languagePicker(scope);
  expect([...select.options].map((option) => option.text)).toEqual(["简体中文", "English"]);
  await act(async () => {
    select.value = next;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.documentElement.lang).toBe(next);
}

function topbar(): HTMLElement {
  const node = document.querySelector<HTMLElement>(".topbar");
  if (!node) throw new Error("Missing top bar");
  return node;
}

function openDialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>("[role='dialog']");
  if (!node) throw new Error("Missing dialog");
  return node;
}

it("closes a live task with an honest Paseo notice and retains its history on reload", async () => {
  const { tasks, details, requests } = await openDeskPage();
  await click(() => document.querySelector<HTMLElement>(`[data-task-id="${tasks.unreachable.id}"]`) ?? [...document.querySelectorAll<HTMLButtonElement>(".row-link")].find((item) => item.querySelector(".row-title")?.textContent === tasks.unreachable.title));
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
  expect(document.querySelector(".history-run")?.textContent).toContain("取消");
  await chooseLanguage("en", topbar());
  expect(document.querySelector(".task-detail-heading [data-kind=closed]")?.textContent).toBe("Closed");
  expect(document.querySelector(".decision-panel")?.textContent).toContain("第三方更新已覆盖需求");
});

it("keeps existing comments read-only after close while allowing follow-up notes", async () => {
  const { tasks, store, requests } = await openDeskPage();
  const { id } = tasks.unreachable;
  const commentsPath = `/api/tasks/${id}/comments`;
  const original = "立项记录 · Original scoping note";
  await openBoardTask(tasks.unreachable);
  await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")!, original));
  await click(() => button("发送评论"));
  await until(() => expect(document.querySelector(".activity")?.textContent).toContain(original));
  const commentPath = `${commentsPath}/${store.listComments(id).find((row) => row.body === original)!.id}`;
  const actions = ".activity button[aria-label='编辑评论'], .activity button[aria-label='删除评论']";
  expect(document.querySelectorAll(actions)).toHaveLength(2);

  await click(() => button("关闭任务"));
  await act(async () => setTextarea(openDialog().querySelector<HTMLTextAreaElement>("textarea")!, "立项评估无需做"));
  await click(() => button("确认关闭"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("立项评估无需做"));
  await mount();
  await until(() => expect(document.querySelector(".activity")?.textContent).toContain(original));
  expect.soft(document.querySelectorAll(actions)).toHaveLength(0);

  await expect.soft(api.request(commentPath, { method: "PATCH", body: JSON.stringify({ body: "changed after close" }) }))
    .rejects.toMatchObject({ status: 409, code: "task_closed" });
  await expect.soft(api.request(commentPath, { method: "DELETE" })).rejects.toMatchObject({ status: 409, code: "task_closed" });

  const followUp = "补记 · Follow-up after closure";
  await act(async () => setTextarea(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")!, followUp));
  await click(() => button("发送评论"));
  await until(() => expect(document.querySelector(".activity")?.textContent).toContain(followUp));
  expect(requests).toContainEqual({ method: "POST", pathname: commentsPath, body: { body: followUp }, status: 201 });
  expect(store.listComments(id).map((comment) => comment.body)).toEqual(expect.arrayContaining([original, followUp]));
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
  await click(() => button("关闭任务"));
  await act(async () => setTextarea(openDialog().querySelector<HTMLTextAreaElement>("textarea")!, "保留原始附件"));
  await click(() => button("确认关闭"));
  await until(() => expect(document.querySelector(".decision-panel")?.textContent).toContain("保留原始附件"));
  await mount();
  await click(() => button("附件与产物"));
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

function expectEnglishChrome() {
  const chrome = detailChrome();
  expect(chrome.tabs).toHaveLength(4);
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
  await click(() => document.querySelector("nav[aria-label='主导航'] button[aria-label='任务']"));
  await click(() => document.querySelector<HTMLElement>(`[data-task-id="${task.id}"]`));
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(task.title));
}

const bodyDescription = "说明 Original brief\n\n  第二段 <plain text>\n" + "Identifier".repeat(240);
const bodyCriteria = "验收 Original criteria\n1. 第一项\n2. 第二项";

function detailBodySections() {
  return [...document.querySelectorAll(".task-detail-body h3")]
    .filter((heading) => ["说明", "验收标准", "Description", "Acceptance criteria"].includes(heading.textContent ?? ""))
    .map((heading) => [heading.textContent, heading.nextElementSibling?.textContent]);
}

it("shows the original task body by default and omits blank fields", async () => {
  const { store, tasks: { mixed, plainBacklog, idle, auto }, requests } = await openDeskPage();
  const cases = [
    [mixed, bodyDescription, bodyCriteria, [["说明", bodyDescription], ["验收标准", bodyCriteria]]],
    [plainBacklog, bodyDescription, " \n ", [["说明", bodyDescription]]],
    [idle, "", bodyCriteria, [["验收标准", bodyCriteria]]],
    [auto, "\n\t", "", []],
  ] as const;
  for (const [task, description, acceptance_criteria, expected] of cases) {
    store.updateTask(task.id, { description, acceptance_criteria, updated_at: new Date().toISOString() });
    await openBoardTask(task);
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("活动与评论");
    expect(detailBodySections()).toEqual(expected);
    expect(document.querySelector(".detail form [name='description']")).toBeNull();
  }
  expect(requests.every(({ method }) => method === "GET")).toBe(true);
});

it("updates the visible task body as soon as the properties edit is saved", async () => {
  const { tasks: { mixed }, requests } = await openDeskPage();
  await openBoardTask(mixed);
  await click(() => button("属性"));
  await click(() => button("编辑属性"));
  await act(async () => {
    setTextarea(document.querySelector<HTMLTextAreaElement>("textarea[name='description']")!, bodyDescription);
    setTextarea(document.querySelector<HTMLTextAreaElement>("textarea[name='acceptanceCriteria']")!, bodyCriteria);
  });
  await click(() => button("保存修改"));
  await until(() => expect(detailBodySections()).toEqual([["说明", bodyDescription], ["验收标准", bodyCriteria]]));
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("属性");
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
  expect(reset()).toBeUndefined();
  store.updateTask(human.id, { auto_reject_count: 2, updated_at: new Date().toISOString() });
  await mount();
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
  expect(store.getTask(human.id)?.auto_reject_count).toBe(2);

  vi.stubGlobal("fetch", forward);
  await click(reset);
  await until(() => expect(reset()).toBeUndefined());
  expect(document.querySelector(".console-top")?.textContent).toMatch(/打回次数：已用 0 次（提示阈值 \d+ \/ 硬上限 \d+）/);
  expect(document.body.textContent).toContain("打回次数已重置");
  expect(requests).toContainEqual({ method: "POST", pathname: path, body: {}, status: 200 });
  expect(store.listActivity(human.id)).toContainEqual(expect.objectContaining({ kind: "reject_count_reset" }));
});

it("returns focus to the edit-project delete entry when confirmation is cancelled", async () => {
  const { requests } = await openDeskPage();
  await click(() => document.querySelector<HTMLButtonElement>(".project-table .row-actions button"));
  await click(() => button("删除项目"));
  expect(openDialog().querySelector("h2")?.textContent).toBe("删除项目");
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
  expect(store.getTask(closed.id)?.status).toBe("closed");
  const otherIds: string[] = [];
  if (mixed) {
    for (const status of ["backlog", "ready"] as const) {
      const { task } = await post<{ task: { id: string } }>("/api/tasks", { projectId: project.id, title: `Other ${status}`, status });
      otherIds.push(task.id);
    }
  }

  await mount();
  await click(() => {
    const row = [...document.querySelectorAll(".project-table tbody tr")].find((item) => item.querySelector("td button")?.textContent === name);
    return row?.querySelector<HTMLButtonElement>(mixed ? ".row-actions button:first-child" : ".row-actions button:last-child");
  });
  if (mixed) await click(() => button("删除项目"));
  await until(() => expect(openDialog().querySelector("h2")?.textContent).toBe("删除项目"));
  expect(openDialog().textContent).toContain(mixed ? "共包含 3 个任务" : "共包含 1 个任务");
  await chooseLanguage("en", openDialog());
  expect(openDialog().textContent).toContain(mixed ? "and its 3 task" : "and its 1 task");

  const path = `/api/projects/${project.id}`;
  expect(requests.some(({ method, pathname }) => method === "DELETE" && pathname === path)).toBe(false);
  await click(() => button("Confirm project deletion"));
  await until(() => expect(requests).toContainEqual({ method: "DELETE", pathname: path, body: null, status: 200 }));
  expect(store.getProject(project.id)).toBeNull();
  for (const id of [closed.id, ...otherIds]) expect(store.getTask(id)).toBeNull();
});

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

  await mount(); // A fresh app at the same detail URL, not the form's local state.
  await until(() => expect(document.querySelector(".detail h2")?.textContent).toBe(title));
  expect(window.location.pathname).toBe(`/tasks/${plain.id}`);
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

it("switches the interface in place from the top bar without losing detail tabs or user text", async () => {
  const { store, tasks, requests } = await openDeskPage();
  const task = tasks.executionError;
  store.updateTask(task.id, { acceptance_criteria: bodyCriteria, updated_at: new Date().toISOString() });
  await openBoardTask(task);
  await until(() => expect(document.querySelector(".decision-panel")).not.toBeNull());
  const runError = store.getStageRun(task.runId)?.error ?? "";
  expect(runError).toContain("upstream exploded");
  const comment = "打回原因 Reject reason：保留原文 100%";
  const description = "说明 Description：切换前后逐字一致。";
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  expect(document.body.textContent).toContain(comment);
  expect(document.querySelector(".decision-panel")?.textContent).toContain(runError);
  expect(detailBodySections()).toEqual([["说明", description], ["验收标准", bodyCriteria]]);

  await click(() => [...document.querySelectorAll<HTMLButtonElement>(".tabs button")][3]);
  await until(() => expect(document.querySelectorAll(".tabs button")[3]?.getAttribute("aria-selected")).toBe("true"));
  expect(document.body.textContent).toContain(description);
  const chinese = detailChrome();
  expect(chinese.tabs).toEqual(["活动与评论", "附件与产物", "关联", "属性"]);
  expect(document.body.textContent).not.toContain("流程任务由工作流引擎派发");
  const requestMark = requests.length;

  await chooseLanguage("en", topbar());
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("Language");
  expect(document.querySelectorAll(".tabs button")[3]?.getAttribute("aria-selected")).toBe("true");
  expectEnglishChrome();
  expect(detailChrome().tabs).toEqual(["Activity & comments", "Attachments & artifacts", "Links", "Properties"]);
  expect(document.body.textContent).not.toContain("Manual dispatch to old sessions is unavailable");
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  expect(document.body.textContent).toContain(description);
  expect(document.querySelector(".decision-panel")?.textContent).toContain(runError);
  expect(detailBodySections()).toEqual([["Description", description], ["Acceptance criteria", bodyCriteria]]);

  await chooseLanguage("zh-CN", topbar());
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("界面语言");
  expect(detailChrome()).toEqual(chinese);
  expect(document.querySelectorAll(".tabs button")[3]?.getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
  expect(document.body.textContent).toContain(description);
  expect(detailBodySections()).toEqual([["说明", description], ["验收标准", bodyCriteria]]);

  await click(() => [...document.querySelectorAll<HTMLButtonElement>(".tabs button")][0]);
  expect(document.body.textContent).toContain(comment);

  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
  expect(store.getTask(task.id)?.title).toBe(task.title);
  expect(store.listComments(task.id).map((item) => item.body)).toContain(comment);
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
    setTextarea(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")!, commentDraft);
  });
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")?.value).toBe(commentDraft);
  const requestMark = requests.length;

  await chooseLanguage("en", topbar());
  await until(() => expect(document.querySelector(".reject-form")).not.toBeNull());
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")?.value).toBe(commentDraft);
  expect(button("Send back")).toBeTruthy();
  expect([...document.querySelectorAll(".reject-form .field-label")].some((node) => node.textContent?.trim().startsWith("Send-back reason"))).toBe(true);
  expect(button("重试当前阶段")).toBeUndefined();
  expect(button("Retry current stage")).toBeUndefined();

  await chooseLanguage("zh-CN", topbar());
  expect(document.querySelector<HTMLTextAreaElement>(".reject-form textarea")?.value).toBe(rejectDraft);
  expect(document.querySelector<HTMLTextAreaElement>("fieldset.section > form textarea")?.value).toBe(commentDraft);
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
    await until(() => expect(document.querySelector(".console-index button[aria-current='step'] small")?.textContent).toContain(label));
    const chinese = detailChrome();
    expect(chinese.tabs).toEqual(["活动与评论", "附件与产物", "关联", "属性"]);
    const requestMark = requests.length;

    await chooseLanguage("en", topbar());
    expectEnglishChrome();
    expect(detailChrome().tabs).toEqual(["Activity & comments", "Attachments & artifacts", "Links", "Properties"]);
    expect(detailChrome().decisionLabel).not.toBe(chinese.decisionLabel);
    expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);

    await chooseLanguage("zh-CN", topbar());
    expect(detailChrome()).toEqual(chinese);
    expect(document.querySelector(".detail h2")?.textContent).toBe(task.title);
    expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
  }
});

it.each([
  ["zh-CN", "管理", "选择要查看的管理页面", "取消", ["流程模板", "外部事件", "定时任务", "宿主机"], "宿主机与令牌"],
  ["en", "Manage", "Choose a management page", "Cancel", ["Workflow templates", "External events", "Schedules", "Hosts"], "Hosts and tokens"],
] as const)("keeps the mobile Manage dialog for navigation only (%s)", async (language, manage, description, cancel, labels, hostsHeading) => {
  localStorage.setItem("folio.interface-language", language);
  window.history.replaceState(null, "", "/tasks");
  await openDeskPage();
  const toggle = () => document.querySelector<HTMLButtonElement>(".manage-toggle");
  await click(toggle);
  await until(() => expect(openDialog().querySelector(".dialog-title")?.textContent).toBe(manage));
  const dialog = openDialog();
  expect(dialog.textContent).toContain(description);
  expect(dialog.querySelector(".language-select, [aria-label='界面语言'], [aria-label='Language']")).toBeNull();
  expect([...dialog.querySelectorAll("nav button")].map((node) => node.getAttribute("aria-label"))).toEqual(labels);
  await click(() => [...dialog.querySelectorAll("button")].find((node) => node.textContent === cancel));
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(window.location.pathname).toBe("/tasks");

  for (const [label, pathname, heading] of [
    [labels[0], "/templates", "流程模板"],
    [labels[1], "/events", "外部事件"],
    [labels[2], "/schedules", "定时任务"],
    [labels[3], "/hosts", hostsHeading],
  ]) {
    await click(toggle);
    await click(() => openDialog().querySelector<HTMLButtonElement>(`nav button[aria-label='${label}']`));
    expect(document.querySelector("[role='dialog']")).toBeNull();
    expect(window.location.pathname).toBe(pathname);
    await until(() => expect(document.querySelector(".content h2")?.textContent).toBe(heading));
  }
});

it("switches board headings, top-bar actions and mobile navigation from the top bar without writes", async () => {
  localStorage.setItem("folio.interface-language", "zh-CN");
  window.history.replaceState(null, "", "/tasks");
  const { requests } = await openDeskPage();
  const backlog = ".column[data-status='backlog'] header strong";
  function expectBoardLabels(heading: string, actions: readonly string[], labels: readonly string[]) {
    expect(document.querySelector(backlog)?.textContent).toBe(heading);
    expect([...topbar().querySelectorAll(".topbar-actions button")].map((node) => node.textContent)).toEqual(actions);
    expect([...document.querySelectorAll(".nav > button .nav-short, .manage-toggle .nav-label")].map((node) => node.textContent)).toEqual(labels);
  }
  await until(() => expectBoardLabels("待办", ["新建项目", "新建任务", "退出"], ["总览", "任务", "管理"]));
  const requestMark = requests.length;

  for (const [language, heading, topActions, labels] of [
    ["en", "Backlog", ["New project", "New task", "Sign out"], ["Overview", "Tasks", "Manage"]],
    ["zh-CN", "待办", ["新建项目", "新建任务", "退出"], ["总览", "任务", "管理"]],
  ] as const) {
    await chooseLanguage(language, topbar());
    expectBoardLabels(heading, topActions, labels);
    expect(localStorage.getItem("folio.interface-language")).toBe(language);
    expect(window.location.pathname).toBe("/tasks");
    expect(document.querySelector("[role='dialog']")).toBeNull();
  }
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("offers the language selector in the top bar and in both create dialogs", async () => {
  const { requests } = await openDeskPage();
  await until(() => expect(document.querySelector(".topbar")).not.toBeNull());
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("界面语言");

  await click(() => button("新建项目"));
  await until(() => expect(openDialog().querySelector(".dialog-title")?.textContent).toBe("新建项目"));
  expect(languagePicker(openDialog()).getAttribute("aria-label")).toBe("界面语言");
  const requestMark = requests.length;
  await chooseLanguage("en", openDialog());
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("Language");
  expect(languagePicker(openDialog()).getAttribute("aria-label")).toBe("Language");
  expect(openDialog().querySelector(".dialog-title")?.textContent).toBe("New project");

  await act(async () => languagePicker(openDialog()).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await until(() => expect(document.querySelector("[role='dialog']")).toBeNull());
  await until(() => expect(button("New task")?.disabled).toBe(false));
  await click(() => button("New task"));
  await until(() => expect(openDialog().querySelector(".dialog-title")?.textContent).toBe("New task"));
  expect(languagePicker(openDialog()).getAttribute("aria-label")).toBe("Language");
  expect(openDialog().querySelector(".dialog-title")?.textContent).toBe("New task");

  await chooseLanguage("zh-CN", openDialog());
  expect(languagePicker(openDialog()).getAttribute("aria-label")).toBe("界面语言");
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("界面语言");
  expect(openDialog().querySelector(".dialog-title")?.textContent).toBe("新建任务");
  expect([...languagePicker(openDialog()).options].map((option) => option.text)).toEqual(["简体中文", "English"]);
  expect(requests.slice(requestMark).filter((request) => request.method !== "GET")).toEqual([]);
});

it("keeps shared form tooltips in Chinese inside the out-of-scope management body", async () => {
  await openDeskPage();
  await until(() => expect(document.querySelector(".topbar")).not.toBeNull());
  await chooseLanguage("en", topbar());
  await click(() => document.querySelector(".manage-links button[aria-label='Workflow templates']"));
  await click(() => button("新建模板"));
  expect(document.querySelector(".content .req")?.getAttribute("title")).toBe("必填");
  expect(document.querySelector("#reuse-stage-agent-label")?.textContent).toBe("Prefer reusing the stage Agent");
  expect(languagePicker(topbar()).getAttribute("aria-label")).toBe("Language");
});

it.each([
  ["New project", "name", "summary"],
  ["New task", "title", "description"],
])("localizes the live %s required error in place, without submitting", async (action, requiredName, draftName) => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-CN"]);
  const { requests } = await openDeskPage();
  await until(() => expect(document.querySelector(".topbar")).not.toBeNull());
  await chooseLanguage("en", topbar());
  await until(() => expect(button(action)?.disabled).toBe(false));
  await click(() => button(action));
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
  await chooseLanguage("zh-CN", dialog);
  expect(associatedError()).toBe("请填写此项。");
  await chooseLanguage("en", dialog);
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
