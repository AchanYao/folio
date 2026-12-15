import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID } from "../server/store/templates.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

describe("workflow schema upgrade", () => {
  const opened: Array<{ root: string; close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (opened.length) {
      const item = opened.pop();
      if (!item) break;
      await item.close();
      await cleanup(item.root);
    }
  });

    it("only backfills missing columns on a sparse fixture, not a full pre-workflow upgrade", () => {
      const root = mkdtempSync(path.join(tmpdir(), "folio-old-workflow-"));
      try {
        // This fixture is intentionally incomplete: task_stages and stage_runs have no foreign keys
        // and omit columns such as provider. It only checks idempotent ALTER of missing columns.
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

        const store = new FolioStore(file);
        const project = store.tasks.getProject("prj_old");
        const task = store.tasks.getTask("tsk_old");
        expect(project?.name).toBe("旧项目");
        expect(project?.default_template_id).toBeNull();
        expect(project?.default_connection_id).toBeNull();
        expect(project?.default_cwd).toBe("");
        expect(task?.title).toBe("旧任务");
        expect(task?.template_id).toBeNull();
        expect(task?.current_stage_id).toBeNull();
        expect(task?.workflow_state).toBe("idle");
        expect(store.templates.listWorkflowTemplates().map((template) => template.name)).toEqual(["旧模板"]);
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
        const again = new FolioStore(file);
        expect(again.tasks.getTask("tsk_old")?.title).toBe("旧任务");
        expect(again.templates.listWorkflowTemplates().map((template) => template.name)).toEqual(["旧模板"]);
        again.close();
      } finally {
          rmSync(root, { recursive: true, force: true });
      }
  });
    it("seeds the standard template only when asked, and deletes cascade", () => {
      const root = mkdtempSync(path.join(tmpdir(), "folio-workflow-seed-"));
      try {
        const store = new FolioStore(path.join(root, "desk.sqlite"));
        expect(store.templates.listWorkflowTemplates()).toEqual([]);
        const first = seedStandardWorkflowTemplate(store.templates);
        const second = seedStandardWorkflowTemplate(store.templates);
        expect(second).toEqual({ id: first.id, created: false });
        expect(first.id).toBe(STANDARD_TEMPLATE_ID);
        expect(store.templates.listWorkflowTemplates()).toHaveLength(1);
        const stages = store.templates.listWorkflowStages(first.id);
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
        store.tasks.insertProject({
          id: "prj_a",
          name: "甲",
          summary: "",
          default_template_id: first.id,
          default_connection_id: null,
          default_cwd: "",
          created_at: now,
          updated_at: now,
        });
        store.tasks.insertProject({
          id: "prj_b",
          name: "乙",
          summary: "",
          default_template_id: null,
          default_connection_id: null,
          default_cwd: "",
          created_at: now,
          updated_at: now,
        });
        store.workflow.insertTaskWithTemplate(taskRow("tsk_a", "prj_a", now), first.id);
        store.workflow.insertTaskWithTemplate(taskRow("tsk_b", "prj_b", now), null);
        expect(store.workflow.listTaskStages("tsk_a")).toHaveLength(5);
        expect(store.workflow.listTaskStages("tsk_b")).toEqual([]);
        store.collaboration.insertComment({
          id: "cmt_1",
          task_id: "tsk_a",
          stage_run_id: null,
          actor_type: "human",
          body: "先看这里",
          actor_name: "负责人",
          created_at: now,
        });
        store.tasks.insertTaskLink({
          id: "lnk_1",
          source_task_id: "tsk_a",
          target_task_id: "tsk_b",
          relation: "blocks",
          unlock_stage_id: null,
          created_at: now,
          created_by: "负责人",
        });
        store.tasks.deleteTask("tsk_a");
        expect(store.workflow.listTaskStages("tsk_a")).toEqual([]);
        expect(store.collaboration.listComments("tsk_a")).toEqual([]);
        expect(store.tasks.listTaskLinks("tsk_b")).toEqual([]);
        expect(store.tasks.getTask("tsk_b")?.title).toBe("任务");
        store.templates.deleteWorkflowTemplate(first.id, { actorType: "human", actorName: "负责人", actorTokenId: null, entry: "human_rest" });
        expect(store.templates.listWorkflowStages(first.id)).toEqual([]);
        expect(store.tasks.getProject("prj_a")?.default_template_id).toBeNull();
        expect(store.workflow.listTaskStages("tsk_b")).toEqual([]);
        store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
  });
    it("does not duplicate a renamed preset or adopt a custom template with the preset name", () => {
      const root = mkdtempSync(path.join(tmpdir(), "folio-preset-id-"));
      try {
        const store = new FolioStore(path.join(root, "desk.sqlite"));
        const now = "2026-11-25T00:00:00.000Z";
        store.templates.insertWorkflowTemplate({
          id: "tpl_custom_same_name",
          name: "标准研发流程",
          description: "自定义",
          catalog_connection_id: null,
          max_rejects: 3,
          reject_limit_prompt: "",
          created_at: now,
          updated_at: now,
        });
        const seeded = seedStandardWorkflowTemplate(store.templates);
        expect(seeded).toEqual({ id: STANDARD_TEMPLATE_ID, created: true });
        expect(store.templates.listWorkflowTemplates()).toHaveLength(2);
        store.templates.updateWorkflowTemplate(seeded.id, { name: "改过的预设", description: "仍是预设", updated_at: now });
        expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: false });
        expect(store.templates.listWorkflowTemplates()).toHaveLength(2);
        expect(store.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)?.name).toBe("改过的预设");
        store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
  });
    it("upgrades a pre-workflow database and keeps task detail, snapshots, cascades, and a second open", async () => {
      const root = mkdtempSync(path.join(tmpdir(), "folio-pre-workflow-"));
      try {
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

        const desk = openFolio(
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
        desk.store.runs.insertStageRun({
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
        desk.store.auth.insertRunToken({
          id: "rtok_up",
          stage_run_id: "run_up",
          task_id: taskId,
          token_hash: "hash_up",
          actor_name: "开发",
          created_at: now,
          revoked_at: null,
        });
        desk.store.collaboration.insertComment({
          id: "cmt_up",
          task_id: taskId,
          stage_run_id: "run_up",
          actor_type: "human",
          body: "还在",
          actor_name: "负责人",
          created_at: now,
        });
        desk.store.collaboration.insertAttachment({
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
        expect(desk.store.collaboration.getComment("cmt_up")?.stage_run_id).toBeNull();
        expect(desk.store.collaboration.getAttachment("att_up")?.stage_run_id).toBeNull();
        expect(desk.store.auth.listRunTokens("run_up")).toEqual([]);
        desk.store.tasks.deleteTask(taskId);
        expect(desk.store.collaboration.getComment("cmt_up")).toBeNull();
        expect(desk.store.collaboration.getAttachment("att_up")).toBeNull();
        expect(desk.store.workflow.listTaskStages(taskId)).toEqual([]);
        expect(desk.store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

        await desk.close();
        opened.pop();
        const again = new FolioStore(file);
        expect(again.tasks.getTask("tsk_old")?.title).toBe("旧任务");
        expect(again.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        again.close();
      } finally {
        const pending = opened.filter((item) => item.root === root);
        for (const item of pending) {
          const index = opened.indexOf(item);
          if (index >= 0) opened.splice(index, 1);
        }
        try {
          for (const item of pending) await item.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
  });
    it("backfills a single candidate for legacy stages that already stored a provider", () => {
      const root = mkdtempSync(path.join(tmpdir(), "folio-candidate-backfill-"));
      try {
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
        const store = new FolioStore(file);
        expect(JSON.parse((store.db.prepare("SELECT model_candidates_json FROM workflow_stages WHERE id = 'stg_mid'").get() as { model_candidates_json: string }).model_candidates_json)).toEqual([
          { provider: "omp/cursor/grok-4.7", modeId: "full", thinkingOptionId: "high" },
        ]);
        expect(JSON.parse((store.db.prepare("SELECT model_candidates_json FROM task_stages WHERE id = 'tstg_mid'").get() as { model_candidates_json: string }).model_candidates_json)).toEqual([
          { provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null },
        ]);
        expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        store.close();
        const again = new FolioStore(file);
        expect(JSON.parse((again.db.prepare("SELECT model_candidates_json FROM task_stages WHERE id = 'tstg_mid'").get() as { model_candidates_json: string }).model_candidates_json)[0].provider).toBe("codex/gpt-6.1-sol");
        again.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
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
});
