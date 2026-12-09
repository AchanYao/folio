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
  const config = defaultModelSwitchConfig();
  api.request = (async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    if (path === "/api/model-switch/config" && (!init?.method || init.method === "GET")) return { config };
    if (path === "/api/model-switch/cooldowns" && (!init?.method || init.method === "GET")) {
      return { cooldowns: [{ provider: "omp/cooled", failedAt: "2026-12-09T00:00:00.000Z", expiresAt: "2026-12-09T01:00:00.000Z", ruleId: null, reason: "429" }] };
    }
    if (path === "/api/templates") return { templates: [] };
    if (path.startsWith("/api/model-switch/events")) {
      const skipped = path.includes("outcome=skipped");
      return {
        events: [{
          id: skipped ? "mse_skip" : "mse_switch",
          createdAt: "2026-12-09T00:00:00.000Z",
          outcome: skipped ? "skipped" : "switched",
          taskId: "tsk_switch",
          stageName: "开发",
          fromProvider: "omp/a",
          toProvider: skipped ? null : "omp/b",
          source: "stage_candidate",
          ruleName: "429 / rate limit",
          reasonCode: skipped ? "no_target" : "switched",
        }],
      };
    }
    if (path === "/api/model-switch/test") {
      return {
        decision: {
          action: "switch",
          match: { ruleId: "builtin_http_402_balance", ruleName: "402 / balance exhausted", category: "balance_exhausted", excerpt: "402" },
          target: { provider: "omp/cursor/grok-4.7", modeId: null, thinkingOptionId: null },
          source: "stage_candidate",
          nextCandidateIndex: 1,
          mode: "in_place",
          skipped: [],
        },
      };
    }
    throw new Error(path);
  }) as typeof api.request;
}

async function mount(language?: "en") {
  if (language) localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  install();
  view = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { view?.render(createElement(LanguageProvider, null, createElement(ModelSwitch, { connections: [] }))); });
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`missing ${label}`);
  return found as HTMLButtonElement;
}

it("renders the Chinese page, diagnoses a sample without saving, and filters history", async () => {
  await mount();
  expect(document.querySelector("h2")?.textContent).toBe("自动切模型");
  expect(document.body.textContent).toContain("omp/cooled");
  await act(async () => button("402 余额样例").click());
  await act(async () => button("诊断").click());
  const test = calls.find((call) => call.path === "/api/model-switch/test");
  const body = JSON.parse(String(test?.init?.body)) as { errorText: string; draft?: { enabled: boolean } };
  expect(body.errorText).toContain("402 Grok Build usage balance exhausted");
  expect(body.draft?.enabled).toBe(true);
  expect(document.querySelector("[data-outcome='switch']")?.textContent).toContain("omp/cursor/grok-4.7");
  expect(document.querySelector("a")?.getAttribute("href")).toBe("/tasks/tsk_switch");
  const select = document.querySelector("select[aria-label='结局']") as HTMLSelectElement;
  select.value = "skipped";
  await act(async () => { select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(document.body.textContent).toContain("已跳过");
  expect(calls.some((call) => call.path.includes("outcome=skipped"))).toBe(true);
});

it("uses the English copy when that language is selected", async () => {
  await mount("en");
  expect(document.querySelector("h2")?.textContent).toBe("Model switch");
  expect(document.body.textContent).toContain("Diagnosis sandbox");
  expect(document.body.textContent).not.toContain("诊断沙箱");
});
