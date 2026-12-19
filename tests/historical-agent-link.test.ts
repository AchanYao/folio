import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import type { WorkflowState } from "../shared/vocab.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type HistoricalAgent = {
  url: string;
  agentId: string;
  stageId: string;
  stageName: string;
  stageRunId: string;
  connectionId: string;
  connectionName: string;
};

type Detail = {
  task: { id: string; status: string; workflowState: WorkflowState; currentStageId: string | null; currentRunId: string | null };
  currentWorkspace: { url: string; connectionId: string; connectionName: string } | null;
  latestHistoricalAgent: HistoricalAgent | null;
  stages: Array<{ id: string; name: string; kind: string }>;
  archivedStages?: Array<{ id: string; name: string }>;
  runs: Array<{
    id: string;
    taskStageId: string;
    kind: string;
    status: string;
    connectionId: string | null;
    paseoAgentId: string | null;
    paseoWorkspaceId?: string | null;
    paseoAgentUrl?: string | null;
  }>;
};

describe("historical paseo agent links", () => {
  it("links every bound agent run and picks the latest one on a human stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, taskId } = await createTaskWithStages(session, [
      stage("开发", "agent", 0),
      stage("审查", "agent", 1),
      stage("人工验收", "human_only", 2, []),
    ]);

    const started = await load(desk, auth, taskId);
    const devStage = started.stages.find((item) => item.name === "开发");
    const devRunId = started.task.currentRunId ?? "";
    const devRun = started.runs.find((item) => item.id === devRunId);
    if (!devStage || !devRun?.paseoAgentId) throw new Error("missing development run");
    const connectionId = started.currentWorkspace?.connectionId ?? "";
    const devUrl = `https://app.paseo.sh/h/srv_test/agent/${devRun.paseoAgentId}`;
    expect(started.latestHistoricalAgent).toBeNull();
    expect(devRun.paseoAgentUrl).toBe(devUrl);

    await desk.engine.deliverStage(taskId, devRunId, { kind: "agent", name: "开发 #1", stageRunId: devRunId }, { summary: "交给审查" });
    await desk.bridge.drain();
    const review = await load(desk, auth, taskId);
    const reviewStage = review.stages.find((item) => item.name === "审查");
    const reviewRunId = review.task.currentRunId ?? "";
    const reviewRun = review.runs.find((item) => item.id === reviewRunId);
    if (!reviewStage || !reviewRun?.paseoAgentId) throw new Error("missing review run");
    const reviewUrl = `https://app.paseo.sh/h/srv_test/agent/${reviewRun.paseoAgentId}`;
    expect(review.latestHistoricalAgent).toBeNull();
    expect(review.runs.find((item) => item.id === devRunId)?.paseoAgentUrl).toBe(devUrl);
    expect(reviewRun.paseoAgentUrl).toBe(reviewUrl);

    await desk.engine.deliverStage(taskId, reviewRunId, { kind: "agent", name: "审查 #1", stageRunId: reviewRunId }, { summary: "交给人工" });
    await desk.bridge.drain();
    const human = await load(desk, auth, taskId);
    expect(human.stages.find((item) => item.id === human.task.currentStageId)?.kind).toBe("human_only");
    expect(human.currentWorkspace).toBeNull();
    expect(human.runs.find((item) => item.id === human.task.currentRunId)?.paseoAgentUrl).toBeNull();
    expect(human.runs.find((item) => item.id === devRunId)?.paseoAgentUrl).toBe(devUrl);
    expect(human.runs.find((item) => item.id === reviewRunId)?.paseoAgentUrl).toBe(reviewUrl);
    expect(human.latestHistoricalAgent).toEqual({
      url: reviewUrl,
      agentId: reviewRun.paseoAgentId,
      stageId: reviewStage.id,
      stageName: "审查",
      stageRunId: reviewRunId,
      connectionId,
      connectionName: "本机",
    });

    desk.store.db.prepare("UPDATE task_stages SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), reviewStage.id);
    const archived = await load(desk, auth, taskId);
    expect(archived.stages.some((item) => item.id === reviewStage.id)).toBe(false);
    expect(archived.archivedStages?.map((item) => item.id)).toContain(reviewStage.id);
    expect(archived.runs.find((item) => item.id === reviewRunId)?.paseoAgentUrl).toBe(reviewUrl);
    expect(archived.latestHistoricalAgent).toMatchObject({
      url: reviewUrl,
      stageId: reviewStage.id,
      stageName: "审查",
      stageRunId: reviewRunId,
    });
  });

  it("shows the latest historical agent on a delay stage with a custom web base", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, taskId } = await createTaskWithStages(
      session,
      [stage("开发", "agent", 0), delayStage("试用观察窗（24h）", 1, 86400)],
      { FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app/" },
    );
    const started = await load(desk, auth, taskId);
    const runId = started.task.currentRunId ?? "";
    await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "开发 #1", stageRunId: runId }, { summary: "进入观察窗" });
    await desk.bridge.drain();
    const waiting = await load(desk, auth, taskId);
    const agentRun = waiting.runs.find((item) => item.id === runId);
    if (!agentRun?.paseoAgentId) throw new Error("missing agent run");
    const url = `https://paseo.example.com/app/h/srv_test/agent/${agentRun.paseoAgentId}`;
    expect(waiting.stages.find((item) => item.id === waiting.task.currentStageId)?.kind).toBe("delay");
    expect(waiting.currentWorkspace).toBeNull();
    expect(agentRun.paseoAgentUrl).toBe(url);
    expect(waiting.latestHistoricalAgent).toMatchObject({
      url,
      agentId: agentRun.paseoAgentId,
      stageName: "开发",
      stageRunId: runId,
      connectionName: "本机",
    });
  });

  it("skips unreconciled runs and hides links when the host id is missing or the endpoint changes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, taskId } = await createTaskWithStages(session, [
      stage("开发", "agent", 0),
      stage("审查", "agent", 1),
      stage("人工验收", "human_only", 2, []),
    ]);
    const started = await load(desk, auth, taskId);
    const connectionId = started.currentWorkspace?.connectionId ?? "";
    const devRunId = started.task.currentRunId ?? "";
    const devRun = started.runs.find((item) => item.id === devRunId);
    if (!devRun?.paseoAgentId) throw new Error("missing development run");
    const devUrl = `https://app.paseo.sh/h/srv_A/agent/${devRun.paseoAgentId}`;
    await desk.engine.deliverStage(taskId, devRunId, { kind: "agent", name: "开发 #1", stageRunId: devRunId }, { summary: "交给审查" });
    await desk.bridge.drain();
    const review = await load(desk, auth, taskId);
    const reviewRunId = review.task.currentRunId ?? "";
    await desk.engine.deliverStage(taskId, reviewRunId, { kind: "agent", name: "审查 #1", stageRunId: reviewRunId }, { summary: "交给人工" });
    await desk.bridge.drain();
    const human = await load(desk, auth, taskId);
    expect(human.latestHistoricalAgent?.stageRunId).toBe(reviewRunId);

    const reviewRun = desk.store.runs.getStageRun(reviewRunId)!;
    desk.store.runs.updateStageRun(reviewRunId, {
      status: "starting",
      unreconciled_nonce: reviewRun.spawn_nonce,
      updated_at: new Date().toISOString(),
    });
    const unreconciled = await load(desk, auth, taskId);
    expect(unreconciled.runs.find((item) => item.id === reviewRunId)?.paseoAgentUrl).toBeNull();
    expect(unreconciled.latestHistoricalAgent).toMatchObject({ stageRunId: devRunId, url: devUrl });

    desk.store.connections.updateConnection(connectionId, { server_id: null, updated_at: new Date().toISOString() });
    const blind = await load(desk, auth, taskId);
    expect(blind.latestHistoricalAgent).toBeNull();
    expect(blind.runs.filter((item) => item.kind === "agent").every((item) => item.paseoAgentUrl === null)).toBe(true);

    desk.store.connections.updateConnection(connectionId, { server_id: "srv_A", updated_at: new Date().toISOString() });
    desk.store.runs.updateStageRun(reviewRunId, { status: "delivered", unreconciled_nonce: null, updated_at: new Date().toISOString() });
    expect((await load(desk, auth, taskId)).latestHistoricalAgent?.stageRunId).toBe(reviewRunId);

    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    const moved = await load(desk, auth, taskId);
    expect(moved.latestHistoricalAgent).toBeNull();
    expect(moved.runs.filter((item) => item.kind === "agent").every((item) => item.paseoAgentUrl === null)).toBe(true);
    expect(JSON.stringify(moved)).not.toContain("/h/srv_B/");
  });

  it("hides links after the connection is removed", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, taskId, connectionId } = await createTaskWithStages(session, [
      stage("开发", "agent", 0),
      stage("人工验收", "human_only", 1, []),
    ]);
    const started = await load(desk, auth, taskId);
    const runId = started.task.currentRunId ?? "";
    await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "开发 #1", stageRunId: runId }, { summary: "交给人工" });
    await desk.bridge.drain();
    expect((await load(desk, auth, taskId)).latestHistoricalAgent).not.toBeNull();
    expect((await json(desk, auth, "DELETE", `/api/connections/${connectionId}`, {})).status).toBe(200);
    const gone = await load(desk, auth, taskId);
    expect(gone.latestHistoricalAgent).toBeNull();
    expect(gone.runs.find((item) => item.id === runId)?.paseoAgentUrl).toBeNull();
  });

  it("returns no historical shortcut when a human stage never ran an agent", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    const { desk, auth, taskId } = await createTaskWithStages(session, [stage("人工验收", "human_only", 0, [])]);
    const detail = await load(desk, auth, taskId);
    expect(detail.currentWorkspace).toBeNull();
    expect(detail.latestHistoricalAgent).toBeNull();
    expect(detail.runs.every((item) => item.paseoAgentUrl === null)).toBe(true);
  });

  it("never shows the shortcut outside human or delay stages and keeps run links after completion or close", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, connectionId, projectId, taskId } = await createTaskWithStages(session, [
      stage("开发", "agent", 0),
      stage("人工验收", "human_only", 1, []),
    ]);
    const started = await load(desk, auth, taskId);
    expect(started.latestHistoricalAgent).toBeNull();
    const agentRunId = started.task.currentRunId ?? "";
    await desk.engine.deliverStage(taskId, agentRunId, { kind: "agent", name: "开发 #1", stageRunId: agentRunId }, { summary: "交给人工" });
    await desk.bridge.drain();
    const human = await load(desk, auth, taskId);
    expect(human.latestHistoricalAgent).not.toBeNull();
    const originalState = human.task.workflowState;
    for (const state of ["waiting_slot", "waiting_dependencies", "idle"] as const) {
      desk.store.tasks.updateTask(taskId, { workflow_state: state, updated_at: new Date().toISOString() });
      expect((await load(desk, auth, taskId)).latestHistoricalAgent).toBeNull();
    }
    desk.store.tasks.updateTask(taskId, { workflow_state: originalState, updated_at: new Date().toISOString() });
    const currentRunId = human.task.currentRunId;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/close`, { reason: "不再继续", expectedRunId: currentRunId })).status).toBe(200);
    const closed = await load(desk, auth, taskId);
    expect(closed.task.status).toBe("closed");
    expect(closed.latestHistoricalAgent).toBeNull();
    expect(closed.currentWorkspace).toBeNull();
    expect(closed.runs.find((item) => item.id === agentRunId)?.paseoAgentUrl).toContain("/h/srv_test/agent/");

    const doneTemplate = await makeTemplate(desk, auth, [stage("收尾", "agent", 0)]);
    const doneTask = await makeTask(desk, auth, projectId, "自动收尾", doneTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${doneTask}/start`, {})).status).toBe(200);
    const doneStart = await load(desk, auth, doneTask);
    const doneRunId = doneStart.task.currentRunId ?? "";
    await desk.engine.deliverStage(doneTask, doneRunId, { kind: "agent", name: "收尾 #1", stageRunId: doneRunId }, { summary: "完成" });
    await desk.bridge.drain();
    const done = await load(desk, auth, doneTask);
    expect(done.task.status).toBe("done");
    expect(done.task.workflowState).toBe("completed");
    expect(done.latestHistoricalAgent).toBeNull();
    expect(done.runs.find((item) => item.id === doneRunId)?.paseoAgentUrl).toContain("/h/srv_test/agent/");
    expect(connectionId).toBeTruthy();
  });

  it("keeps historical links out of agent REST, MCP, shares, and listed currentAgent", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const { desk, auth, taskId } = await createTaskWithStages(session, [
      stage("开发", "agent", 0),
      stage("人工验收", "human_only", 1, []),
    ]);
    const started = await load(desk, auth, taskId);
    const runId = started.task.currentRunId ?? "";
    await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "开发 #1", stageRunId: runId }, { summary: "交给人工" });
    await desk.bridge.drain();
    expect((await load(desk, auth, taskId)).latestHistoricalAgent).not.toBeNull();

    const listedResponse = await desk.app.request("http://localhost/api/tasks", authed(auth));
    expect(listedResponse.status).toBe(200);
    const listed = await listedResponse.json() as { tasks: Array<{ id: string; currentAgent: unknown }> };
    const listedTask = listed.tasks.find((item) => item.id === taskId);
    expect(listedTask?.currentAgent).toBeNull();
    expect(JSON.stringify(listedTask)).not.toContain("paseoAgentUrl");
    expect(JSON.stringify(listedTask)).not.toContain("srv_test");

    const tokenResponse = await json(desk, auth, "POST", "/api/tokens", { name: "审查" });
    expect(tokenResponse.status).toBe(201);
    const token = ((await tokenResponse.json()) as { secret: string }).secret;
    for (const pathname of [`/api/agent/v1/tasks/${taskId}`, `/api/agent/v1/tasks/${taskId}/runs`]) {
      const response = await desk.app.request(`http://localhost${pathname}`, { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("paseoAgentUrl");
      expect(text).not.toContain("latestHistoricalAgent");
      expect(text).not.toContain("srv_test");
      expect(text).not.toContain("https://app.paseo.sh/h/");
    }
    for (const [name, args] of [
      ["get_stage_runs", { taskId }],
      ["get_task_context", { taskId, mode: "full" }],
    ] as const) {
      const response = await rpc(desk, token, "tools/call", { name, arguments: args });
      const text = JSON.stringify(response.body);
      expect(text).not.toContain("paseoAgentUrl");
      expect(text).not.toContain("latestHistoricalAgent");
      expect(text).not.toContain("srv_test");
      expect(text).not.toContain("https://app.paseo.sh/h/");
    }

    const shareResponse = await json(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h", includeWorkflow: true });
    expect(shareResponse.status).toBe(201);
    const { token: shareToken } = await shareResponse.json() as { token: string };
    const viewResponse = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } });
    expect(viewResponse.status).toBe(200);
    const shareText = await viewResponse.text();
    expect(shareText).not.toContain("paseoAgentUrl");
    expect(shareText).not.toContain("latestHistoricalAgent");
    expect(shareText).not.toContain("srv_test");
    expect(shareText).not.toContain("https://app.paseo.sh/h/");
  });
});

