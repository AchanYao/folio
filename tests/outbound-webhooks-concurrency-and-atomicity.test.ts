import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { OutboundWebhookSendResult } from "../server/outbound-webhook-sender.js";

const dirs: string[] = [];
const opened: OpenedFolio[] = [];

function makeDir(prefix = "folio-outbound-conc-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function openHumanSession(app: OpenedFolio["app"]): Promise<{ cookie: string; csrf: string }> {
  const res = await app.request("http://127.0.0.1:47321/api/auth/me");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const body = (await res.json()) as { csrf: string };
  return { cookie, csrf: body.csrf };
}

function humanHeaders(session: { cookie: string; csrf: string }, write = false): Record<string, string> {
  return {
    cookie: session.cookie,
    ...(write ? { "x-desk-csrf": session.csrf, origin: "http://127.0.0.1:47321" } : {}),
    "content-type": "application/json",
  };
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("outbound webhook concurrency, scheduler, atomicity, and validation regressions", () => {
  it("B1: excludes active in_flight subscriptions in nextDueDeliveryAt so slow deliveries do not trigger 50ms busy-poll storms", async () => {
    const dataDir = makeDir();
    let releaseFirst!: () => void;
    let startedFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => { startedFirst = resolve; });
    let callCount = 0;

    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        outboundWebhookLeaseMs: 30_000,
        outboundWebhookSender: async () => {
          callCount += 1;
          if (callCount === 1) {
            startedFirst();
            await new Promise<void>((resolve) => { releaseFirst = resolve; });
          }
          return { ok: true, retryable: false, status: 200, durationMs: 10, errorSummary: null };
        },
      },
    );
    opened.push(desk);
    const sub = desk.outboundWebhooks.createWebhook({
      name: "Slow Receiver",
      url: "https://relay.example.com/slow",
      eventTypes: ["inbox.entered"],
    }).webhook;

    const claimSpy = vi.spyOn(desk.store.outboundWebhooks, "claimDueDeliveries");
    // Emit two events for the same subscription back-to-back.
    const session = await openHumanSession(desk.app);
    await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Blocked 1", status: "blocked" }),
    });
    await firstInFlight;
    await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Blocked 2", status: "blocked" }),
    });

    const claimsBeforeWait = claimSpy.mock.calls.length;
    const nextDue = desk.store.outboundWebhooks.nextDueDeliveryAt(new Date().toISOString());
    expect(nextDue).not.toBeNull();
    // Next due timestamp must be the future lease expiry (~30s ahead), NOT the pending delivery's past/now timestamp!
    expect(Date.parse(nextDue!) - Date.now()).toBeGreaterThan(10_000);

    // Waiting 220ms must NOT trigger repeated 50ms claimDueDeliveries busy-polling.
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(claimSpy.mock.calls.length).toBe(claimsBeforeWait);

    // Releasing first delivery immediately dispatches the second delivery.
    releaseFirst();
    for (let i = 0; i < 30; i += 1) {
      if (callCount >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(callCount).toBe(2);
    const deliveries = desk.outboundWebhooks.listDeliveries(sub.id, 10);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d) => d.status === "delivered")).toBe(true);
  });

  it("B2: concurrent sendTestDelivery calls never stall real event delivery and close() drains both", async () => {
    const dataDir = makeDir();
    const testResolvers: Array<() => void> = [];
    let realDelivered = false;
    let testAborted = false;

    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        outboundWebhookSender: async (input) => {
          if (input.eventType === "webhook.test") {
            await new Promise<void>((resolve) => {
              testResolvers.push(resolve);
              input.signal?.addEventListener("abort", () => {
                testAborted = true;
                resolve();
              }, { once: true });
            });
            return { ok: true, retryable: false, status: 200, durationMs: 5, errorSummary: null };
          }
          realDelivered = true;
          return { ok: true, retryable: false, status: 200, durationMs: 5, errorSummary: null };
        },
      },
    );
    opened.push(desk);
    const sub = desk.outboundWebhooks.createWebhook({
      name: "Test Saturation",
      url: "https://relay.example.com/hook",
      eventTypes: ["inbox.entered"],
    }).webhook;

    // Launch 4 concurrent slow test sends (= maxConcurrency).
    const testPromises = Array.from({ length: 4 }, () => desk.outboundWebhooks.sendTestDelivery(sub.id));
    for (let i = 0; i < 20 && testResolvers.length < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(testResolvers).toHaveLength(4);

    // Commit a real task event while all 4 test sends are still in flight.
    const session = await openHumanSession(desk.app);
    await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Must not stall", status: "blocked" }),
    });
    for (let i = 0; i < 30 && !realDelivered; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(realDelivered).toBe(true);

    // Closing the dispatcher aborts and drains the remaining in-flight test sends cleanly.
    await desk.close();
    opened.pop();
    expect(testAborted).toBe(true);
    await Promise.allSettled(testPromises);
  });

  it("B3: ConnectionSecrets leaves memory untouched on save() failure and updateWebhook/deleteWebhook roll back atomically", () => {
    const dataDir = makeDir();
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(desk);
    const created = desk.outboundWebhooks.createWebhook({
      name: "Atomic Sub",
      url: "https://relay.example.com/original",
      eventTypes: ["inbox.entered"],
    });
    const sub = created.webhook;
    const origSecret = created.signingSecret!;

    // Inject disk write failure inside ConnectionSecrets.save.
    const saveSpy = vi.spyOn(desk.secrets as unknown as { save: () => void }, "save").mockImplementation(() => {
      throw new Error("ENOSPC: simulated disk full");
    });

    // 1. updateWebhook fails -> SQLite rolled back AND memory secrets retain original URL & secret!
    expect(() =>
      desk.outboundWebhooks.updateWebhook(sub.id, {
        version: sub.version,
        url: "https://evil-uncommitted.example.com/new",
        rotateSecret: true,
      }),
    ).toThrow("ENOSPC");

    expect(desk.secrets.getOutboundWebhookUrl(sub.id)).toBe("https://relay.example.com/original");
    expect(desk.secrets.getOutboundWebhookSigningSecret(sub.id)).toBe(origSecret);
    const afterFailedUpdate = desk.store.outboundWebhooks.getWebhook(sub.id);
    expect(afterFailedUpdate?.version).toBe(0);
    expect(afterFailedUpdate?.config_generation).toBe(1);
    expect(afterFailedUpdate?.url_origin).toBe("https://relay.example.com");

    // 2. deleteWebhook fails -> SQLite delete rolled back AND memory secrets remain intact!
    expect(() => desk.outboundWebhooks.deleteWebhook(sub.id)).toThrow("ENOSPC");
    expect(desk.store.outboundWebhooks.getWebhook(sub.id)).not.toBeNull();
    expect(desk.secrets.getOutboundWebhookUrl(sub.id)).toBe("https://relay.example.com/original");
    expect(desk.secrets.getOutboundWebhookSigningSecret(sub.id)).toBe(origSecret);

    // 3. createWebhook fails -> SQLite insert rolled back AND memory secrets untouched.
    expect(() =>
      desk.outboundWebhooks.createWebhook({
        name: "Will Fail",
        url: "https://relay.example.com/fail-create",
        eventTypes: ["inbox.entered"],
      }),
    ).toThrow("ENOSPC");
    expect(desk.store.outboundWebhooks.listWebhooks()).toHaveLength(1);

    saveSpy.mockRestore();
  });

  it("enforces duplicate eventTypes, webhook.test rejection, 20-sub cap, 4-concurrency/1-per-sub fairness, 4-attempt exhaustion, demo suppression, and CSRF 403", async () => {
    const dataDir = makeDir();
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(desk);
    const session = await openHumanSession(desk.app);

    // CSRF/Origin 403 on write without CSRF token.
    const noCsrf = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "No CSRF", url: "https://relay.example.com/h", eventTypes: ["inbox.entered"] }),
    });
    expect(noCsrf.status).toBe(403);

    // Deduplicate duplicate eventTypes cleanly and reject webhook.test as subscription eventType.
    const dupRes = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ name: "Dup", url: "https://relay.example.com/h/dup", eventTypes: ["inbox.entered", "inbox.entered"] }),
    });
    expect(dupRes.status).toBe(201);
    const dupBody = (await dupRes.json()) as { webhook: { eventTypes: string[] } };
    expect(dupBody.webhook.eventTypes).toEqual(["inbox.entered"]);

    const testEventRes = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ name: "Bad Event", url: "https://relay.example.com/h", eventTypes: ["webhook.test"] }),
    });
    expect(testEventRes.status).toBe(400);

    // 20-subscription limit (1 already created above + 19 more = 20).
    for (let i = 0; i < 19; i += 1) {
      const r = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
        method: "POST",
        headers: humanHeaders(session, true),
        body: JSON.stringify({ name: `Sub ${i}`, url: `https://relay.example.com/h/${i}`, eventTypes: ["inbox.entered"] }),
      });
      expect(r.status).toBe(201);
    }
    const overLimit = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ name: "Sub 21", url: "https://relay.example.com/h/21", eventTypes: ["inbox.entered"] }),
    });
    expect(overLimit.status).toBe(400);
    expect(((await overLimit.json()) as { error: { code: string } }).error.code).toBe("webhook_limit");

    // Demo mode suppresses onCommit enqueue completely.
    const demoDir = path.join(makeDir("folio-outbound-"), "demo");
    const demoDesk = openFolio({ DESK_DATA_DIR: demoDir, DESK_DEMO: "1", DESK_PORT: "0" });
    opened.push(demoDesk);
    const demoSub = demoDesk.outboundWebhooks.createWebhook({
      name: "Demo Sub",
      url: "https://relay.example.com/demo",
      eventTypes: ["inbox.entered"],
    }).webhook;
    const demoSession = await openHumanSession(demoDesk.app);
    await demoDesk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(demoSession, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Demo blocked", status: "blocked" }),
    });
    expect(demoDesk.outboundWebhooks.listDeliveries(demoSub.id, 10)).toHaveLength(0);

    // 4-attempt retry exhaustion + global 4-concurrency / 1-per-sub + shutdown abort.
    const retryDir = makeDir();
    let clockMs = Date.parse("2026-12-21T09:00:00.000Z");
    const inFlightUrls = new Set<string>();
    let maxObservedConcurrency = 0;
    let maxSameSubConcurrency = 0;
    const perUrlCount = new Map<string, number>();
    let failMode = true;

    const concDesk = openFolio(
      { DESK_DATA_DIR: retryDir, DESK_PORT: "0" },
      {
        now: () => new Date(clockMs),
        outboundWebhookRetryDelaysMs: [100, 200, 300],
        outboundWebhookSender: async (input): Promise<OutboundWebhookSendResult> => {
          inFlightUrls.add(`${input.url}#${input.deliveryId}`);
          maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlightUrls.size);
          const count = (perUrlCount.get(input.url) ?? 0) + 1;
          perUrlCount.set(input.url, count);
          maxSameSubConcurrency = Math.max(maxSameSubConcurrency, count);
          await new Promise((resolve) => setTimeout(resolve, 25));
          inFlightUrls.delete(`${input.url}#${input.deliveryId}`);
          perUrlCount.set(input.url, (perUrlCount.get(input.url) ?? 1) - 1);
          if (failMode) return { ok: false, retryable: true, status: 503, durationMs: 25, errorSummary: "HTTP 503" };
          return { ok: true, retryable: false, status: 200, durationMs: 25, errorSummary: null };
        },
      },
    );
    opened.push(concDesk);
    const subs = Array.from({ length: 6 }, (_, i) =>
      concDesk.outboundWebhooks.createWebhook({
        name: `Fair ${i}`,
        url: `https://relay.example.com/fair/${i}`,
        eventTypes: ["inbox.entered"],
      }).webhook,
    );
    failMode = false;
    const concSession = await openHumanSession(concDesk.app);
    await concDesk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(concSession, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Fan out 1", status: "blocked" }),
    });
    await concDesk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(concSession, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Fan out 2", status: "blocked" }),
    });
    for (let i = 0; i < 40; i += 1) {
      const done = subs.every((s) => concDesk.outboundWebhooks.listDeliveries(s.id, 10).filter((d) => d.status === "delivered").length === 2);
      if (done) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(maxObservedConcurrency).toBeLessThanOrEqual(4);
    expect(maxObservedConcurrency).toBeGreaterThanOrEqual(2);
    expect(maxSameSubConcurrency).toBe(1);

    // Verify 4 attempts exhaust to terminal failed.
    failMode = true;
    const exhaustSub = concDesk.outboundWebhooks.createWebhook({
      name: "Exhaust Sub",
      url: "https://relay.example.com/exhaust",
      eventTypes: ["task.closed"],
    }).webhook;
    const tCloseRes = await concDesk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(concSession, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Close for exhaust" }),
    });
    const tClose = ((await tCloseRes.json()) as { task: { id: string } }).task;
    await concDesk.engine.closeTask(tClose.id, { kind: "human", name: "Owner" }, { reason: "Done" });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      clockMs += 1_000;
      await concDesk.outboundWebhooks.drainOnce();
    }
    const exhausted = concDesk.outboundWebhooks.listDeliveries(exhaustSub.id, 5);
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]!.status).toBe("failed");
    expect(exhausted[0]!.attemptCount).toBe(4);
    expect(exhausted[0]!.responseStatus).toBe(503);
  });
});
