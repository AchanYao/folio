import type { ModelCandidate, ModelSwitchMode } from "@shared/dto/connection.js";
import type { ModelSwitchDecision, ModelSwitchSource } from "@shared/model-switch.js";
import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import { hashToken } from "../../crypto.js";
import { rememberModelSwitchEvent } from "../../model-switch.js";
import { redactSensitiveText } from "../../redact.js";
import type { FolioStore } from "../../store/index.js";
import { taskBodyHash, type ModelRespawnHandoff, type StageRunRow } from "../../store/stage-runs.js";
import type { TaskRow } from "../../store/tasks.js";
import type { TaskStageRow } from "../../store/workflow.js";
import { reconcileInboxNotificationTasks } from "../inbox-reconcile.js";
import { evaluateHostRebindInTx, type AdmissionEligibility } from "../resource-pools/admission.js";
import { registerResumeIntentInTx, settleResumeSendResultInTx } from "../resource-pools/resume.js";
import { isTaskClosed } from "../task-closure.js";
import { faultHistory, parseHistory, skipSentence, type PendingSwitch, type ReuseBaseline, type SwitchMeta } from "./model-switch-state.js";
import { noteRolePromptFallbackActivity, resolveStageRoleForSpawn, stageRunRolePatch, type FrozenStageRole } from "./role-prompt.js";
import { OPEN_RUN_STATUS, stagePromptRecord } from "./rules.js";
import { MISSING_STAGE_PROMPT_SNAPSHOT, resolveTaskStageEffectivePrompt, stageRunPromptSnapshot } from "./stage-prompt.js";
import { workspaceSpawnFields, type WorkspacePlacement } from "./workspace-placement.js";

export type SwitchResumeHelpersDeps = {
  store: FolioStore;
  stamp(): string;
  stopped(): boolean;
  knownSecrets(): readonly string[];
  eligibility(): AdmissionEligibility;
  humanBlockHeld(task: TaskRow): boolean;
  clearDeferredToken(runId: string): void;
  captureCachedUsage(run: StageRunRow): void;
  issueToken(run: StageRunRow, stage: TaskStageRow, now: string): string;
  activity(taskId: string, kind: string, body: string): void;
  parkExecutionError(run: StageRunRow, error: string, options?: { preserveOutageBlock?: boolean }): void;
  scheduleSlotDrain(): void;
  recheckDeferredConflict?(runId: string): void;
};

export type SwitchAdmitOutcome =
  | { kind: "proceed"; record: ResourceResumeRecord | null }
  | { kind: "queued"; messageId: string }
  | { kind: "conflict_running" }
  | { kind: "skip" };

export function admitModelSwitchInTx(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "knownSecrets" | "eligibility">,
  run: StageRunRow,
  turnId: string | null,
  reasonSource: string,
): SwitchAdmitOutcome {
  const historyLen = parseHistory(run.fallback_history_json).length;
  const messageId = `switch-model:${run.id}:c${run.candidate_index}:h${historyLen}:${turnId ?? "no-turn"}`;
  const safeSwitchReason = redactSensitiveText(reasonSource, deps.knownSecrets(), "model_handoff").slice(0, 400);
  return deps.store.transaction((): SwitchAdmitOutcome => {
    const fresh = deps.store.runs.getStageRun(run.id);
    if (!fresh) return { kind: "skip" };
    if (fresh.status === "running") {
      const existing = parseResourceResumeJson(fresh.resource_resume_json);
      if (existing.ok && existing.resume) return { kind: "conflict_running" };
      return { kind: "proceed", record: null };
    }
    const reg = registerResumeIntentInTx(deps.store, {
      taskId: fresh.task_id, runId: fresh.id, kind: "switch_model", messageId,
      sourceRef: turnId, connectionId: fresh.connection_id,
      endpointGeneration: fresh.paseo_endpoint_generation, agentId: fresh.paseo_agent_id,
      now: deps.stamp(), meta: { switchReason: safeSwitchReason },
      throwOnConflict: false, eligibility: deps.eligibility(),
    });
    if (reg.outcome === "queued") return { kind: "queued", messageId: reg.record.messageId };
    if (reg.outcome === "conflict" || reg.outcome === "replayed") return { kind: "skip" };
    return { kind: "proceed", record: reg.record };
  });
}

