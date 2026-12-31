// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionDto } from "../shared/dto/connection.js";
import { App } from "../client/src/app.js";

let root: Root | undefined;
const timestamp = new Date(Date.now() - 60_000).toISOString();

function hostDto(id: string, name: string): ConnectionDto {
  return {
    id,
    name,
    url: `ws://127.0.0.1/${id}`,
    transport: "direct",
    place: `Local ${id}`,
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: false,
    injectFolioMcp: true,
    systemPrompt: "",
    connection: "idle",
    subscription: "none",
    freshness: "stale",
    observedAt: timestamp,
    retrying: false,
    nextRetryAt: null,
    retryAttempt: 0,
    lastError: null,
    compatWarning: null,
    agents: [],
    modelCatalog: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountApp(options: {
  path?: string;
  language?: "en" | "zh-CN";
  connections: ConnectionDto[];
  onGetConnections?: (url: string, callIndex: number) => Promise<Response> | Response;
  onOrder?: (ids: string[], callIndex: number) => Promise<Response> | Response;
}) {
  let current = options.connections.slice();
  let getCalls = 0;
  let orderCalls = 0;
  window.history.replaceState(null, "", options.path ?? "/hosts");
  localStorage.setItem("folio.interface-language", options.language ?? "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") return Response.json({ demo: false, capabilities: { fineGrainedTokens: 1 } });
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url.startsWith("/api/connections") && url !== "/api/connections/order" && (!init?.method || init.method === "GET")) {
      const idx = ++getCalls;
      if (options.onGetConnections) return options.onGetConnections(url, idx);
      return Response.json({ connections: current });
    }
    if (url === "/api/connections/order" && init?.method === "PUT") {
      const idx = ++orderCalls;
      const body = JSON.parse(String(init.body ?? "{}")) as { connectionIds: string[] };
      if (options.onOrder) return options.onOrder(body.connectionIds, idx);
      const byId = new Map(current.map((item) => [item.id, item]));
      current = body.connectionIds.map((id) => byId.get(id)!).filter(Boolean);
      return Response.json({ connections: current });
    }
    if (url === "/api/settings/dispatch") {
      return Response.json({
        config: { enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0, updatedAt: null },
        builtinPrompt: "builtin",
      });
    }
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return { fetchMock, setConnections: (next: ConnectionDto[]) => { current = next; } };
}

const listIds = () => [...document.querySelectorAll<HTMLElement>(".host-list-item")].map((el) => el.getAttribute("data-reorder-id"));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("hides reorder hint, drag handle, and move buttons for 0 or 1 hosts", async () => {
  await mountApp({ connections: [hostDto("con_1", "Solo")] });
  expect(document.querySelector(".host-order-hint")).toBeNull();
  expect(document.querySelector(".reorder-handle")).toBeNull();
  expect(document.querySelector(".host-order-btn")).toBeNull();
  expect(document.querySelectorAll(".row-link")).toHaveLength(1);
});

it("uses Button primitive for drag handle, preserves focus across consecutive keyboard moves and boundary disables", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const c = hostDto("con_c", "Gamma");
  await mountApp({ connections: [a, b, c] });

  // Never nest <button> inside <button>, and drag handle uses Button (.ui-button).
  expect(document.querySelector("button button")).toBeNull();
  expect(document.querySelector(".reorder-handle")?.classList.contains("ui-button")).toBe(true);
  expect(document.querySelector(".host-order-hint")?.textContent).toContain("Auto-detect");

  const gammaUp = () => document.querySelector<HTMLButtonElement>('button[aria-label="Move Gamma up"]')!;
  const gammaDown = () => document.querySelector<HTMLButtonElement>('button[aria-label="Move Gamma down"]')!;
  gammaUp().focus();
  expect(document.activeElement).toBe(gammaUp());

  // Move Gamma from index 2 -> 1: focus stays on Move Gamma up.
  await act(async () => gammaUp().click());
  expect(listIds()).toEqual(["con_a", "con_c", "con_b"]);
  expect(document.activeElement).toBe(gammaUp());
  expect(gammaUp().disabled).toBe(false);

  // Move Gamma from index 1 -> 0: Move Gamma up disables at boundary, focus moves to Move Gamma down.
  await act(async () => gammaUp().click());
  expect(listIds()).toEqual(["con_c", "con_a", "con_b"]);
  expect(gammaUp().disabled).toBe(true);
  expect(document.activeElement).toBe(gammaDown());
});

