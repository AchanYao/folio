import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "../server/errors.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { DeliveryCommit, type DeliveryCommitDeps, type DeliveryFollowUp } from "../server/domain/workflow/delivery-commit.js";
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

async function bootFlow(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-bg-"));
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
  delaySeconds?: number;
};

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: StageInput[], archiveAgent = false): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    archiveAgentOnStageDeliver: archiveAgent,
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

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "后台交付回归",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string; currentRunId: string | null; currentStageId: string | null };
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

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 100; step += 1) await Promise.resolve();
}

describe("background stage delivery", () => {
  it("returns MCP deliver_stage while the next agent creation is gated, reports starting, then completes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "MCP 非阻塞交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deliver_stage", arguments: { summary: "完成" } } }),
    });
    expect(response.status).toBe(200);
    const delivered = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(delivered.result?.isError).not.toBe(true);
    expect(JSON.parse(delivered.result?.content?.[0]?.text ?? "{}")).toMatchObject({ task: { workflowState: "running" } });
    const detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("running");
    expect(detail.task.currentStageId).toBe(detail.stages[1]!.id);
    expect(detail.runs.find((run) => run.id === detail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(detail.currentWorkspace).toBeNull();
    expect(session.creates).toHaveLength(1);

    gate.resolve();
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(after.runs.find((run) => run.id === after.task.currentRunId)).toMatchObject({ status: "running" });
    expect(after.currentWorkspace).toMatchObject({ stageRunId: after.task.currentRunId });
    expect(session.creates).toHaveLength(2);
  });

  it("returns REST deliver before gated next-stage creation completes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "REST 非阻塞交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const response = await agentRequest(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "完成" });
    expect(response.status).toBe(200);
    const detail = await load(desk, auth, taskId);
    expect(detail.runs.find((run) => run.id === detail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(detail.currentWorkspace).toBeNull();

    gate.resolve();
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(after.runs.find((run) => run.id === after.task.currentRunId)?.status).toBe("running");
    expect(session.creates).toHaveLength(2);
  });

  it("returns human approveStage on a delivered stage and launches the next stage in the background", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0, autoAdvance: false },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "人工推进非阻塞", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = (await load(desk, auth, taskId)).runs[0]!;
    await desk.engine.deliverStage(taskId, firstRun.id, { kind: "agent", name: "开发 #1", stageRunId: firstRun.id }, { summary: "开发完成" });
    await desk.bridge.drain();
    const waiting = await load(desk, auth, taskId);
    expect(waiting.task.workflowState).toBe("waiting_human");
    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${waiting.stages[0]!.id}/approve`, {
      summary: "进入审查",
      expectedRunId: firstRun.id,
    });
    expect(approved.status).toBe(200);
    const detail = await load(desk, auth, taskId);
    expect(detail.task.currentStageId).toBe(detail.stages[1]!.id);
    expect(detail.runs.find((run) => run.id === detail.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(detail.currentWorkspace).toBeNull();
    expect(session.creates).toHaveLength(1);

    gate.resolve();
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(after.runs.find((run) => run.id === after.task.currentRunId)?.status).toBe("running");
    expect(session.creates).toHaveLength(2);
  });

  it("returns staged and unstaged task acceptance before gated dependent wake completes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const sourceTemplate = await makeTemplate(desk, auth, [{ name: "开发", position: 0, autoAdvance: false }]);
    const dependentTemplate = await makeTemplate(desk, auth, [{ name: "后续", position: 0 }]);

    const staged = await makeTask(desk, auth, project, "带阶段验收", sourceTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${staged}/start`, {})).status).toBe(200);
    const stagedRun = (await load(desk, auth, staged)).runs[0]!;
    await desk.engine.deliverStage(staged, stagedRun.id, { kind: "agent", name: "开发 #1", stageRunId: stagedRun.id }, { summary: "完成" });
    await desk.bridge.drain();
    const stagedDependent = await makeTask(desk, auth, project, "阶段下游", dependentTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${staged}/links`, { targetTaskId: stagedDependent, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${stagedDependent}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, stagedDependent)).task.workflowState).toBe("waiting_dependencies");

    const stagedGate = Promise.withResolvers<void>();
    session.createGate = stagedGate.promise;
    const accepted = await json(desk, auth, "POST", `/api/tasks/${staged}/accept`, { expectedRunId: stagedRun.id });
    expect(accepted.status).toBe(200);
    expect((await load(desk, auth, staged)).task.workflowState).toBe("completed");
    const waking = await load(desk, auth, stagedDependent);
    expect(waking.runs.find((run) => run.id === waking.task.currentRunId)).toMatchObject({ status: "starting", paseoAgentId: null });
    expect(session.creates).toHaveLength(1);
    stagedGate.resolve();
    await desk.bridge.drain();
    expect((await load(desk, auth, stagedDependent)).runs.some((run) => run.status === "running")).toBe(true);
    expect(session.creates).toHaveLength(2);

    const plain = await makeTask(desk, auth, project, "无阶段验收", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { status: "awaiting_review" })).status).toBe(200);
    const plainDependent = await makeTask(desk, auth, project, "无阶段下游", dependentTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${plain}/links`, { targetTaskId: plainDependent, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${plainDependent}/start`, {})).status).toBe(200);
    const plainGate = Promise.withResolvers<void>();
    session.createGate = plainGate.promise;
    const plainAccepted = await json(desk, auth, "POST", `/api/tasks/${plain}/accept`, {});
    expect(plainAccepted.status).toBe(200);
    expect((await load(desk, auth, plain)).task.status).toBe("done");
    await flushMicrotasks();
    expect((await load(desk, auth, plainDependent)).runs.some((run) => run.status === "starting")).toBe(true);
    expect(session.creates).toHaveLength(2);
    plainGate.resolve();
    await desk.bridge.drain();
    expect((await load(desk, auth, plainDependent)).runs.some((run) => run.status === "running")).toBe(true);
    expect(session.creates).toHaveLength(3);
  });

  it("keeps dependent and queued wakes working when the next-stage create fails", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const pair = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const single = await makeTemplate(desk, auth, [{ name: "后续", position: 0 }]);
    const source = await makeTask(desk, auth, project, "失败仍唤醒下游", pair);
    expect((await json(desk, auth, "POST", `/api/tasks/${source}/start`, {})).status).toBe(200);
    const sourceRun = (await load(desk, auth, source)).runs[0]!;
    const firstStage = (await load(desk, auth, source)).stages[0]!;
    const dependent = await makeTask(desk, auth, project, "下游", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${source}/links`, {
      targetTaskId: dependent, relation: "blocks", unlockStageId: firstStage.id,
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${dependent}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, dependent)).task.workflowState).toBe("waiting_dependencies");

    const originalCreate = session.createAgent.bind(session);
    let failNext = true;
    session.createAgent = async (options) => {
      if (options.labels?.["folio.task_id"] === source && failNext) {
        failNext = false;
        throw new Error("second stage create failed");
      }
      return originalCreate(options);
    };
    await desk.engine.deliverStage(source, sourceRun.id, { kind: "agent", name: "开发 #1", stageRunId: sourceRun.id }, { summary: "完成" });
    await desk.bridge.drain();
    const failed = await load(desk, auth, source);
    expect(failed.task.workflowState).toBe("failed");
    expect(failed.runs.find((run) => run.id === failed.task.currentRunId)).toMatchObject({ status: "error", error: "second stage create failed" });
    const woken = await load(desk, auth, dependent);
    expect(woken.task.workflowState).toBe("running");
    expect(woken.runs.some((run) => run.status === "running")).toBe(true);
    expect(session.creates).toHaveLength(2);

    session.createAgent = originalCreate;
    const queueProject = await makeProject(desk, auth, connectionId, 1);
    const holder = await makeTask(desk, auth, queueProject, "占用槽位", pair);
    const queued = await makeTask(desk, auth, queueProject, "排队任务", single);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    const holderStageOne = (await load(desk, auth, holder)).stages[0]!;
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/links`, {
      targetTaskId: queued, relation: "blocks", unlockStageId: holderStageOne.id,
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, queued)).task.workflowState).toBe("waiting_dependencies");
    const holderRun = (await load(desk, auth, holder)).runs[0]!;
    let failHolderNext = true;
    session.createAgent = async (options) => {
      if (options.labels?.["folio.task_id"] === holder && failHolderNext) {
        failHolderNext = false;
        throw new Error("queued release create failed");
      }
      return originalCreate(options);
    };
    await desk.engine.deliverStage(holder, holderRun.id, { kind: "agent", name: "占用 #1", stageRunId: holderRun.id }, { summary: "完成" });
    await desk.bridge.drain();
    expect((await load(desk, auth, holder)).task.workflowState).toBe("failed");
    const started = await load(desk, auth, queued);
    expect(started.task.workflowState).toBe("running");
    expect(started.runs.some((run) => run.status === "running")).toBe(true);
  });

  it("archives the delivered agent only after the next launch and the delivery response finish", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0, isolateWorkspace: true },
      { name: "审查", position: 1 },
    ], true);
    const taskId = await makeTask(desk, auth, project, "归档时序", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = (await load(desk, auth, taskId)).runs[0]!;
    const initialAgent = session.creates[0]!.agentId;
    const order: string[] = [];
    const originalCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      order.push("create");
      return originalCreate(options);
    };
    session.archiveAgentHook = (agentId) => {
      order.push(`archive:${agentId}`);
    };
    const responseFinished = Promise.withResolvers<boolean>();
    await desk.engine.deliverStage(taskId, firstRun.id, { kind: "agent", name: "开发 #1", stageRunId: firstRun.id }, {
      summary: "交出工作区",
      responseFinished: responseFinished.promise,
    });
    await flushMicrotasks();
    expect(session.creates).toHaveLength(2);
    expect(session.creates[1]?.options.workspaceId).toBe("workspace_1");
    expect(order).toEqual(["create"]);
    expect(session.archivedAgents).toEqual([]);
    responseFinished.resolve(true);
    await desk.bridge.drain();
    expect(order).toEqual(["create", `archive:${initialAgent}`]);
    expect(session.archivedAgents).toEqual([initialAgent]);
  });

  it("rejects an in-flight send-back while the background next stage is starting", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "启动中打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const gate = Promise.withResolvers<void>();
    session.createGate = gate.promise;
    const delivered = await agentRequest(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "完成" });
    expect(delivered.status).toBe(200);
    const detail = await load(desk, auth, taskId);
    const nextStage = detail.stages[1]!;
    const nextRunId = detail.task.currentRunId!;
    expect(detail.runs.find((run) => run.id === nextRunId)?.status).toBe("starting");
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${nextStage.id}/reject`, {
      reason: "启动中不能打回",
      expectedRunId: nextRunId,
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code: "already_starting" } });
    gate.resolve();
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(after.task.workflowState).toBe("running");
    expect(after.runs.find((run) => run.id === nextRunId)?.status).toBe("running");
  });

  it("recovers a starting run persisted without a spawn nonce after restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "空 nonce 重启恢复", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = (await load(desk, auth, taskId)).runs[0]!;
    const delivering = desk.engine.deliverStage(taskId, firstRun.id, { kind: "agent", name: "开发 #1", stageRunId: firstRun.id }, { summary: "完成" });
    const closing = desk.engine.close();
    await closing;
    await delivering;
    const pendingRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect(pendingRun).toMatchObject({ status: "starting", paseo_agent_id: null, spawn_nonce: null });

    const session2 = new FakeSession();
    session2.holdWaits = true;
    const bridge2 = new PaseoBridge(desk.store, desk.secrets, () => session2);
    await bridge2.watch(connectionId);
    const engine2 = new WorkflowEngine(desk.store, bridge2, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine2.start();
      expect(session2.creates).toHaveLength(1);
      expect(session2.creates[0]?.options.labels?.["folio.run_id"]).toBe(pendingRun?.id);
      expect(desk.store.runs.getStageRun(pendingRun!.id)).toMatchObject({ status: "running" });
      expect(desk.store.runs.getStageRun(pendingRun!.id)?.paseo_agent_id).toBeTruthy();
      expect(desk.store.runs.getStageRun(pendingRun!.id)?.spawn_nonce).toBeTruthy();
    } finally {
      await engine2.close();
      await bridge2.shutdown();
    }
  });

  it("closes without waiting for a pending create and ignores its late reply", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { name: "开发", position: 0 },
      { name: "审查", position: 1 },
    ]);
    const taskId = await makeTask(desk, auth, project, "关闭不等远端", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = (await load(desk, auth, taskId)).runs[0]!;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalCreate = session.createAgent.bind(session);
    session.createAgent = async (options) => {
      entered.resolve();
      await release.promise;
      return originalCreate(options);
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => {
      unhandled.push(error);
    };
    process.on("unhandledRejection", onUnhandled);
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    };
    try {
      await desk.engine.deliverStage(taskId, firstRun.id, { kind: "agent", name: "开发 #1", stageRunId: firstRun.id }, { summary: "完成" });
      await entered.promise;
      await desk.close();
      release.resolve();
      await desk.bridge.drain();
      const flush = Promise.withResolvers<void>();
      setImmediate(flush.resolve);
      await flush.promise;
      expect(errors.join("\n")).not.toMatch(/database connection is not open/i);
      expect(unhandled).toEqual([]);
    } finally {
      console.error = originalError;
      process.off("unhandledRejection", onUnhandled);
      release.resolve();
    }
  });
});

