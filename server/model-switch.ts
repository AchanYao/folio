import {
  MODEL_SWITCH_SETTING_KEY,
  decideModelSwitch,
  defaultFaultRules,
  defaultModelSwitchConfig,
  validateModelSwitchBody,
  withResetBuiltins,
  type DecideInput,
  type ModelSwitchConfig,
  type ModelSwitchDecision,
} from "@shared/model-switch.js";
import { isModelSwitchOutcome, type AdminAuditEntry, type HumanAgentActorType, type ModelSwitchOutcome } from "@shared/vocab.js";
import { newId } from "./crypto.js";
import type { FolioStore } from "./store/index.js";
import { HttpError, httpError } from "./errors.js";
import { redactSensitiveText } from "./redact.js";
import type { ModelSwitchEventInput, ModelSwitchEventRow } from "./store/model-switch.js";

type ModelSwitchCooldown = {
  provider: string;
  failedAt: string;
  expiresAt: string;
  ruleId: string | null;
  reason: string;
};

type ModelSwitchAudit = {
  id: string;
  createdAt: string;
  outcome: ModelSwitchOutcome;
  taskId: string | null;
  stageName: string;
  fromProvider: string;
  toProvider: string | null;
  source: string | null;
  mode: string | null;
  ruleId: string | null;
  ruleName: string | null;
  reasonCode: string;
  errorExcerpt: string;
};

type AuditActor = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

export function readModelSwitchConfig(store: FolioStore): ModelSwitchConfig {
  const raw = store.settings.getSetting(MODEL_SWITCH_SETTING_KEY);
  if (!raw) return defaultModelSwitchConfig();
  try {
    return normalizeStored(JSON.parse(raw));
  } catch {
    return defaultModelSwitchConfig();
  }
}

export function saveModelSwitchConfig(store: FolioStore, expectedVersion: number, body: unknown, now: string, audit?: AuditActor): ModelSwitchConfig {
  const parsed = validateModelSwitchBody(body, newId);
  // Exempt: ConfigIssue already carries bilingual copy from shared/model-switch.ts.
  if (!parsed.ok) throw new HttpError(400, "bad_field", parsed.error.message, undefined, parsed.error.english);
  return store.transaction(() => {
    const current = readModelSwitchConfig(store);
    if (current.version !== expectedVersion) {
      throw httpError(409, "conflict", "service.model_switch_version_stale");
    }
    const next: ModelSwitchConfig = { ...parsed.value, version: expectedVersion + 1, updatedAt: now };
    store.settings.setSetting(MODEL_SWITCH_SETTING_KEY, JSON.stringify(next));
    if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.config_updated", now);
    return next;
  });
}

export function resetModelSwitchBuiltins(store: FolioStore, expectedVersion: number, now: string, audit?: AuditActor): ModelSwitchConfig {
  return store.transaction(() => {
    const current = readModelSwitchConfig(store);
    if (current.version !== expectedVersion) {
      throw httpError(409, "conflict", "service.model_switch_version_stale");
    }
    const next: ModelSwitchConfig = { ...withResetBuiltins(current), version: expectedVersion + 1, updatedAt: now };
    store.settings.setSetting(MODEL_SWITCH_SETTING_KEY, JSON.stringify(next));
    if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.builtins_reset", now);
    return next;
  });
}

export function diagnoseModelSwitch(store: FolioStore, body: unknown, secrets: Iterable<string | null | undefined>): ModelSwitchDecision {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "bad_field", "service.model_switch_diagnose_object");
  }
  const record = body as Record<string, unknown>;
  const errorText = typeof record.errorText === "string" ? record.errorText : null;
  if (!errorText?.trim()) throw httpError(400, "bad_field", "service.model_switch_error_text_required");
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  if (!provider) throw httpError(400, "bad_field", "service.model_switch_provider_required");
  let config = readModelSwitchConfig(store);
  if ("draft" in record && record.draft != null) {
    const parsed = validateModelSwitchBody(record.draft, newId);
    // Exempt: ConfigIssue already carries bilingual copy from shared/model-switch.ts.
    if (!parsed.ok) throw new HttpError(400, "bad_field", parsed.error.message, undefined, parsed.error.english);
    config = { ...parsed.value, version: config.version, updatedAt: config.updatedAt };
  }
  const stageCandidates = Array.isArray(record.stageCandidates) ? record.stageCandidates.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.provider !== "string" || !candidate.provider.trim()) return [];
    return [{
      provider: candidate.provider.trim(),
      modeId: typeof candidate.modeId === "string" ? candidate.modeId : null,
      thinkingOptionId: typeof candidate.thinkingOptionId === "string" ? candidate.thinkingOptionId : null,
    }];
  }) : [];
  const candidateIndex = typeof record.candidateIndex === "number" && Number.isInteger(record.candidateIndex) && record.candidateIndex >= 0
    ? record.candidateIndex
    : 0;
  const switchesUsed = typeof record.switchesUsed === "number" && Number.isInteger(record.switchesUsed) && record.switchesUsed >= 0
    ? record.switchesUsed
    : 0;
  const input: DecideInput = {
    config,
    errorText,
    current: {
      provider,
      modeId: typeof record.modeId === "string" ? record.modeId : null,
      thinkingOptionId: typeof record.thinkingOptionId === "string" ? record.thinkingOptionId : null,
    },
    stageCandidates,
    candidateIndex,
    history: [],
    cooledProviders: listModelSwitchCooldowns(store, new Date().toISOString()).map((row) => row.provider),
    switchesUsed,
  };
  return redactDecision(decideModelSwitch(input), secrets);
}

