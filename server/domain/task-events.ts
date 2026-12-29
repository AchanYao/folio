import { renderError, type ErrorKey, type ErrorParams } from "@shared/errors.js";
import type { TaskEventDto } from "../store/task-events.js";

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

export function formatTaskEventSse(event: TaskEventDto): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function parseEventCursor(afterSeq: string | undefined, lastEventId: string | undefined): number {
  if (afterSeq !== undefined) return parseNonNegative(afterSeq, "afterSeq");
  if (lastEventId !== undefined && lastEventId.trim() !== "") return parseNonNegative(lastEventId, "Last-Event-ID");
  return 0;
}

export function hasExplicitEventCursor(afterSeq: string | undefined, lastEventId: string | undefined): boolean {
  return afterSeq !== undefined || (lastEventId !== undefined && lastEventId.trim() !== "");
}

export function parseEventTail(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new EventQueryError("agent.query_boolean_field", { field: "tail" });
}

export function parseEventLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_LIMIT;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
    throw new EventQueryError("event.limit_range");
  }
  return parsed;
}

export function parseEventTypes(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const types = value.split(",").map((item) => item.trim()).filter(Boolean);
  if (types.length === 0 || types.length > 20 || types.some((item) => item.length > 80)) {
    throw new EventQueryError("event.query_types");
  }
  return types;
}

export class EventQueryError extends Error {
  constructor(readonly errorKey: ErrorKey, readonly errorParams?: ErrorParams) {
    super(renderError(errorKey, "zh", errorParams));
    this.name = "EventQueryError";
  }
}

function parseNonNegative(value: string, label: string): number {
  if (!/^\d+$/.test(value.trim())) throw new EventQueryError("event.query_cursor", { label });
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new EventQueryError("event.query_cursor", { label });
  return parsed;
}
