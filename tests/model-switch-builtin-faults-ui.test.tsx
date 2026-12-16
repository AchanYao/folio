// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { api } from "../client/src/lib/api.js";
import { LANGUAGE_STORAGE_KEY, LanguageProvider } from "../client/src/lib/language.js";
import { ModelSwitch } from "../client/src/views/model-switch.js";
import { defaultModelSwitchConfig } from "../shared/model-switch.js";

let view: Root | null = null;
const request = api.request.bind(api);
const calls: Array<{ path: string; init?: RequestInit }> = [];

afterEach(() => {
  api.request = request;
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  view?.unmount();
  view = null;
  document.body.replaceChildren();
  calls.splice(0);
});

function install() {
  const config = {
    ...defaultModelSwitchConfig(),
    rules: [
      ...defaultModelSwitchConfig().rules,
      { id: "msr_custom0001", name: "mine", category: "custom" as const, enabled: true, builtin: false, matchType: "keyword" as const, pattern: "special-fault", providerScope: null },
    ],
  };
  const cooldowns = [{ provider: "antigravity/*", failedAt: "2026-12-09T00:00:00.000Z", expiresAt: "2999-01-01T00:00:00.000Z", ruleId: "builtin_account_disabled", reason: "disabled" }];
  api.request = (async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    if (path === "/api/model-switch/config" && (!init?.method || init.method === "GET")) return { config };
    if (path === "/api/model-switch/cooldowns" && (!init?.method || init.method === "GET")) return { cooldowns };
    if (path.startsWith("/api/model-switch/cooldowns?provider=") && init?.method === "DELETE") return { removed: 1 };
    if (path === "/api/templates") return { templates: [] };
    if (path.startsWith("/api/model-switch/events")) return { events: [] };
    throw new Error(path);
  }) as typeof api.request;
}

async function mount(language?: "en") {
  if (language) localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  install();
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { view?.render(createElement(LanguageProvider, null, createElement(ModelSwitch, { connections: [] }))); });
}

function ruleTitles() {
  return [...document.querySelectorAll(".rule-card h3")].map((node) => node.textContent);
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`missing ${label}`);
  return found as HTMLButtonElement;
}

it("labels all seven built-ins by category, explains the channel cooldown, and clears a channel row", async () => {
  await mount();
  expect(ruleTitles()).toEqual([
    "内置 · 余额耗尽",
    "内置 · 配额耗尽",
    "内置 · 限流",
    "内置 · 过载",
    "内置 · 账号禁用",
    "内置 · 模型不可用",
    "内置 · 模型不可用",
    "mine",
  ]);
  expect(document.body.textContent).toContain("设为 0 时普通故障不冷却；账号禁用仍会自动对该渠道施加至少 30 分钟冷却，可在下方手动解除。");
  expect(document.body.textContent).toContain("antigravity/*");
  const options = [...document.querySelectorAll("select[aria-label='类别'] option")].map((node) => node.textContent);
  expect(options).toEqual(["限流", "余额耗尽", "配额耗尽", "过载", "账号禁用", "模型不可用", "自定义"]);
  await act(async () => button("解除").click());
  const clear = calls.find((call) => call.init?.method === "DELETE");
  expect(clear?.path).toBe("/api/model-switch/cooldowns?provider=antigravity%2F*");
  expect(document.body.textContent).not.toContain("antigravity/*");
});

it("uses the English category titles and cooldown hint", async () => {
  await mount("en");
  expect(ruleTitles()).toEqual([
    "Built-in · Balance exhausted",
    "Built-in · Quota exhausted",
    "Built-in · Rate limit",
    "Built-in · Overloaded",
    "Built-in · Account disabled",
    "Built-in · Model unavailable",
    "Built-in · Model unavailable",
    "mine",
  ]);
  expect(document.body.textContent).toContain("0 disables cooldowns for ordinary faults. Account disabled still applies at least a 30-minute channel cooldown, which you can clear below.");
  expect(document.body.textContent).not.toContain("账号禁用");
});
