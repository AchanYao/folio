import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds stage_runs.active_running_since to track the current continuous running
 * window independently of started_at, and drops the retired timeout_triage_runs
 * table while preserving historical tasks.
 */
export const migration: IncrementalMigration = {
  id: "20261225034500-timeout-active-clock-and-retire-triage",
  up(db: Database.Database) {
    ensureColumn(db, "stage_runs", "active_running_since", "active_running_since TEXT DEFAULT NULL");
    db.exec("DROP TABLE IF EXISTS timeout_triage_runs;");
  },
};
