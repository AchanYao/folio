// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { AgentViewDto, ConnectionDto, NormalizedAgent } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;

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

function project(partial: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    summary: "", defaultTemplateId: null, defaultConnectionId: "con_a", defaultCwd: "/repo", maxConcurrency: 0,
    defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    worktreeEnabled: false, worktreeBase: null, isDefault: false, version: 0,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
    ...partial,
  };
}

function agent(patch: Partial<NormalizedAgent> = {}): AgentViewDto {
  return {
    ...sampleAgent({
      id: "free-run", title: "排查构建失败", provider: "claude", model: "claude-sonnet", cwd: "/repo/packages/web",
      status: "running", activeTurn: { turnId: "t1", startedAt: null }, updatedAt: "2026-12-07T10:05:00.000Z", ...patch,
    }),
    snapshot: "live", execution: "running", label: "正在执行",
    activeStageBinding: null, paseoUrl: "https://paseo.example/h/srv_a/agent/free-run",
  };
}

function connection(): ConnectionDto {
  return {
    id: "con_a", name: "开发宿主机", url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "本机",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: "2026-12-07T10:00:00.000Z",
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents: [agent()], modelCatalog: null,
  };
}

type Call = { url: string; method: string; body?: string };

async function mountApp(initialPath: string, options: {
  language?: "zh-CN" | "en";
  showOnBoard?: boolean;
  conflictPatch?: { value: boolean };
  calls: Call[];
}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, options.language ?? "zh-CN");
  window.history.replaceState(null, "", initialPath);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const projects = [
    project({ id: "prj_default", name: "默认项目", isDefault: true, defaultConnectionId: null, defaultCwd: "" }),
    project({ id: "prj_pkg", name: "子包", defaultConnectionId: "con_a", defaultCwd: "/repo/packages" }),
  ];
  let stored = { showOnBoard: options.showOnBoard ?? false, version: 0, updatedAt: null as string | null };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    options.calls.push({ url, method, body: init?.body ? String(init.body) : undefined });
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    if (url === "/api/projects") return Response.json({ projects });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url.split("?")[0] === "/api/connections") return Response.json({ connections: [connection()] });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, triageEnabled: true, triagePrompt: "", version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, sourceLabelName: "Folio", sourceLabelColor: "indigo", version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions" && method === "GET") return Response.json(stored);
    if (url === "/api/settings/free-sessions" && method === "PATCH") {
      if (options.conflictPatch) {
        return Response.json({
          error: {
            code: "conflict", message: "游离会话设置已被其他地方修改，请刷新后重试。",
            translations: {
              "zh-CN": { message: "游离会话设置已被其他地方修改，请刷新后重试。" },
              en: { message: "Free-session settings were changed elsewhere. Refresh and try again." },
            },
          },
        }, { status: 409 });
      }
      const body = JSON.parse(String(init?.body)) as { showOnBoard: boolean; version: number };
      stored = { showOnBoard: body.showOnBoard, version: body.version + 1, updatedAt: "2026-12-07T12:00:00.000Z" };
      return Response.json(stored);
    }
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
  return host;
}

async function waitForPage(selector: string) {
  await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
}

it("loads the cached free-session setting at startup, renders read-only board cards and list rows, and never writes", async () => {
  const calls: Call[] = [];
  await mountApp("/tasks", { showOnBoard: true, calls });
  await waitForPage(".free-session-card");
  expect(calls.some((call) => call.url === "/api/settings/free-sessions" && call.method === "GET")).toBe(true);
  const card = document.querySelector<HTMLAnchorElement>(".free-session-card")!;
  expect(card.textContent).toContain("游离会话");
  expect(card.textContent).toContain("排查构建失败");
  expect(card.textContent).toContain("子包");
  expect(card.textContent).toContain("开发宿主机");
  expect(card.querySelectorAll(".chip")).toHaveLength(2);
  expect(card.getAttribute("href")).toBe("https://paseo.example/h/srv_a/agent/free-run");
  expect(card.getAttribute("target")).toBe("_blank");
  expect(card.getAttribute("rel")).toBe("noopener noreferrer");
  expect(document.querySelector(".empty")).toBeNull();
  expect(document.querySelector('.column[data-status="in_progress"] header span')?.textContent).toBe("1");

  const listButton = [...document.querySelectorAll<HTMLButtonElement>(".seg button")].find((button) => button.textContent?.trim() === "列表")!;
  await act(async () => listButton.click());
  await waitForPage(".free-session-row");
  expect(document.querySelector(".empty")).toBeNull();
  expect(document.querySelector("tr.free-session-row a.free-session-row-link")?.getAttribute("href")).toBe("https://paseo.example/h/srv_a/agent/free-run");

  expect(calls.every((call) => call.method === "GET")).toBe(true);
  expect(calls.some((call) => call.url.includes("/api/sessions") || call.url.includes("attach-session"))).toBe(false);
});

