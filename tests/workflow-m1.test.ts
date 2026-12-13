import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DeskStore, seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID } from "../server/db.js";
import { openDesk } from "../server/open.js";
import { isTaskLinkDuplicate } from "../server/workflow-api.js";
import { fixturePassphrase, authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow schema upgrade", () => {
  it("only backfills missing columns on a sparse fixture, not a full pre-workflow upgrade", () => {
    // This fixture is intentionally incomplete: task_stages and stage_runs have no foreign keys
    // and omit columns such as provider. It only checks idempotent ALTER of missing columns.
    const root = mkdtempSync(path.join(tmpdir(), "folio-old-workflow-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL,
        next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects(id, name, summary, created_at, updated_at)
        VALUES ('prj_old', '旧项目', '', 't0', 't0');
      INSERT INTO tasks(
        id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
        reviewer_name, next_action, acceptance_criteria, created_at, updated_at
      ) VALUES (
        'tsk_old', 'prj_old', '旧任务', '', 'backlog', 'human', '负责人', NULL,
        '负责人', '', '', 't0', 't0'
      );
      CREATE TABLE workflow_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE workflow_stages (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        prompt_template TEXT NOT NULL DEFAULT '',
        connection_id TEXT,
        cwd TEXT,
        provider TEXT,
        mode_id TEXT,
        thinking_option_id TEXT,
        auto_advance INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO workflow_templates(id, name, description, created_at, updated_at)
        VALUES ('tpl_old', '旧模板', '', 't0', 't0');
      INSERT INTO workflow_stages(id, template_id, position, name, kind, provider, created_at, updated_at)
        VALUES ('stg_old', 'tpl_old', 0, '旧阶段', 'agent_auto', 'omp/viate/grok-4.7', 't0', 't0');
      CREATE TABLE task_stages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        source_stage_id TEXT,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        prompt_template TEXT NOT NULL DEFAULT '',
        auto_advance INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
        VALUES ('tstg_old', 'tsk_old', 0, '旧快照', 'human_only', 't0', 't0');
      CREATE TABLE stage_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at)
        VALUES ('run_old', 'tsk_old', 'tstg_old', 1, 'human_only', 'waiting_human', 't0', 't0');
    `);
    raw.close();

    const store = new DeskStore(file);
    const project = store.getProject("prj_old");
    const task = store.getTask("tsk_old");
    expect(project?.name).toBe("旧项目");
    expect(project?.default_template_id).toBeNull();
    expect(project?.default_connection_id).toBeNull();
    expect(project?.default_cwd).toBe("");
    expect(task?.title).toBe("旧任务");
    expect(task?.template_id).toBeNull();
    expect(task?.current_stage_id).toBeNull();
    expect(task?.workflow_state).toBe("idle");
    expect(store.listWorkflowTemplates().map((template) => template.name)).toEqual(["旧模板"]);
    const legacyStage = store.db.prepare("SELECT model_candidates_json FROM workflow_stages WHERE id = 'stg_old'").get() as {
      model_candidates_json: string;
    };
    const legacyTaskStage = store.db.prepare("SELECT model_candidates_json FROM task_stages WHERE id = 'tstg_old'").get() as {
      model_candidates_json: string;
    };
    const legacyRun = store.db.prepare("SELECT candidate_index, fallback_history_json FROM stage_runs WHERE id = 'run_old'").get() as {
      candidate_index: number;
      fallback_history_json: string;
    };
    expect(JSON.parse(legacyStage.model_candidates_json)).toEqual([
      { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
    ]);
    expect(legacyTaskStage.model_candidates_json).toBe("[]");
    expect(legacyRun.candidate_index).toBe(0);
    expect(legacyRun.fallback_history_json).toBe("[]");

    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((table) => table.name));
    for (const name of [
      "workflow_templates",
      "workflow_stages",
      "task_stages",
      "stage_runs",
      "run_tokens",
      "comments",
      "attachments",
      "task_links",
    ]) {
      expect(names.has(name)).toBe(true);
    }

    store.close();
    const again = new DeskStore(file);
    expect(again.getTask("tsk_old")?.title).toBe("旧任务");
    expect(again.listWorkflowTemplates().map((template) => template.name)).toEqual(["旧模板"]);
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("seeds the standard template only when asked, and deletes cascade", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-workflow-seed-"));
    const store = new DeskStore(path.join(root, "desk.sqlite"));
    expect(store.listWorkflowTemplates()).toEqual([]);
    const first = seedStandardWorkflowTemplate(store);
    const second = seedStandardWorkflowTemplate(store);
    expect(second).toEqual({ id: first.id, created: false });
    expect(first.id).toBe(STANDARD_TEMPLATE_ID);
    expect(store.listWorkflowTemplates()).toHaveLength(1);
    const stages = store.listWorkflowStages(first.id);
    expect(stages.map((stage) => stage.name)).toEqual(["需求澄清", "方案设计", "开发实现", "独立审查", "人工验收"]);
    expect(stages.map((stage) => stage.kind)).toEqual([
      "agent",
      "agent",
      "agent",
      "agent",
      "human_only",
    ]);
    expect(stages.map((stage) => stage.position)).toEqual([0, 1, 2, 3, 4]);
    expect(JSON.parse(stages[0]?.model_candidates_json ?? "[]").map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/gpt-6.2-sol",
      "omp/viate/grok-4.7",
    ]);
    expect(stages[0]?.provider).toBe("omp/viate/gpt-6.2-sol");
    expect(JSON.parse(stages[1]?.model_candidates_json ?? "[]").map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "omp/cursor/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(JSON.parse(stages[2]?.model_candidates_json ?? "[]").map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "omp/cursor/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(JSON.parse(stages[3]?.model_candidates_json ?? "[]").map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/gpt-6.2-sol",
      "omp/viate/grok-4.7",
    ]);
    expect(JSON.parse(stages[4]?.model_candidates_json ?? "null")).toEqual([]);

    const now = "2026-11-25T00:00:00.000Z";
    store.insertProject({
      id: "prj_a",
      name: "甲",
      summary: "",
      default_template_id: first.id,
      default_connection_id: null,
      default_cwd: "",
      created_at: now,
      updated_at: now,
    });
    store.insertProject({
      id: "prj_b",
      name: "乙",
      summary: "",
      default_template_id: null,
      default_connection_id: null,
      default_cwd: "",
      created_at: now,
      updated_at: now,
    });
    store.insertTaskWithTemplate(taskRow("tsk_a", "prj_a", now), first.id);
    store.insertTaskWithTemplate(taskRow("tsk_b", "prj_b", now), null);
    expect(store.listTaskStages("tsk_a")).toHaveLength(5);
    expect(store.listTaskStages("tsk_b")).toEqual([]);
    store.insertComment({
      id: "cmt_1",
      task_id: "tsk_a",
      stage_run_id: null,
      actor_type: "human",
      body: "先看这里",
      actor_name: "负责人",
      created_at: now,
    });
    store.insertTaskLink({
      id: "lnk_1",
      source_task_id: "tsk_a",
      target_task_id: "tsk_b",
      relation: "blocks",
      unlock_stage_id: null,
      created_at: now,
      created_by: "负责人",
    });
    store.deleteTask("tsk_a");
    expect(store.listTaskStages("tsk_a")).toEqual([]);
    expect(store.listComments("tsk_a")).toEqual([]);
    expect(store.listTaskLinks("tsk_b")).toEqual([]);
    expect(store.getTask("tsk_b")?.title).toBe("任务");
    store.deleteWorkflowTemplate(first.id, { actorType: "human", actorName: "负责人", actorTokenId: null, entry: "human_rest" });
    expect(store.listWorkflowStages(first.id)).toEqual([]);
    expect(store.getProject("prj_a")?.default_template_id).toBeNull();
    expect(store.listTaskStages("tsk_b")).toEqual([]);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("does not duplicate a renamed preset or adopt a custom template with the preset name", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-preset-id-"));
    const store = new DeskStore(path.join(root, "desk.sqlite"));
    const now = "2026-11-25T00:00:00.000Z";
    store.insertWorkflowTemplate({
      id: "tpl_custom_same_name",
      name: "标准研发流程",
      description: "自定义",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    });
    const seeded = seedStandardWorkflowTemplate(store);
    expect(seeded).toEqual({ id: STANDARD_TEMPLATE_ID, created: true });
    expect(store.listWorkflowTemplates()).toHaveLength(2);
    store.updateWorkflowTemplate(seeded.id, { name: "改过的预设", description: "仍是预设", updated_at: now });
    expect(seedStandardWorkflowTemplate(store)).toEqual({ id: STANDARD_TEMPLATE_ID, created: false });
    expect(store.listWorkflowTemplates()).toHaveLength(2);
    expect(store.getWorkflowTemplate(STANDARD_TEMPLATE_ID)?.name).toBe("改过的预设");
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("upgrades a pre-workflow database and keeps task detail, snapshots, cascades, and a second open", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-pre-workflow-"));
    const dataDir = path.join(root, "desk");
    mkdirSync(dataDir);
    const file = path.join(dataDir, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(PRE_WORKFLOW_SCHEMA);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
      reviewer_name, next_action, acceptance_criteria, created_at, updated_at
    ) VALUES ('tsk_old', 'prj_old', '旧任务', '', 'backlog', 'human', '负责人', NULL, '负责人', '', '', 't0', 't0')`).run();
    raw.close();

    const desk = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
      { opener: () => new FakeSession(), waitTimeoutMs: 30 },
    );
    opened.push({ root, close: desk.close });
    expect(desk.store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(desk.store.db.prepare("PRAGMA foreign_key_list(task_stages)").all()).toHaveLength(1);
    expect(desk.store.db.prepare("PRAGMA foreign_key_list(stage_runs)").all()).toHaveLength(2);
    const taskStageColumns = new Set(
      (desk.store.db.prepare("PRAGMA table_info(task_stages)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    const stageRunColumns = new Set(
      (desk.store.db.prepare("PRAGMA table_info(stage_runs)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    expect(taskStageColumns.has("provider")).toBe(true);
    expect(stageRunColumns.has("provider")).toBe(true);
    const indexes = new Set(
      (desk.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((row) => row.name),
    );
    for (const name of ["idx_task_stages_task", "idx_stage_runs_stage", "idx_run_tokens_run", "idx_comments_task", "idx_attachments_task", "idx_task_links_source"]) {
      expect(indexes.has(name)).toBe(true);
    }
    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const detail = await desk.app.request("http://localhost/api/tasks/tsk_old", authed(auth));
    expect(detail.status).toBe(200);
    expect((await detail.json()).task.title).toBe("旧任务");

    const template = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "升级后",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/viate/grok-4.7", modeId: "full", thinkingOptionId: "high" }],
      }),
    }));
    expect(template.status).toBe(201);
    const templateId = (await template.json()).template.id as string;
    const created = await jsonRequest(desk, auth, "/api/tasks", { projectId: "prj_old", title: "新快照", templateId });
    expect(created.status).toBe(201);
    const taskId = (await created.json()).task.id as string;
    bindTaskSnapshot(desk.store, taskId, templateId);
    const snap = await (await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth))).json();
    expect(snap.stages[0].modelCandidates).toEqual([
      { provider: "omp/viate/grok-4.7", modeId: "full", thinkingOptionId: "high" },
    ]);

    const now = "2026-11-25T00:00:00.000Z";
    const stageId = snap.stages[0].id as string;
    desk.store.insertStageRun({
      id: "run_up",
      task_id: taskId,
      task_stage_id: stageId,
      attempt: 1,
      kind: "agent",
      status: "running",
      connection_id: null,
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      provider: "omp/viate/grok-4.7",
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      pending_switch_json: null,
      cwd: null,
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    desk.store.insertRunToken({
      id: "rtok_up",
      stage_run_id: "run_up",
      task_id: taskId,
      token_hash: "hash_up",
      actor_name: "开发",
      created_at: now,
      revoked_at: null,
    });
    desk.store.insertComment({
      id: "cmt_up",
      task_id: taskId,
      stage_run_id: "run_up",
      actor_type: "human",
      body: "还在",
      actor_name: "负责人",
      created_at: now,
    });
    desk.store.insertAttachment({
      id: "att_up",
      task_id: taskId,
      stage_run_id: "run_up",
      filename: "note.txt",
      mime_type: "text/plain",
      size_bytes: 1,
      sha256: "abc",
      storage_backend: "local",
      storage_key: `${taskId}/att_up`,
      uploaded_by_type: "human",
      uploaded_by_name: "负责人",
      created_at: now,
    });
    desk.store.db.prepare("DELETE FROM stage_runs WHERE id = 'run_up'").run();
    expect(desk.store.getComment("cmt_up")?.stage_run_id).toBeNull();
    expect(desk.store.getAttachment("att_up")?.stage_run_id).toBeNull();
    expect(desk.store.listRunTokens("run_up")).toEqual([]);
    desk.store.deleteTask(taskId);
    expect(desk.store.getComment("cmt_up")).toBeNull();
    expect(desk.store.getAttachment("att_up")).toBeNull();
    expect(desk.store.listTaskStages(taskId)).toEqual([]);
    expect(desk.store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    await desk.close();
    opened.pop();
    const again = new DeskStore(file);
    expect(again.getTask("tsk_old")?.title).toBe("旧任务");
    expect(again.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("backfills a single candidate for legacy stages that already stored a provider", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-candidate-backfill-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        owner_type TEXT NOT NULL, owner_name TEXT NOT NULL, owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL, next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_mid', '中', '', 't0', 't0');
      INSERT INTO tasks(
        id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
        reviewer_name, next_action, acceptance_criteria, created_at, updated_at
      ) VALUES ('tsk_mid', 'prj_mid', '中任务', '', 'backlog', 'human', '负责人', NULL, '负责人', '', '', 't0', 't0');
      CREATE TABLE workflow_templates (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE workflow_stages (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        prompt_template TEXT NOT NULL DEFAULT '', connection_id TEXT, cwd TEXT,
        provider TEXT, mode_id TEXT, thinking_option_id TEXT,
        model_candidates_json TEXT NOT NULL DEFAULT '[]', auto_advance INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_stages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_stage_id TEXT, position INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        prompt_template TEXT NOT NULL DEFAULT '', connection_id TEXT, cwd TEXT,
        provider TEXT, mode_id TEXT, thinking_option_id TEXT,
        model_candidates_json TEXT NOT NULL DEFAULT '[]', auto_advance INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_mid', '中模板', '', 't0', 't0');
      INSERT INTO workflow_stages(
        id, template_id, position, name, kind, provider, mode_id, thinking_option_id, model_candidates_json, created_at, updated_at
      ) VALUES ('stg_mid', 'tpl_mid', 0, '开发', 'agent_auto', 'omp/cursor/grok-4.7', 'full', 'high', '[]', 't0', 't0');
      INSERT INTO task_stages(
        id, task_id, position, name, kind, provider, mode_id, thinking_option_id, model_candidates_json, created_at, updated_at
      ) VALUES ('tstg_mid', 'tsk_mid', 0, '开发快照', 'agent_auto', 'codex/gpt-6.1-sol', NULL, NULL, '[]', 't0', 't0');
    `);
    raw.close();
    const store = new DeskStore(file);
    expect(JSON.parse((store.db.prepare("SELECT model_candidates_json FROM workflow_stages WHERE id = 'stg_mid'").get() as { model_candidates_json: string }).model_candidates_json)).toEqual([
      { provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" },
    ]);
    expect(JSON.parse((store.db.prepare("SELECT model_candidates_json FROM task_stages WHERE id = 'tstg_mid'").get() as { model_candidates_json: string }).model_candidates_json)).toEqual([
      { provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null },
    ]);
    expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    store.close();
    const again = new DeskStore(file);
    expect(JSON.parse((again.db.prepare("SELECT model_candidates_json FROM task_stages WHERE id = 'tstg_mid'").get() as { model_candidates_json: string }).model_candidates_json)[0].provider).toBe("codex/gpt-6.1-sol");
    again.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("workflow human API", () => {
  it("snapshots template stages onto a task and keeps that copy when the template changes", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "文档流程",
        description: "写文档",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [
          {
            name: "起草",
            kind: "agent",
            promptTemplate: "先写草稿",
            position: 0,
            autoAdvance: true,
            modelCandidates: [
              { provider: "omp/viate/grok-4.7", modeId: "full", thinkingOptionId: "high" },
              { provider: "codex/gpt-6.1-sol" },
            ],
          },
          { name: "定稿", kind: "human_only", promptTemplate: "人来收", position: 1, autoAdvance: false },
        ],
      }),
    }));
    expect(created.status).toBe(201);
    const template = (await created.json()).template as {
      id: string;
      stages: Array<{ name: string; kind: string; provider: string | null; modeId: string | null; modelCandidates: Array<{ provider: string }> }>;
    };
    expect(template.stages.map((stage) => stage.kind)).toEqual(["agent", "human_only"]);
    expect(template.stages[0]?.provider).toBe("omp/viate/grok-4.7");
    expect(template.stages[0]?.modeId).toBe("full");
    expect(template.stages[0]?.modelCandidates.map((item) => item.provider)).toEqual(["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);

    const providerOnly = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "单模型",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [{ name: "开发", kind: "agent", position: 0, provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" }],
      }),
    }));
    expect(providerOnly.status).toBe(201);
    const providerBody = await providerOnly.json();
    expect(providerBody.template.stages[0].modelCandidates).toEqual([
      { provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" },
    ]);
    expect(providerBody.template.stages[0].provider).toBe("omp/cursor/grok-4.7");

    const badKind = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "坏模板",
        stages: [{ name: "一步", kind: "robot", position: 0 }],
      }),
    }));
    expect(badKind.status).toBe(400);

    const badPosition = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "跳号",
        stages: [
          { name: "一", kind: "agent", position: 0 },
          { name: "三", kind: "agent", position: 2 },
        ],
      }),
    }));
    expect(badPosition.status).toBe(400);

    const project = await jsonRequest(desk, auth, "/api/projects", {
      name: "文档项目",
      defaultTemplateId: template.id,
      defaultCwd: "/work/docs",
    });
    expect(project.status).toBe(201);
    const projectId = (await project.json()).project.id as string;

    const inherited = await jsonRequest(desk, auth, "/api/tasks", { projectId, title: "写说明" });
    expect(inherited.status).toBe(201);
    const inheritedBody = await inherited.json();
    bindTaskSnapshot(desk.store, inheritedBody.task.id, template.id);
    const inheritedTask = (await (await desk.app.request(`http://localhost/api/tasks/${inheritedBody.task.id}`, authed(auth))).json()).task;
    expect(inheritedTask.templateId).toBe(template.id);
    expect(inheritedTask.workflowState).toBe("idle");
    expect(inheritedTask.currentStageId).toBeNull();

    const patched = await desk.app.request(`http://localhost/api/templates/${template.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({
        name: "文档流程 v2",
        stages: [{ name: "只剩审阅", kind: "human_only", position: 0, promptTemplate: "改过了" }],
      }),
    }));
    expect(patched.status).toBe(200);
    const detail = await desk.app.request(`http://localhost/api/tasks/${inheritedBody.task.id}`, authed(auth));
    const detailBody = await detail.json();
    expect(detailBody.stages.map((stage: { name: string; promptTemplate: string }) => stage.name)).toEqual(["起草", "定稿"]);
    expect(detailBody.stages[0].promptTemplate).toBe("先写草稿");
    expect(detailBody.stages[0].modelCandidates.map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(detailBody.runs).toEqual([]);
    expect(detailBody.comments).toEqual([]);
    expect(detailBody.attachments).toEqual([]);
    expect(detailBody.links).toEqual([]);

    const fresh = await jsonRequest(desk, auth, "/api/tasks", { projectId, title: "再写一版" });
    const freshBody = await fresh.json();
    bindTaskSnapshot(desk.store, freshBody.task.id, template.id);
    const freshDetail = await (await desk.app.request(`http://localhost/api/tasks/${freshBody.task.id}`, authed(auth))).json();
    expect(freshDetail.stages.map((stage: { name: string }) => stage.name)).toEqual(["只剩审阅"]);

    const seeded = await desk.app.request("http://localhost/api/templates/seed-defaults", authed(auth, { method: "POST" }));
    expect(seeded.status).toBe(201);
    const seededAgain = await desk.app.request("http://localhost/api/templates/seed-defaults", authed(auth, { method: "POST" }));
    expect(seededAgain.status).toBe(200);
    const seededBody = await seeded.json();
    const seededAgainBody = await seededAgain.json();
    expect(seededAgainBody.template.id).toBe(seededBody.template.id);
    expect(seededAgainBody.created).toBe(false);
    expect(seededBody.template.stages[0].modelCandidates[0].provider).toBe("omp/viate/gpt-6.2-sol");
    expect(seededBody.template.stages[2].modelCandidates.map((item: { provider: string }) => item.provider)).toEqual([
      "omp/viate/grok-4.7",
      "omp/cursor/grok-4.7",
      "codex/gpt-6.1-sol",
    ]);
    expect(seededBody.template.stages[4].modelCandidates).toEqual([]);
  });

  it("requires a human session for templates, comments, links, and project defaults", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const anonymous = await desk.app.request("http://localhost/api/templates");
    expect(anonymous.status).toBe(401);
    const noCsrf = await desk.app.request("http://localhost/api/templates", {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ name: "无令牌" }),
    });
    expect(noCsrf.status).toBe(403);

    const projectA = await (await jsonRequest(desk, auth, "/api/projects", { name: "代码" })).json();
    const projectB = await (await jsonRequest(desk, auth, "/api/projects", { name: "文档" })).json();
    const taskA = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: projectA.project.id, title: "实现接口" })).json();
    const taskB = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: projectB.project.id, title: "写接口说明" })).json();

    const comment = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/comments`, { body: "口径先对齐" });
    expect(comment.status).toBe(201);
    const commentBody = await comment.json();
    expect(commentBody.comment.body).toBe("口径先对齐");
    expect(commentBody.comment.actorType).toBe("human");

    const selfLink = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskA.task.id,
      relation: "relates_to",
    });
    expect(selfLink.status).toBe(400);
    const missing = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: "tsk_missing",
      relation: "blocks",
    });
    expect(missing.status).toBe(404);
    const badRelation = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "depends_on",
    });
    expect(badRelation.status).toBe(400);

    const linked = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "blocks",
    });
    expect(linked.status).toBe(201);
    const link = (await linked.json()).link;
    expect(link.relation).toBe("blocks");
    expect(link.peer).toMatchObject({
      id: taskB.task.id,
      title: "写接口说明",
      projectId: projectB.project.id,
      projectName: "文档",
      status: "backlog",
      workflowState: "idle",
      currentStageName: null,
    });
    const duplicate = await jsonRequest(desk, auth, `/api/tasks/${taskA.task.id}/links`, {
      targetTaskId: taskB.task.id,
      relation: "blocks",
    });
    expect(duplicate.status).toBe(409);

    const fromOther = await (await desk.app.request(`http://localhost/api/tasks/${taskB.task.id}`, authed(auth))).json();
    expect(fromOther.links).toHaveLength(1);
    expect(fromOther.links[0].peer.title).toBe("实现接口");
    expect(fromOther.comments).toEqual([]);
    expect(fromOther.links[0].id).toBe(link.id);

    const removedComment = await desk.app.request(
      `http://localhost/api/tasks/${taskA.task.id}/comments/${commentBody.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedComment.status).toBe(200);
    const removedLink = await desk.app.request(
      `http://localhost/api/tasks/${taskA.task.id}/links/${link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedLink.status).toBe(200);
    const after = await (await desk.app.request(`http://localhost/api/tasks/${taskA.task.id}`, authed(auth))).json();
    expect(after.comments).toEqual([]);
    expect(after.links).toEqual([]);

    const cleared = await desk.app.request(`http://localhost/api/projects/${projectA.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ defaultCwd: "", defaultTemplateId: null }),
    }));
    expect(cleared.status).toBe(200);
    const clearedBody = await cleared.json();
    expect(clearedBody.project.defaultCwd).toBe("");
    expect(clearedBody.project.defaultTemplateId).toBeNull();
  });

  it("keeps task creation working after the default template is deleted", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const template = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "会删",
      description: "说明",
      stages: [{ name: "只此一步", kind: "human_only", position: 0 }],
    })).json();
    const project = await (await jsonRequest(desk, auth, "/api/projects", {
      name: "默认模板项目",
      defaultTemplateId: template.template.id,
    })).json();
    const first = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "先有快照" });
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    bindTaskSnapshot(desk.store, firstBody.task.id, template.template.id);
    const before = await (await desk.app.request(`http://localhost/api/tasks/${firstBody.task.id}`, authed(auth))).json();
    expect(before.stages).toHaveLength(1);
    const removed = await desk.app.request(`http://localhost/api/templates/${template.template.id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    const again = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "删模板之后" });
    expect(again.status).toBe(201);
    expect((await again.json()).task.templateId).toBeNull();
    const after = await (await desk.app.request(`http://localhost/api/tasks/${firstBody.task.id}`, authed(auth))).json();
    expect(after.stages.map((stage: { name: string }) => stage.name)).toEqual(["只此一步"]);
    expect(after.task.templateId).toBe(template.template.id);
    const projectAfter = await (await desk.app.request(`http://localhost/api/projects`, authed(auth))).json();
    expect(projectAfter.projects.find((item: { id: string }) => item.id === project.project.id).defaultTemplateId).toBeNull();
    // A dangling default left by old data is not resolved or rewritten by creation.
    desk.store.db.prepare("UPDATE projects SET default_template_id = ? WHERE id = ?").run("tpl_missing", project.project.id);
    const dangling = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "悬空默认" });
    expect(dangling.status).toBe(201);
    const danglingTask = (await dangling.json()).task;
    expect(danglingTask.templateId).toBeNull();
    const start = await jsonRequest(desk, auth, `/api/tasks/${danglingTask.id}/start`, {});
    expect(start.status).toBe(400);
    expect(await start.json()).toMatchObject({ error: { code: "bad_template" } });
    expect(desk.store.listTaskStages(danglingTask.id)).toEqual([]);
  });

  it("rejects an invalid template update without writing any of it", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "原名",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "别动" }],
    })).json();
    const before = created.template;
    const patched = await desk.app.request(`http://localhost/api/templates/${before.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ name: "新名字", description: "新说明", stages: [] }),
    }));
    expect(patched.status).toBe(400);
    const after = await (await desk.app.request(`http://localhost/api/templates/${before.id}`, authed(auth))).json();
    expect(after.template.name).toBe("原名");
    expect(after.template.description).toBe("原说明");
    expect(after.template.updatedAt).toBe(before.updatedAt);
    expect(after.template.stages.map((stage: { name: string; promptTemplate: string }) => [stage.name, stage.promptTemplate])).toEqual([["原阶段", "别动"]]);
  });

  it("refuses empty stage lists and will not bind an empty template", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const omitted = await jsonRequest(desk, auth, "/api/templates", { name: "没阶段" });
    expect(omitted.status).toBe(400);
    const empty = await jsonRequest(desk, auth, "/api/templates", { name: "空列表", stages: [] });
    expect(empty.status).toBe(400);
    const now = new Date().toISOString();
    desk.store.insertWorkflowTemplate({
      id: "tpl_empty",
      name: "空模板",
      description: "",
      catalog_connection_id: null,
      max_rejects: 3,
      reject_limit_prompt: "",
      created_at: now,
      updated_at: now,
    });
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "空默认" })).json();
    const bound = await desk.app.request(`http://localhost/api/projects/${project.project.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ defaultTemplateId: "tpl_empty" }),
    }));
    expect(bound.status).toBe(400);
    const created = await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "不能用空模板", templateId: "tpl_empty" });
    expect(created.status).toBe(400);
  });

  it("updates comments and links and rejects another task's ids", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "甲" })).json();
    const otherProject = await (await jsonRequest(desk, auth, "/api/projects", { name: "乙" })).json();
    const task = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "主任务" })).json();
    const peer = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: otherProject.project.id, title: "对端" })).json();
    const stranger = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: otherProject.project.id, title: "无关" })).json();
    const comment = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/comments`, { body: "原文" })).json();
    const edited = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ body: "改过" }) }),
    );
    expect(edited.status).toBe(200);
    expect((await edited.json()).comment.body).toBe("改过");
    const detail = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(detail.activity.some((item: { kind: string }) => item.kind === "comment_updated")).toBe(true);
    const blank = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ body: "  " }) }),
    );
    expect(blank.status).toBe(400);
    const crossComment = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ body: "越权" }) }),
    );
    expect(crossComment.status).toBe(404);
    const crossDelete = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossDelete.status).toBe(404);

    const linked = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, {
      targetTaskId: peer.task.id,
      relation: "relates_to",
    })).json();
    const changed = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ relation: "blocks" }) }),
    );
    expect(changed.status).toBe(200);
    expect((await changed.json()).link.relation).toBe("blocks");
    await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, { targetTaskId: peer.task.id, relation: "relates_to" });
    const duplicate = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "PATCH", body: JSON.stringify({ relation: "relates_to" }) }),
    );
    expect(duplicate.status).toBe(409);
    const crossLink = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/links/${linked.link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossLink.status).toBe(404);

    const uploaded = await desk.app.request(`http://localhost/api/tasks/${task.task.id}/attachments`, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "x-desk-csrf": auth.csrf },
      body: fileForm(Buffer.from("x"), "x.txt"),
    });
    expect(uploaded.status).toBe(201);
    const attachmentId = (await uploaded.json()).attachment.id as string;
    const crossFile = await desk.app.request(
      `http://localhost/api/tasks/${stranger.task.id}/attachments/${attachmentId}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(crossFile.status).toBe(404);
  });

  it("rejects prototype keys, non-booleans, bad JSON, and oversized candidate lists", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const kind = await jsonRequest(desk, auth, "/api/templates", {
      name: "原型",
      stages: [{ name: "一步", kind: "constructor", position: 0 }],
    });
    expect(kind.status).toBe(400);
    const flag = await jsonRequest(desk, auth, "/api/templates", {
      name: "布尔",
      stages: [{ name: "一步", kind: "human_only", position: 0, autoAdvance: "yes" }],
    });
    expect(flag.status).toBe(400);
    const tooMany = await jsonRequest(desk, auth, "/api/templates", {
      name: "太多候选",
      stages: [{
        name: "一步",
        kind: "agent",
        position: 0,
        modelCandidates: Array.from({ length: 17 }, (_item, index) => ({ provider: `codex/m${index}` })),
      }],
    });
    expect(tooMany.status).toBe(400);
    const badJson = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: "{",
    }));
    expect(badJson.status).toBe(400);
    const arrayBody = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: "[]",
    }));
    expect(arrayBody.status).toBe(400);
    const project = await (await jsonRequest(desk, auth, "/api/projects", { name: "约束" })).json();
    const left = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "左" })).json();
    const right = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "右" })).json();
    let checkError: unknown;
    try {
      desk.store.insertTaskLink({
        id: "lnk_bad",
        source_task_id: left.task.id,
        target_task_id: right.task.id,
        relation: "nope" as "blocks",
        unlock_stage_id: null,
        created_by: "负责人",
        created_at: new Date().toISOString(),
      });
    } catch (error) {
      checkError = error;
    }
    expect(isTaskLinkDuplicate(checkError)).toBe(false);
    const now = new Date().toISOString();
    desk.store.insertTaskLink({
      id: "lnk_ok",
      source_task_id: left.task.id,
      target_task_id: right.task.id,
      relation: "blocks",
      unlock_stage_id: null,
      created_by: "负责人",
      created_at: now,
    });
    let uniqueError: unknown;
    try {
      desk.store.insertTaskLink({
        id: "lnk_dup",
        source_task_id: left.task.id,
        target_task_id: right.task.id,
        relation: "blocks",
        unlock_stage_id: null,
        created_by: "负责人",
        created_at: now,
      });
    } catch (error) {
      uniqueError = error;
    }
    expect(isTaskLinkDuplicate(uniqueError)).toBe(true);
  });

  it("does not resurrect a template when a rename races a delete, and rolls back a failed stage write", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const created = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "会被删",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "留下" }],
    })).json();
    const id = created.template.id as string;
    const before = await (await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth))).json();
    const racing = gatedJson({ name: "复活" });
    const patching = desk.app.request(`http://localhost/api/templates/${id}`, authed(auth, {
      method: "PATCH",
      body: racing.body,
      duplex: "half",
    } as RequestInit));
    await racing.opened;
    const removed = await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    racing.release();
    const patched = await patching;
    expect(patched.status).toBe(404);
    const gone = await desk.app.request(`http://localhost/api/templates/${id}`, authed(auth));
    expect(gone.status).toBe(404);

    const again = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "要回滚",
      description: "原说明",
      stages: [{ name: "原阶段", kind: "human_only", position: 0, promptTemplate: "留下" }],
    })).json();
    const templateId = again.template.id as string;
    const stamp = again.template.updatedAt as string;
    expect(() => desk.store.updateWorkflowTemplate(templateId, {
      name: "不该留下",
      description: "不该留下",
      updated_at: "2099-01-01T00:00:00.000Z",
      stages: [{
        position: 0,
        name: "坏阶段",
        kind: "nope" as "human_only",
        prompt_template: "",
        connection_id: null,
        cwd: null,
        provider: null,
        mode_id: null,
        thinking_option_id: null,
        model_candidates_json: "[]",
        isolate_workspace: 0,
        delay_seconds: null,
        wait_until: null,
        wait_until_time: null,
        wait_timezone: null,
        auto_advance: 1,
        default_reject_position: null,
        allow_agent_edit_task: 0,
        allow_agent_edit_future_stages: 0,
      }],
    })).toThrow();
    const after = await (await desk.app.request(`http://localhost/api/templates/${templateId}`, authed(auth))).json();
    expect(after.template.name).toBe("要回滚");
    expect(after.template.description).toBe("原说明");
    expect(after.template.updatedAt).toBe(stamp);
    expect(after.template.stages.map((stage: { name: string; promptTemplate: string }) => [stage.name, stage.promptTemplate])).toEqual([["原阶段", "留下"]]);
    expect(before.template.name).toBe("会被删");
  });

  it("does not write a deleted template id back onto a project, or a deleted comment and link", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const template = await (await jsonRequest(desk, auth, "/api/templates", {
      name: "默认",
      stages: [{ name: "一步", kind: "human_only", position: 0 }],
    })).json();
    const project = await (await jsonRequest(desk, auth, "/api/projects", {
      name: "原项目",
      defaultTemplateId: template.template.id,
    })).json();
    const task = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "主任务" })).json();
    const peer = await (await jsonRequest(desk, auth, "/api/tasks", { projectId: project.project.id, title: "对端" })).json();
    const comment = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/comments`, { body: "原文" })).json();
    const link = await (await jsonRequest(desk, auth, `/api/tasks/${task.task.id}/links`, {
      targetTaskId: peer.task.id,
      relation: "relates_to",
    })).json();

    const renaming = gatedJson({ name: "新项目名" });
    const projectPatch = desk.app.request(`http://localhost/api/projects/${project.project.id}`, authed(auth, {
      method: "PATCH",
      body: renaming.body,
      duplex: "half",
    } as RequestInit));
    await renaming.opened;
    const removedTemplate = await desk.app.request(
      `http://localhost/api/templates/${template.template.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedTemplate.status).toBe(200);
    renaming.release();
    const renamed = await projectPatch;
    expect(renamed.status).toBe(200);
    const projectAfter = await renamed.json();
    expect(projectAfter.project.name).toBe("新项目名");
    expect(projectAfter.project.defaultTemplateId).toBeNull();

    const editing = gatedJson({ body: "不该写下" });
    const commentPatch = desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "PATCH", body: editing.body, duplex: "half" } as RequestInit),
    );
    await editing.opened;
    const removedComment = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/comments/${comment.comment.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedComment.status).toBe(200);
    editing.release();
    const edited = await commentPatch;
    expect(edited.status).toBe(404);
    const detail = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(detail.comments).toEqual([]);
    expect(detail.activity.some((item: { kind: string }) => item.kind === "comment_updated")).toBe(false);

    const relinking = gatedJson({ relation: "blocks" });
    const linkPatch = desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${link.link.id}`,
      authed(auth, { method: "PATCH", body: relinking.body, duplex: "half" } as RequestInit),
    );
    await relinking.opened;
    const removedLink = await desk.app.request(
      `http://localhost/api/tasks/${task.task.id}/links/${link.link.id}`,
      authed(auth, { method: "DELETE" }),
    );
    expect(removedLink.status).toBe(200);
    relinking.release();
    const relinked = await linkPatch;
    expect(relinked.status).toBe(404);
    const after = await (await desk.app.request(`http://localhost/api/tasks/${task.task.id}`, authed(auth))).json();
    expect(after.links).toEqual([]);
  });
});

