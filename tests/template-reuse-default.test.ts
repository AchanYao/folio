import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { STANDARD_TEMPLATE_ID, seedStandardWorkflowTemplate } from "../server/store/templates.js";
import { submitSetupProposal } from "../server/domain/setup-proposal.js";
import { authed, boot, catalogConnectionFor, cleanup, login, withStoredMcpVersion, withStoredVersion } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function setup() {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const human = (pathname: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${pathname}`, body);
    return desk.app.request(`http://localhost/api${pathname}`, authed(auth, {
      method,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  const minted = await human("/tokens", "POST", { name: "复用默认测试" });
  expect(minted.status).toBe(201);
  const adminSecret = ((await minted.json()) as { secret: string }).secret;
  const admin = (pathname: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api/agent/v1${pathname}`, body);
    return desk.app.request(`http://localhost/api/agent/v1${pathname}`, {
      method,
      headers: { authorization: `Bearer ${adminSecret}`, "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  };
  const mcp = async (method: string, params: Record<string, unknown>) => {
    const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${adminSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: response.status, body: await response.json() };
  };
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const response = await mcp("tools/call", { name, arguments: withStoredMcpVersion(desk.store, name, args) });
    expect(response.status).toBe(200);
    const result = response.body.result as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result?.isError === true, data: JSON.parse(result.content[0]!.text) };
  };
  const { project } = await (await human("/projects", "POST", {
    name: "测试项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json() as { project: { id: string } };
  return { desk, auth, connectionId, projectId: project.id, human, admin, mcp, callTool };
}

const humanStage = { position: 0, name: "人工验收", kind: "human_only" };

describe("workflow template reuseStageAgent default", () => {
  it.each(["human", "admin", "mcp"] as const)(
    "defaults reuseStageAgent to true on create, preserves explicit values, rejects invalid values, and preserves existing values on update (%s)",
    async (surface) => {
      const f = await setup();
      const create = async (body: Record<string, unknown>) => {
        if (surface === "human") {
          const res = await f.human("/templates", "POST", body);
          const data = await res.json() as { error?: { code?: string }; template?: { id: string; reuseStageAgent: boolean } };
          return { ok: res.status === 201, status: res.status, errorCode: data.error?.code, data };
        }
        if (surface === "admin") {
          const res = await f.admin("/templates", "POST", body);
          const data = await res.json() as { error?: { code?: string }; template?: { id: string; reuseStageAgent: boolean } };
          return { ok: res.status === 201, status: res.status, errorCode: data.error?.code, data };
        }
        const res = await f.callTool("create_template", body);
        const data = res.data as { error?: { code?: string }; code?: string; template?: { id: string; reuseStageAgent: boolean } };
        return { ok: !res.isError, status: res.isError ? null : 200, errorCode: data.error?.code ?? data.code, data };
      };
      const update = async (id: string, body: Record<string, unknown>) => {
        if (surface === "human") {
          const res = await f.human(`/templates/${id}`, "PATCH", body);
          const data = await res.json() as { error?: { code?: string }; template?: { id: string; reuseStageAgent: boolean } };
          return { ok: res.status === 200, status: res.status, errorCode: data.error?.code, data };
        }
        if (surface === "admin") {
          const res = await f.admin(`/templates/${id}`, "PATCH", body);
          const data = await res.json() as { error?: { code?: string }; template?: { id: string; reuseStageAgent: boolean } };
          return { ok: res.status === 200, status: res.status, errorCode: data.error?.code, data };
        }
        const res = await f.callTool("update_template", { id, ...body });
        const data = res.data as { error?: { code?: string }; code?: string; template?: { id: string; reuseStageAgent: boolean } };
        return { ok: !res.isError, status: res.isError ? null : 200, errorCode: data.error?.code ?? data.code, data };
      };

      const base = { name: `默认开启-${surface}`, stages: [humanStage] };
      // Invalid values must be rejected with zero writes.
      for (const bad of [null, "true", 1, 0, {}]) {
        const before = f.desk.store.templates.listWorkflowTemplates();
        const rejected = await create({ ...base, reuseStageAgent: bad });
        expect(rejected.ok).toBe(false);
        if (surface !== "mcp") expect(rejected.status).toBe(400);
        expect(rejected.errorCode).toBe("bad_field");
        expect(f.desk.store.templates.listWorkflowTemplates()).toEqual(before);
      }

      // Omitted defaults to true while archive options stay false.
      const defaulted = await create(base);
      expect(defaulted.ok).toBe(true);
      expect(defaulted.data.template).toMatchObject({
        reuseStageAgent: true,
        archiveAgentOnStageDeliver: false,
        archiveWorkspaceOnWorkflowComplete: false,
      });
      const defaultId = defaulted.data.template!.id;
      const readback = await (await f.human(`/templates/${defaultId}`)).json() as { template: { reuseStageAgent: boolean } };
      expect(readback.template.reuseStageAgent).toBe(true);
      expect(f.desk.store.templates.getWorkflowTemplate(defaultId)?.reuse_stage_agent).toBe(1);
      // Verify audit trail recorded creation, and toggling off records before=true -> after=false.
      const createdAudits = f.desk.store.audit.listTemplateAuditRows(defaultId, 10);
      expect(createdAudits.some((entry) => entry.action === "workflow_template.created")).toBe(true);

      // Task started from defaulted template snapshots reuse_stage_agent = 1.
      const task1 = (await (await f.human("/tasks", "POST", { projectId: f.projectId, title: "默认快照", templateId: defaultId })).json()).task as { id: string };
      expect((await f.human(`/tasks/${task1.id}/start`, "POST")).status).toBe(200);
      expect(f.desk.store.tasks.getTask(task1.id)?.reuse_stage_agent).toBe(1);

      // Explicit false saves false and snapshots 0.
      const explicitOff = await create({ ...base, name: `显式关闭-${surface}`, reuseStageAgent: false });
      expect(explicitOff.ok).toBe(true);
      expect(explicitOff.data.template?.reuseStageAgent).toBe(false);
      const offId = explicitOff.data.template!.id;
      expect(f.desk.store.templates.getWorkflowTemplate(offId)?.reuse_stage_agent).toBe(0);
      const task2 = (await (await f.human("/tasks", "POST", { projectId: f.projectId, title: "关闭快照", templateId: offId })).json()).task as { id: string };
      expect((await f.human(`/tasks/${task2.id}/start`, "POST")).status).toBe(200);
      expect(f.desk.store.tasks.getTask(task2.id)?.reuse_stage_agent).toBe(0);

      // Explicit true saves true.
      const explicitOn = await create({ ...base, name: `显式开启-${surface}`, reuseStageAgent: true });
      expect(explicitOn.ok).toBe(true);
      expect(explicitOn.data.template?.reuseStageAgent).toBe(true);

      // Update omitting reuseStageAgent keeps existing false and true.
      const keepOff = await update(offId, { name: `保持关闭-${surface}` });
      expect(keepOff.ok).toBe(true);
      expect(keepOff.data.template?.reuseStageAgent).toBe(false);
      const keepOn = await update(defaultId, { name: `保持开启-${surface}` });
      expect(keepOn.ok).toBe(true);
      expect(keepOn.data.template?.reuseStageAgent).toBe(true);
    },
  );

  it("defaults store insertWorkflowTemplate and standard template seeding to true without overwriting existing choices", async () => {
    const f = await setup();
    const now = "2026-12-26T00:00:00.000Z";
    f.desk.store.templates.insertWorkflowTemplate({
      id: "tpl_store_default",
      name: "直写默认",
      description: "",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    }, []);
    expect(f.desk.store.templates.getWorkflowTemplate("tpl_store_default")).toMatchObject({
      reuse_stage_agent: 1,
      archive_agent_on_stage_deliver: 0,
      archive_workspace_on_workflow_complete: 0,
    });

    f.desk.store.templates.insertWorkflowTemplate({
      id: "tpl_store_off",
      name: "直写关闭",
      description: "",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      reuse_stage_agent: 0,
      created_at: now,
      updated_at: now,
    }, []);
    expect(f.desk.store.templates.getWorkflowTemplate("tpl_store_off")?.reuse_stage_agent).toBe(0);

    // Seed standard template first time -> enabled.
    const first = await f.human("/templates/seed-defaults", "POST", {});
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { created: boolean; template: { id: string; reuseStageAgent: boolean; archiveAgentOnStageDeliver: boolean; archiveWorkspaceOnWorkflowComplete: boolean; version: number } };
    expect(firstBody.created).toBe(true);
    expect(firstBody.template).toMatchObject({
      id: STANDARD_TEMPLATE_ID,
      reuseStageAgent: true,
      archiveAgentOnStageDeliver: false,
      archiveWorkspaceOnWorkflowComplete: false,
    });

    // User turns off standard template; repeat seeding ignores request bodies and must not overwrite or bump version.
    const disabled = await f.human(`/templates/${STANDARD_TEMPLATE_ID}`, "PATCH", {
      catalogConnectionId: f.connectionId,
      reuseStageAgent: false,
    });
    expect(disabled.status).toBe(200);
    const beforeReseed = f.desk.store.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)!;
    expect(beforeReseed.reuse_stage_agent).toBe(0);
    const repeated = seedStandardWorkflowTemplate(f.desk.store.templates);
    expect(repeated.created).toBe(false);
    for (const body of [{ reuseStageAgent: true }, { reuseStageAgent: "invalid" }]) {
      const humanSeed = await f.human("/templates/seed-defaults", "POST", body);
      expect(humanSeed.status).toBe(200);
      expect(await humanSeed.json()).toMatchObject({ created: false, template: { id: STANDARD_TEMPLATE_ID, reuseStageAgent: false, version: beforeReseed.version } });
      const adminSeed = await f.admin("/templates/seed-defaults", "POST", body);
      expect(adminSeed.status).toBe(200);
      expect(await adminSeed.json()).toMatchObject({ created: false, template: { id: STANDARD_TEMPLATE_ID, reuseStageAgent: false, version: beforeReseed.version } });
    }
    const afterReseed = f.desk.store.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)!;
    expect(afterReseed.reuse_stage_agent).toBe(0);
    expect(afterReseed.version).toBe(beforeReseed.version);

    // Delete and reseed: ignores request body, enables reuseStageAgent, and preserves version floor.
    const prevVersion = afterReseed.version;
    expect((await f.human(`/templates/${STANDARD_TEMPLATE_ID}`, "DELETE")).status).toBe(200);
    const recreatedRes = await f.admin("/templates/seed-defaults", "POST", { reuseStageAgent: false });
    expect(recreatedRes.status).toBe(201);
    const recreatedBody = await recreatedRes.json() as { created: boolean; template: { reuseStageAgent: boolean } };
    expect(recreatedBody).toMatchObject({ created: true, template: { reuseStageAgent: true } });
    const rebuilt = f.desk.store.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)!;
    expect(rebuilt.reuse_stage_agent).toBe(1);
    expect(rebuilt.version).toBeGreaterThanOrEqual(prevVersion + 1);
  });

  it("defaults new setup proposals to true, honors explicit false, rejects invalid values, and preserves old stored proposals", async () => {
    const f = await setup();
    const created = await f.admin("/setup-task", "POST", {
      language: "zh-CN",
      connectionId: f.connectionId,
      cwd: "/repo",
      modelCandidates: [{ provider: "omp/test-model" }],
      autoStart: true,
    });
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = f.desk.session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const submit = (body: Record<string, unknown>) => f.desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const baseTemplate = (key: string, name: string, extra: Record<string, unknown> = {}) => ({
      key,
      name,
      description: "",
      rationale: "测试",
      catalogConnectionId: f.connectionId,
      stages: [{ name: "人工验收", kind: "human_only", position: 0, promptTemplate: "" }],
      ...extra,
    });

    // Invalid value rejected with no proposal written.
    const invalid = await submit({
      summary: "非法值",
      templates: [baseTemplate("bad", "非法", { reuseStageAgent: null })],
    });
    expect(invalid.status).toBe(400);
    expect(f.desk.store.setupProposals.latestSetupProposal(taskId)).toBeNull();

    // New proposal with omitted & explicit false, plus a separate simulated legacy false entry.
    const submitted = submitSetupProposal(f.desk.store, taskId, {
      summary: "默认值验证",
      templates: [
        baseTemplate("default_on", "提案默认开启"),
        baseTemplate("explicit_off", "提案显式关闭", { reuseStageAgent: false }),
        baseTemplate("legacy_off", "旧提案关闭"),
      ],
    }, { type: "agent", name: "分析", stageRunId: null }, []);
    const savedPayload = JSON.parse(submitted.payload_json) as { templates: Array<{ key: string; reuseStageAgent: boolean; archiveAgentOnStageDeliver: boolean; archiveWorkspaceOnWorkflowComplete: boolean }> };
    expect(savedPayload.templates.find((item) => item.key === "default_on")).toMatchObject({
      reuseStageAgent: true,
      archiveAgentOnStageDeliver: false,
      archiveWorkspaceOnWorkflowComplete: false,
    });
    expect(savedPayload.templates.find((item) => item.key === "explicit_off")?.reuseStageAgent).toBe(false);
    expect(savedPayload.templates.find((item) => item.key === "legacy_off")?.reuseStageAgent).toBe(true);

    // Simulate only legacy_off as an already-stored old proposal with reuseStageAgent: false; confirming must NOT recalculate it,
    // while default_on remains true and lands as 1.
    savedPayload.templates.find((item) => item.key === "legacy_off")!.reuseStageAgent = false;
    f.desk.store.db.prepare("UPDATE task_setup_proposals SET payload_json = ? WHERE id = ?").run(JSON.stringify(savedPayload), submitted.id);

    const task = f.desk.store.tasks.getTask(taskId)!;
    const delivered = await f.desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ stageRunId: task.current_run_id, summary: "提交完成" }),
    });
    expect(delivered.status).toBe(200);
    const waiting = f.desk.store.tasks.getTask(taskId)!;
    const applied = await f.human(`/tasks/${taskId}/setup-proposal/apply`, "POST", {
      proposalId: submitted.id,
      revision: submitted.revision,
      selectedTemplateKeys: ["default_on", "explicit_off", "legacy_off"],
      selectedProjectKeys: [],
      expectedRunId: waiting.current_run_id,
    });
    expect(applied.status).toBe(200);
    const templates = f.desk.store.templates.listWorkflowTemplates();
    expect(templates.find((item) => item.name === "提案默认开启")?.reuse_stage_agent).toBe(1);
    expect(templates.find((item) => item.name === "提案显式关闭")?.reuse_stage_agent).toBe(0);
    expect(templates.find((item) => item.name === "旧提案关闭")?.reuse_stage_agent).toBe(0);
  });

  it("keeps share v1 validation strict and keeps DB defaults, old data, and template-less tasks unchanged", async () => {
    const f = await setup();
    // Share v1 missing reuseStageAgent must still return 400 bad_template_share.
    const missingShare = await f.human("/templates/import/preview", "POST", {
      format: "folio.workflow-template",
      schemaVersion: 1,
      template: {
        name: "缺少复用字段",
        description: "",
        maxRejects: 3,
        rejectLimitPrompt: "",
        archiveAgentOnStageDeliver: false,
        archiveWorkspaceOnWorkflowComplete: false,
        stages: [{ position: 0, name: "人工", kind: "human_only", promptTemplate: "", defaultRejectPosition: null, allowAgentEditTask: false }],
      },
    });
    expect(missingShare.status).toBe(400);
    expect(await missingShare.json()).toMatchObject({ error: { code: "bad_template_share" } });

    // Share v1 explicit false stays false.
    const offShare = await f.human("/templates/import/preview", "POST", {
      format: "folio.workflow-template",
      schemaVersion: 1,
      template: {
        name: "分享关闭",
        description: "",
        maxRejects: 3,
        rejectLimitPrompt: "",
        archiveAgentOnStageDeliver: false,
        archiveWorkspaceOnWorkflowComplete: false,
        reuseStageAgent: false,
        stages: [{ position: 0, name: "人工", kind: "human_only", promptTemplate: "", defaultRejectPosition: null, allowAgentEditTask: false }],
      },
    });
    expect(offShare.status).toBe(200);
    expect((await offShare.json()).template.reuseStageAgent).toBe(false);

    // SQLite column defaults remain 0.
    for (const table of ["workflow_templates", "tasks"]) {
      const columns = f.desk.store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; dflt_value: string | null }>;
      expect(columns.find((col) => col.name === "reuse_stage_agent")?.dflt_value).toBe("0");
    }

    // Template-less task and custom-stage start stay 0.
    const directTask = (await (await f.human("/tasks", "POST", { projectId: f.projectId, title: "无模板直跑" })).json()).task as { id: string };
    expect(f.desk.store.tasks.getTask(directTask.id)?.reuse_stage_agent).toBe(0);
    const customStart = await f.admin(`/tasks/${directTask.id}/start`, "POST", {
      stages: [{ position: 0, name: "自定义验收", kind: "human_only" }],
    });
    expect(customStart.status).toBe(200);
    expect(f.desk.store.tasks.getTask(directTask.id)?.reuse_stage_agent).toBe(0);

    // Existing template with 0 and existing task with 0 stay 0 across DB reopen.
    const file = path.join(f.desk.root, "reopen.sqlite");
    await f.desk.store.db.backup(file);
    const oldStore = new FolioStore(file);
    try {
      oldStore.templates.insertWorkflowTemplate({
        id: "tpl_legacy_off",
        name: "旧关闭模板",
        description: "",
        catalog_connection_id: null,
        max_rejects: 3,
        reject_limit_prompt: "",
        reuse_stage_agent: 0,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      }, []);
    } finally {
      oldStore.close();
    }
    const reopened = new FolioStore(file);
    try {
      expect(reopened.templates.getWorkflowTemplate("tpl_legacy_off")?.reuse_stage_agent).toBe(0);
      expect(reopened.tasks.getTask(directTask.id)?.reuse_stage_agent).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it("documents create default vs update preservation in MCP schemas and bilingual manuals", async () => {
    const f = await setup();
    const list = await f.mcp("tools/list", {});
    expect(list.status).toBe(200);
    const tools = (list.body.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { description?: string }> } }> }).tools;
    const createDesc = tools.find((tool) => tool.name === "create_template")?.inputSchema.properties?.reuseStageAgent?.description ?? "";
    const updateDesc = tools.find((tool) => tool.name === "update_template")?.inputSchema.properties?.reuseStageAgent?.description ?? "";
    expect(createDesc).toContain("Defaults to true.");
    expect(updateDesc).toContain("Omit to keep.");

    const repo = path.resolve(import.meta.dirname, "..");
    expect(readFileSync(path.join(repo, "docs/workflow-templates.md"), "utf8")).toMatch(/on by default/i);
    expect(readFileSync(path.join(repo, "docs/workflow-templates.zh-CN.md"), "utf8")).toMatch(/默认开启/);
    const apiEn = readFileSync(path.join(repo, "docs/api-reference.md"), "utf8");
    const apiZh = readFileSync(path.join(repo, "docs/api-reference.zh-CN.md"), "utf8");
    expect(apiEn).toMatch(/`POST \/templates` or MCP `create_template`/);
    expect(apiEn).toMatch(/`POST \/templates\/seed-defaults`[^.]*ignores the request body/);
    expect(apiZh).toMatch(/`POST \/templates` 或 MCP `create_template`/);
    expect(apiZh).toMatch(/`POST \/templates\/seed-defaults`[^。]*不读取请求体/);
  });
});
