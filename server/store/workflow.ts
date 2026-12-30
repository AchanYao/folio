import type Database from "better-sqlite3";
import type { StageKind, TaskStageStatus, TimeoutEscalationMode } from "@shared/vocab.js";
import type * as vocab from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import {
  getLatestTaskEventPayload,
  listRecentTimeoutEscalations,
  listTaskEventRoundCandidates,
  listTaskEventRows,
  matchStageWaitEvent,
  maxTaskEventSeq,
  presentTaskEvent,
  redactEventPayload,
  refreshStageWaitStates,
  TASK_EVENT_PROTOCOL,
  type TaskEventDto,
  type TaskEventFilter,
  type TaskEventRow,
} from "./task-events.js";
import { STAGE_CONFIG_COLUMNS, type TemplatesStore, type WorkflowStageInput, type WorkflowStageRow, type WorkflowTemplateRow } from "./templates.js";
import { assertStageRoleIdsExistInTx } from "./roles.js";
import { assertPromptLength, SHARED_PROMPT_SNAPSHOT_COLUMNS, type PromptTemplatesStore, type SharedPromptSnapshot } from "./prompt-templates.js";
import type { TaskInsert, TasksStore } from "./tasks.js";
import {
  listActiveTaskStageSummaries,
  listTaskStageUnlockSummaries,
  type TaskStageListSummary,
  type TaskStageUnlockSummary,
} from "./task-list-queries.js";

export type StageWaitRow = {
  id: string;
  task_id: string;
  task_stage_id: string;
  stage_run_id: string;
  reason: string;
  status: vocab.StageWaitStatus;
  created_after_seq: number;
  resumed_run_id: string | null;
  created_at: string;
  updated_at: string;
  satisfied_at: string | null;
  canceled_at: string | null;
};

export type StageWaitConditionRow = {
  id: string;
  wait_id: string;
  target_task_id: string;
  target_title: string;
  target_stage_id: string | null;
  event_type: string;
  satisfied_at: string | null;
  event_seq: number | null;
  event_at: string | null;
  summary_json: string | null;
};

export type TaskStageRow = SharedPromptSnapshot & {
  id: string;
  task_id: string;
  source_stage_id: string | null;
  position: number;
  name: string;
  kind: StageKind;
  prompt_template: string;
  connection_id: string | null;
  cwd: string | null;
  provider: string | null;
  mode_id: string | null;
  thinking_option_id: string | null;
  model_candidates_json: string;
  isolate_workspace: number;
  delay_seconds: number | null;
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  auto_advance: number;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  host_weight: number | null;
  resource_claims_json: string;
  role_id: string | null;
  status: TaskStageStatus;
  archived_at: string | null;
  carried_workspace_run_id: string | null;
  previous_agent_stage_id: string | null;
  created_at: string;
  updated_at: string;
};

export const TASK_STAGE_CONFIG_COLUMNS = [...STAGE_CONFIG_COLUMNS, ...SHARED_PROMPT_SNAPSHOT_COLUMNS] as const;
const TASK_STAGE_INSERT_COLUMNS = ["position", ...TASK_STAGE_CONFIG_COLUMNS];

export type WorkflowStoreHooks = {
  /** Workflow rows and the task row they rebind must commit together. */
  transaction<T>(fn: () => T): T;
  /** Current redaction corpus for task-event payloads. */
  knownSecrets(): readonly string[];
  /** Queue an appended event (and satisfied waits) for the caller's commit layer. */
  noteCommit(event: TaskEventRow | null, readyTaskIds: string[]): void;
};

/** Per-task workflow stages and the wait rows that resume them. */
export class WorkflowStore {
  constructor(
    private readonly db: Database.Database,
    private readonly templates: TemplatesStore,
    private readonly tasks: TasksStore,
    private readonly prompts: PromptTemplatesStore,
    private readonly hooks: WorkflowStoreHooks,
  ) {}