function taskRow(id: string, projectId: string, now: string) {
  return {
    id,
    project_id: projectId,
    title: "任务",
    description: "",
    status: "backlog" as const,
    owner_type: "human" as const,
    owner_agent_key: null,
    owner_name: "负责人",
    reviewer_name: "负责人",
    next_action: "",
    acceptance_criteria: "",
    template_id: null,
    current_stage_id: null,
    workflow_state: "idle" as const,
    created_at: now,
    updated_at: now,
  };
}

async function jsonRequest(
  desk: { app: { request: (input: string, init?: RequestInit) => Promise<Response> | Response } },
  auth: { cookie: string; csrf: string },
  pathname: string,
  body: unknown,
): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method: "POST",
    body: JSON.stringify(body),
  }));
}

function fileForm(body: Buffer, filename: string): FormData {
  const form = new FormData();
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  form.set("file", new File([bytes], filename, { type: "text/plain" }));
  return form;
}

function gatedJson(payload: unknown): { body: ReadableStream<Uint8Array>; release: () => void; opened: Promise<void> } {
  let release: () => void = () => {};
  let markOpened: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve;
  });
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      markOpened();
      await gate;
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return { body, release, opened };
}

const PRE_WORKFLOW_SCHEMA = `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE agent_identities (
    id TEXT PRIMARY KEY, agent_key TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    owner_type TEXT NOT NULL, owner_name TEXT NOT NULL, owner_agent_key TEXT,
    reviewer_name TEXT NOT NULL, next_action TEXT NOT NULL DEFAULT '',
    acceptance_criteria TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE blockers (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    body TEXT NOT NULL, source TEXT NOT NULL, actor_name TEXT NOT NULL, resolved_at TEXT, created_at TEXT NOT NULL
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    label TEXT NOT NULL, href TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE activity (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    actor_type TEXT NOT NULL, actor_name TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE connections (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
    watch_enabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE agent_observations (
    connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL, payload_json TEXT NOT NULL, observed_at TEXT NOT NULL,
    PRIMARY KEY (connection_id, agent_id)
  );
  CREATE TABLE agent_tokens (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, agent_key TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, csrf TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE TABLE associations (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_title TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(task_id, connection_id, agent_id)
  );
  CREATE TABLE dispatches (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    connection_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_title TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE, message_id TEXT NOT NULL, prompt TEXT NOT NULL, state TEXT NOT NULL,
    paseo_status TEXT, last_message TEXT, error TEXT, allow_interrupt INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
`;
