import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_HOOK_BYTES } from "../server/http-body.js";
import { createObservability } from "../server/observability/index.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
});

async function boot(
  session: FakeSession,
  options: { metricsEnabled?: boolean } = {},
): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-wh-obs-"));
  const desk = openFolio(
    {
      DESK_DEMO: "0",
      DESK_DATA_DIR: path.join(root, "desk"),
      FOLIO_AGENT_BASE_URL: "http://folio.test",
    },
    { opener: () => session, serveClient: false, timerPollMs: 0, ...options },
  );
  const passphrase = fixturePassphrase(desk.store);
  const wrapped = { ...desk, root, passphrase };
  opened.push(wrapped);
  return wrapped;
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function seriesSum(text: string, metric: string, labels: Record<string, string>): number {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
  const re = new RegExp(`^${metric}_sum\\{${parts}\\}\\s+([0-9.eE+-]+)$`, "m");
  const match = re.exec(text);
  return match ? Number(match[1]) : 0;
}

function seriesCount(text: string, metric: string, labels: Record<string, string>): number {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
  const re = new RegExp(`^${metric}_count\\{${parts}\\}\\s+([0-9]+)$`, "m");
  const match = re.exec(text);
  return match ? Number(match[1]) : 0;
}

function slowLogs(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const call of spy.mock.calls) {
    const line = String(call[0] ?? "");
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.event === "webhook_inbound_slow") out.push(parsed);
    } catch {
      // ignore non-JSON logs
    }
  }
  return out;
}

