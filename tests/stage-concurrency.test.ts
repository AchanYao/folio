import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";
import { openFolio, type OpenedFolio } from "../server/open.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

describe("stage concurrency configuration", () => {
  it("stores a limit and a shared key, rejects bad input, and leaves old rows unlimited", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-stage-cap-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE workflow_stages (
      id TEXT PRIMARY KEY, template_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL, prompt_template TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    raw.exec(`CREATE TABLE workflow_templates (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    raw.prepare("INSERT INTO workflow_templates(id, name, created_at, updated_at) VALUES ('tpl_old', '旧模板', 't0', 't0')").run();
    raw.prepare("INSERT INTO workflow_stages(id, template_id, position, name, kind, created_at, updated_at) VALUES ('stg_old', 'tpl_old', 0, '旧', 'agent', 't0', 't0')").run();
    raw.close();
    const session = new FakeSession();
    const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: root }, { opener: () => session, waitTimeoutMs: 30 });
    opened.push({ root, close: () => desk.close() });
    const legacy = desk.store.db.prepare("SELECT max_concurrency, concurrency_key FROM workflow_stages WHERE id = 'stg_old'").get() as { max_concurrency: number | null; concurrency_key: string | null };
    expect(legacy).toEqual({ max_concurrency: null, concurrency_key: null });

    const auth = await login(desk.app, fixturePassphrase(desk.store));
    const connection = await connect(desk, auth);
    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "部署",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("推送", 0, { maxConcurrency: 1, concurrencyKey: "  push-main  " }), { name: "人", kind: "human_only", position: 1, promptTemplate: "看" }],
    });
    expect(created.status).toBe(201);
    const template = (await created.json() as { template: { id: string; stages: Array<{ name: string; maxConcurrency: number | null; concurrencyKey: string | null }> } }).template;
    expect(template.stages.map((stage) => [stage.name, stage.maxConcurrency, stage.concurrencyKey])).toEqual([
      ["推送", 1, "push-main"],
      ["人", null, null],
    ]);

    for (const stages of [
      [agentStage("推送", 0, { maxConcurrency: 0 })],
      [agentStage("推送", 0, { maxConcurrency: 1.5 })],
      [agentStage("推送", 0, { maxConcurrency: 101 })],
      [agentStage("推送", 0, { maxConcurrency: -1 })],
      [agentStage("推送", 0, { concurrencyKey: "a".repeat(81) })],
      [agentStage("推送", 0, { concurrencyKey: "bad\nkey" })],
      [{ name: "人", kind: "human_only", position: 0, promptTemplate: "看", maxConcurrency: 1 }],
      [{ name: "等", kind: "delay", position: 0, delaySeconds: 60, concurrencyKey: "lane" }],
    ]) {
      const rejected = await json(desk, auth, "PATCH", `/api/templates/${template.id}`, { stages });
      expect(rejected.status).toBe(400);
      expect(await errorCode(rejected)).toBe("bad_field");
    }
    const cleared = await json(desk, auth, "PATCH", `/api/templates/${template.id}`, {
      stages: [agentStage("推送", 0, { maxConcurrency: null, concurrencyKey: "   " }), { name: "人", kind: "human_only", position: 1, promptTemplate: "看" }],
    });
    expect(cleared.status).toBe(200);
    expect((await cleared.json() as { template: { stages: Array<{ concurrencyKey: string | null; maxConcurrency: number | null }> } }).template.stages[0]).toMatchObject({
      maxConcurrency: null, concurrencyKey: null,
    });

    const admin = await issueAdmin(desk, auth);
    const tools = await rpc(desk, admin, "tools/list", {});
    const schema = JSON.stringify(stageItem(tools));
    expect(schema).toContain('"maxConcurrency"');
    expect(schema).not.toContain("oneOf");
    expect(schema).not.toContain("anyOf");
    const viaTool = await rpc(desk, admin, "tools/call", {
      name: "update_template",
      arguments: { id: template.id, migrateTasks: false, stages: [agentStage("推送", 0, { concurrencyKey: "push-main" }), { name: "人", kind: "human_only", position: 1, promptTemplate: "看" }] },
    });
    expect(toolTemplate(viaTool).stages?.[0]).toMatchObject({ concurrencyKey: "push-main", maxConcurrency: null });
    const runToken = await stageToken(desk, auth, connection);
    expect((await agentJson(desk, runToken, "PATCH", `/api/agent/v1/templates/${template.id}`, { stages: [agentStage("推送", 0)] })).status).toBe(403);
  });

  it("round-trips a share and still imports a share that omits the new fields", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [agentStage("推送", 0, { maxConcurrency: 2, concurrencyKey: "deploy" })]);
    const exported = await json(fx.desk, fx.auth, "POST", `/api/templates/${templateId}/export`);
    expect(exported.status).toBe(200);
    const share = await exported.json() as { template: { stages: Array<Record<string, unknown>> } };
    expect(share.template.stages[0]).toMatchObject({ maxConcurrency: 2, concurrencyKey: "deploy" });
    const imported = await json(fx.desk, fx.auth, "POST", "/api/templates/import/preview", share);
    expect(imported.status).toBe(200);
    const legacyStage = { ...share.template.stages[0] };
    delete legacyStage.maxConcurrency;
    delete legacyStage.concurrencyKey;
    const legacy = await json(fx.desk, fx.auth, "POST", "/api/templates/import/preview", { ...share, template: { ...share.template, name: "旧包", stages: [legacyStage] } });
    expect(legacy.status).toBe(200);
    const preview = await legacy.json() as { template: Record<string, unknown> };
    const saved = await json(fx.desk, fx.auth, "POST", "/api/templates", { ...preview.template, name: "旧包", catalogConnectionId: catalogConnectionFor(fx.desk.store) });
    expect(saved.status).toBe(201);
    expect((await saved.json() as { template: { stages: Array<{ maxConcurrency: number | null }> } }).template.stages[0]?.maxConcurrency).toBeNull();
  });
});

describe("stage concurrency admission", () => {
  it("starts one agent when the stage limit is 1, even if the project limit is unlimited", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [agentStage("部署", 0, { maxConcurrency: 1 })]);
    const ids = [await makeTask(fx, "甲", templateId), await makeTask(fx, "乙", templateId), await makeTask(fx, "丙", templateId)];
    for (const id of ids) await start(fx, id);
    expect(fx.session.creates).toHaveLength(1);
    expect(fx.desk.store.tasks.getTask(ids[0])).toMatchObject({ workflow_state: "running" });
    expect(fx.desk.store.tasks.getTask(ids[1])?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(ids[2])?.workflow_state).toBe("waiting_slot");
    expect(await slotWait(fx, ids[1])).toMatchObject({ reason: "stage_limit", limit: 1, activeCount: 1, concurrencyKey: null });
    await deliver(fx, ids[0]!);
    expect(fx.session.creates).toHaveLength(2);
    expect(fx.desk.store.tasks.getTask(ids[1])?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(ids[2])?.workflow_state).toBe("waiting_slot");
  });

  it("serializes a shared key across stages and templates, and does not block another project", async () => {
    const fx = await deskOf(0);
    const deploy = await makeTemplate(fx, [agentStage("实现", 0), agentStage("部署", 1, { concurrencyKey: "ship" })]);
    const push = await makeTemplate(fx, [agentStage("推送", 0, { concurrencyKey: "ship", maxConcurrency: 2 })]);
    const first = await makeTask(fx, "先部署", deploy);
    const second = await makeTask(fx, "再推送", push);
    await start(fx, first);
    await deliver(fx, first);
    expect(fx.desk.store.tasks.getTask(first)?.workflow_state).toBe("running");
    const creates = fx.session.creates.length;
    await start(fx, second);
    expect(fx.session.creates).toHaveLength(creates);
    expect(fx.desk.store.tasks.getTask(second)?.workflow_state).toBe("waiting_slot");
    expect(await slotWait(fx, second)).toMatchObject({ reason: "concurrency_key", concurrencyKey: "ship", limit: 1, activeCount: 1 });
    expect(fx.desk.store.collaboration.listActivity(second).some((row) => (
      row.kind === "waiting_slot" && row.body.includes("共享并发键「ship」上限 1 个") && row.body.includes("当前已有 1 个占用")
    ))).toBe(true);

    const other = await otherProject(fx);
    const foreignTemplate = await makeTemplate(fx, [agentStage("推送", 0, { concurrencyKey: "ship" })]);
    const foreign = await makeTask(fx, "别的项目", foreignTemplate, other);
    await start(fx, foreign);
    expect(fx.desk.store.tasks.getTask(foreign)?.workflow_state).toBe("running");
  });

  it("does not let a full single lane block a task on a free stage", async () => {
    const fx = await deskOf(2);
    const lane = await makeTemplate(fx, [agentStage("部署", 0, { maxConcurrency: 1 })]);
    const open = await makeTemplate(fx, [agentStage("开发", 0)]);
    const holder = await makeTask(fx, "占通道", lane);
    const waiter = await makeTask(fx, "等同通道", lane);
    const other = await makeTask(fx, "别的阶段", open);
    await start(fx, holder);
    await start(fx, waiter);
    expect(fx.desk.store.tasks.getTask(waiter)?.workflow_state).toBe("waiting_slot");
    await start(fx, other);
    expect(fx.desk.store.tasks.getTask(other)?.workflow_state).toBe("running");
    expect(fx.session.creates).toHaveLength(2);
  });

  it("releases the lane when the holder stops, is rejected, is closed, or moves out", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [
      agentStage("准备", 0),
      agentStage("部署", 1, { maxConcurrency: 1, defaultRejectPosition: 0 }),
    ]);
    const holder = await makeTask(fx, "占着", templateId);
    const waiter = await makeTask(fx, "等着", templateId);
    await start(fx, holder);
    await deliver(fx, holder);
    await start(fx, waiter);
    await deliver(fx, waiter);
    const stages = fx.desk.store.workflow.listTaskStages(waiter);
    const deploy = stages.find((stage) => stage.name === "部署");
    const prepare = stages.find((stage) => stage.name === "准备");
    const runId = fx.desk.store.tasks.getTask(waiter)?.current_run_id;
    expect(deploy && prepare && runId).toBeTruthy();
    const heldRun = fx.desk.store.tasks.getTask(holder)?.current_run_id;
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${holder}/close`, { reason: "不做了", expectedRunId: heldRun })).status).toBe(200);
    expect(fx.desk.store.tasks.getTask(waiter)?.workflow_state).toBe("running");
    const parked = await makeTask(fx, "打回后", templateId);
    await start(fx, parked);
    await deliver(fx, parked);
    expect(fx.desk.store.tasks.getTask(parked)?.workflow_state).toBe("waiting_slot");
    expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${waiter}/stages/${deploy!.id}/reject`, {
      reason: "重做", expectedRunId: runId, targetStageId: prepare!.id,
    })).status).toBe(200);
    expect(fx.desk.store.tasks.getTask(parked)?.workflow_state).toBe("running");
  });

  it("wakes a waiter when the limit is raised and does not stop a task already running", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [agentStage("部署", 0, { maxConcurrency: 1 })]);
    const holder = await makeTask(fx, "在跑", templateId);
    const waiter = await makeTask(fx, "在等", templateId);
    await start(fx, holder);
    await start(fx, waiter);
    const runId = fx.desk.store.tasks.getTask(holder)!.current_run_id!;
    const source = fx.desk.store.templates.listWorkflowStages(templateId)[0];
    const raising = await json(fx.desk, fx.auth, "PATCH", `/api/templates/${templateId}`, {
      stages: [agentStage("部署", 0, { id: source?.id, maxConcurrency: 2 })],
    });
    expect(raising.status).toBe(200);
    for (const taskId of [holder, waiter]) {
      const preview = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/template-migration/preview`, {});
      expect(preview.status).toBe(200);
      const plan = await preview.json() as { planToken: string; canMigrate: boolean };
      expect(plan.canMigrate).toBe(true);
      const migrated = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/template-migration`, { planToken: plan.planToken });
      expect(migrated.status).toBe(200);
    }
    expect(fx.desk.store.runs.getStageRun(runId)?.status).not.toBe("canceled");
    expect(fx.desk.store.tasks.getTask(holder)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(waiter)?.workflow_state).toBe("running");
  });

  it("does not put the stage limit on a read-only share", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [agentStage("部署", 0, { maxConcurrency: 1, concurrencyKey: "ship" })]);
    const taskId = await makeTask(fx, "分享", templateId);
    await start(fx, taskId);
    const share = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h", includeWorkflow: true });
    expect(share.status).toBe(201);
    const token = (await share.json() as { token: string }).token;
    const view = await fx.desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: token } });
    const text = JSON.stringify(await view.json());
    expect(text).not.toContain("maxConcurrency");
    expect(text).not.toContain("concurrencyKey");
    expect(text).not.toContain("slotWait");
    expect(text).not.toContain("ship");
  });

  it("requeues a running task that moves into a full shared lane and does not preempt when the limit tightens", async () => {
    const fx = await deskOf(0);
    const templateId = await makeTemplate(fx, [agentStage("推送", 0, { concurrencyKey: "ship", maxConcurrency: 2 })]);
    const home = await makeTask(fx, "原项目", templateId);
    const peer = await makeTask(fx, "同伴", templateId);
    await start(fx, home);
    await start(fx, peer);
    expect(fx.session.creates).toHaveLength(2);
    const source = fx.desk.store.templates.listWorkflowStages(templateId)[0];
    expect((await json(fx.desk, fx.auth, "PATCH", `/api/templates/${templateId}`, {
      stages: [agentStage("推送", 0, { id: source?.id, concurrencyKey: "ship", maxConcurrency: 1 })],
    })).status).toBe(200);
    for (const taskId of [home, peer]) {
      const preview = await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/template-migration/preview`, {});
      const plan = await preview.json() as { planToken: string };
      expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/template-migration`, { planToken: plan.planToken })).status).toBe(200);
    }
    expect(fx.desk.store.tasks.getTask(home)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(peer)?.workflow_state).toBe("running");

    const other = await otherProject(fx);
    const occupantId = await makeTask(fx, "对方", templateId, other);
    await start(fx, occupantId);
    const moved = await json(fx.desk, fx.auth, "PATCH", `/api/tasks/${home}`, { projectId: other, keepBoundWorkflow: true });
    expect(moved.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(home)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(occupantId)?.workflow_state).toBe("running");
  });
});

function agentStage(name: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    autoAdvance: extra.autoAdvance ?? true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

async function deskOf(maxConcurrency: number) {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await connect(desk, auth);
  const created = await json(desk, auth, "POST", "/api/projects", {
    name: "通道", maxConcurrency, defaultConnectionId: connection, defaultCwd: "/work/app",
  });
  expect(created.status).toBe(201);
  const project = (await created.json() as { project: { id: string } }).project.id;
  return { desk, auth, session, project, connection };
}

async function otherProject(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string }; connection: string }) {
  const created = await json(fx.desk, fx.auth, "POST", "/api/projects", {
    name: "另一项目", maxConcurrency: 0, defaultConnectionId: fx.connection, defaultCwd: "/work/app",
  });
  expect(created.status).toBe(201);
  return (await created.json() as { project: { id: string } }).project.id;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password: "desk-connection" });
  expect(created.status).toBe(201);
  const id = (await created.json() as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

let createdSeq = 0;

async function makeTemplate(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string } }, stages: unknown[]) {
  const response = await json(fx.desk, fx.auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: catalogConnectionFor(fx.desk.store),
    reuseStageAgent: false,
    stages,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return (await response.json() as { template: { id: string } }).template.id;
}

async function makeTask(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string }; project: string }, title: string, templateId: string, projectId = fx.project) {
  const response = await json(fx.desk, fx.auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const id = (await response.json() as { task: { id: string } }).task.id;
  createdSeq += 1;
  fx.desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, createdSeq)).toISOString(), id);
  return id;
}

async function start(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string } }, taskId: string) {
  expect((await json(fx.desk, fx.auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
}

async function deliver(fx: { desk: OpenedFolio }, taskId: string) {
  const runId = fx.desk.store.tasks.getTask(taskId)?.current_run_id;
  if (!runId) throw new Error(`missing run for ${taskId}`);
  await fx.desk.engine.deliverStage(taskId, runId, { kind: "human", name: "验收人" }, { summary: "交付" });
  await fx.desk.bridge.drain();
}

async function slotWait(fx: { desk: OpenedFolio; auth: { cookie: string; csrf: string } }, taskId: string) {
  const response = await json(fx.desk, fx.auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return (await response.json() as { slotWait: { reason: string; limit: number | null; concurrencyKey: string | null; activeCount: number } | null }).slotWait;
}

async function stageToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connection: string) {
  const project = await json(desk, auth, "POST", "/api/projects", { name: "令牌", maxConcurrency: 0, defaultConnectionId: connection, defaultCwd: "/work/app" });
  const projectId = (await project.json() as { project: { id: string } }).project.id;
  const templateId = await makeTemplate({ desk, auth }, [agentStage("实现", 0)]);
  const taskId = await makeTask({ desk, auth, project: projectId }, "令牌任务", templateId);
  await start({ desk, auth }, taskId);
  return bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

async function rpc(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return response.json() as Promise<unknown>;
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return (await response.json() as { secret: string }).secret;
}

async function errorCode(response: Response) {
  return (await response.json() as { error?: { code?: string } }).error?.code;
}

function stageItem(body: unknown): unknown {
  if (!body || typeof body !== "object" || !("result" in body)) return null;
  const result = body.result;
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) return null;
  const tool = result.tools.find((item) => item && typeof item === "object" && "name" in item && item.name === "create_template");
  if (!tool || typeof tool !== "object" || !("inputSchema" in tool)) return null;
  return tool.inputSchema;
}

function toolTemplate(body: unknown): { stages?: Array<{ concurrencyKey?: string | null; maxConcurrency?: number | null }> } {
  if (!body || typeof body !== "object" || !("result" in body)) return {};
  const result = body.result;
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return {};
  const first = result.content[0];
  const text = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : "";
  if (!text) return {};
  return (JSON.parse(text) as { template?: { stages?: Array<{ concurrencyKey?: string | null; maxConcurrency?: number | null }> } }).template ?? {};
}

