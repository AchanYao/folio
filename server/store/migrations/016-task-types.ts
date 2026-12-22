import type Database from "better-sqlite3";
import { TASK_TYPE_BUILTIN_SEEDS, taskTypeNameKey } from "@shared/task-types.js";
import { ensureColumn } from "./helpers.js";

/** Idempotent schema and built-in seed rows for global single-select task types. */
export function ensureTaskTypes(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_types (
      id TEXT PRIMARY KEY,
      builtin_key TEXT UNIQUE,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE,
      is_custom_name INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      disabled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const now = new Date().toISOString();
  const insertSeed = db.prepare(`
    INSERT OR IGNORE INTO task_types(
      id, builtin_key, name, name_key, is_custom_name, sort_order, disabled_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 0, ?, NULL, ?, ?)
  `);
  for (const seed of TASK_TYPE_BUILTIN_SEEDS) {
    insertSeed.run(seed.id, seed.builtinKey, seed.zhName, taskTypeNameKey(seed.zhName), seed.sortOrder, now, now);
  }
  ensureColumn(db, "tasks", "task_type_id", "task_type_id TEXT REFERENCES task_types(id) ON DELETE RESTRICT");
  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_task_type_id ON tasks(task_type_id);");
}
