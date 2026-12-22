import { cooldownPolicyForMatch, decideModelSwitch } from "@shared/model-switch.js";
import type { ModelCandidate, ModelSwitchEvent } from "@shared/dto/connection.js";
import { listModelSwitchCooldowns, readModelSwitchConfig, rememberModelSwitchCooldown, rememberModelSwitchEvent } from "../../model-switch.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import type { ModelRespawnHandoff, StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import type { WorkflowPaseoPort } from "../ports/paseo.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import {
  currentModel, parseHistory, parsePendingSwitch, respawnHistory, skipSentence, storedHandoff, switchMeta,
  type PendingSwitch,
} from "./model-switch-state.js";

// Creation-time model switching: a create rejected by the provider before any
// Agent exists still follows the configured fault rules, cooldowns and candidate
// limits. The caller owns the workspace-lost guard and default failRun; this
// collaborator only takes over failures that decideModelSwitch recognizes.

export type CreateSwitchHost = {
  stopped(): boolean;
  isLaunching(runId: string): boolean;
  candidates(stage: TaskStageRow): ModelCandidate[];
  runIsCurrent(runId: string, status: StageRunRow["status"], candidateIndex: number): boolean;
  humanBlockHeld(task: TaskRow): boolean;
  clearDeferredToken(runId: string): void;
  clearMissingStartProbes(runId: string): void;
  failRun(run: StageRunRow, error: string, workspaceRestoreSuggested?: boolean): void;
  activity(taskId: string, kind: string, body: string): void;
  continuePendingSwitch(run: StageRunRow, stage: TaskStageRow, task: TaskRow, pending: PendingSwitch): void;
};

export type CreateSwitchDeps = {
  store: FolioStore;
  bridge: WorkflowPaseoPort;
  stamp: () => string;
  host: CreateSwitchHost;
};

export class CreateSwitchFlow {
  constructor(private readonly deps: CreateSwitchDeps) {}

