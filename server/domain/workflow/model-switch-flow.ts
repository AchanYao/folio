import { randomBytes } from "node:crypto";
import { cooldownPolicyForMatch, decideModelSwitch, matchFaultRule, type ModelSwitchDecision, type ModelSwitchSource } from "@shared/model-switch.js";
import { hashToken, newId } from "../../crypto.js";
import type { AgentUsageDto, ModelCandidate, ModelSwitchMode, NormalizedAgent } from "@shared/dto/connection.js";
import { readModelSwitchConfig, listModelSwitchCooldowns, rememberModelSwitchCooldown, rememberModelSwitchEvent } from "../../model-switch.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { taskBodyHash, type ModelRespawnHandoff, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import type { CommandOutcome, CreateAgentOptions, CreatedAgent, ObservationTicket, WorkflowPaseoPort } from "../ports/paseo.js";
import { candidateFastSettings } from "../ports/paseo-fast.js";
import { MAX_CREATE_RETRIES, OPEN_RUN_STATUS, RETARGETED_RUN, stagePromptRecord } from "./rules.js";
import {
  continuationText, currentModel, faultHistory, handoffFromPendingSwitch, metaOf, parseHistory, parsePendingSwitch, pendingModel, skipSentence, storedHandoff, switchMeta,
  type PendingSwitch, type ReuseBaseline, type SwitchMeta,
} from "./model-switch-state.js";
import { workspaceSpawnFields, type WorkspacePlacement } from "./workspace-placement.js";
import { ProviderContinueFlow } from "./provider-continue.js";
import {
  noteRolePromptFallbackActivity,
  resolveStageRoleForSpawn,
  stageRunRolePatch,
  type FrozenStageRole,
} from "./role-prompt.js";

// Automatic model switching for a running stage: fault decision, cooldown and quota
// bookkeeping, in-place switch, respawned agent, and the pending-switch recovery that
// a restart or a reconnect replays. The engine owns every mutable collection; this
// collaborator only asks for the narrow actions declared in ModelSwitchHost.

export type ModelSwitchHost = {
  stopped(): boolean;
  candidates(stage: TaskStageRow): ModelCandidate[];
  turnGenerationOf(runId: string): number;
  runStillOpen(runId: string, status: StageRunRow["status"], candidateIndex: number, turnGeneration: number): boolean;
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  isLaunching(runId: string): boolean;
  runOnCurrentEndpoint(run: StageRunRow): boolean;
  ownsObservation(run: StageRunRow, ticket: ObservationTicket): boolean;
  injectsFolioMcp(connectionId: string): boolean;
  stageAgentWasReused(run: StageRunRow): boolean;
  humanBlockHeld(task: TaskRow): boolean;
  switchBaseline(runId: string): { turnId: string | null; lastError: string | null } | null;
  deferredToken(runId: string): string | undefined;
  clearDeferredToken(runId: string): void;
  clearMissingStartProbes(runId: string): void;
  forgetAgentNote(connectionId: string, agentId: string): void;
  advanceTurnGeneration(runId: string): void;
  consumeAgentError(run: StageRunRow, error: string): void;
  rememberBaseline(run: StageRunRow, error: string): void;
  resumeRun(run: StageRunRow, follow?: boolean, keepParkedMessage?: boolean): void;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  agentOptions(input: {
    stage: TaskStageRow;
    run: StageRunRow;
    token: string;
    model: ModelCandidate;
    respawn: boolean;
    nonce: string;
    connectionId: string;
    placement: WorkspacePlacement;
    cwd: string;
    prompt: string;
    role?: FrozenStageRole | null;
  }): CreateAgentOptions;
  finishCreate(input: {
    expected: StageRunRow;
    connectionId: string;
    nonce: string;
    generation: number;
    placement: WorkspacePlacement;
    token: string;
    outcome: CommandOutcome<CreatedAgent & { endpointGeneration: number }>;
  }): boolean;
  captureCachedUsage(run: StageRunRow): void;
  captureUsage(run: StageRunRow, usage: AgentUsageDto, updatedAt?: string, usageScopeKey?: string | null): void;
  resolveSharedWorkspace(task: TaskRow, stage: TaskStageRow, run: StageRunRow): Promise<WorkspacePlacement | null>;
  attemptFallbackReuse(input: {
    run: StageRunRow;
    task: TaskRow;
    stage: TaskStageRow;
    selected: ModelCandidate;
    targetIndex: number;
    placement: WorkspacePlacement;
    connectionId: string;
    endpointGeneration: number;
    sourceAgentId: string;
    handoff: ModelRespawnHandoff;
    meta: SwitchMeta;
  }): Promise<"handled" | "create">;
  failRun(run: StageRunRow, reason: string): void;
  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  clearUnreachable(run: StageRunRow, outcome: string): void;
  parkExecutionError(run: StageRunRow, error: string): void;
  parkPermission(run: StageRunRow, message: string): void;
  followCreated(runId: string): void;
  activity(taskId: string, kind: string, body: string): void;
  lockRun(runId: string): void;
  unlockRun(runId: string): void;
  withLaunchLock<T>(runId: string, fn: () => Promise<T>): Promise<T | undefined>;
};