export function applyInPlaceSwitchInTx(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "humanBlockHeld">,
  input: {
    run: StageRunRow; current: ModelCandidate; next: ModelCandidate; nextIndex: number;
    reason: string; now: string; mode: ModelSwitchMode; meta: SwitchMeta;
    reuseFence: boolean; continuationMessageId: string | null; failedTurnId: string | null;
    resumeMessageId: string | null; canCommit: () => boolean;
  },
): boolean {
  const { run, current, next, nextIndex, reason, now, mode, meta, reuseFence, continuationMessageId, failedTurnId, resumeMessageId, canCommit } = input;
  const history = parseHistory(run.fallback_history_json);
  history.push(faultHistory(current, next, reason, now, mode, meta));
  return deps.store.transaction(() => {
    if (!canCommit()) return false;
    const currentRun = deps.store.runs.getStageRun(run.id);
    if (!currentRun) return false;
    const currentResume = parseResourceResumeJson(currentRun.resource_resume_json);
    if (currentResume.ok && currentResume.resume && currentResume.resume.messageId !== resumeMessageId) return false;
    const freshTask = deps.store.tasks.getTask(run.task_id);
    const humanHeld = freshTask ? deps.humanBlockHeld(freshTask) : false;
    deps.store.runs.updateStageRun(run.id, {
      status: "running",
      provider: next.provider,
      candidate_index: nextIndex,
      fallback_history_json: JSON.stringify(history),
      pending_switch_json: null,
      resource_resume_json: null,
      ...(run.status !== "running" ? { active_running_since: now, timeout_escalated_at: null, timeout_snoozed_until: null } : {}),
      reuse_baseline_json: reuseFence && continuationMessageId
        ? JSON.stringify({ turnId: failedTurnId, messageId: continuationMessageId } satisfies ReuseBaseline)
        : run.reuse_baseline_json,
      updated_at: now,
    });
    if (freshTask && freshTask.current_run_id === run.id) {
      deps.store.tasks.updateTask(freshTask.id, {
        workflow_state: "running",
        slot_wait_seq: null,
        slot_continuation: 0,
        ...(humanHeld ? {} : { status: "in_progress" as const }),
        updated_at: now,
      });
      reconcileInboxNotificationTasks(deps.store, [freshTask.id], { now });
    }
    return true;
  });
}

export function settleSwitchResume(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "stopped" | "scheduleSlotDrain" | "recheckDeferredConflict">,
  run: StageRunRow,
  record: ResourceResumeRecord | null,
  outcome: "accepted" | "not_sent" | "rejected" | "unknown",
  options?: { allowUnknownAccepted?: boolean },
): void {
  if (!record || !deps.store.isOpen()) return;
  const settled = deps.store.transaction(() =>
    settleResumeSendResultInTx(deps.store, run.task_id, run.id, record.messageId, outcome, deps.stamp(), options),
  );
  if (settled && outcome !== "unknown" && !deps.stopped()) {
    deps.scheduleSlotDrain();
    if (outcome === "not_sent" || outcome === "rejected") {
      deps.recheckDeferredConflict?.(run.id);
    }
  }
}

export function clearStuckSwitchSending(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "stopped" | "scheduleSlotDrain" | "recheckDeferredConflict">,
  run: StageRunRow,
  resumeRecord: ResourceResumeRecord | null,
): void {
  if (!resumeRecord || !deps.store.isOpen()) return;
  const latest = deps.store.runs.getStageRun(run.id);
  const parsed = latest ? parseResourceResumeJson(latest.resource_resume_json) : { ok: true as const, resume: null };
  if (parsed.ok && parsed.resume?.messageId === resumeRecord.messageId && parsed.resume.phase === "sending") {
    settleSwitchResume(deps, run, resumeRecord, "not_sent");
  }
}