it("commits confirmed order immediately without jump-back while post-PUT GET is delayed, and ignores stale GET", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const c = hostDto("con_c", "Gamma");
  const delayedGet = deferred<Response>();
  const orderCalls: string[][] = [];

  await mountApp({
    connections: [a, b, c],
    onGetConnections: (_url, idx) => {
      if (idx === 1) return Response.json({ connections: [a, b, c] });
      if (idx === 2) return delayedGet.promise;
      return Response.json({ connections: [b, c, a] });
    },
    onOrder: (ids) => {
      orderCalls.push(ids);
      const map = new Map([[a.id, a], [b.id, b], [c.id, c]]);
      return Response.json({ connections: ids.map((id) => map.get(id)!) });
    },
  });

  // First reorder: move Beta up -> [B, A, C]; post-PUT GET is still delayed!
  const betaUp = document.querySelector<HTMLButtonElement>('button[aria-label="Move Beta up"]')!;
  await act(async () => betaUp.click());
  expect(orderCalls).toEqual([["con_b", "con_a", "con_c"]]);
  expect(listIds()).toEqual(["con_b", "con_a", "con_c"]);
  expect(document.querySelector(".host-name")?.textContent).toBe("Alpha");
  expect(document.querySelector(".feedback")?.textContent).toContain("Host order saved");

  // Second reorder immediately from confirmed [B, A, C]: move Gamma up -> [B, C, A].
  const gammaUp = document.querySelector<HTMLButtonElement>('button[aria-label="Move Gamma up"]')!;
  expect(gammaUp.disabled).toBe(false);
  await act(async () => gammaUp.click());
  expect(orderCalls).toEqual([
    ["con_b", "con_a", "con_c"],
    ["con_b", "con_c", "con_a"],
  ]);
  expect(listIds()).toEqual(["con_b", "con_c", "con_a"]);

  // Releasing the stale delayed GET must NOT revert the list.
  await act(async () => delayedGet.resolve(Response.json({ connections: [a, b, c] })));
  expect(listIds()).toEqual(["con_b", "con_c", "con_a"]);
});

it("updates Settings host dropdown even when user navigates away before PUT /api/connections/order resolves", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const pendingPut = deferred<Response>();
  const staleSettingsGet = deferred<Response>();
  let serverOrder = [a, b];
  let settingsGetCount = 0;

  await mountApp({
    connections: [a, b],
    onGetConnections: (url) => {
      if (url.includes("includeAgents=false")) {
        settingsGetCount += 1;
        if (settingsGetCount === 1) return staleSettingsGet.promise;
      }
      return Response.json({ connections: serverOrder });
    },
    onOrder: () => pendingPut.promise,
  });

  // Start reorder on /hosts while PUT hangs.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Move Beta up"]')!.click();
  });

  // Navigate to Settings while PUT is still pending; its GET is in flight.
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.manage-item[aria-label="Settings"]')!.click();
  });
  const selectOptions = () => [...document.querySelectorAll<HTMLOptionElement>('select[name="dispatchConnectionId"] option')].map((o) => o.value);
  expect(selectOptions()).toEqual(["", "con_a", "con_b"]);

  // Server commits [B, A] and responds to PUT.
  serverOrder = [b, a];
  await act(async () => pendingPut.resolve(Response.json({ connections: [b, a] })));
  expect(selectOptions()).toEqual(["", "con_b", "con_a"]);

  // Even when the pre-PUT Settings GET finishes later with stale [A, B], the dropdown stays [B, A].
  await act(async () => staleSettingsGet.resolve(Response.json({ connections: [a, b] })));
  expect(selectOptions()).toEqual(["", "con_b", "con_a"]);
});

