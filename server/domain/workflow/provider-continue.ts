import { newId } from "../../crypto.js";
import { openUsageRange } from "../task-cost.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import type { AgentUsageDto, ModelCandidate, ModelSwitchMode, NormalizedAgent } from "@shared/dto/connection.js";
import type { ModelSwitchSource } from "@shared/model-switch.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import type { ProviderSwitchCall, WorkflowPaseoPort } from "../ports/paseo.js";
import { candidateFastSettings } from "../ports/paseo-fast.js";
import { agentOnTarget, continuationText, faultHistory, metaOf, parseHistory, parsePendingSwitch, type PendingSwitch, type SwitchMeta } from "./model-switch-state.js";
import { canContinueAcrossProviderForRole } from "./role-prompt.js";
import { RETARGETED_RUN } from "./rules.js";

// Cross-provider original-conversation continuation: `intent -> armed -> landed`
// is persisted before any host call, and an unverified receipt parks the run
// instead of building a second agent. The engine keeps the observation tickets;
// this collaborator only receives the narrow actions it needs from its host.

export type ProviderContinueHost = {
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  markUnreachable(run: StageRunRow, reason: string): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  clearUnreachable(run: StageRunRow, outcome: string): void;
  parkPermission(run: StageRunRow, message: string): void;
  advanceTurnGeneration(runId: string): void;
  clearMissingStartProbes(runId: string): void;
  clearDeferredToken(runId: string): void;
  followCreated(runId: string): void;
  activity(taskId: string, kind: string, body: string): void;
  injectsFolioMcp(connectionId: string): boolean;
  captureUsage(run: StageRunRow, usage: AgentUsageDto, updatedAt?: string, usageScopeKey?: string | null): void;
  recordSwitched(run: StageRunRow, stageName: string, fromProvider: string, toProvider: string, meta: SwitchMeta, mode: ModelSwitchMode, reason: string): void;
  failSwitch(run: StageRunRow, input: {
    sentence: string;
    error: string;
    reasonCode: string;
    toProvider: string | null;
    source: ModelSwitchSource | null;
    mode: ModelSwitchMode | null;
    ruleId: string | null;
    ruleName: string | null;
  }): void;
};

export type ProviderContinueDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  stamp: () => string;
  host: ProviderContinueHost;
};

export class ProviderContinueFlow {
  constructor(private readonly deps: ProviderContinueDeps) {}

