import { formatWhen } from "@/lib/format";
import type { Translator } from "@/lib/language";
import { LEGACY_WORKSPACE_RESTORE_SUFFIX, type Language, type MessageKey } from "@/lib/messages";
import { rejectHardLimit } from "@shared/reject-policy";
import type { PaseoSessionFailure, StageRunDto, TaskStageDto, SlotWaitDto } from "@shared/dto/workflow";
import type { ResourceResumeDto } from "@shared/resource-pools";
import type { TaskDto } from "@shared/dto/task";

const SESSION_FAILURE: Record<PaseoSessionFailure, MessageKey> = {
  archived: "paseoSessionArchived",
  missing: "paseoSessionMissing",
  not_resumable: "paseoSessionNotResumable",
  invalid_workspace: "paseoSessionInvalidWorkspace",
};

function errorReason(raw: string): MessageKey | null {
  const text = raw.trim();
  const line = text.split(/\r?\n/, 1)[0] ?? "";
  const firstLine = line.trimEnd();
  // These are stored diagnostics emitted by the engine, not UI copy.
  if (/^(?:阶段缺少 Paseo 连接(?:、工作目录或模型)?|切换目标缺少模型)。?$/.test(firstLine)) return "detailMissingConfig";
  if (/^(?:缺宿主机连接|缺工作目录|缺模型)：/.test(firstLine)) return "detailMissingConfig";
  if (/^阶段已经不在，无法对账这次运行。?$/.test(firstLine)) return "detailMissingStage";
  if (/^找不到前序 worktree：/.test(firstLine)) return "detailMissingPriorWorkspace";
  if (/^(?:Paseo )?连接端点已变更(?:[。，]|$)/.test(firstLine)) return "detailEndpointChanged";
  if (/^阶段『.+』的 worktree 来源已变更。?$/.test(firstLine)) return "detailWorkspaceSourceChanged";
  // Read only a diagnostic header or a complete known message. Words inside the
  // payload (paths, command output, and context for other errors) aren't evidence.
  const diagnostic = firstLine.replace(/^(?:Error:\s*)?(?:Provider:\s*)?/i, "").replace(/^\[System Error\]\s*/i, "");
  // Paseo can return just the status code as the entire execution diagnostic.
  const httpStatus = /^(?:HTTP(?:\/\d+(?:\.\d+)?)?|status code)\s*[:=]?\s+(\d{3})(?=$|\s|:)/i.exec(diagnostic)?.[1]
    ?? (line === text && /^\d{3}$/.test(diagnostic) ? diagnostic : null)
    ?? /^(\d{3})(?=\s)/.exec(diagnostic)?.[1];
  if (httpStatus) {
    if (httpStatus === "402" || httpStatus === "429" || httpStatus === "529") return "detailQuota";
    if (httpStatus === "401" || httpStatus === "403") return "detailAuthRejected";
    return null;
  }
  if (/balance exhausted|usage balance|insufficient balance|out of balance|payment required|billing limit|third-party quota/i.test(diagnostic)) return "detailQuota";
  if (/^(?:(?:402|429|529)(?:\s*:\s*|\s+))?(?:insufficient_quota|quota exceeded|rate[ _-]limit(?:ed| exceeded)?|usage limit (?:reached|exceeded)|too many requests|(?:service )?overloaded)\.?$/i.test(diagnostic)) return "detailQuota";
  if (/^(?:(?:401|403)(?:\s*:\s*|\s+))?(?:unauthorized|forbidden|auth failed|authentication (?:failed|required|rejected))\.?$/i.test(diagnostic)) return "detailAuthRejected";
  if (/^(?:ECONNREFUSED|ETIMEDOUT|connection refused|(?:request |connection )?timed out)\.?$/i.test(diagnostic)
    || /^connect (?:ECONNREFUSED|ETIMEDOUT)(?=\s|$)/i.test(diagnostic)) return "detailRequestTimedOut";
  return null;
}

export type DetailDecision = { label: string; detail: string; next?: string; raw?: string; rawRunId?: string; outage?: true };

