import type { NormalizedAgent } from "@shared/dto/connection.js";
import { truncateUtf16 } from "@shared/text.js";
import { onFolioEvent } from "../events/bus.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { WorkspaceTitleSyncPaseoPort } from "./ports/paseo.js";
import { isTaskClosed } from "./task-closure.js";
import {
  diffAgentSnapshots,
  hasExclusiveLiveWorkspaceAgents,
  hasFolioCreatedWorkspace,
  workspaceQueueKey,
  type AgentTrackedState,
  type WorkspaceRef,
} from "./workspace-label-plan.js";

const DEFAULT_DEBOUNCE_MS = 30;
const REMOTE_TIMEOUT_MS = 10_000;
const DISPATCH_CHUNK_SIZE = 16;
export const MAX_WORKSPACE_TITLE_LENGTH = 160;

export type WorkspaceTitleSyncOptions = {
  now?: () => Date;
  debounceMs?: number;
  remoteTimeoutMs?: number;
};

/**
 * Normalizes a Folio task title into a single-line Paseo workspace title
 * capped at 160 UTF-16 code units without appending task IDs or stage names.
 */
export function normalizeWorkspaceTitle(title: string): string {
  const collapsed = title.replace(/\r\n|[\r\n\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= MAX_WORKSPACE_TITLE_LENGTH) return collapsed;
  return truncateUtf16(collapsed, MAX_WORKSPACE_TITLE_LENGTH).trim();
}

/**
 * Independent async collaborator that syncs active task titles onto
 * exclusively Folio-owned Paseo workspaces while preserving manual renames.
 */
export class WorkspaceTitleSync {
  private readonly now: () => Date;
  private readonly debounceMs: number;
  private readonly remoteTimeoutMs: number;
  private readonly unsubs: Array<() => void> = [];
  private readonly workspaceChains = new Map<string, Promise<void>>();
  private readonly workspaceTargets = new Map<string, WorkspaceRef>();
  private readonly pendingRerun = new Set<string>();
  private readonly agentSnapshots = new Map<string, Map<string, AgentTrackedState>>();
  private readonly dirtyTasks = new Set<string>();
  private readonly dirtyConnections = new Set<string>();
  private readonly dirtyWorkspaces = new Map<string, Set<string>>();
  private readonly closeAborters = new Set<() => void>();
  private readonly queuedTargets = new Map<string, WorkspaceRef>();
  private dirtyAll = false;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private yieldTimer: ReturnType<typeof setImmediate> | undefined;
  private started = false;
  private closed = false;

  constructor(
    private readonly store: FolioStore,
    private readonly bridge: WorkspaceTitleSyncPaseoPort,
    options: WorkspaceTitleSyncOptions = {},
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
    for (const taskId of diff.affectedTasks) this.dirtyTasks.add(taskId);
    this.scheduleDebounce();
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
    this.dirtyAll = false;
    this.dirtyTasks.clear();
    this.dirtyConnections.clear();
    this.dirtyWorkspaces.clear();
    if (!all && tasks.length === 0 && connections.length === 0 && scopedWorkspaces.size === 0) return;

    const taskIds = new Set<string>();
    if (all) {
      for (const id of this.store.runs.listActiveTaskIdsWithWorkspace()) taskIds.add(id);
    } else {
      for (const id of tasks) taskIds.add(id);
      for (const connectionId of connections) {
        for (const id of this.store.runs.listActiveTaskIdsWithWorkspace(connectionId)) taskIds.add(id);
      }
    }

    const genByConn = new Map<string, number | undefined>();
    const currentGenOf = (connectionId: string): number | undefined => {
      if (genByConn.has(connectionId)) return genByConn.get(connectionId);
      const gen = this.store.connections.getConnection(connectionId)?.endpoint_generation;
      genByConn.set(connectionId, gen);
      return gen;
    };
    const targets = new Map<string, WorkspaceRef>();
    const addTarget = (raw: WorkspaceRef) => {
      const key = workspaceQueueKey(raw.connectionId, raw.workspaceId);
      const existing = targets.get(key);
      if (!existing || raw.endpointGeneration === currentGenOf(raw.connectionId)) {
        targets.set(key, raw);
      }
    };

    for (const taskId of taskIds) {
      for (const raw of this.collectTaskWorkspaces(taskId)) addTarget(raw);
    }

    for (const [connectionId, wsIds] of scopedWorkspaces) {
      for (const wsId of wsIds) {
        const wsTaskIds = new Set<string>([
          ...this.store.runs.listTaskIdsForWorkspace(connectionId, wsId),
          ...this.store.workspaceTitleState.listTaskIdsForWorkspace(connectionId, wsId),
        ]);
        for (const taskId of wsTaskIds) {
          for (const raw of this.collectTaskWorkspaces(taskId)) {
            if (raw.connectionId === connectionId && raw.workspaceId === wsId) addTarget(raw);
          }
        }
      }
    }

    for (const [key, target] of targets) {
      this.queuedTargets.set(key, target);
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
    for (const row of this.store.workspaceTitleState.listByTask(taskId)) {
      add(row.connection_id, row.endpoint_generation, row.workspace_id);
    }
    return [...map.values()];
  }

  private enqueueWorkspace(queueKey: string, target: WorkspaceRef): void {
    if (this.closed) return;
    this.workspaceTargets.set(queueKey, target);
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
        const target = this.workspaceTargets.get(queueKey);
        if (target && !this.closed) {
          this.workspaceTargets.delete(queueKey);
          try {
            await this.reconcileWorkspace(target);
          } catch (error) {
            this.warnSkip(error);
          }
        }
        if (!this.pendingRerun.has(queueKey) && !this.workspaceTargets.has(queueKey)) {
          return;
        }
      }
    } finally {
      this.workspaceChains.delete(queueKey);
      this.workspaceTargets.delete(queueKey);
      this.pendingRerun.delete(queueKey);
    }
  }

  private warnSkip(error: unknown): void {
    if (this.closed) return;
    const text = error instanceof Error ? error.message : "unknown_error";
    console.warn("[folio] Paseo 工作区标题同步跳过", redactSensitiveText(text, this.bridge.knownSecrets()));
  }

  private async reconcileWorkspace(target: WorkspaceRef): Promise<void> {
    if (this.closed || !this.store.isOpen()) return;

    const task = this.store.tasks.getTask(target.taskId);
    if (!task || task.status === "done" || isTaskClosed(task)) return;

    const desiredTitle = normalizeWorkspaceTitle(task.title);
    if (!desiredTitle) return;

    const row = this.store.workspaceTitleState.get(target.connectionId, target.endpointGeneration, target.workspaceId);
    // State 2: permanently respect manual user renames in Paseo.
    if (row && row.user_overridden === 1) return;
    // State 3: already converged to current desired title -> zero remote RPC.
    if (row && normalizeWorkspaceTitle(row.applied_title) === desiredTitle) return;

    if (!this.passesOwnershipGuard(target)) return;

    const inspected = await this.withTimeout(
      this.bridge.inspectWorkspaceTitle(target.connectionId, target.workspaceId, target.endpointGeneration),
    );
    if (this.closed || !this.store.isOpen()) return;
    if (!inspected.found) {
      if (row) this.store.workspaceTitleState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
      return;
    }

    // State 4: task renamed after previous sync -> check whether user manually changed title in Paseo.
    if (row) {
      const remoteTitle = inspected.title ? normalizeWorkspaceTitle(inspected.title) : "";
      if (remoteTitle && remoteTitle !== normalizeWorkspaceTitle(row.applied_title)) {
        if (this.canPersistLedger(target)) {
          this.store.workspaceTitleState.upsert({
            ...row,
            task_id: target.taskId,
            user_overridden: 1,
            updated_at: this.now().toISOString(),
          });
        }
        return;
      }
    }

    // Re-check task state and ownership before writing remotely.
    const latestTask = this.store.tasks.getTask(target.taskId);
    if (!latestTask || latestTask.status === "done" || isTaskClosed(latestTask)) return;
    const latestTitle = normalizeWorkspaceTitle(latestTask.title);
    if (!latestTitle) return;
    if (!this.passesOwnershipGuard(target)) return;

    const result = await this.withTimeout(
      this.bridge.setWorkspaceTitle(target.connectionId, target.workspaceId, latestTitle, target.endpointGeneration),
    );
    if (this.closed || !this.store.isOpen()) return;
    if (!result.found) {
      if (row) this.store.workspaceTitleState.deleteWorkspace(target.connectionId, target.endpointGeneration, target.workspaceId);
      return;
    }

    if (!this.passesOwnershipGuard(target)) return;
    this.store.workspaceTitleState.upsert({
      connection_id: target.connectionId,
      endpoint_generation: target.endpointGeneration,
      workspace_id: target.workspaceId,
      task_id: target.taskId,
      applied_title: latestTitle,
      user_overridden: 0,
      updated_at: this.now().toISOString(),
    });
  }

  private canPersistLedger(target: WorkspaceRef): boolean {
    if (this.closed || !this.store.isOpen()) return false;
    if (!this.store.tasks.getTask(target.taskId)) return false;
    const connection = this.store.connections.getConnection(target.connectionId);
    return connection?.driver_type === "paseo" && connection.endpoint_generation === target.endpointGeneration;
  }

  private passesOwnershipGuard(target: WorkspaceRef): boolean {
    if (!this.canPersistLedger(target)) return false;
    if (!this.bridge.isLive(target.connectionId)) return false;
    if (!this.bridge.workflowConnectionState(target.connectionId).ready) return false;

    const runs = this.store.runs.listStageRuns(target.taskId);
    if (!hasFolioCreatedWorkspace(runs, target)) return false;
    if (this.store.runs.workspaceUsedByOtherTask(
      target.taskId,
      target.connectionId,
      target.endpointGeneration,
      target.workspaceId,
    )) {
      return false;
    }

    return hasExclusiveLiveWorkspaceAgents(runs, this.bridge.cachedAgents(target.connectionId), target);
  }

  private async withTimeout<T>(work: Promise<T>): Promise<T> {
    if (this.closed) throw new Error("paseo_workspace_title_closed");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onClose: (() => void) | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      onClose = () => reject(new Error("paseo_workspace_title_closed"));
      this.closeAborters.add(onClose);
      timer = setTimeout(() => reject(new Error("paseo_workspace_title_timeout")), this.remoteTimeoutMs);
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
