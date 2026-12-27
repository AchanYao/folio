// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TokenDto } from "../shared/dto/common.js";
import { TOKEN_PERMISSIONS, TOKEN_PRESETS, type TokenPermission } from "../shared/token-permissions.js";
import { customDateBounds, effectiveTokenPermissions, resolveCustomExpiryIso } from "../client/src/features/hosts/tokens-panel.js";
import { App } from "../client/src/app.js";
import { api } from "../client/src/lib/api.js";

let root: Root | undefined;
const now = Date.now();
const createdIso = new Date(now - 2 * 86_400_000).toISOString();

function makeToken(overrides: Partial<TokenDto> & { id: string; name: string }): TokenDto {
  const permissions = overrides.permissions ?? [...TOKEN_PRESETS.readonly];
  return {
    tokenPrefix: "desk_fixture",
    scope: permissions.length === TOKEN_PERMISSIONS.length ? "admin" : "scoped",
    canApproveHumanStages: permissions.includes("workflow:approve_human"),
    permissions,
    createdAt: createdIso,
    expiresAt: new Date(now + 20 * 86_400_000).toISOString(),
    revokedAt: null,
    status: "active",
    ...overrides,
  };
}

async function mount({
  tokens = [],
  language = "zh-CN",
  fineGrainedTokens = true,
  sessionWatches = true,
}: {
  tokens?: TokenDto[];
  language?: "zh-CN" | "en";
  fineGrainedTokens?: boolean;
  sessionWatches?: boolean;
} = {}) {
  window.history.replaceState(null, "", "/hosts");
  localStorage.setItem("folio.interface-language", language);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let currentTokens = [...tokens];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/meta") {
      return Response.json({
        demo: false,
        ...(fineGrainedTokens
          ? { capabilities: { fineGrainedTokens: 1, ...(sessionWatches ? { sessionWatches: 1 } : {}) } }
          : { capabilities: {} }),
      });
    }
    if (url === "/api/auth/me") return Response.json({ csrf: "csrf", humanName: "Owner" });
    if (url === "/api/inbox") return Response.json({ items: [] });
    if (url === "/api/connections") return Response.json({ connections: [] });
    if (url === "/api/tokens") {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as {
          name?: string;
          permissions?: TokenPermission[];
          expiresPreset?: string;
          expiresAt?: string;
        };
        const perms = body.permissions ?? [...TOKEN_PRESETS.readonly];
        const expiresAt = body.expiresAt ?? (body.expiresPreset === "never" ? null : new Date(now + 30 * 86_400_000).toISOString());
        const issued: TokenDto = makeToken({
          id: "tok_issued",
          name: body.name ?? "工作令牌",
          permissions: perms,
          expiresAt,
        });
        currentTokens = [issued, ...currentTokens];
        return Response.json({ secret: ["desk", "once", "secret", "value"].join("_"), token: issued }, { status: 201 });
      }
      return Response.json({ tokens: currentTokens });
    }
    if (url.startsWith("/api/tokens/") && init?.method === "DELETE") {
      const id = url.slice("/api/tokens/".length);
      currentTokens = currentTokens.filter((t) => t.id !== id);
      return Response.json({ ok: true });
    }
    return Response.json({ [url.slice(5)]: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<App />));
  return fetchMock;
}

