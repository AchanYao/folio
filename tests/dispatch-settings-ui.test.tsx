// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { BUILTIN_DISPATCH_PROMPT } from "../shared/dispatch-prompt.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY } from "../client/src/lib/language.js";
import type { ConnectionDto, ModelCatalogSnapshot } from "../shared/dto/connection.js";
import type { ProjectDto } from "../shared/dto/task.js";
import { TASK_STATUSES } from "../shared/vocab.js";

const date = "2026-01-01T00:00:00.000Z";
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
  localStorage.clear();
  api.csrf = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type DispatchConfig = {
  enabled: boolean;
  connectionId: string | null;
  cwd: string;
  modelCandidates: Array<{ provider: string; modeId?: string | null; thinkingOptionId?: string | null; connectionId?: string | null }>;
  promptTemplate: string;
  version: number;
  updatedAt: string | null;
};

type Catalog = {
  providers: ModelCatalogSnapshot["providers"];
  profiles?: ModelCatalogSnapshot["profiles"];
  projects?: Array<{ id: string; name: string; rootPath: string }>;
  workspaces?: Array<{ id?: string; cwd: string; title?: string | null }>;
};

function defaultSnapshot(): ModelCatalogSnapshot {
  return {
    fetchedAt: date,
    providers: [{
      id: "omp", label: "OMP", enabled: true, status: "ok",
      modes: [
        { id: "chat", label: "Chat" },
        { id: "unattended", label: "Unattended", isUnattended: true },
      ],
      models: [
        { id: "default-model", label: "Default", thinkingOptions: [{ id: "low", label: "Low" }, { id: "max", label: "Max" }, { id: "high", label: "High" }] },
        { id: "custom-model", label: "Custom", thinkingOptions: [{ id: "low", label: "Low" }, { id: "ultra", label: "Ultra" }, { id: "medium", label: "Medium" }] },
      ],
    }],
    profiles: [{ id: "prof_default", name: "Default", provider: "omp", model: "default-model", modeId: "unattended", thinkingOptionId: "max" }],
  };
}

function connection(
  id = "con_a",
  name = "Laptop",
  modelCatalog: ModelCatalogSnapshot | null = defaultSnapshot(),
): ConnectionDto {
  return {
    id, name, url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "local",
    hasPassword: false, hasRelayKey: false, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "connected", subscription: "healthy", freshness: "live", observedAt: date,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents: [], modelCatalog,
  };
}

function defaultProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: "prj_default", name: "Inbox", summary: "", isDefault: true, defaultTemplateId: null,
    defaultConnectionId: null, defaultCwd: "/work/default", defaultModelCandidates: [], defaultPromptTemplate: "",
    archivedAt: null,
    worktreeBase: null, worktreeEnabled: true, version: 0, createdAt: date, updatedAt: date,
    counts: Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as ProjectDto["counts"],
    ...overrides,
  };
}

function liveCatalogFor(conn: ConnectionDto): Catalog {
  return {
    providers: conn.modelCatalog?.providers ?? [],
    ...(conn.modelCatalog?.profiles ? { profiles: conn.modelCatalog.profiles } : {}),
    projects: [{ id: `prj_${conn.id}`, name: `${conn.name} Project`, rootPath: `/work/${conn.id}` }],
    workspaces: [],
  };
}

