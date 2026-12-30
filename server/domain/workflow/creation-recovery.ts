import type { NormalizedAgent } from "@shared/dto/connection.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import type { FolioStore } from "../../store/index.js";
import { isUnreconciledRun, type StageRunRow } from "../../store/stage-runs.js";
import type { ProjectRow, TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { parsePendingSwitch, type PendingSwitch } from "./model-switch-state.js";
import { RETARGETED_RUN, UNRECONCILED_SPAWN_KIND, type StageMaterial } from "./rules.js";
import { matchSpawn } from "./creation-ledger.js";
import type { SpawnBinding } from "./creation-binding.js";

// Startup reconciliation, directory claims, and unreconciled-spawn bookkeeping
// for stage runs that are still in "starting" (or awaiting late metadata backfill).

const UNRECONCILED_SPAWN_BODY = "重启后暂未在 Paseo 目录找到原代理，已保留原令牌等待自动对账；如确认远端未启动，可打回重做。";

export type CreationRecoveryHost = {
  stopped(): boolean;
  isLaunching(runId: string): boolean;
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  deferredToken(runId: string): string | undefined;
  setDeferredToken(runId: string, token: string): void;
  incrementMissingStartProbe(runId: string): number;
  clearMissingStartProbes(runId: string): void;
  advanceTurnGeneration(runId: string): void;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  forgetRun(runId: string): void;
  reconcileReuse(run: StageRunRow, connectionId: string): Promise<void>;
  reconcileMissingSpawn(run: StageRunRow): Promise<void>;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch): Promise<void>;
  materializeStage(
    task: TaskRow, stage: TaskStageRow, project: ProjectRow, actor: { kind: "system"; name: string }, now: string,
    queueWithoutRun: boolean, pinnedConnectionId?: string, rejectionJson?: string | null,
  ): StageMaterial | null;
  deliverDueDelay(taskId: string, runId: string): Promise<void>;
  drainIfYielded(taskId: string): Promise<void>;
  scheduleSlotDrain(projectId: string): void;
  spawnAgent(run: StageRunRow, token: string): Promise<unknown>;
  bindStartedAgent(run: StageRunRow, agentId: string, title: string | null, binding: SpawnBinding, found?: NormalizedAgent): boolean;
  backfillDeliveredSpawn(expected: StageRunRow, found: NormalizedAgent): boolean;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  silenceUnreachable(run: StageRunRow): void;
  activity(taskId: string, kind: string, body: string): void;
  stamp(): string;
};

export type CreationRecoveryDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  directoryRetryMs: number;
  missingStartRetries: number;
  host: CreationRecoveryHost;
};

export class CreationRecoveryFlow {
  constructor(private readonly deps: CreationRecoveryDeps) {}

