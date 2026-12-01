import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { extendedTools } from "../cli/mcp-tools.js";
import { DeskStore, STANDARD_TEMPLATE_ID } from "../server/db.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import type { OpenConfig } from "../server/paseo/official.js";
import { presentTemplate } from "../server/present.js";
import { authed, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("template catalog connection", () => {
  it("adds catalog_connection_id on an old database and keeps existing templates unset", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-catalog-migrate-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE workflow_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '', 't0', 't0')").run();
    raw.close();

    const store = new DeskStore(file);
    const row = store.getWorkflowTemplate("tpl_old");
    expect(row?.catalog_connection_id).toBeNull();
    expect(presentTemplate(store, row!).catalogConnectionId).toBeNull();
    store.close();

    const again = new DeskStore(file);
    expect(again.getWorkflowTemplate("tpl_old")?.catalog_connection_id).toBeNull();
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("requires a real host on the human API when the template has an agent stage", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const remote = await connect(desk, auth, "连接 B");

    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "记住宿主机",
      catalogConnectionId: mac,
      stages: [agentStage("需求定口径与写规格", 0), humanStage("人工验收", 1)],
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as TemplateBody;
    expect(createdBody.template.catalogConnectionId).toBe(mac);
    expect(createdBody.template.stages.map((stage) => stage.connectionId)).toEqual([null, null]);

    const missing = await json(desk, auth, "POST", "/api/templates", {
      name: "没选宿主机",
      stages: [agentStage("开发", 0)],
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("catalog_connection_required");

    const humanOnly = await json(desk, auth, "POST", "/api/templates", {
      name: "只等人",
      stages: [humanStage("验收", 0)],
    });
    expect(humanOnly.status).toBe(201);
    expect(((await humanOnly.json()) as TemplateBody).template.catalogConnectionId).toBeNull();

    const delayOnly = await json(desk, auth, "POST", "/api/templates", {
      name: "只等时",
      stages: [{ name: "等一会", kind: "delay", position: 0, delaySeconds: 60 }],
    });
    expect(delayOnly.status).toBe(201);
    expect(((await delayOnly.json()) as TemplateBody).template.catalogConnectionId).toBeNull();

    for (const catalogConnectionId of [null, "", "con_missing", 12]) {
      const bad = await json(desk, auth, "POST", "/api/templates", {
        name: "坏宿主机",
        catalogConnectionId,
        stages: [humanStage("验收", 0)],
      });
      expect(bad.status, JSON.stringify(catalogConnectionId)).toBe(400);
      expect((await bad.json()).error).toMatchObject({
        code: "bad_catalog_connection",
        message: "模型目录宿主机不存在或格式不对。",
      });
    }

    const renamed = await json(desk, auth, "PATCH", `/api/templates/${createdBody.template.id}`, {
      catalogConnectionId: remote,
    });
    expect(renamed.status).toBe(200);
    const renamedBody = await renamed.json() as TemplateBody;
    expect(renamedBody.template.catalogConnectionId).toBe(remote);
    expect(renamedBody.template.stages.every((stage) => stage.connectionId === null)).toBe(true);

    const stagesOnly = await json(desk, auth, "PATCH", `/api/templates/${createdBody.template.id}`, {
      stages: [agentStage("需求定口径与写规格", 0), humanStage("人工验收", 1)],
    });
    expect(stagesOnly.status).toBe(200);
    expect(((await stagesOnly.json()) as TemplateBody).template.catalogConnectionId).toBe(remote);

    const other = await json(desk, auth, "POST", "/api/templates", {
      name: "另一份",
      catalogConnectionId: mac,
      stages: [agentStage("开发", 0)],
    });
    expect(other.status).toBe(201);
    const otherId = ((await other.json()) as TemplateBody).template.id;
    const listed = await json(desk, auth, "GET", "/api/templates");
    const templates = ((await listed.json()) as { templates: TemplateBody["template"][] }).templates;
    expect(templates.find((item) => item.id === createdBody.template.id)?.catalogConnectionId).toBe(remote);
    expect(templates.find((item) => item.id === otherId)?.catalogConnectionId).toBe(mac);
  });

  it("rejects a name-only save of an old agent template until a host is chosen, and does not write", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const now = "2026-11-27T00:00:00.000Z";
    desk.store.insertWorkflowTemplate({
      id: "tpl_legacy",
      name: "旧流程",
      description: "未选",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    }, [{
      position: 0,
      name: "开发",
      kind: "agent",
      prompt_template: "别动",
      connection_id: null,
      cwd: null,
      provider: "omp/viate/grok-4.7",
      mode_id: null,
      thinking_option_id: null,
      model_candidates_json: JSON.stringify([{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }]),
      isolate_workspace: 0,
      delay_seconds: null,
      wait_until: null,
      wait_until_time: null,
      wait_timezone: null,
      auto_advance: 1,
      default_reject_position: null,
      allow_agent_edit_task: 0,
    }]);

    const rejected = await json(desk, auth, "PATCH", "/api/templates/tpl_legacy", { name: "只改名字" });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error.code).toBe("catalog_connection_required");
    expect(desk.store.getWorkflowTemplate("tpl_legacy")).toMatchObject({ name: "旧流程", updated_at: now, catalog_connection_id: null });
    expect(desk.store.listWorkflowStages("tpl_legacy")[0]?.prompt_template).toBe("别动");

    const saved = await json(desk, auth, "PATCH", "/api/templates/tpl_legacy", {
      name: "只改名字",
      catalogConnectionId: mac,
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as TemplateBody).template).toMatchObject({
      name: "只改名字",
      catalogConnectionId: mac,
    });
  });

  it("clears only the templates that pointed at a deleted connection", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const remote = await connect(desk, auth, "连接 B");
    const dropped = await json(desk, auth, "POST", "/api/templates", {
      name: "会被清空",
      catalogConnectionId: remote,
      stages: [agentStage("开发", 0)],
    });
    const kept = await json(desk, auth, "POST", "/api/templates", {
      name: "留下",
      catalogConnectionId: mac,
      stages: [agentStage("审查", 0)],
    });
    const droppedId = ((await dropped.json()) as TemplateBody).template.id;
    const keptId = ((await kept.json()) as TemplateBody).template.id;

    expect((await json(desk, auth, "DELETE", `/api/connections/${remote}`)).status).toBe(200);
    expect(desk.store.getWorkflowTemplate(droppedId)?.catalog_connection_id).toBeNull();
    expect(desk.store.getWorkflowTemplate(keptId)?.catalog_connection_id).toBe(mac);

    const again = await json(desk, auth, "PATCH", `/api/templates/${droppedId}`, { catalogConnectionId: mac });
    expect(again.status).toBe(200);
    expect(((await again.json()) as TemplateBody).template.catalogConnectionId).toBe(mac);
  });

  it("leaves seed-defaults null until a person saves a host, and does not overwrite that choice", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const seeded = await json(desk, auth, "POST", "/api/templates/seed-defaults", {});
    expect(seeded.status).toBe(201);
    const seededBody = await seeded.json() as TemplateBody & { created: boolean };
    expect(seededBody.created).toBe(true);
    expect(seededBody.template.id).toBe(STANDARD_TEMPLATE_ID);
    expect(seededBody.template.catalogConnectionId).toBeNull();
    const before = desk.store.getWorkflowTemplate(STANDARD_TEMPLATE_ID);

    const blocked = await json(desk, auth, "PATCH", `/api/templates/${STANDARD_TEMPLATE_ID}`, { name: "改预设" });
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).error.code).toBe("catalog_connection_required");
    expect(desk.store.getWorkflowTemplate(STANDARD_TEMPLATE_ID)).toMatchObject({
      name: before?.name,
      updated_at: before?.updated_at,
      catalog_connection_id: null,
    });

    const chosen = await json(desk, auth, "PATCH", `/api/templates/${STANDARD_TEMPLATE_ID}`, { catalogConnectionId: mac });
    expect(chosen.status).toBe(200);
    const again = await json(desk, auth, "POST", "/api/templates/seed-defaults", {});
    expect(again.status).toBe(200);
    const againBody = await again.json() as TemplateBody & { created: boolean };
    expect(againBody.created).toBe(false);
    expect(againBody.template.catalogConnectionId).toBe(mac);

    const adminDesk = await boot();
    const adminAuth = await login(adminDesk.app, adminDesk.passphrase);
    const admin = await issueAdmin(adminDesk, adminAuth);
    const adminSeed = await agentJson(adminDesk, admin, "POST", "/api/agent/v1/templates/seed-defaults");
    expect(adminSeed.status).toBe(201);
    expect(((await adminSeed.json()) as TemplateBody).template.catalogConnectionId).toBeNull();
  });

  it("lets the agent admin omit the host, and rejects null or an unknown id when one is sent", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const admin = await issueAdmin(desk, auth);

    const created = await agentJson(desk, admin, "POST", "/api/agent/v1/templates", {
      name: "代理新建",
      stages: [agentStage("开发", 0)],
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as TemplateBody;
    expect(createdBody.template.catalogConnectionId).toBeNull();

    const renamed = await agentJson(desk, admin, "PATCH", `/api/agent/v1/templates/${createdBody.template.id}`, { name: "只改名字" });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as TemplateBody).template).toMatchObject({ name: "只改名字", catalogConnectionId: null });

    const explicitNull = await agentJson(desk, admin, "PATCH", `/api/agent/v1/templates/${createdBody.template.id}`, { catalogConnectionId: null });
    expect(explicitNull.status).toBe(400);
    expect((await explicitNull.json()).error.code).toBe("bad_catalog_connection");
    expect(desk.store.getWorkflowTemplate(createdBody.template.id)?.catalog_connection_id).toBeNull();

    const missing = await agentJson(desk, admin, "PATCH", `/api/agent/v1/templates/${createdBody.template.id}`, { catalogConnectionId: "con_missing" });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("bad_catalog_connection");

    const saved = await agentJson(desk, admin, "PATCH", `/api/agent/v1/templates/${createdBody.template.id}`, { catalogConnectionId: mac });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as TemplateBody).template.catalogConnectionId).toBe(mac);

    const listed = await rpc(desk, admin, 1, "tools/list", {});
    const tools = listed.body.result?.tools ?? [];
    for (const name of ["create_template", "update_template"]) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema?.properties as Record<string, { type?: string; description?: string }> | undefined;
      expect(schema?.catalogConnectionId).toEqual({
        type: "string",
        description: "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null",
      });
    }
    const fallback = Object.fromEntries(extendedTools.map((tool) => [tool.name, tool.inputSchema.properties]));
    expect(fallback.create_template).toMatchObject({
      catalogConnectionId: { type: "string", description: "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null" },
    });
    expect(fallback.update_template).toMatchObject({
      catalogConnectionId: { type: "string", description: "模型目录宿主机连接 id，只决定模板编辑页从哪台宿主机拉模型目录，不影响运行时连接；不接受 null" },
    });

    const viaTool = await rpc(desk, admin, 2, "tools/call", {
      name: "create_template",
      arguments: { name: "MCP 新建", stages: [agentStage("开发", 0)] },
    });
    expect(toolFailed(viaTool.body)).toBe(false);
    const viaBody = toolJson(viaTool.body) as { template?: { id?: string; catalogConnectionId?: string | null } };
    expect(viaBody.template?.catalogConnectionId).toBeNull();

    const toolRename = await rpc(desk, admin, 3, "tools/call", {
      name: "update_template",
      arguments: { id: viaBody.template?.id, name: "MCP 改名" },
    });
    expect(toolFailed(toolRename.body)).toBe(false);
    expect((toolJson(toolRename.body) as { template?: { catalogConnectionId?: string | null; name?: string } }).template).toMatchObject({
      name: "MCP 改名",
      catalogConnectionId: null,
    });

    const toolNull = await rpc(desk, admin, 4, "tools/call", {
      name: "update_template",
      arguments: { id: viaBody.template?.id, catalogConnectionId: null },
    });
    expect(toolStatus(toolNull.body)).toBe(400);
    expect(toolJson(toolNull.body)).toMatchObject({ code: "bad_catalog_connection" });

    const toolMissing = await rpc(desk, admin, 5, "tools/call", {
      name: "update_template",
      arguments: { id: viaBody.template?.id, catalogConnectionId: "con_missing" },
    });
    expect(toolStatus(toolMissing.body)).toBe(400);
    expect(toolJson(toolMissing.body)).toMatchObject({ code: "bad_catalog_connection" });

    const toolSaved = await rpc(desk, admin, 6, "tools/call", {
      name: "update_template",
      arguments: { id: viaBody.template?.id, catalogConnectionId: mac },
    });
    expect(toolFailed(toolSaved.body)).toBe(false);
    expect((toolJson(toolSaved.body) as { template?: { catalogConnectionId?: string | null } }).template?.catalogConnectionId).toBe(mac);
  });

  it("starts the agent on the project default connection, not the catalog host", async () => {
    const sessions = new Map<string, FakeSession>();
    const root = await mkdtemp(path.join(tmpdir(), "folio-catalog-runtime-"));
    const dataDir = path.join(root, "desk");
    const desk = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      {
        opener: (config: OpenConfig) => {
          const id = config.clientId.replace(/^folio-(?:watch|test|catalog)-/, "");
          const existing = sessions.get(id);
          if (existing) return existing;
          const session = new FakeSession();
          session.holdWaits = true;
          sessions.set(id, session);
          return session;
        },
        waitTimeoutMs: 30,
      },
    );
    opened.push({ root, close: () => desk.close() });
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    const auth = await login(desk.app, passphrase);
    const mac = await connect(desk, auth, "Mac 本机", true);
    const remote = await connect(desk, auth, "连接 B", true);
    const project = await json(desk, auth, "POST", "/api/projects", {
      name: "Folio",
      defaultConnectionId: mac,
      defaultCwd: "/work/folio",
    });
    expect(project.status).toBe(201);
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const template = await json(desk, auth, "POST", "/api/templates", {
      name: "目录在另一台",
      catalogConnectionId: remote,
      stages: [agentStage("开发实现", 0)],
    });
    expect(template.status).toBe(201);
    const templateId = ((await template.json()) as TemplateBody).template.id;
    const task = await json(desk, auth, "POST", "/api/tasks", {
      projectId,
      title: "跑在 Mac",
      templateId,
    });
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    expect(sessions.get(mac)?.creates).toHaveLength(1);
    expect(sessions.get(remote)?.creates ?? []).toHaveLength(0);
    const detail = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
    const runs = ((await detail.json()) as { runs: Array<{ connectionId: string | null }> }).runs;
    expect(runs.map((run) => run.connectionId)).toEqual([mac]);
    expect(desk.store.listWorkflowStages(templateId).every((stage) => stage.connection_id === null)).toBe(true);
    expect(desk.store.getWorkflowTemplate(templateId)?.catalog_connection_id).toBe(remote);
  });

  it("starts the agent on the stage override, ahead of the project default and the catalog host", async () => {
    const sessions = new Map<string, FakeSession>();
    const root = await mkdtemp(path.join(tmpdir(), "folio-catalog-override-"));
    const dataDir = path.join(root, "desk");
    const desk = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      {
        opener: (config: OpenConfig) => {
          const id = config.clientId.replace(/^folio-(?:watch|test|catalog)-/, "");
          const existing = sessions.get(id);
          if (existing) return existing;
          const session = new FakeSession();
          session.holdWaits = true;
          sessions.set(id, session);
          return session;
        },
        waitTimeoutMs: 30,
      },
    );
    opened.push({ root, close: () => desk.close() });
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    const auth = await login(desk.app, passphrase);
    const mac = await connect(desk, auth, "Mac 本机", true);
    const remote = await connect(desk, auth, "连接 B", true);
    const override = await connect(desk, auth, "阶段覆写", true);
    const project = await json(desk, auth, "POST", "/api/projects", {
      name: "Folio",
      defaultConnectionId: mac,
      defaultCwd: "/work/folio",
    });
    expect(project.status).toBe(201);
    const projectId = ((await project.json()) as { project: { id: string } }).project.id;
    const template = await json(desk, auth, "POST", "/api/templates", {
      name: "阶段覆写优先",
      catalogConnectionId: remote,
      stages: [{ ...agentStage("开发实现", 0), connectionId: override }],
    });
    expect(template.status).toBe(201);
    const body = (await template.json()) as TemplateBody;
    expect(body.template.stages.map((stage) => stage.connectionId)).toEqual([override]);
    expect(body.template.catalogConnectionId).toBe(remote);
    const task = await json(desk, auth, "POST", "/api/tasks", {
      projectId,
      title: "跑在覆写连接",
      templateId: body.template.id,
    });
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { task: { id: string } }).task.id;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(sessions.get(override)?.creates).toHaveLength(1);
    expect(sessions.get(mac)?.creates ?? []).toHaveLength(0);
    expect(sessions.get(remote)?.creates ?? []).toHaveLength(0);
    const detail = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
    const runs = ((await detail.json()) as { runs: Array<{ connectionId: string | null }> }).runs;
    expect(runs.map((run) => run.connectionId)).toEqual([override]);
  });

  it("rejects a catalog host write without csrf, and rejects a non-admin agent token", async () => {
    const desk = await boot();
    const auth = await login(desk.app, desk.passphrase);
    const mac = await connect(desk, auth, "Mac 本机");
    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "权限",
      catalogConnectionId: mac,
      stages: [humanStage("验收", 0)],
    });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as TemplateBody).template.id;
    const missingCsrf = await desk.app.request(`http://localhost/api/templates/${id}`, {
      method: "PATCH",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ catalogConnectionId: mac }),
    });
    expect(missingCsrf.status).toBe(403);
    expect(((await missingCsrf.json()) as { error?: { code?: string } }).error?.code).toBe("csrf");
    const listed = await json(desk, auth, "GET", "/api/templates");
    const templates = ((await listed.json()) as { templates: TemplateBody["template"][] }).templates;
    expect(templates.find((item) => item.id === id)?.catalogConnectionId).toBe(mac);

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    expect(identity.status).toBe(201);
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const token = await json(desk, auth, "POST", "/api/tokens", {
      agentKey,
      name: "工人",
      scope: "task_worker",
      canApproveHumanStages: false,
    });
    expect(token.status).toBe(201);
    const worker = ((await token.json()) as { secret: string }).secret;
    const denied = await agentJson(desk, worker, "PATCH", `/api/agent/v1/templates/${id}`, { catalogConnectionId: mac });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error?: { code?: string } }).error?.code).toBe("admin_required");
    const again = await json(desk, auth, "GET", "/api/templates");
    const after = ((await again.json()) as { templates: TemplateBody["template"][] }).templates;
    expect(after.find((item) => item.id === id)?.catalogConnectionId).toBe(mac);
  });
});

