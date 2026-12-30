import { randomBytes } from "node:crypto";
import type { AgentUsageDto, ModelCandidate, NormalizedAgent } from "@shared/dto/connection.js";
import { supportsNativeSystemPrompt } from "@shared/system-prompt-support.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { taskBodyHash, type ModelRespawnHandoff, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import { rememberModelSwitchEvent } from "../../model-switch.js";
import { reusesExistingWorkspaceInStages } from "../stage-env-validation.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import { candidateFastSettings, ownsFast } from "../ports/paseo-fast.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import { reuseUsageBaseline, updateUsageHistory } from "../task-cost.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { evaluateHostRebindInTx, type AdmissionEligibility } from "../resource-pools/admission.js";
import { isTaskClosed } from "../task-closure.js";
import { waitResumeText } from "../stage-waits.js";
import { OPEN_RUN_STATUS, STAGE_FIRST_READ, stagePromptRecord } from "./rules.js";
import { matchesReplacementSource, parseHistory, parsePendingSwitch, respawnHistory, reuseMessageId, type PendingSwitch, type ReuseBaseline, type SwitchMeta } from "./model-switch-state.js";
import { buildReusedRoleSnapshot, roleReuseMismatch, stageRunRolePatch, type ReusedRoleSnapshot } from "./role-prompt.js";
import type { WorkspacePlacement } from "./workspace-placement.js";
import { MISSING_STAGE_PROMPT_SNAPSHOT, resolveTaskStageEffectivePrompt, stagePromptCompatible, stageRunPromptSnapshot } from "./stage-prompt.js";
import type { LateUsageSettlement } from "./late-usage-settlement.js";

const MISSING_SNAPSHOT = Symbol("missing-stage-prompt-snapshot");

// Continuation of the previous stage's Paseo agent: the static reuse check, the
// dispatch, the fallback reuse that follows a cross-provider respawn, and the
// recovery of a reuse whose receipt was never observed. The engine owns every
// mutable collection; this collaborator only asks for the narrow actions
// declared in AgentReuseHost.

export type ReuseDispatch = {
  agentId: string;
  title: string | null;
  workspaceId: string | null;
  cwd: string;
  baseline: ReuseBaseline;
  usageBaseline?: AgentUsageDto | null;
  usageBaselineUpdatedAt?: string;
  usageScopeKey?: string | null;
  roleSnapshot?: ReusedRoleSnapshot | null;
};

export type AgentReuseHost = {
  stopped(): boolean;
  candidates(stage: TaskStageRow): ModelCandidate[];
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  observedRun(runId: string): StageRunRow | null;
  hasPendingAgentArchive(runId: string): boolean;
  setDeferredToken(runId: string, token: string): void;
  clearDeferredToken(runId: string): void;
  forgetAgentNote(connectionId: string | null, agentId: string): void;
  clearBaseline(runId: string): void;
  advanceTurnGeneration(runId: string): void;
  captureCachedUsage(run: StageRunRow): void;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  settleLaunchingEvents(): void;
  followCreated(runId: string): void;
  noteUnreconciledSpawn(run: StageRunRow, body: string): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  failRun(run: StageRunRow, reason: string): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  clearUnreachable(run: StageRunRow, outcome: string, deferReconcile?: boolean): void;
  activity(taskId: string, kind: string, body: string): void;
  lockRun(runId: string): void;
  unlockRun(runId: string): void;
  eligibility(): AdmissionEligibility;
  humanBlockHeld(task: TaskRow): boolean;
  scheduleSlotDrain(): void;
};

export type AgentReuseDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  lateUsage: LateUsageSettlement;
  stamp: () => string;
  directoryRetryMs: number;
  host: AgentReuseHost;
};

export class AgentReuseFlow {
  constructor(private readonly deps: AgentReuseDeps) {}

  /** A follower that already has an owner workspace is not blocked at start; spawn resolves the reuse. */
  reusesExistingWorkspace(task: TaskRow, stage: TaskStageRow): boolean {
    const project = this.deps.store.tasks.getProject(task.project_id);
    const stages = this.deps.store.workflow.listTaskStages(task.id);
    const runs = this.deps.store.runs.listStageRuns(task.id);
    return reusesExistingWorkspaceInStages(this.deps.store, task, project, stages, runs, stage);
  }