export function listModelSwitchCooldowns(store: FolioStore, now: string): ModelSwitchCooldown[] {
  return store.modelSwitch.listCooldowns(now).map((row) => ({
    provider: row.provider,
    failedAt: row.failed_at,
    expiresAt: row.expires_at,
    ruleId: row.rule_id,
    reason: row.reason,
  }));
}

export function clearModelSwitchCooldowns(store: FolioStore, provider: string | null, audit?: AuditActor, now = new Date().toISOString()): number {
  const removed = store.modelSwitch.clearCooldowns(provider);
  if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.cooldowns_cleared", now);
  return removed;
}

export function listModelSwitchEvents(store: FolioStore, filter: { outcome?: string; taskId?: string; limit?: number }): ModelSwitchAudit[] {
  const limit = filter.limit == null ? 50 : filter.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw httpError(400, "bad_field", "service.model_switch_limit_range");
  }
  const outcome = filter.outcome ?? "";
  if (outcome && !isModelSwitchOutcome(outcome)) {
    throw httpError(400, "bad_field", "service.model_switch_outcome_invalid");
  }
  return store.modelSwitch.listEvents({ outcome, taskId: filter.taskId ?? "", limit }).map(presentEvent);
}

export function rememberModelSwitchCooldown(store: FolioStore, input: {
  provider: string;
  failedAt: string;
  expiresAt: string;
  ruleId: string | null;
  reason: string;
}, secrets: Iterable<string | null | undefined>): void {
  if (!input.provider) return;
  store.modelSwitch.upsertCooldown({
    provider: input.provider,
    failedAt: input.failedAt,
    expiresAt: input.expiresAt,
    ruleId: input.ruleId,
    reason: redactSensitiveText(input.reason, secrets).slice(0, 180),
  });
}

export function rememberModelSwitchEvent(store: FolioStore, event: ModelSwitchEventInput, createdAt: string, secrets: Iterable<string | null | undefined>): void {
  store.modelSwitch.insertEvent({
    ...event,
    errorExcerpt: redactSensitiveText(event.errorExcerpt, secrets).slice(0, 180),
  }, createdAt);
}

function presentEvent(row: ModelSwitchEventRow): ModelSwitchAudit {
  return {
    id: row.id,
    createdAt: row.created_at,
    outcome: row.outcome === "skipped" || row.outcome === "failed" ? row.outcome : "switched",
    taskId: row.task_id,
    stageName: row.stage_name ?? "",
    fromProvider: row.from_provider ?? "",
    toProvider: row.to_provider,
    source: row.source,
    mode: row.mode,
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    reasonCode: row.reason_code ?? "",
    errorExcerpt: row.error_excerpt ?? "",
  };
}

function writeAudit(store: FolioStore, audit: AuditActor, action: string, now: string): void {
  store.audit.insert(action, { id: MODEL_SWITCH_SETTING_KEY, name: "自动切模型" }, audit, {}, now);
}

function redactDecision(decision: ModelSwitchDecision, secrets: Iterable<string | null | undefined>): ModelSwitchDecision {
  if (decision.action === "ignore") return decision;
  return { ...decision, match: { ...decision.match, excerpt: redactSensitiveText(decision.match.excerpt, secrets).slice(0, 180) } };
}

function normalizeStored(value: unknown): ModelSwitchConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultModelSwitchConfig();
  const merged = mergeMissingBuiltins(value as Record<string, unknown>);
  const parsed = validateModelSwitchBody(merged, (prefix) => `${prefix}_storedlegacy0000`);
  if (!parsed.ok) return defaultModelSwitchConfig();
  const record = merged;
  const version = typeof record.version === "number" && Number.isInteger(record.version) && record.version >= 0 ? record.version : 0;
  const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : null;
  return { ...parsed.value, version, updatedAt };
}

// Startup reads of an older config may predate newly added built-ins. Insert the
// missing defaults without touching saved built-in toggles, custom rule order, or
// any other policy field; validation afterwards still rejects malformed data.
function mergeMissingBuiltins(record: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(record.rules)) return record;
  const builtinIds = new Set(defaultFaultRules().map((rule) => rule.id));
  const present = new Set<string>();
  let lastBuiltinIndex = -1;
  record.rules.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const raw = (item as Record<string, unknown>).id;
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || !builtinIds.has(id)) return;
    present.add(id);
    lastBuiltinIndex = index;
  });
  const missing = defaultFaultRules().filter((rule) => !present.has(rule.id));
  if (missing.length === 0) return record;
  return {
    ...record,
    rules: [...record.rules.slice(0, lastBuiltinIndex + 1), ...missing, ...record.rules.slice(lastBuiltinIndex + 1)],
  };
}