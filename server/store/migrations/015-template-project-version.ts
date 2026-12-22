import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent optimistic-lock version columns for workflow templates and projects. */
export function ensureTemplateAndProjectVersionColumns(db: Database.Database): void {
  ensureColumn(db, "workflow_templates", "version", "version INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "projects", "version", "version INTEGER NOT NULL DEFAULT 0");
}