  // Runs only under the caller's launch lock: the spawn path, the pending model
  // switch, or the fallback reuse that already armed this run.
  async tryStageAgentReuse(
    task: TaskRow, stage: TaskStageRow, run: StageRunRow, selected: ModelCandidate,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number, token: string,
    fallback?: { sourceAgentId: string },
  ): Promise<{ token: string } | null> {
    const { store, bridge, observations, host, lateUsage } = this.deps;
    const history = store.runs.latestStageAgent(run);
    const candidate = history?.candidate;
    const agentId = candidate?.paseo_agent_id;
    if (!candidate || !agentId || !history) return { token };
    // The session that just failed is not a reuse target, even if an earlier run bound it.
    if (fallback?.sourceAgentId && agentId === fallback.sourceAgentId) return { token };
    const skip = (reason: string) => {
      host.activity(task.id, "stage_agent_reuse_skipped", `原阶段代理 ${agentId} 无法续用（${reason}），改为新建。`);
      return { token };
    };
    const connection = store.connections.getConnection(connectionId);
    const family = selected.provider.split("/")[0];
    const workspaceId = placement.mode === "reuse" ? placement.workspaceId : candidate.paseo_workspace_id;
    const inject = connection?.inject_folio_mcp === 1;
    const staticReason = this.reuseStaticMismatch(
      task, stage, candidate, selected, placement, connectionId, endpointGeneration, history.stageIds, agentId, inject,
    );
    if (staticReason === MISSING_SNAPSHOT) {
      host.failRun(store.runs.getStageRun(run.id) ?? run, MISSING_STAGE_PROMPT_SNAPSHOT);
      return null;
    }
    if (staticReason) return skip(staticReason);
    if (!connection) return skip("宿主机或端点已变更");

    const generation = observations.connectionGeneration(connectionId);
    const stillCurrent = () => !host.stopped() && host.runIsCurrent(run.id, "starting", run.candidate_index);
    const sameDispatchSettings = () => {
      const latest = store.connections.getConnection(connectionId);
      return latest?.endpoint_generation === endpointGeneration && latest.inject_folio_mcp === connection.inject_folio_mcp
        && observations.currentConnection(connectionId, generation);
    };
    const defer = (reason: string, unreachable = true) => {
      if (token) host.setDeferredToken(run.id, token);
      host.holdForRecovery(store.runs.getStageRun(run.id) ?? run, reason, unreachable);
      return null;
    };
    const incompatible = (agent: NormalizedAgent | null): string | null => {
      if (!agent) return "宿主机已确认代理不存在";
      if (agent.archivedAt !== null) return "代理已归档";
      if (agent.pendingPermissions.length) return "代理有待批权限";
      if (agent.status === "closed" && agent.resumable === false) return "原会话不可续用";
      if (agent.id !== agentId || (agent.labels?.["folio.task_id"] && agent.labels["folio.task_id"] !== task.id)
        || (agent.labels?.["folio.stage_id"] && !history.stageIds.includes(agent.labels["folio.stage_id"]))) return "代理归属不一致";
      if (workspaceId && agent.workspaceId !== workspaceId) return "原代理不在目标工作区";
      if (placement.mode === "local" && stage.cwd && agent.cwd !== stage.cwd) return "原代理目录不一致";
      if (agent.provider.split("/")[0] !== family) return "模型提供方不一致";
      if ((agent.labels?.["folio.mcp"] === "1") !== inject) return "Folio MCP 注入设置不一致";
      return null;
    };

    // Archive work can itself be waiting on a stage launch. Defer via recovery
    // rather than blocking this launch on it or reusing an Agent being archived.
    if (host.hasPendingAgentArchive(candidate.id)) return defer("上次交付的 Agent 归档尚未结束，等候核实。", false);
    let answer = await observations.inspect(connectionId, agentId);
    if (!stillCurrent()) return null;
    if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
    if (!answer.ok) return defer(answer.reason, answer.unreachable);
    let agent = answer.value;
    if (!agent || agent.archivedAt) lateUsage.invalidateAgent(connectionId, agentId, endpointGeneration);
    if (agent?.status === "unknown") return defer("宿主机未确认原代理状态。", false);
    const reason = incompatible(agent);
    if (!agent || reason) return skip(reason ?? "代理不存在");
    const settlement = lateUsage.trySettleBeforeReuse(connectionId, agentId, agent, generation);
    if (settlement) {
      await settlement;
      if (!stillCurrent()) return null;
      if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
    }

    let originalTokenId: string | null = null;
    if (inject) {
      originalTokenId = this.reusableOriginalTokenId(store, candidate, task.id, history.stageIds);
      if (!originalTokenId) return skip("没有可转绑的原阶段令牌");
    }
    if (candidate.task_stage_id !== stage.id) {
      const previousStage = store.workflow.getTaskStage(candidate.task_stage_id);
      const previous = previousStage && host.candidates(previousStage)[candidate.candidate_index];
      // An omitted setter leaves the remote config intact; use normal creation for a removed override.
      if ((!selected.modeId && previous?.modeId && agent.modeId)
        || (!selected.thinkingOptionId && previous?.thinkingOptionId && agent.thinkingOptionId)) {
        return skip("无法确认原代理已恢复模型默认设置");
      }
    } else if ((!selected.modeId && agent.modeId) || (!selected.thinkingOptionId && agent.thinkingOptionId)) {
      // In-place migration keeps the stage id, so the old candidate list is gone. A live explicit mode still cannot be cleared by omitting it.
      return skip("无法确认原代理已恢复模型默认设置");
    }
    const configMatches = (snapshot: NormalizedAgent) => {
      const provider = snapshot.provider.includes("/") || !snapshot.model ? snapshot.provider : `${snapshot.provider}/${snapshot.model}`;
      return provider === selected.provider && (!selected.modeId || snapshot.modeId === selected.modeId)
        && (!selected.thinkingOptionId || snapshot.thinkingOptionId === selected.thinkingOptionId);
    };
    if (!configMatches(agent) || selected.fast !== undefined || ownsFast(selected.provider, agent.labels)) {
      const source = agent;
      const switched = await observations.command(() => bridge.switchAgentModel(connectionId, agentId, {
        provider: selected.provider, modeId: selected.modeId ?? null, thinkingOptionId: selected.thinkingOptionId ?? null,
        ...candidateFastSettings(selected.fast, (body) => host.activity(task.id, "stage_fast_unavailable", body)),
      }, endpointGeneration, () => stillCurrent() && sameDispatchSettings(), source));
      if (!stillCurrent()) return null;
      if (!sameDispatchSettings()) return defer("切换模型期间宿主机连接或设置已变化。");
      if (switched.kind === "rejected") return skip(switched.reason);
      if (switched.kind !== "accepted") return defer(switched.reason);
      // Applying config can take time. Recheck archive and permission status immediately before send.
      answer = await observations.inspect(connectionId, agentId);
      if (!stillCurrent()) return null;
      if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
      if (!answer.ok) return defer(answer.reason, answer.unreachable);
      agent = answer.value;
      if (!agent || agent.archivedAt) lateUsage.invalidateAgent(connectionId, agentId, endpointGeneration);
      if (agent?.status === "unknown") return defer("宿主机未确认原代理状态。", false);
      const reason = incompatible(agent);
      if (!agent || reason) return skip(reason ?? "代理不存在");
      const settlement = lateUsage.trySettleBeforeReuse(connectionId, agentId, agent, generation);
      if (settlement) {
        await settlement;
        if (!stillCurrent()) return null;
        if (!sameDispatchSettings()) return defer("查证期间宿主机连接或设置已变化。");
      }
      if (!configMatches(agent)) return skip("宿主机未应用本轮模型设置");
    }

    const taskRuns = store.runs.listStageRuns(task.id);
    const usage = reuseUsageBaseline(taskRuns, { agentId, connectionId, endpointGeneration }, agent);
    const baseDispatch: ReuseDispatch = { agentId, title: agent.title, workspaceId: agent.workspaceId ?? workspaceId,
      cwd: agent.cwd || candidate.cwd || run.cwd || "",
      baseline: { turnId: agent.activeTurn?.turnId ?? null }, usageBaseline: usage.baseline,
      usageBaselineUpdatedAt: usage.updatedAt, usageScopeKey: agent.usageScopeKey ?? null };
    const nonce = randomBytes(16).toString("base64url");
    const now = this.deps.stamp();
    let prompt = "";
    let dispatch: ReuseDispatch = baseDispatch;
    let payload = "";
    let replacementPlanJson: string | null = null;
    const prepared = store.transaction((): { kind: "ok" | "abort" | "invalid" } | { kind: "skip"; reason: string } => {
      if (!stillCurrent() || !sameDispatchSettings()) return { kind: "abort" };
      const latestStage = store.workflow.getTaskStage(run.task_stage_id) ?? stage;
      const currentPrompt = resolveTaskStageEffectivePrompt(latestStage);
      if (currentPrompt === null) return { kind: "invalid" };
      const latestTask = store.tasks.getTask(task.id);
      if (latestTask?.reuse_stage_agent !== 1) return { kind: "skip", reason: "同阶段代理复用已关闭" };
      const currentRun = store.runs.getStageRun(run.id) ?? run;
      const bound = store.runs.latestStageAgent(currentRun);
      if (!bound || bound.candidate.id !== candidate.id || bound.candidate.paseo_agent_id !== agentId) {
        return { kind: "skip", reason: "原阶段代理已变化" };
      }
      const txCandidate = bound.candidate;
      const candidatePlan = parsePendingSwitch(txCandidate.pending_switch_json ?? null);
      if (candidatePlan && candidatePlan.transport !== "continue") {
        return { kind: "skip", reason: "原阶段代理仍有未结的模型切换" };
      }
      const roleMismatch = roleReuseMismatch(store, latestStage, txCandidate, selected.provider);
      if (roleMismatch) return { kind: "skip", reason: roleMismatch };
      const txTokenId = inject ? this.reusableOriginalTokenId(store, txCandidate, task.id, bound.stageIds) : null;
      if (inject && (!txTokenId || txTokenId !== originalTokenId)) {
        return { kind: "skip", reason: "没有可转绑的原阶段令牌" };
      }
      const lastConfirmed = store.runs.latestConfirmedStageState({
        taskId: task.id,
        stageIds: bound.stageIds,
        connectionId,
        endpointGeneration,
        agentId,
      });
      const record = stagePromptRecord(currentPrompt);
      const delivery = lastConfirmed?.stagePromptDelivery ?? null;
      if (!lastConfirmed || delivery == null || !stagePromptCompatible(lastConfirmed, record, selected.provider)) {
        return { kind: "skip", reason: stagePromptSkipReason(lastConfirmed, record, selected.provider) };
      }
      const roleSnapshot = buildReusedRoleSnapshot(store, latestStage, txCandidate);
      dispatch = { ...baseDispatch, roleSnapshot };
      payload = JSON.stringify(dispatch);
      prompt = reuseContinuation(stage.name, run.attempt, run.id, inject);
      const waitResume = waitResumeText(store, run.id);
      if (waitResume) prompt = `${prompt}\n\n${waitResume}`;
      // The old turn has the same bearer as its successor. Reserve its token ID,
      // but grant no access until the host acknowledgement or reconciliation.
      store.auth.revokeRunTokens(run.id, now);
      replacementPlanJson = fallback ? currentRun.pending_switch_json : null;
      const plan = parsePendingSwitch(replacementPlanJson);
      store.runs.updateStageRun(run.id, { connection_id: connectionId, paseo_endpoint_generation: endpointGeneration,
        spawn_nonce: nonce, reuse_dispatch_json: payload, agent_token_id: txTokenId,
        ...stageRunPromptSnapshot(latestStage),
        ...(plan ? { pending_switch_json: JSON.stringify({ ...plan, nonce }) } : {}),
        updated_at: now });
      store.runs.setPendingStagePrompt(run.id, record, {
        delivery,
        bodyHash: taskBodyHash(latestTask),
        reusedBodyHash: lastConfirmed.taskBodyHash ?? null,
      });
      lateUsage.invalidateAgent(connectionId, agentId);
      return { kind: "ok" };
    });
    if (prepared.kind === "skip") return skip(prepared.reason);
    if (prepared.kind === "invalid") {
      host.failRun(store.runs.getStageRun(run.id) ?? run, MISSING_STAGE_PROMPT_SNAPSHOT);
      return null;
    }
    if (prepared.kind !== "ok") return stillCurrent() ? defer("发送前宿主机连接或设置已变化。") : null;
    host.clearDeferredToken(run.id);
    const outcome = await observations.command(() => bridge.send(connectionId, agentId, prompt, {
      messageId: reuseMessageId(run.id, nonce), activeTurnBehavior: "interrupt",
    }, endpointGeneration));
    if (!stillCurrent()) return null;
    const current = store.runs.getStageRun(run.id);
    if (!current || !stillCurrent() || current.reuse_dispatch_json !== payload || current.spawn_nonce !== nonce) return null;
    const sameEndpointNow = host.runOnCurrentEndpoint(current);
    const online = sameEndpointNow && observations.currentConnection(connectionId, generation);
    if (outcome.kind === "accepted") {
      // A cross-generation receipt does not prove this switch reached the resumed session.
      if (fallback && !online) {
        host.holdForRecovery(current, "续跑回执跨连接代，等待查证。");
        return null;
      }
      this.confirmReuse(current, dispatch, online);
      return null;
    }
    if (outcome.kind === "unknown" || (outcome.kind === "rejected" && !online) || !sameEndpointNow) {
      host.holdForRecovery(current, outcome.reason);
      return null;
    }
    const unsent = outcome.kind === "not_sent";
    store.transaction(() => {
      const stamp = this.deps.stamp();
      store.auth.revokeRunTokens(run.id, stamp);
      if (!unsent && !fallback) token = host.issueToken(run, stage, stamp);
      store.runs.updateStageRun(run.id, { spawn_nonce: null, reuse_dispatch_json: null, agent_token_id: null,
        ...(replacementPlanJson === null ? {} : { pending_switch_json: replacementPlanJson }), updated_at: stamp });
      store.runs.clearPendingStagePrompt(run.id);
    });
    if (unsent) {
      // No request left Folio. On recovery obtain a new pre-issued token and recheck the original Agent.
      host.holdForRecovery(current, outcome.reason);
      return null;
    }
    return skip(outcome.reason);
  }

