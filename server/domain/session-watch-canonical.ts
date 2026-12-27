import { createHash } from "node:crypto";
import {
  SESSION_WATCH_MIGRATION_STATUSES,
  type CreationWatchIntentDto,
  type SessionWatchMigrationRecordV1,
  type SessionWatchMigrationStatus,
  type SessionWatchPendingAttentionV1,
} from "@shared/dto/session-watches.js";
import { httpError } from "../errors.js";

const MIGRATION_STATUS_SET: ReadonlySet<string> = new Set(SESSION_WATCH_MIGRATION_STATUSES);

const ALLOWED_PENDING_ATTENTION_KINDS: ReadonlySet<string> = new Set([
  "awaiting_review",
  "awaiting_delivery",
  "needs_check",
  "permission",
  "blocked",
  "workflow_failed",
  "execution_error",
  "runtime_interrupted",
  "stage_timeout",
  "stage_wait_blocked",
  "upstream_closed",
  "paseo_unreachable",
]);

const ALLOWED_TERMINAL_KINDS: ReadonlySet<string> = new Set([
  "completed",
  "closed",
  "blocked",
  "failed",
  "workflow_failed",
  "expired",
  "deleted",
  "archived",
  "missing",
  "ineligible",
]);

const RECORD_V1_ALLOWED_KEYS = new Set([
  "version",
  "siteId",
  "serverId",
  "connectionId",
  "paseoAgentId",
  "taskId",
  "legacyHostId",
  "legacyOrigin",
  "legacyCreatedAt",
  "status",
  "expiresAt",
  "terminalKind",
  "activeAttentionKey",
  "lastNotifiedAttentionKey",
  "attentionEpisode",
  "pendingAttention",
]);

const LEGACY_ORIGIN_KEYS = new Set(["siteOrigin", "siteUrl"]);
const PENDING_ATTENTION_KEYS = new Set(["key", "episode", "kind"]);
const CREATION_INTENT_KEYS = new Set([
  "handoffId",
  "siteId",
  "serverId",
  "paseoAgentId",
  "connectionId",
  "wakeEnabled",
  "expiresAt",
]);

export const MAX_CREATION_PROOF_TTL_MS = 15 * 60 * 1000;
export const MAX_CREATION_WATCH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Strict ISO timestamp normalizer converting valid timestamps to canonical UTC ISO string. */
export function normalizeIsoUtc(value: unknown, fieldName = "timestamp"): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: fieldName });
  }
  const trimmed = value.trim();
  if (!ISO_UTC_RE.test(trimmed)) {
    throw httpError(400, "bad_field", "agent.session_watch_expires_invalid");
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw httpError(400, "bad_field", "agent.session_watch_expires_invalid");
  }
  return new Date(ms).toISOString();
}

/** Deterministic canonical JSON (sorted object keys, no whitespace, arrays preserve order). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  }
  return `{${pairs.join(",")}}`;
}

/** Normalizes a business base URL including pathname (no query/hash/credentials/trailing slash). */
export function normalizeBusinessBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "businessBaseUrl" });
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw httpError(400, "bad_field", "field.required", { label: "businessBaseUrl" });
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "businessBaseUrl" });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "businessBaseUrl" });
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  const origin = `${url.protocol}//${url.host.toLowerCase()}`;
  return `${origin}${pathname}`;
}

export function computeRecordKey(input: {
  siteId: string;
  serverId: string;
  paseoAgentId: string;
  taskId: string;
  canonicalBusinessBaseUrl: string;
  legacyCreatedAt: string;
}): string {
  const payload = canonicalJson([
    1,
    input.siteId,
    input.serverId,
    input.paseoAgentId,
    input.taskId,
    input.canonicalBusinessBaseUrl,
    normalizeIsoUtc(input.legacyCreatedAt, "legacyCreatedAt"),
  ]);
  return sha256Hex(`folio-session-watch-record:v1\n${payload}`);
}

export type NormalizedMigrationRecordV1 = Omit<SessionWatchMigrationRecordV1, "connectionId">;

