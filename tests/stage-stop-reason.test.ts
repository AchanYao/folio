import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { SHARE_HEADER } from "../shared/share-link.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type StopReason = {
  kind: "permission" | "execution_error" | "runtime_collected" | "turn_finished" | "unrecorded";
  text: string | null;
  message: string | null;
  collected: boolean;
};

type TaskDetailBody = {
  task: { workflowState: string };
  stageStopReason: StopReason | null;
};

type StageDraft = {
  name: string;
  kind: "agent";
  position: number;
  promptTemplate: string;
  autoAdvance: boolean;
  isolateWorkspace: boolean;
  modelCandidates: Array<{ provider: string; modeId: null; thinkingOptionId: null }>;
};

describe("stage stop reason", () => {
  it("classifies the current agent stop on the task detail and ignores non-stop states", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "停下原因", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const taskId = await makeTask(desk, auth, project, "看见原因", templateId);
    const before = desk.store.collaboration.listComments(taskId).map((comment) => comment.id);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "回合说完了\n第二行" });
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const run = desk.store.runs.listStageRuns(taskId)[0]!;
    const agentId = run.paseo_agent_id!;
    expect(await reason(desk, auth, taskId)).toEqual({
      kind: "turn_finished", text: "回合说完了\n第二行", message: null, collected: false,
    });
    expect(desk.store.collaboration.listComments(taskId).map((comment) => comment.id)).toEqual(before);

    const at = new Date().toISOString();
    observe(desk, connectionId, agentId, { status: "idle", attentionReason: "finished", pendingPermissions: [] });
    desk.store.runs.updateStageRun(run.id, { last_message: null, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({ kind: "turn_finished", text: null, message: null, collected: false });

    desk.store.connections.updateConnection(connectionId, { endpoint_generation: 4, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({ kind: "unrecorded", text: null, message: null, collected: false });
    desk.store.connections.updateConnection(connectionId, { endpoint_generation: run.paseo_endpoint_generation ?? 0, updated_at: at });

    desk.store.runs.updateStageRun(run.id, { last_message: "回收前的说明", paseo_runtime_collected: 1, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({
      kind: "runtime_collected", text: "回收前的说明", message: null, collected: true,
    });
    desk.store.runs.updateStageRun(run.id, { last_message: null, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({ kind: "runtime_collected", text: null, message: null, collected: true });

    desk.store.runs.updateStageRun(run.id, { error: "disk full\n第二行", last_message: "报错前的输出", paseo_runtime_collected: 1, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({
      kind: "execution_error", text: "disk full\n第二行", message: "报错前的输出", collected: true,
    });
    desk.store.runs.updateStageRun(run.id, { last_message: null, paseo_runtime_collected: 0, updated_at: at });
    expect(await reason(desk, auth, taskId)).toEqual({
      kind: "execution_error", text: "disk full\n第二行", message: null, collected: false,
    });

    desk.store.runs.updateStageRun(run.id, { status: "running", error: null, last_message: "不应显示", paseo_runtime_collected: 0, updated_at: at });
    desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "blocked", updated_at: at });
    observe(desk, connectionId, agentId, {
      status: "running",
      attentionReason: "permission",
      pendingPermissions: [
        { title: "", description: "需要读密钥文件", name: "read" },
        { title: "还要写目录", description: null, name: "write" },
      ],
    });
    expect(await reason(desk, auth, taskId)).toEqual({
      kind: "permission", text: "需要读密钥文件\n还要写目录", message: null, collected: false,
    });

    observe(desk, connectionId, agentId, {
      status: "running",
      attentionReason: null,
      pendingPermissions: [{ title: "   ", description: "", name: "" }],
    });
    desk.store.collaboration.insertActivity({
      id: "act_perm_old", task_id: taskId, actor_type: "system", actor_name: "Folio", kind: "permission",
      body: "过期的权限说明", created_at: "2000-01-01T00:00:00.000Z",
    });
    desk.store.collaboration.insertActivity({
      id: "act_perm_fallback", task_id: taskId, actor_type: "system", actor_name: "Folio", kind: "permission",
      body: "需要人在 Paseo 里处理权限。", created_at: "2099-01-01T00:00:00.000Z",
    });
    expect(await reason(desk, auth, taskId)).toMatchObject({ kind: "permission", text: null });
    desk.store.collaboration.insertActivity({
      id: "act_perm_real", task_id: taskId, actor_type: "system", actor_name: "Folio", kind: "permission",
      body: "批准运行测试", created_at: "2099-01-01T00:00:01.000Z",
    });
    expect(await reason(desk, auth, taskId)).toEqual({ kind: "permission", text: "批准运行测试", message: null, collected: false });

    observe(desk, connectionId, agentId, { status: "idle", attentionReason: "finished", pendingPermissions: [] });
    desk.store.runs.updateStageRun(run.id, { status: "running", error: null, last_message: "执行中的旧消息", paseo_unreachable_at: at, updated_at: at });
    desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "blocked", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.runs.updateStageRun(run.id, { paseo_unreachable_at: null, status: "running", updated_at: at });
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.runs.updateStageRun(run.id, { timeout_escalated_at: at, updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "running", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.runs.updateStageRun(run.id, {
      status: "starting", spawn_nonce: "nonce", unreconciled_nonce: "nonce", timeout_escalated_at: null, updated_at: at,
    });
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.runs.updateStageRun(run.id, { status: "waiting_human", auto_reject_parked: 1, last_message: "挂起旧消息", updated_at: at });
    desk.store.tasks.updateTask(taskId, { workflow_state: "waiting_human", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.runs.updateStageRun(run.id, { status: "waiting_timer", auto_reject_parked: 0, updated_at: at });
    desk.store.tasks.updateTask(taskId, { workflow_state: "waiting_timer", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.tasks.updateTask(taskId, { status: "done", workflow_state: "completed", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();
    desk.store.tasks.updateTask(taskId, { status: "closed", workflow_state: "closed", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();
    desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "failed", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();

    desk.store.db.prepare("UPDATE task_stages SET kind = 'human_only', updated_at = ? WHERE task_id = ?").run(at, taskId);
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", error: "不应显示", auto_reject_parked: 0, updated_at: at });
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: at });
    expect(await reason(desk, auth, taskId)).toBeNull();
    expect(desk.store.collaboration.listComments(taskId).map((comment) => comment.body)).not.toContain("回合说完了\n第二行");
  });

  it("clears the previous assistant message when a parked run resumes, and keeps a model-switch message", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "续跑", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
    const taskId = await makeTask(desk, auth, project, "两回合", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "第一回合" });
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;

    agent.status = "running";
    agent.updatedAt = "2026-12-07T00:00:01.000Z";
    agent.activeTurn = { turnId: "turn-2", startedAt: agent.updatedAt };
    session.emitAgents();
    await until(async () => desk.store.runs.getStageRun(runId)?.status === "running");
    expect(desk.store.runs.getStageRun(runId)?.last_message).toBeNull();

    session.releaseWait({ status: "idle", error: null, lastMessage: null, turnId: "turn-2" });
    await until(async () => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.runs.getStageRun(runId)?.last_message).toBeNull();
    expect((await reason(desk, auth, taskId))?.text).not.toBe("第一回合");

    const legacyAt = "2026-12-07T00:00:02.000Z";
    desk.store.runs.updateStageRun(runId, { status: "waiting_human", last_message: "旧的人工停顿", updated_at: legacyAt });
    desk.store.tasks.updateTask(taskId, { workflow_state: "waiting_human", updated_at: legacyAt });
    agent.status = "running";
    agent.updatedAt = "2026-12-07T00:00:03.000Z";
    session.emitAgents();
    await until(async () => desk.store.runs.getStageRun(runId)?.status === "running");
    expect(desk.store.runs.getStageRun(runId)?.last_message).toBeNull();

    session.releaseWait({ status: "idle", error: null, lastMessage: "切换前的输出" });
    await until(async () => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
    agent.status = "error";
    agent.lastError = "429 insufficient_quota";
    agent.activeTurn = null;
    agent.updatedAt = "2026-12-07T00:00:04.000Z";
    session.emitAgents();
    await until(async () => {
      const run = desk.store.runs.getStageRun(runId);
      return Boolean(run?.handoff_json || run?.pending_switch_json || run?.candidate_index === 1);
    });
    expect(desk.store.runs.getStageRun(runId)?.last_message).toBe("切换前的输出");
  });

  it("redacts credentials in the stored stop text and keeps them off comments and share links", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "脱敏", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const taskId = await makeTask(desk, auth, project, "凭据", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const secret = ["sk", "live", "abcdefghijklmnopqrstuvwxyz"].join("_");
    session.releaseWait({ status: "idle", error: null, lastMessage: `输出 Bearer ${secret}\n<script>alert(1)</script>` });
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const stop = await reason(desk, auth, taskId);
    expect(stop?.kind).toBe("turn_finished");
    expect(stop?.text).not.toContain(secret);
    expect(stop?.text).toContain("[REDACTED]");
    expect(stop?.text).toContain("<script>alert(1)</script>");
    expect(JSON.stringify(desk.store.collaboration.listComments(taskId))).not.toContain(secret);

    const created = await json(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1d" });
    expect(created.status).toBe(201);
    const token = ((await created.json()) as { token: string }).token;
    const share = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: token } });
    expect(share.status).toBe(200);
    const body = JSON.stringify(await share.json());
    expect(body).not.toContain(secret);
    expect(body).not.toContain("stageStopReason");
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).not.toContain("[REDACTED]");
  });

  it("redacts a permission name from an old observation and from the bridge snapshot", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "fixture-stop-secret";
    const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password });
    expect(created.status).toBe(201);
    const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "权限名", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0), stage("验收", 1)]);
    const taskId = await makeTask(desk, auth, project, "名称回退", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "running");
    const run = desk.store.runs.listStageRuns(taskId)[0]!;
    const oldSecret = ["sk", "live", "oldobservationsecret"].join("_");
    observe(desk, connectionId, run.paseo_agent_id!, {
      status: "running",
      attentionReason: "permission",
      pendingPermissions: [{ title: "", description: "", name: oldSecret }],
    });
    const stale = await reason(desk, auth, taskId);
    expect(stale?.kind).toBe("permission");
    expect(stale?.text).not.toContain(oldSecret);
    expect(stale?.text).toContain("[REDACTED]");

    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.pendingPermissions = [{ id: "perm_name", name: password, kind: "other", title: null, description: null }];
    agent.updatedAt = "2026-12-07T00:00:05.000Z";
    session.emitAgents();
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "blocked");
    const stored = desk.store.connections.getObservation(connectionId, agent.id)?.payload_json ?? "";
    expect(stored).not.toContain(password);
    expect(stored).not.toContain(oldSecret);
    const live = await reason(desk, auth, taskId);
    expect(live?.kind).toBe("permission");
    expect(live?.text ?? "").not.toContain(password);

    const at = new Date().toISOString();
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", error: "password=share-plain-secret", updated_at: at });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", status: "in_progress", updated_at: at });
    const shared = await json(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1d", includeComments: true, includeWorkflow: true });
    expect(shared.status).toBe(201);
    const sharedBody: unknown = await shared.json();
    if (!sharedBody || typeof sharedBody !== "object" || !("token" in sharedBody) || typeof sharedBody.token !== "string") {
      throw new Error("share create did not return a token");
    }
    const view = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: sharedBody.token } });
    expect(view.status).toBe(200);
    const body = JSON.stringify(await view.json());
    expect(body).toContain("开发角色");
    expect(body).not.toContain(password);
    expect(body).not.toContain(oldSecret);
    expect(body).not.toContain("share-plain-secret");
    expect(body).not.toContain("stageStopReason");
  });

  it("redacts an old execution error in the stop reason and the other detail copies", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const password = "fixture-late-secret";
    const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password });
    expect(created.status).toBe(201);
    const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "旧报错", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", 0)]);
    const taskId = await makeTask(desk, auth, project, "事后才识别", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await detail(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const run = desk.store.runs.listStageRuns(taskId)[0]!;
    const at = new Date().toISOString();
    const leaked = `disk full ${password}`;
    desk.store.runs.updateStageRun(run.id, { error: leaked, last_message: `输出 ${password}`, updated_at: at });
    desk.store.collaboration.insertActivity({
      id: "act_old_error", task_id: taskId, actor_type: "system", actor_name: "Folio", kind: "execution_error",
      body: leaked, created_at: at,
    });
    const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
    expect(response.status).toBe(200);
    const body = await response.json() as {
      stageStopReason: StopReason | null;
      runs: Array<{ error: string | null; lastMessage: string | null }>;
      activity: Array<{ body: string }>;
    };
    expect(body.stageStopReason).toMatchObject({ kind: "execution_error", text: "disk full [REDACTED]", message: "输出 [REDACTED]" });
    expect(body.runs[0]?.error).toBe("disk full [REDACTED]");
    expect(body.runs[0]?.lastMessage).toBe("输出 [REDACTED]");
    expect(body.activity.some((item) => item.body === "disk full [REDACTED]")).toBe(true);
    expect(JSON.stringify(body)).not.toContain(password);
  });
});

