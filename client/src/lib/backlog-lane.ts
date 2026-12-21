import type { TaskDto } from "@shared/dto/task";

export const BACKLOG_PROJECT_FOLD_THRESHOLD = 5;
export const BACKLOG_BOARD_PREVIEW_LIMIT = 10;

export type BacklogProjectGroupEntry = {
  kind: "project_group";
  projectId: string;
  projectName: string;
  count: number;
  leadTask: TaskDto;
  waitingCount: number;
};

export type BacklogBoardEntry =
  | { kind: "task"; task: TaskDto }
  | BacklogProjectGroupEntry;

export function partitionBacklogBoard(
  ordered: TaskDto[],
  opts: { singleProject: boolean; foldThreshold?: number; previewLimit?: number },
): { entries: BacklogBoardEntry[]; hiddenCount: number } {
  const foldThreshold = opts.foldThreshold ?? BACKLOG_PROJECT_FOLD_THRESHOLD;
  const previewLimit = opts.previewLimit ?? BACKLOG_BOARD_PREVIEW_LIMIT;

  if (ordered.length === 0) return { entries: [], hiddenCount: 0 };

  if (opts.singleProject) {
    const visible = ordered.slice(0, previewLimit);
    return {
      entries: visible.map((task) => ({ kind: "task", task })),
      hiddenCount: Math.max(0, ordered.length - visible.length),
    };
  }

  const stats = new Map<string, { count: number; waitingCount: number; leadTask: TaskDto }>();
  for (const task of ordered) {
    const current = stats.get(task.projectId);
    const waiting = task.workflowState === "waiting_dependencies" ? 1 : 0;
    if (current) {
      current.count += 1;
      current.waitingCount += waiting;
    } else {
      stats.set(task.projectId, { count: 1, waitingCount: waiting, leadTask: task });
    }
  }

  const entries: BacklogBoardEntry[] = [];
  const emittedGroups = new Set<string>();
  let ordinaryCount = 0;
  let hiddenCount = 0;

  for (const task of ordered) {
    const group = stats.get(task.projectId);
    if (group && group.count >= foldThreshold) {
      if (!emittedGroups.has(task.projectId)) {
        emittedGroups.add(task.projectId);
        entries.push({
          kind: "project_group",
          projectId: task.projectId,
          projectName: group.leadTask.projectName,
          count: group.count,
          leadTask: group.leadTask,
          waitingCount: group.waitingCount,
        });
      }
      continue;
    }

    if (ordinaryCount < previewLimit) {
      ordinaryCount += 1;
      entries.push({ kind: "task", task });
    } else {
      hiddenCount += 1;
    }
  }

  return { entries, hiddenCount };
}