  private reuseStaticMismatch(
    task: TaskRow, stage: TaskStageRow, candidate: StageRunRow, selected: ModelCandidate,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number,
    stageIds: readonly string[], agentId: string, inject: boolean,
  ): string | typeof MISSING_SNAPSHOT | null {
    const { store } = this.deps;
    const latestStage = store.workflow.getTaskStage(stage.id) ?? stage;
    const currentPrompt = resolveTaskStageEffectivePrompt(latestStage);
    if (currentPrompt === null) return MISSING_SNAPSHOT;
    if (store.tasks.getTask(task.id)?.reuse_stage_agent !== 1) return "同阶段代理复用已关闭";
    if (candidate.external_session === 1) return "外部关联会话不支持自动续用";
    const connection = store.connections.getConnection(connectionId);
    const family = selected.provider.split("/")[0];
    const workspaceId = placement.mode === "reuse" ? placement.workspaceId : candidate.paseo_workspace_id;
    if (!connection || !sameEndpoint(candidate, connection) || connection.endpoint_generation !== endpointGeneration) return "宿主机或端点已变更";
    if (placement.mode === "branch-off" || (candidate.paseo_workspace_id && candidate.paseo_workspace_id !== workspaceId)
      || (placement.mode === "local" && latestStage.cwd && latestStage.cwd !== candidate.cwd)) return "工作区或目录已变更";
    if (candidate.provider?.split("/")[0] !== family) return "模型提供方已变更";
    const roleReason = roleReuseMismatch(store, latestStage, candidate, selected.provider);
    if (roleReason) return roleReason;
    const candidatePlan = parsePendingSwitch(candidate.pending_switch_json ?? null);
    if (candidatePlan && candidatePlan.transport !== "continue") return "原阶段代理仍有未结的模型切换";
    if (inject && !this.reusableOriginalTokenId(store, candidate, task.id, stageIds)) return "没有可转绑的原阶段令牌";
    const lastConfirmed = store.runs.latestConfirmedStageState({ taskId: task.id, stageIds, connectionId, endpointGeneration, agentId });
    const record = stagePromptRecord(currentPrompt);
    if (!stagePromptCompatible(lastConfirmed, record, selected.provider)) {
      return stagePromptSkipReason(lastConfirmed, record, selected.provider);
    }
    if (store.runs.listStageRuns(task.id).some((item) => item.paseo_agent_id === candidate.paseo_agent_id && item.connection_id === connectionId
      && OPEN_RUN_STATUS[item.status] && item.auto_reject_parked !== 1)) return "原代理仍绑定到未结束的运行";
    return null;
  }

