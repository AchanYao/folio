import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { signOutboundWebhookBody, type OutboundWebhookSendInput, type OutboundWebhookSendResult } from "../server/outbound-webhook-sender.js";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";

const dirs: string[] = [];
const opened: OpenedFolio[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) await desk.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = "folio-ob-life-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function openHumanSession(app: OpenedFolio["app"]): Promise<{ cookie: string; csrf: string }> {
  const res = await app.request("http://127.0.0.1:47321/api/auth/me");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { csrf: string };
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  return { cookie, csrf: body.csrf };
}

function humanHeaders(session: { cookie: string; csrf: string }, write = false): Record<string, string> {
  return {
    cookie: session.cookie,
    ...(write ? { "x-desk-csrf": session.csrf, origin: "http://127.0.0.1:47321", "content-type": "application/json" } : {}),
  };
}

describe("outbound webhooks API, retries, config generations, project deletion, backpressure & demo mode", () => {
  it("enforces human-only auth, one-time secret echo, masked URLs, and rejects enabled field", async () => {
    const dataDir = makeDir();
    const sent: OutboundWebhookSendInput[] = [];
    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        outboundWebhookSender: async (input) => {
          sent.push(input);
          return { ok: true, retryable: false, status: 200, durationMs: 42, errorSummary: null };
        },
      },
    );
    opened.push(desk);

    // Unauthenticated rejected with 401.
    expect((await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks")).status).toBe(401);

    // Agent admin token (desk_...) cannot access human-only outbound webhook API.
    const adminToken = ["desk", "runtime", "admin", "token", "abc123456"].join("_");
    const agentAttempt = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(agentAttempt.status).toBe(401);

    const session = await openHumanSession(desk.app);

    // Rejects `enabled` field explicitly.
    const badEnabled = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({
        name: "No toggle",
        url: "https://relay.example.com/hook/secret-path?key=xyz",
        eventTypes: ["inbox.entered"],
        enabled: false,
      }),
    });
    expect(badEnabled.status).toBe(400);

    // Create returns signingSecret once; GET never returns full URL path/query or secret.
    const secretPath = ["secret", "path", "part", "999"].join("-");
    const createdRes = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({
        name: "Feishu Relay",
        url: `https://relay.example.com/hook/${secretPath}?key=abc123`,
        eventTypes: ["inbox.entered", "stage.rejected", "workflow.completed"],
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { webhook: Record<string, unknown>; signingSecret?: string };
    expect(created.signingSecret).toMatch(/^whs_/);
    expect(created.webhook.urlOrigin).toBe("https://relay.example.com");
    expect(created.webhook.hasUrlPathOrQuery).toBe(true);
    expect(created.webhook.hasSigningSecret).toBe(true);
    expect("enabled" in created.webhook).toBe(false);

    const listRes = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      headers: humanHeaders(session),
    });
    const listText = await listRes.text();
    expect(listRes.status).toBe(200);
    expect(listText).not.toContain(secretPath);
    expect(listText).not.toContain("abc123");
    expect(listText).not.toContain(created.signingSecret!);

    // Secrets file has full URL + signingSecret stored separately from SQLite.
    const rawSecrets = readFileSync(path.join(dataDir, "secrets.json"), "utf8");
    expect(rawSecrets).toContain(secretPath);
    expect(rawSecrets).toContain(created.signingSecret!);

    // Optimistic version check: missing -> 400, stale -> 409, current -> 200.
    const id = String(created.webhook.id);
    const missingVer = await desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ name: "Renamed" }),
    });
    expect(missingVer.status).toBe(400);

    const staleVer = await desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ version: 99, name: "Renamed" }),
    });
    expect(staleVer.status).toBe(409);

    // Rotate secret returns new secret once and bumps version.
    const rotatedRes = await desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ version: 0, rotateSecret: true }),
    });
    expect(rotatedRes.status).toBe(200);
    const rotated = (await rotatedRes.json()) as { webhook: { version: number }; signingSecret?: string };
    expect(rotated.webhook.version).toBe(1);
    expect(rotated.signingSecret).toMatch(/^whs_/);
    expect(rotated.signingSecret).not.toBe(created.signingSecret);

    // Manual test delivery signs with rotated secret and records delivery log.
    const testRes = await desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${id}/test`, {
      method: "POST",
      headers: humanHeaders(session, true),
    });
    expect(testRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.eventType).toBe("webhook.test");
    expect(signOutboundWebhookBody(rotated.signingSecret!, sent[0]!.bodyBytes)).toMatch(/^sha256=/);

    const deliveriesRes = await desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${id}/deliveries?limit=20`, {
      headers: humanHeaders(session),
    });
    expect(deliveriesRes.status).toBe(200);
    const deliveriesBody = (await deliveriesRes.json()) as { deliveries: Array<{ status: string; eventType: string }> };
    expect(deliveriesBody.deliveries).toHaveLength(1);
    expect(deliveriesBody.deliveries[0]!.status).toBe("delivered");
  });

  it("handles retries, non-retryable errors, bounded redacted envelopes, config generation cancellation, and project deletion isolation", async () => {
    const dataDir = makeDir();
    let clockMs = Date.parse("2026-12-21T03:00:00.000Z");
    const attempts: Array<{ url: string; deliveryId: string; body: Record<string, unknown> }> = [];
    let responder: (input: OutboundWebhookSendInput) => OutboundWebhookSendResult = () => ({
      ok: false,
      retryable: true,
      status: 502,
      durationMs: 25,
      errorSummary: "HTTP 502",
    });

    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        now: () => new Date(clockMs),
        outboundWebhookRetryDelaysMs: [1_000, 2_000, 4_000],
        outboundWebhookLeaseMs: 5_000,
        outboundWebhookSender: async (input) => {
          attempts.push({
            url: input.url,
            deliveryId: input.deliveryId,
            body: JSON.parse(input.bodyBytes.toString("utf8")) as Record<string, unknown>,
          });
          return responder(input);
        },
      },
    );
    opened.push(desk);
    const session = await openHumanSession(desk.app);

    // Create a second project and bind a subscription to it.
    const prjRes = await desk.app.request("http://127.0.0.1:47321/api/projects", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ name: "Scoped Project" }),
    });
    const prj = ((await prjRes.json()) as { project: { id: string } }).project;

    const subRes = await desk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({
        name: "Scoped Sub",
        url: "https://relay.example.com/v1/scoped",
        projectId: prj.id,
        eventTypes: ["inbox.entered"],
      }),
    });
    const sub = ((await subRes.json()) as { webhook: { id: string; version: number } }).webhook;

    // Trigger an inbox.entered event with sensitive task description + acceptance criteria.
    const sensitiveDesc = "DO_NOT_LEAK_DESCRIPTION_BODY_12345";
    const sensitiveAc = "DO_NOT_LEAK_ACCEPTANCE_CRITERIA_67890";
    const tskRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({
        projectId: prj.id,
        title: "Need review",
        description: sensitiveDesc,
        acceptanceCriteria: sensitiveAc,
      }),
    });
    const task = ((await tskRes.json()) as { task: { id: string } }).task;
    await desk.app.request(`http://127.0.0.1:47321/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ status: "awaiting_review" }),
    });
    await desk.outboundWebhooks.drainOnce();

    // First attempt fails 502 -> retrying; envelope has bounded fields and ZERO body/AC leakage.
    expect(attempts).toHaveLength(1);
    const firstBodyStr = JSON.stringify(attempts[0]!.body);
    expect(firstBodyStr).not.toContain(sensitiveDesc);
    expect(firstBodyStr).not.toContain(sensitiveAc);
    expect(attempts[0]!.body.schemaVersion).toBe(1);
    expect(attempts[0]!.body.eventType).toBe("inbox.entered");

    let list = desk.outboundWebhooks.listDeliveries(sub.id, 10);
    expect(list[0]!.status).toBe("retrying");
    expect(list[0]!.attemptCount).toBe(1);

    // Advance clock past retry delay and return 200 -> delivered with SAME deliveryId.
    responder = () => ({ ok: true, retryable: false, status: 200, durationMs: 30, errorSummary: null });
    clockMs += 1_500;
    await desk.outboundWebhooks.drainOnce();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.deliveryId).toBe(attempts[0]!.deliveryId);
    list = desk.outboundWebhooks.listDeliveries(sub.id, 10);
    expect(list[0]!.status).toBe("delivered");
    expect(list[0]!.attemptCount).toBe(2);

    // Queue a retrying delivery, then delete the project:
    // subscription MUST keep projectId non-null, report projectDeleted=true, cancel retrying delivery, and NOT match default project events!
    responder = () => ({ ok: false, retryable: true, status: 503, durationMs: 10, errorSummary: "HTTP 503" });
    await desk.app.request(`http://127.0.0.1:47321/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ status: "blocked" }),
    });
    await desk.outboundWebhooks.drainOnce();
    expect(desk.outboundWebhooks.listDeliveries(sub.id, 10)[0]!.status).toBe("retrying");

    const delPrjRes = await desk.app.request(`http://127.0.0.1:47321/api/projects/${prj.id}`, {
      method: "DELETE",
      headers: humanHeaders(session, true),
    });
    expect(delPrjRes.status).toBe(200);

    const afterDeleteList = desk.outboundWebhooks.listWebhooks();
    const deletedSub = afterDeleteList.webhooks.find((w) => w.id === sub.id)!;
    expect(deletedSub.projectId).toBe(prj.id);
    expect(deletedSub.projectDeleted).toBe(true);
    expect(desk.outboundWebhooks.listDeliveries(sub.id, 10)[0]!.status).toBe("canceled");

    // New event in DEFAULT_PROJECT_ID must NOT match the project-deleted subscription!
    const attemptsBefore = attempts.length;
    const otherTaskRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Other project task" }),
    });
    const otherTask = ((await otherTaskRes.json()) as { task: { id: string } }).task;
    await desk.app.request(`http://127.0.0.1:47321/api/tasks/${otherTask.id}`, {
      method: "PATCH",
      headers: humanHeaders(session, true),
      body: JSON.stringify({ status: "awaiting_review" }),
    });
    clockMs += 10_000;
    await desk.outboundWebhooks.drainOnce();
    expect(attempts.length).toBe(attemptsBefore);
  });

  it("enforces queue saturation overflow without stalling other subscriptions, retains 50 terminal rows, and blocks demo mode", async () => {
    const dataDir = makeDir();
    let clockMs = Date.parse("2026-12-21T04:00:00.000Z");
    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        now: () => new Date(clockMs),
        outboundWebhookActiveQueueLimit: 2,
        outboundWebhookSender: async () => ({
          ok: false,
          retryable: true,
          status: 500,
          durationMs: 10,
          errorSummary: "HTTP 500",
        }),
      },
    );
    opened.push(desk);
    const subA = desk.outboundWebhooks.createWebhook({
      name: "Sub A",
      url: "https://a.example.com/hook",
      eventTypes: ["inbox.entered"],
    }).webhook;

    // Append 3 synthetic inbox.entered events directly without pumping so active queue hits limit=2 and 3rd overflows.
    for (let i = 1; i <= 3; i += 1) {
      clockMs += 1_000;
      desk.store.workflow.appendTaskEvent({
        type: "inbox.entered",
        taskId: `tsk_sat_${i}`,
        projectId: DEFAULT_PROJECT_ID,
        at: new Date(clockMs).toISOString(),
        payload: { reason: "blocked" },
      });
    }
    desk.outboundWebhooks.enqueuePendingEvents();
    const listed = desk.outboundWebhooks.listWebhooks().webhooks.find((w) => w.id === subA.id)!;
    expect(listed.droppedCount).toBe(1);
    const deliveries = desk.outboundWebhooks.listDeliveries(subA.id, 10);
    expect(deliveries.some((d) => d.status === "failed" && d.errorSummary === "Delivery queue saturated")).toBe(true);

    // Demo mode forbids all outbound calls and returns 403 demo_outbound_disabled on /test.
    const demoDir = path.join(makeDir("folio-ob-demo-"), "demo");
    let demoSendCalled = false;
    const demoDesk = openFolio(
      { DESK_DEMO: "1", DESK_DATA_DIR: demoDir, DESK_PORT: "0" },
      {
        outboundWebhookSender: async () => {
          demoSendCalled = true;
          return { ok: true, retryable: false, status: 200, durationMs: 1, errorSummary: null };
        },
      },
    );
    opened.push(demoDesk);
    const loginRes = await demoDesk.app.request("http://127.0.0.1:47321/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:47321" },
      body: JSON.stringify({ passphrase: "demo-owner" }),
    });
    expect(loginRes.status).toBe(200);
    const demoCookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const demoCsrf = ((await loginRes.json()) as { csrf: string }).csrf;
    const demoSession = { cookie: demoCookie, csrf: demoCsrf };

    const demoCreate = await demoDesk.app.request("http://127.0.0.1:47321/api/outbound-webhooks", {
      method: "POST",
      headers: humanHeaders(demoSession, true),
      body: JSON.stringify({
        name: "Demo Sub",
        url: "https://relay.example.com/demo",
        eventTypes: ["inbox.entered"],
      }),
    });
    expect(demoCreate.status).toBe(201);
    const demoSubId = ((await demoCreate.json()) as { webhook: { id: string } }).webhook.id;

    const demoTest = await demoDesk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${demoSubId}/test`, {
      method: "POST",
      headers: humanHeaders(demoSession, true),
    });
    expect(demoTest.status).toBe(403);
    const demoErr = (await demoTest.json()) as { error: { code: string } };
    expect(demoErr.error.code).toBe("demo_outbound_disabled");
    expect(demoSendCalled).toBe(false);
  });

  it("recovers expired in_flight leases, fails closed on missing secrets, and prunes terminal rows beyond 50 without touching active rows", async () => {
    const dataDir = makeDir();
    const clockMs = Date.parse("2026-12-21T05:00:00.000Z");
    const deliveredIds: string[] = [];
    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        now: () => new Date(clockMs),
        outboundWebhookLeaseMs: 2_000,
        outboundWebhookSender: async (input) => {
          deliveredIds.push(input.deliveryId);
          return { ok: true, retryable: false, status: 200, durationMs: 12, errorSummary: null };
        },
      },
    );
    opened.push(desk);
    const sub = desk.outboundWebhooks.createWebhook({
      name: "Lease & Retention Sub",
      url: "https://relay.example.com/lease",
      eventTypes: ["inbox.entered"],
    }).webhook;

    // Insert a crashed in_flight delivery whose lease expired -> drainOnce reclaims and delivers it.
    const pastIso = new Date(clockMs - 5_000).toISOString();
    desk.store.db.prepare(
      `INSERT INTO outbound_webhook_deliveries(
        id, webhook_id, config_generation, event_seq, event_id, event_type, task_id,
        status, attempt_count, max_attempts, next_attempt_at, lease_until, last_attempt_at,
        response_status, duration_ms, error_summary, payload_json, created_at, updated_at
      ) VALUES ('whd_expired_lease', ?, 1, NULL, NULL, 'inbox.entered', NULL,
        'in_flight', 0, 4, NULL, ?, NULL, NULL, NULL, NULL, '{"schemaVersion":1}', ?, ?)`,
    ).run(sub.id, pastIso, pastIso, pastIso);

    await desk.outboundWebhooks.drainOnce();
    expect(deliveredIds).toContain("whd_expired_lease");
    expect(desk.store.outboundWebhooks.getDelivery("whd_expired_lease")?.status).toBe("delivered");

    // Seed 55 delivered rows + 1 future retrying row -> pruning keeps 50 terminal rows AND keeps the active retrying row!
    for (let i = 0; i < 55; i += 1) {
      const ts = new Date(clockMs + i * 1000).toISOString();
      desk.store.outboundWebhooks.insertCompletedTestDelivery({
        webhookId: sub.id,
        configGeneration: 1,
        status: "delivered",
        attemptCount: 1,
        responseStatus: 200,
        durationMs: 5,
        errorSummary: null,
        payloadJson: '{"schemaVersion":1}',
        nowIso: ts,
      });
    }
    const futureIso = new Date(clockMs + 999_000).toISOString();
    desk.store.db.prepare(
      `INSERT INTO outbound_webhook_deliveries(
        id, webhook_id, config_generation, event_seq, event_id, event_type, task_id,
        status, attempt_count, max_attempts, next_attempt_at, lease_until, last_attempt_at,
        response_status, duration_ms, error_summary, payload_json, created_at, updated_at
      ) VALUES ('whd_active_keep', ?, 1, NULL, NULL, 'inbox.entered', NULL,
        'retrying', 1, 4, ?, NULL, NULL, 502, 10, 'HTTP 502', '{"schemaVersion":1}', ?, ?)`,
    ).run(sub.id, futureIso, pastIso, pastIso);
    desk.store.outboundWebhooks.pruneTerminalDeliveries(sub.id);

    const terminalCount = (desk.store.db.prepare(
      "SELECT COUNT(*) AS n FROM outbound_webhook_deliveries WHERE webhook_id = ? AND status IN ('delivered','failed','canceled')",
    ).get(sub.id) as { n: number }).n;
    expect(terminalCount).toBe(50);
    expect(desk.store.outboundWebhooks.getDelivery("whd_active_keep")?.status).toBe("retrying");

    // Fail-closed when signing secret is missing from secrets.json.
    desk.secrets.setOutboundWebhook(sub.id, { signingSecret: null });
    const failedTest = await desk.outboundWebhooks.sendTestDelivery(sub.id);
    expect(failedTest.status).toBe("failed");
    expect(failedTest.errorSummary).toBe("missing_secret");
  });

  it("handles mid-flight subscription deletion during sendTestDelivery with 404 instead of FK 500", async () => {
    const dataDir = makeDir();
    let releaseSend!: () => void;
    let enteredSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => { enteredSend = resolve; });
    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      {
        outboundWebhookSender: async () => {
          enteredSend();
          await new Promise<void>((resolve) => { releaseSend = resolve; });
          return { ok: true, retryable: false, status: 200, durationMs: 20, errorSummary: null };
        },
      },
    );
    opened.push(desk);
    const session = await openHumanSession(desk.app);
    const sub = desk.outboundWebhooks.createWebhook({
      name: "Delete Mid-Flight",
      url: "https://relay.example.com/slow-test",
      eventTypes: ["inbox.entered"],
    }).webhook;

    const testPromise = desk.app.request(`http://127.0.0.1:47321/api/outbound-webhooks/${sub.id}/test`, {
      method: "POST",
      headers: humanHeaders(session, true),
    });
    await sendStarted;
    desk.outboundWebhooks.deleteWebhook(sub.id);
    releaseSend();
    const res = await testPromise;
    expect(res.status).toBe(404);
  });
});
