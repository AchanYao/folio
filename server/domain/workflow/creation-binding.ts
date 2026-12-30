import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { rememberModelSwitchEvent } from "../../model-switch.js";
import { updateUsageHistory } from "../task-cost.js";
import { isTaskClosed } from "../task-closure.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { CreatedAgent, WorkflowPaseoPort } from "../ports/paseo.js";
import { spawnWorkspaceBinding } from "../workflow-archive.js";
import { handoffFromPendingSwitch, parseHistory, parsePendingSwitch, respawnHistory } from "./model-switch-state.js";
import { matchSpawn } from "./creation-ledger.js";

// Spawn identity binding and late metadata backfill for early-delivered runs.
// Keeps atomic transaction guards and post-commit callbacks separate from
// dispatch orchestration in creation.ts.

export type SpawnBinding = Partial<Pick<
  StageRunRow,
  "paseo_workspace_id" | "paseo_endpoint_generation" | "workspace_created_by_folio" | "workspace_creation_cwd" | "cwd"
>>;

/**
 * Identity fields that must land atomically with an early-delivered binding.
 * A replacement switch advances the target identity without touching token
 * revocation state; legacy runs with no switch plan may adopt one unambiguous token.
 */
export function deliveredBindingIdentityPatch(
  store: FolioStore,
  run: StageRunRow,
): Partial<Pick<StageRunRow, "agent_token_id" | "provider" | "candidate_index" | "pending_switch_json">> {
  const switchPlan = parsePendingSwitch(run.pending_switch_json);
  if (switchPlan && switchPlan.transport !== "continue") {
    return {
      agent_token_id: switchPlan.newTokenId || null,
      provider: switchPlan.targetProvider,
      candidate_index: switchPlan.targetCandidateIndex,
      pending_switch_json: null,
    };
  }
  if (!switchPlan && run.agent_token_id == null) {
    const tokens = store.auth.listRunTokens(run.id);
    if (tokens.length === 1) return { agent_token_id: tokens[0]!.id };
  }
  return {};
}

export type CreationBindingHost = {
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  humanBlockHeld(task: TaskRow): boolean;
  advanceTurnGeneration(runId: string): void;
  clearDeferredToken(runId: string): void;
  clearMissingStartProbes(runId: string): void;
  settleLaunchingEvents(): void;
  followCreated(runId: string): void;
  stamp(): string;
};

export type CreationBindingDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  host: CreationBindingHost;
};

export class CreationBindingFlow {
  constructor(private readonly deps: CreationBindingDeps) {}

  acceptedSpawn(connectionId: string, agentId: string, nonce: string): boolean {
    const agent = this.deps.bridge.cachedAgent(connectionId, agentId);
    const label = agent?.labels?.["folio.spawn_nonce"];
    if (typeof label !== "string" || label.length === 0) return true;
    return label === nonce;
  }

