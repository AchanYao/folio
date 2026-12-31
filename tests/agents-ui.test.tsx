// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import type { TokenDto } from "../shared/dto/common.js";
import { TOKEN_PERMISSIONS, TOKEN_PRESETS, type TokenPermission } from "../shared/token-permissions.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;
const oldName = "本机 mcp-cli";
const primary = "bg-[hsl(var(--primary))]";
const timestamp = new Date(Date.now() - 3 * 60_000).toISOString();
async function mount({ connections = [], tokens = [] }: {
  connections?: ConnectionDto[]; tokens?: TokenDto[];
} = {}) {
  window.history.replaceState(null, "", "/hosts");
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false, capabilities: { fineGrainedTokens: 1, sessionWatches: 1 } });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections });
    if (url === "/api/tokens") {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { name?: string; permissions?: TokenPermission[]; expiresPreset?: string; expiresAt?: string };
        const perms = body.permissions ?? [...TOKEN_PRESETS.readonly];
        const expiresAt = body.expiresAt ?? (body.expiresPreset === "never" ? null : new Date(Date.now() + 30 * 86_400_000).toISOString());
        return Response.json({
          secret: "fixture-one-time-secret",
          token: {
            id: "tok_new",
            name: body.name ?? "Work token",
            tokenPrefix: "fixture-one-",
            scope: perms.length === TOKEN_PERMISSIONS.length ? "admin" : "scoped",
            canApproveHumanStages: perms.includes("workflow:approve_human"),
            permissions: perms,
            createdAt: timestamp,
            expiresAt,
            revokedAt: null,
            status: "active",
          },
        }, { status: 201 });
      }
      return Response.json({ tokens });
    }
    if (url === "/api/tokens/old") return Response.json({ ok: true });
    if (url === "/api/connections/host" && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body)) as { injectFolioMcp?: boolean; systemPrompt?: string };
      connections = connections.map((connection) => {
        if (connection.id !== "host") return connection;
        return {
          ...connection,
          ...(patch.injectFolioMcp !== undefined ? { injectFolioMcp: patch.injectFolioMcp } : {}),
          ...(patch.systemPrompt !== undefined ? { systemPrompt: patch.systemPrompt.trim() } : {}),
        };
      });
      return Response.json({ connection: connections[0] });
    }
    if (url === "/api/connections/relay/test" || (url === "/api/connections/relay" && init?.method === "PATCH")) {
      return Response.json({ ok: false, error: {
        code: "connect_failed", message: "连接失败。", translations: {
          "zh-CN": { message: "连接失败。", hint: "请核对端点。" },
          en: { message: "Connection failed.", hint: "Check the endpoint." },
        },
      } }, { status: init?.method === "PATCH" ? 400 : 200 });
    }
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return fetch;
}

