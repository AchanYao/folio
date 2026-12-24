import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { needsRemoteTaskStartEnv } from "../server/domain/task-env.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
});

async function bootFlow(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-evt-zeroconf-"));
  session.serverId = "srv_test";
  session.catalog = {
    providers: [{ id: "codex", label: "Codex", enabled: true, status: "ok", modes: [], models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }] }],
    profiles: [{ id: "prof_1", name: "Default", provider: "codex", model: "gpt-5", modeId: null, thinkingOptionId: null }],
    projects: [{ id: "p1", name: "Folio Tasks", rootPath: "/home/dev/.folio/tasks", kind: "non_git" }],
    workspaces: [{ id: "w1", cwd: "/home/dev/.folio/tasks", title: "Folio Tasks" }],
  };
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const wrapped = { ...desk, root, passphrase };
  opened.push(wrapped);
  return wrapped;
}

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "远端主机", url: "ws://127.0.0.1:6767/ws" }),
  }));
  const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
  await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }));
  return connectionId;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
}

describe("zero-config external event remote env deferral", () => {
  it("returns 200 pending immediately for zero-config default dispatch while catalogGate is held and settles started", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    await connect(desk, auth);

    const secret = ["hook", "zeroconf", "sig"].join("-");
    const srcRes = await desk.app.request("http://localhost/api/event-sources", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "默认分发事件源",
        sourceType: "generic",
        webhookSecret: secret,
        defaultProjectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    const sourceId = ((await srcRes.json()) as { source: { id: string } }).source.id;

    const gate = Promise.withResolvers<void>();
    session.catalogGates.push(gate.promise);
    const raw = JSON.stringify({ externalKey: "zc-1", eventType: "issue.opened", title: "零配置回调" });
    const hookRes = await desk.app.request(`http://localhost/api/hooks/events/${sourceId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-folio-signature-256": sign(secret, raw),
        "x-folio-delivery": "zc-1",
      },
      body: raw,
    });
    expect(hookRes.status).toBe(200);
    const body = await hookRes.json() as { status: string; event: { id: string; startStatus: string; error: string | null }; task: { id: string; workflowState: string } };
    expect(body.status).toBe("processed");
    expect(body.event.startStatus).toBe("pending");
    expect(body.event.error).toBeNull();
    expect(body.task.workflowState).toBe("idle");
    expect(desk.store.events.getExternalEvent(body.event.id)?.start_status).toBe("pending");
    expect(session.creates).toHaveLength(0);

    // /events/ingest also returns pending immediately without waiting on catalogGate
    const gate2 = Promise.withResolvers<void>();
    session.catalogGates.push(gate2.promise);
    const ingestRes = await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-2",
        deliveryId: "zc-2",
        eventType: "issue.opened",
        title: "入站零配置",
        projectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    expect(ingestRes.status).toBe(200);
    const body2 = await ingestRes.json() as { event: { id: string; startStatus: string }; task: { id: string; workflowState: string } };
    expect(body2.event.startStatus).toBe("pending");
    expect(body2.task.workflowState).toBe("idle");

    gate.resolve();
    gate2.resolve();
    await desk.bridge.drain();
    await flushMicrotasks();

    for (const item of [body, body2]) {
      const saved = desk.store.events.getExternalEvent(item.event.id)!;
      expect(saved.start_status).toBe("started");
      expect(saved.error).toBeNull();
      const summary = JSON.parse(saved.run_summary_json ?? "{}") as { summaryText: string; updated?: { startStatus?: string } };
      expect(summary.updated?.startStatus).toBe("started");
      const actBodies = (desk.store.db.prepare("SELECT body FROM activity WHERE task_id = ? AND kind = 'event_ingested'").all(item.task.id) as Array<{ body: string }>).map((r) => r.body);
      expect(actBodies).toEqual([summary.summaryText]);
    }
  });

  it("defers template-less direct run missing cached catalog models and detects explicit env accurately", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);

    // Clear any cached model catalog for the connection
    desk.store.db.prepare("DELETE FROM connection_model_catalogs WHERE connection_id = ?").run(connectionId);

    const projRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "直跑无缓存", defaultConnectionId: connectionId, defaultCwd: "/work/direct" }),
    }));
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const gate = Promise.withResolvers<void>();
    session.catalogGates.push(gate.promise);
    const res = await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-direct-1",
        deliveryId: "zc-direct-1",
        eventType: "issue.opened",
        title: "直跑异步探测",
        projectId,
        autoStart: true,
      }),
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as { event: { id: string; startStatus: string }; task: { id: string; workflowState: string } };
    expect(body.event.startStatus).toBe("pending");
    expect(body.task.workflowState).toBe("idle");

    gate.resolve();
    await desk.bridge.drain();
    await flushMicrotasks();

    expect(desk.store.events.getExternalEvent(body.event.id)?.start_status).toBe("started");
    // Now catalog is cached with enabled models & profiles -> needsRemoteTaskStartEnv is false for a new idle task
    const cachedTaskId = "tsk_cached_check";
    const now = new Date().toISOString();
    desk.store.tasks.insertTask(buildTaskRow({
      id: cachedTaskId,
      project_id: projectId,
      title: "Cached check",
      owner_name: "人",
      reviewer_name: "人",
      workflow_state: "idle",
      created_at: now,
      updated_at: now,
    }));
    expect(needsRemoteTaskStartEnv(desk.store, cachedTaskId)).toBe(false);
  });

  it("handles failure redaction, close-while-pending, concurrent manual start, and clean shutdown", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    await connect(desk, auth);

    // 1. Failure with redacted error
    const savedCatalog = session.catalog;
    const marker = ["ZeroConf", "Secret", "99"].join("");
    const failGate = Promise.withResolvers<void>();
    session.catalogGates.push(failGate.promise);
    session.catalogResults.push(new Error(`upstream ${["desk", "_", marker].join("")}`));
    session.defaultTaskDirectoryPath = null;
    session.catalog = { providers: [], profiles: [], projects: [], workspaces: [] };
    const failRes = await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-fail",
        deliveryId: "zc-fail",
        eventType: "issue.opened",
        title: "零配置失败",
        projectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    const failBody = await failRes.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(failBody.event.startStatus).toBe("pending");
    failGate.resolve();
    await desk.bridge.drain();
    await flushMicrotasks();
    const failSaved = desk.store.events.getExternalEvent(failBody.event.id)!;
    expect(failSaved.start_status).toBe("failed");
    expect(failSaved.error).toBeTruthy();
    expect(JSON.stringify(failSaved)).not.toContain(marker);
    session.catalog = savedCatalog;

    // 2. Close task while catalogGate is held -> preserves "任务已关闭。"
    const closeGate = Promise.withResolvers<void>();
    session.catalogGates.push(closeGate.promise);
    const closeRes = await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-close",
        deliveryId: "zc-close",
        eventType: "issue.opened",
        title: "等待中关闭",
        projectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    const closeBody = await closeRes.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(closeBody.event.startStatus).toBe("pending");
    const closed = await desk.app.request(`http://localhost/api/tasks/${closeBody.task.id}/close`, authed(auth, {
      method: "POST",
      body: JSON.stringify({ reason: "取消", expectedRunId: null }),
    }));
    expect(closed.status).toBe(200);
    closeGate.resolve();
    await desk.bridge.drain();
    await flushMicrotasks();
    expect(desk.store.events.getExternalEvent(closeBody.event.id)).toMatchObject({
      start_status: "failed",
      error: "任务已关闭。",
    });

    // 2b. Concurrent manual start while catalogGate is held -> background start settles via classifyStart
    const raceGate = Promise.withResolvers<void>();
    session.catalogGates.push(raceGate.promise);
    const raceRes = await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-race",
        deliveryId: "zc-race",
        eventType: "issue.opened",
        title: "并发人工启动",
        projectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    const raceBody = await raceRes.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(raceBody.event.startStatus).toBe("pending");
    const manualStart = await desk.app.request(`http://localhost/api/tasks/${raceBody.task.id}/start`, authed(auth, {
      method: "POST",
      body: "{}",
    }));
    expect(manualStart.status).toBe(200);
    raceGate.resolve();
    await desk.bridge.drain();
    await flushMicrotasks();
    expect(["launching", "started", "queued"]).toContain(desk.store.events.getExternalEvent(raceBody.event.id)?.start_status);

    // 3. Shutdown while catalogGate is held -> zero console.error
    const stopGate = Promise.withResolvers<void>();
    session.catalogGates.push(stopGate.promise);
    await desk.app.request("http://localhost/api/events/ingest", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        sourceType: "generic",
        externalKey: "zc-stop",
        deliveryId: "zc-stop",
        eventType: "issue.opened",
        title: "停机测试",
        projectId: DEFAULT_PROJECT_ID,
        autoStart: true,
      }),
    }));
    const errors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await desk.close();
      opened.pop();
      stopGate.resolve();
      await flushMicrotasks();
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      stopGate.resolve();
    }
  });
});
