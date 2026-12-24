// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { TaskTypeDto } from "@shared/dto/task.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import {
  DEFAULT_ATTENTION_RULE,
  DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
  DEFAULT_SOURCE_RULE,
  type PaseoWorkspaceLabelRule,
  type PaseoWorkspaceLabelSettings,
} from "../client/src/lib/paseo-workspace-labels-settings.js";

let root: Root | undefined;

const SAMPLE_TASK_TYPES: TaskTypeDto[] = [
  { id: "tt_feature", builtinKey: "feature", name: "需求", isCustomName: false, enabled: true, disabledAt: null, sortOrder: 10, taskCount: 3, createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
  { id: "tt_bug", builtinKey: "bug", name: "缺陷", isCustomName: false, enabled: true, disabledAt: null, sortOrder: 20, taskCount: 2, createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
  { id: "tt_research", builtinKey: "research", name: "调研", isCustomName: false, enabled: true, disabledAt: null, sortOrder: 40, taskCount: 1, createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
  { id: "tt_audit", builtinKey: null, name: "安全审计", isCustomName: true, enabled: false, disabledAt: "2026-12-22T00:00:00.000Z", sortOrder: 60, taskCount: 1, createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z" },
];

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

async function mountSettings(options: {
  language?: "zh-CN" | "en";
  initial?: Partial<PaseoWorkspaceLabelSettings>;
  taskTypes?: TaskTypeDto[];
  patchHandler?: (body: Record<string, unknown>, state: { current: PaseoWorkspaceLabelSettings; signedIn: boolean }) => Promise<Response> | Response;
} = {}) {
  const language = options.language ?? "zh-CN";
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const state: { current: PaseoWorkspaceLabelSettings; signedIn: boolean; taskTypes: TaskTypeDto[] } = {
    current: {
      ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS,
      rules: DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS.rules.map((r) => ({ ...r, trigger: { ...r.trigger } })),
      ...options.initial,
    },
    signedIn: true,
    taskTypes: (options.taskTypes ?? SAMPLE_TASK_TYPES).map((item) => ({ ...item })),
  };
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  let seq = 0;

  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ url, method, body: parsedBody });
    if (url === "/api/meta") return Response.json({ demo: false, authRequired: true });
    if (url === "/api/auth/me") {
      if (!state.signedIn) return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      return Response.json({ csrf: "csrf", humanName: "User", authRequired: true });
    }
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/dispatch") return Response.json({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null });
    if (url === "/api/task-types" && method === "GET") return Response.json({ taskTypes: state.taskTypes });
    if (url === "/api/task-types" && method === "POST") {
      const created: TaskTypeDto = {
        id: "tt_custom_new",
        builtinKey: null,
        name: String(parsedBody?.name ?? "自定义"),
        isCustomName: true,
        enabled: true,
        disabledAt: null,
        sortOrder: 70,
        taskCount: 0,
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
      };
      state.taskTypes = [...state.taskTypes, created];
      return Response.json({ taskType: created }, { status: 201 });
    }
    if (url === "/api/settings/paseo-workspace-labels" && method === "GET") return Response.json(state.current);
    if (url === "/api/settings/paseo-workspace-labels" && method === "PATCH") {
      if (options.patchHandler) return options.patchHandler(parsedBody ?? {}, state);
      const incoming = (parsedBody?.rules as Array<Partial<PaseoWorkspaceLabelRule>>) ?? [];
      state.current = {
        enabled: Boolean(parsedBody?.enabled),
        rules: incoming.map((rule) => ({
          id: rule.id ?? `wlr_${++seq}`,
          builtin: Boolean(rule.builtin),
          enabled: Boolean(rule.enabled),
          labelName: String(rule.labelName ?? ""),
          labelColor: rule.labelColor ?? "indigo",
          trigger: rule.trigger!,
        })),
        version: state.current.version + 1,
        updatedAt: "2026-12-23T07:00:00.000Z",
      };
      return Response.json(state.current);
    }
    if (url === "/api/projects") return Response.json({ projects: [] });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections: [] });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    return Response.json({});
  }));

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<App />));
  const section = host.querySelector<HTMLElement>("#settings-paseo-workspace-labels");
  if (!section) throw new Error("missing #settings-paseo-workspace-labels");
  return { host, section, calls, state };
}

