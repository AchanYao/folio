import { parseAcceptanceChecklist } from "@shared/acceptance-checklist";
import type { AcceptanceAction, ProjectDto, TaskDto, TaskLinkDto } from "@shared/dto/task";
import type { AcceptanceChecklistItemDto } from "@shared/dto/collaboration";
import type { ConnectionDto, CurrentWorkspaceDto, HistoricalAgentDto } from "@shared/dto/connection";
import type { StageRunDto, StageStopReasonDto, StageWaitBlockedReason, TaskStageDto } from "@shared/dto/workflow";
import type { Translator } from "@/lib/language";
import { quoteTitle } from "@/lib/format";
import type { Language, MessageKey } from "@/lib/messages";
import { detailStatus, type DetailDecision } from "./status";
import type { DetailPayload } from "./types";
import { APPROVE_STATES, isAutoClosingFinalAgent, linkableAgentStage, OPEN_RUN, REJECT_STATES } from "./workflow-rules";

export type DetailView = {
  task: TaskDto;
  closed: boolean;
  canClose: boolean;
  closedUpstreams: { taskId: string; title: string }[];
  blockedWaitDetail: string | null;
  stages: TaskStageDto[];
  unbound: boolean;
  canAttach: boolean;
  projectDefaultTemplateId: string | null;
  project: ProjectDto | undefined;
  current: TaskStageDto | null;
  run: StageRunDto | null;
  prior: TaskStageDto[];
  showReject: boolean;
  paseoUnreachable: boolean;
  workspace: CurrentWorkspaceDto | null;
  historicalAgent: HistoricalAgentDto | null;
  timeoutActive: boolean;
  autoClosing: boolean;
  agentStage: boolean;
  closeInIntervention: boolean;
  interventionAdvance: boolean;
  handoffTarget: string | undefined;
  mcpDisabled: boolean;
  rejectPlain: boolean;
  stageId: string | null;
  visibleApproval: Extract<AcceptanceAction, { kind: "approve_final_stage" }> | null;
  visibleAcceptance: Extract<AcceptanceAction, { kind: "accept_task" }> | null;
  visiblePrimary: MessageKey | null;
  action: DetailDecision;
  rawOwnedByStop: boolean;
  mcpOffCopy: string;
  showMcpOff: boolean;
  waitingOn: TaskLinkDto[];
  items: AcceptanceChecklistItemDto[];
  evidenceWarningVisible: boolean;
  checklistRevision: number | undefined;
  attachStageId: string | null;
  stop: StageStopReasonDto | null;
  permissionPending: boolean;
};

const BLOCKED_WAIT_MESSAGE: Record<StageWaitBlockedReason, MessageKey> = {
  target_done: "stageWaitBlockedDone",
  target_closed: "stageWaitBlockedClosed",
  target_deleted: "stageWaitBlockedDeleted",
  stage_missing: "stageWaitBlockedStageMissing",
};

