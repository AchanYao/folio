import type Database from "better-sqlite3";
import type { StageKind, StageRunStatus, TaskStatus, WorkflowState } from "@shared/vocab.js";

export type ResourceActiveEntryRow = {
  task_id: string;
  project_id: string;
  task_status: TaskStatus;
  workflow_state: WorkflowState;
  resource_template_id: string | null;
  slot_wait_seq: number | null;
  slot_continuation: number;
  created_at: string;
  current_stage_id: string | null;
  current_run_id: string | null;
  project_default_connection_id: string | null;
  stage_id: string | null;
  stage_kind: StageKind | null;
  stage_connection_id: string | null;
  stage_host_weight: number | null;
  stage_resource_claims_json: string | null;
  stage_allow_agent_dispatch: number | null;
  run_id: string | null;
  run_status: StageRunStatus | null;
  run_connection_id: string | null;
  run_endpoint_generation: number | null;
  run_paseo_agent_id: string | null;
  run_spawn_nonce: string | null;
  run_unreconciled_nonce: string | null;
  run_create_retry_count: number | null;
  run_auto_reject_parked: number | null;
  run_external_session: number | null;
  run_paseo_unreachable_at: string | null;
  run_resource_resume_json: string | null;
};

export type StageClaimRefRow = {
  owner_kind: "template" | "task";
  owner_id: string;
  stage_id: string;
  project_id: string | null;
  resource_claims_json: string;
};

/** Cross-instance SQLite queries backing unified resource pool accounting and admission. */
export class ResourceQueriesStore {
  constructor(private readonly db: Database.Database) {}

  backfillWaitingSlotWaitSeq(): void {
    if (!this.db.inTransaction) throw new Error("backfillWaitingSlotWaitSeq requires an active transaction");
    this.db.prepare(
      `UPDATE tasks SET slot_wait_seq = 1 WHERE workflow_state = 'waiting_slot' AND slot_wait_seq IS NULL`,
    ).run();
  }

  /**
   * All non-terminal tasks whose current stage/run may hold resources or wait for admission.
   * Covers active, blocked, awaiting_delivery, waiting_slot, and queued/sending/unknown resumes
   * across every project (including archived projects).
   */
  listOpenResourceEntries(): ResourceActiveEntryRow[] {
    return this.db.prepare(
      `SELECT
        t.id AS task_id,
        t.project_id,
        t.status AS task_status,
        t.workflow_state,
        t.resource_template_id,
        t.slot_wait_seq,
        t.slot_continuation,
        t.created_at,
        t.current_stage_id,
        t.current_run_id,
        p.default_connection_id AS project_default_connection_id,
        s.id AS stage_id,
        s.kind AS stage_kind,
        s.connection_id AS stage_connection_id,
        s.host_weight AS stage_host_weight,
        s.resource_claims_json AS stage_resource_claims_json,
        s.allow_agent_dispatch AS stage_allow_agent_dispatch,
        r.id AS run_id,
        r.status AS run_status,
        r.connection_id AS run_connection_id,
        r.paseo_endpoint_generation AS run_endpoint_generation,
        r.paseo_agent_id AS run_paseo_agent_id,
        r.spawn_nonce AS run_spawn_nonce,
        r.unreconciled_nonce AS run_unreconciled_nonce,
        r.create_retry_count AS run_create_retry_count,
        r.auto_reject_parked AS run_auto_reject_parked,
        r.external_session AS run_external_session,
        r.paseo_unreachable_at AS run_paseo_unreachable_at,
        r.resource_resume_json AS run_resource_resume_json
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN task_stages s ON s.id = t.current_stage_id
      LEFT JOIN stage_runs r ON r.id = t.current_run_id
      WHERE t.status NOT IN ('done', 'closed')
        AND (
          t.workflow_state IN ('running', 'blocked', 'awaiting_delivery', 'waiting_slot')
          OR (r.id IS NOT NULL AND r.resource_resume_json IS NOT NULL)
        )`,
    ).all() as ResourceActiveEntryRow[];
  }

  /** Next monotonic wait batch sequence across all currently waiting start and resume tasks. */
  nextSlotWaitSeq(): number {
    const row = this.db.prepare(
      `SELECT COALESCE(MAX(t.slot_wait_seq), 0) AS max_seq
       FROM tasks t
       LEFT JOIN stage_runs r ON r.id = t.current_run_id
       WHERE t.status NOT IN ('done', 'closed')
         AND (
           t.workflow_state = 'waiting_slot'
           OR (r.id IS NOT NULL AND r.resource_resume_json IS NOT NULL)
         )`,
    ).get() as { max_seq: number };
    return (row?.max_seq ?? 0) + 1;
  }