const page = () => document.querySelector<HTMLElement>('.page-wrap:has([role="tablist"])')!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const englishDangerRisk = /High-privilege warning: includes 7 high-risk permissions/i;
const chineseDangerRisk = /高危站点特权提示：包含 7 项高危权限/;
const button = (label: string, within: ParentNode = page()) => [...within.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
async function click(label: string, within: ParentNode = page()) {
  const item = button(label, within);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}
async function select(item: HTMLSelectElement, value: string) {
  await act(async () => { item.value = value; item.dispatchEvent(new Event("change", { bubbles: true })); });
}
async function choose(language: string) {
  await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
  await select(document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!, language);
  await act(async () => document.querySelector<HTMLButtonElement>(".hz-manage")!.click());
}
function expectDialogWithoutPicker() {
  expect(dialog().querySelector(".dialog-language, .language-select, [aria-label='Language'], [aria-label='界面语言']")).toBeNull();
}
async function enter(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(form: HTMLFormElement) {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
function actions(form: HTMLFormElement, submitLabel: string) {
  const save = button(submitLabel, form)!;
  const cancel = button("Cancel", form)!;
  expect(save.classList.contains(primary)).toBe(true);
  expect(save.type).toBe("submit");
  expect(cancel.type).toBe("button");
  expect(cancel.classList.contains(primary)).toBe(false);
  expect(cancel.parentElement).toBe(save.parentElement);
  expect(save.nextElementSibling).toBe(cancel);
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
});

it("keeps one primary action for the current tab and tells an empty account how to start", async () => {
  const fetch = await mount();
  expect(page().textContent).toContain("No hosts yet.");
  expect(button("+ Add host")?.classList.contains(primary)).toBe(true);
  expect(button("New token")).toBeUndefined();
  expect(page().textContent).not.toMatch(/WebSocket|relay pairing|mcp-cli/);
  await click("+ Add host");
  actions(dialog().querySelector("form")!, "Add host");
  const name = dialog().querySelector("input")!;
  expect(name.value).toBe("Paseo host");
  expectDialogWithoutPicker();
  // Synthetic top-bar changes exercise live form state without bypassing the modal in the UI.
  await choose("zh-CN");
  expect(name.value).toBe("Paseo 宿主机");
  await enter(name, "开发主机");
  await choose("en");
  expect(name.value).toBe("开发主机");
  await click("Cancel", dialog());
  expect(dialog()).toBeNull();
  await click("Tokens (0)");
  expect(button("+ Add host")).toBeUndefined();
  expect(button("New token")?.classList.contains(primary)).toBe(true);
  expect(page().textContent).toContain("No tokens yet.");
  expect(page().textContent).not.toMatch(englishDangerRisk);
  await choose("zh-CN");
  expect(page().textContent).not.toMatch(chineseDangerRisk);
  await choose("en");
  expect(page().textContent).not.toMatch(/legacy identities|task_worker/i);
  await click("New token");
  const form = page().querySelector("form")!;
  actions(form, "Issue token");
  expect(page().textContent).toContain("Starts with minimal read-only access");
  await enter(form.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!, "Cursor 本机");
  await submit(form);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ["/api/tokens", { name: "Cursor 本机", permissions: [...TOKEN_PRESETS.readonly], expiresPreset: "30d" }],
  ]);
  expect(fetch.mock.calls.some(([url]) => url === "/api/identities")).toBe(false);
});

it("keeps the warning localized, preserves drafts and token names, and clears the one-time token on close", async () => {
  const fetch = await mount({
    tokens: [{
      id: "old",
      createdAt: timestamp,
      name: oldName,
      tokenPrefix: "desk_fixture",
      scope: "admin",
      canApproveHumanStages: true,
      permissions: [...TOKEN_PERMISSIONS],
      expiresAt: null,
      revokedAt: null,
      status: "active",
    }],
  });
  await click("Tokens (1)");
  expect(page().textContent).toContain(oldName);
  expect(page().textContent).not.toMatch(englishDangerRisk);
  await choose("zh-CN");
  expect(page().textContent).not.toMatch(chineseDangerRisk);
  await choose("en");
  expect(page().textContent).not.toMatch(/REST|HTTP MCP/);
  expect(button("Revoke")?.closest(".token-row")).not.toBeNull();
  expect(page().textContent).toContain("Never expires");
  await click("New token");
  const form = page().querySelector("form")!;
  actions(form, "Issue token");
  expect(button("New token")).toBeUndefined();
  await click("Full admin", form);
  expect(form.querySelector(".token-risk-banner")?.textContent).toMatch(englishDangerRisk);
  const name = form.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
  await choose("zh-CN");
  expect(form.querySelector(".token-risk-banner")?.textContent).toMatch(chineseDangerRisk);
  expect(name.value).toBe("工作令牌");
  expect(page().textContent).toContain("永不过期");
  await enter(name, "我的 MCP 客户端");
  await choose("en");
  expect(name.value).toBe("我的 MCP 客户端");
  await submit(form);
  const write = fetch.mock.calls.find(([url, init]) => url === "/api/tokens" && init?.method === "POST")!;
  expect(JSON.parse(String(write[1]?.body))).toEqual({
    name: "我的 MCP 客户端",
    permissions: [...TOKEN_PERMISSIONS],
    expiresPreset: "30d",
  });
  expect(dialog().textContent).toContain("fixture-one-time-secret");
  expect(dialog().textContent).toContain("This token is shown only once");
  expectDialogWithoutPicker();
  await choose("zh-CN");
  expect(dialog().textContent).toContain("令牌只显示这一次");
  await click("关闭", dialog());
  expect(document.body.textContent).not.toContain("fixture-one-time-secret");
  expect(page().textContent).not.toMatch(chineseDangerRisk);
  expect(Object.values({ ...localStorage })).not.toContain("fixture-one-time-secret");
  await click("吊销");
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url)).toEqual(["/api/tokens/old"]);
});

