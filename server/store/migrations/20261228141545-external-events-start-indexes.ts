import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  up(db) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_external_events_task_start
        ON external_events(task_id, start_status) WHERE task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_external_events_start_status
        ON external_events(start_status, created_at, id) WHERE start_status IS NOT NULL;
    `);
  },
};
