import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function bootFlow(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-evt-async-"));
  const dataDir = path.join(root, "desk");
  session.serverId = "srv_test";
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test", FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

async function human(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  method: string,
  url: string,
  body?: unknown,
): Promise<Response> {
  return desk.app.request(
    `http://localhost${url}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentRequest(
  desk: OpenedFolio,
  token: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return desk.app.request(`http://localhost${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function mcpCall(
  desk: OpenedFolio,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown };
  expect(body.error).toBeUndefined();
  expect(body.result?.isError).not.toBe(true);
  return JSON.parse(body.result?.content[0]?.text ?? "{}") as Record<string, unknown>;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await human(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  expect((await human(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  options: { connectionId?: string | null; cwd?: string; maxConcurrency?: number; defaultTemplateId?: string } = {},
): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/projects", {
    name: `事件异步-${Math.random().toString(36).slice(2, 8)}`,
    defaultConnectionId: options.connectionId === undefined ? null : options.connectionId,
    defaultCwd: options.cwd ?? "/work/app",
    ...(options.defaultTemplateId ? { defaultTemplateId: options.defaultTemplateId } : {}),
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if ((options.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options.maxConcurrency!);
  return projectId;
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: Array<{ name: string; kind?: "agent" | "human_only" | "delay"; position: number; autoAdvance?: boolean; delaySeconds?: number; waitUntil?: string }>,
): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/templates", {
    name: `模板-${Math.random().toString(36).slice(2, 8)}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: stages.map((stage) => ({
      kind: "agent",
      ...(stage.kind === "human_only" || stage.kind === "delay"
        ? {}
        : {
            promptTemplate: `${stage.name}角色`,
            modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
          }),
      autoAdvance: true,
      isolateWorkspace: false,
      ...stage,
    })),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function issueAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function makeEventSource(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  secret: string,
  projectId: string,
  templateId: string | null,
): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/event-sources", {
    name: "异步事件源",
    sourceType: "generic",
    webhookSecret: secret,
    defaultProjectId: projectId,
    ...(templateId ? { defaultTemplateId: templateId } : {}),
    autoStart: true,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { source: { id: string } }).source.id;
}

async function hook(
  desk: OpenedFolio,
  sourceId: string,
  raw: string,
  headers: Record<string, string>,
): Promise<Response> {
  return desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}

function eventSummary(desk: OpenedFolio, eventId: string): { summaryText: string; updated?: { startStatus?: string; error?: string | null } } {
  const row = desk.store.events.getExternalEvent(eventId);
  return JSON.parse(row?.run_summary_json ?? "{}") as { summaryText: string; updated?: { startStatus?: string; error?: string | null } };
}

function activityBodies(desk: OpenedFolio, taskId: string): string[] {
  return (desk.store.db.prepare("SELECT body FROM activity WHERE task_id = ? AND kind = 'event_ingested' ORDER BY created_at ASC").all(taskId) as Array<{ body: string }>).map((row) => row.body);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

describe("external event async background start", () => {
  it("decouples all 4 inbound entry points behind createGate, rejects concurrent send-back with 409 already_starting, and settles started", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const templateId = await makeTemplate(desk, auth, [{ name: "执行", position: 0 }]);
    const projectId = await makeProject(desk, auth, { connectionId, defaultTemplateId: templateId });
    const admin = await issueAdminToken(desk, auth);
    const secret = ["hook", "async", "sig"].join("-");
    const sourceId = await makeEventSource(desk, auth, secret, projectId, templateId);

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;

    const raw = JSON.stringify({ externalKey: "async-hook-1", eventType: "issue.opened", title: "Webhook 异步启动" });
    const hookRes = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "async-hook-1" });
    expect(hookRes.status).toBe(200);
    const hookBody = await hookRes.json() as { status: string; event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };

    const humanRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "async-human-1", deliveryId: "async-human-1",
      eventType: "issue.opened", title: "网页入站异步启动", projectId, autoStart: true,
    });
    expect(humanRes.status).toBe(200);
    const humanBody = await humanRes.json() as { status: string; event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };

    const adminRes = await agentRequest(desk, admin, "POST", "/api/agent/v1/events/ingest", {
      sourceType: "generic", externalKey: "async-admin-1", deliveryId: "async-admin-1",
      eventType: "issue.opened", title: "管理端入站异步启动", projectId, autoStart: true,
    });
    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json() as { status: string; event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };

    const mcpBody = await mcpCall(desk, admin, "ingest_external_event", {
      sourceType: "generic", externalKey: "async-mcp-1", deliveryId: "async-mcp-1",
      eventType: "issue.opened", title: "MCP 入站异步启动", projectId, autoStart: true,
    }) as { status: string; event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };

    expect(session.creates).toHaveLength(0);

    const entries = [hookBody, humanBody, adminBody, mcpBody];
    for (const entry of entries) {
      expect(entry.status).toBe("processed");
      expect(entry.event.startStatus).toBe("launching");
      expect(entry.event.error).toBeNull();
      expect(entry.task.workflowState).toBe("running");

      const task = desk.store.tasks.getTask(entry.task.id)!;
      const refused = await human(desk, auth, "POST", `/api/tasks/${task.id}/stages/${task.current_stage_id}/reject`, {
        reason: "启动中并发打回",
        expectedRunId: task.current_run_id,
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "already_starting" } });
    }

    gate.resolve();
    await desk.bridge.drain();

    expect(session.creates).toHaveLength(4);
    for (const entry of entries) {
      const savedEvent = desk.store.events.getExternalEvent(entry.event.id)!;
      expect(savedEvent.start_status).toBe("started");
      expect(savedEvent.error).toBeNull();
      const summary = eventSummary(desk, entry.event.id);
      expect(summary.updated?.startStatus).toBe("started");
      expect(activityBodies(desk, entry.task.id)).toEqual([summary.summaryText]);
      const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(entry.task.id)!.current_run_id!);
      expect(run?.status).toBe("running");
    }
  });

  it("settles gated remote create failure asynchronously to failed with redacted error", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const marker = ["Evt", "Secret", "Marker", "99"].join("");
    session.failCreate = new Error([
      "upstream",
      ["folio", "_run_", marker].join(""),
      ["desk", "_", marker].join(""),
      ["Bearer", " ", marker].join(""),
    ].join(" "));
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const templateId = await makeTemplate(desk, auth, [{ name: "执行", position: 0 }]);
    const projectId = await makeProject(desk, auth, { connectionId, defaultTemplateId: templateId });
    const secret = ["hook", "fail", "sig"].join("-");
    const sourceId = await makeEventSource(desk, auth, secret, projectId, templateId);

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;

    const raw = JSON.stringify({ externalKey: "async-fail-1", eventType: "issue.opened", title: "异步失败" });
    const res = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "async-fail-1" });
    expect(res.status).toBe(200);
    const body = await res.json() as { event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };
    expect(body.event.startStatus).toBe("launching");
    expect(body.event.error).toBeNull();
    expect(body.task.id).toBeTruthy();

    gate.resolve();
    await desk.bridge.drain();

    const saved = desk.store.events.getExternalEvent(body.event.id)!;
    expect(saved.start_status).toBe("failed");
    expect(saved.error).toBeTruthy();
    expect(JSON.stringify(saved)).not.toContain(marker);
    expect(JSON.stringify(desk.store.runs.listStageRuns(body.task.id))).not.toContain(marker);
    expect(JSON.stringify(activityBodies(desk, body.task.id))).not.toContain(marker);
    expect(eventSummary(desk, body.event.id).updated?.startStatus).toBe("failed");
    expect(activityBodies(desk, body.task.id)).toEqual([eventSummary(desk, body.event.id).summaryText]);
    const task = desk.store.tasks.getTask(body.task.id)!;
    expect(task.workflow_state).toBe("failed");
    expect(task.status).toBe("blocked");
  });

  it("suspends synchronously when host is offline, preserves run token, and settles started after reconnect", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const templateId = await makeTemplate(desk, auth, [{ name: "执行", position: 0 }]);
    const projectId = await makeProject(desk, auth, { connectionId, defaultTemplateId: templateId });
    const secret = ["hook", "offline", "sig"].join("-");
    const sourceId = await makeEventSource(desk, auth, secret, projectId, templateId);

    await desk.bridge.unwatch(connectionId);

    const raw = JSON.stringify({ externalKey: "async-offline-1", eventType: "issue.opened", title: "离线入站" });
    const res = await hook(desk, sourceId, raw, { "x-folio-signature-256": sign(secret, raw), "x-folio-delivery": "async-offline-1" });
    expect(res.status).toBe(200);
    const body = await res.json() as { event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };
    expect(body.event.startStatus).toBe("launching");
    expect(body.event.error).toBeNull();
    expect(body.task.workflowState).toBe("blocked");

    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(body.task.id)!.current_run_id!)!;
    expect(run.status).toBe("starting");
    expect(run.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.activeRunTokens(run.id)).toHaveLength(1);
    expect(session.creates).toHaveLength(0);

    expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    await desk.bridge.drain();
    await flushMicrotasks();

    expect(session.creates).toHaveLength(1);
    expect({
      eventStatus: desk.store.events.getExternalEvent(body.event.id)?.start_status,
      runStatus: desk.store.runs.getStageRun(run.id)?.status,
      unreachableAt: desk.store.runs.getStageRun(run.id)?.paseo_unreachable_at,
      workflowState: desk.store.tasks.getTask(body.task.id)?.workflow_state,
    }).toEqual({
      eventStatus: "started",
      runStatus: "running",
      unreachableAt: null,
      workflowState: "running",
    });
  });

  it("handles queued slots, immediately-due delay non-blockingly, stage_env_missing synchronously, and close during launching", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);

    // 1. Concurrency slot full -> immediate queued
    const agentTemplate = await makeTemplate(desk, auth, [{ name: "执行", position: 0 }]);
    const limitedProject = await makeProject(desk, auth, { connectionId, maxConcurrency: 1, defaultTemplateId: agentTemplate });
    const first = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "slot-1", deliveryId: "slot-1",
      eventType: "issue.opened", title: "占槽", projectId: limitedProject, autoStart: true,
    });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { event: { startStatus: string } }).event.startStatus).toBe("launching");
    await desk.bridge.drain();
    const second = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "slot-2", deliveryId: "slot-2",
      eventType: "issue.opened", title: "排队", projectId: limitedProject, autoStart: true,
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as { event: { startStatus: string } }).event.startStatus).toBe("queued");

    // 2. Human-only and future delay stages return immediate started; immediately-due delay
    // followed by a gated agent returns non-blockingly (launching) without creating the agent yet.
    const humanTemplate = await makeTemplate(desk, auth, [{ name: "人工验收", kind: "human_only", position: 0 }]);
    const humanProject = await makeProject(desk, auth, { connectionId, defaultTemplateId: humanTemplate });
    const humanRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "human-first", deliveryId: "human-first",
      eventType: "issue.opened", title: "人工首阶段", projectId: humanProject, autoStart: true,
    });
    expect(humanRes.status).toBe(200);
    expect(((await humanRes.json()) as { event: { startStatus: string } }).event.startStatus).toBe("started");

    const futureDelayTemplate = await makeTemplate(desk, auth, [{ name: "稍后继续", kind: "delay", position: 0, delaySeconds: 60 }]);
    const futureDelayProject = await makeProject(desk, auth, { connectionId, defaultTemplateId: futureDelayTemplate });
    const futureDelayRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "delay-60", deliveryId: "delay-60",
      eventType: "issue.opened", title: "延时等待", projectId: futureDelayProject, autoStart: true,
    });
    expect(futureDelayRes.status).toBe(200);
    expect(((await futureDelayRes.json()) as { event: { startStatus: string } }).event.startStatus).toBe("started");

    const delayTemplate = await makeTemplate(desk, auth, [
      { name: "立刻继续", kind: "delay", position: 0, waitUntil: "2020-01-01T00:00:00.000Z", autoAdvance: true },
      { name: "后续执行", kind: "agent", position: 1 },
    ]);
    const openProject = await makeProject(desk, auth, { connectionId, defaultTemplateId: delayTemplate });
    const delayGate = Promise.withResolvers<void>();
    session.createGate = delayGate.promise;
    const createsBeforeDelay = session.creates.length;
    const delayRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "delay-0", deliveryId: "delay-0",
      eventType: "issue.opened", title: "零秒等待", projectId: openProject, autoStart: true,
    });
    expect(delayRes.status).toBe(200);
    const delayBody = await delayRes.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(delayBody.event.startStatus).toBe("launching");
    expect(session.creates.length - createsBeforeDelay).toBe(0);
    delayGate.resolve();
    await desk.bridge.drain();
    expect(session.creates.length - createsBeforeDelay).toBe(1);
    expect(desk.store.events.getExternalEvent(delayBody.event.id)?.start_status).toBe("started");
    session.createGate = null;

    // 3. Missing stage environment -> synchronous failed, task kept
    const missingEnvProject = await makeProject(desk, auth, { connectionId: null, cwd: "", defaultTemplateId: agentTemplate });
    const missingRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "missing-env", deliveryId: "missing-env",
      eventType: "issue.opened", title: "缺环境", projectId: missingEnvProject, autoStart: true,
    });
    expect(missingRes.status).toBe(200);
    const missingBody = await missingRes.json() as { event: { id: string; startStatus: string; error: string | null }; task: { id: string } };
    expect(missingBody.event.startStatus).toBe("failed");
    expect(missingBody.event.error).toBeTruthy();
    expect(desk.store.tasks.getTask(missingBody.task.id)).toBeTruthy();

    // 4. Close task while launching -> failed("任务已关闭。"), not overwritten when create resolves
    const closeGate = Promise.withResolvers<void>();
    session.createGate = closeGate.promise;
    const closeProject = await makeProject(desk, auth, { connectionId, defaultTemplateId: agentTemplate });
    const closeIngest = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "close-mid", deliveryId: "close-mid",
      eventType: "issue.opened", title: "启动中关闭", projectId: closeProject, autoStart: true,
    });
    expect(closeIngest.status).toBe(200);
    const closeBody = await closeIngest.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(closeBody.event.startStatus).toBe("launching");
    const closed = await human(desk, auth, "POST", `/api/tasks/${closeBody.task.id}/close`, {
      reason: "不需要了",
      expectedRunId: desk.store.tasks.getTask(closeBody.task.id)?.current_run_id ?? null,
    });
    expect(closed.status).toBe(200);
    expect(desk.store.events.getExternalEvent(closeBody.event.id)).toMatchObject({
      start_status: "failed",
      error: "任务已关闭。",
    });
    closeGate.resolve();
    await desk.bridge.drain();
    expect(desk.store.events.getExternalEvent(closeBody.event.id)).toMatchObject({
      start_status: "failed",
      error: "任务已关闭。",
    });
  });

  it("closes cleanly while an external event createGate is held without logging post-close errors", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const templateId = await makeTemplate(desk, auth, [{ name: "执行", position: 0 }]);
    const projectId = await makeProject(desk, auth, { connectionId, defaultTemplateId: templateId });

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const res = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "shutdown-1", deliveryId: "shutdown-1",
      eventType: "issue.opened", title: "停机测试", projectId, autoStart: true,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { event: { startStatus: string } }).event.startStatus).toBe("launching");

    const errors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await desk.close();
      opened.pop();
      gate.resolve();
      await flushMicrotasks();
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      gate.resolve();
    }
  });
});
