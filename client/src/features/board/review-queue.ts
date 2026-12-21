import type { TaskDto } from "@shared/dto/task";
import type { InboxAfterAction } from "@/lib/inbox-preference";

export type BoardReviewRow = {
  taskId: string;
  title: string;
  handled: boolean;
  departed: boolean;
};

export type BoardReviewSession = {
  rows: BoardReviewRow[];
  selectedId: string | null;
};

export function freezeBoardReview(
  awaitingTasks: ReadonlyArray<Pick<TaskDto, "id" | "title">>,
  selectedId: string,
): BoardReviewSession {
  const seen = new Set<string>();
  const rows: BoardReviewRow[] = [];
  for (const task of awaitingTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    rows.push({ taskId: task.id, title: task.title, handled: false, departed: false });
  }
  return { rows, selectedId };
}

export function selectBoardReviewTask(session: BoardReviewSession, taskId: string): BoardReviewSession {
  return {
    rows: session.rows.filter((row) => !row.handled || row.taskId === taskId),
    selectedId: taskId,
  };
}

export function markBoardReviewDeparted(session: BoardReviewSession, taskId: string): BoardReviewSession {
  const index = session.rows.findIndex((row) => row.taskId === taskId);
  if (index < 0 || session.rows[index]!.departed) return session;
  return {
    ...session,
    rows: session.rows.map((row, i) => (i === index ? { ...row, departed: true } : row)),
  };
}

export function nextUnhandledReview(rows: ReadonlyArray<BoardReviewRow>, fromId: string): string | null {
  const index = rows.findIndex((row) => row.taskId === fromId);
  const later = rows.slice(index + 1).find((row) => !row.handled && !row.departed);
  if (later) return later.taskId;
  const earlier = rows.find((row) => row.taskId !== fromId && !row.handled && !row.departed);
  return earlier?.taskId ?? null;
}

export function boardReviewNextTarget(session: BoardReviewSession, taskId: string | null): string | null {
  if (!taskId) return null;
  const index = session.rows.findIndex((row) => row.taskId === taskId);
  if (index < 0) return null;
  const current = session.rows[index]!;
  if (current.handled) return nextUnhandledReview(session.rows, taskId);
  return session.rows[index + 1]?.taskId ?? null;
}

export function completeBoardReviewItem(
  session: BoardReviewSession,
  taskId: string,
  mode: InboxAfterAction,
): { session: BoardReviewSession; nextId: string | null } {
  if (mode === "stay") {
    return {
      nextId: null,
      session: {
        selectedId: taskId,
        rows: session.rows.map((row) => (row.taskId === taskId ? { ...row, handled: true, departed: true } : row)),
      },
    };
  }
  const nextId = nextUnhandledReview(session.rows, taskId);
  return {
    nextId,
    session: {
      rows: session.rows.filter((row) => row.taskId !== taskId),
      selectedId: nextId,
    },
  };
}

export function reopenBoardReviewTask(
  session: BoardReviewSession,
  row: Pick<BoardReviewRow, "taskId" | "title">,
): BoardReviewSession {
  const existing = session.rows.some((item) => item.taskId === row.taskId);
  return {
    rows: existing
      ? session.rows.map((item) => (item.taskId === row.taskId ? { ...item, title: row.title, handled: true, departed: true } : item))
      : [...session.rows, { taskId: row.taskId, title: row.title, handled: true, departed: true }],
    selectedId: row.taskId,
  };
}

export function boardReviewPosition(
  session: BoardReviewSession,
  taskId: string | null,
): { index: number; total: number } | null {
  if (!taskId) return null;
  const index = session.rows.findIndex((row) => row.taskId === taskId);
  if (index < 0) return null;
  return { index: index + 1, total: session.rows.length };
}
