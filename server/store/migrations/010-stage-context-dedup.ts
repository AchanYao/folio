import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent additive columns for stage prompt and task-body deduplication. Never backfills legacy rows. */
export function ensureStageContextDedupColumns(db: Database.Database): void {
  ensureColumn(db, "stage_runs", "pending_body_hash", "pending_body_hash TEXT");
  ensureColumn(db, "stage_runs", "reused_body_hash", "reused_body_hash TEXT");
  ensureColumn(db, "stage_prompt_confirmations", "task_body_hash", "task_body_hash TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stage_prompt_confirmations_run
    ON stage_prompt_confirmations(stage_run_id, agent_id, id)`);
}