async function mountSettings(options: {
  config: DispatchConfig;
  language?: "zh-CN" | "en";
  conflict?: { status: number; reload: DispatchConfig };
  expireOnPatch?: boolean;
  connections?: ConnectionDto[];
  projects?: ProjectDto[];
  catalogs?: Record<string, Catalog | "error">;
} ) {
  const state = { config: { ...options.config }, expired: false };
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const projects = options.projects ?? [defaultProject()];
  const connections = options.connections ?? [connection()];
  localStorage.setItem(LANGUAGE_STORAGE_KEY, options.language ?? "zh-CN");
  localStorage.setItem("folio.onboarding.v1", "skipped");
  history.replaceState(null, "", "/settings");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    requests.push({ url, method, body });
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") {
      if (state.expired) return Response.json({ error: { code: "unauthorized", message: "需要先登录。" } }, { status: 401 });
      return Response.json({ csrf: "csrf", humanName: "Owner" });
    }
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/settings/scheduling") return Response.json({ schedulingPolicy: "continue_current", version: 0, updatedAt: null });
    if (url === "/api/settings/free-sessions") return Response.json({ showOnBoard: false, version: 0, updatedAt: null });
    if (url === "/api/settings/paseo-workspace-labels") return Response.json({ enabled: true, sourceLabelName: "Folio", sourceLabelColor: "indigo", version: 0, updatedAt: null });
    if (url === "/api/projects") return Response.json({ projects });
    if (url.split("?")[0] === "/api/connections") return Response.json({ connections });
    if (url.startsWith("/api/tasks?")) return Response.json({ tasks: [] });
    if (url === "/api/settings/dispatch" && method === "GET") return Response.json(state.config);
    if (url === "/api/settings/dispatch" && method === "PATCH") {
      if (options.expireOnPatch) {
        state.expired = true;
        return Response.json({ error: { code: "unauthorized", message: "需要先登录。" } }, { status: 401 });
      }
      if (options.conflict) {
        const conflict = options.conflict;
        state.config = { ...conflict.reload };
        return Response.json({
          error: {
            code: conflict.status === 409 ? "conflict" : "bad_field",
            message: conflict.status === 409 ? "分发配置已被其他地方修改，请刷新后重试。" : "保存失败",
            translations: {
              "zh-CN": { message: conflict.status === 409 ? "分发配置已被其他地方修改，请刷新后重试。" : "保存失败" },
              en: { message: conflict.status === 409 ? "The dispatch configuration was changed elsewhere. Refresh and try again." : "Save failed" },
            },
          },
        }, { status: conflict.status });
      }
      state.config = {
        ...state.config, ...(body ?? {}),
        version: state.config.version + 1, updatedAt: date,
      } as DispatchConfig;
      return Response.json(state.config);
    }
    const catalogMatch = /^\/api\/connections\/([^/]+)\/catalog$/.exec(url);
    if (catalogMatch) {
      const id = catalogMatch[1] ?? "";
      const custom = options.catalogs?.[id];
      if (custom === "error") {
        return Response.json({
          error: {
            code: "paseo_unavailable",
            message: "目录暂时不可用。",
            translations: { "zh-CN": { message: "目录暂时不可用。" }, en: { message: "Catalog is unavailable." } },
          },
        }, { status: 502 });
      }
      if (custom) return Response.json(custom);
      const conn = connections.find((item) => item.id === id);
      return Response.json(conn ? liveCatalogFor(conn) : { providers: [], projects: [], workspaces: [] });
    }
    return Response.json({});
  }));
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => { root!.render(<App />); });
  return { host, requests, state };
}

async function until(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 2000, interval: 10 });
}

function section(): HTMLElement {
  const node = document.querySelector<HTMLElement>("#settings-dispatch");
  if (!node) throw new Error("missing dispatch section");
  return node;
}

