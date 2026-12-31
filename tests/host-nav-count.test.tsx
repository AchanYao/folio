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
    overview: "台面",
    hosts: "宿主机",
    schedules: "定时任务",
    hostsCapsule: "2/2 设备 · Paseo",
    hostsTab: "宿主机 (2)",
    pending: "3 待拍板",
    sessions: "活跃 0 / 共 0",
    menu: ["潮汐台面（总览）", "任务看板与列表", "流程模板", "角色", "外部事件", "定时任务", "自动切模型", "宿主机", "质量度量", "设置", "只读分享页"],
  },
  en: {
    overview: "Deck",
    hosts: "Hosts",
    schedules: "Schedules",
    hostsCapsule: "2/2 hosts · Paseo",
    hostsTab: "Hosts (2)",
    pending: "3 pending",
    sessions: "0 active / 0 total",
    menu: ["Tidal deck (overview)", "Task board and list", "Workflow templates", "Roles", "External events", "Schedules", "Model switch", "Hosts", "Insights", "Settings", "Read-only share page"],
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
  id: name, name, url: "ws://127.0.0.1:6767/ws", transport: "direct", driverType: "paseo",
  capabilities: { interactiveChat: true, worktree: true, workspaceFiles: true, terminal: true, toolPermissions: true, schedules: true, modelCatalog: true, sessionReuse: true, modelSwitch: true },
  place: name,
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

async function press(button: HTMLButtonElement) {
  await act(async () => button.click());
}

function manageItem(label: string) {
  return document.querySelector<HTMLButtonElement>(`.hz-popover.manage-pop [aria-label="${label}"]`);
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

it.each(["zh-CN", "en"] as const)("keeps status capsules, pending count, and manage destinations in the horizon (%s)", async (language) => {
  const text = copy[language];
  await mount(language);
  expect(document.querySelector(".rail, .topbar, .shell")).toBeNull();
  const horizon = document.querySelector<HTMLElement>(".horizon")!;
  expect(horizon).not.toBeNull();
  expect(document.querySelector(".horizon .count")).toBeNull();
  expect(horizon.querySelector(".host-capsule")?.getAttribute("aria-label")).toBe(text.hostsCapsule);
  expect(horizon.querySelector(".triage-alert")?.textContent).toContain(text.pending);
  expect(horizon.querySelector(".triage-alert .dot.warning")).not.toBeNull();
  expect(horizon.querySelector(".hz-nav-deck")?.getAttribute("aria-current")).toBe("page");

  await press(horizon.querySelector<HTMLButtonElement>(".host-capsule")!);
  const hostPop = document.querySelector<HTMLElement>(".hz-popover.hosts-pop")!;
  expect(hostPop).not.toBeNull();
  expect(hostPop.textContent).toContain("本机");
  expect(hostPop.textContent).toContain("远端");
  expect(hostPop.querySelectorAll(".host-row[data-host-id]")).toHaveLength(2);
  await press(hostPop.querySelector<HTMLButtonElement>("button")!);
  expect(location.pathname).toBe("/hosts");
  expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(text.hostsTab);

  await press(document.querySelector<HTMLButtonElement>(".hz-nav-deck")!);
  expect(location.pathname).toBe("/");
  await press(document.querySelector<HTMLButtonElement>(".hz-manage")!);
  const menu = document.querySelector<HTMLElement>(".hz-popover.manage-pop")!;
  expect(menu).not.toBeNull();
  expect([...menu.querySelectorAll(".manage-item[aria-label]")].map((node) => node.getAttribute("aria-label"))).toEqual([...text.menu]);
  expect(menu.querySelector(".count")).toBeNull();
  await press(manageItem(text.hosts)!);
  expect(location.pathname).toBe("/hosts");
  expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();
  expect(location.pathname).toBe("/hosts");

  await press(document.querySelector<HTMLButtonElement>(".hz-manage")!);
  await press(manageItem(text.schedules)!);
  expect(location.pathname).toBe("/schedules");
  expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();

  await press(document.querySelector<HTMLButtonElement>(".hz-nav-deck")!);
  expect(location.pathname).toBe("/");
  expect(document.querySelector<HTMLButtonElement>(".hz-nav-deck")?.getAttribute("aria-current")).toBe("page");
  expect(document.querySelector(".horizon .triage-alert")?.textContent).toContain(text.pending);
  expect(document.querySelector(".horizon .host-capsule")?.getAttribute("aria-label")).toBe(text.hostsCapsule);
});

it.each(["zh-CN", "en"] as const)("splits two-digit pending count so narrow horizons can compact without losing labels (%s)", async (language) => {
  const many = Array.from({ length: 12 }, (_, index) => inboxItem(`tsk_${index}`));
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  localStorage.setItem("folio.onboarding.v1", "skipped");
  localStorage.setItem("folio.theme", "light");
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired: true });
    if (url === "/api/inbox") return Response.json({ items: many });
    if (url.split("?")[0] === "/api/connections") return Response.json({ connections: hosts });
    if (url === "/api/schedules") return Response.json({ hosts: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({ [url.slice(5)]: [] });
  }));
  const hostNode = document.createElement("div");
  document.body.append(hostNode);
  const view = root = createRoot(hostNode);
  await act(async () => view.render(<App />));
  const expected = language === "zh-CN" ? "12 待拍板" : "12 pending";
  const alert = document.querySelector<HTMLButtonElement>(".horizon .triage-alert")!;
  expect(alert.getAttribute("aria-label")).toBe(expected);
  expect(alert.textContent).toBe(expected);
  expect(alert.querySelector(".hz-pending-num")?.textContent).toBe("12");
  expect(alert.querySelector(".hz-pending-word")?.textContent).toBe(language === "zh-CN" ? " 待拍板" : " pending");
  expect(document.querySelector(".horizon .hz-brand .hz-brand-text")?.textContent).toBe("Folio");
});
