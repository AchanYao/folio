import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

export const migration: IncrementalMigration = {
  up(db) {
    ensureColumn(
      db,
      "connections",
      "default_chat_cwd",
      "default_chat_cwd TEXT NOT NULL DEFAULT ''",
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_dispatch_ops (
        actor_token_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_token_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_session_dispatch_ops_task ON session_dispatch_ops(task_id);
    `);
  },
};
