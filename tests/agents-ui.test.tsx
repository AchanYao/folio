// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentIdentityDto, ConnectionDto, TokenDto } from "../shared/types.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";
import { sampleAgent } from "./helpers.js";

let root: Root | undefined;
const oldName = "本机 mcp-cli";
const primary = "bg-[hsl(var(--primary))]";
const timestamp = new Date(Date.now() - 3 * 60_000).toISOString();
const identity = { id: "old", agentKey: "old-key", displayName: oldName, createdAt: timestamp } satisfies AgentIdentityDto;

async function mount({ connections = [], identities = [], tokens = [] }: {
  connections?: ConnectionDto[]; identities?: AgentIdentityDto[]; tokens?: TokenDto[];
} = {}) {
  window.history.replaceState(null, "", "/hosts");
  localStorage.setItem("folio.interface-language", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections });
    if (url === "/api/identities") {
      if (init?.method === "POST") {
        identities.push({ ...identity, displayName: JSON.parse(String(init.body)).displayName });
        return Response.json({ identity: identities.at(-1) }, { status: 201 });
      }
      return Response.json({ identities });
    }
    if (url === "/api/tokens") return init?.method === "POST"
      ? Response.json({ secret: "fixture-one-time-secret" }, { status: 201 }) : Response.json({ tokens });
    if (url === "/api/tokens/old") return Response.json({ ok: true });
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
const button = (label: string, within: ParentNode = page()) => [...within.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
async function click(label: string, within: ParentNode = page()) {
  const item = button(label, within);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}
async function select(item: HTMLSelectElement, value: string) {
  await act(async () => { item.value = value; item.dispatchEvent(new Event("change", { bubbles: true })); });
}
const choose = (language: string, within: ParentNode = document) => select(within.querySelector<HTMLSelectElement>(".language-select")!, language);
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
  await choose("zh-CN", dialog());
  expect(name.value).toBe("Paseo 宿主机");
  await enter(name, "开发主机");
  await choose("en", dialog());
  expect(name.value).toBe("开发主机");
  await click("Cancel", dialog());
  expect(dialog()).toBeNull();
  await click("Tokens (0)");
  expect(button("+ Add host")).toBeUndefined();
  expect(button("New token")?.classList.contains(primary)).toBe(true);
  expect(page().textContent).toContain("No tokens yet.");
  await click("New token");
  expect(page().textContent).toContain("Create an identity first.");
  expect(button("Issue token")).toBeUndefined();
  await click("Cancel");
  await act(async () => page().querySelector("summary")!.click());
  await click("New identity");
  const form = page().querySelector("form")!;
  actions(form, "Create identity");
  await enter(form.querySelector("input")!, "Build team");
  await submit(form);
  await click("New token");
  expect(page().querySelector("form input")?.getAttribute("value")).toBe("Work token");
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url)).toEqual(["/api/identities"]);
});

it("explains scope once, preserves user names and drafts, and issues a token with explicit approval only", async () => {
  const fetch = await mount({ identities: [identity], tokens: [{ ...identity, name: oldName, tokenPrefix: "desk_fixture", scope: "task_worker", canApproveHumanStages: false, revokedAt: null }] });
  await click("Tokens (1)");
  expect(page().textContent).toContain(oldName);
  expect(page().textContent).toMatch(/task_worker.*assigned tasks.*admin.*manage Folio/i);
  expect(page().textContent).toContain("Approving human-only stages is off by default.");
  expect(page().textContent).not.toMatch(/REST|HTTP MCP/);
  expect(button("Revoke")?.closest(".token-row")).not.toBeNull();
  expect(page().textContent).toContain("3 min ago");
  await click("New token");
  const form = page().querySelector("form")!;
  actions(form, "Issue token");
  const [holder, scope] = form.querySelectorAll("select");
  expect(holder.labels[0]?.textContent?.trim()).toBe("Token identity");
  expect(scope.labels[0]?.textContent?.trim()).toBe("Scope");
  expect(holder.selectedOptions[0].textContent).toBe(oldName);
  expect([...scope.options].map((item) => item.textContent)).toEqual(["task_worker", "admin"]);
  expect(button("New token")).toBeUndefined();
  const name = form.querySelector("input")!;
  await choose("zh-CN");
  expect(name.value).toBe("工作令牌");
  expect(page().textContent).toContain("3 分钟前");
  await enter(name, "我的 MCP 客户端");
  await choose("en");
  expect(name.value).toBe("我的 MCP 客户端");
  await select(scope, "admin");
  const approval = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(approval.checked).toBe(false);
  await submit(form);
  const write = fetch.mock.calls.find(([url, init]) => url === "/api/tokens" && init?.method === "POST")!;
  expect(JSON.parse(String(write[1]?.body))).toEqual({ agentKey: "old-key", name: "我的 MCP 客户端", scope: "admin", canApproveHumanStages: false });
  expect(dialog().textContent).toContain("fixture-one-time-secret");
  expect(dialog().textContent).toContain("This token is shown only once");
  await choose("zh-CN", dialog());
  expect(dialog().textContent).toContain("令牌只显示这一次");
  await click("关闭", dialog());
  expect(document.body.textContent).not.toContain("fixture-one-time-secret");
  expect(Object.values({ ...localStorage })).not.toContain("fixture-one-time-secret");
});

it("re-renders stored host statuses and errors without a language-triggered API write", async () => {
  const relay: ConnectionDto = {
    id: "relay", name: "我的宿主机", url: "wss://relay.example", transport: "relay",
    place: "中继 relay.example:443", placeText: { "zh-CN": "中继 relay.example:443", en: "Relay relay.example:443" },
    hasPassword: false, hasRelayKey: true, watchEnabled: true, injectFolioMcp: true,
    connection: "error", subscription: "none", freshness: "stale", observedAt: timestamp,
    retrying: false, nextRetryAt: null, retryAttempt: 0, lastError: null, compatWarning: null,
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
