import type { AgentLinkedTaskDto, AgentViewDto } from "./dto/connection.js";

export const FLEET_PARENT_AGENT_LABEL = "paseo.parent-agent-id";
export const FLEET_PARENT_SERVER_LABEL = "paseo.parent-server-id";

export type FleetFilter = "all" | "running" | "attention" | "unlinked";
export type FleetScope = "active" | "all";
export type FleetHealth = "running" | "attention" | "idle" | "unconfirmed" | "closed";

export type FleetCounts = {
  totalNodes: number;
  runningCount: number;
  attentionCount: number;
  idleCount: number;
  unconfirmedCount: number;
  closedCount: number;
  linkedTaskCount: number;
  unlinkedCount: number;
};

export type FleetTreeNode = {
  agent: AgentViewDto;
  parentId: string | null;
  missingParentId: string | null;
  depth: number;
  health: FleetHealth;
  linkedTask: AgentLinkedTaskDto | null;
  isLinked: boolean;
  matched: boolean;
  children: FleetTreeNode[];
  counts: FleetCounts;
};

export type FleetForest = {
  roots: FleetTreeNode[];
  counts: FleetCounts;
  hasHierarchy: boolean;
};

export type BuildFleetOptions = {
  scope?: FleetScope;
  filter?: FleetFilter;
  query?: string;
};

export function emptyFleetCounts(): FleetCounts {
  return {
    totalNodes: 0,
    runningCount: 0,
    attentionCount: 0,
    idleCount: 0,
    unconfirmedCount: 0,
    closedCount: 0,
    linkedTaskCount: 0,
    unlinkedCount: 0,
  };
}

export function isActiveFleetAgent(agent: Pick<AgentViewDto, "status" | "execution" | "archivedAt">): boolean {
  return agent.archivedAt === null && agent.status !== "closed" && agent.execution !== "closed";
}

export function readParentAgentId(agent: Pick<AgentViewDto, "id" | "parentAgentId" | "labels">): string | null {
  const direct = typeof agent.parentAgentId === "string" ? agent.parentAgentId.trim() : "";
  const fromLabel = typeof agent.labels?.[FLEET_PARENT_AGENT_LABEL] === "string"
    ? agent.labels[FLEET_PARENT_AGENT_LABEL].trim()
    : "";
  const candidate = direct || fromLabel;
  if (!candidate || candidate === agent.id) return null;
  return candidate;
}

export function resolveLinkedTask(agent: Pick<AgentViewDto, "activeStageBinding" | "linkedTask">): AgentLinkedTaskDto | null {
  if (agent.activeStageBinding) {
    return {
      taskId: agent.activeStageBinding.taskId,
      taskTitle: agent.activeStageBinding.taskTitle,
      kind: "stage",
      stageId: agent.activeStageBinding.stageId,
      stageName: agent.activeStageBinding.stageName,
      runId: agent.activeStageBinding.runId,
    };
  }
  return agent.linkedTask ?? null;
}

export function isAgentLinkedToTask(agent: Pick<AgentViewDto, "activeStageBinding" | "linkedTask" | "labels">): boolean {
  if (resolveLinkedTask(agent) !== null) return true;
  return Boolean(agent.labels?.["folio.task_id"]?.trim());
}

export function isCriticalFleetAttention(
  agent: Pick<AgentViewDto, "execution" | "status" | "pendingPermissions" | "pendingPermissionCount">,
): boolean {
  const permissions = agent.pendingPermissionCount ?? agent.pendingPermissions.length;
  return permissions > 0
    || agent.execution === "permission"
    || agent.execution === "error"
    || agent.status === "error";
}

/**
 * Honest execution health classification.
 * Never reports "running" when the host snapshot is stale or disconnected.
 */