  private reusableOriginalTokenId(
    store: FolioStore, candidate: StageRunRow, taskId: string, stageIds: readonly string[],
  ): string | null {
    // Older Folio runs did not record the credential identity. Only adopt an unambiguous original.
    const legacy = candidate.agent_token_id ? [] : store.auth.listRunTokens(candidate.id);
    const tokenId = candidate.agent_token_id ?? (legacy.length === 1 ? legacy[0]!.id : null);
    const original = tokenId ? store.auth.getRunToken(tokenId) : null;
    const tokenRun = original && store.runs.getStageRun(original.stage_run_id);
    if (!original || original.revoked_at === null || original.task_id !== taskId || !tokenRun
      || !stageIds.includes(tokenRun.task_stage_id)) return null;
    return original.id;
  }

  // Persist the switch before any host call so a restart resumes the reuse check instead of creating.
  private armFallbackReuse(
    run: StageRunRow, stage: TaskStageRow, handoff: ModelRespawnHandoff, selected: ModelCandidate, targetIndex: number, sourceAgentId: string,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number, meta: SwitchMeta,
    resumeMessageId?: string | null, continueIntentId?: string,
  ): "armed" | "queued" | "stale" {
    const { store, host } = this.deps;
    const now = this.deps.stamp();
    return store.transaction((): "armed" | "queued" | "stale" => {
      const current = store.runs.getStageRun(run.id);
      const freshTask = current ? store.tasks.getTask(current.task_id) : null;
      const statusOk = Boolean(current) && (
        current!.status === "running"
        || (current!.status === "awaiting_delivery" && Boolean(resumeMessageId))
      );
      if (!current || !freshTask || isTaskClosed(freshTask) || !statusOk
        || !host.runIsCurrent(current.id, current.status, current.candidate_index)) return "stale";
      if (!matchesReplacementSource(current, run, resumeMessageId, continueIntentId)) return "stale";
      const sameConnection = connectionId === current.connection_id;
      let queued = false;
      if (!sameConnection) {
        const rebind = evaluateHostRebindInTx(store, {
          task: freshTask,
          stage,
          nextConnectionId: connectionId,
          nextEndpointGeneration: endpointGeneration,
          mode: "start",
          eligibility: host.eligibility(),
        });
        if (!rebind.ok) return "stale";
        queued = !rebind.admissible;
      }
      host.captureCachedUsage(current);
      store.auth.revokeRunTokens(current.id, now);
      store.runs.updateStageRun(current.id, {
        status: "starting",
        paseo_agent_id: null,
        spawn_nonce: null,
        reuse_dispatch_json: null,
        resource_resume_json: null,
        ...(sameConnection ? {} : {
          connection_id: connectionId,
          paseo_workspace_id: placement.mode === "reuse" ? placement.workspaceId : current.paseo_workspace_id,
          paseo_endpoint_generation: endpointGeneration,
          workspace_created_by_folio: 0,
        }),
        pending_switch_json: JSON.stringify({
          nonce: "",
          targetCandidateIndex: targetIndex,
          targetProvider: selected.provider,
          targetModeId: selected.modeId ?? null,
          targetThinkingOptionId: selected.thinkingOptionId ?? null,
          newTokenId: "",
          newTokenHash: "",
          reason: handoff.reason,
          lastMessage: handoff.lastMessage,
          oldAgentId: sameConnection ? sourceAgentId : null,
          ...meta,
        } satisfies PendingSwitch),
        handoff_json: JSON.stringify(handoff),
        updated_at: now,
      });
      store.runs.clearPendingStagePrompt(current.id);
      if (queued) {
        const waitSeq = freshTask.slot_wait_seq ?? store.resources.nextSlotWaitSeq();
        store.tasks.updateTask(freshTask.id, {
          workflow_state: "waiting_slot",
          slot_wait_seq: waitSeq,
          status: host.humanBlockHeld(freshTask) ? "blocked" : "in_progress",
          updated_at: now,
        });
        host.activity(freshTask.id, "waiting_slot", "切换模型复用工作区切到目标宿主机，但目标宿主机资源池余量不足，任务在排队。");
      } else {
        store.tasks.updateTask(freshTask.id, {
          workflow_state: "running",
          slot_wait_seq: null,
          slot_continuation: 0,
          status: host.humanBlockHeld(freshTask) ? "blocked" : "in_progress",
          updated_at: now,
        });
      }
      reconcileInboxNotificationTasks(store, [current.task_id], { now });
      return queued ? "queued" : "armed";
    });
  }

