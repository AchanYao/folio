import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import { FolioStore } from "../server/store/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("store migrations", () => {
  it("upgrades a legacy database to the fresh schema and stays idempotent", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-store-migrations-"));
    roots.push(root);
    const file = path.join(root, "desk.sqlite");
    seedLegacy(file);

    const fresh = new FolioStore(":memory:");
    const store = new FolioStore(file);
    try {
      expect(store.db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(store.db.pragma("foreign_key_check")).toEqual([]);
      expect(tableNames(store.db)).not.toContain("blockers");
      expect(tableNames(store.db)).not.toContain("agent_identities");
      expect(columnNames(store.db, "projects")).not.toContain("scheduling_policy");
      expect(columnNames(store.db, "workflow_stages")).not.toContain("allow_agent_reject");
      expect(columnNames(store.db, "task_stages")).not.toContain("allow_agent_reject");
      expect(columnNames(store.db, "workflow_stages")).not.toContain("max_rejects");
      expect(columnNames(store.db, "task_stages")).not.toContain("max_rejects");
      expect(columnNames(store.db, "agent_tokens")).not.toContain("agent_key");
      expect(schemaText(store.db)).not.toContain("'agent_auto'");
      expect(schemaText(store.db)).toContain("'delay'");

      expect(store.tasks.getProject("prj_old")?.name).toBe("旧项目");
      expect(JSON.parse(store.settings.getSetting("scheduling.config.v1")!)).toMatchObject({
        schedulingPolicy: "earlier_first",
        version: 1,
      });
      expect(store.templates.getWorkflowTemplate("tpl_old")?.max_rejects).toBe(5);
      expect(store.templates.listWorkflowStages("tpl_old").map((stage) => [stage.kind, stage.prompt_template])).toEqual([["agent", "留下"]]);
      expect(store.tasks.getTask("tsk_agent")).toMatchObject({
        owner_type: "human",
        owner_name: "旧代理",
        owner_agent_key: null,
        max_rejects: 5,
      });
      expect(store.workflow.getTaskStage("tstg_old")?.kind).toBe("agent");
      expect(store.runs.getStageRun("run_old")).toMatchObject({ kind: "agent", status: "delivered" });
      expect(store.db.prepare("SELECT name, token_hash, token_prefix, scope, can_approve_human_stages FROM agent_tokens").get()).toEqual({
        name: "旧令牌",
        token_hash: "hash_old",
        token_prefix: "prefix_old",
        scope: "admin",
        can_approve_human_stages: 1,
      });
      expect(store.collaboration.listActivity("tsk_live").map((row) => row.body)).toEqual([
        `归档未解除阻塞（human/${HUMAN_ACTOR_NAME}）：还堵着`,
      ]);

      expect(tableNames(store.db)).toEqual(tableNames(fresh.db));
      // Rebuild copies STAGE_COLUMNS after ensureColumn has added
      // paseo_unreachable_* and outage_delivery_blocked_at. Those columns are
      // not in STAGE_COLUMNS, so the first upgrade drops them. The next open
      // adds them back and then stops.
      expect(columnCatalog(store.db)).toEqual(withoutRebuildDroppedColumns(columnCatalog(fresh.db)));
      expect(indexNames(store.db)).toEqual(indexNames(fresh.db));
      store.close();

      const again = new FolioStore(file);
      let settled = "";
      try {
        expect(columnCatalog(again.db)).toEqual(columnCatalog(fresh.db));
        expect(indexNames(again.db)).toEqual(indexNames(fresh.db));
        expect(again.db.pragma("foreign_key_check")).toEqual([]);
        expect(again.collaboration.listActivity("tsk_live")).toHaveLength(1);
        expect(again.tasks.getTask("tsk_agent")?.owner_name).toBe("旧代理");
        expect(again.runs.getStageRun("run_old")?.status).toBe("delivered");
        expect(JSON.parse(again.settings.getSetting("scheduling.config.v1")!)).toMatchObject({
          schedulingPolicy: "earlier_first",
          version: 1,
        });
        settled = schemaText(again.db);
      } finally {
        again.close();
      }
      const third = new FolioStore(file);
      try {
        expect(schemaText(third.db)).toBe(settled);
        expect(third.collaboration.listActivity("tsk_live")).toHaveLength(1);
      } finally {
        third.close();
      }
    } finally {
      fresh.close();
    }
  });
});

