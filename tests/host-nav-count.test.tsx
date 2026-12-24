// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { InboxItemDto } from "../shared/dto/inbox.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";

const copy = {
  "zh-CN": {
    overview: "总览",
    hosts: "宿主机",
    schedules: "定时任务",
    hostsTab: "宿主机 (2)",
    metric: "在线宿主 / 2",
    sessions: "活跃 0 / 共 0",
    dark: "切换到深色模式",
    light: "切换到明亮模式",
    menu: ["质量度量", "流程模板", "角色", "外部事件", "定时任务", "自动切模型", "宿主机", "设置"],
  },
  en: {
    overview: "Overview",
    hosts: "Hosts",
    schedules: "Schedules",
    hostsTab: "Hosts (2)",
    metric: "Hosts online / 2",
    sessions: "0 active / 0 total",
    dark: "Switch to dark mode",
    light: "Switch to light mode",
    menu: ["Insights", "Workflow templates", "Roles", "External events", "Schedules", "Model switch", "Hosts", "Settings"],
  },
} as const;

function inboxItem(taskId: string): InboxItemDto {
  return {
    taskId, title: taskId, projectName: "Folio", status: "blocked", priority: "none", reason: "permission", detail: "waiting",
    updatedAt: "2026-12-14T00:00:00.000Z", stageKind: "agent", stageName: "实现", workflowState: "blocked",
    waitingSince: "2026-12-14T00:00:00.000Z", blockedDependentsCount: 0, blockedDependents: [],
    rejectRisk: { level: "none", count: 0, softLimit: 3, hardLimit: 6, parked: false },
    waitingActor: { kind: "stage_agent", label: "Paseo" },
  };
}

const hosts: ConnectionDto[] = ["本机", "远端"].map((name) => ({
  id: name, name, url: "ws://127.0.0.1:6767/ws", transport: "direct", place: name,
  hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
  connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-14T00:00:00.000Z",
  retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
}));
const inbox = [inboxItem("tsk_a"), inboxItem("tsk_b"), inboxItem("tsk_c")];

let root: Root | undefined;

async function mount(language: keyof typeof copy) {
  window.history.replaceState(null, "", "/");
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  localStorage.setItem("folio.onboarding.v1", "skipped");
  localStorage.setItem("folio.theme", "light");
  localStorage.removeItem("folio.sidebar-collapsed");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired: true });
    if (url === "/api/inbox") return Response.json({ items: inbox });
    if (url.split("?")[0] === "/api/connections") return Response.json({ connections: hosts });
    if (url === "/api/schedules") return Response.json({ hosts: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({ [url.slice(5)]: [] });
  }));
  const hostNode = document.createElement("div");
  document.body.append(hostNode);
  const view = root = createRoot(hostNode);
  await act(async () => view.render(<App />));
}

function navButton(scope: ParentNode, label: string) {
  const button = [...scope.querySelectorAll<HTMLButtonElement>("button.nav-btn")].find((node) => node.getAttribute("aria-label") === label);
  expect(button, label).toBeTruthy();
  return button!;
}

function badge(scope: ParentNode, label: string) {
  return navButton(scope, label).querySelector(".count")?.textContent ?? null;
}

async function press(button: HTMLButtonElement) {
  await act(async () => button.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["zh-CN", "en"] as const)("hides the hosts nav badge while hosts are online (%s)", async (language) => {
  const text = copy[language];
  await mount(language);
  const rail = () => document.querySelector(".rail");
  expect(rail()).not.toBeNull();
  expect(document.querySelector(".shell")?.getAttribute("data-sidebar-collapsed")).toBe("false");
  expect(badge(rail()!, text.hosts)).toBeNull();
  expect(badge(rail()!, text.overview)).toBe("3");
  expect([...document.querySelectorAll(".rail .count")].map((node) => node.textContent)).toEqual(["3"]);
  const metric = [...document.querySelectorAll(".metric")].find((node) => node.querySelector(".metric-label")?.textContent === text.metric);
  expect(metric?.querySelector(".metric-value")?.textContent).toBe("2");
  expect(document.body.textContent).toContain("本机");
  expect(document.body.textContent).toContain("远端");

  await press(navButton(rail()!, text.hosts));
  expect(location.pathname).toBe("/hosts");
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(text.hostsTab);
  expect([...document.querySelectorAll(".hosts-page .tiny")].map((node) => node.textContent).filter((line) => line === text.sessions)).toHaveLength(2);
  expect(badge(rail()!, text.hosts)).toBeNull();

  await press(navButton(rail()!, text.overview));
  expect(location.pathname).toBe("/");
  await press(document.querySelector<HTMLButtonElement>(".sidebar-toggle")!);
  expect(document.querySelector(".shell")?.getAttribute("data-sidebar-collapsed")).toBe("true");
  expect(badge(rail()!, text.hosts)).toBeNull();
  expect(badge(rail()!, text.overview)).toBe("3");
  await press(navButton(rail()!, text.hosts));
  expect(location.pathname).toBe("/hosts");
  expect(badge(rail()!, text.hosts)).toBeNull();

  await press(navButton(rail()!, text.overview));
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: language === "en" ? 375 : 768 });
  await act(async () => window.dispatchEvent(new Event("resize")));
  await press(document.querySelector<HTMLButtonElement>(".manage-toggle")!);
  const menu = document.querySelector(".manage-menu");
  expect(menu).not.toBeNull();
  expect([...menu!.querySelectorAll("button.nav-btn")].map((node) => node.getAttribute("aria-label"))).toEqual([...text.menu]);
  expect(menu!.querySelector(".count")).toBeNull();
  expect(badge(rail()!, text.overview)).toBe("3");
  await press(navButton(menu!, text.hosts));
  expect(location.pathname).toBe("/hosts");
  expect(document.querySelector(".manage-menu")).toBeNull();
  expect(badge(rail()!, text.hosts)).toBeNull();

  await press(document.querySelector<HTMLButtonElement>(".manage-toggle")!);
  await press(navButton(document.querySelector(".manage-menu")!, text.schedules));
  expect(location.pathname).toBe("/schedules");
  expect(document.querySelector(".manage-menu")).toBeNull();

  await press(navButton(rail()!, text.overview));
  expect(badge(rail()!, text.hosts)).toBeNull();
  expect(badge(rail()!, text.overview)).toBe("3");
  await press(document.querySelector<HTMLButtonElement>(`button[aria-label="${text.dark}"]`)!);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(badge(rail()!, text.hosts)).toBeNull();
  expect(badge(rail()!, text.overview)).toBe("3");
  await press(document.querySelector<HTMLButtonElement>(`button[aria-label="${text.light}"]`)!);
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(badge(rail()!, text.hosts)).toBeNull();
  expect([...document.querySelectorAll(".rail .count")].map((node) => node.textContent)).toEqual(["3"]);
});