export function buildDetailView({
  data,
  projects,
  connections,
  workspaceHold,
  language,
  t,
}: {
  data: DetailPayload;
  projects: ProjectDto[];
  connections: ConnectionDto[];
  workspaceHold: boolean;
  language: Language;
  t: Translator;
}): DetailView {
  const task = data.task;
  const closed = task.status === "closed" || task.workflowState === "closed";
  const canClose = !closed && task.status !== "done" && task.workflowState !== "completed";
  const closedUpstreams = !closed ? data.closedUpstreams ?? [] : [];
  const blockedWait = !closed && data.stageWait?.blocked ? data.stageWait : null;
  const blockedWaitDetail = blockedWait
    ? blockedWait.conditions.filter((condition) => condition.blocked).map((condition) => {
      const key = condition.blockedReason ? BLOCKED_WAIT_MESSAGE[condition.blockedReason] : "stageWaitBlocked";
      return t(key, quoteTitle(condition.targetTitle, language));
    }).join(language === "en" ? " " : "")
    : null;
  const stages = data.stages;
  const unbound = !closed && task.status !== "done" && task.status !== "awaiting_review" && task.workflowState === "idle" && stages.length === 0;
  const openRuns = data.runs.filter((item) => OPEN_RUN[item.status]);
  const slotOnly = task.workflowState === "waiting_slot" && openRuns.length === 1
    && openRuns[0]?.status === "starting" && !openRuns[0].paseoAgentId && !openRuns[0].spawnNonce && !openRuns[0].unreconciled;
  const unmetBlock = data.links.some((link) => link.relation === "blocks" && link.targetTaskId === task.id && link.satisfied === false);
  const canAttach = canClose && !unmetBlock && task.workflowState !== "waiting_dependencies" && (openRuns.length === 0 || Boolean(slotOnly));
  const projectDefaultTemplateId = projects.find((item) => item.id === task.projectId)?.defaultTemplateId ?? null;
  const project = projects.find((item) => item.id === task.projectId);
  const current = stages.find((stage) => stage.id === task.currentStageId) ?? null;
  const last = stages.at(-1);
  const run = data.runs.find((item) => item.id === task.currentRunId) ?? null;
  const canAdvance = Boolean(current && current.id !== last?.id && run && OPEN_RUN[run.status] && APPROVE_STATES[task.workflowState]);
  const nextPending = current ? stages.find((stage) => stage.position > current.position && stage.status === "pending") : null;
  const advanceDelivered = Boolean(current?.status === "delivered" && nextPending && task.workflowState === "waiting_human");
  const prior = current ? stages.filter((stage) => stage.position <= current.position) : [];
  const showReject = !closed && Boolean(current && REJECT_STATES[task.workflowState]);
  const paseoUnreachable = Boolean(run?.paseoUnreachableAt && (run.status === "starting" || run.status === "running"));
  const webhookRun = run?.driverType === "webhook";
  const workspace = workspaceHold || closed || webhookRun ? null : data.currentWorkspace;
  const historicalAgent = workspaceHold || closed || workspace || webhookRun ? null : data.latestHistoricalAgent ?? null;
  // A timeout reminder must never outrank an outage or a permission block.
  const timeoutActive = Boolean(run?.timeoutEscalatedAt && run.status === "running" && current && !closed
    && task.workflowState === "running" && !run.autoRejectParked && !paseoUnreachable && !data.paseoPermissionPending);
  const approval = data.acceptanceAction?.kind === "approve_final_stage" ? data.acceptanceAction : null;
  const acceptance = data.acceptanceAction?.kind === "accept_task" ? data.acceptanceAction : null;
  const proposalBlocks = data.setupProposal?.status === "pending_confirmation" || data.setupProposal?.status === "partial_failed" || data.setupProposal?.status === "applying";
  const autoClosing = isAutoClosingFinalAgent(task, current, last);
  const agentStage = Boolean(current && current.kind === "agent" && task.workflowState !== "idle");
  const closeInIntervention = agentStage && canClose;
  const handoffTarget = current?.kind === "human_only" && nextPending?.id === last?.id
    && last?.kind === "agent" && last.autoAdvance ? last.id : undefined;
  const connectionId = run?.connectionId ?? current?.connectionId ?? projects.find((item) => item.id === task.projectId)?.defaultConnectionId;
  const matchedConnection = connections.find((connection) => connection.id === connectionId);
  const mcpInjected = !webhookRun && matchedConnection ? matchedConnection.injectFolioMcp : null;
  const mcpDisabled = autoClosing && mcpInjected === false;
  const rejectPlain = stages.length === 0 && task.status === "awaiting_review";
  const stageId = approval?.stageId ?? task.currentStageId;
  const primary: MessageKey | null = autoClosing ? null : approval ? "accept"
    : advanceDelivered ? "advanceToNextStage"
    : canAdvance ? (task.workflowState === "waiting_timer" ? "skipWaitAdvance" : "approveAdvance") : null;
  const interventionAdvance = Boolean(agentStage && !autoClosing && !advanceDelivered && !approval && canAdvance
    && !proposalBlocks && primary === "approveAdvance");
  const visibleApproval = proposalBlocks ? null : approval;
  const visibleAcceptance = proposalBlocks ? null : acceptance;
  const visiblePrimary = proposalBlocks || interventionAdvance ? null : primary;
  const latest = data.runs.filter((item) => item.taskStageId === current?.id).sort((a, b) => b.attempt - a.attempt)[0];
  const stop = data.stageStopReason;
  const permissionPending = stop?.kind === "permission";
  const action = detailStatus({
    task, stage: current, run, latest, stageCount: stages.length, primary: visiblePrimary ?? (visibleAcceptance ? "acceptTask" : null),
    sendBack: showReject || rejectPlain, paseoUnreachable, language, t, mcpInjected, slotWait: data.slotWait,
    resourceResume: data.resourceResume ?? null,
    permissionPending, approveInIntervention: interventionAdvance,
    finalAgent: autoClosing ? { canComplete: Boolean(visibleApproval), mcpDisabled } : null,
  });
  const rawOwnedByStop = stop?.kind === "execution_error" && action.rawRunId != null && action.rawRunId === run?.id;
  const mcpOffCopy = interventionAdvance ? t("awaitingDeliveryMcpOffIntervention", t("approveAdvance"))
    : visiblePrimary ? t("awaitingDeliveryMcpOff", t(visiblePrimary)) : t("awaitingDeliveryMcpOffSendBack");
  const showMcpOff = mcpInjected === false && Boolean(stop) && !mcpDisabled && action.detail !== mcpOffCopy;
  const waitingOn = task.workflowState === "waiting_dependencies" ? data.links.filter((link) =>
    link.relation === "blocks" && link.targetTaskId === task.id && link.satisfied === false) : [];
  const items = data.acceptanceChecklist ?? parseAcceptanceChecklist(task.acceptanceCriteria).map((item) => ({
    ...item, checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null,
  }));
  const agentActive = task.workflowState === "running" || run?.status === "running" || run?.status === "starting";
  const humanDecisionPending = Boolean(
    visibleAcceptance
    || (visiblePrimary && !autoClosing && !agentActive)
    || (visibleApproval && !autoClosing && !agentActive),
  );
  const evidenceWarningVisible = !closed
    && task.status !== "done"
    && task.workflowState !== "completed"
    && !paseoUnreachable
    && humanDecisionPending;
  const checklistRevision = data.acceptanceChecklistRevision;
  const attachStageId = webhookRun ? null : linkableAgentStage(task, stages)?.id ?? null;
  return {
    task, closed, canClose, closedUpstreams, blockedWaitDetail, stages, unbound, canAttach, projectDefaultTemplateId, project,
    current, run, prior, showReject, paseoUnreachable, workspace, historicalAgent, timeoutActive, autoClosing, agentStage, closeInIntervention,
    interventionAdvance, handoffTarget, mcpDisabled,
    rejectPlain, stageId, visibleApproval, visibleAcceptance, visiblePrimary, action, rawOwnedByStop, mcpOffCopy, showMcpOff,
    waitingOn, items, evidenceWarningVisible, checklistRevision, attachStageId, stop, permissionPending,
  };
}
