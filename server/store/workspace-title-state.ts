import type Database from "better-sqlite3";

export type WorkspaceTitleStateRow = {
  connection_id: string;
  endpoint_generation: number;
  workspace_id: string;
  task_id: string;
  applied_title: string;
  user_overridden: number;
  updated_at: string;
};

/** Persistent ledger tracking Folio-synced Paseo workspace titles and manual overrides. */
export class WorkspaceTitleStateStore {
  constructor(private readonly db: Database.Database) {}

  listAll(): WorkspaceTitleStateRow[] {
    return this.db
      .prepare("SELECT * FROM paseo_workspace_title_state ORDER BY connection_id ASC, endpoint_generation ASC, workspace_id ASC")
      .all() as WorkspaceTitleStateRow[];
  }

  listByTask(taskId: string): WorkspaceTitleStateRow[] {
    return this.db
      .prepare("SELECT * FROM paseo_workspace_title_state WHERE task_id = ? ORDER BY connection_id ASC, endpoint_generation ASC, workspace_id ASC")
      .all(taskId) as WorkspaceTitleStateRow[];
  }

  listByConnection(connectionId: string, endpointGeneration?: number): WorkspaceTitleStateRow[] {
    if (endpointGeneration === undefined) {
      return this.db
        .prepare("SELECT * FROM paseo_workspace_title_state WHERE connection_id = ? ORDER BY endpoint_generation ASC, workspace_id ASC")
        .all(connectionId) as WorkspaceTitleStateRow[];
    }
    return this.db
      .prepare("SELECT * FROM paseo_workspace_title_state WHERE connection_id = ? AND endpoint_generation = ? ORDER BY workspace_id ASC")
      .all(connectionId, endpointGeneration) as WorkspaceTitleStateRow[];
  }

  get(connectionId: string, endpointGeneration: number, workspaceId: string): WorkspaceTitleStateRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM paseo_workspace_title_state
           WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ?`,
        )
        .get(connectionId, endpointGeneration, workspaceId) as WorkspaceTitleStateRow | undefined) ?? null
    );
  }

  upsert(row: WorkspaceTitleStateRow): void {
    this.db
      .prepare(
        `INSERT INTO paseo_workspace_title_state(
           connection_id, endpoint_generation, workspace_id, task_id, applied_title, user_overridden, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, endpoint_generation, workspace_id) DO UPDATE SET
           task_id = excluded.task_id,
           applied_title = excluded.applied_title,
           user_overridden = excluded.user_overridden,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.connection_id,
        row.endpoint_generation,
        row.workspace_id,
        row.task_id,
        row.applied_title,
        row.user_overridden ? 1 : 0,
        row.updated_at,
      );
  }

  deleteWorkspace(connectionId: string, endpointGeneration: number, workspaceId: string): void {
    this.db
      .prepare(
        `DELETE FROM paseo_workspace_title_state
         WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ?`,
      )
      .run(connectionId, endpointGeneration, workspaceId);
  }

  deleteByTask(taskId: string): void {
    this.db.prepare("DELETE FROM paseo_workspace_title_state WHERE task_id = ?").run(taskId);
  }

  deleteByConnection(connectionId: string): void {
    this.db.prepare("DELETE FROM paseo_workspace_title_state WHERE connection_id = ?").run(connectionId);
  }

  deleteStaleGenerations(connectionId: string, currentGeneration: number): void {
    this.db
      .prepare("DELETE FROM paseo_workspace_title_state WHERE connection_id = ? AND endpoint_generation <> ?")
      .run(connectionId, currentGeneration);
  }

  listTaskIdsForWorkspace(connectionId: string, workspaceId: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT task_id FROM paseo_workspace_title_state WHERE connection_id = ? AND workspace_id = ?")
      .all(connectionId, workspaceId) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }
}