  async switchAcrossProviders(
    run: StageRunRow, connectionId: string, agentId: string, next: ModelCandidate, nextIndex: number,
    fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null, stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    const handoffSecrets = this.deps.bridge.knownSecrets();
    reason = redactSensitiveText(reason, handoffSecrets, "model_handoff");
    lastMessage = lastMessage == null ? null : redactSensitiveText(lastMessage, handoffSecrets, "model_handoff");
    const existing = parsePendingSwitch(this.deps.store.runs.getStageRun(run.id)?.pending_switch_json ?? run.pending_switch_json);
    if (existing?.transport === "continue") {
      return this.resumeProviderContinue(run, existing, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
    }
    if (!stillOnEndpoint()) return false;
    const latestRun = this.deps.store.runs.getStageRun(run.id) ?? run;
    if (!canContinueAcrossProviderForRole(latestRun, next.provider)) return true;
    if (this.deps.bridge.providerSwitching(connectionId) === false) return true;
    const pending = this.continueIntent(run, next, nextIndex, agentId, meta, reason, lastMessage, newId("msg"));
    if (!pending) return false;
    if (this.deps.bridge.providerSwitching(connectionId) === null) {
      this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "尚未确认当前 Paseo 是否支持原对话切换。");
      return false;
    }
    return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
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
      if (!current || !task || task.current_run_id !== current.id || current.status !== "running") return false;
      if (current.paseo_agent_id !== agentId || current.candidate_index !== run.candidate_index) return false;
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(pending), updated_at: this.deps.stamp() });
      return true;
    });
    return wrote ? pending : null;
  }

  async resumeProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    if (pending.phase === "intent") {
      const capability = this.deps.bridge.providerSwitching(connectionId);
      if (capability === false) {
        this.clearContinuePending(run.id);
        return true;
      }
      if (capability === null) {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "尚未确认当前 Paseo 是否支持原对话切换。");
        return false;
      }
      return this.dispatchProviderContinue(run, pending, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
    }
    const answer = await this.deps.observations.inspect(connectionId, agentId);
    const current = this.currentContinueRun(run.id, agentId);
    if (!current) return false;
    if (!answer.ok || !answer.value) {
      this.parkContinue(current, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", answer.ok ? "" : answer.reason);
      return false;
    }
    await this.settleObservedProviderContinue(current, answer.value, pending);
    return false;
  }

  private async dispatchProviderContinue(
    run: StageRunRow, pending: PendingSwitch, connectionId: string, agentId: string, next: ModelCandidate,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, lastMessage: string | null,
    stillOnEndpoint: () => boolean,
  ): Promise<boolean> {
    if (!stillOnEndpoint()) return false;
    const fresh = this.deps.store.runs.getStageRun(run.id) ?? run;
    const armed: PendingSwitch = { ...pending, phase: "armed", resumed: false };
    const messageId = armed.messageId ?? armed.nonce;
    if (!this.deps.store.transaction(() => {
      const current = this.deps.store.runs.getStageRun(run.id);
      if (!current || current.status !== "running" || current.paseo_agent_id !== agentId) return false;
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(armed), updated_at: this.deps.stamp() });
      return true;
    })) return false;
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
    const current = this.deps.store.runs.getStageRun(run.id) ?? run;
    const pendingNow = parsePendingSwitch(current.pending_switch_json);
    const sameIntent = pendingNow?.transport === "continue"
      && (pendingNow.messageId ?? pendingNow.nonce) === (armed.messageId ?? armed.nonce)
      && pendingNow.phase === "armed";
    if (current.status !== "running" || current.paseo_agent_id !== agentId || !sameIntent) return false;
    if (outcome.kind === "not_sent") {
      if (outcome.reason.includes("不支持在原对话")) {
        this.clearContinuePending(run.id);
        return true;
      }
      const intent: PendingSwitch = { ...armed, phase: "intent", attempts: (armed.attempts ?? 0) + 1 };
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(intent), updated_at: this.deps.stamp() });
      if ((intent.attempts ?? 0) >= 2) {
        this.deps.host.holdForRecovery(current, outcome.reason);
        return false;
      }
      // The call never left. A dead endpoint cannot be retried; a dropped connection
      // retries once reconcile sees this generation again. Do not leave phase armed,
      // or the next check treats the unsent switch as an unverified delivery.
      if (!this.deps.host.runOnCurrentEndpoint(current)) {
        this.deps.host.markUnreachable(current, RETARGETED_RUN);
        return false;
      }
      if (this.deps.observations.currentConnection(connectionId, generation) && this.deps.observations.ready(connectionId)) {
        return this.dispatchProviderContinue(run, intent, connectionId, agentId, next, nextIndex, fromProvider, meta, reason, lastMessage, stillOnEndpoint);
      }
      this.deps.host.holdForRecovery(current, outcome.reason);
      return false;
    }
    // A late success, rejection, or unknown receipt must not confirm the switch,
    // clear the intent, or send the continuation again.
    if (!this.deps.host.runOnCurrentEndpoint(current)) {
      this.deps.host.markUnreachable(current, RETARGETED_RUN);
      return false;
    }
    if (!this.deps.observations.currentConnection(connectionId, generation)) {
      this.deps.host.holdForRecovery(current, "原对话切换回执跨连接代，等待查证。");
      return false;
    }
    if (outcome.kind !== "accepted") {
      this.deps.host.holdForRecovery(current, outcome.reason, outcome.kind !== "rejected");
      return false;
    }
    await this.applyProviderSwitchReply(current, armed, outcome.value, connectionId, agentId, nextIndex, fromProvider, meta, reason, text);
    return false;
  }

  private async applyProviderSwitchReply(
    run: StageRunRow, pending: PendingSwitch, reply: ProviderSwitchCall, connectionId: string, agentId: string,
    nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string, text: string,
  ): Promise<void> {
    const switched = reply.agent ? agentOnTarget(reply.agent, pending.targetProvider) : false;
    if (!reply.accepted && !switched) {
      const refusal = /busy|忙碌/i.test(reply.reason) ? "busy" : /permission|权限/i.test(reply.reason) ? "permission" : "rejected";
      const sentence = refusal === "busy"
        ? `命中规则「${pending.ruleName ?? ""}」，原对话切换时代理正忙，未另建代理。`
        : refusal === "permission"
          ? `命中规则「${pending.ruleName ?? ""}」，原对话切换需要人处理权限，未另建代理。`
          : `命中规则「${pending.ruleName ?? ""}」，原对话切换被拒绝，未另建代理。`;
      this.parkContinue(run, pending, sentence, refusal === "busy" ? "provider_switch_busy" : refusal === "permission" ? "provider_switch_permission" : "provider_switch_rejected", reply.reason);
      if (refusal === "permission") this.deps.host.parkPermission(run, reply.reason);
      return;
    }
    if (!this.recordProviderContinue(run, pending, nextIndex, fromProvider, meta, reason)) return;
    const agent = reply.agent;
    if (reply.accepted && reply.agent?.lastUsage) this.deps.host.captureUsage(run, reply.agent.lastUsage, reply.agent.updatedAt, reply.agent.usageScopeKey ?? null);
    await this.finishProviderContinueTurn(this.deps.store.runs.getStageRun(run.id) ?? run, { ...pending, phase: "landed" }, agent, connectionId, agentId, text, reply.accepted ? reply.deliveryStatus : null);
  }

  private recordProviderContinue(run: StageRunRow, pending: PendingSwitch, nextIndex: number, fromProvider: string, meta: SwitchMeta, reason: string): boolean {
    const now = this.deps.stamp();
    const applied = this.deps.store.transaction(() => {
      const current = this.deps.store.runs.getStageRun(run.id);
      const task = current ? this.deps.store.tasks.getTask(current.task_id) : null;
      if (!current || !task || task.current_run_id !== current.id || current.auto_reject_parked === 1) return false;
      if (current.status !== "running" && current.status !== "awaiting_delivery") return false;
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
        pending_switch_json: JSON.stringify({ ...pending, phase: "landed" } satisfies PendingSwitch),
        updated_at: now,
      });
      return !recorded;
    });
    if (!applied && !this.deps.store.runs.getStageRun(run.id)?.provider) return false;
    if (applied) {
      const stageName = this.deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "";
      this.deps.host.activity(run.task_id, "model_switched", `因配额或限流，从 ${fromProvider} 自动切到 ${pending.targetProvider}（原对话续跑）。`);
      this.deps.host.recordSwitched(run, stageName, fromProvider, pending.targetProvider, meta, "continue", reason);
      this.deps.host.advanceTurnGeneration(run.id);
      this.deps.host.clearMissingStartProbes(run.id);
      this.deps.host.clearDeferredToken(run.id);
    }
    const saved = this.deps.store.runs.getStageRun(run.id);
    return saved?.provider === pending.targetProvider;
  }

  private async finishProviderContinueTurn(
    run: StageRunRow, pending: PendingSwitch, agent: NormalizedAgent | null, connectionId: string, agentId: string,
    text: string, deliveryStatus: "queued" | null,
  ): Promise<void> {
    if (agent?.pendingPermissions.length) {
      this.deps.host.parkPermission(run, agent.pendingPermissions[0]?.title ?? "需要人在 Paseo 里处理权限。");
      return;
    }
    const messageId = pending.messageId ?? pending.nonce;
    const liveTurn = Boolean(agent && (agent.status === "running" || agent.activeTurn));
    if (deliveryStatus === "queued") {
      this.deps.host.clearUnreachable(run, "原对话切换已在当前代理上继续。");
      this.clearContinuePending(run.id);
      this.deps.host.followCreated(run.id);
      return;
    }
    if (pending.resumed || !agent || !agentOnTarget(agent, pending.targetProvider)) {
      this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    const proof = await this.deps.observations.openingPrompt(connectionId, agent, run.paseo_endpoint_generation ?? 0);
    const fresh = this.currentContinueRun(run.id, agentId, messageId, { phase: "landed" });
    if (!fresh) return;
    if (!proof.ok) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", proof.reason);
      return;
    }
    if (proof.value == null) {
      // No active turn, a timeline gap, or a changed snapshot is not proof the continuation never started.
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    if (proof.value.messageId === messageId) {
      this.deps.host.clearUnreachable(fresh, "原对话切换已在当前代理上继续。");
      this.clearContinuePending(fresh.id);
      this.deps.host.followCreated(fresh.id);
      return;
    }
    if (liveTurn) {
      this.parkContinue(fresh, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", "");
      return;
    }
    const resumed: PendingSwitch = { ...pending, phase: "landed", resumed: true };
    const wrote = this.deps.store.transaction(() => {
      const current = this.currentContinueRun(fresh.id, agentId, messageId, { phase: "landed" });
      if (!current) return false;
      this.deps.store.runs.updateStageRun(current.id, { pending_switch_json: JSON.stringify(resumed), updated_at: this.deps.stamp() });
      return true;
    });
    if (!wrote) return;
    const send = await this.deps.observations.command(() => this.deps.bridge.send(connectionId, agentId, text, {
      messageId, activeTurnBehavior: "interrupt",
    }, fresh.paseo_endpoint_generation ?? 0));
    const latest = this.currentContinueRun(fresh.id, agentId, messageId, { phase: "landed", resumed: true });
    if (!latest) return;
    if (send.kind === "accepted") {
      this.clearContinuePending(latest.id);
      this.deps.host.followCreated(latest.id);
      return;
    }
    this.parkContinue(latest, resumed, "原对话已切换，首轮尚未启动，未另建代理。", "provider_switch_unverified", send.reason);
  }

  async settleObservedProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<void> {
    if (pending.phase === "landed" || agentOnTarget(agent, pending.targetProvider)) {
      this.recordProviderContinue(run, pending, pending.targetCandidateIndex, run.provider ?? "", metaOf(pending), pending.reason);
      const cached = this.deps.bridge.cachedAgent(run.connection_id ?? "", run.paseo_agent_id ?? "");
      const text = continuationText(pending.reason, pending.lastMessage, this.deps.host.injectsFolioMcp(run.connection_id ?? "") && cached?.labels?.["folio.mcp"] === "1");
      await this.finishProviderContinueTurn(this.deps.store.runs.getStageRun(run.id) ?? run, { ...pending, phase: "landed", resumed: pending.resumed === true }, agent, run.connection_id ?? "", run.paseo_agent_id ?? "", text, null);
      return;
    }
    this.parkContinue(run, pending, "原对话切换结果待核实，未另建代理。", "provider_switch_unverified", agent.lastError ?? "");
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
    const latest = this.deps.store.runs.getStageRun(runId);
    const task = latest ? this.deps.store.tasks.getTask(latest.task_id) : null;
    if (!latest || !task || task.current_run_id !== latest.id) return null;
    if (latest.auto_reject_parked === 1 || latest.status !== "running") return null;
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

  private parkContinue(run: StageRunRow, pending: PendingSwitch, sentence: string, reasonCode: string, error: string): void {
    this.deps.host.failSwitch(run, {
      sentence,
      error,
      reasonCode,
      toProvider: pending.targetProvider,
      source: pending.source,
      mode: "continue",
      ruleId: pending.ruleId,
      ruleName: pending.ruleName,
    });
  }
}