it("discloses the MCP injection consequence next to the switch only while it is off", async () => {
  const fetch = await mount({ connections: [{
    id: "host", name: "Fixture host", url: "ws://localhost", transport: "direct", place: "Local",
    hasPassword: false, hasRelayKey: false, watchEnabled: false, injectFolioMcp: true, systemPrompt: "",
    connection: "idle", subscription: "none", freshness: "stale", observedAt: timestamp,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
  }] });
  const injection = page().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const en = /newly created stage agents.*cannot deliver.*approve or send back.*in Folio/i;
  const zh = /之后新建的阶段 Agent.*不能自行交付.*在 Folio 中通过或打回/;
  expect(injection.checked).toBe(true);
  expect(page().textContent).not.toMatch(en);
  await choose("zh-CN");
  expect(page().textContent).not.toMatch(zh);
  await act(async () => injection.click());
  expect(injection.checked).toBe(false);
  expect(injection.closest("label")?.nextElementSibling?.textContent).toMatch(zh);
  await choose("en");
  expect(injection.closest("label")?.nextElementSibling?.textContent).toMatch(en);
  await act(async () => injection.click());
  expect(injection.checked).toBe(true);
  expect(page().textContent).not.toMatch(en);
  expect(fetch.mock.calls.filter(([url]) => url === "/api/connections/host")
    .map(([, init]) => [init?.method, JSON.parse(String(init?.body))]))
    .toEqual([["PATCH", { injectFolioMcp: false }], ["PATCH", { injectFolioMcp: true }]]);
});

it("re-renders stored host statuses and errors without a language-triggered API write", async () => {
  const relay: ConnectionDto = {
    id: "relay", name: "我的宿主机", url: "wss://relay.example", transport: "relay",
    place: "中继 relay.example:443", placeText: { "zh-CN": "中继 relay.example:443", en: "Relay relay.example:443" },
    hasPassword: false, hasRelayKey: true, watchEnabled: true, injectFolioMcp: true, systemPrompt: "",
    connection: "error", subscription: "none", freshness: "stale", observedAt: timestamp,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
    modelCatalog: null,
    agents: [{ ...sampleAgent({ title: "用户会话" }), snapshot: "stale", execution: "unconfirmed", label: "快照已过期，执行是否还在无法确认" }],
  };
  const fetch = await mount({ connections: [relay,
    { ...relay, id: "idle", name: "Idle host", connection: "idle" },
    { ...relay, id: "previous", name: "Previous host", connection: "disconnected" },
  ] });
  const rows = [...page().querySelectorAll(".row-link")];
  expect(rows.find((item) => item.textContent?.includes("Idle host"))?.textContent).toContain("Not connected");
  expect(rows.find((item) => item.textContent?.includes("Previous host"))?.textContent).toContain("Disconnected");
  expect(page().textContent).toContain("Relay relay.example:443");
  expect(page().textContent).toContain("我的宿主机");
  expect(page().textContent).toContain("用户会话");
  expect(page().textContent).not.toMatch(/中继|无法确认/);
  await click("Test connection");
  expect(page().textContent).toContain("Connection failed. Check the endpoint.");
  const injection = page().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => injection.click());
  expect(injection.checked).toBe(true);
  const writes = fetch.mock.calls.filter(([, init]) => init?.method).length;
  await choose("zh-CN");
  expect(page().textContent).toContain("连接失败。 请核对端点。");
  expect(page().textContent).toContain("快照已过期，执行是否还在无法确认");
  expect(fetch.mock.calls.filter(([, init]) => init?.method)).toHaveLength(writes);
});

