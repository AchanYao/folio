import type Database from "better-sqlite3";
import type { TaskStatus, WorkflowState } from "@shared/types.js";

export type ScheduleRunImportTask = {
  connection_id: string;
  schedule_id: string;
  run_id: string;
  task_id: string;
  created_at: string;
  title: string;
  project_id: string;
  project_name: string;
  status: TaskStatus;
  workflow_state: WorkflowState;
};

export class ScheduleImportsStore {
  constructor(private readonly db: Database.Database) {}

  getScheduleRunImport(connectionId: string, scheduleId: string, runId: string): ScheduleRunImportTask | null {
    const row = this.query("AND i.run_id = ?").get(connectionId, scheduleId, runId) as ScheduleRunImportTask | undefined;
    return row ?? null;
  }

  listScheduleRunImports(connectionId: string, scheduleId: string): ScheduleRunImportTask[] {
    return this.query("").all(connectionId, scheduleId) as ScheduleRunImportTask[];
  }

  insertScheduleRunImport(row: { connection_id: string; schedule_id: string; run_id: string; task_id: string; created_at: string }): void {
    this.db.prepare(
      "INSERT INTO schedule_run_imports(connection_id, schedule_id, run_id, task_id, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.connection_id, row.schedule_id, row.run_id, row.task_id, row.created_at);
  }

  private query(extra: string) {
    return this.db.prepare(
      `SELECT i.connection_id, i.schedule_id, i.run_id, i.task_id, i.created_at,
              t.title, t.project_id, t.status, t.workflow_state, p.name AS project_name
       FROM schedule_run_imports i
       JOIN tasks t ON t.id = i.task_id
       JOIN projects p ON p.id = t.project_id
       WHERE i.connection_id = ? AND i.schedule_id = ? ${extra}`,
    );
  }
}