  async attemptFallbackReuse(
    run: StageRunRow, task: TaskRow, stage: TaskStageRow, selected: ModelCandidate, targetIndex: number,
    placement: WorkspacePlacement, connectionId: string, endpointGeneration: number,
    sourceAgentId: string, handoff: ModelRespawnHandoff, meta: SwitchMeta,
    resumeMessageId?: string | null, continueIntentId?: string,
  ): Promise<"handled" | "create"> {
    const { store, host } = this.deps;
    const history = store.runs.latestStageAgent(run);
    const agentId = history?.candidate.paseo_agent_id;
    if (!history || !agentId || agentId === sourceAgentId) return "create";
    const current = store.runs.getStageRun(run.id) ?? run;
    const pending = parsePendingSwitch(current.pending_switch_json);
    const armed = current.status === "starting" && pending?.newTokenId === "" && pending.transport !== "continue";
    if (!armed) {
      const connection = store.connections.getConnection(connectionId);
      const inject = connection?.inject_folio_mcp === 1;
      const reason = this.reuseStaticMismatch(
        task, stage, history.candidate, selected, placement, connectionId, endpointGeneration, history.stageIds, agentId, inject,
      );
      if (reason === MISSING_SNAPSHOT) {
        host.failRun(store.runs.getStageRun(run.id) ?? current, MISSING_STAGE_PROMPT_SNAPSHOT);
        return "handled";
      }
      if (reason) {
        host.activity(task.id, "stage_agent_reuse_skipped", `原阶段代理 ${agentId} 无法续用（${reason}），改为新建。`);
        return "create";
      }
      const prevConnectionId = current.connection_id;
      const outcome = this.armFallbackReuse(run, stage, handoff, selected, targetIndex, sourceAgentId, placement, connectionId, endpointGeneration, meta, resumeMessageId, continueIntentId);
      if (outcome !== "stale" && connectionId !== prevConnectionId) host.scheduleSlotDrain();
      if (outcome !== "armed") return "handled";
    }
    const fresh = store.runs.getStageRun(run.id) ?? run;
    const reused = await this.tryStageAgentReuse(task, stage, fresh, selected, placement, connectionId, endpointGeneration, "", { sourceAgentId });
    return reused ? "create" : "handled";
  }