it("keeps newer host membership when a late PUT response arrives after a fresher GET added a host", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const g = hostDto("con_g", "Gamma");
  const pendingPut = deferred<Response>();
  const reconcilingGet = deferred<Response>();
  let settingsGets = 0;

  await mountApp({
    connections: [a, b],
    onGetConnections: (url) => {
      if (url.includes("includeAgents=false")) {
        settingsGets += 1;
        if (settingsGets === 1) return Response.json({ connections: [b, a, g] });
        return reconcilingGet.promise;
      }
      return Response.json({ connections: [a, b] });
    },
    onOrder: () => pendingPut.promise,
  });

  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Move Beta up"]')!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.manage-item[aria-label="Settings"]')!.click();
  });
  const selectOptions = () => [...document.querySelectorAll<HTMLOptionElement>('select[name="dispatchConnectionId"] option')].map((o) => o.value);
  expect(selectOptions()).toEqual(["", "con_b", "con_a", "con_g"]);

  // Late PUT response only contains [Beta, Alpha]; reconciling GET is still pending.
  await act(async () => pendingPut.resolve(Response.json({ connections: [b, a] })));
  expect(selectOptions()).toEqual(["", "con_b", "con_a", "con_g"]);

  // Even if reconciling GET fails, Gamma remains present.
  await act(async () => reconcilingGet.resolve(Response.json({ error: { message: "boom" } }, { status: 500 })));
  expect(selectOptions()).toEqual(["", "con_b", "con_a", "con_g"]);
});

it("shows 409 conflict alert after leaving /hosts and returning before PUT rejects", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const d = hostDto("con_d", "Delta");
  const pendingPut = deferred<Response>();
  let serverOrder = [a, b];

  await mountApp({
    language: "zh-CN",
    connections: [a, b],
    onGetConnections: () => Response.json({ connections: serverOrder }),
    onOrder: () => pendingPut.promise,
  });

  // Start reorder on /hosts while PUT hangs.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="上移「Beta」"]')!.click();
  });
  // Navigate away to Settings, then back to /hosts (remounting a fresh Agents instance).
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.manage-item[aria-label="设置"]')!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.manage-item[aria-label="宿主机"]')!.click();
  });

  // Another session added Delta; delayed PUT now fails with 409.
  serverOrder = [a, b, d];
  await act(async () => pendingPut.resolve(Response.json(
    { error: { code: "conflict", message: "宿主机列表已发生变化，请刷新后重试。" } },
    { status: 409 },
  )));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("宿主机列表已发生变化");
  expect(listIds()).toEqual(["con_a", "con_b", "con_d"]);
});

it("never resurrects deleted hosts when a late PUT arrives after a newer empty or reduced GET and reconcile fails", async () => {
  for (const nextServerHosts of [[], [hostDto("con_b", "Beta")]] as ConnectionDto[][]) {
    const a = hostDto("con_a", "Alpha");
    const b = hostDto("con_b", "Beta");
    const pendingPut = deferred<Response>();
    let settingsGets = 0;

    await mountApp({
      connections: [a, b],
      onGetConnections: (url) => {
        if (url.includes("includeAgents=false")) {
          settingsGets += 1;
          if (settingsGets === 1) return Response.json({ connections: nextServerHosts });
          return Response.json({ error: { message: "unavailable" } }, { status: 503 });
        }
        return Response.json({ connections: [a, b] });
      },
      onOrder: () => pendingPut.promise,
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Move Beta up"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('.manage-item[aria-label="Settings"]')!.click();
    });
    const selectOptions = () => [...document.querySelectorAll<HTMLOptionElement>('select[name="dispatchConnectionId"] option')].map((o) => o.value);
    const expected = ["", ...nextServerHosts.map((item) => item.id)];
    expect(selectOptions()).toEqual(expected);

    await act(async () => pendingPut.resolve(Response.json({ connections: [b, a] })));
    expect(selectOptions()).toEqual(expected);

    await act(async () => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
  }
});

it("locks the initially displayed host ID so remote reordering does not switch detail or drop unsaved edits", async () => {
  vi.useFakeTimers();
  try {
    const a = hostDto("con_a", "Alpha");
    const b = hostDto("con_b", "Beta");
    let serverOrder = [a, b];

    await mountApp({
      connections: serverOrder,
      onGetConnections: () => Response.json({ connections: serverOrder }),
    });

    // Default detail shows Alpha; expand system prompt and enter unsaved draft.
    expect(document.querySelector(".host-name")?.textContent).toBe("Alpha");
    const summary = [...document.querySelectorAll<HTMLElement>("summary, button")].find((el) => el.textContent?.includes("System prompt"))!;
    await act(async () => summary.click());
    const textarea = document.querySelector<HTMLTextAreaElement>(".host-system-prompt textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Unsaved host prompt");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.value).toBe("Unsaved host prompt");

    // Remote session reorders hosts to [Beta, Alpha] and the 10s poll refreshes /hosts.
    serverOrder = [b, a];
    await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });

    expect(listIds()).toEqual(["con_b", "con_a"]);
    expect(document.querySelector(".host-name")?.textContent).toBe("Alpha");
    expect(document.querySelector<HTMLTextAreaElement>(".host-system-prompt textarea")?.value).toBe("Unsaved host prompt");
  } finally {
    vi.useRealTimers();
  }
});

