// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { Settings } from "../client/src/views/settings.js";
import type { TaskTypeDto } from "../shared/dto/task.js";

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

type FreeSessionRequest = (method: string, init?: RequestInit) => Response | Promise<Response>;

async function mount(language: "zh-CN" | "en" = "zh-CN", profile?: () => Promise<Response> | Response, session = { signedIn: true }, options: {
  page?: ReactElement;
  freeSessions?: FreeSessionRequest;
  taskTypes?: TaskTypeDto[];
} = {}) {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const calls: Array<{ url: string; method: string }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method });
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") {
      if (!session.signedIn) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    }
    if (url === "/api/profile" && method === "PATCH" && profile) return profile();
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return options.freeSessions?.(method, init) ?? Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, rules: [{ id: "source", builtin: true, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "source" } }, { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } }], version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/task-types") return Response.json({ taskTypes: options.taskTypes ?? [] });
    if (url === "/api/projects" || url === "/api/inbox" || url === "/api/connections") return Response.json({ [url.slice(5)]: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(options.page ?? <App />));
  return { host, calls };
}

function input(): HTMLInputElement {
  const field = document.querySelector("input[name='displayName']");
  if (!(field instanceof HTMLInputElement)) throw new Error("missing display name field");
  return field;
}

async function typeName(value: string) {
  const field = input();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function saveButton(): HTMLButtonElement {
  const button = [...document.querySelectorAll(".settings-page button")].find((node) => node instanceof HTMLButtonElement && (node.textContent === "保存" || node.textContent === "Save" || node.textContent === "保存中…" || node.textContent === "Saving…"));
  if (!(button instanceof HTMLButtonElement)) throw new Error("missing save button");
  return button;
}

async function chooseLanguage(host: Element, value: "zh-CN" | "en") {
  const opened = !host.querySelector(".language-select");
  if (opened) await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  const select = host.querySelector<HTMLSelectElement>(".language-select")!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  if (opened) await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
}

it("switches language both ways without reloading settings or replacing unsaved drafts", async () => {
  const taskType: TaskTypeDto = {
    id: "tt_release", name: "Release", builtinKey: null, isCustomName: true, enabled: true, disabledAt: null,
    sortOrder: 10, taskCount: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const { host, calls } = await mount("zh-CN", undefined, undefined, { taskTypes: [taskType] });
  const watched = ["/api/settings/free-sessions", "/api/settings/scheduling", "/api/task-types"];
  const loads = () => watched.map((url) => calls.filter((call) => call.url === url && call.method === "GET").length);
  const free = host.querySelector<HTMLSelectElement>('select[name="showOnBoard"]')!;
  const rule = host.querySelector<HTMLSelectElement>('select[name="schedulingPolicy"]')!;
  const add = host.querySelector<HTMLInputElement>('input[name="taskTypeName"]')!;
  const typeSection = host.querySelector("#settings-task-types")!;
  expect(free.disabled).toBe(false);
  expect(rule.disabled).toBe(false);
  expect(typeSection.querySelector(".settings-task-type-name")?.textContent).toBe("Release");
  const before = loads();
  expect(before).toEqual([2, 1, 3]); // Includes App and workspace-label consumers.

  await typeName("Unsaved display name");
  await chooseFreeSession(free, "on");
  await act(async () => {
    rule.value = "earlier_first";
    rule.dispatchEvent(new Event("change", { bubbles: true }));
    [...typeSection.querySelectorAll("button")].find((button) => button.textContent === "改名")!.click();
  });
  const rename = typeSection.querySelector<HTMLInputElement>(".settings-task-type-edit input")!;
  await act(async () => {
    for (const [field, draft] of [[add, "Create draft"], [rename, "Rename draft"]] as const) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, draft);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });

  for (const [language, profile] of [["en", "Profile"], ["zh-CN", "个人资料"]] as const) {
    await chooseLanguage(host, language);
    expect(host.querySelector(".settings-page")?.textContent).toContain(profile);
    expect(loads()).toEqual(before);
    expect([input().value, free.value, rule.value, add.value, rename.value]).toEqual([
      "Unsaved display name", "on", "earlier_first", "Create draft", "Rename draft",
    ]);
    expect(typeSection.querySelector(".settings-task-type-edit input")).toBe(rename);
  }
});

it.each([
  { label: "validation", code: null, zh: "显示名不能为空。", en: "Display name cannot be empty." },
  { label: "bilingual API error", code: "bad_field", zh: "该名字已被占用。", en: "That name is taken." },
  { label: "verbatim API error", code: "bad_field", zh: "Original upstream text.", en: "Original upstream text." },
])("renders $label in the current language without retrying the save", async ({ code, zh, en }) => {
  const { host, calls } = await mount("zh-CN", () => Response.json({ error: {
    code, message: zh, ...(zh === en ? {} : { translations: { "zh-CN": { message: zh }, en: { message: en } } }),
  } }, { status: 400 }));
  await typeName(code ? "My draft" : "   ");
  await act(async () => saveButton().click());
  const alert = () => input().form!.querySelector("[role='alert']")?.textContent;
  expect(alert()).toBe(zh);
  await chooseLanguage(host, "en");
  expect(alert()).toBe(en);
  await chooseLanguage(host, "zh-CN");
  expect(alert()).toBe(zh);
  expect(calls.filter((call) => call.url === "/api/profile" && call.method === "PATCH")).toHaveLength(code ? 1 : 0);
});

it.each(["zh-CN", "en"] as const)("shows one profile group in %s and keeps language and theme out of the settings page", async (language) => {
  const { host } = await mount(language);
  const page = host.querySelector(".settings-page");
  expect(page).not.toBeNull();
  expect(page?.querySelectorAll("section")).toHaveLength(9);
  expect(page?.querySelector("#settings-timeout")).not.toBeNull();
  expect(page?.querySelector("#settings-task-types")).not.toBeNull();
  expect(page?.querySelector(".language-select")).toBeNull();
  expect(page?.textContent).toContain(language === "zh-CN" ? "个人资料" : "Profile");
  expect(page?.textContent).toContain(language === "zh-CN" ? "收件箱" : "Inbox");
  expect(page?.textContent).toContain(language === "zh-CN" ? "任务调度" : "Task scheduling");
  expect(page?.querySelector("#settings-scheduling")).not.toBeNull();
  expect(page?.querySelector("#settings-paseo-workspace-labels")).not.toBeNull();
  expect(page?.querySelector("#settings-dispatch")).not.toBeNull();
  expect(page?.querySelector("#settings-about")).not.toBeNull();
  expect(page?.textContent).toContain(language === "zh-CN" ? "关于" : "About");
  expect(page?.textContent).toContain(language === "zh-CN" ? "停在当前任务" : "Stay on this task");
  expect(page?.textContent).toContain(language === "zh-CN" ? "显示名" : "Display name");
  expect(page?.textContent).toContain("User");
  expect(input().value).toBe("User");
  await act(async () => host.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  const select = host.querySelector<HTMLSelectElement>(".manage-utilities .language-select");
  if (!(select instanceof HTMLSelectElement)) throw new Error("missing language select");
  await act(async () => {
    select.value = language === "zh-CN" ? "en" : "zh-CN";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(page?.textContent).toContain(language === "zh-CN" ? "Profile" : "个人资料");
});

it.each([
  ["   ", "显示名不能为空。"],
  ["名".repeat(41), "显示名太长。"],
  ["阿\u0001婵", "显示名不能包含换行或控制字符。"],
] as const)("keeps %j next to the field and does not save it", async (value, message) => {
  const { calls } = await mount();
  const field = input();
  const hint = field.getAttribute("aria-describedby")!;
  expect(field.id).not.toBe("");
  expect(field.labels?.[0]?.htmlFor).toBe(field.id);
  expect(document.getElementById(hint)?.textContent).toContain("40 个字");
  await typeName(value);
  await act(async () => saveButton().click());
  const alert = field.form!.querySelector("[role='alert']")!;
  expect(alert.textContent).toBe(message);
  expect(alert.id).not.toBe("");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(`${hint} ${alert.id}`);
  expect(calls.some((call) => call.url === "/api/profile")).toBe(false);
});

it("ignores a second save while the first request is still running", async () => {
  const gate = Promise.withResolvers<Response>();
  let patches = 0;
  const { calls } = await mount("zh-CN", () => {
    patches += 1;
    return gate.promise;
  });
  const projectsBefore = calls.filter((call) => call.url === "/api/projects").length;
  await act(async () => document.querySelector<HTMLButtonElement>(".hz-search")!.click());
  const search = document.querySelector(".search");
  if (!(search instanceof HTMLInputElement)) throw new Error("missing search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "keep-me");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector<HTMLButtonElement>(".cmd-close")!.click());
  await typeName("阿婵");
  const button = saveButton();
  let settled = false;
  const pending = act(async () => {
    button.click();
    button.click();
  }).then(() => { settled = true; });
  await vi.waitFor(() => expect(patches).toBe(1));
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe("保存中…");
  expect(settled).toBe(false);
  await act(async () => {
    gate.resolve(Response.json({ humanName: "阿婵" }));
    await pending;
  });
  expect(input().value).toBe("阿婵");
  await act(async () => document.querySelector<HTMLButtonElement>(".hz-search")!.click());
  expect(document.querySelector<HTMLInputElement>(".search")?.value).toBe("keep-me");
  expect(document.querySelector(".feedback")?.textContent).toContain("已保存显示名");
  expect(calls.filter((call) => call.url === "/api/projects")).toHaveLength(projectsBefore);
  expect(calls.filter((call) => call.url === "/api/auth/me")).toHaveLength(1);
});

it("shows a failed save beside the field", async () => {
  const { host } = await mount("en", () => Response.json({
    error: {
      code: "bad_field",
      message: "Display name is too long.",
      translations: {
        "zh-CN": { message: "显示名太长。" },
        en: { message: "Display name is too long." },
      },
    },
  }, { status: 400 }));
  await typeName("阿婵");
  await act(async () => saveButton().click());
  expect(host.querySelector(".settings-page [role='alert']")?.textContent).toBe("Display name is too long.");
  expect(host.querySelector(".login-card")).toBeNull();
});

it("returns to login when saving expires the session", async () => {
  const session = { signedIn: true };
  await mount("zh-CN", () => {
    session.signedIn = false;
    return Response.json({ error: { code: "unauthorized", message: "需要先登录。" } }, { status: 401 });
  }, session);
  await typeName("阿婵");
  await act(async () => saveButton().click());
  expect(document.querySelector(".login-card")).not.toBeNull();
  expect(location.pathname).toBe("/settings");
});

async function mountFreeSessions(freeSessions: FreeSessionRequest) {
  const onExpired = vi.fn();
  const onFreeSessionSaved = vi.fn();
  const { host, calls } = await mount("zh-CN", undefined, undefined, {
    page: <LanguageProvider><Settings humanName="User" projects={[]} onSaved={() => {}} onExpired={onExpired} onFreeSessionSaved={onFreeSessionSaved} /></LanguageProvider>,
    freeSessions,
  });
  const section = host.querySelector("#settings-free-sessions")!;
  const field = section.querySelector<HTMLSelectElement>('select[name="showOnBoard"]')!;
  const save = section.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const requests = () => calls.filter((call) => call.url === "/api/settings/free-sessions").map((call) => call.method);
  return { section, field, save, requests, onExpired, onFreeSessionSaved };
}

function chooseFreeSession(field: HTMLSelectElement, value: "on" | "off") {
  return act(async () => {
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("holds the free-session form until load and saves with the current snapshot version", async () => {
  const load = Promise.withResolvers<Response>();
  const patches: unknown[] = [];
  const { field, save, requests, onFreeSessionSaved } = await mountFreeSessions((method, init) => {
    if (method === "GET") return load.promise;
    patches.push(JSON.parse(init!.body as string));
    return Response.json({ showOnBoard: patches.length === 2, version: 7 + patches.length, updatedAt: null });
  });

  expect(field.disabled).toBe(true);
  expect(save.disabled).toBe(true);
  await act(async () => save.click());
  expect(requests()).toEqual(["GET"]);

  await act(async () => load.resolve(Response.json({ showOnBoard: true, version: 7, updatedAt: null })));
  expect(field.disabled).toBe(false);
  expect(field.value).toBe("on");
  await chooseFreeSession(field, "off");
  await act(async () => save.click());
  expect(field.value).toBe("off");
  await chooseFreeSession(field, "on");
  await act(async () => save.click());

  expect(requests()).toEqual(["GET", "PATCH", "PATCH"]);
  expect(patches).toEqual([{ showOnBoard: false, version: 7 }, { showOnBoard: true, version: 8 }]);
  expect(onFreeSessionSaved.mock.calls).toEqual([[false], [true]]);
});

it("links the free-session save error to the setting without dropping its draft", async () => {
  const { section, field, save, onFreeSessionSaved } = await mountFreeSessions((method) => method === "GET"
    ? Response.json({ showOnBoard: false, version: 7, updatedAt: null })
    : Response.json({ error: { code: "bad_field", message: "无法保存游离会话设置。" } }, { status: 400 }));
  const hint = field.getAttribute("aria-describedby")!;
  expect(field.id).not.toBe("");
  expect(field.labels?.[0]?.textContent).toBe("在任务看板展示在线游离会话");
  expect(document.getElementById(hint)?.textContent).toContain("默认关闭");

  await chooseFreeSession(field, "on");
  await act(async () => save.click());
  const alert = section.querySelector("[role='alert']")!;
  expect(alert.textContent).toBe("无法保存游离会话设置。");
  expect(alert.id).not.toBe("");
  expect(field.getAttribute("aria-describedby")).toBe(`${hint} ${alert.id}`);
  expect(field.value).toBe("on");
  expect(onFreeSessionSaved).not.toHaveBeenCalled();

  await chooseFreeSession(field, "off");
  expect(section.querySelector("[role='alert']")).toBeNull();
  expect(field.getAttribute("aria-describedby")).toBe(hint);
});

it.each(["GET", "PATCH"])("reports a free-session %s 401 through Settings.onExpired", async (expiredMethod) => {
  // A different API code prevents DeskApi's global unauthorized hook from masking this branch.
  const { section, field, save, requests, onExpired, onFreeSessionSaved } = await mountFreeSessions((method) => method === expiredMethod
    ? Response.json({ error: { code: "session_expired", message: "会话已过期。" } }, { status: 401 })
    : Response.json({ showOnBoard: false, version: 7, updatedAt: null }));
  if (expiredMethod === "PATCH") {
    await chooseFreeSession(field, "on");
    await act(async () => save.click());
  } else {
    expect(field.disabled).toBe(true);
    expect(save.disabled).toBe(true);
  }
  expect(requests()).toEqual(expiredMethod === "PATCH" ? ["GET", "PATCH"] : ["GET"]);
  expect(onExpired).toHaveBeenCalledTimes(1);
  expect(onFreeSessionSaved).not.toHaveBeenCalled();
  expect(section.querySelector("[role='alert']")).toBeNull();
});
