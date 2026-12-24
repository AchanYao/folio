import { isStageTimeoutSeconds, type TimeoutPolicyDto } from "@shared/stage-timeout";

export type TimeoutDurationUnit = "seconds" | "minutes" | "hours" | "days";

const UNIT_FACTORS: Record<TimeoutDurationUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
  days: 86_400,
};

export function isTimeoutPolicy(value: unknown): value is TimeoutPolicyDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const validDefault = record.defaultTimeoutSeconds === null || isStageTimeoutSeconds(record.defaultTimeoutSeconds);
  return validDefault
    && typeof record.triageEnabled === "boolean"
    && typeof record.triagePromptTemplate === "string"
    && typeof record.version === "number"
    && Number.isInteger(record.version)
    && record.version >= 0
    && (record.updatedAt === null || typeof record.updatedAt === "string");
}

/** Splits stored seconds into a human-friendly unit while preferring minutes for the 60-minute default. */
export function splitTimeoutPolicyDuration(seconds: number | null): { amount: string; unit: TimeoutDurationUnit } {
  if (seconds === null) return { amount: "", unit: "minutes" };
  if (seconds === 3600) return { amount: "60", unit: "minutes" };
  if (seconds % 86_400 === 0) return { amount: String(seconds / 86_400), unit: "days" };
  if (seconds % 3600 === 0) return { amount: String(seconds / 3600), unit: "hours" };
  if (seconds % 60 === 0) return { amount: String(seconds / 60), unit: "minutes" };
  return { amount: String(seconds), unit: "seconds" };
}

export function parseTimeoutPolicyDuration(
  rawAmount: string,
  unit: TimeoutDurationUnit,
): { ok: true; seconds: number | null } | { ok: false } {
  const trimmed = rawAmount.trim();
  if (trimmed === "") return { ok: true, seconds: null };
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const amount = Number(trimmed);
  const seconds = amount * UNIT_FACTORS[unit];
  if (!isStageTimeoutSeconds(seconds)) return { ok: false };
  return { ok: true, seconds };
}
