import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { RolePromptDelivery } from "@shared/dto/role.js";
import type { PaseoSessionFailure } from "@shared/dto/workflow.js";
import type { TimeoutSource } from "@shared/stage-timeout.js";
import type { StageKind, StageRunStatus } from "@shared/vocab.js";
import type * as vocab from "@shared/vocab.js";
import type { WorkflowStore } from "./workflow.js";
import { listStageRunListSummaries, type StageRunListSummary } from "./task-list-queries.js";

export type StageRunRow = {
  id: string;
  task_id: string;
  task_stage_id: string;
  attempt: number;
  kind: StageKind;
  status: StageRunStatus;
  connection_id: string | null;
  paseo_agent_id: string | null;
  paseo_agent_title: string | null;
  paseo_workspace_id: string | null;
  paseo_endpoint_generation: number | null;
  workspace_created_by_folio: number;
  workspace_creation_nonce: string | null;
  workspace_creation_cwd: string | null;
  provider: string | null;
  candidate_index: number;
  fallback_history_json: string;
  spawn_nonce: string | null;
  unreconciled_nonce: string | null;
  create_retry_count: number;
  pending_switch_json: string | null;
  rejection_json?: string | null;
  handoff_json?: string | null;
  reuse_dispatch_json?: string | null;
  pending_stage_prompt?: string | null;
  pending_body_hash?: string | null;
  reused_body_hash?: string | null;
  reuse_baseline_json?: string | null;
  agent_token_id?: string | null;
  cwd: string | null;
  wake_at: string | null;
  delivery_summary: string | null;
  delivered_by: string | null;
  last_message: string | null;
  error: string | null;
  workspace_restore_suggested?: number;
  paseo_session_failure?: PaseoSessionFailure | null;
  paseo_runtime_collected?: number;
  paseo_unreachable_at?: string | null;
  paseo_unreachable_reason?: string | null;
  outage_delivery_blocked_at?: string | null;
  runtime_interrupted_json?: string | null;
  interrupted_resume_count?: number;
  interrupted_resume_snapshot_at?: string | null;
  started_at: string;
  active_running_since?: string | null;
  finished_at: string | null;
  updated_at: string;
  auto_reject_parked: number;
  usage_json?: string | null;
  timeout_escalated_at?: string | null;
  timeout_snoozed_until?: string | null;
  timeout_escalation_count?: number;
  timeout_source?: TimeoutSource | null;
  timeout_effective_seconds?: number | null;
  external_session?: number;
  role_id?: string | null;
  role_name?: string | null;
  role_version?: number | null;
  role_prompt_hash?: string | null;
  role_prompt_delivery?: RolePromptDelivery | null;
};

export function taskBodyHash(task: { description: string; acceptance_criteria: string }): string {
  return createHash("sha256").update(task.description).update("\0").update(task.acceptance_criteria).digest("hex");
}

export function isUnreconciledRun(run: Pick<StageRunRow, "status" | "unreconciled_nonce" | "spawn_nonce"> | null): boolean {
  return run?.status === "starting" && run.unreconciled_nonce != null && run.unreconciled_nonce === run.spawn_nonce;
}

export type StageRejection = {
  commentId: string;
  sourceRunId: string | null;
  sourceStageId: string;
  sourceStageName: string;
  actorType: vocab.HumanAgentActorType;
  actorName: string;
  reason: string;
  at: string;
  candidateIndex?: number;
};

export type ModelRespawnHandoff = {
  kind: "model_switch_respawn";
  fromProvider: string;
  toProvider: string;
  fromCandidateIndex: number;
  toCandidateIndex: number;
  reason: string;
  lastMessage: string | null;
  previousAgentId: string | null;
  switchedAt: string;
};

/** Stage runs, their children, and agent prompt confirmations. */
export class StageRunsStore {
  constructor(
    private readonly db: Database.Database,
    private readonly workflow: WorkflowStore,
    private readonly noteTaskChange?: (taskId: string) => void,
  ) {}

