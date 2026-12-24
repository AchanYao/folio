// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";

let root: Root | undefined;

async function mount(pathname: string, signedIn = true, authRequired = true) {
  window.history.replaceState(null, "", pathname);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let authorized = signedIn;
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired });
    if (url === "/api/auth/login") authorized = true;
    if (!authorized) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
    if (url === "/api/auth/me" || url === "/api/auth/login") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired });
    if (url === "/api/auth/logout") {
      authorized = false;
      return Response.json({});
    }
    if (url.startsWith("/api/tasks/")) return Response.json({ error: { message: "没有这项任务。" } }, { status: 404 });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, triageEnabled: true, triagePrompt: "", version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, rules: [{ id: "source", builtin: true, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "source" } }, { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } }], version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/event-sources") return Response.json({ sources: [] });
    if (url.startsWith("/api/events?")) return Response.json({ events: [] });
    if (url === "/api/schedules") return Response.json({ hosts: [] });
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  const view = root = createRoot(host);
  await act(async () => view.render(<App />));
  return {
    host, fetch,
    expire: () => { authorized = false; },
    enablePassphrase: () => { authRequired = true; authorized = false; },
    establishSharedSession: () => { authorized = true; },
  };
}

function activeNavigation() {
  return document.querySelector('.nav-btn[aria-current="page"]')?.getAttribute("aria-label");
}

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.removeItem("folio.sidebar-collapsed");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the model switch page from its address and from manage navigation", async () => {
  const { host } = await mount("/model-switch");
  expect(location.pathname).toBe("/model-switch");
  expect(activeNavigation()).toBe("自动切模型");
  expect(host.textContent).toContain("自动切模型");
  await click("管理");
  expect(document.querySelector(".manage-menu")?.textContent).toContain("自动切模型");
});

it("opens the decoded task directly, leaves a missing task at its URL, and returns to the board", async () => {
  const { host, fetch } = await mount("/tasks/tsk_%E6%A1%88%3F%25/");
  expect(location.pathname).toBe("/tasks/tsk_%E6%A1%88%3F%25");
  expect(host.textContent).toContain("没有这项任务。");
  expect(activeNavigation()).toBe("任务");
  expect(fetch.mock.calls.map(([url]) => url)).toContain("/api/tasks/tsk_%E6%A1%88%3F%25");
  expect(fetch.mock.calls.some(([url]) => url.startsWith("/api/tasks?") || url === "/api/tokens")).toBe(false);
  await click("返回任务");
  expect(location.pathname).toBe("/tasks");
  expect(host.querySelector(".detail-page")).toBeNull();
  expect(fetch.mock.calls.some(([url]) => url.startsWith("/api/tasks?"))).toBe(true);
});

it("writes the selected main route once and syncs back/forward without adding entries", async () => {
  const { host, fetch } = await mount("/");
  const push = vi.spyOn(history, "pushState");
  for (const [label, pathname] of [["任务", "/tasks"], ["流程模板", "/templates"], ["外部事件", "/events"], ["定时任务", "/schedules"], ["宿主机", "/hosts"]]) {
    await click(label);
    expect(location.pathname).toBe(pathname);
    expect(activeNavigation()).toBe(label);
  }
  expect(fetch.mock.calls.map(([url]) => url)).toContain("/api/tokens");
  await click("宿主机");
  expect(push).toHaveBeenCalledTimes(5);
  await act(async () => history.back());
  expect(location.pathname).toBe("/schedules");
  expect(activeNavigation()).toBe("定时任务");
  await act(async () => history.forward());
  expect(location.pathname).toBe("/hosts");
  expect(activeNavigation()).toBe("宿主机");
  expect(host.querySelector(".detail-page")).toBeNull();
  expect(push).toHaveBeenCalledTimes(5);
});