function observe(desk: OpenedFolio, connectionId: string, agentId: string, payload: Record<string, unknown>): void {
  desk.store.connections.replaceObservations(connectionId, [{
    connection_id: connectionId,
    agent_id: agentId,
    payload_json: JSON.stringify({ id: agentId, pendingPermissions: [], ...payload }),
    observed_at: new Date().toISOString(),
  }]);
}

async function reason(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<StopReason | null> {
  const body = await detail(desk, auth, taskId);
  if (!("stageStopReason" in body)) throw new Error("task detail omitted stageStopReason");
  return body.stageStopReason;
}

async function detail(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<TaskDetailBody> {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("task" in body)) throw new Error("task detail was not an object");
  return body as TaskDetailBody;
}

function stage(name: string, position: number, providers = ["omp/viate/grok-4.7"]): StageDraft {
  return {
    name, kind: "agent" as const, position, promptTemplate: `${name}角色`, autoAdvance: true, isolateWorkspace: false,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
  };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-stop-reason-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name, defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  setProjectConcurrencyPool(desk.store, projectId, 1);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: StageDraft[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId, title, description: "把功能做完", acceptanceCriteria: "人能验收", templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Workflow waits and Paseo snapshots settle on the real platform clock. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 15);
    await promise;
  }
}
