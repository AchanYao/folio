// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import type { TaskDto } from "../shared/dto/task.js";
import { transformAppearanceHtml } from "../client/appearance-html.js";
import { appearanceColor } from "../shared/appearance.js";
import { appearancePalette } from "../client/src/lib/appearance-palette.js";

const key = "folio.theme";
const names = /^(Appearance|外观)$/;
const task: TaskDto = {
  id: "tsk_theme", projectId: "prj_theme", projectName: "Project", title: "Theme fixture", description: "",
  acceptanceCriteria: "", nextAction: "", status: "backlog", priority: "none", taskTypeId: null, taskType: null, ownerType: "human", ownerName: "Owner", ownerAgentKey: null,
  reviewerName: "", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  completedAt: null, closedAt: null, closedBy: null, closeReason: null, templateId: null,
  archiveAgentOnStageDeliver: false, reuseStageAgent: false, archiveWorkspaceOnWorkflowComplete: false,
  currentStageId: null, currentRunId: null, workflowState: "idle", externalRef: null, externalUrl: "",
  externalSourceId: null, autoRejectCount: 0, maxRejects: 3, rejectLimitPrompt: "", autoRejectSourceStageId: null, worktreeEnabled: null, worktreeBase: null,
  currentStageName: null, currentStagePosition: null, stageCount: 0, linkCount: 0,
};
let root: Root | undefined;

function systemTheme(dark: boolean) {
  const media = Object.assign(new EventTarget(), { matches: dark });
  vi.stubGlobal("matchMedia", (query: string) => {
    expect(query).toBe("(prefers-color-scheme: dark)");
    return media;
  });
  return async (next: boolean) => {
    await act(async () => {
      media.matches = next;
      media.dispatchEvent(new Event("change"));
    });
  };
}

