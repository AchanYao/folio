import type Database from "better-sqlite3";
import type { DispatchState } from "@shared/dto/connection.js";
import type { PaseoSessionFailure } from "@shared/dto/workflow.js";
import type { TimeoutSource } from "@shared/stage-timeout.js";
import {
  TASK_STATUSES,
  type SetupProposalStatus,
  type StageKind,
  type StageRunStatus,
  type TaskPriority,
  type TaskStageStatus,
  type TaskStatus,
  type TimeoutEscalationMode,
  type WorkflowState,
} from "@shared/vocab.js";
import type { ConnectionRow } from "./connections.js";
import type { InboxNotificationStateRow } from "./outbound-webhooks.js";
import type { ReviewBriefRow } from "./review-briefs.js";
import { LIST_QUERY_CHUNK_SIZE } from "./task-list-queries.js";
import type { TaskLinkRow } from "./tasks.js";
import type { StageWaitConditionRow, StageWaitRow } from "./workflow.js";

/**
 * Explicit non-terminal status whitelist derived from TASK_STATUSES so SQLite
 * searches `idx_tasks_status` instead of scanning the entire tasks table.
 */
export const ACTIVE_INBOX_TASK_STATUSES: readonly TaskStatus[] = TASK_STATUSES.filter(
  (status) => status !== "done" && status !== "closed",
);

const ACTIVE_STATUS_MARKS = ACTIVE_INBOX_TASK_STATUSES.map(() => "?").join(", ");

const INBOX_TASK_SELECT = `
  SELECT t.id, t.project_id, p.name AS project_name, t.title, t.status, t.priority,
         t.template_id, t.current_stage_id, t.current_run_id, t.workflow_state,
         t.closed_at, t.created_at, t.updated_at, t.max_rejects, t.auto_reject_count
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
`;

export type InboxTaskRow = {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  template_id: string | null;
  current_stage_id: string | null;
  current_run_id: string | null;
  workflow_state: WorkflowState;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
  max_rejects: number;
  auto_reject_count: number;
};

export type InboxStageRow = {
  id: string;
  task_id: string;
  position: number;
  name: string;
  kind: StageKind;
  status: TaskStageStatus;
  timeout_escalation: TimeoutEscalationMode | null;
  archived_at: string | null;
};

export type InboxRunRow = {
  driver_type?: "paseo" | "webhook";
  id: string;
  task_id: string;
  task_stage_id: string;
  kind: StageKind;
  status: StageRunStatus;
  connection_id: string | null;
  paseo_agent_id: string | null;
  paseo_agent_title: string | null;
  paseo_endpoint_generation: number | null;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
  error: string | null;
  paseo_session_failure: PaseoSessionFailure | null;
  paseo_unreachable_at: string | null;
  paseo_unreachable_reason: string | null;
  runtime_interrupted_json: string | null;
  started_at: string;
  finished_at: string | null;
  updated_at: string;
  auto_reject_parked: number;
  timeout_escalated_at: string | null;
  timeout_escalation_count: number;
  timeout_source?: TimeoutSource | null;
  timeout_effective_seconds?: number | null;
  resource_resume_json?: string | null;
};

export type InboxDispatchRow = {
  id: string;
  task_id: string;
  agent_title: string;
  state: DispatchState;
  created_at: string;
  updated_at: string;
};

export type InboxActivityTimeRow = {
  task_id: string;
  kind: string;
  created_at: string;
};

