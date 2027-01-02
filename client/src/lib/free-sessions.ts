import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import type { MessageKey } from "./messages";

export type FreeSessionState =
  | "permission"
  | "error"
  | "running"
  | "initializing"
  | "finished_turn"
  | "idle"
  | "resumable";

export type FreeSessionDotTone = "danger" | "primary" | "success" | "neutral";
export type FreeSessionBadgeTone = FreeSessionDotTone | null;

export type LivePaseoHost = {
  id: string;
  name: string;
};

export type ProjectedFreeSession = {
  id: string;
  connectionId: string;
  hostName: string;
  workspaceId: string | null;
  title: string;
  cwd: string;
  dirName: string;
  branch: string | null;
  provider: string;
  model: string | null;
  state: FreeSessionState;
  tier: 1 | 2 | 3 | 4;
  dotTone: FreeSessionDotTone;
  badgeTone: FreeSessionBadgeTone;
  attention: boolean;
  resumable: boolean;
  activityAt: string;
  activityMs: number;
  paseoUrl: string | null;
};

export type ProjectLiveFreeSessionsOptions = {
  includeResumable?: boolean;
  connectionId?: string | null;
  query?: string;
};

/** Normalize POSIX and Windows directory paths for boundary-safe comparison. */
export function normalizeDirectoryPath(value: string): string {
  const unified = value.trim().replaceAll("\\", "/");
  if (!unified) return "";
  const trimmed = unified === "/" ? "/" : unified.replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** Extract the trailing directory name from a POSIX or Windows cwd path. */
export function directoryBasename(cwd: string): string {
  const unified = cwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!unified || unified === "/") return "";
  const slash = unified.lastIndexOf("/");
  const segment = slash >= 0 ? unified.slice(slash + 1) : unified;
  return segment.trim();
}

export function isPaseoConnection(connection: ConnectionDto): boolean {
  return (connection.driverType ?? "paseo") !== "webhook";
}

export function hasAnyPaseoHost(connections: readonly ConnectionDto[]): boolean {
  return connections.some(isPaseoConnection);
}

export function listLivePaseoHosts(connections: readonly ConnectionDto[]): LivePaseoHost[] {
  const hosts: LivePaseoHost[] = [];
  for (const connection of connections) {
    if (!isPaseoConnection(connection) || connection.freshness !== "live") continue;
    hosts.push({ id: connection.id, name: connection.name });
  }
  return hosts;
}

