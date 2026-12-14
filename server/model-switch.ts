import {
  MODEL_SWITCH_EVENT_LIMIT,
  MODEL_SWITCH_SETTING_KEY,
  decideModelSwitch,
  defaultModelSwitchConfig,
  validateModelSwitchBody,
  withResetBuiltins,
  type DecideInput,
  type ModelSwitchConfig,
  type ModelSwitchDecision,
} from "@shared/model-switch.js";
import { isModelSwitchOutcome, type AdminAuditEntry, type HumanAgentActorType, type ModelSwitchOutcome } from "@shared/vocab.js";
import { newId } from "./crypto.js";
import type { DeskStore } from "./db.js";
import { HttpError } from "./errors.js";
import { redactSensitiveText } from "./redact.js";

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

type StoredModelSwitchEvent = {
  outcome: ModelSwitchAudit["outcome"];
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

export function readModelSwitchConfig(store: DeskStore): ModelSwitchConfig {
  const raw = store.getSetting(MODEL_SWITCH_SETTING_KEY);
  if (!raw) return defaultModelSwitchConfig();
  try {
    return normalizeStored(JSON.parse(raw));
  } catch {
    return defaultModelSwitchConfig();
  }
}

export function saveModelSwitchConfig(store: DeskStore, expectedVersion: number, body: unknown, now: string, audit?: AuditActor): ModelSwitchConfig {
  const parsed = validateModelSwitchBody(body, newId);
  if (!parsed.ok) throw new HttpError(400, "bad_field", parsed.error.message, undefined, parsed.error.english);
  return store.transaction(() => {
    const current = readModelSwitchConfig(store);
    if (current.version !== expectedVersion) {
      throw new HttpError(409, "conflict", "配置版本已过期，请刷新后重试。", undefined, "The configuration version is stale. Refresh and try again.");
    }
    const next: ModelSwitchConfig = { ...parsed.value, version: expectedVersion + 1, updatedAt: now };
    store.setSetting(MODEL_SWITCH_SETTING_KEY, JSON.stringify(next));
    if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.config_updated", now);
    return next;
  });
}

export function resetModelSwitchBuiltins(store: DeskStore, expectedVersion: number, now: string, audit?: AuditActor): ModelSwitchConfig {
  return store.transaction(() => {
    const current = readModelSwitchConfig(store);
    if (current.version !== expectedVersion) {
      throw new HttpError(409, "conflict", "配置版本已过期，请刷新后重试。", undefined, "The configuration version is stale. Refresh and try again.");
    }
    const next: ModelSwitchConfig = { ...withResetBuiltins(current), version: expectedVersion + 1, updatedAt: now };
    store.setSetting(MODEL_SWITCH_SETTING_KEY, JSON.stringify(next));
    if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.builtins_reset", now);
    return next;
  });
}

export function diagnoseModelSwitch(store: DeskStore, body: unknown, secrets: Iterable<string | null | undefined>): ModelSwitchDecision {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "bad_field", "诊断请求必须是对象。", undefined, "The diagnosis request must be an object.");
  }
  const record = body as Record<string, unknown>;
  const errorText = typeof record.errorText === "string" ? record.errorText : null;
  if (!errorText?.trim()) throw new HttpError(400, "bad_field", "报错文本不能为空。", undefined, "Error text is required.");
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  if (!provider) throw new HttpError(400, "bad_field", "当前模型不能为空。", undefined, "The current model is required.");
  let config = readModelSwitchConfig(store);
  if ("draft" in record && record.draft != null) {
    const parsed = validateModelSwitchBody(record.draft, newId);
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

export function listModelSwitchCooldowns(store: DeskStore, now: string): ModelSwitchCooldown[] {
  const rows = store.db.prepare(
    "SELECT provider, failed_at, expires_at, rule_id, reason FROM model_switch_cooldowns WHERE expires_at > ? ORDER BY expires_at ASC",
  ).all(now) as Array<{ provider: string; failed_at: string; expires_at: string; rule_id: string | null; reason: string }>;
  return rows.map((row) => ({
    provider: row.provider,
    failedAt: row.failed_at,
    expiresAt: row.expires_at,
    ruleId: row.rule_id,
    reason: row.reason,
  }));
}

export function clearModelSwitchCooldowns(store: DeskStore, provider: string | null, audit?: AuditActor, now = new Date().toISOString()): number {
  const removed = provider
    ? store.db.prepare("DELETE FROM model_switch_cooldowns WHERE provider = ?").run(provider).changes
    : store.db.prepare("DELETE FROM model_switch_cooldowns").run().changes;
  if (audit?.actorType === "agent") writeAudit(store, audit, "model_switch.cooldowns_cleared", now);
  return removed;
}

export function listModelSwitchEvents(store: DeskStore, filter: { outcome?: string; taskId?: string; limit?: number }): ModelSwitchAudit[] {
  const limit = filter.limit == null ? 50 : filter.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "bad_field", "条数必须是 1 到 100 的整数。", undefined, "Limit must be an integer from 1 to 100.");
  }
  const outcome = filter.outcome ?? "";
  if (outcome && !isModelSwitchOutcome(outcome)) {
    throw new HttpError(400, "bad_field", "结局筛选无效。", undefined, "The outcome filter is invalid.");
  }
  const rows = store.db.prepare(
    `SELECT id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt
     FROM model_switch_events
     WHERE (? = '' OR outcome = ?) AND (? = '' OR task_id = ?)
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  ).all(outcome, outcome, filter.taskId ?? "", filter.taskId ?? "", limit) as Array<Record<string, string | null>>;
  return rows.map(presentEvent);
}

export function rememberModelSwitchCooldown(store: DeskStore, input: {
  provider: string;
  failedAt: string;
  expiresAt: string;
  ruleId: string | null;
  reason: string;
}, secrets: Iterable<string | null | undefined>): void {
  if (!input.provider) return;
  store.db.prepare(
    `INSERT INTO model_switch_cooldowns(provider, failed_at, expires_at, rule_id, reason)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET failed_at = excluded.failed_at, expires_at = excluded.expires_at, rule_id = excluded.rule_id, reason = excluded.reason`,
  ).run(input.provider, input.failedAt, input.expiresAt, input.ruleId, redactSensitiveText(input.reason, secrets).slice(0, 180));
}

export function rememberModelSwitchEvent(store: DeskStore, event: StoredModelSwitchEvent, createdAt: string, secrets: Iterable<string | null | undefined>): void {
  store.db.prepare(
    `INSERT INTO model_switch_events(
      id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId("mse"),
    createdAt,
    event.outcome,
    event.taskId,
    event.stageName,
    event.fromProvider,
    event.toProvider,
    event.source,
    event.mode,
    event.ruleId,
    event.ruleName,
    event.reasonCode,
    redactSensitiveText(event.errorExcerpt, secrets).slice(0, 180),
  );
  store.db.prepare(
    `DELETE FROM model_switch_events WHERE id NOT IN (
      SELECT id FROM model_switch_events ORDER BY created_at DESC, id DESC LIMIT ?
    )`,
  ).run(MODEL_SWITCH_EVENT_LIMIT);
}

