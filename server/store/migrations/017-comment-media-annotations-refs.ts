import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Additive media, image annotation, and entity reference columns for comments. */
export function ensureCommentMediaAnnotationsAndRefs(db: Database.Database): void {
  ensureColumn(db, "comments", "attachment_ids_json", "attachment_ids_json TEXT");
  ensureColumn(db, "comments", "artifact_ids_json", "artifact_ids_json TEXT");
  ensureColumn(db, "comments", "annotations_json", "annotations_json TEXT");
  ensureColumn(db, "comments", "refs_json", "refs_json TEXT");
}