export function detailStatus({ task, stage, run, latest, stageCount, primary, sendBack, paseoUnreachable, finalAgent, approveInIntervention = false, mcpInjected, permissionPending = false, language, t, slotWait = null, resourceResume = null }: {
  task: TaskDto;
  stage: TaskStageDto | null;
  run: StageRunDto | null;
  latest: StageRunDto | undefined;
  stageCount: number;
  primary: MessageKey | null;
  sendBack: boolean;
  paseoUnreachable: boolean;
  finalAgent: { canComplete: boolean; mcpDisabled: boolean } | null;
  approveInIntervention?: boolean;
  mcpInjected: boolean | null;
  language: Language;
  t: Translator;
  slotWait?: SlotWaitDto | null;
  resourceResume?: ResourceResumeDto | null;
  /** Same-endpoint pending permission while the workflow has not yet flipped to blocked. */
  permissionPending?: boolean;
}): DetailDecision {
  const state = task.workflowState;
  const action = (label: MessageKey, detail: MessageKey, next?: string): DetailDecision => ({ label: t(label), detail: t(detail), next });
  const sendBackLabel = stageCount ? "sendBack" : "returnForChanges";
  const available = primary && sendBack ? `${t(primary)} / ${t(sendBackLabel)}` : primary ? t(primary) : sendBack ? t(sendBackLabel) : null;
  const intervention = finalAgent && (finalAgent.canComplete || sendBack) ? t("detailWorkflowIntervention") : undefined;
  const choose = finalAgent ? intervention
    : approveInIntervention && sendBack ? t("detailSendBackOrIntervention", t(sendBackLabel), t("approveAdvance"))
    : approveInIntervention ? t("detailWorkflowIntervention")
    : available ? t("detailAvailableActions", available) : undefined;
  if (state === "closed" || task.status === "closed") return action("closed", "closedHint");
  if (!stageCount) {
    if (task.status === "awaiting_review") {
      return {
        label: t("awaitingAcceptance"),
        detail: t("detailPlainReview"),
        next: choose,
      };
    }
    if (state === "idle" && task.status !== "done") {
      return action("readyToBindWorkflow", "readyToBindWorkflowHint");
    }
    return action("unboundWorkflow", "unboundWorkflowHint");
  }
  if (paseoUnreachable) return {
    ...action("connectionInterrupted", finalAgent ? "finalAgentDisconnected" : "paseoUnreachableBanner"),
    outage: true, raw: run?.paseoUnreachableReason ?? undefined,
  };
  if (run?.unreconciled) return action("awaitingVerification", run.driverType === "webhook" ? "webhookDispatchUnknownHelp" : "unreconciledRunHelp", [
    sendBack ? t(finalAgent ? "detailVerifiedIntervention" : "detailVerifiedSendBack") : "",
    finalAgent?.canComplete ? t("detailVerifiedManualCompletion")
      : approveInIntervention ? t("detailVerifiedInterventionApproval", t("approveAdvance"))
      : primary ? t("detailVerifiedApproval", t(primary)) : "",
  ].filter(Boolean).join(" "));
  if (resourceResume?.phase === "unknown") {
    return action("resourceResumeUnknownLabel", "resourceResumeUnknownDetail", t("resourceResumeUnknownNext"));
  }
  if (state === "failed") {
    const error = latest?.error ?? "";
    const legacyRestore = task.archiveWorkspaceOnWorkflowComplete && latest?.status === "error"
      && !latest.workspaceRestoreSuggested && error.endsWith(LEGACY_WORKSPACE_RESTORE_SUFFIX);
    const raw = legacyRestore ? error.slice(0, -LEGACY_WORKSPACE_RESTORE_SUFFIX.length) : error;
    const detected = errorReason(raw);
    const cause = latest?.paseoSessionFailure;
    // The engine also uses invalid_workspace for these specific reuse failures.
    const workspaceReuseFailure = detected === "detailMissingPriorWorkspace" || detected === "detailEndpointChanged"
      || detected === "detailWorkspaceSourceChanged";
    const specific = !cause || (cause === "invalid_workspace" && workspaceReuseFailure) ? detected : null;
    const reason = specific ?? (cause ? SESSION_FAILURE[cause] : raw.trim() ? "detailUnknownFailure" : "detailMissingDiagnostic");
    const next = cause === "invalid_workspace" || (!cause && workspaceReuseFailure) ? "detailRestoreOrCheckWorkspace"
      : reason === "detailMissingConfig" ? "detailFixConfigThenSendBack"
      : reason === "detailQuota" ? "detailQuotaThenSendBack"
      : reason === "detailAuthRejected" ? "detailAuthThenSendBack"
      : reason === "detailRequestTimedOut" ? "detailConnectionThenSendBack"
      : "detailSendBackAfterFailure";
    // A restore suggestion can accompany an ordinary rejection. It is not a diagnosis.
    const addRestoreAdvice = next !== "detailRestoreOrCheckWorkspace" && (legacyRestore || latest?.workspaceRestoreSuggested);
    const guidance = sendBack ? t(next) + (addRestoreAdvice ? ` ${t("restoreWorkspaceBeforeSendBack")}` : "") : undefined;
    return { ...action("workflowFailed", reason, guidance), raw, rawRunId: raw ? latest?.id : undefined };
  }
  if (run?.autoRejectParked) {
    const hardLimit = rejectHardLimit(task.maxRejects);
    return {
      label: t("needsHuman"),
      detail: task.autoRejectCount >= hardLimit
        ? t(finalAgent ? "finalAgentSendBackLimitReached" : "autoSendBackLimitReached", task.autoRejectCount, hardLimit)
        : t(finalAgent ? "finalAgentParkedBySendBackLimit" : "parkedByAutoSendBackLimit"),
      next: choose,
    };
  }
  if (state === "waiting_timer" || run?.status === "waiting_timer") return {
    label: t("timedWait"), detail: run?.wakeAt ? t("resumeAtTime", formatWhen(run.wakeAt, language, "absolute")) : t("timedWaitsArePartOf"),
    next: primary === "skipWaitAdvance" ? t("detailSkipWaiting", t(primary)) : choose,
  };
  if (permissionPending) return action("blocked", "checkTheCurrentTurnAnd", choose);
  if (resourceResume?.phase === "queued") {
    const next = finalAgent && !finalAgent.mcpDisabled ? t("finalAgentAutoClose") : undefined;
    return { label: t("slotWaitModeResume"), detail: t("slotWaitSummaryResume"), next };
  }
  if (resourceResume?.phase === "sending") {
    return action("starting", "slotWaitSummaryResumeSending");
  }
  if ((state === "awaiting_delivery" || (finalAgent && state === "waiting_human")) && run?.error?.trim()) return {
    ...action("needsManualAction", errorReason(run.error) ?? "detailUnknownExecution"),
    next: [finalAgent && t("finalAgentWillNotAdvance"), !finalAgent?.mcpDisabled && t("detailResumeExecution"), choose].filter(Boolean).join(" "),
    raw: run.error, rawRunId: run.id,
  };
  if (state === "awaiting_delivery" || (run?.kind === "agent" && run.status === "waiting_human")) {
    const stoppedWithoutMcp = !finalAgent && mcpInjected === false;
    if (finalAgent?.mcpDisabled) return action("awaitingDelivery", "finalAgentStoppedWithoutDelivery", choose);
    if (stoppedWithoutMcp) {
      const copy = approveInIntervention ? t("awaitingDeliveryMcpOffIntervention", t("approveAdvance"))
        : primary ? t("awaitingDeliveryMcpOff", t(primary)) : t("awaitingDeliveryMcpOffSendBack");
      return {
        label: t("awaitingDelivery"),
        detail: copy,
        next: choose,
      };
    }
    return action("awaitingDelivery", "awaitingDeliveryHelp", choose);
  }
  switch (state) {
    case "idle": return action("notStarted", "startTheFirstStageWhen");
    case "waiting_dependencies": return action("waitingOnDependencies", finalAgent ? "finalAgentWaitingOnDependencies" : "theWorkflowResumesWhenThe");
    case "waiting_slot": {
      const next = finalAgent && !finalAgent.mcpDisabled ? t("finalAgentAutoClose") : undefined;
      if (!slotWait) return action("queued", finalAgent ? "finalAgentQueued" : "itResumesWhenASlot", next);
      if (slotWait.mode === "resume") {
        return { label: t("slotWaitModeResume"), detail: t("slotWaitSummaryResume"), next };
      }
      const shortfallCount = slotWait.missing.filter((item) => item.cause === "capacity").length;
      const detail = shortfallCount > 0
        ? t("slotWaitSummaryStartShortfall", shortfallCount)
        : t("slotWaitSummaryStartOrder");
      return { label: t("slotWaitModeStart"), detail, next };
    }
    case "blocked": return action("blocked", "checkTheCurrentTurnAnd", choose);
    case "waiting_human": return action("needsHuman", stage?.kind === "human_only" ? "detailHumanStage"
      : stage?.status === "delivered" ? "detailReviewDelivery" : "detailManualConfirmation", choose);
    case "completed": return action("completed", "reviewDeliveriesAndAttemptsFor", sendBack ? t("detailCompletedSendBack") : undefined);
    case "running":
      if (run?.driverType === "webhook") return run.status === "starting"
        ? action("starting", "webhookDispatchStartingHelp") : action("running", "webhookDispatchRunningHelp", intervention);
      if (finalAgent) {
        const autoClose = !finalAgent.mcpDisabled && !run?.error?.trim() && (run?.status === "running" || run?.status === "starting")
          ? t("finalAgentAutoClose") : intervention;
        if (run?.status === "starting") return action("starting", "finalAgentStarting", autoClose);
        if (run?.status === "running") return action("running", "finalAgentRunning", autoClose);
        return action("awaitingConfirmation", "finalAgentRunUnconfirmed", intervention);
      }
      if (run?.status === "starting") return action("starting", "theAgentHasNotStarted");
      if (run?.status === "running") return action("running", "theCurrentAttemptIsStill");
      return action("awaitingConfirmation", "theCurrentAttemptHasNot");
  }
}
