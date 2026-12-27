import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyExecution, isAgentWaitingOnWork } from "@shared/liveness.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { resolveListedCurrentAgents } from "../server/paseo/current-agent.js";
import { computeUsageSnapshot } from "../server/domain/resource-pools/demand.js";
import { activeRunningTaskCount, authed, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent, setProjectConcurrencyPool, upsertResourcePool, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

type DeskFx = {
  desk: OpenedFolio;
  root: string;
  auth: { cookie: string; csrf: string };
  session: FakeSession;
  project: string;
  connection: string;
};

async function openDesk(maxConcurrency = 0, options?: { now?: () => Date }): Promise<DeskFx> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session, now: options?.now });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const conRes = await json(desk, auth, "POST", "/api/connections", {
    name: "本机",
    url: "ws://127.0.0.1:6767/ws",
    password: "desk-connection",
  });
  expect(conRes.status).toBe(201);
  const connection = (await conRes.json() as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connection}/watch`, {})).status).toBe(200);
  const prjRes = await json(desk, auth, "POST", "/api/projects", {
    name: "测试项目",
    defaultConnectionId: connection,
    defaultCwd: "/work/app",
  });
  expect(prjRes.status).toBe(201);
  const project = (await prjRes.json() as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, project, maxConcurrency);
  return { desk, root: desk.root, auth, session, project, connection };
}

async function createProject(fx: DeskFx, name: string, maxConcurrency: number): Promise<string> {
  const res = await json(fx.desk, fx.auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: fx.connection,
    defaultCwd: "/work/app",
  });
  expect(res.status).toBe(201);
  const projectId = (await res.json() as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(fx.desk.store, projectId, maxConcurrency);
  return projectId;
}

function stagePool(fx: DeskFx, name: string, options: { capacity?: number; release?: "stage" | "run" } = {}): string {
  return upsertResourcePool(fx.desk.store, {
    name,
    scope: "per_project",
    capacity: options.capacity ?? 1,
    release: options.release ?? "stage",
  }).id;
}

function stageLockTaskIds(fx: DeskFx, projectId = fx.project): string[] {
  const snapshot = computeUsageSnapshot(fx.desk.store);
  return snapshot.entries
    .filter((entry) => entry.project_id === projectId && snapshot.holdingsByTaskId.get(entry.task_id)?.holdStage)
    .map((entry) => entry.task_id);
}

async function makeTemplate(fx: DeskFx, stages: Array<Record<string, unknown>>, name = "流程"): Promise<string> {
  const res = await json(fx.desk, fx.auth, "POST", "/api/templates", {
    name,
    catalogConnectionId: catalogConnectionFor(fx.desk.store),
    stages,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json() as { template: { id: string } }).template.id;
}

function agentStage(name: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}说明`,
    autoAdvance: extra.autoAdvance ?? true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

async function makeTask(fx: DeskFx, title: string, templateId: string, projectId = fx.project): Promise<string> {
  const res = await json(fx.desk, fx.auth, "POST", "/api/tasks", { title, projectId, templateId });
  expect(res.status).toBe(201);
  return (await res.json() as { task: { id: string } }).task.id;
}

async function startTask(fx: DeskFx, taskId: string): Promise<void> {
  const res = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(res.status, await res.clone().text()).toBe(200);
}

async function issueAdmin(fx: DeskFx): Promise<string> {
  const res = await json(fx.desk, fx.auth, "POST", "/api/tokens", { name: "admin" });
  expect(res.status).toBe(201);
  return (await res.json() as { secret: string }).secret;
}

function setAgent(fx: DeskFx, agentId: string, patch: Partial<ReturnType<typeof sampleAgent>>): void {
  fx.session.agents = fx.session.agents.map((a) => (a.id === agentId ? { ...a, ...patch } : a));
}

function releaseAllWaits(fx: DeskFx, receipt: { status: "idle" | "error" | "permission" | "timeout"; error: string | null; lastMessage: string | null; waitingOn?: number }): void {
  const count = fx.session.pendingWaitCount();
  for (let i = 0; i < count; i += 1) {
    fx.session.releaseWait(receipt);
  }
}

async function inboxReasons(fx: DeskFx, taskId: string): Promise<string[]> {
  const res = await json(fx.desk, fx.auth, "GET", "/api/inbox");
  expect(res.status).toBe(200);
  const body = await res.json() as { items: Array<{ taskId: string; reason: string }> };
  return body.items.filter((item) => item.taskId === taskId).map((item) => item.reason);
}