function setSelect(section: HTMLElement, name: string, value: string) {
  const select = section.querySelector<HTMLSelectElement>(`select[name="${name}"]`);
  if (!select) throw new Error(`missing select ${name}`);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function setInput(section: HTMLElement, name: string, value: string) {
  const input = section.querySelector<HTMLInputElement>(`input[name="${name}"]`);
  if (!input) throw new Error(`missing input ${name}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function saveButton(section: HTMLElement): HTMLButtonElement {
  const button = section.querySelector<HTMLButtonElement>("button.settings-save");
  if (!button) throw new Error("missing save button");
  return button;
}

it.each(["zh-CN", "en"] as const)("renders builtin rules list, collapsed add disclosure, and no unsaved bar at rest in %s", async (language) => {
  const { host, section } = await mountSettings({ language });
  const ids = [...host.querySelectorAll(".settings-page section")].map((el) => el.id);
  expect(ids.indexOf("settings-task-types")).toBeGreaterThan(-1);
  expect(ids.indexOf("settings-paseo-workspace-labels")).toBe(ids.indexOf("settings-task-types") + 1);
  expect(ids.indexOf("settings-dispatch")).toBe(ids.indexOf("settings-paseo-workspace-labels") + 1);

  expect(section.textContent).toContain(language === "zh-CN" ? "Paseo 工作区标签" : "Paseo workspace labels");
  expect(section.textContent).toContain(language === "zh-CN" ? "Folio 来源" : "Folio source");
  expect(section.textContent).toContain(language === "zh-CN" ? "收件箱需关注" : "Inbox attention");
  expect(section.querySelectorAll(".settings-label-rule-row")).toHaveLength(2);
  // Built-in rules show Built-in tag and no Remove button
  expect(section.querySelectorAll(".settings-label-builtin-tag")).toHaveLength(2);
  // At rest, no unsaved footer bar
  expect(section.querySelector(".settings-labels-unsaved-bar")).toBeNull();

  // Bottom disclosure is collapsed by default and shows rule count meta
  const details = section.querySelector<HTMLDetailsElement>("details.ui-disclosure");
  expect(details?.open).toBe(false);
  expect(details?.textContent).toContain("2 / 20");
});

it("adds custom rules (filtering disabled task types), supports discard, saves PATCH, and syncs live with #settings-task-types", async () => {
  const { host, section, calls } = await mountSettings({
    initial: {
      rules: [
        DEFAULT_SOURCE_RULE,
        DEFAULT_ATTENTION_RULE,
        { id: "wlr_audit", builtin: false, enabled: true, labelName: "Audit", labelColor: "amber", trigger: { kind: "task_type", taskTypeId: "tt_audit" } },
      ],
    },
  });

  // Disabled task type rule shows neutral Disabled badge + note
  const auditRow = section.querySelector<HTMLElement>('[data-rule-id="wlr_audit"]')!;
  expect(auditRow.textContent).toContain("安全审计");
  expect(auditRow.textContent).toContain("已停用");
  expect(auditRow.textContent).toContain("任务类型已停用");

  // Open add disclosure -> disabled tt_audit is NOT offered as a new option
  const summary = section.querySelector<HTMLElement>("summary.ui-disclosure-summary")!;
  await act(async () => summary.click());
  const addValSelect = section.querySelector<HTMLSelectElement>('select[name="paseoWorkspaceLabelAddValue"]')!;
  const optionValues = [...addValSelect.querySelectorAll("option")].map((o) => o.value);
  expect(optionValues).toEqual(["tt_feature", "tt_bug", "tt_research"]);

  // Select Bug -> prefills "Bug" + "red", click Add -> shows unsaved bar
  await act(async () => setSelect(section, "paseoWorkspaceLabelAddValue", "tt_bug"));
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelAddName"]')?.value).toBe("Bug");
  expect(section.querySelector<HTMLSelectElement>('select[name="paseoWorkspaceLabelAddColor"]')?.value).toBe("red");

  const addBtn = [...section.querySelectorAll<HTMLButtonElement>(".settings-labels-add button")].at(-1)!;
  await act(async () => addBtn.click());
  expect(section.querySelectorAll(".settings-label-rule-row")).toHaveLength(4);
  expect(section.querySelector(".settings-labels-unsaved-bar")).not.toBeNull();

  // Duplicate trigger in add area shows inline error
  await act(async () => setSelect(section, "paseoWorkspaceLabelAddValue", "tt_bug"));
  await act(async () => addBtn.click());
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("不能重复绑定同一触发条件");

  // Switch to Priority -> Urgent, add rule, then save
  await act(async () => setSelect(section, "paseoWorkspaceLabelAddKind", "priority"));
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelAddName"]')?.value).toBe("Urgent");
  await act(async () => addBtn.click());
  expect(section.querySelectorAll(".settings-label-rule-row")).toHaveLength(5);

  await act(async () => saveButton(section).click());
  const patch = calls.find((c) => c.url === "/api/settings/paseo-workspace-labels" && c.method === "PATCH");
  expect(patch?.body).toMatchObject({ enabled: true, version: 0 });
  expect((patch?.body?.rules as unknown[]).length).toBe(5);
  expect(section.querySelector(".settings-labels-unsaved-bar")).toBeNull();

  // Add a new task type in #settings-task-types -> immediately appears in #settings-paseo-workspace-labels dropdown!
  const ttSection = host.querySelector<HTMLElement>("#settings-task-types")!;
  const ttInput = ttSection.querySelector<HTMLInputElement>('input[name="taskTypeName"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(ttInput, "性能优化");
    ttInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const ttAddBtn = ttSection.querySelector<HTMLButtonElement>("button.settings-save")!;
  await act(async () => ttAddBtn.click());
  await act(async () => setSelect(section, "paseoWorkspaceLabelAddKind", "task_type"));
  const refreshedOptions = [...section.querySelectorAll<HTMLOptionElement>('select[name="paseoWorkspaceLabelAddValue"] option')].map((o) => o.textContent);
  expect(refreshedOptions).toContain("性能优化");
});

it("validates duplicate/empty rule names inline, handles 409 conflict reload, and disables sub-controls when master switch is off", async () => {
  let firstPatch = true;
  const { section, calls } = await mountSettings({
    language: "en",
    patchHandler: (_body, state) => {
      if (firstPatch) {
        firstPatch = false;
        state.current = {
          enabled: true,
          rules: [
            { ...DEFAULT_SOURCE_RULE, labelName: "RemoteFolio", labelColor: "teal" },
            DEFAULT_ATTENTION_RULE,
          ],
          version: 3,
          updatedAt: "2026-12-23T07:05:00.000Z",
        };
        return Response.json({
          error: {
            code: "conflict",
            message: "Paseo workspace label settings were changed elsewhere. Refresh and try again.",
            translations: {
              "zh-CN": { message: "Paseo 工作区标签配置已被其他地方修改，请刷新后重试。" },
              en: { message: "Paseo workspace label settings were changed elsewhere. Refresh and try again." },
            },
          },
        }, { status: 409 });
      }
      return Response.json(state.current);
    },
  });

  // Duplicate name validation (case-insensitive)
  await act(async () => setInput(section, "paseoWorkspaceLabelRuleName-attention", "  folio "));
  await act(async () => saveButton(section).click());
  const attInput = section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelRuleName-attention"]')!;
  expect(attInput.getAttribute("aria-invalid")).toBe("true");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("duplicates");
  expect(calls.some((c) => c.url === "/api/settings/paseo-workspace-labels" && c.method === "PATCH")).toBe(false);

  // Discard resets draft
  const discardBtn = [...section.querySelectorAll<HTMLButtonElement>(".settings-labels-unsaved-bar button")][0]!;
  await act(async () => discardBtn.click());
  expect(attInput.value).toBe("Needs you");
  expect(section.querySelector(".settings-labels-unsaved-bar")).toBeNull();

  // Master switch off disables rule inputs and triggers 409 -> reloads version 3
  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "off"));
  expect(attInput.disabled).toBe(true);
  await act(async () => saveButton(section).click());
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("changed elsewhere");
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelRuleName-source"]')?.value).toBe("RemoteFolio");

  // Retry save uses reloaded version 3
  await act(async () => saveButton(section).click());
  const patches = calls.filter((c) => c.url === "/api/settings/paseo-workspace-labels" && c.method === "PATCH");
  expect(patches).toHaveLength(2);
  expect(patches[1]?.body).toMatchObject({ version: 3, enabled: true });
});

it("returns to login on 401 while saving", async () => {
  const { section } = await mountSettings({
    patchHandler: (_body, state) => {
      state.signedIn = false;
      return Response.json({ error: { code: "unauthorized", message: "需要先登录。" } }, { status: 401 });
    },
  });
  await act(async () => saveButton(section).click());
  expect(document.querySelector(".login-card")).not.toBeNull();
});
