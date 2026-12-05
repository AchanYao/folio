import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { DeskStore } from "../server/db.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { WorkflowEngine } from "../server/domain/workflow.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { finishFromWait } from "../server/paseo/official.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const SECRET = "my-plain-secret-9981";
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow M2 final close", () => {
  it("keeps a completed workflow done when a title PATCH was already reading its body", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "终审竞态", null, 0);
    const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
    const taskId = await makeTask(desk, auth, project, "旧标题", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const gate = heldBody(JSON.stringify({ title: "只改标题" }));
    const pending = desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth, streamInit("PATCH", gate.stream)));
    await gate.pulled;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.getTask(taskId)?.current_run_id })).status).toBe(200);
    gate.release();
    const patched = await pending;
    expect(patched.status).toBe(200);
    const row = desk.store.getTask(taskId);
    expect(row?.status).toBe("done");
    expect(row?.workflow_state).toBe("completed");
    expect(row?.title).toBe("只改标题");
  });

  it("does not let client progress overwrite an accept that landed while the body was reading", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const minted = await json(desk, auth, "POST", "/api/tokens", { name: "旧工人" });
    expect(minted.status).toBe(201);
    const secret = ((await minted.json()) as { secret: string }).secret;
    const project = await makeProject(desk, auth, "旧身份", null, 0);
    const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
    const taskId = await makeTask(desk, auth, project, "会被验收", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const progressGate = heldBody(JSON.stringify({ note: "还在写进度" }));
    const pendingProgress = desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/progress`, {
      ...streamInit("POST", progressGate.stream),
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    });
    await progressGate.pulled;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.getTask(taskId)?.current_run_id })).status).toBe(200);
    progressGate.release();
    expect((await pendingProgress).status).toBe(409);
    expect(desk.store.getTask(taskId)?.status).toBe("done");
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("completed");
  });

  it.each([false, true])("parks at a stage boundary on an inbound block (legacy Done status: %s)", async (legacyDone) => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "依赖", null, 0);
    const upstream = await makeTask(desk, auth, project, "上游还在 backlog", null);
    const templateId = await makeTemplate(desk, auth, [
      stage("第一段", "human_only", 0, []),
      stage("第二段", "human_only", 1, []),
    ]);
    const taskId = await makeTask(desk, auth, project, "下游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const before = desk.store.getTask(taskId);
    const first = before?.current_stage_id ?? "";
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: taskId,
      relation: "blocks",
    })).status).toBe(201);
    // Older rows can still report Done while an unfinished stage is active.
    if (legacyDone) desk.store.updateTask(taskId, { status: "done", updated_at: before!.updated_at });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first}/approve`, {
      summary: "第一段过了",
      expectedRunId: before?.current_run_id,
    })).status).toBe(200);
    const parked = desk.store.getTask(taskId);
    const second = desk.store.listTaskStages(taskId).find((item) => item.position === 1);
    expect(parked).toMatchObject({ workflow_state: "waiting_dependencies", status: legacyDone ? "backlog" : "in_progress", current_run_id: null });
    expect(parked?.current_stage_id).toBe(second?.id);
    expect(desk.store.listStageRuns(taskId).some((run) => run.task_stage_id === second?.id && run.status === "waiting_human")).toBe(false);
    expect(desk.store.getTask(upstream)?.status).toBe("backlog");
    expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
    await until(() => desk.store.getTask(taskId)?.workflow_state === "waiting_human");
    const unlocked = desk.store.getTask(taskId);
    expect(unlocked?.current_stage_id).toBe(second?.id);
    expect(desk.store.getStageRun(unlocked?.current_run_id ?? "")?.status).toBe("waiting_human");
  });

  it.each([false, true])("moves a queued slot claim to waiting_dependencies when an inbound block appears (legacy Done status: %s)", async (legacyDone) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "槽位依赖", connectionId, 1);
    const holderTemplate = await makeTemplate(desk, auth, [stage("占槽", "agent", 0, ["omp/viate/grok-4.7"])]);
    const queuedTemplate = await makeTemplate(desk, auth, [
      stage("人工", "human_only", 0, []),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const holder = await makeTask(desk, auth, project, "占槽", holderTemplate);
    const queued = await makeTask(desk, auth, project, "排队", queuedTemplate);
    const upstream = await makeTask(desk, auth, project, "迟到的上游", null);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    const before = desk.store.getTask(queued)!;
    const human = before.current_stage_id ?? "";
    if (legacyDone) desk.store.updateTask(queued, { status: "done", updated_at: before.updated_at });
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/stages/${human}/approve`, {
      summary: "进人审后的代理阶段",
      expectedRunId: desk.store.getTask(queued)?.current_run_id,
    })).status).toBe(200);
    expect(desk.store.getTask(queued)).toMatchObject({ workflow_state: "waiting_slot", status: legacyDone ? "backlog" : "in_progress" });
    expect(desk.store.listStageRuns(queued).some((run) => run.status === "starting")).toBe(true);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: queued,
      relation: "blocks",
    })).status).toBe(201);
    const running = desk.store.listStageRuns(holder)[0];
    await desk.engine.deliverStage(holder, running?.id ?? "", { kind: "agent", name: "占槽 #1", stageRunId: running?.id }, { summary: "让出槽" });
    expect(desk.store.getTask(queued)?.workflow_state).toBe("waiting_dependencies");
    expect(desk.store.listStageRuns(queued).some((run) => run.status === "starting" || run.status === "running")).toBe(false);
  });

  it("rejects direct start of an idle legacy Done task without changing the terminal record", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "Legacy completion", null, 1);
    const template = await makeTemplate(desk, auth, [stage("验收", "human_only", 0, [])]);
    const id = await makeTask(desk, auth, project, "旧完成边界", template);
    desk.store.updateTask(id, { status: "done", updated_at: desk.store.getTask(id)!.updated_at });
    const before = desk.store.getTask(id);
    expect(before).toMatchObject({ status: "done", workflow_state: "idle", current_run_id: null });

    const response = await json(desk, auth, "POST", `/api/tasks/${id}/start`, {});

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "already_done" } });
    expect(desk.store.getTask(id)).toEqual(before);
    expect(desk.store.listStageRuns(id)).toEqual([]);
  });

  it("queues a legacy Done task after its dependency clears, then starts it once in FIFO order", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "FIFO", await connect(desk, auth, null), 1);
    const template = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const holder = await makeTask(desk, auth, project, "占槽", template);
    const upstream = await makeTask(desk, auth, project, "等待的上游", null);
    const legacy = await makeTask(desk, auth, project, "旧完成边界", template);
    const next = await makeTask(desk, auth, project, "稍后排入", template);
    // Make FIFO independent of the test clock's timestamp resolution.
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", legacy);
    const actor = { kind: "human", name: "Owner" } as const;
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: legacy, relation: "blocks",
    })).status).toBe(201);
    for (const id of [holder, legacy, next]) await desk.engine.startWorkflow(id, actor);
    expect(desk.store.getTask(legacy)).toMatchObject({ status: "backlog", workflow_state: "waiting_dependencies", current_run_id: null });
    expect(desk.store.listStageRuns(legacy)).toEqual([]);
    // Older rows can be marked Done even though a workflow is already waiting.
    desk.store.updateTask(legacy, { status: "done", updated_at: desk.store.getTask(legacy)!.updated_at });
    expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
    await until(() => desk.store.getTask(legacy)?.workflow_state === "waiting_slot");
    expect(desk.store.getTask(legacy)).toMatchObject({ status: "backlog", workflow_state: "waiting_slot", current_run_id: null });
    expect(desk.store.listStageRuns(legacy)).toEqual([]);
    expect(desk.store.getTask(next)).toMatchObject({ status: "backlog", workflow_state: "waiting_slot" });
    expect(session.creates).toHaveLength(1);

    const release = async (id: string) => {
      const runId = desk.store.getTask(id)!.current_run_id!;
      await desk.engine.deliverStage(id, runId, { kind: "agent", name: "开发", stageRunId: runId }, { summary: "让出槽" });
    };
    await release(holder);
    expect(desk.store.getTask(legacy)).toMatchObject({ status: "in_progress", workflow_state: "running" });
    expect(desk.store.getTask(next)?.workflow_state).toBe("waiting_slot");
    await release(legacy);
    expect(desk.store.getTask(next)).toMatchObject({ status: "in_progress", workflow_state: "running" });
    expect(desk.store.listStageRuns(legacy)).toMatchObject([{ attempt: 1, status: "delivered" }]);
    expect(session.creates).toHaveLength(3);
  });

  it("rejects back into one transaction so a later transaction failure still leaves the target run", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "打回原子", null, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("第一段", "human_only", 0, []),
      stage("第二段", "human_only", 1, []),
    ]);
    const taskId = await makeTask(desk, auth, project, "打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const first = desk.store.listTaskStages(taskId)[0];
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first?.id}/approve`, {
      summary: "过",
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    })).status).toBe(200);
    const current = desk.store.getTask(taskId);
    let calls = 0;
    const original = desk.store.transaction.bind(desk.store);
    desk.store.transaction = (<T>(fn: () => T): T => {
      calls += 1;
      if (calls > 1) throw new Error("second transaction");
      return original(fn);
    }) as typeof desk.store.transaction;
    try {
      await expect(desk.engine.rejectStage(taskId, first?.id ?? "", { kind: "human", name: "负责人" }, {
        reason: "重来",
        expectedRunId: current?.current_run_id ?? undefined,
      })).rejects.toThrow("second transaction");
    } finally {
      desk.store.transaction = original;
    }
    const saved = desk.store.getTask(taskId);
    const reopened = saved?.current_run_id ? desk.store.getStageRun(saved.current_run_id) : null;
    expect(reopened?.status).toBe("waiting_human");
    expect(reopened?.task_stage_id).toBe(first?.id);
  });

  it("adopts the labeled attempt instead of an earlier same-title agent, and does not rebuild when the directory read fails", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "认领", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "同名两次", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const oldAgent = session.agents[0];
    const first = desk.store.getTask(taskId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${first?.current_stage_id}/reject`, {
      reason: "再来一次",
      expectedRunId: first?.current_run_id,
    })).status).toBe(200);
    const exact = session.agents.at(-1);
    const currentToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
    expect(exact?.id).not.toBe(oldAgent?.id);
    expect(exact?.title).toBe(oldAgent?.title);
    expect(exact?.labels?.["folio.run_id"]).toBe(runId);
    await desk.engine.close();
    desk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(runId);
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine.start();
      expect(desk.store.getStageRun(runId)?.paseo_agent_id).toBe(exact?.id);
      expect(desk.store.getStageRun(runId)?.status).toBe("running");
      const delivered = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
        method: "POST",
        headers: { authorization: `Bearer ${currentToken}`, "content-type": "application/json" },
        body: JSON.stringify({ summary: "原令牌交付" }),
      });
      expect(delivered.status).toBe(200);
    } finally {
      await engine.close();
    }

    const broken = new FakeSession();
    broken.holdWaits = true;
    broken.failList = new Error("directory unavailable");
    const brokenDesk = await boot(broken);
    const brokenAuth = await login(brokenDesk.app, brokenDesk.passphrase);
    const brokenConnection = await connect(brokenDesk, brokenAuth, null);
    const brokenProject = await makeProject(brokenDesk, brokenAuth, "目录故障", brokenConnection, 0);
    const brokenTemplate = await makeTemplate(brokenDesk, brokenAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const brokenTask = await makeTask(brokenDesk, brokenAuth, brokenProject, "查不到目录", brokenTemplate);
    expect((await json(brokenDesk, brokenAuth, "POST", `/api/tasks/${brokenTask}/start`, {})).status).toBe(200);
    const brokenRun = brokenDesk.store.listStageRuns(brokenTask)[0];
    const brokenToken = broken.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    await brokenDesk.engine.close();
    brokenDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(brokenRun?.id);
    broken.agents = [sampleAgent({ ...(broken.agents[0] ?? sampleAgent()), labels: { "folio.run_id": brokenRun?.id ?? "" } })];
    const brokenEngine = new WorkflowEngine(brokenDesk.store, brokenDesk.bridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await brokenEngine.start();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(broken.creates).toHaveLength(1);
      expect(brokenDesk.store.getStageRun(brokenRun?.id ?? "")?.status).toBe("starting");
      expect(brokenDesk.store.findRunTokenByHash(hashToken(brokenToken))?.revoked_at).toBeNull();
    } finally {
      await brokenEngine.close();
    }
  });

  it("keeps watch_enabled when the startup handshake times out so a running attempt stays deferred", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "慢握手", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "不要立刻失败", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.listStageRuns(taskId)[0]?.id ?? "";
    await desk.engine.close();
    await desk.bridge.shutdown();
    const timingOut = new FakeSession();
    timingOut.failConnect = new Error("Connection timed out");
    const bridge = new PaseoBridge(desk.store, desk.secrets, () => timingOut);
    await bridge.restoreWatches();
    expect(desk.store.getConnection(connectionId)?.watch_enabled).toBe(1);
    const engine = new WorkflowEngine(desk.store, bridge, "http://folio.test", 30, { timerPollMs: 0, connectionGraceMs: 60_000 });
    try {
      await engine.start();
      expect(desk.store.getStageRun(runId)?.status).toBe("running");
      expect(desk.store.getTask(taskId)?.workflow_state).not.toBe("failed");
    } finally {
      await engine.close();
      await bridge.shutdown();
    }
  });

  it("merges two deliveries from two WAL connections onto one task", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "双连接", null, 0);
    const second = new DeskStore(path.join(desk.root, "desk", "desk.sqlite"));
    desk.store.db.pragma("busy_timeout = 30");
    second.db.pragma("busy_timeout = 30");
    const plan = {
      sourceId: null,
      sourceType: "jira",
      externalKey: "KEY",
      deliveryId: "first",
      eventType: "issue.opened",
      title: "同一张外部单",
      body: "",
      externalUrl: "",
      author: "",
      labels: [] as string[],
      priority: null,
      projectId: project,
      templateId: null,
      autoStart: false,
      payload: {},
    };
    const lookup = desk.store.findTaskByExternalIdentity.bind(desk.store);
    let race: Promise<unknown> | undefined;
    desk.store.findTaskByExternalIdentity = (...args: Parameters<DeskStore["findTaskByExternalIdentity"]>) => {
      const found = lookup(...args);
      race ??= ingestExternalEvent(second, desk.engine, { ...plan, deliveryId: "second" });
      return found;
    };
    try {
      const [first, winner] = await Promise.allSettled([
        ingestExternalEvent(desk.store, desk.engine, plan),
        Promise.resolve().then(() => {
          if (!race) throw new Error("second ingest was not started");
          return race;
        }),
      ]);
      expect(first.status).toBe("fulfilled");
      expect(winner.status).toBe("fulfilled");
      if (first.status === "fulfilled") expect(first.value.status).toBe("processed");
      if (winner.status === "fulfilled") {
        const value = winner.value;
        if (!value || typeof value !== "object" || !("status" in value)) throw new Error("missing ingest status");
        expect(value.status).toBe("processed");
      }
      expect(desk.store.listExternalEvents({ limit: 10 })).toHaveLength(2);
      expect(desk.store.listTasks({ projectId: project })).toHaveLength(1);
    } finally {
      second.close();
    }
  });

  it("redacts a known connection secret from 429 fallback history, prompts, activity, and catalog errors", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, SECRET);
    const project = await makeProject(desk, auth, "脱敏", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/model-a", "omp/model-b"])]);
    const taskId = await makeTask(desk, auth, project, "限流", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "error", error: `429 rate limit ${SECRET}`, lastMessage: `尾输出 ${SECRET}` });
    await until(() => (desk.store.listStageRuns(taskId)[0]?.candidate_index ?? 0) >= 1);
    const run = desk.store.listStageRuns(taskId)[0];
    const detail = await load(desk, auth, taskId);
    const activity = desk.store.listActivity(taskId).map((row) => row.body).join("\n");
    const continuation = session.sends.map((item) => item.text).join("\n");
    const spawned = session.creates.map((item) => item.options.prompt).join("\n");
    expect(run?.fallback_history_json ?? "").not.toContain(SECRET);
    expect(run?.last_message ?? "").not.toContain(SECRET);
    expect(JSON.stringify(detail.runs)).not.toContain(SECRET);
    expect(activity).not.toContain(SECRET);
    expect(`${continuation}\n${spawned}`).not.toContain(SECRET);
    expect(continuation.length + spawned.length).toBeGreaterThan(0);
    session.catalog = {
      providers: [{
        id: "omp",
        label: "omp",
        enabled: false,
        status: `unavailable ${SECRET}`,
        error: SECRET,
        message: `provider ${SECRET}`,
        modes: [],
        models: [],
      }],
      workspaces: [],
    };
    const catalog = await json(desk, auth, "GET", `/api/connections/${connectionId}/catalog`, {});
    expect(catalog.status).toBe(200);
    const body = await catalog.json() as { providers: Array<{ status: string; error?: string; message?: string }> };
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body.providers[0]?.error).toBe("[REDACTED]");
  });

  it("does not consume the same turn's 429 a second time when waitForFinish arrives after the subscription", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "双通道", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/one", "omp/two", "omp/three"])]);
    const taskId = await makeTask(desk, auth, project, "旧回合", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const remote = session.agents[0];
    if (!remote) throw new Error("missing agent");
    remote.status = "error";
    remote.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    remote.updatedAt = "2026-11-23T00:00:01.000Z";
    remote.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => (desk.store.listStageRuns(taskId)[0]?.candidate_index ?? 0) === 1);
    session.releaseWait({ status: "timeout", error: null, lastMessage: null });
    const late = finishFromWait({
      status: "idle",
      error: null,
      lastMessage: null,
      final: {
        id: remote.id,
        status: "error",
        lastError: "429 rate limit",
        updatedAt: "2026-11-23T00:00:01.000Z",
        activeTurn: { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" },
      },
    });
    session.releaseWait(late);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(desk.store.listStageRuns(taskId)[0]?.candidate_index).toBe(1);
    expect(late.turnId).toBe("turn-1");
  });

  it("returns from cold start while the first remote create is hung, and still starts the next event and due timer", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "冷启动", connectionId, 0);
    const agentTemplate = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const timerTemplate = await makeTemplate(desk, auth, [delayStage("等待", 0, 30)]);
    const due = await makeTask(desk, auth, project, "到期", timerTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${due}/start`, {})).status).toBe(200);
    desk.store.db.prepare("UPDATE stage_runs SET wake_at = ? WHERE task_id = ?").run("2001-01-01T00:00:00.000Z", due);
    const pendingA = await makeTask(desk, auth, project, "事件甲", agentTemplate);
    const pendingB = await makeTask(desk, auth, project, "事件乙", agentTemplate);
    for (const [id, task, at] of [["evt_cold_a", pendingA, "2001-01-01T00:00:00.000Z"], ["evt_cold_b", pendingB, "2001-01-01T00:00:01.000Z"]] as const) {
      desk.store.insertExternalEvent({
        id,
        source_id: null,
        source_namespace: "direct:generic",
        source_type: "generic",
        external_key: id,
        delivery_id: id,
        event_type: "opened",
        title: id,
        body: "",
        external_url: "",
        author: "",
        labels_json: "[]",
        payload_json: "{}",
        task_id: task,
        status: "processed",
        start_status: "pending",
        error: null,
        created_at: at,
      });
    }
    await desk.engine.close();
    let releaseCreate = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const engine = new WorkflowEngine(desk.store, desk.bridge, "http://folio.test", 30, { timerPollMs: 20 });
    try {
      await engine.start();
      expect(desk.store.getExternalEvent("evt_cold_a")?.start_status).not.toBe("pending");
      expect(desk.store.getExternalEvent("evt_cold_b")?.start_status).not.toBe("pending");
      expect(desk.store.getTask(pendingB)?.workflow_state).not.toBe("idle");
      expect(desk.store.listStageRuns(due)[0]?.status).toBe("delivered");
    } finally {
      releaseCreate();
      await engine.close();
    }
  });

  it("serves scoped stdio tools and a machine-readable template schema", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, null);
    const project = await makeProject(desk, auth, "stdio", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "阶段令牌", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const minted = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
    const admin = ((await minted.json()) as { secret: string }).secret;
    const listed = await mcp(desk, admin, "tools/list", {});
    const tools = ((listed.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools);
    const updateTemplate = tools.find((tool) => tool.name === "update_template");
    const updateProject = tools.find((tool) => tool.name === "update_project");
    const approve = tools.find((tool) => tool.name === "approve_stage");
    const reject = tools.find((tool) => tool.name === "reject_stage");
    const createTemplate = tools.find((tool) => tool.name === "create_template");
    expect(JSON.stringify(updateTemplate?.inputSchema)).toContain("templateId");
    expect(JSON.stringify(updateTemplate?.inputSchema)).not.toMatch(/anyOf|oneOf/);
    expect(JSON.stringify(updateProject?.inputSchema)).not.toMatch(/anyOf|oneOf/);
    expect(tools.some((tool) => tool.name === "upload_attachment")).toBe(false);
    expect(approve?.inputSchema.properties).toMatchObject({ expectedRunId: expect.anything() });
    expect(reject?.inputSchema.properties).toMatchObject({ expectedRunId: expect.anything() });
    const stageSchema = JSON.stringify((createTemplate?.inputSchema.properties as { stages?: unknown }).stages);
    expect(stageSchema).toContain("connectionId");
    expect(stageSchema).toContain("cwd");
    expect(stageSchema).toContain("modelCandidates");
    expect(stageSchema).toContain("thinkingOptionId");
    const renamed = await mcp(desk, admin, "tools/call", {
      name: "update_template",
      arguments: { templateId, name: "改过的模板" },
    });
    expect(renamed.result && (renamed.result as { isError?: boolean }).isError).not.toBe(true);
    expect(JSON.stringify(renamed.result)).toContain("改过的模板");

    const server = serve({ fetch: desk.app.fetch, hostname: "127.0.0.1", port: 0 });
    try {
      if (!server.listening) await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const live = spawn(process.execPath, ["--import", "tsx", "cli/mcp.ts"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`,
          FOLIO_TOKEN: runToken,
          DESK_URL: "http://127.0.0.1:1",
          DESK_TOKEN: "unused",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      try {
        const lines = createInterface({ input: live.stdout });
        let id = 0;
        const call = async (method: string, params?: unknown) => {
          const pending = once(lines, "line");
          live.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: method === "notifications/initialized" ? undefined : ++id, method, params })}\n`);
          if (method === "notifications/initialized") return null;
          return JSON.parse(String((await pending)[0])) as {
            result?: { tools?: Array<{ name: string; inputSchema?: { required?: string[] } }>; isError?: boolean; content?: Array<{ text?: string }> };
          };
        };
        expect((await call("initialize", { protocolVersion: "2025-03-26" }))?.result).toBeTruthy();
        await call("notifications/initialized");
        const advertised = (await call("tools/list"))?.result?.tools ?? [];
        expect(advertised.map((tool) => tool.name)).not.toContain("submit_for_review");
        expect(advertised.find((tool) => tool.name === "add_artifact")?.inputSchema?.required ?? []).not.toContain("taskId");
        const artifact = await call("tools/call", { name: "add_artifact", arguments: { label: "stdio artifact", href: "https://example.test/artifact" } });
        expect(artifact?.result?.isError).not.toBe(true);
      } finally {
        live.kill();
      }
    } finally {
      server.close();
    }
  });
});

