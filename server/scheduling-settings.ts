import { isSchedulingPolicy, type SchedulingPolicy } from "@shared/types.js";
import type { DeskStore } from "./db.js";
import { HttpError } from "./errors.js";

export const SCHEDULING_SETTING_KEY = "scheduling.config.v1";

export type SchedulingSettings = {
  schedulingPolicy: SchedulingPolicy;
  version: number;
  updatedAt: string | null;
};

type SettingsReader = { getSetting(key: string): string | null };

export function defaultSchedulingSettings(): SchedulingSettings {
  return { schedulingPolicy: "continue_current", version: 0, updatedAt: null };
}

export function readSchedulingSettings(store: SettingsReader): SchedulingSettings {
  const raw = store.getSetting(SCHEDULING_SETTING_KEY);
  if (!raw) return defaultSchedulingSettings();
  try {
    return normalizeSchedulingSettings(JSON.parse(raw));
  } catch {
    return defaultSchedulingSettings();
  }
}

export function readSchedulingPolicy(store: SettingsReader): SchedulingPolicy {
  return readSchedulingSettings(store).schedulingPolicy;
}

export function saveSchedulingSettings(store: DeskStore, body: Record<string, unknown>, now: string): SchedulingSettings {
  if (!isSchedulingPolicy(body.schedulingPolicy)) {
    throw new HttpError(400, "bad_field", "调度规则只能是 continue_current 或 earlier_first。", undefined, "Scheduling rule must be continue_current or earlier_first.");
  }
  const version = versionOf(body.version);
  const policy = body.schedulingPolicy;
  return store.transaction(() => {
    const current = readSchedulingSettings(store);
    if (current.version !== version) {
      throw new HttpError(409, "conflict", "调度规则已被其他地方修改，请刷新后重试。", undefined, "The scheduling rule was changed elsewhere. Refresh and try again.");
    }
    const next: SchedulingSettings = { schedulingPolicy: policy, version: version + 1, updatedAt: now };
    store.setSetting(SCHEDULING_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "bad_field", "版本必须是非负整数。", undefined, "Version must be a non-negative integer.");
  }
  return value;
}

function normalizeSchedulingSettings(value: unknown): SchedulingSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultSchedulingSettings();
  const record = value as Record<string, unknown>;
  const version = record.version;
  return {
    schedulingPolicy: isSchedulingPolicy(record.schedulingPolicy) ? record.schedulingPolicy : "continue_current",
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