  // A spawn identity (ACK or nonce match) locates the remote agent. Once a run
  // has lost communication, only a live check may change its execution state.
  bindStartedAgent(
    run: StageRunRow,
    agentId: string,
    title: string | null,
    binding: SpawnBinding,
    found?: NormalizedAgent,
  ): boolean {
    const { store, bridge, host } = this.deps;
    const now = host.stamp();
    const adopted = store.transaction(() => {
      const current = store.runs.getStageRun(run.id);
      if (!current || current.paseo_agent_id || !host.runIsCurrent(run.id, "starting", run.candidate_index)
        || current.connection_id !== run.connection_id || current.spawn_nonce !== run.spawn_nonce) return false;
      const connection = current.connection_id ? store.connections.getConnection(current.connection_id) : null;
      if (!sameEndpoint(current, connection)) return false;
      const switchPlan = parsePendingSwitch(current.pending_switch_json);
      const tokens = store.auth.activeRunTokens(current.id);
      const tokenOk = switchPlan ? tokens.some((row) => row.id === switchPlan.newTokenId) : tokens.length > 0;
      if (!tokenOk) return false;
      const recoveredHandoff = switchPlan && !current.handoff_json ? handoffFromPendingSwitch(current, switchPlan, now, bridge.knownSecrets()) : null;
      const history = parseHistory(current.fallback_history_json);
      if (switchPlan) {
        const switchReason = recoveredHandoff?.reason ?? switchPlan.reason;
        history.push(respawnHistory(current.provider ?? "", switchPlan, switchReason, now));
        rememberModelSwitchEvent(store, {
          outcome: "switched",
          taskId: current.task_id,
          stageName: store.workflow.getTaskStage(current.task_stage_id)?.name ?? "",
          fromProvider: current.provider ?? "",
          toProvider: switchPlan.targetProvider,
          source: switchPlan.source,
          mode: "respawn",
          ruleId: switchPlan.ruleId,
          ruleName: switchPlan.ruleName,
          reasonCode: "switched",
          errorExcerpt: switchReason,
        }, now, bridge.knownSecrets());
        for (const row of tokens) {
          if (row.id !== switchPlan.newTokenId) store.auth.revokeRunToken(row.id, now);
        }
      }
      const snapshot = found ?? bridge.cachedAgent(connection.id, agentId);
      const usageHistory = updateUsageHistory({ ...current, ...binding, paseo_agent_id: agentId }, snapshot?.lastUsage
        ? { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt, observedAt: now, usageScopeKey: snapshot.usageScopeKey } : null,
      undefined, { usageScopeKey: snapshot?.usageScopeKey });
      store.runs.updateStageRun(current.id, {
        ...(current.paseo_unreachable_at ? {} : { status: "running" as const, ...(switchPlan ? {} : { started_at: now, active_running_since: now }) }),
        paseo_agent_id: agentId,
        paseo_agent_title: title,
        unreconciled_nonce: null,
        resource_resume_json: null,
        ...binding,
        provider: switchPlan?.targetProvider ?? current.provider,
        agent_token_id: switchPlan?.newTokenId ?? tokens[0]?.id ?? null,
        reuse_baseline_json: null,
        candidate_index: switchPlan?.targetCandidateIndex ?? current.candidate_index,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: null,
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        ...(recoveredHandoff ? { handoff_json: JSON.stringify(recoveredHandoff) } : {}),
        updated_at: now,
      });
      if (current.connection_id) {
        store.runs.confirmPendingStagePrompt(current.id, now, {
          connectionId: current.connection_id,
          endpointGeneration: binding.paseo_endpoint_generation ?? current.paseo_endpoint_generation ?? 0,
          agentId,
        });
      }
      if (!current.paseo_unreachable_at) {
        const task = store.tasks.getTask(current.task_id);
        store.tasks.updateTask(current.task_id, {
          workflow_state: "running",
          ...(task && host.humanBlockHeld(task) ? {} : { status: "in_progress" as const }),
          slot_wait_seq: null,
          slot_continuation: 0,
          updated_at: now,
        });
      } else {
        const task = store.tasks.getTask(current.task_id);
        if (task && (task.slot_wait_seq != null || (task.slot_continuation ?? 0) !== 0)) {
          store.tasks.updateTask(current.task_id, {
            slot_wait_seq: null,
            slot_continuation: 0,
            updated_at: now,
          });
        }
      }
      if (switchPlan) host.advanceTurnGeneration(current.id);
      reconcileInboxNotificationTasks(store, [current.task_id], { now });
      return true;
    });
    if (!adopted) return false;
    host.clearDeferredToken(run.id);
    host.clearMissingStartProbes(run.id);
    host.settleLaunchingEvents();
    host.followCreated(run.id);
    return true;
  }

