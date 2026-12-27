import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";

export type FreeSessionColumn = "in_progress" | "blocked" | "awaiting_review";
export type FreeSessionChipKind = "running" | "initializing" | "permission" | "error" | "finished_turn" | "idle";

export type FreeSessionFilters = {
  projectId: string;
  status: string;
  priority: string;
  taskTypeId?: string;
  onlyWaiting: boolean;
  onlyFinished: boolean;
  query: string;
};

export type BoardFreeSession = {
  id: string;
  title: string;
  connectionId: string;
  hostName: string;
  projectId: string | null;
  projectName: string;
  column: FreeSessionColumn;
  chipKind: FreeSessionChipKind;
  archivable: boolean;
  paseoUrl: string | null;
  provider: string;
  model: string | null;
  cwd: string;
  updatedAt: string;
};

/** Read-only projection of active unmanaged sessions from live hosts for the board/list. */
export function projectFreeSessions(input: {
  connections: ConnectionDto[];
  projects: ProjectDto[];
  enabled: boolean;
  filters: FreeSessionFilters;
}): BoardFreeSession[] {
  if (!input.enabled) return [];
  const { filters } = input;
  if (filters.onlyWaiting || filters.onlyFinished || filters.priority.trim() !== "" || (filters.taskTypeId ?? "").trim() !== "") return [];
  const query = filters.query.trim().toLowerCase();
  const defaultProject = input.projects.find((project) => project.isDefault) ?? null;
  const rows: BoardFreeSession[] = [];
  for (const connection of input.connections) {
    if (connection.freshness !== "live") continue;
    for (const agent of connection.agents) {
      if (agent.archivedAt !== null || agent.activeStageBinding || agent.labels?.["folio.task_id"]?.trim()) continue;
      if (agent.status === "closed" || agent.execution === "closed") continue;
      const project = projectForDirectory(input.projects, connection.id, agent.cwd) ?? defaultProject;
      const row: BoardFreeSession = {
        id: agent.id,
        title: agent.title?.trim() || agent.id.slice(0, 8),
        connectionId: connection.id,
        hostName: connection.name,
        projectId: project?.id ?? null,
        projectName: project?.name ?? connection.name,
        column: sessionColumn(agent),
        chipKind: sessionChipKind(agent),
        archivable: sessionArchivable(agent),
        paseoUrl: agent.paseoUrl ?? null,
        provider: agent.provider,
        model: agent.model?.trim() || null,
        cwd: agent.cwd,
        updatedAt: agent.updatedAt,
      };
      if (filters.projectId && row.projectId !== filters.projectId) continue;
      if (filters.status && row.column !== filters.status) continue;
      if (query && !matchesQuery(row, query)) continue;
      rows.push(row);
    }
  }
  return rows.sort((left, right) =>
    (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0) || left.id.localeCompare(right.id));
}

/** Longest path-boundary match on the same connection; null when nothing applies. */
export function projectForDirectory(projects: readonly ProjectDto[], connectionId: string, cwd: string): ProjectDto | null {
  const target = normalizeDirectory(cwd);
  if (!target) return null;
  let best: { project: ProjectDto; length: number } | null = null;
  for (const project of projects) {
    if (project.archivedAt) continue;
    if (project.defaultConnectionId !== connectionId) continue;
    const dir = normalizeDirectory(project.defaultCwd);
    if (!dir) continue;
    const exact = dir === target;
    const nested = target.startsWith(dir === "/" ? "/" : `${dir}/`);
    if (!exact && !nested) continue;
    if (!best || dir.length > best.length) best = { project, length: dir.length };
  }
  return best?.project ?? null;
}

