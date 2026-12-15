import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { AGENT_LIFECYCLES } from "@shared/dto/connection.js";

type RawPermission = {
  id?: string;
  name?: string;
  kind?: string;
  title?: string;
  description?: string;
};

export type RawAgentSnapshot = {
  id: string;
  title?: string | null;
  provider?: string;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  cwd?: string;
  status?: string;
  activeTurn?: { turnId?: string; startedAt?: string | null } | null;
  pendingPermissions?: RawPermission[] | null;
  attentionReason?: "finished" | "error" | "permission" | null;
  requiresAttention?: boolean;
  lastError?: string | null;
  archivedAt?: string | null;
  updatedAt?: string;
  background?: boolean;
  workspaceId?: string | null;
  persistence?: { sessionId?: string } | null;
  providerUnavailable?: boolean;
  labels?: Record<string, string> | null;
  runtimeInfo?: { model?: string | null } | null;
  lastUsage?: Partial<AgentUsageDto> | null;
  usageScopeKey?: string | null;
};

function normalizedUsage(raw: RawAgentSnapshot["lastUsage"]): AgentUsageDto | null {
  if (!raw) return null;
  const valid = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const usage = {
    inputTokens: valid(raw.inputTokens), cachedInputTokens: valid(raw.cachedInputTokens),
    outputTokens: valid(raw.outputTokens), totalCostUsd: valid(raw.totalCostUsd),
    contextWindowUsedTokens: valid(raw.contextWindowUsedTokens), contextWindowMaxTokens: valid(raw.contextWindowMaxTokens),
  };
  return Object.values(usage).some((value) => value !== null) ? usage : null;
}

export function normalizeAgent(raw: RawAgentSnapshot): NormalizedAgent {
  const status = AGENT_LIFECYCLES.includes(raw.status as (typeof AGENT_LIFECYCLES)[number])
    ? (raw.status as NormalizedAgent["status"])
    : "unknown";
  const permissions = Array.isArray(raw.pendingPermissions) ? raw.pendingPermissions : [];
  const resumable = raw.providerUnavailable === true || raw.persistence === null ? false
    : raw.persistence === undefined ? undefined : Boolean(raw.persistence.sessionId?.trim());
  const lastUsage = normalizedUsage(raw.lastUsage);
  const usageScopeKey = typeof raw.usageScopeKey === "string" && raw.usageScopeKey.trim() ? raw.usageScopeKey.trim() : null;
  return {
    id: raw.id,
    title: raw.title ?? null,
    provider: raw.provider ?? "unknown",
    model: raw.model ?? raw.runtimeInfo?.model ?? null,
    ...(raw.currentModeId === undefined ? {} : { modeId: raw.currentModeId }),
    ...(raw.thinkingOptionId === undefined ? {} : { thinkingOptionId: raw.thinkingOptionId }),
    cwd: raw.cwd ?? "",
    status,
    activeTurn: raw.activeTurn?.turnId
      ? { turnId: raw.activeTurn.turnId, startedAt: raw.activeTurn.startedAt ?? null }
      : null,
    pendingPermissions: permissions
      .filter((item) => item && item.id)
      .map((item) => ({
        id: item.id as string,
        name: item.name ?? "permission",
        kind: item.kind ?? "other",
        title: item.title ?? null,
        description: item.description ?? null,
      })),
    attentionReason: raw.attentionReason ?? null,
    requiresAttention: Boolean(raw.requiresAttention),
    lastError: raw.lastError ?? null,
    archivedAt: raw.archivedAt ?? null,
    updatedAt: raw.updatedAt ?? new Date(0).toISOString(),
    background: Boolean(raw.background),
    workspaceId: raw.workspaceId ?? null,
    ...(lastUsage ? { lastUsage } : {}),
    ...(usageScopeKey ? { usageScopeKey } : {}),
    ...(resumable === undefined ? {} : { resumable }),
    ...(raw.labels && typeof raw.labels === "object" ? { labels: { ...raw.labels } } : {}),
  };
}
