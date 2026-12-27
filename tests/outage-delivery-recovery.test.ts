import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { CreateAgentOptions, CreatedAgent, WaitReceipt } from "../server/paseo/official.js";
import { authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void };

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
  return Promise.withResolvers<T>();
}

class ControlledSession extends FakeSession {
  waitsInFlight: Array<Deferred<WaitReceipt>> = [];
  checksInFlight: Array<{ agentId: string; deferred: Deferred<NormalizedAgent | null> }> = [];
  createFailure: unknown = null;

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

  resolveLatestWait(receipt: WaitReceipt): void {
    const [next] = this.waitsInFlight.splice(-1, 1);
    if (!next) throw new Error("no wait in flight");
    next.resolve(receipt);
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
    const [next] = this.checksInFlight.splice(0, 1);
    if (!next) throw new Error("no check in flight");
    next.deferred.resolve(agent);
  }

  rejectCheck(error: unknown): void {
    const [next] = this.checksInFlight.splice(0, 1);
    if (!next) throw new Error("no check in flight");
    next.deferred.reject(error);
  }

  override async createAgent(options: CreateAgentOptions): Promise<CreatedAgent> {
    if (this.createFailure) {
      const failure = this.createFailure;
      this.createFailure = null;
      this.creates.push({ agentId: "agt_unknown", options });
      throw failure;
    }
    return super.createAgent(options);
  }
}

type Desk = OpenedFolio & { root: string; passphrase: string; session: ControlledSession };

async function bootControlled(session: ControlledSession, dataDir?: string): Promise<Desk> {
  const root = dataDir ? path.dirname(dataDir) : await mkdtemp(path.join(tmpdir(), "folio-outage-delivery-"));
  const dir = dataDir ?? path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase, session };
  opened.push(openedDesk);
  return openedDesk;
}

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

function transportClosed(): Error {
  return Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });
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

type StageInput = {
  name: string;
  kind: string;
  position: number;
  promptTemplate?: string;
  modelCandidates?: Array<{ provider: string; modeId: string | null; thinkingOptionId: string | null }>;
  autoAdvance?: boolean;
  isolateWorkspace?: boolean;
  delaySeconds?: number;
};

