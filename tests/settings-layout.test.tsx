// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { INBOX_AFTER_ACTION_KEY } from "../client/src/lib/inbox-preference.js";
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

async function mount(language: "zh-CN" | "en") {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/timeout") return Response.json({ defaultTimeoutSeconds: 3600, version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, rules: [{ id: "source", builtin: true, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "source" } }, { id: "attention", builtin: true, enabled: true, labelName: "Needs you", labelColor: "pink", trigger: { kind: "inbox_attention" } }], version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/templates") return Response.json({ templates: [] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
  const page = host.querySelector(".settings-page");
  if (!(page instanceof HTMLElement)) throw new Error("missing settings page");
  return page;
}

it.each([
  ["zh-CN", {
    lead: "显示名、收件箱、资源池与任务调度、阶段超时、游离会话、任务类型、Paseo 工作区标签，以及任务分发配置。",
    profile: "这台 Folio 上你的显示名。之后的人工操作会用它，已有记录不变。",
    inbox: "在收件箱或看板待验收连续处理完一条后，停在当前任务或自动打开下一条。",
    schedulingLead: "资源够用才启动。降低容量不会打断已经开始的工作。",
    empty: "还没有配置资源池。",
    stay: "停在当前任务",
    next: "自动打开下一条",
    dispatch: "任务分发",
  }],
  ["en", {
    lead: "Display name, inbox, resource pools and task scheduling, stage timeouts, unmanaged sessions, task types, Paseo workspace labels, and task dispatch configuration.",
    profile: "Your display name on this Folio. Later human actions use it. Existing records stay unchanged.",
    inbox: "After you finish an item in the inbox or board review queue, stay on it or open the next one.",
    schedulingLead: "Work starts only when resources fit. Lowering capacity never interrupts running work.",
    empty: "No resource pools yet.",
    stay: "Stay on this task",
    next: "Open the next item",
    dispatch: "Task dispatch",
  }],
] as const)("summarizes the whole settings page in %s and keeps each note in its group", async (language, copy) => {
  const page = await mount(language);
  const lead = page.querySelector(".page-head p");
  const sections = [...page.querySelectorAll("section")];
  expect(sections).toHaveLength(9);
  expect(lead?.textContent).toBe(copy.lead);
  expect(sections[0]?.textContent).toContain(copy.profile);
  expect(sections[1]?.textContent).toContain(copy.inbox);
  expect(lead?.textContent).not.toBe(copy.profile);
  expect(page.querySelector("#settings-scheduling")?.textContent).toContain(copy.schedulingLead);
  expect(page.querySelector("#settings-scheduling")?.textContent).toContain(copy.empty);
  expect(page.querySelector("#settings-timeout")).not.toBeNull();
  expect(page.querySelector("#settings-dispatch")?.textContent).toContain(copy.dispatch);
  expect(page.querySelector("#settings-about")).not.toBeNull();
  expect(page.querySelector(".language-select")).toBeNull();
  for (const label of [copy.stay, copy.next]) {
    const row = [...page.querySelectorAll("label")].find((node) => node.textContent?.includes(label));
    const radio = row?.querySelector("input[type='radio'][name='inboxAfterAction']");
    expect(radio, label).toBeInstanceOf(HTMLInputElement);
  }
});

it("selects an inbox option from its row and applies it immediately", async () => {
  const page = await mount("zh-CN");
  const next = [...page.querySelectorAll("label")].find((node) => node.textContent?.includes("自动打开下一条"));
  const hint = [...(next?.querySelectorAll("span") ?? [])].find((node) => node.textContent?.includes("服务端确认成功后"));
  expect(hint).toBeDefined();
  await act(async () => hint!.click());
  expect(next?.querySelector<HTMLInputElement>("input[name='inboxAfterAction']")?.checked).toBe(true);
  expect(localStorage.getItem(INBOX_AFTER_ACTION_KEY)).toBe("auto_next");

  const stay = [...page.querySelectorAll("label")].find((node) => node.textContent?.includes("停在当前任务"));
  const title = [...(stay?.querySelectorAll("strong") ?? [])].find((node) => node.textContent === "停在当前任务");
  await act(async () => title!.click());
  expect(stay?.querySelector<HTMLInputElement>("input[name='inboxAfterAction']")?.checked).toBe(true);
  expect(localStorage.getItem(INBOX_AFTER_ACTION_KEY)).toBe("stay");
});