function heldBody(payload: string): { stream: ReadableStream<Uint8Array>; pulled: Promise<void>; release: () => void } {
  let release = () => {};
  let markPulled = () => {};
  const pulled = new Promise<void>((resolve) => {
    markPulled = resolve;
  });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      };
    },
    pull() {
      markPulled();
    },
  }, { highWaterMark: 0 });
  return { stream, pulled, release: () => release() };
}

function streamInit(method: string, body: ReadableStream<Uint8Array>): RequestInit {
  return { method, body, duplex: "half" } as RequestInit;
}

async function boot(session: FakeSession): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-m2final-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }, password: string | null): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", {
    name: "本机",
    url: "ws://127.0.0.1:6767/ws",
    ...(password ? { password } : {}),
  });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}),
    maxConcurrency,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((stage) => {
    if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
    return stage.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages.length}-${Math.random()}`,
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    autoAdvance: true,
  };
}

function delayStage(name: string, position: number, delaySeconds: number) {
  return { name, kind: "delay", position, delaySeconds, autoAdvance: true };
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { status: string; workflowState: string };
    runs: Array<{ id: string; fallbackHistory: unknown; lastMessage: string | null }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  })));
}

async function mcp(desk: OpenedDesk, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json() as Promise<{ result?: { isError?: boolean; tools?: unknown; content?: Array<{ text?: string }> } }>;
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
