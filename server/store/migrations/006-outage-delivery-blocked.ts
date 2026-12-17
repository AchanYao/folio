import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

export function ensureOutageDeliveryBlockedColumn(db: Database.Database): void {
  ensureColumn(db, "stage_runs", "outage_delivery_blocked_at", "outage_delivery_blocked_at TEXT");
}