describe("DeliveryCommit background settlement", () => {
  function harness(options: { dueDelayError?: HttpError | Error; launchError?: Error } = {}) {
    const calls: string[] = [];
    let tracked: Promise<void> = Promise.resolve();
    const follow: DeliveryFollowUp = {
      taskId: "task_1",
      projectId: "project_1",
      stageEvent: null,
      launch: { run: { id: "run_1" } as never, token: "token" },
      dueDelayRunId: "run_delay",
    };
    const deps = {
      store: { runs: { getStageRun: () => ({ id: "run_delay", task_id: "task_1", status: "waiting_timer" }) } },
      archive: { enqueue: () => calls.push("archive") },
      creation: {
        spawnAgent: async () => {
          calls.push("launch");
          if (options.launchError) throw options.launchError;
        },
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
        assertCanDeliver: () => undefined,
        unmetBlocks: () => [],
        markWaiting: () => undefined,
        humanBlockHeld: () => false,
        captureCachedUsage: () => undefined,
        prepareLateUsage: () => undefined,
        forgetRun: () => undefined,
        advanceTurnGeneration: () => undefined,
        activity: () => undefined,
        recordActivity: () => "",
        materializeStage: () => null,
        deliverDueDelay: async () => {
          calls.push("due");
          if (options.dueDelayError) throw options.dueDelayError;
        },
        evaluateBlockedDependents: async () => {
          calls.push("dependents");
        },
        flushReadyWaits: async () => {
          calls.push("ready");
        },
        drainWaitingSlots: async () => {
          calls.push("slots");
        },
        settleLaunchingExternalEvents: () => undefined,
        stamp: () => "2026-12-19T00:00:00.000Z",
      },
    } as unknown as DeliveryCommitDeps;
    const commit = new DeliveryCommit(deps);
    return {
      calls,
      commit,
      follow,
      settled: () => tracked,
    };
  }

  it("continues waking dependents and slots after a launch rejection or a 409 due-delay race", async () => {
    const launchFailure = harness({ launchError: new Error("boom") });
    launchFailure.commit.settle(launchFailure.follow);
    await launchFailure.settled();
    expect(launchFailure.calls).toEqual(["launch", "archive", "due", "dependents", "ready", "slots"]);

    for (const code of ["workflow_blocked", "not_active", "not_current"]) {
      const raced = harness({ dueDelayError: new HttpError(409, code, code) });
      raced.commit.settle(raced.follow);
      await raced.settled();
      expect(raced.calls).toEqual(["launch", "archive", "due", "dependents", "ready", "slots"]);
    }

    const unexpected = harness({ dueDelayError: new HttpError(500, "internal", "boom") });
    unexpected.commit.settle(unexpected.follow);
    await unexpected.settled();
    expect(unexpected.calls).toEqual(["launch", "archive", "due", "rejected:boom"]);
  });

  it("drops a prepared late-usage callback when the delivery transaction rolls back", () => {
    let prepared = 0;
    let invoked = 0;
    const task = { id: "task_1", project_id: "project_1", current_run_id: "run_1", status: "in_progress", workflow_state: "running" };
    const run = { id: "run_1", task_id: "task_1", status: "awaiting_delivery" };
    const commit = new DeliveryCommit({
      store: {
        tasks: { getTask: () => task },
        runs: {
          getStageRun: () => run,
          updateStageRun: () => {
            throw new Error("rollback");
          },
        },
        transaction: <T>(fn: () => T) => fn(),
      },
      archive: { enqueue: () => undefined },
      creation: { adoptCachedSpawn: () => undefined },
      host: {
        stamp: () => "2026-12-19T00:00:00.000Z",
        assertCanDeliver: () => undefined,
        captureCachedUsage: () => undefined,
        prepareLateUsage: () => {
          prepared += 1;
          return () => {
            invoked += 1;
          };
        },
      },
    } as unknown as DeliveryCommitDeps);
    expect(() => commit.commit(
      task as never,
      run as never,
      { id: "stage_1", name: "实现" } as never,
      { id: "stage_2" } as never,
      true,
      { kind: "human", name: "Owner" },
      "done",
      "",
      { bypassReviewBriefGate: true },
    )).toThrow("rollback");
    expect(prepared).toBe(1);
    expect(invoked).toBe(0);
  });
});
