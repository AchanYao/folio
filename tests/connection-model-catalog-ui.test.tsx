// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LanguageProvider } from "../client/src/lib/language.js";
import { Agents } from "../client/src/views/agents.js";
import { Templates } from "../client/src/views/templates.js";
import type { ConnectionDto, ModelCatalogSnapshot } from "../shared/dto/connection.js";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  api.csrf = null;
  vi.restoreAllMocks();
});

it("shows a saved host snapshot without fetching, and keeps it when refresh fails", async () => {
  const saved = snapshot("grok", "2026-12-05T01:02:00.000Z");
  const empty = snapshot("", "2026-12-05T01:03:00.000Z", []);
  let connections = [host("saved", "Saved host", saved), host("empty", "Empty host", empty), host("fresh", "Fresh host", null)];
  const requests: string[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    requests.push(String(path));
    if (String(path).endsWith("/catalog")) throw new Error("offline");
    throw new Error(`unexpected ${path}`);
  });
  localStorage.setItem("folio.interface-language", "zh-CN");
  await render(<LanguageProvider><Agents connections={connections} tokens={[]} onChange={() => undefined} /></LanguageProvider>);

  expect(requests).toEqual([]);
  expect(text()).toContain("Grok");
  expect(text()).toContain("已保存的快照");
  expect(text()).toContain("不是宿主机当前在线状态");
  expect(text()).toContain("已注册项目不在保存的模型快照里");
  expect(text()).not.toContain("没有已注册项目");
  expect(text()).not.toContain("尚未拉取");
  expect(button("刷新模型与目录")).toBeTruthy();
  expect(text()).toContain("未连接");

  await click("刷新模型与目录");
  expect(requests).toEqual(["/api/connections/saved/catalog"]);
  expect(text()).toContain("Grok");
  expect(text()).toContain("本次刷新失败，下面仍是上次成功的模型，不是本次实时结果。");
  expect(text()).not.toContain("没有模型");

  await click("Empty host");
  expect(text()).toContain("这次拉取成功，但没有可用模型。");
  expect(text()).not.toContain("尚未拉取");
  expect(text()).not.toContain("Grok");

  await click("Fresh host");
  expect(text()).toContain("尚未拉取可用模型。");
  expect(text()).not.toContain("没有可用模型");
  expect(text()).not.toContain("没有模型");
  expect(button("拉取模型与目录")).toBeTruthy();

  localStorage.setItem("folio.interface-language", "en");
  connections = [host("saved", "Saved host", saved), host("fresh", "Fresh host", null)];
  await render(<LanguageProvider><Agents connections={connections} tokens={[]} onChange={() => undefined} /></LanguageProvider>);
  expect(text()).toContain("Saved snapshot");
  expect(text()).toContain("not the host's live status");
  expect(button("Refresh models and directories")).toBeTruthy();
  await click("Fresh host");
  expect(text()).toContain("Models have not been fetched.");
  expect(text()).not.toContain("No models");
});

it("loads template choices from the shared snapshot and still refreshes on request", async () => {
  const calls: string[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === "/api/templates") return { templates: [] };
    if (path.startsWith("/api/connections/con_saved/catalog/fast?")) return { fast: path.includes("paseo%2Fgrok") };
    if (path === "/api/connections/con_saved/catalog") {
      return {
        providers: [{ id: "paseo", label: "Paseo", enabled: true, status: "ok", modes: [{ id: "plan", label: "Plan" }], models: [{ id: "next", label: "Next", thinkingOptions: [{ id: "low", label: "Low" }] }] }],
        projects: [{ id: "prj_live", name: "实时项目", rootPath: "/work/live" }],
        workspaces: [],
      };
    }
    if (path === "/api/connections/con_saved/catalog-fail") throw new Error("offline");
    throw new Error(`unexpected ${path}`);
  });
  const saved = host("con_saved", "已有快照", snapshot("grok", "2026-12-05T01:02:00.000Z"));
  const empty = host("con_empty", "空快照", snapshot("", "2026-12-05T01:03:00.000Z", []));
  const fresh = host("con_fresh", "未拉取", null);
  await render(<Templates connections={[saved, empty, fresh]} />);
  expect(calls.filter((path) => path.includes("/catalog"))).toEqual([]);
  await click("新建模板");
  await choose("选择宿主机以加载模型列表", "con_fresh");
  expect(text()).toContain("尚未拉取可用模型。");
  expect(button("拉取可用模型")).toBeTruthy();
  expect(calls.filter((path) => path.includes("/catalog"))).toEqual([]);
  await choose("选择宿主机以加载模型列表", "con_saved");
  expect(option("模型 1", "paseo/grok")).toBeTruthy();
  await choose("模型 1", "paseo/grok");
  expect(option("候选模型 1 的 Fast", "false")).toBeTruthy();
  expect(option("模式 1", "agent")).toBeTruthy();
  expect(option("思考档位 1", "high")).toBeTruthy();
  expect(button("刷新可用模型")).toBeTruthy();
  expect(text()).toContain("已保存的快照，不是当前在线状态");
  expect(text()).not.toContain("尚未拉取");
  const projects = selectByLabel("选择 Paseo 项目");
  expect([...projects.options].map((item) => item.textContent)).toEqual(["不绑定"]);
  expect(text()).toContain("项目目录未随模型快照保存");

  await click("刷新可用模型");
  expect(calls.filter((path) => path.endsWith("/catalog"))).toEqual(["/api/connections/con_saved/catalog"]);
  expect(option("模型 1", "paseo/next")).toBeTruthy();
  await choose("模型 1", "paseo/next");
  expect(document.querySelector('[aria-label="候选模型 1 的 Fast"]')).toBeNull();
  expect([...selectByLabel("选择 Paseo 项目").options].some((item) => item.textContent?.includes("实时项目"))).toBe(true);
  expect(option("模式 1", "plan")).toBeTruthy();
  expect(option("思考档位 1", "low")).toBeTruthy();

  await choose("选择宿主机以加载模型列表", "con_empty");
  expect(text()).toContain("该宿主机当前无可用模型，仍可手工填写。");
  expect(document.querySelector<HTMLInputElement>('[aria-label="模型 1"]')).toBeTruthy();
  expect(calls.filter((path) => path.endsWith("/catalog"))).toHaveLength(1);
});