export type ModelSwitchDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  observations: WorkflowObservations;
  stamp: () => string;
  host: ModelSwitchHost;
};

/** A terminal error that already passed the engine's observation and receipt guards. */
export type SwitchFailure = {
  run: StageRunRow;
  ticket: ObservationTicket;
  stage: TaskStageRow | null;
  errorText: string | null;
  observedError: string | null;
  lastMessage: string | null;
  safeLastMessage: string | null;
  turnId: string | null;
};

export class ModelSwitchFlow {
  private readonly provider: ProviderContinueFlow;
  private readonly consumedQuota = new Set<string>();

  constructor(private readonly deps: ModelSwitchDeps) {
    this.provider = new ProviderContinueFlow({
      store: deps.store,
      bridge: deps.bridge,
      observations: deps.observations,
      stamp: deps.stamp,
      host: {
        runOnCurrentEndpoint: deps.host.runOnCurrentEndpoint,
        markUnreachable: deps.host.markUnreachable,
        holdForRecovery: deps.host.holdForRecovery,
        clearUnreachable: deps.host.clearUnreachable,
        parkPermission: deps.host.parkPermission,
        advanceTurnGeneration: deps.host.advanceTurnGeneration,
        clearMissingStartProbes: deps.host.clearMissingStartProbes,
        clearDeferredToken: deps.host.clearDeferredToken,
        followCreated: deps.host.followCreated,
        activity: deps.host.activity,
        injectsFolioMcp: deps.host.injectsFolioMcp,
        captureUsage: deps.host.captureUsage,
        recordSwitched: (run, stageName, fromProvider, toProvider, meta, mode, reason) => {
          this.recordSwitched(run, stageName, fromProvider, toProvider, meta, mode, reason);
        },
        failSwitch: (run, input) => this.recordSwitchFailure(run, input),
      },
    });
  }

  maySwitch(stage: TaskStageRow | null, candidateIndex: number): boolean {
    const candidates = stage ? this.deps.host.candidates(stage) : [];
    const config = readModelSwitchConfig(this.deps.store);
    return candidateIndex + 1 < candidates.length || config.mappings.some((item) => item.enabled) || config.globalFallbackChain.length > 0;
  }

  faultMatches(message: string | null | undefined, provider: string | null): boolean {
    return matchFaultRule(message, provider, readModelSwitchConfig(this.deps.store).rules) !== null;
  }