export function computeCoreDigest(normalized: NormalizedMigrationRecordV1): string {
  return sha256Hex(`folio-session-watch-core:v1\n${canonicalJson(normalized)}`);
}

export function assertExactAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw httpError(400, "bad_field", "agent.session_watch_disallowed_field", { field: key });
    }
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function requiredId(value: unknown, label: string, maxLen = 200): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw httpError(400, "bad_field", "field.required", { label });
  }
  if (value !== trimmed || hasControlChar(trimmed)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  return trimmed;
}

function optionalStructuredKey(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 240 || hasControlChar(trimmed)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label });
  }
  return trimmed;
}

function optionalId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredId(value, label, 200);
}

/** Strict whitelist validator and normalizer for `POST /session-watch-handoff/migrations` `record`. */
export function normalizeMigrationRecordV1(raw: unknown): {
  normalized: NormalizedMigrationRecordV1;
  connectionId: string | undefined;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "record" });
  }
  const obj = raw as Record<string, unknown>;
  assertExactAllowedKeys(obj, RECORD_V1_ALLOWED_KEYS);
  if (obj.version !== 1) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "record.version" });
  }
  const status = obj.status;
  if (typeof status !== "string" || !MIGRATION_STATUS_SET.has(status)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "record.status" });
  }
  if (!obj.legacyOrigin || typeof obj.legacyOrigin !== "object" || Array.isArray(obj.legacyOrigin)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "record.legacyOrigin" });
  }
  const originObj = obj.legacyOrigin as Record<string, unknown>;
  assertExactAllowedKeys(originObj, LEGACY_ORIGIN_KEYS);
  const siteOrigin = requiredId(originObj.siteOrigin, "record.legacyOrigin.siteOrigin", 500);
  const siteUrl = requiredId(originObj.siteUrl, "record.legacyOrigin.siteUrl", 500);
  normalizeBusinessBaseUrl(siteOrigin);
  normalizeBusinessBaseUrl(siteUrl);

  const connectionId = optionalId(obj.connectionId, "record.connectionId");
  const legacyCreatedAt = normalizeIsoUtc(obj.legacyCreatedAt, "record.legacyCreatedAt");
  const expiresAt = normalizeIsoUtc(obj.expiresAt, "record.expiresAt");

  const terminalKindRaw = obj.terminalKind === undefined || obj.terminalKind === null
    ? null
    : requiredId(obj.terminalKind, "record.terminalKind", 60);
  if (terminalKindRaw !== null && !ALLOWED_TERMINAL_KINDS.has(terminalKindRaw)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "record.terminalKind" });
  }

  let attentionEpisode = 0;
  if (obj.attentionEpisode !== undefined && obj.attentionEpisode !== null) {
    if (typeof obj.attentionEpisode !== "number" || !Number.isInteger(obj.attentionEpisode) || obj.attentionEpisode < 0) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "record.attentionEpisode" });
    }
    attentionEpisode = obj.attentionEpisode;
  }

  let pendingAttention: SessionWatchPendingAttentionV1 | null = null;
  if (obj.pendingAttention !== undefined && obj.pendingAttention !== null) {
    if (typeof obj.pendingAttention !== "object" || Array.isArray(obj.pendingAttention)) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "record.pendingAttention" });
    }
    const pObj = obj.pendingAttention as Record<string, unknown>;
    assertExactAllowedKeys(pObj, PENDING_ATTENTION_KEYS);
    const key = optionalStructuredKey(pObj.key, "record.pendingAttention.key");
    if (!key) throw httpError(400, "bad_field", "field.required", { label: "record.pendingAttention.key" });
    const episode = pObj.episode;
    if (typeof episode !== "number" || !Number.isInteger(episode) || episode <= 0) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "record.pendingAttention.episode" });
    }
    const kind = requiredId(pObj.kind, "record.pendingAttention.kind", 60);
    if (!ALLOWED_PENDING_ATTENTION_KINDS.has(kind)) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "record.pendingAttention.kind" });
    }
    pendingAttention = { key, episode, kind };
  }

  const normalized: NormalizedMigrationRecordV1 = {
    version: 1,
    siteId: requiredId(obj.siteId, "record.siteId", 120),
    serverId: requiredId(obj.serverId, "record.serverId", 200),
    paseoAgentId: requiredId(obj.paseoAgentId, "record.paseoAgentId", 200),
    taskId: requiredId(obj.taskId, "record.taskId", 120),
    legacyHostId: requiredId(obj.legacyHostId, "record.legacyHostId", 200),
    legacyOrigin: { siteOrigin, siteUrl },
    legacyCreatedAt,
    status: status as SessionWatchMigrationStatus,
    expiresAt,
    terminalKind: terminalKindRaw,
    activeAttentionKey: optionalStructuredKey(obj.activeAttentionKey, "record.activeAttentionKey"),
    lastNotifiedAttentionKey: optionalStructuredKey(obj.lastNotifiedAttentionKey, "record.lastNotifiedAttentionKey"),
    attentionEpisode,
    pendingAttention,
  };

  return { normalized, connectionId };
}

