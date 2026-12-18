import type Database from "better-sqlite3";
import { ensureColumn } from "./helpers.js";

/** Idempotent dispatch columns. Existing started or stage-bound tasks keep their frozen worktree decision. */
export function ensureTaskDispatchColumns(db: Database.Database): void {
  ensureColumn(db, "workflow_stages", "allow_agent_dispatch", "allow_agent_dispatch INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "task_stages", "allow_agent_dispatch", "allow_agent_dispatch INTEGER NOT NULL DEFAULT 0");
  const columns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const hadFrozen = columns.some((column) => column.name === "worktree_frozen");
  ensureColumn(db, "tasks", "worktree_frozen", "worktree_frozen INTEGER NOT NULL DEFAULT 0");
  if (hadFrozen) return;
  db.exec(`
      UPDATE tasks SET worktree_frozen = 1
      WHERE workflow_state != 'idle'
         OR EXISTS (
           SELECT 1 FROM task_stages
           WHERE task_stages.task_id = tasks.id AND task_stages.archived_at IS NULL
         )
    `);
}