  async handleFailure(input: SwitchFailure): Promise<void> {
    const { run, errorText, lastMessage, safeLastMessage } = input;
    if (run.external_session === 1) {
      if (safeLastMessage) this.deps.store.runs.updateStageRun(run.id, { last_message: safeLastMessage, updated_at: this.deps.stamp() });
      this.deps.host.parkExecutionError(run, errorText ?? run.error ?? "运行失败。");
      return;
    }
    const candidates = input.stage ? this.deps.host.candidates(input.stage) : [];
    const config = readModelSwitchConfig(this.deps.store);
    const current = currentModel(run, candidates);
    const decision = decideModelSwitch({
      config,
      errorText,
      current,
      stageCandidates: candidates,
      candidateIndex: run.candidate_index,
      history: parseHistory(run.fallback_history_json),
      cooledProviders: listModelSwitchCooldowns(this.deps.store, this.deps.stamp()).map((row) => row.provider),
    });
    const switching = decision.action === "switch";
    const storedLast = switching && lastMessage
      ? redactSensitiveText(lastMessage, this.deps.bridge.knownSecrets(), "model_handoff") : safeLastMessage;
    if (storedLast) this.deps.store.runs.updateStageRun(run.id, { last_message: storedLast, updated_at: this.deps.stamp() });
    if (decision.action !== "ignore" && input.turnId && !this.claimQuotaSwitch(run, input.turnId, errorText ?? "")) return;
    if (decision.action !== "ignore" && !(decision.action === "skip" && decision.reason === "disabled")) {
      const policy = cooldownPolicyForMatch(decision.match, current.provider, config.cooldownSeconds);
      if (policy) {
        const failedAt = this.deps.stamp();
        const expiresAt = new Date(Date.parse(failedAt) + policy.seconds * 1000).toISOString();
        rememberModelSwitchCooldown(this.deps.store, {
          provider: policy.provider,
          failedAt,
          expiresAt,
          ruleId: decision.match.ruleId,
          reason: errorText ?? "",
        }, this.deps.bridge.knownSecrets());
      }
    }
    if (decision.action === "switch") {
      this.deps.host.consumeAgentError(run, errorText ?? "");
      this.deps.host.rememberBaseline(run, errorText ?? "");
      if (run.status !== "running") this.deps.host.resumeRun(run, false, true);
      await this.switchModel(run, input.ticket, errorText ?? decision.match.excerpt, safeLastMessage, {
        reason: input.observedError ?? errorText ?? decision.match.excerpt, lastMessage,
      }, input.turnId, decision);
      return;
    }
    if (decision.action === "skip") {
      this.deps.host.consumeAgentError(run, errorText ?? "");
      this.deps.host.rememberBaseline(run, errorText ?? "");
      this.parkSwitchSkip(run, decision, errorText ?? "");
      return;
    }
    this.deps.host.parkExecutionError(run, errorText ?? run.error ?? "运行失败。");
  }

  private claimQuotaSwitch(run: StageRunRow, turnId: string, error: string): boolean {
    const baseline = this.deps.host.switchBaseline(run.id);
    // A switch moves the claim generation. The same turn must not be parked again
    // when the host replays the error that already caused that switch.
    if (baseline?.turnId && baseline.turnId === turnId && (baseline.lastError ?? "") === error) return false;
    const generation = parseHistory(run.fallback_history_json).length;
    const key = `${run.connection_id ?? ""}:${run.paseo_agent_id ?? ""}:switch:${generation}:turn:${turnId}`;
    if (this.consumedQuota.has(key)) return false;
    this.consumedQuota.add(key);
    return true;
  }

