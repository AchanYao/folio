import { isTaskPriority, type TaskPriority } from "@shared/types.js";
import { HttpError } from "./errors.js";

const UNKNOWN = "不认识的优先级。";
const UNKNOWN_EN = "Unknown priority.";

/** Omitted on create becomes `none`. An empty string is not a priority. */
export function priorityForCreate(value: unknown): TaskPriority {
  if (value === undefined) return "none";
  return requirePriority(value);
}

/** Omitted on update leaves the stored priority alone. */
export function priorityForPatch(value: unknown): TaskPriority | undefined {
  if (value === undefined) return undefined;
  return requirePriority(value);
}

/** An omitted or blank filter means every priority. */
export function parsePriorityFilter(value: string | undefined): TaskPriority | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (!isTaskPriority(trimmed)) throw unknownPriority();
  return trimmed;
}

function requirePriority(value: unknown): TaskPriority {
  if (typeof value !== "string") throw unknownPriority();
  const trimmed = value.trim();
  if (!isTaskPriority(trimmed)) throw unknownPriority();
  return trimmed;
}

function unknownPriority(): HttpError {
  return new HttpError(400, "bad_priority", UNKNOWN, undefined, UNKNOWN_EN);
}
