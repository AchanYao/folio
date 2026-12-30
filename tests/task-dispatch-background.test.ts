import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { createPaseoTestEngine } from "./execution-engine-fixture.js";
import { TaskDispatchFlow, type TaskDispatchDeps } from "../server/domain/workflow/task-dispatch.js";
import { buildInbox } from "../server/domain/inbox.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const MODEL = { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null };
const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Desk = OpenedFolio & { root: string; dataDir: string; passphrase: string; session: FakeSession; auth: { cookie: string; csrf: string } };

async function bootFlow(session: FakeSession, overrides: { dataDir?: string } = {}): Promise<Desk> {
  const root = overrides.dataDir ? path.dirname(overrides.dataDir) : await mkdtemp(path.join(tmpdir(), "folio-td-bg-"));
  const dataDir = overrides.dataDir ?? path.join(root, "desk");
  session.serverId = "srv_test";
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test", FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const auth = await login(desk.app, passphrase);
  const openedDesk: Desk = { ...desk, root, dataDir, passphrase, session, auth };
  opened.push(openedDesk);
  return openedDesk;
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

async function callMcpRaw(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await agentRequest(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result!;
}

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const result = await callMcpRaw(desk, token, name, args);
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function connect(desk: Desk, name = "本机"): Promise<string> {
  const created = await json(desk, desk.auth, "POST", "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, desk.auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function enableDispatch(desk: Desk, connectionId: string): Promise<void> {
  const current = await desk.app.request("http://localhost/api/settings/dispatch", authed(desk.auth));
  const version = ((await current.json()) as { version: number }).version;
  const saved = await json(desk, desk.auth, "PATCH", "/api/settings/dispatch", {
    version,
    enabled: true,
    connectionId,
    cwd: "/work/dispatch",
    modelCandidates: [MODEL],
  });
  expect(saved.status).toBe(200);
}

async function makeProject(
  desk: Desk,
  connectionId: string,
  options: { name?: string; maxConcurrency?: number; defaultTemplateId?: string | null } = {},
): Promise<string> {
  const response = await json(desk, desk.auth, "POST", "/api/projects", {
    name: options.name ?? `项目-${Math.random()}`,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    ...(options.defaultTemplateId === undefined ? {} : { defaultTemplateId: options.defaultTemplateId }),
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if ((options.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options.maxConcurrency!);
  return projectId;
}

async function makeTemplate(
  desk: Desk,
  stages: Array<{ name: string; kind?: "agent" | "human_only" | "delay"; position: number; autoAdvance?: boolean; isolateWorkspace?: boolean; delaySeconds?: number; allowAgentDispatch?: boolean }>,
  options: { archiveAgent?: boolean } = {},
): Promise<string> {
  const response = await json(desk, desk.auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    archiveAgentOnStageDeliver: options.archiveAgent ?? false,
    stages: stages.map((stage) => ({
      kind: "agent",
      promptTemplate: `${stage.name}角色`,
      modelCandidates: [MODEL],
      autoAdvance: true,
      isolateWorkspace: false,
      ...stage,
    })),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function issueAdminToken(desk: Desk): Promise<string> {
  const response = await json(desk, desk.auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function openDispatchTask(desk: Desk, admin: string, title: string): Promise<{ taskId: string; runId: string; token: string }> {
  const created = await agentRequest(desk, admin, "POST", "/api/agent/v1/tasks", { title, autoStart: true });
  expect(created.status).toBe(201);
  await desk.bridge.drain();
  const body = await created.json() as { task: { id: string; currentRunId: string } };
  const token = desk.session.creates.find((item) => item.options.labels?.["folio.task_id"] === body.task.id)?.options.env?.FOLIO_TOKEN ?? "";
  expect(token).toMatch(/^folio_run_/);
  return { taskId: body.task.id, runId: body.task.currentRunId, token };
}

async function load(desk: Desk, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(desk.auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string; currentRunId: string | null; currentStageId: string | null };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{ id: string; status: string; paseoAgentId: string | null; paseoWorkspaceId: string | null; error: string | null; paseoUnreachableAt?: string | null }>;
  }>;
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 100; step += 1) await Promise.resolve();
}

describe("background dispatch_task settlement", () => {
  it("returns MCP route_project_template and REST run_direct immediately while createGate is held, locks out concurrent reject, then finishes running", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);
    const templateId = await makeTemplate(desk, [{ name: "实现", position: 0 }]);
    const projectId = await makeProject(desk, connectionId, { defaultTemplateId: templateId });
    const admin = await issueAdminToken(desk);

    // 1. route_project_template via MCP
    const routedInput = await openDispatchTask(desk, admin, "路由后台化");
    const routeGate = Promise.withResolvers<void>();
    session.createGate = routeGate.promise;
    const routeCountBefore = session.creates.length;

    const routeResult = await callMcp(desk, routedInput.token, "dispatch_task", {
      action: "route_project_template",
      projectId,
      reason: "async route",
    });
    expect(routeResult).toMatchObject({ action: "route_project_template", projectId, templateId, task: { workflowState: "running" } });
    const routeDetail = await load(desk, routedInput.taskId);
    expect(routeDetail.task.workflowState).toBe("running");
    expect(routeDetail.runs.find((run) => run.id === routeDetail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(session.creates).toHaveLength(routeCountBefore);

    // Concurrent send-back while launch is in-flight is rejected with 409 already_starting
    const rejectInFlight = await json(desk, desk.auth, "POST", `/api/tasks/${routedInput.taskId}/stages/${routeDetail.task.currentStageId}/reject`, {
      reason: "启动中打回",
      expectedRunId: routeDetail.task.currentRunId,
    });
    expect(rejectInFlight.status).toBe(409);
    expect(await rejectInFlight.json()).toMatchObject({ error: { code: "already_starting" } });

    routeGate.resolve();
    await desk.bridge.drain();
    const routeAfter = await load(desk, routedInput.taskId);
    expect(routeAfter.runs.find((run) => run.id === routeAfter.task.currentRunId)?.status).toBe("running");
    expect(routeAfter.runs.find((run) => run.id === routeAfter.task.currentRunId)?.paseoAgentId).toBeTruthy();

    // 2. run_direct via REST
    const directInput = await openDispatchTask(desk, admin, "直跑后台化");
    const directGate = Promise.withResolvers<void>();
    session.createGate = directGate.promise;
    const directCountBefore = session.creates.length;

    const directResp = await agentRequest(desk, directInput.token, "POST", `/api/agent/v1/tasks/${directInput.taskId}/dispatch`, {
      action: "run_direct",
      reason: "async direct",
      stages: [{ name: "执行", kind: "agent", connectionId, cwd: "/work/app", modelCandidates: [MODEL] }],
    });
    expect(directResp.status).toBe(200);
    const directBody = await directResp.json() as { action: string; task: { workflowState: string } };
    expect(directBody).toMatchObject({ action: "run_direct", task: { workflowState: "running" } });
    const directDetail = await load(desk, directInput.taskId);
    expect(directDetail.runs.find((run) => run.id === directDetail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(session.creates).toHaveLength(directCountBefore);

    const directReject = await json(desk, desk.auth, "POST", `/api/tasks/${directInput.taskId}/stages/${directDetail.task.currentStageId}/reject`, {
      reason: "直跑启动中打回",
      expectedRunId: directDetail.task.currentRunId,
    });
    expect(directReject.status).toBe(409);
    expect(await directReject.json()).toMatchObject({ error: { code: "already_starting" } });

    directGate.resolve();
    await desk.bridge.drain();
    const directAfter = await load(desk, directInput.taskId);
    expect(directAfter.runs.find((run) => run.id === directAfter.task.currentRunId)?.status).toBe("running");
    expect(directAfter.runs.find((run) => run.id === directAfter.task.currentRunId)?.paseoAgentId).toBeTruthy();
  });

  it("synchronously marks offline hosts blocked with preserved live token across route, run_direct, and split", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const liveConn = await connect(desk, "在线宿主机");
    await enableDispatch(desk, liveConn);

    // Create a second connection that is NOT connected/watched (offline)
    const offlineCreated = await json(desk, desk.auth, "POST", "/api/connections", { name: "离线宿主机", url: "ws://127.0.0.1:9999/ws" });
    expect(offlineCreated.status).toBe(201);
    const offlineConn = ((await offlineCreated.json()) as { connection: { id: string } }).connection.id;

    const offlineTpl = await makeTemplate(desk, [{ name: "离线实现", position: 0 }]);
    const offlineProject = await makeProject(desk, offlineConn, { defaultTemplateId: offlineTpl });
    const admin = await issueAdminToken(desk);

    // route_project_template to offline host
    const routeInput = await openDispatchTask(desk, admin, "离线路由");
    const routeResult = await callMcp(desk, routeInput.token, "dispatch_task", {
      action: "route_project_template",
      projectId: offlineProject,
      reason: "host offline",
    });
    expect(routeResult).toMatchObject({ action: "route_project_template", task: { workflowState: "blocked" } });
    const routeRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(routeInput.taskId)!.current_run_id!)!;
    expect(routeRun.status).toBe("starting");
    expect(routeRun.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.listRunTokens(routeRun.id).some((token) => token.revoked_at === null)).toBe(true);

    // run_direct to offline host
    const directInput = await openDispatchTask(desk, admin, "离线直跑");
    const directResult = await callMcp(desk, directInput.token, "dispatch_task", {
      action: "run_direct",
      reason: "host offline direct",
      stages: [{ name: "执行", kind: "agent", connectionId: offlineConn, cwd: "/work/app", modelCandidates: [MODEL] }],
    });
    expect(directResult).toMatchObject({ action: "run_direct", task: { workflowState: "blocked" } });
    const directRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(directInput.taskId)!.current_run_id!)!;
    expect(directRun.status).toBe("starting");
    expect(directRun.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.listRunTokens(directRun.id).some((token) => token.revoked_at === null)).toBe(true);

    // split with child on offline host
    const splitInput = await openDispatchTask(desk, admin, "离线拆单");
    const splitResult = await callMcp(desk, splitInput.token, "dispatch_task", {
      action: "split",
      reason: "offline split child",
      tasks: [
        { title: "离线子项", projectId: offlineProject, templateId: offlineTpl },
        { title: "不启动子项", projectId: offlineProject, templateId: offlineTpl, autoStart: false },
      ],
    });
    const children = splitResult.tasks as Array<{ id: string; started: boolean }>;
    expect(children).toEqual([
      expect.objectContaining({ started: true }),
      expect.objectContaining({ started: false }),
    ]);
    const offlineChild = desk.store.tasks.getTask(children[0]!.id)!;
    expect(offlineChild.workflow_state).toBe("blocked");
    const offlineChildRun = desk.store.runs.getStageRun(offlineChild.current_run_id!)!;
    expect(offlineChildRun.paseo_unreachable_at).toBeTruthy();
    expect(desk.store.auth.listRunTokens(offlineChildRun.id).some((token) => token.revoked_at === null)).toBe(true);
  });

  it("returns split immediately while createGate is held, covering mixed autoStart, full slot, and per-child startError isolation", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);
    const templateId = await makeTemplate(desk, [{ name: "执行", position: 0 }]);
    const normalProject = await makeProject(desk, connectionId, { defaultTemplateId: templateId });
    const fullProject = await makeProject(desk, connectionId, { defaultTemplateId: templateId, maxConcurrency: 1 });
    const admin = await issueAdminToken(desk);

    // Fill the single slot project
    const holder = await agentRequest(desk, admin, "POST", "/api/agent/v1/tasks", {
      title: "占槽任务",
      projectId: fullProject,
      templateId,
      autoStart: true,
    });
    expect(holder.status).toBe(201);
    await desk.bridge.drain();

    const splitInput = await openDispatchTask(desk, admin, "多态拆分");
    const fakeSecret = ["sk", "split", "test", "secret", "value"].join("-");
    const origStart = desk.engine.startWorkflow.bind(desk.engine);
    let failCount = 0;
    desk.engine.startWorkflow = async (id, actor, options) => {
      const task = desk.store.tasks.getTask(id);
      if (task?.title === "前置失败子项") {
        failCount += 1;
        const err = new HttpError(409, "conflict", `内部错误 ${fakeSecret}`, undefined, `child start failed ${fakeSecret}`);
        err.englishMessage = `child start failed ${fakeSecret}`;
        throw err;
      }
      return origStart(id, actor, options);
    };
    const origKnownSecrets = desk.bridge.knownSecrets.bind(desk.bridge);
    desk.bridge.knownSecrets = () => [...origKnownSecrets(), fakeSecret];

    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const countBefore = session.creates.length;

    const splitResult = await callMcp(desk, splitInput.token, "dispatch_task", {
      action: "split",
      reason: "mixed split",
      tasks: [
        { title: "正常子项一", projectId: normalProject, templateId },
        { title: "暂不启动子项", projectId: normalProject, templateId, autoStart: false },
        { title: "满槽排队子项", projectId: fullProject, templateId },
        { title: "前置失败子项", projectId: normalProject, templateId },
        { title: "正常子项二", projectId: normalProject, templateId },
      ],
    });
    desk.engine.startWorkflow = origStart;

    expect(failCount).toBe(1);
    expect(session.creates).toHaveLength(countBefore);
    const items = splitResult.tasks as Array<{ id: string; projectId: string; started: boolean; startError?: string }>;
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({ started: true, projectId: normalProject });
    expect(items[1]).toMatchObject({ started: false, projectId: normalProject });
    expect(items[2]).toMatchObject({ started: true, projectId: fullProject });
    expect(items[3]?.started).toBe(false);
    expect(items[3]?.startError).toContain("child start failed");
    expect(items[3]?.startError).not.toContain(fakeSecret);
    expect(items[4]).toMatchObject({ started: true, projectId: normalProject });

    expect(desk.store.tasks.getTask(items[0]!.id)?.workflow_state).toBe("running");
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(items[0]!.id)!.current_run_id!)?.status).toBe("starting");
    expect(desk.store.tasks.getTask(items[2]!.id)?.workflow_state).toBe("waiting_slot");
    expect(desk.store.tasks.getTask(items[4]!.id)?.workflow_state).toBe("running");

    gate.resolve();
    await desk.bridge.drain();
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(items[0]!.id)!.current_run_id!)?.status).toBe("running");
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(items[4]!.id)!.current_run_id!)?.status).toBe("running");
  });

  it("does not block complete or split(closeParent: true) when blocked dependents or waiting_slot tasks wake under createGate", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);
    const templateId = await makeTemplate(desk, [{ name: "下游", position: 0 }]);
    const projectId = await makeProject(desk, connectionId, { defaultTemplateId: templateId });
    const admin = await issueAdminToken(desk);

    // complete with blocked dependent
    const completeInput = await openDispatchTask(desk, admin, "结单唤醒下游");
    const depOneRes = await json(desk, desk.auth, "POST", "/api/tasks", { projectId, title: "依赖结单", templateId });
    const depOne = ((await depOneRes.json()) as { task: { id: string } }).task.id;
    bindTaskSnapshot(desk.store, depOne, templateId);
    expect((await json(desk, desk.auth, "POST", `/api/tasks/${completeInput.taskId}/links`, { targetTaskId: depOne, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, desk.auth, "POST", `/api/tasks/${depOne}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(depOne)?.workflow_state).toBe("waiting_dependencies");

    const gateOne = Promise.withResolvers<void>();
    session.createGate = gateOne.promise;
    const completeCountBefore = session.creates.length;
    const completeRes = await callMcp(desk, completeInput.token, "dispatch_task", {
      action: "complete",
      summary: "已完成",
      reason: "simple answer",
    });
    expect(completeRes).toMatchObject({ action: "complete", task: { status: "done", workflowState: "completed" } });
    expect(session.creates).toHaveLength(completeCountBefore);

    gateOne.resolve();
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(depOne)?.workflow_state).toBe("running");

    // split(closeParent: true) with unlockStageId dependent and waiting_slot task
    const splitInput = await openDispatchTask(desk, admin, "拆单关闭唤醒下游");
    const splitDispatchStageId = desk.store.workflow.listTaskStages(splitInput.taskId)[0]!.id;
    const depTwoRes = await json(desk, desk.auth, "POST", "/api/tasks", { projectId, title: "依赖拆单阶段交付", templateId });
    const depTwo = ((await depTwoRes.json()) as { task: { id: string } }).task.id;
    bindTaskSnapshot(desk.store, depTwo, templateId);
    expect((await json(desk, desk.auth, "POST", `/api/tasks/${splitInput.taskId}/links`, {
      targetTaskId: depTwo,
      relation: "blocks",
      unlockStageId: splitDispatchStageId,
    })).status).toBe(201);
    expect((await json(desk, desk.auth, "POST", `/api/tasks/${depTwo}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(depTwo)?.workflow_state).toBe("waiting_dependencies");

    const gateTwo = Promise.withResolvers<void>();
    session.createGate = gateTwo.promise;
    const splitCountBefore = session.creates.length;
    const splitRes = await callMcp(desk, splitInput.token, "dispatch_task", {
      action: "split",
      closeParent: true,
      reason: "split and wake dependent",
      tasks: [
        { title: "子一", projectId, templateId, autoStart: false },
        { title: "子二", projectId, templateId, autoStart: false },
      ],
    });
    expect(splitRes).toMatchObject({ action: "split", closed: true, task: { status: "closed", workflowState: "closed" } });
    expect(session.creates).toHaveLength(splitCountBefore);

    gateTwo.resolve();
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(depTwo)?.workflow_state).toBe("running");
  });

  it("persists deterministic background createAgent failures as failed/blocked and surfaces them in inbox", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);
    const templateId = await makeTemplate(desk, [{ name: "实现", position: 0 }]);
    const projectId = await makeProject(desk, connectionId, { defaultTemplateId: templateId });
    const admin = await issueAdminToken(desk);

    const routedInput = await openDispatchTask(desk, admin, "后台创建失败");
    const originalCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      if (options.labels?.["folio.task_id"] === routedInput.taskId) {
        throw new Error("deterministic dispatch create failure");
      }
      return originalCreate(options);
    };

    const result = await callMcp(desk, routedInput.token, "dispatch_task", {
      action: "route_project_template",
      projectId,
      reason: "trigger bg failure",
    });
    expect(result).toMatchObject({ action: "route_project_template" });

    await desk.bridge.drain();
    const detail = await load(desk, routedInput.taskId);
    expect(detail.task.workflowState).toBe("failed");
    expect(detail.task.status).toBe("blocked");
    expect(detail.runs.find((run) => run.id === detail.task.currentRunId)).toMatchObject({
      status: "error",
      error: "deterministic dispatch create failure",
    });
    const inbox = buildInbox(desk.store, "en", { includeTranslations: false });
    expect(inbox.some((item) => item.taskId === routedInput.taskId)).toBe(true);
  });

  it("protects archive ordering behind responseFinished and nextLaunch for complete, route, run_direct, and split(closeParent: false)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);

    const dispatchTpl = await makeTemplate(desk, [{ name: "分发", position: 0, allowAgentDispatch: true }], { archiveAgent: true });
    const nextTpl = await makeTemplate(desk, [{ name: "实现", position: 0 }], { archiveAgent: true });
    const projectId = await makeProject(desk, connectionId, { defaultTemplateId: nextTpl });

    const startDispatched = async (title: string) => {
      const created = await json(desk, desk.auth, "POST", "/api/tasks", { projectId, title, templateId: dispatchTpl });
      const taskId = ((await created.json()) as { task: { id: string } }).task.id;
      bindTaskSnapshot(desk.store, taskId, dispatchTpl);
      expect((await json(desk, desk.auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      const agentId = session.creates.find((item) => item.options.labels?.["folio.task_id"] === taskId)!.agentId;
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      return { taskId, runId, agentId };
    };

    // 1. route_project_template waits for BOTH responseFinished and nextLaunch
    const route = await startDispatched("路由归档保护");
    const routeOrder: string[] = [];
    const originalCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      routeOrder.push("create");
      return originalCreate(options);
    };
    session.archiveAgentHook = (agentId) => {
      routeOrder.push(`archive:${agentId}`);
    };
    const routeResp = Promise.withResolvers<boolean>();
    const routeGate = Promise.withResolvers<void>();
    session.createGate = routeGate.promise;
    await desk.engine.dispatchTask(route.taskId, { kind: "agent", name: "分发", allowWorkflowAdmin: true }, {
      action: "route_project_template",
      projectId,
      templateId: nextTpl,
      reason: "archive after response and launch",
      expectedRunId: route.runId,
    }, routeResp.promise);
    await flushMicrotasks();
    expect(session.archivedAgents).not.toContain(route.agentId);
    routeResp.resolve(true);
    await flushMicrotasks();
    // Still waiting on gated nextLaunch
    expect(session.archivedAgents).not.toContain(route.agentId);
    routeGate.resolve();
    await desk.bridge.drain();
    expect(routeOrder).toEqual(["create", `archive:${route.agentId}`]);

    // 2. run_direct waits for BOTH responseFinished and nextLaunch
    const direct = await startDispatched("直跑归档保护");
    const directOrder: string[] = [];
    session.createAgent = async (options) => {
      directOrder.push("create");
      return originalCreate(options);
    };
    session.archiveAgentHook = (agentId) => {
      directOrder.push(`archive:${agentId}`);
    };
    const directResp = Promise.withResolvers<boolean>();
    const directGate = Promise.withResolvers<void>();
    session.createGate = directGate.promise;
    await desk.engine.dispatchTask(direct.taskId, { kind: "agent", name: "分发", allowWorkflowAdmin: true }, {
      action: "run_direct",
      reason: "archive after direct response and launch",
      expectedRunId: direct.runId,
      stages: [{ name: "执行", kind: "agent", connectionId, cwd: "/work/app", modelCandidates: [MODEL] }],
    }, directResp.promise);
    await flushMicrotasks();
    expect(session.archivedAgents).not.toContain(direct.agentId);
    directResp.resolve(true);
    await flushMicrotasks();
    expect(session.archivedAgents).not.toContain(direct.agentId);
    directGate.resolve();
    await desk.bridge.drain();
    expect(directOrder).toEqual(["create", `archive:${direct.agentId}`]);

    // 3. complete waits for responseFinished
    session.createAgent = originalCreate;
    session.createGate = null;
    session.archiveAgentHook = undefined;
    const comp = await startDispatched("结单归档保护");
    const compResp = Promise.withResolvers<boolean>();
    await desk.engine.dispatchTask(comp.taskId, { kind: "agent", name: "分发", allowWorkflowAdmin: true }, {
      action: "complete",
      summary: "完成",
      reason: "archive after response",
      expectedRunId: comp.runId,
    }, compResp.promise);
    await flushMicrotasks();
    expect(session.archivedAgents).not.toContain(comp.agentId);
    compResp.resolve(true);
    await desk.bridge.drain();
    expect(session.archivedAgents).toContain(comp.agentId);

    // 4. split(closeParent: false) waits for responseFinished
    const split = await startDispatched("拆单保留父单归档保护");
    const splitResp = Promise.withResolvers<boolean>();
    await desk.engine.dispatchTask(split.taskId, { kind: "agent", name: "分发", allowWorkflowAdmin: true }, {
      action: "split",
      closeParent: false,
      reason: "archive after split response",
      expectedRunId: split.runId,
      tasks: [
        { title: "子单甲", projectId, templateId: nextTpl, autoStart: false },
        { title: "子单乙", projectId, templateId: nextTpl, autoStart: false },
      ],
    }, splitResp.promise);
    await flushMicrotasks();
    expect(session.archivedAgents).not.toContain(split.agentId);
    splitResp.resolve(true);
    await desk.bridge.drain();
    expect(session.archivedAgents).toContain(split.agentId);
  });

  it("closes immediately during gated dispatch create without DB-closed errors or unhandled rejections, and recovers empty spawn_nonce on restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const connectionId = await connect(desk);
    await enableDispatch(desk, connectionId);
    const templateId = await makeTemplate(desk, [{ name: "实现", position: 0 }]);
    const projectId = await makeProject(desk, connectionId, { defaultTemplateId: templateId });
    const admin = await issueAdminToken(desk);

    const routedInput = await openDispatchTask(desk, admin, "关库不等待远端");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      if (options.labels?.["folio.task_id"] === routedInput.taskId) {
        entered.resolve();
        await release.promise;
      }
      return originalCreate(options);
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map((item) => String(item)).join(" "));
    try {
      await callMcp(desk, routedInput.token, "dispatch_task", {
        action: "route_project_template",
        projectId,
        reason: "close while creating",
      });
      await entered.promise;
      await desk.close();
      release.resolve();
      await desk.bridge.drain();
      await flushMicrotasks();
      expect(errors.join("\n")).not.toMatch(/database connection is not open/i);
      expect(unhandled).toEqual([]);
    } finally {
      console.error = originalError;
      process.off("unhandledRejection", onUnhandled);
      release.resolve();
    }

    // Recovery of a starting run persisted with empty spawn_nonce
    const session2 = new FakeSession();
    session2.holdWaits = true;
    const desk2 = await bootFlow(session2);
    const conn2 = await connect(desk2);
    await enableDispatch(desk2, conn2);
    const tpl2 = await makeTemplate(desk2, [{ name: "实现", position: 0 }]);
    const proj2 = await makeProject(desk2, conn2, { defaultTemplateId: tpl2 });
    const admin2 = await issueAdminToken(desk2);
    const recoveryInput = await openDispatchTask(desk2, admin2, "空 nonce 恢复");

    const dispatchPromise = desk2.engine.dispatchTask(recoveryInput.taskId, { kind: "agent", name: "管家", allowWorkflowAdmin: true }, {
      action: "route_project_template",
      projectId: proj2,
      reason: "crash before nonce",
      expectedRunId: recoveryInput.runId,
    });
    const closing = desk2.engine.close();
    await closing;
    await dispatchPromise;
    const pendingRun = desk2.store.runs.getStageRun(desk2.store.tasks.getTask(recoveryInput.taskId)!.current_run_id!)!;
    expect(pendingRun).toMatchObject({ status: "starting", paseo_agent_id: null, spawn_nonce: null });

    const session3 = new FakeSession();
    session3.holdWaits = true;
    const bridge3 = new PaseoBridge(desk2.store, desk2.secrets, () => session3);
    await bridge3.watch(conn2);
    const engine3 = createPaseoTestEngine(desk2.store, bridge3, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine3.start();
      expect(session3.creates).toHaveLength(1);
      expect(session3.creates[0]?.options.labels?.["folio.run_id"]).toBe(pendingRun.id);
      expect(desk2.store.runs.getStageRun(pendingRun.id)).toMatchObject({ status: "running" });
      expect(desk2.store.runs.getStageRun(pendingRun.id)?.spawn_nonce).toBeTruthy();
    } finally {
      await engine3.close();
      await bridge3.shutdown();
    }
  });
});

