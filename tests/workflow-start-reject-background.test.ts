import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { Rejections, type RejectionsDeps } from "../server/domain/workflow/rejections.js";
import { Scheduling, type SchedulingDeps } from "../server/domain/workflow/scheduling.js";
import type { StageMaterial } from "../server/domain/workflow/rules.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function bootFlow(
  session: FakeSession,
  overrides: { dataDir?: string } = {},
): Promise<OpenedFolio & { root: string; dataDir: string; passphrase: string }> {
  const root = overrides.dataDir ? path.dirname(overrides.dataDir) : await mkdtemp(path.join(tmpdir(), "folio-sr-bg-"));
  const dataDir = overrides.dataDir ?? path.join(root, "desk");
  session.serverId = "srv_test";
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test", FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, dataDir, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, maxConcurrency = 0): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: `项目-${Math.random()}`,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app"
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

type StageInput = {
  name: string;
  kind?: "agent" | "human_only" | "delay";
  position: number;
  autoAdvance?: boolean;
  isolateWorkspace?: boolean;
  defaultRejectPosition?: number | null;
  delaySeconds?: number;
};

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: StageInput[],
  options: { reuseStageAgent?: boolean } = {},
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    reuseStageAgent: options.reuseStageAgent ?? false,
    stages: stages.map((stage) => ({
      kind: "agent",
      promptTemplate: `${stage.name}角色`,
      modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      autoAdvance: true,
      isolateWorkspace: false,
      ...stage,
    })),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function issueAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name = "管家"): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { name });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function makeTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "启动与打回后台解耦回归",
    acceptanceCriteria: "快速返回且状态准确",
    templateId,
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string; currentRunId: string | null; currentStageId: string | null; maxRejects: number; autoRejectCount: number };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{ id: string; status: string; paseoAgentId: string | null; paseoWorkspaceId: string | null; error: string | null }>;
    currentWorkspace: { workspaceId: string; stageRunId: string } | null;
  }>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

function agentRequest(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await agentRequest(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 100; step += 1) await Promise.resolve();
}

