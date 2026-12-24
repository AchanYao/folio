import type Database from "better-sqlite3";
import type { TaskListSort } from "@shared/dto/task.js";
import { escapeSqlLike, parseTaskIdQuery } from "@shared/task-search.js";
import {
  TASK_STATUSES,
  isTaskStatus,
  type LinkRelation,
  type StageKind,
  type StageRunStatus,
  type TaskPriority,
  type TaskStatus,
  type TaskStageStatus,
  type WorkflowState,
} from "@shared/vocab.js";
import { TASK_ROW_SELECT, TASK_SUMMARY_ROW_SELECT } from "./task-types.js";

export const LIST_QUERY_CHUNK_SIZE = 500;

export type TaskListFilter = {
  projectId?: string;
  status?: string;
  activeOnly?: boolean;
  finishedOnly?: boolean;
  workflowState?: WorkflowState;
  q?: string;
  priority?: TaskPriority;
  taskTypeId?: string;
  sort?: TaskListSort;
  summary?: boolean;
  limit?: number;
  offset?: number;
};

type TaskFinishFields = {
  id: string;
  status: string;
  updated_at: string;
  completed_at: string | null;
  closed_at: string | null;
};

export type BoardTaskSlice<TRow> = {
  tasks: TRow[];
  total: number;
  activeCount: number;
  finishedTotal: number;
  hasMoreFinished: boolean;
};

const FINISHED_AT_EXPR = "CASE WHEN t.status = 'done' THEN NULLIF(t.completed_at, '') WHEN t.status = 'closed' THEN NULLIF(t.closed_at, '') ELSE NULL END";
const PRIORITY_RANK_EXPR = "CASE t.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END";

function finishTime(row: TaskFinishFields): string | null {
  if (row.status !== "done" && row.status !== "closed") return null;
  const raw = row.status === "done" ? row.completed_at : row.closed_at;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function compareFinishedRowsDesc(a: TaskFinishFields, b: TaskFinishFields): number {
  const left = finishTime(a);
  const right = finishTime(b);
  if (left && !right) return -1;
  if (!left && right) return 1;
  if (left && right && left !== right) return right.localeCompare(left);
  if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
  return b.id.localeCompare(a.id);
}

function buildTaskListWhere(filter: TaskListFilter): { where: string[]; args: unknown[]; orderBy: string[]; orderArgs: unknown[]; needsProjectJoin: boolean } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.projectId) { where.push("t.project_id = ?"); args.push(filter.projectId); }
  if (filter.status) { where.push("t.status = ?"); args.push(filter.status); }
  if (filter.activeOnly) { where.push("t.status NOT IN ('done', 'closed')"); }
  if (filter.finishedOnly) { where.push("t.status IN ('done', 'closed')"); }
  if (filter.priority) { where.push("t.priority = ?"); args.push(filter.priority); }
  if (filter.taskTypeId === "none") { where.push("t.task_type_id IS NULL"); }
  else if (filter.taskTypeId) { where.push("t.task_type_id = ?"); args.push(filter.taskTypeId); }
  if (filter.workflowState) { where.push("t.workflow_state = ?"); args.push(filter.workflowState); }
  const orderBy: string[] = [];
  const orderArgs: unknown[] = [];
  let needsProjectJoin = false;
  const parsedQ = filter.q ? parseTaskIdQuery(filter.q) : null;
  if (parsedQ) {
    needsProjectJoin = true;
    const { q, isPrefix, hasPrefixTail, isBareFragment } = parsedQ;
    const escaped = escapeSqlLike(q);
    const like = `%${escaped}%`;
    const idClauses = ["LOWER(t.id) = LOWER(?)"];
    const idArgs: unknown[] = [q];
    if (isPrefix) {
      idClauses.push("LOWER(t.id) LIKE LOWER(?) ESCAPE '\\'");
      idArgs.push(`${escaped}%`);
    } else if (isBareFragment) {
      idClauses.push("LOWER(t.id) LIKE LOWER(?) ESCAPE '\\'");
      idArgs.push(`tsk\\_%${escaped}%`);
    }
    where.push(
      `(${idClauses.join(" OR ")} OR t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR t.next_action LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`,
    );
    args.push(...idArgs, like, like, like, like);

    const rankCases = [
      "WHEN t.id = ? THEN 0",
      "WHEN LOWER(t.id) = LOWER(?) THEN 1",
    ];
    orderArgs.push(q, q);
    if (!isPrefix) {
      rankCases.push("WHEN LOWER(t.id) = LOWER(?) THEN 2");
      orderArgs.push(`tsk_${q}`);
    }
    if (hasPrefixTail) {
      rankCases.push("WHEN LOWER(t.id) LIKE LOWER(?) ESCAPE '\\' THEN 3");
      orderArgs.push(`${escaped}%`);
    } else if (isBareFragment) {
      rankCases.push("WHEN LOWER(t.id) LIKE LOWER(?) ESCAPE '\\' THEN 3");
      orderArgs.push(`tsk\\_%${escaped}%`);
    }
    orderBy.push(`CASE ${rankCases.join(" ")} ELSE 4 END ASC`);
  }
  const sort = filter.sort ?? "updated";
  if (sort === "priority") {
    orderBy.push(`${PRIORITY_RANK_EXPR} DESC`, "t.updated_at DESC", "t.id ASC");
  } else if (sort === "finished") {
    orderBy.push(`CASE WHEN (${FINISHED_AT_EXPR}) IS NOT NULL THEN 0 ELSE 1 END ASC`, `(${FINISHED_AT_EXPR}) DESC`, "t.updated_at DESC", "t.id DESC");
  } else {
    orderBy.push("t.updated_at DESC", "t.id DESC");
  }
  return { where, args, orderBy, orderArgs, needsProjectJoin };
}