it.each(["/tasks/tsk_nonexistent", "/hosts"])("preserves %s across login and logout", async (pathname) => {
  const { host, fetch } = await mount(pathname, false);
  expect(host.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe(pathname);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/meta", "/api/auth/me"]);
  for (let i = 0; i < 2; i += 1) {
    await click("进入 Folio");
    expect(location.pathname).toBe(pathname);
    expect(activeNavigation()).toBe(pathname === "/hosts" ? "宿主机" : "任务");
    expect(host.querySelector(".login-card")).toBeNull();
    await click("退出");
    expect(location.pathname).toBe(pathname);
    expect(host.querySelector(".login-card")).not.toBeNull();
  }
});

it("preserves /settings across login and logout", async () => {
  const { host } = await mount("/settings", false);
  expect(host.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe("/settings");
  await click("进入 Folio");
  expect(location.pathname).toBe("/settings");
  expect(host.querySelector(".settings-page")).not.toBeNull();
  expect(host.querySelector('.rail-footer .nav-btn[aria-current="page"]')?.getAttribute("aria-label")).toBe("设置");
  await click("退出");
  expect(location.pathname).toBe("/settings");
  expect(host.querySelector(".login-card")).not.toBeNull();
});

it("opens settings from the address, the rail, and the manage menu, including a collapsed rail", async () => {
  localStorage.setItem("folio.sidebar-collapsed", "1");
  const { host } = await mount("/settings");
  expect(location.pathname).toBe("/settings");
  expect(host.querySelector(".shell")?.getAttribute("data-sidebar-collapsed")).toBe("true");
  const footer = host.querySelector(".rail-footer .nav-btn");
  expect(footer?.getAttribute("aria-label")).toBe("设置");
  expect(footer?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector(".settings-page")?.textContent).toContain("个人资料");
  expect(host.querySelector(".settings-page .language-select")).toBeNull();
  expect(host.querySelectorAll(".settings-page section")).toHaveLength(9);
  expect(host.querySelector("#settings-scheduling")).not.toBeNull();
  expect(host.querySelector("#settings-timeout")).not.toBeNull();
  expect(host.querySelector("#settings-task-types")).not.toBeNull();
  expect(host.querySelector("#settings-paseo-workspace-labels")).not.toBeNull();
  expect(host.querySelector("#settings-dispatch")).not.toBeNull();
  expect(host.querySelector("#settings-about")).not.toBeNull();
  await click("任务");
  expect(location.pathname).toBe("/tasks");
  await act(async () => history.back());
  expect(location.pathname).toBe("/settings");
  expect(host.querySelector(".settings-page")).not.toBeNull();
  await click("展开侧栏");
  expect(host.querySelector(".shell")?.getAttribute("data-sidebar-collapsed")).toBe("false");
  await click("总览");
  await click("管理");
  const menuItem = [...document.querySelectorAll("button")].find((node) => node.closest(".manage-menu") && node.getAttribute("aria-label") === "设置");
  expect(menuItem).toBeDefined();
  await act(async () => menuItem!.click());
  expect(location.pathname).toBe("/settings");
  expect(host.querySelector(".manage-menu")).toBeNull();
});

it("enters /hosts without a sign-out control until passphrase protection is enabled", async () => {
  const { host, enablePassphrase } = await mount("/hosts", true, false);
  expect(activeNavigation()).toBe("宿主机");
  expect(host.querySelector(".login-card")).toBeNull();
  expect(host.querySelector(".sign-out")).toBeNull();
  enablePassphrase();
  await act(async () => {
    await expect(api.request("/api/projects")).rejects.toMatchObject({ status: 401 });
  });
  expect(host.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe("/hosts");
  await click("进入 Folio");
  expect(activeNavigation()).toBe("宿主机");
  expect(host.querySelector(".sign-out")?.getAttribute("aria-label")).toBe("退出");
});

it("does not ask for a new session while another tab holds the bootstrap lock", async () => {
  const firstTab = Promise.withResolvers<void>();
  const request = vi.fn(async (_name: string, _options: LockOptions, callback: () => Promise<unknown>) => {
    await firstTab.promise;
    return callback();
  });
  vi.stubGlobal("navigator", { languages: ["zh-CN"], locks: { request } });
  const { host, establishSharedSession } = await mount("/hosts", false, false);
  expect(host.querySelector(".login-card")).toBeNull();
  expect(host.querySelector(".topbar")).toBeNull();
  establishSharedSession();
  await act(async () => firstTab.resolve());
  expect(activeNavigation()).toBe("宿主机");
});

it("preserves the task route when an existing resource poll detects session expiry", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { host, expire } = await mount("/tasks/tsk_nonexistent");
  expect(host.querySelector(".detail-page")).not.toBeNull();
  expire();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(host.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe("/tasks/tsk_nonexistent");
});

it.each(["/unknown", "/tasks/a/b", "/tasks/%E0%A4%A", "/tasks/a%2Fb", "/tasks//"])("replaces invalid path %s only after login", async (pathname) => {
  const { host } = await mount(pathname, false);
  expect(host.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe(pathname);
  const push = vi.spyOn(history, "pushState");
  await click("进入 Folio");
  expect(location.pathname).toBe("/");
  expect(activeNavigation()).toBe("总览");
  expect(push).not.toHaveBeenCalled();
});