describe("background workflow start and reject", () => {
  it("returns web, agent REST, MCP start and autoStart create while remote agent creation is gated, then completes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }]);
    const admin = await issueAdminToken(desk, auth);

    const webTask = await makeTask(desk, auth, project, "网页启动", templateId);
    const restStartTask = await makeTask(desk, auth, project, "REST启动", templateId);
    const mcpStartTask = await makeTask(desk, auth, project, "MCP启动", templateId);

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;

    const webRes = await json(desk, auth, "POST", `/api/tasks/${webTask}/start`, {});
    expect(webRes.status).toBe(200);
    expect(((await webRes.json()) as { task: { workflowState: string } }).task.workflowState).toBe("running");

    const restRes = await agentRequest(desk, admin, "POST", `/api/agent/v1/tasks/${restStartTask}/start`, {});
    expect(restRes.status).toBe(200);
    expect(((await restRes.json()) as { task: { workflowState: string } }).task.workflowState).toBe("running");

    const mcpStartBody = await mcpCall(desk, admin, "start_workflow", { taskId: mcpStartTask }) as { task: { workflowState: string } };
    expect(mcpStartBody.task.workflowState).toBe("running");

    const restCreateRes = await agentRequest(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "REST自动启动",
      templateId,
      autoStart: true,
    });
    expect(restCreateRes.status).toBe(201);
    const restCreateBody = await restCreateRes.json() as { started: boolean; startError?: string; task: { id: string; workflowState: string } };
    expect(restCreateBody).toMatchObject({ started: true, task: { workflowState: "running" } });
    expect(restCreateBody.startError ?? "").toBe("");

    const mcpCreateBody = await mcpCall(desk, admin, "create_task", {
      projectId: project,
      title: "MCP自动启动",
      templateId,
      autoStart: true,
    }) as { started: boolean; startError?: string; task: { id: string; workflowState: string } };
    expect(mcpCreateBody).toMatchObject({ started: true, task: { workflowState: "running" } });
    expect(mcpCreateBody.startError ?? "").toBe("");

    const taskIds = [webTask, restStartTask, mcpStartTask, restCreateBody.task.id, mcpCreateBody.task.id];
    for (const id of taskIds) {
      const detail = await load(desk, auth, id);
      expect(detail.task.workflowState).toBe("running");
      expect(detail.runs.find((run) => run.id === detail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
      expect(detail.currentWorkspace).toBeNull();
    }
    expect(session.creates).toHaveLength(0);

    // Concurrent reject right after start returns must still hit 409 already_starting.
    const webDetail = await load(desk, auth, webTask);
    const refused = await json(desk, auth, "POST", `/api/tasks/${webTask}/stages/${webDetail.stages[0]!.id}/reject`, {
      reason: "并发打回",
      expectedRunId: webDetail.task.currentRunId,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "already_starting" } });

    gate.resolve();
    await desk.bridge.drain();
    for (const id of taskIds) {
      const after = await load(desk, auth, id);
      expect(after.runs.find((run) => run.id === after.task.currentRunId)?.status).toBe("running");
    }
    expect(session.creates).toHaveLength(5);
  });

  it("returns web, admin, and stage-token rejects while remote creation is gated, revokes tokens immediately, and enforces launching lock", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const pair = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1, defaultRejectPosition: 0 },
    ]);
    const admin = await issueAdminToken(desk, auth);

    const startAndCapture = async (title: string) => {
      const id = await makeTask(desk, auth, project, title, pair);
      expect((await json(desk, auth, "POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      return id;
    };

    const webTask = await startAndCapture("网页打回");
    const adminTask = await startAndCapture("管理端打回");
    const adminRestTask = await startAndCapture("管理端REST打回");
    const restRunTask = await startAndCapture("令牌REST打回");
    const mcpRunTask = await startAndCapture("令牌MCP打回");

    // Advance the two stage-token tasks to stage 1.
    const advanceToReview = async (taskId: string) => {
      const before = await load(desk, auth, taskId);
      const firstRunId = before.task.currentRunId!;
      await desk.engine.deliverStage(taskId, firstRunId, { kind: "agent", name: "开发 #1", stageRunId: firstRunId }, { summary: "完成" });
      await desk.bridge.drain();
      const create = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === taskId && item.options.env?.FOLIO_STAGE_RUN_ID !== firstRunId);
      expect(create?.options.env?.FOLIO_TOKEN).toBeTruthy();
      return { token: create!.options.env!.FOLIO_TOKEN!, stageId: before.stages[1]!.id };
    };
    const restRun = await advanceToReview(restRunTask);
    const mcpRun = await advanceToReview(mcpRunTask);

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const createsBefore = session.creates.length;

    const webBefore = await load(desk, auth, webTask);
    const webReject = await json(desk, auth, "POST", `/api/tasks/${webTask}/stages/${webBefore.stages[0]!.id}/reject`, {
      reason: "返工",
      expectedRunId: webBefore.task.currentRunId,
    });
    expect(webReject.status).toBe(200);

    const adminBefore = await load(desk, auth, adminTask);
    const adminReject = await json(desk, auth, "POST", `/api/tasks/${adminTask}/stages/${adminBefore.stages[0]!.id}/reject`, {
      reason: "先用网页准备",
      expectedRunId: adminBefore.task.currentRunId,
    });
    expect(adminReject.status).toBe(200);

    const adminRestBefore = await load(desk, auth, adminRestTask);
    const adminRestReject = await agentRequest(desk, admin, "POST", `/api/agent/v1/tasks/${adminRestTask}/stages/${adminRestBefore.stages[0]!.id}/reject`, {
      reason: "管理端返工",
      expectedRunId: adminRestBefore.task.currentRunId,
    });
    expect(adminRestReject.status).toBe(200);

    const restRunReject = await agentRequest(desk, restRun.token, "POST", `/api/agent/v1/tasks/${restRunTask}/reject`, {
      reason: "退回开发",
    });
    expect(restRunReject.status).toBe(200);
    // Old stage token is revoked synchronously before returning.
    const staleRest = await agentRequest(desk, restRun.token, "GET", `/api/agent/v1/tasks/${restRunTask}/context`);
    expect(staleRest.status).toBe(401);

    const mcpRunReject = await mcpCall(desk, mcpRun.token, "reject_stage", { reason: "MCP 退回开发" });
    expect(mcpRunReject).toBeTruthy();
    const staleMcp = await agentRequest(desk, mcpRun.token, "GET", `/api/agent/v1/tasks/${mcpRunTask}/context`);
    expect(staleMcp.status).toBe(401);

    expect(session.creates.length - createsBefore).toBe(0);

    for (const id of [webTask, adminTask, adminRestTask, restRunTask, mcpRunTask]) {
      const detail = await load(desk, auth, id);
      const current = detail.runs.find((run) => run.id === detail.task.currentRunId);
      expect(current).toMatchObject({ status: "starting", paseoAgentId: null });
      expect(detail.currentWorkspace).toBeNull();
      const refused = await json(desk, auth, "POST", `/api/tasks/${id}/stages/${detail.task.currentStageId}/reject`, {
        reason: "再次打回",
        expectedRunId: detail.task.currentRunId,
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "already_starting" } });
    }

    gate.resolve();
    await desk.bridge.drain();
    for (const id of [webTask, adminTask, adminRestTask, restRunTask, mcpRunTask]) {
      const after = await load(desk, auth, id);
      expect(after.runs.find((run) => run.id === after.task.currentRunId)?.status).toBe("running");
    }
  });

  it("keeps offline host suspension synchronous and enforces hard reject limit with background slot draining", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId, 1);
    const single = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }]);
    const pair = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1, defaultRejectPosition: 0 },
    ]);
    const admin = await issueAdminToken(desk, auth);

    // Offline host: /start, autoStart create, and /reject all synchronously mark paseo_unreachable and keep tokens live.
    const humanPair = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "人工验收", position: 1, kind: "human_only" },
    ]);
    const rejectPrepTask = await makeTask(desk, auth, project, "离线打回准备", humanPair);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectPrepTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const prepRun = (await load(desk, auth, rejectPrepTask)).task.currentRunId!;
    await desk.engine.deliverStage(rejectPrepTask, prepRun, { kind: "agent", name: "开发 #1", stageRunId: prepRun }, { summary: "ok" });
    await desk.bridge.drain();
    const onlineDetail = await load(desk, auth, rejectPrepTask);
    expect(onlineDetail.task.workflowState).toBe("waiting_human");

    await desk.bridge.unwatch(connectionId);

    const offlineReject = await json(desk, auth, "POST", `/api/tasks/${rejectPrepTask}/stages/${onlineDetail.stages[1]!.id}/reject`, {
      targetStageId: onlineDetail.stages[0]!.id,
      reason: "离线打回",
      expectedRunId: onlineDetail.task.currentRunId,
    });
    expect(offlineReject.status).toBe(200);
    const rejectedAfter = await load(desk, auth, rejectPrepTask);
    const offlineRun = desk.store.runs.getStageRun(rejectedAfter.task.currentRunId ?? "");
    expect(offlineRun?.status).toBe("starting");
    expect(offlineRun?.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.activeRunTokens(offlineRun?.id ?? "")).toHaveLength(1);

    // Re-test offline start and autoStart with unlimited concurrency.
    const openProject = await makeProject(desk, auth, connectionId, 0);
    const openOfflineTask = await makeTask(desk, auth, openProject, "无并发上限离线启动", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${openOfflineTask}/start`, {})).status).toBe(200);
    const openRun = desk.store.runs.getStageRun((await load(desk, auth, openOfflineTask)).task.currentRunId ?? "");
    expect(openRun?.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.activeRunTokens(openRun?.id ?? "")).toHaveLength(1);

    const offlineAuto = await agentRequest(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: openProject,
      title: "离线自动启动",
      templateId: single,
      autoStart: true,
    });
    expect(offlineAuto.status).toBe(201);
    const offlineAutoBody = await offlineAuto.json() as { started: boolean; task: { id: string; workflowState: string } };
    expect(offlineAutoBody.started).toBe(true);
    expect(offlineAutoBody.task.workflowState).toBe("blocked");

    // Reconnect and test hard reject limit releasing a waiting slot in background.
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    await desk.bridge.drain();

    const limitedProject = await makeProject(desk, auth, connectionId, 1);
    const parkedTask = await makeTask(desk, auth, limitedProject, "硬上限任务", pair);
    expect((await json(desk, auth, "POST", `/api/tasks/${parkedTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const parkedStage0Run = (await load(desk, auth, parkedTask)).task.currentRunId!;
    await desk.engine.deliverStage(parkedTask, parkedStage0Run, { kind: "agent", name: "开发 #1", stageRunId: parkedStage0Run }, { summary: "ok" });
    await desk.bridge.drain();

    const queuedTask = await makeTask(desk, auth, limitedProject, "等待槽位", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${queuedTask}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, queuedTask)).task.workflowState).toBe("waiting_slot");

    const parkedBefore = await load(desk, auth, parkedTask);
    const reviewCreate = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === parkedTask && item.options.env?.FOLIO_STAGE_RUN_ID !== parkedStage0Run);
    desk.store.tasks.updateTask(parkedTask, { max_rejects: 1, auto_reject_count: 2, updated_at: new Date().toISOString() });

    const limitRes = await agentRequest(desk, reviewCreate!.options.env!.FOLIO_TOKEN!, "POST", `/api/agent/v1/tasks/${parkedTask}/reject`, {
      reason: "超过硬上限",
    });
    expect(limitRes.status).toBe(409);
    expect(await limitRes.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect((await load(desk, auth, parkedTask)).task.workflowState).toBe("waiting_human");
    expect(desk.store.auth.activeRunTokens(parkedBefore.task.currentRunId!)).toHaveLength(0);

    await desk.bridge.drain();
    expect((await load(desk, auth, queuedTask)).task.workflowState).toBe("running");
  });

  it("flushes stage.entered waits and drains waiting slots even when background create fails", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId, 0);
    const single = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }]);
    const admin = await issueAdminToken(desk, auth);

    const source = await makeTask(desk, auth, project, "触发源", single);
    const sourceDetail = await load(desk, auth, source);
    const waiter = await makeTask(desk, auth, project, "等待stage.entered", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiter}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const waiterDetail = await load(desk, auth, waiter);
    await desk.engine.declareStageWait(waiter, { kind: "human", name: "测试" }, {
      conditions: [{ eventType: "stage.entered", targetTaskId: source, targetStageId: sourceDetail.stages[0]!.id }],
      expectedRunId: waiterDetail.task.currentRunId,
    });

    session.failCreate = new Error("远端拒绝");
    const started = await json(desk, auth, "POST", `/api/tasks/${source}/start`, {});
    expect(started.status).toBe(200);
    await desk.bridge.drain();
    expect((await load(desk, auth, source)).task.workflowState).toBe("failed");
    expect((await load(desk, auth, waiter)).task.workflowState).toBe("failed");

    session.failCreate = null;
    const autoCreated = await agentRequest(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project,
      title: "后台失败仍返201",
      templateId: single,
      autoStart: true,
    });
    expect(autoCreated.status).toBe(201);
  });

  it("keeps reject non-blocking when reuse_stage_agent holds inspectLive and recovers empty spawn_nonce after restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const single = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }]);
    const reuseTemplate = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }], { reuseStageAgent: true });

    const reuseTask = await makeTask(desk, auth, project, "续跑打回", reuseTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${reuseTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const reuseBefore = await load(desk, auth, reuseTask);

    const inspectGate = Promise.withResolvers<void>();
    const origInspect = session.refreshAgent.bind(session);
    session.refreshAgent = async (agentId) => {
      await inspectGate.promise;
      return origInspect(agentId);
    };
    const reuseReject = await json(desk, auth, "POST", `/api/tasks/${reuseTask}/stages/${reuseBefore.stages[0]!.id}/reject`, {
      reason: "同会话继续",
      expectedRunId: reuseBefore.task.currentRunId,
    });
    expect(reuseReject.status).toBe(200);
    const reuseStarting = await load(desk, auth, reuseTask);
    expect(reuseStarting.runs.find((run) => run.id === reuseStarting.task.currentRunId)?.status).toBe("starting");
    const locked = await json(desk, auth, "POST", `/api/tasks/${reuseTask}/stages/${reuseStarting.stages[0]!.id}/reject`, {
      reason: "并发打回",
      expectedRunId: reuseStarting.task.currentRunId,
    });
    expect(locked.status).toBe(409);
    expect(await locked.json()).toMatchObject({ error: { code: "already_starting" } });

    inspectGate.resolve();
    await desk.bridge.drain();
    session.refreshAgent = origInspect;
    const reuseAfter = await load(desk, auth, reuseTask);
    expect(reuseAfter.runs.find((run) => run.id === reuseAfter.task.currentRunId)?.status).toBe("running");

    // Simulate process crash right after start/reject committed starting run with empty spawn_nonce (reuse_stage_agent = 0).
    const recoverStart = await makeTask(desk, auth, project, "启动重启恢复", single);
    const recoverReject = await makeTask(desk, auth, project, "打回重启恢复", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${recoverStart}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${recoverReject}/start`, {})).status).toBe(200);
    await desk.bridge.drain();

    const startRun = desk.store.runs.getStageRun((await load(desk, auth, recoverStart)).task.currentRunId ?? "")!;
    const rejectDetail = await load(desk, auth, recoverReject);
    expect((await json(desk, auth, "POST", `/api/tasks/${recoverReject}/stages/${rejectDetail.stages[0]!.id}/reject`, {
      reason: "打回后崩溃",
      expectedRunId: rejectDetail.task.currentRunId,
    })).status).toBe(200);
    await desk.bridge.drain();
    const rejectRun = desk.store.runs.getStageRun((await load(desk, auth, recoverReject)).task.currentRunId ?? "")!;

    const dataDir = desk.dataDir;
    // Freeze the database in the post-commit / pre-spawn state right before reopening.
    const reopen = async () => {
      await desk.bridge.unwatch(connectionId);
      const stamp = new Date().toISOString();
      desk.store.runs.updateStageRun(startRun.id, { status: "starting", spawn_nonce: null, paseo_agent_id: null, paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: stamp });
      desk.store.auth.revokeRunTokens(startRun.id, stamp);
      desk.store.auth.insertRunToken({
        id: "rtk_start_recover_final",
        task_id: recoverStart,
        stage_run_id: startRun.id,
        token_hash: "hash_start_recover_final",
        actor_name: "开发 #1",
        created_at: stamp,
        revoked_at: null,
      });
      desk.store.runs.updateStageRun(rejectRun.id, { status: "starting", spawn_nonce: null, paseo_agent_id: null, paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: stamp });
      desk.store.auth.revokeRunTokens(rejectRun.id, stamp);
      desk.store.auth.insertRunToken({
        id: "rtk_reject_recover_final",
        task_id: recoverReject,
        stage_run_id: rejectRun.id,
        token_hash: "hash_reject_recover_final",
        actor_name: "开发 #2",
        created_at: stamp,
        revoked_at: null,
      });
    };
    await reopen();
    await desk.close();
    opened.pop();
    const nextSession = new FakeSession();
    nextSession.holdWaits = true;
    const restarted = await bootFlow(nextSession, { dataDir });
    const restartedAuth = await login(restarted.app, restarted.passphrase);
    expect((await json(restarted, restartedAuth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    await restarted.engine.reconcileAfterConnect();
    await restarted.bridge.drain();
    expect(restarted.store.runs.getStageRun(startRun.id)?.status).toBe("running");
    expect(restarted.store.runs.getStageRun(rejectRun.id)?.status).toBe("running");
    expect(nextSession.creates).toHaveLength(2);
  });

  it("closes immediately with gated background start/reject without logging post-close errors", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const single = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }]);

    const startTask = await makeTask(desk, auth, project, "停机启动", single);
    const rejectTask = await makeTask(desk, auth, project, "停机打回", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const rejectDetail = await load(desk, auth, rejectTask);

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    expect((await json(desk, auth, "POST", `/api/tasks/${startTask}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${rejectTask}/stages/${rejectDetail.stages[0]!.id}/reject`, {
      reason: "停机测试",
      expectedRunId: rejectDetail.task.currentRunId,
    })).status).toBe(200);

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

  it("closes cleanly while reuse refreshAgent and isolated workspace listAgents are in flight without DB-closed errors", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const reuseTemplate = await makeTemplate(desk, auth, [{ name: "开发", position: 0 }], { reuseStageAgent: true });
    const isolatedPair = await makeTemplate(desk, auth, [
      { name: "开发", position: 0, isolateWorkspace: true, autoAdvance: false },
      { name: "审查", position: 1, isolateWorkspace: false },
    ]);

    const reuseTask = await makeTask(desk, auth, project, "停机续跑查证", reuseTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${reuseTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const reuseDetail = await load(desk, auth, reuseTask);

    const isolatedTask = await makeTask(desk, auth, project, "停机隔离目录回查", isolatedPair);
    expect((await json(desk, auth, "POST", `/api/tasks/${isolatedTask}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const isolatedBefore = await load(desk, auth, isolatedTask);
    const ownerRunId = isolatedBefore.task.currentRunId!;
    const ownerStageId = isolatedBefore.stages[0]!.id;
    await desk.engine.deliverStage(isolatedTask, ownerRunId, { kind: "agent", name: "开发 #1", stageRunId: ownerRunId }, { summary: "首轮完成" });
    await desk.bridge.drain();
    // Simulate a fast delivery recorded before createAgent receipt persisted agent/workspace IDs.
    desk.store.runs.updateStageRun(ownerRunId, {
      paseo_agent_id: null,
      paseo_workspace_id: null,
      spawn_nonce: "nonce_backfill_close",
      updated_at: new Date().toISOString(),
    });
    desk.store.db.prepare("UPDATE task_stages SET carried_workspace_run_id = NULL WHERE id = ?").run(ownerStageId);

    const refreshEntered = Promise.withResolvers<void>();
    const refreshGate = Promise.withResolvers<void>();
    const origRefresh = session.refreshAgent.bind(session);
    session.refreshAgent = async (agentId) => {
      refreshEntered.resolve();
      await refreshGate.promise;
      return origRefresh(agentId);
    };

    const listEntered = Promise.withResolvers<void>();
    const listGate = Promise.withResolvers<void>();
    const origList = session.listAgents.bind(session);
    session.listAgents = async (options) => {
      listEntered.resolve();
      await listGate.promise;
      return origList(options);
    };

    expect((await json(desk, auth, "POST", `/api/tasks/${reuseTask}/stages/${reuseDetail.stages[0]!.id}/reject`, {
      reason: "停机续跑测试",
      expectedRunId: reuseDetail.task.currentRunId,
    })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${isolatedTask}/stages/${ownerStageId}/approve`, {
      summary: "进入审查",
      expectedRunId: ownerRunId,
    })).status).toBe(200);

    await Promise.all([refreshEntered.promise, listEntered.promise]);

    const errors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await desk.close();
      opened.pop();
      refreshGate.resolve();
      listGate.resolve();
      await flushMicrotasks();
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      refreshGate.resolve();
      listGate.resolve();
      session.refreshAgent = origRefresh;
      session.listAgents = origList;
    }
  });
});

describe("Scheduling and Rejections background failure isolation", () => {
  it("settleStageEntry continues flushing waits after launch error or 409 due-delay race", async () => {
    const makeHarness = (options: { launchError?: Error; dueDelayError?: HttpError | Error }) => {
      const calls: string[] = [];
      let tracked: Promise<void> = Promise.resolve();
      const deps = {
        store: { tasks: { getTask: () => ({ id: "t1", project_id: "p1" }) } },
        host: {
          stopped: () => false,
          track: (work: Promise<void>) => {
            tracked = work.then(
              () => undefined,
              (error: unknown) => {
                calls.push(`rejected:${error instanceof Error ? error.message : "error"}`);
              },
            );
          },
          stamp: () => "2026-12-19T00:00:00.000Z",
          now: () => new Date("2026-12-19T00:00:00.000Z"),
          spawnAgent: async () => {
            calls.push("launch");
            if (options.launchError) throw options.launchError;
          },
          deliverDueDelay: async () => {
            calls.push("due");
            if (options.dueDelayError) throw options.dueDelayError;
          },
          settleLaunchingExternalEvents: () => undefined,
          advanceTurnGeneration: () => undefined,
          forgetRun: () => undefined,
          flushReadyWaits: async () => {
            calls.push("ready");
          },
        },
      } as unknown as SchedulingDeps;
      return { calls, scheduling: new Scheduling(deps), settled: () => tracked };
    };

    const launchErr = makeHarness({ launchError: new Error("boom") });
    await launchErr.scheduling.settleStageEntry("t1", { kind: "agent", run: { id: "r1" } as never, token: "tok" }, true, { flushWaits: true });
    await launchErr.settled();
    expect(launchErr.calls).toEqual(["launch", "ready"]);

    const due409 = makeHarness({ dueDelayError: new HttpError(409, "not_active", "not_active") });
    await due409.scheduling.settleStageEntry("t1", { kind: "delay", token: "", run: { id: "d1", wake_at: "2026-12-18T00:00:00.000Z" } as never }, true, { flushWaits: true });
    await due409.settled();
    expect(due409.calls).toEqual(["due", "ready"]);

    const due500 = makeHarness({ dueDelayError: new HttpError(500, "internal", "boom") });
    await due500.scheduling.settleStageEntry("t1", { kind: "delay", token: "", run: { id: "d1", wake_at: "2026-12-18T00:00:00.000Z" } as never }, true, { flushWaits: true });
    await due500.settled();
    expect(due500.calls).toEqual(["due", "rejected:boom"]);
  });

  it("Rejections continues flushing waits and draining slots after launch error or 409 due-delay race", async () => {
    const makeHarness = (options: { prepared: StageMaterial; launchError?: Error; dueDelayError?: HttpError | Error }) => {
      const calls: string[] = [];
      let tracked: Promise<void> = Promise.resolve();
      const task = { id: "t1", project_id: "p1", current_stage_id: "s1", current_run_id: "r1", closed_at: null, workflow_state: "running", auto_reject_count: 0, max_rejects: 3 };
      const stage = { id: "s1", task_id: "t1", position: 0, kind: "agent", name: "开发", allow_agent_dispatch: 0, model_candidates_json: "[]" };
      const run = { id: "r1", task_id: "t1", task_stage_id: "s1", status: "running", paseo_agent_id: null };
      const deps = {
        store: {
          tasks: {
            getTask: () => task,
            updateTask: () => undefined,
            resetAcceptanceChecks: () => undefined,
          },
          workflow: {
            getActiveTaskStage: () => stage,
            getTaskStage: () => stage,
            listTaskStages: () => [stage],
            listTaskStagesByStatus: () => [],
            cancelActiveStageWaits: () => undefined,
            appendTaskEvent: () => undefined,
            resetTaskStagesFrom: () => undefined,
          },
          runs: {
            getStageRun: () => run,
            listOpenStageRuns: () => [run],
            listStageRuns: () => [run],
            updateStageRun: () => undefined,
            clearPendingStagePrompt: () => undefined,
          },
          auth: { revokeRunTokens: () => undefined },
          collaboration: { insertComment: () => undefined },
          reviewBriefs: { supersedeLiveBriefsForStages: () => 0 },
          transaction: <T>(fn: () => T) => fn(),
        },
        host: {
          stopped: () => false,
          track: (work: Promise<void>) => {
            tracked = work.then(
              () => undefined,
              (error: unknown) => {
                calls.push(`rejected:${error instanceof Error ? error.message : "error"}`);
              },
            );
          },
          stamp: () => "2026-12-19T00:00:00.000Z",
          isLaunching: () => false,
          candidates: () => [],
          humanBlockHeld: () => false,
          activity: () => undefined,
          captureCachedUsage: () => undefined,
          prepareLateUsage: () => undefined,
          advanceTurnGeneration: () => undefined,
          forgetRun: () => undefined,
          prepareStageInTx: () => options.prepared,
          spawnAgent: async () => {
            calls.push("launch");
            if (options.launchError) throw options.launchError;
          },
          deliverDueDelay: async () => {
            calls.push("due");
            if (options.dueDelayError) throw options.dueDelayError;
          },
          flushReadyWaits: async () => {
            calls.push("ready");
          },
          drainWaitingSlots: async () => {
            calls.push("slots");
          },
        },
      } as unknown as RejectionsDeps;
      return { calls, rejections: new Rejections(deps), settled: () => tracked };
    };

    const launchErr = makeHarness({
      prepared: { kind: "agent", run: { id: "r2" } as never, token: "tok" },
      launchError: new Error("boom"),
    });
    await launchErr.rejections.rejectStage("t1", "s1", { kind: "human", name: "测试" }, { reason: "重来", expectedRunId: "r1" });
    await launchErr.settled();
    expect(launchErr.calls).toEqual(["launch", "ready", "slots"]);

    const due409 = makeHarness({
      prepared: { kind: "delay", token: "", run: { id: "d1", task_id: "t1", wake_at: "2026-12-18T00:00:00.000Z" } as never },
      dueDelayError: new HttpError(409, "workflow_blocked", "workflow_blocked"),
    });
    await due409.rejections.rejectStage("t1", "s1", { kind: "human", name: "测试" }, { reason: "重来", expectedRunId: "r1" });
    await due409.settled();
    expect(due409.calls).toEqual(["due", "ready", "slots"]);
  });
});
