import type { DispatchModelCandidate } from "@shared/dto/connection.js";
import { httpError } from "./errors.js";

export const DISPATCH_CONFIG_KEY = "dispatch.config";
const MAX_MODELS = 16;

export type DispatchConfig = {
  enabled: boolean;
  connectionId: string | null;
  cwd: string;
  modelCandidates: DispatchModelCandidate[];
  promptTemplate: string;
  conversationalPromptTemplate: string;
  version: number;
  updatedAt: string | null;
};

type ReadableSettings = { settings: { getSetting(key: string): string | null } };

type FullStore = ReadableSettings & {
  settings: { setSetting(key: string, value: string): void };
  transaction<T>(fn: () => T): T;
  connections: { getConnection(id: string): unknown | null };
};

export function defaultDispatchConfig(): DispatchConfig {
  return {
    enabled: true,
    connectionId: null,
    cwd: "",
    modelCandidates: [],
    promptTemplate: "",
    conversationalPromptTemplate: "",
    version: 0,
    updatedAt: null,
  };
}

export function readDispatchConfig(store: ReadableSettings): DispatchConfig {
  const raw = store.settings.getSetting(DISPATCH_CONFIG_KEY);
  if (!raw) return defaultDispatchConfig();
  try {
    return normalizeDispatchConfig(JSON.parse(raw) as unknown);
  } catch {
    return defaultDispatchConfig();
  }
}

export function saveDispatchConfig(store: FullStore, body: Record<string, unknown>, now: string): DispatchConfig {
  const version = versionOf(body.version);
  return store.transaction(() => {
    const current = readDispatchConfig(store);
    if (current.version !== version) {
      throw httpError(409, "conflict", "service.dispatch_conflict");
    }
    const connectionId = body.connectionId === undefined ? current.connectionId : parseConnection(store, body.connectionId);
    const modelCandidates = body.modelCandidates === undefined
      ? current.modelCandidates
      : parseModelCandidates(store, body.modelCandidates, connectionId);
    if (body.connectionId !== undefined && body.modelCandidates === undefined) {
      assertCandidateHosts(connectionId, modelCandidates);
    }
    const next: DispatchConfig = {
      enabled: body.enabled === undefined ? current.enabled : parseEnabled(body.enabled),
      connectionId,
      cwd: body.cwd === undefined ? current.cwd : parseCwd(body.cwd),
      modelCandidates,
      promptTemplate: body.promptTemplate === undefined ? current.promptTemplate : parsePromptTemplate(body.promptTemplate),
      conversationalPromptTemplate: body.conversationalPromptTemplate === undefined
        ? current.conversationalPromptTemplate
        : parsePromptTemplate(body.conversationalPromptTemplate),
      version: version + 1,
      updatedAt: now,
    };
    store.settings.setSetting(DISPATCH_CONFIG_KEY, JSON.stringify(next));
    return next;
  });
}

export function dispatchEnabled(store: ReadableSettings): boolean {
  return readDispatchConfig(store).enabled;
}

function versionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw httpError(400, "bad_field", "service.version_non_negative");
  }
  return value;
}

function parseEnabled(value: unknown): boolean {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "service.dispatch_enabled_boolean");
  return value;
}

function parseConnection(store: FullStore, value: unknown): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || !value.trim()) {
    throw httpError(400, "bad_field", "service.dispatch_connection_text");
  }
  const id = value.trim();
  if (!store.connections.getConnection(id)) throw httpError(400, "bad_connection", "connection.not_found");
  return id;
}

function parseCwd(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "service.dispatch_cwd_text");
  const trimmed = value.trim();
  if (trimmed.length > 2000) throw httpError(400, "bad_field", "service.dispatch_cwd_long");
  return trimmed;
}

function parsePromptTemplate(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "service.dispatch_prompt_text");
  if (value.length > 20000) throw httpError(400, "bad_field", "service.dispatch_prompt_long");
  return value;
}