async function createTaskWithStages(
  session: FakeSession,
  stages: unknown[],
  env: Record<string, string> = {},
): Promise<{ desk: OpenedFolio & { root: string; passphrase: string }; auth: { cookie: string; csrf: string }; connectionId: string; projectId: string; taskId: string }> {
  const desk = await boot(session, env);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId);
  const templateId = await makeTemplate(desk, auth, stages);
  const taskId = await makeTask(desk, auth, projectId, "历史 Agent 测试", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  return { desk, auth, connectionId, projectId, taskId };
}

async function boot(session: FakeSession, env: Record<string, string> = {}): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-historical-agent-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test", ...env },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", {
    name: "本机",
    url: "ws://127.0.0.1:6767/ws",
    password: "daemon-secret-HIDE",
  });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  const connectionId = body.connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  return connectionId;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "主项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((item) => item && typeof item === "object" && "kind" in item && item.kind === "agent");
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: "模板",
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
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
    description: "验证历史 Agent 跳转",
    acceptanceCriteria: "可以直达历史会话",
    templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[] = ["omp/viate/grok-4.7"]) {
  return {
    name,
    kind,
    position,
    promptTemplate: kind === "human_only" ? "" : `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null as string | null, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: false,
  };
}

function delayStage(name: string, position: number, delaySeconds: number) {
  return {
    name,
    kind: "delay" as const,
    position,
    promptTemplate: "",
    delaySeconds,
  };
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Detail> {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<Detail>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  })));
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.json();
  return { status: response.status, body };
}
