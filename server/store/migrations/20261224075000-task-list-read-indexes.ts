import type Database from "better-sqlite3";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds read indexes covering common task list filters, sorting, active-only
 * queries, and finished-lane previews without temporary B-Tree sorts.
 */
export const migration: IncrementalMigration = {
  id: "20261224075000-task-list-read-indexes",
  up(db: Database.Database) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tasks_updated_at
        ON tasks(updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_project_updated_at
        ON tasks(project_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_updated_at
        ON tasks(status, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_active_updated_at
        ON tasks(updated_at DESC, id DESC) WHERE status NOT IN ('done', 'closed');
      CREATE INDEX IF NOT EXISTS idx_tasks_done_finished
        ON tasks(completed_at DESC, updated_at DESC, id DESC) WHERE status = 'done';
      CREATE INDEX IF NOT EXISTS idx_tasks_closed_finished
        ON tasks(closed_at DESC, updated_at DESC, id DESC) WHERE status = 'closed';
    `);
  },
};