export function rebindPendingSwitchHostInTx(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "eligibility" | "humanBlockHeld" | "clearDeferredToken" | "activity">,
  run: StageRunRow,
  task: TaskRow,
  stage: TaskStageRow,
  placement: WorkspacePlacement,
  nextConnectionId: string,
  nextEndpointGeneration: number,
  countRetry: boolean,
): "admitted" | "queued" | "stale" {
  const now = deps.stamp();
  return deps.store.transaction((): "admitted" | "queued" | "stale" => {
    const current = deps.store.runs.getStageRun(run.id);
    const freshTask = deps.store.tasks.getTask(task.id);
    if (
      !current || !freshTask || isTaskClosed(freshTask)
      || freshTask.current_run_id !== current.id
      || current.status !== "starting"
      || current.paseo_agent_id
      || current.reuse_dispatch_json
      || (countRetry ? (!current.spawn_nonce || current.spawn_nonce !== run.spawn_nonce) : Boolean(current.spawn_nonce))
    ) {
      return "stale";
    }
    const rebind = evaluateHostRebindInTx(deps.store, {
      task: freshTask,
      stage,
      nextConnectionId,
      nextEndpointGeneration,
      mode: countRetry ? "resume" : "start",
      eligibility: deps.eligibility(),
    });
    if (!rebind.ok) return "stale";
    const parsedResume = countRetry ? parseResourceResumeJson(current.resource_resume_json) : { ok: true as const, resume: null };
    const resume = parsedResume.ok ? parsedResume.resume : null;
    const workspacePatch = placement.mode === "reuse"
      ? { paseo_workspace_id: placement.workspaceId, workspace_created_by_folio: 0 }
      : {};
    if (rebind.admissible) {
      deps.store.runs.updateStageRun(current.id, {
        connection_id: nextConnectionId,
        paseo_endpoint_generation: nextEndpointGeneration,
        ...workspacePatch,
        ...(countRetry && resume ? {
          resource_resume_json: JSON.stringify({
            ...resume,
            connectionId: nextConnectionId,
            endpointGeneration: nextEndpointGeneration,
            updatedAt: now,
          }),
        } : {}),
        updated_at: now,
      });
      return "admitted";
    }
    if (countRetry) {
      const waitSeq = freshTask.slot_wait_seq ?? deps.store.resources.nextSlotWaitSeq();
      const queuedResume = resume
        ? {
          ...resume,
          connectionId: nextConnectionId,
          endpointGeneration: nextEndpointGeneration,
          phase: "queued" as const,
          updatedAt: now,
        }
        : {
          kind: "create_retry" as const,
          messageId: `create-retry:${current.id}:${current.spawn_nonce}`,
          sourceRef: current.spawn_nonce,
          connectionId: nextConnectionId,
          endpointGeneration: nextEndpointGeneration,
          agentId: null,
          phase: "queued" as const,
          updatedAt: now,
        };
      deps.store.runs.updateStageRun(current.id, {
        connection_id: nextConnectionId,
        paseo_endpoint_generation: nextEndpointGeneration,
        unreconciled_nonce: current.spawn_nonce,
        paseo_unreachable_at: null,
        paseo_unreachable_reason: null,
        ...workspacePatch,
        resource_resume_json: JSON.stringify(queuedResume),
        updated_at: now,
      });
      deps.store.tasks.updateTask(freshTask.id, {
        ...(freshTask.workflow_state === "blocked" ? {
          workflow_state: "running" as const,
          status: deps.humanBlockHeld(freshTask) ? "blocked" as const : "in_progress" as const,
        } : {}),
        slot_wait_seq: waitSeq,
        slot_continuation: 0,
        updated_at: now,
      });
      deps.activity(freshTask.id, "waiting_slot", "切模重试切到目标宿主机，但目标宿主机资源池余量不足，已在队列等待。");
      reconcileInboxNotificationTasks(deps.store, [freshTask.id], { now });
      return "queued";
    }
    deps.store.runs.updateStageRun(current.id, {
      connection_id: nextConnectionId,
      paseo_endpoint_generation: nextEndpointGeneration,
      ...workspacePatch,
      updated_at: now,
    });
    deps.store.auth.revokeRunTokens(current.id, now);
    deps.clearDeferredToken(current.id);
    const waitSeq = freshTask.slot_wait_seq ?? deps.store.resources.nextSlotWaitSeq();
    deps.store.tasks.updateTask(freshTask.id, {
      workflow_state: "waiting_slot",
      slot_wait_seq: waitSeq,
      status: deps.humanBlockHeld(freshTask) ? "blocked" : "in_progress",
      updated_at: now,
    });
    deps.activity(freshTask.id, "waiting_slot", "模型切换复用工作区切到目标宿主机，但目标宿主机资源池余量不足，任务在排队。");
    reconcileInboxNotificationTasks(deps.store, [freshTask.id], { now });
    return "queued";
  });
}

export type ArmRespawnOutcome =
  | { kind: "armed"; token: string; frozenPrompt: string; frozenRole: FrozenStageRole | null }
  | { kind: "queued" }
  | { kind: "stale"; configurationError?: string };