export function classifyFleetHealth(agent: Pick<AgentViewDto, "snapshot" | "execution" | "status" | "pendingPermissions" | "pendingPermissionCount" | "attentionReason">): FleetHealth {
  const needsAttention = isCriticalFleetAttention(agent) || agent.execution === "finished_turn";
  if (agent.snapshot !== "live") {
    if (needsAttention) return "attention";
    if (
      agent.execution === "unconfirmed"
      || agent.execution === "running"
      || agent.execution === "initializing"
      || agent.status === "running"
      || agent.status === "initializing"
    ) {
      return "unconfirmed";
    }
    if (agent.execution === "closed" || agent.status === "closed") return "closed";
    return "idle";
  }
  if (needsAttention) return "attention";
  if (agent.execution === "unconfirmed") return "unconfirmed";
  if (agent.execution === "running" || agent.execution === "initializing") return "running";
  if (agent.execution === "closed" || agent.status === "closed") return "closed";
  return "idle";
}

function healthSortRank(health: FleetHealth): number {
  switch (health) {
    case "attention": return 0;
    case "running": return 1;
    case "unconfirmed": return 2;
    case "idle": return 3;
    case "closed": return 4;
  }
}

function compareAgents(left: AgentViewDto, right: AgentViewDto): number {
  const rankDiff = healthSortRank(classifyFleetHealth(left)) - healthSortRank(classifyFleetHealth(right));
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0);
  if (timeDiff !== 0) return timeDiff;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function addSelfToCounts(counts: FleetCounts, health: FleetHealth, isLinked: boolean): void {
  counts.totalNodes += 1;
  if (health === "running") counts.runningCount += 1;
  else if (health === "attention") counts.attentionCount += 1;
  else if (health === "unconfirmed") counts.unconfirmedCount += 1;
  else if (health === "closed") counts.closedCount += 1;
  else counts.idleCount += 1;
  if (isLinked) counts.linkedTaskCount += 1;
  else counts.unlinkedCount += 1;
}

function mergeCounts(target: FleetCounts, source: FleetCounts): void {
  target.totalNodes += source.totalNodes;
  target.runningCount += source.runningCount;
  target.attentionCount += source.attentionCount;
  target.idleCount += source.idleCount;
  target.unconfirmedCount += source.unconfirmedCount;
  target.closedCount += source.closedCount;
  target.linkedTaskCount += source.linkedTaskCount;
  target.unlinkedCount += source.unlinkedCount;
}