  listTaskStages(taskId: string): TaskStageRow[] {
    return this.db.prepare("SELECT * FROM task_stages WHERE task_id = ? AND archived_at IS NULL ORDER BY position ASC").all(taskId) as TaskStageRow[];
  }

  listActiveTaskStageSummaries(taskIds: readonly string[]): TaskStageListSummary[] {
    return listActiveTaskStageSummaries(this.db, taskIds);
  }

  listTaskStageUnlockSummaries(stageIds: readonly string[]): TaskStageUnlockSummary[] {
    return listTaskStageUnlockSummaries(this.db, stageIds);
  }

  listArchivedTaskStages(taskId: string): TaskStageRow[] {
    return this.db.prepare(`SELECT * FROM task_stages WHERE task_id = ? AND archived_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM stage_runs WHERE task_stage_id = task_stages.id)
      ORDER BY archived_at DESC, position ASC, id ASC`).all(taskId) as TaskStageRow[];
  }

  getTaskStage(id: string): TaskStageRow | null {
    return (this.db.prepare("SELECT * FROM task_stages WHERE id = ?").get(id) as TaskStageRow | undefined) ?? null;
  }

  getActiveTaskStage(id: string): TaskStageRow | null {
    const stage = this.getTaskStage(id);
    return stage?.archived_at === null ? stage : null;
  }

  updateActiveStagePrompt(taskId: string, stageId: string, prompt: string, timestamp: string): void {
    this.hooks.transaction(() => {
      const stage = this.getActiveTaskStage(stageId);
      if (!stage || stage.task_id !== taskId) return;
      assertPromptLength(stage.shared_prompt_content, prompt);
      this.db.prepare("UPDATE task_stages SET prompt_template = ?, updated_at = ? WHERE id = ?").run(prompt, timestamp, stageId);
    });
  }

  insertTaskWithTemplate(row: TaskInsert, templateId: string | null): void {
    this.hooks.transaction(() => {
      this.tasks.insertTask(row);
      if (templateId) this.bindTaskTemplate(row.id, templateId, row.updated_at);
    });
  }

  // The caller owns an IMMEDIATE transaction and has checked for an existing snapshot.
  bindTaskTemplate(taskId: string, templateId: string, timestamp: string, options?: { noDispatch?: boolean }): void {
    const { template, stages } = this.requireTaskTemplate(templateId);
    this.tasks.updateTask(taskId, {
      template_id: template.id,
      resource_template_id: template.id,
      max_rejects: template.max_rejects,
      reject_limit_prompt: template.reject_limit_prompt,
      archive_agent_on_stage_deliver: template.archive_agent_on_stage_deliver,
      archive_workspace_on_workflow_complete: template.archive_workspace_on_workflow_complete,
      reuse_stage_agent: template.reuse_stage_agent,
      updated_at: timestamp,
    });
    this.insertTaskStageSnapshot(taskId, options?.noDispatch ? stages.map((stage) => ({ ...stage, allow_agent_dispatch: 0 })) : stages, timestamp, timestamp);
  }

