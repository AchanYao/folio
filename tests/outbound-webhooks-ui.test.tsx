// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboundWebhookDeliveryDto, OutboundWebhookDto } from "../shared/dto/outbound-webhooks";
import type { ProjectDto } from "../shared/dto/task";
import { Feedback } from "../client/src/components/ui/feedback";
import { LanguageProvider, LanguageSelect, LANGUAGE_STORAGE_KEY } from "../client/src/lib/language";
import { eventsTabFromSearch, eventsTabPath } from "../client/src/lib/page-route";
import { Events } from "../client/src/views/events";

type MockFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const projects: ProjectDto[] = [
  {
    id: "prj_default",
    name: "Folio",
    summary: "",
    isDefault: true,
    defaultTemplateId: null,
    defaultConnectionId: null,
    defaultCwd: "",
    maxConcurrency: 0,
    worktreeBase: null,
    worktreeEnabled: true,
    defaultModelCandidates: [],
    defaultPromptTemplate: "",
    archivedAt: null,
    counts: { backlog: 0, in_progress: 0, awaiting_review: 0, blocked: 0, done: 0, closed: 0 },
    version: 0,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.setItem(LANGUAGE_STORAGE_KEY, "zh-CN");
  window.history.replaceState(null, "", "/events");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Events outbound webhooks UI", () => {
  it("switches to outbound tab, enforces no enable/disable toggle, supports create/edit/test/rotate/delete dialogs, and switches language", async () => {
    let webhooks: OutboundWebhookDto[] = [];
    let deliveries: OutboundWebhookDeliveryDto[] = [];
    let demoBlocked = false;
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const createdSecret = ["whs", "ui", "once", "secret", "123456"].join("_");
    const rotatedSecret = ["whs", "ui", "rotated", "secret", "999999"].join("_");

    const mockFetch: MockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ method, url, body });

      if (url === "/api/event-sources") return jsonResponse({ sources: [] });
      if (url.startsWith("/api/events?limit=")) return jsonResponse({ events: [] });
      if (url === "/api/templates") return jsonResponse({ templates: [] });
      if (url === "/api/outbound-webhooks" && method === "GET") {
        return jsonResponse({ webhooks, demoBlocked, allowedOriginsCount: 1 });
      }
      if (url === "/api/outbound-webhooks" && method === "POST") {
        const created: OutboundWebhookDto = {
          id: "whk_1",
          name: String(body?.name ?? "Relay"),
          urlOrigin: "https://relay.example.com",
          hasUrlPathOrQuery: true,
          eventTypes: (body?.eventTypes as OutboundWebhookDto["eventTypes"]) ?? ["inbox.entered"],
          projectId: (body?.projectId as string | null) ?? null,
          projectDeleted: false,
          hasSigningSecret: true,
          version: 0,
          droppedCount: 0,
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-21T08:00:00.000Z",
          lastDelivery: null,
        };
        webhooks = [created];
        return jsonResponse({ webhook: created, signingSecret: createdSecret }, 201);
      }
      if (url === "/api/outbound-webhooks/whk_1/deliveries?limit=20" && method === "GET") {
        return jsonResponse({ deliveries });
      }
      if (url === "/api/outbound-webhooks/whk_1/test" && method === "POST") {
        const delivery: OutboundWebhookDeliveryDto = {
          id: "whd_test_1",
          webhookId: "whk_1",
          eventSeq: null,
          eventId: null,
          eventType: "webhook.test",
          taskId: null,
          status: "delivered",
          attemptCount: 1,
          maxAttempts: 1,
          nextAttemptAt: null,
          lastAttemptAt: "2026-12-21T08:01:00.000Z",
          responseStatus: 200,
          durationMs: 142,
          errorSummary: null,
          createdAt: "2026-12-21T08:01:00.000Z",
          updatedAt: "2026-12-21T08:01:00.000Z",
        };
        deliveries = [delivery];
        webhooks = [{ ...webhooks[0]!, lastDelivery: delivery }];
        return jsonResponse({ delivery });
      }
      if (url === "/api/outbound-webhooks/whk_1" && method === "PATCH") {
        const next: OutboundWebhookDto = {
          ...webhooks[0]!,
          name: typeof body?.name === "string" ? body.name : webhooks[0]!.name,
          version: webhooks[0]!.version + 1,
        };
        webhooks = [next];
        return jsonResponse({
          webhook: next,
          ...(body?.rotateSecret ? { signingSecret: rotatedSecret } : {}),
        });
      }
      if (url === "/api/outbound-webhooks/whk_1" && method === "DELETE") {
        webhooks = [];
        deliveries = [];
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    };
    globalThis.fetch = vi.fn(mockFetch) as unknown as typeof fetch;

    await act(async () => {
      root!.render(
        <LanguageProvider>
          <LanguageSelect />
          <Events projects={projects} authRequired={false} onOpenTask={() => {}} />
          <Feedback />
        </LanguageProvider>,
      );
    });
    await flush();

    // Default tab is inbound; switch to outbound tab and verify URL query updates.
    const outboundTab = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === "出站通知");
    expect(outboundTab).toBeTruthy();
    await act(async () => { outboundTab!.click(); });
    await flush();
    expect(window.location.search).toBe("?tab=outbound");

    // No passphrase warning is visible when authRequired=false.
    expect(container!.textContent).toContain("当前站点未启用访问口令");
    expect(container!.textContent).toContain("还没有出站通知订阅");

    // Create a subscription via empty-state CTA.
    const newBtn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === "新建出站订阅")!;
    await act(async () => { newBtn.click(); });
    await flush();

    const inputs = container!.querySelectorAll("input");
    const nameInput = inputs[0] as HTMLInputElement;
    const urlInput = inputs[1] as HTMLInputElement;
    await act(async () => {
      setInput(nameInput, "飞书待办提醒中继");
      setInput(urlInput, "https://relay.example.com/hook/demo-token");
    });
    const form = container!.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    // One-time secret dialog displays once with masked URL preview and secret.
    expect(document.body.textContent).toContain("签名密钥仅显示这一次");
    expect(document.body.textContent).toContain("https://relay.example.com/••••");
    expect(document.body.textContent).toContain(createdSecret);
    const ackBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "我已保存，关闭")!;
    await act(async () => { ackBtn.click(); });
    await flush();

    // Read-only detail top bar has ONLY "测试发送" and "编辑" (2 B), and zero enable/disable controls!
    const detailActions = Array.from(container!.querySelectorAll(".outbound-detail-actions button")).map((b) => b.textContent);
    expect(detailActions).toEqual(["测试发送", "编辑"]);
    expect(container!.textContent).not.toContain("已停用");
    expect(container!.textContent).not.toContain("已启用");

    // Send test updates toast and deliveries list.
    const testBtn = container!.querySelector(".outbound-detail-actions button") as HTMLButtonElement;
    await act(async () => { testBtn.click(); });
    await flush();
    expect(container!.textContent).toContain("测试通知已送达（HTTP 200 · 142 ms）");
    expect(container!.textContent).toContain("webhook.test");

    // Enter edit mode: danger zone holds Rotate secret + Delete subscription, and URL placeholder keeps encrypted address.
    const editBtn = container!.querySelectorAll(".outbound-detail-actions button")[1] as HTMLButtonElement;
    await act(async () => { editBtn.click(); });
    await flush();
    expect(container!.textContent).toContain("密钥与危险操作");
    const editUrlInput = container!.querySelector('input[type="url"]') as HTMLInputElement;
    expect(editUrlInput.placeholder).toBe("留空保留当前受保护地址");

    // Rotate secret uses Dialog confirmation, then shows one-time new secret.
    const rotateBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>(".outbound-danger-actions button")).find((b) => b.textContent === "轮换密钥")!;
    await act(async () => { rotateBtn.click(); });
    await flush();
    expect(document.body.textContent).toContain("确认轮换");
    const confirmRotateBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "确认轮换")!;
    await act(async () => { confirmRotateBtn.click(); });
    await flush();
    expect(document.body.textContent).toContain(rotatedSecret);
    const closeAfterRotate = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "我已保存，关闭")!;
    await act(async () => { closeAfterRotate.click(); });
    await flush();

    // Delete uses Dialog confirmation.
    const deleteBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>(".outbound-danger-actions button")).find((b) => b.textContent === "删除订阅")!;
    await act(async () => { deleteBtn.click(); });
    await flush();
    const confirmDeleteBtn = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "确认删除")!;
    await act(async () => { confirmDeleteBtn.click(); });
    await flush();
    expect(container!.textContent).toContain("出站订阅已删除");
    expect(container!.textContent).toContain("还没有出站通知订阅");

    // Demo mode & projectDeleted states render in English when language switched.
    demoBlocked = true;
    webhooks = [{
      id: "whk_2",
      name: "Deleted Project Sub",
      urlOrigin: "https://relay.example.com",
      hasUrlPathOrQuery: true,
      eventTypes: ["inbox.entered"],
      projectId: "prj_gone",
      projectDeleted: true,
      hasSigningSecret: true,
      version: 2,
      droppedCount: 3,
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
      lastDelivery: null,
    }];
    const langSelect = container!.querySelector("select") as HTMLSelectElement;
    await act(async () => {
      langSelect.value = "en";
      langSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Switch back to inbound then outbound to reload demoBlocked=true + deleted project sub.
    const inboundTabEn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === "Inbound")!;
    await act(async () => { inboundTabEn.click(); });
    await flush();
    const outboundTabEn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === "Outbound")!;
    await act(async () => { outboundTabEn.click(); });
    await flush();

    expect(container!.textContent).toContain("Demo mode disables all live outbound requests");
    expect(container!.textContent).toContain("Project deleted");
    expect(container!.textContent).toContain("never widened to all projects");
    expect(container!.textContent).toContain("dropped 3 events");
    const demoTestBtn = container!.querySelector(".outbound-detail-actions button") as HTMLButtonElement;
    expect(demoTestBtn.disabled).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/outbound-webhooks" && "enabled" in (c.body ?? {}))).toBe(false);
  });

  it("B6: recovers cleanly from 409 conflict without looping, guards stale delivery fetches, avoids empty flash on load/error, and resets form/mobile state", async () => {
    window.history.replaceState(null, "", "/events?tab=outbound");
    let resolveInitialList!: (res: Response) => void;
    let initialAttempt = 0;
    let currentVersion = 1;
    let resolveSub1Deliveries!: (res: Response) => void;
    const sub1: OutboundWebhookDto = {
      id: "whk_a",
      name: "Alpha Relay",
      urlOrigin: "https://alpha.example.com",
      hasUrlPathOrQuery: true,
      eventTypes: ["inbox.entered", "task.closed"],
      projectId: null,
      projectDeleted: false,
      hasSigningSecret: true,
      version: 0,
      droppedCount: 0,
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
      lastDelivery: null,
    };
    const sub2: OutboundWebhookDto = {
      id: "whk_b",
      name: "Beta Relay",
      urlOrigin: "https://beta.example.com",
      hasUrlPathOrQuery: false,
      eventTypes: ["inbox.entered"],
      projectId: null,
      projectDeleted: false,
      hasSigningSecret: true,
      version: 0,
      droppedCount: 0,
      createdAt: "2026-12-21T08:01:00.000Z",
      updatedAt: "2026-12-21T08:01:00.000Z",
      lastDelivery: null,
    };
    const patchVersions: number[] = [];

    const mockFetch: MockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;

      if (url === "/api/event-sources") return jsonResponse({ sources: [] });
      if (url.startsWith("/api/events?limit=")) return jsonResponse({ events: [] });
      if (url === "/api/templates") return jsonResponse({ templates: [] });
      if (url === "/api/outbound-webhooks" && method === "GET") {
        initialAttempt += 1;
        if (initialAttempt === 1) {
          return await new Promise<Response>((resolve) => { resolveInitialList = resolve; });
        }
        return jsonResponse({
          webhooks: [{ ...sub1, version: currentVersion }, sub2],
          demoBlocked: false,
          allowedOriginsCount: 0,
        });
      }
      if (url === "/api/outbound-webhooks/whk_a/deliveries?limit=20") {
        return await new Promise<Response>((resolve) => { resolveSub1Deliveries = resolve; });
      }
      if (url === "/api/outbound-webhooks/whk_b/deliveries?limit=20") {
        return jsonResponse({
          deliveries: [{
            id: "whd_b_1",
            webhookId: "whk_b",
            eventSeq: 10,
            eventId: "ev_10",
            eventType: "workflow.completed",
            taskId: "tsk_beta",
            status: "delivered",
            attemptCount: 1,
            maxAttempts: 4,
            nextAttemptAt: null,
            lastAttemptAt: "2026-12-21T08:05:00.000Z",
            responseStatus: 200,
            durationMs: 42,
            errorSummary: null,
            createdAt: "2026-12-21T08:05:00.000Z",
            updatedAt: "2026-12-21T08:05:00.000Z",
          }],
        });
      }
      if (url === "/api/outbound-webhooks/whk_a" && method === "PATCH") {
        const sentVersion = Number(body?.version);
        patchVersions.push(sentVersion);
        if (sentVersion !== currentVersion) {
          return jsonResponse({ error: { code: "conflict", message: "版本冲突，请刷新后重试。" } }, 409);
        }
        currentVersion += 1;
        return jsonResponse({ webhook: { ...sub1, name: String(body?.name ?? sub1.name), version: currentVersion } });
      }
      return jsonResponse({ error: { code: "not_found", message: url } }, 404);
    };
    globalThis.fetch = vi.fn(mockFetch) as unknown as typeof fetch;

    await act(async () => {
      root!.render(
        <LanguageProvider>
          <Events projects={projects} authRequired={true} onOpenTask={() => {}} />
          <Feedback />
        </LanguageProvider>,
      );
    });
    await flush();

    // 1. Before initial fetch finishes, loading indicator is shown — NOT empty workspace!
    expect(container!.textContent).toContain("正在加载出站通知订阅");
    expect(container!.textContent).not.toContain("还没有出站通知订阅");

    // 2. If initial fetch fails, shows error + reload button — NOT empty workspace!
    await act(async () => {
      resolveInitialList(jsonResponse({ error: { code: "boom", message: "加载失败" } }, 500));
    });
    await flush();
    expect(container!.textContent).not.toContain("还没有出站通知订阅");
    const reloadBtn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === "重新加载")!;
    expect(reloadBtn).toBeTruthy();

    // Reload succeeds with sub1 (stale version=0 vs server currentVersion=1 when bumped below) & sub2.
    currentVersion = 0;
    await act(async () => { reloadBtn.click(); });
    await flush();

    // 3. Race guard: switch rapidly from Alpha to Beta before Alpha's deliveries resolve.
    const betaRow = Array.from(container!.querySelectorAll<HTMLButtonElement>(".outbound-row")).find((b) => b.textContent?.includes("Beta Relay"))!;
    await act(async () => { betaRow.click(); });
    await flush();
    expect(container!.textContent).toContain("tsk_beta");

    // Now resolve stale Alpha deliveries — must NOT overwrite Beta's delivery table!
    await act(async () => {
      resolveSub1Deliveries(jsonResponse({
        deliveries: [{
          id: "whd_a_stale",
          webhookId: "whk_a",
          eventSeq: 1,
          eventId: "ev_1",
          eventType: "inbox.entered",
          taskId: "tsk_stale_alpha",
          status: "failed",
          attemptCount: 1,
          maxAttempts: 4,
          nextAttemptAt: null,
          lastAttemptAt: "2026-12-21T08:02:00.000Z",
          responseStatus: 500,
          durationMs: 10,
          errorSummary: "stale error",
          createdAt: "2026-12-21T08:02:00.000Z",
          updatedAt: "2026-12-21T08:02:00.000Z",
        }],
      }));
    });
    await flush();
    expect(container!.textContent).toContain("tsk_beta");
    expect(container!.textContent).not.toContain("tsk_stale_alpha");

    // 4. Edit Alpha (which has optional event task.closed), then click "新建订阅" -> disclosure resets, cancel exits mobile detail.
    const alphaRow = Array.from(container!.querySelectorAll<HTMLButtonElement>(".outbound-row")).find((b) => b.textContent?.includes("Alpha Relay"))!;
    await act(async () => { alphaRow.click(); });
    await flush();
    await act(async () => {
      resolveSub1Deliveries(jsonResponse({ deliveries: [] }));
    });
    await flush();
    const editBtn = container!.querySelectorAll<HTMLButtonElement>(".outbound-detail-actions button")[1]!;
    await act(async () => { editBtn.click(); });
    await flush();
    expect(container!.querySelector("details.ui-disclosure")?.hasAttribute("open")).toBe(true);

    const newShortBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>(".outbound-list-panel button")).find((b) => b.textContent === "新建订阅")!;
    await act(async () => { newShortBtn.click(); });
    await flush();
    expect(container!.querySelector("details.ui-disclosure")?.hasAttribute("open")).toBe(false);
    const cancelNewBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("form button")).find((b) => b.textContent === "取消")!;
    await act(async () => { cancelNewBtn.click(); });
    await flush();
    expect(container!.querySelector(".outbound-shell")?.getAttribute("data-mobile-detail")).toBe("0");

    // 5. 409 conflict refreshes list so cancel -> edit -> save succeeds with fresh version=1!
    await act(async () => { alphaRow.click(); });
    await flush();
    const editAlphaBtn = container!.querySelectorAll<HTMLButtonElement>(".outbound-detail-actions button")[1]!;
    await act(async () => { editAlphaBtn.click(); });
    await flush();
    // Simulate concurrent server edit bumping version to 1.
    currentVersion = 1;
    const form = container!.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(patchVersions).toEqual([0]);
    expect(container!.textContent).toContain("版本冲突");

    // Cancel and re-open edit -> now uses refreshed version=1 and succeeds!
    const cancelEditBtn = Array.from(container!.querySelectorAll<HTMLButtonElement>("form button")).find((b) => b.textContent === "取消")!;
    await act(async () => { cancelEditBtn.click(); });
    await flush();
    const editAlphaBtn2 = container!.querySelectorAll<HTMLButtonElement>(".outbound-detail-actions button")[1]!;
    await act(async () => { editAlphaBtn2.click(); });
    await flush();
    const form2 = container!.querySelector("form")!;
    await act(async () => {
      form2.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(patchVersions).toEqual([0, 1]);
    expect(container!.textContent).toContain("出站订阅已保存");

    // 6. Query sync helper & browser popstate between inbound/outbound tabs.
    expect(eventsTabFromSearch("?tab=outbound")).toBe("outbound");
    expect(eventsTabFromSearch("?tab=inbound")).toBe("inbound");
    expect(eventsTabFromSearch("")).toBe("inbound");
    expect(eventsTabPath("outbound")).toBe("/events?tab=outbound");
    expect(eventsTabPath("inbound")).toBe("/events");
    window.history.replaceState(null, "", "/events");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await flush();
    expect(container!.textContent).toContain("入站审计日志");
  });
});
