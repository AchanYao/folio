import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent project direct-run defaults. Existing projects keep empty values. */
export function ensureProjectDirectRunColumns(db: Database.Database): void {
  ensureColumn(db, "projects", "default_model_candidates_json", "default_model_candidates_json TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "projects", "default_prompt_template", "default_prompt_template TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "connection_model_catalogs", "profiles_json", "profiles_json TEXT");
}