  async reconcileReuse(run: StageRunRow, connectionId: string): Promise<void> {
    const { observations, host } = this.deps;
    const dispatch = JSON.parse(run.reuse_dispatch_json!) as ReuseDispatch;
    const nonce = run.spawn_nonce;
    const endpointGeneration = run.paseo_endpoint_generation;
    if (!nonce || endpointGeneration == null) return;
    const generation = observations.connectionGeneration(connectionId);
    const currentRun = () => {
      if (host.stopped()) return null;
      const current = host.observedRun(run.id);
      return current?.status === "starting" && current.spawn_nonce === nonce
        && host.runOnCurrentEndpoint(current) ? current : null;
    };
    host.lockRun(run.id);
    try {
      const answer = await observations.inspect(connectionId, dispatch.agentId);
      let current = currentRun();
      if (!current) return;
      if (!answer.ok) {
        host.holdForRecovery(current, answer.reason, answer.unreachable);
        return;
      }
      const agent = answer.value;
      const turnId = agent?.activeTurn?.turnId;
      if (agent?.id === dispatch.agentId && agent.status === "running" && agent.archivedAt === null && turnId && turnId !== dispatch.baseline.turnId) {
        // A new turn alone could be a human's unrelated prompt. Correlate the daemon's
        // admitted user message with this exact attempt before activating its bearer.
        const proof = await observations.matchPromptTurn(connectionId, dispatch.agentId, reuseMessageId(run.id, nonce),
          { kind: "active", turnId }, endpointGeneration);
        current = currentRun();
        if (!current) return;
        if (!proof.ok || !observations.currentConnection(connectionId, generation)) {
          host.holdForRecovery(current, proof.ok ? "查证期间连接已变化。" : proof.reason, proof.ok || proof.unreachable);
          return;
        }
        if (proof.value) {
          this.confirmReuse(current, dispatch, true, true);
          return;
        }
      }
      host.clearUnreachable(current, "原代理尚未确认收到本轮任务，未另建代理。", true);
      host.noteUnreconciledSpawn(current, "无法确认原代理是否收到本轮任务。请先在 Paseo 核实；若确认未启动，可打回重做。");
      observations.retry(current.id, this.deps.directoryRetryMs);
    } finally {
      host.unlockRun(run.id);
    }
  }