export type InboxBriefRevisionSummary = {
  brief_id: string;
  rev: number;
  title: string;
  bottom_line: string;
  decisions_json: string;
  attachment_ids_json: string | null;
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

export class InboxQueriesStore {
  constructor(private readonly db: Database.Database) {}

  listActiveTasksForInbox(): InboxTaskRow[] {
    return this.db
      .prepare(`${INBOX_TASK_SELECT} WHERE t.status IN (${ACTIVE_STATUS_MARKS})`)
      .all(...ACTIVE_INBOX_TASK_STATUSES) as InboxTaskRow[];
  }

  listTasksByIds(taskIds: readonly string[]): Map<string, InboxTaskRow> {
    const byId = new Map<string, InboxTaskRow>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`${INBOX_TASK_SELECT} WHERE t.id IN (${marks})`)
        .all(...batch) as InboxTaskRow[];
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  }

  listDispatchesByTaskIds(taskIds: readonly string[]): Map<string, InboxDispatchRow[]> {
    const byTask = new Map<string, InboxDispatchRow[]>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, task_id, agent_title, state, created_at, updated_at
             FROM dispatches
            WHERE task_id IN (${marks})
            ORDER BY created_at DESC`,
        )
        .all(...batch) as InboxDispatchRow[];
      for (const row of rows) {
        const list = byTask.get(row.task_id);
        if (list) list.push(row);
        else byTask.set(row.task_id, [row]);
      }
    }
    return byTask;
  }

  listRunsByIds(runIds: readonly string[]): Map<string, InboxRunRow> {
    const byId = new Map<string, InboxRunRow>();
    for (const batch of chunkUniqueIds(runIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, task_id, task_stage_id, kind, status, connection_id, driver_type,
                  paseo_agent_id, paseo_agent_title, paseo_endpoint_generation,
                  spawn_nonce, unreconciled_nonce, error, paseo_session_failure,
                  paseo_unreachable_at, paseo_unreachable_reason,
                  runtime_interrupted_json, started_at, finished_at, updated_at,
                  auto_reject_parked, timeout_escalated_at, timeout_escalation_count,
                  timeout_source, timeout_effective_seconds, resource_resume_json
             FROM stage_runs
            WHERE id IN (${marks})`,
        )
        .all(...batch) as InboxRunRow[];
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  }

  listLiveReviewBriefsByTaskIds(taskIds: readonly string[]): Map<string, ReviewBriefRow[]> {
    const byTask = new Map<string, ReviewBriefRow[]>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT *
             FROM task_review_briefs
            WHERE task_id IN (${marks})
              AND status IN ('pending_review', 'revision_requested')
            ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(...batch) as ReviewBriefRow[];
      for (const row of rows) {
        const list = byTask.get(row.task_id);
        if (list) list.push(row);
        else byTask.set(row.task_id, [row]);
      }
    }
    return byTask;
  }

  listConnectionsByIds(connectionIds: readonly string[]): Map<string, ConnectionRow> {
    const byId = new Map<string, ConnectionRow>();
    for (const batch of chunkUniqueIds(connectionIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(`SELECT * FROM connections WHERE id IN (${marks})`)
        .all(...batch) as ConnectionRow[];
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  }

  listObservationsByConnectionAgents(
    pairs: ReadonlyArray<{ connectionId: string; agentId: string }>,
  ): Map<string, string> {
    const payloads = new Map<string, string>();
    const agentsByConn = new Map<string, string[]>();
    for (const pair of pairs) {
      if (!pair.connectionId || !pair.agentId) continue;
      const list = agentsByConn.get(pair.connectionId);
      if (list) list.push(pair.agentId);
      else agentsByConn.set(pair.connectionId, [pair.agentId]);
    }
    for (const [connectionId, agentIds] of agentsByConn) {
      for (const batch of chunkUniqueIds(agentIds)) {
        const marks = batch.map(() => "?").join(", ");
        const rows = this.db
          .prepare(
            `SELECT agent_id, payload_json
               FROM agent_observations
              WHERE connection_id = ? AND agent_id IN (${marks})`,
          )
          .all(connectionId, ...batch) as Array<{ agent_id: string; payload_json: string }>;
        for (const row of rows) {
          payloads.set(`${connectionId}\0${row.agent_id}`, row.payload_json);
        }
      }
    }
    return payloads;
  }

  listIncomingBlockLinks(targetTaskIds: readonly string[]): Map<string, TaskLinkRow[]> {
    const byTarget = new Map<string, TaskLinkRow[]>();
    for (const batch of chunkUniqueIds(targetTaskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT *
             FROM task_links
            WHERE target_task_id IN (${marks}) AND relation = 'blocks'
            ORDER BY created_at ASC`,
        )
        .all(...batch) as TaskLinkRow[];
      for (const row of rows) {
        const list = byTarget.get(row.target_task_id);
        if (list) list.push(row);
        else byTarget.set(row.target_task_id, [row]);
      }
    }
    return byTarget;
  }

  listOutgoingBlockLinks(sourceTaskIds: readonly string[]): Map<string, TaskLinkRow[]> {
    const bySource = new Map<string, TaskLinkRow[]>();
    for (const batch of chunkUniqueIds(sourceTaskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT *
             FROM task_links
            WHERE source_task_id IN (${marks}) AND relation = 'blocks'
            ORDER BY created_at ASC`,
        )
        .all(...batch) as TaskLinkRow[];
      for (const row of rows) {
        const list = bySource.get(row.source_task_id);
        if (list) list.push(row);
        else bySource.set(row.source_task_id, [row]);
      }
    }
    return bySource;
  }

  listActiveStageWaitsByTaskIds(taskIds: readonly string[]): Map<string, StageWaitRow> {
    const byTask = new Map<string, StageWaitRow>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT *
             FROM stage_waits
            WHERE task_id IN (${marks}) AND status = 'active'
            ORDER BY created_at DESC, rowid DESC`,
        )
        .all(...batch) as StageWaitRow[];
      for (const row of rows) {
        if (!byTask.has(row.task_id)) byTask.set(row.task_id, row);
      }
    }
    return byTask;
  }

  listStageWaitConditionsByWaitIds(waitIds: readonly string[]): Map<string, StageWaitConditionRow[]> {
    const byWait = new Map<string, StageWaitConditionRow[]>();
    for (const batch of chunkUniqueIds(waitIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT *
             FROM stage_wait_conditions
            WHERE wait_id IN (${marks})
            ORDER BY rowid ASC`,
        )
        .all(...batch) as StageWaitConditionRow[];
      for (const row of rows) {
        const list = byWait.get(row.wait_id);
        if (list) list.push(row);
        else byWait.set(row.wait_id, [row]);
      }
    }
    return byWait;
  }

  listStagesByIds(stageIds: readonly string[]): Map<string, InboxStageRow> {
    const byId = new Map<string, InboxStageRow>();
    for (const batch of chunkUniqueIds(stageIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, task_id, position, name, kind, status, timeout_escalation, archived_at
             FROM task_stages
            WHERE id IN (${marks})`,
        )
        .all(...batch) as InboxStageRow[];
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  }

  listActiveStagesByTaskIds(taskIds: readonly string[]): Map<string, InboxStageRow[]> {
    const byTask = new Map<string, InboxStageRow[]>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, task_id, position, name, kind, status, timeout_escalation, archived_at
             FROM task_stages
            WHERE task_id IN (${marks}) AND archived_at IS NULL
            ORDER BY position ASC`,
        )
        .all(...batch) as InboxStageRow[];
      for (const row of rows) {
        const list = byTask.get(row.task_id);
        if (list) list.push(row);
        else byTask.set(row.task_id, [row]);
      }
    }
    return byTask;
  }

  listLatestActivityBodies(taskIds: readonly string[], kind: string): Map<string, string> {
    const byTask = new Map<string, string>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, body
             FROM activity
            WHERE task_id IN (${marks}) AND kind = ?
            ORDER BY created_at DESC`,
        )
        .all(...batch, kind) as Array<{ task_id: string; body: string }>;
      for (const row of rows) {
        if (!byTask.has(row.task_id)) byTask.set(row.task_id, row.body);
      }
    }
    return byTask;
  }

  listActivityTimesByTaskIds(
    taskIds: readonly string[],
    kinds: readonly string[],
  ): Map<string, InboxActivityTimeRow[]> {
    const byTask = new Map<string, InboxActivityTimeRow[]>();
    const uniqueKinds = [...new Set(kinds)].filter(Boolean);
    if (uniqueKinds.length === 0) return byTask;
    const kindMarks = uniqueKinds.map(() => "?").join(", ");
    for (const batch of chunkUniqueIds(taskIds)) {
      const taskMarks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, kind, created_at
             FROM activity
            WHERE task_id IN (${taskMarks}) AND kind IN (${kindMarks})
            ORDER BY created_at DESC`,
        )
        .all(...batch, ...uniqueKinds) as InboxActivityTimeRow[];
      for (const row of rows) {
        const list = byTask.get(row.task_id);
        if (list) list.push(row);
        else byTask.set(row.task_id, [row]);
      }
    }
    return byTask;
  }

  listBriefRevisionsByPairs(
    pairs: ReadonlyArray<{ briefId: string; rev: number }>,
  ): Map<string, InboxBriefRevisionSummary> {
    const wanted = new Set<string>();
    const briefIds: string[] = [];
    for (const pair of pairs) {
      wanted.add(`${pair.briefId}\0${pair.rev}`);
      briefIds.push(pair.briefId);
    }
    const byKey = new Map<string, InboxBriefRevisionSummary>();
    for (const batch of chunkUniqueIds(briefIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT brief_id, rev, title, bottom_line, decisions_json, attachment_ids_json
             FROM task_review_brief_revisions
            WHERE brief_id IN (${marks})`,
        )
        .all(...batch) as InboxBriefRevisionSummary[];
      for (const row of rows) {
        const key = `${row.brief_id}\0${row.rev}`;
        if (wanted.has(key)) byKey.set(key, row);
      }
    }
    return byKey;
  }

  countBriefAnnotationsByBriefIds(briefIds: readonly string[]): Map<string, { open: number; total: number }> {
    const counts = new Map<string, { open: number; total: number }>();
    for (const batch of chunkUniqueIds(briefIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT brief_id,
                  COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN status = 'open' AND submitted_mode != 'approve' THEN 1 ELSE 0 END), 0) AS open
             FROM task_review_brief_annotations
            WHERE brief_id IN (${marks})
            GROUP BY brief_id`,
        )
        .all(...batch) as Array<{ brief_id: string; total: number; open: number }>;
      for (const row of rows) {
        counts.set(row.brief_id, { open: row.open, total: row.total });
      }
    }
    return counts;
  }

  listLatestSetupProposalStatuses(taskIds: readonly string[]): Map<string, SetupProposalStatus> {
    const statuses = new Map<string, SetupProposalStatus>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, status
             FROM task_setup_proposals
            WHERE task_id IN (${marks})
            ORDER BY task_id ASC, revision DESC`,
        )
        .all(...batch) as Array<{ task_id: string; status: SetupProposalStatus }>;
      for (const row of rows) {
        if (!statuses.has(row.task_id)) statuses.set(row.task_id, row.status);
      }
    }
    return statuses;
  }

  listInboxStatesByTaskIds(taskIds: readonly string[]): Map<string, InboxNotificationStateRow> {
    const byTask = new Map<string, InboxNotificationStateRow>();
    for (const batch of chunkUniqueIds(taskIds)) {
      const marks = batch.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT task_id, reason, run_id, cycle_key, entered_seq, updated_at
             FROM inbox_notification_state
            WHERE task_id IN (${marks})`,
        )
        .all(...batch) as InboxNotificationStateRow[];
      for (const row of rows) byTask.set(row.task_id, row);
    }
    return byTask;
  }
}
