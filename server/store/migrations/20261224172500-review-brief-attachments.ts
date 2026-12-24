import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds optional attachment_ids_json column to task_review_brief_revisions so
 * each immutable brief revision can pin its own ordered list of task attachments.
 */
export const migration: IncrementalMigration = {
  id: "20261224172500-review-brief-attachments",
  up(db: Database.Database) {
    ensureColumn(db, "task_review_brief_revisions", "attachment_ids_json", "attachment_ids_json TEXT");
  },
};
