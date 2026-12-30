import { isAgentWaitingOnWork } from "@shared/liveness.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { newId } from "../../crypto.js";
import { openUsageRange } from "../task-cost.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { AgentUsageDto, ModelCandidate, ModelSwitchMode, NormalizedAgent } from "@shared/dto/connection.js";
import type { ModelSwitchSource } from "@shared/model-switch.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { ObservationAnswer, PromptTurn, ProviderSwitchCall, WorkflowPaseoPort } from "../ports/paseo.js";
import { candidateFastSettings } from "../ports/paseo-fast.js";
import { agentOnTarget, canContinueStatus, continuationText, faultHistory, metaOf, parseHistory, parsePendingSwitch, switchResumeOwnedByRun, type PendingSwitch, type SwitchMeta } from "./model-switch-state.js";
import { canContinueAcrossProviderForRole } from "./role-prompt.js";
import { RETARGETED_RUN, stagePromptRecord } from "./rules.js";
import { resolveTaskStageEffectivePrompt, stagePromptCompatible } from "./stage-prompt.js";

// Cross-provider original-conversation continuation: `intent -> armed -> landed`
// is persisted before any host call, and an unverified receipt parks the run
// instead of building a second agent. The engine keeps the observation tickets;
// this collaborator only receives the narrow actions it needs from its host.

export type ProviderContinueHost = {
  stopped(): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  markUnreachable(run: StageRunRow, reason: string): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  clearUnreachable(run: StageRunRow, outcome: string): void;
  parkPermission(run: StageRunRow, message: string): void;
  deferLiveSource(run: StageRunRow): void;
  resumeRun?(run: StageRunRow): void;
  advanceTurnGeneration(runId: string): void;
  clearMissingStartProbes(runId: string): void;
  clearDeferredToken(runId: string): void;
  followCreated(runId: string): void;
  activity(taskId: string, kind: string, body: string): void;
  injectsFolioMcp(connectionId: string): boolean;
  captureUsage(run: StageRunRow, usage: AgentUsageDto, updatedAt?: string, usageScopeKey?: string | null): void;
  recordSwitched(run: StageRunRow, stageName: string, fromProvider: string, toProvider: string, meta: SwitchMeta, mode: ModelSwitchMode, reason: string): void;
  settleAcceptedResumeInTx(run: StageRunRow, messageId: string): void;
  clearDeferredConflict(runId: string): void;
  scheduleSlotDrain?(): void;
  failSwitch(run: StageRunRow, input: {
    sentence: string;
    error: string;
    reasonCode: string;
    toProvider: string | null;
    source: ModelSwitchSource | null;
    mode: ModelSwitchMode | null;
    ruleId: string | null;
    ruleName: string | null;
    preserveOutageBlock?: boolean;
  }): void;
};

export type ProviderContinueDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  stamp: () => string;
  host: ProviderContinueHost;
};

export type ProviderContinueOutcome = "fallback_respawn" | "accepted" | "unknown" | "not_sent" | "rejected" | "withheld";

type SourceSessionState =
  | { kind: "ok"; agent: NormalizedAgent }
  | { kind: "hold"; reason: string; unreachable: boolean }
  | { kind: "permission"; message: string }
  | { kind: "busy" };

export class ProviderContinueFlow {
  constructor(private readonly deps: ProviderContinueDeps) {}

