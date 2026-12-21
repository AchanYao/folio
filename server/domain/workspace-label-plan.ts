import type { NormalizedAgent } from "@shared/dto/connection.js";
import {
  workspaceLabelKey,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelSettings,
  type PaseoWorkspaceLabelSlot,
} from "@shared/paseo-workspace-labels.js";
import type { FolioStore } from "../store/index.js";
import type { StageRunRow } from "../store/stage-runs.js";
import type { TaskRow } from "../store/tasks.js";
import type { WorkspaceLabelStateRow } from "../store/workspace-label-state.js";
import { isTaskClosed } from "./task-closure.js";

export type WorkspaceRef = {
  taskId: string;
  connectionId: string;
  endpointGeneration: number;
  workspaceId: string;
};

export type WorkspaceTarget = WorkspaceRef & {
  probeInactive: boolean;
};

export type AgentTrackedState = {
  workspaceId: string | null;
  archived: boolean;
  taskId: string | null;
};

export type SlotPlan = {
  slot: PaseoWorkspaceLabelSlot;
  shouldMount: boolean;
  labelName: string;
  labelColor: PaseoWorkspaceLabelColor;
  cycleKey: string | null;
  preserveExistingOnInactive: boolean;
  row: WorkspaceLabelStateRow | null;
};

export function workspaceQueueKey(connectionId: string, workspaceId: string): string {
  return `${connectionId}\u0000${workspaceId}`;
}

export function hasFolioCreatedWorkspace(runs: readonly StageRunRow[], target: WorkspaceRef): boolean {
  return runs.some((run) => (
    run.connection_id === target.connectionId
    && (run.paseo_endpoint_generation ?? 0) === target.endpointGeneration
    && run.paseo_workspace_id === target.workspaceId
    && run.workspace_created_by_folio === 1
    && run.external_session !== 1
  ));
}

export function buildSlotPlans(
  store: FolioStore,
  target: WorkspaceRef,
  settings: PaseoWorkspaceLabelSettings,
  task: TaskRow | null,
): SlotPlan[] {
  const taskActive = task !== null && task.status !== "done" && !isTaskClosed(task);
  const sourceRow = store.workspaceLabelState.get(target.connectionId, target.endpointGeneration, target.workspaceId, "source");
  const legacyAttentionRow = store.workspaceLabelState.get(target.connectionId, target.endpointGeneration, target.workspaceId, "attention");

  const sourceKey = workspaceLabelKey(settings.sourceLabelName);
  const sourceRenamedOnInactive = Boolean(
    settings.enabled && !taskActive && sourceRow && sourceRow.mounted_by_folio === 1
    && workspaceLabelKey(sourceRow.label_name) !== sourceKey,
  );
  const sourcePlan: SlotPlan = {
    slot: "source",
    shouldMount: settings.enabled && (taskActive || sourceRenamedOnInactive),
    labelName: settings.sourceLabelName,
    labelColor: settings.sourceLabelColor,
    cycleKey: sourceKey,
    preserveExistingOnInactive: settings.enabled && !taskActive && !sourceRenamedOnInactive,
    row: sourceRow,
  };

  if (!legacyAttentionRow) return [sourcePlan];

  // Legacy trial-version `attention` rows are always retired: removed remotely only if mounted_by_folio === 1, then deleted from ledger.
  const retireAttentionPlan: SlotPlan = {
    slot: "attention",
    shouldMount: false,
    labelName: legacyAttentionRow.label_name,
    labelColor: settings.sourceLabelColor,
    cycleKey: null,
    preserveExistingOnInactive: false,
    row: legacyAttentionRow,
  };
  return [retireAttentionPlan, sourcePlan];
}

export function slotNeedsInspection(plan: SlotPlan, probeInactive: boolean): boolean {
  const { row, shouldMount, preserveExistingOnInactive, cycleKey, labelName } = plan;
  if (preserveExistingOnInactive) {
    return probeInactive && row !== null;
  }
  if (!shouldMount) {
    return row !== null;
  }
  const desiredKey = workspaceLabelKey(labelName);
  if (row && workspaceLabelKey(row.label_name) === desiredKey && cycleKey && row.suppressed_cycle_key === cycleKey) {
    return false;
  }
  return true;
}

export function diffAgentSnapshots(
  prevMap: Map<string, AgentTrackedState>,
  agents: readonly NormalizedAgent[],
): {
  nextMap: Map<string, AgentTrackedState>;
  affectedWorkspaces: Set<string>;
  disappearedWorkspaces: Set<string>;
  affectedTasks: Set<string>;
} {
  const nextMap = new Map<string, AgentTrackedState>();
  const prevActiveWorkspaces = new Set<string>();
  const nextActiveWorkspaces = new Set<string>();

  for (const prev of prevMap.values()) {
    if (!prev.archived && prev.workspaceId) prevActiveWorkspaces.add(prev.workspaceId);
  }
  for (const agent of agents) {
    const tracked: AgentTrackedState = {
      workspaceId: agent.workspaceId?.trim() || null,
      archived: Boolean(agent.archivedAt),
      taskId: agent.labels?.["folio.task_id"]?.trim() || null,
    };
    nextMap.set(agent.id, tracked);
    if (!tracked.archived && tracked.workspaceId) nextActiveWorkspaces.add(tracked.workspaceId);
  }

  const affectedWorkspaces = new Set<string>();
  const affectedTasks = new Set<string>();
  const allIds = new Set<string>([...prevMap.keys(), ...nextMap.keys()]);
  for (const agentId of allIds) {
    const prev = prevMap.get(agentId);
    const next = nextMap.get(agentId);
    if (
      prev && next
      && prev.workspaceId === next.workspaceId
      && prev.archived === next.archived
      && prev.taskId === next.taskId
    ) {
      continue;
    }
    if (prev?.workspaceId) affectedWorkspaces.add(prev.workspaceId);
    if (next?.workspaceId) affectedWorkspaces.add(next.workspaceId);
    if (prev?.taskId) affectedTasks.add(prev.taskId);
    if (next?.taskId) affectedTasks.add(next.taskId);
  }

  const disappearedWorkspaces = new Set<string>();
  for (const wsId of affectedWorkspaces) {
    if (prevActiveWorkspaces.has(wsId) && !nextActiveWorkspaces.has(wsId)) {
      disappearedWorkspaces.add(wsId);
    }
  }

  return { nextMap, affectedWorkspaces, disappearedWorkspaces, affectedTasks };
}
