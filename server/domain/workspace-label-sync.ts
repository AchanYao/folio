import type { NormalizedAgent } from "@shared/dto/connection.js";
import { workspaceLabelKey } from "@shared/paseo-workspace-labels.js";
import { onFolioEvent } from "../events/bus.js";
import { readPaseoWorkspaceLabelSettings } from "../paseo-workspace-label-settings.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { DeletedTaskExternalWorkspace, DeletedTaskMountedLabel } from "../store/workspace-label-state.js";
import type { WorkspaceLabelSyncPaseoPort } from "./ports/paseo.js";
import {
  buildSlotPlans,
  collectActiveMountSlotsByKey,
  diffAgentSnapshots,
  hasExclusiveLiveWorkspaceAgents,
  hasFolioCreatedWorkspace,
  slotNeedsInspection,
  workspaceQueueKey,
  type AgentTrackedState,
  type SlotPlan,
  type WorkspaceRef,
  type WorkspaceTarget,
} from "./workspace-label-plan.js";

const DEFAULT_DEBOUNCE_MS = 30;
const REMOTE_TIMEOUT_MS = 10_000;
const DISPATCH_CHUNK_SIZE = 16;

export type WorkspaceLabelSyncOptions = {
  now?: () => Date;
  debounceMs?: number;
  remoteTimeoutMs?: number;
};

/**
 * Independent async collaborator that maintains Folio's configured dynamic
 * labels on exclusively Folio-owned Paseo workspaces without duplicating
 * inbox state machines or disturbing user-managed labels.
 */
export class WorkspaceLabelSync {
  private readonly now: () => Date;
  private readonly debounceMs: number;
  private readonly remoteTimeoutMs: number;
  private readonly unsubs: Array<() => void> = [];
  private readonly workspaceChains = new Map<string, Promise<void>>();
  private readonly workspaceTargets = new Map<string, WorkspaceTarget>();
  private readonly deletedCleanups = new Map<string, DeletedTaskMountedLabel[]>();
  private readonly deletedExternalWorkspaces = new Map<string, Set<number>>();
  private readonly pendingRerun = new Set<string>();
  private readonly agentSnapshots = new Map<string, Map<string, AgentTrackedState>>();
  private readonly dirtyTasks = new Set<string>();
  private readonly dirtyConnections = new Set<string>();
  private readonly dirtyWorkspaces = new Map<string, Set<string>>();
  private readonly disappearedWorkspaces = new Map<string, Set<string>>();
  private readonly closeAborters = new Set<() => void>();
  private readonly queuedTargets = new Map<string, WorkspaceTarget>();
  private dirtyAll = false;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private yieldTimer: ReturnType<typeof setImmediate> | undefined;
  private started = false;
  private closed = false;

  constructor(
    private readonly store: FolioStore,
    private readonly bridge: WorkspaceLabelSyncPaseoPort,
    options: WorkspaceLabelSyncOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.remoteTimeoutMs = Math.max(50, options.remoteTimeoutMs ?? REMOTE_TIMEOUT_MS);
    this.bindListeners();
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.reconcileAll();
  }

  reconcileAll(): void {
    if (this.closed) return;
    this.dirtyAll = true;
    this.scheduleDebounce();
  }

  reconcileTask(taskId: string): void {
    if (this.closed || !taskId) return;
    this.dirtyTasks.add(taskId);
    this.scheduleDebounce();
  }

