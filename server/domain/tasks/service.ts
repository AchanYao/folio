import type { TokenPermission } from "@shared/token-permissions.js";
import { newId } from "../../crypto.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { assertProjectActive, resolveTaskProject } from "../../default-project.js";
import { httpError } from "../../errors.js";
import { requirePermissionSet } from "../../token-auth.js";
import { parseStatus, text } from "../../http/validate.js";
import { priorityForCreate, priorityForPatch } from "../../priority.js";
import { taskTypeForCreate, taskTypeForPatch } from "../../task-types.js";
import { assertWorktreePreferenceEditable, startWorktreeFromBody, taskWorktreeColumns, type StartWorktree } from "../../project-fields.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "../../storage/attachments.js";
import { parseStartCustomization } from "../../workflow-patch-parse.js";
import { assertTaskNotClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { assertProjectMoveAllowedInTx } from "../resource-pools/guards.js";
import { rejectRetiredResourceFields } from "../resource-pools/settings.js";
import type { DispatchSourceHeaders } from "../dispatch-env.js";
import type { StartCustomization } from "../task-workflow.js";
import { optionalTaskTemplateId, taskTemplatePreference, taskTemplatePreferencePatch } from "../templates/preference.js";
import { buildTaskRow } from "./factory.js";

export type TaskWriteActor = {
  kind: "human" | "agent";
  name: string;
  permissionSet?: ReadonlySet<TokenPermission>;
};

/** Start keeps the caller's workflow authority. An agent is not granted allowWorkflowAdmin here. */
export type TaskStartActor =
  | { kind: "human"; name: string }
  | {
    kind: "agent";
    name: string;
    allowWorkflowAdmin: true;
    allowHumanStage?: boolean;
    allowTasksAccept?: boolean;
    allowBriefsDecide?: boolean;
    tokenPermissions?: ReadonlySet<TokenPermission>;
  };

type TaskWriteEngine = {
  noteProjectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<void>;
  dependentTaskIds(taskId: string): string[];
  wakeTasks(taskIds: string[], options?: { deferRemote?: boolean }): Promise<void>;
  drainWaitingSlots(projectId: string, options?: { deferRemote?: boolean }): Promise<void>;
  startWorkflow(
    taskId: string,
    actor: TaskStartActor,
    options?: {
      templateId?: string | null;
      deferRemote?: boolean;
      worktree?: StartWorktree;
      custom?: StartCustomization | null;
      dispatchSource?: DispatchSourceHeaders;
    },
  ): Promise<void>;
};

export type TaskWriteDeps = {
  store: FolioStore;
  engine: TaskWriteEngine;
  storage: AttachmentStorage;
};

export type PreparedTaskCreate = {
  projectId: string;
  row: ReturnType<typeof buildTaskRow>;
  templateId: string | null;
  worktreeColumns: ReturnType<typeof taskWorktreeColumns>;
  rawTemplateId: unknown;
  rawTaskTypeId: unknown;
};

/** Validate and build a task insert payload without touching SQLite. */
export function prepareTaskCreate(
  store: FolioStore,
  actor: TaskWriteActor,
  body: Record<string, unknown>,
  now = new Date().toISOString(),
  options?: { allowCreationWatchIntent?: boolean },
): PreparedTaskCreate {
  rejectRetiredResourceFields(body);
  if (body.creationWatchIntent !== undefined && !options?.allowCreationWatchIntent) {
    throw httpError(400, "bad_field", "agent.session_watch_creation_intent_forbidden");
  }
  const project = resolveTaskProject(store, body.projectId);
  assertProjectActive(project);
  const status = body.status ? parseStatus(body.status, "patch") : undefined;
  const row = buildTaskRow({
    id: newId("tsk"),
    project_id: project.id,
    title: text(body.title, "标题", 1, 160),
    description: text(body.description ?? "", "说明", 0, 20000),
    status,
    owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40),
    reviewer_name: text(body.reviewerName ?? actor.name, "验收人", 1, 40),
    next_action: text(body.nextAction ?? "", "下一步", 0, 500),
    acceptance_criteria: text(body.acceptanceCriteria ?? "", "验收标准", 0, 4000),
    priority: body.priority === undefined ? undefined : priorityForCreate(body.priority),
    created_at: now,
    updated_at: now,
  });
  const taskTypeId = taskTypeForCreate(store, body.taskTypeId);
  const templateId = taskTemplatePreference(store, body.templateId);
  const worktreeColumns = taskWorktreeColumns(body);
  return {
    projectId: project.id,
    row: { ...row, task_type_id: taskTypeId },
    templateId,
    worktreeColumns,
    rawTemplateId: body.templateId,
    rawTaskTypeId: body.taskTypeId,
  };
}

