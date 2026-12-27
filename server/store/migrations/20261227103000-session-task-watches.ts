import type Database from "better-sqlite3";
import type { IncrementalMigration } from "./types.js";

/**
 * Adds server-side ordinary Paseo session watch grants and per-session task
 * notification subscriptions (`session_watch_grants`, `session_task_watches`).
 */
export const migration: IncrementalMigration = {
  id: "20261227103000-session-task-watches",
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_watch_grants (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL,
        parent_token_id TEXT REFERENCES agent_tokens(id) ON DELETE SET NULL,
        require_parent_token INTEGER NOT NULL DEFAULT 0 CHECK(require_parent_token IN (0, 1)),
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_session_watch_grants_target
        ON session_watch_grants(connection_id, paseo_agent_id, revoked_at);

      CREATE INDEX IF NOT EXISTS idx_session_watch_grants_parent
        ON session_watch_grants(parent_token_id)
        WHERE parent_token_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS session_task_watches (
        id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL REFERENCES session_watch_grants(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('active', 'canceled', 'completed', 'closed', 'revoked', 'archived', 'missing', 'ineligible', 'endpoint_changed')),
        watch_generation INTEGER NOT NULL DEFAULT 1 CHECK(watch_generation >= 1),
        cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK(cursor_seq >= 0),
        active_attention_key TEXT,
        active_attention_round INTEGER NOT NULL DEFAULT 0 CHECK(active_attention_round >= 0),
        last_notified_key TEXT,
        last_notified_seq INTEGER NOT NULL DEFAULT 0 CHECK(last_notified_seq >= 0),
        pending_kind TEXT CHECK(pending_kind IS NULL OR pending_kind IN ('attention', 'completed', 'closed')),
        pending_key TEXT,
        pending_reason TEXT,
        pending_round INTEGER NOT NULL DEFAULT 0 CHECK(pending_round >= 0),
        pending_event_seq INTEGER NOT NULL DEFAULT 0 CHECK(pending_event_seq >= 0),
        pending_message_id TEXT,
        pending_message_text TEXT,
        pending_state TEXT NOT NULL DEFAULT 'idle' CHECK(pending_state IN ('idle', 'queued', 'sending', 'unconfirmed', 'retry')),
        pending_attempts INTEGER NOT NULL DEFAULT 0 CHECK(pending_attempts >= 0),
        pending_next_attempt_at TEXT,
        pending_last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE(connection_id, endpoint_generation, server_id, paseo_agent_id, task_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_task_watches_active_task
        ON session_task_watches(task_id, status);

      CREATE INDEX IF NOT EXISTS idx_session_task_watches_session
        ON session_task_watches(connection_id, endpoint_generation, server_id, paseo_agent_id, status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_session_task_watches_pending
        ON session_task_watches(status, pending_state, pending_next_attempt_at)
        WHERE status = 'active' AND pending_state <> 'idle';
    `);
  },
};
