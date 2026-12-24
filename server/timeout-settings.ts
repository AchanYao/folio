import {
  DEFAULT_SITE_STAGE_TIMEOUT_SECONDS,
  isStageTimeoutSeconds,
  MAX_TIMEOUT_TRIAGE_PROMPT_CHARS,
  type TimeoutPolicyDto,
} from "@shared/stage-timeout.js";
import { BUILTIN_TIMEOUT_TRIAGE_PROMPT } from "@shared/timeout-triage-prompt.js";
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
    triageEnabled: true,
    triagePromptTemplate: "",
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

export function timeoutTriagePromptOf(policy: Pick<TimeoutPolicyConfig, "triagePromptTemplate">): string {
  return policy.triagePromptTemplate.trim() || BUILTIN_TIMEOUT_TRIAGE_PROMPT;
}

export function saveTimeoutPolicy(
  store: WritableSettings,
  body: Record<string, unknown>,
  now: string,
): TimeoutPolicyConfig {
  const version = versionOf(body.version);
  const nextDefault = body.defaultTimeoutSeconds === undefined
    ? undefined
    : parseDefaultTimeoutSeconds(body.defaultTimeoutSeconds);
  const nextTriageEnabled = body.triageEnabled === undefined
    ? undefined
    : parseTriageEnabled(body.triageEnabled);
  const nextPromptTemplate = body.triagePromptTemplate === undefined
    ? undefined
    : parsePromptTemplate(body.triagePromptTemplate);

  return store.transaction(() => {
    const current = readTimeoutPolicy(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.timeout_policy_conflict");
    }
    const next: TimeoutPolicyConfig = {
      defaultTimeoutSeconds: nextDefault === undefined ? current.defaultTimeoutSeconds : nextDefault,
      triageEnabled: nextTriageEnabled === undefined ? current.triageEnabled : nextTriageEnabled,
      triagePromptTemplate: nextPromptTemplate === undefined ? current.triagePromptTemplate : nextPromptTemplate,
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

function parseTriageEnabled(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw httpError(400, "bad_field", "service.timeout_triage_enabled_boolean");
  }
  return value;
}

function parsePromptTemplate(value: unknown): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "service.timeout_triage_prompt_text");
  }
  if (value.length > MAX_TIMEOUT_TRIAGE_PROMPT_CHARS) {
    throw httpError(400, "bad_field", "service.timeout_triage_prompt_long");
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
    triageEnabled: typeof record.triageEnabled === "boolean" ? record.triageEnabled : base.triageEnabled,
    triagePromptTemplate: typeof record.triagePromptTemplate === "string"
      && record.triagePromptTemplate.length <= MAX_TIMEOUT_TRIAGE_PROMPT_CHARS
      ? record.triagePromptTemplate
      : "",
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}
