import type { DeskStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { HttpError } from "../../errors.js";
import { text } from "../../http/validate.js";

export function optionalTaskTemplateId(value: unknown): string | null {
  return value == null || value === "" ? null : text(value, "模板", 1, 80);
}

export function taskTemplatePreference(store: DeskStore, value: unknown): string | null {
  const id = optionalTaskTemplateId(value);
  if (id) store.workflow.requireTaskTemplate(id);
  return id;
}

export function taskTemplatePreferencePatch(store: DeskStore, task: TaskRow, body: Record<string, unknown>): { template_id?: string | null } {
  if (body.templateId === undefined) return {};
  if (task.closed_at || task.status === "closed" || task.status === "done" || task.workflow_state !== "idle" || store.workflow.taskHasStages(task.id)) {
    throw new HttpError(409, "already_bound", "只有尚未绑定流程且未完成或关闭的任务才能修改模板偏好。", undefined,
      "Only open, unfinished tasks that have not bound a workflow can change their template preference.");
  }
  return { template_id: taskTemplatePreference(store, body.templateId) };
}
