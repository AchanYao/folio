import type { AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";

export type SideChatMainContext =
  | {
      kind: "task";
      taskId: string;
      projectId: string | null;
      connectionId: string | null;
      workspaceId: string | null;
      cwd: string | null;
      agentId: string | null;
    }
  | {
      kind: "workspace";
      connectionId: string;
      workspaceId: string;
      cwd: string | null;
      projectId: string | null;
      agentId: string | null;
    };

export type SideChatFreeAgentTarget = {
  kind: "free_agent";
  key: string;
  group: "same_workspace" | "other_live_free";
  connectionId: string;
  hostName: string;
  workspaceId: string | null;
  agentId: string;
  label: string;
  cwd: string;
  provider: string;
  model: string | null;
  freshness: ConnectionDto["freshness"];
  streamable: boolean;
};

export type SideChatManagedTaskTarget = {
  kind: "managed_task";
  key: string;
  group: "same_project_task";
  taskId: string;
  title: string;
  projectName: string;
  stageName: string | null;
  hostName: string | null;
  label: string;
};

export type SideChatTarget = SideChatFreeAgentTarget | SideChatManagedTaskTarget;

export type SideChatTargetGroups = {
  sameWorkspaceFree: SideChatFreeAgentTarget[];
  sameProjectTasks: SideChatManagedTaskTarget[];
  otherLiveFree: SideChatFreeAgentTarget[];
  all: SideChatTarget[];
};

function normalizeDir(value: string | null | undefined): string {
  if (!value) return "";
  const unified = value.trim().replaceAll("\\", "/");
  const trimmed = unified === "/" ? "/" : unified.replace(/\/+$/, "");
  return /^[a-zA-Z]:\//.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function sameWorkspaceDirectory(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeDir(a);
  const right = normalizeDir(b);
  if (!left || !right) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

// A6: AgentViewDto has activeStageBinding (no managedTask); server fence also checks labels["folio.task_id"].
export function isEligibleFreeSideChatAgent(
  conn: ConnectionDto,
  agent: AgentViewDto,
  mainContext: SideChatMainContext,
): boolean {
  if (conn.driverType === "webhook" || conn.transport === "webhook") return false;
  if (agent.archivedAt !== null) return false;
  if (agent.status === "closed" || agent.execution === "closed") return false;
  if (agent.activeStageBinding != null) return false;
  if (agent.labels?.["folio.task_id"]?.trim()) return false;
  // INV-SC-NO-SELF: Never allow selecting the current main session itself.
  if (mainContext.connectionId === conn.id && mainContext.agentId === agent.id) return false;
  return true;
}

export function buildSideChatTargetGroups({
  connections,
  activeTasks,
  mainContext,
}: {
  connections: readonly ConnectionDto[];
  activeTasks: readonly TaskDto[];
  mainContext: SideChatMainContext;
}): SideChatTargetGroups {
  const sameWorkspaceFree: SideChatFreeAgentTarget[] = [];
  const otherLiveFree: SideChatFreeAgentTarget[] = [];
  const sameWorkspaceKeys = new Set<string>();

  for (const conn of connections) {
    if (!Array.isArray(conn.agents)) continue;
    for (const agent of conn.agents) {
      if (!isEligibleFreeSideChatAgent(conn, agent, mainContext)) continue;
      const key = `free:${conn.id}:${agent.id}`;
      const sameConn = mainContext.connectionId !== null && mainContext.connectionId === conn.id;
      const matchesWs = sameConn && (
        (mainContext.workspaceId && agent.workspaceId && mainContext.workspaceId === agent.workspaceId)
        || (!mainContext.workspaceId && sameWorkspaceDirectory(mainContext.cwd, agent.cwd))
      );
      const title = agent.title?.trim() || agent.id.slice(0, 8);
      const base = {
        kind: "free_agent" as const,
        key,
        connectionId: conn.id,
        hostName: conn.name,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        label: `${title} (${conn.name})`,
        cwd: agent.cwd,
        provider: agent.provider,
        model: agent.model ?? null,
        freshness: conn.freshness,
        streamable: conn.freshness === "live" && agent.archivedAt === null && agent.status !== "closed",
      };
      if (matchesWs) {
        sameWorkspaceKeys.add(key);
        sameWorkspaceFree.push({ ...base, group: "same_workspace" });
      } else if (conn.freshness === "live") {
        otherLiveFree.push({ ...base, group: "other_live_free" });
      }
    }
  }

  const sameProjectTasks: SideChatManagedTaskTarget[] = [];
  const mainTaskId = mainContext.kind === "task" ? mainContext.taskId : null;
  const mainProjectId = mainContext.projectId;

  for (const task of activeTasks) {
    if (task.status === "done" || task.status === "closed") continue;
    // INV-SC-NO-SELF: Never allow selecting the current main task.
    if (mainTaskId && task.id === mainTaskId) continue;
    if (mainProjectId && task.projectId !== mainProjectId) continue;
    if (!task.currentRunId || !task.currentAgent) continue;
    sameProjectTasks.push({
      kind: "managed_task",
      key: `task:${task.id}`,
      group: "same_project_task",
      taskId: task.id,
      title: task.title,
      projectName: task.projectName,
      stageName: task.currentStageName ?? null,
      hostName: task.currentAgent.hostName ?? null,
      label: task.currentStageName
        ? `${task.title} · ${task.currentStageName}`
        : task.title,
    });
  }

  const dedupOther = otherLiveFree.filter((item) => !sameWorkspaceKeys.has(item.key));

  return {
    sameWorkspaceFree,
    sameProjectTasks,
    otherLiveFree: dedupOther,
    all: [...sameWorkspaceFree, ...sameProjectTasks, ...dedupOther],
  };
}
