import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent host-level Paseo systemPrompt column. Existing hosts default to empty string. */
export function ensureConnectionSystemPromptColumn(db: Database.Database): void {
  ensureColumn(db, "connections", "system_prompt", "system_prompt TEXT NOT NULL DEFAULT ''");
}
