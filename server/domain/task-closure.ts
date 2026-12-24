import type { TaskRow } from "../store/tasks.js";
import { httpError } from "../errors.js";

export function isTaskClosed(task: Pick<TaskRow, "status" | "workflow_state">): boolean {
  return task.status === "closed" || task.workflow_state === "closed";
}

export function assertTaskNotClosed(task: TaskRow): void {
  if (isTaskClosed(task)) throw httpError(409, "task_closed", "task_event.closed");
}