async function mount(signedIn: boolean, path = "/") {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  window.history.replaceState(null, "", path);
  api.csrf = null;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (raw: string, _init?: RequestInit) => {
    const { pathname } = new URL(raw, location.origin);
    if (pathname === "/api/meta") return Response.json({ demo: true, dataDirName: "demo" });
    if (pathname === "/api/auth/login") signedIn = true;
    if (pathname === "/api/auth/logout") {
      signedIn = false;
      return Response.json({ ok: true });
    }
    if (!signedIn) return Response.json({}, { status: 401 });
    if (pathname === "/api/auth/me" || pathname === "/api/auth/login") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (pathname === "/api/inbox") return Response.json({ items: [] });
    if (pathname === "/api/tasks") return Response.json({ tasks: [task] });
    if (pathname === `/api/tasks/${task.id}`) return Response.json({
      task, acceptanceAction: null, artifacts: [], activity: [], associations: [], dispatches: [],
      stages: [], runs: [], comments: [], attachments: [], links: [], currentWorkspace: null,
    });
    return Response.json({ [pathname.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return fetch;
}

function buttons(container: ParentNode = document) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].filter((button) => names.test(button.getAttribute("aria-label") ?? ""));
}

function trigger(label: string) {
  const all = buttons();
  expect(all).toHaveLength(1);
  const [button] = all;
  expect(button.closest(".horizon")).not.toBeNull();
  expect(button.getAttribute("aria-label")).toBe(label);
  expect(button.title).toBe(label);
  expect(button.tabIndex).toBe(0);
  return button;
}

function byName(label: string, container: ParentNode = document) {
  const result = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label);
  expect(result, label).toBeDefined();
  return result!;
}

async function selectAppearance(label: string, polarity: string, done: string, style?: string) {
  const button = trigger(label);
  await act(async () => button.click());
  const dialog = document.querySelector('.appearance-popover[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  if (style) await act(async () => byName(style, dialog).click());
  await act(async () => byName(polarity, dialog).click());
  expect(byName(polarity, dialog).getAttribute("aria-pressed")).toBe("true");
  await act(async () => byName(done, dialog).click());
  await vi.waitFor(() => expect(document.activeElement).toBe(button));
}

function enter(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const theme = () => document.documentElement.dataset.theme;
const themeColor = () => document.querySelector('meta[name="theme-color"]')?.getAttribute("content");

function ensureThemeColorMeta() {
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "";
    document.head.append(meta);
  }
  return meta;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-style");
  document.documentElement.style.removeProperty("color-scheme");
  document.querySelector('meta[name="theme-color"]')?.remove();
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  api.csrf = null;
});

it("keeps the task, query and unsent comment intact during a bilingual round trip", async () => {
  systemTheme(false);
  localStorage.setItem("folio.interface-language", "en");
  const path = `/tasks/${task.id}`;
  const fetch = await mount(true, path);
  const button = trigger("Appearance");
  await act(async () => byName("Search").click());
  const query = document.querySelector<HTMLInputElement>("input.search")!;
  const comment = document.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    enter(query, task.title);
    enter(comment, "Unsent comment");
  });
  await act(async () => document.querySelector<HTMLButtonElement>(".cmd-close")!.click());
  await selectAppearance("Appearance", "Dark", "Done", "Forest Ink");
  expect(theme()).toBe("dark");
  expect(document.documentElement.dataset.style).toBe("forest");
  expect(trigger("Appearance")).toBe(button);
  await act(async () => byName("Manage").click());
  const language = document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!;
  expect(document.querySelectorAll(".language-select")).toHaveLength(1);
  await act(async () => {
    language.value = "zh-CN";
    language.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => language.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await selectAppearance("外观", "浅色", "完成");
  expect(theme()).toBe("light");
  expect(trigger("外观")).toBe(button);
  expect(location.pathname).toBe(path);
  expect(document.body.textContent).toContain(task.title);
  expect(document.querySelector("textarea")).toBe(comment);
  await act(async () => byName("检索").click());
  expect(document.querySelector<HTMLInputElement>("input.search")?.value).toBe(task.title);
  expect(comment.value).toBe("Unsent comment");
  expect(fetch.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
});

it("puts no second switch in a Radix portal", async () => {
  systemTheme(false);
  localStorage.setItem("folio.interface-language", "en");
  await mount(true);
  await selectAppearance("Appearance", "Dark", "Done");
  const create = [...document.querySelectorAll("#overview-projects button")].find((button) => button.textContent === "New project") as HTMLButtonElement;
  await act(async () => create.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.closest(".app-root")).toBeNull();
  expect(buttons(dialog)).toEqual([]);
  expect(buttons()).toHaveLength(1);
  expect(theme()).toBe("dark");
});

it.each([[false, null], [true, null], [true, "sepia"]] as const)("defaults from system (%s) with stored value %s without writing", async (dark, saved) => {
  if (saved) localStorage.setItem(key, saved);
  const changeSystem = systemTheme(dark);
  await mount(false);
  expect(document.querySelector(".login-card")).not.toBeNull();
  expect(buttons()).toEqual([]);
  expect(theme()).toBe(dark ? "dark" : "light");
  await changeSystem(!dark);
  expect(theme()).toBe(dark ? "light" : "dark");
  expect(localStorage.getItem(key)).toBe(saved);
});

it("locks an explicit theme across system changes, remount, sign-out and sign-in", async () => {
  const changeSystem = systemTheme(true);
  localStorage.setItem("folio.interface-language", "en");
  await mount(true);
  await changeSystem(false);
  await selectAppearance("Appearance", "Dark", "Done", "Instrument");
  expect(localStorage.getItem(key)).toBe("dark");
  expect(localStorage.getItem("folio.style")).toBe("instrument");
  await changeSystem(true);
  await changeSystem(false);
  expect(theme()).toBe("dark");
  await mount(true);
  expect(theme()).toBe("dark");
  expect(document.documentElement.dataset.style).toBe("instrument");
  await act(async () => byName("Manage").click());
  await act(async () => byName("Sign out").click());
  expect(buttons()).toEqual([]);
  expect(theme()).toBe("dark");
  const login = document.querySelector<HTMLFormElement>(".login-card")!;
  await act(async () => login.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await selectAppearance("Appearance", "Light", "Done");
  expect(localStorage.getItem(key)).toBe("light");
  await changeSystem(true);
  expect(theme()).toBe("light");
});

it("switches and locks for this page when storage reads and writes throw", async () => {
  const changeSystem = systemTheme(true);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Unavailable"); });
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["en"]);
  await mount(true);
  await selectAppearance("Appearance", "Light", "Done");
  expect(theme()).toBe("light");
  await changeSystem(false);
  await changeSystem(true);
  expect(theme()).toBe("light");
  await selectAppearance("Appearance", "Dark", "Done");
  expect(theme()).toBe("dark");
});

it.each([
  ["dark", false, "dark"], ["light", true, "light"], [null, true, "dark"],
  ["sepia", true, "dark"], [null, undefined, "light"], ["throws", true, "dark"],
] as const)("sets the initial root theme before the app loads (saved %s, system dark %s)", (saved, dark, expected) => {
  const html = transformAppearanceHtml(readFileSync(new FileURL("../client/index.html", import.meta.url), "utf8"));
  const page = new DOMParser().parseFromString(html, "text/html");
  const storage = {
    getItem: vi.fn((name: string) => {
      if (saved === "throws") throw new Error("Unavailable");
      return name === key ? saved : "invalid-style";
    }),
    setItem: vi.fn(),
  };
  const window = { matchMedia: dark === undefined ? undefined : () => ({ matches: dark }), localStorage: storage };
  const navigator = { languages: ["en-US"], language: "en-US" };
  for (const script of page.head.querySelectorAll("script:not([src]):not([type=module])")) {
    runInNewContext(script.textContent ?? "", { document: page, localStorage: storage, navigator, window });
  }
  expect(page.documentElement.dataset.style).toBe("classic");
  expect(page.documentElement.dataset.theme).toBe(expected);
  expect(page.documentElement.style.colorScheme).toBe(expected);
  expect(page.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
    .toBe(appearanceColor(appearancePalette, "classic", expected, "--canvas"));
  if (saved !== "throws") expect(storage.getItem).toHaveBeenCalledWith(key);
  expect(storage.setItem).not.toHaveBeenCalled();
});

it("keeps meta[name=theme-color] in sync when switching themes or following system changes", async () => {
  ensureThemeColorMeta();
  const changeSystem = systemTheme(false);
  localStorage.setItem("folio.interface-language", "en");
  await mount(true);
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "classic", "light", "--canvas"));
  await changeSystem(true);
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "classic", "dark", "--canvas"));
  await selectAppearance("Appearance", "Light", "Done", "Monochrome");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "mono", "light", "--canvas"));
  await selectAppearance("Appearance", "Dark", "Done");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "mono", "dark", "--canvas"));
});