export function armRespawnSwitchInTx(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "eligibility" | "humanBlockHeld" | "captureCachedUsage" | "issueToken" | "activity">,
  input: {
    run: StageRunRow; task: TaskRow; stage: TaskStageRow; next: ModelCandidate; nextIndex: number;
    placement: WorkspacePlacement; connectionId: string; endpointGeneration: number;
    switchedHost: boolean; oldAgentId: string; cwd: string; nonce: string; now: string;
    handoff: ModelRespawnHandoff; meta: SwitchMeta; stillRunning: () => boolean;
    resumeMessageId?: string | null;
  },
): ArmRespawnOutcome {
  const { run, task, stage, next, nextIndex, placement, connectionId, endpointGeneration, switchedHost, oldAgentId, cwd, nonce, now, handoff, meta, stillRunning, resumeMessageId } = input;
  return deps.store.transaction((): ArmRespawnOutcome => {
    const current = deps.store.runs.getStageRun(run.id);
    const freshTask = deps.store.tasks.getTask(task.id);
    if (!current || !freshTask || isTaskClosed(freshTask) || !stillRunning()) return { kind: "stale" };
    const existingResume = parseResourceResumeJson(current.resource_resume_json);
    if (existingResume.ok && existingResume.resume && existingResume.resume.messageId !== resumeMessageId) {
      return { kind: "stale" };
    }
    const latestStage = deps.store.workflow.getTaskStage(run.task_stage_id) ?? stage;
    const frozenPrompt = resolveTaskStageEffectivePrompt(latestStage);
    if (frozenPrompt === null) return { kind: "stale", configurationError: MISSING_STAGE_PROMPT_SNAPSHOT };
    let hostQueued = false;
    if (switchedHost) {
      const rebind = evaluateHostRebindInTx(deps.store, {
        task: freshTask, stage, nextConnectionId: connectionId, nextEndpointGeneration: endpointGeneration,
        mode: "start", eligibility: deps.eligibility(),
      });
      if (!rebind.ok) return { kind: "stale" };
      hostQueued = !rebind.admissible;
    }
    const roleResolution = resolveStageRoleForSpawn(deps.store, stage, next.provider);
    if (roleResolution.kind === "missing") return { kind: "stale", configurationError: roleResolution.error };
    const frozenRole = roleResolution.kind === "ok" ? roleResolution.role : null;
    deps.captureCachedUsage(run);
    deps.store.auth.revokeRunTokens(run.id, now);
    if (!hostQueued) {
      const token = deps.issueToken(run, stage, now);
      const tokenRow = deps.store.auth.findRunTokenByHash(hashToken(token));
      if (!tokenRow) return { kind: "stale" };
      deps.store.runs.updateStageRun(run.id, {
        status: "starting", paseo_agent_id: null, resource_resume_json: null, spawn_nonce: nonce,
        ...workspaceSpawnFields(current, placement, nonce, cwd),
        ...stageRunRolePatch(frozenRole),
        ...stageRunPromptSnapshot(latestStage),
        ...(placement.mode === "reuse" && switchedHost
          ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
          : {}),
        pending_switch_json: JSON.stringify({
          nonce, targetCandidateIndex: nextIndex, targetProvider: next.provider, targetModeId: next.modeId ?? null,
          targetThinkingOptionId: next.thinkingOptionId ?? null, newTokenId: tokenRow.id, newTokenHash: tokenRow.token_hash,
          reason: handoff.reason, lastMessage: handoff.lastMessage, oldAgentId: switchedHost ? null : oldAgentId, ...meta,
        } satisfies PendingSwitch),
        handoff_json: JSON.stringify(handoff), updated_at: now,
      });
      deps.store.tasks.updateTask(freshTask.id, {
        workflow_state: "running",
        slot_wait_seq: null,
        slot_continuation: 0,
        status: deps.humanBlockHeld(freshTask) ? "blocked" : "in_progress",
        updated_at: now,
      });
      noteRolePromptFallbackActivity((taskId, kind, body) => deps.activity(taskId, kind, body), run.task_id, frozenRole, next.provider);
      deps.store.runs.setPendingStagePrompt(run.id, stagePromptRecord(frozenPrompt), {
        bodyHash: taskBodyHash(deps.store.tasks.getTask(run.task_id) ?? task),
      });
      reconcileInboxNotificationTasks(deps.store, [run.task_id], { now });
      return { kind: "armed", token, frozenPrompt, frozenRole };
    }
    deps.store.runs.updateStageRun(run.id, {
      status: "starting", paseo_agent_id: null, spawn_nonce: null, resource_resume_json: null,
      ...(placement.mode === "reuse"
        ? { connection_id: connectionId, paseo_workspace_id: placement.workspaceId, paseo_endpoint_generation: endpointGeneration, workspace_created_by_folio: 0 }
        : { connection_id: connectionId, paseo_endpoint_generation: endpointGeneration }),
      pending_switch_json: JSON.stringify({
        nonce: "", targetCandidateIndex: nextIndex, targetProvider: next.provider, targetModeId: next.modeId ?? null,
        targetThinkingOptionId: next.thinkingOptionId ?? null, newTokenId: "", newTokenHash: "",
        reason: handoff.reason, lastMessage: handoff.lastMessage, oldAgentId: null, ...meta,
      } satisfies PendingSwitch),
      handoff_json: JSON.stringify(handoff), updated_at: now,
    });
    const waitSeq = freshTask.slot_wait_seq ?? deps.store.resources.nextSlotWaitSeq();
    deps.store.tasks.updateTask(freshTask.id, {
      workflow_state: "waiting_slot", slot_wait_seq: waitSeq,
      status: deps.humanBlockHeld(freshTask) ? "blocked" : "in_progress", updated_at: now,
    });
    deps.activity(freshTask.id, "waiting_slot", "模型切换复用工作区切到目标宿主机，但目标宿主机资源池余量不足，任务在排队。");
    reconcileInboxNotificationTasks(deps.store, [run.task_id], { now });
    return { kind: "queued" };
  });
}

