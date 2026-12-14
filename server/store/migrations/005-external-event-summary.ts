import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

export function ensureExternalEventSummary(db: Database.Database): void {
  ensureColumn(db, "external_events", "run_summary_json", "run_summary_json TEXT");
}
