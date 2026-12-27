import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  up(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    for (const table of ["workflow_stages", "task_stages", "stage_runs", "stage_prompt_confirmations"]) {
      ensureColumn(db, table, "shared_prompt_id", "shared_prompt_id TEXT");
    }
    for (const table of ["task_stages", "stage_runs", "stage_prompt_confirmations"]) {
      ensureColumn(db, table, "shared_prompt_name", "shared_prompt_name TEXT");
      ensureColumn(db, table, "shared_prompt_version", "shared_prompt_version INTEGER");
    }
    ensureColumn(db, "task_stages", "shared_prompt_content", "shared_prompt_content TEXT");
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workflow_stages_shared_prompt
        ON workflow_stages(shared_prompt_id) WHERE shared_prompt_id IS NOT NULL AND archived_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_task_stages_shared_prompt
        ON task_stages(shared_prompt_id) WHERE shared_prompt_id IS NOT NULL AND archived_at IS NULL;
    `);
  },
};