  // Caller holds the IMMEDIATE transaction. Custom stages stay detached from any template.
  insertCustomTaskStages(taskId: string, stages: WorkflowStageInput[], timestamp: string): void {
    if (!this.db.inTransaction) throw new Error("insertCustomTaskStages requires an open transaction");
    assertStageRoleIdsExistInTx(this.db, stages.map((stage) => stage.role_id));
    const columns = TASK_STAGE_INSERT_COLUMNS;
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, NULL, ${columns.map((column) => `@${column}`).join(", ")}, 'pending', NULL, NULL, @timestamp, @timestamp)`,
    );
    for (const stage of stages) {
      insert.run({
        ...stage,
        timeout_seconds: stage.timeout_seconds ?? null,
        timeout_escalation: stage.timeout_escalation ?? null,
        host_weight: stage.host_weight ?? null,
        resource_claims_json: stage.resource_claims_json ?? "[]",
        allow_agent_submit_setup_proposal: stage.allow_agent_submit_setup_proposal ?? 0,
        allow_agent_dispatch: stage.allow_agent_dispatch ?? 0,
        role_id: stage.role_id ?? null,
        ...this.prompts.snapshot(stage),
        id: newId("tstg"),
        taskId,
        timestamp,
      });
    }
  }

  /** Appends stages after the current last position inside the caller's transaction. */
  appendTaskStages(
    taskId: string,
    offset: number,
    inputs: Array<{
      source_stage_id: string | null;
      stage: WorkflowStageInput | WorkflowStageRow;
    }>,
    timestamp: string,
  ): void {
    if (!this.db.inTransaction) throw new Error("appendTaskStages requires an open transaction");
    assertStageRoleIdsExistInTx(this.db, inputs.map((input) => input.stage.role_id));
    const columns = TASK_STAGE_INSERT_COLUMNS;
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, @sourceId, ${columns.map((column) => `@${column}`).join(", ")}, 'pending', NULL, NULL, @timestamp, @timestamp)`,
    );
    inputs.forEach((input, index) => {
      const stage = input.stage as WorkflowStageInput;
      const shifted = stage.default_reject_position == null ? null : stage.default_reject_position + offset;
      insert.run({
        ...stage,
        position: offset + index,
        default_reject_position: shifted,
        timeout_seconds: stage.timeout_seconds ?? null,
        timeout_escalation: stage.timeout_escalation ?? null,
        allow_agent_spawn_tasks: stage.allow_agent_spawn_tasks ?? 0,
        allow_agent_submit_setup_proposal: stage.allow_agent_submit_setup_proposal ?? 0,
        allow_agent_dispatch: 0,
        host_weight: stage.host_weight ?? null,
        resource_claims_json: stage.resource_claims_json ?? "[]",
        role_id: stage.role_id ?? null,
        ...this.prompts.snapshot(stage),
        id: newId("tstg"),
        taskId,
        sourceId: input.source_stage_id,
        timestamp,
      });
    });
  }

  requireTaskTemplate(id: string): { template: WorkflowTemplateRow; stages: WorkflowStageRow[] } {
    const template = this.templates.getWorkflowTemplate(id);
    if (!template) {
      throw httpError(400, "bad_template", "store.template_missing");
    }
    const stages = this.templates.listWorkflowStages(id);
    if (!stages.length) {
      throw httpError(400, "empty_template", "store.template_empty");
    }
    return { template, stages };
  }

  private insertTaskStageSnapshot(
    taskId: string,
    stages: WorkflowStageRow[],
    createdAt: string,
    updatedAt: string,
    delivered = new Map<string, string | null>(),
    previousAgentStages = new Map<string, string>(),
  ): Map<string, string> {
    const columns = TASK_STAGE_INSERT_COLUMNS;
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, @sourceId, ${columns.map((column) => `@${column}`).join(", ")}, @status, @workspaceRunId, @previousAgentStageId, @createdAt, @updatedAt)`,
    );
    const ids = new Map<string, string>();
    for (const stage of stages) {
      const id = newId("tstg");
      insert.run({ ...stage, ...this.prompts.snapshot(stage), id, taskId, sourceId: stage.id, createdAt, updatedAt,
        status: delivered.has(stage.id) ? "delivered" : "pending", workspaceRunId: delivered.get(stage.id) ?? null,
        previousAgentStageId: previousAgentStages.get(stage.id) ?? null });
      ids.set(stage.id, id);
    }
    return ids;
  }

  // Caller holds the IMMEDIATE transaction. Does not touch current_run_id or send anything to Paseo.
  writeWorkflowPatch(input: {
    taskId: string;
    timestamp: string;
    updates: { id: string; values: Partial<Record<(typeof TASK_STAGE_CONFIG_COLUMNS)[number], string | number | null>> }[];
    archiveIds: string[];
    inserts: {
      id: string;
      source_stage_id: string | null;
      previous_agent_stage_id: string | null;
      position: number;
      values: Record<(typeof TASK_STAGE_CONFIG_COLUMNS)[number], string | number | null>;
    }[];
    layout: { id: string; position: number; default_reject_position: number | null }[];
    policy: {
      max_rejects: number;
      reject_limit_prompt: string;
      archive_agent_on_stage_deliver: number;
      archive_workspace_on_workflow_complete: number;
      reuse_stage_agent: number;
    } | null;
  }): void {
    if (!this.db.inTransaction) throw new Error("writeWorkflowPatch requires an open transaction");
    assertStageRoleIdsExistInTx(this.db, [
      ...input.updates.map((u) => (typeof u.values.role_id === "string" ? u.values.role_id : null)),
      ...input.inserts.map((ins) => (typeof ins.values.role_id === "string" ? ins.values.role_id : null)),
    ]);
    const archive = this.db.prepare("UPDATE task_stages SET archived_at = ?, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL");
    for (const id of input.archiveIds) archive.run(input.timestamp, input.timestamp, id, input.taskId);
    for (const update of input.updates) {
      const keys = TASK_STAGE_CONFIG_COLUMNS.filter((column) => column !== "default_reject_position" && column !== "kind" && Object.hasOwn(update.values, column));
      if (!keys.length) continue;
      this.db.prepare(`UPDATE task_stages SET ${keys.map((column) => `${column} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL`)
        .run(...keys.map((column) => update.values[column]), input.timestamp, update.id, input.taskId);
    }
    const columns = TASK_STAGE_INSERT_COLUMNS;
    const insert = this.db.prepare(
      `INSERT INTO task_stages(id, task_id, source_stage_id, ${columns.join(", ")}, status, carried_workspace_run_id, previous_agent_stage_id, created_at, updated_at)
       VALUES (@id, @taskId, @sourceId, ${columns.map((column) => `@${column}`).join(", ")}, 'pending', NULL, @previousAgentStageId, @timestamp, @timestamp)`,
    );
    for (const row of input.inserts) {
      insert.run({
        ...row.values, id: row.id, taskId: input.taskId, sourceId: row.source_stage_id,
        previousAgentStageId: row.previous_agent_stage_id, position: row.position, timestamp: input.timestamp,
      });
    }
    const place = this.db.prepare("UPDATE task_stages SET position = ?, default_reject_position = ?, updated_at = ? WHERE id = ? AND task_id = ? AND archived_at IS NULL");
    for (const row of input.layout) place.run(row.position, row.default_reject_position, input.timestamp, row.id, input.taskId);
    if (input.policy) this.tasks.updateTask(input.taskId, { ...input.policy, updated_at: input.timestamp });
  }

  taskHasStages(taskId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS n FROM task_stages WHERE task_id = ? AND archived_at IS NULL LIMIT 1").get(taskId) as { n: number } | undefined;
    return Boolean(row);
  }

  maxStageAttempt(taskStageId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(attempt), 0) AS n FROM stage_runs WHERE task_stage_id = ?")
      .get(taskStageId) as { n: number };
    return row.n;
  }

  updateTaskStage(id: string, patch: Partial<Pick<TaskStageRow, "status">> & { updated_at: string }): void {
    const current = this.getTaskStage(id);
    if (!current) return;
    this.db
      .prepare("UPDATE task_stages SET status = ?, updated_at = ? WHERE id = ?")
      .run(patch.status ?? current.status, patch.updated_at, id);
  }

  setCarriedWorkspaceRunId(stageId: string, runId: string | null, updatedAt: string): void {
    this.db
      .prepare("UPDATE task_stages SET carried_workspace_run_id = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL")
      .run(runId, updatedAt, stageId);
  }

  resetTaskStagesFrom(taskId: string, position: number, updatedAt: string): void {
    this.db
      .prepare("UPDATE task_stages SET status = 'pending', updated_at = ? WHERE task_id = ? AND position >= ? AND archived_at IS NULL")
      .run(updatedAt, taskId, position);
  }

  patchTaskStagePolicy(
    id: string,
    patch: { allow_agent_edit_task?: number; allow_agent_edit_future_stages?: number; updated_at: string },
  ): void {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (patch.allow_agent_edit_task !== undefined) {
      sets.push("allow_agent_edit_task = ?");
      values.push(patch.allow_agent_edit_task);
    }
    if (patch.allow_agent_edit_future_stages !== undefined) {
      sets.push("allow_agent_edit_future_stages = ?");
      values.push(patch.allow_agent_edit_future_stages);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE task_stages SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...values, patch.updated_at, id);
  }

  patchTaskStageEnv(
    id: string,
    patch: {
      connection_id?: string | null;
      cwd?: string | null;
      provider?: string | null;
      mode_id?: string | null;
      thinking_option_id?: string | null;
      model_candidates_json?: string;
      updated_at: string;
    },
  ): void {
    const fields = ["connection_id", "cwd", "provider", "mode_id", "thinking_option_id", "model_candidates_json"] as const;
    const sets: string[] = [];
    const values: Array<string | null> = [];
    for (const field of fields) {
      if (patch[field] !== undefined) {
        sets.push(`${field} = ?`);
        values.push(patch[field] ?? null);
      }
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE task_stages SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND archived_at IS NULL`)
      .run(...values, patch.updated_at, id);
  }

  activeStageWait(taskId: string): StageWaitRow | null {
    return (this.db.prepare("SELECT * FROM stage_waits WHERE task_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(taskId) as StageWaitRow | undefined) ?? null;
  }

  stageWaitConditions(waitId: string): StageWaitConditionRow[] {
    return this.db.prepare("SELECT * FROM stage_wait_conditions WHERE wait_id = ? ORDER BY rowid ASC").all(waitId) as StageWaitConditionRow[];
  }

  stageWaitForRun(runId: string): StageWaitRow | null {
    return (this.db.prepare("SELECT * FROM stage_waits WHERE resumed_run_id = ? ORDER BY satisfied_at DESC LIMIT 1").get(runId) as StageWaitRow | undefined) ?? null;
  }

  insertStageWait(wait: StageWaitRow, conditions: StageWaitConditionRow[]): void {
    this.db.prepare(
      `INSERT INTO stage_waits(id, task_id, task_stage_id, stage_run_id, reason, status, created_after_seq, resumed_run_id, created_at, updated_at, satisfied_at, canceled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(wait.id, wait.task_id, wait.task_stage_id, wait.stage_run_id, wait.reason, wait.status, wait.created_after_seq, wait.resumed_run_id, wait.created_at, wait.updated_at, wait.satisfied_at, wait.canceled_at);
    const insert = this.db.prepare(
      `INSERT INTO stage_wait_conditions(id, wait_id, target_task_id, target_title, target_stage_id, event_type, satisfied_at, event_seq, event_at, summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const condition of conditions) {
      insert.run(condition.id, condition.wait_id, condition.target_task_id, condition.target_title, condition.target_stage_id, condition.event_type, condition.satisfied_at, condition.event_seq, condition.event_at, condition.summary_json);
    }
  }

  markStageWait(id: string, status: StageWaitRow["status"], at: string, resumedRunId?: string | null): void {
    this.db.prepare(
      `UPDATE stage_waits SET status = ?, updated_at = ?,
         satisfied_at = CASE WHEN ? = 'satisfied' THEN ? ELSE satisfied_at END,
         canceled_at = CASE WHEN ? = 'canceled' THEN ? ELSE canceled_at END,
         resumed_run_id = COALESCE(?, resumed_run_id)
       WHERE id = ?`,
    ).run(status, at, status, at, status, at, resumedRunId ?? null, id);
  }

  cancelActiveStageWaits(taskId: string, at: string): void {
    this.db.prepare(
      "UPDATE stage_waits SET status = 'canceled', canceled_at = ?, updated_at = ? WHERE task_id = ? AND status = 'active'",
    ).run(at, at, taskId);
  }

  hasUnsatisfiedStageWait(taskId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS n FROM stage_waits w
       WHERE w.task_id = ? AND w.status = 'active'
         AND EXISTS (SELECT 1 FROM stage_wait_conditions c WHERE c.wait_id = w.id AND c.satisfied_at IS NULL)
       LIMIT 1`,
    ).get(taskId) as { n: number } | undefined;
    return Boolean(row);
  }

  activeWaitFullySatisfied(taskId: string): boolean {
    const wait = this.activeStageWait(taskId);
    if (!wait) return false;
    return !this.hasUnsatisfiedStageWait(taskId);
  }

  listActiveWaitEdges(): Array<{ upstreamId: string; downstreamId: string }> {
    return this.db.prepare(
      `SELECT c.target_task_id AS upstreamId, w.task_id AS downstreamId
       FROM stage_wait_conditions c
       JOIN stage_waits w ON w.id = c.wait_id
       WHERE w.status = 'active' AND c.satisfied_at IS NULL`,
    ).all() as Array<{ upstreamId: string; downstreamId: string }>;
  }

  listSatisfiedActiveWaitTaskIds(upstreamTaskId: string): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT w.task_id AS taskId
       FROM stage_waits w
       JOIN stage_wait_conditions c ON c.wait_id = w.id
       WHERE w.status = 'active'
         AND c.target_task_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM stage_wait_conditions open
           WHERE open.wait_id = w.id AND open.satisfied_at IS NULL
         )`,
    ).all(upstreamTaskId) as Array<{ taskId: string }>;
    return rows.map((row) => row.taskId);
  }


  bindSatisfiedWaitRun(taskId: string, stageId: string, runId: string): void {
    this.db.prepare(
      `UPDATE stage_waits SET resumed_run_id = ?
       WHERE id = (
         SELECT id FROM stage_waits
         WHERE task_id = ? AND task_stage_id = ? AND status = 'satisfied' AND resumed_run_id IS NULL
         ORDER BY satisfied_at DESC LIMIT 1
       )`,
    ).run(runId, taskId, stageId);
  }

  appendTaskEvent(input: {
    type: string;
    taskId: string;
    projectId: string;
    stageId?: string | null;
    stageRunId?: string | null;
    at: string;
    payload?: Record<string, unknown>;
  }): TaskEventDto {
    const payload = redactEventPayload(input.payload ?? {}, this.hooks.knownSecrets(), Object.hasOwn(TASK_EVENT_PROTOCOL, input.type) ? TASK_EVENT_PROTOCOL[input.type] : undefined);
    const id = newId("evt");
    const row = this.db.prepare(
      `INSERT INTO task_events(id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq, id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json`,
    ).get(id, input.type, input.taskId, input.projectId, input.stageId ?? null, input.stageRunId ?? null, input.at, JSON.stringify(payload)) as TaskEventRow;
    const ready = matchStageWaitEvent(this.db, row);
    this.hooks.noteCommit(row, ready);
    return presentTaskEvent(row);
  }

  listTaskEvents(filter: TaskEventFilter): { events: TaskEventDto[]; nextAfterSeq: number; hasMore: boolean } {
    const { rows, hasMore } = listTaskEventRows(this.db, filter);
    const events = rows.map(presentTaskEvent);
    return { events, nextAfterSeq: events.at(-1)?.seq ?? filter.afterSeq, hasMore };
  }

  listTaskEventRoundCandidates(taskId: string, types: string[], afterSeq: number, limit: number) {
    return listTaskEventRoundCandidates(this.db, { taskId, types, afterSeq, limit });
  }

  listRecentTimeoutEscalations(taskId: string, runId: string) {
    return listRecentTimeoutEscalations(this.db, taskId, runId);
  }

  getLatestTaskEventPayload(taskId: string, type: string): Record<string, unknown> | null {
    return getLatestTaskEventPayload(this.db, taskId, type);
  }

  maxTaskEventSeq(): number {
    return maxTaskEventSeq(this.db);
  }

  refreshStageWaitStates(at: string): void {
    const ready = refreshStageWaitStates(this.db, at);
    this.hooks.noteCommit(null, ready);
  }
}
