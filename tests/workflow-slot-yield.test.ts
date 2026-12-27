import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { WaitReceipt } from "../server/paseo/official.js";
import { activeRunningTaskCount, authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class ControlledSession extends FakeSession {
  waitsInFlight: Array<Deferred<WaitReceipt>> = [];
  checksInFlight: Array<{ agentId: string; deferred: Deferred<NormalizedAgent | null> }> = [];
  createFailure: unknown = null;
  createAck: Deferred<void> | null = null;

  override async waitForFinish(): Promise<WaitReceipt> {
    const next = deferred<WaitReceipt>();
    this.waitsInFlight.push(next);
    return next.promise;
  }

  override async refreshAgent(agentId: string): Promise<NormalizedAgent | null> {
    this.refreshCalls += 1;
    if (this.refreshGate) await this.refreshGate;
    if (this.checksInFlight.length > 0 || this.holdChecks) {
      const next = deferred<NormalizedAgent | null>();
      this.checksInFlight.push({ agentId, deferred: next });
      return next.promise;
    }
    return super.refreshAgent(agentId);
  }

  holdChecks = false;

  override async createAgent(options: Parameters<FakeSession["createAgent"]>[0]): ReturnType<FakeSession["createAgent"]> {
    if (this.createFailure) {
      const failure = this.createFailure;
      this.createFailure = null;
      this.creates.push({ agentId: "agt_unknown", options });
      throw failure;
    }
    const created = await super.createAgent(options);
    const ack = this.createAck;
    if (ack) {
      this.createAck = null;
      await ack.promise;
    }
    return created;
  }
}

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function bootControlled(
  session: ControlledSession,
  dataDir?: string,
  createConfirmDelaysMs?: number[],
): Promise<OpenedFolio & { root: string; passphrase: string; session: ControlledSession }> {
  const root = dataDir ? path.dirname(dataDir) : await mkdtemp(path.join(tmpdir(), "folio-slot-yield-"));
  const dir = dataDir ?? path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    {
      opener: () => session,
      waitTimeoutMs: 30,
      timerPollMs: 0,
      ...(createConfirmDelaysMs ? { createConfirmDelaysMs } : {}),
    },
  );
  const passphrase = fixturePassphrase(desk.store);
  const item = { ...desk, root, passphrase, session };
  opened.push(item);
  return item;
}

function transportClosed(): Error {
  return Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });
}