function normalizeDirectory(value: string): string {
  const unified = value.trim().replaceAll("\\", "/");
  const trimmed = unified === "/" ? "/" : unified.replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function sessionColumn(agent: AgentViewDto): FreeSessionColumn {
  if (agent.pendingPermissions.length > 0 || agent.execution === "permission" || agent.execution === "error" || agent.status === "error") {
    return "blocked";
  }
  if (agent.execution === "running" || agent.execution === "initializing" || agent.status === "running" || agent.status === "initializing") {
    return "in_progress";
  }
  return "awaiting_review";
}

function sessionChipKind(agent: AgentViewDto): FreeSessionChipKind {
  if (agent.pendingPermissions.length > 0 || agent.execution === "permission") return "permission";
  if (agent.execution === "error" || agent.status === "error") return "error";
  if (agent.execution === "running" || agent.status === "running") return "running";
  if (agent.execution === "initializing" || agent.status === "initializing") return "initializing";
  return agent.execution === "finished_turn" ? "finished_turn" : "idle";
}

export type FreeSessionArchiveBlockReason =
  | "already_archiving"
  | "host_offline"
  | "removed_or_bound"
  | "permission"
  | "error"
  | "running"
  | "unavailable";

export type FreeSessionArchiveAvailability =
  | { archivable: true; reason: null }
  | { archivable: false; reason: FreeSessionArchiveBlockReason };

/** Read the current title and host name for a composite session key so confirmation freezes drop-time names. */
export function resolveLiveFreeSessionSnapshot(
  connections: readonly ConnectionDto[],
  connectionId: string,
  agentId: string,
): { connectionId: string; agentId: string; title: string; hostName: string } | null {
  const connection = connections.find((item) => item.id === connectionId);
  if (!connection) return null;
  const agent = connection.agents.find((item) => item.id === agentId);
  if (!agent) return null;
  return {
    connectionId: connection.id,
    agentId: agent.id,
    title: agent.title?.trim() || agent.id.slice(0, 8),
    hostName: connection.name,
  };
}

/** Re-validate a free session snapshot against live connection state before archiving. */
export function evaluateFreeSessionArchiveState(input: {
  connections: readonly ConnectionDto[];
  connectionId: string;
  agentId: string;
  archivingKeys: ReadonlySet<string>;
}): FreeSessionArchiveAvailability {
  if (input.archivingKeys.has(`${input.connectionId}:${input.agentId}`)) {
    return { archivable: false, reason: "already_archiving" };
  }
  const connection = input.connections.find((item) => item.id === input.connectionId);
  if (!connection || connection.freshness !== "live") {
    return { archivable: false, reason: "host_offline" };
  }
  const agent = connection.agents.find((item) => item.id === input.agentId);
  if (!agent || agent.archivedAt !== null || agent.activeStageBinding || agent.labels?.["folio.task_id"]?.trim()) {
    return { archivable: false, reason: "removed_or_bound" };
  }
  if (agent.status === "closed" || agent.execution === "closed") {
    return { archivable: false, reason: "removed_or_bound" };
  }
  if (agent.pendingPermissions.length > 0 || agent.execution === "permission") {
    return { archivable: false, reason: "permission" };
  }
  if (agent.status === "error" || agent.execution === "error") {
    return { archivable: false, reason: "error" };
  }
  if (agent.status === "running" || agent.status === "initializing" || agent.execution === "running" || agent.execution === "initializing") {
    return { archivable: false, reason: "running" };
  }
  if (!sessionArchivable(agent)) {
    return { archivable: false, reason: "unavailable" };
  }
  return { archivable: true, reason: null };
}

/** Only an idle awaiting-acceptance session with no active turn or pending permission may be archived from the board. */
function sessionArchivable(agent: AgentViewDto): boolean {
  return sessionColumn(agent) === "awaiting_review"
    && agent.status === "idle"
    && agent.activeTurn === null
    && agent.pendingPermissions.length === 0
    && (agent.execution === "idle" || agent.execution === "finished_turn");
}

function matchesQuery(row: BoardFreeSession, query: string): boolean {
  const fields = [row.title, row.id, row.hostName, row.provider, row.model ?? "", row.cwd, row.projectName];
  return fields.some((field) => field.toLowerCase().includes(query));
}