/** Validates the `creationWatchIntent` field on `POST /api/agent/v1/tasks`. */
export function parseCreationWatchIntent(raw: unknown, nowMs: number): CreationWatchIntentDto {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "creationWatchIntent" });
  }
  const obj = raw as Record<string, unknown>;
  assertExactAllowedKeys(obj, CREATION_INTENT_KEYS);
  if (typeof obj.wakeEnabled !== "boolean") {
    throw httpError(400, "bad_field", "field.wrong_type", { label: "creationWatchIntent.wakeEnabled" });
  }
  const handoffId = requiredId(obj.handoffId, "creationWatchIntent.handoffId", 160);
  const siteId = requiredId(obj.siteId, "creationWatchIntent.siteId", 120);
  const serverId = requiredId(obj.serverId, "creationWatchIntent.serverId", 200);
  const paseoAgentId = requiredId(obj.paseoAgentId, "creationWatchIntent.paseoAgentId", 200);
  const connectionId = optionalId(obj.connectionId, "creationWatchIntent.connectionId");
  let expiresAt: string | undefined;
  if (obj.expiresAt !== undefined) {
    expiresAt = normalizeIsoUtc(obj.expiresAt, "creationWatchIntent.expiresAt");
    const ms = Date.parse(expiresAt);
    if (!Number.isFinite(ms) || ms <= nowMs) {
      throw httpError(400, "bad_field", "agent.session_watch_expires_invalid");
    }
  }
  return { handoffId, siteId, serverId, paseoAgentId, ...(connectionId ? { connectionId } : {}), wakeEnabled: obj.wakeEnabled, ...(expiresAt ? { expiresAt } : {}) };
}

export function computeCreationCoreDigest(body: Record<string, unknown>, intent: CreationWatchIntentDto): string {
  const { creationWatchIntent: _ignored, ...rest } = body;
  void _ignored;
  return sha256Hex(`folio-creation-watch:v1\n${canonicalJson({ body: rest, intent })}`);
}

export function computeRequestDigest(kind: string, payload: unknown): string {
  return sha256Hex(`folio-session-watch-req:${kind}:v1\n${canonicalJson(payload)}`);
}

export function isMigrationTerminalStatus(status: SessionWatchMigrationStatus): boolean {
  return status !== "watching" && status !== "pending_delivery";
}

export function effectiveMinExpiryIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const aMs = a ? Date.parse(a) : NaN;
  const bMs = b ? Date.parse(b) : NaN;
  const hasA = Number.isFinite(aMs);
  const hasB = Number.isFinite(bMs);
  if (hasA && hasB) return new Date(Math.min(aMs, bMs)).toISOString();
  if (hasA) return new Date(aMs).toISOString();
  if (hasB) return new Date(bMs).toISOString();
  return null;
}

export function capCreationWatchExpiry(requested: string | undefined, tokenExpiresAt: string | null, nowMs: number): string {
  const maxIso = new Date(nowMs + MAX_CREATION_WATCH_TTL_MS).toISOString();
  const base = effectiveMinExpiryIso(requested ?? maxIso, maxIso);
  return effectiveMinExpiryIso(base, tokenExpiresAt) ?? maxIso;
}