function presentEvent(row: Record<string, string | null>): ModelSwitchAudit {
  return {
    id: row.id ?? "",
    createdAt: row.created_at ?? "",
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

function writeAudit(store: DeskStore, audit: AuditActor, action: string, now: string): void {
  store.db.prepare(
    `INSERT INTO admin_audit_logs(
      id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(newId("aud"), action, MODEL_SWITCH_SETTING_KEY, "自动切模型", audit.actorType, audit.actorName, audit.actorTokenId, audit.entry, "{}", now);
}

function redactDecision(decision: ModelSwitchDecision, secrets: Iterable<string | null | undefined>): ModelSwitchDecision {
  if (decision.action === "ignore") return decision;
  return { ...decision, match: { ...decision.match, excerpt: redactSensitiveText(decision.match.excerpt, secrets).slice(0, 180) } };
}

function normalizeStored(value: unknown): ModelSwitchConfig {
  const parsed = validateModelSwitchBody(value, (prefix) => `${prefix}_storedlegacy0000`);
  if (!parsed.ok || !value || typeof value !== "object" || Array.isArray(value)) return defaultModelSwitchConfig();
  const record = value as Record<string, unknown>;
  const version = typeof record.version === "number" && Number.isInteger(record.version) && record.version >= 0 ? record.version : 0;
  const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : null;
  return { ...parsed.value, version, updatedAt };
}
