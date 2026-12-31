import * as vocab from "@shared/vocab.js";
import { sqlInList } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

const TABLE_NAME = "task_review_brief_annotations";
const TEMP_TABLE_NAME = "task_review_brief_annotations_approve_rebuild";

const COLUMNS = [
  "id",
  "brief_id",
  "task_id",
  "short_id",
  "rev",
  "anchor_type",
  "section_id",
  "section_heading",
  "quote",
  "body",
  "status",
  "submitted_mode",
  "submitted_comment_id",
  "addressed_in_rev",
  "addressed_at",
  "addressed_by",
  "actor_type",
  "actor_name",
  "created_at",
  "updated_at",
] as const;

export const migration: IncrementalMigration = {
  id: "20261231120100-review-brief-approve-annotations",
  mode: "outside_transaction",
  up(db) {
    const existing = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(TABLE_NAME) as { sql: string } | undefined;
    if (!existing || existing.sql.includes("'approve'")) return undefined;

    const columnList = COLUMNS.join(", ");
    db.pragma("foreign_keys = OFF");
    try {
      const rebuild = db.transaction(() => {
        db.exec(`DROP TABLE IF EXISTS "${TEMP_TABLE_NAME}"`);
        db.exec(`
          CREATE TABLE "${TEMP_TABLE_NAME}" (
            id TEXT PRIMARY KEY,
            brief_id TEXT NOT NULL REFERENCES task_review_briefs(id) ON DELETE CASCADE,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            short_id TEXT NOT NULL,
            rev INTEGER NOT NULL,
            anchor_type TEXT NOT NULL CHECK(anchor_type IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_ANCHORS)})),
            section_id TEXT,
            section_heading TEXT NOT NULL DEFAULT '',
            quote TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'open' CHECK(status IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_STATUSES)})),
            submitted_mode TEXT NOT NULL CHECK(submitted_mode IN (${sqlInList(vocab.REVIEW_BRIEF_ANNOTATION_MODES)})),
            submitted_comment_id TEXT,
            addressed_in_rev INTEGER,
            addressed_at TEXT,
            addressed_by TEXT,
            actor_type TEXT NOT NULL CHECK(actor_type IN (${sqlInList(vocab.HUMAN_AGENT_ACTOR_TYPES)})),
            actor_name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (brief_id, short_id)
          )
        `);
        db.exec(`INSERT INTO "${TEMP_TABLE_NAME}" (${columnList}) SELECT ${columnList} FROM "${TABLE_NAME}"`);
        db.exec(`DROP TABLE "${TABLE_NAME}"`);
        db.exec(`ALTER TABLE "${TEMP_TABLE_NAME}" RENAME TO "${TABLE_NAME}"`);
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_review_brief_annotations_brief
             ON ${TABLE_NAME}(brief_id, status, rev)`,
        );
        const violations = db.pragma("foreign_key_check") as unknown[];
        if (violations.length > 0) {
          throw new Error(`foreign_key_check failed after ${TABLE_NAME} rebuild: ${JSON.stringify(violations)}`);
        }
      });
      rebuild();
    } finally {
      db.pragma("foreign_keys = ON");
    }
    return undefined;
  },
};