export function parkSwitchSkipEvent(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "knownSecrets" | "activity" | "parkExecutionError">,
  run: StageRunRow,
  decision: Extract<ModelSwitchDecision, { action: "skip" }>,
  error: string,
  preserveOutageBlock = false,
): void {
  const sentence = skipSentence(decision.reason, decision.match.ruleName);
  const secrets = deps.knownSecrets();
  const safe = redactSensitiveText(error, secrets);
  deps.parkExecutionError(run, safe ? `${sentence}\n${safe}` : sentence, preserveOutageBlock ? { preserveOutageBlock: true } : undefined);
  deps.activity(run.task_id, "model_switch_skipped", sentence);
  rememberModelSwitchEvent(deps.store, {
    outcome: "skipped",
    taskId: run.task_id,
    stageName: deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "",
    fromProvider: run.provider ?? "",
    toProvider: null,
    source: null,
    mode: null,
    ruleId: decision.match.ruleId,
    ruleName: decision.match.ruleName,
    reasonCode: decision.reason,
    errorExcerpt: safe,
  }, deps.stamp(), secrets);
}

export function recordSwitchFailureEvent(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "knownSecrets" | "activity" | "parkExecutionError">,
  run: StageRunRow,
  input: {
    sentence: string;
    error: string;
    reasonCode: string;
    toProvider: string | null;
    source: ModelSwitchSource | null;
    mode: ModelSwitchMode | null;
    ruleId: string | null;
    ruleName: string | null;
    preserveOutageBlock?: boolean;
  },
): void {
  const current = deps.store.runs.getStageRun(run.id);
  const task = current ? deps.store.tasks.getTask(current.task_id) : null;
  if (!current || !task || task.current_run_id !== current.id || current.auto_reject_parked === 1 || !OPEN_RUN_STATUS[current.status]) {
    return;
  }
  const secrets = deps.knownSecrets();
  const safe = redactSensitiveText(input.error, secrets);
  deps.parkExecutionError(current, safe ? `${input.sentence}\n${safe}` : input.sentence, input.preserveOutageBlock ? { preserveOutageBlock: true } : undefined);
  deps.activity(run.task_id, "model_switch_failed", input.sentence);
  rememberModelSwitchEvent(deps.store, {
    outcome: "failed",
    taskId: run.task_id,
    stageName: deps.store.workflow.getTaskStage(run.task_stage_id)?.name ?? "",
    fromProvider: run.provider ?? "",
    toProvider: input.toProvider,
    source: input.source,
    mode: input.mode,
    ruleId: input.ruleId,
    ruleName: input.ruleName,
    reasonCode: input.reasonCode,
    errorExcerpt: safe,
  }, deps.stamp(), secrets);
}

export function recordSwitchedEvent(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "knownSecrets">,
  run: StageRunRow,
  stageName: string,
  fromProvider: string,
  toProvider: string,
  meta: SwitchMeta,
  mode: ModelSwitchMode,
  reason: string,
): void {
  rememberModelSwitchEvent(deps.store, {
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
  }, deps.stamp(), deps.knownSecrets());
}