describe("webhook inbound phase metrics and slow log", () => {
  it("records low-cardinality phase histogram and emits only allowlisted redacted slow logs", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const obs = createObservability({ metricsEnabled: true, slowWebhookServerMs: 100, slowRequestMs: 500 });
    try {
      // Fast normal request: no log
      obs.observeWebhookInbound({
        outcome: "ignored",
        status: 200,
        totalMs: 40,
        bodyReadMs: 30,
        verifyParseMs: 2,
        ingestMs: 5,
        startWorkflowMs: null,
        bodyBytes: 128,
      });
      expect(slowLogs(warnSpy)).toHaveLength(0);
      expect(slowLogs(errorSpy)).toHaveLength(0);

      // Slow network body_read (>= slowRequestMs) but fast serverMs (< slowWebhookServerMs)
      obs.observeWebhookInbound({
        outcome: "ignored",
        status: 200,
        totalMs: 620,
        bodyReadMs: 605,
        verifyParseMs: 3,
        ingestMs: 8,
        startWorkflowMs: null,
        bodyBytes: 13200,
      });
      const netLogs = slowLogs(warnSpy);
      expect(netLogs).toHaveLength(1);
      expect(Object.keys(netLogs[0]!).sort()).toEqual([
        "at",
        "bodyBytes",
        "bodyReadMs",
        "event",
        "ingestMs",
        "outcome",
        "serverMs",
        "startWorkflowMs",
        "status",
        "totalMs",
        "verifyParseMs",
      ]);
      expect(netLogs[0]).toMatchObject({
        event: "webhook_inbound_slow",
        outcome: "ignored",
        status: 200,
        totalMs: 620,
        bodyReadMs: 605,
        serverMs: 15,
        startWorkflowMs: null,
        bodyBytes: 13200,
      });

      // Slow server_total (>= slowWebhookServerMs)
      obs.observeWebhookInbound({
        outcome: "processed",
        status: 200,
        totalMs: 180,
        bodyReadMs: 10,
        verifyParseMs: 5,
        ingestMs: 15,
        startWorkflowMs: 145,
        bodyBytes: 512,
      });
      expect(slowLogs(warnSpy)).toHaveLength(2);

      // Error outcome logs via console.error even if fast
      obs.observeWebhookInbound({
        outcome: "error",
        status: 500,
        totalMs: 12,
        bodyReadMs: 4,
        verifyParseMs: null,
        ingestMs: null,
        startWorkflowMs: null,
        bodyBytes: 0,
      });
      const errLogs = slowLogs(errorSpy);
      expect(errLogs).toHaveLength(1);
      expect(errLogs[0]).toMatchObject({ outcome: "error", status: 500, serverMs: 8 });

      const text = obs.registry.render();
      expect(text).toContain("# TYPE folio_webhook_inbound_duration_seconds histogram");
      expect(seriesCount(text, "folio_webhook_inbound_duration_seconds", { phase: "body_read", outcome: "ignored" })).toBe(2);
      expect(seriesCount(text, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "ignored" })).toBe(2);
      expect(seriesCount(text, "folio_webhook_inbound_duration_seconds", { phase: "start_workflow", outcome: "processed" })).toBe(1);
      expect(seriesCount(text, "folio_webhook_inbound_duration_seconds", { phase: "start_workflow", outcome: "ignored" })).toBe(0);
      expect(text).toContain('le="0.001"');
      expect(text).toContain('le="5"');
      expect(text).not.toContain("sourceId");
      expect(text).not.toContain("deliveryId");
      expect(text).not.toContain("eventType");
      expect(text).not.toContain("taskId");
    } finally {
      obs.close();
    }
  });

  it("separates slow body_read from fast server_total and covers all webhook outcomes without leaks", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);

    // Connect host, create template & project for synchronous processed+start_workflow path
    const connRes = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "本机", url: "ws://127.0.0.1:6767/ws" }),
    }));
    const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }));
    const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "观测模板",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{
          name: "执行",
          kind: "agent",
          position: 0,
          promptTemplate: "做完",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
          autoAdvance: true,
          isolateWorkspace: false,
        }],
      }),
    }));
    const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
    const projRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "观测项目", defaultConnectionId: connectionId, defaultCwd: "/work/app", defaultTemplateId: templateId }),
    }));
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const secret = ["wh", "obs", "secret", "xyz"].join("-");
    const srcRes = await desk.app.request("http://localhost/api/event-sources", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "GitHub 源",
        sourceType: "github",
        webhookSecret: secret,
        defaultProjectId: projectId,
        defaultTemplateId: templateId,
        autoStart: true,
      }),
    }));
    const sourceId = ((await srcRes.json()) as { source: { id: string } }).source.id;

    // 1. Slow body_read ignored event (GitHub ping -> acknowledged, GitHub unhandled -> ignored)
    const ignoredPayload = JSON.stringify({ action: "labeled", repository: { full_name: "acme/app" } });
    const encoder = new TextEncoder();
    const slowBody = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode(ignoredPayload));
          controller.close();
        }, 120);
      },
    });
    const ignoredRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "label",
        "x-github-delivery": "dlv-slow-ignored-1",
        "x-hub-signature-256": sign(secret, ignoredPayload),
      },
      body: slowBody,
      duplex: "half",
    } as RequestInit);
    expect(ignoredRes.status).toBe(200);
    expect(((await ignoredRes.json()) as { status: string }).status).toBe("ignored");

    // 2. Deduplicated replay
    const replayRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "label",
        "x-github-delivery": "dlv-slow-ignored-1",
        "x-hub-signature-256": sign(secret, ignoredPayload),
      },
      body: ignoredPayload,
    });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as { status: string }).status).toBe("deduplicated");

    // 3. Acknowledged (GitHub ping)
    const pingPayload = JSON.stringify({ zen: "Keep it simple", repository: { full_name: "acme/app" } });
    const pingRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "dlv-ping-1",
        "x-hub-signature-256": sign(secret, pingPayload),
      },
      body: pingPayload,
    });
    expect(pingRes.status).toBe(200);

    // 4. Processed with synchronous start_workflow
    const issuePayload = JSON.stringify({
      action: "opened",
      issue: { number: 42, title: "Obs test issue", body: "hi", html_url: "https://github.com/acme/app/issues/42", user: { login: "alice" }, labels: [] },
      repository: { full_name: "acme/app" },
    });
    const procRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "dlv-issue-42",
        "x-hub-signature-256": sign(secret, issuePayload),
      },
      body: issuePayload,
    });
    expect(procRes.status).toBe(200);
    expect(((await procRes.json()) as { status: string }).status).toBe("processed");

    // 5. Rejected (401 bad signature + 404 unknown source + 413 too_large)
    const badSigRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
      body: ignoredPayload,
    });
    expect(badSigRes.status).toBe(401);
    const notFoundRes = await desk.app.request("http://localhost/api/hooks/events/src_missing", { method: "POST", body: "{}" });
    expect(notFoundRes.status).toBe(404);
    const tooLargeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_HOOK_BYTES + 1));
        controller.close();
      },
    });
    const tooLargeRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: tooLargeStream,
      duplex: "half",
    } as RequestInit);
    expect(tooLargeRes.status).toBe(413);

    // 6. Error (stream read throws)
    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(["stream", "boom", secret].join("-")));
      },
    });
    const errRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: brokenStream,
      duplex: "half",
    } as RequestInit);
    expect(errRes.status).toBe(500);

    const rendered = desk.store.observability.registry.render();
    // body_read captured the ~120ms stream delay while server_total stayed well below 100ms
    expect(seriesSum(rendered, "folio_webhook_inbound_duration_seconds", { phase: "body_read", outcome: "ignored" })).toBeGreaterThanOrEqual(0.1);
    expect(seriesSum(rendered, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "ignored" })).toBeLessThan(0.1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "verify_parse", outcome: "ignored" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "ingest", outcome: "ignored" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "deduplicated" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "acknowledged" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "start_workflow", outcome: "processed" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "rejected" })).toBe(3);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "body_read", outcome: "rejected" })).toBe(2);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "body_read", outcome: "error" })).toBe(1);
    expect(seriesCount(rendered, "folio_webhook_inbound_duration_seconds", { phase: "server_total", outcome: "error" })).toBe(1);

    // Zero secret or dynamic identifier leaks in metrics or logs
    const allOutput = [
      rendered,
      ...warnSpy.mock.calls.map((c) => c.map(String).join(" ")),
      ...errorSpy.mock.calls.map((c) => c.map(String).join(" ")),
    ].join("\n");
    expect(allOutput).not.toContain(secret);
    expect(allOutput).not.toContain(sourceId);
    expect(allOutput).not.toContain("dlv-slow-ignored-1");
    expect(allOutput).not.toContain("dlv-issue-42");
    expect(allOutput).not.toContain("stream-boom");
    expect(desk.store.observability.eventLoopMonitorActive).toBe(false);
  });
});
