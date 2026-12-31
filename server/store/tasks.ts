import type Database from "better-sqlite3";
import { retainedAcceptanceKeys } from "@shared/acceptance-checklist.js";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@shared/default-project.js";
import type { DispatchState, RunStatus } from "@shared/dto/connection.js";
import type { LinkRelation, TaskPriority, TaskStatus, WorkflowState } from "@shared/vocab.js";
import type * as vocab from "@shared/vocab.js";
import { newId } from "../crypto.js";
import { httpError } from "../errors.js";
import type { CollaborationStore } from "./collaboration.js";
import * as listQ from "./task-list-queries.js";
import * as extId from "./task-external-identity.js";
import { TASK_ROW_SELECT, type TaskTypeJoinedFields } from "./task-types.js";

export type ProjectRow = {
  id: string;
  name: string;
  summary: string;
  default_template_id: string | null;
  default_connection_id: string | null;
  default_cwd: string;
  worktree_base: string | null;
  worktree_enabled: number;
  default_model_candidates_json: string;
  default_prompt_template: string;
  version: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  owner_type: vocab.HumanAgentActorType;
  owner_name: string;
  owner_agent_key: string | null;
  reviewer_name: string;
  next_action: string;
  acceptance_criteria: string;
  acceptance_checklist_revision: number;
  template_id: string | null;
  resource_template_id?: string | null;
  slot_wait_seq?: number | null;
  slot_continuation?: number;
  archive_agent_on_stage_deliver: number;
  archive_workspace_on_workflow_complete: number;
  reuse_stage_agent: number;
  current_stage_id: string | null;
  workflow_state: WorkflowState;
  completed_at: string | null;
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
  external_ref: string | null;
  external_url: string;
  external_source_id: string | null;
  external_namespace: string | null;
  external_namespace_archived?: string | null;
  next_comment_seq?: number;
  created_at: string;
  updated_at: string;
  current_run_id: string | null;
  max_rejects: number;
  reject_limit_prompt: string;
  auto_reject_count: number;
  auto_reject_source_stage_id: string | null;
  worktree_enabled: number | null;
  worktree_base: string | null;
  worktree_frozen: number;
  pending_stage_rejection_json?: string | null;
  project_name?: string;
} & TaskTypeJoinedFields;

export type AssociationRow = {
  id: string;
  task_id: string;
  connection_id: string;
  agent_id: string;
  agent_title: string;
  created_at: string;
};

export type DispatchRow = {
  id: string;
  task_id: string;
  connection_id: string;
  agent_id: string;
  agent_title: string;
  idempotency_key: string;
  message_id: string;
  prompt: string;
  state: DispatchState;
  paseo_status: RunStatus | null;
  last_message: string | null;
  error: string | null;
  allow_interrupt: number;
  created_at: string;
  updated_at: string;
};

export type TaskLinkRow = {
  id: string;
  source_task_id: string;
  target_task_id: string;
  relation: LinkRelation;
  unlock_stage_id: string | null;
  created_by: string;
  created_at: string;
};

export type ProjectInsert = {
  id: string;
  name: string;
  summary: string;
  created_at: string;
  updated_at: string;
  default_template_id?: string | null;
  default_connection_id?: string | null;
  default_cwd?: string;
  worktree_base?: string | null;
  worktree_enabled?: number;
  default_model_candidates_json?: string;
  default_prompt_template?: string;
};

export type TaskInsert = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: TaskStatus;
  owner_type: vocab.HumanAgentActorType;
  owner_name: string;
  owner_agent_key: string | null;
  reviewer_name: string;
  next_action: string;
  acceptance_criteria: string;
  created_at: string;
  updated_at: string;
  completed_at?: string | null;
  template_id?: string | null;
  resource_template_id?: string | null;
  slot_wait_seq?: number | null;
  slot_continuation?: number;
  archive_agent_on_stage_deliver?: number;
  archive_workspace_on_workflow_complete?: number;
  reuse_stage_agent?: number;
  current_stage_id?: string | null;
  workflow_state?: WorkflowState;
  max_rejects?: number;
  reject_limit_prompt?: string;
  external_ref?: string | null;
  external_url?: string;
  external_source_id?: string | null;
  external_namespace?: string | null;
  external_namespace_archived?: string | null;
  worktree_enabled?: number | null;
  worktree_base?: string | null;
  worktree_frozen?: number;
  priority?: TaskPriority;
  task_type_id?: string | null;
};

