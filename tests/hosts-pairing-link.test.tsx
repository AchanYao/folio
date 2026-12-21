// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";

let root: Root | undefined;

function relayHost(overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id: "con_relay_1",
    name: "Mac Relay",
    url: "wss://relay.paseo.sh:443/ws?serverId=srv_1&role=client&v=1",
    transport: "relay",
    place: "中继 relay.paseo.sh:443 · srv_1",
    hasPassword: false,
    hasRelayKey: true,
    watchEnabled: false,
    injectFolioMcp: true, systemPrompt: "",
    connection: "idle",
    subscription: "none",
    freshness: "none",
    observedAt: null,
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    modelCatalog: null,
    ...overrides,
  };
}

function directHost(overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return relayHost({
    id: "con_direct_1",
    name: "Local Direct",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    place: "ws://127.0.0.1:6767/ws",
    hasRelayKey: false,
    ...overrides,
  });
}

async function mount({
  connections,
  language = "en",
  onPairingLink,
}: {
  connections: ConnectionDto[];
  language?: "en" | "zh-CN";
  onPairingLink?: (id: string) => Promise<Response>;
}) {
  window.history.replaceState(null, "", "/hosts");
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections });
    if (url === "/api/tokens") return Response.json({ tokens: [] });
    const match = url.match(/^\/api\/connections\/([^/]+)\/pairing-link$/);
    if (match && init?.method === "POST" && onPairingLink) {
      return onPairingLink(match[1]!);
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
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const feedback = () => document.querySelector<HTMLElement>(".feedback");
const button = (label: string, within: ParentNode = page()) =>
  [...within.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

async function click(label: string, within: ParentNode = page()) {
  const item = button(label, within);
  expect(item, label).toBeDefined();
  await act(async () => item!.click());
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  api.csrf = null;
  vi.unstubAllGlobals();
});

it("shows the copy pairing link button only for relay hosts with a saved relay key", async () => {
  await mount({
    connections: [
      relayHost({ id: "con_relay_ok", name: "Relay OK", hasRelayKey: true }),
      relayHost({ id: "con_relay_nokey", name: "Relay NoKey", hasRelayKey: false }),
      directHost({ id: "con_direct", name: "Direct" }),
    ],
  });
  expect(button("Copy pairing link")).toBeDefined();
  await act(async () => {
    [...page().querySelectorAll<HTMLButtonElement>(".row-link")].find((el) => el.textContent?.includes("Relay NoKey"))!.click();
  });
  expect(button("Copy pairing link")).toBeUndefined();
  await act(async () => {
    [...page().querySelectorAll<HTMLButtonElement>(".row-link")].find((el) => el.textContent?.includes("Direct"))!.click();
  });
  expect(button("Copy pairing link")).toBeUndefined();
});

it("writes to clipboard with risk notice and password-excluded hint without rendering plaintext or storing it", async () => {
  const pairingLink = "https://app.paseo.sh/#offer=fixture_link_secret";
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  await mount({
    language: "zh-CN",
    connections: [relayHost({ id: "con_pw", name: "Relay PW", hasPassword: true })],
    onPairingLink: async () => Response.json({ pairingLink, hasPassword: true }),
  });

  await click("复制配对链接");
  expect(writeText).toHaveBeenCalledWith(pairingLink);
  expect(dialog()).toBeNull();
  expect(page().textContent).not.toContain(pairingLink);
  expect(feedback()?.textContent).toContain("不含守护进程密码");
  expect(feedback()?.textContent).toContain("访问凭证");
  expect(localStorage.length).toBe(1); // only folio.interface-language
  expect(sessionStorage.length).toBe(0);
  expect(window.location.hash).toBe("");
});

it("opens a temporary fallback dialog when clipboard write is rejected and clears it on close, host switch, or tab switch", async () => {
  const pairingLink = "https://app.paseo.sh/#offer=fixture_fallback_link";
  const writeText = vi.fn<(_text: string) => Promise<void>>(async () => { throw new Error("NotAllowedError"); });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  await mount({
    language: "en",
    connections: [
      relayHost({ id: "con_1", name: "Relay One", hasPassword: true }),
      relayHost({ id: "con_2", name: "Relay Two", hasPassword: false }),
    ],
    onPairingLink: async () => Response.json({ pairingLink, hasPassword: true }),
  });

  // Open fallback dialog, verify manual copy button works, and close it
  await click("Copy pairing link");
  expect(dialog()).not.toBeNull();
  expect(dialog()!.textContent).toContain(pairingLink);
  expect(dialog()!.textContent).toContain("does not include the daemon password");
  expect(dialog()!.textContent).toContain("grants access to this host");
  writeText.mockResolvedValueOnce(undefined);
  await click("Copy", dialog()!);
  expect(writeText).toHaveBeenLastCalledWith(pairingLink);
  await click("Close", dialog()!);
  expect(dialog()).toBeNull();
  expect(document.body.textContent).not.toContain(pairingLink);

  // Reopen and switch host -> dialog closes and plaintext is gone
  await click("Copy pairing link");
  expect(dialog()).not.toBeNull();
  await act(async () => {
    [...page().querySelectorAll<HTMLButtonElement>(".row-link")].find((el) => el.textContent?.includes("Relay Two"))!.click();
  });
  expect(dialog()).toBeNull();
  expect(document.body.textContent).not.toContain(pairingLink);

  // Reopen and switch tab -> dialog closes and plaintext is gone
  await click("Copy pairing link");
  expect(dialog()).not.toBeNull();
  await click("Tokens (0)");
  expect(dialog()).toBeNull();
  expect(document.body.textContent).not.toContain(pairingLink);
});

it("drops stale pairing-link responses after switching hosts", async () => {
  const staleLink = "https://app.paseo.sh/#offer=stale_host_one";
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  let resolveFirst!: (res: Response) => void;
  await mount({
    connections: [
      relayHost({ id: "con_1", name: "Relay One" }),
      relayHost({ id: "con_2", name: "Relay Two" }),
    ],
    onPairingLink: () => new Promise<Response>((resolve) => { resolveFirst = resolve; }),
  });

  await click("Copy pairing link");
  // Switch host before the first request resolves
  await act(async () => {
    [...page().querySelectorAll<HTMLButtonElement>(".row-link")].find((el) => el.textContent?.includes("Relay Two"))!.click();
  });
  await act(async () => {
    resolveFirst(Response.json({ pairingLink: staleLink, hasPassword: false }));
    await Promise.resolve();
  });

  expect(writeText).not.toHaveBeenCalled();
  expect(dialog()).toBeNull();
});
