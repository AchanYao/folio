import path from "node:path";
import type { AgentCapabilitiesDto, AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { AGENT_LIFECYCLES } from "@shared/dto/connection.js";
import { catalogRootKey } from "@shared/catalog-root.js";
import { normalizePendingPermissions, type RawPermissionRecord } from "./permission-fingerprint.js";

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
export const PARENT_SERVER_ID_LABEL = "paseo.parent-server-id";

export type RawAgentProject = {
  projectName?: string | null;
  checkout?: {
    isGit?: boolean | null;
    currentBranch?: string | null;
    isPaseoOwnedWorktree?: boolean | null;
    worktreeRoot?: string | null;
    mainRepoRoot?: string | null;
  } | null;
};

type RawPermission = RawPermissionRecord;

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
  backgroundWork?: { count?: number | null; runningCount?: number | null } | null;
  waitingOn?: number | null;
  lastUserMessageAt?: string | null;
  nextTurnPending?: boolean;
  workspaceId?: string | null;
  persistence?: { sessionId?: string } | null;
  providerUnavailable?: boolean;
  labels?: Record<string, string> | null;
  branch?: string | null;
  isWorktree?: boolean | null;
  runtimeInfo?: { model?: string | null } | null;
  capabilities?: Partial<AgentCapabilitiesDto> | null;
  lastUsage?: Partial<AgentUsageDto> | null;
  usageScopeKey?: string | null;
};

function normalizedCapabilities(raw: RawAgentSnapshot["capabilities"]): AgentCapabilitiesDto | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: AgentCapabilitiesDto = {};
  if (typeof raw.supportsRewindConversation === "boolean") out.supportsRewindConversation = raw.supportsRewindConversation;
  if (typeof raw.supportsRewindFiles === "boolean") out.supportsRewindFiles = raw.supportsRewindFiles;
  if (typeof raw.supportsRewindBoth === "boolean") out.supportsRewindBoth = raw.supportsRewindBoth;
  if (typeof raw.supportsDynamicModes === "boolean") out.supportsDynamicModes = raw.supportsDynamicModes;
  return Object.keys(out).length > 0 ? out : undefined;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizedWaitingOn(raw: RawAgentSnapshot): number {
  const explicit = nonNegativeInt(raw.waitingOn);
  if (explicit !== null) return explicit;
  return nonNegativeInt(raw.backgroundWork?.runningCount) ?? nonNegativeInt(raw.backgroundWork?.count) ?? 0;
}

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

