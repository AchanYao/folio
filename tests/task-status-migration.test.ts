import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";

it("moves legacy Ready tasks to Backlog without changing workflow, history, or timestamps", () => {
  const root = mkdtempSync(path.join(tmpdir(), "folio-task-status-"));
  const filename = path.join(root, "desk.sqlite");
  const created = "2026-01-01T00:00:00.000Z";
  const updated = "2026-01-03T00:00:00.000Z";
  const states = ["plain", "template", "waiting_dependencies", "waiting_slot"] as const;
  const tables = ["tasks", "task_stages", "stage_runs", "activity", "comments", "task_links", "attachments", "artifacts", "associations", "dispatches"];
  const snapshot = (db: Database.Database) => tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  try {
    const initial = new FolioStore(filename);
    try {
      initial.tasks.insertProject({ id: "preview", name: "Project", summary: "", created_at: created, updated_at: updated });
      for (const id of [...states, "control"]) {
        initial.tasks.insertTask({
          id, project_id: "preview", title: id, description: "Migration needle · 正文",
          status: id === "control" ? "blocked" : "backlog",
          owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Reviewer",
          next_action: "Inspect", acceptance_criteria: "Preserve details", created_at: created, updated_at: updated,
        });
      }
    } finally { initial.close(); }
    const legacy = new Database(filename);
    let expected;
    try {
      // Write the retired value as old SQLite rows, not through the new task API.
      legacy.exec(`
        INSERT INTO workflow_templates (id, name, created_at, updated_at) VALUES ('tpl', 'Template', '${created}', '${updated}');
        UPDATE tasks SET status = 'ready' WHERE id <> 'control';
        UPDATE tasks SET template_id = 'tpl' WHERE id NOT IN ('plain', 'control');
        INSERT INTO task_links (id, source_task_id, target_task_id, relation, created_by, created_at)
          VALUES ('link', 'plain', 'waiting_dependencies', 'blocks', 'Owner', '${created}');
        INSERT INTO comments (id, task_id, actor_type, actor_name, body, created_at)
          VALUES ('comment', 'plain', 'human', 'User', 'Audit context', '${created}');
        INSERT INTO activity (id, task_id, actor_type, actor_name, kind, body, created_at)
          VALUES ('act', 'plain', 'human', 'User', 'updated', 'History', '${updated}');
        INSERT INTO attachments (id, task_id, filename, mime_type, size_bytes, sha256, storage_backend, storage_key,
          uploaded_by_type, uploaded_by_name, created_at)
          VALUES ('attachment', 'plain', 'notes.txt', 'text/plain', 4, '${"a".repeat(64)}', 'local', 'file', 'human', 'User', '${created}');
      `);
      for (const id of ["waiting_dependencies", "waiting_slot"]) {
        legacy.exec(`
          INSERT INTO task_stages (id, task_id, position, name, kind, status, created_at, updated_at)
            VALUES ('stage-${id}', '${id}', 0, 'Work', 'agent', 'active', '${created}', '${updated}');
          INSERT INTO stage_runs (id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at, delivery_summary)
            VALUES ('run-${id}', '${id}', 'stage-${id}', 1, 'agent', 'canceled', '${created}', '${updated}', 'Historical output');
          UPDATE tasks SET workflow_state = '${id}', current_stage_id = 'stage-${id}', current_run_id = 'run-${id}',
            pending_stage_rejection_json = '{"reason":"Preserve rejection context"}' WHERE id = '${id}';
        `);
      }
      const [tasks, ...related] = snapshot(legacy);
      expected = [
        (tasks as Array<{ id: string; status: string; next_comment_seq: number }>).map((row) => {
          const next = row.id === "plain" ? { ...row, status: row.status === "ready" ? "backlog" : row.status, next_comment_seq: 2 } : row;
          return next.status === "ready" ? { ...next, status: "backlog" } : next;
        }),
        ...related.map((rows, index) => index === 3
          ? (rows as Array<{ id: string; seq: number | null }>).map((row) => row.id === "comment" ? { ...row, seq: 1 } : row)
          : rows),
      ];
      // Observe actual updates, including no-op rewrites on subsequent opens.
      legacy.exec(`
        CREATE TABLE migration_probe (task_id TEXT);
        CREATE TRIGGER count_task_updates AFTER UPDATE ON tasks BEGIN INSERT INTO migration_probe VALUES (NEW.id); END;
      `);
    } finally { legacy.close(); }

    for (const _ of [1, 2]) {
      const store = new FolioStore(filename);
      try {
        expect(store.tasks.listTasks({ status: "backlog", q: "Migration needle" }).map(({ id }) => id).sort()).toEqual([...states].sort());
        expect(snapshot(store.db)).toEqual(expected);
        expect(store.db.prepare("SELECT task_id FROM migration_probe ORDER BY task_id").pluck().all()).toEqual(["plain", ...states].sort());
        expect(store.db.pragma("foreign_key_check")).toEqual([]);
      } finally { store.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
