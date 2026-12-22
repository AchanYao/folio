import type Database from "better-sqlite3";
import { OUTBOUND_WEBHOOK_DELIVERY_STATUSES } from "@shared/dto/outbound-webhooks.js";
import { sqlInList } from "./helpers.js";

export function ensureOutboundWebhookTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbound_webhooks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url_origin TEXT NOT NULL,
      has_url_path_or_query INTEGER NOT NULL DEFAULT 0,
      event_types_json TEXT NOT NULL,
      project_id TEXT,
      activated_after_seq INTEGER NOT NULL DEFAULT 0,
      config_generation INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 0,
      dropped_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL REFERENCES outbound_webhooks(id) ON DELETE CASCADE,
      config_generation INTEGER NOT NULL,
      event_seq INTEGER,
      event_id TEXT,
      event_type TEXT NOT NULL,
      task_id TEXT,
      status TEXT NOT NULL CHECK(status IN (${sqlInList(OUTBOUND_WEBHOOK_DELIVERY_STATUSES)})),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 4,
      next_attempt_at TEXT,
      lease_until TEXT,
      last_attempt_at TEXT,
      response_status INTEGER,
      duration_ms INTEGER,
      error_summary TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outbound_deliveries_webhook_seq
      ON outbound_webhook_deliveries(webhook_id, event_seq) WHERE event_seq IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_due
      ON outbound_webhook_deliveries(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_webhook_created
      ON outbound_webhook_deliveries(webhook_id, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS inbox_notification_state (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      run_id TEXT,
      cycle_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
