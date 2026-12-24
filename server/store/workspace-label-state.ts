import type Database from "better-sqlite3";
import type { PaseoWorkspaceLabelSlot } from "@shared/paseo-workspace-labels.js";

export type WorkspaceLabelStateRow = {
  connection_id: string;
  endpoint_generation: number;
  workspace_id: string;
  slot: PaseoWorkspaceLabelSlot;
  task_id: string;
  label_name: string;
  mounted_by_folio: number;
  attention_cycle_key: string | null;
  suppressed_cycle_key: string | null;
  updated_at: string;
};

export type DeletedTaskMountedLabel = {
  taskId: string;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
  slot: PaseoWorkspaceLabelSlot;
  labelName: string;
  externalAgentIds?: readonly string[];
};

export type DeletedTaskExternalWorkspace = {
  taskId: string;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
};

/** Persistent ledger for Folio-managed Paseo workspace labels. */
export class WorkspaceLabelStateStore {
  constructor(private readonly db: Database.Database) {}

  listAll(): WorkspaceLabelStateRow[] {
    return this.db
      .prepare("SELECT * FROM paseo_workspace_label_state ORDER BY connection_id ASC, endpoint_generation ASC, workspace_id ASC, slot ASC")
      .all() as WorkspaceLabelStateRow[];
  }

  listByTask(taskId: string): WorkspaceLabelStateRow[] {
    return this.db
      .prepare("SELECT * FROM paseo_workspace_label_state WHERE task_id = ? ORDER BY connection_id ASC, endpoint_generation ASC, workspace_id ASC, slot ASC")
      .all(taskId) as WorkspaceLabelStateRow[];
  }

  listByConnection(connectionId: string, endpointGeneration?: number): WorkspaceLabelStateRow[] {
    if (endpointGeneration === undefined) {
      return this.db
        .prepare("SELECT * FROM paseo_workspace_label_state WHERE connection_id = ? ORDER BY endpoint_generation ASC, workspace_id ASC, slot ASC")
        .all(connectionId) as WorkspaceLabelStateRow[];
    }
    return this.db
      .prepare("SELECT * FROM paseo_workspace_label_state WHERE connection_id = ? AND endpoint_generation = ? ORDER BY workspace_id ASC, slot ASC")
      .all(connectionId, endpointGeneration) as WorkspaceLabelStateRow[];
  }

  listByWorkspace(connectionId: string, endpointGeneration: number, workspaceId: string): WorkspaceLabelStateRow[] {
    return this.db
      .prepare("SELECT * FROM paseo_workspace_label_state WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ? ORDER BY slot ASC")
      .all(connectionId, endpointGeneration, workspaceId) as WorkspaceLabelStateRow[];
  }

