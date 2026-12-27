import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { hashToken } from "../server/crypto.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { openLiveSession, type DeskSession, type WaitReceipt } from "../server/paseo/official.js";
import { activeRunningTaskCount, fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * The transport can lose a wait or an inspect without a daemon answer. Each call
 * stays pending until the test settles it, so R1/R2 ordering is explicit.
 */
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

  override pendingWaitCount(): number {
    return this.waitsInFlight.length;
  }

  resolveWait(receipt: WaitReceipt): void {
    const next = this.waitsInFlight.shift();
    if (!next) throw new Error("no wait in flight");
    next.resolve(receipt);
  }

  rejectWait(error: unknown): void {
    const next = this.waitsInFlight.shift();
    if (!next) throw new Error("no wait in flight");
    next.reject(error);
  }

  override async refreshAgent(agentId: string): Promise<NormalizedAgent | null> {
    this.refreshCalls += 1;
    const next = deferred<NormalizedAgent | null>();
    this.checksInFlight.push({ agentId, deferred: next });
    return next.promise;
  }

  pendingCheckCount(): number {
    return this.checksInFlight.length;
  }

  resolveCheck(agent: NormalizedAgent | null): void {
    this.settleCheckAt(0, agent);
  }

  rejectCheck(error: unknown): void {
    this.rejectCheckAt(0, error);
  }

  settleCheckAt(index: number, agent: NormalizedAgent | null): void {
    const [next] = this.checksInFlight.splice(index, 1);
    if (!next) throw new Error(`no check in flight at ${index}`);
    next.deferred.resolve(agent);
  }

  rejectCheckAt(index: number, error: unknown): void {
    const [next] = this.checksInFlight.splice(index, 1);
    if (!next) throw new Error(`no check in flight at ${index}`);
    next.deferred.reject(error);
  }

  override async createAgent(options: Parameters<FakeSession["createAgent"]>[0]): ReturnType<FakeSession["createAgent"]> {
    if (this.createFailure) {
      const failure = this.createFailure;
      this.createFailure = null;
      // A create that left this process is "sent, outcome unknown": count it once and do not send again.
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

async function bootControlled(
  session: ControlledSession,
  dataDir?: string,
  endpoints?: Record<string, ControlledSession>,
  createConfirmDelaysMs?: number[],
): Promise<OpenedFolio & { root: string; passphrase: string; session: ControlledSession }> {
  const root = dataDir ? path.dirname(dataDir) : await mkdtemp(path.join(tmpdir(), "folio-recovery-"));
  const dir = dataDir ?? path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: ({ url }) => {
      if (!endpoints) return session;
      const target = endpoints[url];
      if (!target) throw new Error(`unexpected test endpoint: ${url}`);
      return target;
    }, waitTimeoutMs: 30, timerPollMs: 0, ...(createConfirmDelaysMs ? { createConfirmDelaysMs } : {}) },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase, session };
  opened.push(openedDesk);
  return openedDesk;
}

type Desk = OpenedFolio & { root: string; passphrase: string; session: ControlledSession };

type Fixture = {
  desk: Desk;
  auth: Auth;
  connectionId: string;
  projectId: string;
  taskId: string;
  stageId: string;
  token: string;
  runId: string;
};

type Prepared = {
  desk: Desk;
  auth: Auth;
  connectionId: string;
  projectId: string;
  taskId: string;
  stageId: string;
};

function ledgerSession(): ControlledSession {
  const session = new ControlledSession();
  session.serverId = "srv_recovery";
  session.creationLifecycle = true;
  return session;
}

function transportClosed(): Error {
  return Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });
}

function ledgerResult(phase: "accepted" | "workspace_ready" | "agent_ready" | "prompt_started" | "completed" | "failed", extra: {
  agentId?: string | null;
  error?: string | null;
  outcomeUnknown?: boolean;
} = {}) {
  return {
    supported: true as const,
    error: null,
    snapshot: {
      kind: "agent" as const,
      idempotencyKey: "ledger",
      revision: 1,
      phase,
      workspaceId: "workspace_1",
      agentId: extra.agentId ?? null,
      error: extra.error ?? null,
      outcomeUnknown: extra.outcomeUnknown === true,
    },
  };
}

function failCreates(session: ControlledSession, times: number): void {
  const original = ControlledSession.prototype.createAgent;
  let left = times;
  session.createAgent = async (options) => {
    if (left > 0) {
      left -= 1;
      session.creates.push({ agentId: "agt_unknown", options });
      throw transportClosed();
    }
    return original.call(session, options);
  };
}

async function beginLostCreate(desk: Desk): Promise<Fixture> {
  const prepared = await prepareAgentTask(desk);
  desk.session.agents = [sampleAgent({ id: "agt_unrelated", status: "idle" })];
  desk.session.emitAgents();
  const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
  expect(started.status).toBe(200);
  await until(() => desk.session.creates.length >= 1);
  const task = desk.store.tasks.getTask(prepared.taskId)!;
  const runId = task.current_run_id!;
  return { ...prepared, token: desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "", runId };
}

async function prepareAgentTask(desk: Desk, providers = ["omp/viate/grok-4.7"], url?: string): Promise<Prepared> {
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth, url);
  const projectId = await makeProject(desk, auth, connectionId, 1);
  const templateId = await makeTemplate(desk, auth, [stage("开发实现", "agent", 0, providers)]);
  const taskId = await makeTask(desk, auth, projectId, templateId, "恢复回归");
  const stageId = desk.store.workflow.listTaskStages(taskId)[0]?.id ?? "";
  expect(stageId).toBeTruthy();
  return { desk, auth, connectionId, projectId, taskId, stageId };
}

async function startAgentTask(desk: Desk, providers = ["omp/viate/grok-4.7"], url?: string): Promise<Fixture> {
  const prepared = await prepareAgentTask(desk, providers, url);
  const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
  expect(started.status).toBe(200);
  await until(() => desk.session.pendingWaitCount() > 0);
  const task = desk.store.tasks.getTask(prepared.taskId)!;
  const run = desk.store.runs.getStageRun(task.current_run_id!)!;
  const token = desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
  expect(token).toMatch(/^folio_run_/);
  return { ...prepared, token, runId: run.id };
}

function snapshot(fixture: Fixture) {
  const task = fixture.desk.store.tasks.getTask(fixture.taskId)!;
  // Keep the run under test even after the task releases current_run_id on completion.
  const run = fixture.desk.store.runs.getStageRun(fixture.runId);
  const tokenRow = fixture.desk.store.auth.listRunTokens(fixture.runId)
    .find((row) => row.token_hash === hashToken(fixture.token));
  return {
    task: [task.status, task.workflow_state] as const,
    currentRunId: task.current_run_id,
    agentId: run?.paseo_agent_id ?? null,
    run: run ? ([run.status, run.error] as const) : null,
    blocker: run?.paseo_unreachable_at ?? null,
    blockerReason: run?.paseo_unreachable_reason ?? null,
    slots: activeRunningTaskCount(fixture.desk.store, task.project_id),
    tokens: run ? fixture.desk.store.auth.activeRunTokens(run.id).length : 0,
    originalRevoked: tokenRow?.revoked_at ?? null,
    creates: fixture.desk.session.creates.length,
    waits: fixture.desk.session.pendingWaitCount(),
    checks: fixture.desk.session.pendingCheckCount(),
    unreconciled: run?.unreconciled_nonce ?? null,
  };
}

function recoveryEvidence(fixture: Fixture, step: string, delivery: "eligible" | "blocked_409" | "delivered_200") {
  const { desk, connectionId, taskId, runId } = fixture;
  const state = snapshot(fixture);
  const { phase, ready } = desk.bridge.workflowConnectionState(connectionId);
  return { step, phase, ready, runId, currentRunId: state.currentRunId, agentId: state.agentId,
    stage: desk.store.workflow.listTaskStages(taskId)[0]?.status, run: state.run?.[0], task: state.task,
    originalTokenActive: state.tokens === 1 && state.originalRevoked === null, delivery, slots: state.slots, creates: state.creates };
}

async function disconnect(desk: Desk, connectionId: string): Promise<void> {
  desk.session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
  await desk.bridge.pollOnce(connectionId);
  await tick();
}

async function reconnect(desk: Desk, connectionId: string): Promise<void> {
  desk.session.state = { status: "connected" };
  await desk.bridge.pollOnce(connectionId);
  await tick();
}

it("keeps session usage from the current connection generation, not a delayed old wait", async () => {
  const desk = await bootControlled(new ControlledSession());
  const { auth, connectionId, taskId } = await startAgentTask(desk);
  const remote = desk.session.agents[0]!;
  const lastUsage = { inputTokens: 24, cachedInputTokens: null, outputTokens: null, totalCostUsd: 0,
    contextWindowUsedTokens: 12, contextWindowMaxTokens: 100 };
  await disconnect(desk, connectionId);
  desk.session.agents = [{ ...remote, updatedAt: "2026-01-01T00:02:00Z", lastUsage }];
  await reconnect(desk, connectionId);
  desk.session.resolveWait({ status: "idle", error: null, lastMessage: "old connection output",
    lastUsage: { ...lastUsage, inputTokens: 99 }, usageUpdatedAt: "2026-01-01T00:04:00Z" });
  desk.session.resolveCheck(desk.session.agents[0]!);
  await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "running");
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(await response.json()).toMatchObject({ costSummary: { inputTokens: 24 }, runs: [{ status: "running", lastMessage: null }] });
});

it.each(["running", "paseo_unreachable", "awaiting_delivery"] as const)("direct close fences wait, directory and check receipts from %s", async (state) => {
  const desk = await bootControlled(new ControlledSession());
  const fixture = await startAgentTask(desk, ["omp/viate/grok-4.7", "omp/viate/gpt-5.3-codex"]);
  const { taskId, runId, token, connectionId, auth } = fixture;
  const remote = desk.session.agents[0]!;
  if (state === "awaiting_delivery") {
    desk.session.resolveWait({ status: "idle", error: null, lastMessage: null });
    await until(() => snapshot(fixture).run?.[0] === "awaiting_delivery");
  } else {
    desk.session.agents = [{ ...remote, status: "closed", resumable: true }];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() > 0);
    if (state === "paseo_unreachable") {
      await disconnect(desk, connectionId);
      await until(() => snapshot(fixture).blocker !== null);
    }
  }
  const old = desk.store.runs.getStageRun(runId)!;
  expect(old.status).toBe(state === "awaiting_delivery" ? "awaiting_delivery" : "running");
  const response = await json(desk, auth, "POST", `/api/tasks/${taskId}/close`, { reason: "Vendor shipped it", expectedRunId: runId });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ canceledRunIds: [runId], remoteNotice: {
    hadActiveAgent: true, agentId: remote.id, hostName: desk.store.connections.getConnection(connectionId)!.name, remoteStopped: false,
  } });
  for (const [suffix, method] of [["/deliver", "POST"], ["/reject", "POST"], ["", "PATCH"]]) {
    const res = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}${suffix}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}",
    });
    expect(res.status, suffix).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "agent_auth" } });
  }
  while (desk.session.pendingWaitCount()) desk.session.resolveWait({ status: "error", error: "429 quota", lastMessage: null });
  while (desk.session.pendingCheckCount()) desk.session.resolveCheck(null);
  desk.session.agents = [{ ...remote, status: "idle" }];
  desk.session.emitAgents();
  if (state === "paseo_unreachable") await reconnect(desk, connectionId);
  await flush();
  expect(snapshot(fixture)).toMatchObject({ task: ["closed", "closed"], run: ["canceled", old.error], currentRunId: null,
    blocker: null, tokens: 0, slots: 0, creates: 1 });
  expect(desk.store.runs.listStageRuns(taskId)).toHaveLength(1);
  expect(desk.session.switches).toEqual([]);
  expect(desk.session.archivedAgents).toEqual([]);
  expect(desk.session.archivedWorkspaces).toEqual([]);
  expect(buildInbox(desk.store)).toEqual([]);
});

