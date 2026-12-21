import type Database from "better-sqlite3";

/** Idempotent ledger table tracking Folio-managed Paseo workspace labels. */
export function ensurePaseoWorkspaceLabelStateTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS paseo_workspace_label_state (
      connection_id TEXT NOT NULL,
      endpoint_generation INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('source', 'attention')),
      task_id TEXT NOT NULL,
      label_name TEXT NOT NULL,
      mounted_by_folio INTEGER NOT NULL DEFAULT 0 CHECK(mounted_by_folio IN (0, 1)),
      attention_cycle_key TEXT,
      suppressed_cycle_key TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, endpoint_generation, workspace_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_task
      ON paseo_workspace_label_state(task_id);
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_connection
      ON paseo_workspace_label_state(connection_id, endpoint_generation);
  `);
}