/** Status and workflow transitions the task aggregate reports to the store's commit log. */
export type TaskChangeEvent = {
  type: string;
  taskId: string;
  projectId: string;
  stageId?: string | null;
  stageRunId?: string | null;
  at: string;
  payload?: Record<string, unknown>;
};

/**
 * TasksStore owns no transaction scope of its own: acceptance remapping and
 * status-change events must join the caller's IMMEDIATE transaction so the
 * event log and the row update commit together.
 */
export type TasksStoreHooks = {
  transaction<T>(fn: () => T): T;
  appendTaskEvent(event: TaskChangeEvent): void;
  noteTaskChange?(taskId: string): void;
  onBeforeTaskDelete?(taskId: string): void;
  onProjectDeleted?: (projectId: string, deletedTaskIds: readonly string[]) => void;
  collectAffectedOnDelete?: (taskIds: readonly string[]) => string[];
  reconcileInbox?: (taskIds: readonly string[]) => void;
};

export class TasksStore {
  constructor(
    private readonly db: Database.Database,
    private readonly collaboration: CollaborationStore,
    private readonly hooks: TasksStoreHooks,
  ) {}

  listProjects(options?: { includeArchived?: boolean }): ProjectRow[] {
    if (options?.includeArchived === false) {
      return this.db.prepare("SELECT * FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC").all() as ProjectRow[];
    }
    return this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as ProjectRow[];
  }

  getProject(id: string): ProjectRow | null {
    return (this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined) ?? null;
  }

  /** Inserts the default project once. An existing row keeps its name, settings, and timestamps. */
  ensureDefaultProject(): ProjectRow {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT OR IGNORE INTO projects(
        id, name, summary, default_template_id, default_connection_id, default_cwd,
        max_concurrency, worktree_base, worktree_enabled, default_model_candidates_json, default_prompt_template, created_at, updated_at
      ) VALUES (?, ?, '', NULL, NULL, '', 0, NULL, 1, '[]', '', ?, ?)`,
    ).run(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME, now, now);
    const row = this.getProject(DEFAULT_PROJECT_ID);
    if (!row) throw new Error("default project missing");
    return row;
  }

  getDefaultProject(): ProjectRow | null {
    return this.getProject(DEFAULT_PROJECT_ID);
  }

  insertProject(row: ProjectInsert): void {
    this.db
      .prepare(
        `INSERT INTO projects(id, name, summary, default_template_id, default_connection_id, default_cwd, max_concurrency, worktree_base, worktree_enabled, default_model_candidates_json, default_prompt_template, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.summary,
        row.default_template_id ?? null,
        row.default_connection_id ?? null,
        row.default_cwd ?? "",
        0,
        row.worktree_base ?? null,
        row.worktree_enabled ?? 1,
        row.default_model_candidates_json ?? "[]",
        row.default_prompt_template ?? "",
        row.created_at,
        row.updated_at,
      );
  }

