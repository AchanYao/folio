// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { Templates } from "../client/src/views/templates.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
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
  await act(async () => view?.unmount());
  view = null;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("Web UI optimistic locking and 409 draft preservation", () => {
  it("preserves template editor draft on 409 without silent replay, refreshes background list, and resets version on copy", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const seed = await forward(desk, auth, "/api/templates", "POST", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "初始模板",
        description: "初始说明",
        stages: [{ position: 0, name: "人工验收", kind: "human_only", promptTemplate: "旧提示" }],
      }),
    });
    expect(seed.status).toBe(201);
    const created = (await seed.json() as { template: { id: string; version: number; stages: Array<{ id: string }> } }).template;

    const patchBodies: Array<Record<string, unknown>> = [];
    const previewCalls: string[] = [];
    globalThis.fetch = window.fetch = (input, init) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH" && path === `/api/templates/${created.id}` && typeof init?.body === "string") {
        patchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      if (path.includes("/task-migration/preview")) previewCalls.push(path);
      return forward(desk, auth, path, method, init);
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => view?.render(createElement(Templates, { connections: [] })));

    await act(async () => button("编辑模板").click());
    await act(async () => {
      setControl("模板名称", "我的本地草稿");
      setControl("阶段名称", "我的本地阶段");
    });

    // Another editor updates the template on the server -> version becomes 1.
    const concurrent = await forward(desk, auth, `/api/templates/${created.id}`, "PATCH", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 0,
        name: "他人已保存模板",
        stages: [{ id: created.stages[0]!.id, position: 0, name: "他人阶段", kind: "human_only" }],
      }),
    });
    expect(concurrent.status).toBe(200);

    // Clicking save sends stale version 0 -> gets 409, keeps draft, no second PATCH, no migration preview.
    await act(async () => {
      button("保存模板").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]?.version).toBe(0);
    expect(previewCalls).toHaveLength(0);
    expect(host.querySelector(".note.bad")?.textContent).toContain("已被其他地方修改");
    expect(control("模板名称").value).toBe("我的本地草稿");
    expect(control("阶段名称").value).toBe("我的本地阶段");
    // Background template list refreshed to show "他人已保存模板".
    expect(host.textContent).toContain("他人已保存模板");

    // Copy resets id & version so saving creates a brand-new template via POST.
    await act(async () => button("复制").click());
    expect(button("创建模板")).toBeDefined();
    await act(async () => {
      button("创建模板").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(desk.store.templates.listWorkflowTemplates().map((item) => item.name)).toEqual(
      expect.arrayContaining(["他人已保存模板", "我的本地草稿 副本"]),
    );
  });

  it("clears stale import overwrite diff on 409 while keeping raw YAML/JSON input for re-preview", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const seed = await forward(desk, auth, "/api/templates", "POST", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "待覆盖模板",
        description: "版本0",
        stages: [{ position: 0, name: "核对", kind: "human_only" }],
      }),
    });
    const tpl = (await seed.json() as { template: { id: string } }).template;
    const exported = await (await forward(desk, auth, `/api/templates/${tpl.id}/export`, "POST")).json() as {
      format: string; schemaVersion: number; template: Record<string, unknown>;
    };
    const importText = JSON.stringify({
      ...exported,
      template: { ...exported.template, description: "导入覆盖说明" },
    });

    const patchBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = window.fetch = (input, init) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH" && path === `/api/templates/${tpl.id}` && typeof init?.body === "string") {
        patchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return forward(desk, auth, path, method, init);
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => view?.render(createElement(Templates, { connections: [] })));

    await act(async () => button("导入模板").click());
    const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
    const textarea = () => dlg().querySelector<HTMLTextAreaElement>("textarea")!;
    const select = () => dlg().querySelector<HTMLSelectElement>("select")!;

    await act(async () => {
      setInputValue(textarea(), importText);
      select().focus();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await act(async () => {
      setInputValue(select(), tpl.id);
    });
    await act(async () => {
      dialogButton("核对模板").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(dialogButton("确认更新")).toBeDefined();

    // Concurrent edit bumps version 0 -> 1 after preview.
    const concurrent = await forward(desk, auth, `/api/templates/${tpl.id}`, "PATCH", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 0, description: "并发修改" }),
    });
    expect(concurrent.status).toBe(200);

    // Confirm overwrite sends version: 0 -> 409 clears review diff, keeps raw text, prompts re-preview.
    await act(async () => {
      dialogButton("确认更新").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]?.version).toBe(0);
    expect(dlg().querySelector('[role="alert"]')?.textContent).toContain("重新点击「核对模板」");
    expect([...dlg().querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认更新")).toBeUndefined();
    expect(textarea().value).toBe(importText);

    // Re-preview locks new version 1 and confirm overwrite succeeds.
    await act(async () => {
      dialogButton("核对模板").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await act(async () => {
      dialogButton("确认更新").click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[1]?.version).toBe(1);
    expect(desk.store.templates.getWorkflowTemplate(tpl.id)).toMatchObject({ description: "导入覆盖说明", version: 2 });
  });

  it("keeps ProjectEditor open with draft intact on 409 and refreshes Settings ProjectLimitEditor on 409", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
    const desk = await boot();
    opened.push(desk);
    const auth = sessionFor(desk);
    const projRes = await forward(desk, auth, "/api/projects", "POST", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "原项目名", summary: "原简介", maxConcurrency: 2 }),
    });
    const proj = (await projRes.json() as { project: { id: string; version: number } }).project;

    const patchBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = window.fetch = (input, init) => {
      const path = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH" && path === `/api/projects/${proj.id}` && typeof init?.body === "string") {
        patchBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return forward(desk, auth, path, method, init);
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    view = createRoot(host);
    await act(async () => {
      view?.render(createElement(App));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Open project editor for "原项目名".
    const row = [...host.querySelectorAll("#overview-projects tbody tr")].find((tr) => tr.textContent?.includes("原项目名"));
    expect(row).toBeDefined();
    const editBtn = [...row!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "编辑");
    await act(async () => editBtn!.click());

    const dlg = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const nameInput = dlg()!.querySelector<HTMLInputElement>('input[name="name"]')!;
    const summaryInput = dlg()!.querySelector<HTMLInputElement>('input[name="summary"]')!;
    await act(async () => {
      setInputValue(nameInput, "未保存项目草稿");
      setInputValue(summaryInput, "草稿简介");
    });

    // Concurrent edit bumps project version 0 -> 1 and maxConcurrency 2 -> 4.
    const concurrent = await forward(desk, auth, `/api/projects/${proj.id}`, "PATCH", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 0, name: "他人改的项目", maxConcurrency: 4 }),
    });
    expect(concurrent.status).toBe(200);

    // Submit stale project editor -> 409 keeps dialog open with draft intact, does not silently replay, refreshes background list.
    await act(async () => {
      dlg()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(patchBodies).toHaveLength(1);
    expect(patchBodies[0]?.version).toBe(0);
    expect(dlg()).not.toBeNull();
    expect(dlg()!.textContent).toContain("已被其他地方修改");
    expect(dlg()!.querySelector<HTMLInputElement>('input[name="name"]')!.value).toBe("未保存项目草稿");
    expect(dlg()!.querySelector<HTMLInputElement>('input[name="summary"]')!.value).toBe("草稿简介");
    expect(host.querySelector("#overview-projects")?.textContent).toContain("他人改的项目");

    // Close dialog and navigate to Settings -> ProjectLimitEditor sends both version and expectedMaxConcurrency.
    await act(async () => {
      const closeBtn = dlg()!.querySelector<HTMLButtonElement>('button[aria-label="关闭"], button[aria-label="Close"]');
      if (closeBtn) closeBtn.click();
      else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.nav-btn[aria-label="设置"]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const limitInput = () => host.querySelector<HTMLInputElement>(`input[name="maxConcurrency-${proj.id}"]`)!;
    expect(limitInput().value).toBe("4");
    await act(async () => setInputValue(limitInput(), "7"));

    // Concurrent update bumps project version 1 -> 2 and maxConcurrency 4 -> 6.
    const concurrent2 = await forward(desk, auth, `/api/projects/${proj.id}`, "PATCH", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: 1, maxConcurrency: 6 }),
    });
    expect(concurrent2.status).toBe(200);

    const limitSaveBtn = limitInput().parentElement!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      limitSaveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(patchBodies).toHaveLength(2);
    expect(patchBodies[1]).toEqual({ maxConcurrency: 7, version: 1, expectedMaxConcurrency: 4 });
    // Conflict message stays visible and input refreshes to latest maxConcurrency (6).
    const limitRow = limitInput().closest(".settings-limit-row")!;
    expect(limitRow.querySelector('[role="alert"]')?.textContent).toContain("已被其他地方修改");
    expect(limitInput().value).toBe("6");

    // Saving again with refreshed version (2) and expectedMaxConcurrency (6) succeeds.
    await act(async () => setInputValue(limitInput(), "8"));
    await act(async () => {
      limitSaveBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(patchBodies).toHaveLength(3);
    expect(patchBodies[2]).toEqual({ maxConcurrency: 8, version: 2, expectedMaxConcurrency: 6 });
    expect(desk.store.tasks.getProject(proj.id)).toMatchObject({ max_concurrency: 8, version: 3 });
  });
});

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

function dialogButton(label: string): HTMLButtonElement {
  const dlg = document.querySelector<HTMLElement>('[role="dialog"]');
  const found = [...(dlg?.querySelectorAll("button") ?? [])].find((item) => item.textContent?.trim() === label);
  if (!found) throw new Error(`missing dialog button ${label}`);
  return found as HTMLButtonElement;
}

function control(label: string): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const fields = [...document.querySelectorAll("label.field")];
  const field = fields.find((item) => item.querySelector(".field-label")?.textContent?.includes(label));
  const found = field?.querySelector("input, select, textarea");
  if (!found) throw new Error(`missing field ${label}`);
  return found as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
}

function setControl(label: string, value: string) {
  setInputValue(control(label), value);
}

function setInputValue(found: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const prototype = found instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : found instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(found, value);
  found.dispatchEvent(new Event("input", { bubbles: true }));
  found.dispatchEvent(new Event("change", { bubbles: true }));
}