/** True when an agent is a top-level user-facing free session (not bound to a Folio stage, archived, subagent, or background). */
export function isUnmanagedFreeAgent(agent: AgentViewDto): boolean {
  if (agent.archivedAt !== null) return false;
  if (agent.activeStageBinding != null) return false;
  if (agent.linkedTask?.kind === "stage") return false;
  if (agent.labels?.["folio.task_id"]?.trim()) return false;
  if (agent.parentAgentId) return false;
  if (agent.background === true) return false;
  return true;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveActivity(agent: AgentViewDto): { activityAt: string; activityMs: number } {
  const updatedMs = parseTimestampMs(agent.updatedAt);
  const lastUserMs = parseTimestampMs(agent.lastUserMessageAt);
  if (lastUserMs > updatedMs && agent.lastUserMessageAt) {
    return { activityAt: agent.lastUserMessageAt, activityMs: lastUserMs };
  }
  return { activityAt: agent.updatedAt, activityMs: updatedMs };
}

function isClosedAgent(agent: AgentViewDto): boolean {
  return agent.status === "closed" || agent.execution === "closed";
}

function classifyAgent(agent: AgentViewDto): {
  state: FreeSessionState;
  tier: 1 | 2 | 3 | 4;
  dotTone: FreeSessionDotTone;
  badgeTone: FreeSessionBadgeTone;
  attention: boolean;
  resumable: boolean;
} {
  if (isClosedAgent(agent)) {
    return {
      state: "resumable",
      tier: 4,
      dotTone: "neutral",
      badgeTone: "neutral",
      attention: false,
      resumable: true,
    };
  }
  if (
    agent.pendingPermissions.length > 0
    || (agent.pendingPermissionCount ?? 0) > 0
    || agent.execution === "permission"
    || (agent.requiresAttention && agent.attentionReason === "permission")
  ) {
    return {
      state: "permission",
      tier: 1,
      dotTone: "danger",
      badgeTone: "danger",
      attention: true,
      resumable: false,
    };
  }
  if (
    agent.execution === "error"
    || agent.status === "error"
    || (agent.requiresAttention && agent.attentionReason === "error")
  ) {
    return {
      state: "error",
      tier: 1,
      dotTone: "danger",
      badgeTone: "danger",
      attention: true,
      resumable: false,
    };
  }
  if (agent.execution === "running" || agent.status === "running" || agent.activeTurn !== null) {
    return {
      state: "running",
      tier: 2,
      dotTone: "primary",
      badgeTone: "primary",
      attention: false,
      resumable: false,
    };
  }
  if (agent.execution === "initializing" || agent.status === "initializing") {
    return {
      state: "initializing",
      tier: 2,
      dotTone: "primary",
      badgeTone: "primary",
      attention: false,
      resumable: false,
    };
  }
  if (agent.execution === "finished_turn" || (agent.requiresAttention && agent.attentionReason === "finished")) {
    return {
      state: "finished_turn",
      tier: 3,
      dotTone: "success",
      badgeTone: "success",
      attention: false,
      resumable: false,
    };
  }
  return {
    state: "idle",
    tier: 3,
    dotTone: "neutral",
    badgeTone: null,
    attention: false,
    resumable: false,
  };
}

export function matchesFreeSessionQuery(session: ProjectedFreeSession, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  const fields = [
    session.title,
    session.dirName,
    session.cwd,
    session.branch ?? "",
    session.hostName,
    session.id,
    session.model ?? "",
    session.provider,
  ];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

/**
 * Single source of truth for projecting free Paseo sessions across Overview Deck,
 * Site-wide Session Drawer, and Cmd+K Global Search.
 */
export function projectLiveFreeSessions(
  connections: readonly ConnectionDto[],
  options: ProjectLiveFreeSessionsOptions = {},
): ProjectedFreeSession[] {
  const includeResumable = options.includeResumable === true;
  const targetConnectionId = options.connectionId?.trim() || null;
  const query = options.query?.trim() || "";
  const rows: ProjectedFreeSession[] = [];

  for (const connection of connections) {
    if (!isPaseoConnection(connection) || connection.freshness !== "live") continue;
    if (targetConnectionId && connection.id !== targetConnectionId) continue;

    for (const agent of connection.agents) {
      if (!isUnmanagedFreeAgent(agent)) continue;
      if (isClosedAgent(agent)) {
        if (!includeResumable || agent.resumable !== true) continue;
      }

      const dirName = directoryBasename(agent.cwd);
      const title = agent.title?.trim() || dirName || agent.id.slice(0, 8);
      const { activityAt, activityMs } = resolveActivity(agent);
      const classified = classifyAgent(agent);

      const row: ProjectedFreeSession = {
        id: agent.id,
        connectionId: connection.id,
        hostName: connection.name,
        workspaceId: agent.workspaceId?.trim() || null,
        title,
        cwd: agent.cwd,
        dirName,
        branch: agent.branch?.trim() || null,
        provider: agent.provider,
        model: agent.model?.trim() || null,
        ...classified,
        activityAt,
        activityMs,
        paseoUrl: agent.paseoUrl ?? null,
      };
      if (query && !matchesFreeSessionQuery(row, query)) continue;
      rows.push(row);
    }
  }

  return rows.sort((left, right) => (
    left.tier - right.tier
    || right.activityMs - left.activityMs
    || left.id.localeCompare(right.id)
  ));
}

export function hasAttentionFreeSession(connections: readonly ConnectionDto[]): boolean {
  return projectLiveFreeSessions(connections).some((session) => session.attention);
}

export function freeSessionStatusLabelKey(state: FreeSessionState): MessageKey | null {
  switch (state) {
    case "permission":
      return "freeSessionStatusPermission";
    case "error":
      return "freeSessionStatusError";
    case "running":
    case "initializing":
      return "freeSessionStatusRunning";
    case "finished_turn":
      return "freeSessionStatusReplied";
    case "resumable":
      return "freeSessionStatusResumable";
    case "idle":
      return null;
  }
}

/**
 * Resolve a fallback workspace by normalized cwd (exact match first, then longest
 * path-boundary prefix match, preferring active workspaces over archived ones).
 */
export function matchWorkspaceByCwd(
  workspaces: readonly WorkspaceSummaryDto[],
  cwd: string,
): WorkspaceSummaryDto | null {
  const target = normalizeDirectoryPath(cwd);
  if (!target) return null;

  let best: { workspace: WorkspaceSummaryDto; rank: number; length: number } | null = null;

  for (const workspace of workspaces) {
    const activeBonus = workspace.archivedAt ? 0 : 100;
    const candidates: Array<{ raw: string | null; fieldBonus: number }> = [
      { raw: workspace.workspaceDirectory, fieldBonus: 20 },
      { raw: workspace.projectRootPath, fieldBonus: 10 },
    ];
    for (const candidate of candidates) {
      if (!candidate.raw) continue;
      const dir = normalizeDirectoryPath(candidate.raw);
      if (!dir) continue;
      const exact = dir === target;
      const nested = !exact && target.startsWith(dir === "/" ? "/" : `${dir}/`);
      if (!exact && !nested) continue;
      const rank = activeBonus + (exact ? 50 : 0) + candidate.fieldBonus;
      if (!best || rank > best.rank || (rank === best.rank && dir.length > best.length)) {
        best = { workspace, rank, length: dir.length };
      }
    }
  }

  return best?.workspace ?? null;
}
