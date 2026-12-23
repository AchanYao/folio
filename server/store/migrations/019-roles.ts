import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent schema for global roles, stage bindings, and stage run snapshots. */
export function ensureRoles(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureColumn(db, "workflow_stages", "role_id", "role_id TEXT");
  ensureColumn(db, "task_stages", "role_id", "role_id TEXT");
  ensureColumn(db, "stage_runs", "role_id", "role_id TEXT");
  ensureColumn(db, "stage_runs", "role_name", "role_name TEXT");
  ensureColumn(db, "stage_runs", "role_version", "role_version INTEGER");
  ensureColumn(db, "stage_runs", "role_prompt_hash", "role_prompt_hash TEXT");
  ensureColumn(db, "stage_runs", "role_prompt_delivery", "role_prompt_delivery TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_workflow_stages_role
      ON workflow_stages(role_id) WHERE role_id IS NOT NULL AND archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_task_stages_role
      ON task_stages(role_id) WHERE role_id IS NOT NULL AND archived_at IS NULL;
  `);
}
