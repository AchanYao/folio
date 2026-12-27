import { randomBytes } from "node:crypto";
import { cooldownPolicyForMatch, decideModelSwitch, matchFaultRule, type ModelSwitchDecision, type ModelSwitchSource } from "@shared/model-switch.js";
import { hashToken, newId } from "../../crypto.js";
import type { AgentUsageDto, ModelCandidate, ModelSwitchMode, NormalizedAgent } from "@shared/dto/connection.js";
import { readModelSwitchConfig, listModelSwitchCooldowns, rememberModelSwitchCooldown } from "../../model-switch.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { taskBodyHash, type ModelRespawnHandoff, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import type { AdmissionEligibility } from "../resource-pools/admission.js";
import type { CommandOutcome, CreateAgentOptions, CreatedAgent, ObservationTicket, WorkflowPaseoPort } from "../ports/paseo.js";
import { candidateFastSettings } from "../ports/paseo-fast.js";
import { MAX_CREATE_RETRIES, RETARGETED_RUN, stagePromptRecord } from "./rules.js";
import {
  continuationText, currentModel, handoffFromPendingSwitch, metaOf, parseHistory, parsePendingSwitch, pendingModel, storedHandoff, switchMeta,
  type PendingSwitch, type SwitchMeta,
} from "./model-switch-state.js";
import {
  admitModelSwitchInTx,
  applyInPlaceSwitchInTx,
  armRespawnSwitchInTx,
  clearStuckSwitchSending,
  parkSwitchSkipEvent,
  rebindPendingSwitchHostInTx as rebindPendingSwitchHost,
  recordSwitchedEvent,
  recordSwitchFailureEvent,
  settleSwitchResume as settleSwitchResumeHelper,
  type SwitchResumeHelpersDeps,
} from "./model-switch-resume.js";
import { workspaceSpawnFields, type WorkspacePlacement } from "./workspace-placement.js";
import { MISSING_STAGE_PROMPT_SNAPSHOT, resolveTaskStageEffectivePrompt, stageRunPromptSnapshot } from "./stage-prompt.js";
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
  eligibility(): AdmissionEligibility;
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
    resumeMessageId?: string | null;
  }): Promise<"handled" | "create">;
  failRun(run: StageRunRow, reason: string): void;
  failWorkspacePlacement(run: StageRunRow, placement: Extract<WorkspacePlacement, { mode: "fail" }>): void;
  holdForRecovery(run: StageRunRow, reason: string, unreachable?: boolean): void;
  markUnreachable(run: StageRunRow, reason: string): void;
  clearUnreachable(run: StageRunRow, outcome: string): void;
  parkExecutionError(run: StageRunRow, error: string, options?: { preserveOutageBlock?: boolean }): void;
  parkPermission(run: StageRunRow, message: string): void;
  followCreated(runId: string): void;
  activity(taskId: string, kind: string, body: string): void;
  lockRun(runId: string): void;
  unlockRun(runId: string): void;
  withLaunchLock<T>(runId: string, fn: () => Promise<T>): Promise<T | undefined>;
  scheduleSlotDrain(): void;
  recheckDeferredConflict?(runId: string): void;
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
  ticket: ObservationTicket | null;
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
  private readonly queuedSwitches = new Map<string, { input: SwitchFailure; decision: Extract<ModelSwitchDecision, { action: "switch" }> }>();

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
        resumeRun: (run) => deps.host.resumeRun(run, false, false),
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
      const switchAdmit = admitModelSwitchInTx(this.resumeDeps(), run, input.turnId, errorText ?? decision.match.excerpt);
      if (switchAdmit.kind === "queued") { this.queuedSwitches.set(switchAdmit.messageId, { input, decision }); return; }
      if (switchAdmit.kind === "conflict_running") {
        this.deps.host.parkExecutionError(run, errorText ?? decision.match.excerpt, { preserveOutageBlock: true });
        return;
      }
      if (switchAdmit.kind === "skip") return;
      await this.commitAdmittedSwitch(run, input, decision, switchAdmit.record);
      return;
    }
    if (decision.action !== "ignore" && input.turnId && !this.claimQuotaSwitch(run, input.turnId, errorText ?? "")) return;
    if (decision.action === "skip") {
      this.deps.host.consumeAgentError(run, errorText ?? "");
      this.deps.host.rememberBaseline(run, errorText ?? "");
      this.parkSwitchSkip(run, decision, errorText ?? "");
      return;
    }
    this.deps.host.parkExecutionError(run, errorText ?? run.error ?? "运行失败。");
  }

  private resumeDeps(): SwitchResumeHelpersDeps {
    return {
      store: this.deps.store,
      stamp: () => this.deps.stamp(),
      stopped: () => this.deps.host.stopped(),
      knownSecrets: () => this.deps.bridge.knownSecrets(),
      eligibility: () => this.deps.host.eligibility(),
      humanBlockHeld: (task) => this.deps.host.humanBlockHeld(task),
      clearDeferredToken: (runId) => this.deps.host.clearDeferredToken(runId),
      captureCachedUsage: (run) => this.deps.host.captureCachedUsage(run),
      issueToken: (run, stage, now) => this.deps.host.issueToken(run, stage, now),
      activity: (taskId, kind, body) => this.deps.host.activity(taskId, kind, body),
      parkExecutionError: (run, error, options) => this.deps.host.parkExecutionError(run, error, options),
      scheduleSlotDrain: () => this.deps.host.scheduleSlotDrain(),
      recheckDeferredConflict: (runId) => this.deps.host.recheckDeferredConflict?.(runId),
    };
  }

  private settleSwitchResume(
    run: StageRunRow,
    record: ResourceResumeRecord | null,
    outcome: "accepted" | "not_sent" | "rejected" | "unknown",
    options?: { allowUnknownAccepted?: boolean },
  ): void {
    settleSwitchResumeHelper(this.resumeDeps(), run, record, outcome, options);
  }

  private async commitAdmittedSwitch(
    run: StageRunRow,
    input: SwitchFailure,
    decision: Extract<ModelSwitchDecision, { action: "switch" }>,
    resumeRecord: ResourceResumeRecord | null = null,
  ): Promise<void> {
    if (input.turnId && !this.claimQuotaSwitch(run, input.turnId, input.errorText ?? "")) {
      this.settleSwitchResume(run, resumeRecord, "not_sent");
      return;
    }
    this.deps.host.consumeAgentError(run, input.errorText ?? "");
    this.deps.host.rememberBaseline(run, input.errorText ?? "");
    try {
      await this.switchModel(run, input.ticket, input.errorText ?? decision.match.excerpt, input.safeLastMessage, {
        reason: input.observedError ?? input.errorText ?? decision.match.excerpt, lastMessage: input.lastMessage,
      }, input.turnId, decision, resumeRecord);
    } finally {
      clearStuckSwitchSending(this.resumeDeps(), run, resumeRecord);
    }
  }

  async executeQueuedSwitch(run: StageRunRow, record: ResourceResumeRecord): Promise<void> {
    const saved = this.queuedSwitches.get(record.messageId);
    this.queuedSwitches.delete(record.messageId);
    const fresh = this.deps.store.runs.getStageRun(run.id);
    if (!fresh || fresh.status !== "awaiting_delivery" || this.deps.host.stopped()) {
      this.settleSwitchResume(run, record, "not_sent");
      return;
    }
    if (saved) { await this.commitAdmittedSwitch(fresh, { ...saved.input, ticket: null }, saved.decision, record); return; }
    const stage = this.deps.store.workflow.getTaskStage(fresh.task_stage_id);
    const reason = record.meta?.switchReason ?? fresh.error ?? "";
    const candidates = stage ? this.deps.host.candidates(stage) : [];
    const decision = decideModelSwitch({
      config: readModelSwitchConfig(this.deps.store), errorText: reason, current: currentModel(fresh, candidates),
      stageCandidates: candidates, candidateIndex: fresh.candidate_index, history: parseHistory(fresh.fallback_history_json),
      cooledProviders: listModelSwitchCooldowns(this.deps.store, this.deps.stamp()).map((row) => row.provider),
    });
    if (decision.action !== "switch") {
      if (decision.action === "skip") {
        this.parkSwitchSkip(fresh, decision, reason, true);
      } else {
        this.deps.host.parkExecutionError(fresh, reason || fresh.error || "模型切换条件已失效，运行已停靠。", { preserveOutageBlock: true });
      }
      this.settleSwitchResume(fresh, record, "not_sent");
      return;
    }
    await this.commitAdmittedSwitch(fresh, {
      run: fresh, ticket: null, stage, errorText: reason || decision.match.excerpt,
      observedError: reason || decision.match.excerpt, lastMessage: fresh.last_message, safeLastMessage: fresh.last_message, turnId: record.sourceRef ?? null,
    }, decision, record);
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
      let activeRun = run;
      if (connectionId !== runConnection) {
        const rebind = this.rebindPendingSwitchHostInTx(run, task, stage, placement, connectionId, endpointGeneration, countRetry);
        if (rebind === "stale") return;
        this.deps.host.scheduleSlotDrain();
        if (rebind === "queued") return;
        activeRun = this.deps.store.runs.getStageRun(run.id) ?? run;
      }
      if (!this.deps.observations.ready(connectionId)) {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(activeRun.id) ?? activeRun, "连接尚未就绪，创建尚未发出。");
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
      let invalidConfiguration: string | null = null;
      const armed = this.deps.store.transaction(() => {
        const current = this.deps.store.runs.getStageRun(run.id);
        if (!current || current.paseo_agent_id || !this.deps.host.runIsCurrent(current.id, "starting", expectedIndex)) return false;
        if ((current.spawn_nonce ?? null) !== (run.spawn_nonce ?? null)) return false;
        const plan = parsePendingSwitch(current.pending_switch_json);
        if (!plan) return false;
        const retryCount = current.create_retry_count ?? 0;
        if (countRetry && retryCount >= MAX_CREATE_RETRIES) return false;
        const latestStage = this.deps.store.workflow.getTaskStage(current.task_stage_id) ?? stage;
        const effective = resolveTaskStageEffectivePrompt(latestStage);
        if (effective === null) { invalidConfiguration = MISSING_STAGE_PROMPT_SNAPSHOT; return false; }
        frozenPrompt = effective;
        const roleResolution = resolveStageRoleForSpawn(this.deps.store, stage, selected.provider);
        if (roleResolution.kind === "missing") {
          invalidConfiguration = roleResolution.error;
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
        this.deps.store.runs.updateStageRun(current.id, {
          spawn_nonce: nonce,
          ...workspaceSpawnFields(current, placement, nonce, cwd),
          ...stageRunRolePatch(frozenRole),
          ...stageRunPromptSnapshot(latestStage),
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
            resource_resume_json: null,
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
              slot_wait_seq: null,
              slot_continuation: 0,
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
      if (invalidConfiguration) {
        this.deps.host.failRun(this.deps.store.runs.getStageRun(run.id) ?? run, invalidConfiguration);
        return;
      }
      if (!armed || !token) return;
      if (countRetry) this.deps.observations.clearRetry(run.id);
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

  private rebindPendingSwitchHostInTx(
    run: StageRunRow, task: TaskRow, stage: TaskStageRow, placement: WorkspacePlacement,
    nextConnectionId: string, nextEndpointGeneration: number, countRetry: boolean,
  ): "admitted" | "queued" | "stale" {
    return rebindPendingSwitchHost(this.resumeDeps(), run, task, stage, placement, nextConnectionId, nextEndpointGeneration, countRetry);
  }

  // Engine-facing replay of a persisted `continue` switch whose intent never reached
  // the host. Everything the provider call needs is already on the run and the plan.
  async resumeProviderContinue(run: StageRunRow, pending: PendingSwitch, stillOnEndpoint: () => boolean): Promise<void> {
    const latest = this.deps.store.runs.getStageRun(run.id) ?? run;
    const parsed = parseResourceResumeJson(latest.resource_resume_json);
    const resumeRecord = parsed.ok && parsed.resume?.kind === "switch_model" ? parsed.resume : null;
    const next = pendingModel(pending);
    const outcome = await this.provider.resumeProviderContinue(
      latest, pending, latest.connection_id ?? "", latest.paseo_agent_id ?? "", next, pending.targetCandidateIndex,
      latest.provider ?? "", metaOf(pending), pending.reason, pending.lastMessage, stillOnEndpoint,
    );
    if (!resumeRecord || outcome === "fallback_respawn") return;
    if (outcome === "accepted") this.settleSwitchResume(latest, resumeRecord, "accepted", { allowUnknownAccepted: true });
    else if (resumeRecord.phase === "sending") this.settleSwitchResume(latest, resumeRecord, outcome);
  }

  async settleObservedProviderContinue(run: StageRunRow, agent: NormalizedAgent, pending: PendingSwitch): Promise<void> {
    const latest = this.deps.store.runs.getStageRun(run.id) ?? run;
    const parsed = parseResourceResumeJson(latest.resource_resume_json);
    const resumeRecord = parsed.ok && parsed.resume?.kind === "switch_model" ? parsed.resume : null;
    const outcome = await this.provider.settleObservedProviderContinue(latest, agent, pending);
    if (!resumeRecord || outcome === "fallback_respawn") return;
    if (outcome === "accepted") {
      this.settleSwitchResume(latest, resumeRecord, "accepted", { allowUnknownAccepted: true });
    } else if (resumeRecord.phase === "sending") {
      this.settleSwitchResume(latest, resumeRecord, outcome);
    }
  }

  private async switchModel(
    run: StageRunRow, ticket: ObservationTicket | null, reason: string, lastMessage: string | null,
    interruption: Pick<ModelRespawnHandoff, "reason" | "lastMessage">, failedTurnId: string | null,
    plan: Extract<ModelSwitchDecision, { action: "switch" }>,
    resumeRecord: ResourceResumeRecord | null = null,
  ): Promise<void> {
    const secrets = this.deps.bridge.knownSecrets();
    reason = redactSensitiveText(reason, secrets);
    lastMessage = lastMessage ? redactSensitiveText(lastMessage, secrets) : null;
    const stage = this.deps.store.workflow.getTaskStage(run.task_stage_id);
    const task = this.deps.store.tasks.getTask(run.task_id);
    if (!stage || !task || !run.connection_id || !run.paseo_agent_id) {
      this.settleSwitchResume(run, resumeRecord, "not_sent");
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
      this.settleSwitchResume(run, resumeRecord, "not_sent");
      this.deps.host.failRun(run, reason);
      return;
    }
    let mode: ModelSwitchMode = plan.mode;
    const allowRespawn = readModelSwitchConfig(this.deps.store).sameProviderMode !== "in_place_only";
    const expectedIndex = run.candidate_index;
    const expectedGeneration = this.deps.host.turnGenerationOf(run.id);
    const still = (status: StageRunRow["status"]): boolean => this.deps.host.runStillOpen(run.id, status, expectedIndex, expectedGeneration);
    const stillSwitchable = (): boolean => resumeRecord ? (still("running") || still("awaiting_delivery")) : still("running");
    const stillOnEndpoint = (): boolean => {
      if (!stillSwitchable()) return false;
      if (this.deps.host.runOnCurrentEndpoint(run)) return ticket ? this.deps.host.ownsObservation(run, ticket) : true;
      this.deps.host.markUnreachable(this.deps.store.runs.getStageRun(run.id) ?? run, RETARGETED_RUN);
      return false;
    };
    if (!stillOnEndpoint()) return;
    if (mode === "continue") {
      const continueOutcome = await this.provider.switchAcrossProviders(
        this.deps.store.runs.getStageRun(run.id) ?? run, sourceConnectionId, sourceAgentId, next, nextIndex, currentProvider, meta, reason, lastMessage, stillOnEndpoint,
        resumeRecord?.messageId,
      );
      if (continueOutcome !== "fallback_respawn") {
        this.settleSwitchResume(run, resumeRecord, continueOutcome);
        return;
      }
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
      if (outcome.kind === "unknown") {
        if (resumeRecord) this.settleSwitchResume(run, resumeRecord, "unknown");
        else if (stillSwitchable()) this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, outcome.reason);
        return;
      }
      if (!stillOnEndpoint()) return;
      if (outcome.kind === "accepted") {
        // Same session is not reconfigured. folio.mcp=1 is written only when that session was created with MCP.
        const sessionHasMcp = this.deps.bridge.cachedAgent(run.connection_id, run.paseo_agent_id)?.labels?.["folio.mcp"] === "1";
        continuationMessageId = resumeRecord?.messageId ?? newId("msg");
        const messageId = continuationMessageId;
        const sendGen = ticket?.generation ?? this.deps.observations.connectionGeneration(sourceConnectionId);
        outcome = await this.deps.observations.command(() => this.deps.bridge.send(
          sourceConnectionId,
          sourceAgentId,
          continuationText(reason, lastMessage, this.deps.host.injectsFolioMcp(sourceConnectionId) && sessionHasMcp),
          {
            messageId,
            activeTurnBehavior: "interrupt",
          },
          run.paseo_endpoint_generation ?? 0,
        ));
        // Always settle unconfirmed sends as unknown before checking observation ownership (disconnect invalidates ticket).
        if (outcome.kind === "unknown") {
          if (resumeRecord) this.settleSwitchResume(run, resumeRecord, "unknown");
          else if (stillSwitchable()) this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, outcome.reason);
          return;
        }
        if (outcome.kind === "accepted") {
          if (!stillSwitchable()) return;
          if (!this.deps.host.runOnCurrentEndpoint(run)) {
            this.deps.host.markUnreachable(this.deps.store.runs.getStageRun(run.id) ?? run, RETARGETED_RUN);
            if (resumeRecord) this.settleSwitchResume(run, resumeRecord, "unknown");
            return;
          }
          if (!this.deps.observations.currentConnection(sourceConnectionId, sendGen)) {
            if (resumeRecord) this.settleSwitchResume(run, resumeRecord, "unknown");
            else this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "原地切换回执跨连接代，等待查证。");
            return;
          }
        } else if (!stillOnEndpoint()) return;
      }
      if (outcome.kind === "rejected") {
        if (!allowRespawn) {
          this.parkSwitchFailure(run, plan, reason, Boolean(resumeRecord));
          this.settleSwitchResume(run, resumeRecord, "rejected");
          return;
        }
        mode = "respawn";
      } else if (outcome.kind !== "accepted") {
        this.settleSwitchResume(run, resumeRecord, "not_sent");
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, outcome.reason);
        return;
      }
    }
    const now = this.deps.stamp();
    if (mode === "respawn") {
      const placement = await this.deps.host.resolveSharedWorkspace(task, stage, run);
      if (!placement || !stillOnEndpoint()) return;
      if (placement.mode === "unverified") {
        const latestRun = this.deps.store.runs.getStageRun(run.id) ?? run;
        if (latestRun.status === "running") {
          this.deps.host.holdForRecovery(latestRun, placement.error, placement.unreachable);
        } else {
          this.deps.host.parkExecutionError(latestRun, placement.error, { preserveOutageBlock: Boolean(resumeRecord) });
        }
        this.settleSwitchResume(run, resumeRecord, "not_sent");
        return;
      }
      if (placement.mode === "fail") {
        this.settleSwitchResume(run, resumeRecord, "not_sent");
        this.deps.host.failWorkspacePlacement(run, placement);
        return;
      }
      const connectionId = placement.mode === "reuse" ? placement.connectionId : sourceConnectionId;
      const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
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
          run: this.deps.store.runs.getStageRun(run.id) ?? run, task, stage, selected: next, targetIndex: nextIndex, placement, connectionId, endpointGeneration,
          sourceAgentId: oldAgentId, handoff, meta, resumeMessageId: resumeRecord?.messageId ?? null,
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
      const switchedHost = connectionId !== sourceConnectionId;
      const armResult = armRespawnSwitchInTx(this.resumeDeps(), {
        run, task, stage, next, nextIndex, placement, connectionId, endpointGeneration,
        switchedHost, oldAgentId, cwd, nonce, now, handoff, meta, stillRunning: stillSwitchable,
        resumeMessageId: resumeRecord?.messageId ?? null,
      });
      if (switchedHost && armResult.kind !== "stale") this.deps.host.scheduleSlotDrain();
      if (armResult.kind === "stale") {
        if (armResult.configurationError) this.deps.host.failRun(this.deps.store.runs.getStageRun(run.id) ?? run, armResult.configurationError);
        return;
      }
      if (armResult.kind !== "armed" || !armResult.token) return;
      const { token, frozenPrompt, frozenRole } = armResult;
      if (!this.deps.observations.ready(connectionId)) {
        this.deps.host.holdForRecovery(this.deps.store.runs.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
        return;
      }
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
    if (!stillSwitchable()) return;
    const applied = applyInPlaceSwitchInTx(this.resumeDeps(), {
      run, current, next, nextIndex, reason, now, mode, meta, reuseFence, continuationMessageId, failedTurnId,
      resumeMessageId: resumeRecord?.messageId ?? null,
      canCommit: () => stillSwitchable() && this.deps.host.runOnCurrentEndpoint(run),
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

  private parkSwitchSkip(run: StageRunRow, decision: Extract<ModelSwitchDecision, { action: "skip" }>, error: string, preserveOutageBlock = false): void {
    parkSwitchSkipEvent(this.resumeDeps(), run, decision, error, preserveOutageBlock);
  }

  private recordSwitchFailure(run: StageRunRow, input: {
    sentence: string; error: string; reasonCode: string; toProvider: string | null;
    source: ModelSwitchSource | null; mode: ModelSwitchMode | null; ruleId: string | null; ruleName: string | null;
    preserveOutageBlock?: boolean;
  }): void {
    recordSwitchFailureEvent(this.resumeDeps(), run, input);
  }

  private parkSwitchFailure(run: StageRunRow, plan: Extract<ModelSwitchDecision, { action: "switch" }>, error: string, preserveOutageBlock = false): void {
    this.recordSwitchFailure(run, {
      sentence: `命中规则「${plan.match.ruleName}」，同提供方原地切换被拒绝且不允许重建，阶段停靠。`,
      error, reasonCode: "in_place_rejected", toProvider: plan.target.provider,
      source: plan.source, mode: "in_place", ruleId: plan.match.ruleId, ruleName: plan.match.ruleName,
      preserveOutageBlock,
    });
  }

  private recordSwitched(run: StageRunRow, stageName: string, fromProvider: string, toProvider: string, meta: SwitchMeta, mode: ModelSwitchMode, reason: string): void {
    recordSwitchedEvent(this.resumeDeps(), run, stageName, fromProvider, toProvider, meta, mode, reason);
  }
}