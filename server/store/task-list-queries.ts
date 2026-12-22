import type Database from "better-sqlite3";
import {
  TASK_STATUSES,
  isTaskStatus,
  type LinkRelation,
  type StageKind,
  type StageRunStatus,
  type TaskStatus,
  type TaskStageStatus,
} from "@shared/vocab.js";

export const LIST_QUERY_CHUNK_SIZE = 500;

export type TaskStageListSummary = {
  id: string;
  task_id: string;
  position: number;
  name: string;
  kind: StageKind;
};

export type TaskStageUnlockSummary = {
  id: string;
  task_id: string;
  name: string;
  status: TaskStageStatus;
  archived_at: string | null;
};

export type TaskWaitingSummary = {
  id: string;
  title: string;
  status: TaskStatus;
};

export type TaskLinkListRow = {
  id: string;
  source_task_id: string;
  target_task_id: string;
  relation: LinkRelation;
  unlock_stage_id: string | null;
  created_at: string;
};

export type StageRunListSummary = {
  id: string;
  task_id: string;
  task_stage_id: string;
  kind: StageKind;
  status: StageRunStatus;
  auto_reject_parked: number;
  paseo_agent_id: string | null;
  paseo_agent_title: string | null;
  connection_id: string | null;
  paseo_endpoint_generation: number | null;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
  pending_switch_json: string | null;
  paseo_unreachable_at: string | null;
  external_session?: number;
  provider: string | null;
};

function chunkUniqueIds(ids: readonly string[]): string[][] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += LIST_QUERY_CHUNK_SIZE) {
    chunks.push(unique.slice(i, i + LIST_QUERY_CHUNK_SIZE));
  }
  return chunks;
}

export function emptyTaskStatusCounts(): Record<TaskStatus, number> {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>;
}

export type ConnectionAssociationSummary = {
  agentId: string;
  taskId: string;
  taskTitle: string;
  createdAt: string;
};

export function listConnectionAssociations(db: Database.Database, connectionId: string): ConnectionAssociationSummary[] {
  return db
    .prepare(
      `SELECT a.agent_id AS agentId, a.task_id AS taskId, t.title AS taskTitle, a.created_at AS createdAt
         FROM associations a
         JOIN tasks t ON t.id = a.task_id
        WHERE a.connection_id = ?
        ORDER BY a.created_at DESC, a.rowid DESC`,
    )
    .all(connectionId) as ConnectionAssociationSummary[];
}

export function countTaskStatusesByProject(db: Database.Database): Map<string, Record<TaskStatus, number>> {
  const rows = db
    .prepare("SELECT project_id, status, COUNT(*) AS count FROM tasks GROUP BY project_id, status")
    .all() as Array<{ project_id: string; status: string; count: number }>;
  const byProject = new Map<string, Record<TaskStatus, number>>();
  for (const row of rows) {
    if (!isTaskStatus(row.status)) continue;
    let counts = byProject.get(row.project_id);
    if (!counts) {
      counts = emptyTaskStatusCounts();
      byProject.set(row.project_id, counts);
    }
    counts[row.status] = row.count;
  }
  return byProject;
}

export function countTaskStatusesForProject(db: Database.Database, projectId: string): Record<TaskStatus, number> {
  const rows = db
    .prepare("SELECT status, COUNT(*) AS count FROM tasks WHERE project_id = ? GROUP BY status")
    .all(projectId) as Array<{ status: string; count: number }>;
  const counts = emptyTaskStatusCounts();
  for (const row of rows) {
    if (isTaskStatus(row.status)) counts[row.status] = row.count;
  }
  return counts;
}

export function listActiveTaskStageSummaries(db: Database.Database, taskIds: readonly string[]): TaskStageListSummary[] {
  const rows: TaskStageListSummary[] = [];
  for (const batch of chunkUniqueIds(taskIds)) {
    const marks = batch.map(() => "?").join(", ");
    rows.push(
      ...(db
        .prepare(
          `SELECT id, task_id, position, name, kind
             FROM task_stages
             WHERE archived_at IS NULL AND task_id IN (${marks})`,
        )
        .all(...batch) as TaskStageListSummary[]),
    );
  }
  return rows;
}

export function listTaskWaitingSummaries(db: Database.Database, taskIds: readonly string[]): TaskWaitingSummary[] {
  const rows: TaskWaitingSummary[] = [];
  for (const batch of chunkUniqueIds(taskIds)) {
    const marks = batch.map(() => "?").join(", ");
    rows.push(
      ...(db.prepare(`SELECT id, title, status FROM tasks WHERE id IN (${marks})`).all(...batch) as TaskWaitingSummary[]),
    );
  }
  return rows;
}

export function listTaskStageUnlockSummaries(db: Database.Database, stageIds: readonly string[]): TaskStageUnlockSummary[] {
  const rows: TaskStageUnlockSummary[] = [];
  for (const batch of chunkUniqueIds(stageIds)) {
    const marks = batch.map(() => "?").join(", ");
    rows.push(
      ...(db
        .prepare(`SELECT id, task_id, name, status, archived_at FROM task_stages WHERE id IN (${marks})`)
        .all(...batch) as TaskStageUnlockSummary[]),
    );
  }
  return rows;
}

export function listTaskLinksForTasks(db: Database.Database, taskIds: readonly string[]): TaskLinkListRow[] {
  type IndexedLinkRow = TaskLinkListRow & { _rowid: number };
  const deduped = new Map<string, IndexedLinkRow>();
  for (const batch of chunkUniqueIds(taskIds)) {
    const marks = batch.map(() => "?").join(", ");
    const sources = db
      .prepare(
        `SELECT rowid AS _rowid, id, source_task_id, target_task_id, relation, unlock_stage_id, created_at
           FROM task_links
           WHERE source_task_id IN (${marks})`,
      )
      .all(...batch) as IndexedLinkRow[];
    for (const row of sources) deduped.set(row.id, row);
    const targets = db
      .prepare(
        `SELECT rowid AS _rowid, id, source_task_id, target_task_id, relation, unlock_stage_id, created_at
           FROM task_links
           WHERE target_task_id IN (${marks})`,
      )
      .all(...batch) as IndexedLinkRow[];
    for (const row of targets) deduped.set(row.id, row);
  }
  return [...deduped.values()]
    .sort((left, right) => {
      if (left.created_at < right.created_at) return -1;
      if (left.created_at > right.created_at) return 1;
      return left._rowid - right._rowid;
    })
    .map(({ _rowid: _ignored, ...row }) => row);
}

export function listStageRunListSummaries(db: Database.Database, runIds: readonly string[]): Map<string, StageRunListSummary> {
  const byId = new Map<string, StageRunListSummary>();
  for (const batch of chunkUniqueIds(runIds)) {
    const marks = batch.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, task_id, task_stage_id, kind, status, auto_reject_parked,
                paseo_agent_id, paseo_agent_title, connection_id, paseo_endpoint_generation,
                spawn_nonce, unreconciled_nonce, pending_switch_json, paseo_unreachable_at,
                external_session, provider
           FROM stage_runs
           WHERE id IN (${marks})`,
      )
      .all(...batch) as StageRunListSummary[];
    for (const row of rows) byId.set(row.id, row);
  }
  return byId;
}