  // Replays a switch whose create never reached the host, from a restart,
  // a reconnect, or a create retry. The caller already loaded run/stage/task.
  async continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch, reuseChecked = false, countRetry = false): Promise<void> {
    if (run.external_session === 1) return;
    if (pending.transport === "continue") return;
    if (this.deps.host.stopped() || this.deps.host.isLaunching(run.id) || !run.connection_id) return;
    const selected = pendingModel(pending);
    if (!selected.provider || pending.targetCandidateIndex < 0) {
      this.deps.host.failRun(run, "切换目标缺少模型。");
      return;
    }
    const expectedIndex = run.candidate_index;
    if (!this.deps.host.runIsCurrent(run.id, "starting", expectedIndex)) return;
    const runConnection = run.connection_id;
    await this.deps.host.withLaunchLock(run.id, async () => {
      const nonce = randomBytes(16).toString("base64url");
      const now = this.deps.stamp();
      let token = "";
      const hinted = run.paseo_agent_id || !pending.oldAgentId ? run : { ...run, paseo_agent_id: pending.oldAgentId };
      const placement = await this.deps.host.resolveSharedWorkspace(task, stage, hinted);
      if (!placement || !this.deps.host.runIsCurrent(run.id, "starting", expectedIndex)) return;
      if (placement.mode === "unverified") {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, placement.error, placement.unreachable);
        return;
      }
      if (placement.mode === "fail") {
        this.deps.host.failWorkspacePlacement(this.deps.store.runs.getStageRun(run.id) ?? run, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : runConnection;
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
      if (!this.deps.observations.ready(connectionId)) {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
        return;
      }
      const cwd = run.cwd || this.deps.store.tasks.getProject(task.project_id)?.default_cwd || "";
      // Empty newTokenId: the cross-provider switch has not chosen creation yet.
      // Recovery rechecks the previous stage agent before issuing a token.
      if (!reuseChecked && pending.newTokenId === "" && task.reuse_stage_agent === 1
        && (run.provider ?? "").split("/")[0] !== pending.targetProvider.split("/")[0]) {
        const current = this.deps.store.runs.getStageRun(run.id) ?? run;
        const handoff = storedHandoff(current) ?? handoffFromPendingSwitch(current, pending, now, this.deps.bridge.knownSecrets());
        const decision = await this.deps.host.attemptFallbackReuse({
          run: current, task, stage, selected, targetIndex: pending.targetCandidateIndex, placement, connectionId, endpointGeneration,
          sourceAgentId: pending.oldAgentId || handoff.previousAgentId || "", handoff, meta: metaOf(pending),
        });
        if (decision === "handled") return;
      }
      let frozenPrompt = "";
      let frozenRole: FrozenStageRole | null = null;
      let missingRoleError: string | null = null;
      const armed = this.deps.store.transaction(() => {
        const current = this.deps.store.runs.getStageRun(run.id);
        if (!current || current.paseo_agent_id || !this.deps.host.runIsCurrent(current.id, "starting", expectedIndex)) return false;
        if ((current.spawn_nonce ?? null) !== (run.spawn_nonce ?? null)) return false;
        const plan = parsePendingSwitch(current.pending_switch_json);
        if (!plan) return false;
        const retryCount = current.create_retry_count ?? 0;
        if (countRetry && retryCount >= MAX_CREATE_RETRIES) return false;
        const roleResolution = resolveStageRoleForSpawn(this.deps.store, stage, selected.provider);
        if (roleResolution.kind === "missing") {
          missingRoleError = roleResolution.error;
          return false;
        }
        frozenRole = roleResolution.kind === "ok" ? roleResolution.role : null;
        if (countRetry) {
          this.deps.store.auth.revokeRunTokens(current.id, now);
          this.deps.host.clearDeferredToken(run.id);
          token = this.deps.host.issueToken(current, stage, now);
        } else {
          token = this.deps.host.deferredToken(run.id) ?? "";
          if (!token) {
            this.deps.store.auth.revokeRunToken(plan.newTokenId, now);
            token = this.deps.host.issueToken(current, stage, now);
          }
        }
        const tokenRow = this.deps.store.auth.findRunTokenByHash(hashToken(token));
        if (!tokenRow) return false;
        const recoveredHandoff = current.handoff_json ? null : handoffFromPendingSwitch(current, plan, now, this.deps.bridge.knownSecrets());
        frozenPrompt = this.deps.store.workflow.getTaskStage(current.task_stage_id)?.prompt_template ?? stage.prompt_template;
        this.deps.store.runs.updateStageRun(current.id, {
          spawn_nonce: nonce,
          ...workspaceSpawnFields(current, placement, nonce, cwd),
          ...stageRunRolePatch(frozenRole),
          ...(placement.mode === "reuse" && connectionId !== current.connection_id
            ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
            : {}),
          pending_switch_json: JSON.stringify({
            nonce,
            targetCandidateIndex: plan.targetCandidateIndex,
            targetProvider: plan.targetProvider,
            targetModeId: plan.targetModeId,
            targetThinkingOptionId: plan.targetThinkingOptionId,
            newTokenId: tokenRow.id,
            newTokenHash: tokenRow.token_hash,
            reason: recoveredHandoff?.reason ?? plan.reason,
            lastMessage: recoveredHandoff?.lastMessage ?? plan.lastMessage,
            oldAgentId: connectionId === current.connection_id ? plan.oldAgentId : null,
            ...metaOf(plan),
          } satisfies PendingSwitch),
          ...(countRetry ? {
            create_retry_count: retryCount + 1,
            unreconciled_nonce: null,
            paseo_unreachable_at: null,
            paseo_unreachable_reason: null,
          } : {}),
          ...(recoveredHandoff ? { handoff_json: JSON.stringify(recoveredHandoff) } : {}),
          updated_at: now,
        });
        noteRolePromptFallbackActivity(
          (taskId, kind, body) => this.deps.host.activity(taskId, kind, body),
          current.task_id,
          frozenRole,
          selected.provider,
        );
        if (countRetry) {
          const taskNow = this.deps.store.tasks.getTask(current.task_id);
          if (taskNow && taskNow.current_run_id === current.id) {
            this.deps.store.tasks.updateTask(current.task_id, {
              workflow_state: "running",
              status: this.deps.host.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
              updated_at: now,
            });
          }
          this.deps.host.activity(current.task_id, "spawn_retry",
            `远端确认未受理这次创建，已自动重试（${retryCount + 1}/${MAX_CREATE_RETRIES}）。`);
          reconcileInboxNotificationTasks(this.deps.store, [current.task_id], { now });
        }
        this.deps.store.runs.setPendingStagePrompt(current.id, stagePromptRecord(frozenPrompt), {
          bodyHash: taskBodyHash(this.deps.store.tasks.getTask(current.task_id) ?? task),
        });
        return true;
      });
      if (missingRoleError) {
        this.deps.host.failRun(this.deps.store.runs.getStageRun(run.id) ?? run, missingRoleError);
        return;
      }
      if (!armed || !token) return;
      const generation = this.deps.observations.connectionGeneration(connectionId);
      const outcome = await this.deps.observations.command(() => this.deps.bridge.createAgent(
        connectionId,
        this.deps.host.agentOptions({
          stage, run: { ...run, spawn_nonce: nonce }, token, model: selected, respawn: true, nonce, connectionId, placement, cwd, prompt: frozenPrompt, role: frozenRole,
        }),
        endpointGeneration,
      ));
      if (this.deps.host.finishCreate({ expected: run, connectionId, nonce, generation, placement, token, outcome })) {
        if (pending.oldAgentId) this.deps.host.forgetAgentNote(runConnection, pending.oldAgentId);
        this.deps.host.activity(task.id, "model_switched",
          `${pending.ruleName ? `命中规则「${pending.ruleName}」` : "因配额或限流"}，从 ${run.provider ?? ""} 自动切到 ${selected.provider}（重建代理）。`);
      }
    });
  }

  // Engine-facing replay of a persisted `continue` switch whose intent never reached
  // the host. Everything the provider call needs is already on the run and the plan.
  async resumeProviderContinue(run: StageRunRow, pending: PendingSwitch, stillOnEndpoint: () => boolean): Promise<void> {
    const next = pendingModel(pending);
    await this.provider.resumeProviderContinue(
      run, pending, run.connection_id ?? "", run.paseo_agent_id ?? "", next, pending.targetCandidateIndex,
      run.provider ?? "", metaOf(pending), pending.reason, pending.lastMessage, stillOnEndpoint,
    );
  }

  async settleObservedProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<void> {
    await this.provider.settleObservedProviderContinue(run, agent, pending);
  }

  private async switchModel(
    run: StageRunRow, ticket: ObservationTicket, reason: string, lastMessage: string | null,
    interruption: Pick<ModelRespawnHandoff, "reason" | "lastMessage">, failedTurnId: string | null,
    plan: Extract<ModelSwitchDecision, { action: "switch" }>,
  ): Promise<void> {
    const secrets = this.deps.bridge.knownSecrets();
    reason = redactSensitiveText(reason, secrets);
    lastMessage = lastMessage ? redactSensitiveText(lastMessage, secrets) : null;
    const stage = this.deps.store.workflow.getTaskStage(run.task_stage_id);
    const task = this.deps.store.tasks.getTask(run.task_id);
    if (!stage || !task || !run.connection_id || !run.paseo_agent_id) {
      this.deps.host.failRun(run, reason);
      return;
    }
    const sourceConnectionId = run.connection_id;
    const sourceAgentId = run.paseo_agent_id;
    const list = this.deps.host.candidates(stage);
    const next = plan.target;
    const nextIndex = plan.nextCandidateIndex;
    const current = currentModel(run, list);
    const currentProvider = current.provider;
    const meta = switchMeta(current, next, plan);
    if (!next.provider) {
      this.deps.host.failRun(run, reason);
      return;
    }
    let mode: ModelSwitchMode = plan.mode;
    const allowRespawn = readModelSwitchConfig(this.deps.store).sameProviderMode !== "in_place_only";
    const expectedIndex = run.candidate_index;
    const expectedGeneration = this.deps.host.turnGenerationOf(run.id);
    const still = (status: StageRunRow["status"]): boolean => this.deps.host.runStillOpen(run.id, status, expectedIndex, expectedGeneration);
    const stillOnEndpoint = (): boolean => {
      if (!still("running")) return false;
      if (this.deps.host.runOnCurrentEndpoint(run)) return this.deps.host.ownsObservation(run, ticket);
      this.deps.host.markUnreachable(this.deps.store.runs.getStageRun(run.id) ?? run, RETARGETED_RUN);
      return false;
    };
    if (!stillOnEndpoint()) return;
    if (mode === "continue") {
      const legacy = await this.provider.switchAcrossProviders(
        run, sourceConnectionId, sourceAgentId, next, nextIndex, currentProvider, meta, reason, lastMessage, stillOnEndpoint,
      );
      if (!legacy) return;
      mode = "respawn";
    }
    let continuationMessageId: string | null = null;
    // A cleared reuse fence is not "never reused". Only that run keeps a continuation
    // baseline; a normal in-place switch must not grow one or the next 429 waits forever.
    const reuseFence = Boolean(run.reuse_baseline_json) || this.deps.host.stageAgentWasReused(run);
    if (mode === "in_place") {
      let outcome = await this.deps.observations.command(() => this.deps.bridge.switchAgentModel(sourceConnectionId, sourceAgentId, {
        provider: next.provider,
        modeId: next.modeId ?? null,
        thinkingOptionId: next.thinkingOptionId ?? null,
        ...candidateFastSettings(next.fast, (body) => this.deps.host.activity(run.task_id, "stage_fast_unavailable", body)),
      }, run.paseo_endpoint_generation ?? 0, stillOnEndpoint));
      if (!stillOnEndpoint()) return;
      if (outcome.kind === "accepted") {
        // Same session is not reconfigured. folio.mcp=1 is written only when that session was created with MCP.
        const sessionHasMcp = this.deps.bridge.cachedAgent(run.connection_id, run.paseo_agent_id)?.labels?.["folio.mcp"] === "1";
        continuationMessageId = newId("msg");
        const messageId = continuationMessageId;
        outcome = await this.deps.observations.command(() => this.deps.bridge.send(
          sourceConnectionId,
          sourceAgentId,
          continuationText(reason, lastMessage, this.deps.host.injectsFolioMcp(sourceConnectionId) && sessionHasMcp),
          {
            messageId,
            activeTurnBehavior: "interrupt",
          },
        ));
        // The admitted continuation may publish a new active turn before its
        // ACK and supersede the failure's observation ticket. That does not
        // invalidate the send. This cannot depend on the old reuse fence: a
        // proven dispatch clears it before the switch is recorded.
        if (reuseFence && outcome.kind === "accepted") {
          if (!still("running") || !this.deps.host.runOnCurrentEndpoint(run)
            || !this.deps.observations.currentConnection(sourceConnectionId, ticket.generation)) return;
        } else if (!stillOnEndpoint()) return;
      }
      if (outcome.kind === "rejected") {
        if (!allowRespawn) {
          this.parkSwitchFailure(run, plan, reason);
          return;
        }
        mode = "respawn";
      } else if (outcome.kind !== "accepted") {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, outcome.reason);
        return;
      }
    }
    const now = this.deps.stamp();
    if (mode === "respawn") {
      const placement = await this.deps.host.resolveSharedWorkspace(task, stage, run);
      if (!placement || !stillOnEndpoint()) return;
      if (placement.mode === "unverified") {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, placement.error, placement.unreachable);
        return;
      }
      if (placement.mode === "fail") {
        this.deps.host.failWorkspacePlacement(run, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : sourceConnectionId;
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
      if (!this.deps.observations.ready(connectionId)) {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
        return;
      }
      const oldAgentId = run.paseo_agent_id;
      const cwd = run.cwd || this.deps.store.tasks.getProject(task.project_id)?.default_cwd || "";
      const handoff: ModelRespawnHandoff = {
        kind: "model_switch_respawn",
        fromProvider: currentProvider,
        toProvider: next.provider,
        fromCandidateIndex: expectedIndex,
        toCandidateIndex: nextIndex,
        reason: redactSensitiveText(interruption.reason, secrets, "model_handoff"),
        lastMessage: interruption.lastMessage === null ? null : redactSensitiveText(interruption.lastMessage, secrets, "model_handoff"),
        previousAgentId: oldAgentId,
        switchedAt: now,
      };
      const crossProvider = currentProvider.split("/")[0] !== next.provider.split("/")[0];
      if (task.reuse_stage_agent === 1 && crossProvider) {
        this.deps.host.lockRun(run.id);
        const decision = await this.deps.host.attemptFallbackReuse({
          run, task, stage, selected: next, targetIndex: nextIndex, placement, connectionId, endpointGeneration,
          sourceAgentId: oldAgentId, handoff, meta,
        }).finally(() => {
          this.deps.host.unlockRun(run.id);
        });
        if (decision === "handled") return;
        const fresh = this.deps.store.runs.getStageRun(run.id) ?? run;
        const pendingReuse = parsePendingSwitch(fresh.pending_switch_json);
        if (fresh.status === "starting" && pendingReuse?.newTokenId === "") {
          await this.continuePendingSwitch(fresh, stage, task, pendingReuse, true);
          return;
        }
      }
      const nonce = randomBytes(16).toString("base64url");
      let token = "";
      let frozenPrompt = "";
      let frozenRole: FrozenStageRole | null = null;
      let missingRoleError: string | null = null;
      const armed = this.deps.store.transaction(() => {
        if (!still("running")) return false;
        const roleResolution = resolveStageRoleForSpawn(this.deps.store, stage, next.provider);
        if (roleResolution.kind === "missing") {
          missingRoleError = roleResolution.error;
          return false;
        }
        frozenRole = roleResolution.kind === "ok" ? roleResolution.role : null;
        this.deps.host.captureCachedUsage(run);
        this.deps.store.auth.revokeRunTokens(run.id, now);
        token = this.deps.host.issueToken(run, stage, now);
        const tokenRow = this.deps.store.auth.findRunTokenByHash(hashToken(token));
        if (!tokenRow) return false;
        frozenPrompt = this.deps.store.workflow.getTaskStage(run.task_stage_id)?.prompt_template ?? stage.prompt_template;
        this.deps.store.runs.updateStageRun(run.id, {
          status: "starting",
          paseo_agent_id: null,
          // The old workspace stays. The detail link hides while this run is starting
          // without an agent, and a failed replacement still has a worktree to reuse.
          spawn_nonce: nonce,
          ...workspaceSpawnFields(this.deps.store.runs.getStageRun(run.id) ?? run, placement, nonce, cwd),
          ...stageRunRolePatch(frozenRole),
          ...(placement.mode === "reuse" && connectionId !== run.connection_id
            ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
            : {}),
          pending_switch_json: JSON.stringify({
            nonce,
            targetCandidateIndex: nextIndex,
            targetProvider: next.provider,
            targetModeId: next.modeId ?? null,
            targetThinkingOptionId: next.thinkingOptionId ?? null,
            newTokenId: tokenRow.id,
            newTokenHash: tokenRow.token_hash,
            reason: handoff.reason,
            lastMessage: handoff.lastMessage,
            oldAgentId: connectionId === run.connection_id ? oldAgentId : null,
            ...meta,
          } satisfies PendingSwitch),
          handoff_json: JSON.stringify(handoff),
          updated_at: now,
        });
        noteRolePromptFallbackActivity(
          (taskId, kind, body) => this.deps.host.activity(taskId, kind, body),
          run.task_id,
          frozenRole,
          next.provider,
        );
        this.deps.store.runs.setPendingStagePrompt(run.id, stagePromptRecord(frozenPrompt), {
          bodyHash: taskBodyHash(this.deps.store.tasks.getTask(run.task_id) ?? task),
        });
        reconcileInboxNotificationTasks(this.deps.store, [run.task_id], { now });
        return true;
      });
      if (missingRoleError) {
        this.deps.host.failRun(this.deps.store.runs.getStageRun(run.id) ?? run, missingRoleError);
        return;
      }
      if (!armed || !token) return;
      this.deps.host.lockRun(run.id);
      try {
        const generation = this.deps.observations.connectionGeneration(connectionId);
        const outcome = await this.deps.observations.command(() => this.deps.bridge.createAgent(
          connectionId,
          this.deps.host.agentOptions({
            stage, run, token, model: next, respawn: true, nonce, connectionId, placement, cwd, prompt: frozenPrompt, role: frozenRole,
          }),
          endpointGeneration,
        ));
        if (this.deps.host.finishCreate({ expected: run, connectionId, nonce, generation, placement, token, outcome })) {
          this.deps.host.forgetAgentNote(run.connection_id, oldAgentId);
          this.deps.host.activity(task.id, "model_switched",
            `因配额或限流，从 ${currentProvider} 自动切到 ${next.provider}（重建代理）。`);
        }
      } finally {
        this.deps.host.unlockRun(run.id);
      }
      return;
    }
    if (!still("running")) return;
    const history = parseHistory(run.fallback_history_json);
    history.push(faultHistory(current, next, reason, now, mode, meta));
    const applied = this.deps.store.transaction(() => {
      if (!still("running") || !this.deps.host.runOnCurrentEndpoint(run)) return false;
      this.deps.store.runs.updateStageRun(run.id, {
        status: "running",
        provider: next.provider,
        candidate_index: nextIndex,
        fallback_history_json: JSON.stringify(history),
        pending_switch_json: null,
        reuse_baseline_json: reuseFence && continuationMessageId
          ? JSON.stringify({ turnId: failedTurnId, messageId: continuationMessageId } satisfies ReuseBaseline)
          : run.reuse_baseline_json,
        updated_at: now,
      });
      return true;
    });
    if (!applied) return;
    this.deps.host.clearMissingStartProbes(run.id);
    this.deps.host.activity(task.id, "model_switched",
      `因配额或限流，从 ${currentProvider} 自动切到 ${next.provider}（原地切换）。`);
    this.recordSwitched(run, stage.name, currentProvider, next.provider, meta, mode, reason);
    this.deps.host.advanceTurnGeneration(run.id);
    this.deps.host.clearDeferredToken(run.id);
    this.deps.host.followCreated(run.id);
  }

  private parkSwitchSkip(run: StageRunRow, decision: Extract<ModelSwitchDecision, { action: "skip" }>, error: string): void {
    const sentence = skipSentence(decision.reason, decision.match.ruleName);
    const safe = redactSensitiveText(error, this.deps.bridge.knownSecrets());
    this.deps.host.parkExecutionError(run, safe ? `${sentence}\n${safe}` : sentence);
    this.deps.host.activity(run.task_id, "model_switch_skipped", sentence);
    rememberModelSwitchEvent(this.deps.store, {
      outcome: "skipped",
      taskId: run.task_id,
      stageName: this.deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "",
      fromProvider: run.provider ?? "",
      toProvider: null,
      source: null,
      mode: null,
      ruleId: decision.match.ruleId,
      ruleName: decision.match.ruleName,
      reasonCode: decision.reason,
      errorExcerpt: safe,
    }, this.deps.stamp(), this.deps.bridge.knownSecrets());
  }

  private recordSwitchFailure(run: StageRunRow, input: {
    sentence: string;
    error: string;
    reasonCode: string;
    toProvider: string | null;
    source: ModelSwitchSource | null;
    mode: ModelSwitchMode | null;
    ruleId: string | null;
    ruleName: string | null;
  }): void {
    const current = this.deps.store.runs.getStageRun(run.id);
    const task = current ? this.deps.store.tasks.getTask(current.task_id) : null;
    if (!current || !task || task.current_run_id !== current.id || current.auto_reject_parked === 1 || !OPEN_RUN_STATUS[current.status]) {
      return;
    }
    const safe = redactSensitiveText(input.error, this.deps.bridge.knownSecrets());
    this.deps.host.parkExecutionError(current, safe ? `${input.sentence}\n${safe}` : input.sentence);
    this.deps.host.activity(run.task_id, "model_switch_failed", input.sentence);
    rememberModelSwitchEvent(this.deps.store, {
      outcome: "failed",
      taskId: run.task_id,
      stageName: this.deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "",
      fromProvider: run.provider ?? "",
      toProvider: input.toProvider,
      source: input.source,
      mode: input.mode,
      ruleId: input.ruleId,
      ruleName: input.ruleName,
      reasonCode: input.reasonCode,
      errorExcerpt: safe,
    }, this.deps.stamp(), this.deps.bridge.knownSecrets());
  }

  private parkSwitchFailure(run: StageRunRow, plan: Extract<ModelSwitchDecision, { action: "switch" }>, error: string): void {
    this.recordSwitchFailure(run, {
      sentence: `命中规则「${plan.match.ruleName}」，同提供方原地切换被拒绝且不允许重建，阶段停靠。`,
      error,
      reasonCode: "in_place_rejected",
      toProvider: plan.target.provider,
      source: plan.source,
      mode: "in_place",
      ruleId: plan.match.ruleId,
      ruleName: plan.match.ruleName,
    });
  }

  private recordSwitched(run: StageRunRow, stageName: string, fromProvider: string, toProvider: string, meta: SwitchMeta, mode: ModelSwitchMode, reason: string): void {
    rememberModelSwitchEvent(this.deps.store, {
      outcome: "switched",
      taskId: run.task_id,
      stageName,
      fromProvider,
      toProvider,
      source: meta.source,
      mode,
      ruleId: meta.ruleId,
      ruleName: meta.ruleName,
      reasonCode: "switched",
      errorExcerpt: reason,
    }, this.deps.stamp(), this.deps.bridge.knownSecrets());
  }
}