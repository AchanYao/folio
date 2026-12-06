export const FINISHED_BOARD_PREVIEW_LIMIT = 5;

export type FinishedTask = {
  id: string;
  status: string;
  updatedAt: string;
  completedAt: string | null;
  closedAt: string | null;
};

// A blank finish time stays behind every recorded one, so editing an old task cannot pose as a new completion.
export function finishedAt(task: FinishedTask): string | null {
  if (task.status !== "done" && task.status !== "closed") return null;
  const raw = task.status === "done" ? task.completedAt : task.closedAt;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export function compareFinishedDesc(a: FinishedTask, b: FinishedTask): number {
  const left = finishedAt(a);
  const right = finishedAt(b);
  if (left && !right) return -1;
  if (!left && right) return 1;
  if (left && right && left !== right) return right.localeCompare(left);
  if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
  return b.id.localeCompare(a.id);
}
