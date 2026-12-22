// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import { DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS, type PaseoWorkspaceLabelSettings } from "../client/src/lib/paseo-workspace-labels-settings.js";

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

async function mountSettings(options: {
  language?: "zh-CN" | "en";
  initial?: Partial<PaseoWorkspaceLabelSettings>;
  patchHandler?: (body: Record<string, unknown>, state: { current: PaseoWorkspaceLabelSettings; signedIn: boolean }) => Promise<Response> | Response;
} = {}) {
  const language = options.language ?? "zh-CN";
  localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const state: { current: PaseoWorkspaceLabelSettings; signedIn: boolean } = {
    current: { ...DEFAULT_PASEO_WORKSPACE_LABEL_SETTINGS, ...options.initial },
    signedIn: true,
  };
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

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
    if (url === "/api/settings/paseo-workspace-labels" && method === "GET") return Response.json(state.current);
    if (url === "/api/settings/paseo-workspace-labels" && method === "PATCH") {
      if (options.patchHandler) return options.patchHandler(parsedBody ?? {}, state);
      state.current = {
        ...(parsedBody as PaseoWorkspaceLabelSettings),
        version: state.current.version + 1,
        updatedAt: "2026-12-21T07:00:00.000Z",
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

it.each(["zh-CN", "en"] as const)("renders single switch between free-sessions and dispatch with collapsed customization in %s", async (language) => {
  const { host, section } = await mountSettings({ language });
  const ids = [...host.querySelectorAll(".settings-page section")].map((el) => el.id);
  expect(ids.indexOf("settings-free-sessions")).toBeGreaterThan(-1);
  expect(ids.indexOf("settings-task-types")).toBe(ids.indexOf("settings-free-sessions") + 1);
  expect(ids.indexOf("settings-paseo-workspace-labels")).toBe(ids.indexOf("settings-task-types") + 1);
  expect(ids.indexOf("settings-dispatch")).toBe(ids.indexOf("settings-paseo-workspace-labels") + 1);

  expect(section.textContent).toContain(language === "zh-CN" ? "Paseo 工作区标签" : "Paseo workspace labels");
  expect(section.textContent).toContain("Folio");
  expect(section.textContent).toContain(language === "zh-CN" ? "靛蓝" : "Indigo");
  // Exactly 1 visible toggle row + 1 customize name input + 1 customize color select (no redundant sub-switches)
  expect([...section.querySelectorAll("select")].map((el) => el.name)).toEqual([
    "paseoWorkspaceLabelsEnabled",
    "paseoWorkspaceLabelsSourceColor",
  ]);
  expect([...section.querySelectorAll("input")].map((el) => el.name)).toEqual([
    "paseoWorkspaceLabelsSourceName",
  ]);

  const details = section.querySelector<HTMLDetailsElement>("details.ui-disclosure");
  expect(details).not.toBeNull();
  expect(details?.open).toBe(false);

  // Expanding disclosure reveals source name input and 10 Paseo colors
  const summary = details?.querySelector<HTMLElement>("summary.ui-disclosure-summary");
  await act(async () => summary?.click());
  expect(details?.open).toBe(true);
  const colorSelect = section.querySelector<HTMLSelectElement>('select[name="paseoWorkspaceLabelsSourceColor"]');
  expect(colorSelect?.querySelectorAll("option")).toHaveLength(10);
});

it("disables customization controls when switch is off and saves 5-field payload", async () => {
  const { section, calls } = await mountSettings();
  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "off"));
  expect(section.textContent).toContain("保存后将自动清理 Folio 曾挂载的标签");
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')?.disabled).toBe(true);
  expect(section.querySelector<HTMLSelectElement>('select[name="paseoWorkspaceLabelsSourceColor"]')?.disabled).toBe(true);

  await act(async () => saveButton(section).click());
  const patch = calls.find((call) => call.url === "/api/settings/paseo-workspace-labels" && call.method === "PATCH");
  expect(patch?.body).toEqual({
    enabled: false,
    sourceLabelName: "Folio",
    sourceLabelColor: "indigo",
    version: 0,
  });
  expect(document.querySelector(".feedback")?.textContent).toContain("Paseo 工作区标签设置已保存");
});

it("resets invalid draft name when turning switch off while preserving valid custom draft", async () => {
  const { section, calls } = await mountSettings();
  const summary = section.querySelector<HTMLElement>("summary.ui-disclosure-summary")!;
  await act(async () => summary.click());

  // Empty source name -> subtitle shows neutral dash instead of silently showing default "Folio"
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "   "));
  const enabledHint = section.querySelector(".settings-row:nth-of-type(1) .field-hint")?.textContent ?? "";
  expect(enabledHint).toContain("—");
  expect(enabledHint).not.toContain("当前：Folio");

  // Turn switch off -> restores invalid draft to persisted "Folio" so saving enabled:false succeeds without dead-end
  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "off"));
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')?.value).toBe("Folio");
  await act(async () => saveButton(section).click());
  const firstPatch = calls.find((call) => call.url === "/api/settings/paseo-workspace-labels" && call.method === "PATCH");
  expect(firstPatch?.body).toMatchObject({ enabled: false, sourceLabelName: "Folio", version: 0 });

  // Turn back on, set valid custom draft, then turn off -> valid draft is preserved
  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "on"));
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "CustomFolio"));
  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "off"));
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')?.value).toBe("CustomFolio");
});

