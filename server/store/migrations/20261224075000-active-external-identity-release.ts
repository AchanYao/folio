import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds tasks.external_namespace_archived and releases active external_namespace
 * occupancy from terminal (done/closed) tasks so subsequent inbound events can
 * create new tasks without colliding on idx_tasks_unique_external.
 */
export const migration: IncrementalMigration = {
  id: "20261224075000-active-external-identity-release",
  mode: "transactional",
  up(db: Database.Database) {
    ensureColumn(db, "tasks", "external_namespace_archived", "external_namespace_archived TEXT");
    db.exec(`
      UPDATE tasks
      SET external_namespace_archived = COALESCE(external_namespace_archived, external_namespace),
          external_namespace = NULL
      WHERE status IN ('done', 'closed')
        AND external_namespace IS NOT NULL
    `);
  },
};