  listStageRuns(taskId: string): StageRunRow[] {
    return this.db.prepare("SELECT * FROM stage_runs WHERE task_id = ? ORDER BY started_at ASC, rowid ASC").all(taskId) as StageRunRow[];
  }

  listStageRunListSummaries(runIds: readonly string[]): Map<string, StageRunListSummary> {
    return listStageRunListSummaries(this.db, runIds);
  }

  countByStatus(): Array<{ status: string; count: number }> {
    return this.db.prepare("SELECT status, COUNT(*) AS count FROM stage_runs GROUP BY status").all() as Array<{ status: string; count: number }>;
  }

  latestStageAgent(run: StageRunRow): { candidate: StageRunRow; stageIds: string[] } | null {
    return this.boundStageAgent(run.task_id, run.task_stage_id, run.id);
  }

  latestBoundStageAgent(taskId: string, stageId: string): StageRunRow | null {
    return this.boundStageAgent(taskId, stageId)?.candidate ?? null;
  }

  setPendingStagePrompt(id: string, prompt: string, opts?: { bodyHash?: string | null; reusedBodyHash?: string | null }): void {
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = ?, pending_body_hash = ?, reused_body_hash = ? WHERE id = ?")
      .run(prompt, opts?.bodyHash ?? null, opts?.reusedBodyHash ?? null, id);
  }

  clearPendingStagePrompt(id: string): void {
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = NULL, pending_body_hash = NULL, reused_body_hash = NULL WHERE id = ?")
      .run(id);
  }