it("scopes aria-invalid and aria-describedby to source name input and expands disclosure on error or server 400", async () => {
  const { section, calls } = await mountSettings({
    patchHandler: () => Response.json({
      error: {
        code: "bad_field",
        message: "后端校验失败。",
        translations: { "zh-CN": { message: "后端校验失败。" }, en: { message: "Server validation failed." } },
      },
    }, { status: 400 }),
  });
  const sourceInput = section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')!;
  const summary = section.querySelector<HTMLElement>("summary.ui-disclosure-summary")!;

  // Empty source while disclosure collapsed -> auto-expands and marks source input invalid + describedby
  await act(async () => summary.click());
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", ""));
  await act(async () => summary.click());
  expect(section.querySelector<HTMLDetailsElement>("details.ui-disclosure")?.open).toBe(false);
  await act(async () => saveButton(section).click());
  expect(section.querySelector<HTMLDetailsElement>("details.ui-disclosure")?.open).toBe(true);
  const alertEl = section.querySelector<HTMLElement>('[role="alert"]');
  expect(alertEl?.id).toBeTruthy();
  expect(alertEl?.textContent).toContain("不能为空");
  expect(sourceInput.getAttribute("aria-invalid")).toBe("true");
  expect(sourceInput.getAttribute("aria-describedby")).toBe(alertEl?.id);
  expect(calls.some((call) => call.url === "/api/settings/paseo-workspace-labels" && call.method === "PATCH")).toBe(false);

  // Control char validation -> marks invalid
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "bad\u0007name"));
  await act(async () => saveButton(section).click());
  expect(sourceInput.getAttribute("aria-invalid")).toBe("true");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("控制字符");

  // Server 400 when disclosure collapsed -> auto-expands disclosure without binding field aria-invalid
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "Folio"));
  await act(async () => summary.click());
  expect(section.querySelector<HTMLDetailsElement>("details.ui-disclosure")?.open).toBe(false);
  await act(async () => saveButton(section).click());
  expect(section.querySelector<HTMLDetailsElement>("details.ui-disclosure")?.open).toBe(true);
  expect(sourceInput.getAttribute("aria-invalid")).toBeNull();
  expect(sourceInput.getAttribute("aria-describedby")).toBeNull();
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("后端校验失败");
});

it("shows 409 conflict alert, reloads latest settings, rolls back draft, and retries with updated version", async () => {
  let firstPatch = true;
  const { section, calls } = await mountSettings({
    language: "en",
    patchHandler: (_body, state) => {
      if (firstPatch) {
        firstPatch = false;
        state.current = {
          enabled: true,
          sourceLabelName: "RemoteFolio",
          sourceLabelColor: "teal",
          version: 3,
          updatedAt: "2026-12-21T07:05:00.000Z",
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

  await act(async () => setSelect(section, "paseoWorkspaceLabelsEnabled", "off"));
  await act(async () => saveButton(section).click());

  expect(section.querySelector('[role="alert"]')?.textContent).toContain("changed elsewhere");
  const gets = calls.filter((call) => call.url === "/api/settings/paseo-workspace-labels" && call.method === "GET");
  expect(gets.length).toBeGreaterThanOrEqual(2);
  expect(section.textContent).toContain("RemoteFolio");
  expect(section.textContent).toContain("Teal");
  expect(section.querySelector<HTMLSelectElement>('select[name="paseoWorkspaceLabelsEnabled"]')?.value).toBe("on");
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')?.getAttribute("aria-describedby")).toBeNull();

  // Subsequent save uses reloaded version 3
  await act(async () => saveButton(section).click());
  const patches = calls.filter((call) => call.url === "/api/settings/paseo-workspace-labels" && call.method === "PATCH");
  expect(patches).toHaveLength(2);
  expect(patches[1]?.body).toMatchObject({ version: 3, sourceLabelName: "RemoteFolio", enabled: true });
});

it("deduplicates double-click saves while pending and preserves unsaved draft across language switches", async () => {
  const gate = Promise.withResolvers<void>();
  let patchCount = 0;
  const { host, section } = await mountSettings({
    patchHandler: async (body, state) => {
      patchCount += 1;
      await gate.promise;
      state.current = { ...(body as PaseoWorkspaceLabelSettings), version: state.current.version + 1, updatedAt: "2026-12-21T07:10:00.000Z" };
      return Response.json(state.current);
    },
  });

  const summary = section.querySelector<HTMLElement>("summary.ui-disclosure-summary")!;
  await act(async () => summary.click());
  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "   "));
  await act(async () => saveButton(section).click());
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("不能为空");

  const langSelect = host.querySelector<HTMLSelectElement>("select.language-select");
  expect(langSelect).not.toBeNull();
  await act(async () => {
    langSelect!.value = "en";
    langSelect!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(section.querySelector<HTMLInputElement>('input[name="paseoWorkspaceLabelsSourceName"]')?.value).toBe("   ");
  expect(section.querySelector('[role="alert"]')?.textContent).toContain("cannot be empty");

  await act(async () => setInput(section, "paseoWorkspaceLabelsSourceName", "Folio"));
  const btn = saveButton(section);
  await act(async () => {
    btn.click();
    btn.click();
  });
  expect(patchCount).toBe(1);
  expect(btn.disabled).toBe(true);
  expect(btn.getAttribute("aria-busy")).toBe("true");
  await act(async () => {
    gate.resolve();
    await Promise.resolve();
  });
  expect(patchCount).toBe(1);
  expect(btn.disabled).toBe(false);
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
