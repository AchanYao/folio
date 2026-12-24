import type { InboxItemDto } from "@shared/dto/inbox";

export const AUTO_NEXT_ACTION_GUARD_MS = 500;
export const INBOX_LEAVING_ACTIONS: Record<string, true> = {
  approve: true, reject: true, accept: true, close: true, cancel: true, snooze: true,
};

export type InboxSort = "priority" | "waiting" | "impact";
type InboxAfterAction = "stay" | "auto_next";

type InboxSessionRow = {
  item: InboxItemDto;
  handled: boolean;
  departed: boolean;
  handledKey?: string;
};

export type InboxSession = {
  rows: InboxSessionRow[];
  pending: InboxItemDto[];
  selectedId: string | null;
  priorityOrder: string[];
};

export function inboxItemFingerprint(item: InboxItemDto): string {
  return JSON.stringify([
    item.reason,
    item.currentStageId ?? "",
    item.currentRunId ?? "",
    item.workflowState,
    item.briefSummary?.id ?? "",
    item.briefSummary?.latestRev ?? "",
    item.timeout?.runId ?? "",
    item.timeout?.escalatedAt ?? "",
    item.rejectRisk?.parked ? "1" : "0",
    item.waitingSince ?? "",
  ]);
}

function reconcileInboxRow(prev: InboxSessionRow, next: InboxItemDto): { row: InboxSessionRow; reopened: boolean } {
  if (prev.handled) {
    const prevKey = prev.handledKey ?? inboxItemFingerprint(prev.item);
    if (inboxItemFingerprint(next) !== prevKey) {
      return { row: { item: next, handled: false, departed: false }, reopened: true };
    }
    return { row: { ...prev, item: next, departed: true }, reopened: false };
  }
  return { row: { ...prev, item: next, departed: false }, reopened: false };
}

export function sortInbox(items: InboxItemDto[], sort: InboxSort): InboxItemDto[] {
  if (sort === "waiting") {
    return [...items].sort((a, b) => {
      const first = Date.parse(a.waitingSince || a.updatedAt);
      const second = Date.parse(b.waitingSince || b.updatedAt);
      return (Number.isNaN(first) ? Infinity : first) - (Number.isNaN(second) ? Infinity : second) || 0;
    });
  }
  if (sort === "impact") return [...items].sort((a, b) => b.blockedDependentsCount - a.blockedDependentsCount);
  return items;
}

export function freezeInbox(visible: InboxItemDto[], serverOrder: InboxItemDto[], selectedId: string): InboxSession {
  const visibleIds = new Set(visible.map((item) => item.taskId));
  return {
    rows: visible.map((item) => ({ item, handled: false, departed: false })),
    pending: [],
    selectedId,
    priorityOrder: serverOrder.map((item) => item.taskId).filter((id) => visibleIds.has(id)),
  };
}

export function applyLiveInbox(
  session: InboxSession,
  live: InboxItemDto[],
): { session: InboxSession; selectedDeparted: boolean; selectedReentered: boolean } {
  const liveById = new Map(live.map((item) => [item.taskId, item]));
  let selectedReentered = false;
  const rows = session.rows.map((row) => {
    const next = liveById.get(row.item.taskId);
    if (!next) return { ...row, departed: true };
    const reconciled = reconcileInboxRow(row, next);
    if (reconciled.reopened && row.item.taskId === session.selectedId) selectedReentered = true;
    return reconciled.row;
  });
  const known = new Set(rows.map((row) => row.item.taskId));
  const pending = live.filter((item) => !known.has(item.taskId));
  const selected = session.selectedId ? rows.find((row) => row.item.taskId === session.selectedId) : undefined;
  const selectedDeparted = Boolean(selected && selected.departed && !selected.handled);
  return { session: { ...session, rows, pending }, selectedDeparted, selectedReentered };
}