it("direct close during create ACK releases the slot without waiting and survives restart", async () => {
  const desk = await bootControlled(new ControlledSession());
  const fixture = await prepareAgentTask(desk);
  const { auth, taskId, projectId, connectionId } = fixture;
  const ack = deferred<void>();
  desk.session.createAck = ack;
  const start = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
  await until(() => desk.session.creates.length === 1);
  const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
  const templateId = desk.store.tasks.getTask(taskId)!.template_id;
  const nextId = await makeTask(desk, auth, projectId, templateId, "Queued work");
  expect((await json(desk, auth, "POST", `/api/tasks/${nextId}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(nextId)?.workflow_state).toBe("waiting_slot");
  const closed = await json(desk, auth, "POST", `/api/tasks/${taskId}/close`, { reason: "Not needed", expectedRunId: runId });
  expect(closed.status).toBe(200);
  expect(await closed.json()).toMatchObject({ remoteNotice: { hadActiveAgent: true, agentId: null,
    hostName: desk.store.connections.getConnection(connectionId)!.name, remoteStopped: false } });
  expect(desk.store.auth.activeRunTokens(runId)).toEqual([]);
  expect(activeRunningTaskCount(desk.store, projectId, nextId)).toBe(0);
  await until(() => desk.session.creates.length === 2);
  ack.resolve();
  expect((await start).status).toBe(200);
  await flush();
  expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "closed", current_run_id: null });
  expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "canceled", paseo_agent_id: null });
  expect(desk.store.collaboration.listActivity(taskId).map((row) => row.kind)).toContain("orphan_agent");
  expect(desk.session.pendingWaitCount()).toBe(1); // only the queued task has a watcher
  desk.session.resolveWait({ status: "idle", error: null, lastMessage: null });
  await flush();
  await desk.close();
  const reopened = await bootControlled(new ControlledSession(), path.join(desk.root, "desk"));
  await reopened.engine.start();
  expect(reopened.store.tasks.getTask(taskId)).toMatchObject({ status: "closed", workflow_state: "closed", close_reason: "Not needed" });
  expect(reopened.store.runs.listStageRuns(taskId)).toMatchObject([{ id: runId, status: "canceled" }]);
  expect(reopened.store.auth.activeRunTokens(runId)).toEqual([]);
  expect(reopened.session.creates).toEqual([]);
  expect(buildInbox(reopened.store).some((item) => item.taskId === taskId)).toBe(false);
});

async function detail(desk: Desk, auth: Auth, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { status: string; workflowState: string };
    acceptanceAction: { kind: string; expectedRunId: string | null } | null;
    currentWorkspace: unknown;
    runs: Array<{ id: string; status: string; error: string | null }>;
  }>;
}

async function issueAdmin({ desk, auth }: Prepared): Promise<string> {
  const token = await json(desk, auth, "POST", "/api/tokens", { name: "回归管理员" });
  expect(token.status).toBe(201);
  return (await token.json() as { secret: string }).secret;
}

async function assertRecoveryGate({ desk, auth, taskId, stageId, runId }: Fixture, admin: string): Promise<void> {
  expect((await detail(desk, auth, taskId)).acceptanceAction).toBeNull();
  const expected = { expectedRunId: runId };
  for (const [route, body] of [
    ["accept", expected],
    [`stages/${stageId}/approve`, expected],
    [`stages/${stageId}/reject`, { ...expected, reason: "回归测试" }],
  ] as const) {
    const prefix = `/api/tasks/${taskId}/${route}`;
    const human = await json(desk, auth, "POST", prefix, body);
    expect(human.status).toBe(409);
    expect(await human.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
  }
}

describe("Paseo workflow transport recovery", () => {
  it.each(["idle", "running", "execution error"] as const)("keeps and resumes the original run after online closure from %s", async (before) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = desk.session.agents[0]!;
    const started = recoveryEvidence(fixture, "online_running", "eligible");
    const diagnostic = before === "execution error" ? "disk full [REDACTED]" : null;
    if (before !== "running") {
      desk.session.resolveWait({ status: diagnostic ? "error" : "idle", error: diagnostic ? `disk full ${fixture.token}` : null, lastMessage: null });
      await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    }
    const connected = () => expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
    connected();
    const idle = recoveryEvidence(fixture, "online_idle", "eligible");
    const sameRun = { currentRunId: fixture.runId, agentId: agent.id, blocker: null, blockerReason: null, tokens: 1, originalRevoked: null, creates: 1 };
    const closed = { ...agent, status: "closed" as const, resumable: true };
    desk.session.agents = [closed];
    desk.session.emitAgents();
    await flush();
    if (before === "running") expect(desk.session.pendingCheckCount()).toBe(1);
    if (desk.session.pendingCheckCount()) desk.session.resolveCheck(closed);
    await flush();
    connected();
    expect(snapshot(fixture)).toMatchObject({ ...sameRun, task: ["in_progress", "awaiting_delivery"], run: ["awaiting_delivery", diagnostic], slots: 0 });
    expect(desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.body.includes("闲置回收"))).toHaveLength(1);
    expect(buildInbox(desk.store, "en").find((item) => item.taskId === fixture.taskId)?.reason).toBe(diagnostic ? "execution_error" : "awaiting_delivery");
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
    const collected = recoveryEvidence(fixture, "online_collected", "eligible");

    desk.session.agents = [{ ...closed, status: "running", activeTurn: { turnId: "resumed", startedAt: null } }];
    desk.session.emitAgents();
    await until(() => snapshot(fixture).task[1] === "running");
    if (before === "running") {
      // Old turn receipt must not park the resumed run or clear its wait.
      desk.session.resolveWait({ status: "idle", error: null, lastMessage: "stale receipt" });
      await flush();
      expect(desk.store.runs.getStageRun(fixture.runId)?.last_message).not.toBe("stale receipt");
    }
    connected();
    expect(snapshot(fixture)).toMatchObject({ ...sameRun, task: ["in_progress", "running"], run: ["running", null], slots: 1, waits: 1 });
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
    const resumed = recoveryEvidence(fixture, "online_resumed", "eligible");
    await assertMcpDelivery(fixture, "Resume and deliver");
    expect(snapshot(fixture)).toMatchObject({ agentId: agent.id, task: ["done", "completed"], run: ["delivered", null], slots: 0, tokens: 0, creates: 1 });
    expect(desk.store.runs.listStageRuns(fixture.taskId).map((run) => run.id)).toEqual([fixture.runId]);
    if (before === "idle") console.info(JSON.stringify({ regression: "online_recycle", steps: [started, idle, collected, resumed,
      recoveryEvidence(fixture, "online_delivered", "delivered_200")] }));
  });

  it("records the first idle collection once across restarts and records a later collection after resuming", async () => {
    const first = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(first);
    const agent = first.session.agents[0]!;
    const closed = { ...agent, status: "closed" as const, resumable: true };
    const collections = (desk: Desk) => desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.kind === "paseo_runtime_collected");
    first.session.resolveWait({ status: "idle", error: null, lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(collections(first)).toHaveLength(0);
    first.session.agents = [closed];
    first.session.emitAgents();
    await until(() => first.session.pendingCheckCount() === 1);
    first.session.resolveCheck(closed);
    await until(() => collections(first).length === 1);

    opened.splice(opened.findIndex((item) => item.root === first.root), 1);
    await first.close();
    const second = await bootControlled(new ControlledSession(), path.join(first.root, "desk"));
    second.session.agents = [closed];
    await second.engine.start();
    await second.bridge.watch(fixture.connectionId);
    await until(() => second.session.pendingCheckCount() === 1);
    second.session.resolveCheck(closed);
    await flush();
    expect(collections(second)).toHaveLength(1);
    expect(snapshot({ ...fixture, desk: second })).toMatchObject({ run: ["awaiting_delivery", null], slots: 0, tokens: 1, creates: 0 });

    second.session.agents = [{ ...closed, status: "running", activeTurn: { turnId: "after-restart", startedAt: null } }];
    second.session.emitAgents();
    await until(() => snapshot({ ...fixture, desk: second }).run?.[0] === "running");
    second.session.resolveWait({ status: "idle", error: null, lastMessage: null });
    await until(() => snapshot({ ...fixture, desk: second }).task[1] === "awaiting_delivery");
    second.session.agents = [closed];
    second.session.emitAgents();
    await until(() => second.session.pendingCheckCount() === 1);
    second.session.resolveCheck(closed);
    await until(() => collections(second).length === 2);
    await assertMcpDelivery({ ...fixture, desk: second }, "Deliver after collecting again");
    expect(first.session.creates.length + second.session.creates.length).toBe(1);
  });

  it("checks a missing directory row without revoking the original token when the host still has a resumable closed session", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = desk.session.agents[0]!;
    desk.session.agents = [];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({ run: ["running", null], blocker: null, slots: 1, tokens: 1 });
    desk.session.resolveCheck({ ...agent, status: "closed", workspaceId: "workspace_legacy" });
    await flush();
    expect(snapshot(fixture)).toMatchObject({ currentRunId: fixture.runId, agentId: agent.id, task: ["in_progress", "awaiting_delivery"], blocker: null, slots: 0, tokens: 1, creates: 1 });
    await assertMcpDelivery(fixture, "Deliver without a resident process");
  });

  it("does not report communication loss when the online daemon rejects a lookup", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    desk.session.agents = [];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.rejectCheck(Object.assign(new Error("Agent metadata lookup timed out in daemon storage"), { name: "DaemonRpcError" }));
    await flush();
    expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
    expect(snapshot(fixture)).toMatchObject({ task: ["in_progress", "running"], run: ["running", null], blocker: null, slots: 1, tokens: 1, creates: 1 });
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(desk.session.checksInFlight[0]?.agentId).toBe(snapshot(fixture).agentId);
    desk.session.resolveCheck(null);
    await until(() => snapshot(fixture).task[1] === "failed");
    expect(snapshot(fixture)).toMatchObject({ blocker: null, slots: 0, tokens: 0, creates: 1 });
  });

  it("rechecks a closed Agent when the directory subsequently reports it is no longer resumable", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const closed = { ...desk.session.agents[0]!, status: "closed" as const, resumable: true };
    desk.session.agents = [closed];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(closed);
    await until(() => snapshot(fixture).run?.[0] === "awaiting_delivery");

    const unavailable = { ...closed, resumable: false };
    desk.session.agents = [unavailable];
    desk.session.emitAgents();
    expect(desk.session.pendingCheckCount()).toBe(1);
    expect(snapshot(fixture)).toMatchObject({ run: ["awaiting_delivery", null], blocker: null, slots: 0, tokens: 1 });
    desk.session.resolveCheck(unavailable);
    await until(() => snapshot(fixture).run?.[0] === "error");
    expect(desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure).toBe("not_resumable");
    expect(snapshot(fixture)).toMatchObject({ blocker: null, slots: 0, tokens: 0, creates: 1 });
  });

  it("does not terminalize from a check snapshot older than the current directory", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const closed = { ...desk.session.agents[0]!, status: "closed" as const, resumable: true, updatedAt: "2030-01-01T00:00:02.000Z" };
    desk.session.agents = [closed];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck({ ...closed, resumable: false, updatedAt: "2030-01-01T00:00:01.000Z" });
    await flush();
    expect(snapshot(fixture)).toMatchObject({ run: ["running", null], blocker: null, slots: 1, tokens: 1 });
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(closed);
    await until(() => snapshot(fixture).run?.[0] === "awaiting_delivery");
    await assertMcpDelivery(fixture, "The current host still has the session");
  });

  it.each([
    { reason: "已归档", en: "was archived", fields: { archivedAt: "2026-11-28T03:56:38.000Z" } },
    { reason: "已不存在", en: "no longer exists", fields: null },
    { reason: "无可用持久化会话", en: "no resumable session", fields: { status: "closed", resumable: false } },
  ] as const)("fails with $reason only after authoritative confirmation on a reachable host", async ({ reason, en, fields }) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = desk.session.agents[0]!;
    const answer = fields ? { ...agent, ...fields } : null;
    desk.session.agents = answer ? [answer] : [];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({ run: ["running", null], blocker: null, slots: 1, tokens: 1 });
    desk.session.resolveCheck(answer);
    await flush();
    expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: fixture.runId, agentId: agent.id, task: ["blocked", "failed"], run: ["error", expect.stringContaining(reason)],
      blocker: null, blockerReason: null, slots: 0, tokens: 0, originalRevoked: expect.any(String), creates: 1,
    });
    expect(desk.store.runs.getStageRun(fixture.runId)?.workspace_restore_suggested).toBe(0);
    expect(buildInbox(desk.store, "en").find((item) => item.taskId === fixture.taskId)).toMatchObject({ reason: "workflow_failed", detail: expect.stringContaining(en) });
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toBeNull();
  });

  it("keeps the original run on actual socket loss, then checks and delivers after reconnection", async () => {
    const wire = createServer();
    const sockets = new WebSocketServer({ server: wire });
    const listen = async (port: number) => {
      wire.listen(port, "127.0.0.1");
      await once(wire, "listening");
    };
    const goOffline = async () => {
      const closed = once(wire, "close");
      wire.close();
      for (const socket of sockets.clients) socket.terminate();
      await closed;
    };
    sockets.on("connection", (socket) => socket.on("message", (data) => {
      if (JSON.parse(String(data)).type === "hello") socket.send(JSON.stringify({ type: "session", message: {
        type: "status", payload: { status: "server_info", protocolVersion: 1, serverId: "srv_recovery_fixture", features: { workspaceMultiplicity: true } },
      } }));
    }));
    await listen(0);
    const address = wire.address();
    if (!address || typeof address === "string") throw new Error("missing TCP address");
    const port = address.port;
    const url = `ws://127.0.0.1:${port}/ws`;
    // Keep daemon observations deterministic, but derive reachability from the real SDK socket for the configured URL.
    const session = new class extends ControlledSession {
      link: DeskSession | null = null;
      override async connect() {
        this.link = openLiveSession({ url, clientId: "folio-outage-test", connectTimeoutMs: 2000, reconnect: true });
        await this.link.connect();
      }
      override async close() { await this.link?.close(); }
      override getConnectionState() { return this.link?.getConnectionState() ?? { status: "idle" }; }
    }();
    try {
      const desk = await bootControlled(session, undefined, { [url]: session });
      const fixture = await startAgentTask(desk, undefined, url);
      const agent = session.agents[0]!;
      const sameRun = { currentRunId: fixture.runId, agentId: agent.id, tokens: 1, originalRevoked: null, creates: 1 };
      const admin = await issueAdmin(fixture);
      expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
      expect(snapshot(fixture)).toMatchObject({ ...sameRun, task: ["in_progress", "running"], run: ["running", null], slots: 1 });
      const online = recoveryEvidence(fixture, "connection_ready", "eligible");
      await goOffline();
      expect(wire.listening).toBe(false);
      await until(() => session.getConnectionState().status !== "connected");
      await desk.bridge.pollOnce(fixture.connectionId);
      expect(desk.bridge.workflowConnectionState(fixture.connectionId).ready).toBe(false);
      expect(snapshot(fixture)).toMatchObject({ ...sameRun, task: ["blocked", "blocked"], run: ["running", null], blocker: expect.any(String), slots: 1 });
      expect(buildInbox(desk.store).find((item) => item.taskId === fixture.taskId)).toMatchObject({ reason: "paseo_unreachable", detail: expect.stringContaining("通信中断") });
      await assertRecoveryGate(fixture, admin);
      const offline = recoveryEvidence(fixture, "offline", "blocked_409");

      const closed = { ...agent, status: "closed" as const, resumable: true };
      session.agents = [closed];
      await listen(port);
      await until(async () => {
        await desk.bridge.pollOnce(fixture.connectionId);
        return session.pendingCheckCount() === 1;
      });
      expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
      expect(session.checksInFlight[0]?.agentId).toBe(agent.id);
      session.resolveCheck(closed);
      await flush();
      expect(snapshot(fixture)).toMatchObject({ ...sameRun, task: ["in_progress", "awaiting_delivery"], run: ["awaiting_delivery", null], blocker: null, slots: 0 });
      expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
      const reconnected = recoveryEvidence(fixture, "reconnected_checked", "eligible");
      await assertMcpDelivery(fixture, "Deliver after reconnect");
      expect(snapshot(fixture)).toMatchObject({ agentId: agent.id, task: ["done", "completed"], run: ["delivered", null], slots: 0, tokens: 0, creates: 1 });
      console.info(JSON.stringify({ regression: "actual_socket_loss", steps: [online, offline, reconnected,
        recoveryEvidence(fixture, "reconnected_delivered", "delivered_200")] }));
    } finally {
      await session.close();
      if (wire.listening) await goOffline();
      sockets.close();
    }
  });

  it("ignores an old generation create rejection and reconciles without resending", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    const ack = deferred<void>();
    desk.session.createAck = ack;
    const starting = json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    await until(() => desk.session.createAck === null);
    const agent = desk.session.agents[0]!;
    const created = desk.session.creates[0]!;
    const fixture = { ...prepared, runId: desk.store.tasks.getTask(prepared.taskId)!.current_run_id!, token: created.options.env!.FOLIO_TOKEN! };
    const nonce = desk.store.runs.getStageRun(fixture.runId)!.spawn_nonce;
    try {
      await disconnect(desk, prepared.connectionId);
      await reconnect(desk, prepared.connectionId);
      expect(desk.bridge.workflowConnectionState(prepared.connectionId)).toMatchObject({ phase: "connected", ready: true });
      expect(snapshot(fixture)).toMatchObject({ currentRunId: fixture.runId, run: ["starting", null], agentId: null,
        blocker: expect.any(String), slots: 1, tokens: 1, originalRevoked: null, creates: 1 });
    } finally {
      ack.reject(Object.assign(new Error("Workspace no longer available"), { name: "DaemonRpcError" }));
      expect((await starting).status).toBe(200);
    }
    expect(desk.store.runs.getStageRun(fixture.runId)?.spawn_nonce).toBe(nonce);
    expect(snapshot(fixture)).toMatchObject({ currentRunId: fixture.runId, run: ["starting", null], agentId: null,
      task: ["blocked", "blocked"], blocker: expect.any(String),
      slots: 1, tokens: 1, originalRevoked: null, creates: 1 });
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(desk.session.checksInFlight[0]?.agentId).toBe(agent.id);
    expect(snapshot(fixture)).toMatchObject({ currentRunId: fixture.runId, agentId: agent.id, run: ["starting", null],
      slots: 1, tokens: 1, originalRevoked: null, creates: 1 });
    desk.session.resolveCheck({ ...agent, status: "idle" });
    await until(() => snapshot(fixture).run?.[0] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({ currentRunId: fixture.runId, agentId: agent.id, task: ["in_progress", "awaiting_delivery"],
      blocker: null, slots: 0, tokens: 1, originalRevoked: null, creates: 1 });
    await assertMcpDelivery(fixture, "Deliver from the verified original Agent");
    expect(snapshot(fixture)).toMatchObject({ agentId: agent.id, run: ["delivered", null], creates: 1 });
  });

  it("reject refuses to replace a starting run while createAgent is in flight", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    const { auth, taskId, stageId } = prepared;
    const admin = await issueAdmin({ ...prepared, desk });
    const ack = deferred<void>();
    desk.session.createAck = ack;
    const starting = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    try {
      await until(() => desk.session.creates.length === 1);
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      const token = desk.session.creates[0]!.options.env!.FOLIO_TOKEN!;
      const body = { reason: "再做一次", expectedRunId: runId, targetStageId: stageId };
      const route = `/tasks/${taskId}/stages/${stageId}/reject`;
      for (const response of await Promise.all([
        json(desk, auth, "POST", `/api${route}`, body),
        desk.app.request(`http://localhost/api/agent/v1${route}`, {
          method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ])) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "already_starting" } });
      }
      expect(snapshot({ ...prepared, desk, runId, token })).toMatchObject({
        currentRunId: runId, run: ["starting", null], slots: 1, tokens: 1, originalRevoked: null, creates: 1,
      });
      expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);
    } finally {
      ack.resolve();
      await starting;
    }
  });

  it("R1 null/closed then R2 idle after execution error: old read cannot terminalize the run", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);

    // The daemon answered the turn with a non-quota execution error.
    desk.session.resolveWait({ status: "error", error: "disk full", lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");

    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      blocker: null,
      slots: 0,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
    });
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction?.kind).toBe("approve_final_stage");

    // Losing the connection while the run already waits for delivery must not change the run.
    await disconnect(desk, fixture.connectionId);
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      blocker: null,
      tokens: 1,
      creates: 1,
    });

    // Reconnect starts authoritative check R1 against the current connection generation.
    // The reconnect directory has no terminal row yet; R1 is the only read in flight.
    const run = desk.store.runs.getStageRun(fixture.runId)!;
    desk.session.agents = [];
    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture).checks).toBe(1);

    // A same-generation directory row with archivedAt publishes while R1 is in flight and forces R2.
    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 2);

    // R1 answers null. R2 is the newer authority, so the old answer is discarded without clearing it.
    desk.session.resolveCheck(null);
    await flush();
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      blocker: null,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      checks: 1,
    });

    // R2 answers idle without pending permissions: still awaiting delivery, token stays valid.
    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "idle", archivedAt: null }));
    await until(() => snapshot(fixture).checks === 0);
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      blocker: null,
      slots: 0,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
    });
  });

  it("holds the run, original token and slot when the wait loses its transport", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);

    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).task[1] === "blocked");

    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
      checks: 0,
    });
    expect(snapshot(fixture).blocker).toBeTruthy();
    expect(snapshot(fixture).blockerReason).toContain("通信中断");
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toBeNull();

    for (const response of [
      await json(desk, fixture.auth, "POST", `/api/tasks/${fixture.taskId}/accept`, { expectedRunId: fixture.runId }),
      await json(desk, fixture.auth, "POST", `/api/tasks/${fixture.taskId}/stages/${fixture.stageId}/approve`, { expectedRunId: fixture.runId, summary: "不通过" }),
      await json(desk, fixture.auth, "POST", `/api/tasks/${fixture.taskId}/stages/${fixture.stageId}/reject`, {
        reason: "不通过",
        expectedRunId: fixture.runId,
      }),
    ]) {
      expect(response.status).toBe(409);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("paseo_unreachable");
    }
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      slots: 1,
      tokens: 1,
      creates: 1,
    });
  });

  it("reconnect check running clears the marker, reuses the run and starts one new wait; idle then parks", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).task[1] === "blocked");

    await disconnect(desk, fixture.connectionId);
    expect(snapshot(fixture).blocker).toBeTruthy();
    desk.session.agents = [];
    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({ task: ["blocked", "blocked"], slots: 1, tokens: 1, creates: 1, waits: 0 });

    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running" }));
    await until(() => snapshot(fixture).blocker === null && snapshot(fixture).waits === 1);

    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "running"],
      run: ["running", null],
      blocker: null,
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 1,
      checks: 0,
    });

    desk.session.resolveWait({ status: "idle", error: null, lastMessage: "回合结束" });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", null],
      slots: 0,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
    });
  });

  it("execution error parks for delivery with a live token and lets a human accept the final stage", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);

    desk.session.resolveWait({ status: "error", error: "disk full", lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      slots: 0,
      tokens: 1,
      creates: 1,
      waits: 0,
    });
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({
      kind: "approve_final_stage",
      stageId: expect.any(String),
      expectedRunId: fixture.runId,
    });

    const accepted = await json(desk, fixture.auth, "POST", `/api/tasks/${fixture.taskId}/accept`, { expectedRunId: fixture.runId });
    expect(accepted.status).toBe(200);
    expect(snapshot(fixture)).toMatchObject({
      task: ["done", "completed"],
      currentRunId: null,
      run: ["delivered", null],
      slots: 0,
      tokens: 0,
      creates: 1,
      waits: 0,
    });
    expect(snapshot(fixture).originalRevoked).toBeTruthy();
  });

  it("execution error lets the original agent token deliver and complete the final stage", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);

    desk.session.resolveWait({ status: "error", error: "disk full", lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");

    const delivered = await mcpDeliver(desk, fixture.token, "错误后完成");
    expect(delivered.result?.isError).not.toBe(true);
    await until(() => snapshot(fixture).task[1] === "completed");
    expect(snapshot(fixture)).toMatchObject({
      task: ["done", "completed"],
      currentRunId: null,
      run: ["delivered", null],
      slots: 0,
      tokens: 0,
      creates: 1,
      waits: 0,
    });
  });

  it.each(["idle", "waiting_human", "error"] as const)("%s resumes the same run when the directory shows it running, without a new create", async (status) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.resolveWait({ status: status === "error" ? "error" : "idle", error: status === "error" ? "disk full" : null, lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    if (status === "waiting_human") {
      // Model a legacy agent run (not a human_only stage or an auto-reject park).
      const updated_at = new Date().toISOString();
      desk.store.runs.updateStageRun(run.id, { status, updated_at });
      desk.store.tasks.updateTask(fixture.taskId, { workflow_state: status, updated_at });
    }

    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running" })];
    desk.session.emitAgents();
    await until(() => snapshot(fixture).task[1] === "running" && snapshot(fixture).waits === 1);

    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "running"],
      currentRunId: run.id,
      run: ["running", null],
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 1,
    });

    desk.session.resolveWait({ status: "idle", error: null, lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({ slots: 0, tokens: 1, creates: 1, waits: 0 });
    expect(desk.store.runs.listStageRuns(fixture.taskId)).toHaveLength(1);
  });

  it("lets the original token deliver during an outage and ignores the in-flight terminal check", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const original = desk.store.runs.getStageRun(fixture.runId)!;
    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).blocker !== null);
    expect(snapshot(fixture)).toMatchObject({ task: ["blocked", "blocked"], run: ["running", null], slots: 1, tokens: 1, creates: 1, waits: 0 });
    desk.session.agents = [sampleAgent({ id: original.paseo_agent_id!, status: "closed" })];
    desk.session.emitAgents();
    await until(() => snapshot(fixture).checks === 1);

    const delivery = await mcpDeliver(desk, fixture.token, "与 Folio 的链路仍正常");
    expect(delivery.result?.isError).not.toBe(true);
    expect(snapshot(fixture)).toMatchObject({ task: ["done", "completed"], currentRunId: null, run: ["delivered", null], blocker: null,
      slots: 0, tokens: 0, originalRevoked: expect.any(String), creates: 1, checks: 1 });

    desk.session.resolveCheck(null);
    await flush();
    expect(snapshot(fixture)).toMatchObject({ task: ["done", "completed"], currentRunId: null, run: ["delivered", null], blocker: null,
      slots: 0, tokens: 0, originalRevoked: expect.any(String), creates: 1, checks: 0, waits: 0 });
  });

  it("R1 null/closed then R2 archived: only the newer check confirms remote termination", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.resolveWait({ status: "error", error: "disk full", lastMessage: null });
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");

    await disconnect(desk, fixture.connectionId);
    desk.session.agents = [];
    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);

    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 2);

    desk.session.rejectCheck(new Error("Transport closed (code 1006)"));
    await flush();
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", "disk full"],
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      checks: 1,
    });

    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" }));
    await until(() => snapshot(fixture).run?.[0] === "error");
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "failed"],
      run: ["error", expect.stringContaining("归档")],
      slots: 0,
      tokens: 0,
      creates: 1,
      waits: 0,
    });
    expect(snapshot(fixture).originalRevoked).toBeTruthy();
  });

  it("a scheduled retry is discarded when a newer reconnect check exists; the newer check decides", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).task[1] === "blocked");

    // Directory archive starts check R1; its transport failure schedules the observation retry timer.
    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.rejectCheck(new Error("Transport closed (code 1006)"));
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({ task: ["blocked", "blocked"], slots: 1, tokens: 1, creates: 1 });

    // The timer fires R2 while the connection is still marked down.
    const retryCheck = desk.session.checksInFlight[0]!;
    expect(retryCheck).toBeTruthy();

    // Reconnect starts R3 on the new connection generation while R2 is still in flight.
    await disconnect(desk, fixture.connectionId);
    desk.session.agents = [];
    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() === 2);

    // R2 is the older timer result. It must not clear the marker or the newer check.
    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "idle", archivedAt: null }));
    await flush();
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      checks: 1,
    });
    expect(snapshot(fixture).blocker).toBeTruthy();

    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "idle", archivedAt: null }));
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", null],
      blocker: null,
      slots: 0,
      tokens: 1,
      creates: 1,
      waits: 0,
    });
  });

  it("restart with the connection not ready marks communication loss instead of failing the run", async () => {
    const session = new ControlledSession();
    const first = await bootControlled(session);
    const fixture = await startAgentTask(first);
    const run = first.store.runs.getStageRun(fixture.runId)!;
    const dataDir = path.join(first.root, "desk");

    opened.splice(opened.findIndex((item) => item.root === first.root), 1);
    await first.close();

    const session2 = new ControlledSession();
    session2.agents = [];
    const second = await bootControlled(session2, dataDir);
    await second.engine.start();

    // The restarted session has sent no create; the one create happened before restart.
    expect(snapshot({ ...fixture, desk: second, token: fixture.token })).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 0,
      waits: 0,
    });
    expect(snapshot({ ...fixture, desk: second, token: fixture.token }).blocker).toBeTruthy();
    expect(first.session.creates.length + session2.creates.length).toBe(1);

    await second.bridge.watch(fixture.connectionId);
    await until(() => session2.pendingCheckCount() === 1);
    session2.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running" }));
    await until(() => second.store.runs.getStageRun(run.id)?.paseo_unreachable_at == null && session2.pendingWaitCount() === 1);
    expect(snapshot({ ...fixture, desk: second, token: fixture.token })).toMatchObject({
      task: ["in_progress", "running"],
      run: ["running", null],
      slots: 1,
      tokens: 1,
      creates: 0,
      waits: 1,
    });
    expect(first.session.creates.length + session2.creates.length).toBe(1);
  });

  it.each(["offline", "reconnected"] as const)("keeps the run blocked until live inspect when a create ACK arrives %s", async (ackAt) => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    const admin = await issueAdmin(prepared);
    const ack = deferred<void>();
    desk.session.createAck = ack;
    const starting = json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    await until(() => desk.session.creates.length === 1);
    const created = desk.session.creates[0]!;
    const fixture = { ...prepared, runId: desk.store.tasks.getTask(prepared.taskId)!.current_run_id!, token: created.options.env!.FOLIO_TOKEN! };
    const held = {
      task: ["blocked", "blocked"], currentRunId: fixture.runId, run: ["starting", null],
      blocker: expect.any(String), blockerReason: expect.stringContaining("通信中断"),
      slots: 1, tokens: 1, originalRevoked: null, creates: 1, waits: 0,
    };

    await disconnect(desk, prepared.connectionId);
    expect(snapshot(fixture)).toMatchObject({ ...held, checks: 0 });
    const marker = snapshot(fixture).blocker;
    if (ackAt === "reconnected") {
      await reconnect(desk, prepared.connectionId);
      expect(snapshot(fixture)).toMatchObject({ ...held, checks: 0, blocker: marker });
    }
    ack.resolve();
    expect((await starting).status).toBe(200);
    await flush();
    expect(snapshot(fixture)).toMatchObject({ ...held, checks: ackAt === "offline" ? 0 : 1, blocker: marker });
    if (ackAt === "offline") {
      await assertRecoveryGate(fixture, admin);
      await reconnect(desk, prepared.connectionId);
    }
    expect(snapshot(fixture)).toMatchObject({ ...held, checks: 1, blocker: marker });
    expect(desk.session.checksInFlight[0]?.agentId).toBe(created.agentId);
    await assertRecoveryGate(fixture, admin);
    expect(snapshot(fixture)).toMatchObject({ ...held, checks: 1, blocker: marker });

    desk.session.resolveCheck(sampleAgent({ id: created.agentId, status: "idle" }));
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"], currentRunId: fixture.runId,
      run: ["awaiting_delivery", null], blocker: null, blockerReason: null,
      slots: 0, tokens: 1, originalRevoked: null, creates: 1, checks: 0, waits: 0,
    });
    expect((await detail(desk, prepared.auth, prepared.taskId)).acceptanceAction?.expectedRunId).toBe(fixture.runId);
  });

  it.each([
    { scenario: "after disconnect", disconnectFirst: true },
    { scenario: "without prior disconnect", disconnectFirst: false },
    { scenario: "with an unverified error", disconnectFirst: true, replyError: new Error("unverified create response") },
    { scenario: "with an unknown result", disconnectFirst: true, replyError: Object.assign(new Error("connection lost"), { outcome: "unknown" }) },
    { scenario: "with a late not-sent classification", disconnectFirst: true, replyError: new Error("Transport not connected") },
  ])("preserves an old-endpoint create across retarget $scenario", async ({ disconnectFirst, replyError }) => {
    const old = new ControlledSession();
    old.serverId = "srv_old";
    old.createdWorkspaceId = "ws_old";
    const next = new ControlledSession();
    next.serverId = "srv_new";
    next.createdWorkspaceId = "ws_new";
    const nextUrl = "ws://127.0.0.1:6768/ws";
    const desk = await bootControlled(old, undefined, { "ws://127.0.0.1:6767/ws": old, [nextUrl]: next });
    const prepared = await prepareAgentTask(desk);
    const { auth, taskId, connectionId } = prepared;
    const ack = deferred<void>();
    old.createAck = ack;
    const starting = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    await until(() => old.createAck === null);
    const created = old.creates[0]!;
    const fixture = { ...prepared, runId: desk.store.tasks.getTask(taskId)!.current_run_id!, token: created.options.env!.FOLIO_TOKEN! };
    const original = desk.store.runs.getStageRun(fixture.runId)!;
    expect(original).toMatchObject({ connection_id: connectionId, paseo_endpoint_generation: 0, spawn_nonce: expect.any(String) });

    const assertHeld = async (step: string, blocked: boolean) => {
      const taskDetail = await detail(desk, auth, taskId);
      const access = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
        headers: { authorization: `Bearer ${fixture.token}` },
      });
      const run = desk.store.runs.getStageRun(fixture.runId)!;
      expect({
        ...snapshot(fixture), access: access.status, newCreates: next.creates.length,
        remoteStatus: old.agents.find((agent) => agent.id === created.agentId)?.status,
        currentWorkspace: taskDetail.currentWorkspace,
        binding: [run.spawn_nonce, run.paseo_endpoint_generation, run.paseo_agent_id, run.paseo_workspace_id],
        finishedAt: run.finished_at,
      }, step).toMatchObject({
        task: blocked ? ["blocked", "blocked"] : ["in_progress", "running"],
        currentRunId: fixture.runId, run: ["starting", null], blocker: blocked ? expect.any(String) : null,
        slots: 1, tokens: 1, originalRevoked: null, creates: 1, waits: 0, checks: 0, unreconciled: null,
        access: 200, newCreates: 0, remoteStatus: "running", currentWorkspace: null,
        binding: [original.spawn_nonce, 0, null, null], finishedAt: null,
      });
      expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "orphan_agent" || row.kind === "stage_failed")).toBe(false);
    };

    try {
      await assertHeld("old daemon created a running agent; ACK held", false);
      if (disconnectFirst) {
        await disconnect(desk, connectionId);
        await assertHeld("old daemon disconnected", true);
      }
      const patched = await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: nextUrl });
      expect(patched.status).toBe(200);
      expect(desk.store.connections.getConnection(connectionId)).toMatchObject({ id: connectionId, url: nextUrl, endpoint_generation: 1 });
      await assertHeld("retarget committed; ACK still held", true);
    } finally {
      if (replyError) ack.reject(replyError);
      else ack.resolve();
      expect((await starting).status).toBe(200);
    }
    await assertHeld("old create response processed", true);

    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_new");
    expect(await desk.bridge.listAgentsLive(connectionId)).toEqual([]);
    await desk.engine.reconcileAfterConnect();
    await assertHeld("new daemon online with an empty directory; reconciliation complete", true);
    expect(next.refreshCalls).toBe(0);
    expect(old.refreshCalls).toBe(0);

    // An explicit send-back cannot bypass the existing communication-loss gate.
    const reject = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${prepared.stageId}/reject`, {
      expectedRunId: fixture.runId, reason: "检查旧端点的运行",
    });
    expect(reject.status).toBe(409);
    expect(await reject.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    await assertHeld("human send-back refused while the old run cannot be verified", true);

    // A separate task can use the edited connection while the original slot stays held.
    const projectId = await makeProject(desk, auth, connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("新端执行", "agent", 0, ["omp/viate/grok-4.7"])]);
    const independent = await makeTask(desk, auth, projectId, templateId, "独立新运行");
    expect((await json(desk, auth, "POST", `/api/tasks/${independent}/start`, {})).status).toBe(200);
    expect(desk.store.runs.listStageRuns(independent)[0]).toMatchObject({
      connection_id: connectionId, paseo_endpoint_generation: 1, status: "running", paseo_workspace_id: "ws_new",
    });
    expect([old.creates.length, next.creates.length]).toEqual([1, 1]);
    expect(activeRunningTaskCount(desk.store, prepared.projectId)).toBe(1);

    expect((await mcpDeliver(desk, fixture.token, "旧端完成")).result?.isError).not.toBe(true);
    expect(snapshot(fixture)).toMatchObject({ task: ["done", "completed"], run: ["delivered", null], slots: 0, tokens: 0 });
  });

  it("a create that left the process is claimed by spawn_nonce after reconnect and never resent", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    desk.session.createFailure = Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });

    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    await until(() => {
      const task = desk.store.tasks.getTask(prepared.taskId)!;
      const run = task.current_run_id ? desk.store.runs.getStageRun(task.current_run_id) : null;
      return Boolean(run?.paseo_unreachable_at);
    });

    const fixture = { ...prepared, desk, token: desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "", runId: desk.store.tasks.getTask(prepared.taskId)!.current_run_id! };
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["starting", null],
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
    });

    const run = desk.store.runs.getStageRun(fixture.runId)!;
    expect(run.spawn_nonce).toBeTruthy();
    desk.session.agents = [sampleAgent({
      id: "agt_remote_claim",
      status: "running",
      labels: { "folio.spawn_nonce": run.spawn_nonce! },
    })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"], run: ["starting", null], blocker: expect.any(String),
      slots: 1, tokens: 1, originalRevoked: null, creates: 1, waits: 0, checks: 1,
    });
    desk.session.resolveCheck(sampleAgent({ id: "agt_remote_claim", status: "running" }));
    await until(() => snapshot(fixture).task[1] === "running" && snapshot(fixture).waits === 1);

    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "running"],
      run: ["running", null],
      blocker: null,
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 1,
    });
  });

  it("a create that was never sent because the connection was not live is sent exactly once after recovery", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);

    await disconnect(desk, prepared.connectionId);
    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    await until(() => {
      const task = desk.store.tasks.getTask(prepared.taskId)!;
      const run = task.current_run_id ? desk.store.runs.getStageRun(task.current_run_id) : null;
      return Boolean(run?.paseo_unreachable_at);
    });
    const task = desk.store.tasks.getTask(prepared.taskId)!;
    const run = desk.store.runs.getStageRun(task.current_run_id!)!;
    const fixture = { ...prepared, desk, token: "", runId: run.id };

    expect(snapshot({ ...fixture, token: "" })).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["starting", null],
      blocker: expect.anything(),
      slots: 1,
      tokens: 1,
      creates: 0,
      waits: 0,
    });

    await reconnect(desk, prepared.connectionId);
    await until(() => desk.session.creates.length === 1 && desk.session.pendingCheckCount() === 1);
    const recovered = { ...fixture, token: desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "" };
    expect(snapshot(recovered)).toMatchObject({
      task: ["blocked", "blocked"], run: ["starting", null], blocker: expect.any(String),
      slots: 1, tokens: 1, originalRevoked: null, creates: 1, waits: 0, checks: 1,
    });
    desk.session.resolveCheck(sampleAgent({ id: desk.session.creates[0]!.agentId, status: "running" }));
    await until(() => desk.session.pendingWaitCount() === 1);
    expect(snapshot(recovered)).toMatchObject({
      task: ["in_progress", "running"],
      run: ["running", null],
      blocker: null,
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 1,
    });
  });

  it("a stale check with no newer check in flight is discarded and a current check still decides", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).task[1] === "blocked");

    // R1 is issued for the current connection generation.
    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);

    // Hold the normal reconnect reconciliation, e.g. when creation still owns
    // the launch. The ready directory still asks for its own live check; R1 stays stale.
    await disconnect(desk, fixture.connectionId);
    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running" })];
    const reconnectReconcile = vi.spyOn(desk.engine as unknown as { reconcileRun: () => Promise<void> }, "reconcileRun")
      .mockResolvedValueOnce(undefined);
    await reconnect(desk, fixture.connectionId);
    expect(reconnectReconcile).toHaveBeenCalledTimes(1);
    reconnectReconcile.mockRestore();
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      blocker: expect.anything(),
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      checks: 2,
    });

    // The old null may neither fail the run nor cancel the check the directory already started.
    desk.session.resolveCheck(null);
    await flush();
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"], run: ["running", null], blocker: expect.any(String),
      slots: 1, tokens: 1, originalRevoked: null, creates: 1, waits: 0, checks: 1,
    });
    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" }));
    await until(() => snapshot(fixture).run?.[0] === "error");
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "failed"],
      run: ["error", expect.stringContaining("归档")],
      slots: 0,
      tokens: 0,
      originalRevoked: expect.anything(),
      creates: 1,
    });
  });

  it("an old R1 result does not clear a newer failed check that already has a retry pending", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;

    desk.session.rejectWait(new Error("Transport closed (code 1006)"));
    await until(() => snapshot(fixture).task[1] === "blocked");

    // R1 is the reconnect/current check.
    await disconnect(desk, fixture.connectionId);
    desk.session.agents = [];
    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);

    // A terminal directory row starts newer check R2 before R1 answers.
    desk.session.agents = [sampleAgent({ id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z" })];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 2);

    // R2 fails with a transport error; that schedules a second pending timer.
    desk.session.rejectCheckAt(1, new Error("Transport closed (code 1006)"));
    await flush();
    await until(() => desk.session.pendingCheckCount() === 2);

    // R1 finally answers null while R1 itself is stale and R2's retry R3 is in flight.
    desk.session.settleCheckAt(0, null);
    await flush();
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"],
      run: ["running", null],
      blocker: expect.anything(),
      slots: 1,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      checks: 1,
    });

    // R3 is still the authority and can park without a terminal answer.
    desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "idle", archivedAt: null }));
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery");
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", null],
      blocker: null,
      slots: 0,
      tokens: 1,
      creates: 1,
      waits: 0,
    });
  });

  it("refuses a stale unreconciled reject before the detail has polled the same-run adoption", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    const { auth, taskId, stageId } = prepared;
    desk.session.createFailure = Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    const create = desk.session.creates[0]!;
    const fixture = { ...prepared, runId, token: create.options.env?.FOLIO_TOKEN ?? "" };
    desk.session.agents = [sampleAgent({ id: "agt_unrelated", status: "idle" })];
    desk.session.emitAgents();
    await until(() => Boolean(snapshot(fixture).unreconciled));
    const draftDetail = await detail(desk, auth, taskId);
    expect(draftDetail.runs).toMatchObject([{ id: runId, status: "starting", unreconciled: true }]);

    desk.session.agents.push(sampleAgent({ id: "agt_late", status: "running", labels: create.options.labels }));
    desk.session.emitAgents();
    await until(() => desk.store.runs.getStageRun(runId)?.status === "running");
    const route = `/api/tasks/${taskId}/stages/${stageId}/reject`;
    const stale = await json(desk, auth, "POST", route, {
      expectedRunId: runId, expectedUnreconciled: true, reason: "已确认原会话未启动",
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "stale_reject_context" } });
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: runId, run: ["running", null], tokens: 1, originalRevoked: null, creates: 1, slots: 1,
    });
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);
    expect(desk.store.collaboration.listComments(taskId)).toEqual([]);

    const current = await json(desk, auth, "POST", route, {
      expectedRunId: runId, expectedUnreconciled: false, reason: "已查看当前运行，产出需要返工",
    });
    expect(current.status).toBe(200);
    expect(snapshot(fixture)).toMatchObject({ run: ["rejected", null], tokens: 0, creates: 2, slots: 1 });
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
  });

  it("a complete directory without the spawn nonce marks spawn_unreconciled and does not create again", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareAgentTask(desk);
    desk.session.createFailure = Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });

    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    await until(() => {
      const task = desk.store.tasks.getTask(prepared.taskId)!;
      const run = task.current_run_id ? desk.store.runs.getStageRun(task.current_run_id) : null;
      return Boolean(run?.paseo_unreachable_at);
    });
    const task = desk.store.tasks.getTask(prepared.taskId)!;
    const run = desk.store.runs.getStageRun(task.current_run_id!)!;
    const fixture = { ...prepared, desk, token: desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "", runId: run.id };

    // A complete current-generation directory without this nonce is still only an unreconciled spawn.
    desk.session.agents = [sampleAgent({ id: "agt_unrelated", status: "idle" })];
    desk.session.emitAgents();
    await until(() => snapshot(fixture).unreconciled === run.spawn_nonce);

    // Online again, with the original run and nonce still awaiting reconciliation.
    expect(snapshot(fixture)).toMatchObject({
      task: ["in_progress", "running"],
      run: ["starting", null],
      blocker: null,
      slots: 0,
      tokens: 1,
      originalRevoked: null,
      creates: 1,
      waits: 0,
    });
    expect(desk.store.collaboration.listActivity(prepared.taskId).some((row) => row.kind === "spawn_unreconciled")).toBe(true);

    const inbox = await json(desk, prepared.auth, "GET", "/api/inbox");
    expect(await inbox.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ taskId: prepared.taskId, reason: "needs_check", detail: expect.stringContaining("如确认远端未启动，可打回重做") }),
    ]) });
    const route = `/api/tasks/${prepared.taskId}/stages/${prepared.stageId}/reject`;
    const input = { reason: "已在 Paseo 确认远端未启动", expectedRunId: run.id };
    expect((await json(desk, prepared.auth, "POST", route, input)).status).toBe(200);
    expect(snapshot(fixture)).toMatchObject({ run: ["rejected", null], tokens: 0, originalRevoked: expect.any(String), creates: 2, slots: 1 });
    const replacement = desk.store.tasks.getTask(prepared.taskId)!.current_run_id!;
    expect(replacement).not.toBe(run.id);
    expect(desk.store.auth.activeRunTokens(replacement)).toHaveLength(1);
    expect(desk.store.tasks.getTask(prepared.taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.runs.getStageRun(replacement)).toMatchObject({ attempt: 2, status: "running" });

    const duplicate = await json(desk, prepared.auth, "POST", route, input);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: "stale_run" } });
    const stale = await desk.app.request(`http://localhost/api/agent/v1/tasks/${prepared.taskId}/deliver`, {
      method: "POST", headers: { authorization: `Bearer ${fixture.token}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "旧运行不能交付" }),
    });
    expect(stale.status).toBe(401);
    desk.session.agents.push(sampleAgent({ id: "agt_late", status: "running", labels: desk.session.creates[0]!.options.labels }));
    desk.session.emitAgents();
    await flush();
    expect(snapshot(fixture)).toMatchObject({ currentRunId: replacement, run: ["rejected", null], tokens: 0, creates: 2 });
    expect(desk.store.runs.getStageRun(replacement)?.paseo_agent_id).not.toBe("agt_late");
  });

  it("retries a create once when the ledger authoritatively has no record", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => snapshot(fixture).run?.[0] === "running" && session.creates.length === 2);
    const run = desk.store.runs.getStageRun(fixture.runId)!;
    expect(run.create_retry_count).toBe(1);
    expect(run.paseo_unreachable_at).toBeNull();
    const [first, second] = session.creates;
    expect(first?.options.idempotencyKey).not.toBe(second?.options.idempotencyKey);
    expect(first?.options.env?.FOLIO_TOKEN).not.toBe(second?.options.env?.FOLIO_TOKEN);
    expect(snapshot(fixture)).toMatchObject({ tokens: 1, originalRevoked: expect.any(String), creates: 2, slots: 1 });
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.kind === "spawn_retry")).toBe(true);
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.body.includes("当前目录暂未找到原代理，未重新创建。"))).toBe(false);
  });

  it("uses the second confirmation after two lost creates and then binds the agent", async () => {
    const session = ledgerSession();
    failCreates(session, 2);
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => snapshot(fixture).run?.[0] === "running" && session.creates.length === 3);
    expect(desk.store.runs.getStageRun(fixture.runId)?.create_retry_count).toBe(2);
    expect(new Set(session.creates.map((item) => item.options.idempotencyKey)).size).toBe(3);
    expect(snapshot(fixture).originalRevoked).toEqual(expect.any(String));
    expect(desk.store.auth.activeRunTokens(fixture.runId)).toHaveLength(1);
  });

  it("keeps the retry count across restart, retires the previous token, and stops after the cap", async () => {
    const session = ledgerSession();
    failCreates(session, 99);
    const desk = await bootControlled(session, undefined, undefined, [0, 10_000]);
    const fixture = await beginLostCreate(desk);
    await until(() => (desk.store.runs.getStageRun(fixture.runId)?.create_retry_count ?? 0) === 1 && session.creates.length === 2);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const secondToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    expect(secondToken).not.toBe(firstToken);
    expect(desk.store.auth.listRunTokens(fixture.runId).find((row) => row.token_hash === hashToken(firstToken))?.revoked_at).toBeTruthy();
    const dataDir = path.join(desk.root, "desk");
    opened.splice(opened.findIndex((item) => item.root === desk.root), 1);
    await desk.close();

    const next = ledgerSession();
    failCreates(next, 99);
    next.agents = [sampleAgent({ id: "agt_unrelated", status: "idle" })];
    const restarted = await bootControlled(next, dataDir, undefined, [0, 0]);
    await restarted.start();
    await until(() => restarted.store.tasks.getTask(fixture.taskId)?.workflow_state === "failed");
    const run = restarted.store.runs.getStageRun(fixture.runId)!;
    expect(run.create_retry_count).toBe(2);
    expect(run.status).toBe("error");
    expect(run.error).toContain("创建在途多次断连");
    expect(next.creates).toHaveLength(1);
    expect(next.creates[0]?.options.env?.FOLIO_TOKEN).not.toBe(secondToken);
    expect(restarted.store.auth.activeRunTokens(fixture.runId)).toHaveLength(0);
    expect(restarted.store.auth.listRunTokens(fixture.runId).every((row) => row.revoked_at)).toBe(true);
    const stale = await restarted.app.request(`http://localhost/api/agent/v1/tasks/${fixture.taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${secondToken}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "旧令牌不能交付" }),
    });
    expect(stale.status).toBe(401);
    const inbox = await json(restarted, fixture.auth, "GET", "/api/inbox");
    expect(await inbox.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({
        taskId: fixture.taskId,
        reason: "workflow_failed",
        detail: expect.stringContaining("请打回当前或更早阶段重做"),
      }),
    ]) });
    expect(restarted.store.tasks.getTask(fixture.taskId)).toMatchObject({ status: "blocked", workflow_state: "failed" });
    expect(activeRunningTaskCount(restarted.store, fixture.projectId)).toBe(0);
  });

  it("keeps polling an in-progress create and does not open another agent", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationSticky = ledgerResult("accepted");
    const desk = await bootControlled(session, undefined, undefined, [5_000]);
    const fixture = await beginLostCreate(desk);
    await until(() => desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.body.includes("远端创建仍在进行")));
    expect(session.creates).toHaveLength(1);
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({ status: "starting", unreconciled_nonce: null, create_retry_count: 0 });
    const recovered = desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.body.includes("远端创建仍在进行")).length;
    await disconnect(desk, fixture.connectionId);
    await reconnect(desk, fixture.connectionId);
    desk.session.emitAgents();
    await flush();
    expect(session.creates).toHaveLength(1);
    expect(desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.body.includes("远端创建仍在进行")).length).toBe(recovered);
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.body.includes("当前目录暂未找到原代理，未重新创建。"))).toBe(false);
  });

  it("binds a completed ledger entry that is still live and does not create another agent", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationScript = [ledgerResult("completed", { agentId: "agt_done" })];
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => session.pendingCheckCount() === 1);
    session.resolveCheck(sampleAgent({ id: "agt_done", status: "running" }));
    await until(() => snapshot(fixture).run?.[0] === "running");
    expect(snapshot(fixture)).toMatchObject({
      agentId: "agt_done", tokens: 1, originalRevoked: null, creates: 1, unreconciled: null,
    });
  });

  it("keeps a create lost across a real disconnect, then binds it from a confirmed ledger entry", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationScript = [{ supported: true, snapshot: null, error: null }, ledgerResult("completed", { agentId: "agt_done" })];
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    // Every directory read fails until the reconnect, so no ledger read can happen while offline.
    desk.session.failList = transportClosed();
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({
      status: "starting", create_retry_count: 0, unreconciled_nonce: null, paseo_unreachable_at: expect.any(String),
    });
    expect(desk.store.runs.getStageRun(fixture.runId)?.spawn_nonce).toBeTruthy();

    await disconnect(desk, fixture.connectionId);
    await flush();
    expect(session.creationReads).toEqual([]);
    expect(session.creates).toHaveLength(1);

    desk.session.failList = null;
    await reconnect(desk, fixture.connectionId);
    await until(() => session.pendingCheckCount() === 1);
    // One authoritative miss, then the confirm pass that found the completed entry.
    expect(session.creationReads).toHaveLength(2);
    session.resolveCheck(sampleAgent({ id: "agt_done", status: "running" }));
    await until(() => snapshot(fixture).run?.[0] === "running");
    expect(snapshot(fixture)).toMatchObject({
      agentId: "agt_done", tokens: 1, originalRevoked: null, creates: 1, unreconciled: null,
    });
    expect(desk.store.runs.getStageRun(fixture.runId)?.create_retry_count).toBe(0);
  });

  it("holds the confirm pass when the connection drops again, then converges on the next reconnect", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationScript = [
      { supported: true, snapshot: null, error: null },
      { supported: true, snapshot: null, error: null },
      ledgerResult("completed", { agentId: "agt_done" }),
    ];
    const desk = await bootControlled(session, undefined, undefined, [120, 120]);
    const fixture = await beginLostCreate(desk);
    await until(() => session.creationReads.length === 1);
    await disconnect(desk, fixture.connectionId);
    // The confirm timer is a real engine timer; this offline expiry has no awaitable signal,
    // so the test outlasts the 120ms delay to prove it did not read the ledger or resend.
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The timer expired offline: keep the run on its nonce instead of retrying or reading a stale ledger.
    expect(session.creationReads).toHaveLength(1);
    expect(session.creates).toHaveLength(1);
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({
      status: "starting", create_retry_count: 0, unreconciled_nonce: null, paseo_unreachable_at: expect.any(String),
    });

    await reconnect(desk, fixture.connectionId);
    await until(() => session.pendingCheckCount() === 1);
    expect(session.creationReads).toHaveLength(3);
    session.resolveCheck(sampleAgent({ id: "agt_done", status: "running" }));
    await until(() => snapshot(fixture).run?.[0] === "running");
    expect(snapshot(fixture)).toMatchObject({ agentId: "agt_done", tokens: 1, originalRevoked: null, creates: 1 });
  });

  it("fails a completed ledger entry whose agent is archived or gone", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationScript = [ledgerResult("completed", { agentId: "agt_done" })];
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => session.pendingCheckCount() === 1);
    session.resolveCheck(sampleAgent({ id: "agt_done", status: "idle", archivedAt: "2026-11-28T03:56:38.000Z" }));
    await until(() => desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure === "archived");
    expect(session.creates).toHaveLength(1);
    expect(desk.store.tasks.getTask(fixture.taskId)?.workflow_state).toBe("failed");

    const missing = ledgerSession();
    missing.createFailure = transportClosed();
    missing.creationScript = [ledgerResult("completed", { agentId: "agt_gone" })];
    const second = await bootControlled(missing, undefined, undefined, [0, 0]);
    const gone = await beginLostCreate(second);
    await until(() => missing.pendingCheckCount() === 1);
    missing.rejectCheck(new Error("Previously created agent no longer exists"));
    await until(() => second.store.runs.getStageRun(gone.runId)?.paseo_session_failure === "missing");
    expect(missing.creates).toHaveLength(1);
  });

  it("does not retry when the original agent appears or the run is closed during confirmation", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    const desk = await bootControlled(session, undefined, undefined, [400]);
    const fixture = await beginLostCreate(desk);
    await until(() => session.creationReads.length >= 1);
    const labels = session.creates[0]?.options.labels;
    session.agents.push(sampleAgent({ id: "agt_late", status: "running", labels }));
    session.emitAgents();
    await until(() => session.pendingCheckCount() === 1 || snapshot(fixture).run?.[0] === "running");
    if (session.pendingCheckCount() > 0) {
      session.resolveCheck(sampleAgent({ id: "agt_late", status: "running", labels }));
    }
    await until(() => snapshot(fixture).run?.[0] === "running");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(session.creates).toHaveLength(1);
    expect(snapshot(fixture).agentId).toBe("agt_late");
    expect(desk.store.runs.getStageRun(fixture.runId)?.create_retry_count).toBe(0);

    const closing = ledgerSession();
    closing.createFailure = transportClosed();
    const closedDesk = await bootControlled(closing, undefined, undefined, [400]);
    const closed = await beginLostCreate(closedDesk);
    await until(() => closing.creationReads.length >= 1);
    const response = await json(closedDesk, closed.auth, "POST", `/api/tasks/${closed.taskId}/close`, {
      reason: "不再需要", expectedRunId: closed.runId,
    });
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(closing.creates).toHaveLength(1);
    expect(closedDesk.store.runs.getStageRun(closed.runId)?.status).toBe("canceled");
  });

  it("does not retry a null ledger from a retargeted endpoint", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    const desk = await bootControlled(session, undefined, undefined, [250]);
    const fixture = await beginLostCreate(desk);
    await until(() => session.creationReads.length >= 1);
    const connection = desk.store.connections.getConnection(fixture.connectionId)!;
    desk.store.connections.updateConnection(fixture.connectionId, {
      endpoint_generation: connection.endpoint_generation + 1,
      updated_at: new Date().toISOString(),
    });
    await until(() => (desk.store.runs.getStageRun(fixture.runId)?.paseo_unreachable_reason ?? "").includes("端点已变"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(session.creates).toHaveLength(1);
    expect(desk.store.runs.getStageRun(fixture.runId)?.create_retry_count).toBe(0);

    const moved = ledgerSession();
    moved.createFailure = transportClosed();
    const other = await bootControlled(moved, undefined, undefined, [250]);
    const retargeted = await beginLostCreate(other);
    await until(() => moved.creationReads.length >= 1);
    other.store.connections.updateConnection(retargeted.connectionId, { server_id: "srv_other", updated_at: new Date().toISOString() });
    await until(() => (other.store.runs.getStageRun(retargeted.runId)?.paseo_unreachable_reason ?? "").includes("端点已变"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(moved.creates).toHaveLength(1);
  });

  it("does not retry a failed ledger entry, and keeps the token when the outcome is unknown", async () => {
    const session = ledgerSession();
    session.createFailure = transportClosed();
    session.creationSticky = ledgerResult("failed", { error: "Workspace not found", outcomeUnknown: false });
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure === "invalid_workspace");
    expect(session.creates).toHaveLength(1);
    expect(desk.store.tasks.getTask(fixture.taskId)?.workflow_state).toBe("failed");

    const unknown = ledgerSession();
    unknown.createFailure = transportClosed();
    unknown.creationSticky = ledgerResult("failed", { error: "connection dropped", outcomeUnknown: true });
    const held = await bootControlled(unknown, undefined, undefined, [0, 0]);
    const kept = await beginLostCreate(held);
    await until(() => snapshot(kept).unreconciled === held.store.runs.getStageRun(kept.runId)?.spawn_nonce);
    expect(unknown.creates).toHaveLength(1);
    expect(snapshot(kept)).toMatchObject({ tokens: 1, originalRevoked: null, run: ["starting", null] });
    const inbox = await json(held, kept.auth, "GET", "/api/inbox");
    expect(await inbox.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({
        taskId: kept.taskId,
        reason: "needs_check",
        detail: expect.stringContaining("远端创建结果未知，未能自动重试"),
      }),
    ]) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unknown.creates).toHaveLength(1);
  });

  it("fails an archived original on a host without a creation ledger and does not create another", async () => {
    const session = new ControlledSession();
    session.createFailure = transportClosed();
    const original = session.listAgents.bind(session);
    session.listAgents = async (options) => {
      if (options?.includeArchived) {
        const nonce = session.creates[0]?.options.labels?.["folio.spawn_nonce"];
        return [sampleAgent({
          id: "agt_archived",
          status: "idle",
          archivedAt: "2026-11-28T03:56:38.000Z",
          labels: nonce ? { "folio.spawn_nonce": nonce } : {},
        })];
      }
      return original(options);
    };
    const desk = await bootControlled(session);
    const fixture = await beginLostCreate(desk);
    await until(() => desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure === "archived");
    expect(session.creates).toHaveLength(1);
    expect(desk.store.tasks.getTask(fixture.taskId)?.workflow_state).toBe("failed");
  });

  it("does not repeat the unreconciled notice when a host without a ledger stays missing", async () => {
    const session = new ControlledSession();
    session.createFailure = transportClosed();
    const desk = await bootControlled(session);
    const fixture = await beginLostCreate(desk);
    await until(() => snapshot(fixture).unreconciled === desk.store.runs.getStageRun(fixture.runId)?.spawn_nonce);
    const notices = () => desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.kind === "spawn_unreconciled").length;
    expect(notices()).toBe(1);
    await disconnect(desk, fixture.connectionId);
    await reconnect(desk, fixture.connectionId);
    desk.session.emitAgents();
    await flush();
    await disconnect(desk, fixture.connectionId);
    await reconnect(desk, fixture.connectionId);
    desk.session.emitAgents();
    await flush();
    expect(notices()).toBe(1);
    expect(session.creates).toHaveLength(1);
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.body.includes("当前目录暂未找到原代理，未重新创建。"))).toBe(false);
    expect(snapshot(fixture)).toMatchObject({ tokens: 1, originalRevoked: null });
  });

  it("stops after two automatic retries while the ledger is still empty", async () => {
    const session = ledgerSession();
    failCreates(session, 99);
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await beginLostCreate(desk);
    await until(() => desk.store.tasks.getTask(fixture.taskId)?.workflow_state === "failed");
    expect(session.creates).toHaveLength(3);
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({
      status: "error",
      create_retry_count: 2,
    });
    expect(desk.store.runs.getStageRun(fixture.runId)?.error).toContain("已停止自动重试");
    expect(desk.store.auth.activeRunTokens(fixture.runId)).toHaveLength(0);
    expect(desk.store.tasks.getTask(fixture.taskId)).toMatchObject({ status: "blocked", workflow_state: "failed" });
    expect(activeRunningTaskCount(desk.store, fixture.projectId)).toBe(0);
    const inbox = await json(desk, fixture.auth, "GET", "/api/inbox");
    expect(await inbox.json()).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ taskId: fixture.taskId, reason: "workflow_failed", detail: expect.stringContaining("已停止自动重试") }),
    ]) });
  });

  it("retries a disconnected cross-provider respawn only after the ledger says it was not accepted", async () => {
    const session = ledgerSession();
    const original = ControlledSession.prototype.createAgent;
    let switchFailures = 1;
    session.createAgent = async (options) => {
      if (options.provider.startsWith("codex/") && switchFailures > 0) {
        switchFailures -= 1;
        session.creates.push({ agentId: "agt_unknown", options });
        throw transportClosed();
      }
      return original.call(session, options);
    };
    const desk = await bootControlled(session, undefined, undefined, [0, 0]);
    const fixture = await startAgentTask(desk, ["omp/viate/grok-4.7", "codex/gpt-5.3"]);
    desk.session.resolveWait({ status: "error", error: "429 rate limit", lastMessage: null, turnId: "turn_quota" });
    await until(() => session.pendingCheckCount() === 1);
    const current = desk.store.runs.getStageRun(fixture.runId)!;
    session.resolveCheck(sampleAgent({ id: current.paseo_agent_id!, status: "error", lastError: "429 rate limit" }));
    await until(() => session.creates.filter((item) => item.options.provider.startsWith("codex/")).length === 2);
    await until(() => {
      const run = desk.store.runs.getStageRun(fixture.runId);
      return run?.status === "running" && (run.provider ?? "").startsWith("codex/");
    });
    const switched = session.creates.filter((item) => item.options.provider.startsWith("codex/"));
    expect(desk.store.runs.getStageRun(fixture.runId)?.create_retry_count).toBe(1);
    expect(switched[0]?.options.idempotencyKey).not.toBe(switched[1]?.options.idempotencyKey);
    expect(switched[0]?.options.env?.FOLIO_TOKEN).not.toBe(switched[1]?.options.env?.FOLIO_TOKEN);
    expect(desk.store.auth.activeRunTokens(fixture.runId)).toHaveLength(1);
  });

  it("rearms live checks when a retry lands offline, then recovers the same run once the connection is ready", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;
    await disconnect(desk, fixture.connectionId);
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "blocked"], run: ["running", null], blocker: expect.any(String), creates: 1, checks: 0,
    });
    const reconcile = vi.spyOn(desk.engine as unknown as { reconcileRun: (runId: string) => Promise<void> }, "reconcileRun");
    try {
      desk.session.rejectWait(new Error("Transport closed (code 1006)"));
      await until(() => reconcile.mock.calls.length >= 2);
      expect(desk.session.pendingCheckCount()).toBe(0);
      expect(snapshot(fixture)).toMatchObject({
        currentRunId: fixture.runId, agentId: run.paseo_agent_id, task: ["blocked", "blocked"],
        run: ["running", null], creates: 1, checks: 0, waits: 0,
      });
    } finally {
      reconcile.mockRestore();
    }

    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() >= 1);
    while (desk.session.pendingCheckCount()) {
      desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running" }));
      await flush();
    }
    await until(() => snapshot(fixture).blocker === null && snapshot(fixture).waits === 1);
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: fixture.runId, agentId: run.paseo_agent_id, task: ["in_progress", "running"],
      run: ["running", null], blocker: null, slots: 1, tokens: 1, creates: 1, waits: 1, checks: 0,
    });
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.kind === "paseo_recovered")).toBe(true);
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
    await assertMcpDelivery(fixture, "离线重试后再就绪");
  });

  it("replaces a check discarded by a generation change after its offline retry lands, then confirms the failure", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;
    const archived = sampleAgent({
      id: run.paseo_agent_id!, status: "running", archivedAt: "2026-11-28T03:56:38.000Z", updatedAt: "2030-01-01T00:00:00.000Z",
    });
    desk.session.agents = [archived];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    await disconnect(desk, fixture.connectionId);
    const reconcile = vi.spyOn(desk.engine as unknown as { reconcileRun: (runId: string) => Promise<void> }, "reconcileRun");
    try {
      desk.session.rejectCheck(new Error("Transport closed (code 1006)"));
      await until(() => reconcile.mock.calls.length >= 2);
      expect(desk.session.pendingCheckCount()).toBe(0);
      expect(snapshot(fixture)).toMatchObject({
        task: ["blocked", "blocked"], run: ["running", null], blocker: expect.any(String), tokens: 1, creates: 1,
      });
    } finally {
      reconcile.mockRestore();
    }

    await reconnect(desk, fixture.connectionId);
    await until(() => desk.session.pendingCheckCount() >= 1);
    while (desk.session.pendingCheckCount()) {
      desk.session.resolveCheck(archived);
      await flush();
    }
    await until(() => snapshot(fixture).run?.[0] === "error");
    expect(desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure).toBe("archived");
    expect(snapshot(fixture)).toMatchObject({
      task: ["blocked", "failed"], run: ["error", expect.stringContaining("已归档")],
      blocker: null, slots: 0, tokens: 0, creates: 1,
    });
    expect(snapshot(fixture).run?.[0]).not.toBe("awaiting_delivery");
  });

  it.each([
    {
      name: "running",
      patch: { status: "running" as const, activeTurn: { turnId: "still-going", startedAt: null } },
      task: ["in_progress", "running"] as const,
      run: ["running", null] as const,
      slots: 1,
      waits: 1,
      collected: 0,
      deliver: true,
    },
    {
      name: "initializing",
      patch: { status: "initializing" as const, activeTurn: { turnId: "booting", startedAt: null } },
      task: ["in_progress", "running"] as const,
      run: ["running", null] as const,
      slots: 1,
      waits: 1,
      collected: 0,
      deliver: true,
    },
    {
      name: "idle",
      patch: { status: "idle" as const, activeTurn: null },
      task: ["in_progress", "awaiting_delivery"] as const,
      run: ["awaiting_delivery", null] as const,
      slots: 0,
      waits: 0,
      collected: 0,
      deliver: true,
    },
    {
      name: "error",
      patch: { status: "error" as const, activeTurn: null, lastError: "disk full" },
      task: ["in_progress", "awaiting_delivery"] as const,
      run: ["awaiting_delivery", "disk full"] as const,
      slots: 0,
      waits: 0,
      collected: 0,
      deliver: true,
    },
    {
      name: "permission",
      patch: {
        status: "running" as const,
        pendingPermissions: [{ id: "perm_1", name: "shell", kind: "exec", title: "需要批准", description: null }],
      },
      task: ["blocked", "blocked"] as const,
      run: ["running", null] as const,
      slots: 1,
      waits: 1,
      collected: 0,
      deliver: false,
    },
  ])("directory update rechecks an unreachable $name agent while the connection stays ready", async (outcome) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = await markUnreachableWithoutCheck(desk, fixture);
    const next = { ...agent, ...outcome.patch, updatedAt: "2030-01-01T00:00:00.000Z" };
    desk.session.agents = [next];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(desk.session.checksInFlight[0]?.agentId).toBe(agent.id);
    desk.session.resolveCheck(next);
    await until(() => snapshot(fixture).blocker === null && snapshot(fixture).task[1] === outcome.task[1]);
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: fixture.runId, agentId: agent.id, task: [...outcome.task], run: [...outcome.run],
      blocker: null, blockerReason: null, slots: outcome.slots, tokens: 1, creates: 1, waits: outcome.waits, checks: 0,
    });
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({
      paseo_session_failure: null, paseo_runtime_collected: outcome.collected,
    });
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.kind === "paseo_recovered")).toBe(true);
    if (outcome.deliver) {
      expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
      await assertMcpDelivery(fixture, `目录补查 ${outcome.name}`);
    } else {
      expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toBeNull();
      const denied = await deliverWithToken(desk, fixture.token, fixture.taskId, "权限中不能当通信中断");
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({ error: { code: "workflow_blocked" } });
      expect(snapshot(fixture).creates).toBe(1);
    }
  });

  it.each([true, undefined] as const)("repeated closed directory rechecks an unreachable resumable=%s session with an empty workspace", async (resumable) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const closed = await primeRepeatedClosedOutage(desk, fixture, resumable);
    desk.session.agents = [{ ...closed }];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(closed);
    await until(() => snapshot(fixture).task[1] === "awaiting_delivery" && snapshot(fixture).blocker === null);
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: fixture.runId, agentId: closed.id, task: ["in_progress", "awaiting_delivery"],
      run: ["awaiting_delivery", null], blocker: null, slots: 0, tokens: 1, creates: 1,
    });
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({
      paseo_workspace_id: null, paseo_runtime_collected: 1, paseo_session_failure: null,
    });
    expect(desk.store.collaboration.listActivity(fixture.taskId).filter((row) => row.kind === "paseo_runtime_collected")).toHaveLength(1);
    expect(desk.store.collaboration.listActivity(fixture.taskId).some((row) => row.kind === "paseo_recovered")).toBe(true);
    expect((await detail(desk, fixture.auth, fixture.taskId)).acceptanceAction).toMatchObject({ expectedRunId: fixture.runId });
    await assertMcpDelivery(fixture, "空工作区的可继续会话");
  });

  it.each([
    { failure: "archived" as const, reason: "已归档", terminal: { status: "running" as const, archivedAt: "2026-11-28T03:56:38.000Z" } },
    { failure: "missing" as const, reason: "已不存在", terminal: null },
    { failure: "not_resumable" as const, reason: "无可用持久化会话", terminal: { status: "closed" as const, resumable: false } },
  ])("an unreachable run still fails when the live check confirms $failure", async ({ failure, reason, terminal }) => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = await markUnreachableWithoutCheck(desk, fixture);
    const answer = terminal ? { ...agent, ...terminal, updatedAt: "2030-01-01T00:00:00.000Z" } : null;
    desk.session.agents = answer ? [answer] : [];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(answer);
    await until(() => snapshot(fixture).run?.[0] === "error");
    expect(desk.store.runs.getStageRun(fixture.runId)?.paseo_session_failure).toBe(failure);
    expect(snapshot(fixture)).toMatchObject({
      currentRunId: fixture.runId, agentId: agent.id, task: ["blocked", "failed"],
      run: ["error", expect.stringContaining(reason)], blocker: null, slots: 0, tokens: 0, creates: 1,
    });
  });

  it("keeps a board block through running and closed recovery", async () => {
    const desk = await bootControlled(new ControlledSession());
    const running = await startAgentTask(desk);
    expect((await json(desk, running.auth, "PATCH", `/api/tasks/${running.taskId}`, { status: "blocked" })).status).toBe(200);
    expect(snapshot(running)).toMatchObject({ task: ["blocked", "running"], run: ["running", null], blocker: null });
    const agent = await markUnreachableWithoutCheck(desk, running);
    expect(desk.store.collaboration.humanBlockMarked(running.taskId)).toBe(true);
    const resumed = { ...agent, status: "running" as const, activeTurn: { turnId: "still-going", startedAt: null }, updatedAt: "2030-01-01T00:00:00.000Z" };
    desk.session.agents = [resumed];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(resumed);
    await until(() => snapshot(running).blocker === null && snapshot(running).task[1] === "running");
    expect(snapshot(running)).toMatchObject({
      task: ["blocked", "running"], run: ["running", null], blocker: null, slots: 1, tokens: 1, creates: 1, waits: 1,
    });
    expect(desk.store.collaboration.humanBlockMarked(running.taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(running.taskId).map((row) => row.kind)).not.toContain("human_unblocked");
    const deniedRunning = await deliverWithToken(desk, running.token, running.taskId, "人工受阻不结单");
    expect(deniedRunning.status).toBe(409);
    expect(await deniedRunning.json()).toMatchObject({ error: { code: "workflow_blocked" } });

    const parked = await startAgentTask(desk);
    expect((await json(desk, parked.auth, "PATCH", `/api/tasks/${parked.taskId}`, { status: "blocked" })).status).toBe(200);
    const closed = await primeRepeatedClosedOutage(desk, parked, undefined);
    expect(desk.store.collaboration.humanBlockMarked(parked.taskId)).toBe(true);
    desk.session.agents = desk.session.agents.map((item) => item.id === closed.id ? { ...closed } : item);
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(closed);
    await until(() => snapshot(parked).task[1] === "awaiting_delivery" && snapshot(parked).blocker === null);
    expect(snapshot(parked)).toMatchObject({
      task: ["blocked", "awaiting_delivery"], run: ["awaiting_delivery", null], blocker: null, slots: 0, tokens: 1, creates: 2,
    });
    expect(desk.store.runs.getStageRun(parked.runId)?.paseo_runtime_collected).toBe(1);
    expect(desk.store.collaboration.humanBlockMarked(parked.taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(parked.taskId).map((row) => row.kind)).not.toContain("human_unblocked");
    const parkedToken = desk.session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    expect(parkedToken).toMatch(/^folio_run_/);
    const deniedParked = await deliverWithToken(desk, parkedToken, parked.taskId, "人工受阻不结单");
    expect(deniedParked.status).toBe(409);
    expect(await deniedParked.json()).toMatchObject({ error: { code: "workflow_blocked" } });
    expect(snapshot(parked)).toMatchObject({ task: ["blocked", "awaiting_delivery"], currentRunId: parked.runId, tokens: 1 });
  });

  it("ignores a late check after the task is closed", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const agent = desk.session.agents[0]!;
    desk.session.agents = [];
    desk.session.emitAgents();
    await until(() => desk.session.pendingCheckCount() === 1);
    const closed = await json(desk, fixture.auth, "POST", `/api/tasks/${fixture.taskId}/close`, {
      reason: "不再需要", expectedRunId: fixture.runId,
    });
    expect(closed.status).toBe(200);
    desk.session.resolveCheck({ ...agent, status: "running" });
    await flush();
    expect(desk.store.tasks.getTask(fixture.taskId)).toMatchObject({ status: "closed", workflow_state: "closed", current_run_id: null });
    expect(desk.store.runs.getStageRun(fixture.runId)).toMatchObject({ status: "canceled", paseo_session_failure: null });
    expect(snapshot(fixture)).toMatchObject({ creates: 1, tokens: 0 });
  });

  it("backs off repeated live-check failures while the connection stays ready, then resumes on one good read", async () => {
    const desk = await bootControlled(new ControlledSession());
    const fixture = await startAgentTask(desk);
    const run = desk.store.runs.getStageRun(fixture.runId)!;
    expect(desk.bridge.workflowConnectionState(fixture.connectionId)).toMatchObject({ phase: "connected", ready: true });
    await desk.workspaceLabelSync.close();
    await desk.workspaceTitleSync.close();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      desk.session.rejectWait(new Error("Transport closed (code 1006)"));
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshot(fixture)).toMatchObject({
        task: ["blocked", "blocked"], run: ["running", null], blocker: expect.any(String), creates: 1, checks: 0,
      });
      const expected = [25, 50, 100, 200, 400, 800];
      for (const delay of expected) {
        expect(desk.session.pendingCheckCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(desk.session.pendingCheckCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(desk.session.pendingCheckCount()).toBe(1);
        expect(desk.bridge.workflowConnectionState(fixture.connectionId).ready).toBe(true);
        desk.session.rejectCheck(new Error("Transport closed (code 1006)"));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(snapshot(fixture)).toMatchObject({
        currentRunId: fixture.runId, agentId: run.paseo_agent_id, task: ["blocked", "blocked"],
        run: ["running", null], creates: 1, checks: 0, waits: 0, tokens: 1,
      });
      await vi.advanceTimersByTimeAsync(1599);
      expect(desk.session.pendingCheckCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(desk.session.pendingCheckCount()).toBe(1);
      desk.session.resolveCheck(sampleAgent({ id: run.paseo_agent_id!, status: "running" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshot(fixture)).toMatchObject({
        currentRunId: fixture.runId, agentId: run.paseo_agent_id, task: ["in_progress", "running"],
        run: ["running", null], blocker: null, slots: 1, tokens: 1, creates: 1, waits: 1, checks: 0,
      });
      const refreshesAfterRecovery = desk.session.refreshCalls;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(desk.session.pendingCheckCount()).toBe(0);
      expect(desk.session.refreshCalls).toBe(refreshesAfterRecovery);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function dropScheduledReconcile(desk: Desk): Promise<void> {
  const reconcile = vi.spyOn(desk.engine as unknown as { reconcileRun: (runId: string) => Promise<void> }, "reconcileRun")
    .mockResolvedValueOnce(undefined);
  try {
    await until(() => reconcile.mock.calls.length >= 1);
  } finally {
    reconcile.mockRestore();
  }
}

async function markUnreachableWithoutCheck(desk: Desk, fixture: Fixture): Promise<NormalizedAgent> {
  const agent = desk.session.agents.find((item) => item.id === desk.store.runs.getStageRun(fixture.runId)?.paseo_agent_id);
  if (!agent) throw new Error("missing fixture agent");
  desk.session.rejectWait(new Error("Transport closed (code 1006)"));
  await dropScheduledReconcile(desk);
  await until(() => Boolean(snapshot(fixture).blocker));
  expect(snapshot(fixture)).toMatchObject({
    currentRunId: fixture.runId, agentId: agent.id, task: ["blocked", "blocked"], run: ["running", null],
    creates: 1, checks: 0, waits: 0, tokens: 1,
  });
  return agent;
}

async function primeRepeatedClosedOutage(desk: Desk, fixture: Fixture, resumable: boolean | undefined): Promise<NormalizedAgent> {
  const base = desk.session.agents.find((item) => item.id === desk.store.runs.getStageRun(fixture.runId)?.paseo_agent_id);
  if (!base) throw new Error("missing fixture agent");
  const closed: NormalizedAgent = {
    ...base,
    status: "closed",
    updatedAt: "2020-01-01T00:00:00.000Z",
    workspaceId: null,
    ...(resumable === undefined ? {} : { resumable }),
  };
  if (resumable === undefined) delete closed.resumable;
  desk.session.agents = desk.session.agents.map((item) => item.id === closed.id ? closed : item);
  desk.session.emitAgents();
  await until(() => desk.session.pendingCheckCount() === 1);
  desk.session.rejectCheck(new Error("Transport closed (code 1006)"));
  await dropScheduledReconcile(desk);
  await until(() => Boolean(snapshot(fixture).blocker));
  expect(desk.session.pendingCheckCount()).toBe(0);
  desk.store.runs.updateStageRun(fixture.runId, { paseo_workspace_id: null, updated_at: "2020-01-01T00:00:01.000Z" });
  return closed;
}

function deliverWithToken(desk: Desk, token: string, taskId: string, summary: string): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ summary }),
  }));
}

async function connect(desk: Desk, auth: Auth, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { connection: { id: string } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: Desk, auth: Auth, connectionId: string, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "恢复项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app"
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: Desk, auth: Auth, stages: Array<ReturnType<typeof stage>>): Promise<string> {
  const catalogConnectionId = stages.some((item) => item.kind === "agent") ? catalogConnectionFor(desk.store) : undefined;
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    ...(catalogConnectionId ? { catalogConnectionId } : {}),
    reuseStageAgent: false,
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function mcpDeliver(desk: Desk, token: string, summary: string) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "deliver_stage", arguments: { summary } },
    }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>;
}

async function assertMcpDelivery(fixture: Fixture, summary: string) {
  const { desk, token, taskId } = fixture;
  const { result } = await mcpDeliver(desk, token, summary);
  expect(result?.isError).toBeUndefined();
  const text = result?.content?.[0]?.text;
  expect(JSON.parse(text ?? "null")).toMatchObject({ task: { id: taskId, status: "done", workflowState: "completed" } });
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null as string | null, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

async function makeTask(desk: Desk, auth: Auth, projectId: string, templateId: string | null, title: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "覆盖断联恢复",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

function json(desk: Desk, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await tick();
}

async function until(ready: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow recovery state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
