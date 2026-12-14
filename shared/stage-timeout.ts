/** One 60-second to 30-day window for agent stage timeouts. Callers keep their own error text. */

export const STAGE_TIMEOUT_MIN_SECONDS = 60;
export const STAGE_TIMEOUT_MAX_SECONDS = 30 * 86_400;

export function isStageTimeoutSeconds(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= STAGE_TIMEOUT_MIN_SECONDS
    && value <= STAGE_TIMEOUT_MAX_SECONDS;
}
