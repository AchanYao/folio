import { randomBytes } from "node:crypto";
import type { ModelCandidate, ModelSwitchMode } from "@shared/dto/connection.js";
import type { ModelSwitchDecision, ModelSwitchSource } from "@shared/model-switch.js";
import { parseResourceResumeJson, type ResourceResumeRecord } from "@shared/resource-pools.js";
import { resolveStagePromptDelivery } from "@shared/system-prompt-support.js";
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
import { alignContinueIntentInTx, writeContinueWaitStateInTx } from "./continue-intent.js";
import { faultHistory, matchesReplacementSource, parseHistory, parsePendingSwitch, skipSentence, switchResumeOwnedByRun, type PendingSwitch, type ReuseBaseline, type SwitchMeta } from "./model-switch-state.js";
import type { ModelSwitchDeps } from "./model-switch-host.js";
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

export function switchResumeForRun(run: StageRunRow): ResourceResumeRecord | null {
  const parsed = parseResourceResumeJson(run.resource_resume_json);
  const record = parsed.ok ? parsed.resume : null;
  return record && switchResumeOwnedByRun(run, record) ? record : null;
}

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
    const task = fresh ? deps.store.tasks.getTask(fresh.task_id) : null;
    if (!fresh || !task || isTaskClosed(task) || task.current_run_id !== fresh.id || fresh.auto_reject_parked === 1
      || fresh.connection_id !== run.connection_id || fresh.paseo_agent_id !== run.paseo_agent_id
      || fresh.paseo_endpoint_generation !== run.paseo_endpoint_generation || fresh.candidate_index !== run.candidate_index) return { kind: "skip" };
    const pending = parsePendingSwitch(fresh.pending_switch_json);
    const intent = pending?.transport === "continue" ? pending : null;
    if (intent && (intent.phase !== "intent" || intent.oldAgentId !== fresh.paseo_agent_id)) return { kind: "skip" };
    if (fresh.status === "running") {
      if (intent && fresh.resource_resume_json) return { kind: "skip" };
      const existing = parseResourceResumeJson(fresh.resource_resume_json);
      if (existing.ok && existing.resume) return { kind: "conflict_running" };
      return { kind: "proceed", record: null };
    }
    if (fresh.status !== "awaiting_delivery") return { kind: "skip" };
    if (intent && fresh.resource_resume_json) {
      const record = switchResumeForRun(fresh);
      // A persisted intent may be replayed after admission, but never steals a different reservation.
      return record?.phase === "sending" && record.messageId === (intent.messageId ?? intent.nonce)
        ? { kind: "proceed", record } : { kind: "skip" };
    }
    const reg = registerResumeIntentInTx(deps.store, {
      taskId: fresh.task_id, runId: fresh.id, kind: "switch_model", messageId,
      sourceRef: turnId, connectionId: fresh.connection_id,
      endpointGeneration: fresh.paseo_endpoint_generation, agentId: fresh.paseo_agent_id,
      now: deps.stamp(), meta: { switchReason: safeSwitchReason },
      throwOnConflict: false, eligibility: deps.eligibility(),
    });
    if (reg.outcome === "conflict" || reg.outcome === "replayed") return { kind: "skip" };
    if (intent) alignContinueIntentInTx(deps.store, fresh, reg.record);
    if (reg.outcome === "queued") return { kind: "queued", messageId: reg.record.messageId };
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
    if (!currentRun || !matchesReplacementSource(currentRun, run, resumeMessageId)) return false;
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
  deps: Pick<SwitchResumeHelpersDeps, "store" | "stamp" | "stopped" | "humanBlockHeld" | "scheduleSlotDrain" | "recheckDeferredConflict">,
  run: StageRunRow,
  resumeRecord: ResourceResumeRecord | null,
  liveSource = false,
): void {
  if (!resumeRecord || deps.stopped() || !deps.store.isOpen()) return;
  const latest = deps.store.runs.getStageRun(run.id);
  const resume = latest ? switchResumeForRun(latest) : null;
  if (!latest || resume?.messageId !== resumeRecord.messageId || resume.phase !== "sending") return;
  const pending = parsePendingSwitch(latest.pending_switch_json);
  if (pending?.transport !== "continue") return settleSwitchResume(deps, run, resume, "not_sent");
  if (pending.phase !== "intent" || (pending.messageId ?? pending.nonce) !== resume.messageId) {
    return settleSwitchResume(deps, run, resume, "unknown");
  }
  deps.store.transaction(() => {
    const task = deps.store.tasks.getTask(latest.task_id);
    if (!task || task.current_run_id !== latest.id || isTaskClosed(task)) return;
    const now = deps.stamp();
    if (liveSource) {
      writeContinueWaitStateInTx(deps.store, latest, task, { status: "running", humanHeld: deps.humanBlockHeld(task), now, requeue: resume });
      return;
    }
    deps.store.runs.updateStageRun(latest.id, { resource_resume_json: JSON.stringify({ ...resume, phase: "queued", updatedAt: now }), updated_at: now });
    deps.store.tasks.updateTask(task.id, { slot_wait_seq: task.slot_wait_seq ?? deps.store.resources.nextSlotWaitSeq(), slot_continuation: 0, updated_at: now });
    reconcileInboxNotificationTasks(deps.store, [task.id], { now });
  });
}

