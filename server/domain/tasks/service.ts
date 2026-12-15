import { newId } from "../../crypto.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { resolveTaskProject } from "../../default-project.js";
import { httpError } from "../../errors.js";
import { parseStatus, text } from "../../http/validate.js";
import { priorityForCreate, priorityForPatch } from "../../priority.js";
import { assertWorktreePreferenceEditable, startWorktreeFromBody, taskWorktreeColumns, type StartWorktree } from "../../project-fields.js";
import { schedulePendingAttachmentDeleteDrain, type AttachmentStorage } from "../../storage/attachments.js";
import { parseStartCustomization } from "../../workflow-patch-parse.js";
import { assertTaskNotClosed } from "../task-closure.js";
import type { StartCustomization } from "../task-workflow.js";
import { optionalTaskTemplateId, taskTemplatePreference, taskTemplatePreferencePatch } from "../templates/preference.js";
import { buildTaskRow } from "./factory.js";

export type TaskWriteActor = {
  kind: "human" | "agent";
  name: string;
};

/** Start keeps the caller's workflow authority. An agent is not granted allowWorkflowAdmin here. */
export type TaskStartActor =
  | { kind: "human"; name: string }
  | { kind: "agent"; name: string; allowWorkflowAdmin: true };

type TaskWriteEngine = {
  noteProjectMove(taskId: string, fromProjectId: string, toProjectId: string): Promise<void>;
  dependentTaskIds(taskId: string): string[];
  wakeTasks(taskIds: string[]): Promise<void>;
  drainWaitingSlots(projectId: string): Promise<void>;
  startWorkflow(
    taskId: string,
    actor: TaskStartActor,
    options?: {
      templateId?: string | null;
      deferRemote?: boolean;
      worktree?: StartWorktree;
      custom?: StartCustomization | null;
    },
  ): Promise<void>;
};

export type TaskWriteDeps = {
  store: FolioStore;
  engine: TaskWriteEngine;
  storage: AttachmentStorage;
};

/** One atomic create: validate, insert the row, record「建立了任务。」, and refresh the project timestamp. */
export function createTask(store: FolioStore, actor: TaskWriteActor, body: Record<string, unknown>): TaskRow {
  const project = resolveTaskProject(store, body.projectId);
  const status = body.status ? parseStatus(body.status, "patch") : undefined;
  const now = new Date().toISOString();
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
  store.transaction(() => {
    store.tasks.insertTask({
      ...row,
      template_id: taskTemplatePreference(store, body.templateId),
      ...taskWorktreeColumns(body),
    });
    store.collaboration.insertActivity({
      id: newId("act"),
      task_id: row.id,
      actor_type: actor.kind,
      actor_name: actor.name,
      kind: "created",
      body: "建立了任务。",
      created_at: now,
    });
    // Touch only updated_at. Rewriting name and summary would clobber a concurrent project edit.
    store.tasks.touchProject(project.id, now);
  });
  return store.tasks.getTask(row.id) ?? row;
}

export async function updateTask(deps: TaskWriteDeps, actor: TaskWriteActor, id: string, body: Record<string, unknown>): Promise<TaskRow> {
  const { store, engine } = deps;
  if (body.projectId !== undefined && !store.tasks.getProject(text(body.projectId, "项目", 1, 80))) {
    throw httpError(400, "bad_project", "project.not_found");
  }
  const now = new Date().toISOString();
  let previousProjectId = "";
  const saved = store.transaction(() => {
    const current = requireTask(store, id);
    const templatePatch = taskTemplatePreferencePatch(store, current, body);
    assertWorktreePreferenceEditable(current, store.workflow.taskHasStages(current.id), body);
    assertTaskNotClosed(current);
    if (body.status !== undefined) parseStatus(body.status, "patch");
    const priority = priorityForPatch(body.priority);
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
    store.tasks.updateTask(current.id, {
      ...templatePatch,
      ...taskWorktreeColumns(body),
      ...(priority === undefined ? {} : { priority }),
      ...(body.projectId === undefined ? {} : { project_id: text(body.projectId, "项目", 1, 80) }),
      ...(body.title === undefined ? {} : { title: text(body.title, "标题", 1, 160) }),
      ...(body.description === undefined ? {} : { description: text(body.description, "说明", 0, 20000) }),
      ...(body.status === undefined ? {} : { status: parseStatus(body.status, "patch") }),
      ...(body.ownerName === undefined ? {} : { owner_name: text(body.ownerName ?? actor.name, "负责人", 1, 40) }),
      ...(body.reviewerName === undefined ? {} : { reviewer_name: text(body.reviewerName, "验收人", 1, 40) }),
      ...(body.nextAction === undefined ? {} : { next_action: text(body.nextAction, "下一步", 0, 500) }),
      ...(body.acceptanceCriteria === undefined ? {} : { acceptance_criteria: text(body.acceptanceCriteria, "验收标准", 0, 4000) }),
      updated_at: now,
    });
    record(store, current.id, actor, "updated", "更新了任务。");
    return store.tasks.getTask(current.id) ?? current;
  });
  if (saved.project_id !== previousProjectId) await engine.noteProjectMove(saved.id, previousProjectId, saved.project_id);
  return store.tasks.getTask(saved.id) ?? saved;
}

export async function deleteTask(deps: TaskWriteDeps, id: string): Promise<void> {
  const current = requireTask(deps.store, id);
  const dependents = deps.engine.dependentTaskIds(current.id);
  const projectId = current.project_id;
  deps.store.tasks.deleteTask(current.id);
  schedulePendingAttachmentDeleteDrain(deps.store.collaboration, deps.storage);
  await deps.engine.wakeTasks(dependents);
  await deps.engine.drainWaitingSlots(projectId);
}

export async function startTask(
  deps: TaskWriteDeps,
  actor: TaskStartActor,
  taskId: string,
  body: Record<string, unknown> = {},
  options?: { allowCustom?: boolean },
): Promise<TaskRow> {
  const task = requireTask(deps.store, taskId);
  await deps.engine.startWorkflow(task.id, actor, {
    templateId: optionalTaskTemplateId(body.templateId),
    worktree: startWorktreeFromBody(body),
    ...(options?.allowCustom ? { custom: parseStartCustomization(body) } : {}),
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
