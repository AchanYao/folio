import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Ensures stage_runs unreachable tracking columns exist immediately on first open
 * of legacy databases whose Phase A (004) stage rebuild ran after 002.
 */
export const migration: IncrementalMigration = {
  id: "20261224053000-stage-run-unreachable-columns",
  up(db: Database.Database) {
    ensureColumn(db, "stage_runs", "paseo_unreachable_at", "paseo_unreachable_at TEXT");
    ensureColumn(db, "stage_runs", "paseo_unreachable_reason", "paseo_unreachable_reason TEXT");
  },
};
