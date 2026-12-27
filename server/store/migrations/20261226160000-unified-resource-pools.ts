import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

const RESOURCE_MIGRATION_SETTING_KEY = "resource.migration.v1";

/**
 * Adds unified resource-pool columns on stages, tasks, and stage runs without
 * altering frozen historical migrations or silently discarding legacy caps.
 * Clean/empty databases with zero legacy concurrency rules are marked ready
 * automatically; databases with existing caps require local preview/apply.
 */
export const migration: IncrementalMigration = {
  id: "20261226160000-unified-resource-pools",
  up(db) {
    ensureColumn(db, "workflow_stages", "host_weight", "host_weight INTEGER DEFAULT NULL");
    ensureColumn(db, "workflow_stages", "resource_claims_json", "resource_claims_json TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "task_stages", "host_weight", "host_weight INTEGER DEFAULT NULL");
    ensureColumn(db, "task_stages", "resource_claims_json", "resource_claims_json TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(db, "tasks", "resource_template_id", "resource_template_id TEXT DEFAULT NULL");
    ensureColumn(db, "tasks", "slot_wait_seq", "slot_wait_seq INTEGER DEFAULT NULL");
    ensureColumn(db, "tasks", "slot_continuation", "slot_continuation INTEGER NOT NULL DEFAULT 0");
    ensureColumn(db, "stage_runs", "resource_resume_json", "resource_resume_json TEXT DEFAULT NULL");

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_waiting_slot
        ON tasks(workflow_state, slot_wait_seq, created_at, id)
        WHERE workflow_state = 'waiting_slot';
      CREATE INDEX IF NOT EXISTS idx_stage_runs_resource_resume
        ON stage_runs(status)
        WHERE resource_resume_json IS NOT NULL;
    `);

    const marker = db.prepare("SELECT value FROM settings WHERE key = ?").get(RESOURCE_MIGRATION_SETTING_KEY) as { value: string } | undefined;
    if (marker) return;

    db.prepare(
      `UPDATE tasks
       SET resource_template_id = template_id
       WHERE resource_template_id IS NULL
         AND template_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM task_stages WHERE task_id = tasks.id AND archived_at IS NULL)`,
    ).run();

    const hasLegacy = db.prepare(`
      SELECT 1 AS hit WHERE EXISTS (
        SELECT 1 FROM projects WHERE COALESCE(max_concurrency, 0) > 0
      ) OR EXISTS (
        SELECT 1 FROM workflow_stages
        WHERE archived_at IS NULL
          AND (max_concurrency IS NOT NULL
            OR (concurrency_key IS NOT NULL AND trim(concurrency_key) <> ''))
      ) OR EXISTS (
        SELECT 1 FROM task_stages
        WHERE archived_at IS NULL
          AND (max_concurrency IS NOT NULL
            OR (concurrency_key IS NOT NULL AND trim(concurrency_key) <> ''))
      )
    `).get() as { hit: number } | undefined;

    if (!hasLegacy) {
      db.prepare(
        `UPDATE tasks
         SET slot_wait_seq = 1
         WHERE workflow_state = 'waiting_slot'
           AND slot_wait_seq IS NULL`,
      ).run();
      db.prepare(
        "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
      ).run(
        RESOURCE_MIGRATION_SETTING_KEY,
        JSON.stringify({
          version: 1,
          mode: "auto_empty",
          completedAt: new Date().toISOString(),
        }),
      );
    }
  },
};