  async switchAcrossProviders(
    run: StageRunRow, connectionId: string, agentId: string, next: ModelCandidate, nextIndex: number,
    fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null, stillOnEndpoint: () => boolean,
    preferredMessageId?: string, observedAgent?: NormalizedAgent | null,
  ): Promise<ProviderContinueOutcome> {
    const handoffSecrets = this.deps.bridge.knownSecrets();
    reason = redactSensitiveText(reason, handoffSecrets, "model_handoff");
    lastMessage = lastMessage == null ? null : redactSensitiveText(lastMessage, handoffSecrets, "model_handoff");
    if (!stillOnEndpoint()) return "not_sent";
    const latestRun = this.deps.store.runs.getStageRun(run.id) ?? run;
    const messageId = preferredMessageId ?? newId("msg");
    const intent = () => this.continueIntent(latestRun, next, nextIndex, agentId, meta, reason, lastMessage, messageId);
    const capability = this.deps.bridge.providerSwitching(connectionId);
    if (capability === null) {
      if (!intent()) return "not_sent";
      const current = this.deps.store.runs.getStageRun(run.id) ?? latestRun;
      this.deps.host.holdForRecovery(current, "尚未确认当前 Paseo 是否支持原对话切换。");
      return "not_sent";
    }
    const guard = await this.sourceSessionState(connectionId, agentId, observedAgent);
    if (this.deps.host.stopped()) return "not_sent";
    if (guard.kind === "hold") {
      if (!intent()) return "not_sent";
      const current = this.deps.store.runs.getStageRun(run.id) ?? latestRun;
      this.deps.host.holdForRecovery(current, guard.reason, guard.unreachable);
      return "not_sent";
    }
    if (!stillOnEndpoint()) return "not_sent";
    if (guard.kind === "permission" || guard.kind === "busy") {
      if (!intent()) return "not_sent";
      if (guard.kind === "permission") this.deps.host.parkPermission(latestRun, guard.message);
      this.deps.host.deferLiveSource(latestRun);
      return "not_sent";
    }
    const compatible = capability !== false && this.canContinueAcrossProvider(latestRun, next.provider);
    const pending = intent();
    if (!pending) return "not_sent";
    if (!compatible) {
      // Compatibility was decided first, then the recoverable continue intent is
      // persisted (never armed) so a failed async replacement retains the target.
      return "fallback_respawn";
    }
    return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint, guard.agent);
  }

  private async sourceSessionState(connectionId: string, agentId: string, observedAgent?: NormalizedAgent | null): Promise<SourceSessionState> {
    const answer = observedAgent ? { ok: true as const, value: observedAgent } : await this.deps.observations.inspect(connectionId, agentId);
    if (!answer.ok) return { kind: "hold", reason: answer.reason, unreachable: answer.unreachable };
    const agent = answer.value;
    if (!agent || agent.id !== agentId || agent.archivedAt || agent.status === "unknown" || agent.status === "initializing"
      || (agent.status === "closed" && agent.resumable === false)) {
      return { kind: "hold", reason: "当前源会话状态待核实，未切换代理。", unreachable: false };
    }
    if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
      return { kind: "permission", message: agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。" };
    }
    if (agent.status === "running" || agent.activeTurn || isAgentWaitingOnWork(agent)) {
      return { kind: "busy" };
    }
    return { kind: "ok", agent };
  }

  private canContinueAcrossProvider(run: StageRunRow, targetProvider: string): boolean {
    const current = this.deps.store.runs.getStageRun(run.id) ?? run;
    if (!canContinueAcrossProviderForRole(current, targetProvider)) return false;
    const stage = this.deps.store.workflow.getTaskStage(current.task_stage_id);
    const effective = stage ? resolveTaskStageEffectivePrompt(stage) : null;
    if (effective === null) return false;
    const confirmed = current.connection_id && current.paseo_agent_id
      ? this.deps.store.runs.latestConfirmedRunSessionState({
          stageRunId: current.id,
          connectionId: current.connection_id,
          endpointGeneration: current.paseo_endpoint_generation ?? 0,
          agentId: current.paseo_agent_id,
        })
      : null;
    return stagePromptCompatible(confirmed, stagePromptRecord(effective), targetProvider);
  }

  private continueIntent(
    run: StageRunRow, next: ModelCandidate, nextIndex: number, agentId: string, meta: SwitchMeta,
    reason: string, lastMessage: string | null, messageId: string,
  ): PendingSwitch | null {
    const pending: PendingSwitch = {
      nonce: messageId, targetCandidateIndex: nextIndex, targetProvider: next.provider,
      targetModeId: next.modeId ?? null, targetThinkingOptionId: next.thinkingOptionId ?? null,
      newTokenId: "", newTokenHash: "", reason, lastMessage, oldAgentId: agentId,
      transport: "continue", phase: "intent", messageId, resumed: false, ...meta,
    };
    const wrote = this.deps.store.transaction(() => {
      const current = this.deps.store.runs.getStageRun(run.id);
      const task = current ? this.deps.store.tasks.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || current.auto_reject_parked === 1 || !canContinueStatus(current, messageId)) return false;
      if (current.paseo_agent_id !== agentId || current.candidate_index !== run.candidate_index
        || current.connection_id !== run.connection_id || current.paseo_endpoint_generation !== run.paseo_endpoint_generation
        || !this.deps.host.runOnCurrentEndpoint(current) || current.pending_switch_json != null) return false;
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(pending), updated_at: this.deps.stamp() });
      return true;
    });
    return wrote ? pending : null;
  }

  async resumeProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean,
  ): Promise<ProviderContinueOutcome> {
    if (pending.phase === "intent") {
      if (!stillOnEndpoint()) return "not_sent";
      const capability = this.deps.bridge.providerSwitching(connectionId);
      if (capability === null) {
        const current = this.deps.store.runs.getStageRun(run.id) ?? run;
        this.deps.host.holdForRecovery(current, "尚未确认当前 Paseo 是否支持原对话切换。");
        return "not_sent";
      }
      const guard = await this.sourceSessionState(connectionId, agentId);
      if (this.deps.host.stopped()) return "not_sent";
      if (!stillOnEndpoint()) return "not_sent";
      if (guard.kind === "hold") {
        const current = this.deps.store.runs.getStageRun(run.id) ?? run;
        this.deps.host.holdForRecovery(current, guard.reason, guard.unreachable);
        return "not_sent";
      }
      if (guard.kind === "permission" || guard.kind === "busy") {
        if (guard.kind === "permission") this.deps.host.parkPermission(run, guard.message);
        this.deps.host.deferLiveSource(run);
        return "not_sent";
      }
      const latest = this.deps.store.runs.getStageRun(run.id) ?? run;
      if (capability === false || !this.canContinueAcrossProvider(latest, next.provider)) return "fallback_respawn";
      return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint, guard.agent);
    }
    const answer = await this.deps.observations.inspect(connectionId, agentId);
    const current = this.deps.host.stopped() ? null : this.deps.store.runs.getStageRun(run.id);
    if (!current || !this.ownsContinue(current, run, pending)) return "not_sent";
    if (!answer.ok || !answer.value) {
      this.parkContinue(current, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", answer.ok ? "" : answer.reason);
      return "unknown";
    }
    return this.settleObservedProviderContinue(current, answer.value, pending);
  }

  private async dispatchProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean, sourceAgent?: NormalizedAgent | null,
  ): Promise<ProviderContinueOutcome> {
    if (!stillOnEndpoint()) return "not_sent";
    const fresh = this.deps.store.runs.getStageRun(run.id) ?? run;
    const messageId = pending.messageId ?? pending.nonce;
    const opener = sourceAgent
      ? await this.deps.observations.openingPrompt(connectionId, sourceAgent, fresh.paseo_endpoint_generation ?? 0)
      : null;
    if (this.deps.host.stopped()) return "not_sent";
    if (opener && !opener.ok) {
      this.deps.host.holdForRecovery(fresh, opener.reason, opener.unreachable);
      return "not_sent";
    }
    if (!stillOnEndpoint()) return "not_sent";
    const preSwitchOpenerId = opener?.ok && opener.value ? opener.value.messageId : null;
    const armed: PendingSwitch = { ...pending, phase: "armed", resumed: false, preSwitchOpenerId };
    const armResult = this.deps.store.transaction((): "armed" | "incompatible" | "handshake_unknown" | "not_sent" => {
      const current = this.deps.store.runs.getStageRun(run.id);
      if (!current || !canContinueStatus(current, messageId) || !this.ownsContinue(current, fresh, pending)) return "not_sent";
      const capability = this.deps.bridge.providerSwitching(connectionId);
      if (capability === null) return "handshake_unknown";
      if (!capability || !this.canContinueAcrossProvider(current, pending.targetProvider)) return "incompatible";
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(armed), updated_at: this.deps.stamp() });
      return "armed";
    });
    if (armResult === "handshake_unknown") {
      this.deps.host.holdForRecovery(fresh, "尚未确认当前 Paseo 是否支持原对话切换。");
      return "not_sent";
    }
    if (armResult !== "armed") return armResult === "incompatible" ? "fallback_respawn" : armResult;
    const cached = this.deps.bridge.cachedAgent(connectionId, agentId);
    const sealed = openUsageRange(fresh, cached?.usageScopeKey ?? null);
    if (sealed) this.deps.store.runs.updateStageRun(fresh.id, { usage_json: sealed, updated_at: fresh.updated_at });
    const text = continuationText(reason, lastMessage, this.deps.host.injectsFolioMcp(connectionId) && cached?.labels?.["folio.mcp"] === "1");
    const endpoint = fresh.paseo_endpoint_generation ?? 0;
    const generation = this.deps.observations.connectionGeneration(connectionId);
    const outcome = await this.deps.observations.command(() => this.deps.bridge.switchAgentProvider(connectionId, agentId, {
      provider: next.provider, modeId: next.modeId ?? null, thinkingOptionId: next.thinkingOptionId ?? null,
      ...candidateFastSettings(next.fast, (body) => this.deps.host.activity(run.task_id, "stage_fast_unavailable", body)),
      text, messageId,
    }, endpoint, () => stillOnEndpoint() && this.currentContinueRun(run.id, agentId, messageId, { phase: "armed" }) !== null));
    if (this.deps.host.stopped()) return "unknown";
    const current = this.deps.store.runs.getStageRun(run.id) ?? run;
    const pendingNow = parsePendingSwitch(current.pending_switch_json);
    const sameIntent = pendingNow?.transport === "continue"
      && (pendingNow.messageId ?? pendingNow.nonce) === messageId
      && pendingNow.phase === "armed";
    if (!canContinueStatus(current, messageId) || current.paseo_agent_id !== agentId || !sameIntent) return outcome.kind === "unknown" ? "unknown" : "not_sent";
    if (outcome.kind === "not_sent") {
      const unsupported = outcome.reason.includes("不支持在原对话");
      const intent: PendingSwitch = {
        ...armed, phase: "intent", ...(unsupported ? {} : { attempts: (armed.attempts ?? 0) + 1 }),
      };
      const reverted = this.deps.store.transaction(() => {
        const latest = this.deps.store.runs.getStageRun(run.id);
        if (!latest || !canContinueStatus(latest, messageId) || latest.paseo_agent_id !== agentId) return false;
        const plan = parsePendingSwitch(latest.pending_switch_json);
        if (plan?.transport !== "continue" || (plan.messageId ?? plan.nonce) !== messageId || plan.phase !== "armed") return false;
        this.deps.store.runs.updateStageRun(latest.id, { pending_switch_json: JSON.stringify(intent), updated_at: this.deps.stamp() });
        return true;
      });
      if (!reverted) return "not_sent";
      // The call never left. A dead endpoint cannot be retried; a dropped connection
      // retries once reconcile sees this generation again. Keep the intent so a
      // temporary inability requeues the matching resume instead of parking it.
      if (!this.deps.host.runOnCurrentEndpoint(current)) {
        if (current.status === "running") this.deps.host.markUnreachable(current, RETARGETED_RUN);
        return "not_sent";
      }
      if (!this.deps.observations.currentConnection(connectionId, generation)) {
        if (current.status === "running") this.deps.host.holdForRecovery(current, "原对话切换回执跨连接代，等待查证。");
        return "not_sent";
      }
      if (unsupported) return "fallback_respawn";
      if ((intent.attempts ?? 0) >= 2) {
        if (current.status === "running") this.deps.host.holdForRecovery(current, outcome.reason);
        return "not_sent";
      }
      if (this.deps.observations.ready(connectionId)) {
        return this.resumeProviderContinue(current, intent, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
      }
      if (current.status === "running") this.deps.host.holdForRecovery(current, outcome.reason);
      return "not_sent";
    }
    // A late success, rejection, or unknown receipt must not confirm the switch,
    // clear the intent, or send the continuation again.
    if (!this.deps.host.runOnCurrentEndpoint(current)) {
      if (current.status === "running") this.deps.host.markUnreachable(current, RETARGETED_RUN);
      return "unknown";
    }
    if (!this.deps.observations.currentConnection(connectionId, generation)) {
      if (current.status === "running") this.deps.host.holdForRecovery(current, "原对话切换回执跨连接代，等待查证。");
      return "unknown";
    }
    if (outcome.kind !== "accepted") {
      if (current.status === "running") this.deps.host.holdForRecovery(current, outcome.reason, outcome.kind !== "rejected");
      else if (outcome.kind === "rejected") this.clearContinuePending(run.id);
      return outcome.kind === "rejected" ? "rejected" : "unknown";
    }
    return this.applyProviderSwitchReply(current, armed, outcome.value, connectionId, agentId, text);
  }

  private async applyProviderSwitchReply(
    run: StageRunRow, pending: PendingSwitch, reply: ProviderSwitchCall, connectionId: string, agentId: string,
    text: string,
  ): Promise<ProviderContinueOutcome> {
    const switched = reply.agent ? agentOnTarget(reply.agent, pending.targetProvider) : false;
    if (!reply.accepted && !switched) {
      const refusal = /busy|忙碌/i.test(reply.reason) ? "busy" : /permission|权限/i.test(reply.reason) ? "permission" : "rejected";
      const sentence = refusal === "busy"
        ? `命中规则「${pending.ruleName ?? ""}」，原对话切换时代理正忙，未另建代理。`
        : refusal === "permission"
          ? `命中规则「${pending.ruleName ?? ""}」，原对话切换需要人处理权限，未另建代理。`
          : `命中规则「${pending.ruleName ?? ""}」，原对话切换被拒绝，未另建代理。`;
      this.clearContinuePending(run.id);
      this.parkContinue(run, pending, sentence, refusal === "busy" ? "provider_switch_busy" : refusal === "permission" ? "provider_switch_permission" : "provider_switch_rejected", reply.reason);
      if (refusal === "permission") this.deps.host.parkPermission(run, reply.reason);
      return "rejected";
    }
    const agent = reply.agent;
    if (reply.accepted && reply.agent?.lastUsage) this.deps.host.captureUsage(run, reply.agent.lastUsage, reply.agent.updatedAt, reply.agent.usageScopeKey ?? null);
    return this.finishProviderContinueTurn(run, pending, agent, connectionId, agentId, text, reply.accepted ? reply.deliveryStatus : null);
  }

  private recordProviderContinue(
    run: StageRunRow, pending: PendingSwitch, nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string,
    accepted?: { messageId: string },
  ): boolean {
    const now = this.deps.stamp();
    const messageId = pending.messageId ?? pending.nonce;
    let applied = false;
    const ok = this.deps.store.transaction(() => {
      const current = this.deps.store.runs.getStageRun(run.id);
      if (!current || !this.ownsContinue(current, run, pending) || !this.canAcceptProviderContinue(current, messageId)) return false;
      const history = parseHistory(current.fallback_history_json);
      const recorded = history.at(-1)?.mode === "continue" && history.at(-1)?.toProvider === pending.targetProvider;
      if (!recorded) {
        history.push(faultHistory(
          { provider: fromProvider, modeId: meta.fromModeId, thinkingOptionId: meta.fromThinkingOptionId },
          { provider: pending.targetProvider, modeId: pending.toModeId, thinkingOptionId: pending.toThinkingOptionId },
          reason, now, "continue", meta,
        ));
      }
      this.deps.store.runs.updateStageRun(current.id, {
        status: current.status === "awaiting_delivery" ? current.status : "running",
        provider: pending.targetProvider,
        candidate_index: nextIndex,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: accepted ? null : JSON.stringify({ ...pending, phase: "landed" } satisfies PendingSwitch),
        updated_at: now,
      });
      if (accepted) {
        this.deps.host.settleAcceptedResumeInTx(current, accepted.messageId);
        this.deps.host.clearUnreachable(current, "原对话切换已在当前代理上继续。");
        if (current.status !== "running") this.deps.host.resumeRun?.(current);
      }
      applied = !recorded;
      return true;
    });
    if (!ok) return false;
    if (applied) {
      const stageName = this.deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "";
      this.deps.host.activity(run.task_id, "model_switched", `因配额或限流，从 ${fromProvider} 自动切到 ${pending.targetProvider}（原对话续跑）。`);
      this.deps.host.recordSwitched(run, stageName, fromProvider, pending.targetProvider, meta, "continue", reason);
      this.deps.host.advanceTurnGeneration(run.id);
      this.deps.host.clearMissingStartProbes(run.id);
      this.deps.host.clearDeferredToken(run.id);
    }
    return true;
  }

  private canAcceptProviderContinue(run: StageRunRow, messageId: string): boolean {
    if (run.status !== "running" && run.status !== "awaiting_delivery") return false;
    if (!run.resource_resume_json) return true;
    const parsed = parseResourceResumeJson(run.resource_resume_json);
    return parsed.ok && parsed.resume?.messageId === messageId && switchResumeOwnedByRun(run, parsed.resume);
  }

  private acceptProviderContinue(run: StageRunRow, pending: PendingSwitch, messageId: string): ProviderContinueOutcome {
    if (this.deps.host.stopped() || !this.recordProviderContinue(run, pending, pending.targetCandidateIndex, run.provider ?? "", metaOf(pending), pending.reason, { messageId })) {
      return "not_sent";
    }
    this.deps.host.followCreated(run.id);
    this.deps.host.scheduleSlotDrain?.();
    return "accepted";
  }

  private async acceptedMessageProof(
    connectionId: string, agentId: string, agent: NormalizedAgent, messageId: string, endpointGeneration: number,
  ): Promise<{ accepted: boolean; opener: ObservationAnswer<{ messageId: string | null } | null> }> {
    const matched = await this.matchAcceptedPrompt(connectionId, agentId, agent, messageId, endpointGeneration);
    const opener = matched ? { ok: true as const, value: null } : await this.deps.observations.openingPrompt(connectionId, agent, endpointGeneration);
    return { accepted: matched || (opener.ok && opener.value?.messageId === messageId), opener };
  }

  private async matchAcceptedPrompt(
    connectionId: string, agentId: string, agent: NormalizedAgent, messageId: string, endpointGeneration: number,
  ): Promise<boolean> {
    const expected: PromptTurn | null = agent.activeTurn?.turnId
      ? { kind: "active", turnId: agent.activeTurn.turnId }
      : agent.status === "idle" || agent.status === "error" || agent.status === "closed"
        ? { kind: "observed", previousTurnId: null, snapshot: agent }
        : null;
    if (!expected) return false;
    const matched = await this.deps.observations.matchPromptTurn(connectionId, agentId, messageId, expected, endpointGeneration);
    return matched.ok && matched.value !== null;
  }

  private async finishProviderContinueTurn(
    run: StageRunRow, pending: PendingSwitch, agent: NormalizedAgent | null, connectionId: string, agentId: string,
    text: string, deliveryStatus: "queued" | null,
  ): Promise<ProviderContinueOutcome> {
    if (agent && agent.id !== agentId) return "unknown";
    if (agent && (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission")) {
      this.deps.host.parkPermission(run, agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。");
      return "unknown";
    }
    const messageId = pending.messageId ?? pending.nonce;
    const endpoint = run.paseo_endpoint_generation ?? 0;
    if (deliveryStatus === "queued") return this.acceptProviderContinue(run, pending, messageId);
    if (agent && agentOnTarget(agent, pending.targetProvider)) {
      const proof = await this.acceptedMessageProof(connectionId, agentId, agent, messageId, endpoint);
      if (proof.accepted) return this.acceptProviderContinue(run, pending, messageId);
      if (this.deps.host.stopped() || (pending.phase !== "landed" && !this.recordProviderContinue(run, pending, pending.targetCandidateIndex, run.provider ?? "", metaOf(pending), pending.reason))) return "not_sent";
      return this.finishUnconfirmedProviderContinue(run, { ...pending, phase: "landed" }, agent, connectionId, agentId, text, proof.opener, messageId);
    }
    this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
    return "unknown";
  }

  private async finishUnconfirmedProviderContinue(
    run: StageRunRow, pending: PendingSwitch, agent: NormalizedAgent, connectionId: string, agentId: string,
    text: string, opener: ObservationAnswer<{ messageId: string | null } | null>, messageId: string,
  ): Promise<ProviderContinueOutcome> {
    const fresh = this.currentContinueRun(run.id, agentId, messageId, { phase: "landed" });
    if (!fresh) return "not_sent";
    if (!opener.ok || opener.value == null) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", opener.ok ? "" : opener.reason);
      return "unknown";
    }
    const liveTurn = agent.status === "running" || Boolean(agent.activeTurn) || isAgentWaitingOnWork(agent);
    if (pending.resumed || liveTurn || pending.preSwitchOpenerId == null
      || opener.value.messageId !== pending.preSwitchOpenerId || opener.value.messageId === messageId) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return "unknown";
    }
    // Positive proof of zero new turn: the pre-switch opener is still the opener.
    if (!this.canContinueAcrossProvider(fresh, pending.targetProvider)) {
      return this.withholdProviderContinue(fresh, pending, agentId, messageId);
    }
    if (!this.deps.host.runOnCurrentEndpoint(fresh)) return "not_sent";
    const resumed: PendingSwitch = { ...pending, phase: "landed", resumed: true };
    const wrote = this.deps.store.transaction(() => {
      const current = this.currentContinueRun(fresh.id, agentId, messageId, { phase: "landed", resumed: false });
      if (!current) return false;
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(resumed), updated_at: this.deps.stamp() });
      return true;
    });
    if (!wrote) return "not_sent";
    const send = await this.deps.observations.command(() => this.deps.bridge.send(connectionId, agentId, text, {
      messageId, activeTurnBehavior: "interrupt",
    }, fresh.paseo_endpoint_generation ?? 0));
    const latest = this.currentContinueRun(fresh.id, agentId, messageId, { phase: "landed", resumed: true });
    if (!latest) return send.kind === "unknown" ? "unknown" : "not_sent";
    if (send.kind === "accepted") return this.acceptProviderContinue(latest, resumed, messageId);
    if (send.kind !== "unknown") this.clearContinuePending(latest.id);
    this.parkContinue(latest, resumed, "原对话已切换，首轮尚未启动，未另建代理。", "provider_switch_unverified", send.reason);
    return send.kind === "unknown" ? "unknown" : send.kind === "rejected" ? "rejected" : "not_sent";
  }

  private withholdProviderContinue(run: StageRunRow, pending: PendingSwitch, agentId: string, messageId: string): ProviderContinueOutcome {
    const now = this.deps.stamp();
    let cleared = false;
    this.deps.store.transaction(() => {
      const current = this.currentContinueRun(run.id, agentId, messageId, { phase: "landed", resumed: false });
      if (!current) return;
      const parsed = parseResourceResumeJson(current.resource_resume_json);
      const clearResume = parsed.ok && parsed.resume?.kind === "switch_model" && parsed.resume.messageId === messageId;
      this.deps.store.runs.updateStageRun(current.id, {
        pending_switch_json: null,
        ...(clearResume ? { resource_resume_json: null } : {}),
        outage_delivery_blocked_at: null,
        updated_at: now,
      });
      if (clearResume) this.deps.store.tasks.updateTask(current.task_id, { slot_wait_seq: null, slot_continuation: 0, updated_at: now });
      this.parkContinue(current, pending, "原对话切换结果待核实，未续发执行消息，未另建代理。", "provider_switch_unverified", "", false);
      cleared = true;
    });
    if (!cleared) return "not_sent";
    this.deps.host.clearDeferredConflict(run.id);
    this.deps.host.scheduleSlotDrain?.();
    return "withheld";
  }

  async settleObservedProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<ProviderContinueOutcome> {
    if (agent.id !== run.paseo_agent_id || !this.ownsContinue(run, run, pending)) return "not_sent";
    const messageId = pending.messageId ?? pending.nonce;
    const resumeParsed = parseResourceResumeJson(run.resource_resume_json);
    if (!resumeParsed.ok) return "not_sent";
    const activeResume = resumeParsed.resume;
    if (activeResume && activeResume.kind !== "switch_model") return "not_sent";
    if (activeResume?.kind === "switch_model" && activeResume.messageId !== messageId) return "not_sent";
    const resumePhase = activeResume?.kind === "switch_model" ? activeResume.phase : null;
    const connectionId = run.connection_id ?? "";
    const agentId = run.paseo_agent_id ?? "";
    const endpoint = run.paseo_endpoint_generation ?? 0;
    const onTarget = agentOnTarget(agent, pending.targetProvider);
    const permissionHold = agent.pendingPermissions.length > 0 || agent.attentionReason === "permission";
    if (permissionHold) {
      this.deps.host.parkPermission(run, agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。");
      return resumePhase === "unknown" || pending.phase !== "intent" ? "unknown" : "not_sent";
    }
    if (resumePhase === "unknown" || resumePhase === "queued" || pending.phase === "intent") {
      // `unknown` never downgrades and `queued` stays owned by ResourceResumeFlow:
      // only an exact messageId admission proof may settle either inside this path.
      if (!agentId || !onTarget || !this.canAcceptProviderContinue(run, messageId)) {
        return resumePhase === "unknown" ? "unknown" : "not_sent";
      }
      const proof = await this.acceptedMessageProof(connectionId, agentId, agent, messageId, endpoint);
      if (!proof.accepted) return resumePhase === "unknown" ? "unknown" : "not_sent";
      return this.acceptProviderContinue(run, pending, messageId);
    }
    if (pending.phase === "landed" || onTarget) {
      const cached = this.deps.bridge.cachedAgent(connectionId, agentId);
      const text = continuationText(pending.reason, pending.lastMessage, this.deps.host.injectsFolioMcp(connectionId) && cached?.labels?.["folio.mcp"] === "1");
      return this.finishProviderContinueTurn(run, pending, agent, connectionId, agentId, text, null);
    }
    this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", agent.lastError ?? "");
    return "unknown";
  }

  private ownsContinue(current: StageRunRow, expected: StageRunRow, plan: PendingSwitch): boolean {
    const task = this.deps.store.tasks.getTask(current.task_id);
    const pending = parsePendingSwitch(current.pending_switch_json);
    return Boolean(task && task.current_run_id === current.id && current.auto_reject_parked !== 1
      && (current.status === "running" || current.status === "awaiting_delivery")
      && current.paseo_agent_id === expected.paseo_agent_id && current.connection_id === expected.connection_id
      && current.paseo_endpoint_generation === expected.paseo_endpoint_generation && this.deps.host.runOnCurrentEndpoint(current)
      && pending?.transport === "continue" && pending.phase === plan.phase && pending.targetProvider === plan.targetProvider
      && (pending.messageId ?? pending.nonce) === (plan.messageId ?? plan.nonce));
  }

  clearContinuePending(runId: string): void {
    const current = this.deps.store.runs.getStageRun(runId);
    if (!current?.pending_switch_json || current.auto_reject_parked === 1) return;
    if (parsePendingSwitch(current.pending_switch_json)?.transport !== "continue") return;
    this.deps.store.runs.updateStageRun(runId, { pending_switch_json: null, updated_at: this.deps.stamp() });
  }

  private currentContinueRun(
    runId: string,
    agentId: string,
    messageId?: string,
    expected?: { phase: PendingSwitch["phase"]; resumed?: boolean },
  ): StageRunRow | null {
    if (this.deps.host.stopped()) return null;
    const latest = this.deps.store.runs.getStageRun(runId);
    const task = latest ? this.deps.store.tasks.getTask(latest.task_id) : null;
    if (!latest || !task || task.current_run_id !== latest.id) return null;
    if (latest.auto_reject_parked === 1 || !canContinueStatus(latest, messageId)) return null;
    if (latest.paseo_agent_id !== agentId || !this.deps.host.runOnCurrentEndpoint(latest)) return null;
    if (messageId !== undefined && expected !== undefined) {
      const pending = parsePendingSwitch(latest.pending_switch_json);
      if (
        pending?.transport !== "continue"
        || (pending.messageId ?? pending.nonce) !== messageId
        || pending.phase !== expected.phase
        || (expected.resumed !== undefined && Boolean(pending.resumed) !== expected.resumed)
      ) {
        return null;
      }
    }
    return latest;
  }

  private parkContinue(
    run: StageRunRow, pending: PendingSwitch, sentence: string, reasonCode: string, error: string, preserveOutageBlock?: boolean,
  ): void {
    const latest = this.deps.store.runs.getStageRun(run.id) ?? run;
    this.deps.host.failSwitch(run, {
      sentence,
      error,
      reasonCode,
      toProvider: pending.targetProvider,
      source: pending.source,
      mode: "continue",
      ruleId: pending.ruleId,
      ruleName: pending.ruleName,
      preserveOutageBlock: preserveOutageBlock ?? Boolean(latest.resource_resume_json),
    });
  }
}