  private confirmReuse(run: StageRunRow, dispatch: ReuseDispatch, online: boolean, admitted = false): void {
    const { store, bridge, observations, host } = this.deps;
    const stage = store.workflow.getTaskStage(run.task_stage_id);
    const now = this.deps.stamp();
    const confirmed = store.transaction(() => {
      const connection = run.connection_id ? store.connections.getConnection(run.connection_id) : null;
      // Delivery identifies the Agent to bind, but a policy change in flight can
      // forbid reactivating its bearer. Keep the token ID as history, not access.
      if (run.agent_token_id && sameEndpoint(run, connection) && connection.inject_folio_mcp === 1
        && !store.auth.rebindRevokedRunToken(run.agent_token_id, run, `${stage?.name ?? run.task_stage_id} #${run.attempt}`)) return false;
      if (online) host.clearUnreachable(run, "原代理已收到本轮任务。", true);
      else host.markUnreachable(run, "续跑回执跨连接代，等待查证。");
      const pending = parsePendingSwitch(run.pending_switch_json);
      const switching = Boolean(pending?.targetProvider);
      const history = parseHistory(run.fallback_history_json);
      if (switching && pending) {
        history.push(respawnHistory(run.provider ?? "", pending, pending.reason, now));
        rememberModelSwitchEvent(store, {
          outcome: "switched",
          taskId: run.task_id,
          stageName: stage?.name ?? "",
          fromProvider: run.provider ?? "",
          toProvider: pending.targetProvider,
          source: pending.source,
          mode: "respawn",
          ruleId: pending.ruleId,
          ruleName: pending.ruleName,
          reasonCode: "switched",
          errorExcerpt: pending.reason,
        }, now, bridge.knownSecrets());
      }
      const usageHistory = updateUsageHistory({ ...run, paseo_agent_id: dispatch.agentId }, null,
        { baseline: dispatch.usageBaseline ?? null, updatedAt: dispatch.usageBaselineUpdatedAt, usageScopeKey: dispatch.usageScopeKey });
      store.runs.updateStageRun(run.id, { paseo_agent_id: dispatch.agentId, paseo_agent_title: dispatch.title,
        paseo_workspace_id: dispatch.workspaceId, cwd: dispatch.cwd, workspace_created_by_folio: 0,
        reuse_dispatch_json: null, reuse_baseline_json: admitted ? null : JSON.stringify(dispatch.baseline), unreconciled_nonce: null,
        ...(dispatch.roleSnapshot !== undefined ? stageRunRolePatch(dispatch.roleSnapshot) : {}),
        ...(usageHistory ? { usage_json: usageHistory } : {}),
        ...(switching && pending ? {
          provider: pending.targetProvider,
          candidate_index: pending.targetCandidateIndex,
          fallback_history_json: JSON.stringify(history),
          pending_switch_json: null,
        } : {}),
        // Fallback reuse continues the same run, so the failed candidate's clock stays.
        ...(online ? { status: "running" as const, ...(switching ? {} : { started_at: now, active_running_since: now }) } : {}), updated_at: now });
      if (run.connection_id) {
        store.runs.confirmPendingStagePrompt(run.id, now, {
          connectionId: run.connection_id,
          endpointGeneration: run.paseo_endpoint_generation ?? 0,
          agentId: dispatch.agentId,
        });
      }
      host.activity(run.task_id, "stage_agent_reused", `沿用原阶段代理 ${dispatch.agentId} 继续「${stage?.name ?? run.task_stage_id}」（第 ${run.attempt} 次）。`);
      if (switching && pending) {
        host.activity(run.task_id, "model_switched",
          `因配额或限流，从 ${run.provider ?? ""} 自动切到 ${pending.targetProvider}（沿用原阶段代理）。`);
      }
      reconcileInboxNotificationTasks(store, [run.task_id], { now });
      return true;
    });
    if (!confirmed) {
      host.noteUnreconciledSpawn(run, "宿主已确认续跑，但无法转绑原阶段令牌。请在 Paseo 核实本轮运行。");
      return;
    }
    host.forgetAgentNote(run.connection_id, dispatch.agentId);
    host.clearBaseline(run.id);
    host.advanceTurnGeneration(run.id);
    observations.clearRetry(run.id);
    host.settleLaunchingEvents();
    if (host.runOnCurrentEndpoint(run)) host.followCreated(run.id);
  }

