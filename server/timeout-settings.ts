import {
  DEFAULT_SITE_STAGE_TIMEOUT_SECONDS,
  isStageTimeoutSeconds,
  type TimeoutPolicyDto,
} from "@shared/stage-timeout.js";
import { httpError } from "./errors.js";

export const TIMEOUT_POLICY_SETTING_KEY = "timeout.policy";

export type TimeoutPolicyConfig = TimeoutPolicyDto;

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type WritableSettings = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  transaction<T>(fn: () => T): T;
};

export function defaultTimeoutPolicy(): TimeoutPolicyConfig {
  return {
    defaultTimeoutSeconds: DEFAULT_SITE_STAGE_TIMEOUT_SECONDS,
    version: 0,
    updatedAt: null,
  };
}

export function readTimeoutPolicy(store: ReadableSettings): TimeoutPolicyConfig {
  const raw = store.settings.getSetting(TIMEOUT_POLICY_SETTING_KEY);
  if (!raw) return defaultTimeoutPolicy();
  try {
    return normalizeTimeoutPolicy(JSON.parse(raw) as unknown);
  } catch {
    return defaultTimeoutPolicy();
  }
}

export function saveTimeoutPolicy(
  store: WritableSettings,
  body: Record<string, unknown>,
  now: string,
): TimeoutPolicyConfig {
  if (body.triageEnabled !== undefined || body.triagePromptTemplate !== undefined) {
    throw httpError(400, "bad_field", "service.retired_timeout_triage");
  }
  const version = versionOf(body.version);
  const nextDefault = body.defaultTimeoutSeconds === undefined
    ? undefined
    : parseDefaultTimeoutSeconds(body.defaultTimeoutSeconds);

  return store.transaction(() => {
    const current = readTimeoutPolicy(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.timeout_policy_conflict");
    }
    const next: TimeoutPolicyConfig = {
      defaultTimeoutSeconds: nextDefault === undefined ? current.defaultTimeoutSeconds : nextDefault,
      version: version + 1,
      updatedAt: now,
    };
    store.settings.setSetting(TIMEOUT_POLICY_SETTING_KEY, JSON.stringify(next));
    return next;
  });
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}

function parseDefaultTimeoutSeconds(value: unknown): number | null {
  if (value === null) return null;
  if (!isStageTimeoutSeconds(value)) {
    throw httpError(400, "bad_field", "service.timeout_default_invalid");
  }
  return value;
}

function normalizeTimeoutPolicy(value: unknown): TimeoutPolicyConfig {
  const base = defaultTimeoutPolicy();
  if (!value || typeof value !== "object" || Array.isArray(value)) return base;
  const record = value as Record<string, unknown>;
  const version = record.version;
  const rawDefault = record.defaultTimeoutSeconds;
  const defaultTimeoutSeconds = rawDefault === null
    ? null
    : isStageTimeoutSeconds(rawDefault)
      ? rawDefault
      : base.defaultTimeoutSeconds;
  return {
    defaultTimeoutSeconds,
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
