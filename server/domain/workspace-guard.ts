import path from "node:path";
import { catalogRootKey } from "@shared/catalog-root.js";
import type { ManagedTaskSummaryDto } from "@shared/dto/workspace-controls.js";
import type { FolioStore } from "../store/index.js";
import type { ActiveTaskBindingRow } from "../store/workspace-guard-queries.js";

export function canonicalDirKey(value: string | null | undefined): string {
  const key = catalogRootKey(value ?? "");
  if (!key) return "";
  const drive = /^([A-Za-z]:)(\/.*)?$/.exec(key);
  if (drive) {
    const rest = path.posix.normalize(drive[2] ?? "/").replace(/\/+$/, "");
    return rest ? `${drive[1]}${rest}` : `${drive[1]}/`;
  }
  if (key.startsWith("/")) return path.posix.normalize(key).replace(/\/+$/, "") || "/";
  return path.posix.normalize(key).replace(/\/+$/, "");
}

function toSummary(row: ActiveTaskBindingRow): ManagedTaskSummaryDto {
  return {
    taskId: row.taskId,
    taskTitle: row.taskTitle,
    status: row.taskStatus,
    stageId: row.stageId,
    stageName: row.stageName,
    runId: row.runId,
  };
}

/**
 * A2.1 (INV-2b): Determine whether an agent is owned by an active/unfinished Folio task.
 * Checks live `folio.task_id` label against unfinished tasks, open stage bindings,
 * and unfinished task stage_runs referencing `agentId`.
 */
export function findManagedOwnerForAgent(
  store: FolioStore,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
  labels?: Record<string, string> | null,
): ManagedTaskSummaryDto | null {
  const labelTaskId = labels?.["folio.task_id"]?.trim();
  if (labelTaskId) {
    const task = store.tasks.getTask(labelTaskId);
    if (task && task.status !== "done" && task.status !== "closed") {
      const openRun = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
      const stage = task.current_stage_id ? store.workflow.getTaskStage(task.current_stage_id) : null;
      return {
        taskId: task.id,
        taskTitle: task.title,
        status: task.status,
        ...(stage ? { stageId: stage.id, stageName: stage.name } : {}),
        ...(openRun ? { runId: openRun.id } : {}),
      };
    }
  }
  const openBinding = store.runs
    .openStageBindings(connectionId, endpointGeneration)
    .find((item) => item.agentId === agentId);
  if (openBinding) {
    const task = store.tasks.getTask(openBinding.taskId);
    return {
      taskId: openBinding.taskId,
      taskTitle: openBinding.taskTitle,
      status: task?.status ?? "in_progress",
      stageId: openBinding.stageId,
      stageName: openBinding.stageName,
      runId: openBinding.runId,
    };
  }
  const activeRun = store.runs.findActiveTaskForAgent(connectionId, endpointGeneration, agentId);
  return activeRun ? toSummary(activeRun) : null;
}

/**
 * Read-only lookup for the latest non-canceled task bound to an agent, including
 * `done` / `closed` tasks (e.g. a parent closed by `split`). Never used for write fences.
 */
export function findBoundTaskForAgent(
  store: FolioStore,
  connectionId: string,
  endpointGeneration: number,
  agentId: string,
): ManagedTaskSummaryDto | null {
  const latest = store.runs.findLatestTaskForAgent(connectionId, endpointGeneration, agentId);
  return latest ? toSummary(latest) : null;
}

/**
 * A1.3 (INV-3): Determine whether a workspace is owned or reserved by an active/unfinished Folio task.
 * Checks:
 * 1. Open stage runs or unfinished task stage_runs referencing `workspaceId` on `(connectionId, endpointGeneration)`
 * 2. Any live agent in the workspace that is managed by an active/unfinished task
 * 3. Any open unbound run (`starting|...`, no agentId/workspaceId yet) whose normalized `cwd` equals `workspaceRootPath`
 */
export function findManagedOwnerForWorkspace(
  store: FolioStore,
  connectionId: string,
  endpointGeneration: number,
  workspaceId: string,
  workspaceRootPath: string | null | undefined,
  liveWorkspaceAgents: ReadonlyArray<{ id: string; labels?: Record<string, string> | null }>,
): ManagedTaskSummaryDto | null {
  const byWorkspace = store.runs.findActiveTaskForWorkspace(connectionId, endpointGeneration, workspaceId);
  if (byWorkspace) return toSummary(byWorkspace);

  for (const agent of liveWorkspaceAgents) {
    const owner = findManagedOwnerForAgent(store, connectionId, endpointGeneration, agent.id, agent.labels);
    if (owner) return owner;
  }

  const normalizedRoot = canonicalDirKey(workspaceRootPath);
  if (normalizedRoot) {
    const unbound = store.runs.listOpenUnboundRunsWithCwd(connectionId, endpointGeneration);
    for (const row of unbound) {
      if (canonicalDirKey(row.cwd) === normalizedRoot) return toSummary(row);
    }
  }
  return null;
}

/**
 * Batch index of active/unfinished managed tasks per workspaceId and per agentId on one connection generation.
 */
export function buildConnectionManagedIndex(
  store: FolioStore,
  connectionId: string,
  endpointGeneration: number,
): {
  byWorkspaceId: Map<string, ManagedTaskSummaryDto[]>;
  byAgentId: Map<string, ManagedTaskSummaryDto>;
  byNormalizedCwd: Map<string, ManagedTaskSummaryDto[]>;
} {
  const byWorkspaceId = new Map<string, ManagedTaskSummaryDto[]>();
  const byAgentId = new Map<string, ManagedTaskSummaryDto>();
  const byNormalizedCwd = new Map<string, ManagedTaskSummaryDto[]>();
  const pushUnique = (map: Map<string, ManagedTaskSummaryDto[]>, key: string, item: ManagedTaskSummaryDto) => {
    const list = map.get(key) ?? [];
    if (!list.some((existing) => existing.taskId === item.taskId)) {
      list.push(item);
      map.set(key, list);
    }
  };
  for (const row of store.runs.listActiveTasksForConnectionWorkspaces(connectionId, endpointGeneration)) {
    const summary = toSummary(row);
    if (row.workspaceId) pushUnique(byWorkspaceId, row.workspaceId, summary);
    if (row.agentId && !byAgentId.has(row.agentId)) byAgentId.set(row.agentId, summary);
    if (!row.agentId && !row.workspaceId && row.cwd) {
      const key = canonicalDirKey(row.cwd);
      if (key) pushUnique(byNormalizedCwd, key, summary);
    }
  }
  for (const binding of store.runs.openStageBindings(connectionId, endpointGeneration)) {
    if (!byAgentId.has(binding.agentId)) {
      const task = store.tasks.getTask(binding.taskId);
      byAgentId.set(binding.agentId, {
        taskId: binding.taskId,
        taskTitle: binding.taskTitle,
        status: task?.status ?? "in_progress",
        stageId: binding.stageId,
        stageName: binding.stageName,
        runId: binding.runId,
      });
    }
  }
  return { byWorkspaceId, byAgentId, byNormalizedCwd };
}
