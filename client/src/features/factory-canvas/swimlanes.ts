import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { StageKind, TaskStatus, WorkflowState } from "@shared/vocab";
import { projectForDirectory } from "@/features/board/free-sessions";
import { projectDriverState } from "@/features/overview/deck-capabilities";
import type { FactoryGroupBy } from "./deck-mode";

export const HOST_UNKNOWN_LANE_ID = "__host_unknown__";
export const UNASSIGNED_FREE_LANE_ID = "__unassigned_free__";

export type FactoryTaskCard = {
  kind: "task";
  id: string;
  taskId: string;
  title: string;
  projectId: string | null;
  projectName: string;
  status: TaskStatus;
  workflowState: WorkflowState;
  stageName: string | null;
  stageKind: StageKind | null;
  stagePosition: number | null;
  stageCount: number;
  driverType: "paseo" | "webhook" | null;
  connectionId: string | null;
  hostName: string | null;
  updatedAt: string;
  inboxItem: InboxItemDto | null;
  task: TaskDto | null;
};

export type FactoryFreeAgentCard = {
  kind: "free_agent";
  id: string;
  connectionId: string;
  hostName: string;
  workspaceId: string | null;
  agentId: string;
  title: string;
  cwd: string;
  branch: string | null;
  isWorktree: boolean;
  provider: string;
  model: string | null;
  status: AgentViewDto["status"];
  execution: string;
  updatedAt: string;
  projectId: string | null;
  projectName: string | null;
  pendingPermissionsCount: number;
  freshness: ConnectionDto["freshness"];
};

export type FactoryCard = FactoryTaskCard | FactoryFreeAgentCard;

export type FactorySwimlane = {
  id: string;
  kind: "host" | "host_unknown" | "project" | "unassigned_free";
  title: string;
  subtitle: string;
  subtitleByLanguage?: { "zh-CN": string; en: string };
  connectionId: string | null;
  projectId: string | null;
  driverType: "paseo" | "webhook" | null;
  freshness: ConnectionDto["freshness"] | null;
  archivedProject?: boolean;
  cards: FactoryCard[];
};

export function isUnmanagedFreeAgent(agent: AgentViewDto): boolean {
  if (agent.archivedAt !== null) return false;
  if (agent.status === "closed" || agent.execution === "closed") return false;
  if (agent.activeStageBinding != null) return false;
  if (agent.labels?.["folio.task_id"]?.trim()) return false;
  return true;
}

export function connectionDriverKind(connection: ConnectionDto): "paseo" | "webhook" {
  return connection.driverType === "webhook" || connection.transport === "webhook" ? "webhook" : "paseo";
}

function sortCards(cards: FactoryCard[]): FactoryCard[] {
  return [...cards].sort((left, right) => {
    const leftInbox = left.kind === "task" && left.inboxItem ? 0 : 1;
    const rightInbox = right.kind === "task" && right.inboxItem ? 0 : 1;
    if (leftInbox !== rightInbox) return leftInbox - rightInbox;
    const leftTime = Date.parse(left.updatedAt) || 0;
    const rightTime = Date.parse(right.updatedAt) || 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return left.id.localeCompare(right.id);
  });
}

export function buildFactoryCards({
  connections,
  projects,
  inbox,
  activeTasks,
  templates = [],
}: {
  connections: readonly ConnectionDto[];
  projects: readonly ProjectDto[];
  inbox: readonly InboxItemDto[];
  activeTasks: readonly TaskDto[];
  templates?: readonly WorkflowTemplateDto[];
}): FactoryCard[] {
  const connById = new Map(connections.map((conn) => [conn.id, conn]));
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const projectByName = new Map(projects.map((project) => [project.name, project]));

  // Direct factual mapping from loaded connection agents' activeStageBinding.
  const bindingHostByTaskId = new Map<string, ConnectionDto>();
  for (const conn of connections) {
    for (const agent of conn.agents) {
      if (agent.activeStageBinding?.taskId && !bindingHostByTaskId.has(agent.activeStageBinding.taskId)) {
        bindingHostByTaskId.set(agent.activeStageBinding.taskId, conn);
      }
    }
  }

  const inboxByTaskId = new Map(inbox.map((item) => [item.taskId, item]));
  const taskById = new Map<string, TaskDto>();
  for (const task of activeTasks) {
    if (task.status === "done" || task.status === "closed") continue;
    taskById.set(task.id, task);
  }

  const taskIds = new Set<string>([...inboxByTaskId.keys(), ...taskById.keys()]);
  const cards: FactoryCard[] = [];

  for (const taskId of taskIds) {
    const inboxItem = inboxByTaskId.get(taskId) ?? null;
    const task = taskById.get(taskId) ?? null;
    const project = (task ? projectById.get(task.projectId) : null)
      ?? (inboxItem ? projectByName.get(inboxItem.projectName) ?? null : null);

    // A11: Never infer host from project defaultConnectionId when currentAgent/binding is absent.
    const rawConnId = task?.currentAgent?.connectionId
      ?? bindingHostByTaskId.get(taskId)?.id
      ?? null;
    const resolvedConn = rawConnId ? connById.get(rawConnId) ?? null : null;

    const driverFromConn = resolvedConn ? connectionDriverKind(resolvedConn) : null;
    const driverFromProject = project
      ? projectDriverState(project, connections as ConnectionDto[], templates as WorkflowTemplateDto[]).driver
      : null;

    cards.push({
      kind: "task",
      id: `task:${taskId}`,
      taskId,
      title: task?.title ?? inboxItem?.title ?? taskId,
      projectId: task?.projectId ?? project?.id ?? null,
      projectName: task?.projectName ?? inboxItem?.projectName ?? project?.name ?? "",
      status: task?.status ?? inboxItem?.status ?? "in_progress",
      workflowState: task?.workflowState ?? inboxItem?.workflowState ?? "idle",
      stageName: task?.currentStageName ?? inboxItem?.stageName ?? null,
      stageKind: task?.currentStageKind ?? inboxItem?.stageKind ?? null,
      stagePosition: task?.currentStagePosition ?? null,
      stageCount: task?.stageCount ?? 0,
      driverType: driverFromConn ?? driverFromProject ?? null,
      connectionId: resolvedConn?.id ?? null,
      hostName: resolvedConn?.name ?? task?.currentAgent?.hostName ?? inboxItem?.permissionContext?.hostName ?? null,
      updatedAt: task?.updatedAt ?? inboxItem?.updatedAt ?? "",
      inboxItem,
      task,
    });
  }

  // Unmanaged free agents from Paseo hosts only (excluding archived, closed, activeStageBinding, folio.task_id).
  for (const conn of connections) {
    if (connectionDriverKind(conn) === "webhook") continue;
    for (const agent of conn.agents) {
      if (!isUnmanagedFreeAgent(agent)) continue;
      const matchedProject = projectForDirectory(projects, conn.id, agent.cwd);
      cards.push({
        kind: "free_agent",
        id: `free:${conn.id}:${agent.id}`,
        connectionId: conn.id,
        hostName: conn.name,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        title: agent.title?.trim() || agent.id.slice(0, 8),
        cwd: agent.cwd,
        branch: agent.branch ?? null,
        isWorktree: Boolean(agent.isWorktree),
        provider: agent.provider,
        model: agent.model ?? null,
        status: agent.status,
        execution: agent.execution,
        updatedAt: agent.updatedAt,
        projectId: matchedProject?.id ?? null,
        projectName: matchedProject?.name ?? null,
        pendingPermissionsCount: agent.pendingPermissionCount ?? agent.pendingPermissions.length,
        freshness: conn.freshness,
      });
    }
  }

  return sortCards(cards);
}

