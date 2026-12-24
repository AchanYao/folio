import type { TaskDto } from "@shared/dto/task";
import type { InboxAfterAction } from "@/lib/inbox-preference";

export type BoardReviewRow = {
  taskId: string;
  title: string;
  handled: boolean;
  departed: boolean;
  handledKey?: string;
  settledKey?: string;
};

export type BoardReviewSession = {
  rows: BoardReviewRow[];
  selectedId: string | null;
};

export type BoardReviewRoundSnapshot = {
  task: Pick<TaskDto, "currentStageId" | "currentRunId" | "workflowState" | "updatedAt">;
  activeBrief?: { id: string; latestRev: number; status: string } | null;
};

export function boardReviewRoundKey(payload: BoardReviewRoundSnapshot): string {
  const stageId = payload.task.currentStageId ?? "";
  const runId = payload.task.currentRunId ?? "";
  const brief = payload.activeBrief?.status === "pending_review" ? payload.activeBrief : null;
  const briefId = brief?.id ?? "";
  const briefRev = brief ? String(brief.latestRev) : "";
  const fallbackUpdatedAt = !stageId && !runId && !brief ? (payload.task.updatedAt ?? "") : "";
  return JSON.stringify([stageId, runId, payload.task.workflowState, briefId, briefRev, fallbackUpdatedAt]);
}

export function applyFreshBoardReview(
  session: BoardReviewSession,
  taskId: string,
  payload: BoardReviewRoundSnapshot & { task: Pick<TaskDto, "title" | "status"> },
): BoardReviewSession {
  const index = session.rows.findIndex((item) => item.taskId === taskId);
  if (index < 0) return session;
  const row = session.rows[index]!;
  if (payload.task.status !== "awaiting_review") {
    if (row.handled || row.departed) return session;
    return markBoardReviewDeparted(session, taskId);
  }
  if (row.handled) {
    if (row.handledKey === undefined && row.settledKey === undefined) return session;
    const nextKey = boardReviewRoundKey(payload);
    if (nextKey !== row.handledKey && nextKey !== row.settledKey) {
      const nextRow: BoardReviewRow = {
        taskId: row.taskId,
        title: payload.task.title,
        handled: false,
        departed: false,
      };
      return {
        ...session,
        rows: session.rows.map((item, i) => (i === index ? nextRow : item)),
      };
    }
    return session;
  }
  if (row.departed) {
    return {
      ...session,
      rows: session.rows.map((item, i) => (i === index ? { ...item, title: payload.task.title, departed: false } : item)),
    };
  }
  return session;
}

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
  keys?: { handledKey?: string; settledKey?: string },
): { session: BoardReviewSession; nextId: string | null } {
  if (mode === "stay") {
    return {
      nextId: null,
      session: {
        selectedId: taskId,
        rows: session.rows.map((row) => {
          if (row.taskId !== taskId) return row;
          const next: BoardReviewRow = { ...row, handled: true, departed: true };
          if (keys?.handledKey !== undefined) next.handledKey = keys.handledKey;
          else delete next.handledKey;
          if (keys?.settledKey !== undefined) next.settledKey = keys.settledKey;
          else delete next.settledKey;
          return next;
        }),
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
  row: Pick<BoardReviewRow, "taskId" | "title" | "handledKey" | "settledKey">,
): BoardReviewSession {
  const existing = session.rows.some((item) => item.taskId === row.taskId);
  const makeRow = (base?: BoardReviewRow): BoardReviewRow => {
    const next: BoardReviewRow = {
      ...(base ?? { taskId: row.taskId, title: row.title, handled: true, departed: true }),
      title: row.title,
      handled: true,
      departed: true,
    };
    if (row.handledKey !== undefined) next.handledKey = row.handledKey;
    else delete next.handledKey;
    if (row.settledKey !== undefined) next.settledKey = row.settledKey;
    else delete next.settledKey;
    return next;
  };
  return {
    rows: existing
      ? session.rows.map((item) => (item.taskId === row.taskId ? makeRow(item) : item))
      : [...session.rows, makeRow()],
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