async function enterTextarea(input: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("keeps host system prompt collapsed by default and supports edit, cancel, save, clear, and error draft preservation", async () => {
  let failNextPatch = false;
  let connections: ConnectionDto[] = [{
    id: "host", name: "Fixture host", url: "ws://localhost", transport: "direct", place: "Local",
    hasPassword: false, hasRelayKey: false, watchEnabled: false, injectFolioMcp: false, systemPrompt: "",
    connection: "idle", subscription: "none", freshness: "stale", observedAt: timestamp,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null, agents: [], modelCatalog: null,
  }];
  window.history.replaceState(null, "", "/hosts");
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections });
    if (url === "/api/connections/host" && init?.method === "PATCH") {
      if (failNextPatch) {
        return Response.json({ error: { code: "bad_field", message: "System prompt is too long." } }, { status: 400 });
      }
      const patch = JSON.parse(String(init.body)) as { systemPrompt?: string };
      connections = connections.map((item) => item.id === "host" ? { ...item, systemPrompt: (patch.systemPrompt ?? "").trim() } : item);
      return Response.json({ connection: connections[0] });
    }
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));

  const disclosure = page().querySelector<HTMLDetailsElement>(".host-system-prompt")!;
  expect(disclosure).not.toBeNull();
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector("summary")?.textContent).toContain("System prompt");
  expect(disclosure.querySelector("summary")?.textContent).toContain("Not set");

  // Switch language while collapsed
  await choose("zh-CN");
  expect(disclosure.querySelector("summary")?.textContent).toContain("系统提示词");
  expect(disclosure.querySelector("summary")?.textContent).toContain("未配置");
  await choose("en");

  // Expand disclosure
  await act(async () => disclosure.querySelector("summary")!.click());
  expect(disclosure.open).toBe(true);
  const textarea = disclosure.querySelector("textarea")!;
  expect(button("Save", disclosure)?.disabled).toBe(true);
  expect(button("Cancel", disclosure)).toBeUndefined();
  expect(button("Clear", disclosure)).toBeUndefined();

  // Whitespace-only draft does not enable Save when already empty
  await enterTextarea(textarea, "   ");
  expect(button("Save", disclosure)?.disabled).toBe(true);
  expect(button("Cancel", disclosure)).toBeDefined();
  await click("Cancel", disclosure);
  expect(textarea.value).toBe("");

  // Edit and fail save -> keeps draft and shows alert
  failNextPatch = true;
  await enterTextarea(textarea, "Use concise replies.");
  expect(button("Save", disclosure)?.disabled).toBe(false);
  await click("Save", disclosure);
  expect(textarea.value).toBe("Use concise replies.");
  expect(disclosure.querySelector('[role="alert"]')?.textContent).toContain("System prompt is too long.");

  // Background refresh while dirty must not overwrite user draft
  connections = connections.map((item) => item.id === "host" ? { ...item, systemPrompt: "Remote value" } : item);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(textarea.value).toBe("Use concise replies.");

  // Save succeeds
  failNextPatch = false;
  await click("Save", disclosure);
  expect(disclosure.querySelector('[role="alert"]')).toBeNull();
  expect(disclosure.querySelector("summary")?.textContent).toContain("Configured (20 chars)");
  expect(button("Save", disclosure)?.disabled).toBe(true);
  expect(button("Cancel", disclosure)).toBeUndefined();
  expect(button("Clear", disclosure)).toBeDefined();

  // Chinese pluralization/status
  await choose("zh-CN");
  expect(disclosure.querySelector("summary")?.textContent).toContain("已配置（20 字）");
  await choose("en");

  // Clear succeeds
  await click("Clear", disclosure);
  expect(textarea.value).toBe("");
  expect(disclosure.querySelector("summary")?.textContent).toContain("Not set");
  expect(button("Clear", disclosure)).toBeUndefined();
  expect(fetch.mock.calls.filter(([url, init]) => url === "/api/connections/host" && init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body))))
    .toEqual([
      { systemPrompt: "Use concise replies." },
      { systemPrompt: "Use concise replies." },
      { systemPrompt: "" },
    ]);
});
