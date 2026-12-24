import type Database from "better-sqlite3";
import type { TimeoutSource, TimeoutTriageStatus } from "@shared/stage-timeout.js";
import type { TaskStatus, WorkflowState } from "@shared/vocab.js";
import { LIST_QUERY_CHUNK_SIZE } from "./task-list-queries.js";

export type TimeoutTriageRunRow = {
  id: string;
  source_task_id: string;
  source_stage_id: string;
  source_run_id: string;
  escalation_count: number;
  source_timeout_source: TimeoutSource;
  triage_task_id: string | null;
  status: TimeoutTriageStatus;
  skip_reason: string | null;
  created_at: string;
  updated_at: string;
};

export type InboxTriageState = {
  row: TimeoutTriageRunRow;
  triageTaskStatus: TaskStatus | null;
  triageTaskWorkflowState: WorkflowState | null;
  triageTaskHasPendingBrief: boolean;
};

type InboxTriageQueryRow = TimeoutTriageRunRow & {
  triage_task_status: TaskStatus | null;
  triage_task_workflow_state: WorkflowState | null;
  triage_task_has_pending_brief: number;
};

export class TimeoutTriageStore {
  constructor(
    private readonly db: Database.Database,
    private readonly noteTaskChange?: (taskId: string) => void,
  ) {}

  insertPending(input: {
    id: string;
    sourceTaskId: string;
    sourceStageId: string;
    sourceRunId: string;
    escalationCount: number;
    sourceTimeoutSource: TimeoutSource;
    now: string;
  }): boolean {
    const info = this.db.prepare(
      `INSERT OR IGNORE INTO timeout_triage_runs(
        id, source_task_id, source_stage_id, source_run_id, escalation_count,
        source_timeout_source, triage_task_id, status, skip_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, ?)`,
    ).run(
      input.id,
      input.sourceTaskId,
      input.sourceStageId,
      input.sourceRunId,
      input.escalationCount,
      input.sourceTimeoutSource,
      input.now,
      input.now,
    );
    if (info.changes > 0) this.noteTaskChange?.(input.sourceTaskId);
    return info.changes > 0;
  }

  getById(id: string): TimeoutTriageRunRow | null {
    return (this.db.prepare("SELECT * FROM timeout_triage_runs WHERE id = ?").get(id) as TimeoutTriageRunRow | undefined) ?? null;
  }