type TemplateBody = {
  template: {
    id: string;
    name: string;
    catalogConnectionId: string | null;
    stages: Array<{ connectionId: string | null }>;
  };
};

function agentStage(name: string, position: number) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: "",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
  };
}

function humanStage(name: string, position: number) {
  return { name, kind: "human_only" as const, position, promptTemplate: "" };
}

async function boot(): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-catalog-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    { opener: () => new FakeSession(), waitTimeoutMs: 30 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, watch = false): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  if (watch) expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function issueAdmin(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "管家" });
  expect(identity.status).toBe(201);
  const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
  const token = await json(desk, auth, "POST", "/api/tokens", {
    agentKey,
    name: "管家",
    scope: "admin",
    canApproveHumanStages: false,
  });
  expect(token.status).toBe(201);
  return ((await token.json()) as { secret: string }).secret;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agentJson(desk: OpenedDesk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

type RpcBody = {
  result?: {
    tools?: Array<{ name: string; inputSchema?: { properties?: unknown } }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number };
};

async function rpc(desk: OpenedDesk, token: string, id: number, method: string, params: unknown): Promise<{ body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { body: (await response.json()) as RpcBody };
}

function toolJson(body: RpcBody): unknown {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as unknown;
}

function toolFailed(body: RpcBody): boolean {
  return body.result?.isError === true || body.error != null;
}

function toolStatus(body: RpcBody): number {
  if (!body.result?.isError) return 200;
  const parsed = toolJson(body) as { status?: number };
  return typeof parsed.status === "number" ? parsed.status : 500;
}
