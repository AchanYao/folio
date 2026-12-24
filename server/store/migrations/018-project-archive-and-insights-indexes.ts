import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Combined Phase B entry point for project soft-archive and insights read indexes. */
export function ensureProjectArchiveAndInsightsIndexes(db: Database.Database): void {
  ensureProjectArchiveColumn(db);
  ensureInsightsReadIndexes(db);
}

/** Idempotent project soft-archive column. */
export function ensureProjectArchiveColumn(db: Database.Database): void {
  ensureColumn(db, "projects", "archived_at", "archived_at TEXT DEFAULT NULL");
}

/** Idempotent read indexes for quality insights, safe on sparse legacy fixtures. */
export function ensureInsightsReadIndexes(db: Database.Database): void {
  if (hasColumn(db, "tasks", "completed_at")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_completed_at ON tasks(completed_at) WHERE completed_at IS NOT NULL");
  }
  if (hasColumn(db, "stage_runs", "started_at")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_started_at ON stage_runs(started_at)");
  }
  if (hasColumn(db, "stage_runs", "finished_at") && hasColumn(db, "stage_runs", "status")) {
    db.exec("CREATE INDEX IF NOT EXISTS idx_stage_runs_rejected_at ON stage_runs(finished_at) WHERE status = 'rejected'");
  }
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}