export function buildTaskListSql(filter: TaskListFilter): { sql: string; args: unknown[] } {
  const { where, args, orderBy, orderArgs } = buildTaskListWhere(filter);
  const select = filter.summary ? TASK_SUMMARY_ROW_SELECT : TASK_ROW_SELECT;
  let sql = `${select} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderBy.join(", ")}`;
  const allArgs: unknown[] = [...args, ...orderArgs];
  if (filter.limit !== undefined) {
    sql += " LIMIT ? OFFSET ?";
    allArgs.push(filter.limit, filter.offset ?? 0);
  }
  return { sql, args: allArgs };
}

export function buildBoardFinishedPreviewSql(
  status: "done" | "closed",
  options: { summary?: boolean; projectId?: string },
): string {
  const baseSelect = options.summary ? TASK_SUMMARY_ROW_SELECT : TASK_ROW_SELECT;
  const finishColumn = status === "done" ? "t.completed_at" : "t.closed_at";
  const indexName = status === "done" ? "idx_tasks_done_finished" : "idx_tasks_closed_finished";
  // Without sqlite_stat1 (fresh/newly-migrated DBs), SQLite prefers idx_tasks_status + TEMP B-TREE
  // over the partial index on global top-N reads. Force the partial index only when unscoped.
  const select = options.projectId
    ? baseSelect
    : baseSelect.replace("FROM tasks t", `FROM tasks t INDEXED BY ${indexName}`);
  const projectClause = options.projectId ? " AND t.project_id = ?" : "";
  return `${select} WHERE t.status = '${status}'${projectClause} ORDER BY ${finishColumn} DESC, t.updated_at DESC, t.id DESC LIMIT ?`;
}

export function queryTaskListRows<TRow>(db: Database.Database, filter: TaskListFilter): TRow[] {
  const { sql, args } = buildTaskListSql(filter);
  return db.prepare(sql).all(...args) as TRow[];
}

export function countTasksMatching(db: Database.Database, filter: TaskListFilter): number {
  const { where, args, needsProjectJoin } = buildTaskListWhere(filter);
  const from = needsProjectJoin ? "FROM tasks t JOIN projects p ON p.id = t.project_id" : "FROM tasks t";
  const row = db
    .prepare(`SELECT COUNT(*) AS n ${from} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`)
    .get(...args) as { n: number };
  return row.n;
}

export function queryBoardTaskSlice<TRow extends TaskFinishFields>(
  db: Database.Database,
  filter: Omit<TaskListFilter, "activeOnly" | "finishedOnly" | "status" | "limit" | "offset">,
  finishedLimit: number,
): BoardTaskSlice<TRow> {
  const activeRows = queryTaskListRows<TRow>(db, { ...filter, activeOnly: true });
  const finishedTotal = countTasksMatching(db, { ...filter, finishedOnly: true });
  let finishedPreviewRows: TRow[] = [];
  if (finishedLimit > 0 && finishedTotal > 0) {
    const canUseIndexedPreview = !filter.q && !filter.priority && !filter.taskTypeId && !filter.workflowState && filter.sort !== "priority";
    if (canUseIndexedPreview) {
      const projectArgs = filter.projectId ? [filter.projectId] : [];
      const doneRows = db
        .prepare(buildBoardFinishedPreviewSql("done", { summary: filter.summary, projectId: filter.projectId }))
        .all(...projectArgs, finishedLimit) as TRow[];
      const closedRows = db
        .prepare(buildBoardFinishedPreviewSql("closed", { summary: filter.summary, projectId: filter.projectId }))
        .all(...projectArgs, finishedLimit) as TRow[];
      finishedPreviewRows = [...doneRows, ...closedRows].sort(compareFinishedRowsDesc).slice(0, finishedLimit);
    } else {
      finishedPreviewRows = queryTaskListRows<TRow>(db, {
        ...filter,
        finishedOnly: true,
        sort: filter.sort === "priority" ? "priority" : "finished",
        limit: finishedLimit,
        offset: 0,
      });
    }
  }
  return {
    tasks: [...activeRows, ...finishedPreviewRows],
    total: activeRows.length + finishedTotal,
    activeCount: activeRows.length,
    finishedTotal,
    hasMoreFinished: finishedTotal > finishedPreviewRows.length,
  };
}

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