  getBySourceRunEscalation(sourceRunId: string, escalationCount: number): TimeoutTriageRunRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM timeout_triage_runs WHERE source_run_id = ? AND escalation_count = ?")
        .get(sourceRunId, escalationCount) as TimeoutTriageRunRow | undefined) ?? null
    );
  }

  getLatestBySourceRun(sourceRunId: string): TimeoutTriageRunRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM timeout_triage_runs WHERE source_run_id = ? ORDER BY escalation_count DESC, created_at DESC LIMIT 1")
        .get(sourceRunId) as TimeoutTriageRunRow | undefined) ?? null
    );
  }

  getByTriageTaskId(triageTaskId: string): TimeoutTriageRunRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM timeout_triage_runs WHERE triage_task_id = ?")
        .get(triageTaskId) as TimeoutTriageRunRow | undefined) ?? null
    );
  }

  isTriageTask(taskId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM timeout_triage_runs WHERE triage_task_id = ? LIMIT 1").get(taskId));
  }

  listByStatus(statuses: readonly TimeoutTriageStatus[]): TimeoutTriageRunRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT * FROM timeout_triage_runs WHERE status IN (${marks}) ORDER BY created_at ASC, rowid ASC`)
      .all(...statuses) as TimeoutTriageRunRow[];
  }

  hasPendingReviewBrief(triageTaskId: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM task_review_briefs WHERE task_id = ? AND status = 'pending_review' LIMIT 1")
        .get(triageTaskId),
    );
  }

  countActiveGlobal(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM timeout_triage_runs r
           LEFT JOIN tasks t ON t.id = r.triage_task_id
           LEFT JOIN stage_runs sr ON sr.id = t.current_run_id
          WHERE r.status = 'launching'
             OR (
               r.status = 'running'
               AND t.id IS NOT NULL
               AND t.workflow_state = 'running'
               AND sr.status IN ('starting', 'running')
               AND NOT EXISTS (
                 SELECT 1 FROM task_review_briefs b
                  WHERE b.task_id = t.id AND b.status = 'pending_review'
               )
             )`,
      )
      .get() as { n: number };
    return row.n;
  }

  countDispatchedForRun(sourceRunId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM timeout_triage_runs
         WHERE source_run_id = ?
           AND (triage_task_id IS NOT NULL OR status IN ('launching', 'running', 'delivered', 'failed'))`,
      )
      .get(sourceRunId) as { n: number };
    return row.n;
  }

  hasActiveForRun(sourceRunId: string, exceptId?: string): boolean {
    const activeClause = `
      (
        r.status = 'launching'
        OR (
          r.status = 'running'
          AND t.id IS NOT NULL
          AND t.workflow_state = 'running'
          AND sr.status IN ('starting', 'running')
          AND NOT EXISTS (
            SELECT 1 FROM task_review_briefs b
             WHERE b.task_id = t.id AND b.status = 'pending_review'
          )
        )
      )`;
    const sql = exceptId
      ? `SELECT 1 FROM timeout_triage_runs r
           LEFT JOIN tasks t ON t.id = r.triage_task_id
           LEFT JOIN stage_runs sr ON sr.id = t.current_run_id
          WHERE r.source_run_id = ? AND ${activeClause} AND r.id <> ? LIMIT 1`
      : `SELECT 1 FROM timeout_triage_runs r
           LEFT JOIN tasks t ON t.id = r.triage_task_id
           LEFT JOIN stage_runs sr ON sr.id = t.current_run_id
          WHERE r.source_run_id = ? AND ${activeClause} LIMIT 1`;
    return Boolean(exceptId ? this.db.prepare(sql).get(sourceRunId, exceptId) : this.db.prepare(sql).get(sourceRunId));
  }

  claimPending(id: string, now: string): boolean {
    const info = this.db
      .prepare("UPDATE timeout_triage_runs SET status = 'launching', updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(now, id);
    return info.changes > 0;
  }

  updateRow(
    id: string,
    patch: { status?: TimeoutTriageStatus; triageTaskId?: string | null; skipReason?: string | null; updatedAt: string },
  ): TimeoutTriageRunRow | null {
    const current = this.getById(id);
    if (!current) return null;
    const nextStatus = patch.status ?? current.status;
    const nextTriageTaskId = patch.triageTaskId === undefined ? current.triage_task_id : patch.triageTaskId;
    const nextSkipReason = patch.skipReason === undefined ? current.skip_reason : patch.skipReason;
    this.db
      .prepare(
        `UPDATE timeout_triage_runs
         SET status = ?, triage_task_id = ?, skip_reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextStatus, nextTriageTaskId, nextSkipReason, patch.updatedAt, id);
    this.noteTaskChange?.(current.source_task_id);
    if (nextTriageTaskId) this.noteTaskChange?.(nextTriageTaskId);
    return this.getById(id);
  }

  cancelPendingForRun(sourceRunId: string, now: string, reason: string): number {
    const rows = this.db
      .prepare("SELECT id, source_task_id FROM timeout_triage_runs WHERE source_run_id = ? AND status = 'pending'")
      .all(sourceRunId) as Array<{ id: string; source_task_id: string }>;
    if (rows.length === 0) return 0;
    const info = this.db
      .prepare(
        `UPDATE timeout_triage_runs
         SET status = 'canceled', skip_reason = ?, updated_at = ?
         WHERE source_run_id = ? AND status = 'pending'`,
      )
      .run(reason, now, sourceRunId);
    for (const row of rows) this.noteTaskChange?.(row.source_task_id);
    return info.changes;
  }

  markDeliveredByTriageTask(triageTaskId: string, now: string): TimeoutTriageRunRow | null {
    const row = this.getByTriageTaskId(triageTaskId);
    if (!row) return null;
    if (row.status !== "launching" && row.status !== "running" && row.status !== "pending" && row.status !== "failed") return row;
    return this.updateRow(row.id, { status: "delivered", skipReason: null, updatedAt: now });
  }

  markFailedByTriageTask(
    triageTaskId: string,
    now: string,
    reason = "triage_run_failed",
    options?: { respectPendingBrief?: boolean },
  ): TimeoutTriageRunRow | null {
    const row = this.getByTriageTaskId(triageTaskId);
    if (!row) return null;
    if (row.status !== "pending" && row.status !== "launching" && row.status !== "running") return null;
    if (options?.respectPendingBrief && this.hasPendingReviewBrief(triageTaskId)) {
      return this.updateRow(row.id, { status: "delivered", skipReason: null, updatedAt: now });
    }
    return this.updateRow(row.id, { status: "failed", skipReason: reason, updatedAt: now });
  }

  markClosedByTriageTask(triageTaskId: string, now: string, reason = "triage_task_closed"): TimeoutTriageRunRow | null {
    const row = this.getByTriageTaskId(triageTaskId);
    if (!row) return null;
    if (row.status === "pending" || row.status === "launching" || row.status === "running") {
      return this.updateRow(row.id, { status: "canceled", skipReason: reason, updatedAt: now });
    }
    return row;
  }

  sourceTaskIdsForTriageTasks(triageTaskIds: readonly string[]): string[] {
    const unique = [...new Set(triageTaskIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const out = new Set<string>();
    for (let i = 0; i < unique.length; i += LIST_QUERY_CHUNK_SIZE) {
      const batch = unique.slice(i, i + LIST_QUERY_CHUNK_SIZE);
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT DISTINCT source_task_id FROM timeout_triage_runs WHERE triage_task_id IN (${marks})`)
        .all(...batch) as Array<{ source_task_id: string }>;
      for (const row of rows) out.add(row.source_task_id);
    }
    return [...out];
  }

  getInboxTriageState(sourceRunId: string, escalationCount: number): InboxTriageState | null {
    const row = this.db
      .prepare(
        `SELECT r.*,
                t.status AS triage_task_status,
                t.workflow_state AS triage_task_workflow_state,
                CASE WHEN t.id IS NOT NULL AND EXISTS (
                  SELECT 1 FROM task_review_briefs b
                  WHERE b.task_id = t.id AND b.status = 'pending_review'
                ) THEN 1 ELSE 0 END AS triage_task_has_pending_brief
           FROM timeout_triage_runs r
           LEFT JOIN tasks t ON t.id = r.triage_task_id
          WHERE r.source_run_id = ? AND r.escalation_count = ?`,
      )
      .get(sourceRunId, escalationCount) as InboxTriageQueryRow | undefined;
    return row ? toInboxTriageState(row) : null;
  }

  listInboxTriageStatesByRunIds(runIds: readonly string[]): Map<string, InboxTriageState> {
    const byKey = new Map<string, InboxTriageState>();
    const unique = [...new Set(runIds.filter(Boolean))];
    for (let i = 0; i < unique.length; i += LIST_QUERY_CHUNK_SIZE) {
      const batch = unique.slice(i, i + LIST_QUERY_CHUNK_SIZE);
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT r.*,
                  t.status AS triage_task_status,
                  t.workflow_state AS triage_task_workflow_state,
                  CASE WHEN t.id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM task_review_briefs b
                    WHERE b.task_id = t.id AND b.status = 'pending_review'
                  ) THEN 1 ELSE 0 END AS triage_task_has_pending_brief
             FROM timeout_triage_runs r
             LEFT JOIN tasks t ON t.id = r.triage_task_id
            WHERE r.source_run_id IN (${marks})`,
        )
        .all(...batch) as InboxTriageQueryRow[];
      for (const row of rows) {
        byKey.set(`${row.source_run_id}\0${row.escalation_count}`, toInboxTriageState(row));
      }
    }
    return byKey;
  }
}

function toInboxTriageState(row: InboxTriageQueryRow): InboxTriageState {
  const { triage_task_status, triage_task_workflow_state, triage_task_has_pending_brief, ...triageRow } = row;
  return {
    row: triageRow,
    triageTaskStatus: triage_task_status,
    triageTaskWorkflowState: triage_task_workflow_state,
    triageTaskHasPendingBrief: triage_task_has_pending_brief === 1,
  };
}