const page = () => document.querySelector<HTMLElement>('.page-wrap:has([role="tablist"])')!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const findButton = (label: string, within: ParentNode = page()) =>
  [...within.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

async function clickButton(label: string, within: ParentNode = page()) {
  const btn = findButton(label, within);
  expect(btn, `button "${label}"`).toBeDefined();
  await act(async () => btn!.click());
}

async function setSelect(sel: HTMLSelectElement, value: string) {
  await act(async () => {
    sel.value = value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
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

describe("fine-grained tokens UI (/hosts Tokens tab, AC-6)", () => {
  it("opens with readonly + 30d defaults, enforces dependency locks, 0-selected guard, never/custom expiry, and secret echo", async () => {
    const fetchMock = await mount({ language: "zh-CN" });
    await clickButton("令牌 (0)");
    expect(page().querySelector(".token-create-form")).toBeNull();

    await clickButton("新建令牌");
    const form = page().querySelector<HTMLFormElement>(".token-create-form")!;
    expect(form).not.toBeNull();
    // B8: token name input explicitly declares type="text"
    expect(form.querySelector<HTMLInputElement>('input[type="text"]')).not.toBeNull();
    expect(form.textContent).toContain("已选 3 / 13 项权限");
    expect(form.querySelector(".token-risk-banner")?.getAttribute("data-tone")).toBe("neutral");
    expect(form.textContent).toContain("autoAdvance");

    // config:write automatically locks config:read with aria-disabled="true"
    const configWriteBox = form.querySelector<HTMLInputElement>('input[type="checkbox"][value="config:write"]')!;
    await act(async () => configWriteBox.click());
    const configReadBox = form.querySelector<HTMLInputElement>('input[type="checkbox"][value="config:read"]')!;
    expect(configReadBox.checked).toBe(true);
    expect(configReadBox.getAttribute("aria-disabled")).toBe("true");
    expect(configReadBox.closest(".token-perm-row")?.textContent).toContain("自动包含");

    // Switching to worker preset enables tasks:write -> locks tasks:read with aria-disabled="true" & 自动包含
    await clickButton("常规协作", form);
    expect(form.textContent).toContain("已选 5 / 13 项权限");
    expect(form.querySelector(".token-risk-banner")?.getAttribute("data-tone")).toBe("neutral");
    const tasksReadBox = form.querySelector<HTMLInputElement>('input[type="checkbox"][value="tasks:read"]')!;
    expect(tasksReadBox.checked).toBe(true);
    expect(tasksReadBox.getAttribute("aria-disabled")).toBe("true");
    expect(tasksReadBox.closest(".token-perm-row")?.textContent).toContain("自动包含");

    // Clicking locked tasks:read does NOT uncheck it
    await act(async () => tasksReadBox.click());
    expect(tasksReadBox.checked).toBe(true);

    // Selecting Paseo plugin -> warning banner (approval high-risk); Full admin -> danger banner (privilege high-risk)
    await clickButton("Paseo 插件", form);
    expect(form.textContent).toContain("已选 9 / 13 项权限");
    expect(form.querySelector(".token-risk-banner")?.getAttribute("data-tone")).toBe("danger");

    await clickButton("完全管理", form);
    expect(form.querySelector(".token-risk-banner")?.getAttribute("data-tone")).toBe("danger");

    await clickButton("Paseo 插件", form);

    const eventsIngestBox = form.querySelector<HTMLInputElement>('input[type="checkbox"][value="events:ingest"]')!;
    await act(async () => eventsIngestBox.click());
    expect(form.textContent).toContain("自定义");
    expect(form.textContent).toContain("已选 10 / 13 项权限");

    // Unchecking all permissions -> disabled submit + danger alert
    await clickButton("只读查询", form);
    for (const perm of ["tasks:read", "events:read", "config:read"]) {
      const box = form.querySelector<HTMLInputElement>(`input[type="checkbox"][value="${perm}"]`)!;
      await act(async () => box.click());
    }
    expect(form.textContent).toContain("已选 0 / 13 项权限");
    expect(findButton("签发令牌", form)?.disabled).toBe(true);
    expect(form.querySelector('[role="alert"]')?.textContent).toContain("至少勾选 1 项权限");

    // Switch back to Paseo plugin + Never expires -> warning copy
    await clickButton("Paseo 插件", form);
    const expirySelect = form.querySelector<HTMLSelectElement>("select")!;
    await setSelect(expirySelect, "never");
    expect(form.textContent).toContain("永不过期的令牌在泄露后不会自动失效");

    // Custom date out-of-range shows alert and disables submit
    await setSelect(expirySelect, "custom");
    const dateInput = form.querySelector<HTMLInputElement>('input[type="date"]')!;
    expect(dateInput).not.toBeNull();
    await setInput(dateInput, "2020-01-01");
    expect(form.querySelector('[role="alert"]')?.textContent).toContain("1 天至 365 天");
    expect(findButton("签发令牌", form)?.disabled).toBe(true);

    // Back to never and submit
    await setSelect(expirySelect, "never");
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const postCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/tokens" && init?.method === "POST")!;
    expect(JSON.parse(String(postCall[1]?.body))).toEqual({
      name: "工作令牌",
      permissions: [...TOKEN_PRESETS.paseo_plugin],
      expiresPreset: "never",
    });

    // Secret dialog echoes name, never-expires neutral badge + warning text, and granted permissions
    const modal = dialog()!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("永不过期");
    expect(modal.textContent).toContain("工作令牌");
    expect(modal.textContent).toContain("tasks:accept");
    await clickButton("关闭", modal);
    expect(dialog()).toBeNull();
    expect(Object.values({ ...localStorage }).join(" ")).not.toContain(["desk", "once", "secret", "value"].join("_"));
  });

  it("renders active-only tab count, mixed active+expired rows, 4 expiry states, Disclosure details, 40-char names, and unsupported server guard", async () => {
    const longName = "a".repeat(40);
    const tokens: TokenDto[] = [
      makeToken({
        id: "t_soon",
        name: longName,
        permissions: [...TOKEN_PRESETS.paseo_plugin],
        expiresAt: new Date(now + 3 * 86_400_000).toISOString(),
        status: "active",
      }),
      makeToken({
        id: "t_never",
        name: "Full Admin Token",
        permissions: [...TOKEN_PERMISSIONS],
        expiresAt: null,
        status: "active",
      }),
      makeToken({
        id: "t_expired",
        name: "Old Expired Token",
        permissions: [...TOKEN_PRESETS.readonly],
        expiresAt: new Date(now - 3 * 86_400_000).toISOString(),
        status: "expired",
      }),
    ];

    const fetchMock = await mount({ tokens, language: "zh-CN" });
    // Tab count counts ACTIVE tokens only (2, not 3)
    expect(findButton("令牌 (2)")).toBeDefined();
    await clickButton("令牌 (2)");

    // List header reflects 2 active · 1 expired
    expect(page().textContent).toContain("2 枚有效");
    expect(page().textContent).toContain("1 枚已过期");
    expect(page().textContent).toContain(longName);
    expect(page().textContent).toContain("天后到期");
    expect(page().textContent).toContain("永不过期");
    expect(page().textContent).toContain("已过期");

    // Active tokens show 吊销, expired token shows 移除
    const rows = [...page().querySelectorAll<HTMLElement>(".token-row")];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain("吊销");
    expect(rows[2]!.getAttribute("data-expired")).toBe("1");
    expect(rows[2]!.textContent).toContain("移除");

    // Expanding Disclosure reveals permission details and immutability footer
    const details = rows[0]!.querySelector<HTMLDetailsElement>("details")!;
    expect(details.open).toBe(false);
    await act(async () => details.querySelector("summary")!.click());
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("tasks:accept");
    expect(details.textContent).toContain("令牌权限签发后不可原地修改");

    // Clicking 移除 deletes expired token
    await clickButton("移除", rows[2]!);
    expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/tokens/t_expired" && init?.method === "DELETE")).toBe(true);

    // Unsupported server (fineGrainedTokens missing) blocks submission cleanly
    await act(async () => root?.unmount());
    root = undefined;
    document.body.replaceChildren();
    await mount({ language: "en", fineGrainedTokens: false });
    await clickButton("Tokens (0)");
    await clickButton("New token");
    const form = page().querySelector<HTMLFormElement>(".token-create-form")!;
    expect(page().querySelector('[role="alert"]')?.textContent).toContain("does not support fine-grained");
    expect(findButton("Issue token", form)?.disabled).toBe(true);
  });

  it("handles B7 DST-safe custom date bounds, I6 <24h expiry badge, I7 mixed-deploy legacy token display, and custom date submission", async () => {
    // B7: customDateBounds produces valid min/max even across DST 25-hour fall-back timestamps
    for (const ts of [
      Date.parse("2025-11-02T07:00:00.000Z"),
      Date.parse("2026-03-08T08:00:00.000Z"),
      Date.parse("2026-12-24T15:59:30.000Z"),
      Date.now(),
    ]) {
      const b = customDateBounds(ts);
      expect(resolveCustomExpiryIso(b.min, ts), `min at ${new Date(ts).toISOString()}`).not.toBeNull();
      expect(resolveCustomExpiryIso(b.max, ts), `max at ${new Date(ts).toISOString()}`).not.toBeNull();
      expect(resolveCustomExpiryIso(b.defaultDate, ts), `default at ${new Date(ts).toISOString()}`).not.toBeNull();
    }

    // I7: mixed-deploy legacy server token missing permissions array renders as full admin 12/12
    const legacyNoPerms = {
      id: "t_legacy_mixed",
      name: "Mixed Deploy Admin",
      tokenPrefix: "desk_mixed00",
      scope: "admin" as const,
      canApproveHumanStages: true,
      createdAt: createdIso,
      expiresAt: null,
      revokedAt: null,
      status: "active" as const,
    } as unknown as TokenDto;
    expect(effectiveTokenPermissions(legacyNoPerms)).toEqual([...TOKEN_PERMISSIONS]);

    // I6: <24h remaining renders "1 天内到期" / "Expires in <1d"; normal future date renders YYYY-MM-DD
    const tokens: TokenDto[] = [
      makeToken({
        id: "t_sub_day",
        name: "Expiring Under 24h",
        permissions: [...TOKEN_PRESETS.readonly],
        expiresAt: new Date(now + 6 * 3_600_000).toISOString(),
        status: "active",
      }),
      makeToken({
        id: "t_normal",
        name: "Normal Expiry",
        permissions: [...TOKEN_PRESETS.worker],
        expiresAt: new Date(now + 40 * 86_400_000).toISOString(),
        status: "active",
      }),
      legacyNoPerms,
    ];
    const fetchMock = await mount({ tokens, language: "zh-CN" });
    await clickButton("令牌 (3)");
    expect(page().textContent).toContain("1 天内到期");
    expect(page().textContent).toContain("完全管理 · 13/13");

    // Submit custom date end-to-end
    await clickButton("新建令牌");
    const form = page().querySelector<HTMLFormElement>(".token-create-form")!;
    const expirySelect = form.querySelector<HTMLSelectElement>("select")!;
    await setSelect(expirySelect, "custom");
    const dateInput = form.querySelector<HTMLInputElement>('input[type="date"]')!;
    expect(dateInput.min).toBeTruthy();
    expect(dateInput.max).toBeTruthy();
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const postCall = fetchMock.mock.calls.find(([url, init]) => url === "/api/tokens" && init?.method === "POST")!;
    const sent = JSON.parse(String(postCall[1]?.body)) as { expiresAt?: string; expiresPreset?: string };
    expect(sent.expiresAt).toMatch(/Z$/);
    expect(sent.expiresPreset).toBeUndefined();
  });
});
