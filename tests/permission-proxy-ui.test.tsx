// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionDto } from "@shared/dto/connection";
import type { HumanPermissionContextDto, HumanPermissionRequestDto } from "@shared/permission-proxy";
import { LanguageProvider } from "../client/src/lib/language";
import { HoldConfirmButton } from "../client/src/features/permissions/hold-confirm-button";
import { PermissionRequestCard } from "../client/src/features/permissions/permission-request-card";
import { PermissionProxyToggle } from "../client/src/features/hosts/permission-proxy-toggle";
import { api } from "../client/src/lib/api";

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  host.remove();
  vi.restoreAllMocks();
});

function sampleRequest(overrides: Partial<HumanPermissionRequestDto> = {}): HumanPermissionRequestDto {
  return {
    id: "req_1",
    name: "Bash",
    kind: "tool",
    provider: "claude",
    title: "Run shell command",
    description: null,
    detail: { type: "shell", command: "npm run check:arch", cwd: "/repo" },
    truncated: false,
    patternRedacted: false,
    fingerprint: "a".repeat(64),
    risk: "high",
    holdMs: 500,
    canAllow: true,
    canDeny: true,
    allowBlockReason: null,
    denyBlockReason: null,
    ...overrides,
  };
}

function sampleContext(overrides: Partial<HumanPermissionContextDto> = {}): HumanPermissionContextDto {
  return {
    target: {
      bindingKind: "stage_run",
      bindingId: "run_1",
      connectionId: "con_1",
      endpointGeneration: 0,
      agentId: "agt_1",
    },
    hostName: "Mac 本机",
    paseoUrl: "https://app.paseo.sh/server/srv_1/agent/agt_1",
    canRespond: true,
    blockReason: null,
    requests: [sampleRequest()],
    ...overrides,
  };
}

function sampleConnection(overrides: Partial<ConnectionDto> = {}): ConnectionDto {
  return {
    id: "con_1",
    name: "Mac 本机",
    url: "ws://127.0.0.1:6767",
    transport: "direct",
    driverType: "paseo",
    place: "ws://127.0.0.1:6767",
    hasPassword: false,
    hasRelayKey: false,
    watchEnabled: true,
    injectFolioMcp: true,
    allowHumanPermissionProxy: false,
    systemPrompt: "",
    connection: "connected",
    subscription: "healthy",
    freshness: "live",
    observedAt: "2026-12-31T00:00:00.000Z",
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

describe("B1-T3 permission proxy UI", () => {
  it("HoldConfirmButton ignores short clicks and keyboard repeats, and confirms after 500ms hold", async () => {
    let now = 1000;
    const rafQueue: Array<(time: number) => void> = [];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const onConfirm = vi.fn();
    await act(async () => {
      root!.render(createElement(LanguageProvider, null, createElement(HoldConfirmButton, { holdMs: 500, onConfirm })));
    });

    const btn = host.querySelector("button.perm-hold-btn") as HTMLButtonElement;
    expect(btn).toBeTruthy();

    // Short click never triggers
    await act(async () => { btn.click(); });
    expect(onConfirm).not.toHaveBeenCalled();

    // Pointer down + early release cancels
    await act(async () => {
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }));
    });
    now = 1250;
    await act(async () => { rafQueue.shift()?.(now); });
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => {
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1 }));
    });
    expect(onConfirm).not.toHaveBeenCalled();

    // Keyboard Space down + repeat ignored + completes at 500ms
    now = 2000;
    await act(async () => {
      btn.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: false }));
      btn.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: true }));
    });
    now = 2500;
    await act(async () => {
      while (rafQueue.length) rafQueue.shift()?.(now);
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("renders degraded states honestly with zero fake approval buttons", async () => {
    for (const blockReason of ["passphrase_required", "demo_mode", "host_disabled", "host_offline", "snapshot_stale"] as const) {
      await act(async () => {
        root!.render(createElement(
          LanguageProvider,
          null,
          createElement(PermissionRequestCard, {
            taskId: "tsk_1",
            context: sampleContext({ canRespond: false, blockReason }),
            variant: "deck",
            onOpenHosts: vi.fn(),
            onResolved: vi.fn(),
          }),
        ));
      });
      expect(host.querySelector(".perm-hold-btn")).toBeNull();
      expect(host.textContent).not.toContain("按住放行");
      expect(host.querySelector('a[href="https://app.paseo.sh/server/srv_1/agent/agt_1"]')).toBeTruthy();
      if (blockReason === "host_disabled") {
        expect(host.textContent).toContain("前往宿主机开启");
      }
    }
  });

  it("renders partial deny-only state for plan/truncated/redacted and allows instant deny via two-step challenge", async () => {
    const reqSpy = vi.spyOn(api, "request")
      .mockResolvedValueOnce({ confirmToken: "tok_abc", expiresAt: "2026-12-31T00:01:00.000Z", requestId: "req_1", choiceId: "deny", fingerprint: "a".repeat(64), risk: "high", holdMs: 500 })
      .mockResolvedValueOnce({ outcome: "sent_unconfirmed", requestId: "req_1", choiceId: "deny" });
    const onResolved = vi.fn();

    await act(async () => {
      root!.render(createElement(
        LanguageProvider,
        null,
        createElement(PermissionRequestCard, {
          taskId: "tsk_1",
          context: sampleContext({
            requests: [sampleRequest({ canAllow: false, allowBlockReason: "detail_truncated", truncated: true })],
          }),
          variant: "detail",
          onResolved,
        }),
      ));
    });

    expect(host.querySelector(".perm-hold-btn")).toBeNull();
    expect(host.textContent).toContain("高危参数已截断");
    const denyBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("拒绝"))!;
    expect(denyBtn).toBeTruthy();
    await act(async () => { denyBtn.click(); });
    expect(reqSpy).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("已发送，等待 Paseo 确认");
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it("PermissionProxyToggle respects G1 disabled gate and D1=o2 lightweight risk dialog without passphrase input", async () => {
    const onRefresh = vi.fn();
    // Passwordless -> checkbox disabled
    await act(async () => {
      root!.render(createElement(
        LanguageProvider,
        null,
        createElement(PermissionProxyToggle, {
          connection: sampleConnection(),
          authRequired: false,
          demo: false,
          busy: false,
          onRefresh,
        }),
      ));
    });
    const disabledBox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(disabledBox.disabled).toBe(true);
    expect(host.textContent).toContain("真实站点口令");

    // Real passphrase -> opens lightweight risk dialog (NO password input!) and saves on confirm
    const patchSpy = vi.spyOn(api, "request").mockResolvedValueOnce({
      connection: sampleConnection({ allowHumanPermissionProxy: true }),
    });
    await act(async () => {
      root!.render(createElement(
        LanguageProvider,
        null,
        createElement(PermissionProxyToggle, {
          connection: sampleConnection(),
          authRequired: true,
          demo: false,
          busy: false,
          onRefresh,
        }),
      ));
    });
    const box = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.disabled).toBe(false);
    await act(async () => { box.click(); });
    expect(document.querySelector('input[type="password"]')).toBeNull();
    const confirmBtn = [...document.querySelectorAll("button")].find((btn) => btn.textContent?.includes("确认开启"))!;
    expect(confirmBtn).toBeTruthy();
    await act(async () => { confirmBtn.click(); });
    expect(patchSpy).toHaveBeenCalledWith("/api/connections/con_1", expect.objectContaining({ method: "PATCH" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
