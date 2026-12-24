import type { NormalizedAgent } from "@shared/dto/connection.js";
import {
  workspaceLabelKey,
  type PaseoWorkspaceLabelColor,
  type PaseoWorkspaceLabelRule,
  type PaseoWorkspaceLabelSettings,
  type PaseoWorkspaceLabelSlot,
} from "@shared/paseo-workspace-labels.js";
import type { FolioStore } from "../store/index.js";
import type { InboxNotificationStateRow } from "../store/outbound-webhooks.js";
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

export function sameWorkspaceRef(a: WorkspaceRef | null, b: WorkspaceRef | null): boolean {
  if (!a || !b) return false;
  return (
    a.taskId === b.taskId
    && a.connectionId === b.connectionId
    && a.endpointGeneration === b.endpointGeneration
    && a.workspaceId === b.workspaceId
  );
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

export function hasExternalWorkspaceRun(runs: readonly StageRunRow[], target: WorkspaceRef): boolean {
  return runs.some((run) => (
    run.external_session === 1
    && run.connection_id === target.connectionId
    && (run.paseo_endpoint_generation ?? 0) === target.endpointGeneration
    && run.paseo_workspace_id === target.workspaceId
  ));
}

/**
 * Verifies no external-session run or unarchived foreign-task agent shares `target` workspace.
 * Fails closed whenever `target` has any `external_session = 1` run, even if the live directory
 * cache does not currently contain that external agent.
 */
export function hasExclusiveLiveWorkspaceAgents(
  runs: readonly StageRunRow[],
  cachedAgents: readonly NormalizedAgent[],
  target: WorkspaceRef,
  extraExternalAgentIds?: Iterable<string>,
): boolean {
  if (hasExternalWorkspaceRun(runs, target)) return false;
  const externalAgentIds = new Set<string>(extraExternalAgentIds);
  for (const run of runs) {
    if (
      run.external_session === 1
      && run.connection_id === target.connectionId
      && (run.paseo_endpoint_generation ?? 0) === target.endpointGeneration
      && run.paseo_agent_id
    ) {
      externalAgentIds.add(run.paseo_agent_id);
    }
  }
  for (const agent of cachedAgents) {
    if (agent.archivedAt) continue;
    if (agent.workspaceId !== target.workspaceId) continue;
    if (externalAgentIds.has(agent.id)) return false;
    if (agent.labels?.["folio.task_id"] !== target.taskId) return false;
  }
  return true;
}

/**
 * Resolves the single responsible exclusive workspace for an active inbox item:
 * prefers `inboxState.run_id`'s exclusive workspace; falls back to the latest
 * Folio-created non-external agent workspace of the task.
 */
export function resolveAttentionResponsibleWorkspace(
  taskId: string,
  runs: readonly StageRunRow[],
  inboxState: InboxNotificationStateRow | null,
): WorkspaceRef | null {
  if (!inboxState) return null;
  if (inboxState.run_id) {
    const run = runs.find((item) => item.id === inboxState.run_id);
    if (run && run.connection_id && run.paseo_workspace_id && run.external_session !== 1) {
      const candidate: WorkspaceRef = {
        taskId,
        connectionId: run.connection_id,
        endpointGeneration: run.paseo_endpoint_generation ?? 0,
        workspaceId: run.paseo_workspace_id,
      };
      if (hasFolioCreatedWorkspace(runs, candidate)) return candidate;
    }
  }
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (
      run.kind === "agent"
      && run.workspace_created_by_folio === 1
      && run.external_session !== 1
      && run.connection_id
      && run.paseo_workspace_id
    ) {
      return {
        taskId,
        connectionId: run.connection_id,
        endpointGeneration: run.paseo_endpoint_generation ?? 0,
        workspaceId: run.paseo_workspace_id,
      };
    }
  }
  return null;
}