/** Insert a prepared task inside the caller's open SQLite transaction. */
export function insertPreparedTaskInTx(store: FolioStore, actor: TaskWriteActor, prepared: PreparedTaskCreate, now: string): TaskRow {
  const project = store.tasks.getProject(prepared.projectId);
  if (!project) throw httpError(400, "bad_project", "project.not_found");
  assertProjectActive(project);
  const taskTypeId = taskTypeForCreate(store, prepared.rawTaskTypeId);
  const templateId = taskTemplatePreference(store, prepared.rawTemplateId);
  store.tasks.insertTask({
    ...prepared.row,
    task_type_id: taskTypeId,
    template_id: templateId,
    ...prepared.worktreeColumns,
    created_at: now,
    updated_at: now,
  });
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: prepared.row.id,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind: "created",
    body: "建立了任务。",
    created_at: now,
  });
  // Touch only updated_at. Rewriting name and summary would clobber a concurrent project edit.
  store.tasks.touchProject(project.id, now);
  return store.tasks.getTask(prepared.row.id) ?? prepared.row;
}

/** One atomic create: validate, insert the row, record「建立了任务。」, and refresh the project timestamp. */
export function createTask(
  store: FolioStore,
  actor: TaskWriteActor,
  body: Record<string, unknown>,
  options?: { allowCreationWatchIntent?: boolean; beforeInsertInTx?: () => void; beforeReconcileInTx?: (inserted: TaskRow) => void },
): TaskRow {
  const now = new Date().toISOString();
  const prepared = prepareTaskCreate(store, actor, body, now, options);
  return store.transaction(() => {
    options?.beforeInsertInTx?.();
    const inserted = insertPreparedTaskInTx(store, actor, prepared, now);
    options?.beforeReconcileInTx?.(inserted);
    reconcileInboxNotificationTasks(store, [inserted.id], { now });
    return store.tasks.getTask(inserted.id) ?? inserted;
  });
}

