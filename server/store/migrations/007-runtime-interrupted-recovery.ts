import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

export function ensureRuntimeInterruptedColumns(db: Database.Database): void {
  ensureColumn(db, "stage_runs", "runtime_interrupted_json", "runtime_interrupted_json TEXT");
  ensureColumn(db, "stage_runs", "interrupted_resume_count", "interrupted_resume_count INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "stage_runs", "interrupted_resume_snapshot_at", "interrupted_resume_snapshot_at TEXT");
}
