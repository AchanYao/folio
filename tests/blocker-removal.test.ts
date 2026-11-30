import { mkdtempSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { tools as cliTools } from "../cli/mcp-tools.js";
import { DeskStore } from "../server/db.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { authed, bindRunToken, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const STAGE_TOOLS = [
  "get_task_context",
  "get_linked_task",
  "add_comment",
  "add_artifact",
  "deliver_stage",
];

describe("blocker record removal", () => {
  it("archives unresolved blockers for live tasks and drops the table without rewriting status", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-blocker-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL,
        next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        workflow_state TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE blockers (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        resolved_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE activity (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at
    ) VALUES ('tsk_live', 'prj_old', '还在', '', 'awaiting_review', 'human', '负责人', '负责人', 'waiting_human', 't0', 't1')`).run();
    raw.prepare(`INSERT INTO blockers(id, task_id, body, source, actor_name, resolved_at, created_at) VALUES
      ('blk_open', 'tsk_live', '审查还写着需修复', 'paseo', 'Paseo', NULL, '2026-11-27T14:17:43.000Z'),
      ('blk_done', 'tsk_live', '已经解除', 'human', '负责人', '2026-11-27T15:00:00.000Z', '2026-11-27T14:00:00.000Z'),
      ('blk_orphan', 'tsk_gone', '任务没了', 'agent', '记录员', NULL, '2026-11-27T13:00:00.000Z')`).run();
    raw.close();

    const store = new DeskStore(file);
    try {
      expect(tableNames(store)).not.toContain("blockers");
      const task = store.getTask("tsk_live");
      expect(task?.status).toBe("awaiting_review");
      expect(task?.workflow_state).toBe("waiting_human");
      const archived = store.listActivity("tsk_live").filter((row) => row.kind === "blocker_archived");
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatchObject({
        actor_type: "system",
        actor_name: "Folio",
        kind: "blocker_archived",
      });
      expect(archived[0]?.body).toBe("归档未解除阻塞（paseo/Paseo）：审查还写着需修复");
      expect(store.listActivity("tsk_live").some((row) => row.body.includes("已经解除") || row.body.includes("任务没了"))).toBe(false);
    } finally {
      store.close();
    }

    const again = new DeskStore(file);
    try {
      expect(tableNames(again)).not.toContain("blockers");
      expect(again.listActivity("tsk_live").filter((row) => row.kind === "blocker_archived")).toHaveLength(1);
    } finally {
      again.close();
    }
  });

  it("accepts a delivered workflow after a stale permission park, and drops the inbox item", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "过期权限", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("人工验收", "human_only", 1),
    ]);
    const taskId = await makeTask(desk, auth, project, "先被权限挡住", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.pendingPermissions = [{ id: "perm_1", name: "shell", kind: "exec", title: "需要读夹具", description: null }];
    agent.status = "running";
    agent.updatedAt = "2026-11-28T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "permission")).toBe(true);
    const parked = await load(desk, auth, taskId);
    const runId = parked.runs.find((run) => run.status === "running")?.id;
    expect(runId).toBeTruthy();
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${parked.stages[0]!.id}/approve`, {
      summary: "开发做完了",
      expectedRunId: runId,
    })).status).toBe(200);
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "waiting_human");
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "permission")).toBe(false);
    const waiting = desk.store.getTask(taskId);
    const accepted = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: waiting?.current_run_id ?? null });
    expect(accepted.status).toBe(200);
    const done = desk.store.getTask(taskId);
    expect(done?.status).toBe("done");
    expect(done?.workflow_state).toBe("completed");
  });

  it("accepts after the parked agent delivers the rest of the workflow without a resume", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "代理交付", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "权限后真实交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.pendingPermissions = [{ id: "perm_deliver", name: "shell", kind: "exec", title: "需要读夹具", description: null }];
    agent.status = "running";
    agent.updatedAt = "2026-11-28T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
    const parked = desk.store.getTask(taskId);
    expect(parked?.status).toBe("blocked");
    expect(parked?.workflow_state).toBe("blocked");
    expect(desk.store.listActivity(taskId).some((row) => row.kind === "permission")).toBe(true);
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "permission")).toBe(true);
    const firstRunId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const firstToken = bindRunToken(desk.store, firstRunId);
    expect(await mcp(desk, firstToken ?? "", "deliver_stage", { summary: "开发做完了" })).toMatchObject({ task: { id: taskId } });
    const afterFirst = desk.store.listActivity(taskId).map((row) => row.kind);
    expect(afterFirst).toContain("permission");
    expect(afterFirst).toContain("stage_delivered");
    expect(afterFirst).not.toContain("stage_resumed");
    await until(() => session.creates.length >= 2);
    const lastRunId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const lastToken = bindRunToken(desk.store, lastRunId);
    expect(await mcp(desk, lastToken ?? "", "deliver_stage", { summary: "审查做完了" })).toMatchObject({ task: { id: taskId } });
    const waiting = await load(desk, auth, taskId);
    expect(waiting.stages.map((item) => item.status)).toEqual(["delivered", "delivered"]);
    expect(waiting.task.status).toBe("done");
    expect(waiting.task.workflowState).toBe("completed");
    expect(desk.store.listActivity(taskId).some((row) => row.kind === "stage_resumed")).toBe(false);
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "permission")).toBe(false);
    expect(desk.store.getTask(taskId)?.current_run_id).toBeNull();
    const again = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: null });
    expect(again.status).toBe(409);
  });

  it("accepts a last stage the agent delivered while keeping the old paseo blocker text", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "旧库", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      { ...stage("审查", "agent", 1, ["omp/viate/grok-4.7"]), autoAdvance: false },
    ]);
    const taskId = await makeTask(desk, auth, project, "末段已交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRunId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const firstToken = bindRunToken(desk.store, firstRunId);
    expect(await mcp(desk, firstToken ?? "", "deliver_stage", { summary: "开发做完了" })).toMatchObject({ task: { id: taskId } });
    await until(() => session.creates.length >= 2);
    const lastRunId = desk.store.getTask(taskId)?.current_run_id ?? "";
    const lastToken = bindRunToken(desk.store, lastRunId);
    expect(await mcp(desk, lastToken ?? "", "deliver_stage", { summary: "审查做完了" })).toMatchObject({ task: { id: taskId } });
    const delivered = await load(desk, auth, taskId);
    expect(delivered.stages.map((item) => item.status)).toEqual(["delivered", "delivered"]);
    expect(delivered.task.status).toBe("awaiting_review");
    expect(delivered.task.workflowState).toBe("waiting_human");
    const expectedRunId = desk.store.getTask(taskId)?.current_run_id ?? null;
    expect(expectedRunId).toBeTruthy();
    desk.store.db.exec(`
      CREATE TABLE blockers (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        resolved_at TEXT,
        created_at TEXT NOT NULL
      );
    `);
    desk.store.db.prepare(`INSERT INTO blockers(id, task_id, body, source, actor_name, resolved_at, created_at)
      VALUES ('blk_old', ?, '审查结论需修复', 'paseo', 'Paseo', NULL, '2026-11-27T14:17:43.000Z')`).run(taskId);
    const file = desk.store.db.name;
    opened.pop();
    await desk.close();
    const reopened = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: path.dirname(file), FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => new FakeSession(), waitTimeoutMs: 30, timerPollMs: 0 },
    );
    opened.push({ root: path.dirname(path.dirname(file)), close: () => reopened.close() });
    const passphrase = (await readFile(path.join(path.dirname(file), "owner-passphrase.txt"), "utf8")).trim();
    const nextAuth = await login(reopened.app, passphrase);
    const task = reopened.store.getTask(taskId);
    expect(task?.status).toBe("awaiting_review");
    expect(task?.workflow_state).toBe("waiting_human");
    expect(task?.current_run_id).toBe(expectedRunId);
    const archived = reopened.store.listActivity(taskId).filter((row) => row.kind === "blocker_archived");
    expect(archived).toHaveLength(1);
    expect(archived[0]?.body).toBe("归档未解除阻塞（paseo/Paseo）：审查结论需修复");
    const human = await reopened.app.request(`http://localhost/api/tasks/${taskId}`, authed(nextAuth));
    expect(human.status).toBe(200);
    const humanText = JSON.stringify(await human.json());
    expect(humanText).toContain("归档未解除阻塞（paseo/Paseo）：审查结论需修复");
    const accepted = await json(reopened, nextAuth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId });
    expect(accepted.status).toBe(200);
    expect(reopened.store.getTask(taskId)?.status).toBe("done");
    expect(reopened.store.getTask(taskId)?.workflow_state).toBe("completed");
  });

  it("accepts a plain awaiting task and still refuses a blocked one", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "无流程", null);
    const reviewId = await makeTask(desk, auth, project, "待验收", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${reviewId}`, { status: "awaiting_review" })).status).toBe(200);
    const accepted = await json(desk, auth, "POST", `/api/tasks/${reviewId}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(desk.store.getTask(reviewId)?.status).toBe("done");

    const blockedId = await makeTask(desk, auth, project, "手工受阻", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${blockedId}`, { status: "blocked" })).status).toBe(200);
    const denied = await json(desk, auth, "POST", `/api/tasks/${blockedId}/accept`, {});
    expect(denied.status).toBe(409);
    expect((await denied.json()).error.code).toBe("not_awaiting");

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "记录员" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const minted = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "记录员", scope: "task_worker" });
    const secret = ((await minted.json()) as { secret: string }).secret;
    const submitId = await makeTask(desk, auth, project, "代理提交", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${submitId}`, { ownerType: "agent", ownerAgentKey: agentKey })).status).toBe(200);
    const submitted = await desk.app.request(`http://localhost/api/agent/v1/tasks/${submitId}/submit`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "请看" }),
    });
    expect(submitted.status).toBe(200);
    expect(desk.store.getTask(submitId)?.status).toBe("awaiting_review");
  });

  it("removes blocker routes, payload keys, and the add_blocker tool", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "删除面", null);
    const taskId = await makeTask(desk, auth, project, "没有阻塞接口", null);
    for (const pathname of [
      `/api/tasks/${taskId}/blockers`,
      `/api/tasks/${taskId}/blockers/blk_x/resolve`,
    ]) {
      const response = await json(desk, auth, "POST", pathname, { body: "不该留下" });
      expect(response.status).toBe(404);
    }
    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const minted = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "工人", scope: "admin" });
    const secret = ((await minted.json()) as { secret: string }).secret;
    for (const pathname of [
      `/api/agent/v1/tasks/${taskId}/blockers`,
      `/api/agent/v1/tasks/${taskId}/blockers/blk_x/resolve`,
    ]) {
      const response = await desk.app.request(`http://localhost${pathname}`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "不该留下" }),
      });
      expect(response.status).toBe(404);
    }
    const human = await load(desk, auth, taskId);
    expect(Object.prototype.hasOwnProperty.call(human, "blockers")).toBe(false);
    const context = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(context.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(await context.json(), "blockers")).toBe(false);
    const toolContext = await mcp(desk, secret, "get_task_context", { taskId });
    expect(Object.prototype.hasOwnProperty.call(toolContext, "blockers")).toBe(false);
    expect(toolContext).toMatchObject({ task: { id: taskId } });
    const agentDetail = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(agentDetail.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(await agentDetail.json(), "blockers")).toBe(false);
    const listed = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const tools = ((await listed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
    expect(tools).not.toContain("add_blocker");
    expect(tools.filter((name) => STAGE_TOOLS.includes(name))).toEqual(STAGE_TOOLS);
    expect(cliTools.map((tool) => tool.name)).not.toContain("add_blocker");
    expect(cliTools).toHaveLength(4);
  });

  it("keeps permission inbox only while the workflow stays blocked, and flags a manual block", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "收件箱", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("复查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "权限", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.pendingPermissions = [{ id: "perm_2", name: "shell", kind: "exec", title: "secret-password-77 需要批准", description: null }];
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
    const parked = desk.store.getTask(taskId);
    expect(parked?.status).toBe("blocked");
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("permission");
    const permission = desk.store.listActivity(taskId).find((row) => row.kind === "permission");
    expect(permission?.body).toContain("[REDACTED]");
    expect(permission?.body ?? "").not.toContain("secret-password-77");

    agent.pendingPermissions = [];
    agent.status = "running";
    agent.updatedAt = "2026-11-28T00:00:02.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "running");
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "permission")).toBe(false);

    const plain = await makeTask(desk, auth, project, "手工", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { status: "blocked" })).status).toBe(200);
    const manual = buildInbox(desk.store).find((item) => item.taskId === plain);
    expect(manual?.reason).toBe("blocked");
    expect(manual?.detail).toBe("任务受阻。");
  });

  it("blocks a task from an old dispatch error without a blocker record", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    session.agents = [sampleAgent()];
    const created = await json(desk, auth, "POST", "/api/connections", {
      name: "本机",
      url: "ws://127.0.0.1:6767/ws",
      password: "dispatch-plain-secret-44",
    });
    expect(created.status).toBe(201);
    const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "旧派发", null);
    const taskId = await makeTask(desk, auth, project, "失败详情", null);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "ready" })).status).toBe(200);
    const linked = await json(desk, auth, "POST", `/api/tasks/${taskId}/associations`, {
      connectionId,
      agentId: "agent_1",
    });
    expect(linked.status).toBe(201);
    session.waits.push({ status: "error", error: "provider said dispatch-plain-secret-44", lastMessage: null });
    const dispatched = await json(desk, auth, "POST", `/api/tasks/${taskId}/dispatch`, {
      connectionId,
      agentId: "agent_1",
      idempotencyKey: "idem_redact_01",
      allowInterrupt: false,
    });
    expect(dispatched.status).toBe(200);
    await desk.bridge.drain();
    const activity = desk.store.listActivity(taskId).map((row) => row.body).join("\n");
    expect(desk.store.getTask(taskId)?.status).toBe("blocked");
    expect(activity).toContain("provider said dispatch-plain-secret-44");
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.reason).toBe("blocked");
  });
});

function tableNames(store: DeskStore): string[] {
  return (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
}

async function boot(session: FakeSession): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-blocker-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password: "secret-password-77" });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { connection: { id: string } };
  expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((item) => {
    if (!item || typeof item !== "object" || !("kind" in item)) return false;
    return item.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages.length}`,
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[] = []) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    autoAdvance: true,
  };
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { status: string; workflowState: string };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ id: string; status: string }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    // Workflow state arrives from the engine's real async path, not a timer this test owns.
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function mcp(desk: OpenedDesk, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  const text = body.result?.content?.[0]?.text ?? "";
  const payload = JSON.parse(text) as Record<string, unknown>;
  expect(body.result?.isError ?? false).toBe(false);
  return payload;
}
