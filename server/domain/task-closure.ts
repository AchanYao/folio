import type { TaskRow } from "../store/tasks.js";
import { HttpError } from "../errors.js";

export function isTaskClosed(task: TaskRow): boolean {
  return task.status === "closed" || task.workflow_state === "closed";
}

export function assertTaskNotClosed(task: TaskRow): void {
  if (isTaskClosed(task)) throw new HttpError(409, "task_closed", "任务已关闭，不能再推进或编辑。", undefined,
    "This task is closed and can no longer be advanced or edited.");
}