export function settleAcceptedSwitchResumeInTx(store: FolioStore, run: StageRunRow, messageId: string, now: string): void {
  if (switchResumeForRun(run)?.messageId === messageId) {
    settleResumeSendResultInTx(store, run.task_id, run.id, messageId, "accepted", now, { allowUnknownAccepted: true, allowQueuedAccepted: true });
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

type ArmRespawnOutcome =
  | { kind: "armed"; token: string; frozenPrompt: string; frozenRole: FrozenStageRole | null }
  | { kind: "queued" }
  | { kind: "blocked" }
  | { kind: "stale"; configurationError?: string };

function armRespawnSwitchInTx(
  deps: Pick<SwitchResumeHelpersDeps, "store" | "eligibility" | "humanBlockHeld" | "captureCachedUsage" | "issueToken" | "activity">,
  input: {
    run: StageRunRow; task: TaskRow; stage: TaskStageRow; next: ModelCandidate; nextIndex: number;
    placement: WorkspacePlacement; connectionId: string; endpointGeneration: number;
    switchedHost: boolean; oldAgentId: string; cwd: string; nonce: string; now: string;
    handoff: ModelRespawnHandoff; meta: SwitchMeta; hostReady: boolean; stillRunning: () => boolean;
    resumeMessageId?: string | null;
    continueIntentId?: string;
  },
): ArmRespawnOutcome {
  const { run, task, stage, next, nextIndex, placement, connectionId, endpointGeneration, switchedHost, oldAgentId, cwd, nonce, now, handoff, meta, hostReady, stillRunning, resumeMessageId, continueIntentId } = input;
  return deps.store.transaction((): ArmRespawnOutcome => {
    const current = deps.store.runs.getStageRun(run.id);
    const freshTask = deps.store.tasks.getTask(task.id);
    if (!current || !freshTask || freshTask.current_run_id !== current.id || isTaskClosed(freshTask) || !stillRunning()
      || !matchesReplacementSource(current, run, resumeMessageId, continueIntentId)) return { kind: "stale" };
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
    const roleResolution = resolveStageRoleForSpawn(deps.store, latestStage, next.provider);
    if (roleResolution.kind === "missing") return { kind: "stale", configurationError: roleResolution.error };
    const frozenRole = roleResolution.kind === "ok" ? roleResolution.role : null;
    deps.captureCachedUsage(run);
    deps.store.auth.revokeRunTokens(run.id, now);
    if (!hostQueued && hostReady) {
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
        delivery: resolveStagePromptDelivery(next.provider),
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
        reason: handoff.reason, lastMessage: handoff.lastMessage, oldAgentId: switchedHost ? null : oldAgentId, ...meta,
      } satisfies PendingSwitch),
      handoff_json: JSON.stringify(handoff), updated_at: now,
    });
    deps.store.runs.clearPendingStagePrompt(run.id);
    if (!hostQueued) {
      deps.store.tasks.updateTask(freshTask.id, { workflow_state: "running", slot_wait_seq: null, slot_continuation: 0, updated_at: now });
      return { kind: "blocked" };
    }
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

export type RespawnModelSwitchInput = {
  run: StageRunRow; stage: TaskStageRow; task: TaskRow; next: ModelCandidate; nextIndex: number;
  handoff: ModelRespawnHandoff; meta: SwitchMeta; stillOnEndpoint: () => boolean;
  resumeRecord: ResourceResumeRecord | null; continueIntentId?: string;
};

/** Prepare and dispatch a replacement for both freshly selected and replayed switches. */
export async function respawnModelSwitch(
  deps: ModelSwitchDeps, resumeDeps: SwitchResumeHelpersDeps, input: RespawnModelSwitchInput,
): Promise<StageRunRow | undefined> {
  const { host, store, observations, bridge } = deps;
  const { run, stage, task, next, nextIndex, handoff, meta, stillOnEndpoint, resumeRecord, continueIntentId } = input;
  if (!run.connection_id || !run.paseo_agent_id) return;
  const sourceConnectionId = run.connection_id;
  const oldAgentId = run.paseo_agent_id;
  const placement = await host.resolveSharedWorkspace(task, stage, run);
  if (!placement || !stillOnEndpoint()) return;
  if (placement.mode === "unverified") {
    host.holdForRecovery(store.runs.getStageRun(run.id) ?? run, placement.error, placement.unreachable);
    return;
  }
  if (placement.mode === "fail") {
    host.failWorkspacePlacement(run, placement);
    return;
  }
  const connectionId = placement.mode === "reuse" ? placement.connectionId : sourceConnectionId;
  const endpointGeneration = placement.mode === "reuse" ? placement.endpointGeneration : run.paseo_endpoint_generation ?? 0;
  const switchedHost = connectionId !== sourceConnectionId;
  const cwd = run.cwd || store.tasks.getProject(task.project_id)?.default_cwd || "";
  if (host.isLaunching(run.id) || !stillOnEndpoint()) return;
  host.lockRun(run.id);
  try {
    if (task.reuse_stage_agent === 1 && handoff.fromProvider.split("/")[0] !== next.provider.split("/")[0]) {
      const decision = await host.attemptFallbackReuse({
        run, task, stage, selected: next, targetIndex: nextIndex, placement, connectionId, endpointGeneration,
        sourceAgentId: oldAgentId, handoff, meta, resumeMessageId: resumeRecord?.messageId ?? null, continueIntentId,
      });
      if (decision === "handled") return;
      const fresh = store.runs.getStageRun(run.id);
      const plan = fresh ? parsePendingSwitch(fresh.pending_switch_json) : null;
      if (fresh?.status === "starting" && plan?.transport !== "continue" && plan?.newTokenId === "") return fresh;
    }
    const now = deps.stamp();
    const nonce = randomBytes(16).toString("base64url");
    const armed = armRespawnSwitchInTx(resumeDeps, {
      run, task, stage, next, nextIndex, placement, connectionId, endpointGeneration,
      switchedHost, oldAgentId, cwd, nonce, now, handoff, meta, stillRunning: stillOnEndpoint,
      hostReady: observations.ready(connectionId), resumeMessageId: resumeRecord?.messageId ?? null, continueIntentId,
    });
    if (switchedHost && armed.kind !== "stale") host.scheduleSlotDrain();
    if (armed.kind === "stale" && armed.configurationError) {
      host.failRun(store.runs.getStageRun(run.id) ?? run, armed.configurationError);
    }
    if (armed.kind === "blocked") {
      host.holdForRecovery(store.runs.getStageRun(run.id) ?? run, "连接尚未就绪，创建尚未发出。");
    }
    if (armed.kind !== "armed") return;
    const { token, frozenPrompt, frozenRole } = armed;
    const generation = observations.connectionGeneration(connectionId);
    const outcome = await observations.command(() => bridge.createAgent(connectionId, host.agentOptions({
      stage, run, token, model: next, respawn: true, nonce, connectionId, placement, cwd, prompt: frozenPrompt, role: frozenRole,
    }), endpointGeneration));
    if (host.finishCreate({ expected: run, connectionId, nonce, generation, placement, token, outcome })) {
      host.forgetAgentNote(sourceConnectionId, oldAgentId);
      host.activity(task.id, "model_switched", `因配额或限流，从 ${handoff.fromProvider} 自动切到 ${next.provider}（重建代理）。`);
    }
  } finally {
    // finishCreate may queue a same-run plain-workspace fallback in a microtask.
    host.unlockRun(run.id);
  }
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
