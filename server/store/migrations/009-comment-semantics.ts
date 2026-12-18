import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Additive semantic columns for comments; never rebuilds the comments table. */
export function ensureCommentSemantics(db: Database.Database): void {
  ensureColumn(db, "tasks", "next_comment_seq", "next_comment_seq INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "comments", "seq", "seq INTEGER");
  ensureColumn(db, "comments", "kind", "kind TEXT NOT NULL DEFAULT 'note'");
  ensureColumn(db, "comments", "status", "status TEXT");
  ensureColumn(db, "comments", "scope", "scope TEXT NOT NULL DEFAULT 'task'");
  ensureColumn(db, "comments", "scope_stage_id", "scope_stage_id TEXT");
  ensureColumn(db, "comments", "summary", "summary TEXT");
  ensureColumn(db, "comments", "parent_comment_id", "parent_comment_id TEXT");
  ensureColumn(db, "comments", "target_item_id", "target_item_id TEXT");
  ensureColumn(db, "comments", "items_json", "items_json TEXT");
  ensureColumn(db, "comments", "resolved_by", "resolved_by TEXT");
  ensureColumn(db, "comments", "resolved_at", "resolved_at TEXT");
  ensureColumn(db, "comments", "resolved_by_comment_id", "resolved_by_comment_id TEXT");
  ensureColumn(db, "comments", "superseded_by_comment_id", "superseded_by_comment_id TEXT");
  ensureColumn(db, "comments", "idempotency_key", "idempotency_key TEXT");

  // Backfill legacy comments in stable creation order per task.
  db.exec(`
    UPDATE comments SET seq = (
      SELECT ranked.rn FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at ASC, rowid ASC) AS rn
        FROM comments WHERE seq IS NULL
      ) AS ranked WHERE ranked.id = comments.id
    ) WHERE seq IS NULL
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_task_seq
    ON comments(task_id, seq) WHERE seq IS NOT NULL`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_idempotency
    ON comments(task_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
  // Never hand out an already used or skipped-over sequence number, including after deletions.
  db.exec(`
    UPDATE tasks SET next_comment_seq = MAX(
      COALESCE((SELECT COUNT(*) FROM comments WHERE task_id = tasks.id), 0),
      COALESCE((SELECT MAX(seq) FROM comments WHERE task_id = tasks.id), 0)
    ) + 1
    WHERE next_comment_seq <> MAX(
      COALESCE((SELECT COUNT(*) FROM comments WHERE task_id = tasks.id), 0),
      COALESCE((SELECT MAX(seq) FROM comments WHERE task_id = tasks.id), 0)
    ) + 1
  `);
}
