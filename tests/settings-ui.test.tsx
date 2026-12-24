// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";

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

async function mount(language: "zh-CN" | "en" = "zh-CN", profile?: () => Promise<Response> | Response, session = { signedIn: true }) {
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
    if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, triageEnabled: true, triagePromptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, rules: [{ id: "source", builtin: true, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "source" } }, { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } }], version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/projects" || url === "/api/inbox" || url === "/api/connections") return Response.json({ [url.slice(5)]: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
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
  expect(host.querySelector(".rail-footer .language-select")).not.toBeNull();
  const select = host.querySelector(".language-select");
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
  await typeName(value);
  await act(async () => saveButton().click());
  expect(document.querySelector(".settings-page [role='alert']")?.textContent).toBe(message);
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
  const search = document.querySelector(".search");
  if (!(search instanceof HTMLInputElement)) throw new Error("missing search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "keep-me");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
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
  expect(search.value).toBe("keep-me");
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