it("allows cancelling or dismissing the Add host dialog while a reorder PUT is in flight without allowing submit", async () => {
  const a = hostDto("con_a", "Alpha");
  const b = hostDto("con_b", "Beta");
  const pendingPut = deferred<Response>();

  await mountApp({
    connections: [a, b],
    onOrder: () => pendingPut.promise,
  });

  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Move Beta up"]')!.click();
  });

  const addButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent?.includes("Add host"))!;
  await act(async () => addButton.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog).not.toBeNull();
  const submitBtn = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const cancelBtn = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((el) => el.textContent?.trim() === "Cancel")!;
  expect(submitBtn.disabled).toBe(true);
  expect(cancelBtn.disabled).toBe(false);

  // Cancel closes the dialog even though PUT is still pending.
  await act(async () => cancelBtn.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  // Reopen and verify Escape also closes it cleanly.
  await act(async () => addButton.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await act(async () => pendingPut.resolve(Response.json({ connections: [b, a] })));
});

it("disables controls while PUT is in flight and rolls back optimistic order with alert on 409 conflict", async () => {
  const win = hostDto("con_win", "Windows");
  const mac = hostDto("con_mac", "Mac");
  const pendingPut = deferred<Response>();
  const { fetchMock } = await mountApp({
    language: "zh-CN",
    connections: [win, mac],
    onOrder: () => pendingPut.promise,
  });

  const beforeGets = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/connections") && url !== "/api/connections/order").length;
  const macUp = document.querySelector<HTMLButtonElement>('button[aria-label="上移「Mac」"]')!;
  await act(async () => macUp.click());
  expect(listIds()).toEqual(["con_mac", "con_win"]);
  expect(document.querySelector<HTMLButtonElement>(".reorder-handle")!.disabled).toBe(true);
  expect(document.querySelector<HTMLButtonElement>(".host-order-btn")!.disabled).toBe(true);

  await act(async () => pendingPut.resolve(Response.json(
    { error: { code: "conflict", message: "宿主机列表已发生变化，请刷新后重试。" } },
    { status: 409 },
  )));
  expect(listIds()).toEqual(["con_win", "con_mac"]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("宿主机列表已发生变化");
  const afterGets = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/connections") && url !== "/api/connections/order").length;
  expect(afterGets).toBeGreaterThan(beforeGets);
});

it("shows updated dispatch default host hint linked to host ordering in both languages", async () => {
  await mountApp({ path: "/settings", language: "zh-CN", connections: [hostDto("con_1", "Mac")] });
  expect(document.body.textContent).toContain("优先匹配触发来源宿主机，否则按宿主机页排序优先选择在线宿主机");

  await act(async () => {
    document.querySelector<HTMLButtonElement>(".hz-manage")!.click();
  });
  await act(async () => {
    const langSelect = document.querySelector<HTMLSelectElement>(".manage-utilities .language-select")!;
    langSelect.value = "en";
    langSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("prefers the triggering source host; otherwise prefers available online hosts in the Hosts page order");
});