function readTrimmedLabel(labels: Record<string, string> | null | undefined, key: string): string | null {
  const value = labels?.[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function looksLikeWorktreePath(cwd: string): boolean {
  const normalized = cwd.replace(/\\/g, "/");
  return normalized.includes("/.paseo/worktrees/") || normalized.includes("/.git/worktrees/");
}

function canonicalCheckoutRoot(value: string): string {
  const key = catalogRootKey(value);
  if (!key) return "";
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(key);
  if (driveMatch) {
    const rest = path.posix.normalize(driveMatch[2] ?? "/").replace(/\/+$/, "");
    return rest ? `${driveMatch[1]}${rest}` : `${driveMatch[1]}/`;
  }
  if (key.startsWith("/")) {
    return path.posix.normalize(key).replace(/\/+$/, "") || "/";
  }
  return path.posix.normalize(key).replace(/\/+$/, "");
}

function isDistinctWorktreeRoot(worktreeRoot: string | null | undefined, mainRepoRoot: string | null | undefined): boolean {
  const wt = worktreeRoot?.trim() ?? "";
  const main = mainRepoRoot?.trim() ?? "";
  if (!wt || !main) return false;
  return canonicalCheckoutRoot(wt) !== canonicalCheckoutRoot(main);
}

export function normalizeAgent(raw: RawAgentSnapshot, project?: RawAgentProject | null): NormalizedAgent {
  const status = AGENT_LIFECYCLES.includes(raw.status as (typeof AGENT_LIFECYCLES)[number])
    ? (raw.status as NormalizedAgent["status"])
    : "unknown";
  const permissions = Array.isArray(raw.pendingPermissions) ? raw.pendingPermissions : [];
  const resumable = raw.providerUnavailable === true || raw.persistence === null ? false
    : raw.persistence === undefined ? undefined : Boolean(raw.persistence.sessionId?.trim());
  const lastUsage = normalizedUsage(raw.lastUsage);
  const capabilities = normalizedCapabilities(raw.capabilities);
  const usageScopeKey = typeof raw.usageScopeKey === "string" && raw.usageScopeKey.trim() ? raw.usageScopeKey.trim() : null;
  const labels = raw.labels && typeof raw.labels === "object" ? { ...raw.labels } : undefined;
  const parentAgentId = readTrimmedLabel(labels, PARENT_AGENT_ID_LABEL);
  const parentServerId = readTrimmedLabel(labels, PARENT_SERVER_ID_LABEL);
  const rawBranch = typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : null;
  const checkoutBranch = typeof project?.checkout?.currentBranch === "string" && project.checkout.currentBranch.trim()
    ? project.checkout.currentBranch.trim()
    : null;
  const branch = checkoutBranch ?? rawBranch;
  const mainRepoRoot = typeof project?.checkout?.mainRepoRoot === "string" && project.checkout.mainRepoRoot.trim()
    ? project.checkout.mainRepoRoot.trim()
    : null;
  const cwd = raw.cwd ?? "";
  const checkout = project?.checkout;
  const distinctWorktree = isDistinctWorktreeRoot(checkout?.worktreeRoot, checkout?.mainRepoRoot);
  const authoritativeNotWorktree = checkout?.isGit === false
    || (checkout?.isPaseoOwnedWorktree === false && !distinctWorktree);
  const isWorktree = authoritativeNotWorktree
    ? false
    : checkout?.isPaseoOwnedWorktree === true
      || distinctWorktree
      || raw.isWorktree === true
      || looksLikeWorktreePath(cwd);
  return {
    id: raw.id,
    title: raw.title ?? null,
    provider: raw.provider ?? "unknown",
    model: raw.model ?? raw.runtimeInfo?.model ?? null,
    ...(raw.currentModeId === undefined ? {} : { modeId: raw.currentModeId }),
    ...(raw.thinkingOptionId === undefined ? {} : { thinkingOptionId: raw.thinkingOptionId }),
    ...(capabilities ? { capabilities } : {}),
    cwd,
    status,
    activeTurn: raw.activeTurn?.turnId
      ? { turnId: raw.activeTurn.turnId, startedAt: raw.activeTurn.startedAt ?? null }
      : null,
    pendingPermissions: normalizePendingPermissions(permissions, raw.provider ?? "unknown"),
    attentionReason: raw.attentionReason ?? null,
    requiresAttention: Boolean(raw.requiresAttention),
    lastError: raw.lastError ?? null,
    archivedAt: raw.archivedAt ?? null,
    updatedAt: raw.updatedAt ?? new Date(0).toISOString(),
    background: Boolean(raw.background),
    waitingOn: normalizedWaitingOn(raw),
    ...(raw.lastUserMessageAt === undefined ? {} : { lastUserMessageAt: raw.lastUserMessageAt }),
    ...(raw.nextTurnPending === undefined ? {} : { nextTurnPending: raw.nextTurnPending }),
    workspaceId: raw.workspaceId ?? null,
    ...(lastUsage ? { lastUsage } : {}),
    ...(usageScopeKey ? { usageScopeKey } : {}),
    ...(resumable === undefined ? {} : { resumable }),
    ...(labels ? { labels } : {}),
    ...(parentAgentId ? { parentAgentId } : {}),
    ...(parentServerId ? { parentServerId } : {}),
    ...(branch ? { branch } : {}),
    ...(isWorktree ? { isWorktree: true } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
  };
}

/** Preserve directory-supplied checkout metadata across incremental agent_update snapshots. */
export function mergePreservedAgentMetadata(previous: NormalizedAgent | undefined, next: NormalizedAgent): NormalizedAgent {
  if (!previous) return next;
  if (previous.cwd !== next.cwd || previous.workspaceId !== next.workspaceId) return next;
  const branch = next.branch ?? previous.branch;
  const isWorktree = next.isWorktree || previous.isWorktree;
  const mainRepoRoot = next.mainRepoRoot ?? previous.mainRepoRoot;
  const capabilities = next.capabilities ?? (previous.provider === next.provider ? previous.capabilities : undefined);
  if (
    branch === next.branch
    && Boolean(isWorktree) === Boolean(next.isWorktree)
    && mainRepoRoot === next.mainRepoRoot
    && capabilities === next.capabilities
  ) return next;
  return {
    ...next,
    ...(branch ? { branch } : {}),
    ...(isWorktree ? { isWorktree: true } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

/** Hydrate fleet presentation metadata from live or previously persisted snapshots. */
export function presentAgentFleetMetadata(agent: NormalizedAgent): {
  parentAgentId: string | null;
  parentServerId: string | null;
  contextUsedTokens: number | null;
  contextMaxTokens: number | null;
  pendingPermissionCount: number;
  branch: string | null;
  isWorktree: boolean;
} {
  const parentAgentId = agent.parentAgentId?.trim() || readTrimmedLabel(agent.labels, PARENT_AGENT_ID_LABEL);
  const parentServerId = agent.parentServerId?.trim() || readTrimmedLabel(agent.labels, PARENT_SERVER_ID_LABEL);
  return {
    parentAgentId,
    parentServerId,
    contextUsedTokens: agent.lastUsage?.contextWindowUsedTokens ?? null,
    contextMaxTokens: agent.lastUsage?.contextWindowMaxTokens ?? null,
    pendingPermissionCount: agent.pendingPermissions.length,
    branch: agent.branch?.trim() || null,
    isWorktree: Boolean(agent.isWorktree) || looksLikeWorktreePath(agent.cwd),
  };
}