function seedLegacy(file: string): void {
  const raw = new Database(file);
  raw.pragma("foreign_keys = ON");
  raw.exec(LEGACY_SCHEMA);
  raw.prepare("INSERT INTO projects(id, name, summary, scheduling_policy, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 'earlier_first', 't0', 't0')").run();
  raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '说明', 't0', 't0')").run();
  raw.prepare(`INSERT INTO tasks(
    id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
    reviewer_name, next_action, acceptance_criteria, created_at, updated_at
  ) VALUES ('tsk_agent', 'prj_old', '旧代理任务', '保留', 'backlog', 'agent', '', 'legacy-key', '负责人', '', '', 't0', 't0')`).run();
  raw.prepare(`INSERT INTO tasks(
    id, project_id, title, description, status, owner_type, owner_name, owner_agent_key,
    reviewer_name, next_action, acceptance_criteria, created_at, updated_at
  ) VALUES ('tsk_live', 'prj_old', '还在', '', 'backlog', 'human', '负责人', NULL, '负责人', '', '', 't0', 't0')`).run();
  raw.prepare(`INSERT INTO workflow_stages(
    id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance,
    allow_agent_reject, max_rejects, created_at, updated_at
  ) VALUES ('stg_old', 'tpl_old', 0, '开发', 'agent_auto', '留下', '[]', 0, 1, 0, 5, 't0', 't0')`).run();
  raw.prepare(`INSERT INTO task_stages(
    id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance,
    allow_agent_reject, max_rejects, status, created_at, updated_at
  ) VALUES ('tstg_old', 'tsk_agent', 'stg_old', 0, '开发', 'agent_auto', '留下', '[]', 0, 1, 0, 5, 'pending', 't0', 't0')`).run();
  raw.prepare(`INSERT INTO stage_runs(
    id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, started_at, updated_at
  ) VALUES ('run_old', 'tsk_agent', 'tstg_old', 1, 'agent_auto', 'delivered', 0, '[]', 't0', 't0')`).run();
  raw.prepare("INSERT INTO agent_identities(id, agent_key, display_name, created_at) VALUES ('idn_old', 'legacy-key', '旧代理', 't0')").run();
  raw.prepare(`INSERT INTO agent_tokens(
    id, name, agent_key, token_hash, token_prefix, scope, can_approve_human_stages, created_at, revoked_at
  ) VALUES ('tok_old', '旧令牌', 'legacy-key', 'hash_old', 'prefix_old', 'task_worker', 0, 't0', NULL)`).run();
  raw.prepare(`INSERT INTO blockers(id, task_id, body, source, actor_name, resolved_at, created_at)
    VALUES ('blk_open', 'tsk_live', '还堵着', 'human', '负责人', NULL, 't0')`).run();
  raw.close();
}

const LEGACY_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  scheduling_policy TEXT NOT NULL DEFAULT 'continue_current',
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
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_stages (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_stage_id TEXT,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'delivered', 'rejected', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE stage_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'waiting_human', 'awaiting_delivery', 'delivered', 'rejected', 'error', 'canceled')),
  connection_id TEXT,
  paseo_agent_id TEXT,
  paseo_agent_title TEXT,
  provider TEXT,
  candidate_index INTEGER NOT NULL DEFAULT 0,
  fallback_history_json TEXT NOT NULL DEFAULT '[]',
  cwd TEXT,
  delivery_summary TEXT,
  delivered_by TEXT,
  last_message TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE agent_identities (
  id TEXT PRIMARY KEY,
  agent_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE agent_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  agent_key TEXT NOT NULL REFERENCES agent_identities(agent_key),
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'task_worker',
  can_approve_human_stages INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  revoked_at TEXT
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
`;

function tableNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map((row) => row.name);
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as Array<{ name: string }>).map((column) => column.name);
}

function columnCatalog(db: Database.Database): string[] {
  return tableNames(db).map((table) => {
    const columns = db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    const signature = columns
      .map((column) => `${column.name}:${column.type}:${column.notnull}:${column.dflt_value ?? ""}:${column.pk}`)
      .sort()
      .join(",");
    return `${table}[${signature}]`;
  });
}

function withoutRebuildDroppedColumns(catalog: string[]): string[] {
  return catalog.map((line) => line
    .replace("paseo_unreachable_at:TEXT:0::0,", "")
    .replace("paseo_unreachable_reason:TEXT:0::0,", "")
    .replace("outage_delivery_blocked_at:TEXT:0::0,", "")
    .replace("runtime_interrupted_json:TEXT:0::0,", "")
    .replace("interrupted_resume_count:INTEGER:1:0:0,", "")
    .replace("interrupted_resume_snapshot_at:TEXT:0::0,", ""));
}

function indexNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>)
    .map((row) => row.name);
}

function schemaText(db: Database.Database): string {
  const rows = db.prepare(
    `SELECT type, name, tbl_name, sql
     FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
     ORDER BY type ASC, name ASC`,
  ).all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>;
  return rows.map((row) => `[${row.type}] ${row.name} (on ${row.tbl_name}):\n${normalizeSql(row.sql)}`).join("\n\n");
}

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim().replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").replace(/\s+,/g, ",");
}