describe("TaskDispatchFlow background fault isolation", () => {
  function harness(options: { launchError?: Error; dueDelayError?: HttpError | Error; stopped?: boolean } = {}) {
    const calls: string[] = [];
    let tracked: Promise<void> = Promise.resolve();
    const flow = new TaskDispatchFlow({
      store: {
        runs: { getStageRun: () => ({ id: "run_delay", task_id: "task_1", status: "waiting_timer" }) },
        tasks: { getTask: () => ({ id: "task_1", project_id: "proj_1" }) },
      },
      host: {
        stopped: () => options.stopped ?? false,
        track: (work: Promise<void>) => {
          tracked = work.then(
            () => undefined,
            (error: unknown) => {
              calls.push(`rejected:${error instanceof Error ? error.message : "error"}`);
            },
          );
        },
        stamp: () => "2026-12-24T00:00:00.000Z",
        knownSecrets: () => [],
        captureCachedUsage: () => undefined,
        prepareLateUsage: () => undefined,
        advanceTurnGeneration: () => undefined,
        forgetRun: () => undefined,
        adoptCachedSpawn: () => undefined,
        materializeStage: () => null,
        deliverDueDelay: async (_taskId: string, _runId: string, responseFinished?: Promise<boolean>) => {
          calls.push(`due:${responseFinished ? "with-resp" : "no-resp"}`);
          if (options.dueDelayError) throw options.dueDelayError;
        },
        spawnAgent: async () => {
          calls.push("launch");
          if (options.launchError) throw options.launchError;
        },
        startWorkflow: async () => undefined,
        evaluateBlockedDependents: async () => {
          calls.push("dependents");
        },
        flushReadyWaits: async () => {
          calls.push("ready");
        },
        drainWaitingSlots: async (projectId: string, opts?: { deferRemote?: boolean }) => {
          calls.push(`slots:${projectId}:${opts?.deferRemote === true ? "deferred" : "sync"}`);
        },
        enqueueArchive: () => {
          calls.push("archive");
        },
        enqueueClose: () => {
          calls.push("close");
        },
        activity: () => undefined,
        resolveProjectModels: async () => [],
      },
    } as unknown as TaskDispatchDeps);
    return {
      calls,
      flow,
      settled: () => tracked,
    };
  }

  it("isolates launch rejection and any 409 due-delay race, while propagating non-409 due-delay errors", async () => {
    const launchFailure = harness({ launchError: new Error("boom") });
    const responsePromise = Promise.resolve(true);
    const prepared = {
      action: "route_project_template",
      result: {},
      follow: {
        taskId: "task_1",
        originalProjectId: "proj_orig",
        targetProjectId: "proj_target",
        comment: { id: "cmt_1", task_id: "task_1", stage_run_id: "run_0", actor_type: "agent", actor_name: "分发", body: "ok", created_at: "2026-12-24T00:00:00.000Z" },
        stageRunId: "run_0",
        summary: "routed",
        launch: { run: { id: "run_1" }, token: "tok" },
        dueDelayRunId: "run_delay",
        completed: null,
        closed: false,
        splitChildren: null,
      },
    };
    const settle = (flow: TaskDispatchFlow, resp?: Promise<boolean>) =>
      (flow as unknown as { settle(p: unknown, r?: Promise<boolean>): Promise<unknown> }).settle(prepared, resp);

    await settle(launchFailure.flow, responsePromise);
    await launchFailure.settled();
    expect(launchFailure.calls).toEqual([
      "launch",
      "archive",
      "due:with-resp",
      "dependents",
      "ready",
      "slots:proj_orig:deferred",
    ]);

    for (const code of ["workflow_blocked", "not_active", "not_current"]) {
      const raced = harness({ dueDelayError: new HttpError(409, code, code) });
      await settle(raced.flow);
      await raced.settled();
      expect(raced.calls).toEqual([
        "launch",
        "archive",
        "due:no-resp",
        "dependents",
        "ready",
        "slots:proj_orig:deferred",
      ]);
    }

    const unexpected = harness({ dueDelayError: new HttpError(500, "internal", "boom") });
    await settle(unexpected.flow);
    await unexpected.settled();
    expect(unexpected.calls).toEqual(["launch", "archive", "due:no-resp", "rejected:boom"]);
  });
});