export async function updateTask(deps: TaskWriteDeps, actor: TaskWriteActor, id: string, body: Record<string, unknown>): Promise<TaskRow> {
  rejectRetiredResourceFields(body);
  const { store, engine } = deps;
  if (body.projectId !== undefined && !store.tasks.getProject(text(body.projectId, "项目", 1, 80))) {
    throw httpError(400, "bad_project", "project.not_found");
  }
  if (body.keepBoundWorkflow !== undefined && typeof body.keepBoundWorkflow !== "boolean") {
    throw httpError(400, "bad_field", "stage_config.workflow_flag_boolean", { key: "keepBoundWorkflow" });
  }
  const now = new Date().toISOString();
  let previousProjectId = "";
  let previousStatus = "";
  const saved = store.transaction(() => {
    const current = requireTask(store, id);
    previousStatus = current.status;
    const templatePatch = taskTemplatePreferencePatch(store, current, body);
    assertWorktreePreferenceEditable(current, store.workflow.taskHasStages(current.id), body);
    assertTaskNotClosed(current);
    const nextProjectId = body.projectId === undefined ? undefined : text(body.projectId, "项目", 1, 80);
    const hasStages = store.workflow.taskHasStages(current.id);
    const projectChanged = nextProjectId !== undefined && nextProjectId !== current.project_id;
    if (projectChanged && nextProjectId !== undefined) {
      const targetProject = store.tasks.getProject(nextProjectId);
      if (!targetProject) throw httpError(400, "bad_project", "project.not_found");
      assertProjectActive(targetProject);
    }
    if (hasStages && projectChanged && body.keepBoundWorkflow !== true) {
      throw httpError(409, "workflow_project_locked", "workflow.project_locked");
    }
    if (projectChanged && nextProjectId !== undefined) {
      assertProjectMoveAllowedInTx(store, current, nextProjectId, {
        kind: actor.kind,
        permissions: actor.permissionSet,
      });
    }
    if (body.status !== undefined) {
      const nextStatus = parseStatus(body.status, "patch");
      if (actor.kind === "agent" && actor.permissionSet && !hasStages && current.status === "awaiting_review" && nextStatus !== "awaiting_review") {
        requirePermissionSet(actor.permissionSet, "tasks:accept");
      }
    }
    const priority = priorityForPatch(body.priority);
    const taskTypeId = taskTypeForPatch(store, current.task_type_id ?? null, body.taskTypeId);
    previousProjectId = current.project_id;
    if ((body.status === "done" || body.status === "awaiting_review") && store.workflow.taskHasStages(current.id)) {
      throw httpError(409, "workflow_managed", "task_event.workflow_status_managed");
    }
    if (
      body.status !== undefined &&
      store.workflow.taskHasStages(current.id) &&
      (current.status === "done" || current.workflow_state === "completed") &&
      body.status !== current.status
    ) {
      throw httpError(409, "workflow_managed", "task_event.workflow_status_completed");
    }
    if (hasStages && projectChanged) freezeBoundExecutionEnv(store, current, nextProjectId ?? current.project_id, now);
    const patch = {
      ...templatePatch,
      ...taskWorktreeColumns(body),
      ...(priority === undefined ? {} : { priority }),
      ...(taskTypeId === undefined ? {} : { task_type_id: taskTypeId }),
      ...(nextProjectId === undefined ? {} : { project_id: nextProjectId }),
      ...(body.title === undefined ? {} : { title: text(body.title, "标题", 1, 160) }),
      ...(body.description === undefined ? {} : { description: text(body.description, "说明", 0, 20000) }),
      ...(body.status === undefined ? {} : { status: parseStatus(body.status, "patch") }),
      ...(body.ownerName === undefined ? {} : { owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40) }),
      ...(body.reviewerName === undefined ? {} : { reviewer_name: text(body.reviewerName, "验收人", 1, 40) }),
      ...(body.nextAction === undefined ? {} : { next_action: text(body.nextAction, "下一步", 0, 500) }),
      ...(body.acceptanceCriteria === undefined ? {} : { acceptance_criteria: text(body.acceptanceCriteria, "验收标准", 0, 4000) }),
      updated_at: now,
    };
    store.tasks.updateTask(current.id, patch);
    if (hasStages && projectChanged) {
      const project = nextProjectId ? store.tasks.getProject(nextProjectId) : null;
      record(store, current.id, actor, "project_moved", `仅将所属项目调整为「${project?.name ?? nextProjectId}」，已绑定的阶段与执行环境未变更。`);
      const before = Object.fromEntries(Object.entries(current));
      const otherChanged = Object.entries(patch).some(([key, value]) => key !== "project_id" && key !== "updated_at" && before[key] !== value);
      if (otherChanged) record(store, current.id, actor, "updated", "更新了任务。");
    } else {
      record(store, current.id, actor, "updated", "更新了任务。");
    }
    const doneChanged = !hasStages && patch.status !== undefined && (current.status === "done") !== (patch.status === "done");
    reconcileInboxNotificationTasks(store, [current.id], { includeDependents: doneChanged, now });
    return store.tasks.getTask(current.id) ?? current;
  });
  if (saved.project_id !== previousProjectId) {
    await engine.noteProjectMove(saved.id, previousProjectId, saved.project_id);
  } else if ((previousStatus === "blocked") !== (saved.status === "blocked")) {
    const activeRun = saved.current_run_id ? store.runs.getStageRun(saved.current_run_id) : null;
    if (activeRun?.resource_resume_json) {
      await engine.drainWaitingSlots(saved.project_id, { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] slot", error instanceof Error ? error.name : "error");
      });
    }
  }
  return store.tasks.getTask(saved.id) ?? saved;
}

