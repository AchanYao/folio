import { isSchedulingPolicy, type SchedulingPolicy } from "@shared/vocab.js";
import { httpError } from "./errors.js";
import { SCHEDULING_SETTING_KEY } from "./store/settings.js";

type SchedulingSettings = {
  schedulingPolicy: SchedulingPolicy;
  version: number;
  updatedAt: string | null;
};

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type WritableSettings = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  transaction<T>(fn: () => T): T;
};

function defaultSchedulingSettings(): SchedulingSettings {
  return { schedulingPolicy: "continue_current", version: 0, updatedAt: null };
}

export function readSchedulingSettings(store: ReadableSettings): SchedulingSettings {
  const raw = store.settings.getSetting(SCHEDULING_SETTING_KEY);
  if (!raw) return defaultSchedulingSettings();
  try {
    return normalizeSchedulingSettings(JSON.parse(raw));
  } catch {
    return defaultSchedulingSettings();
  }
}

export function readSchedulingPolicy(store: ReadableSettings): SchedulingPolicy {
  return readSchedulingSettings(store).schedulingPolicy;
}

export function saveSchedulingSettings(store: WritableSettings, body: Record<string, unknown>, now: string): SchedulingSettings {
  if (!isSchedulingPolicy(body.schedulingPolicy)) {
    throw httpError(400, "bad_field", "service.scheduling_policy_invalid");
  }
  const version = versionOf(body.version);
  const policy = body.schedulingPolicy;
  return store.transaction(() => {
    const current = readSchedulingSettings(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.scheduling_policy_conflict");
    }
    const next: SchedulingSettings = { schedulingPolicy: policy, version: version + 1, updatedAt: now };
    store.settings.setSetting(SCHEDULING_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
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