  get(
    connectionId: string,
    endpointGeneration: number,
    workspaceId: string,
    slot: PaseoWorkspaceLabelSlot,
  ): WorkspaceLabelStateRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM paseo_workspace_label_state
           WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ? AND slot = ?`,
        )
        .get(connectionId, endpointGeneration, workspaceId, slot) as WorkspaceLabelStateRow | undefined) ?? null
    );
  }

  upsert(row: WorkspaceLabelStateRow): void {
    this.db
      .prepare(
        `INSERT INTO paseo_workspace_label_state(
           connection_id, endpoint_generation, workspace_id, slot, task_id, label_name,
           mounted_by_folio, attention_cycle_key, suppressed_cycle_key, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, endpoint_generation, workspace_id, slot) DO UPDATE SET
           task_id = excluded.task_id,
           label_name = excluded.label_name,
           mounted_by_folio = excluded.mounted_by_folio,
           attention_cycle_key = excluded.attention_cycle_key,
           suppressed_cycle_key = excluded.suppressed_cycle_key,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.connection_id,
        row.endpoint_generation,
        row.workspace_id,
        row.slot,
        row.task_id,
        row.label_name,
        row.mounted_by_folio ? 1 : 0,
        row.attention_cycle_key,
        row.suppressed_cycle_key,
        row.updated_at,
      );
  }

  deleteSlot(connectionId: string, endpointGeneration: number, workspaceId: string, slot: PaseoWorkspaceLabelSlot): void {
    this.db
      .prepare(
        `DELETE FROM paseo_workspace_label_state
         WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ? AND slot = ?`,
      )
      .run(connectionId, endpointGeneration, workspaceId, slot);
  }

  deleteWorkspace(connectionId: string, endpointGeneration: number, workspaceId: string): void {
    this.db
      .prepare(
        `DELETE FROM paseo_workspace_label_state
         WHERE connection_id = ? AND endpoint_generation = ? AND workspace_id = ?`,
      )
      .run(connectionId, endpointGeneration, workspaceId);
  }

  deleteByConnection(connectionId: string): void {
    this.db.prepare("DELETE FROM paseo_workspace_label_state WHERE connection_id = ?").run(connectionId);
  }

  deleteStaleGenerations(connectionId: string, currentGeneration: number): void {
    this.db
      .prepare("DELETE FROM paseo_workspace_label_state WHERE connection_id = ? AND endpoint_generation <> ?")
      .run(connectionId, currentGeneration);
  }

  listTaskIdsForWorkspace(connectionId: string, workspaceId: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT task_id FROM paseo_workspace_label_state WHERE connection_id = ? AND workspace_id = ?")
      .all(connectionId, workspaceId) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  /**
   * Lists distinct workspaces on `taskId` that have an `external_session = 1` run,
   * captured before `DELETE FROM tasks` cascades `stage_runs`.
   */
  listExternalWorkspacesForTask(taskId: string): DeletedTaskExternalWorkspace[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT connection_id, COALESCE(paseo_endpoint_generation, 0) AS endpoint_generation, paseo_workspace_id AS workspace_id
         FROM stage_runs
         WHERE task_id = ?
           AND COALESCE(external_session, 0) = 1
           AND connection_id IS NOT NULL
           AND paseo_workspace_id IS NOT NULL
           AND paseo_workspace_id <> ''`,
      )
      .all(taskId) as Array<{ connection_id: string; endpoint_generation: number; workspace_id: string }>;
    return rows.map((row) => ({
      taskId,
      connectionId: row.connection_id,
      endpointGeneration: row.endpoint_generation,
      workspaceId: row.workspace_id,
    }));
  }

  /**
   * Captures Folio-mounted labels owned exclusively by `taskId` and removes all
   * ledger rows for that task inside the caller's delete transaction.
   */
  takeMountedForDeletedTask(taskId: string): DeletedTaskMountedLabel[] {
    const rows = this.db
      .prepare(
        `SELECT s.connection_id, s.endpoint_generation, s.workspace_id, s.slot, s.task_id, s.label_name
         FROM paseo_workspace_label_state s
         WHERE s.task_id = ?
           AND s.mounted_by_folio = 1
           AND EXISTS (
             SELECT 1 FROM stage_runs r
             WHERE r.task_id = s.task_id
               AND r.connection_id = s.connection_id
               AND COALESCE(r.paseo_endpoint_generation, 0) = s.endpoint_generation
               AND r.paseo_workspace_id = s.workspace_id
               AND r.workspace_created_by_folio = 1
               AND COALESCE(r.external_session, 0) = 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM stage_runs ext
             WHERE ext.task_id = s.task_id
               AND ext.connection_id = s.connection_id
               AND COALESCE(ext.paseo_endpoint_generation, 0) = s.endpoint_generation
               AND ext.paseo_workspace_id = s.workspace_id
               AND COALESCE(ext.external_session, 0) = 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM stage_runs other
             WHERE other.connection_id = s.connection_id
               AND COALESCE(other.paseo_endpoint_generation, 0) = s.endpoint_generation
               AND other.paseo_workspace_id = s.workspace_id
               AND other.task_id <> s.task_id
           )
         ORDER BY s.connection_id ASC, s.endpoint_generation ASC, s.workspace_id ASC, s.slot ASC`,
      )
      .all(taskId) as Array<{
      connection_id: string;
      endpoint_generation: number;
      workspace_id: string;
      slot: PaseoWorkspaceLabelSlot;
      task_id: string;
      label_name: string;
    }>;
    const externalByEndpoint = new Map<string, string[]>();
    if (rows.length > 0) {
      const externalRows = this.db
        .prepare(
          `SELECT DISTINCT connection_id, COALESCE(paseo_endpoint_generation, 0) AS endpoint_generation, paseo_agent_id
           FROM stage_runs
           WHERE task_id = ?
             AND external_session = 1
             AND paseo_agent_id IS NOT NULL
             AND paseo_agent_id <> ''`,
        )
        .all(taskId) as Array<{ connection_id: string; endpoint_generation: number; paseo_agent_id: string }>;
      for (const ext of externalRows) {
        const key = `${ext.connection_id}\u0000${ext.endpoint_generation}`;
        const list = externalByEndpoint.get(key) ?? [];
        list.push(ext.paseo_agent_id);
        externalByEndpoint.set(key, list);
      }
    }
    this.db.prepare("DELETE FROM paseo_workspace_label_state WHERE task_id = ?").run(taskId);
    return rows.map((row) => ({
      taskId: row.task_id,
      connectionId: row.connection_id,
      endpointGeneration: row.endpoint_generation,
      workspaceId: row.workspace_id,
      slot: row.slot,
      labelName: row.label_name,
      externalAgentIds: externalByEndpoint.get(`${row.connection_id}\u0000${row.endpoint_generation}`) ?? [],
    }));
  }
}