function nodeMatchesFilter(
  agent: AgentViewDto,
  health: FleetHealth,
  linkedTask: AgentLinkedTaskDto | null,
  isLinked: boolean,
  filter: FleetFilter,
  needle: string,
): boolean {
  if (filter === "running" && health !== "running") return false;
  if (filter === "attention" && health !== "attention") return false;
  if (filter === "unlinked" && isLinked) return false;
  if (!needle) return true;
  const fields = [
    agent.title ?? "",
    agent.id,
    agent.provider,
    agent.model ?? "",
    agent.cwd,
    agent.branch ?? "",
    linkedTask?.taskTitle ?? "",
    linkedTask?.stageName ?? "",
  ];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

function breakCycles(
  orderedIds: readonly string[],
  rawParentById: ReadonlyMap<string, string | null>,
): Map<string, string | null> {
  const effectiveParent = new Map<string, string | null>();
  for (const id of orderedIds) effectiveParent.set(id, rawParentById.get(id) ?? null);

  // 0 = unvisited, 1 = visiting, 2 = done
  const state = new Map<string, 0 | 1 | 2>();
  for (const startId of orderedIds) {
    if (state.get(startId) === 2) continue;
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let current: string | null = startId;
    while (current && state.get(current) !== 2) {
      const seenAt = pathIndex.get(current);
      if (seenAt !== undefined) {
        // Pick deterministic root inside the cycle (lexicographically smallest id)
        // and detach its parent pointer so every node remains reachable.
        const cycle = path.slice(seenAt);
        let rootId = cycle[0]!;
        for (const member of cycle) {
          if (member < rootId) rootId = member;
        }
        effectiveParent.set(rootId, null);
        break;
      }
      pathIndex.set(current, path.length);
      path.push(current);
      state.set(current, 1);
      const next: string | null = effectiveParent.get(current) ?? null;
      current = next && effectiveParent.has(next) ? next : null;
    }
    for (const visited of path) state.set(visited, 2);
  }
  return effectiveParent;
}

/**
 * Build a deterministic, cycle-safe, orphan-safe orchestration forest from a flat list of Paseo agents.
 */
export function buildFleetForest(
  agents: readonly AgentViewDto[],
  options: BuildFleetOptions = {},
): FleetForest {
  const scope = options.scope ?? "all";
  const filter = options.filter ?? "all";
  const needle = (options.query ?? "").trim().toLowerCase();

  const scoped = scope === "active" ? agents.filter(isActiveFleetAgent) : [...agents];
  // Deduplicate by id (last wins) and sort deterministically.
  const byId = new Map<string, AgentViewDto>();
  for (const agent of scoped) byId.set(agent.id, agent);
  const ordered = [...byId.values()].sort(compareAgents);
  const orderedIds = ordered.map((agent) => agent.id);

  const rawParentById = new Map<string, string | null>();
  for (const agent of ordered) {
    rawParentById.set(agent.id, readParentAgentId(agent));
  }
  const resolvedParentById = breakCycles(orderedIds, rawParentById);

  const childrenByParent = new Map<string, AgentViewDto[]>();
  const rootAgents: AgentViewDto[] = [];
  let hasHierarchy = false;

  for (const agent of ordered) {
    const parentId = resolvedParentById.get(agent.id) ?? null;
    if (parentId && byId.has(parentId)) {
      hasHierarchy = true;
      const list = childrenByParent.get(parentId);
      if (list) list.push(agent);
      else childrenByParent.set(parentId, [agent]);
    } else {
      rootAgents.push(agent);
    }
  }

  const buildNode = (agent: AgentViewDto, depth: number): FleetTreeNode | null => {
    const rawParent = rawParentById.get(agent.id) ?? null;
    const parentId = resolvedParentById.get(agent.id) ?? null;
    const resolvedParent = parentId && byId.has(parentId) ? parentId : null;
    const missingParentId = resolvedParent === null && rawParent !== null && !byId.has(rawParent) ? rawParent : null;

    const health = classifyFleetHealth(agent);
    const linkedTask = resolveLinkedTask(agent);
    const isLinked = isAgentLinkedToTask(agent);
    const matched = nodeMatchesFilter(agent, health, linkedTask, isLinked, filter, needle);

    const rawChildren = childrenByParent.get(agent.id) ?? [];
    const builtChildren: FleetTreeNode[] = [];
    for (const child of rawChildren) {
      const built = buildNode(child, depth + 1);
      if (built) builtChildren.push(built);
    }

    if (!matched && builtChildren.length === 0) return null;

    const counts = emptyFleetCounts();
    addSelfToCounts(counts, health, isLinked);
    for (const child of builtChildren) mergeCounts(counts, child.counts);

    return {
      agent,
      parentId: resolvedParent,
      missingParentId,
      depth,
      health,
      linkedTask,
      isLinked,
      matched,
      children: builtChildren,
      counts,
    };
  };

  const roots: FleetTreeNode[] = [];
  const counts = emptyFleetCounts();
  for (const root of rootAgents) {
    const built = buildNode(root, 0);
    if (!built) continue;
    roots.push(built);
    mergeCounts(counts, built.counts);
  }

  return { roots, counts, hasHierarchy };
}

/** Count visible nodes across a forest (for summaries and test assertions). */
export function flattenFleetForest(roots: readonly FleetTreeNode[]): FleetTreeNode[] {
  const flat: FleetTreeNode[] = [];
  const visit = (nodes: readonly FleetTreeNode[]) => {
    for (const node of nodes) {
      flat.push(node);
      if (node.children.length > 0) visit(node.children);
    }
  };
  visit(roots);
  return flat;
}