function parseModelCandidates(store: FullStore, value: unknown, topConnectionId: string | null): DispatchModelCandidate[] {
  if (!Array.isArray(value)) throw httpError(400, "bad_field", "service.dispatch_models_list");
  if (value.length > MAX_MODELS) throw httpError(400, "bad_field", "service.dispatch_models_too_many");
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw httpError(400, "bad_field", "service.dispatch_candidate_invalid");
    }
    const record = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown; connectionId?: unknown };
    if (typeof record.provider !== "string" || !record.provider.trim()) {
      throw httpError(400, "bad_field", "service.dispatch_candidate_provider");
    }
    const provider = record.provider.trim();
    const slash = provider.indexOf("/");
    if (slash <= 0 || !provider.slice(0, slash).trim() || !provider.slice(slash + 1).trim()) {
      throw httpError(400, "bad_field", "service.dispatch_candidate_provider");
    }
    const candidateConnectionId = nullableText(record.connectionId);
    if (candidateConnectionId) {
      if (!store.connections.getConnection(candidateConnectionId)) {
        throw httpError(400, "bad_field", "service.dispatch_candidate_connection");
      }
      if (topConnectionId && candidateConnectionId !== topConnectionId) {
        throw httpError(400, "bad_field", "service.dispatch_candidate_connection_mismatch");
      }
    }
    const candidate: DispatchModelCandidate = {
      provider,
      modeId: nullableText(record.modeId),
      thinkingOptionId: nullableText(record.thinkingOptionId),
      ...(candidateConnectionId ? { connectionId: candidateConnectionId } : {}),
    };
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}\0${candidate.connectionId ?? ""}`;
    if (seen.has(key)) throw httpError(400, "bad_field", "service.dispatch_candidate_duplicate");
    seen.add(key);
    return candidate;
  });
}

function assertCandidateHosts(topConnectionId: string | null, candidates: readonly DispatchModelCandidate[]): void {
  if (!topConnectionId) return;
  if (candidates.some((candidate) => candidate.connectionId && candidate.connectionId !== topConnectionId)) {
    throw httpError(400, "bad_field", "service.dispatch_candidate_connection_mismatch");
  }
}

function nullableText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "service.dispatch_candidate_invalid");
  const trimmed = value.trim();
  if (trimmed.length > 2000) throw httpError(400, "bad_field", "service.dispatch_candidate_invalid");
  return trimmed || null;
}

function normalizeDispatchConfig(value: unknown): DispatchConfig {
  const base = defaultDispatchConfig();
  if (!value || typeof value !== "object" || Array.isArray(value)) return base;
  const record = value as Record<string, unknown>;
  const version = record.version;
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : base.enabled,
    connectionId: typeof record.connectionId === "string" && record.connectionId ? record.connectionId : null,
    cwd: typeof record.cwd === "string" ? record.cwd : "",
    modelCandidates: Array.isArray(record.modelCandidates)
      ? record.modelCandidates.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as { provider?: unknown; modeId?: unknown; thinkingOptionId?: unknown; connectionId?: unknown };
          if (typeof row.provider !== "string" || !row.provider.trim()) return [];
          const connectionId = typeof row.connectionId === "string" && row.connectionId.trim() ? row.connectionId.trim() : undefined;
          const candidate: DispatchModelCandidate = {
            provider: row.provider.trim(),
            modeId: typeof row.modeId === "string" ? row.modeId : null,
            thinkingOptionId: typeof row.thinkingOptionId === "string" ? row.thinkingOptionId : null,
          };
          if (connectionId) candidate.connectionId = connectionId;
          return [candidate];
        })
      : [],
    promptTemplate: typeof record.promptTemplate === "string" ? record.promptTemplate : "",
    conversationalPromptTemplate: typeof record.conversationalPromptTemplate === "string" ? record.conversationalPromptTemplate : "",
    version: typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}