  updateProject(
    id: string,
    patch: {
      name: string;
      summary: string;
      updated_at: string;
      default_template_id?: string | null;
      default_connection_id?: string | null;
      default_cwd?: string;
      worktree_base?: string | null;
      worktree_enabled?: number;
      default_model_candidates_json?: string;
      default_prompt_template?: string;
      archived_at?: string | null;
    },
  ): void {
    const current = this.getProject(id);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE projects SET name = ?, summary = ?, default_template_id = ?, default_connection_id = ?, default_cwd = ?, worktree_base = ?, worktree_enabled = ?, default_model_candidates_json = ?, default_prompt_template = ?, archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name,
        patch.summary,
        patch.default_template_id === undefined ? current.default_template_id : patch.default_template_id,
        patch.default_connection_id === undefined ? current.default_connection_id : patch.default_connection_id,
        patch.default_cwd === undefined ? current.default_cwd : patch.default_cwd,
        patch.worktree_base === undefined ? current.worktree_base : patch.worktree_base,
        patch.worktree_enabled === undefined ? current.worktree_enabled : patch.worktree_enabled,
        patch.default_model_candidates_json === undefined ? current.default_model_candidates_json : patch.default_model_candidates_json,
        patch.default_prompt_template === undefined ? current.default_prompt_template : patch.default_prompt_template,
        patch.archived_at === undefined ? current.archived_at : patch.archived_at,
        patch.updated_at,
        id,
      );
  }

  touchProject(id: string, updatedAt: string): boolean {
    return this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(updatedAt, id).changes === 1;
  }

  deleteProject(id: string): void {
    this.hooks.transaction(() => {
      const tasks = this.listTasks({ projectId: id });
      const taskIds = tasks.map((task) => task.id);
      const affected = this.hooks.collectAffectedOnDelete?.(taskIds) ?? [];
      for (const task of tasks) {
        this.collaboration.enqueuePendingAttachmentDeletes(this.collaboration.listAttachments(task.id));
        this.hooks.onBeforeTaskDelete?.(task.id);
      }
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      this.hooks.onProjectDeleted?.(id, taskIds);
      for (const task of tasks) this.hooks.noteTaskChange?.(task.id);
      if (affected.length > 0) this.hooks.reconcileInbox?.(affected);
    });
  }

  clearProjectDefaultTemplate(templateId: string): void {
    this.db.prepare("UPDATE projects SET default_template_id = NULL, version = version + 1, updated_at = ? WHERE default_template_id = ?").run(new Date().toISOString(), templateId);
  }

  countTasks(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
    return row.n;
  }

  countTaskStatusesByProject(): Map<string, Record<TaskStatus, number>> { return listQ.countTaskStatusesByProject(this.db); }
  countTaskStatusesForProject(projectId: string): Record<TaskStatus, number> { return listQ.countTaskStatusesForProject(this.db, projectId); }
  listTaskWaitingSummaries(taskIds: readonly string[]): listQ.TaskWaitingSummary[] { return listQ.listTaskWaitingSummaries(this.db, taskIds); }
  listTaskLinksForTasks(taskIds: readonly string[]): listQ.TaskLinkListRow[] { return listQ.listTaskLinksForTasks(this.db, taskIds); }

  listTasks(filter: listQ.TaskListFilter): TaskRow[] {
    return listQ.queryTaskListRows<TaskRow>(this.db, filter);
  }

  countTasksMatching(filter: listQ.TaskListFilter): number {
    return listQ.countTasksMatching(this.db, filter);
  }

  listBoardTasks(
    filter: Omit<listQ.TaskListFilter, "activeOnly" | "finishedOnly" | "status" | "limit" | "offset">,
    finishedLimit: number,
  ): listQ.BoardTaskSlice<TaskRow> {
    return listQ.queryBoardTaskSlice<TaskRow>(this.db, filter, finishedLimit);
  }

  listTasksByTemplate(templateId: string): TaskRow[] {
    return this.db.prepare(`${TASK_ROW_SELECT} WHERE t.template_id = ? ORDER BY t.created_at ASC, t.id ASC`).all(templateId) as TaskRow[];
  }

  listTasksByWorkflow(projectId: string, workflowState: WorkflowState): TaskRow[] {
    return this.db.prepare(`${TASK_ROW_SELECT} WHERE t.project_id = ? AND t.workflow_state = ? ORDER BY t.created_at ASC, t.id ASC`).all(projectId, workflowState) as TaskRow[];
  }

  listTasksByWorkflowState(workflowState: WorkflowState): TaskRow[] {
    return this.db.prepare(`${TASK_ROW_SELECT} WHERE t.workflow_state = ? ORDER BY t.created_at ASC, t.id ASC`).all(workflowState) as TaskRow[];
  }

  getTask(id: string): TaskRow | null {
    return (this.db.prepare(`${TASK_ROW_SELECT} WHERE t.id = ?`).get(id) as TaskRow | undefined) ?? null;
  }

  findTaskByExternalIdentity(projectId: string, namespace: string, externalRef: string): TaskRow | null { return extId.queryActiveTaskByExternalIdentity<TaskRow>(this.db, projectId, namespace, externalRef); }
  findActiveTaskByExternalIdentity(projectId: string, namespace: string, externalRef: string): TaskRow | null { return this.findTaskByExternalIdentity(projectId, namespace, externalRef); }
  listActiveDispatchedTasksByExternalIdentity(namespace: string, externalRef: string): TaskRow[] { return extId.queryActiveDispatchedTasksByExternalIdentity<TaskRow>(this.db, namespace, externalRef); }

  insertTask(row: TaskInsert): void {
    const terminal = extId.isTerminalTaskStatus(row.status);
    const activeNamespace = terminal ? null : row.external_namespace ?? null;
    const archivedNamespace = terminal && row.external_namespace != null
      ? row.external_namespace
      : row.external_namespace_archived ?? null;
    this.db
      .prepare(
        `INSERT INTO tasks(
          id, project_id, title, description, status, priority, owner_type, owner_name, owner_agent_key,
          reviewer_name, next_action, acceptance_criteria, template_id, resource_template_id, slot_wait_seq, slot_continuation, current_stage_id, workflow_state,
          external_ref, external_url, external_source_id, external_namespace, external_namespace_archived, max_rejects, reject_limit_prompt, created_at, updated_at,
          archive_agent_on_stage_deliver, archive_workspace_on_workflow_complete, reuse_stage_agent, completed_at,
          worktree_enabled, worktree_base, worktree_frozen, task_type_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.project_id,
        row.title,
        row.description,
        row.status,
        row.priority ?? "none",
        row.owner_type,
        row.owner_name,
        row.owner_agent_key,
        row.reviewer_name,
        row.next_action,
        row.acceptance_criteria,
        row.template_id ?? null,
        row.resource_template_id ?? null,
        row.slot_wait_seq ?? null,
        row.slot_continuation ?? 0,
        row.current_stage_id ?? null,
        row.workflow_state ?? "idle",
        row.external_ref ?? null,
        row.external_url ?? "",
        row.external_source_id ?? null,
        activeNamespace,
        archivedNamespace,
        row.max_rejects ?? 3,
        row.reject_limit_prompt ?? "",
        row.created_at,
        row.updated_at,
        row.archive_agent_on_stage_deliver ?? 0,
        row.archive_workspace_on_workflow_complete ?? 0,
        row.reuse_stage_agent ?? 0,
        row.status === "done" ? row.completed_at ?? null : null,
        row.worktree_enabled ?? null,
        row.worktree_base ?? null,
        row.worktree_frozen ?? 0,
        row.task_type_id ?? null,
      );
  }

  updateTask(id: string, patch: Partial<Omit<TaskRow, "id" | "created_at" | "project_name" | "acceptance_checklist_revision" | "task_type_builtin_key" | "task_type_name" | "task_type_is_custom_name" | "task_type_disabled_at">> & { updated_at: string }): void {
    if (patch.acceptance_criteria !== undefined && !this.db.inTransaction) {
      this.hooks.transaction(() => this.updateTask(id, patch));
      return;
    }
    const current = this.getTask(id);
    if (!current) return;
    if (!this.db.inTransaction && extId.needsExternalIdentityTransaction(current, patch)) {
      this.hooks.transaction(() => this.updateTask(id, patch));
      return;
    }
    const next: TaskRow = {
      ...current,
      ...patch,
      external_namespace_archived: patch.external_namespace_archived !== undefined
        ? patch.external_namespace_archived
        : (current.external_namespace_archived ?? null),
    };
    const { detachedHolderId } = extId.reconcileExternalIdentityOnUpdate(
      current,
      next,
      (projectId, namespace, externalRef) => this.findActiveTaskByExternalIdentity(projectId, namespace, externalRef),
    );
    // A pending rejection belongs only to the queued entry into this stage.
    const waitingToEnter = next.current_run_id === null && next.current_stage_id !== null
      && (next.workflow_state === "waiting_slot" || next.workflow_state === "waiting_dependencies");
    const pendingRejection = patch.pending_stage_rejection_json !== undefined
      ? patch.pending_stage_rejection_json
      : current.current_stage_id === next.current_stage_id ? current.pending_stage_rejection_json : null;
    const clearsWaitOrder = next.status === "done"
      || next.status === "closed"
      || next.workflow_state === "completed"
      || next.workflow_state === "closed"
      || next.workflow_state === "failed"
      || next.workflow_state === "idle"
      || next.workflow_state === "waiting_dependencies"
      || next.workflow_state === "waiting_human"
      || next.workflow_state === "waiting_timer";
    const slotWaitSeq = clearsWaitOrder ? null : (next.slot_wait_seq ?? null);
    const slotContinuation = clearsWaitOrder ? 0 : (next.slot_continuation ?? 0);
    this.db
      .prepare(
        `UPDATE tasks SET project_id = ?, title = ?, description = ?, status = ?, priority = ?, owner_type = ?, owner_name = ?,
         owner_agent_key = ?, reviewer_name = ?, next_action = ?, acceptance_criteria = ?, template_id = ?, resource_template_id = ?,
         slot_wait_seq = ?, slot_continuation = ?, current_stage_id = ?,
         workflow_state = ?, current_run_id = ?, auto_reject_count = ?, auto_reject_source_stage_id = ?, max_rejects = ?, reject_limit_prompt = ?,
         archive_agent_on_stage_deliver = ?, archive_workspace_on_workflow_complete = ?, reuse_stage_agent = ?,
         completed_at = ?, closed_at = ?, closed_by = ?, close_reason = ?, pending_stage_rejection_json = ?,
         external_namespace = ?, external_namespace_archived = ?,
         worktree_enabled = ?, worktree_base = ?, worktree_frozen = ?, task_type_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        next.project_id,
        next.title,
        next.description,
        next.status,
        next.priority,
        next.owner_type,
        next.owner_name,
        next.owner_agent_key,
        next.reviewer_name,
        next.next_action,
        next.acceptance_criteria,
        next.template_id,
        next.resource_template_id ?? null,
        slotWaitSeq,
        slotContinuation,
        next.current_stage_id,
        next.workflow_state,
        next.current_run_id ?? null,
        next.auto_reject_count ?? 0,
        next.auto_reject_source_stage_id ?? null,
        next.max_rejects,
        next.reject_limit_prompt,
        next.archive_agent_on_stage_deliver,
        next.archive_workspace_on_workflow_complete,
        next.reuse_stage_agent,
        next.status === "done" ? next.completed_at : null,
        next.closed_at,
        next.closed_by,
        next.close_reason,
        waitingToEnter ? pendingRejection ?? null : null,
        next.external_namespace ?? null,
        next.external_namespace_archived ?? null,
        next.worktree_enabled ?? null,
        next.worktree_base ?? null,
        next.worktree_frozen ?? 0,
        next.task_type_id ?? null,
        next.updated_at,
        id,
      );
    if (detachedHolderId) {
      this.collaboration.insertActivity({
        id: newId("act"),
        task_id: id,
        actor_type: "system",
        actor_name: "Folio",
        kind: "external_identity_detached",
        body: `任务已重开，但外部归并键已由活跃任务 ${detachedHolderId} 占用，当前任务保持解绑，不抢占后续外部事件。`,
        created_at: next.updated_at,
      });
    }
    this.recordTaskChanges(current, next);
    this.hooks.noteTaskChange?.(id);
    if (current.status === "blocked" && next.status !== "blocked" && this.collaboration.humanBlockMarked(id)) {
      this.collaboration.insertActivity({
        id: newId("act"),
        task_id: id,
        actor_type: "system",
        actor_name: "Folio",
        kind: "human_unblocked",
        body: "任务状态已离开受阻。",
        created_at: next.updated_at,
      });
    }
    if (patch.acceptance_criteria !== undefined && next.acceptance_criteria !== current.acceptance_criteria) {
      const checks = this.collaboration.listAcceptanceChecks(id);
      const evidenceLinks = this.collaboration.hasMappedEvidenceCriteriaLinks(id);
      this.resetAcceptanceChecks(id);
      if (checks.length || evidenceLinks) {
        const retained = retainedAcceptanceKeys(current.acceptance_criteria, next.acceptance_criteria);
        if (checks.length) {
          for (const row of checks) {
            const key = retained.get(row.item_key);
            if (key !== undefined) this.collaboration.upsertAcceptanceCheck(id, key, row.checked_by, row.checked_at);
          }
        }
        if (evidenceLinks) {
          // A missing match is detached permanently; it must not revive if the same text is added later.
          this.collaboration.remapEvidenceCriteriaLinks(id, JSON.stringify(Object.fromEntries(retained)));
        }
      }
    }
  }

  resetAcceptanceChecks(taskId: string): void {
    if (!this.db.inTransaction) {
      this.hooks.transaction(() => this.resetAcceptanceChecks(taskId));
      return;
    }
    this.collaboration.clearAcceptanceChecks(taskId);
    this.db.prepare("UPDATE tasks SET acceptance_checklist_revision = acceptance_checklist_revision + 1 WHERE id = ?").run(taskId);
  }

  deleteTask(id: string): void {
    this.hooks.transaction(() => {
      const affected = this.hooks.collectAffectedOnDelete?.([id]) ?? [];
      this.collaboration.enqueuePendingAttachmentDeletes(this.collaboration.listAttachments(id));
      this.db.prepare("DELETE FROM stage_prompt_confirmations WHERE task_id = ?").run(id);
      this.hooks.onBeforeTaskDelete?.(id);
      this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
      this.hooks.noteTaskChange?.(id);
      if (affected.length > 0) this.hooks.reconcileInbox?.(affected);
    });
  }

  isCurrentWorkflowCompletion(taskId: string, completionId: string): boolean {
    // Acceptance activities are inserted with the completion transaction. Insertion
    // order distinguishes completions even when their timestamps are identical.
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND status = 'done' AND workflow_state = 'completed'
      AND (SELECT id FROM activity WHERE task_id = tasks.id AND kind = 'accepted' ORDER BY rowid DESC LIMIT 1) = ?`).get(taskId, completionId));
  }

  listAssociations(taskId: string): AssociationRow[] {
    return this.db
      .prepare("SELECT * FROM associations WHERE task_id = ? ORDER BY created_at DESC")
      .all(taskId) as AssociationRow[];
  }

  listConnectionAssociations(connectionId: string): listQ.ConnectionAssociationSummary[] { return listQ.listConnectionAssociations(this.db, connectionId); }

  getAssociation(taskId: string, connectionId: string, agentId: string): AssociationRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM associations WHERE task_id = ? AND connection_id = ? AND agent_id = ?")
        .get(taskId, connectionId, agentId) as AssociationRow | undefined) ?? null
    );
  }

  insertAssociation(row: AssociationRow): void {
    this.db.prepare(
      "INSERT INTO associations(id, task_id, connection_id, agent_id, agent_title, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(row.id, row.task_id, row.connection_id, row.agent_id, row.agent_title, row.created_at);
  }

  deleteAssociation(id: string): void {
    this.db.prepare("DELETE FROM associations WHERE id = ?").run(id);
  }

  getDispatchByKey(key: string): DispatchRow | null {
    return (this.db.prepare("SELECT * FROM dispatches WHERE idempotency_key = ?").get(key) as DispatchRow | undefined) ?? null;
  }

  getDispatch(id: string): DispatchRow | null {
    return (this.db.prepare("SELECT * FROM dispatches WHERE id = ?").get(id) as DispatchRow | undefined) ?? null;
  }

  listDispatches(taskId: string): DispatchRow[] {
    return this.db.prepare("SELECT * FROM dispatches WHERE task_id = ? ORDER BY created_at DESC").all(taskId) as DispatchRow[];
  }

  listDispatchesByStates(states: DispatchState[]): DispatchRow[] {
    if (states.length === 0) return [];
    const marks = states.map(() => "?").join(", ");
    return this.db.prepare(`SELECT * FROM dispatches WHERE state IN (${marks})`).all(...states) as DispatchRow[];
  }

  findInflight(taskId: string, agentId: string): DispatchRow | null {
    return (this.db.prepare(
      `SELECT * FROM dispatches WHERE task_id = ? AND agent_id = ? AND state IN ('reserved', 'running') ORDER BY created_at DESC LIMIT 1`,
    ).get(taskId, agentId) as DispatchRow | undefined) ?? null;
  }

  insertDispatch(row: DispatchRow): void {
    this.db
      .prepare(
        `INSERT INTO dispatches(
          id, task_id, connection_id, agent_id, agent_title, idempotency_key, message_id, prompt,
          state, paseo_status, last_message, error, allow_interrupt, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.task_id,
        row.connection_id,
        row.agent_id,
        row.agent_title,
        row.idempotency_key,
        row.message_id,
        row.prompt,
        row.state,
        row.paseo_status,
        row.last_message,
        row.error,
        row.allow_interrupt,
        row.created_at,
        row.updated_at,
      );
  }

  updateDispatch(
    id: string,
    patch: Partial<Pick<DispatchRow, "state" | "paseo_status" | "last_message" | "error" | "allow_interrupt">> & {
      updated_at: string;
    },
  ): void {
    const current = this.getDispatch(id);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE dispatches SET state = ?, paseo_status = ?, last_message = ?, error = ?, allow_interrupt = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.state ?? current.state,
        patch.paseo_status === undefined ? current.paseo_status : patch.paseo_status,
        patch.last_message === undefined ? current.last_message : patch.last_message,
        patch.error === undefined ? current.error : patch.error,
        patch.allow_interrupt ?? current.allow_interrupt,
        patch.updated_at,
        id,
      );
  }

  /**
   * Atomically advances a task's latest dispatch from `permission` to `running`.
   * Returns true only when this row is the latest dispatch for `taskId` and was in `permission`.
   */
  resumeLatestPermissionDispatchCas(taskId: string, dispatchId: string, updatedAt: string): boolean {
    const latest = this.db
      .prepare("SELECT id FROM dispatches WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(taskId) as { id: string } | undefined;
    if (!latest || latest.id !== dispatchId) return false;
    const info = this.db
      .prepare("UPDATE dispatches SET state = 'running', error = NULL, updated_at = ? WHERE id = ? AND task_id = ? AND state = 'permission'")
      .run(updatedAt, dispatchId, taskId);
    return info.changes === 1;
  }

  listTaskLinks(taskId: string): TaskLinkRow[] {
    return this.db
      .prepare("SELECT * FROM task_links WHERE source_task_id = ? OR target_task_id = ? ORDER BY created_at ASC")
      .all(taskId, taskId) as TaskLinkRow[];
  }

  getTaskLink(id: string): TaskLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_links WHERE id = ?").get(id) as TaskLinkRow | undefined) ?? null;
  }

  insertTaskLink(row: TaskLinkRow): void {
    this.db
      .prepare(
        "INSERT INTO task_links(id, source_task_id, target_task_id, relation, unlock_stage_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.source_task_id, row.target_task_id, row.relation, row.unlock_stage_id, row.created_by, row.created_at);
  }

  deleteTaskLink(id: string): void {
    this.db.prepare("DELETE FROM task_links WHERE id = ?").run(id);
  }

  updateOwnedTaskLink(
    taskId: string,
    linkId: string,
    relation: LinkRelation,
    unlockStageId: string | null,
  ): TaskLinkRow | null {
    let saved: TaskLinkRow | null = null;
    const tx = this.db.transaction(() => {
      const current = this.db
        .prepare("SELECT * FROM task_links WHERE id = ? AND (source_task_id = ? OR target_task_id = ?)")
        .get(linkId, taskId, taskId) as TaskLinkRow | undefined;
      if (!current) return;
      if (current.source_task_id === current.target_task_id) {
        throw httpError(400, "self_link", "link.self");
      }
      const info = this.db
        .prepare(
          "UPDATE task_links SET relation = ?, unlock_stage_id = ? WHERE id = ? AND (source_task_id = ? OR target_task_id = ?)",
        )
        .run(relation, relation === "blocks" ? unlockStageId : null, linkId, taskId, taskId);
      if (info.changes !== 1) return;
      saved = this.getTaskLink(linkId);
    });
    tx();
    return saved;
  }

  listLinksByRelation(relation: LinkRelation): TaskLinkRow[] {
    return this.db.prepare("SELECT * FROM task_links WHERE relation = ? ORDER BY created_at ASC").all(relation) as TaskLinkRow[];
  }

  listBlockLinks(): TaskLinkRow[] {
    return this.listLinksByRelation("blocks");
  }

  private recordTaskChanges(current: TaskRow, next: TaskRow): void {
    const stageId = next.current_stage_id;
    const stageRunId = next.current_run_id ?? null;
    if (current.status !== next.status) {
      this.hooks.appendTaskEvent({
        type: "task.status_changed",
        taskId: next.id,
        projectId: next.project_id,
        stageId,
        stageRunId,
        at: next.updated_at,
        payload: { from: current.status, to: next.status },
      });
    }
    if ((current.workflow_state ?? "idle") !== (next.workflow_state ?? "idle")) {
      this.hooks.appendTaskEvent({
        type: "workflow.state_changed",
        taskId: next.id,
        projectId: next.project_id,
        stageId,
        stageRunId,
        at: next.updated_at,
        payload: { from: current.workflow_state ?? "idle", to: next.workflow_state ?? "idle" },
      });
    }
  }
}