it("updates explicit Automatic night at the local minute boundary and receives another tab's preference", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(2026, 11, 31, 22, 59, 59, 900));
  systemTheme(false);
  localStorage.setItem("folio.interface-language", "en");
  localStorage.setItem(key, "auto");
  await mount(false);
  expect(theme()).toBe("light");
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(theme()).toBe("dark");
  expect(localStorage.getItem(key)).toBe("auto");

  vi.setSystemTime(new Date(2027, 0, 1, 7));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(theme()).toBe("light");
  await act(async () => {
    localStorage.setItem("folio.style", "forest");
    window.dispatchEvent(new StorageEvent("storage", { key: "folio.style", newValue: "forest" }));
  });
  expect(document.documentElement.dataset.style).toBe("forest");
});

it("defaults to Classic Indigo first in the picker, preserves saved styles, and syncs theme-color in both languages", async () => {
  ensureThemeColorMeta();
  systemTheme(false);
  localStorage.setItem("folio.interface-language", "en");
  await mount(true);
  expect(document.documentElement.dataset.style).toBe("classic");
  expect(localStorage.getItem("folio.style")).toBeNull();
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "classic", "light", "--canvas"));

  await act(async () => trigger("Appearance").click());
  const dialog = document.querySelector('.appearance-popover[role="dialog"]')!;
  const styleButtons = [...dialog.querySelectorAll<HTMLButtonElement>(".appearance-styles button")];
  expect(styleButtons.map((btn) => btn.getAttribute("aria-label"))).toEqual([
    "Classic Indigo", "Atelier Paper", "Instrument", "Forest Ink", "Monochrome",
  ]);
  expect(styleButtons[0]!.getAttribute("aria-pressed")).toBe("true");
  await act(async () => byName("Done", dialog).click());

  await selectAppearance("Appearance", "Light", "Done", "Atelier Paper");
  expect(document.documentElement.dataset.style).toBe("atelier");
  expect(localStorage.getItem("folio.style")).toBe("atelier");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "atelier", "light", "--canvas"));

  // Existing saved preference (e.g. atelier) must remain untouched across reloads.
  await mount(true);
  expect(document.documentElement.dataset.style).toBe("atelier");
  expect(localStorage.getItem("folio.style")).toBe("atelier");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "atelier", "light", "--canvas"));

  await act(async () => byName("Manage").click());
  const language = document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!;
  await act(async () => {
    language.value = "zh-CN";
    language.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => language.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

  await selectAppearance("外观", "深色", "完成", "经典靛蓝");
  expect(document.documentElement.dataset.style).toBe("classic");
  expect(theme()).toBe("dark");
  expect(localStorage.getItem("folio.style")).toBe("classic");
  expect(localStorage.getItem(key)).toBe("dark");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "classic", "dark", "--canvas"));

  await mount(true);
  expect(document.documentElement.dataset.style).toBe("classic");
  expect(theme()).toBe("dark");
  expect(themeColor()).toBe(appearanceColor(appearancePalette, "classic", "dark", "--canvas"));
});