it("keeps the previous template models when an explicit refresh fails", async () => {
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    if (path === "/api/templates") return { templates: [] };
    if (String(path).endsWith("/catalog")) throw new Error("offline");
    throw new Error(`unexpected ${path}`);
  });
  await render(<Templates connections={[host("con_saved", "已有快照", snapshot("grok", "2026-12-05T01:02:00.000Z"))]} />);
  await click("新建模板");
  await choose("选择宿主机以加载模型列表", "con_saved");
  await click("刷新可用模型");
  expect(text()).toContain("刷新失败，当前仍是上次成功拉取的模型，不是本次实时结果。");
  expect(option("模型 1", "paseo/grok")).toBeTruthy();
  expect([...selectByLabel("选择 Paseo 项目").options].map((item) => item.textContent)).toEqual(["不绑定"]);
});

it("uses a stage host override snapshot without fetching", async () => {
  const calls: string[] = [];
  vi.spyOn(api, "request").mockImplementation(async (path) => {
    calls.push(String(path));
    if (path === "/api/templates") return { templates: [] };
    throw new Error(`unexpected ${path}`);
  });
  const overridden = host("con_override", "覆写主机", snapshot("override-model", "2026-12-05T01:04:00.000Z"));
  await render(<Templates connections={[overridden]} />);
  await click("新建模板");
  await chooseValue(selectContaining("沿用项目默认连接"), "con_override");
  expect(option("模型 1", "paseo/override-model")).toBeTruthy();
  expect(calls.filter((path) => path.includes("/catalog"))).toEqual([]);
});

function snapshot(modelId: string, fetchedAt: string, providers?: ModelCatalogSnapshot["providers"]): ModelCatalogSnapshot {
  return {
    fetchedAt,
    providers: providers ?? [{
      id: "paseo",
      label: "Paseo",
      enabled: true,
      status: "ok",
      modes: [{ id: "agent", label: "Agent" }],
      models: [{ id: modelId, label: modelId === "grok" ? "Grok" : modelId, thinkingOptions: [{ id: "high", label: "High" }] }],
    }],
  };
}

function host(id: string, name: string, modelCatalog: ModelCatalogSnapshot | null): ConnectionDto {
  return {
    id, name, url: "ws://127.0.0.1:6767/ws", transport: "direct", place: "ws://127.0.0.1:6767/ws",
    hasPassword: false, hasRelayKey: false, watchEnabled: false, injectFolioMcp: true, systemPrompt: "",
    connection: "idle", subscription: "none", freshness: "none", observedAt: null,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    agents: [], modelCatalog,
  };
}

async function render(node: ReactNode) {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const hostNode = document.createElement("div");
  document.body.append(hostNode);
  root = createRoot(hostNode);
  await act(async () => { root?.render(node); });
}

function text(): string {
  return document.body.textContent ?? "";
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
    ?? [...document.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
}

async function click(label: string) {
  const item = button(label);
  expect(item, label).toBeTruthy();
  await act(async () => item!.click());
}

function selectByLabel(label: string): HTMLSelectElement {
  const found = document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`);
  expect(found, label).toBeTruthy();
  return found!;
}

function selectContaining(optionLabel: string): HTMLSelectElement {
  const found = [...document.querySelectorAll("select")].find((item) => [...item.options].some((option) => option.textContent === optionLabel));
  expect(found, optionLabel).toBeTruthy();
  return found!;
}

async function choose(label: string, value: string) {
  await chooseValue(selectByLabel(label), value);
}

async function chooseValue(item: HTMLSelectElement, value: string) {
  await act(async () => {
    item.value = value;
    item.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function option(label: string, value: string): HTMLOptionElement | undefined {
  return [...selectByLabel(label).options].find((item) => item.value === value);
}
