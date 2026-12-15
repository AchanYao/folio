import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";

export function optionalTaskTemplateId(value: unknown): string | null {
  return value == null || value === "" ? null : text(value, "模板", 1, 80);
}

export function taskTemplatePreference(store: FolioStore, value: unknown): string | null {
  const id = optionalTaskTemplateId(value);
  if (id) store.workflow.requireTaskTemplate(id);
  return id;
}

export function taskTemplatePreferencePatch(store: FolioStore, task: TaskRow, body: Record<string, unknown>): { template_id?: string | null } {
  if (body.templateId === undefined) return {};
  if (task.closed_at || task.status === "closed" || task.status === "done" || task.workflow_state !== "idle" || store.workflow.taskHasStages(task.id)) {
    throw httpError(409, "already_bound", "template.preference_locked");
  }
  return { template_id: taskTemplatePreference(store, body.templateId) };
}