export function buildFactorySwimlanes({
  connections,
  projects,
  inbox,
  activeTasks,
  groupBy,
  templates = [],
}: {
  connections: readonly ConnectionDto[];
  projects: readonly ProjectDto[];
  inbox: readonly InboxItemDto[];
  activeTasks: readonly TaskDto[];
  groupBy: FactoryGroupBy;
  templates?: readonly WorkflowTemplateDto[];
}): { lanes: FactorySwimlane[]; cards: FactoryCard[]; liveHostCount: number } {
  const cards = buildFactoryCards({ connections, projects, inbox, activeTasks, templates });
  const liveHostCount = connections.filter((conn) => conn.freshness === "live").length;

  if (groupBy === "host") {
    const laneMap = new Map<string, FactorySwimlane>();
    const lanes: FactorySwimlane[] = [];

    for (const conn of connections) {
      const lane: FactorySwimlane = {
        id: conn.id,
        kind: "host",
        title: conn.name,
        subtitle: conn.place,
        subtitleByLanguage: conn.placeText,
        connectionId: conn.id,
        projectId: null,
        driverType: connectionDriverKind(conn),
        freshness: conn.freshness,
        cards: [],
      };
      laneMap.set(conn.id, lane);
      lanes.push(lane);
    }

    const unknownCards: FactoryCard[] = [];
    for (const card of cards) {
      const hostLane = card.connectionId ? laneMap.get(card.connectionId) : undefined;
      if (hostLane) hostLane.cards.push(card);
      else unknownCards.push(card);
    }

    if (unknownCards.length > 0) {
      lanes.push({
        id: HOST_UNKNOWN_LANE_ID,
        kind: "host_unknown",
        title: "",
        subtitle: "",
        connectionId: null,
        projectId: null,
        driverType: null,
        freshness: null,
        cards: sortCards(unknownCards),
      });
    }

    return { lanes, cards, liveHostCount };
  }

  // Group by project: active projects + archived projects that still have cards + unassigned free sessions.
  const cardsByProjectId = new Map<string, FactoryCard[]>();
  const unassigned: FactoryCard[] = [];
  for (const card of cards) {
    if (card.projectId) {
      const bucket = cardsByProjectId.get(card.projectId) ?? [];
      bucket.push(card);
      cardsByProjectId.set(card.projectId, bucket);
    } else {
      unassigned.push(card);
    }
  }

  const lanes: FactorySwimlane[] = [];
  for (const project of projects) {
    const bucket = cardsByProjectId.get(project.id) ?? [];
    if (project.archivedAt && bucket.length === 0) continue;
    const driver = projectDriverState(project, connections as ConnectionDto[], templates as WorkflowTemplateDto[]).driver;
    lanes.push({
      id: project.id,
      kind: "project",
      title: project.name,
      subtitle: project.defaultCwd || project.summary || "",
      connectionId: project.defaultConnectionId,
      projectId: project.id,
      driverType: driver,
      freshness: null,
      archivedProject: Boolean(project.archivedAt),
      cards: sortCards(bucket),
    });
  }

  if (unassigned.length > 0) {
    lanes.push({
      id: UNASSIGNED_FREE_LANE_ID,
      kind: "unassigned_free",
      title: "",
      subtitle: "",
      connectionId: null,
      projectId: null,
      driverType: null,
      freshness: null,
      cards: sortCards(unassigned),
    });
  }

  return { lanes, cards, liveHostCount };
}
