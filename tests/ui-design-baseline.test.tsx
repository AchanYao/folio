// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";

const repo = "https://github.com/AchanYao/folio";
let root: Root | undefined;

async function mount(path = "/", { authRequired = true, projects = [] as unknown[], connections = [] as unknown[], schedules = [] as unknown[] }: { authRequired?: boolean; projects?: unknown[]; connections?: unknown[]; schedules?: unknown[] } = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  window.history.replaceState(null, "", path);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner", authRequired });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url.startsWith("/api/connections")) return Response.json({ connections });
    if (url === "/api/templates") return Response.json({ templates: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (url === "/api/schedules") return Response.json({ hosts: [{ connectionId: "con_1", connectionName: "Host", online: true, error: null, schedules }] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const view = root = createRoot(host);
  await act(async () => view.render(<App />));
  return host;
}

async function openManage() {
  const trigger = document.querySelector<HTMLButtonElement>(".hz-manage")!;
  await act(async () => trigger.click());
  return document.querySelector<HTMLElement>(".hz-popover.manage-pop")!;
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

it("replaces the rail and top bar with a 32px horizon and keeps system controls in Manage", async () => {
  const host = await mount();
  expect(host.querySelector(".rail, .topbar, .rail-footer, .sidebar-toggle")).toBeNull();
  const horizon = host.querySelector<HTMLElement>(".horizon")!;
  expect(horizon).not.toBeNull();
  expect(horizon.querySelector("input.search")).toBeNull();
  expect(horizon.querySelector(".hz-brand")?.getAttribute("aria-label")).toBe("Folio");
  expect(horizon.querySelector(".hz-nav-deck")?.getAttribute("aria-current")).toBe("page");
  expect(horizon.querySelector(".hz-nav-tasks")?.getAttribute("aria-current")).toBeNull();
  expect(horizon.querySelector(".hz-search")?.getAttribute("aria-label")).toBe("检索");
  expect(horizon.querySelector(".triage-alert")).toBeNull();
  expect(horizon.querySelector(".hz-zero")?.textContent).toContain("没有待拍板");

  const toggles = host.querySelectorAll(".appearance-trigger");
  expect(toggles).toHaveLength(1);
  expect(horizon.contains(toggles[0]!)).toBe(true);

  const manage = await openManage();
  expect(manage).not.toBeNull();
  expect(manage.getAttribute("role")).toBe("dialog");
  expect(manage.querySelector(".manage-utilities .language-select")?.classList.contains("ui-select")).toBe(true);
  expect(manage.querySelector(".manage-utilities .language-select")?.getAttribute("data-size")).toBe("sm");
  expect(manage.querySelector(".shortcuts-trigger")?.getAttribute("aria-keyshortcuts")).toBe("?");
  const link = manage.querySelector<HTMLAnchorElement>(`.manage-utilities a[href="${repo}"]`)!;
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link.getAttribute("aria-label")).toBe("在 GitHub 上给 Folio 点星");
  expect(manage.querySelector(".manage-utilities .sign-out")?.getAttribute("aria-label")).toBe("退出");
  expect(manage.querySelector(".appearance-trigger")).toBeNull();
  expect(document.querySelectorAll(".appearance-trigger")).toHaveLength(1);
  expect(document.querySelectorAll(".language-select")).toHaveLength(1);

  const destinations = [...manage.querySelectorAll<HTMLButtonElement>(".manage-item[aria-label]")].map((item) => item.getAttribute("aria-label"));
  expect(destinations).toEqual([
    "潮汐台面（总览）", "任务看板与列表", "流程模板", "角色", "外部事件", "定时任务", "自动切模型", "宿主机", "质量度量", "设置", "只读分享页",
  ]);
  expect(manage.querySelector<HTMLAnchorElement>('.manage-item[href="/share"]')).not.toBeNull();

  await act(async () => manage.querySelector<HTMLButtonElement>('.manage-item[aria-label="设置"]')!.click());
  expect(document.querySelector(".hz-popover.manage-pop")).toBeNull();
  expect(window.location.pathname).toBe("/settings");
  expect(host.querySelector(".settings-page")).not.toBeNull();
  expect(host.querySelector(".settings-page .language-select")).toBeNull();

  const again = await openManage();
  expect(again.querySelector('.manage-item[aria-label="设置"]')?.getAttribute("aria-current")).toBe("page");
});

it("moves New project into the overview projects band and opens the full task form from the deck entry", async () => {
  const host = await mount("/", { projects: [{
    id: "prj_1", name: "Folio", isDefault: true, summary: "", defaultTemplateId: null, defaultConnectionId: null,
    defaultCwd: "", defaultModelCandidates: [], defaultPromptTemplate: "", worktreeBase: null, worktreeEnabled: true,
    version: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", archivedAt: null,
    counts: { backlog: 0, in_progress: 0, blocked: 0, awaiting_review: 0, done: 0, closed: 0 },
  }] });
  const projects = host.querySelector<HTMLElement>("#overview-projects")!;
  const buttons = [...projects.querySelectorAll<HTMLButtonElement>(".pool-tools button")];
  expect(buttons.map((button) => button.textContent?.trim())).toEqual(["新建项目", "生成初始化任务"]);
  expect(host.querySelector("#overview-inbox")?.getAttribute("aria-labelledby")).toBe("overview-inbox-heading");

  await act(async () => buttons[0]!.click());
  expect(document.querySelector('[role="dialog"] .dialog-title')?.textContent).toBe("新建项目");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

  const fullForm = [...host.querySelectorAll<HTMLButtonElement>(".entry-dock button")].find((button) => button.textContent?.trim() === "完整表单")!;
  await act(async () => fullForm.click());
  expect(document.querySelector('[role="dialog"] .dialog-title')?.textContent).toBe("新建任务");
});

it("hides the sign-out control in Manage when passphrase protection is off", async () => {
  const host = await mount("/", { authRequired: false });
  expect(host.querySelector(".sign-out")).toBeNull();
  const manage = await openManage();
  expect(manage.querySelector(".manage-utilities .sign-out")).toBeNull();
});

it("sends the schedules digest action to /schedules instead of the settings resource pools", async () => {
  const host = await mount("/", {
    connections: [{
      id: "con_1", name: "Host", url: "ws://127.0.0.1:6767/ws", transport: "direct", driverType: "paseo",
      capabilities: { worktree: true }, place: "本机", freshness: "live", agents: [], observedAt: "2026-01-01T00:00:00.000Z",
    }],
    schedules: [{
      id: "sch_1", connectionId: "con_1", connectionName: "Host", name: "Nightly", prompt: "Check",
      promptRedacted: false, cadence: { type: "every", everyMs: 3_600_000 }, target: { type: "agent", agentId: "agent_1" },
      status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: null, lastRunAt: null, pausedAt: null, expiresAt: null, maxRuns: null,
    }],
  });
  await vi.waitFor(() => expect(host.querySelector(".schedule-digest")).not.toBeNull());
  await act(async () => host.querySelector<HTMLElement>(".schedule-digest summary")!.click());
  expect(host.querySelector(".schedule-digest")?.hasAttribute("open")).toBe(true);
  const open = host.querySelector<HTMLButtonElement>(".schedule-digest .ui-disclosure-body button");
  expect(open).toBeTruthy();
  await act(async () => open!.click());
  expect(window.location.pathname).toBe("/schedules");
});