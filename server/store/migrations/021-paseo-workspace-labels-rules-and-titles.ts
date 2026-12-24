import type Database from "better-sqlite3";

/**
 * Idempotent migration expanding `paseo_workspace_label_state.slot` to support
 * arbitrary dynamic rule IDs and creating `paseo_workspace_title_state`.
 */
export function ensurePaseoWorkspaceLabelDynamicSlotsAndTitleState(db: Database.Database): void {
  const existingLabelTable = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'paseo_workspace_label_state'")
    .get() as { sql: string | null } | undefined;

  if (existingLabelTable?.sql && !existingLabelTable.sql.includes("length(trim(slot))")) {
    db.exec(`
      CREATE TABLE paseo_workspace_label_state_next (
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        slot TEXT NOT NULL CHECK(length(trim(slot)) > 0),
        task_id TEXT NOT NULL,
        label_name TEXT NOT NULL,
        mounted_by_folio INTEGER NOT NULL DEFAULT 0 CHECK(mounted_by_folio IN (0, 1)),
        attention_cycle_key TEXT,
        suppressed_cycle_key TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, endpoint_generation, workspace_id, slot)
      );
      INSERT INTO paseo_workspace_label_state_next(
        connection_id, endpoint_generation, workspace_id, slot, task_id, label_name,
        mounted_by_folio, attention_cycle_key, suppressed_cycle_key, updated_at
      )
      SELECT
        connection_id, endpoint_generation, workspace_id, slot, task_id, label_name,
        mounted_by_folio, attention_cycle_key, suppressed_cycle_key, updated_at
      FROM paseo_workspace_label_state;
      DROP TABLE paseo_workspace_label_state;
      ALTER TABLE paseo_workspace_label_state_next RENAME TO paseo_workspace_label_state;
    `);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_task
      ON paseo_workspace_label_state(task_id);
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_label_state_connection
      ON paseo_workspace_label_state(connection_id, endpoint_generation);

    CREATE TABLE IF NOT EXISTS paseo_workspace_title_state (
      connection_id TEXT NOT NULL,
      endpoint_generation INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      applied_title TEXT NOT NULL,
      user_overridden INTEGER NOT NULL DEFAULT 0 CHECK(user_overridden IN (0, 1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (connection_id, endpoint_generation, workspace_id)
    );
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_title_state_task
      ON paseo_workspace_title_state(task_id);
    CREATE INDEX IF NOT EXISTS idx_paseo_workspace_title_state_connection
      ON paseo_workspace_title_state(connection_id, endpoint_generation);
  `);
}
