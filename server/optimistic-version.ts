import { httpError } from "./errors.js";

/** Requires a non-negative integer version for optimistic locking. */
export function parseOptimisticVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}
