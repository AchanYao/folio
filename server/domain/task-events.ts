import Database from "better-sqlite3";
import { redactSensitiveText } from "../redact.js";

export const TASK_EVENT_TYPES = [
  "task.status_changed",
  "workflow.state_changed",
  "stage.entered",
  "stage.delivered",
  "stage.rejected",
  "workflow.completed",
  "task.closed",
] as const;

export type TaskEventType = (typeof TASK_EVENT_TYPES)[number];

export const STAGE_WAIT_EVENT_TYPES = [
  "stage.delivered",
  "stage.entered",
  "stage.rejected",
  "task.done",
  "task.closed",
] as const;

export type StageWaitEventType = (typeof STAGE_WAIT_EVENT_TYPES)[number];

export type TaskEventRow = {
  seq: number;
  id: string;
  type: string;
  task_id: string;
  project_id: string;
  stage_id: string | null;
  stage_run_id: string | null;
  at: string;
  payload_json: string;
};

export type TaskEventDto = {
  seq: number;
  id: string;
  type: string;
  taskId: string;
  projectId: string;
  stageId: string | null;
  stageRunId: string | null;
  at: string;
  payload: Record<string, unknown>;
};

export type TaskEventFilter = {
  taskId?: string;
  types?: string[];
  afterSeq: number;
  limit: number;
};

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

export function presentTaskEvent(row: TaskEventRow): TaskEventDto {
  return {
    seq: row.seq,
    id: row.id,
    type: row.type,
    taskId: row.task_id,
    projectId: row.project_id,
    stageId: row.stage_id,
    stageRunId: row.stage_run_id,
    at: row.at,
    payload: parsePayload(row.payload_json),
  };
}

export function redactEventPayload(payload: Record<string, unknown>, secrets: readonly string[]): Record<string, unknown> {
  return redactValue(payload, secrets) as Record<string, unknown>;
}

export function formatTaskEventSse(event: TaskEventDto): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function parseEventCursor(afterSeq: string | undefined, lastEventId: string | undefined): number {
  if (afterSeq !== undefined) return parseNonNegative(afterSeq, "afterSeq");
  if (lastEventId !== undefined && lastEventId.trim() !== "") return parseNonNegative(lastEventId, "Last-Event-ID");
  return 0;
}

export function parseEventLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_LIMIT;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new EventQueryError("limit 必须是 1 到 200 的整数。");
  }
  return parsed;
}

export function parseEventTypes(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const types = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (types.length === 0 || types.length > 20 || types.some((item) => item.length > 80)) {
    throw new EventQueryError("事件类型筛选不合法。");
  }
  return types;
}

export class EventQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventQueryError";
  }
}