  backfillDeliveredCreate(
    expected: StageRunRow,
    connectionId: string,
    nonce: string,
    created: CreatedAgent & { endpointGeneration: number },
    resolveBinding: (run: StageRunRow) => SpawnBinding,
  ): boolean {
    const { store } = this.deps;
    if (!this.acceptedSpawn(connectionId, created.agentId, nonce)) return false;
    return store.transaction(() => {
      const run = store.runs.getStageRun(expected.id);
      if (!run || run.status !== "delivered") return false;
      if (run.spawn_nonce !== nonce || run.connection_id !== connectionId) return false;
      if (created.endpointGeneration !== (run.paseo_endpoint_generation ?? 0)) return false;
      const connection = store.connections.getConnection(connectionId);
      if (!sameEndpoint(run, connection)) return false;
      const task = store.tasks.getTask(run.task_id);
      if (!task || isTaskClosed(task)) return false;
      // A directory/workspace backfill may already have bound this agent and
      // advanced candidate_index before this late create receipt arrived.
      if (run.paseo_agent_id !== created.agentId && run.candidate_index !== expected.candidate_index) return false;
      return this.writeDeliveredBinding(
        run,
        connectionId,
        connection.endpoint_generation,
        created.agentId,
        created.title,
        resolveBinding(run),
      );
    });
  }

  backfillDeliveredSpawn(expected: StageRunRow, found: NormalizedAgent): boolean {
    const { store } = this.deps;
    const connectionId = expected.connection_id;
    if (!connectionId) return false;
    return store.transaction(() => {
      const run = store.runs.getStageRun(expected.id);
      if (!run || run.status !== "delivered" || !run.spawn_nonce
        || run.connection_id !== connectionId) return false;
      const task = store.tasks.getTask(run.task_id);
      if (!task || isTaskClosed(task)) return false;
      const connection = store.connections.getConnection(connectionId);
      if (!sameEndpoint(run, connection)) return false;
      if (matchSpawn([found], run, parsePendingSwitch(run.pending_switch_json))?.id !== found.id) return false;
      return this.writeDeliveredBinding(
        run,
        connection.id,
        connection.endpoint_generation,
        found.id,
        found.title,
        { ...spawnWorkspaceBinding(run, found.workspaceId), paseo_endpoint_generation: connection.endpoint_generation },
        found,
      );
    });
  }

  // Late receipt/directory backfill for a normally delivered run: metadata only.
  // Never touches status, task state, tokens, tracking, or activity.
  private writeDeliveredBinding(
    run: StageRunRow,
    connectionId: string,
    endpointGeneration: number,
    agentId: string,
    title: string | null,
    binding: SpawnBinding,
    found?: NormalizedAgent,
  ): boolean {
    const { store, bridge, host } = this.deps;
    if (run.status !== "delivered") return false;
    if (run.paseo_agent_id && run.paseo_agent_id !== agentId) return false;
    const identityPatch = deliveredBindingIdentityPatch(store, run);
    const needsWorkspace = !run.paseo_workspace_id && Boolean(binding.paseo_workspace_id);
    if (run.paseo_agent_id === agentId && !needsWorkspace && Object.keys(identityPatch).length === 0) return true;
    const now = host.stamp();
    const snapshot = run.paseo_agent_id == null ? found ?? bridge.cachedAgent(connectionId, agentId) : null;
    const nextRun = { ...run, ...binding, ...identityPatch, paseo_agent_id: agentId, paseo_endpoint_generation: endpointGeneration };
    const usageHistory = snapshot?.lastUsage
      ? updateUsageHistory(nextRun, { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt, observedAt: now, usageScopeKey: snapshot.usageScopeKey })
      : null;
    store.runs.updateStageRun(run.id, {
      paseo_agent_id: agentId,
      ...(run.paseo_agent_id === agentId ? {} : { paseo_agent_title: title }),
      ...binding,
      ...identityPatch,
      paseo_endpoint_generation: binding.paseo_endpoint_generation ?? endpointGeneration,
      ...(usageHistory ? { usage_json: usageHistory } : {}),
      updated_at: now,
    });
    store.runs.confirmPendingStagePrompt(run.id, now, { connectionId, endpointGeneration, agentId });
    return true;
  }
}