async function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, urlPath: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, urlPath, body);
  return desk.app.request(`http://localhost${urlPath}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  }));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("waitingOn liveness, projection, and unmanaged archive guards", () => {
  it("classifies idle and resumable closed with waitingOn > 0 as running while preserving higher-priority states", () => {
    const base = sampleAgent({ id: "agt_1", status: "idle", waitingOn: 2, attentionReason: "finished" });
    expect(isAgentWaitingOnWork(base)).toBe(true);
    expect(classifyExecution(base)).toBe("running");

    const resumableClosed = sampleAgent({ id: "agt_2", status: "closed", resumable: true, waitingOn: 1 });
    expect(isAgentWaitingOnWork(resumableClosed)).toBe(true);
    expect(classifyExecution(resumableClosed)).toBe("running");

    const nonResumableClosed = sampleAgent({ id: "agt_3", status: "closed", resumable: false, waitingOn: 2 });
    expect(isAgentWaitingOnWork(nonResumableClosed)).toBe(false);
    expect(classifyExecution(nonResumableClosed)).toBe("closed");

    const withPermission = sampleAgent({
      id: "agt_4",
      status: "idle",
      waitingOn: 2,
      pendingPermissions: [{ id: "p1", name: "bash", kind: "tool", title: "Approve", description: null }],
    });
    expect(classifyExecution(withPermission)).toBe("permission");

    const withError = sampleAgent({ id: "agt_5", status: "error", waitingOn: 2, lastError: "failed" });
    expect(classifyExecution(withError)).toBe("error");

    const idleZero = sampleAgent({ id: "agt_6", status: "idle", waitingOn: 0, attentionReason: "finished" });
    expect(isAgentWaitingOnWork(idleZero)).toBe(false);
    expect(classifyExecution(idleZero)).toBe("finished_turn");
  });

  it("projects idle/resumable-closed waitingOn > 0 agents as running on task cards and refuses unmanaged archive", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("发布阶段", 0)]);
    const taskId = await makeTask(fx, "等待子代理", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    const task = fx.desk.store.tasks.getTask(taskId)!;

    const liveWaiting = sampleAgent({ id: agentId, status: "idle", waitingOn: 1, attentionReason: "finished" });
    const projected = resolveListedCurrentAgents(fx.desk.store, [task], {
      observe: () => ({
        connection: "connected",
        subscription: "healthy",
        snapshotReady: true,
        endpointMatched: true,
        liveAgent: liveWaiting,
      }),
      webBaseUrl: "http://localhost:3000",
      secrets: [],
    });
    expect(projected.get(taskId)?.state).toBe("running");

    const unmanagedId = "agt_unmanaged_wait";
    fx.session.agents.push(sampleAgent({ id: unmanagedId, status: "idle", waitingOn: 1, cwd: "/work/app" }));
    fx.session.emitAgents();
    const blocked = await json(fx.desk, fx.auth, "POST", `/api/connections/${fx.connection}/agents/${unmanagedId}/archive`, {});
    expect(blocked.status).toBe(409);
    expect((await blocked.json() as { error: { code: string } }).error.code).toBe("session_not_archivable");

    setAgent(fx, unmanagedId, { waitingOn: 0 });
    fx.session.emitAgents();
    const allowed = await json(fx.desk, fx.auth, "POST", `/api/connections/${fx.connection}/agents/${unmanagedId}/archive`, {});
    expect(allowed.status).toBe(200);
  });
});

describe("waitingOn state machine and race closures", () => {
  it("keeps running and holds single-concurrency mutex key while waiting on subagent, then re-follows wakeup without tight loop", async () => {
    const fx = await openDesk(0);
    const mutexPool = stagePool(fx, "release-mutex");
    const tpl = await makeTemplate(fx, [
      agentStage("发布阶段", 0, { resourceClaims: [{ poolId: mutexPool, cost: 1 }] }),
    ]);
    const taskA = await makeTask(fx, "任务A", tpl);
    const taskB = await makeTask(fx, "任务B", tpl);

    await startTask(fx, taskA);
    await startTask(fx, taskB);
    expect(fx.session.creates).toHaveLength(1);
    expect(fx.desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    const runA = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const agentA = runA.paseo_agent_id!;
    const activeSinceBefore = runA.active_running_since;

    // Turn 1 ends while waiting on a delegated helper agent: waitingOn = 1.
    setAgent(fx, agentA, { status: "idle", waitingOn: 1, updatedAt: "2026-11-10T10:00:00.000Z" });
    fx.session.emitAgents();
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: "waiting on helper agent", waitingOn: 1 });
    await settle();

    // Task A must remain running (no awaiting_delivery, no inbox alert, no active clock reset, no tight wait loop)
    // and Task B must NOT preempt the slot.
    const afterWaitTaskA = fx.desk.store.tasks.getTask(taskA)!;
    const afterWaitRunA = fx.desk.store.runs.getStageRun(runA.id)!;
    expect(afterWaitTaskA.workflow_state).toBe("running");
    expect(afterWaitRunA.status).toBe("running");
    expect(afterWaitRunA.active_running_since).toBe(activeSinceBefore);
    expect(fx.session.pendingWaitCount()).toBe(0);
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(fx.session.creates).toHaveLength(1);
    expect(fx.desk.store.collaboration.listActivity(taskA).some((a) => a.kind === "awaiting_delivery")).toBe(false);
    expect(await inboxReasons(fx, taskA)).toEqual([]);

    // Helper completes and parent starts turn 2: observeLiveTurn re-attaches waitForFinish.
    setAgent(fx, agentA, {
      status: "running",
      waitingOn: 0,
      activeTurn: { turnId: "turn-2", startedAt: "2026-11-10T10:00:30.000Z" },
      updatedAt: "2026-11-10T10:00:30.000Z",
    });
    fx.session.emitAgents();
    await settle();
    expect(fx.session.pendingWaitCount()).toBe(1);

    // Task A delivers -> Task B immediately claims the mutex slot.
    const deliverRes = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskA}/stages/${runA.task_stage_id}/approve`, {
      expectedRunId: runA.id,
      note: "发布完成",
    });
    expect(deliverRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");
    });
    expect(fx.session.creates).toHaveLength(2);
  });

  it("detects waitingOn dropping from >0 to 0 with unchanged updatedAt and parks into awaiting_delivery", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("执行阶段", 0)]);
    const taskId = await makeTask(fx, "归零核实", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    const sameTs = "2026-11-10T10:10:00.000Z";

    setAgent(fx, agentId, { status: "idle", waitingOn: 1, updatedAt: sameTs });
    fx.session.emitAgents();
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: "waiting", waitingOn: 1 });
    await settle();
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");

    // waitingOn drops to 0 with the exact same updatedAt and status "idle".
    setAgent(fx, agentId, { status: "idle", waitingOn: 0, updatedAt: sameTs });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(fx.desk.store.runs.getStageRun(runId)?.status).toBe("awaiting_delivery");
    expect(await inboxReasons(fx, taskId)).toContain("awaiting_delivery");
  });

  it("supersedes an in-flight live check when directory reports waitingOn >0 -> 0 with the same updatedAt", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("执行阶段", 0)]);
    const taskId = await makeTask(fx, "核验失效重查", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    const sameTs = "2026-11-10T10:15:00.000Z";

    setAgent(fx, agentId, { status: "idle", waitingOn: 1, updatedAt: sameTs });
    fx.session.emitAgents();
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();

    let releaseFirstRefresh!: () => void;
    let refreshCount = 0;
    const origRefresh = fx.session.refreshAgent.bind(fx.session);
    fx.session.refreshAgent = async (id: string) => {
      refreshCount += 1;
      if (refreshCount === 1) {
        const staleSnapshot = { ...fx.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: sameTs };
        await new Promise<void>((resolve) => { releaseFirstRefresh = resolve; });
        return staleSnapshot;
      }
      return origRefresh(id);
    };

    void fx.desk.engine.reconcileAfterConnect();
    await vi.waitFor(() => { expect(refreshCount).toBe(1); });

    setAgent(fx, agentId, { status: "idle", waitingOn: 0, updatedAt: sameTs });
    fx.session.emitAgents();

    await vi.waitFor(() => { expect(refreshCount).toBe(2); });
    releaseFirstRefresh();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
  });

  it("reconnect baseline ignores pre-disconnect note in both directions (1->0->1 and 0->1->0) at identical updatedAt", async () => {
    // Direction A: old connection note idle/1 -> unwatch -> host idle/0 -> watch (check #1 freezes on 0) -> directory pushes idle/1 -> must supersede and stay running!
    const fxA = await openDesk(1);
    const mutexPoolA = stagePool(fxA, "release-mutex");
    const tplA = await makeTemplate(fxA, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: mutexPoolA, cost: 1 }] })]);
    const taskA = await makeTask(fxA, "重连正向1-0-1", tplA);
    await startTask(fxA, taskA);
    const runA = fxA.desk.store.tasks.getTask(taskA)!.current_run_id!;
    const agentA = fxA.desk.store.runs.getStageRun(runA)!.paseo_agent_id!;
    const tsA = "2026-11-10T10:20:00.000Z";

    setAgent(fxA, agentA, { status: "idle", waitingOn: 1, updatedAt: tsA });
    fxA.session.emitAgents();
    fxA.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();
    expect(fxA.desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");

    await fxA.desk.bridge.unwatch(fxA.connection, false);
    setAgent(fxA, agentA, { status: "idle", waitingOn: 0, updatedAt: tsA });

    let releaseFirstA!: () => void;
    let callsA = 0;
    const origRefreshA = fxA.session.refreshAgent.bind(fxA.session);
    fxA.session.refreshAgent = async (id: string) => {
      callsA += 1;
      if (callsA === 1) {
        const stale = { ...fxA.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 0, updatedAt: tsA };
        await new Promise<void>((resolve) => { releaseFirstA = resolve; });
        return stale;
      }
      return origRefreshA(id);
    };

    await fxA.desk.bridge.watch(fxA.connection);
    await vi.waitFor(() => { expect(callsA).toBe(1); });

    // Host returns to waitingOn: 1 at the exact same updatedAt while check #1 (capturing 0) is still in flight.
    setAgent(fxA, agentA, { status: "idle", waitingOn: 1, updatedAt: tsA });
    fxA.session.emitAgents();
    await vi.waitFor(() => { expect(callsA).toBe(2); });

    releaseFirstA();
    await settle();
    expect(fxA.desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");
    expect(fxA.desk.store.runs.getStageRun(runA)?.status).toBe("running");
    expect(fxA.desk.bridge.cachedAgent(fxA.connection, agentA)?.waitingOn).toBe(1);
    expect(activeRunningTaskCount(fxA.desk.store, fxA.project)).toBe(1);
    expect(fxA.desk.store.collaboration.listActivity(taskA).some((a) => a.kind === "awaiting_delivery")).toBe(false);
    expect(await inboxReasons(fxA, taskA)).toEqual([]);

    // Direction B: old connection note idle/0 (from earlier running snapshot) -> unwatch -> host idle/1 -> watch (check #1 freezes on 1) -> directory pushes idle/0 -> must supersede and park!
    const fxB = await openDesk(1);
    const tplB = await makeTemplate(fxB, [agentStage("常规阶段", 0)]);
    const taskB = await makeTask(fxB, "重连反向0-1-0", tplB);
    await startTask(fxB, taskB);
    const runB = fxB.desk.store.tasks.getTask(taskB)!.current_run_id!;
    const agentB = fxB.desk.store.runs.getStageRun(runB)!.paseo_agent_id!;
    const tsB = "2026-11-10T10:25:00.000Z";

    // Old connection leaves agentNotes with waitingOn: 0 at tsB while run is running.
    setAgent(fxB, agentB, { status: "running", waitingOn: 0, updatedAt: tsB });
    fxB.session.emitAgents();
    await settle();

    await fxB.desk.bridge.unwatch(fxB.connection, false);
    setAgent(fxB, agentB, { status: "idle", waitingOn: 1, updatedAt: tsB });

    let releaseFirstB!: () => void;
    let callsB = 0;
    const origRefreshB = fxB.session.refreshAgent.bind(fxB.session);
    fxB.session.refreshAgent = async (id: string) => {
      callsB += 1;
      if (callsB === 1) {
        const stale = { ...fxB.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: tsB };
        await new Promise<void>((resolve) => { releaseFirstB = resolve; });
        return stale;
      }
      return origRefreshB(id);
    };

    await fxB.desk.bridge.watch(fxB.connection);
    await vi.waitFor(() => { expect(callsB).toBe(1); });

    // Host drops to idle/0 at the exact same updatedAt while check #1 (capturing 1) is still in flight.
    setAgent(fxB, agentB, { status: "idle", waitingOn: 0, updatedAt: tsB });
    fxB.session.emitAgents();
    await vi.waitFor(() => { expect(callsB).toBe(2); });

    releaseFirstB();
    await vi.waitFor(() => {
      expect(fxB.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(fxB.desk.bridge.cachedAgent(fxB.connection, agentB)?.waitingOn).toBe(0);
    expect(activeRunningTaskCount(fxB.desk.store, fxB.project)).toBe(0);
    expect(await inboxReasons(fxB, taskB)).toContain("awaiting_delivery");
  });

  it("supersedes an in-flight live check on same-timestamp wakeup without turnId, error, or pending permission", async () => {
    // Subcase 1: idle/0 triggers verify (frozen) -> same-timestamp running with activeTurn=null -> must supersede, stay running, and follow!
    const fxWake = await openDesk(0);
    const tplWake = await makeTemplate(fxWake, [agentStage("执行阶段", 0)]);
    const tWake = await makeTask(fxWake, "查证中无turnId唤醒", tplWake);
    await startTask(fxWake, tWake);
    const rWake = fxWake.desk.store.tasks.getTask(tWake)!.current_run_id!;
    const aWake = fxWake.desk.store.runs.getStageRun(rWake)!.paseo_agent_id!;
    const tsWake = "2026-11-10T10:30:00.000Z";

    setAgent(fxWake, aWake, { status: "idle", waitingOn: 1, updatedAt: tsWake });
    fxWake.session.emitAgents();
    fxWake.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();
    expect(fxWake.session.pendingWaitCount()).toBe(0);

    let releaseWakeCheck!: () => void;
    let wakeCalls = 0;
    const origWakeRefresh = fxWake.session.refreshAgent.bind(fxWake.session);
    fxWake.session.refreshAgent = async (id: string) => {
      wakeCalls += 1;
      if (wakeCalls === 1) {
        const stale = { ...fxWake.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 0, updatedAt: tsWake };
        await new Promise<void>((resolve) => { releaseWakeCheck = resolve; });
        return stale;
      }
      return origWakeRefresh(id);
    };

    setAgent(fxWake, aWake, { status: "idle", waitingOn: 0, updatedAt: tsWake });
    fxWake.session.emitAgents();
    await vi.waitFor(() => { expect(wakeCalls).toBe(1); });

    // Same timestamp wakeup to running with activeTurn = null and waitingOn = 0.
    setAgent(fxWake, aWake, { status: "running", activeTurn: null, waitingOn: 0, updatedAt: tsWake });
    fxWake.session.emitAgents();
    await vi.waitFor(() => { expect(wakeCalls).toBe(2); });

    releaseWakeCheck();
    await vi.waitFor(() => {
      expect(fxWake.session.pendingWaitCount()).toBe(1);
    });
    expect(fxWake.desk.store.tasks.getTask(tWake)?.workflow_state).toBe("running");

    // Subcase 2: frozen idle/1 verify -> same-timestamp status=error with same waitingOn=1 -> must supersede and park execution_error!
    const fxErr = await openDesk(0);
    const tplErr = await makeTemplate(fxErr, [agentStage("执行阶段", 0)]);
    const tErr = await makeTask(fxErr, "查证中报错优先", tplErr);
    await startTask(fxErr, tErr);
    const rErr = fxErr.desk.store.tasks.getTask(tErr)!.current_run_id!;
    const aErr = fxErr.desk.store.runs.getStageRun(rErr)!.paseo_agent_id!;
    const tsErr = "2026-11-10T10:31:00.000Z";

    setAgent(fxErr, aErr, { status: "idle", waitingOn: 1, updatedAt: tsErr });
    fxErr.session.emitAgents();
    fxErr.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();

    let releaseErrCheck!: () => void;
    let errCalls = 0;
    const origErrRefresh = fxErr.session.refreshAgent.bind(fxErr.session);
    fxErr.session.refreshAgent = async (id: string) => {
      errCalls += 1;
      if (errCalls === 1) {
        const stale = { ...fxErr.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: tsErr };
        await new Promise<void>((resolve) => { releaseErrCheck = resolve; });
        return stale;
      }
      return origErrRefresh(id);
    };

    void fxErr.desk.engine.reconcileAfterConnect();
    await vi.waitFor(() => { expect(errCalls).toBe(1); });

    setAgent(fxErr, aErr, { status: "error", lastError: "fatal failure", waitingOn: 1, updatedAt: tsErr });
    fxErr.session.emitAgents();
    await vi.waitFor(() => { expect(errCalls).toBe(2); });

    releaseErrCheck();
    await vi.waitFor(() => {
      expect(fxErr.desk.store.tasks.getTask(tErr)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(fxErr.desk.store.runs.getStageRun(rErr)?.error).toContain("fatal failure");

    // Subcase 3: frozen idle/1 verify -> same-timestamp idle + pendingPermissions with same waitingOn=1 -> must supersede and block on permission!
    const fxPerm = await openDesk(0);
    const tplPerm = await makeTemplate(fxPerm, [agentStage("执行阶段", 0)]);
    const tPerm = await makeTask(fxPerm, "查证中权限优先", tplPerm);
    await startTask(fxPerm, tPerm);
    const rPerm = fxPerm.desk.store.tasks.getTask(tPerm)!.current_run_id!;
    const aPerm = fxPerm.desk.store.runs.getStageRun(rPerm)!.paseo_agent_id!;
    const tsPerm = "2026-11-10T10:32:00.000Z";

    setAgent(fxPerm, aPerm, { status: "idle", waitingOn: 1, updatedAt: tsPerm });
    fxPerm.session.emitAgents();
    fxPerm.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();

    let releasePermCheck!: () => void;
    let permCalls = 0;
    const origPermRefresh = fxPerm.session.refreshAgent.bind(fxPerm.session);
    fxPerm.session.refreshAgent = async (id: string) => {
      permCalls += 1;
      if (permCalls === 1) {
        const stale = { ...fxPerm.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: tsPerm };
        await new Promise<void>((resolve) => { releasePermCheck = resolve; });
        return stale;
      }
      return origPermRefresh(id);
    };

    void fxPerm.desk.engine.reconcileAfterConnect();
    await vi.waitFor(() => { expect(permCalls).toBe(1); });

    setAgent(fxPerm, aPerm, {
      status: "idle",
      waitingOn: 1,
      pendingPermissions: [{ id: "perm_1", name: "shell", kind: "tool", title: "Approve command", description: null }],
      updatedAt: tsPerm,
    });
    fxPerm.session.emitAgents();
    await vi.waitFor(() => { expect(permCalls).toBe(2); });

    releasePermCheck();
    await vi.waitFor(() => {
      expect(fxPerm.desk.store.tasks.getTask(tPerm)?.workflow_state).toBe("blocked");
    });
  });

  it("prefers explicit WaitReceipt waitingOn === 0 over stale note and re-verifies when cache already settled to 0", async () => {
    const fx1 = await openDesk(0);
    const tpl1 = await makeTemplate(fx1, [agentStage("执行阶段", 0)]);
    const t1 = await makeTask(fx1, "显式归零优先", tpl1);
    await startTask(fx1, t1);
    const r1 = fx1.desk.store.tasks.getTask(t1)!.current_run_id!;
    const a1 = fx1.desk.store.runs.getStageRun(r1)!.paseo_agent_id!;

    setAgent(fx1, a1, { status: "running", waitingOn: 1 });
    fx1.session.emitAgents();
    fx1.session.releaseWait({ status: "idle", error: null, lastMessage: "done", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx1.desk.store.tasks.getTask(t1)?.workflow_state).toBe("awaiting_delivery");
    });

    const fx2 = await openDesk(0);
    const tpl2 = await makeTemplate(fx2, [agentStage("执行阶段", 0)]);
    const t2 = await makeTask(fx2, "缓存已归零复核", tpl2);
    await startTask(fx2, t2);
    const r2 = fx2.desk.store.tasks.getTask(t2)!.current_run_id!;
    const a2 = fx2.desk.store.runs.getStageRun(r2)!.paseo_agent_id!;

    setAgent(fx2, a2, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T10:35:00.000Z" });
    fx2.session.emitAgents();
    fx2.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await vi.waitFor(() => {
      expect(fx2.desk.store.tasks.getTask(t2)?.workflow_state).toBe("awaiting_delivery");
    });
  });

  it("handles resumable closed + waitingOn > 0 without section-74 interruption, re-checks when waitingOn hits 0, and still fails non-resumable closed", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("长等阶段", 0)]);
    const taskId = await makeTask(fx, "回收仍等子代理", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    let closedInspectCalls = 0;
    fx.session.inspectClosedTurn = async () => {
      closedInspectCalls += 1;
      return { kind: "finished", lastMessage: null };
    };

    setAgent(fx, agentId, { status: "closed", resumable: true, waitingOn: 1, updatedAt: "2026-11-10T11:00:00.000Z" });
    fx.session.emitAgents();
    await settle();
    expect(closedInspectCalls).toBe(0);
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(fx.desk.store.runs.getStageRun(runId)?.status).toBe("running");

    await fx.desk.bridge.unwatch(fx.connection, false);
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("blocked");
    });
    await fx.desk.bridge.watch(fx.connection);
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    });
    expect(fx.desk.store.collaboration.listActivity(taskId).some((a) => (
      a.kind === "paseo_recovered" && a.body.includes("原代理正在等待子代理或后台任务完成，继续保持运行")
    ))).toBe(true);

    setAgent(fx, agentId, { status: "closed", resumable: true, waitingOn: 0, updatedAt: "2026-11-10T11:01:00.000Z" });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(closedInspectCalls).toBe(1);

    const t2 = await makeTask(fx, "不可续关闭", tpl);
    await startTask(fx, t2);
    const r2 = fx.desk.store.tasks.getTask(t2)!.current_run_id!;
    const a2 = fx.desk.store.runs.getStageRun(r2)!.paseo_agent_id!;
    setAgent(fx, a2, { status: "closed", resumable: false, waitingOn: 2, updatedAt: "2026-11-10T11:02:00.000Z" });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("failed");
    });
    expect(fx.desk.store.runs.getStageRun(r2)?.paseo_session_failure).toBe("not_resumable");
  });

  it("prioritizes execution error and pending permission over waitingOn > 0", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("执行阶段", 0)]);

    const tErr = await makeTask(fx, "报错优先", tpl);
    await startTask(fx, tErr);
    fx.session.releaseWait({ status: "error", error: "provider crashed", lastMessage: null, waitingOn: 2 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(tErr)?.workflow_state).toBe("awaiting_delivery");
    });
    const rErr = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(tErr)!.current_run_id!)!;
    expect(rErr.error).toContain("provider crashed");

    const tPerm = await makeTask(fx, "权限优先", tpl);
    await startTask(fx, tPerm);
    const rPerm = fx.desk.store.tasks.getTask(tPerm)!.current_run_id!;
    const aPerm = fx.desk.store.runs.getStageRun(rPerm)!.paseo_agent_id!;
    setAgent(fx, aPerm, {
      status: "idle",
      waitingOn: 2,
      pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Run command", description: null }],
      updatedAt: "2026-11-10T11:10:00.000Z",
    });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(tPerm)?.workflow_state).toBe("blocked");
    });
  });

  it("preserves active_running_since and escalates stage timeout while hung in waitingOn > 0, then transitions inbox on drop to 0", async () => {
    let nowMs = Date.parse("2026-11-10T12:00:00.000Z");
    const fx = await openDesk(0, { now: () => new Date(nowMs) });
    const tpl = await makeTemplate(fx, [agentStage("超时兜底阶段", 0, { timeoutSeconds: 60 })]);
    const taskId = await makeTask(fx, "隔离超时兜底", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    const activeSinceBefore = fx.desk.store.runs.getStageRun(runId)!.active_running_since;

    nowMs += 10_000;
    setAgent(fx, agentId, { status: "idle", waitingOn: 1, updatedAt: new Date(nowMs).toISOString() });
    fx.session.emitAgents();
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();

    expect(fx.session.pendingWaitCount()).toBe(0);
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(fx.desk.store.runs.getStageRun(runId)?.active_running_since).toBe(activeSinceBefore);
    expect(await inboxReasons(fx, taskId)).toEqual([]);

    // Advance past 60s threshold -> real timeout escalation triggers and enters inbox.
    nowMs += 60_000;
    await fx.desk.engine.processDueTimers(new Date(nowMs));
    const escalated = fx.desk.store.runs.getStageRun(runId)!;
    expect(escalated.timeout_escalated_at).toBe(new Date(nowMs).toISOString());
    expect(fx.desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_timeout_escalated")).toBe(true);
    expect(await inboxReasons(fx, taskId)).toContain("stage_timeout");

    // Once waitingOn drops to 0, task transitions cleanly to awaiting_delivery and inbox updates.
    nowMs += 5_000;
    setAgent(fx, agentId, { status: "idle", waitingOn: 0, updatedAt: new Date(nowMs).toISOString() });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(await inboxReasons(fx, taskId)).toEqual(["awaiting_delivery"]);
  });

  it("adopts a waitingOn > 0 session as running without tight follow, then follows when it wakes to running with no prior watch", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("接管阶段", 0)]);
    const taskId = await makeTask(fx, "外部接管等待", tpl);
    const extId = "agt_ext_waiting";
    fx.session.agents.push(sampleAgent({
      id: extId,
      cwd: "/work/app",
      status: "idle",
      waitingOn: 1,
      updatedAt: "2026-11-10T13:00:00.000Z",
    }));
    fx.session.emitAgents();

    const attached = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/attach-session`, {
      connectionId: fx.connection,
      agentId: extId,
      mode: "adopt",
    });
    expect(attached.status).toBe(201);
    await settle();
    const task = fx.desk.store.tasks.getTask(taskId)!;
    const run = fx.desk.store.runs.getStageRun(task.current_run_id!)!;
    expect(task.workflow_state).toBe("running");
    expect(run.status).toBe("running");
    expect(run.active_running_since).toBeTruthy();
    expect(fx.session.pendingWaitCount()).toBe(0);

    setAgent(fx, extId, {
      status: "running",
      waitingOn: 0,
      activeTurn: { turnId: "wake-turn", startedAt: "2026-11-10T13:01:00.000Z" },
      updatedAt: "2026-11-10T13:01:00.000Z",
    });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.session.pendingWaitCount()).toBe(1);
    });
  });

  it("converges adopted waitingOn > 0 session when directory already dropped to 0 before bind completes (existing task & create+attach)", async () => {
    // Case 1: existing task attach-session(adopt)
    const fx1 = await openDesk(0);
    const tpl1 = await makeTemplate(fx1, [agentStage("接管阶段", 0)]);
    const taskId = await makeTask(fx1, "已有任务接管归零竞态", tpl1);
    const ext1 = "agt_ext_race_1";
    const t1 = "2026-11-10T13:10:00.000Z";
    const t2 = "2026-11-10T13:10:05.000Z";
    fx1.session.agents.push(sampleAgent({ id: ext1, cwd: "/work/app", status: "idle", waitingOn: 1, updatedAt: t1 }));
    fx1.session.emitAgents();

    let releaseInspect1!: () => void;
    let calls1 = 0;
    const orig1 = fx1.session.refreshAgent.bind(fx1.session);
    fx1.session.refreshAgent = async (id: string) => {
      calls1 += 1;
      if (calls1 === 1) {
        const stale = { ...fx1.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: t1 };
        await new Promise<void>((resolve) => { releaseInspect1 = resolve; });
        return stale;
      }
      return orig1(id);
    };

    const attachPromise1 = json(fx1.desk, fx1.auth, "POST", `/api/tasks/${taskId}/attach-session`, {
      connectionId: fx1.connection,
      agentId: ext1,
      mode: "adopt",
    });
    await vi.waitFor(() => { expect(calls1).toBe(1); });

    // Before inspect returns, directory delivers newer idle/0.
    setAgent(fx1, ext1, { status: "idle", waitingOn: 0, updatedAt: t2 });
    fx1.session.emitAgents();
    releaseInspect1();

    const res1 = await attachPromise1;
    expect(res1.status).toBe(201);
    // Without ANY further directory frame, post-bind live recheck converges task to awaiting_delivery and never clobbers cache back to 1!
    await vi.waitFor(() => {
      expect(fx1.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(calls1).toBeGreaterThanOrEqual(2);
    expect(fx1.desk.bridge.cachedAgent(fx1.connection, ext1)?.waitingOn).toBe(0);
    expect(fx1.session.pendingWaitCount()).toBe(0);

    // Case 2: create_task + attachSession(adopt) via Agent REST
    const fx2 = await openDesk(0);
    const tpl2 = await makeTemplate(fx2, [agentStage("接管阶段", 0)]);
    const admin2 = await issueAdmin(fx2);
    const ext2 = "agt_ext_race_2";
    fx2.session.agents.push(sampleAgent({ id: ext2, cwd: "/work/app", status: "idle", waitingOn: 1, updatedAt: t1 }));
    fx2.session.emitAgents();

    let releaseInspect2!: () => void;
    let calls2 = 0;
    const orig2 = fx2.session.refreshAgent.bind(fx2.session);
    fx2.session.refreshAgent = async (id: string) => {
      calls2 += 1;
      if (calls2 === 1) {
        const stale = { ...fx2.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: t1 };
        await new Promise<void>((resolve) => { releaseInspect2 = resolve; });
        return stale;
      }
      return orig2(id);
    };

    const attachPromise2 = fx2.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${admin2}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "创建即接管归零竞态",
        projectId: fx2.project,
        templateId: tpl2,
        attachSession: { connectionId: fx2.connection, agentId: ext2, mode: "adopt" },
      }),
    });
    await vi.waitFor(() => { expect(calls2).toBe(1); });

    setAgent(fx2, ext2, { status: "idle", waitingOn: 0, updatedAt: t2 });
    fx2.session.emitAgents();
    releaseInspect2();

    const res2 = await attachPromise2;
    expect(res2.status).toBe(201);
    const createdId = (await res2.json() as { task: { id: string } }).task.id;
    await vi.waitFor(() => {
      expect(fx2.desk.store.tasks.getTask(createdId)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(calls2).toBeGreaterThanOrEqual(2);
    expect(fx2.desk.bridge.cachedAgent(fx2.connection, ext2)?.waitingOn).toBe(0);
    expect(fx2.session.pendingWaitCount()).toBe(0);
  });

  it("re-verifies directory change from idle/0 to idle/1 before commit on both adopt entrypoints with zero false inbox alerts and retained project slot", async () => {
    const t0 = "2026-11-10T13:20:00.000Z";
    const t1 = "2026-11-10T13:20:05.000Z";
    const t2 = "2026-11-10T13:20:10.000Z";

    // Entrypoint 1: existing task POST /api/tasks/:id/attach-session (mode: adopt)
    const fx1 = await openDesk(1);
    const mutexPool1 = stagePool(fx1, "release-mutex");
    const tpl1 = await makeTemplate(fx1, [agentStage("接管阶段", 0, { resourceClaims: [{ poolId: mutexPool1, cost: 1 }] })]);
    const taskId = await makeTask(fx1, "已有任务接管转等待竞态", tpl1);
    const ext1 = "agt_ext_0to1_existing";
    fx1.session.agents.push(sampleAgent({ id: ext1, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: t0 }));
    fx1.session.emitAgents();

    let releaseInspect1!: () => void;
    let calls1 = 0;
    const orig1 = fx1.session.refreshAgent.bind(fx1.session);
    fx1.session.refreshAgent = async (id: string) => {
      calls1 += 1;
      if (calls1 === 1) {
        const stale = { ...fx1.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 0, updatedAt: t0 };
        await new Promise<void>((resolve) => { releaseInspect1 = resolve; });
        return stale;
      }
      return orig1(id);
    };

    const attachPromise1 = json(fx1.desk, fx1.auth, "POST", `/api/tasks/${taskId}/attach-session`, {
      connectionId: fx1.connection,
      agentId: ext1,
      mode: "adopt",
    });
    await vi.waitFor(() => { expect(calls1).toBe(1); });

    // Before first inspect returns, agent runs and transitions to idle/1; no further frames after release.
    setAgent(fx1, ext1, { status: "running", waitingOn: 0, activeTurn: { turnId: "adopt-t1", startedAt: t1 }, updatedAt: t1 });
    fx1.session.emitAgents();
    setAgent(fx1, ext1, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: t2 });
    fx1.session.emitAgents();
    releaseInspect1();

    const res1 = await attachPromise1;
    expect(res1.status).toBe(201);
    await settle();

    expect(calls1).toBeGreaterThanOrEqual(2);
    expect(fx1.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(fx1.desk.store.runs.getStageRun(fx1.desk.store.tasks.getTask(taskId)!.current_run_id!)?.status).toBe("running");
    expect(await inboxReasons(fx1, taskId)).toEqual([]);
    expect(fx1.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId, types: ["inbox.entered"] }).events).toHaveLength(0);
    expect(fx1.desk.store.collaboration.listActivity(taskId).some((a) => a.kind === "awaiting_delivery")).toBe(false);
    expect(activeRunningTaskCount(fx1.desk.store, fx1.project)).toBe(1);
    expect(stageLockTaskIds(fx1)).toHaveLength(1);
    expect(fx1.session.pendingWaitCount()).toBe(0);

    // Entrypoint 2: Agent REST POST /api/agent/v1/tasks (create + attachSession adopt)
    const fx2 = await openDesk(1);
    const mutexPool2 = stagePool(fx2, "release-mutex");
    const tpl2 = await makeTemplate(fx2, [agentStage("接管阶段", 0, { resourceClaims: [{ poolId: mutexPool2, cost: 1 }] })]);
    const admin2 = await issueAdmin(fx2);
    const ext2 = "agt_ext_0to1_create";
    fx2.session.agents.push(sampleAgent({ id: ext2, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: t0 }));
    fx2.session.emitAgents();

    let releaseInspect2!: () => void;
    let calls2 = 0;
    const orig2 = fx2.session.refreshAgent.bind(fx2.session);
    fx2.session.refreshAgent = async (id: string) => {
      calls2 += 1;
      if (calls2 === 1) {
        const stale = { ...fx2.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 0, updatedAt: t0 };
        await new Promise<void>((resolve) => { releaseInspect2 = resolve; });
        return stale;
      }
      return orig2(id);
    };

    const attachPromise2 = fx2.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${admin2}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "创建即接管转等待竞态",
        projectId: fx2.project,
        templateId: tpl2,
        attachSession: { connectionId: fx2.connection, agentId: ext2, mode: "adopt" },
      }),
    });
    await vi.waitFor(() => { expect(calls2).toBe(1); });

    setAgent(fx2, ext2, { status: "running", waitingOn: 0, activeTurn: { turnId: "adopt-t2", startedAt: t1 }, updatedAt: t1 });
    fx2.session.emitAgents();
    setAgent(fx2, ext2, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: t2 });
    fx2.session.emitAgents();
    releaseInspect2();

    const res2 = await attachPromise2;
    expect(res2.status).toBe(201);
    const createdId = (await res2.json() as { task: { id: string } }).task.id;
    await settle();

    expect(calls2).toBeGreaterThanOrEqual(2);
    expect(fx2.desk.store.tasks.getTask(createdId)?.workflow_state).toBe("running");
    expect(fx2.desk.store.runs.getStageRun(fx2.desk.store.tasks.getTask(createdId)!.current_run_id!)?.status).toBe("running");
    expect(await inboxReasons(fx2, createdId)).toEqual([]);
    expect(fx2.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: createdId, types: ["inbox.entered"] }).events).toHaveLength(0);
    expect(fx2.desk.store.collaboration.listActivity(createdId).some((a) => a.kind === "awaiting_delivery")).toBe(false);
    expect(activeRunningTaskCount(fx2.desk.store, fx2.project)).toBe(1);
    expect(stageLockTaskIds(fx2)).toHaveLength(1);
    expect(fx2.session.pendingWaitCount()).toBe(0);

    // Same-timestamp idle/0 -> idle/1 during inspect also triggers re-verification before commit.
    const fx3 = await openDesk(1);
    const mutexPool3 = stagePool(fx3, "release-mutex");
    const tpl3 = await makeTemplate(fx3, [agentStage("同时间戳接管", 0, { resourceClaims: [{ poolId: mutexPool3, cost: 1 }] })]);
    const task3 = await makeTask(fx3, "同时间戳接管转等待", tpl3);
    const ext3 = "agt_ext_0to1_samets";
    fx3.session.agents.push(sampleAgent({ id: ext3, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: t0 }));
    fx3.session.emitAgents();
    let releaseInspect3!: () => void;
    let calls3 = 0;
    const orig3 = fx3.session.refreshAgent.bind(fx3.session);
    fx3.session.refreshAgent = async (id: string) => {
      calls3 += 1;
      if (calls3 === 1) {
        const stale = { ...fx3.session.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 0, updatedAt: t0 };
        await new Promise<void>((resolve) => { releaseInspect3 = resolve; });
        return stale;
      }
      return orig3(id);
    };
    const attachPromise3 = json(fx3.desk, fx3.auth, "POST", `/api/tasks/${task3}/attach-session`, {
      connectionId: fx3.connection,
      agentId: ext3,
      mode: "adopt",
    });
    await vi.waitFor(() => { expect(calls3).toBe(1); });
    setAgent(fx3, ext3, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: t0 });
    fx3.session.emitAgents();
    releaseInspect3();
    expect((await attachPromise3).status).toBe(201);
    await settle();
    expect(calls3).toBeGreaterThanOrEqual(2);
    expect(fx3.desk.store.tasks.getTask(task3)?.workflow_state).toBe("running");
    expect(fx3.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: task3, types: ["inbox.entered"] }).events).toHaveLength(0);
    expect(fx3.session.pendingWaitCount()).toBe(0);
  });

  it("rejects adopt with retryable 409 and zero writes when continuous updates conflict through the final verification attempt (both entrypoints)", async () => {
    const ts = [
      "2026-11-10T13:21:00.000Z",
      "2026-11-10T13:21:05.000Z",
      "2026-11-10T13:21:10.000Z",
      "2026-11-10T13:21:15.000Z",
      "2026-11-10T13:21:20.000Z",
    ] as const;

    for (const entrypoint of ["existing", "create"] as const) {
      const fx = await openDesk(1);
      const mutexPool = stagePool(fx, "release-mutex");
      const tpl = await makeTemplate(fx, [agentStage("接管阶段", 0, { resourceClaims: [{ poolId: mutexPool, cost: 1 }] })]);
      const existingTaskId = entrypoint === "existing" ? await makeTask(fx, "连续更新冲突", tpl) : null;
      const admin = entrypoint === "create" ? await issueAdmin(fx) : null;
      const extId = `agt_ext_exhaust_${entrypoint}`;
      fx.session.agents.push(sampleAgent({ id: extId, cwd: "/work/app", status: "running", waitingOn: 1, updatedAt: ts[0] }));
      fx.session.emitAgents();

      const releases: Array<() => void> = [];
      let calls = 0;
      const orig = fx.session.refreshAgent.bind(fx.session);
      fx.session.refreshAgent = async (id: string) => {
        calls += 1;
        const current = fx.session.agents.find((a) => a.id === id);
        if (!current) return orig(id);
        const captured = { ...current };
        await new Promise<void>((resolve) => { releases.push(resolve); });
        return captured;
      };

      const reqPromise = entrypoint === "existing"
        ? json(fx.desk, fx.auth, "POST", `/api/tasks/${existingTaskId}/attach-session`, {
            connectionId: fx.connection,
            agentId: extId,
            mode: "adopt",
          })
        : fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
            method: "POST",
            headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
            body: JSON.stringify({
              title: "新建连续更新冲突",
              projectId: fx.project,
              templateId: tpl,
              attachSession: { connectionId: fx.connection, agentId: extId, mode: "adopt" },
            }),
          });

      // Attempt 1 captures running/1, directory moves to idle/1 before release.
      await vi.waitFor(() => { expect(calls).toBe(1); });
      setAgent(fx, extId, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: ts[1] });
      fx.session.emitAgents();
      releases[0]!();

      // Attempt 2 captures idle/1, directory moves to idle/0 before release.
      await vi.waitFor(() => { expect(calls).toBe(2); });
      setAgent(fx, extId, { status: "idle", waitingOn: 0, activeTurn: null, updatedAt: ts[2] });
      fx.session.emitAgents();
      releases[1]!();

      // Attempt 3 (final) captures idle/0, directory moves running -> idle/1 before release.
      await vi.waitFor(() => { expect(calls).toBe(3); });
      setAgent(fx, extId, { status: "running", waitingOn: 0, activeTurn: { turnId: "t-final", startedAt: ts[3] }, updatedAt: ts[3] });
      fx.session.emitAgents();
      setAgent(fx, extId, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: ts[4] });
      fx.session.emitAgents();
      releases[2]!();

      const res = await reqPromise;
      expect(res.status).toBe(409);
      expect((await res.json() as { error: { code: string } }).error.code).toBe("workflow_busy");
      await settle();

      expect(calls).toBe(3);
      if (existingTaskId) {
        expect(fx.desk.store.tasks.getTask(existingTaskId)?.workflow_state).toBe("idle");
        expect(fx.desk.store.tasks.getTask(existingTaskId)?.current_run_id).toBeNull();
        expect(fx.desk.store.runs.listStageRuns(existingTaskId)).toHaveLength(0);
        expect(await inboxReasons(fx, existingTaskId)).toEqual([]);
      } else {
        expect(fx.desk.store.tasks.listTasks({ projectId: fx.project })).toHaveLength(0);
      }
      expect(fx.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] }).events).toHaveLength(0);
      expect(activeRunningTaskCount(fx.desk.store, fx.project)).toBe(0);
      expect(stageLockTaskIds(fx)).toHaveLength(0);
    }
  });

  it("blocks adopt with 409 and zero writes when pendingPermissions arrive on either an intermediate or final verification attempt (both entrypoints)", async () => {
    const ts = [
      "2026-11-10T13:22:00.000Z",
      "2026-11-10T13:22:05.000Z",
      "2026-11-10T13:22:10.000Z",
      "2026-11-10T13:22:15.000Z",
    ] as const;

    for (const entrypoint of ["existing", "create"] as const) {
      for (const timing of ["intermediate", "final"] as const) {
        const fx = await openDesk(1);
        const mutexPool = stagePool(fx, "release-mutex");
        const tpl = await makeTemplate(fx, [agentStage("权限拦截阶段", 0, { resourceClaims: [{ poolId: mutexPool, cost: 1 }] })]);
        const existingTaskId = entrypoint === "existing" ? await makeTask(fx, `权限冲突-${timing}`, tpl) : null;
        const admin = entrypoint === "create" ? await issueAdmin(fx) : null;
        const extId = `agt_ext_perm_${entrypoint}_${timing}`;
        fx.session.agents.push(sampleAgent({ id: extId, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: ts[0] }));
        fx.session.emitAgents();

        const releases: Array<() => void> = [];
        let calls = 0;
        const orig = fx.session.refreshAgent.bind(fx.session);
        fx.session.refreshAgent = async (id: string) => {
          calls += 1;
          const current = fx.session.agents.find((a) => a.id === id);
          if (!current) return orig(id);
          const captured = { ...current, pendingPermissions: [...current.pendingPermissions] };
          if (timing === "intermediate" && calls === 2) return captured;
          await new Promise<void>((resolve) => { releases.push(resolve); });
          return captured;
        };

        const reqPromise = entrypoint === "existing"
          ? json(fx.desk, fx.auth, "POST", `/api/tasks/${existingTaskId}/attach-session`, {
              connectionId: fx.connection,
              agentId: extId,
              mode: "adopt",
            })
          : fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
              method: "POST",
              headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
              body: JSON.stringify({
                title: `新建权限冲突-${timing}`,
                projectId: fx.project,
                templateId: tpl,
                attachSession: { connectionId: fx.connection, agentId: extId, mode: "adopt" },
              }),
            });

        if (timing === "intermediate") {
          await vi.waitFor(() => { expect(calls).toBe(1); });
          setAgent(fx, extId, {
            status: "idle",
            waitingOn: 0,
            pendingPermissions: [{ id: "perm-mid-1", name: "shell", kind: "tool", title: "Approve step", description: null }],
            updatedAt: ts[1],
          });
          fx.session.emitAgents();
          releases[0]!();
        } else {
          await vi.waitFor(() => { expect(calls).toBe(1); });
          setAgent(fx, extId, { status: "idle", waitingOn: 1, updatedAt: ts[1] });
          fx.session.emitAgents();
          releases[0]!();

          await vi.waitFor(() => { expect(calls).toBe(2); });
          setAgent(fx, extId, { status: "idle", waitingOn: 0, updatedAt: ts[2] });
          fx.session.emitAgents();
          releases[1]!();

          await vi.waitFor(() => { expect(calls).toBe(3); });
          setAgent(fx, extId, {
            status: "idle",
            waitingOn: 0,
            pendingPermissions: [{ id: "perm-final-1", name: "shell", kind: "tool", title: "Approve final", description: null }],
            updatedAt: ts[3],
          });
          fx.session.emitAgents();
          releases[2]!();
        }

        const res = await reqPromise;
        expect(res.status).toBe(409);
        const body = await res.json() as { error: { code: string } };
        expect(body.error.code).toBe(timing === "intermediate" ? "session_has_permissions" : "workflow_busy");
        await settle();

        if (existingTaskId) {
          expect(fx.desk.store.tasks.getTask(existingTaskId)?.workflow_state).toBe("idle");
          expect(fx.desk.store.runs.listStageRuns(existingTaskId)).toHaveLength(0);
          expect(await inboxReasons(fx, existingTaskId)).toEqual([]);
        } else {
          expect(fx.desk.store.tasks.listTasks({ projectId: fx.project })).toHaveLength(0);
        }
        expect(fx.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] }).events).toHaveLength(0);
        expect(activeRunningTaskCount(fx.desk.store, fx.project)).toBe(0);
        expect(stageLockTaskIds(fx)).toHaveLength(0);
      }
    }
  });

  it("re-verifies when a cached session disappears from directory mid-inspect (404 when deleted, succeeds when live partial-directory hit) on both entrypoints", async () => {
    const t0 = "2026-11-10T13:23:00.000Z";
    const t1 = "2026-11-10T13:23:05.000Z";

    for (const entrypoint of ["existing", "create"] as const) {
      // Subcase A: session actually disappears on host -> re-verify returns 404 agent_missing with zero writes.
      const fxGone = await openDesk(1);
      const mutexPoolGone = stagePool(fxGone, "release-mutex");
      const tplGone = await makeTemplate(fxGone, [agentStage("消失核实", 0, { resourceClaims: [{ poolId: mutexPoolGone, cost: 1 }] })]);
      const existingGone = entrypoint === "existing" ? await makeTask(fxGone, "目录消失真实删除", tplGone) : null;
      const adminGone = entrypoint === "create" ? await issueAdmin(fxGone) : null;
      const extGone = `agt_ext_gone_${entrypoint}`;
      fxGone.session.agents.push(sampleAgent({ id: extGone, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: t0 }));
      fxGone.session.emitAgents();

      let releaseGone!: () => void;
      let callsGone = 0;
      const origGone = fxGone.session.refreshAgent.bind(fxGone.session);
      fxGone.session.refreshAgent = async (id: string) => {
        callsGone += 1;
        if (callsGone === 1) {
          const captured = { ...fxGone.session.agents.find((a) => a.id === id)! };
          await new Promise<void>((resolve) => { releaseGone = resolve; });
          return captured;
        }
        return origGone(id);
      };

      const reqGone = entrypoint === "existing"
        ? json(fxGone.desk, fxGone.auth, "POST", `/api/tasks/${existingGone}/attach-session`, {
            connectionId: fxGone.connection,
            agentId: extGone,
            mode: "adopt",
          })
        : fxGone.desk.app.request("http://localhost/api/agent/v1/tasks", {
            method: "POST",
            headers: { authorization: `Bearer ${adminGone}`, "content-type": "application/json" },
            body: JSON.stringify({
              title: "新建目录消失真实删除",
              projectId: fxGone.project,
              templateId: tplGone,
              attachSession: { connectionId: fxGone.connection, agentId: extGone, mode: "adopt" },
            }),
          });

      await vi.waitFor(() => { expect(callsGone).toBe(1); });
      fxGone.session.agents = fxGone.session.agents.filter((a) => a.id !== extGone);
      fxGone.session.emitAgents();
      releaseGone();

      const resGone = await reqGone;
      expect(resGone.status).toBe(404);
      expect((await resGone.json() as { error: { code: string } }).error.code).toBe("agent_missing");
      expect(callsGone).toBe(2);
      if (existingGone) {
        expect(fxGone.desk.store.tasks.getTask(existingGone)?.workflow_state).toBe("idle");
        expect(fxGone.desk.store.runs.listStageRuns(existingGone)).toHaveLength(0);
      } else {
        expect(fxGone.desk.store.tasks.listTasks({ projectId: fxGone.project })).toHaveLength(0);
      }
      expect(fxGone.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] }).events).toHaveLength(0);
      expect(activeRunningTaskCount(fxGone.desk.store, fxGone.project)).toBe(0);
      expect(stageLockTaskIds(fxGone)).toHaveLength(0);

      // Subcase B: directory temporarily drops the entry, but live host still confirms idle/1 -> succeeds as running.
      const fxPartial = await openDesk(1);
      const mutexPoolPartial = stagePool(fxPartial, "release-mutex");
      const tplPartial = await makeTemplate(fxPartial, [agentStage("局部目录核实", 0, { resourceClaims: [{ poolId: mutexPoolPartial, cost: 1 }] })]);
      const existingPartial = entrypoint === "existing" ? await makeTask(fxPartial, "局部目录丢项仍存活", tplPartial) : null;
      const adminPartial = entrypoint === "create" ? await issueAdmin(fxPartial) : null;
      const extPartial = `agt_ext_partial_${entrypoint}`;
      const liveWaiting = sampleAgent({ id: extPartial, cwd: "/work/app", status: "idle", waitingOn: 1, updatedAt: t1 });
      fxPartial.session.agents.push(sampleAgent({ id: extPartial, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: t0 }));
      fxPartial.session.emitAgents();

      let releasePartial!: () => void;
      let callsPartial = 0;
      fxPartial.session.refreshAgent = async (id: string) => {
        callsPartial += 1;
        if (callsPartial === 1) {
          const captured = { ...fxPartial.session.agents.find((a) => a.id === id)! };
          await new Promise<void>((resolve) => { releasePartial = resolve; });
          return captured;
        }
        return { ...liveWaiting };
      };

      const reqPartial = entrypoint === "existing"
        ? json(fxPartial.desk, fxPartial.auth, "POST", `/api/tasks/${existingPartial}/attach-session`, {
            connectionId: fxPartial.connection,
            agentId: extPartial,
            mode: "adopt",
          })
        : fxPartial.desk.app.request("http://localhost/api/agent/v1/tasks", {
            method: "POST",
            headers: { authorization: `Bearer ${adminPartial}`, "content-type": "application/json" },
            body: JSON.stringify({
              title: "新建局部目录丢项仍存活",
              projectId: fxPartial.project,
              templateId: tplPartial,
              attachSession: { connectionId: fxPartial.connection, agentId: extPartial, mode: "adopt" },
            }),
          });

      await vi.waitFor(() => { expect(callsPartial).toBe(1); });
      fxPartial.session.agents = fxPartial.session.agents.filter((a) => a.id !== extPartial);
      fxPartial.session.emitAgents();
      releasePartial();

      const resPartial = await reqPartial;
      expect(resPartial.status).toBe(201);
      const targetId = existingPartial ?? (await resPartial.json() as { task: { id: string } }).task.id;
      await settle();
      expect(callsPartial).toBeGreaterThanOrEqual(2);
      expect(fxPartial.desk.store.tasks.getTask(targetId)?.workflow_state).toBe("running");
      expect(fxPartial.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, taskId: targetId, types: ["inbox.entered"] }).events).toHaveLength(0);
      expect(await inboxReasons(fxPartial, targetId)).toEqual([]);
      expect(activeRunningTaskCount(fxPartial.desk.store, fxPartial.project)).toBe(1);
      expect(stageLockTaskIds(fxPartial)).toHaveLength(1);
      expect(fxPartial.session.pendingWaitCount()).toBe(0);
    }
  });

  it("attaches exactly one new wait when turn-less wakeup precedes late old wait receipt, and stays idle/1 without looping when still waiting", async () => {
    // Order A: wakeup without turnId arrives BEFORE old idle/1 wait resolves
    const fxA = await openDesk(0);
    const tplA = await makeTemplate(fxA, [agentStage("唤醒乱序阶段", 0)]);
    const taskA = await makeTask(fxA, "唤醒先于旧回执", tplA);
    await startTask(fxA, taskA);
    const runA = fxA.desk.store.tasks.getTask(taskA)!.current_run_id!;
    const agentA = fxA.desk.store.runs.getStageRun(runA)!.paseo_agent_id!;
    let refreshCallsA = 0;
    const origRefreshA = fxA.session.refreshAgent.bind(fxA.session);
    fxA.session.refreshAgent = async (id: string) => {
      refreshCallsA += 1;
      return origRefreshA(id);
    };

    setAgent(fxA, agentA, { status: "running", waitingOn: 0, activeTurn: { turnId: "turn-old", startedAt: "2026-11-10T13:30:00.000Z" }, updatedAt: "2026-11-10T13:30:00.000Z" });
    fxA.session.emitAgents();
    setAgent(fxA, agentA, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: "2026-11-10T13:30:05.000Z" });
    fxA.session.emitAgents();
    setAgent(fxA, agentA, { status: "running", waitingOn: 0, activeTurn: null, updatedAt: "2026-11-10T13:30:10.000Z" });
    fxA.session.emitAgents();
    // Late old wait receipt finally resolves for the earlier idle/1 turn.
    fxA.session.releaseWait({ status: "idle", error: null, lastMessage: "old wait", waitingOn: 1 });

    await vi.waitFor(() => {
      expect(fxA.session.pendingWaitCount()).toBe(1);
    });
    expect(refreshCallsA).toBe(1);
    expect(fxA.desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");

    // New turn finishes without any further directory push: the single attached wait converges to awaiting_delivery.
    setAgent(fxA, agentA, { status: "idle", waitingOn: 0, activeTurn: null, updatedAt: "2026-11-10T13:30:20.000Z" });
    fxA.session.releaseWait({ status: "idle", error: null, lastMessage: "new turn done", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fxA.desk.store.tasks.getTask(taskA)?.workflow_state).toBe("awaiting_delivery");
    });
    expect(fxA.session.pendingWaitCount()).toBe(0);

    // Order B: old idle/1 wait resolves BEFORE turn-less wakeup arrives
    const fxB = await openDesk(0);
    const tplB = await makeTemplate(fxB, [agentStage("唤醒顺序阶段", 0)]);
    const taskB = await makeTask(fxB, "旧回执先于唤醒", tplB);
    await startTask(fxB, taskB);
    const runB = fxB.desk.store.tasks.getTask(taskB)!.current_run_id!;
    const agentB = fxB.desk.store.runs.getStageRun(runB)!.paseo_agent_id!;

    setAgent(fxB, agentB, { status: "running", waitingOn: 0, activeTurn: { turnId: "turn-old", startedAt: "2026-11-10T13:31:00.000Z" }, updatedAt: "2026-11-10T13:31:00.000Z" });
    fxB.session.emitAgents();
    setAgent(fxB, agentB, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: "2026-11-10T13:31:05.000Z" });
    fxB.session.emitAgents();
    fxB.session.releaseWait({ status: "idle", error: null, lastMessage: "old wait", waitingOn: 1 });
    await settle();
    expect(fxB.session.pendingWaitCount()).toBe(0);
    expect(fxB.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");

    setAgent(fxB, agentB, { status: "running", waitingOn: 0, activeTurn: null, updatedAt: "2026-11-10T13:31:10.000Z" });
    fxB.session.emitAgents();
    await vi.waitFor(() => {
      expect(fxB.session.pendingWaitCount()).toBe(1);
    });
    setAgent(fxB, agentB, { status: "idle", waitingOn: 0, activeTurn: null, updatedAt: "2026-11-10T13:31:20.000Z" });
    fxB.session.releaseWait({ status: "idle", error: null, lastMessage: "new turn done", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fxB.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("awaiting_delivery");
    });

    // Control C: wait resolves idle/1 before directory updates cache (cache still running), but live agent IS idle/1 -> no wait loop!
    const fxC = await openDesk(0);
    const tplC = await makeTemplate(fxC, [agentStage("真等待对照", 0)]);
    const taskC = await makeTask(fxC, "真等待不循环", tplC);
    await startTask(fxC, taskC);
    const runC = fxC.desk.store.tasks.getTask(taskC)!.current_run_id!;
    const agentC = fxC.desk.store.runs.getStageRun(runC)!.paseo_agent_id!;
    setAgent(fxC, agentC, { status: "running", waitingOn: 0, activeTurn: { turnId: "turn-old", startedAt: "2026-11-10T13:32:00.000Z" }, updatedAt: "2026-11-10T13:32:00.000Z" });
    fxC.session.emitAgents();
    // Server transitioned to idle/1 without directory push yet; wait receipt arrives first.
    setAgent(fxC, agentC, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: "2026-11-10T13:32:05.000Z" });
    fxC.session.releaseWait({ status: "idle", error: null, lastMessage: "waiting", waitingOn: 1 });
    await settle();
    expect(fxC.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("running");
    expect(fxC.session.pendingWaitCount()).toBe(0);

    // Order D: turn-less wakeup precedes late old idle/0 wait receipt (activeWatch.wokeAfterIdle prevents false parkIdle)
    const fxD = await openDesk(0);
    const tplD = await makeTemplate(fxD, [agentStage("零等待旧回执阶段", 0)]);
    const taskD = await makeTask(fxD, "唤醒先于零等待旧回执", tplD);
    await startTask(fxD, taskD);
    const runD = fxD.desk.store.tasks.getTask(taskD)!.current_run_id!;
    const agentD = fxD.desk.store.runs.getStageRun(runD)!.paseo_agent_id!;
    setAgent(fxD, agentD, { status: "running", waitingOn: 0, activeTurn: { turnId: "turn-old", startedAt: "2026-11-10T13:33:00.000Z" }, updatedAt: "2026-11-10T13:33:00.000Z" });
    fxD.session.emitAgents();
    setAgent(fxD, agentD, { status: "idle", waitingOn: 1, activeTurn: null, updatedAt: "2026-11-10T13:33:05.000Z" });
    fxD.session.emitAgents();
    setAgent(fxD, agentD, { status: "running", waitingOn: 0, activeTurn: null, updatedAt: "2026-11-10T13:33:10.000Z" });
    fxD.session.emitAgents();
    fxD.session.releaseWait({ status: "idle", error: null, lastMessage: "late zero wait", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fxD.session.pendingWaitCount()).toBe(1);
    });
    expect(fxD.desk.store.tasks.getTask(taskD)?.workflow_state).toBe("running");
    expect(await inboxReasons(fxD, taskD)).toEqual([]);
  });

  it("escalates pendingPermissions on a closed waitingOn > 0 session into blocked permission state", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("回收权限阶段", 0)]);
    const taskId = await makeTask(fx, "closed等待新增权限", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;

    setAgent(fx, agentId, { status: "closed", resumable: true, waitingOn: 1, activeTurn: null, updatedAt: "2026-11-10T13:40:00.000Z" });
    fx.session.emitAgents();
    await settle();
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");

    setAgent(fx, agentId, {
      status: "closed",
      resumable: true,
      waitingOn: 1,
      pendingPermissions: [{ id: "perm-closed-1", name: "shell", kind: "tool", title: "Approve delegated step", description: null }],
      updatedAt: "2026-11-10T13:40:05.000Z",
    });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("blocked");
    });
    expect(await inboxReasons(fx, taskId)).toContain("permission");
  });

  it("clears tracked after commitWait triggers requestLiveCheck (reuse_baseline or onTerminal cache check) and lands in waitingOn > 0", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("核实跟踪清理", 0)]);
    const taskId = await makeTask(fx, "tracked不泄漏", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;

    setAgent(fx, agentId, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T14:10:00.000Z" });
    fx.session.emitAgents();
    const origRefresh = fx.session.refreshAgent.bind(fx.session);
    let nextLiveWaiting = 1;
    fx.session.refreshAgent = async (id: string) => {
      const base = await origRefresh(id);
      return base ? { ...base, status: "idle", waitingOn: nextLiveWaiting } : null;
    };
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(fx.session.pendingWaitCount()).toBe(0);

    setAgent(fx, agentId, { status: "running", activeTurn: null, waitingOn: 0, updatedAt: "2026-11-10T14:11:00.000Z" });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.session.pendingWaitCount()).toBe(1);
    });

    const tsReuse = "2026-11-10T14:12:00.000Z";
    fx.desk.store.runs.updateStageRun(runId, {
      reuse_baseline_json: JSON.stringify({ turnId: "prev-turn", messageId: "msg_reuse_1" }),
      updated_at: tsReuse,
    });
    fx.session.submittedPrompts.push({ agentId, clientMessageId: "msg_reuse_1", turnId: "turn-reuse-new" });
    nextLiveWaiting = 1;
    setAgent(fx, agentId, { status: "idle", activeTurn: null, waitingOn: 1, updatedAt: tsReuse });
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: null, waitingOn: 1 });
    await settle();
    expect(fx.desk.store.runs.getStageRun(runId)?.reuse_baseline_json).toBeNull();
    expect(fx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(fx.session.pendingWaitCount()).toBe(0);

    setAgent(fx, agentId, { status: "running", activeTurn: null, waitingOn: 0, updatedAt: "2026-11-10T14:13:00.000Z" });
    fx.session.emitAgents();
    await vi.waitFor(() => {
      expect(fx.session.pendingWaitCount()).toBe(1);
    });
  });

  it("supersedes an in-flight live check after Folio restart even when agentNotes starts empty", async () => {
    const fx = await openDesk(0);
    const tpl = await makeTemplate(fx, [agentStage("空Note重启核验", 0)]);
    const taskId = await makeTask(fx, "空Note归零", tpl);
    await startTask(fx, taskId);
    const runId = fx.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = fx.desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    const sameTs = "2026-11-10T14:20:00.000Z";
    const dataDir = path.join(fx.root, "desk");
    await fx.desk.close();

    const freshSession = new FakeSession();
    freshSession.holdWaits = true;
    freshSession.agents = [sampleAgent({ id: agentId, cwd: "/work/app", status: "idle", waitingOn: 1, updatedAt: sameTs })];
    let releaseFirst!: () => void;
    let calls = 0;
    const origRefresh = freshSession.refreshAgent.bind(freshSession);
    freshSession.refreshAgent = async (id: string) => {
      calls += 1;
      if (calls === 1) {
        const stale = { ...freshSession.agents.find((a) => a.id === id)!, status: "idle" as const, waitingOn: 1, updatedAt: sameTs };
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return stale;
      }
      return origRefresh(id);
    };
    const reopened = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => freshSession });
    opened.push({ root: dataDir, close: () => reopened.close() });
    await reopened.bridge.watch(fx.connection);
    await vi.waitFor(() => { expect(calls).toBe(1); });

    freshSession.agents = [sampleAgent({ id: agentId, cwd: "/work/app", status: "idle", waitingOn: 0, updatedAt: sameTs })];
    freshSession.emitAgents();
    await vi.waitFor(() => { expect(calls).toBe(2); });

    releaseFirst();
    await vi.waitFor(() => {
      expect(reopened.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    });
  });
});

describe("explicit stage-release resource pool lock during awaiting_delivery", () => {
  it("keeps stage-release resource pool locked during awaiting_delivery while freeing run-release project pool for other stages", async () => {
    const fx = await openDesk(1);
    const mutexPool = stagePool(fx, "release-mutex");
    const releaseTpl = await makeTemplate(fx, [
      agentStage("准备阶段", 0),
      agentStage("发布阶段", 1, { resourceClaims: [{ poolId: mutexPool, cost: 1 }], defaultRejectPosition: 0 }),
    ], "发布模板");
    const freeTpl = await makeTemplate(fx, [agentStage("常规阶段", 0)], "普通模板");

    const t1 = await makeTask(fx, "占位发布", releaseTpl);
    const t2 = await makeTask(fx, "排队发布", releaseTpl);
    const tFree = await makeTask(fx, "同项目其他阶段", freeTpl);

    await startTask(fx, t1);
    const t1Stage0Run = fx.desk.store.tasks.getTask(t1)!.current_run_id!;
    const t1Stage0Id = fx.desk.store.runs.getStageRun(t1Stage0Run)!.task_stage_id;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${t1}/stages/${t1Stage0Id}/approve`, { expectedRunId: t1Stage0Run })).status).toBe(200);
    await vi.waitFor(() => {
      const stage = fx.desk.store.workflow.getTaskStage(fx.desk.store.tasks.getTask(t1)!.current_stage_id!);
      expect(stage?.name).toBe("发布阶段");
    });

    const t1ReleaseAgent = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(t1)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, t1ReleaseAgent, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T15:00:00.000Z" });
    releaseAllWaits(fx, { status: "idle", error: null, lastMessage: "stopped without deliver", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t1)?.workflow_state).toBe("awaiting_delivery");
    });

    expect(activeRunningTaskCount(fx.desk.store, fx.project)).toBe(0);
    expect(stageLockTaskIds(fx)).toEqual([t1]);

    await startTask(fx, t2);
    const t2Stage0Run = fx.desk.store.tasks.getTask(t2)!.current_run_id!;
    const t2Stage0Id = fx.desk.store.runs.getStageRun(t2Stage0Run)!.task_stage_id;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${t2}/stages/${t2Stage0Id}/approve`, { expectedRunId: t2Stage0Run })).status).toBe(200);
    expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("waiting_slot");

    const detailRes = await json(fx.desk, fx.auth, "GET", `/api/tasks/${t2}`);
    const detail = await detailRes.json() as {
      slotWait: {
        mode: string;
        missing: Array<{ poolId: string; name: string; cause: string; required: number; remaining: number; capacity: number }>;
      } | null;
    };
    expect(detail.slotWait?.mode).toBe("start");
    expect(detail.slotWait?.missing).toEqual([
      expect.objectContaining({ poolId: mutexPool, name: "release-mutex", cause: "capacity", required: 1, remaining: 0, capacity: 1 }),
    ]);
    expect(fx.desk.store.collaboration.listActivity(t2).some((a) => a.kind === "waiting_slot" && a.body.includes("release-mutex"))).toBe(true);

    await startTask(fx, tFree);
    expect(fx.desk.store.tasks.getTask(tFree)?.workflow_state).toBe("running");

    const tFreeRun = fx.desk.store.tasks.getTask(tFree)!.current_run_id!;
    const tFreeStage = fx.desk.store.runs.getStageRun(tFreeRun)!.task_stage_id;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${tFree}/stages/${tFreeStage}/approve`, { expectedRunId: tFreeRun })).status).toBe(200);
    expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("waiting_slot");

    const t1ReleaseRun = fx.desk.store.tasks.getTask(t1)!.current_run_id!;
    const t1Stages = fx.desk.store.workflow.listTaskStages(t1);
    const t1ReleaseStage = t1Stages.find((s) => s.name === "发布阶段")!;
    const t1PrepStage = t1Stages.find((s) => s.name === "准备阶段")!;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${t1}/stages/${t1ReleaseStage.id}/reject`, {
      expectedRunId: t1ReleaseRun,
      targetStageId: t1PrepStage.id,
      reason: "打回释放互斥锁",
    })).status).toBe(200);

    // Rejecting t1 releases release-mutex; t2 (earlier waiting_slot batch) immediately runs while t1 queues on the project pool.
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("running");
    });
    expect(fx.desk.store.tasks.getTask(t1)?.workflow_state).toBe("waiting_slot");
    const afterRejectDetail = await (await json(fx.desk, fx.auth, "GET", `/api/tasks/${t1}`)).json() as {
      slotWait: { missing: Array<{ scope: string; cause: string }> } | null;
    };
    expect(afterRejectDetail.slotWait?.missing).toEqual([
      expect.objectContaining({ scope: "project", cause: "capacity" }),
    ]);

    const t2Run = fx.desk.store.tasks.getTask(t2)!.current_run_id!;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${t2}/close`, {
      reason: "释放项目槽",
      expectedRunId: t2Run,
    })).status).toBe(200);
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t1)?.workflow_state).toBe("running");
    });
  });

  it("reports the blocking pool consistently in both slotWait and waiting_slot activity", async () => {
    const fx = await openDesk(0);
    const sharedPool = stagePool(fx, "shared-lane", { capacity: 1, release: "stage" });
    const strictTpl = await makeTemplate(fx, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: sharedPool, cost: 1 }] })], "严上限");
    const widerTpl = await makeTemplate(fx, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: sharedPool, cost: 1 }] })], "同行");
    const holder = await makeTask(fx, "上限1占位", strictTpl);
    const waiter = await makeTask(fx, "上限1排队", widerTpl);

    await startTask(fx, holder);
    const holderAgent = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(holder)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, holderAgent, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T15:10:00.000Z" });
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: "parked", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(holder)?.workflow_state).toBe("awaiting_delivery");
    });

    await startTask(fx, waiter);
    expect(fx.desk.store.tasks.getTask(waiter)?.workflow_state).toBe("waiting_slot");

    const detail = await (await json(fx.desk, fx.auth, "GET", `/api/tasks/${waiter}`)).json() as {
      slotWait: { mode: string; missing: Array<{ poolId: string; name: string; cause: string; required: number; remaining: number; capacity: number }> } | null;
    };
    expect(detail.slotWait?.mode).toBe("start");
    expect(detail.slotWait?.missing).toEqual([
      expect.objectContaining({ poolId: sharedPool, name: "shared-lane", cause: "capacity", required: 1, remaining: 0, capacity: 1 }),
    ]);
    const waitActivity = fx.desk.store.collaboration.listActivity(waiter).find((row) => row.kind === "waiting_slot");
    expect(waitActivity?.body).toContain("shared-lane");
  });

  it("also holds stage-release pool during execution_error awaiting_delivery and releases on close", async () => {
    const fx = await openDesk(0);
    const mutexPool = stagePool(fx, "release-mutex");
    const tpl = await makeTemplate(fx, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: mutexPool, cost: 1 }] })]);
    const t1 = await makeTask(fx, "报错占位", tpl);
    const t2 = await makeTask(fx, "报错后排队", tpl);
    await startTask(fx, t1);
    const t1Agent = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(t1)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, t1Agent, { status: "error", lastError: "release step failed", waitingOn: 0, updatedAt: "2026-11-10T15:20:00.000Z" });
    fx.session.releaseWait({ status: "error", error: "release step failed", lastMessage: null, waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t1)?.workflow_state).toBe("awaiting_delivery");
    });
    await startTask(fx, t2);
    expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("waiting_slot");

    const t1Run = fx.desk.store.tasks.getTask(t1)!.current_run_id!;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${t1}/close`, { reason: "人工取消", expectedRunId: t1Run })).status).toBe(200);
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(t2)?.workflow_state).toBe("running");
    });
  });

  it("releases run-release pool on awaiting_delivery and excludes auto_reject_parked from stage-release lock", async () => {
    const fx = await openDesk(0);
    const runPool = stagePool(fx, "run-limit", { capacity: 1, release: "run" });
    const anonTpl = await makeTemplate(fx, [agentStage("运行释放", 0, { resourceClaims: [{ poolId: runPool, cost: 1 }] })], "运行释放");
    const a1 = await makeTask(fx, "匿名1", anonTpl);
    const a2 = await makeTask(fx, "匿名2", anonTpl);
    await startTask(fx, a1);
    await startTask(fx, a2);
    expect(fx.desk.store.tasks.getTask(a2)?.workflow_state).toBe("waiting_slot");

    const a1Agent = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(a1)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, a1Agent, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T15:30:00.000Z" });
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: "stop", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(a1)?.workflow_state).toBe("awaiting_delivery");
      expect(fx.desk.store.tasks.getTask(a2)?.workflow_state).toBe("running");
    });

    const keyPool = stagePool(fx, "release-key", { capacity: 1, release: "stage" });
    const keyTpl = await makeTemplate(fx, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: keyPool, cost: 1 }] })], "显式锁");
    const k1 = await makeTask(fx, "自动打回触顶", keyTpl);
    await startTask(fx, k1);
    const k1Run = fx.desk.store.tasks.getTask(k1)!.current_run_id!;
    fx.desk.store.runs.updateStageRun(k1Run, { status: "awaiting_delivery", auto_reject_parked: 1, updated_at: "2026-11-10T15:31:00.000Z" });
    fx.desk.store.tasks.updateTask(k1, { workflow_state: "awaiting_delivery", updated_at: "2026-11-10T15:31:00.000Z" });
    expect(stageLockTaskIds(fx)).not.toContain(k1);
  });

  it("blocks attach_session(adopt) with 409 resource_pool_full on a full stage-release pool (zero writes) while allowing deliver", async () => {
    const fx = await openDesk(0);
    const mutexPool = stagePool(fx, "release-mutex");
    const tpl = await makeTemplate(fx, [
      agentStage("发布阶段", 0, { resourceClaims: [{ poolId: mutexPool, cost: 1 }] }),
      agentStage("收尾阶段", 1),
    ]);
    const holder = await makeTask(fx, "已占位任务", tpl);
    await startTask(fx, holder);
    const holderAgent = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(holder)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, holderAgent, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T15:40:00.000Z" });
    fx.session.releaseWait({ status: "idle", error: null, lastMessage: "parked", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(holder)?.workflow_state).toBe("awaiting_delivery");
    });

    const extId = "agt_external_release";
    fx.session.agents.push(sampleAgent({ id: extId, cwd: "/work/app", status: "idle", waitingOn: 0 }));
    fx.session.emitAgents();

    const candidate = await makeTask(fx, "接管竞争者", tpl);
    const adminToken = await issueAdmin(fx);
    const adoptRes = await fx.desk.app.request(`http://localhost/api/agent/v1/tasks/${candidate}/attach-session`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: fx.connection, agentId: extId, mode: "adopt" }),
    });
    expect(adoptRes.status).toBe(409);
    const adoptBody = await adoptRes.json() as { error: { code: string; message: string } };
    expect(adoptBody.error.code).toBe("resource_pool_full");
    expect(fx.desk.store.tasks.getTask(candidate)?.workflow_state).toBe("idle");
    expect(fx.desk.store.runs.listStageRuns(candidate)).toHaveLength(0);

    const taskCountBefore = fx.desk.store.tasks.listTasks({}).length;
    const createAdoptRes = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "新建接管失败应回滚",
        projectId: fx.project,
        templateId: tpl,
        attachSession: { connectionId: fx.connection, agentId: extId, mode: "adopt" },
      }),
    });
    expect(createAdoptRes.status).toBe(409);
    const createAdoptBody = await createAdoptRes.json() as { error: { code: string; message: string } };
    expect(createAdoptBody.error.code).toBe("resource_pool_full");
    expect(fx.desk.store.tasks.listTasks({})).toHaveLength(taskCountBefore);

    const deliverRes = await json(fx.desk, fx.auth, "POST", `/api/tasks/${candidate}/attach-session`, {
      connectionId: fx.connection,
      agentId: extId,
      mode: "deliver",
      summary: "已外部完成发布",
    });
    expect(deliverRes.status).toBe(201);
    expect(fx.desk.store.tasks.getTask(candidate)?.workflow_state).toBe("running");
  });

  it("allows moving a parked lock-free task into a full project while blocking cross-project move of an active stage-lock holder", async () => {
    const fx = await openDesk(0);
    const fullProject = await createProject(fx, "满额目标项目", 1);
    const shipPool = stagePool(fx, "ship", { capacity: 1, release: "stage" });
    const plainTpl = await makeTemplate(fx, [agentStage("常规阶段", 0)], "普通");
    const keyTpl = await makeTemplate(fx, [agentStage("发布阶段", 0, { resourceClaims: [{ poolId: shipPool, cost: 1 }] })], "互斥");

    const filler = await makeTask(fx, "目标在跑", plainTpl, fullProject);
    await startTask(fx, filler);
    expect(activeRunningTaskCount(fx.desk.store, fullProject)).toBe(1);

    const plainParked = await makeTask(fx, "普通待交付", plainTpl, fx.project);
    await startTask(fx, plainParked);
    const plainRunId = fx.desk.store.tasks.getTask(plainParked)!.current_run_id!;
    const plainAgentId = fx.desk.store.runs.getStageRun(plainRunId)!.paseo_agent_id!;
    setAgent(fx, plainAgentId, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T16:10:00.000Z" });
    const fillerAgentId = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(filler)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, fillerAgentId, { status: "running", activeTurn: { turnId: "filler-turn", startedAt: "2026-11-10T16:00:00.000Z" }, updatedAt: "2026-11-10T16:05:00.000Z" });
    fx.session.emitAgents();
    releaseAllWaits(fx, { status: "idle", error: null, lastMessage: "stop", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(plainParked)?.workflow_state).toBe("awaiting_delivery");
    });
    const movePlain = await json(fx.desk, fx.auth, "PATCH", `/api/tasks/${plainParked}`, {
      projectId: fullProject,
      keepBoundWorkflow: true,
    });
    expect(movePlain.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(plainParked)?.workflow_state).toBe("awaiting_delivery");
    expect(fx.desk.store.runs.getStageRun(plainRunId)?.status).toBe("awaiting_delivery");

    const targetShipProject = await createProject(fx, "互斥满桶目标", 0);
    const targetHolder = await makeTask(fx, "目标互斥占位", keyTpl, targetShipProject);
    await startTask(fx, targetHolder);
    const targetHolderAgentId = fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(targetHolder)!.current_run_id!)!.paseo_agent_id!;
    setAgent(fx, targetHolderAgentId, { status: "running", activeTurn: { turnId: "target-turn", startedAt: "2026-11-10T16:11:00.000Z" }, updatedAt: "2026-11-10T16:11:00.000Z" });

    const srcHolder = await makeTask(fx, "源互斥待交付", keyTpl, fx.project);
    const srcWaiter = await makeTask(fx, "源互斥排队", keyTpl, fx.project);
    await startTask(fx, srcHolder);
    const srcHolderRunId = fx.desk.store.tasks.getTask(srcHolder)!.current_run_id!;
    const srcHolderAgentId = fx.desk.store.runs.getStageRun(srcHolderRunId)!.paseo_agent_id!;
    setAgent(fx, srcHolderAgentId, { status: "idle", waitingOn: 0, updatedAt: "2026-11-10T16:12:00.000Z" });
    fx.session.emitAgents();
    releaseAllWaits(fx, { status: "idle", error: null, lastMessage: "stop", waitingOn: 0 });
    await vi.waitFor(() => {
      expect(fx.desk.store.tasks.getTask(srcHolder)?.workflow_state).toBe("awaiting_delivery");
    });
    await startTask(fx, srcWaiter);
    expect(fx.desk.store.tasks.getTask(srcWaiter)?.workflow_state).toBe("waiting_slot");

    const moveKey = await json(fx.desk, fx.auth, "PATCH", `/api/tasks/${srcHolder}`, {
      projectId: targetShipProject,
      keepBoundWorkflow: true,
    });
    expect(moveKey.status).toBe(409);
    expect((await moveKey.json() as { error: { code: string } }).error.code).toBe("resource_claim_active");
    expect(fx.desk.store.tasks.getTask(srcHolder)?.project_id).toBe(fx.project);
    expect(fx.desk.store.tasks.getTask(srcHolder)?.workflow_state).toBe("awaiting_delivery");
    expect(fx.desk.store.runs.getStageRun(srcHolderRunId)?.status).toBe("awaiting_delivery");
    expect(fx.desk.store.tasks.getTask(srcWaiter)?.workflow_state).toBe("waiting_slot");
  });
});
