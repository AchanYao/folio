import { newId } from "../../crypto.js";
import type { DeskStore, TaskRow } from "../../db.js";
import { resolveTaskProject } from "../../default-project.js";
import { parseStatus, text } from "../../http/validate.js";
import { priorityForCreate } from "../../priority.js";
import { taskWorktreeColumns } from "../../project-fields.js";
import { taskTemplatePreference } from "../templates/preference.js";
import { buildTaskRow } from "./factory.js";

export type TaskCreateActor = {
  kind: "human" | "agent";
  name: string;
};

/** One atomic create: validate, insert the row, record「建立了任务。」, and refresh the project timestamp. */
export function createTask(store: DeskStore, actor: TaskCreateActor, body: Record<string, unknown>): TaskRow {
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
    store.insertTask({
      ...row,
      template_id: taskTemplatePreference(store, body.templateId),
      ...taskWorktreeColumns(body),
    });
    store.insertActivity({
      id: newId("act"),
      task_id: row.id,
      actor_type: actor.kind,
      actor_name: actor.name,
      kind: "created",
      body: "建立了任务。",
      created_at: now,
    });
    // Touch only updated_at. Rewriting name and summary would clobber a concurrent project edit.
    store.touchProject(project.id, now);
  });
  return store.getTask(row.id) ?? row;
}