export function listTaskEventRows(db: Database.Database, filter: TaskEventFilter): { rows: TaskEventRow[]; hasMore: boolean } {
  const where = ["seq > ?"];
  const args: unknown[] = [filter.afterSeq];
  if (filter.taskId) {
    where.push("task_id = ?");
    args.push(filter.taskId);
  }
  if (filter.types && filter.types.length > 0) {
    where.push(`type IN (${filter.types.map(() => "?").join(", ")})`);
    args.push(...filter.types);
  }
  const limit = filter.limit;
  args.push(limit + 1);
  const rows = db.prepare(
    `SELECT seq, id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json
     FROM task_events WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
  ).all(...args) as TaskEventRow[];
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

export function maxTaskEventSeq(db: Database.Database): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM task_events").get() as { n: number };
  return row.n;
}

type WaitConditionRow = {
  id: string;
  wait_id: string;
  waiter_task_id: string;
  target_task_id: string;
  target_stage_id: string | null;
  event_type: string;
  created_after_seq: number;
};

export function matchStageWaitEvent(db: Database.Database, event: TaskEventRow): string[] {
  const conditions = db.prepare(
    `SELECT c.id, c.wait_id, c.target_task_id, c.target_stage_id, c.event_type, w.task_id AS waiter_task_id, w.created_after_seq
     FROM stage_wait_conditions c
     JOIN stage_waits w ON w.id = c.wait_id
     WHERE w.status = 'active' AND c.satisfied_at IS NULL AND c.target_task_id = ?`,
  ).all(event.task_id) as WaitConditionRow[];
  const ready: string[] = [];
  const mark = db.prepare(
    "UPDATE stage_wait_conditions SET satisfied_at = ?, event_seq = ?, event_at = ?, summary_json = ? WHERE id = ? AND satisfied_at IS NULL",
  );
  for (const condition of conditions) {
    if (!conditionMatches(condition, event)) continue;
    const stageName = event.stage_id
      ? (db.prepare("SELECT name FROM task_stages WHERE id = ?").get(event.stage_id) as { name: string } | undefined)?.name ?? null
      : null;
    const summary = {
      targetTaskId: condition.target_task_id,
      targetStageId: condition.target_stage_id,
      stageName,
      eventType: condition.event_type,
      eventSeq: event.seq,
      at: event.at,
    };
    const info = mark.run(event.at, event.seq, event.at, JSON.stringify(summary), condition.id);
    if (info.changes !== 1) continue;
    const stillOpen = db.prepare(
      "SELECT 1 AS n FROM stage_wait_conditions WHERE wait_id = ? AND satisfied_at IS NULL LIMIT 1",
    ).get(condition.wait_id);
    if (!stillOpen) ready.push(condition.waiter_task_id);
  }
  return ready;
}

export function refreshStageWaitStates(db: Database.Database, at: string): string[] {
  const conditions = db.prepare(
    `SELECT c.id, c.wait_id, c.target_task_id, c.target_stage_id, c.event_type, w.task_id AS waiter_task_id, w.created_after_seq
     FROM stage_wait_conditions c
     JOIN stage_waits w ON w.id = c.wait_id
     WHERE w.status = 'active' AND c.satisfied_at IS NULL AND c.event_type <> 'stage.rejected'`,
  ).all() as WaitConditionRow[];
  const ready: string[] = [];
  const mark = db.prepare(
    "UPDATE stage_wait_conditions SET satisfied_at = ?, event_seq = ?, event_at = ?, summary_json = ? WHERE id = ? AND satisfied_at IS NULL",
  );
  for (const condition of conditions) {
    const state = currentWaitState(db, condition);
    if (!state) continue;
    const info = mark.run(at, state.eventSeq, state.at, JSON.stringify(state.summary), condition.id);
    const stillOpen = db.prepare(
      "SELECT 1 AS n FROM stage_wait_conditions WHERE wait_id = ? AND satisfied_at IS NULL LIMIT 1",
    ).get(condition.wait_id);
    if (info.changes === 1 && !stillOpen) ready.push(condition.waiter_task_id);
  }
  return ready;
}

function conditionMatches(condition: WaitConditionRow, event: TaskEventRow): boolean {
  if (event.seq <= condition.created_after_seq) return false;
  if (condition.event_type === "stage.delivered" || condition.event_type === "stage.entered") {
    return event.type === condition.event_type && event.stage_id === condition.target_stage_id;
  }
  if (condition.event_type === "stage.rejected") {
    return event.type === "stage.rejected" && (condition.target_stage_id == null || event.stage_id === condition.target_stage_id);
  }
  const payload = parsePayload(event.payload_json);
  const statusTo = typeof payload.to === "string" ? payload.to : null;
  if (condition.event_type === "task.done") {
    return event.type === "workflow.completed" || (event.type === "task.status_changed" && statusTo === "done");
  }
  if (condition.event_type === "task.closed") {
    return event.type === "task.closed" || (event.type === "task.status_changed" && statusTo === "closed");
  }
  return false;
}

function currentWaitState(db: Database.Database, condition: WaitConditionRow): { at: string; eventSeq: number | null; summary: Record<string, unknown> } | null {
  const task = db.prepare("SELECT status, updated_at FROM tasks WHERE id = ?").get(condition.target_task_id) as { status: string; updated_at: string } | undefined;
  if (!task) return null;
  const stage = condition.target_stage_id
    ? db.prepare("SELECT name, status, updated_at, archived_at, task_id FROM task_stages WHERE id = ?").get(condition.target_stage_id) as { name: string; status: string; updated_at: string; archived_at: string | null; task_id: string } | undefined
    : undefined;
  if (stage && stage.task_id !== condition.target_task_id) return null;
  const satisfied = condition.event_type === "task.done"
    ? task.status === "done"
    : condition.event_type === "task.closed"
      ? task.status === "closed"
      : condition.event_type === "stage.delivered"
        ? stage != null && stage.archived_at == null && stage.status === "delivered"
        : condition.event_type === "stage.entered"
          ? stage != null && stage.archived_at == null && (stage.status === "active" || stage.status === "delivered")
          : false;
  if (!satisfied) return null;
  const at = stage && condition.event_type.startsWith("stage.") ? stage.updated_at : task.updated_at;
  return {
    at,
    eventSeq: null,
    summary: {
      targetTaskId: condition.target_task_id,
      targetStageId: condition.target_stage_id,
      stageName: stage?.name ?? null,
      eventType: condition.event_type,
      eventSeq: null,
      at,
    },
  };
}

function parsePayload(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactSensitiveText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactValue(item, secrets);
    return out;
  }
  return value;
}

function parseNonNegative(value: string, label: string): number {
  if (!/^\d+$/.test(value.trim())) throw new EventQueryError(`${label} 必须是非负整数。`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new EventQueryError(`${label} 必须是非负整数。`);
  return parsed;
}