  // Appends the frozen snapshot under the session that was actually sent.
  // A later unbind or rebind of that run must not move or erase this record.
  // A missing pending value confirms nothing, including an upgraded run.
  // Keeps reused_body_hash intact so the confirmed reused run compares against it for its lifetime.
  confirmPendingStagePrompt(
    id: string,
    at: string,
    session: { connectionId: string; endpointGeneration: number; agentId: string },
  ): void {
    const run = this.getStageRun(id);
    if (!run || run.pending_stage_prompt == null || !session.agentId || !session.connectionId) return;
    this.db.prepare(`INSERT INTO stage_prompt_confirmations(
      task_id, task_stage_id, stage_run_id, connection_id, endpoint_generation, agent_id, prompt, task_body_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.task_id, run.task_stage_id, run.id, session.connectionId, session.endpointGeneration,
      session.agentId, run.pending_stage_prompt, run.pending_body_hash ?? null, at,
    );
    this.db.prepare("UPDATE stage_runs SET pending_stage_prompt = NULL, pending_body_hash = NULL WHERE id = ?").run(id);
  }

  latestConfirmedStageState(input: {
    taskId: string;
    stageIds: readonly string[];
    connectionId: string;
    endpointGeneration: number;
    agentId: string;
  }): { prompt: string; taskBodyHash: string | null } | null {
    if (!input.stageIds.length || !input.agentId) return null;
    const row = this.db.prepare(`SELECT prompt, task_body_hash FROM stage_prompt_confirmations
      WHERE task_id = ? AND task_stage_id IN (${input.stageIds.map(() => "?").join(", ")})
        AND connection_id = ? AND endpoint_generation = ? AND agent_id = ?
      ORDER BY id DESC LIMIT 1`)
      .get(input.taskId, ...input.stageIds, input.connectionId, input.endpointGeneration, input.agentId) as
      | { prompt: string; task_body_hash: string | null }
      | undefined;
    return row ? { prompt: row.prompt, taskBodyHash: row.task_body_hash ?? null } : null;
  }

  latestConfirmedStagePrompt(input: {
    taskId: string;
    stageIds: readonly string[];
    connectionId: string;
    endpointGeneration: number;
    agentId: string;
  }): string | null {
    return this.latestConfirmedStageState(input)?.prompt ?? null;
  }

  deliveredStagePrompt(run: StageRunRow): string | null {
    if (run.kind !== "agent" || run.external_session === 1) return null;
    if (run.pending_stage_prompt != null) return run.pending_stage_prompt;
    if (!run.paseo_agent_id) return null;
    const row = this.db.prepare(`SELECT prompt FROM stage_prompt_confirmations
      WHERE stage_run_id = ? AND agent_id = ?
      ORDER BY id DESC LIMIT 1`).get(run.id, run.paseo_agent_id) as { prompt: string } | undefined;
    return row?.prompt ?? null;
  }

  private boundStageAgent(taskId: string, stageId: string, beforeRunId?: string): { candidate: StageRunRow; stageIds: string[] } | null {
    // Follow only links recorded by migration's one-to-one mapping. Same names or reused positions are not identities.
    const stageIds: string[] = [];
    let id: string | null = stageId;
    while (id && !stageIds.includes(id)) {
      const stage = this.workflow.getTaskStage(id);
      if (!stage || stage.task_id !== taskId || stage.kind !== "agent") break;
      stageIds.push(id);
      id = stage.previous_agent_stage_id;
    }
    if (!stageIds.length) return null;
    const candidate = this.db.prepare(`SELECT * FROM stage_runs WHERE task_id = ?
      AND task_stage_id IN (${stageIds.map(() => "?").join(", ")}) AND kind = 'agent' AND paseo_agent_id <> ''
      ${beforeRunId === undefined ? "" : "AND rowid < (SELECT rowid FROM stage_runs WHERE id = ?)"}
      ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(taskId, ...stageIds, ...(beforeRunId === undefined ? [] : [beforeRunId])) as StageRunRow | undefined;
    return candidate ? { candidate, stageIds } : null;
  }

  workspaceUsedByOtherTask(taskId: string, connectionId: string, endpointGeneration: number, workspaceId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM stage_runs WHERE connection_id = ? AND paseo_workspace_id = ?
      AND COALESCE(paseo_endpoint_generation, 0) = ? AND task_id <> ? LIMIT 1`).get(connectionId, workspaceId, endpointGeneration, taskId));
  }

  agentBoundToOtherTask(input: {
    taskId: string | null;
    agentId: string;
    endpoints: ReadonlyArray<{ connectionId: string; endpointGeneration: number | null }>;
  }): boolean {
    for (const endpoint of input.endpoints) {
      const row = endpoint.endpointGeneration === null
        ? (input.taskId
            ? this.db.prepare(`SELECT 1 FROM stage_runs
                WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled' AND task_id <> ? LIMIT 1`)
              .get(endpoint.connectionId, input.agentId, input.taskId)
            : this.db.prepare(`SELECT 1 FROM stage_runs
                WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled' LIMIT 1`)
              .get(endpoint.connectionId, input.agentId))
        : (input.taskId
            ? this.db.prepare(`SELECT 1 FROM stage_runs
                WHERE connection_id = ? AND COALESCE(paseo_endpoint_generation, 0) = ?
                  AND paseo_agent_id = ? AND status <> 'canceled' AND task_id <> ? LIMIT 1`)
              .get(endpoint.connectionId, endpoint.endpointGeneration, input.agentId, input.taskId)
            : this.db.prepare(`SELECT 1 FROM stage_runs
                WHERE connection_id = ? AND COALESCE(paseo_endpoint_generation, 0) = ?
                  AND paseo_agent_id = ? AND status <> 'canceled' LIMIT 1`)
              .get(endpoint.connectionId, endpoint.endpointGeneration, input.agentId));
      if (row) return true;
    }
    return false;
  }

  listTaskIdsWithWorkspaceOnConnection(connectionId: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT task_id FROM stage_runs
      WHERE connection_id = ? AND paseo_workspace_id IS NOT NULL AND paseo_workspace_id <> ''`).all(connectionId) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  listActiveTaskIdsWithWorkspace(connectionId?: string): string[] {
    const sql = connectionId
      ? `SELECT DISTINCT sr.task_id FROM stage_runs sr
         INNER JOIN tasks t ON t.id = sr.task_id
         WHERE sr.connection_id = ?
           AND sr.paseo_workspace_id IS NOT NULL AND sr.paseo_workspace_id <> ''
           AND sr.workspace_created_by_folio = 1
           AND COALESCE(sr.external_session, 0) = 0
           AND t.status NOT IN ('done', 'closed')`
      : `SELECT DISTINCT sr.task_id FROM stage_runs sr
         INNER JOIN tasks t ON t.id = sr.task_id
         WHERE sr.paseo_workspace_id IS NOT NULL AND sr.paseo_workspace_id <> ''
           AND sr.workspace_created_by_folio = 1
           AND COALESCE(sr.external_session, 0) = 0
           AND t.status NOT IN ('done', 'closed')`;
    const rows = (connectionId ? this.db.prepare(sql).all(connectionId) : this.db.prepare(sql).all()) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  listTaskIdsForWorkspace(connectionId: string, workspaceId: string): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT task_id FROM stage_runs
      WHERE connection_id = ? AND paseo_workspace_id = ?`).all(connectionId, workspaceId) as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  getStageRun(id: string): StageRunRow | null {
    return (this.db.prepare("SELECT * FROM stage_runs WHERE id = ?").get(id) as StageRunRow | undefined) ?? null;
  }

  markExternalSession(id: string): void {
    const run = this.getStageRun(id);
    this.db.prepare("UPDATE stage_runs SET external_session = 1 WHERE id = ?").run(id);
    if (run) this.noteTaskChange?.(run.task_id);
  }

  openStageBindings(connectionId: string, endpointGeneration: number): Array<{
    agentId: string;
    taskId: string;
    taskTitle: string;
    stageId: string;
    stageName: string;
    runId: string;
  }> {
    const rows = this.db.prepare(`SELECT r.id AS run_id, r.paseo_agent_id, r.reuse_dispatch_json, r.task_id,
        t.title AS task_title, r.task_stage_id, s.name AS stage_name
      FROM stage_runs r
      JOIN tasks t ON t.id = r.task_id
      JOIN task_stages s ON s.id = r.task_stage_id
      WHERE r.connection_id = ? AND COALESCE(r.paseo_endpoint_generation, 0) = ?
        AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')`).all(connectionId, endpointGeneration) as Array<{
      run_id: string;
      paseo_agent_id: string | null;
      reuse_dispatch_json: string | null;
      task_id: string;
      task_title: string;
      task_stage_id: string;
      stage_name: string;
    }>;
    const bindings = [];
    for (const row of rows) {
      let agentId = row.paseo_agent_id;
      if (!agentId && row.reuse_dispatch_json) {
        try {
          const parsed = JSON.parse(row.reuse_dispatch_json) as { agentId?: unknown };
          agentId = typeof parsed.agentId === "string" ? parsed.agentId : null;
        } catch {
          agentId = null;
        }
      }
      if (!agentId) continue;
      bindings.push({
        agentId,
        taskId: row.task_id,
        taskTitle: row.task_title,
        stageId: row.task_stage_id,
        stageName: row.stage_name,
        runId: row.run_id,
      });
    }
    return bindings;
  }

  insertStageRun(row: Omit<StageRunRow, "workspace_created_by_folio" | "workspace_creation_nonce" | "workspace_creation_cwd" | "create_retry_count">): void {
    this.db
      .prepare(
        `INSERT INTO stage_runs(
          id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_agent_id, paseo_agent_title,
          paseo_workspace_id, paseo_endpoint_generation, provider, candidate_index, fallback_history_json, spawn_nonce, unreconciled_nonce, pending_switch_json, rejection_json, cwd, wake_at,
          delivery_summary, delivered_by, last_message, error, started_at, active_running_since, finished_at, updated_at, auto_reject_parked,
          role_id, role_name, role_version, role_prompt_hash, role_prompt_delivery
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.task_stage_id,
        row.attempt,
        row.kind,
        row.status,
        row.connection_id,
        row.paseo_agent_id,
        row.paseo_agent_title,
        row.paseo_workspace_id,
        row.paseo_endpoint_generation,
        row.provider,
        row.candidate_index,
        row.fallback_history_json,
        row.spawn_nonce,
        row.unreconciled_nonce,
        row.pending_switch_json,
        row.rejection_json ?? null,
        row.cwd,
        row.wake_at,
        row.delivery_summary,
        row.delivered_by,
        row.last_message,
        row.error,
        row.started_at,
        row.active_running_since ?? null,
        row.finished_at,
        row.updated_at,
        row.auto_reject_parked,
        row.role_id ?? null,
        row.role_name ?? null,
        row.role_version ?? null,
        row.role_prompt_hash ?? null,
        row.role_prompt_delivery ?? null,
      );
    this.noteTaskChange?.(row.task_id);
  }

  updateStageRun(
    id: string,
    patch: Partial<
      Pick<
        StageRunRow,
        | "status"
        | "paseo_agent_id"
        | "paseo_agent_title"
        | "paseo_workspace_id"
        | "paseo_endpoint_generation"
        | "workspace_created_by_folio"
        | "workspace_creation_nonce"
        | "workspace_creation_cwd"
        | "provider"
        | "candidate_index"
        | "fallback_history_json"
        | "spawn_nonce"
        | "unreconciled_nonce"
        | "create_retry_count"
        | "pending_switch_json"
        | "handoff_json"
        | "reuse_dispatch_json"
        | "reuse_baseline_json"
        | "agent_token_id"
        | "connection_id"
        | "cwd"
        | "delivery_summary"
        | "delivered_by"
        | "last_message"
        | "error"
        | "workspace_restore_suggested"
        | "paseo_session_failure"
        | "paseo_runtime_collected"
        | "paseo_unreachable_at"
        | "paseo_unreachable_reason"
        | "outage_delivery_blocked_at"
        | "runtime_interrupted_json"
        | "interrupted_resume_count"
        | "interrupted_resume_snapshot_at"
        | "started_at"
        | "active_running_since"
        | "finished_at"
        | "auto_reject_parked"
        | "usage_json"
        | "timeout_escalated_at"
        | "timeout_snoozed_until"
        | "timeout_escalation_count"
        | "timeout_source"
        | "timeout_effective_seconds"
        | "role_id"
        | "role_name"
        | "role_version"
        | "role_prompt_hash"
        | "role_prompt_delivery"
      >
    > & { updated_at: string },
  ): void {
    const current = this.getStageRun(id);
    if (!current) return;
    const next = { ...current, ...patch };
    if (next.status !== "starting" || next.unreconciled_nonce !== next.spawn_nonce) next.unreconciled_nonce = null;
    if (next.status !== "starting") next.reuse_dispatch_json = null;
    if (next.status !== "running" || next.auto_reject_parked === 1) {
      next.timeout_escalated_at = null;
    }
    // A replacement or resumed Agent can continue under the same run ID, while parking clears stale deferrals.
    if (
      next.auto_reject_parked === 1
      || next.status === "awaiting_delivery"
      || next.status === "waiting_human"
      || next.status === "delivered"
      || next.status === "rejected"
      || next.status === "error"
      || next.status === "canceled"
    ) {
      next.timeout_snoozed_until = null;
    }
    if (next.status !== "starting" && next.status !== "running") {
      next.paseo_unreachable_at = null;
      next.paseo_unreachable_reason = null;
    }
    if (next.status === "delivered" || next.status === "rejected" || next.status === "error" || next.status === "canceled") {
      next.outage_delivery_blocked_at = null;
    }
    if (current.paseo_agent_id !== next.paseo_agent_id) {
      next.interrupted_resume_count = 0;
      next.interrupted_resume_snapshot_at = null;
      next.runtime_interrupted_json = null;
    }
    if (next.status === "running" || next.status === "delivered" || next.status === "rejected" || next.status === "error" || next.status === "canceled") {
      next.runtime_interrupted_json = null;
    }
    this.db
      .prepare(
        `UPDATE stage_runs SET status = ?, paseo_agent_id = ?, paseo_agent_title = ?, provider = ?, candidate_index = ?,
         fallback_history_json = ?, spawn_nonce = ?, unreconciled_nonce = ?, create_retry_count = ?, pending_switch_json = ?, handoff_json = ?, reuse_dispatch_json = ?, reuse_baseline_json = ?, agent_token_id = ?, connection_id = ?, cwd = ?,
         paseo_workspace_id = ?, paseo_endpoint_generation = ?, delivery_summary = ?, delivered_by = ?, last_message = ?, error = ?, started_at = ?, active_running_since = ?, finished_at = ?, updated_at = ?,
         auto_reject_parked = ?, paseo_unreachable_at = ?, paseo_unreachable_reason = ?, outage_delivery_blocked_at = ?, runtime_interrupted_json = ?, interrupted_resume_count = ?, interrupted_resume_snapshot_at = ?, workspace_created_by_folio = ?, workspace_creation_nonce = ?, workspace_creation_cwd = ?, workspace_restore_suggested = ?, paseo_session_failure = ?, paseo_runtime_collected = ?,
         usage_json = ?, timeout_escalated_at = ?, timeout_snoozed_until = ?, timeout_escalation_count = ?, timeout_source = ?, timeout_effective_seconds = ?,
         role_id = ?, role_name = ?, role_version = ?, role_prompt_hash = ?, role_prompt_delivery = ? WHERE id = ?`,
      )
      .run(
        next.status,
        next.paseo_agent_id,
        next.paseo_agent_title,
        next.provider,
        next.candidate_index,
        next.fallback_history_json,
        next.spawn_nonce,
        next.unreconciled_nonce,
        next.create_retry_count ?? 0,
        next.pending_switch_json,
        next.handoff_json ?? null,
        next.reuse_dispatch_json ?? null,
        next.reuse_baseline_json ?? null,
        next.agent_token_id ?? null,
        next.connection_id,
        next.cwd,
        next.paseo_workspace_id,
        next.paseo_endpoint_generation,
        next.delivery_summary,
        next.delivered_by,
        next.last_message,
        next.error,
        next.started_at,
        next.active_running_since ?? null,
        next.finished_at,
        next.updated_at,
        next.auto_reject_parked,
        next.paseo_unreachable_at ?? null,
        next.paseo_unreachable_reason ?? null,
        next.outage_delivery_blocked_at ?? null,
        next.runtime_interrupted_json ?? null,
        next.interrupted_resume_count ?? 0,
        next.interrupted_resume_snapshot_at ?? null,
        next.workspace_created_by_folio,
        next.workspace_creation_nonce,
        next.workspace_creation_cwd,
        next.workspace_restore_suggested ?? 0,
        next.paseo_session_failure ?? null,
        current.paseo_agent_id === next.paseo_agent_id ? next.paseo_runtime_collected ?? 0 : 0,
        next.usage_json ?? null,
        next.timeout_escalated_at ?? null,
        next.timeout_snoozed_until ?? null,
        next.timeout_escalation_count ?? 0,
        next.timeout_source ?? null,
        next.timeout_effective_seconds ?? null,
        next.role_id ?? null,
        next.role_name ?? null,
        next.role_version ?? null,
        next.role_prompt_hash ?? null,
        next.role_prompt_delivery ?? null,
        id,
      );
    this.noteTaskChange?.(current.task_id);
  }

  listStageRunsByStatus(statuses: StageRunRow["status"][]): StageRunRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return this.db.prepare(`SELECT * FROM stage_runs WHERE status IN (${marks})`).all(...statuses) as StageRunRow[];
  }

  listDeliveredRunsPendingBackfill(connectionId: string, spawnNonces?: readonly string[]): StageRunRow[] {
    const baseSql = `SELECT * FROM stage_runs
      WHERE connection_id = ?
        AND status = 'delivered'
        AND spawn_nonce IS NOT NULL AND spawn_nonce <> ''
        AND (paseo_agent_id IS NULL OR paseo_agent_id = '' OR paseo_workspace_id IS NULL OR paseo_workspace_id = '')`;
    if (spawnNonces === undefined) {
      return this.db.prepare(baseSql).all(connectionId) as StageRunRow[];
    }
    const unique = [...new Set(spawnNonces.filter((nonce) => nonce.length > 0))];
    if (unique.length === 0) return [];
    const chunkSize = 500;
    const rows: StageRunRow[] = [];
    for (let i = 0; i < unique.length; i += chunkSize) {
      const batch = unique.slice(i, i + chunkSize);
      const marks = batch.map(() => "?").join(", ");
      rows.push(...(this.db.prepare(`${baseSql} AND spawn_nonce IN (${marks})`).all(connectionId, ...batch) as StageRunRow[]));
    }
    return rows;
  }

  listUnboundStartingRunsForConnection(connectionId: string): StageRunRow[] {
    // Repeat the IN predicate so SQLite proves implication for idx_stage_runs_open_connection.
    return this.db.prepare(
      `SELECT r.* FROM stage_runs r
       JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id
       WHERE r.connection_id = ?
         AND r.status = 'starting'
         AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
         AND (r.paseo_agent_id IS NULL OR r.paseo_agent_id = '')
         AND (r.reuse_dispatch_json IS NULL OR r.reuse_dispatch_json = '')`,
    ).all(connectionId) as StageRunRow[];
  }

  listOpenCurrentRunsForConnection(connectionId: string): StageRunRow[] {
    return this.db.prepare(
      `SELECT r.* FROM stage_runs r
       JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id
       WHERE r.connection_id = ?
         AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
       ORDER BY r.started_at DESC, r.id DESC`,
    ).all(connectionId) as StageRunRow[];
  }

  listDueTimerStageRuns(nowIso: string): StageRunRow[] {
    return this.db
      .prepare(
        `SELECT * FROM stage_runs
         WHERE status = 'waiting_timer' AND wake_at IS NOT NULL AND wake_at <= ?
         ORDER BY wake_at ASC, id ASC`,
      )
      .all(nowIso) as StageRunRow[];
  }

  listStageTimeoutCandidates(nowIso: string, defaultTimeoutSeconds: number | null = null): StageRunRow[] {
    if (defaultTimeoutSeconds !== null) {
      return this.db.prepare(`SELECT r.* FROM stage_runs r
        JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id AND t.current_stage_id = r.task_stage_id
        JOIN task_stages s ON s.id = r.task_stage_id AND s.kind = 'agent' AND s.archived_at IS NULL
        WHERE r.kind = 'agent' AND r.status = 'running' AND t.workflow_state = 'running'
          AND r.paseo_unreachable_at IS NULL
          AND r.auto_reject_parked = 0 AND r.timeout_escalated_at IS NULL
          AND (r.timeout_snoozed_until IS NULL OR r.timeout_snoozed_until <= ?)
          AND unixepoch(COALESCE(r.active_running_since, r.started_at)) + COALESCE(s.timeout_seconds, ?) <= unixepoch(?)`)
        .all(nowIso, defaultTimeoutSeconds, nowIso) as StageRunRow[];
    }
    return this.db.prepare(`SELECT r.* FROM stage_runs r
      JOIN tasks t ON t.id = r.task_id AND t.current_run_id = r.id AND t.current_stage_id = r.task_stage_id
      JOIN task_stages s ON s.id = r.task_stage_id AND s.kind = 'agent' AND s.archived_at IS NULL
      WHERE r.kind = 'agent' AND r.status = 'running' AND t.workflow_state = 'running'
        AND s.timeout_seconds IS NOT NULL AND r.paseo_unreachable_at IS NULL
        AND r.auto_reject_parked = 0 AND r.timeout_escalated_at IS NULL
        AND (r.timeout_snoozed_until IS NULL OR r.timeout_snoozed_until <= ?)
        AND unixepoch(COALESCE(r.active_running_since, r.started_at)) + s.timeout_seconds <= unixepoch(?)`)
      .all(nowIso, nowIso) as StageRunRow[];
  }

  runningRunForAgent(agentId: string): StageRunRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM stage_runs WHERE paseo_agent_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
        .get(agentId) as StageRunRow | undefined) ?? null
    );
  }

  currentRunForAgent(connectionId: string, agentId: string): StageRunRow | null {
    return (
      (this.db
        .prepare(
          `SELECT r.* FROM stage_runs r
           JOIN tasks t ON t.id = r.task_id
           WHERE r.connection_id = ? AND r.paseo_agent_id = ? AND t.current_run_id = r.id
             AND r.status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery')
           ORDER BY r.started_at DESC, r.id DESC LIMIT 1`,
        )
        .get(connectionId, agentId) as StageRunRow | undefined) ?? null
    );
  }

  countRunChildren(stageRunId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM stage_run_children WHERE stage_run_id = ?").get(stageRunId) as { n: number };
    return row.n;
  }

  insertRunChild(stageRunId: string, childTaskId: string, at: string): void {
    this.db.prepare("INSERT INTO stage_run_children(stage_run_id, child_task_id, created_at) VALUES (?, ?, ?)").run(stageRunId, childTaskId, at);
  }

  taskHistoryCounts(taskId: string): { commentsTotal: number; runsTotal: number } {
    return this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM comments WHERE task_id = ?) AS commentsTotal,
      (SELECT COUNT(*) FROM stage_runs WHERE task_id = ?) AS runsTotal`).get(taskId, taskId) as { commentsTotal: number; runsTotal: number };
  }

  countRunningTasks(projectId: string, exceptTaskId?: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks t
         LEFT JOIN stage_runs r ON r.id = t.current_run_id
         WHERE t.project_id = ?
           AND (
             t.workflow_state = 'running'
             OR (
               t.workflow_state = 'blocked'
               AND r.id IS NOT NULL
               AND r.status IN ('starting', 'running')
             )
           )
           AND NOT (
             r.id IS NOT NULL
             AND r.status = 'starting'
             AND r.paseo_agent_id IS NULL
             AND r.unreconciled_nonce IS NOT NULL
             AND r.spawn_nonce IS NOT NULL
             AND r.unreconciled_nonce = r.spawn_nonce
           )${exceptTaskId ? " AND t.id <> ?" : ""}`,
      )
      .get(...(exceptTaskId ? [projectId, exceptTaskId] : [projectId])) as { n: number };
    return row.n;
  }

  /**
   * Tasks currently occupying a stage concurrency bucket.
   * Matches countRunningTasks for active runs, and also keeps explicit concurrencyKey
   * buckets locked while a run is parked in awaiting_delivery (excluding auto_reject_parked).
   */
  listStageSlotOccupants(projectId: string, exceptTaskId?: string): Array<{
    task_id: string;
    stage_id: string;
    source_stage_id: string | null;
    kind: StageKind;
    max_concurrency: number | null;
    concurrency_key: string | null;
  }> {
    return this.db.prepare(
      `SELECT t.id AS task_id, s.id AS stage_id, s.source_stage_id, s.kind, s.max_concurrency, s.concurrency_key
       FROM tasks t
       JOIN task_stages s ON s.id = t.current_stage_id
       LEFT JOIN stage_runs r ON r.id = t.current_run_id
       WHERE t.project_id = ?
         AND (
           t.workflow_state = 'running'
           OR (
             t.workflow_state = 'blocked'
             AND r.id IS NOT NULL
             AND r.status IN ('starting', 'running')
           )
           OR (
             t.workflow_state = 'awaiting_delivery'
             AND s.kind = 'agent'
             AND s.concurrency_key IS NOT NULL
             AND trim(s.concurrency_key) <> ''
             AND r.id IS NOT NULL
             AND r.status = 'awaiting_delivery'
             AND COALESCE(r.auto_reject_parked, 0) = 0
           )
         )
         AND NOT (
           r.id IS NOT NULL
           AND r.status = 'starting'
           AND r.paseo_agent_id IS NULL
           AND r.unreconciled_nonce IS NOT NULL
           AND r.spawn_nonce IS NOT NULL
           AND r.unreconciled_nonce = r.spawn_nonce
         )${exceptTaskId ? " AND t.id <> ?" : ""}`,
    ).all(...(exceptTaskId ? [projectId, exceptTaskId] : [projectId])) as Array<{
      task_id: string;
      stage_id: string;
      source_stage_id: string | null;
      kind: StageKind;
      max_concurrency: number | null;
      concurrency_key: string | null;
    }>;
  }
}