function button(label: string, area: ParentNode = document): HTMLButtonElement | undefined {
  return [...area.querySelectorAll<HTMLButtonElement>("button")]
    .find((node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
}

async function click(label: string, area: ParentNode = document) {
  await until(() => expect(button(label, area), label).toBeTruthy());
  await act(async () => button(label, area)!.click());
}

async function choose(selector: string, value: string) {
  const select = document.querySelector<HTMLSelectElement>(selector)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select.value).toBe(value);
}

async function chooseText(select: HTMLSelectElement, text: string) {
  const option = [...select.options].find((item) => item.textContent?.trim() === text);
  expect(option, text).toBeTruthy();
  await act(async () => {
    select.value = option!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(select.value).toBe(option!.value);
}

async function setValue(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  await act(async () => {
    const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("loads dispatch settings, previews the built-in prompt, saves custom config, and syncs the overview", async () => {
  const { host, requests } = await mountSettings({
    config: {
      enabled: true, connectionId: null, cwd: "",
      modelCandidates: [{ provider: "omp/default-model", modeId: "m", thinkingOptionId: "high" }],
      promptTemplate: "", version: 2, updatedAt: null,
    },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  expect(panel.querySelector("h3")?.textContent).toBe("任务分发");
  expect(panel.textContent).toContain("默认项目没有流程模板时");
  expect(panel.textContent).toContain("预制默认项目「Inbox」的默认目录（当前：/work/default）");
  expect(panel.textContent).toContain("未配置时自动在宿主机创建并使用 ~/.folio/tasks");
  expect(panel.textContent).toContain("不落入业务代码仓");
  const enabled = () => panel.querySelector<HTMLSelectElement>('select[name="dispatchEnabled"]')!;
  const hostSelect = () => panel.querySelector<HTMLSelectElement>('select[name="dispatchConnectionId"]')!;
  expect(enabled().value).toBe("on");
  expect([...enabled().options].map((option) => option.textContent)).toEqual(["开启", "关闭"]);
  expect(hostSelect().value).toBe("");
  expect([...hostSelect().options].map((option) => option.textContent)).toEqual(["自动探测", "Laptop"]);
  expect(panel.querySelector<HTMLInputElement>('input[name="dispatchCwd"]')?.value).toBe("");
  expect(panel.textContent).toContain("仅用于默认项目任务分发代理的工作目录");
  expect(panel.textContent).toContain("项目直接执行使用各自项目的默认模型候选");
  expect(panel.querySelector("datalist")).toBeNull();
  const firstModel = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1"]')!;
  await until(() => expect(firstModel().selectedOptions[0]?.textContent).toBe("Laptop: omp/default-model"));
  expect(panel.querySelector<HTMLInputElement>(".model-candidate-row input")).toBeNull();
  expect(panel.querySelector<HTMLTextAreaElement>('textarea[name="dispatchPromptTemplate"]')?.value).toBe("");
  const preview = panel.querySelector("details.ui-disclosure") as HTMLDetailsElement;
  expect(preview.open).toBe(false);
  expect(preview.querySelector("summary")?.textContent?.trim()).toBe("查看内置分发提示词");
  expect(preview.querySelector("pre")?.textContent).toBe(BUILTIN_DISPATCH_PROMPT);
  await act(async () => preview.querySelector("summary")!.click());
  expect(preview.open).toBe(true);

  await choose('#settings-dispatch select[name="dispatchEnabled"]', "off");
  await choose('#settings-dispatch select[name="dispatchConnectionId"]', "con_a");
  await until(() => expect(panel.querySelector('select[name="dispatchCwdProject"]')).not.toBeNull());
  const cwdProject = panel.querySelector<HTMLSelectElement>('select[name="dispatchCwdProject"]')!;
  await until(() => expect([...cwdProject.options].map((item) => item.textContent)).toContain("Laptop Project — /work/con_a"));
  await choose('#settings-dispatch select[name="dispatchCwdProject"]', "prj_con_a");
  expect(panel.querySelector<HTMLInputElement>('input[name="dispatchCwd"]')?.value).toBe("/work/con_a");
  const rowOptions = [...panel.querySelectorAll<HTMLSelectElement>('select[aria-label="模型候选 1"], select[aria-label="模型候选 2"]')];
  expect(rowOptions.length).toBeGreaterThan(0);
  expect([...firstModel().options].map((item) => item.textContent)).toEqual([
    "选择模型", "Laptop: omp/default-model", "Laptop: omp/custom-model",
  ]);
  expect(panel.textContent).not.toContain("Desktop:");

  await click("添加模型候选", panel);
  const secondModel = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 2"]')!;
  await chooseText(secondModel(), "Laptop: omp/custom-model");
  const secondMode = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 2 模式"]')!;
  const secondThinking = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 2 思考等级"]')!;
  expect(secondMode().value).toBe("unattended");
  expect(secondThinking().value).toBe("ultra");
  expect([...secondThinking().options].map((item) => item.textContent)).toEqual(["默认", "Ultra", "Medium", "Low"]);

  await choose('#settings-dispatch select[aria-label="模型候选 2 模式"]', "chat");
  await choose('#settings-dispatch select[aria-label="模型候选 2 思考等级"]', "medium");
  await setValue('#settings-dispatch input[name="dispatchCwd"]', "/work/dispatch");
  await setValue('#settings-dispatch textarea[name="dispatchPromptTemplate"]', "自定义分发提示词");
  const catalogCallsBefore = requests.filter((item) => item.url.endsWith("/catalog")).length;
  await click("刷新目录", panel);
  await until(() => expect(requests.filter((item) => item.url.endsWith("/catalog")).length).toBe(catalogCallsBefore + 1));
  await until(() => expect(button("刷新目录", panel)?.disabled).toBe(false));
  await click("保存", panel);
  await until(() => expect(requests.some((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")).toBe(true));
  expect(requests.find((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")?.body).toEqual({
    enabled: false,
    connectionId: "con_a",
    cwd: "/work/dispatch",
    modelCandidates: [
      { provider: "omp/default-model", modeId: "m", thinkingOptionId: "high" },
      { provider: "omp/custom-model", modeId: "chat", thinkingOptionId: "medium" },
    ],
    promptTemplate: "自定义分发提示词",
    conversationalPromptTemplate: "",
    version: 2,
  });
  await until(() => expect(document.querySelector(".feedback")?.textContent).toContain("任务分发设置已保存"));
  expect(enabled().value).toBe("off");
  await until(() => expect(() => {
    expect(firstModel().selectedOptions[0]?.textContent).toBe("Laptop: omp/default-model");
  }).not.toThrow());

  await act(async () => host.querySelector<HTMLButtonElement>(".hz-nav-deck")!.click());
  await until(() => expect(host.querySelector("#overview-projects tbody tr")).not.toBeNull());
  expect(host.querySelector("#overview-projects tbody tr td:nth-child(2)")?.textContent).toContain("未设置");
});

it("shows the ~/.folio/tasks auto-create fallback hint when the default project has no cwd", async () => {
  await mountSettings({
    config: { enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null },
    projects: [defaultProject({ defaultCwd: "" })],
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  expect(panel.textContent).toContain("预制默认项目「Inbox」的默认目录（当前：未配置）");
  expect(panel.textContent).toContain("自动在宿主机创建并使用 ~/.folio/tasks");
  expect(panel.textContent).toContain("创建受阻时仅回退非 Git 目录，不落入业务代码仓");
  expect(panel.textContent).not.toContain("自动探测宿主机目录");
});

it("renders the selected host catalog and shows catalog errors with retry", async () => {
  const { requests } = await mountSettings({
    config: {
      enabled: true, connectionId: "con_a", cwd: "", modelCandidates: [],
      promptTemplate: "", version: 0, updatedAt: null,
    },
    catalogs: { con_a: "error" },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  await until(() => expect(panel.querySelector("[role='alert']")?.textContent).toContain("目录暂时不可用"));
  expect(panel.querySelector('select[name="dispatchCwdProject"]')).not.toBeNull();
  const before = requests.filter((item) => item.url.endsWith("/catalog")).length;
  await click("刷新目录", panel);
  await until(() => expect(requests.filter((item) => item.url.endsWith("/catalog")).length).toBe(before + 1));
});

it("aggregates all host catalogs in auto-detect mode, keeps cached offline hosts, and saves host-pinned candidates", async () => {
  const desktop = connection("con_b", "Desktop", {
    fetchedAt: date,
    providers: [{
      id: "paseo", label: "Paseo", enabled: true, status: "ok",
      modes: [{ id: "plan", label: "Plan", isUnattended: true }],
      models: [{ id: "grok", label: "Grok", thinkingOptions: [{ id: "low", label: "Low" }, { id: "xhigh", label: "XHigh" }] }],
    }],
  });
  const laptop = connection("con_a", "Laptop", defaultSnapshot());
  const { requests } = await mountSettings({
    config: {
      enabled: true, connectionId: null, cwd: "", modelCandidates: [],
      promptTemplate: "", version: 3, updatedAt: null,
    },
    connections: [laptop, desktop],
    catalogs: {
      con_a: {
        providers: [{
          id: "omp", label: "OMP", enabled: true, status: "ok",
          modes: [{ id: "chat", label: "Chat" }],
          models: [{ id: "main", label: "Main", thinkingOptions: [{ id: "high", label: "High" }, { id: "max", label: "Max" }] }],
        }],
        projects: [],
        workspaces: [],
      },
      con_b: "error",
    },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  await until(() => expect(requests.filter((item) => item.url.endsWith("/catalog")).map((item) => item.url).sort()).toEqual([
    "/api/connections/con_a/catalog",
    "/api/connections/con_b/catalog",
  ]));
  await click("添加模型候选", panel);
  const modelSelect = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1"]')!;
  await until(() => expect([...modelSelect().options].map((item) => item.textContent)).toEqual([
    "选择模型", "Laptop: omp/main", "Desktop: paseo/grok",
  ]));
  await chooseText(modelSelect(), "Desktop: paseo/grok");
  expect(panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 模式"]')?.value).toBe("plan");
  expect(panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 思考等级"]')?.value).toBe("xhigh");
  expect([...panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1 思考等级"]')!.options].map((item) => item.textContent))
    .toEqual(["默认", "XHigh", "Low"]);

  await click("添加模型候选", panel);
  const second = () => panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 2"]')!;
  await chooseText(second(), "Laptop: omp/main");
  await click("刷新目录", panel);
  await until(() => expect(requests.filter((item) => item.url.endsWith("/catalog")).length).toBeGreaterThan(2));
  await until(() => expect(button("刷新目录", panel)?.disabled).toBe(false));
  await click("保存", panel);
  await until(() => expect(requests.some((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")).toBe(true));
  expect(requests.find((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")?.body).toMatchObject({
    connectionId: null,
    modelCandidates: [
      { provider: "paseo/grok", modeId: "plan", thinkingOptionId: "xhigh", connectionId: "con_b" },
      { provider: "omp/main", thinkingOptionId: "max", connectionId: "con_a" },
    ],
  });
});

it("keeps only target-host and unbound candidates when switching to a specific dispatch host", async () => {
  const laptopCatalog: Catalog = {
    providers: [{
      id: "omp", label: "OMP", enabled: true, status: "ok",
      modes: [{ id: "unattended", label: "Unattended", isUnattended: true }],
      models: [
        { id: "shared", label: "Shared", thinkingOptions: [{ id: "high", label: "High" }] },
        { id: "local-only", label: "Local", thinkingOptions: [{ id: "low", label: "Low" }] },
      ],
    }],
    projects: [],
    workspaces: [],
  };
  const desktopCatalog: Catalog = {
    providers: [
      {
        id: "paseo", label: "Paseo", enabled: true, status: "ok",
        modes: [{ id: "plan", label: "Plan", isUnattended: true }],
        models: [{ id: "foreign-only", label: "Foreign", thinkingOptions: [{ id: "xhigh", label: "XHigh" }] }],
      },
      {
        id: "omp", label: "OMP", enabled: true, status: "ok",
        modes: [{ id: "unattended", label: "Unattended", isUnattended: true }],
        models: [{ id: "shared", label: "Shared", thinkingOptions: [{ id: "high", label: "High" }] }],
      },
    ],
    projects: [],
    workspaces: [],
  };
  const desktop = connection("con_b", "Desktop", defaultSnapshot());
  const { requests } = await mountSettings({
    config: {
      enabled: true, connectionId: null, cwd: "", version: 0, updatedAt: null, promptTemplate: "",
      modelCandidates: [
        { provider: "paseo/foreign-only", connectionId: "con_b", modeId: "plan", thinkingOptionId: "xhigh" },
        { provider: "omp/shared", connectionId: "con_b" },
        { provider: "omp/shared", connectionId: "con_a" },
        { provider: "omp/local-only" },
      ],
    },
    connections: [connection("con_a", "Laptop"), desktop],
    catalogs: { con_a: laptopCatalog, con_b: desktopCatalog },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  await choose('#settings-dispatch select[name="dispatchConnectionId"]', "con_a");
  await until(() => expect(panel.querySelectorAll(".model-candidate-row").length).toBe(2));
  const modelSelects = () => [...panel.querySelectorAll<HTMLSelectElement>('select[aria-label^="模型候选 "]')]
    .filter((item) => /^模型候选 \d+$/.test(item.getAttribute("aria-label") ?? ""));
  expect(modelSelects().map((item) => item.selectedOptions[0]?.textContent)).toEqual([
    "Laptop: omp/shared",
    "Laptop: omp/local-only",
  ]);
  expect(panel.textContent).not.toContain("paseo/foreign-only");
  expect(panel.textContent).not.toContain("Desktop: paseo");
  await click("保存", panel);
  await until(() => expect(requests.some((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")).toBe(true));
  expect(requests.find((item) => item.url === "/api/settings/dispatch" && item.method === "PATCH")?.body).toMatchObject({
    connectionId: "con_a",
    modelCandidates: [
      { provider: "omp/shared", connectionId: "con_a" },
      { provider: "omp/local-only" },
    ],
  });
});

it("reloads the stored dispatch config and shows an alert on 409 conflict", async () => {
  const { requests } = await mountSettings({
    config: {
      enabled: true, connectionId: null, cwd: "", modelCandidates: [{ provider: "omp/default-model" }],
      promptTemplate: "", version: 2, updatedAt: null,
    },
    conflict: {
      status: 409,
      reload: {
        enabled: false, connectionId: "con_a", cwd: "/work/reloaded",
        modelCandidates: [{ provider: "omp/custom-model" }], promptTemplate: "reloaded prompt",
        version: 5, updatedAt: date,
      },
    },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  await setValue('#settings-dispatch input[name="dispatchCwd"]', "/work/typed");
  await click("保存", panel);
  await until(() => expect(panel.querySelector("[role='alert']")?.textContent).toContain("分发配置已被其他地方修改"));
  await until(() => expect(panel.querySelector<HTMLInputElement>('input[name="dispatchCwd"]')?.value).toBe("/work/reloaded"));
  expect(panel.querySelector<HTMLSelectElement>('select[name="dispatchEnabled"]')?.value).toBe("off");
  expect(panel.querySelector<HTMLSelectElement>('select[name="dispatchConnectionId"]')?.value).toBe("con_a");
  await until(() => expect(panel.querySelector<HTMLSelectElement>('select[aria-label="模型候选 1"]')?.selectedOptions[0]?.textContent).toBe("Laptop: omp/custom-model"));
  expect(panel.querySelector<HTMLTextAreaElement>('textarea[name="dispatchPromptTemplate"]')?.value).toBe("reloaded prompt");
  const gets = requests.filter((item) => item.url === "/api/settings/dispatch" && item.method === "GET");
  expect(gets.length).toBeGreaterThanOrEqual(3);
});

it("returns to login when saving dispatch settings expires the session", async () => {
  const { host } = await mountSettings({
    config: {
      enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "",
      version: 0, updatedAt: null,
    },
    expireOnPatch: true,
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  await setValue('#settings-dispatch input[name="dispatchCwd"]', "/work/expired");
  await click("保存", section());
  await until(() => expect(host.querySelector(".login-card")).not.toBeNull());
  expect(location.pathname).toBe("/settings");
});

it("renders the dispatch section copy in English", async () => {
  await mountSettings({
    language: "en",
    config: {
      enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "",
      version: 0, updatedAt: null,
    },
  });
  await until(() => expect(document.querySelector("#settings-dispatch")).not.toBeNull());
  const panel = section();
  expect(panel.textContent).toContain("Task dispatch");
  expect(panel.textContent).toContain("Enable task dispatch");
  expect(panel.textContent).toContain("Default host");
  expect(panel.textContent).toContain("Auto-detect");
  expect(panel.textContent).toContain("Default working directory");
  expect(panel.textContent).toContain("Working directory for the default-project task dispatcher only");
  expect(panel.textContent).toContain("When empty, prefers the preset default project “Inbox” default directory");
  expect(panel.textContent).toContain("Dispatch model candidates");
  expect(panel.textContent).toContain("each project's direct runs use its own default model candidates");
  expect(panel.textContent).toContain("Leave empty to use a Paseo agent profile on the host at startup");
  expect(panel.textContent).toContain("Custom dispatch prompt");
  expect([...panel.querySelectorAll("summary")].some((node) => node.textContent?.trim() === "View built-in dispatch prompt")).toBe(true);
  expect(button("Save", panel)).toBeTruthy();
});