async function connect(desk: Desk, auth: Auth, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { connection: { id: string } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function prepareTask(
  desk: Desk,
  options: { inject?: boolean; stages?: StageInput[] } = {},
): Promise<Omit<Fixture, "token" | "runId">> {
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  if (options.inject === false) {
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(0);
  }
  const projectId = await makeProject(desk, auth, connectionId, 1);
  const templateId = await makeTemplate(desk, auth, options.stages ?? [stage("开发实现", "agent", 0, ["omp/viate/grok-4.7"])]);
  const taskId = await makeTask(desk, auth, projectId, templateId, "断连交付恢复");
  const stageId = desk.store.workflow.listTaskStages(taskId)[0]?.id ?? "";
  expect(stageId).toBeTruthy();
  return { desk, auth, connectionId, projectId, taskId, stageId };
}

async function startTask(prepared: Omit<Fixture, "token" | "runId">): Promise<Fixture> {
  const started = await json(prepared.desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
  expect(started.status).toBe(200);
  await until(() => prepared.desk.session.pendingWaitCount() > 0 || Boolean(prepared.desk.store.tasks.getTask(prepared.taskId)?.current_run_id));
  const task = prepared.desk.store.tasks.getTask(prepared.taskId)!;
  const run = prepared.desk.store.runs.getStageRun(task.current_run_id!)!;
  const token = prepared.desk.session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
  return { ...prepared, token, runId: run.id };
}

async function setupTask(options: { inject?: boolean; stages?: StageInput[] } = {}): Promise<Fixture> {
  const desk = await bootControlled(new ControlledSession());
  const prepared = await prepareTask(desk, options);
  return startTask(prepared);
}

async function issueAdmin(fixture: { desk: Desk; auth: Auth }): Promise<string> {
  const token = await json(fixture.desk, fixture.auth, "POST", "/api/tokens", { name: "断连管理员" });
  expect(token.status).toBe(201);
  return (await token.json() as { secret: string }).secret;
}

function adminDeliver(desk: Desk, admin: string, taskId: string, body: Record<string, unknown>): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function mcpTool(desk: Desk, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>;
}

function activityKinds(desk: Desk, taskId: string): string[] {
  return desk.store.collaboration.listActivity(taskId).map((row) => row.kind);
}

function runOf(fixture: Fixture) {
  return fixture.desk.store.runs.getStageRun(fixture.runId)!;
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

function markOutage(desk: Desk, fixture: Fixture, at = new Date().toISOString()): string {
  desk.store.runs.updateStageRun(fixture.runId, {
    paseo_unreachable_at: at,
    paseo_unreachable_reason: "与 Paseo 通信中断：测试",
    updated_at: at,
  });
  return at;
}

async function json(desk: Desk, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function makeProject(desk: Desk, auth: Auth, connectionId: string, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "断连项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app"
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: Desk, auth: Auth, stages: StageInput[]): Promise<string> {
  const catalogConnectionId = stages.some((item) => item.kind === "agent") ? catalogConnectionFor(desk.store) : undefined;
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${String(stages[0]?.name ?? "阶段")}`,
    ...(catalogConnectionId ? { catalogConnectionId } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: Desk, auth: Auth, projectId: string, templateId: string | null, title: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "覆盖断连交付恢复",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await tick();
}

async function until(ready: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for outage delivery state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("outage delivery recovery", () => {
  it("keeps the outage gate for admin and human transitions and records only explicit stage-run delivery", async () => {
    const fixture = await setupTask({ inject: false });
    const { desk, auth, taskId, stageId, runId, connectionId } = fixture;
    const admin = await issueAdmin(fixture);
    await disconnect(desk, connectionId);
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
    expect(desk.store.connections.getConnection(connectionId)?.inject_folio_mcp).toBe(0);

    for (const [route, body] of [
      ["accept", { expectedRunId: runId }],
      [`stages/${stageId}/approve`, { expectedRunId: runId, summary: "通过" }],
      [`stages/${stageId}/reject`, { expectedRunId: runId, reason: "打回" }],
    ] as const) {
      const human = await json(desk, auth, "POST", `/api/tasks/${taskId}/${route}`, body);
      expect(human.status).toBe(409);
      expect(await human.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
      const remote = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(remote.status).toBe(409);
      expect(await remote.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    }

    const implicit = await adminDeliver(desk, admin, taskId, { summary: "省略运行编号" });
    expect(implicit.status).toBe(409);
    expect(await implicit.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(0);

    const explicit = await adminDeliver(desk, admin, taskId, { summary: "显式运行编号", stageRunId: runId });
    expect(explicit.status).toBe(409);
    expect(await explicit.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    const outageAt = runOf(fixture).paseo_unreachable_at;
    expect(outageAt).toBeTruthy();
    expect(runOf(fixture).outage_delivery_blocked_at).toBe(outageAt);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(1);

    const viaMcp = await mcpTool(desk, admin, "deliver_stage", { taskId, stageRunId: runId, summary: "再次显式重试" });
    expect(viaMcp.result?.isError).toBe(true);
    expect(viaMcp.result?.content?.[0]?.text ?? "").toContain("paseo_unreachable");
    expect(runOf(fixture).outage_delivery_blocked_at).toBe(outageAt);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(1);

    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: runId });
    expect(runOf(fixture)).toMatchObject({ status: "running", paseo_unreachable_at: outageAt });
    expect(desk.store.auth.activeRunTokens(runId)).toHaveLength(1);
  });

  it("keeps the injected stage-token self-delivery path on injecting hosts and never records a blocked flag there", async () => {
    const fixture = await setupTask({ inject: true });
    const { desk, taskId, runId } = fixture;
    const admin = await issueAdmin(fixture);
    expect(fixture.token).toMatch(/^folio_run_/);

    desk.session.rejectWait(transportClosed());
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));

    const adminAttempt = await adminDeliver(desk, admin, taskId, { summary: "管理令牌", stageRunId: runId });
    expect(adminAttempt.status).toBe(409);
    expect(await adminAttempt.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(0);

    const delivered = await mcpTool(desk, fixture.token, "deliver_stage", { summary: "阶段令牌自交付" });
    expect(delivered.result?.isError).not.toBe(true);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it.each(["idle", "closed"] as const)("records once during backoff, accelerates reconcile, wakes %s once and advances after redelivery", async (stoppedState) => {
    const fixture = await setupTask({
      inject: false,
      stages: [
        stage("阶段一", "agent", 0, ["omp/viate/grok-4.7"]),
        stage("阶段二", "agent", 1, ["omp/viate/grok-4.7"]),
      ],
    });
    const { desk, taskId, runId } = fixture;
    const admin = await issueAdmin(fixture);
    const agentId = runOf(fixture).paseo_agent_id!;

    // Let the scheduled backoff reconcile run into a no-op once, so only the
    // explicit delivery can start a live check while the connection is ready.
    const reconcile = vi.spyOn(desk.engine as unknown as { reconcileRun: (id: string) => Promise<void> }, "reconcileRun");
    reconcile.mockResolvedValueOnce(undefined);
    desk.session.rejectWait(transportClosed());
    await until(() => reconcile.mock.calls.length >= 1);
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
    reconcile.mockRestore();
    expect(desk.session.pendingCheckCount()).toBe(0);
    const outageAt = runOf(fixture).paseo_unreachable_at;
    expect(outageAt).toBeTruthy();

    const blocked = await adminDeliver(desk, admin, taskId, { summary: "断连交付", stageRunId: runId });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(runOf(fixture).outage_delivery_blocked_at).toBe(outageAt);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(1);
    await until(() => desk.session.pendingCheckCount() === 1);
    expect(desk.session.checksInFlight[0]?.agentId).toBe(agentId);

    // A same-outage retry does not duplicate the activity or the check.
    const retried = await adminDeliver(desk, admin, taskId, { summary: "再次断连交付", stageRunId: runId });
    expect(retried.status).toBe(409);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(1);
    expect(desk.session.pendingCheckCount()).toBe(1);

    const stopped = stoppedState === "idle"
      ? sampleAgent({ id: agentId, status: "idle" })
      : sampleAgent({ id: agentId, status: "closed", resumable: true });
    desk.session.resolveCheck(stopped);
    await until(() => desk.session.sends.length === 1 && runOf(fixture).status === "running" && runOf(fixture).paseo_unreachable_at == null);
    await flush();

    expect(desk.session.sends).toEqual([{
      id: agentId,
      text: expect.stringContaining("get_task_context"),
      messageId: `outage-deliver-retry:${runId}:${outageAt}`,
      behavior: "steer",
    }]);
    expect(desk.session.sends[0]?.text).toContain("deliver_stage");
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resumed")).toHaveLength(1);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", current_run_id: runId });

    const firstDelivery = await adminDeliver(desk, admin, taskId, { summary: "阶段一完成", stageRunId: runId });
    expect(firstDelivery.status).toBe(200);
    await until(() => {
      const task = desk.store.tasks.getTask(taskId);
      return Boolean(task && task.current_stage_id !== fixture.stageId && desk.store.runs.listStageRuns(taskId).length === 2);
    });
    const secondRun = desk.store.runs.listStageRuns(taskId)[1]!;
    await until(() => desk.store.runs.getStageRun(secondRun.id)?.status === "running");
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", outage_delivery_blocked_at: null });
    expect(desk.session.sends).toHaveLength(1);

    const finalDelivery = await adminDeliver(desk, admin, taskId, { summary: "阶段二完成", stageRunId: secondRun.id });
    expect(finalDelivery.status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it("persists a blocked in-flight create across restart and wakes once after the reconnect claim check", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareTask(desk, { inject: false });
    const admin = await issueAdmin(prepared);
    desk.session.createFailure = transportClosed();
    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    const task = desk.store.tasks.getTask(prepared.taskId)!;
    const runId = task.current_run_id!;
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    const original = desk.store.runs.getStageRun(runId)!;
    expect(original).toMatchObject({ status: "starting", paseo_agent_id: null });
    expect(original.spawn_nonce).toBeTruthy();
    const outageAt = original.paseo_unreachable_at!;
    const fixture: Fixture = { ...prepared, token: "", runId };

    const blocked = await adminDeliver(desk, admin, prepared.taskId, { summary: "创建在途交付", stageRunId: runId });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(desk.store.runs.getStageRun(runId)?.outage_delivery_blocked_at).toBe(outageAt);

    const dataDir = path.join(desk.root, "desk");
    opened.splice(opened.findIndex((item) => item.root === desk.root), 1);
    await desk.close();

    const session2 = new ControlledSession();
    session2.agents = [sampleAgent({
      id: "agt_claimed_after_restart",
      status: "idle",
      labels: { "folio.spawn_nonce": original.spawn_nonce! },
    })];
    const second = await bootControlled(session2, dataDir);
    await second.engine.start();
    expect(second.store.runs.getStageRun(runId)).toMatchObject({
      status: "starting",
      paseo_unreachable_at: outageAt,
      outage_delivery_blocked_at: outageAt,
    });

    await second.bridge.watch(prepared.connectionId);
    await until(() => session2.pendingCheckCount() >= 1);
    const check = session2.checksInFlight[0]!;
    expect(check.agentId).toBe("agt_claimed_after_restart");
    session2.resolveCheck(sampleAgent({ id: "agt_claimed_after_restart", status: "idle" }));
    await until(() => session2.sends.length === 1 && second.store.runs.getStageRun(runId)?.status === "running");
    await flush();
    expect(session2.sends).toEqual([{
      id: "agt_claimed_after_restart",
      text: expect.stringContaining("deliver_stage"),
      messageId: `outage-deliver-retry:${runId}:${outageAt}`,
      behavior: "steer",
    }]);
    expect(second.store.runs.getStageRun(runId)).toMatchObject({ paseo_agent_id: "agt_claimed_after_restart", outage_delivery_blocked_at: null, paseo_unreachable_at: null });
    expect(second.store.tasks.getTask(prepared.taskId)).toMatchObject({ workflow_state: "running", status: "in_progress", current_run_id: runId });
    expect(second.session.creates).toEqual([]);

    const retriedFixture = { ...fixture, desk: second, session: session2 };
    const delivered = await adminDeliver(second, admin, prepared.taskId, { summary: "恢复后补交", stageRunId: runId });
    expect(delivered.status).toBe(200);
    await until(() => second.store.tasks.getTask(prepared.taskId)?.workflow_state === "completed");
    expect(second.store.tasks.getTask(prepared.taskId)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(retriedFixture.desk).toBe(second);
  });

  it.each(["self_delivery", "idle_turn"] as const)("keeps the flag when reconnect finds the agent still running and resolves it via %s", async (pathway) => {
    const fixture = await setupTask({ inject: false });
    const { desk, taskId, runId, connectionId } = fixture;
    const admin = await issueAdmin(fixture);
    const agentId = runOf(fixture).paseo_agent_id!;

    await disconnect(desk, connectionId);
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
    const blocked = await adminDeliver(desk, admin, taskId, { summary: "断连交付", stageRunId: runId });
    expect(blocked.status).toBe(409);
    const outageAt = runOf(fixture).paseo_unreachable_at!;
    expect(runOf(fixture).outage_delivery_blocked_at).toBe(outageAt);

    await reconnect(desk, connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(sampleAgent({ id: agentId, status: "running", activeTurn: { turnId: "turn_live", startedAt: null } }));
    await until(() => runOf(fixture).paseo_unreachable_at == null && runOf(fixture).status === "running");
    await flush();
    expect(runOf(fixture).outage_delivery_blocked_at).toBe(outageAt);
    expect(desk.session.sends).toHaveLength(0);
    await until(() => desk.session.pendingWaitCount() >= 2);

    if (pathway === "self_delivery") {
      const delivered = await adminDeliver(desk, admin, taskId, { summary: "代理自行补交", stageRunId: runId });
      expect(delivered.status).toBe(200);
      await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "completed");
      expect(runOf(fixture)).toMatchObject({ status: "delivered", outage_delivery_blocked_at: null });
      expect(desk.session.sends).toHaveLength(0);
      return;
    }

    desk.session.resolveLatestWait({ status: "idle", error: null, lastMessage: "回合结束未交付" });
    await until(() => desk.session.sends.length === 1 && runOf(fixture).status === "running");
    await flush();
    expect(desk.session.sends[0]).toMatchObject({
      id: agentId,
      messageId: `outage-deliver-retry:${runId}:${outageAt}`,
      behavior: "steer",
    });
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resumed")).toHaveLength(1);

    // One more idle turn must not loop into a second wake.
    await until(() => desk.session.pendingWaitCount() >= 2);
    desk.session.resolveLatestWait({ status: "idle", error: null, lastMessage: "仍然未交付" });
    await until(() => runOf(fixture).status === "awaiting_delivery");
    expect(desk.session.sends).toHaveLength(1);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resumed")).toHaveLength(1);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("awaiting_delivery");
  });

  it("never retries a failed wake and parks the run into the awaiting-delivery inbox", async () => {
    const fixture = await setupTask({ inject: false });
    const { desk, taskId, runId, connectionId } = fixture;
    const admin = await issueAdmin(fixture);
    const agentId = runOf(fixture).paseo_agent_id!;

    await disconnect(desk, connectionId);
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
    expect((await adminDeliver(desk, admin, taskId, { summary: "断连交付", stageRunId: runId })).status).toBe(409);
    expect(runOf(fixture).outage_delivery_blocked_at).toBeTruthy();

    desk.session.failSend = Object.assign(new Error("agent rejected"), { name: "DaemonRpcError" });
    await reconnect(desk, connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(sampleAgent({ id: agentId, status: "idle" }));
    await until(() => activityKinds(desk, taskId).includes("outage_delivery_resume_failed") && runOf(fixture).status === "awaiting_delivery");
    await flush();

    expect(desk.session.sends).toHaveLength(0);
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resume_failed")).toHaveLength(1);
    expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resumed")).toHaveLength(0);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("awaiting_delivery");

    desk.session.failSend = null;
    await reconnect(desk, connectionId);
    desk.session.agents = [sampleAgent({ id: agentId, status: "idle" })];
    desk.session.emitAgents();
    await flush();
    expect(desk.session.sends).toHaveLength(0);
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
  });

  it("does not wake an ordinary idle agent that never had a blocked delivery", async () => {
    const fixture = await setupTask({ inject: false });
    const { desk, taskId, connectionId } = fixture;
    const agentId = runOf(fixture).paseo_agent_id!;

    await disconnect(desk, connectionId);
    await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();

    await reconnect(desk, connectionId);
    await until(() => desk.session.pendingCheckCount() === 1);
    desk.session.resolveCheck(sampleAgent({ id: agentId, status: "idle" }));
    await until(() => runOf(fixture).status === "awaiting_delivery");
    await flush();
    expect(desk.session.sends).toHaveLength(0);
    expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, taskId).filter((kind) => kind.startsWith("outage_delivery_"))).toHaveLength(0);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("awaiting_delivery");
  });

  it("never records a blocked flag for a create that was never sent", async () => {
    const desk = await bootControlled(new ControlledSession());
    const prepared = await prepareTask(desk, { inject: false });
    const admin = await issueAdmin(prepared);
    await disconnect(desk, prepared.connectionId);
    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    await until(() => {
      const task = desk.store.tasks.getTask(prepared.taskId)!;
      const run = task.current_run_id ? desk.store.runs.getStageRun(task.current_run_id) : null;
      return Boolean(run?.paseo_unreachable_at);
    });
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(prepared.taskId)!.current_run_id!)!;
    expect(run).toMatchObject({ status: "starting", paseo_agent_id: null, spawn_nonce: null, kind: "agent" });

    const blocked = await adminDeliver(desk, admin, prepared.taskId, { summary: "未发出创建", stageRunId: run.id });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(desk.store.runs.getStageRun(run.id)?.outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, prepared.taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(0);
  });

  it("rejects stale or unknown explicit run ids without recording", async () => {
    const fixture = await setupTask({
      inject: false,
      stages: [
        stage("一", "agent", 0, ["omp/viate/grok-4.7"]),
        stage("二", "agent", 1, ["omp/viate/grok-4.7"]),
      ],
    });
    const { desk, taskId, runId } = fixture;
    const admin = await issueAdmin(fixture);
    const delivered = await adminDeliver(desk, admin, taskId, { summary: "第一段完成", stageRunId: runId });
    expect(delivered.status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskId)?.current_run_id !== runId && desk.store.runs.listStageRuns(taskId).length === 2);
    const nextRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;

    const stale = await adminDeliver(desk, admin, taskId, { summary: "旧运行", stageRunId: runId });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "not_current" } });
    expect(desk.store.runs.getStageRun(runId)?.outage_delivery_blocked_at ?? null).toBeNull();

    const missing = await adminDeliver(desk, admin, taskId, { summary: "不存在", stageRunId: "run_missing" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
    expect(desk.store.runs.getStageRun(nextRunId)?.outage_delivery_blocked_at ?? null).toBeNull();
  });

  it.each(["external_session", "retargeted", "auto_reject_parked", "observed_permissions", "human_blocked"] as const)(
    "never records a blocked flag when %s is present",
    async (scenario) => {
      const fixture = await setupTask({ inject: false });
      const { desk, taskId, runId } = fixture;
      const admin = await issueAdmin(fixture);
      const run = runOf(fixture);
      const agentId = run.paseo_agent_id!;
      if (scenario === "external_session") desk.store.runs.markExternalSession(runId);
      if (scenario === "retargeted") desk.store.runs.updateStageRun(runId, { paseo_endpoint_generation: 99, updated_at: new Date().toISOString() });
      if (scenario === "auto_reject_parked") desk.store.runs.updateStageRun(runId, { auto_reject_parked: 1, updated_at: new Date().toISOString() });
      if (scenario === "observed_permissions") {
        desk.store.connections.replaceObservations(fixture.connectionId, [{
          connection_id: fixture.connectionId,
          agent_id: agentId,
          payload_json: JSON.stringify(sampleAgent({
            id: agentId,
            status: "running",
            pendingPermissions: [{ id: "perm_1", name: "shell", kind: "exec", title: "需要权限", description: null }],
          })),
          observed_at: new Date().toISOString(),
        }]);
      }
      if (scenario === "human_blocked") {
        desk.store.tasks.updateTask(taskId, { status: "blocked", updated_at: new Date().toISOString() });
      }
      markOutage(desk, fixture);

      const response = await adminDeliver(desk, admin, taskId, { summary: "受守卫拒绝", stageRunId: runId });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
      expect(desk.store.runs.getStageRun(runId)?.outage_delivery_blocked_at ?? null).toBeNull();
      expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_blocked")).toHaveLength(0);
    },
  );

  it.each(["human_only", "delay"] as const)("never records a blocked flag for a %s stage", async (kind) => {
    const desk = await bootControlled(new ControlledSession());
    const stageInput = kind === "human_only"
      ? { name: "人工", kind: "human_only", position: 0, promptTemplate: "人来收" }
      : { name: "等待", kind: "delay", position: 0, promptTemplate: "", delaySeconds: 3600 };
    const prepared = await prepareTask(desk, { inject: false, stages: [stageInput] });
    const admin = await issueAdmin(prepared);
    const started = await json(desk, prepared.auth, "POST", `/api/tasks/${prepared.taskId}/start`, {});
    expect(started.status).toBe(200);
    const task = desk.store.tasks.getTask(prepared.taskId)!;
    const runId = task.current_run_id!;
    const at = new Date().toISOString();
    desk.store.db.prepare("UPDATE stage_runs SET paseo_unreachable_at = ?, paseo_unreachable_reason = ?, updated_at = ? WHERE id = ?")
      .run(at, "与 Paseo 通信中断：测试", at, runId);
    expect(desk.store.runs.getStageRun(runId)?.kind).toBe(kind);

    const response = await adminDeliver(desk, admin, prepared.taskId, { summary: "阶段不适用", stageRunId: runId });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "paseo_unreachable" } });
    expect(desk.store.runs.getStageRun(runId)?.outage_delivery_blocked_at ?? null).toBeNull();
    expect(activityKinds(desk, prepared.taskId).filter((entry) => entry === "outage_delivery_blocked")).toHaveLength(0);
  });

  it.each(["human_blocked", "pending_permission", "execution_error", "archived", "not_resumable"] as const)(
    "clears the blocked flag without waking when recovery sees %s",
    async (scenario) => {
      const fixture = await setupTask({ inject: false });
      const { desk, taskId, runId, connectionId } = fixture;
      const admin = await issueAdmin(fixture);
      const agentId = runOf(fixture).paseo_agent_id!;

      await disconnect(desk, connectionId);
      await until(() => Boolean(runOf(fixture).paseo_unreachable_at));
      expect((await adminDeliver(desk, admin, taskId, { summary: "断连交付", stageRunId: runId })).status).toBe(409);
      expect(runOf(fixture).outage_delivery_blocked_at).toBeTruthy();

      if (scenario === "human_blocked") {
        desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "running", updated_at: new Date().toISOString() });
      }
      await reconnect(desk, connectionId);
      await until(() => desk.session.pendingCheckCount() === 1);
      if (scenario === "pending_permission") {
        desk.session.resolveCheck(sampleAgent({
          id: agentId,
          status: "running",
          pendingPermissions: [{ id: "perm_1", name: "shell", kind: "exec", title: "需要权限", description: null }],
        }));
        await until(() => runOf(fixture).outage_delivery_blocked_at == null && activityKinds(desk, taskId).includes("permission"));
      } else if (scenario === "execution_error") {
        desk.session.resolveCheck(sampleAgent({ id: agentId, status: "running", activeTurn: { turnId: "turn_live", startedAt: null } }));
        await until(() => runOf(fixture).paseo_unreachable_at == null);
        await until(() => desk.session.pendingWaitCount() >= 2);
        desk.session.resolveLatestWait({ status: "error", error: "disk full", lastMessage: null });
        await until(() => runOf(fixture).outage_delivery_blocked_at == null);
      } else if (scenario === "archived") {
        desk.session.resolveCheck(sampleAgent({ id: agentId, status: "idle", archivedAt: "2026-12-16T00:00:00.000Z" }));
        await until(() => runOf(fixture).status === "error");
      } else if (scenario === "not_resumable") {
        desk.session.resolveCheck(sampleAgent({ id: agentId, status: "closed", resumable: false }));
        await until(() => runOf(fixture).status === "error");
      } else {
        desk.session.resolveCheck(sampleAgent({ id: agentId, status: "idle" }));
        await until(() => runOf(fixture).status === "awaiting_delivery");
      }
      await flush();

      expect(desk.session.sends).toHaveLength(0);
      expect(runOf(fixture).outage_delivery_blocked_at ?? null).toBeNull();
      expect(activityKinds(desk, taskId).filter((kind) => kind === "outage_delivery_resumed")).toHaveLength(0);
    },
  );
});