export function selectInboxTask(session: InboxSession, taskId: string): InboxSession {
  return {
    ...session,
    rows: session.rows.filter((row) => !row.handled || row.item.taskId === taskId),
    selectedId: taskId,
  };
}

export function resortInbox(session: InboxSession, sort: InboxSort, live: InboxItemDto[]): InboxSession {
  const byId = new Map(session.rows.map((row) => [row.item.taskId, row]));
  const liveById = new Map(live.map((item) => [item.taskId, item]));
  const currentItems = [...byId.values()].map((row) => liveById.get(row.item.taskId) ?? row.item);
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!byId.has(id) || seen.has(id)) return;
    seen.add(id);
    orderedIds.push(id);
  };
  let priorityOrder = session.priorityOrder;
  if (sort === "priority") {
    for (const item of live) push(item.taskId);
    for (const id of session.priorityOrder) push(id);
    for (const id of byId.keys()) push(id);
    priorityOrder = orderedIds;
  } else {
    for (const item of sortInbox(currentItems, sort)) push(item.taskId);
    for (const id of byId.keys()) push(id);
  }
  return {
    ...session,
    priorityOrder,
    rows: orderedIds.map((id) => {
      const row = byId.get(id)!;
      const next = liveById.get(id);
      return next ? reconcileInboxRow(row, next).row : row;
    }),
  };
}

export function mergeInboxPending(session: InboxSession, live: InboxItemDto[], sort: InboxSort): InboxSession {
  const flags = new Map(session.rows.map((row) => [row.item.taskId, row]));
  const rows = sortInbox(live, sort).map((item) => {
    const prev = flags.get(item.taskId);
    if (!prev) return { item, handled: false, departed: false };
    return reconcileInboxRow(prev, item).row;
  }).filter((row) => !row.handled || row.item.taskId === session.selectedId);
  return {
    ...session,
    rows,
    pending: [],
    priorityOrder: live.map((item) => item.taskId),
  };
}

export function nextUnhandled(rows: InboxSessionRow[], fromId: string): string | null {
  const index = rows.findIndex((row) => row.item.taskId === fromId);
  const later = rows.slice(index + 1).find((row) => !row.handled && !row.departed);
  if (later) return later.item.taskId;
  const earlier = rows.find((row) => row.item.taskId !== fromId && !row.handled && !row.departed);
  return earlier?.item.taskId ?? null;
}

export function completeInboxItem(
  session: InboxSession,
  taskId: string,
  mode: InboxAfterAction,
  actedFingerprint?: string,
): { session: InboxSession; nextId: string | null } {
  if (mode === "stay") {
    return {
      nextId: null,
      session: {
        ...session,
        selectedId: taskId,
        rows: session.rows.map((row) => row.item.taskId === taskId
          ? { ...row, handled: true, departed: true, handledKey: actedFingerprint ?? inboxItemFingerprint(row.item) }
          : row),
      },
    };
  }
  const nextId = nextUnhandled(session.rows, taskId);
  return {
    nextId,
    session: {
      ...session,
      rows: session.rows.filter((row) => row.item.taskId !== taskId),
      selectedId: nextId,
    },
  };
}

export function reopenInboxTask(session: InboxSession, item: InboxItemDto, handledKey?: string): InboxSession {
  const existing = session.rows.some((row) => row.item.taskId === item.taskId);
  const key = handledKey ?? inboxItemFingerprint(item);
  return {
    ...session,
    rows: existing
      ? session.rows.map((row) => row.item.taskId === item.taskId ? { ...row, item, handled: true, departed: true, handledKey: key } : row)
      : [...session.rows, { item, handled: true, departed: true, handledKey: key }],
    selectedId: item.taskId,
  };
}

export function inboxPosition(session: InboxSession, taskId: string | null): { index: number; total: number } | null {
  if (!taskId) return null;
  const index = session.rows.findIndex((row) => row.item.taskId === taskId);
  if (index < 0) return null;
  return { index: index + 1, total: session.rows.length };
}
