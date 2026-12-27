import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClosedTurnInspection, FastCapability } from "../server/domain/ports/paseo.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { activeRunningTaskCount, FakeSession, catalogConnectionFor, cleanup, fixturePassphrase, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const safeTurn: ClosedTurnInspection = {
  kind: "interrupted",
  runningTools: [{ name: "bash", detailType: "shell", command: "npm run typecheck" }],
  loadingCompaction: false,
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function holdNextSend(session: FakeSession) {
  const entered = deferred<void>();
  const release = deferred<void>();
  const originalSend = session.send.bind(session);
  let held = false;
  session.send = async (...args) => {
    if (!held) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return originalSend(...args);
  };
  return { entered: entered.promise, release };
}

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function ts(): string {
  return new Date().toISOString();
}

describe("late recovery receipts after hard-limit park", () => {
  it.each([["same", "discovery"], ["cross", "discovery"], ["cross", "label write"]] as const)("does not send a %s-provider switch after the run parks during Fast %s", async (family, gate) => {
    const entered = deferred<void>();
    const release = deferred<void>();
    class PendingFastSession extends FakeSession {
      async candidateFastCapability(): Promise<FastCapability> {
        if (gate === "discovery") {
          entered.resolve();
          await release.promise;
        }
        return "fast_mode";
      }
      override async updateAgentLabels(agentId: string, labels: Record<string, string>) {
        if (gate === "label write" && Object.keys(labels).some((key) => key.startsWith("folio.fast."))) {
          entered.resolve();
          await release.promise;
        }
        await super.updateAgentLabels(agentId, labels);
      }
    }
    const session = new PendingFastSession();
    session.holdWaits = true;
    session.providerSwitchSupported = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, true);
    const projectId = await makeProject(desk, auth, connectionId, 0);
    const provider = family === "same" ? "antigravity/backup" : "gemini/pro";
    const templateId = await makeTemplate(desk, auth, [{
      name: "实现", kind: "agent", position: 0, autoAdvance: true,
      modelCandidates: [{ provider: "antigravity/claude" }, { provider, fast: true }],
    }], 3, true);
    const taskId = await makeTask(desk, auth, projectId, templateId, "Fast 查证竞态");
    const admin = await issueAdmin(desk, auth, "admin");
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const current = desk.store.tasks.getTask(taskId)!;
    const runId = current.current_run_id!;
    desk.store.tasks.updateTask(taskId, { auto_reject_count: 6, updated_at: ts() });
    const dispatch = vi.spyOn(desk.bridge, family === "same" ? "switchAgentModel" : "switchAgentProvider");
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "quota hit" });
    try {
      await entered.promise;
      const parked = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${current.current_stage_id}/reject`, {
        expectedRunId: runId, reason: "超限挂起",
      });
      expect(parked.status).toBe(409);
      expect(await parked.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
      expectParked(desk, taskId, runId, 6);
    } finally {
      release.resolve();
    }
    await Promise.allSettled([dispatch.mock.results[0]!.value]);
    await desk.bridge.drain();
    expectParked(desk, taskId, runId, 6);
    expect(session.switches).toEqual([]);
    expect(session.providerSwitches).toEqual([]);
  });

  for (const outcome of ["reject", "resolve"] as const) {
    it(`discards late runtime-interrupted resume send (${outcome}) after admin reject parks run`, async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, false);
      const projectId = await makeProject(desk, auth, connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)], 3, true);
      const taskId = await makeTask(desk, auth, projectId, templateId, "中断竞态");
      const admin = await issueAdmin(desk, auth, "admin");

      expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      const stageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;
      const agentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
      desk.store.tasks.updateTask(taskId, { auto_reject_count: 6, updated_at: ts() });

      const gate = holdNextSend(session);
      session.closedTurns.push(safeTurn);
      const agent = session.agents.find((item) => item.id === agentId)!;
      Object.assign(agent, {
        status: "closed",
        resumable: true,
        updatedAt: "2026-12-26T10:00:00.000Z",
        activeTurn: null,
        pendingPermissions: [],
        archivedAt: null,
        lastError: null,
      });
      session.emitAgents();
      await gate.entered;

      const rejectRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${stageId}/reject`, {
        expectedRunId: runId,
        reason: "超限挂起",
      });
      expect(rejectRes.status).toBe(409);
      expect(await rejectRes.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
      expectParked(desk, taskId, runId, 6);

      if (outcome === "reject") gate.release.reject(new Error("transport closed"));
      else gate.release.resolve();
      await desk.bridge.drain();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expectParked(desk, taskId, runId, 6);
      const kinds = desk.store.collaboration.listActivity(taskId).map((item) => item.kind);
      expect(kinds).not.toContain("runtime_interrupted_resumed");
      expect(kinds).not.toContain("runtime_interrupted_resume_failed");
      expect(kinds).not.toContain("runtime_interrupted");
      expect(desk.store.runs.getStageRun(runId)?.runtime_interrupted_json).toBeNull();
    });

    it(`discards late outage-delivery wake send (${outcome}) after admin reject parks run`, async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, false);
      const projectId = await makeProject(desk, auth, connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)], 3, true);
      const taskId = await makeTask(desk, auth, projectId, templateId, "断联竞态");
      const admin = await issueAdmin(desk, auth, "admin");

      expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      const stageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;
      const agentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
      desk.store.tasks.updateTask(taskId, { auto_reject_count: 6, updated_at: ts() });

      // Disconnect, reject delivery while unreachable so outage_delivery_blocked_at is armed.
      session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
      await desk.bridge.pollOnce(connectionId);
      await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
      expect((await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
        summary: "断连交付",
        stageRunId: runId,
      })).status).toBe(409);
      expect(desk.store.runs.getStageRun(runId)?.outage_delivery_blocked_at).toBeTruthy();

      const gate = holdNextSend(session);
      session.refreshAgent = async () => sampleAgent({ id: agentId, status: "idle" });
      session.state = { status: "connected" };
      await desk.bridge.pollOnce(connectionId);
      await gate.entered;

      const rejectRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${stageId}/reject`, {
        expectedRunId: runId,
        reason: "超限挂起",
      });
      expect(rejectRes.status).toBe(409);
      expect(await rejectRes.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
      expectParked(desk, taskId, runId, 6);

      if (outcome === "reject") gate.release.reject(new Error("transport closed"));
      else gate.release.resolve();
      await desk.bridge.drain();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expectParked(desk, taskId, runId, 6);
      const kinds = desk.store.collaboration.listActivity(taskId).map((item) => item.kind);
      expect(kinds).not.toContain("outage_delivery_resumed");
      expect(kinds).not.toContain("outage_delivery_resume_failed");
      expect(kinds).not.toContain("awaiting_delivery");
    });

    it(`discards late cross-provider continuation send (${outcome}) after admin reject parks run`, async () => {
      const session = new FakeSession();
      session.holdWaits = true;
      session.providerSwitchSupported = true;
      session.providerSwitchScript = ["accepted-idle"];
      session.idleOpener = { messageId: "previous-prompt" };
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, true);
      const projectId = await makeProject(desk, auth, connectionId, 0);
      const templateId = await makeTemplate(desk, auth, [{
        name: "实现",
        kind: "agent",
        position: 0,
        modelCandidates: [
          { provider: "antigravity/claude", modeId: null, thinkingOptionId: null },
          { provider: "gemini/pro", modeId: null, thinkingOptionId: null },
        ],
        autoAdvance: true,
      }], 3, true);
      const taskId = await makeTask(desk, auth, projectId, templateId, "跨提供方竞态");
      const admin = await issueAdmin(desk, auth, "admin");

      expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      const stageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;
      desk.store.tasks.updateTask(taskId, { auto_reject_count: 6, updated_at: ts() });

      const gate = holdNextSend(session);
      session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "quota hit" });
      await gate.entered;
      const pendingBefore = desk.store.runs.getStageRun(runId)?.pending_switch_json;
      expect(pendingBefore).toBeTruthy();

      const rejectRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${stageId}/reject`, {
        expectedRunId: runId,
        reason: "超限挂起",
      });
      expect(rejectRes.status).toBe(409);
      expect(await rejectRes.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
      expectParked(desk, taskId, runId, 6);

      if (outcome === "reject") gate.release.reject(new Error("transport closed"));
      else gate.release.resolve();
      await desk.bridge.drain();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expectParked(desk, taskId, runId, 6);
      expect(desk.store.runs.getStageRun(runId)?.pending_switch_json).toBe(pendingBefore);
      const kinds = desk.store.collaboration.listActivity(taskId).map((item) => item.kind);
      expect(kinds).not.toContain("model_switch_failed");
      expect(kinds).not.toContain("execution_error");
      expect(desk.store.runs.getStageRun(runId)?.error ?? null).toBeNull();
      const failedSwitchEvents = (desk.store.db.prepare("SELECT COUNT(*) AS count FROM model_switch_events WHERE task_id = ? AND outcome = 'failed'").get(taskId) as { count: number }).count;
      expect(failedSwitchEvents).toBe(0);
    });
  }

  it("drains a real waiting_slot task (current_run_id = null) with inject=false and reuse=true on admin MCP hard-limit park", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, false);
    const projectId = await makeProject(desk, auth, connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)], 3, true);
    const activeId = await makeTask(desk, auth, projectId, templateId, "运行中");
    const queuedId = await makeTask(desk, auth, projectId, templateId, "真实排队");
    const admin = await issueAdmin(desk, auth, "admin");

    expect((await humanJson(desk, auth, "POST", `/api/tasks/${activeId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${queuedId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(queuedId)).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null });

    // Reject on the queued task itself (null runId) returns 409 without disturbing queue or active task.
    const queuedStageId = desk.store.tasks.getTask(queuedId)!.current_stage_id!;
    desk.store.tasks.updateTask(queuedId, { auto_reject_count: 6, updated_at: ts() });
    const queuedReject = await mcpCall(desk, admin, "reject_stage", {
      taskId: queuedId,
      stageId: queuedStageId,
      expectedRunId: null,
      reason: "排队中超限",
    });
    expect(toolStatus(queuedReject)).toBe(409);
    expect(desk.store.tasks.getTask(queuedId)).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, auto_reject_count: 6 });

    // Park the active task at hard limit via admin MCP; real queued task takes the freed slot.
    const activeRunId = desk.store.tasks.getTask(activeId)!.current_run_id!;
    const activeStageId = desk.store.tasks.getTask(activeId)!.current_stage_id!;
    desk.store.tasks.updateTask(activeId, { auto_reject_count: 6, updated_at: ts() });
    const parkActive = await mcpCall(desk, admin, "reject_stage", {
      taskId: activeId,
      stageId: activeStageId,
      expectedRunId: activeRunId,
      reason: "满槽触顶",
    });
    expect(toolStatus(parkActive)).toBe(409);
    await desk.bridge.drain();
    expectParked(desk, activeId, activeRunId, 6);
    await until(() => desk.store.tasks.getTask(queuedId)?.workflow_state === "running");
    expect(desk.store.tasks.getTask(queuedId)?.current_run_id).toBeTruthy();
  });

  it("settles runtime-interrupted resume send failure when task is manually blocked mid-flight (B2)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, false);
    const projectId = await makeProject(desk, auth, connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)], 3, true);
    const taskId = await makeTask(desk, auth, projectId, templateId, "人工受阻中断失败");

    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);

    const gate = holdNextSend(session);
    session.closedTurns.push(safeTurn);
    const agent = session.agents.find((item) => item.id === agentId)!;
    Object.assign(agent, {
      status: "closed",
      resumable: true,
      updatedAt: "2026-12-26T10:00:00.000Z",
      activeTurn: null,
      pendingPermissions: [],
      archivedAt: null,
      lastError: null,
    });
    session.emitAgents();
    await gate.entered;

    const blockRes = await humanJson(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(blockRes.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", status: "blocked", auto_reject_count: 0 });
    expect(activeRunningTaskCount(desk.store, projectId)).toBe(1);

    gate.release.reject(new Error("late send failure"));
    await desk.bridge.drain();
    await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");

    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "awaiting_delivery", status: "blocked", auto_reject_count: 0 });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "awaiting_delivery", auto_reject_parked: 0 });
    expect(desk.store.runs.getStageRun(runId)?.runtime_interrupted_json).toBeTruthy();
    expect(activeRunningTaskCount(desk.store, projectId)).toBe(0);
    expect(desk.store.collaboration.listActivity(taskId).map((item) => item.kind)).toContain("runtime_interrupted_resume_failed");
  });

  it("settles outage-delivery wake send failure when task is manually blocked mid-flight (B2)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, false);
    const projectId = await makeProject(desk, auth, connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [agentStage("实现", 0)], 3, true);
    const taskId = await makeTask(desk, auth, projectId, templateId, "人工受阻断联失败");
    const admin = await issueAdmin(desk, auth, "admin");

    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const agentId = desk.store.runs.getStageRun(runId)!.paseo_agent_id!;
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);

    session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
    await desk.bridge.pollOnce(connectionId);
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    expect((await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      summary: "断连交付",
      stageRunId: runId,
    })).status).toBe(409);

    const gate = holdNextSend(session);
    session.refreshAgent = async () => sampleAgent({ id: agentId, status: "idle" });
    session.state = { status: "connected" };
    await desk.bridge.pollOnce(connectionId);
    await gate.entered;

    const blockRes = await humanJson(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(blockRes.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", status: "blocked", auto_reject_count: 0 });
    expect(activeRunningTaskCount(desk.store, projectId)).toBe(1);

    gate.release.reject(new Error("late send failure"));
    await desk.bridge.drain();
    await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");

    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "awaiting_delivery", status: "blocked", auto_reject_count: 0 });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "awaiting_delivery", auto_reject_parked: 0 });
    expect(activeRunningTaskCount(desk.store, projectId)).toBe(0);
    expect(desk.store.collaboration.listActivity(taskId).map((item) => item.kind)).toContain("outage_delivery_resume_failed");
  });
});

function expectParked(desk: OpenedFolio, taskId: string, runId: string, count: number): void {
  expect(desk.store.tasks.getTask(taskId)).toMatchObject({
    workflow_state: "waiting_human",
    status: "awaiting_review",
    current_run_id: runId,
    auto_reject_count: count,
  });
  expect(desk.store.runs.getStageRun(runId)).toMatchObject({
    status: "waiting_human",
    auto_reject_parked: 1,
    finished_at: null,
  });
  expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("awaiting_review");
}

function agentStage(name: string, position: number) {
  return {
    name,
    kind: "agent",
    position,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
  };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-late-recovery-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const row = { ...desk, root, passphrase: fixturePassphrase(desk.store) };
  opened.push(row);
  return row;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, injectFolioMcp: boolean): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/connections", { name: "host", url: "ws://127.0.0.1:6767/ws", injectFolioMcp });
  expect(res.status).toBe(201);
  const { connection } = await res.json() as { connection: { id: string } };
  expect((await humanJson(desk, auth, "POST", `/api/connections/${connection.id}/watch`, {})).status).toBe(200);
  return connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, maxConcurrency: number): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/projects", {
    name: `p-${Math.random().toString(36).slice(2, 7)}`,
    summary: "",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/repo"
  });
  expect(res.status).toBe(201);
  const projectId = ((await res.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: Array<Record<string, unknown>>,
  maxRejects: number,
  reuseStageAgent: boolean,
): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/templates", {
    name: `t-${Math.random().toString(36).slice(2, 7)}`,
    maxRejects,
    reuseStageAgent,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, templateId: string, title: string): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: { id: string } }).task.id;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/tokens", { name });
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

function humanJson(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, urlPath: string, body?: unknown) {
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      cookie: auth.cookie,
      "x-desk-csrf": auth.csrf,
      origin: "http://localhost",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function agentJson(desk: OpenedFolio, token: string, method: string, urlPath: string, body?: unknown) {
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  return await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
}

function toolStatus(reply: { result?: { isError?: boolean; content?: Array<{ text: string }> } }): number {
  const text = reply.result?.content?.[0]?.text ?? "";
  if (!reply.result?.isError) return 200;
  try {
    const parsed = JSON.parse(text) as { status?: number };
    if (typeof parsed.status === "number") return parsed.status;
  } catch { /* fall through */ }
  const match = /\b(400|401|403|404|409|500)\b/.exec(text);
  return match ? Number(match[1]) : 500;
}