it("keeps the setting off by default, saves showOnBoard, syncs the board, and reloads on 409", async () => {
  const calls: Call[] = [];
  const host = await mountApp("/settings", { showOnBoard: false, calls });
  await waitForPage("#settings-free-sessions");
  const sections = [...host.querySelectorAll(".settings-page section")];
  expect(sections).toHaveLength(9);
  expect(sections.at(-2)?.id).toBe("settings-dispatch");
  expect(sections.at(-1)?.id).toBe("settings-about");
  const section = host.querySelector<HTMLElement>("#settings-free-sessions")!;
  expect(section.textContent).toContain("游离会话");
  expect(section.textContent).toContain("在任务看板展示在线游离会话");
  expect(section.textContent).toContain("拖至已结单直接归档");
  expect(section.textContent).toContain("触屏长按卡片后拖动");
  expect(section.textContent).toContain("不创建任务、不写入数据库");
  const select = section.querySelector<HTMLSelectElement>('select[name="showOnBoard"]')!;
  expect(select.value).toBe("off");
  expect([...select.options].map((option) => option.textContent)).toEqual(["关闭（默认）", "开启"]);
  const save = () => [...section.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "保存")!;

  await act(async () => {
    select.value = "on";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(save().disabled).toBe(false);
  await act(async () => save().click());
  await vi.waitFor(() => expect(document.querySelector(".feedback")?.textContent).toContain("游离会话展示设置已保存"));
  const patch = calls.find((call) => call.url === "/api/settings/free-sessions" && call.method === "PATCH")!;
  expect(JSON.parse(patch.body!)).toEqual({ showOnBoard: true, version: 0 });
  expect(select.value).toBe("on");

  // Navigate to the board: the saved value is already in app state, so cards appear without another settings round trip.
  const tasksButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label") === "任务" || button.textContent?.trim() === "任务")!;
  await act(async () => tasksButton.click());
  await waitForPage(".free-session-card");
  expect(calls.every((call) => call.method === "GET" || call.url === "/api/settings/free-sessions")).toBe(true);
});

it("reloads the stored value and shows a conflict alert, and renders the English section copy", async () => {
  const calls: Call[] = [];
  const host = await mountApp("/settings", { showOnBoard: false, conflictPatch: { value: true }, calls, language: "en" });
  await waitForPage("#settings-free-sessions");
  const section = host.querySelector<HTMLElement>("#settings-free-sessions")!;
  expect(section.textContent).toContain("Unmanaged sessions");
  expect(section.textContent).toContain("Show live unmanaged sessions on the task board");
  expect(section.textContent).toContain("drag an awaiting-acceptance session to Finished on the board to archive it");
  expect(section.textContent).toContain("on touch screens, press and hold the card first");
  const select = section.querySelector<HTMLSelectElement>('select[name="showOnBoard"]')!;
  expect(select.value).toBe("off");
  expect([...select.options].map((option) => option.textContent)).toEqual(["Off (default)", "On"]);
  await act(async () => {
    select.value = "on";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => [...section.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === "Save")!.click());
  await vi.waitFor(() => expect(section.querySelector("[role='alert']")?.textContent).toContain("Free-session settings were changed elsewhere"));
  const gets = calls.filter((call) => call.url === "/api/settings/free-sessions" && call.method === "GET");
  expect(gets.length).toBeGreaterThanOrEqual(3);
  expect(select.value).toBe("off");
});