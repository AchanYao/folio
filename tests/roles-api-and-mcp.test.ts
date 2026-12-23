import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ROLE_MAX_COUNT, type RoleDto, type RoleReferencesDto } from "../shared/dto/role.js";
import { SHARE_HEADER } from "../shared/share-link.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string; passphrase: string; session: FakeSession }> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
  for (const dir of dirs.splice(0)) {
    await cleanup(dir);
  }
});

async function setup() {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const human = (pathname: string, method = "GET", body?: unknown, headers?: Record<string, string>) => {
    const payload = withStoredVersion(desk.store, method, `/api${pathname}`, body);
    return desk.app.request(`http://localhost/api${pathname}`, authed(auth, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
  const rawHuman = (pathname: string, method: string, body?: unknown, headers?: Record<string, string>) =>
    desk.app.request(`http://localhost/api${pathname}`, authed(auth, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const adminTokenRes = await rawHuman("/tokens", "POST", { name: "Role Admin" });
  expect(adminTokenRes.status).toBe(201);
  const adminToken = ((await adminTokenRes.json()) as { secret: string }).secret;
  const agentRest = (token: string, pathname: string, method = "GET", body?: unknown) =>
    desk.app.request(`http://localhost/api/agent/v1${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  let rpcId = 0;
  const mcp = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
    return { status: response.status, body };
  };
  return { ...desk, auth, connectionId, human, rawHuman, adminToken, agentRest, mcp };
}

describe("global roles CRUD, write paths, portable share v1, and secret boundaries", () => {
  it("migrates legacy databases idempotently without losing pre-existing stages or runs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "folio-roles-mig-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "desk.sqlite");
    const initial = new FolioStore(dbPath);
    const now = "2026-01-01T00:00:00.000Z";
    initial.db.exec(`
      DROP TABLE roles;
      DROP INDEX IF EXISTS idx_workflow_stages_role;
      DROP INDEX IF EXISTS idx_task_stages_role;
      ALTER TABLE workflow_stages DROP COLUMN role_id;
      ALTER TABLE task_stages DROP COLUMN role_id;
      ALTER TABLE stage_runs DROP COLUMN role_id;
      ALTER TABLE stage_runs DROP COLUMN role_name;
      ALTER TABLE stage_runs DROP COLUMN role_version;
      ALTER TABLE stage_runs DROP COLUMN role_prompt_hash;
      ALTER TABLE stage_runs DROP COLUMN role_prompt_delivery;
    `);
    initial.db.prepare(
      `INSERT INTO workflow_templates(id, name, created_at, updated_at) VALUES ('tpl_old', '旧模板', ?, ?)`,
    ).run(now, now);
    initial.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, position, name, kind, created_at, updated_at)
       VALUES ('wst_old', 'tpl_old', 0, '执行', 'agent', ?, ?)`,
    ).run(now, now);
    initial.close();

    const upgraded = new FolioStore(dbPath);
    expect(upgraded.roles.listRoles()).toEqual([]);
    const stageRow = upgraded.db.prepare("SELECT id, role_id FROM workflow_stages WHERE id = 'wst_old'").get() as { id: string; role_id: string | null };
    expect(stageRow).toEqual({ id: "wst_old", role_id: null });
    upgraded.close();

    const reopened = new FolioStore(dbPath);
    expect(reopened.roles.listRoles()).toEqual([]);
    expect(reopened.db.pragma("foreign_key_check")).toEqual([]);
    reopened.close();
  });

  it("enforces CRUD, case-insensitive uniqueness, optimistic version, 200 cap, reference blocking, and run-token 403 across human/admin REST and MCP", async () => {
    const desk = await setup();
    const secretPrompt = "ROLE_BODY_MARKER_NEVER_LEAK_42";

    // Create via human REST
    const createdRes = await desk.rawHuman("/roles", "POST", {
      name: "  Code Reviewer  ",
      description: "  Independent review  ",
      systemPrompt: `  ${secretPrompt}  `,
    });
    expect(createdRes.status).toBe(201);
    const { role } = await createdRes.json() as { role: RoleDto };
    expect(role).toMatchObject({
      name: "Code Reviewer",
      description: "Independent review",
      systemPrompt: secretPrompt,
      version: 0,
      templateStageCount: 0,
      activeTaskStageCount: 0,
    });

    // Case-insensitive duplicate rejected with 409 duplicate_role
    const dupRes = await desk.rawHuman("/roles", "POST", {
      name: "code reviewer",
      systemPrompt: "other prompt",
    });
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toMatchObject({ error: { code: "duplicate_role" } });

    // Control characters rejected
    const ctrlRes = await desk.rawHuman("/roles", "POST", {
      name: "Bad\nName",
      systemPrompt: "prompt",
    });
    expect(ctrlRes.status).toBe(400);

    // PATCH without version -> 400; stale version -> 409 conflict with zero mutation & zero audit
    const auditsBefore = desk.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs").get() as { n: number };
    const missingVer = await desk.rawHuman(`/roles/${role.id}`, "PATCH", { description: "x" });
    expect(missingVer.status).toBe(400);
    const staleVer = await desk.rawHuman(`/roles/${role.id}`, "PATCH", { version: 99, description: "stale" });
    expect(staleVer.status).toBe(409);
    expect(await staleVer.json()).toMatchObject({ error: { code: "conflict" } });
    expect(desk.store.roles.getRole(role.id)?.description).toBe("Independent review");
    const auditsAfterStale = desk.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs").get() as { n: number };
    expect(auditsAfterStale.n).toBe(auditsBefore.n);

    // Valid update via MCP with roleId alias & id mismatch rejection
    const mismatchMcp = await desk.mcp(desk.adminToken, "get_role", { id: role.id, roleId: "rol_other" });
    expect(mismatchMcp.body.result?.isError).toBe(true);
    const getMcp = await desk.mcp(desk.adminToken, "get_role", { roleId: role.id });
    expect(getMcp.body.result?.isError).not.toBe(true);
    expect(JSON.parse(getMcp.body.result!.content![0]!.text)).toMatchObject({
      role: { id: role.id, name: "Code Reviewer", systemPrompt: secretPrompt, version: 0 },
    });

    const updateMcp = await desk.mcp(desk.adminToken, "update_role", {
      roleId: role.id,
      version: 0,
      description: "Updated via MCP",
    });
    expect(updateMcp.body.result?.isError).not.toBe(true);
    expect(JSON.parse(updateMcp.body.result!.content![0]!.text)).toMatchObject({
      role: { id: role.id, version: 1, description: "Updated via MCP" },
    });

    // Bind role to template and active task -> verify references & delete protection
    const projRes = await desk.rawHuman("/projects", "POST", {
      name: "Roles Proj",
      defaultConnectionId: desk.connectionId,
      defaultCwd: "/repo",
    });
    const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
    const tplRes = await desk.rawHuman("/templates", "POST", {
      name: "Review Flow",
      catalogConnectionId: desk.connectionId,
      stages: [
        { name: "Review", kind: "agent", roleId: role.id, modelCandidates: [{ provider: "codex/gpt" }] },
        { name: "Approve", kind: "human_only" },
      ],
    });
    expect(tplRes.status).toBe(201);
    const { template } = await tplRes.json() as { template: WorkflowTemplateDto };
    expect(template.stages[0]).toMatchObject({ roleId: role.id, roleName: "Code Reviewer" });

    // Start a task and grab its run token
    const taskRes = await desk.rawHuman("/tasks", "POST", {
      projectId,
      title: "Active Role Task",
      templateId: template.id,
    });
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    expect((await desk.rawHuman(`/tasks/${taskId}/start`, "POST", {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, runId);

    // Stage run token gets 403 on all role REST & MCP endpoints
    expect((await desk.agentRest(runToken, "/roles", "GET")).status).toBe(403);
    expect((await desk.agentRest(runToken, `/roles/${role.id}`, "GET")).status).toBe(403);
    expect((await desk.agentRest(runToken, `/roles/${role.id}/references`, "GET")).status).toBe(403);
    expect((await desk.agentRest(runToken, "/roles", "POST", { name: "x", systemPrompt: "y" })).status).toBe(403);
    expect((await desk.agentRest(runToken, `/roles/${role.id}`, "PATCH", { version: 1, name: "z" })).status).toBe(403);
    expect((await desk.agentRest(runToken, `/roles/${role.id}`, "DELETE")).status).toBe(403);
    const runMcp = await desk.mcp(runToken, "list_roles", {});
    expect(runMcp.body.result?.isError).toBe(true);

    // References show both template stage and open task stage; delete is blocked with 409 role_in_use
    const refsRes = await desk.rawHuman(`/roles/${role.id}/references`, "GET");
    expect(refsRes.status).toBe(200);
    const refs = await refsRes.json() as RoleReferencesDto;
    expect(refs.templateStages).toHaveLength(1);
    expect(refs.activeTaskStages).toHaveLength(1);
    expect(refs.activeTaskStages[0]).toMatchObject({ taskId, stageName: "Review" });

    const delBlocked = await desk.rawHuman(`/roles/${role.id}`, "DELETE");
    expect(delBlocked.status).toBe(409);
    expect(await delBlocked.json()).toMatchObject({ error: { code: "role_in_use" } });

    // Unbind template stage, complete task (deliver + approve -> done) -> delete succeeds & completed task does not block
    expect((await desk.human(`/templates/${template.id}`, "PATCH", {
      stages: [
        { id: template.stages[0]!.id, name: "Review", kind: "agent", roleId: null, modelCandidates: [{ provider: "codex/gpt" }] },
        { id: template.stages[1]!.id, name: "Approve", kind: "human_only" },
      ],
    })).status).toBe(200);
    await desk.engine.deliverStage(taskId, runId, { kind: "human", name: "Owner" }, { summary: "review ok" });
    await desk.bridge.drain();
    const approveStageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;
    const approveRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    expect((await desk.rawHuman(`/tasks/${taskId}/stages/${approveStageId}/approve`, "POST", {
      summary: "approved",
      expectedRunId: approveRunId,
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");

    const delOk = await desk.agentRest(desk.adminToken, `/roles/${role.id}`, "DELETE");
    expect(delOk.status).toBe(200);
    expect(desk.store.roles.getRole(role.id)).toBeNull();

    // Closed task detail preserves historical run roleName without leaking systemPrompt
    const detailRes = await desk.rawHuman(`/tasks/${taskId}`, "GET");
    const detail = await detailRes.json() as { runs: Array<{ roleName: string | null; roleId: string | null }> };
    expect(detail.runs[0]).toMatchObject({ roleId: role.id, roleName: "Code Reviewer" });
    expect(JSON.stringify(detail)).not.toContain(secretPrompt);

    // Zero systemPrompt leakage in admin_audit_logs, activity, get_task_context, share link
    const auditDump = JSON.stringify(desk.store.db.prepare("SELECT * FROM admin_audit_logs").all());
    const activityDump = JSON.stringify(desk.store.db.prepare("SELECT * FROM activity").all());
    expect(auditDump).not.toContain(secretPrompt);
    expect(activityDump).not.toContain(secretPrompt);

    const ctxFull = await desk.agentRest(desk.adminToken, `/tasks/${taskId}/context?mode=full`);
    expect(ctxFull.status).toBe(200);
    expect(await ctxFull.text()).not.toContain(secretPrompt);
    const shareCreate = await desk.rawHuman(`/tasks/${taskId}/shares`, "POST", { preset: "1d", includeComments: true, includeWorkflow: true });
    expect(shareCreate.status).toBe(201);
    const shareToken = ((await shareCreate.json()) as { token: string }).token;
    const shareGet = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } });
    expect(shareGet.status).toBe(200);
    expect(await shareGet.text()).not.toContain(secretPrompt);

    // 200 role cap enforced atomically
    const now = new Date().toISOString();
    const insertRole = desk.store.db.prepare(
      `INSERT INTO roles(id, name, name_key, description, system_prompt, version, created_at, updated_at)
       VALUES (?, ?, ?, '', 'p', 0, ?, ?)`,
    );
    desk.store.db.transaction(() => {
      for (let i = 0; i < ROLE_MAX_COUNT; i += 1) {
        insertRole.run(`rol_cap_${i}`, `Role ${i}`, `role ${i}`, now, now);
      }
    })();
    const overCap = await desk.rawHuman("/roles", "POST", { name: "Role 201", systemPrompt: "overflow" });
    expect(overCap.status).toBe(400);
    expect(await overCap.json()).toMatchObject({ error: { code: "role_limit" } });
  });

  it("validates roleId across all stage write paths, migration, dispatch, and setup proposals", async () => {
    const desk = await setup();
    const secretA = "SECRET_PROMPT_A_DO_NOT_LEAK";
    const secretB = "SECRET_PROMPT_B_DO_NOT_LEAK";
    const roleA = ((await (await desk.rawHuman("/roles", "POST", { name: "Architect", description: "Designs", systemPrompt: secretA })).json()) as { role: RoleDto }).role;
    const roleB = ((await (await desk.rawHuman("/roles", "POST", { name: "Tester", description: "Tests", systemPrompt: secretB })).json()) as { role: RoleDto }).role;
    const projectId = ((await (await desk.rawHuman("/projects", "POST", {
      name: "Write Paths",
      defaultConnectionId: desk.connectionId,
      defaultCwd: "/repo",
    })).json()) as { project: { id: string } }).project.id;

    // Non-agent stage with non-null roleId -> 400 bad_field
    const badKind = await desk.rawHuman("/templates", "POST", {
      name: "Bad Kind",
      catalogConnectionId: desk.connectionId,
      stages: [{ name: "Human", kind: "human_only", roleId: roleA.id }],
    });
    expect(badKind.status).toBe(400);
    expect(await badKind.json()).toMatchObject({ error: { code: "bad_field" } });

    // Nonexistent roleId -> 400 bad_role
    const badRole = await desk.rawHuman("/templates", "POST", {
      name: "Bad Role",
      catalogConnectionId: desk.connectionId,
      stages: [{ name: "Agent", kind: "agent", roleId: "rol_missing", modelCandidates: [{ provider: "codex/gpt" }] }],
    });
    expect(badRole.status).toBe(400);
    expect(await badRole.json()).toMatchObject({ error: { code: "bad_role" } });

    // Template CRUD + template migration preview/apply syncing role_id
    const tpl1 = ((await (await desk.rawHuman("/templates", "POST", {
      name: "Flow V1",
      catalogConnectionId: desk.connectionId,
      stages: [
        { name: "Stage 1", kind: "human_only" },
        { name: "Stage 2", kind: "agent", roleId: roleA.id, modelCandidates: [{ provider: "codex/gpt" }] },
      ],
    })).json()) as { template: WorkflowTemplateDto }).template;
    const task1 = ((await (await desk.rawHuman("/tasks", "POST", { projectId, title: "Migrate Task", templateId: tpl1.id })).json()) as { task: { id: string } }).task;
    expect((await desk.rawHuman(`/tasks/${task1.id}/start`, "POST", {})).status).toBe(200);

    // Update template stage 2 roleId: roleA -> roleB
    expect((await desk.human(`/templates/${tpl1.id}`, "PATCH", {
      stages: [
        { id: tpl1.stages[0]!.id, name: "Stage 1", kind: "human_only" },
        { id: tpl1.stages[1]!.id, name: "Stage 2", kind: "agent", roleId: roleB.id, modelCandidates: [{ provider: "codex/gpt" }] },
      ],
    })).status).toBe(200);

    const migPreviewRes = await desk.rawHuman(`/tasks/${task1.id}/template-migration/preview`, "POST", {});
    expect(migPreviewRes.status).toBe(200);
    const migPreview = await migPreviewRes.json() as {
      hasChanges: boolean;
      planToken: string;
      stageChanges: Array<{ changes: string[] }>;
    };
    expect(migPreview.hasChanges).toBe(true);
    expect(migPreview.planToken).toBeTruthy();
    expect((await desk.rawHuman(`/tasks/${task1.id}/template-migration`, "POST", { planToken: migPreview.planToken })).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task1.id)[1]?.role_id).toBe(roleB.id);

    // Custom start with stagePatches & patch_task_workflow via Agent Admin API
    const task2 = ((await (await desk.rawHuman("/tasks", "POST", { projectId, title: "Patched Start", templateId: tpl1.id })).json()) as { task: { id: string } }).task;
    const startPatchedRes = await desk.agentRest(desk.adminToken, `/tasks/${task2.id}/start`, "POST", {
      stagePatches: [{ op: "update_stage", stageId: tpl1.stages[1]!.id, fields: { roleId: roleA.id } }],
    });
    expect(startPatchedRes.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task2.id)[1]?.role_id).toBe(roleA.id);

    const task2Row = desk.store.tasks.getTask(task2.id)!;
    const patchRes = await desk.agentRest(desk.adminToken, `/tasks/${task2.id}/workflow/patch`, "POST", {
      reason: "swap future stage role",
      expectedStageId: task2Row.current_stage_id,
      expectedRunId: task2Row.current_run_id,
      ops: [{ op: "update_stage", stageId: desk.store.workflow.listTaskStages(task2.id)[1]!.id, fields: { roleId: roleB.id } }],
    });
    expect(patchRes.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task2.id)[1]?.role_id).toBe(roleB.id);

    // Custom start with inline stages via Agent Admin API
    const task3 = ((await (await desk.rawHuman("/tasks", "POST", { projectId, title: "Inline Start" })).json()) as { task: { id: string } }).task;
    const startInlineRes = await desk.agentRest(desk.adminToken, `/tasks/${task3.id}/start`, "POST", {
      stages: [{ name: "Custom", kind: "agent", roleId: roleA.id, modelCandidates: [{ provider: "codex/gpt" }] }],
    });
    expect(startInlineRes.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task3.id)[0]?.role_id).toBe(roleA.id);

    // Dispatch context exposes role summaries without systemPrompt; run_direct supports roleId
    const dispatchCfgRes = await desk.rawHuman("/settings/dispatch", "PATCH", {
      version: 0,
      enabled: true,
      connectionId: desk.connectionId,
      cwd: "/repo",
      modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }],
      promptTemplate: "Route carefully.",
    });
    expect(dispatchCfgRes.status).toBe(200);
    const task4 = ((await (await desk.rawHuman("/tasks", "POST", { title: "Dispatch Role" })).json()) as { task: { id: string } }).task;
    expect((await desk.rawHuman(`/tasks/${task4.id}/start`, "POST", {})).status).toBe(200);
    const dispatchCtxRes = await desk.agentRest(desk.adminToken, `/tasks/${task4.id}/dispatch/context`, "GET");
    expect(dispatchCtxRes.status).toBe(200);
    const dispatchCtxText = await dispatchCtxRes.text();
    expect(dispatchCtxText).not.toContain(secretA);
    expect(dispatchCtxText).not.toContain(secretB);
    const dispatchCtx = JSON.parse(dispatchCtxText) as { roles: Array<{ id: string; name: string; description: string }> };
    expect(dispatchCtx.roles).toEqual(expect.arrayContaining([
      { id: roleA.id, name: "Architect", description: "Designs" },
      { id: roleB.id, name: "Tester", description: "Tests" },
    ]));

    const dispatchRunId = desk.store.tasks.getTask(task4.id)!.current_run_id!;
    const directDispatch = await desk.agentRest(desk.adminToken, `/tasks/${task4.id}/dispatch`, "POST", {
      action: "run_direct",
      reason: "run with role",
      expectedRunId: dispatchRunId,
      stages: [{
        name: "Direct",
        kind: "agent",
        roleId: roleA.id,
        connectionId: desk.connectionId,
        cwd: "/repo",
        modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }],
      }],
    });
    expect(directDispatch.status, await directDispatch.clone().text()).toBe(200);
    const activeStages4 = desk.store.workflow.listTaskStages(task4.id);
    expect(activeStages4.find((s) => s.name === "Direct")?.role_id).toBe(roleA.id);
  });

  it("exports portable template share v1 with roleName only and matches/preserves roles on import preview", async () => {
    const source = await setup();
    const target = await setup();
    const secretPrompt = "PORTABLE_SECRET_PROMPT_NEVER_EXPORTED";
    const srcRole = ((await (await source.rawHuman("/roles", "POST", {
      name: "Security Auditor",
      description: "Checks security",
      systemPrompt: secretPrompt,
    })).json()) as { role: RoleDto }).role;
    const dstRole = ((await (await target.rawHuman("/roles", "POST", {
      name: "  security auditor  ",
      description: "Target copy",
      systemPrompt: "Target prompt",
    })).json()) as { role: RoleDto }).role;
    const dstExistingRole = ((await (await target.rawHuman("/roles", "POST", {
      name: "Local Only",
      systemPrompt: "Local prompt",
    })).json()) as { role: RoleDto }).role;

    const srcTpl = ((await (await source.rawHuman("/templates", "POST", {
      name: "Portable Role Flow",
      catalogConnectionId: source.connectionId,
      stages: [
        { name: "Audit", kind: "agent", roleId: srcRole.id, modelCandidates: [{ provider: "codex/gpt" }] },
        { name: "Signoff", kind: "human_only" },
      ],
    })).json()) as { template: WorkflowTemplateDto }).template;

    const exported = await (await source.rawHuman(`/templates/${srcTpl.id}/export`, "POST")).json() as {
      template: { stages: Array<Record<string, unknown>> };
    };
    const exportedJson = JSON.stringify(exported);
    expect(exportedJson).not.toContain(srcRole.id);
    expect(exportedJson).not.toContain(secretPrompt);
    expect(exported.template.stages[0]?.roleName).toBe("Security Auditor");
    expect(exported.template.stages[1]?.roleName).toBeUndefined();

    // Target create preview matches by case-insensitive name_key
    const createPreview = await (await target.rawHuman("/templates/import/preview", "POST", exported)).json() as {
      roleMatches: Array<{ position: number; stageName: string; roleName: string | null; status: string; matchedRoleId: string | null; matchedRoleName: string | null }>;
    };
    expect(createPreview.roleMatches).toEqual([
      {
        position: 0,
        stageName: "Audit",
        roleName: "Security Auditor",
        status: "matched",
        matchedRoleId: dstRole.id,
        matchedRoleName: dstRole.name,
      },
    ]);

    // Unmatched role returns unmatched + matchedRoleId: null
    const unmatchedDoc = structuredClone(exported);
    unmatchedDoc.template.stages[0]!.roleName = "Nonexistent Role";
    const unmatchedPreview = await (await target.rawHuman("/templates/import/preview", "POST", unmatchedDoc)).json() as {
      roleMatches: Array<{ status: string; matchedRoleId: string | null }>;
    };
    expect(unmatchedPreview.roleMatches[0]).toMatchObject({ status: "unmatched", matchedRoleId: null });

    // Older v1 template omitting roleName preserves existing role_id on overwrite update
    const localTpl = ((await (await target.rawHuman("/templates", "POST", {
      name: "Local Target",
      catalogConnectionId: target.connectionId,
      stages: [
        { name: "Audit", kind: "agent", roleId: dstExistingRole.id, modelCandidates: [{ provider: "codex/gpt" }] },
        { name: "Signoff", kind: "human_only" },
      ],
    })).json()) as { template: WorkflowTemplateDto }).template;

    const legacyDoc = structuredClone(exported);
    delete legacyDoc.template.stages[0]!.roleName;
    const updatePreviewRes = await target.rawHuman(`/templates/import/preview?targetTemplateId=${localTpl.id}`, "POST", legacyDoc);
    expect(updatePreviewRes.status).toBe(200);
    const updatePreview = await updatePreviewRes.json() as {
      roleMatches: Array<{ status: string; matchedRoleId: string | null; previousRoleId: string | null }>;
    };
    expect(updatePreview.roleMatches[0]).toMatchObject({
      status: "preserved",
      matchedRoleId: dstExistingRole.id,
      previousRoleId: dstExistingRole.id,
    });

    // Reject roleName on non-agent stage
    const badShare = structuredClone(exported);
    badShare.template.stages[1]!.roleName = "Security Auditor";
    const badShareRes = await target.rawHuman("/templates/import/preview", "POST", badShare);
    expect(badShareRes.status).toBe(400);
  });
});
