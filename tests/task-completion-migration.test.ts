import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { presentTask } from "../server/api/present.js";

it("backfills legacy Done tasks from the last accepted activity or updated_at only once", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "folio-task-completion-"));
  const filename = path.join(root, "desk.sqlite");
  const created = "2026-01-01T00:00:00.000Z";
  const first = "2026-01-02T00:00:00.000Z";
  const last = "2026-01-03T00:00:00.000Z";
  const updated = "2026-01-04T00:00:00.000Z";
  try {
    const initial = new FolioStore(filename);
    try {
      initial.tasks.insertProject({ id: "preview", name: "Project", summary: "", created_at: created, updated_at: created });
      for (const id of ["flow", "plain", "fallback", "reopened", "closed"]) {
        initial.tasks.insertTask({
          id, project_id: "preview", title: id, description: "",
          status: id === "reopened" ? "in_progress" : id === "closed" ? "closed" : "done",
          owner_type: "human", owner_name: "Owner", owner_agent_key: null, reviewer_name: "Owner",
          next_action: "", acceptance_criteria: "", created_at: created, updated_at: updated,
          workflow_state: id === "flow" ? "completed" : "idle",
        });
      }
      for (const [id, task, kind, at] of [
        ["a", "flow", "accepted", first], ["b", "flow", "accepted", last], ["c", "flow", "updated", updated],
        ["d", "plain", "accepted", first], ["e", "reopened", "accepted", first], ["f", "fallback", "updated", updated],
      ] as const) {
        initial.collaboration.insertActivity({ id, task_id: task, kind, actor_type: "human", actor_name: "Owner", body: "", created_at: at });
      }
    } finally { initial.close(); }
    const legacy = new Database(filename);
    try {
      const columns = legacy.pragma("table_info(tasks)") as Array<{ name: string }>;
      legacy.exec("DROP INDEX IF EXISTS idx_tasks_completed_at; DROP INDEX IF EXISTS idx_tasks_done_finished");
      if (columns.some(({ name }) => name === "completed_at")) legacy.exec("ALTER TABLE tasks DROP COLUMN completed_at");
    } finally { legacy.close(); }

    for (let i = 0; i < 2; i++) {
      const store = new FolioStore(filename);
      try {
        expect(Object.fromEntries(store.tasks.listTasks({}).map((row) => [row.id, presentTask(row).completedAt])))
          .toEqual({ flow: last, plain: first, fallback: updated, reopened: null, closed: null });
        expect(store.db.pragma("foreign_key_check")).toEqual([]);
        // A later edit must not cause the fallback completion time to be recomputed at startup.
        store.tasks.updateTask("fallback", { updated_at: "2026-01-05T00:00:00.000Z" });
      } finally { store.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
