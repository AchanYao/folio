import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { STANDARD_TEMPLATE_ID } from "../server/store/templates.js";
import { migrateTemplateTasks } from "../server/domain/template-batch-migration.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const CJK = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
const opened: Array<{ root: string; close: () => Promise<void> | void }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("optimistic locking for workflow templates and projects", () => {
  it("migrates legacy databases without version columns idempotently while preserving existing rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-optlock-mig-"));
    const dbPath = path.join(root, "desk.sqlite");
    const legacy = new Database(dbPath);
    const now = "2026-01-01T00:00:00.000Z";
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        default_template_id TEXT,
        default_connection_id TEXT,
        default_cwd TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 0,
        worktree_base TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE workflow_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        catalog_connection_id TEXT,
        max_rejects INTEGER NOT NULL DEFAULT 3,
        reject_limit_prompt TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("prj_legacy", "旧项目", "旧简介", now, now);
    legacy.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("tpl_legacy", "旧模板", "旧说明", now, now);
    legacy.close();

    const first = new FolioStore(dbPath);
    expect(first.tasks.getProject("prj_legacy")).toMatchObject({ id: "prj_legacy", name: "旧项目", summary: "旧简介", version: 0 });
    expect(first.templates.getWorkflowTemplate("tpl_legacy")).toMatchObject({ id: "tpl_legacy", name: "旧模板", description: "旧说明", version: 0 });
    first.close();

    // Reopening is idempotent and keeps data + bumped versions intact.
    const second = new FolioStore(dbPath);
    opened.push({ root, close: () => second.close() });
    expect(second.tasks.getProject("prj_legacy")).toMatchObject({ id: "prj_legacy", name: "旧项目", version: 0 });
    expect(second.templates.getWorkflowTemplate("tpl_legacy")).toMatchObject({ id: "tpl_legacy", name: "旧模板", version: 0 });
  });

  it("returns persisted version on every create, list, get, importPaseo, and seed-defaults endpoint", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const connId = catalogConnectionFor(desk.store);

    // Default project has version 0.
    const listProjects = await (await human(desk, auth, "GET", "/api/projects")).json() as { projects: Array<{ id: string; version: number }> };
    expect(listProjects.projects.every((p) => Number.isInteger(p.version) && p.version >= 0)).toBe(true);

    // Manual Human POST /api/projects
    const manualProjRes = await human(desk, auth, "POST", "/api/projects", { name: "手工项目" });
    expect(manualProjRes.status).toBe(201);
    const manualProj = (await manualProjRes.json() as { project: { id: string; version: number } }).project;
    expect(manualProj.version).toBe(0);

    // Human POST /api/projects (importPaseo)
    const importProjRes = await human(desk, auth, "POST", "/api/projects", {
      importPaseo: true,
      name: "导入项目",
      defaultConnectionId: connId,
      defaultCwd: "/work/imported-repo",
    });
    expect(importProjRes.status).toBe(201);
    const importProj = (await importProjRes.json() as { project: { id: string; version: number } }).project;
    expect(importProj.version).toBe(0);

    // Admin REST POST /api/agent/v1/projects
    const adminProjRes = await agent(desk, admin, "POST", "/api/agent/v1/projects", { name: "管理项目" });
    expect(adminProjRes.status).toBe(201);
    expect((await adminProjRes.json() as { project: { version: number } }).project.version).toBe(0);

    // MCP create_project
    const mcpProj = await callMcpOk(desk, admin, "create_project", { name: "MCP项目" }) as { project: { version: number } };
    expect(mcpProj.project.version).toBe(0);

    // Human POST /api/templates
    const humanTplRes = await human(desk, auth, "POST", "/api/templates", {
      name: "人类模板",
      stages: [{ position: 0, name: "人工", kind: "human_only" }],
    });
    expect(humanTplRes.status).toBe(201);
    const humanTpl = (await humanTplRes.json() as { template: { id: string; version: number } }).template;
    expect(humanTpl.version).toBe(0);

    // Human GET /api/templates/:id & list
    const gotTpl = await (await human(desk, auth, "GET", `/api/templates/${humanTpl.id}`)).json() as { template: { version: number } };
    expect(gotTpl.template.version).toBe(0);

    // Admin REST POST /api/agent/v1/templates & MCP create_template
    const adminTplRes = await agent(desk, admin, "POST", "/api/agent/v1/templates", {
      name: "管理模板",
      stages: [{ position: 0, name: "人工", kind: "human_only" }],
    });
    expect(adminTplRes.status).toBe(201);
    expect((await adminTplRes.json() as { template: { version: number } }).template.version).toBe(0);

    const mcpTpl = await callMcpOk(desk, admin, "create_template", {
      name: "MCP模板",
      stages: [{ position: 0, name: "人工", kind: "human_only" }],
    }) as { template: { version: number } };
    expect(mcpTpl.template.version).toBe(0);

    // Seed defaults via Human and Admin REST
    const seedHuman = await human(desk, auth, "POST", "/api/templates/seed-defaults", {});
    expect(seedHuman.status).toBe(201);
    expect((await seedHuman.json() as { template: { id: string; version: number } }).template).toMatchObject({
      id: STANDARD_TEMPLATE_ID,
      version: 0,
    });
    const seedAdmin = await agent(desk, admin, "POST", "/api/agent/v1/templates/seed-defaults", {});
    expect(seedAdmin.status).toBe(200);
    expect((await seedAdmin.json() as { template: { id: string; version: number } }).template).toMatchObject({
      id: STANDARD_TEMPLATE_ID,
      version: 0,
    });
  });

  it("rejects missing or invalid version with 400 bad_field across Human REST, Admin REST, and MCP with zero writes", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);

    const projRes = await human(desk, auth, "POST", "/api/projects", { name: "校验项目" });
    const proj = (await projRes.json() as { project: { id: string; version: number } }).project;
    const tplRes = await human(desk, auth, "POST", "/api/templates", {
      name: "校验模板",
      stages: [{ position: 0, name: "人工", kind: "human_only" }],
    });
    const tpl = (await tplRes.json() as { template: { id: string; version: number } }).template;

    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { version: null },
      { version: -1 },
      { version: 1.5 },
      { version: "0" },
      { version: true },
      { version: false },
      { version: Number.MAX_SAFE_INTEGER + 1 },
    ];

    for (const bad of invalidBodies) {
      const hProj = await human(desk, auth, "PATCH", `/api/projects/${proj.id}`, { name: "篡改", ...bad });
      expect(hProj.status, `human proj ${JSON.stringify(bad)}`).toBe(400);
      expect((await hProj.json() as { error: { code: string } }).error.code).toBe("bad_field");

      const aProj = await agent(desk, admin, "PATCH", `/api/agent/v1/projects/${proj.id}`, { name: "篡改", ...bad });
      expect(aProj.status, `admin proj ${JSON.stringify(bad)}`).toBe(400);
      expect((await aProj.json() as { error: { code: string } }).error.code).toBe("bad_field");

      const mProj = await callMcpErr(desk, admin, "update_project", { id: proj.id, name: "篡改", ...bad });
      expect(mProj.status, `mcp proj ${JSON.stringify(bad)}`).toBe(400);
      expect(mProj.code).toBe("bad_field");

      const hTpl = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, { name: "篡改", ...bad });
      expect(hTpl.status, `human tpl ${JSON.stringify(bad)}`).toBe(400);
      expect((await hTpl.json() as { error: { code: string } }).error.code).toBe("bad_field");

      const aTpl = await agent(desk, admin, "PATCH", `/api/agent/v1/templates/${tpl.id}`, { name: "篡改", ...bad });
      expect(aTpl.status, `admin tpl ${JSON.stringify(bad)}`).toBe(400);
      expect((await aTpl.json() as { error: { code: string } }).error.code).toBe("bad_field");

      const mTpl = await callMcpErr(desk, admin, "update_template", { id: tpl.id, name: "篡改", ...bad });
      expect(mTpl.status, `mcp tpl ${JSON.stringify(bad)}`).toBe(400);
      expect(mTpl.code).toBe("bad_field");
    }

    expect(desk.store.tasks.getProject(proj.id)).toMatchObject({ name: "校验项目", version: 0 });
    expect(desk.store.templates.getWorkflowTemplate(tpl.id)).toMatchObject({ name: "校验模板", version: 0 });
    expect(desk.store.audit.listTemplateAuditRows(tpl.id, 10)).toHaveLength(1); // only creation audit
  });

  it("enforces cross-channel optimistic locking on templates: 409 conflict beats bad_stages with zero write, audit, or migration", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const projRes = await human(desk, auth, "POST", "/api/projects", { name: "竞态项目" });
    const projId = (await projRes.json() as { project: { id: string } }).project.id;

    const tplRes = await human(desk, auth, "POST", "/api/templates", {
      name: "竞态模板",
      stages: [
        { position: 0, name: "阶段一", kind: "human_only", promptTemplate: "初始一" },
        { position: 1, name: "阶段二", kind: "human_only", promptTemplate: "初始二" },
      ],
    });
    const tpl = (await tplRes.json() as { template: { id: string; version: number; stages: Array<{ id: string }> } }).template;
    expect(tpl.version).toBe(0);

    // Bind a task to verify stale MCP update_template triggers zero migration.
    const taskRes = await human(desk, auth, "POST", "/api/tasks", { projectId: projId, title: "绑定任务", templateId: tpl.id });
    const taskId = (await taskRes.json() as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);

    // Editor A (Human REST) removes stage 2 and saves with version 0 -> version becomes 1.
    const winA = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      version: 0,
      name: "A保存",
      stages: [{ id: tpl.stages[0]!.id, position: 0, name: "阶段一", kind: "human_only", promptTemplate: "A提示" }],
    });
    expect(winA.status).toBe(200);
    const savedA = (await winA.json() as { template: { version: number } }).template;
    expect(savedA.version).toBe(1);
    const auditsAfterA = desk.store.audit.listTemplateAuditRows(tpl.id, 20).length;

    // Editor B (Admin REST) submits stale version 0 referencing the deleted stage 2 ID -> MUST get 409 conflict, NOT 400 bad_stages!
    const loseAdmin = await agent(desk, admin, "PATCH", `/api/agent/v1/templates/${tpl.id}`, {
      version: 0,
      name: "B覆盖",
      stages: [
        { id: tpl.stages[0]!.id, position: 0, name: "阶段一", kind: "human_only", promptTemplate: "B提示" },
        { id: tpl.stages[1]!.id, position: 1, name: "阶段二", kind: "human_only", promptTemplate: "已删阶段" },
      ],
    });
    expect(loseAdmin.status).toBe(409);
    const loseAdminBody = await loseAdmin.json() as { error: { code: string; message: string } };
    expect(loseAdminBody.error.code).toBe("conflict");
    expect(loseAdminBody.error.message).not.toMatch(CJK);

    // Editor C (MCP) submits stale version 0 with migrateTasks: true -> MUST get 409 conflict, zero write, zero audit, zero migration!
    const loseMcp = await callMcpErr(desk, admin, "update_template", {
      templateId: tpl.id,
      version: 0,
      name: "C覆盖",
      stages: [
        { id: tpl.stages[0]!.id, position: 0, name: "阶段一", kind: "human_only", promptTemplate: "C提示" },
        { id: tpl.stages[1]!.id, position: 1, name: "阶段二", kind: "human_only", promptTemplate: "已删阶段" },
      ],
      migrateTasks: true,
    });
    expect(loseMcp.status).toBe(409);
    expect(loseMcp.code).toBe("conflict");
    expect(loseMcp.message).not.toMatch(CJK);

    // Verify zero side effects: template still A's state, audit count unchanged, bound task still has original 2 stages.
    expect(desk.store.templates.getWorkflowTemplate(tpl.id)).toMatchObject({ name: "A保存", version: 1 });
    expect(desk.store.audit.listTemplateAuditRows(tpl.id, 20)).toHaveLength(auditsAfterA);
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(2);
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.prompt_template).toBe("初始一");

    // Non-existent template returns 404 not_found when version is valid.
    const missing = await human(desk, auth, "PATCH", "/api/templates/tpl_does_not_exist", { version: 0, name: "无" });
    expect(missing.status).toBe(404);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("enforces optimistic locking on projects alongside expectedMaxConcurrency with zero concurrency side effects on 409", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const noteConcurrencySpy = vi.spyOn(desk.engine, "noteConcurrency");

    const created = await (await human(desk, auth, "POST", "/api/projects", { name: "项目甲", maxConcurrency: 2 })).json() as { project: { id: string; version: number } };
    const id = created.project.id;

    // First update via MCP succeeds: version 0 -> 1.
    const mcpSaved = await callMcpOk(desk, admin, "update_project", {
      projectId: id,
      version: 0,
      name: "项目甲-MCP",
      maxConcurrency: 3,
      expectedMaxConcurrency: 2,
    }) as { project: { name: string; version: number; maxConcurrency: number } };
    expect(mcpSaved.project).toMatchObject({ name: "项目甲-MCP", version: 1, maxConcurrency: 3 });
    expect(noteConcurrencySpy).toHaveBeenCalledTimes(1);
    noteConcurrencySpy.mockClear();

    // Stale version 0 via Human REST fails with 409 conflict and does NOT call noteConcurrency.
    const staleHuman = await human(desk, auth, "PATCH", `/api/projects/${id}`, {
      version: 0,
      name: "项目甲-过期",
      maxConcurrency: 5,
    });
    expect(staleHuman.status).toBe(409);
    expect((await staleHuman.json() as { error: { code: string } }).error.code).toBe("conflict");
    expect(noteConcurrencySpy).not.toHaveBeenCalled();

    // Correct version 1 but wrong expectedMaxConcurrency fails with 409 conflict (concurrency_conflict) and zero writes.
    const badExpected = await agent(desk, admin, "PATCH", `/api/agent/v1/projects/${id}`, {
      version: 1,
      maxConcurrency: 4,
      expectedMaxConcurrency: 2,
    });
    expect(badExpected.status).toBe(409);
    expect((await badExpected.json() as { error: { code: string; message: string } }).error.code).toBe("conflict");
    expect(desk.store.tasks.getProject(id)).toMatchObject({ name: "项目甲-MCP", version: 1, max_concurrency: 3 });
    expect(noteConcurrencySpy).not.toHaveBeenCalled();

    // Non-existent project returns 404 not_found.
    const missing = await agent(desk, admin, "PATCH", "/api/agent/v1/projects/prj_missing", { version: 0, name: "无" });
    expect(missing.status).toBe(404);
  });

  it("increments version on indirect config writes while touchProject / task creation keeps project version unchanged", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connId = catalogConnectionFor(desk.store);

    const tpl1 = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "模板一",
      catalogConnectionId: connId,
      stages: [{ position: 0, name: "执行", kind: "agent", modelCandidates: [{ provider: "omp/test" }] }],
    })).json() as { template: { id: string; version: number } }).template;
    const tpl2 = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "模板二",
      stages: [{ position: 0, name: "人工", kind: "human_only" }],
    })).json() as { template: { id: string; version: number } }).template;

    const projA = (await (await human(desk, auth, "POST", "/api/projects", {
      name: "绑定模板一",
      defaultTemplateId: tpl1.id,
    })).json() as { project: { id: string; version: number } }).project;
    const projB = (await (await human(desk, auth, "POST", "/api/projects", {
      name: "绑定模板二",
      defaultTemplateId: tpl2.id,
    })).json() as { project: { id: string; version: number } }).project;

    // 1. Creating a task calls touchProject -> MUST NOT increment projects.version!
    const taskRes = await human(desk, auth, "POST", "/api/tasks", { projectId: projA.id, title: "新任务" });
    expect(taskRes.status).toBe(201);
    expect(desk.store.tasks.getProject(projA.id)?.version).toBe(0);
    desk.store.tasks.touchProject(projA.id, "2026-12-21T00:00:00.000Z");
    expect(desk.store.tasks.getProject(projA.id)?.version).toBe(0);

    // 2. Deleting connection clears tpl1.catalog_connection_id and increments tpl1.version (not tpl2).
    desk.store.connections.deleteConnection(connId);
    expect(desk.store.templates.getWorkflowTemplate(tpl1.id)).toMatchObject({ catalog_connection_id: null, version: 1 });
    expect(desk.store.templates.getWorkflowTemplate(tpl2.id)).toMatchObject({ version: 0 });

    // 3. Deleting tpl1 clears projA.default_template_id and increments projA.version (not projB).
    expect((await human(desk, auth, "DELETE", `/api/templates/${tpl1.id}`)).status).toBe(200);
    expect(desk.store.tasks.getProject(projA.id)).toMatchObject({ default_template_id: null, version: 1 });
    expect(desk.store.tasks.getProject(projB.id)).toMatchObject({ default_template_id: tpl2.id, version: 0 });

    // 4. clearProjectDefaultTemplate increments affected project version.
    desk.store.tasks.clearProjectDefaultTemplate(tpl2.id);
    expect(desk.store.tasks.getProject(projB.id)).toMatchObject({ default_template_id: null, version: 1 });

    // 5. setup-proposal writeDefaultTemplate (binding a default template to an existing project) increments projects.version.
    const setupConnId = catalogConnectionFor(desk.store);
    const setupTpl = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "提案流程",
      catalogConnectionId: setupConnId,
      stages: [
        {
          position: 0,
          name: "整理方案",
          kind: "agent",
          autoAdvance: false,
          allowAgentSubmitSetupProposal: true,
          modelCandidates: [{ provider: "omp/test" }],
        },
      ],
    })).json() as { template: { id: string } }).template;
    const targetProject = (await (await human(desk, auth, "POST", "/api/projects", {
      name: "已有项目",
      defaultConnectionId: setupConnId,
      defaultCwd: "/work/existing-setup",
    })).json() as { project: { id: string; version: number } }).project;
    expect(targetProject.version).toBe(0);
    const setupTask = (await (await human(desk, auth, "POST", "/api/tasks", {
      projectId: targetProject.id,
      title: "初始化方案",
      templateId: setupTpl.id,
    })).json() as { task: { id: string } }).task;
    await desk.bridge.watch(setupConnId);
    desk.session.holdWaits = true;
    expect((await human(desk, auth, "POST", `/api/tasks/${setupTask.id}/start`, {})).status).toBe(200);
    const setupRunId = desk.store.tasks.getTask(setupTask.id)!.current_run_id!;
    const runToken = bindRunToken(desk.store, setupRunId);
    const submitted = await agent(desk, runToken, "POST", `/api/agent/v1/tasks/${setupTask.id}/setup-proposal`, {
      summary: "创建并绑定默认流程",
      templates: [],
      projects: [{
        key: "imported",
        name: "提案新建项目",
        summary: "",
        connectionId: setupConnId,
        defaultCwd: "/work/new-setup-project",
        existingTemplateId: tpl2.id,
      }],
    });
    expect(submitted.status).toBe(201);
    const proposal = (await submitted.json() as { setupProposal: { id: string; revision: number } }).setupProposal;
    await desk.engine.deliverStage(setupTask.id, setupRunId, { kind: "agent", name: "整理方案", stageRunId: setupRunId }, { summary: "已提交" });
    const applied = await human(desk, auth, "POST", `/api/tasks/${setupTask.id}/setup-proposal/apply`, {
      proposalId: proposal.id,
      revision: proposal.revision,
      selectedTemplateKeys: [],
      selectedProjectKeys: ["imported"],
      expectedRunId: desk.store.tasks.getTask(setupTask.id)!.current_run_id,
    });
    expect(applied.status).toBe(200);
    const appliedBody = await applied.json() as { proposal: { projects: Array<{ key: string; result?: { projectId?: string } }> } };
    const createdProjectId = appliedBody.proposal.projects.find((item) => item.key === "imported")?.result?.projectId;
    expect(createdProjectId).toBeTruthy();
    expect(desk.store.tasks.getProject(createdProjectId!)).toMatchObject({
      default_template_id: tpl2.id,
      version: 1,
    });
  });

  it("prevents STANDARD_TEMPLATE_ID version reuse after delete and re-seed", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    // Seed standard template -> version 0, update once -> version 1.
    const seed1 = (await (await human(desk, auth, "POST", "/api/templates/seed-defaults", {})).json() as { template: { id: string; version: number; stages: Array<{ id: string }> } }).template;
    expect(seed1.id).toBe(STANDARD_TEMPLATE_ID);
    expect(seed1.version).toBe(0);

    const edit1 = await human(desk, auth, "PATCH", `/api/templates/${STANDARD_TEMPLATE_ID}`, {
      version: 0,
      name: "标准研发流程-已改",
      stages: [{ id: seed1.stages[0]!.id, position: 0, name: "人工验收", kind: "human_only" }],
    });
    expect(edit1.status).toBe(200);
    expect((await edit1.json() as { template: { version: number } }).template.version).toBe(1);

    // Delete standard template, then re-seed -> version MUST be strictly greater than 1 (i.e. >= 2).
    expect((await human(desk, auth, "DELETE", `/api/templates/${STANDARD_TEMPLATE_ID}`)).status).toBe(200);
    const seed2 = (await (await human(desk, auth, "POST", "/api/templates/seed-defaults", {})).json() as { template: { id: string; version: number } }).template;
    expect(seed2.id).toBe(STANDARD_TEMPLATE_ID);
    expect(seed2.version).toBeGreaterThan(1);

    // Old client holding pre-delete version 0 or 1 is rejected with 409 conflict!
    for (const stale of [0, 1]) {
      const res = await human(desk, auth, "PATCH", `/api/templates/${STANDARD_TEMPLATE_ID}`, {
        version: stale,
        name: "旧页覆盖",
        stages: [{ position: 0, name: "人工", kind: "human_only" }],
      });
      expect(res.status, `stale version ${stale}`).toBe(409);
    }

    // Also verify delete immediately after initial version 0 bumps re-seeded version to >= 1.
    expect((await human(desk, auth, "DELETE", `/api/templates/${STANDARD_TEMPLATE_ID}`)).status).toBe(200);
    const seed3 = (await (await human(desk, auth, "POST", "/api/templates/seed-defaults", {})).json() as { template: { version: number } }).template;
    expect(seed3.version).toBeGreaterThan(seed2.version);
  });

  it("locks target.version in template import preview and excludes internal version from portable exports", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const tpl = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "导出导入模板",
      stages: [{ position: 0, name: "确认", kind: "human_only", promptTemplate: "初始" }],
    })).json() as { template: { id: string; version: number } }).template;

    // Export JSON and YAML must NOT carry internal database version.
    const exportJsonRes = await human(desk, auth, "POST", `/api/templates/${tpl.id}/export`);
    expect(exportJsonRes.status).toBe(200);
    const exportedJson = await exportJsonRes.json() as { schemaVersion: number; template: Record<string, unknown> };
    expect(exportedJson.schemaVersion).toBe(1);
    expect(exportedJson.template).not.toHaveProperty("version");

    const exportYamlRes = await human(desk, auth, "POST", `/api/templates/${tpl.id}/export?format=yaml`);
    expect(exportYamlRes.status).toBe(200);
    const exportedYaml = await exportYamlRes.text();
    expect(exportedYaml).not.toMatch(/^\s*version:/m);

    // Import preview in update mode includes target.version.
    const importDoc = JSON.stringify({
      ...exportedJson,
      template: { ...exportedJson.template, description: "导入新说明" },
    });
    const previewRes = await humanRaw(desk, auth, "POST", `/api/templates/import/preview?targetTemplateId=${tpl.id}`, importDoc);
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { mode: string; target: { id: string; version: number }; template: Record<string, unknown> };
    expect(preview.mode).toBe("update");
    expect(preview.target).toMatchObject({ id: tpl.id, version: 0 });

    // Concurrent edit bumps template version to 1 after preview.
    const concurrent = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, { version: 0, description: "并发修改" });
    expect(concurrent.status).toBe(200);

    // Confirming import overwrite with preview's stale target.version returns 409 conflict.
    const overwrite = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      ...preview.template,
      version: preview.target.version,
      auditOrigin: "import",
    });
    expect(overwrite.status).toBe(409);
    expect(desk.store.templates.getWorkflowTemplate(tpl.id)).toMatchObject({ description: "并发修改", version: 1 });
  });

  it("anchors MCP update_template auto-migration to expectedTemplateVersion and skips remaining tasks on concurrent version bump", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdminToken(desk, auth);
    const projId = (await (await human(desk, auth, "POST", "/api/projects", { name: "迁移锚定项目" })).json() as { project: { id: string } }).project.id;

    const tpl = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "锚定模板",
      stages: [{ position: 0, name: "人工审核", kind: "human_only", promptTemplate: "版本0", autoAdvance: false }],
    })).json() as { template: { id: string; version: number; stages: Array<{ id: string }> } }).template;

    const t1 = (await (await human(desk, auth, "POST", "/api/tasks", { projectId: projId, title: "任务一", templateId: tpl.id })).json() as { task: { id: string } }).task.id;
    const t2 = (await (await human(desk, auth, "POST", "/api/tasks", { projectId: projId, title: "任务二", templateId: tpl.id })).json() as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${t1}/start`, {})).status).toBe(200);
    expect((await human(desk, auth, "POST", `/api/tasks/${t2}/start`, {})).status).toBe(200);

    // Bump template to version 1, then simulate concurrent bump to version 2 before batch migration anchored at version 1.
    const saved1 = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      version: 0,
      stages: [{ id: tpl.stages[0]!.id, position: 0, name: "人工审核", kind: "human_only", promptTemplate: "版本1", autoAdvance: false }],
    });
    expect(saved1.status).toBe(200);
    const saved2 = await human(desk, auth, "PATCH", `/api/templates/${tpl.id}`, {
      version: 1,
      stages: [{ id: tpl.stages[0]!.id, position: 0, name: "人工审核", kind: "human_only", promptTemplate: "版本2", autoAdvance: false }],
    });
    expect(saved2.status).toBe(200);

    // Calling migrateTemplateTasks anchored at version 1 skips both tasks with migration_stale_plan (English, no CJK).
    const staleReport = migrateTemplateTasks(desk.store, tpl.id, { kind: "agent", name: "admin" }, "en", {
      includeTranslations: false,
      expectedTemplateVersion: 1,
    });
    expect(staleReport.counts).toMatchObject({ candidates: 2, migrated: 0, skipped: 2 });
    for (const item of staleReport.results) {
      expect(item.outcome).toBe("skipped");
      expect(item.reasons[0]?.code).toBe("migration_stale_plan");
      expect(item.reasons[0]?.message).not.toMatch(CJK);
      expect(item.reasons[0]).not.toHaveProperty("messageByLanguage");
    }
    expect(desk.store.workflow.listTaskStages(t1)[0]?.prompt_template).toBe("版本0");
    expect(desk.store.workflow.listTaskStages(t2)[0]?.prompt_template).toBe("版本0");

    // Mid-batch concurrent bump: after migrating t1 at version 2, template moves to version 3 -> t2 is skipped!
    const origTx = desk.store.transaction.bind(desk.store);
    let migratedFirst = false;
    desk.store.transaction = ((fn: () => unknown) => {
      const out = origTx(fn);
      if (!migratedFirst) {
        migratedFirst = true;
        desk.store.templates.updateWorkflowTemplate(tpl.id, {
          updated_at: new Date().toISOString(),
          stages: [{ id: tpl.stages[0]!.id, position: 0, name: "人工审核", kind: "human_only", prompt_template: "版本3", connection_id: null, cwd: null, provider: null, mode_id: null, thinking_option_id: null, model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, wait_until: null, wait_until_time: null, wait_timezone: null, auto_advance: 0, default_reject_position: null, allow_agent_edit_task: 0, allow_agent_edit_future_stages: 0 }],
        });
      }
      return out;
    }) as typeof desk.store.transaction;
    let midBatchReport;
    try {
      midBatchReport = migrateTemplateTasks(desk.store, tpl.id, { kind: "agent", name: "admin" }, "en", {
        includeTranslations: false,
        expectedTemplateVersion: 2,
      });
    } finally {
      desk.store.transaction = origTx;
    }
    const orderedIds = desk.store.tasks.listTasksByTemplate(tpl.id).map((row) => row.id);
    const [firstTaskId, secondTaskId] = orderedIds;
    expect(midBatchReport.counts).toMatchObject({ candidates: 2, migrated: 1, skipped: 1 });
    expect(midBatchReport.results.find((r) => r.taskId === firstTaskId)?.outcome).toBe("migrated");
    expect(midBatchReport.results.find((r) => r.taskId === secondTaskId)?.outcome).toBe("skipped");
    expect(midBatchReport.results.find((r) => r.taskId === secondTaskId)?.reasons[0]?.code).toBe("migration_stale_plan");
    expect(desk.store.workflow.listTaskStages(firstTaskId!)[0]?.prompt_template).toBe("版本2");
    expect(desk.store.workflow.listTaskStages(secondTaskId!)[0]?.prompt_template).toBe("版本0");

    // MCP update_template with migrateTasks: false updates only template; non-boolean migrateTasks returns 400 bad_field.
    const badMigrate = await callMcpErr(desk, admin, "update_template", {
      templateId: tpl.id,
      version: 3,
      name: "非布尔",
      migrateTasks: "yes",
    });
    expect(badMigrate.status).toBe(400);
    expect(badMigrate.code).toBe("bad_field");
    expect(desk.store.templates.getWorkflowTemplate(tpl.id)?.version).toBe(3);

    const noMigrate = await callMcpOk(desk, admin, "update_template", {
      templateId: tpl.id,
      version: 3,
      name: "仅保存不迁移",
      migrateTasks: false,
    }) as { template: { version: number; name: string }; migration?: unknown };
    expect(noMigrate.template).toMatchObject({ name: "仅保存不迁移", version: 4 });
    expect(noMigrate.migration).toBeUndefined();
    expect(desk.store.workflow.listTaskStages(secondTaskId!)[0]?.prompt_template).toBe("版本0");
  });

  it("keeps stage tokens forbidden from updating templates or projects even with a valid version", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connId = catalogConnectionFor(desk.store);
    const projId = (await (await human(desk, auth, "POST", "/api/projects", {
      name: "令牌测试",
      defaultConnectionId: connId,
      defaultCwd: "/work/app",
    })).json() as { project: { id: string } }).project.id;
    const tplId = (await (await human(desk, auth, "POST", "/api/templates", {
      name: "令牌模板",
      catalogConnectionId: connId,
      stages: [{ position: 0, name: "执行", kind: "agent", modelCandidates: [{ provider: "omp/test" }] }],
    })).json() as { template: { id: string } }).template.id;
    const taskId = (await (await human(desk, auth, "POST", "/api/tasks", { projectId: projId, title: "任务", templateId: tplId })).json() as { task: { id: string } }).task.id;
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, runId);

    expect((await agent(desk, runToken, "PATCH", `/api/agent/v1/projects/${projId}`, { version: 0, name: "越权" })).status).toBe(403);
    expect((await agent(desk, runToken, "PATCH", `/api/agent/v1/templates/${tplId}`, { version: 0, name: "越权" })).status).toBe(403);
  });
});

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function humanRaw(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, rawBody: string) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    body: rawBody,
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      [FOLIO_LANGUAGE_HEADER]: "zh-CN",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function issueAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "管理测试" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function callMcpOk(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [FOLIO_LANGUAGE_HEADER]: "zh-CN" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError, body.result?.content?.[0]?.text).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}");
}

async function callMcpErr(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<{ status: number; code: string; message: string }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [FOLIO_LANGUAGE_HEADER]: "zh-CN" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as { status: number; code: string; message: string };
}