  /** All template stages and non-archived open-task stages carrying non-empty resource claims. */
  listActiveClaimReferences(): StageClaimRefRow[] {
    const templateRefs = this.db.prepare(
      `SELECT
        'template' AS owner_kind,
        ws.template_id AS owner_id,
        ws.id AS stage_id,
        NULL AS project_id,
        ws.resource_claims_json
      FROM workflow_stages ws
      JOIN workflow_templates wt ON wt.id = ws.template_id
      WHERE ws.archived_at IS NULL
        AND ws.resource_claims_json <> '[]'`,
    ).all() as StageClaimRefRow[];

    const taskRefs = this.db.prepare(
      `SELECT
        'task' AS owner_kind,
        ts.task_id AS owner_id,
        ts.id AS stage_id,
        t.project_id AS project_id,
        ts.resource_claims_json
      FROM task_stages ts
      JOIN tasks t ON t.id = ts.task_id
      WHERE ts.archived_at IS NULL
        AND t.status NOT IN ('done', 'closed')
        AND ts.resource_claims_json <> '[]'`,
    ).all() as StageClaimRefRow[];

    return [...templateRefs, ...taskRefs];
  }

  /** Count open tasks whose project or workflow source matches an auto-scoped pool. */
  countOpenTasksMatchingAutoPool(scope: "project" | "workflow", targetId: string): number {
    const row = scope === "project"
      ? this.db.prepare(
          `SELECT COUNT(*) AS n FROM tasks
           WHERE project_id = ? AND status NOT IN ('done', 'closed')`,
        ).get(targetId) as { n: number }
      : this.db.prepare(
          `SELECT COUNT(*) AS n FROM tasks
           WHERE resource_template_id = ? AND status NOT IN ('done', 'closed')`,
        ).get(targetId) as { n: number };
    return row?.n ?? 0;
  }

  /** Find any open current run bound to the given connection/endpoint/agent that has an active resume intent. */
  hasResumeIntentForAgent(connectionId: string, endpointGeneration: number, agentId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS hit
       FROM stage_runs r
       JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id
       WHERE t.status NOT IN ('done', 'closed')
         AND r.connection_id = ?
         AND COALESCE(r.paseo_endpoint_generation, 0) = ?
         AND r.paseo_agent_id = ?
         AND r.resource_resume_json IS NOT NULL
         AND r.status IN ('starting', 'running', 'awaiting_delivery')
       LIMIT 1`,
    ).get(connectionId, endpointGeneration, agentId) as { hit: number } | undefined;
    return Boolean(row?.hit);
  }

  /** Checks whether legacy concurrency columns still contain non-default restrictions. */
  hasLegacyConcurrencyData(): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS hit WHERE EXISTS (
        SELECT 1 FROM projects WHERE COALESCE(max_concurrency, 0) > 0
      ) OR EXISTS (
        SELECT 1 FROM workflow_stages
        WHERE archived_at IS NULL
          AND (max_concurrency IS NOT NULL
            OR (concurrency_key IS NOT NULL AND trim(concurrency_key) <> ''))
      ) OR EXISTS (
        SELECT 1 FROM task_stages
        WHERE archived_at IS NULL
          AND (max_concurrency IS NOT NULL
            OR (concurrency_key IS NOT NULL AND trim(concurrency_key) <> ''))
      )
    `).get() as { hit: number } | undefined;
    return Boolean(row?.hit);
  }

  /** Lists open current runs with non-null resource_resume_json (for startup recovery). */
  listOpenRunsWithResumeIntent(): Array<{ task_id: string; run_id: string; resource_resume_json: string }> {
    return this.db.prepare(
      `SELECT r.task_id, r.id AS run_id, r.resource_resume_json
       FROM stage_runs r
       JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id
       WHERE t.status NOT IN ('done', 'closed')
         AND r.resource_resume_json IS NOT NULL
         AND r.status IN ('starting', 'running', 'awaiting_delivery')`,
    ).all() as Array<{ task_id: string; run_id: string; resource_resume_json: string }>;
  }
}