  stageAgentWasReused(run: StageRunRow): boolean {
    const agentId = run.paseo_agent_id;
    if (!agentId) return false;
    return this.deps.store.collaboration.listActivity(run.task_id).some((row) => row.kind === "stage_agent_reused" && row.body.includes(agentId));
  }
}

function reuseContinuation(stageName: string, attempt: number, runId: string, inject: boolean): string {
  const header = `The task has re-entered "${stageName}" (attempt ${attempt}). Continue in this session and redo the stage using the latest task details and send-back feedback. Current run ID: ${runId}.`
    + (inject ? " When calling Folio tools, omit stageRunId to use the run bound to the current token. Do not pass the old FOLIO_STAGE_RUN_ID." : "");
  return `${header}\n\n${STAGE_FIRST_READ}`;
}

function stagePromptSkipReason(
  confirmed: { prompt: string; stagePromptDelivery: "native" | "prompt_fallback" | null } | null,
  record: string,
  targetProvider: string,
): string {
  if (!confirmed || confirmed.stagePromptDelivery == null) return "原会话阶段指令未经确认";
  if (record === "") return "阶段有效提示词已清空";
  if (confirmed.stagePromptDelivery !== "native" || !supportsNativeSystemPrompt(targetProvider)) return "阶段指令投递通道不兼容";
  return "阶段有效提示词已变更";
}