  async recoverStarting(run: StageRunRow, connectionId: string): Promise<void> {
    const { store, observations, missingStartRetries, host } = this.deps;
    if (host.stopped()) return;
    if (run.reuse_dispatch_json) {
      await host.reconcileReuse(run, connectionId);
      return;
    }
    const stage = store.workflow.getTaskStage(run.task_stage_id);
    const task = store.tasks.getTask(run.task_id);
    if (!stage || !task) {
      host.failRun(run, "阶段已经不在，无法对账这次运行。");
      return;
    }
    const deferred = host.deferredToken(run.id);
    const directPending = parsePendingSwitch(run.pending_switch_json);
    if (!run.spawn_nonce && (deferred || run.paseo_unreachable_at || task.reuse_stage_agent === 1
      || (directPending && directPending.transport !== "continue"))) {
      if (directPending) {
        await host.continuePendingSwitch(run, stage, task, directPending);
        return;
      }
      const token = deferred ?? store.transaction(() => {
        store.auth.revokeRunTokens(run.id, host.stamp());
        return host.issueToken(run, stage, host.stamp());
      });
      host.setDeferredToken(run.id, token);
      await host.spawnAgent(run, token);
      return;
    }
    const answer = await observations.directory(connectionId);
    if (host.stopped() || !host.runIsCurrent(run.id, "starting", run.candidate_index)) return;
    if (!answer.ok) {
      host.holdForRecovery(store.runs.getStageRun(run.id) ?? run, answer.reason, answer.unreachable);
      return;
    }
    const fresh = store.runs.getStageRun(run.id) ?? run;
    if (fresh.spawn_nonce !== run.spawn_nonce || fresh.connection_id !== connectionId || host.isLaunching(fresh.id)) return;
    if (fresh.spawn_nonce && !host.runOnCurrentEndpoint(fresh)) {
      host.markUnreachable(fresh, RETARGETED_RUN);
      return;
    }
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const remote = matchSpawn(answer.value, fresh, pending);
    const tokens = store.auth.activeRunTokens(fresh.id);
    const tokenOk = pending ? tokens.some((row) => row.id === pending.newTokenId) : tokens.length > 0;
    if (remote) {
      if (tokenOk) this.adoptMatchedStart(fresh, remote);
      return;
    }
    if (!remote && tokenOk) {
      if (isUnreconciledRun(fresh)) {
        const resumeParsed = parseResourceResumeJson(fresh.resource_resume_json);
        const queuedCreateRetry = resumeParsed.ok
          && resumeParsed.resume?.kind === "create_retry"
          && resumeParsed.resume.phase === "queued";
        if (fresh.paseo_unreachable_at) host.silenceUnreachable(fresh);
        if (queuedCreateRetry) {
          host.scheduleSlotDrain(task.project_id);
          return;
        }
        observations.clearRetry(fresh.id);
        return;
      }
      if (!fresh.spawn_nonce && !pending) {
        observations.clearRetry(fresh.id);
        host.clearMissingStartProbes(fresh.id);
        const token = store.transaction(() => {
          store.auth.revokeRunTokens(fresh.id, host.stamp());
          return host.issueToken(fresh, stage, host.stamp());
        });
        host.setDeferredToken(fresh.id, token);
        await host.spawnAgent(fresh, token);
        return;
      }
      const seen = host.incrementMissingStartProbe(fresh.id);
      if (seen < missingStartRetries) {
        observations.retry(fresh.id, this.deps.directoryRetryMs);
        return;
      }
      observations.clearRetry(fresh.id);
      await host.reconcileMissingSpawn(fresh);
      return;
    }
    host.clearMissingStartProbes(fresh.id);
    if (!remote && pending) {
      await host.continuePendingSwitch(fresh, stage, task, pending);
      return;
    }
    const prepared = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      const freshTask = current ? store.tasks.getTask(current.task_id) : null;
      const freshStage = current ? store.workflow.getTaskStage(current.task_stage_id) : null;
      const project = freshTask ? store.tasks.getProject(freshTask.project_id) : null;
      if (!current || !freshTask || !freshStage || !project) return null;
      if (current.status !== "starting" || freshTask.current_run_id !== current.id) return null;
      const now = host.stamp();
      store.auth.revokeRunTokens(current.id, now);
      store.runs.updateStageRun(current.id, { status: "canceled", finished_at: now, updated_at: now, reuse_baseline_json: null });
      host.advanceTurnGeneration(current.id);
      host.forgetRun(current.id);
      // Stay on this run's host. A later project default must not receive the rebuilt agent.
      return host.materializeStage(
        freshTask,
        freshStage,
        project,
        { kind: "system", name: "Folio" },
        now,
        false,
        current.connection_id || connectionId,
        current.rejection_json ?? null,
      );
    });
    if (prepared?.kind === "human") return;
    if (!prepared || prepared.kind === "queued") {
      await host.drainIfYielded(run.task_id);
      return;
    }
    if (prepared.kind === "agent") {
      await host.spawnAgent(prepared.run, prepared.token);
      return;
    }
    if (prepared.run.wake_at && prepared.run.wake_at <= host.stamp()) {
      await host.deliverDueDelay(prepared.run.task_id, prepared.run.id);
    }
  }

  adoptMatchedStart(run: StageRunRow, found: NormalizedAgent): boolean {
    const connection = run.connection_id ? this.deps.store.connections.getConnection(run.connection_id) : null;
    if (!sameEndpoint(run, connection) || matchSpawn([found], run, parsePendingSwitch(run.pending_switch_json))?.id !== found.id) return false;
    return this.deps.host.bindStartedAgent(run, found.id, found.title, {
      ...spawnWorkspaceBinding(run, found.workspaceId),
      paseo_endpoint_generation: connection.endpoint_generation,
    }, found);
  }

  // A fast agent can deliver before createAgent returns. Bind from the cached
  // directory snapshot before delivery materializes a follower that reuses worktree.
  adoptCachedSpawn(runId: string): void {
    const { store } = this.deps;
    const run = store.runs.getStageRun(runId);
    if (!run || run.driver_type === "webhook" || run.status !== "starting" || run.paseo_agent_id || run.reuse_dispatch_json
      || !run.connection_id || !run.spawn_nonce) return;
    const connection = store.connections.getConnection(run.connection_id);
    if (!sameEndpoint(run, connection)) return;
    const remote = matchSpawn(
      this.deps.bridge.cachedAgents(run.connection_id),
      run,
      parsePendingSwitch(run.pending_switch_json),
    );
    if (remote) this.adoptMatchedStart(run, remote);
  }

  claimDirectoryStarts(connectionId: string, agents: NormalizedAgent[]): void {
    if (agents.length === 0) return;
    const { store, host } = this.deps;
    for (const run of store.runs.listUnboundStartingRunsForConnection(connectionId)) {
      if (host.isLaunching(run.id)) continue;
      const pending = parsePendingSwitch(run.pending_switch_json);
      const remote = matchSpawn(agents, run, pending);
      if (!remote) continue;
      this.adoptMatchedStart(run, remote);
    }
    const agentBySpawnNonce = new Map<string, NormalizedAgent>();
    for (const agent of agents) {
      const nonce = agent.labels?.["folio.spawn_nonce"];
      if (nonce && !agentBySpawnNonce.has(nonce)) agentBySpawnNonce.set(nonce, agent);
    }
    if (agentBySpawnNonce.size === 0) return;
    for (const run of store.runs.listDeliveredRunsPendingBackfill(connectionId, [...agentBySpawnNonce.keys()])) {
      const remote = run.spawn_nonce ? agentBySpawnNonce.get(run.spawn_nonce) : undefined;
      if (!remote) continue;
      host.backfillDeliveredSpawn(run, remote);
    }
  }

  noteUnreconciledSpawn(run: StageRunRow, body = UNRECONCILED_SPAWN_BODY): void {
    const { store, host } = this.deps;
    let releasedSlot = false;
    let taskId = run.task_id;
    store.transaction(() => {
      const current = store.runs.getStageRun(run.id) ?? run;
      taskId = current.task_id;
      const now = host.stamp();
      if (current.status === "starting" && !current.paseo_agent_id && current.spawn_nonce && current.unreconciled_nonce !== current.spawn_nonce) {
        store.runs.updateStageRun(current.id, { unreconciled_nonce: current.spawn_nonce, updated_at: now });
        releasedSlot = true;
      }
      if (!store.collaboration.listActivity(run.task_id).some((row) => row.kind === UNRECONCILED_SPAWN_KIND && row.body === body)) {
        host.activity(run.task_id, UNRECONCILED_SPAWN_KIND, body);
      }
      reconcileInboxNotificationTasks(store, [taskId], { now });
    });
    if (releasedSlot) {
      const task = store.tasks.getTask(taskId);
      if (task) host.scheduleSlotDrain(task.project_id);
    }
  }
}