export function buildSlotPlans(
  store: FolioStore,
  target: WorkspaceRef,
  settings: PaseoWorkspaceLabelSettings,
  task: TaskRow | null,
  runs: readonly StageRunRow[],
): SlotPlan[] {
  const taskActive = task !== null && task.status !== "done" && !isTaskClosed(task);
  const existingRows = store.workspaceLabelState.listByWorkspace(
    target.connectionId,
    target.endpointGeneration,
    target.workspaceId,
  );
  const rowBySlot = new Map<string, WorkspaceLabelStateRow>(existingRows.map((row) => [row.slot, row]));
  const inboxState = taskActive ? store.outboundWebhooks.getInboxState(target.taskId) : null;
  const responsible = inboxState ? resolveAttentionResponsibleWorkspace(target.taskId, runs, inboxState) : null;

  const plans: SlotPlan[] = [];
  const configuredSlots = new Set<string>();

  for (const rule of settings.rules) {
    configuredSlots.add(rule.id);
    const row = rowBySlot.get(rule.id) ?? null;
    plans.push(planForRule(rule, row, target, settings.enabled, task, taskActive, inboxState, responsible));
  }

  // Any ledger slot whose rule was removed from settings must be retired cleanly.
  for (const row of existingRows) {
    if (configuredSlots.has(row.slot)) continue;
    plans.push({
      slot: row.slot,
      shouldMount: false,
      labelName: row.label_name,
      labelColor: "indigo",
      cycleKey: null,
      preserveExistingOnInactive: false,
      row,
    });
  }

  return plans;
}

function planForRule(
  rule: PaseoWorkspaceLabelRule,
  row: WorkspaceLabelStateRow | null,
  target: WorkspaceRef,
  masterEnabled: boolean,
  task: TaskRow | null,
  taskActive: boolean,
  inboxState: InboxNotificationStateRow | null,
  responsible: WorkspaceRef | null,
): SlotPlan {
  const activeRule = masterEnabled && rule.enabled;
  const desiredKey = workspaceLabelKey(rule.labelName);

  if (rule.trigger.kind === "source") {
    const sourceRenamedOnInactive = Boolean(
      activeRule && !taskActive && row && row.mounted_by_folio === 1
      && workspaceLabelKey(row.label_name) !== desiredKey,
    );
    return {
      slot: rule.id,
      shouldMount: activeRule && (taskActive || sourceRenamedOnInactive),
      labelName: rule.labelName,
      labelColor: rule.labelColor,
      cycleKey: desiredKey,
      preserveExistingOnInactive: activeRule && !taskActive && !sourceRenamedOnInactive,
      row,
    };
  }

  if (rule.trigger.kind === "inbox_attention") {
    const matched = activeRule && taskActive && inboxState !== null && sameWorkspaceRef(responsible, target);
    return {
      slot: rule.id,
      shouldMount: matched,
      labelName: rule.labelName,
      labelColor: rule.labelColor,
      cycleKey: matched ? inboxState.cycle_key : null,
      preserveExistingOnInactive: false,
      row,
    };
  }

  let matched = false;
  if (activeRule && taskActive && task !== null) {
    if (rule.trigger.kind === "task_type") {
      matched = task.task_type_id === rule.trigger.taskTypeId;
    } else if (rule.trigger.kind === "priority") {
      matched = task.priority === rule.trigger.priority;
    } else if (rule.trigger.kind === "workflow_state") {
      matched = task.workflow_state === rule.trigger.workflowState;
    }
  }

  return {
    slot: rule.id,
    shouldMount: matched,
    labelName: rule.labelName,
    labelColor: rule.labelColor,
    cycleKey: matched ? `${rule.id}:${desiredKey}` : null,
    preserveExistingOnInactive: false,
    row,
  };
}

export function collectActiveMountSlotsByKey(plans: readonly SlotPlan[]): Map<string, PaseoWorkspaceLabelSlot> {
  const byKey = new Map<string, PaseoWorkspaceLabelSlot>();
  for (const plan of plans) {
    if (!plan.shouldMount || !plan.cycleKey) continue;
    const desiredKey = workspaceLabelKey(plan.labelName);
    if (
      plan.row
      && workspaceLabelKey(plan.row.label_name) === desiredKey
      && plan.row.suppressed_cycle_key === plan.cycleKey
    ) {
      continue;
    }
    byKey.set(desiredKey, plan.slot);
  }
  return byKey;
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