  /** Returns true when the failure was handled: a switch was armed or a skip failed the run. */
  handleRejected(run: StageRunRow, reason: string, workspaceRestoreSuggested = false): boolean {
    const { store, bridge, host } = this.deps;
    const fresh = store.runs.getStageRun(run.id) ?? run;
    const stage = store.workflow.getTaskStage(fresh.task_stage_id);
    const task = store.tasks.getTask(fresh.task_id);
    if (!stage || !task) return false;
    const candidates = host.candidates(stage);
    const config = readModelSwitchConfig(store);
    const now = this.deps.stamp();
    const secrets = bridge.knownSecrets();
    const parsedPending = parsePendingSwitch(fresh.pending_switch_json);
    const pending = parsedPending && parsedPending.transport !== "continue" ? parsedPending : null;
    const priorHistory = parseHistory(fresh.fallback_history_json);
    let failedModel: ModelCandidate;
    let failedCandidateIndex: number;
    let decisionHistory: ModelSwitchEvent[] = priorHistory;
    let switchesUsed = priorHistory.length;
    if (pending) {
      failedModel = { provider: pending.targetProvider, modeId: pending.targetModeId, thinkingOptionId: pending.targetThinkingOptionId };
      failedCandidateIndex = pending.targetCandidateIndex;
      const priorHop = respawnHistory(fresh.provider ?? "", pending, pending.reason, now);
      decisionHistory = [...priorHistory, priorHop];
      switchesUsed = priorHistory.length + 1;
      rememberModelSwitchEvent(store, {
        outcome: "failed",
        taskId: fresh.task_id,
        stageName: stage.name,
        fromProvider: fresh.provider ?? "",
        toProvider: pending.targetProvider,
        source: pending.source,
        mode: "respawn",
        ruleId: pending.ruleId,
        ruleName: pending.ruleName,
        reasonCode: "create_rejected",
        errorExcerpt: reason,
      }, now, secrets);
    } else {
      failedModel = currentModel(fresh, candidates);
      failedCandidateIndex = fresh.candidate_index;
    }
    const decision = decideModelSwitch({
      config,
      errorText: reason,
      current: failedModel,
      stageCandidates: candidates,
      candidateIndex: failedCandidateIndex,
      history: decisionHistory,
      cooledProviders: listModelSwitchCooldowns(store, now).map((row) => row.provider),
      switchesUsed,
    });
    if (decision.action === "ignore") return false;
    if (!(decision.action === "skip" && decision.reason === "disabled")) {
      const policy = cooldownPolicyForMatch(decision.match, failedModel.provider, config.cooldownSeconds);
      if (policy) {
        const failedAt = now;
        const expiresAt = new Date(Date.parse(failedAt) + policy.seconds * 1000).toISOString();
        rememberModelSwitchCooldown(store, {
          provider: policy.provider,
          failedAt,
          expiresAt,
          ruleId: decision.match.ruleId,
          reason,
        }, secrets);
      }
    }
    if (decision.action === "skip") {
      const sentence = skipSentence(decision.reason, decision.match.ruleName);
      const safe = redactSensitiveText(reason, secrets);
      rememberModelSwitchEvent(store, {
        outcome: "skipped",
        taskId: fresh.task_id,
        stageName: stage.name,
        fromProvider: failedModel.provider,
        toProvider: null,
        source: null,
        mode: null,
        ruleId: decision.match.ruleId,
        ruleName: decision.match.ruleName,
        reasonCode: decision.reason,
        errorExcerpt: safe,
      }, now, secrets);
      host.activity(fresh.task_id, "model_switch_skipped", sentence);
      store.runs.clearPendingStagePrompt(fresh.id);
      store.transaction(() => {
        const current = store.runs.getStageRun(fresh.id);
        if (!current || current.status !== "starting" || current.paseo_agent_id) return;
        store.runs.updateStageRun(current.id, {
          spawn_nonce: null,
          workspace_creation_nonce: null,
          unreconciled_nonce: null,
          create_retry_count: 0,
          paseo_unreachable_at: null,
          paseo_unreachable_reason: null,
          ...(pending ? {
            provider: pending.targetProvider,
            candidate_index: pending.targetCandidateIndex,
            fallback_history_json: JSON.stringify(decisionHistory),
          } : {}),
          updated_at: now,
        });
      });
      host.failRun(fresh, safe ? `${sentence}\n${safe}` : sentence, workspaceRestoreSuggested);
      return true;
    }
    const target = decision.target;
    const nextIndex = decision.nextCandidateIndex;
    const meta = switchMeta(failedModel, target, decision);
    const handoffReason = redactSensitiveText(reason, secrets, "model_handoff");
    const stored = storedHandoff(fresh);
    const handoff: ModelRespawnHandoff = {
      kind: "model_switch_respawn",
      fromProvider: failedModel.provider,
      toProvider: target.provider,
      fromCandidateIndex: failedCandidateIndex,
      toCandidateIndex: nextIndex,
      reason: handoffReason,
      lastMessage: stored?.lastMessage ?? pending?.lastMessage ?? null,
      previousAgentId: stored?.previousAgentId ?? pending?.oldAgentId ?? null,
      switchedAt: now,
    };
    const plan: PendingSwitch = {
      nonce: "",
      targetCandidateIndex: nextIndex,
      targetProvider: target.provider,
      targetModeId: target.modeId ?? null,
      targetThinkingOptionId: target.thinkingOptionId ?? null,
      newTokenId: "",
      newTokenHash: "",
      reason: handoffReason,
      lastMessage: handoff.lastMessage,
      oldAgentId: pending?.oldAgentId ?? stored?.previousAgentId ?? null,
      transport: "respawn",
      ...meta,
    };
    const armed = store.transaction(() => {
      const current = store.runs.getStageRun(fresh.id);
      if (!current || current.paseo_agent_id || !host.runIsCurrent(fresh.id, "starting", fresh.candidate_index)) return false;
      if ((current.spawn_nonce ?? null) !== (fresh.spawn_nonce ?? null)) return false;
      const wasUnreachable = Boolean(current.paseo_unreachable_at);
      store.auth.revokeRunTokens(current.id, now);
      host.clearDeferredToken(current.id);
      store.runs.clearPendingStagePrompt(current.id);
      store.runs.updateStageRun(current.id, {
        spawn_nonce: null,
        workspace_creation_nonce: null,
        unreconciled_nonce: null,
        create_retry_count: 0,
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        ...(pending ? {
          provider: pending.targetProvider,
          candidate_index: pending.targetCandidateIndex,
          fallback_history_json: JSON.stringify(decisionHistory),
        } : {}),
        pending_switch_json: JSON.stringify(plan),
        handoff_json: JSON.stringify(handoff),
        updated_at: now,
      });
      if (wasUnreachable) {
        const taskNow = store.tasks.getTask(current.task_id);
        if (taskNow && taskNow.current_run_id === current.id) {
          store.tasks.updateTask(current.task_id, {
            workflow_state: "running",
            status: host.humanBlockHeld(taskNow) ? "blocked" : "in_progress",
            updated_at: now,
          });
        }
      }
      reconcileInboxNotificationTasks(store, [current.task_id], { now });
      return true;
    });
    if (!armed) return true;
    host.clearMissingStartProbes(fresh.id);
    const launch = (): void => {
      if (host.stopped()) return;
      const current = store.runs.getStageRun(fresh.id);
      if (!current || current.status !== "starting" || current.paseo_agent_id || current.spawn_nonce) return;
      if (!host.runIsCurrent(current.id, "starting", current.candidate_index)) return;
      const queued = parsePendingSwitch(current.pending_switch_json);
      if (!queued || queued.transport === "continue") return;
      if (host.isLaunching(current.id)) {
        setTimeout(launch, 0);
        return;
      }
      const stageNow = store.workflow.getTaskStage(current.task_stage_id);
      const taskNow = store.tasks.getTask(current.task_id);
      if (!stageNow || !taskNow) return;
      host.continuePendingSwitch(current, stageNow, taskNow, queued);
    };
    queueMicrotask(launch);
    return true;
  }
}
