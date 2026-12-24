import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds frozen timeout source / effective threshold columns to stage_runs and
 * creates the internal timeout_triage_runs table for isolated timeout triage tracking.
 */
export const migration: IncrementalMigration = {
  id: "20261225011500-timeout-fallback-and-triage",
  up(db: Database.Database) {
    ensureColumn(db, "stage_runs", "timeout_source", "timeout_source TEXT DEFAULT NULL");
    ensureColumn(db, "stage_runs", "timeout_effective_seconds", "timeout_effective_seconds INTEGER DEFAULT NULL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS timeout_triage_runs (
        id TEXT PRIMARY KEY,
        source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
        source_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
        escalation_count INTEGER NOT NULL,
        source_timeout_source TEXT NOT NULL CHECK(source_timeout_source IN ('stage', 'site_default')),
        triage_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'launching', 'running', 'delivered', 'failed', 'skipped', 'canceled')),
        skip_reason TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_run_id, escalation_count)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_timeout_triage_task
        ON timeout_triage_runs(triage_task_id) WHERE triage_task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_timeout_triage_status
        ON timeout_triage_runs(status);
      CREATE INDEX IF NOT EXISTS idx_timeout_triage_source
        ON timeout_triage_runs(source_task_id, created_at DESC);
    `);
  },
};