/** Freeze the old project's inherited environment onto the task and its stages before a bound task moves. */
function freezeBoundExecutionEnv(store: FolioStore, task: TaskRow, nextProjectId: string, at: string): void {
  const project = store.tasks.getProject(task.project_id);
  const nextProject = store.tasks.getProject(nextProjectId);
  const missing = new Set<string>();
  const stagePatches: Array<{ id: string; patch: { connection_id?: string; cwd?: string; updated_at: string } }> = [];
  for (const stage of store.workflow.listTaskStages(task.id)) {
    if (stage.kind !== "agent") continue;
    const patch: { connection_id?: string; cwd?: string; updated_at: string } = { updated_at: at };
    if (stage.connection_id == null) {
      const source = (project?.default_connection_id ?? "").trim();
      const destination = (nextProject?.default_connection_id ?? "").trim();
      if (!source && destination) missing.add("connectionId");
      else if (project?.default_connection_id) patch.connection_id = project.default_connection_id;
    }
    if (!stage.cwd) {
      const source = (project?.default_cwd ?? "").trim();
      const destination = (nextProject?.default_cwd ?? "").trim();
      if (!source && destination) missing.add("cwd");
      else if (project?.default_cwd) patch.cwd = project.default_cwd;
    }
    if (patch.connection_id !== undefined || patch.cwd !== undefined) stagePatches.push({ id: stage.id, patch });
  }
  if (task.worktree_base == null) {
    const source = (project?.worktree_base ?? "").trim();
    const destination = (nextProject?.worktree_base ?? "").trim();
    if (!source && destination) missing.add("worktreeBase");
  }
  if (missing.size > 0) {
    throw httpError(409, "workflow_project_env_unpreservable", "workflow.project_env_unpreservable", { fields: [...missing].join(", ") });
  }
  for (const { id, patch } of stagePatches) store.workflow.patchTaskStageEnv(id, patch);
  const taskPatch: { worktree_enabled?: number; worktree_base?: string; worktree_frozen: number; updated_at: string } = { worktree_frozen: 1, updated_at: at };
  if (task.worktree_enabled === null) taskPatch.worktree_enabled = project?.worktree_enabled ?? 1;
  if (task.worktree_base == null && project?.worktree_base) taskPatch.worktree_base = project.worktree_base;
  if (task.worktree_frozen === 0 || taskPatch.worktree_enabled !== undefined || taskPatch.worktree_base !== undefined) {
    store.tasks.updateTask(task.id, taskPatch);
  }
}

export async function deleteTask(deps: TaskWriteDeps, id: string): Promise<void> {
  const current = requireTask(deps.store, id);
  const dependents = deps.engine.dependentTaskIds(current.id);
  const projectId = current.project_id;
  deps.store.tasks.deleteTask(current.id);
  schedulePendingAttachmentDeleteDrain(deps.store.collaboration, deps.storage);
  await deps.engine.wakeTasks(dependents, { deferRemote: true }).catch((error: unknown) => {
    console.error("[folio] wake", error instanceof Error ? error.name : "error");
  });
  await deps.engine.drainWaitingSlots(projectId, { deferRemote: true }).catch((error: unknown) => {
    console.error("[folio] slot", error instanceof Error ? error.name : "error");
  });
}

export async function startTask(
  deps: TaskWriteDeps,
  actor: TaskStartActor,
  taskId: string,
  body: Record<string, unknown> = {},
  options?: { allowCustom?: boolean; dispatchSource?: DispatchSourceHeaders },
): Promise<TaskRow> {
  rejectRetiredResourceFields(body);
  const task = requireTask(deps.store, taskId);
  await deps.engine.startWorkflow(task.id, actor, {
    templateId: optionalTaskTemplateId(body.templateId),
    deferRemote: true,
    worktree: startWorktreeFromBody(body),
    ...(options?.allowCustom ? { custom: parseStartCustomization(body) } : {}),
    ...(options?.dispatchSource ? { dispatchSource: options.dispatchSource } : {}),
  });
  return deps.store.tasks.getTask(task.id) ?? task;
}

function requireTask(store: FolioStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}

function record(store: FolioStore, taskId: string, actor: TaskWriteActor, kind: string, body: string): void {
  store.collaboration.insertActivity({
    id: newId("act"),
    task_id: taskId,
    actor_type: actor.kind,
    actor_name: actor.name,
    kind,
    body,
    created_at: new Date().toISOString(),
  });
}