  reconcileConnection(connectionId: string): void {
    if (this.closed || !connectionId) return;
    this.dirtyConnections.add(connectionId);
    this.scheduleDebounce();
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.yieldTimer) {
      clearImmediate(this.yieldTimer);
      this.yieldTimer = undefined;
    }
    this.dispatchDirty(false);
    while (this.workspaceChains.size > 0 || this.queuedTargets.size > 0) {
      if (this.queuedTargets.size > 0) this.drainQueuedTargets(false);
      await Promise.all([...this.workspaceChains.values()]);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.yieldTimer) {
      clearImmediate(this.yieldTimer);
      this.yieldTimer = undefined;
    }
    while (this.unsubs.length > 0) {
      this.unsubs.pop()?.();
    }
    this.dirtyTasks.clear();
    this.dirtyConnections.clear();
    this.dirtyWorkspaces.clear();
    this.disappearedWorkspaces.clear();
    this.deletedCleanups.clear();
    this.deletedExternalWorkspaces.clear();
    this.queuedTargets.clear();
    this.dirtyAll = false;
    this.pendingRerun.clear();
    this.workspaceTargets.clear();
    for (const abort of this.closeAborters) abort();
    this.closeAborters.clear();
    while (this.workspaceChains.size > 0) {
      await Promise.allSettled([...this.workspaceChains.values()]);
    }
  }

  private bindListeners(): void {
    this.unsubs.push(this.store.onCommit((batch) => {
      for (const event of batch.events) {
        if (event.type === "inbox.entered" || event.type === "stage.timeout_escalated") continue;
        if (event.taskId) this.reconcileTask(event.taskId);
      }
      for (const taskId of batch.readyTaskIds) this.reconcileTask(taskId);
    }));
    this.unsubs.push(this.store.onTaskChange((taskIds) => {
      for (const taskId of taskIds) this.reconcileTask(taskId);
    }));
    this.unsubs.push(this.store.onDeletedExternalWorkspaces((workspaces) => {
      this.rememberDeletedExternalWorkspaces(workspaces);
    }));
    this.unsubs.push(this.store.onDeletedTaskLabels((labels) => {
      this.enqueueDeletedLabels(labels);
    }));
    this.unsubs.push(onFolioEvent((event) => {
      if (event.taskId) this.reconcileTask(event.taskId);
    }));
    this.unsubs.push(this.bridge.onWorkflowConnectionState((connectionId, state) => {
      if (state.ready) this.reconcileConnection(connectionId);
    }));
    this.unsubs.push(this.bridge.onAgentsUpdate((connectionId, agents) => {
      this.handleAgentsUpdate(connectionId, agents);
    }));
  }

  private handleAgentsUpdate(connectionId: string, agents: readonly NormalizedAgent[]): void {
    if (this.closed) return;
    const prevMap = this.agentSnapshots.get(connectionId) ?? new Map<string, AgentTrackedState>();
    const diff = diffAgentSnapshots(prevMap, agents);
    this.agentSnapshots.set(connectionId, diff.nextMap);
    if (diff.affectedWorkspaces.size === 0 && diff.affectedTasks.size === 0) return;

    if (diff.affectedWorkspaces.size > 0) {
      const wsBucket = this.dirtyWorkspaces.get(connectionId) ?? new Set<string>();
      for (const wsId of diff.affectedWorkspaces) wsBucket.add(wsId);
      this.dirtyWorkspaces.set(connectionId, wsBucket);
    }
    if (diff.disappearedWorkspaces.size > 0) {
      const disappearedBucket = this.disappearedWorkspaces.get(connectionId) ?? new Set<string>();
      for (const wsId of diff.disappearedWorkspaces) disappearedBucket.add(wsId);
      this.disappearedWorkspaces.set(connectionId, disappearedBucket);
    }
    for (const taskId of diff.affectedTasks) this.dirtyTasks.add(taskId);
    this.scheduleDebounce();
  }

  private rememberDeletedExternalWorkspaces(workspaces: readonly DeletedTaskExternalWorkspace[]): void {
    if (this.closed || workspaces.length === 0) return;
    for (const ws of workspaces) {
      const key = workspaceQueueKey(ws.connectionId, ws.workspaceId);
      if (!this.workspaceChains.has(key)) continue;
      const bucket = this.deletedExternalWorkspaces.get(key) ?? new Set<number>();
      bucket.add(ws.endpointGeneration);
      this.deletedExternalWorkspaces.set(key, bucket);
    }
  }

  private isDeletedExternalWorkspace(target: WorkspaceRef): boolean {
    const bucket = this.deletedExternalWorkspaces.get(workspaceQueueKey(target.connectionId, target.workspaceId));
    return Boolean(bucket?.has(target.endpointGeneration));
  }

  private enqueueDeletedLabels(labels: readonly DeletedTaskMountedLabel[]): void {
    if (this.closed || labels.length === 0) return;
    for (const item of labels) {
      const key = workspaceQueueKey(item.connectionId, item.workspaceId);
      const bucket = this.deletedCleanups.get(key) ?? [];
      bucket.push(item);
      this.deletedCleanups.set(key, bucket);
      if (this.workspaceChains.has(key)) {
        this.pendingRerun.add(key);
      } else {
        const work = this.runWorkspaceLoop(key);
        this.workspaceChains.set(key, work);
        this.bridge.track(work);
      }
    }
  }

  private scheduleDebounce(): void {
    if (this.closed || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.dispatchDirty();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private dispatchDirty(yieldBetweenChunks = true): void {
    if (this.closed || !this.store.isOpen()) return;
    const all = this.dirtyAll;
    const tasks = [...this.dirtyTasks];
    const connections = [...this.dirtyConnections];
    const scopedWorkspaces = new Map(this.dirtyWorkspaces);
    const disappearedByConn = new Map(this.disappearedWorkspaces);
    this.dirtyAll = false;
    this.dirtyTasks.clear();
    this.dirtyConnections.clear();
    this.dirtyWorkspaces.clear();
    this.disappearedWorkspaces.clear();
    if (!all && tasks.length === 0 && connections.length === 0 && scopedWorkspaces.size === 0) return;

    const taskIds = new Set<string>();
    const probeInactiveTasks = new Set<string>();
    const probeInactiveConnections = new Set<string>(connections);

    if (all) {
      for (const id of this.store.runs.listActiveTaskIdsWithWorkspace()) {
        taskIds.add(id);
        probeInactiveTasks.add(id);
      }
      for (const row of this.store.workspaceLabelState.listAll()) {
        taskIds.add(row.task_id);
        probeInactiveTasks.add(row.task_id);
      }
    } else {
      for (const id of tasks) {
        taskIds.add(id);
        probeInactiveTasks.add(id);
      }
      for (const connectionId of connections) {
        for (const id of this.store.runs.listActiveTaskIdsWithWorkspace(connectionId)) taskIds.add(id);
        for (const row of this.store.workspaceLabelState.listByConnection(connectionId)) taskIds.add(row.task_id);
      }
    }

    const genByConn = new Map<string, number | undefined>();
    const currentGenOf = (connectionId: string): number | undefined => {
      if (genByConn.has(connectionId)) return genByConn.get(connectionId);
      const gen = this.store.connections.getConnection(connectionId)?.endpoint_generation;
      genByConn.set(connectionId, gen);
      return gen;
    };
    const targets = new Map<string, WorkspaceTarget>();
    const addTarget = (raw: WorkspaceRef, probeInactive: boolean) => {
      const key = workspaceQueueKey(raw.connectionId, raw.workspaceId);
      const existing = targets.get(key);
      if (!existing || raw.endpointGeneration === currentGenOf(raw.connectionId)) {
        targets.set(key, {
          ...raw,
          probeInactive: probeInactive || existing?.probeInactive === true,
        });
      } else if (probeInactive) {
        existing.probeInactive = true;
      }
    };

    for (const taskId of taskIds) {
      for (const raw of this.collectTaskWorkspaces(taskId)) {
        const disappeared = disappearedByConn.get(raw.connectionId);
        const probeInactive = all
          || probeInactiveTasks.has(taskId)
          || probeInactiveConnections.has(raw.connectionId)
          || Boolean(disappeared?.has(raw.workspaceId));
        addTarget(raw, probeInactive);
      }
    }

    for (const [connectionId, wsIds] of scopedWorkspaces) {
      const disappeared = disappearedByConn.get(connectionId);
      for (const wsId of wsIds) {
        const wsTaskIds = new Set<string>([
          ...this.store.runs.listTaskIdsForWorkspace(connectionId, wsId),
          ...this.store.workspaceLabelState.listTaskIdsForWorkspace(connectionId, wsId),
        ]);
        for (const taskId of wsTaskIds) {
          for (const raw of this.collectTaskWorkspaces(taskId)) {
            if (raw.connectionId !== connectionId || raw.workspaceId !== wsId) continue;
            addTarget(raw, Boolean(disappeared?.has(wsId)));
          }
        }
      }
    }

    for (const [key, target] of targets) {
      const prev = this.queuedTargets.get(key);
      this.queuedTargets.set(key, { ...target, probeInactive: target.probeInactive || prev?.probeInactive === true });
    }
    this.drainQueuedTargets(yieldBetweenChunks);
  }

  private drainQueuedTargets(yieldBetweenChunks: boolean): void {
    if (this.closed || !this.store.isOpen()) {
      this.queuedTargets.clear();
      return;
    }
    while (this.queuedTargets.size > 0 && !this.closed && this.store.isOpen()) {
      const chunk = [...this.queuedTargets.entries()].slice(0, DISPATCH_CHUNK_SIZE);
      for (const [key, target] of chunk) {
        this.queuedTargets.delete(key);
        this.enqueueWorkspace(key, target);
      }
      if (yieldBetweenChunks && this.queuedTargets.size > 0) {
        if (!this.yieldTimer) {
          this.yieldTimer = setImmediate(() => {
            this.yieldTimer = undefined;
            this.drainQueuedTargets(true);
          });
          this.yieldTimer.unref?.();
        }
        return;
      }
    }
  }

  private collectTaskWorkspaces(taskId: string): WorkspaceRef[] {
    const map = new Map<string, WorkspaceRef>();
    const add = (connectionId: string, endpointGeneration: number, workspaceId: string) => {
      const k = `${connectionId}\u0000${endpointGeneration}\u0000${workspaceId}`;
      if (!map.has(k)) map.set(k, { taskId, connectionId, endpointGeneration, workspaceId });
    };
    for (const run of this.store.runs.listStageRuns(taskId)) {
      if (!run.connection_id || !run.paseo_workspace_id) continue;
      if (run.workspace_created_by_folio === 1 && run.external_session !== 1) {
        add(run.connection_id, run.paseo_endpoint_generation ?? 0, run.paseo_workspace_id);
      }
    }
    for (const row of this.store.workspaceLabelState.listByTask(taskId)) {
      add(row.connection_id, row.endpoint_generation, row.workspace_id);
    }
    return [...map.values()];
  }

  private enqueueWorkspace(queueKey: string, target: WorkspaceTarget): void {
    if (this.closed) return;
    const prev = this.workspaceTargets.get(queueKey);
    this.workspaceTargets.set(queueKey, {
      ...target,
      probeInactive: target.probeInactive || prev?.probeInactive === true,
    });
    if (this.workspaceChains.has(queueKey)) {
      this.pendingRerun.add(queueKey);
      return;
    }
    const work = this.runWorkspaceLoop(queueKey);
    this.workspaceChains.set(queueKey, work);
    this.bridge.track(work);
  }

  private async runWorkspaceLoop(queueKey: string): Promise<void> {
    try {
      while (!this.closed) {
        this.pendingRerun.delete(queueKey);
        const deleted = this.deletedCleanups.get(queueKey);
        if (deleted && deleted.length > 0) {
          this.deletedCleanups.delete(queueKey);
          try {
            await this.reconcileDeletedLabels(deleted);
          } catch (error) {
            this.warnSkip(error);
          }
        }
        const target = this.workspaceTargets.get(queueKey);
        if (target && !this.closed) {
          this.workspaceTargets.delete(queueKey);
          try {
            await this.reconcileWorkspace(target);
          } catch (error) {
            this.warnSkip(error);
          }
        }
        if (!this.pendingRerun.has(queueKey) && !this.deletedCleanups.has(queueKey) && !this.workspaceTargets.has(queueKey)) {
          return;
        }
      }
    } finally {
      this.workspaceChains.delete(queueKey);
      this.workspaceTargets.delete(queueKey);
      this.deletedCleanups.delete(queueKey);
      this.deletedExternalWorkspaces.delete(queueKey);
      this.pendingRerun.delete(queueKey);
    }
  }

  private warnSkip(error: unknown): void {
    if (this.closed) return;
    const text = error instanceof Error ? error.message : "unknown_error";
    console.warn("[folio] Paseo 工作区标签同步跳过", redactSensitiveText(text, this.bridge.knownSecrets()));
  }

  private async reconcileDeletedLabels(items: readonly DeletedTaskMountedLabel[]): Promise<void> {
    if (this.closed || !this.store.isOpen() || items.length === 0) return;
    const settings = readPaseoWorkspaceLabelSettings(this.store);
    const colorBySlot = new Map(settings.rules.map((rule) => [rule.id, rule.labelColor]));
    const byKey = new Map<string, DeletedTaskMountedLabel[]>();
    for (const item of items) {
      const k = `${item.connectionId}\u0000${item.endpointGeneration}\u0000${item.workspaceId}\u0000${item.taskId}`;
      const list = byKey.get(k) ?? [];
      list.push(item);
      byKey.set(k, list);
    }

    for (const group of byKey.values()) {
      const first = group[0]!;
      const ref: WorkspaceRef = {
        taskId: first.taskId,
        connectionId: first.connectionId,
        endpointGeneration: first.endpointGeneration,
        workspaceId: first.workspaceId,
      };
      const externalAgentIds = new Set<string>();
      for (const item of group) {
        for (const agentId of item.externalAgentIds ?? []) externalAgentIds.add(agentId);
      }
      if (!this.passesDeletedWorkspaceGuard(ref, externalAgentIds)) continue;
      const inspected = await this.withTimeout(
        this.bridge.inspectWorkspaceLabels(ref.connectionId, ref.workspaceId, ref.endpointGeneration),
      );
      if (this.closed || !this.store.isOpen() || !inspected.found) continue;
      let labels = inspected.labels;
      for (const item of group) {
        const key = workspaceLabelKey(item.labelName);
        const present = labels.find((entry) => workspaceLabelKey(entry) === key);
        if (!present) continue;
        if (!this.passesDeletedWorkspaceGuard(ref, externalAgentIds)) break;
        const result = await this.withTimeout(
          this.bridge.setWorkspaceLabel(
            ref.connectionId,
            ref.workspaceId,
            { name: present, color: colorBySlot.get(item.slot) ?? "indigo" },
            false,
            ref.endpointGeneration,
          ),
        );
        if (this.closed || !this.store.isOpen() || !result.found) break;
        labels = result.workspaceLabels;
      }
    }
  }

  private async reconcileWorkspace(target: WorkspaceTarget): Promise<void> {
    if (this.closed || !this.store.isOpen()) return;

    const runs = this.store.runs.listStageRuns(target.taskId);
    if (!this.passesOwnershipGuard(target, runs)) return;

    const settings = readPaseoWorkspaceLabelSettings(this.store);
    const task = this.store.tasks.getTask(target.taskId);
    const plans = buildSlotPlans(this.store, target, settings, task, runs);

    const needsWork = plans.some((plan) => slotNeedsInspection(plan, target.probeInactive));
    if (!needsWork) return;

    const inspected = await this.withTimeout(
      this.bridge.inspectWorkspaceLabels(target.connectionId, target.workspaceId, target.endpointGeneration),
    );
    if (this.closed || !this.store.isOpen()) return;
    if (!inspected.found) {
      this.store.workspaceLabelState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
      return;
    }

    let remoteLabels = inspected.labels;
    const now = this.now().toISOString();
    const activeMountByKey = collectActiveMountSlotsByKey(plans);
    const transferredKeys = new Set<string>();

    const transferRemovals: SlotPlan[] = [];
    const regularRemovals: SlotPlan[] = [];
    for (const plan of plans) {
      if (this.isTransferRemoval(plan, remoteLabels, activeMountByKey)) {
        transferRemovals.push(plan);
      } else {
        regularRemovals.push(plan);
      }
    }

    for (const plan of regularRemovals) {
      const outcome = await this.applyRemovalPhase(target, plan, remoteLabels, activeMountByKey, transferredKeys);
      if (outcome.missing) {
        this.store.workspaceLabelState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
        return;
      }
      remoteLabels = outcome.labels;
      if (outcome.aborted) return;
    }

    // Complete same-workspace label name transfers locally (zero remote RPCs) before Phase 2 remote calls,
    // so a partial RPC failure in Phase 1 or Phase 2 never drops Folio ownership of a transferred label.
    for (const plan of transferRemovals) {
      const outcome = await this.applyRemovalPhase(target, plan, remoteLabels, activeMountByKey, transferredKeys);
      if (outcome.missing) {
        this.store.workspaceLabelState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
        return;
      }
      remoteLabels = outcome.labels;
      if (outcome.aborted) return;
    }

    const orderedMountPlans = transferredKeys.size > 0
      ? [
          ...plans.filter((plan) => plan.shouldMount && transferredKeys.has(workspaceLabelKey(plan.labelName))),
          ...plans.filter((plan) => !(plan.shouldMount && transferredKeys.has(workspaceLabelKey(plan.labelName)))),
        ]
      : plans;

    for (const plan of orderedMountPlans) {
      const outcome = await this.applyMountPhase(target, plan, remoteLabels, now, transferredKeys);
      if (outcome.missing) {
        this.store.workspaceLabelState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
        return;
      }
      remoteLabels = outcome.labels;
      if (outcome.aborted) return;
    }
  }

  private isTransferRemoval(
    plan: SlotPlan,
    remoteLabels: readonly string[],
    activeMountByKey: ReadonlyMap<string, string>,
  ): boolean {
    if (plan.preserveExistingOnInactive || !plan.row || plan.row.mounted_by_folio !== 1) return false;
    const oldKey = workspaceLabelKey(plan.row.label_name);
    if (plan.shouldMount && oldKey === workspaceLabelKey(plan.labelName)) return false;
    const receivingSlot = activeMountByKey.get(oldKey);
    return Boolean(
      receivingSlot
      && receivingSlot !== plan.slot
      && remoteLabels.some((item) => workspaceLabelKey(item) === oldKey),
    );
  }

  private async applyRemovalPhase(
    target: WorkspaceRef,
    plan: SlotPlan,
    remoteLabels: string[],
    activeMountByKey: ReadonlyMap<string, string>,
    transferredKeys: Set<string>,
  ): Promise<{ labels: string[]; missing?: boolean; aborted?: boolean }> {
    const { row, shouldMount, preserveExistingOnInactive, labelName, labelColor, slot } = plan;
    if (preserveExistingOnInactive || !row) return { labels: remoteLabels };

    const desiredKey = workspaceLabelKey(labelName);
    const oldKey = workspaceLabelKey(row.label_name);
    if (shouldMount && oldKey === desiredKey) return { labels: remoteLabels };

    let labels = remoteLabels;
    if (row.mounted_by_folio === 1) {
      const present = labels.find((item) => workspaceLabelKey(item) === oldKey);
      if (present) {
        const receivingSlot = activeMountByKey.get(oldKey);
        if (receivingSlot && receivingSlot !== slot) {
          // Same-workspace label name transfer: skip remote remove to prevent flicker and hand ownership to Phase 2.
          transferredKeys.add(oldKey);
        } else {
          if (!this.passesOwnershipGuard(target)) return { labels, aborted: true };
          const result = await this.withTimeout(
            this.bridge.setWorkspaceLabel(
              target.connectionId,
              target.workspaceId,
              { name: present, color: labelColor },
              false,
              target.endpointGeneration,
            ),
          );
          if (this.closed || !this.store.isOpen()) return { labels, aborted: true };
          if (!result.found) return { labels, missing: true };
          labels = result.workspaceLabels;
        }
      }
    }

    this.store.workspaceLabelState.deleteSlot(target.connectionId, target.endpointGeneration, target.workspaceId, slot);
    plan.row = null;
    return { labels };
  }

  private async applyMountPhase(
    target: WorkspaceRef,
    plan: SlotPlan,
    remoteLabels: string[],
    now: string,
    transferredKeys: ReadonlySet<string>,
  ): Promise<{ labels: string[]; missing?: boolean; aborted?: boolean }> {
    const { row, shouldMount, labelName, labelColor, cycleKey, slot } = plan;
    if (!shouldMount || !cycleKey) return { labels: remoteLabels };

    const desiredKey = workspaceLabelKey(labelName);
    if (row && workspaceLabelKey(row.label_name) === desiredKey && row.suppressed_cycle_key === cycleKey) {
      return { labels: remoteLabels };
    }

    const matched = remoteLabels.find((item) => workspaceLabelKey(item) === desiredKey);
    const persistedCycleKey = slot === "source" ? null : cycleKey;
    const sameCycle = row !== null
      && workspaceLabelKey(row.label_name) === desiredKey
      && (slot === "source" ? true : row.attention_cycle_key === cycleKey);

    if (row && row.mounted_by_folio === 1) {
      if (matched) {
        if (row.label_name !== matched || row.attention_cycle_key !== persistedCycleKey || row.suppressed_cycle_key !== null) {
          if (!this.persistSlot(target, slot, matched, 1, persistedCycleKey, null, now)) return { labels: remoteLabels, aborted: true };
        }
        return { labels: remoteLabels };
      }
      if (sameCycle) {
        if (!this.persistSlot(target, slot, labelName, 0, persistedCycleKey, cycleKey, now)) return { labels: remoteLabels, aborted: true };
        return { labels: remoteLabels };
      }
    } else if (matched) {
      const nextMounted: 0 | 1 = transferredKeys.has(desiredKey) ? 1 : 0;
      if (!row || row.mounted_by_folio !== nextMounted || row.label_name !== matched || row.attention_cycle_key !== persistedCycleKey || row.suppressed_cycle_key !== null) {
        if (!this.persistSlot(target, slot, matched, nextMounted, persistedCycleKey, null, now)) return { labels: remoteLabels, aborted: true };
      }
      return { labels: remoteLabels };
    } else if (row && sameCycle) {
      if (!this.persistSlot(target, slot, labelName, 0, persistedCycleKey, cycleKey, now)) return { labels: remoteLabels, aborted: true };
      return { labels: remoteLabels };
    }

    if (!this.passesOwnershipGuard(target)) return { labels: remoteLabels, aborted: true };
    const result = await this.withTimeout(
      this.bridge.setWorkspaceLabel(
        target.connectionId,
        target.workspaceId,
        { name: labelName, color: labelColor },
        true,
        target.endpointGeneration,
      ),
    );
    if (this.closed || !this.store.isOpen()) return { labels: remoteLabels, aborted: true };
    if (!result.found) return { labels: remoteLabels, missing: true };

    const mountedName = result.label?.name ?? labelName;
    if (!this.persistSlot(target, slot, mountedName, 1, persistedCycleKey, null, now)) {
      if (!this.store.tasks.getTask(target.taskId) && this.passesDeletedWorkspaceGuard(target)) {
        await this.withTimeout(
          this.bridge.setWorkspaceLabel(
            target.connectionId,
            target.workspaceId,
            { name: mountedName, color: labelColor },
            false,
            target.endpointGeneration,
          ),
        ).catch(() => undefined);
      }
      return { labels: result.workspaceLabels, aborted: true };
    }

    return { labels: result.workspaceLabels };
  }

  private persistSlot(
    target: WorkspaceRef,
    slot: string,
    labelName: string,
    mountedByFolio: 0 | 1,
    attentionCycleKey: string | null,
    suppressedCycleKey: string | null,
    updatedAt: string,
  ): boolean {
    if (!this.canPersistLedger(target)) return false;
    this.store.workspaceLabelState.upsert({
      connection_id: target.connectionId,
      endpoint_generation: target.endpointGeneration,
      workspace_id: target.workspaceId,
      slot,
      task_id: target.taskId,
      label_name: labelName,
      mounted_by_folio: mountedByFolio,
      attention_cycle_key: attentionCycleKey,
      suppressed_cycle_key: suppressedCycleKey,
      updated_at: updatedAt,
    });
    return true;
  }

  private canPersistLedger(target: WorkspaceRef): boolean {
    if (this.closed || !this.store.isOpen()) return false;
    if (!this.store.tasks.getTask(target.taskId)) return false;
    const connection = this.store.connections.getConnection(target.connectionId);
    return connection?.driver_type === "paseo" && connection.endpoint_generation === target.endpointGeneration;
  }

  private passesDeletedWorkspaceGuard(target: WorkspaceRef, extraExternalAgentIds?: ReadonlySet<string>): boolean {
    if (this.isDeletedExternalWorkspace(target)) return false;
    const connection = this.store.connections.getConnection(target.connectionId);
    if (connection?.driver_type !== "paseo" || connection.endpoint_generation !== target.endpointGeneration) return false;
    if (!this.bridge.isLive(target.connectionId)) return false;
    if (!this.bridge.workflowConnectionState(target.connectionId).ready) return false;
    if (this.bridge.supportsWorkspaceLabels(target.connectionId) !== true) return false;
    if (this.store.runs.workspaceUsedByOtherTask(
      target.taskId,
      target.connectionId,
      target.endpointGeneration,
      target.workspaceId,
    )) {
      return false;
    }
    return this.hasExclusiveLiveAgents(target, undefined, extraExternalAgentIds);
  }

  private passesOwnershipGuard(target: WorkspaceRef, preloadedRuns?: readonly ReturnType<FolioStore["runs"]["listStageRuns"]>[number][]): boolean {
    if (!this.canPersistLedger(target)) return false;
    if (!this.bridge.isLive(target.connectionId)) return false;
    if (!this.bridge.workflowConnectionState(target.connectionId).ready) return false;
    if (this.bridge.supportsWorkspaceLabels(target.connectionId) !== true) return false;

    const runs = preloadedRuns ?? this.store.runs.listStageRuns(target.taskId);
    if (!hasFolioCreatedWorkspace(runs, target)) return false;
    if (this.store.runs.workspaceUsedByOtherTask(
      target.taskId,
      target.connectionId,
      target.endpointGeneration,
      target.workspaceId,
    )) {
      return false;
    }

    return this.hasExclusiveLiveAgents(target, runs);
  }

  private hasExclusiveLiveAgents(
    target: WorkspaceRef,
    preloadedRuns?: readonly ReturnType<FolioStore["runs"]["listStageRuns"]>[number][],
    extraExternalAgentIds?: ReadonlySet<string>,
  ): boolean {
    const runs = preloadedRuns ?? this.store.runs.listStageRuns(target.taskId);
    return hasExclusiveLiveWorkspaceAgents(runs, this.bridge.cachedAgents(target.connectionId), target, extraExternalAgentIds);
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T> {
    if (this.closed) throw new Error("paseo_workspace_label_closed");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onClose: (() => void) | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      onClose = () => reject(new Error("paseo_workspace_label_closed"));
      this.closeAborters.add(onClose);
      timer = setTimeout(() => reject(new Error("paseo_workspace_label_timeout")), this.remoteTimeoutMs);
      timer.unref?.();
    });
    void work.catch(() => undefined);
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
      if (onClose) this.closeAborters.delete(onClose);
    }
  }
}