async function until(check: () => boolean, limitMs = 3_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function json(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function setupWorkspace(
  desk: OpenedFolio & { passphrase: string },
  options: { maxConcurrency?: number; reuseStageAgent?: boolean; url?: string } = {},
) {
  const auth = await login(desk.app, desk.passphrase);
  const createdConn = await json(desk, auth, "POST", "/api/connections", {
    name: "Host",
    url: options.url ?? "ws://127.0.0.1:4100/ws",
  });
  expect(createdConn.status).toBe(201);
  const { connection } = await createdConn.json() as { connection: { id: string } };
  const watched = await json(desk, auth, "POST", `/api/connections/${connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  const createdProj = await json(desk, auth, "POST", "/api/projects", {
    name: "并发验证",
    defaultConnectionId: connection.id,
    defaultCwd: "/repo",
  });
  expect(createdProj.status).toBe(201);
  const { project } = await createdProj.json() as { project: { id: string } };
  const cap = options.maxConcurrency ?? 1;
  if (cap > 0) setProjectConcurrencyPool(desk.store, project.id, cap);
  const catalogConnectionId = catalogConnectionFor(desk.store);
  const createdTpl = await json(desk, auth, "POST", "/api/templates", {
    name: "单阶段",
    catalogConnectionId,
    reuseStageAgent: options.reuseStageAgent ?? false,
    stages: [{
      name: "执行",
      kind: "agent",
      position: 0,
      promptTemplate: "执行阶段",
      modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }],
      autoAdvance: true,
      isolateWorkspace: false,
    }],
  });
  expect(createdTpl.status).toBe(201);
  const { template } = await createdTpl.json() as { template: { id: string } };
  const makeTask = async (title: string, projectId = project.id) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    const res = await json(desk, auth, "POST", "/api/tasks", {
      title,
      projectId,
      templateId: template.id,
      description: "测试并发让槽",
      acceptanceCriteria: "可验收",
    });
    expect(res.status).toBe(201);
    const { task } = await res.json() as { task: { id: string } };
    return task.id;
  };
  return { auth, connectionId: connection.id, projectId: project.id, templateId: template.id, makeTask };
}

describe("unreconciled starting slot release", () => {
  it("releases slot and wakes queued tasks in FIFO order when host has no creation ledger (unsupported)", async () => {
    const session = new ControlledSession();
    session.createFailure = transportClosed();
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1 });

    const taskA = await ws.makeTask("任务 A");
    const taskB = await ws.makeTask("任务 B");
    const taskC = await ws.makeTask("任务 C");

    const holdList = deferred<void>();
    session.listGate = holdList.promise;
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await until(() => session.creates.length === 1);
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const tokenA = session.creates[0]!.options.env!.FOLIO_TOKEN!;

    // While create is still unreconciled (before directory settles), B and C must wait in waiting_slot.
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskC}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);

    // Directory returns without A's nonce -> unsupported ledger -> spawn_unreconciled -> wakes B (not C).
    session.listGate = null;
    holdList.resolve();
    session.agents = [sampleAgent({ id: "agt_unrelated", status: "idle" })];
    session.emitAgents();

    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running" && desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)?.status === "running");

    const freshA = desk.store.runs.getStageRun(runA.id)!;
    expect(freshA).toMatchObject({ status: "starting", paseo_agent_id: null, unreconciled_nonce: runA.spawn_nonce });
    expect(desk.store.auth.activeRunTokens(runA.id)).toHaveLength(1);
    expect(desk.store.auth.listRunTokens(runA.id).every((r) => r.revoked_at === null)).toBe(true);
    expect(session.creates).toHaveLength(2); // A + B, no duplicate create for A
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
    // Excluding B proves A contributes 0 slots.
    expect(activeRunningTaskCount(desk.store, ws.projectId, taskB)).toBe(0);

    // If A disconnects again (enters workflow_state=blocked), it still occupies 0 slots.
    session.state = { status: "disconnected", reason: "Transport closed" };
    await desk.bridge.pollOnce(ws.connectionId);
    await desk.engine.reconcileAfterConnect();
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("blocked");
    expect(activeRunningTaskCount(desk.store, ws.projectId, taskB)).toBe(0);

    // Verify tokenA stays valid and server restart preserves 0 slots for A.
    const runB = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)!;
    const dataDir = desk.dataDir;
    await desk.close();
    opened.pop();

    const restartedSession = new ControlledSession();
    restartedSession.state = { status: "connected" };
    restartedSession.agents = [
      sampleAgent({ id: "agt_unrelated", status: "idle" }),
      sampleAgent({ id: runB.paseo_agent_id!, status: "running", cwd: "/repo" }),
    ];
    const restarted = await bootControlled(restartedSession, dataDir);
    expect(activeRunningTaskCount(restarted.store, ws.projectId, taskB)).toBe(0);
    await restarted.start();
    await flush();
    expect(activeRunningTaskCount(restarted.store, ws.projectId, taskB)).toBe(0);
    expect(restarted.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");
    expect(restarted.store.runs.getStageRun(runA.id)).toMatchObject({ status: "starting", paseo_agent_id: null, unreconciled_nonce: runA.spawn_nonce });
    expect(tokenA).toMatch(/^folio_run_/);
  });

  it("releases slot and wakes queued task when creation ledger fails with outcomeUnknown=true", async () => {
    const session = new ControlledSession();
    session.serverId = "srv_slot";
    session.creationLifecycle = true;
    session.createFailure = transportClosed();
    session.creationScript = [{
      supported: true,
      error: null,
      snapshot: { kind: "agent", idempotencyKey: "k1", revision: 1, phase: "failed", workspaceId: "ws1", agentId: null, error: "timed out", outcomeUnknown: true },
    }];
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1 });

    const taskA = await ws.makeTask("任务 A");
    const taskB = await ws.makeTask("任务 B");

    const gate = deferred<void>();
    session.listGate = gate.promise;
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await until(() => session.creates.length === 1);
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);

    session.listGate = null;
    gate.resolve();

    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running");
    expect(desk.store.runs.getStageRun(runA.id)).toMatchObject({ status: "starting", paseo_agent_id: null, unreconciled_nonce: runA.spawn_nonce });
    expect(activeRunningTaskCount(desk.store, ws.projectId, taskB)).toBe(0);
    expect(session.creates).toHaveLength(2);
  });

  it("releases slot and wakes queued task when reconcileReuse cannot confirm the resend", async () => {
    const session = new ControlledSession();
    session.holdWaits = true;
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1, reuseStageAgent: true });

    const taskA = await ws.makeTask("复用任务 A");
    const taskB = await ws.makeTask("排队任务 B");

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await until(() => desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)?.status === "running");
    const firstRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const agentId = firstRun.paseo_agent_id!;
    const stageId = firstRun.task_stage_id;

    // Set agent running on an old turn, then send fails with outcome=unknown.
    session.agents = session.agents.map((a) => a.id === agentId
      ? { ...a, status: "running", activeTurn: { turnId: "old_turn", startedAt: "2026-01-01" } }
      : a);
    vi.spyOn(session, "send").mockRejectedValueOnce(Object.assign(new Error("timeout"), { outcome: "unknown" }));
    await desk.engine.rejectStage(taskA, stageId, { kind: "human", name: "Owner" }, { reason: "返工", expectedRunId: firstRun.id });
    await desk.bridge.drain();
    const retryRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    expect(retryRun.status).toBe("starting");

    // Enqueue task B while A is still in starting without unreconciled_nonce -> B stays in waiting_slot.
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);

    // Reconcile reuse with an unrelated turn -> noteUnreconciledSpawn -> releases slot & wakes B.
    session.submittedPrompts.push({ agentId, clientMessageId: "unrelated_msg", turnId: "other_turn" });
    session.agents = session.agents.map((a) => a.id === agentId
      ? { ...a, status: "running", activeTurn: { turnId: "other_turn", startedAt: "2026-01-02" } }
      : a);
    await desk.engine.reconcileAfterConnect();

    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running");
    expect(desk.store.runs.getStageRun(retryRun.id)).toMatchObject({
      status: "starting",
      paseo_agent_id: null,
      unreconciled_nonce: retryRun.spawn_nonce,
    });
    expect(activeRunningTaskCount(desk.store, ws.projectId, taskB)).toBe(0);
    expect(session.creates).toHaveLength(2); // original A + B; A did not spawn a second agent
  });

  it("keeps occupying the slot for active, retrying, bound, disconnected-running, and permission-waiting runs", async () => {
    // 1. Normal running + permission waiting + disconnected running + retargeted running
    {
      const session = new ControlledSession();
      session.holdWaits = true;
      const desk = await bootControlled(session);
      const ws = await setupWorkspace(desk, { maxConcurrency: 1 });
      const taskA = await ws.makeTask("正常 A");
      const taskB = await ws.makeTask("排队 B");

      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
      await until(() => desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)?.status === "running");
      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

      // Permission waiting (blocked + running) still occupies slot.
      const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
      session.agents = [sampleAgent({
        id: runA.paseo_agent_id!,
        status: "running",
        pendingPermissions: [{ id: "perm_1", name: "bash", kind: "tool", title: "Run shell", description: null }],
      })];
      session.emitAgents();
      await until(() => desk.store.tasks.getTask(taskA)?.workflow_state === "blocked");
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

      // Disconnected running (paseo_unreachable) still occupies slot.
      session.state = { status: "disconnected", reason: "Transport closed" };
      await desk.bridge.pollOnce(ws.connectionId);
      await desk.engine.reconcileAfterConnect();
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

      // Retargeted (!sameEndpoint) still occupies slot.
      await json(desk, ws.auth, "PATCH", `/api/connections/${ws.connectionId}`, { url: "ws://127.0.0.1:4199/ws" });
      await flush();
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    }

    // 2. In-flight create (starting without unreconciled) and bound starting (starting with paseo_agent_id)
    {
      const session = new ControlledSession();
      const ack = deferred<void>();
      session.createAck = ack;
      const desk = await bootControlled(session);
      const ws = await setupWorkspace(desk, { maxConcurrency: 1 });
      const taskA = await ws.makeTask("创建在途 A");
      const taskB = await ws.makeTask("排队 B");

      const startA = json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {});
      await until(() => session.creates.length === 1);
      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

      // Even if a starting run has unreconciled_nonce matching, once paseo_agent_id is bound it occupies a slot.
      const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
      desk.store.runs.updateStageRun(runA.id, {
        status: "starting",
        paseo_agent_id: "agt_bound",
        spawn_nonce: "n1",
        unreconciled_nonce: "n1",
        updated_at: new Date().toISOString(),
      });
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      ack.resolve();
      expect((await startA).status).toBe(200);
    }

    // 3a. not_sent (spawn_nonce=null) keeps slot.
    {
      const session = new ControlledSession();
      session.serverId = "srv_guard";
      session.creationLifecycle = true;
      session.failCreate = Object.assign(new Error("offline"), { code: "DAEMON_NOT_CONNECTED" });
      const desk = await bootControlled(session, undefined, [5_000]);
      const ws = await setupWorkspace(desk, { maxConcurrency: 1 });
      const taskA = await ws.makeTask("未发出 A");
      const taskB = await ws.makeTask("排队 B");

      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
      await until(() => Boolean(desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)?.paseo_unreachable_at));
      const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
      expect(runA.spawn_nonce).toBeNull();
      expect(runA.paseo_unreachable_at).toBeTruthy();
      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    }

    // 3b. Ledger in_progress keeps slot.
    {
      const session = new ControlledSession();
      session.serverId = "srv_guard";
      session.creationLifecycle = true;
      session.createFailure = transportClosed();
      session.creationSticky = {
        supported: true,
        error: null,
        snapshot: { kind: "agent", idempotencyKey: "k", revision: 1, phase: "accepted", workspaceId: "ws1", agentId: null, error: null, outcomeUnknown: false },
      };
      const desk = await bootControlled(session, undefined, [5_000]);
      const ws = await setupWorkspace(desk, { maxConcurrency: 1 });
      const taskC = await ws.makeTask("账本进行中 C");
      const taskD = await ws.makeTask("排队 D");

      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskC}/start`, {})).status).toBe(200);
      await until(() => desk.store.collaboration.listActivity(taskC).some((r) => r.body.includes("远端创建仍在进行")));
      const runC = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskC)!.current_run_id!)!;
      expect(runC).toMatchObject({ status: "starting", unreconciled_nonce: null, create_retry_count: 0 });
      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskD}/start`, {})).status).toBe(200);
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskD)?.workflow_state).toBe("waiting_slot");
    }

    // 3c. Ledger absent 1st pass (before 2nd confirm / retry exhaustion) keeps slot.
    {
      const session = new ControlledSession();
      session.serverId = "srv_guard";
      session.creationLifecycle = true;
      session.createFailure = transportClosed();
      session.creationSticky = { supported: true, error: null, snapshot: null };
      const desk = await bootControlled(session, undefined, [5_000]);
      const ws = await setupWorkspace(desk, { maxConcurrency: 1 });
      const taskE = await ws.makeTask("账本重试 E");
      const taskF = await ws.makeTask("排队 F");

      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskE}/start`, {})).status).toBe(200);
      const runE = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskE)!.current_run_id!)!;
      await until(() => session.creationReads.some((key) => key.startsWith(`${runE.id}:`)));
      expect(desk.store.runs.getStageRun(runE.id)).toMatchObject({ status: "starting", unreconciled_nonce: null, create_retry_count: 0 });
      expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskF}/start`, {})).status).toBe(200);
      expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
      expect(desk.store.tasks.getTask(taskF)?.workflow_state).toBe("waiting_slot");
    }
  });

  it("handles temporary oversubscription without canceling active runs when a late agent is adopted", async () => {
    const session = new ControlledSession();
    session.holdWaits = true;
    session.createFailure = transportClosed();
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1 });

    const taskA = await ws.makeTask("任务 A");
    const taskB = await ws.makeTask("任务 B");
    const taskC = await ws.makeTask("任务 C");

    const holdList = deferred<void>();
    session.listGate = holdList.promise;
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await until(() => session.creates.length === 1);
    const createA = session.creates[0]!;
    const tokenA = createA.options.env!.FOLIO_TOKEN!;
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskC}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    // A enters spawn_unreconciled -> B wakes.
    session.listGate = null;
    holdList.resolve();
    session.agents = [];
    session.emitAgents();
    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running");
    const runB = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)!;
    const tokenB = session.creates[1]!.options.env!.FOLIO_TOKEN!;
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    // Late agent for A appears in directory -> bindStartedAgent adopts it -> count goes to 2 (> maxConcurrency=1)!
    session.agents.push(sampleAgent({
      id: "agt_late_a",
      status: "running",
      labels: createA.options.labels,
    }));
    session.emitAgents();
    await until(() => desk.store.runs.getStageRun(runA.id)?.status === "running");

    expect(desk.store.runs.getStageRun(runA.id)).toMatchObject({ status: "running", paseo_agent_id: "agt_late_a", unreconciled_nonce: null });
    expect(desk.store.runs.getStageRun(runB.id)?.status).toBe("running");
    expect(desk.store.auth.activeRunTokens(runA.id)).toHaveLength(1);
    expect(desk.store.auth.activeRunTokens(runB.id)).toHaveLength(1);
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(2);
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    // First active run (B) finishes -> count drops from 2 to 1 -> C must STILL stay in waiting_slot (1 >= 1).
    const deliverB = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskB}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "B 完成" }),
    });
    expect(deliverB.status).toBe(200);
    await flush();
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    // Second active run (A) finishes -> count drops from 1 to 0 -> C automatically wakes and starts!
    const deliverA = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskA}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "A 完成" }),
    });
    expect(deliverA.status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskC)?.workflow_state === "running");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
  });

  it("handles temporary oversubscription when a yielded reuse run is later confirmed via confirmReuse", async () => {
    const session = new ControlledSession();
    session.holdWaits = true;
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1, reuseStageAgent: true });

    const taskA = await ws.makeTask("复用 A");
    const taskB = await ws.makeTask("排队 B");
    const taskC = await ws.makeTask("排队 C");

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await until(() => desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)?.status === "running");
    const firstRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const agentIdA = firstRun.paseo_agent_id!;
    const tokenA = session.creates[0]!.options.env!.FOLIO_TOKEN!;

    session.agents = session.agents.map((a) => a.id === agentIdA
      ? { ...a, status: "running", activeTurn: { turnId: "t1", startedAt: "2026-01-01" } }
      : a);
    const sendSpy = vi.spyOn(session, "send").mockRejectedValueOnce(Object.assign(new Error("timeout"), { outcome: "unknown" }));
    await desk.engine.rejectStage(taskA, firstRun.task_stage_id, { kind: "human", name: "Owner" }, { reason: "返工", expectedRunId: firstRun.id });
    await desk.bridge.drain();
    const retryRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const msgId = sendSpy.mock.calls[0]![2].messageId;
    expect(desk.store.auth.activeRunTokens(retryRun.id)).toHaveLength(0);

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskC}/start`, {})).status).toBe(200);

    // Initial reconcileReuse does not confirm -> A yields, B starts.
    session.submittedPrompts.push({ agentId: agentIdA, clientMessageId: "other", turnId: "t_other" });
    session.agents = session.agents.map((a) => a.id === agentIdA
      ? { ...a, status: "running", activeTurn: { turnId: "t_other", startedAt: "2026-01-02" } }
      : a);
    await desk.engine.reconcileAfterConnect();
    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running");
    const runB = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)!;
    const tokenB = session.creates[1]!.options.env!.FOLIO_TOKEN!;

    // Later the host admits the reuse prompt turn -> confirmReuse re-occupies slot (count=2) without canceling B!
    session.submittedPrompts.push({ agentId: agentIdA, clientMessageId: msgId, turnId: "t_admitted" });
    session.agents = session.agents.map((a) => a.id === agentIdA ? { ...a, status: "running", activeTurn: { turnId: "t_admitted", startedAt: "2026-01-03" } } : a);
    await until(() => desk.store.runs.getStageRun(retryRun.id)?.status === "running");

    expect(desk.store.runs.getStageRun(retryRun.id)).toMatchObject({ status: "running", paseo_agent_id: agentIdA, unreconciled_nonce: null });
    expect(desk.store.runs.getStageRun(runB.id)?.status).toBe("running");
    expect(desk.store.auth.activeRunTokens(retryRun.id)).toHaveLength(1);
    expect(desk.store.auth.activeRunTokens(runB.id)).toHaveLength(1);
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(2);
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    // Deliver A with the rebound original token -> count drops to 1 -> C still waiting.
    const deliverA = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskA}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "A 交付" }),
    });
    expect(deliverA.status).toBe(200);
    await flush();
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
    expect(desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    // Deliver B -> count drops to 0 -> C wakes!
    const deliverB = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskB}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "B 交付" }),
    });
    expect(deliverB.status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskC)?.workflow_state === "running");
    expect(activeRunningTaskCount(desk.store, ws.projectId)).toBe(1);
  });

  it("preserves board human_blocked and does not cancel a yielded task moved into a full project", async () => {
    const session = new ControlledSession();
    session.holdWaits = true;
    const desk = await bootControlled(session);
    const ws = await setupWorkspace(desk, { maxConcurrency: 1 });

    const taskA = await ws.makeTask("人工受阻 A");
    const taskB = await ws.makeTask("排队 B");

    // Set up A with createFailure held behind listGate, OR mark human blocked while createAck is held before transport drops.
    session.createFailure = null;
    const ackGate = deferred<void>();
    const listGate = deferred<void>();
    const origCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      session.creates.push({ agentId: "agt_unknown", options });
      await ackGate.promise;
      throw transportClosed();
    };
    session.listGate = listGate.promise;
    const startA = json(desk, ws.auth, "POST", `/api/tasks/${taskA}/start`, {});
    await until(() => session.creates.length === 1);
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    // Human manually marks A as blocked on board while A is running/starting, then create fails with transportClosed.
    expect((await json(desk, ws.auth, "PATCH", `/api/tasks/${taskA}`, { status: "blocked" })).status).toBe(200);
    session.createAgent = origCreate;
    ackGate.resolve();
    expect((await startA).status).toBe(200);
    await until(() => Boolean(desk.store.runs.getStageRun(runA.id)?.paseo_unreachable_at));
    expect(desk.store.collaboration.humanBlockMarked(taskA)).toBe(true);

    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    // Let A enter spawn_unreconciled -> B wakes, A keeps status=blocked and humanBlockMarked=true.
    session.listGate = null;
    listGate.resolve();
    session.agents = [];
    session.emitAgents();

    await until(() => desk.store.tasks.getTask(taskB)?.workflow_state === "running");
    expect(desk.store.tasks.getTask(taskA)?.status).toBe("blocked");
    expect(desk.store.collaboration.humanBlockMarked(taskA)).toBe(true);
    expect(desk.store.collaboration.listActivity(taskA).some((r) => r.kind === "human_unblocked")).toBe(false);
    expect(desk.store.runs.getStageRun(runA.id)).toMatchObject({ status: "starting", unreconciled_nonce: runA.spawn_nonce });

    // Create a full second project (maxConcurrency=1) with an active task D.
    const createdProj2 = await json(desk, ws.auth, "POST", "/api/projects", {
      name: "满槽目标项目",
      defaultConnectionId: ws.connectionId,
      defaultCwd: "/repo",
    });
    const { project: proj2 } = await createdProj2.json() as { project: { id: string } };
    setProjectConcurrencyPool(desk.store, proj2.id, 1);
    const taskD = await ws.makeTask("占槽 D", proj2.id);
    expect((await json(desk, ws.auth, "POST", `/api/tasks/${taskD}/start`, {})).status).toBe(200);
    await until(() => desk.store.runs.getStageRun(desk.store.tasks.getTask(taskD)!.current_run_id!)?.status === "running");
    expect(activeRunningTaskCount(desk.store, proj2.id)).toBe(1);

    // Move yielded task A into full proj2 -> enforceCapacity must NOT cancel A or move it to waiting_slot.
    const moved = await json(desk, ws.auth, "PATCH", `/api/tasks/${taskA}`, { projectId: proj2.id, keepBoundWorkflow: true });
    expect(moved.status).toBe(200);
    expect(desk.store.tasks.getTask(taskA)).toMatchObject({
      project_id: proj2.id,
      status: "blocked",
      workflow_state: "running",
      current_run_id: runA.id,
    });
    expect(desk.store.runs.getStageRun(runA.id)).toMatchObject({
      status: "starting",
      unreconciled_nonce: runA.spawn_nonce,
    });
    expect(desk.store.auth.activeRunTokens(runA.id)).toHaveLength(1);
    expect(activeRunningTaskCount(desk.store, proj2.id)).toBe(1);
  });
});
