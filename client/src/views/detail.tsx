import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { ResourceError, notify, usePending } from "@/components/ui/feedback";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { parseAcceptanceChecklist } from "@shared/acceptance-checklist";
import { selectPendingStage } from "@shared/pending-stage";
import type { AcceptanceAction, AcceptanceChecklistItemDto, ActivityDto, ArtifactDto, AssociationDto, AttachmentDto, CloseTaskResult, CommentDto, ConnectionDto, CurrentWorkspaceDto, DispatchDto, EvidencePackDto, InboxItemDto, ProjectDto, StageRunDto, StageStopReasonDto, TaskCostSummaryDto, TaskDto, TaskLinkDto, TaskStageDto, WorkflowTemplateDto } from "@shared/types";
import type { SetupProposalDto } from "@shared/types";
import type { StageWaitDto } from "@shared/types";
import type { SlotWaitDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField, Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { elapsedMs, formatDuration, formatWhen, newIdempotencyKey, quoteTitle } from "@/lib/format";
import { errorText, taskStatusLabel, workflowLabel } from "@/lib/labels";
import { inboxNext } from "@/lib/inbox-copy";
import { INBOX_LEAVING_ACTIONS } from "@/lib/inbox-session";
import { PriorityMark } from "@/components/priority-mark";
import { ActivityPanel } from "./detail/activity";
import { AcceptanceChecklist, EvidencePack, EvidenceWarning } from "./detail/acceptance";
import { CloseTaskDialog, type ClosePreview } from "./detail/close-task";
import { CostCard } from "./detail/cost-card";
import { FilesPanel } from "./detail/files";
import { LinksPanel } from "./detail/links";
import { TemplateMigration } from "./detail/migration";
import { Pipeline } from "./detail/pipeline";
import { SetupProposalPanel } from "./detail/setup-proposal";
import { PropertiesPanel } from "./detail/properties";
import { detailStatus } from "./detail/status";
import { ShareLinks } from "./detail/share-links";
import { TaskWorktreeFields, taskWorktreeMode, taskWorktreePayload } from "@/components/task-worktree-fields";
import { AttachSessionDialog } from "./detail/attach-session";

type DetailPayload = {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  acceptanceChecklist?: AcceptanceChecklistItemDto[];
  acceptanceChecklistRevision?: number;
  evidencePack?: EvidencePackDto;
  artifacts: ArtifactDto[];
  activity: ActivityDto[];
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  stages: TaskStageDto[];
  archivedStages?: TaskStageDto[];
  runs: StageRunDto[];
  comments: CommentDto[];
  commentStageIds?: string[];
  attachments: AttachmentDto[];
  links: TaskLinkDto[];
  currentWorkspace: CurrentWorkspaceDto | null;
  costSummary: TaskCostSummaryDto | null;
  paseoPermissionPending?: boolean;
  closePreview?: ClosePreview;
  closedUpstreams?: { taskId: string; title: string }[];
  stageWait?: StageWaitDto | null;
  stageStopReason: StageStopReasonDto | null;
  slotWait?: SlotWaitDto | null;
  setupProposal?: SetupProposalDto | null;
};

type Tab = "activity" | "files" | "links" | "props";
export type TaskDetailSnapshot = DetailPayload;

export type InboxDetailBridge = {
  wide: boolean;
  item: InboxItemDto | null;
  handled: boolean;
  departed: boolean;
  index: number | null;
  total: number;
  canPrevious: boolean;
  canNext: boolean;
  decisionsLocked: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onExpand: () => void;
  onInboxAction: (event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean }) => void;
  readCache: (taskId: string) => TaskDetailSnapshot | null;
  writeCache: (taskId: string, payload: TaskDetailSnapshot) => void;
  onFresh: (taskId: string) => void;
  onFreshFailed?: (taskId: string) => void;
  onBindLeaveGuard: (guard: (action: () => void) => void) => void;
  resetScroll: () => void;
};

const APPROVE_STATES: Record<string, true> = {
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  running: true,
};
const REJECT_STATES: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  blocked: true,
  failed: true,
  completed: true,
  waiting_dependencies: true,
};

const workflowNotices: Partial<Record<string, MessageKey>> = {
  start: "workflowStartRequested", approve: "stageApprovalSubmitted", reject: "sendBackSubmitted", accept: "taskAccepted",
  snooze: "stageTimeoutSnoozed",
  cancel: "stageWaitCanceled",
};

const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

const STOP_LABEL: Record<StageStopReasonDto["kind"], MessageKey> = {
  permission: "stopPermission",
  execution_error: "stopExecutionError",
  runtime_collected: "stopRuntimeCollected",
  turn_finished: "stopTurnFinished",
  unrecorded: "stopUnrecorded",
};

type RejectDraft = { taskId: string; stageId: string; expectedRunId: string | null; expectedUnreconciled: boolean; reason: string };

function isAutoClosingFinalAgent(task: TaskDto, current: TaskStageDto | null, last: TaskStageDto | undefined) {
  return current?.id === last?.id && current?.kind === "agent" && current.autoAdvance && current.status !== "delivered"
    && task.status !== "closed" && task.status !== "done" && task.workflowState !== "closed" && task.workflowState !== "completed";
}

function StopReasonBlock({ reason, t }: { reason: StageStopReasonDto; t: Translator }) {
  const assistant = reason.kind === "execution_error" ? reason.message
    : reason.kind === "turn_finished" || reason.kind === "runtime_collected" ? reason.text : null;
  return (
    <div className="stop-reason" data-kind={reason.kind}>
      <strong className="chip" data-stop-label>{t(STOP_LABEL[reason.kind])}</strong>
      {reason.kind === "execution_error" && reason.collected ? <p>{t("stopCollectedNote")}</p> : null}
      {reason.kind === "execution_error" && reason.text ? <Quoted text={reason.text} label={t("stopErrorHeading")} /> : null}
      {reason.kind === "permission" && reason.text ? <Quoted text={reason.text} label={t("stopPermissionHeading")} /> : null}
      {reason.kind === "permission" && !reason.text ? <p>{t("stopPermissionMissing")}</p> : null}
      {assistant ? <Quoted text={assistant} label={t("stopAssistantHeading")} /> : null}
      {(reason.kind === "turn_finished" || reason.kind === "runtime_collected") && !reason.text ? <p>{t("stopMessageMissing")}</p> : null}
      {reason.kind === "unrecorded" ? <p>{t("stopReasonMissing")}</p> : null}
    </div>
  );
}

function Quoted({ label, text }: { label: string; text: string }) {
  const id = useId();
  return (
    <div className="raw-diagnostic">
      <span id={id}>{label}</span>
      <pre className="break" tabIndex={0} role="region" aria-labelledby={id}>{text}</pre>
    </div>
  );
}

export function TaskDetail({
  taskId,
  projects,
  connections,
  templates = [],
  templateResource,
  revision,
  onChanged,
  onClose,
  onOpenTask,
  authRequired = false,
  inbox = null,
}: {
  taskId: string;
  projects: ProjectDto[];
  connections: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  templateResource?: { loaded: boolean; error: DisplayText | null; retry: () => void };
  revision: number;
  onChanged: () => void;
  onClose: () => void;
  onOpenTask: (id: string) => void;
  authRequired?: boolean;
  inbox?: InboxDetailBridge | null;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [data, setData] = useState<DetailPayload | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [tab, setTab] = useState<Tab>("activity");
  const [posting, setPosting] = useState(false);
  const [summary, setSummary] = useState("");
  const [handoffStageId, setHandoffStageId] = useState<string | null>(null);
  const pendingHandoff = useRef<string | null>(null);
  const [rejectDraft, setRejectDraft] = useState<RejectDraft | "stale" | null>(null);
  const [targetStageId, setTargetStageId] = useState("");
  const [key] = useState(newIdempotencyKey);
  const fetchSeq = useRef(0);
  const refreshAbort = useRef<AbortController | null>(null);
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;
  const loadedFor = useRef<string | null>(null);
  const embedRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const draftRef = useRef(rejectDraft);
  draftRef.current = rejectDraft;
  const suppressWorkspace = useRef(false);
  const [workspaceHold, setWorkspaceHold] = useState(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [closeDraft, setCloseDraft] = useState<{ task: TaskDto; preview?: ClosePreview } | null>(null);
  const [attachTarget, setAttachTarget] = useState<TaskStageDto | { templateId: string; worktreeEnabled: boolean | null; worktreeBase: string | null } | null>(null);
  const focusedOnce = useRef(false);
  const outageDescription = useId();
  const diagnosticLabel = useId();

  const refreshDetail = useCallback(async (showError: boolean): Promise<boolean> => {
    refreshAbort.current?.abort();
    const controller = new AbortController();
    refreshAbort.current = controller;
    const seq = ++fetchSeq.current;
    const requestedId = taskId;
    const held = suppressWorkspace.current;
    try {
      const payload = await api.request<DetailPayload>(`/api/tasks/${encodeURIComponent(requestedId)}`, { signal: controller.signal });
      if (fetchSeq.current !== seq) return false;
      const task = payload.task;
      const run = payload.runs.find((item) => item.id === task.currentRunId);
      setRejectDraft((draft) => draft && draft !== "stale" && (
        draft.taskId !== task.id || draft.stageId !== task.currentStageId || draft.expectedRunId !== task.currentRunId
        || draft.expectedUnreconciled !== Boolean(run?.unreconciled)
      ) ? "stale" : draft);
      const target = pendingHandoff.current;
      if (target) {
        // The first GET can fail or be superseded by a poll or revision reload.
        // Let the first winning snapshot settle the successful POST's handoff.
        pendingHandoff.current = null;
        const final = payload.stages.at(-1);
        if (task.currentStageId === target && final?.id === target && isAutoClosingFinalAgent(task, final, final)) {
          setHandoffStageId(target);
          setSummary("");
          setError(null);
        } else {
          setError(task.status === "done" || task.workflowState === "completed" ? null : message("handoffNotConfirmed"));
        }
      } else setHandoffStageId((stageId) => stageId === task.currentStageId ? stageId : null);
      setData(payload);
      inboxRef.current?.writeCache(requestedId, payload);
      inboxRef.current?.onFresh(requestedId);
      if (!held) setWorkspaceHold(false);
      return true;
    } catch (err: unknown) {
      if (controller.signal.aborted) return false;
      if (fetchSeq.current === seq) {
        inboxRef.current?.onFreshFailed?.(requestedId);
        if (pendingHandoff.current) setError(message("stateReloadFailed"));
        else if (showError) setError(errorText(err));
      }
      return false;
    }
  }, [taskId]);

  useLayoutEffect(() => {
    const root = embedRef.current;
    const dock = dockRef.current;
    const bridge = inboxRef.current;
    if (!root || !dock || !bridge || bridge.wide) {
      root?.style.removeProperty("--inbox-dock-height");
      return;
    }
    const apply = () => {
      const height = Math.ceil(dock.getBoundingClientRect().height);
      root.style.setProperty("--inbox-dock-height", `${height}px`);
    };
    apply();
    window.addEventListener("resize", apply);
    if (typeof ResizeObserver === "undefined") return () => window.removeEventListener("resize", apply);
    const observer = new ResizeObserver(apply);
    observer.observe(dock);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [inbox?.wide, data, rejectDraft, closeDraft]);

  useEffect(() => {
    void refreshDetail(true);
    return () => {
      refreshAbort.current?.abort();
      fetchSeq.current += 1;
    };
  }, [refreshDetail, revision]);

  useLayoutEffect(() => {
    if (loadedFor.current === taskId) return;
    const switching = loadedFor.current !== null;
    loadedFor.current = taskId;
    if (switching) {
      setError(null);
      setTab("activity");
      setSummary("");
      setHandoffStageId(null);
      pendingHandoff.current = null;
      setRejectDraft(null);
      setTargetStageId("");
      setCloseDraft(null);
      setAttachTarget(null);
      setPosting(false);
      inboxRef.current?.resetScroll();
    }
    const cached = inboxRef.current?.readCache(taskId) ?? null;
    if (cached?.task.id === taskId) setData(cached);
    else if (switching) setData(null);
  }, [taskId]);

  useEffect(() => {
    if (!inbox) return;
    inbox.onBindLeaveGuard((action) => {
      const draft = draftRef.current;
      if (draft && draft !== "stale" && draft.reason.trim()) setPendingLeave(() => action);
      else action();
    });
    return () => inbox.onBindLeaveGuard((action) => action());
  }, [rejectDraft, inbox]);

  const currentRunStatus = data?.runs.find((item) => item.id === data.task.currentRunId)?.status ?? "";
  const dynamic = currentRunStatus === "starting" || currentRunStatus === "running" || currentRunStatus === "waiting_timer"
    || data?.task.workflowState === "waiting_dependencies";
  useEffect(() => {
    if (!dynamic) return;
    const timer = window.setInterval(() => {
      void refreshDetail(false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [dynamic, refreshDetail]);

  useEffect(() => {
    if (!data || focusedOnce.current) return;
    focusedOnce.current = true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) return;
    backRef.current?.focus();
  }, [data]);

  useEffect(() => {
    if (!data) return;
    const currentStage = data.stages.find((stage) => stage.id === data.task.currentStageId) ?? null;
    const targets = currentStage ? data.stages.filter((stage) => stage.position <= currentStage.position) : [];
    setTargetStageId((selected) => (targets.some((stage) => stage.id === selected) ? selected : (targets[0]?.id ?? "")));
  }, [data]);

  const workflow = usePending();
  const closeOperation = usePending();
  const checkOperation = usePending();
  async function checkItem(itemKey: string, checked: boolean, expectedRevision: number) {
    if (!checkOperation.begin()) return;
    try {
      await api.request(`/api/tasks/${encodeURIComponent(taskId)}/acceptance-checks/${encodeURIComponent(itemKey)}`, {
        method: "PUT", body: JSON.stringify({ checked, expectedRevision }),
      });
      if (!await refreshDetail(false)) notify(message("stateReloadFailed"));
    } catch (err) {
      notify(errorText(err));
      if (err instanceof ApiError && (err.status === 404 || err.status === 409) && !await refreshDetail(false)) {
        notify(message("stateReloadFailed"));
      }
    } finally { checkOperation.end(); }
  }
  async function submitClose(reason: string) {
    if (!closeDraft || !closeOperation.begin()) return;
    pendingHandoff.current = null;
    setError(null);
    try {
      const result = await api.request<CloseTaskResult>(`/api/tasks/${encodeURIComponent(closeDraft.task.id)}/close`, {
        method: "POST", body: JSON.stringify({ reason, expectedRunId: closeDraft.task.currentRunId }),
      });
      fetchSeq.current += 1;
      setData((payload) => payload?.task.id === result.task.id ? {
        ...payload, task: result.task, acceptanceAction: null, currentWorkspace: null, closePreview: result,
        runs: payload.runs.map((run) => result.canceledRunIds.includes(run.id) ? { ...run, status: "canceled", finishedAt: result.task.closedAt } : run),
      } : payload);
      setCloseDraft(null);
      notify(message("taskClosedNotice"));
      await refreshDetail(false);
      onChanged();
      await settleInboxAction("close", true, result.task.id, result.task.title);
    } catch (err) {
      const closed = closeDraft.task;
      setCloseDraft(null);
      const previous = errorText(err);
      const conflict = err instanceof ApiError && err.status === 409;
      if (err instanceof ApiError && err.status === 409) {
        const next = message(await refreshDetail(false) ? "stateReloaded" : "stateReloadFailed");
        setError({ "zh-CN": `${display(previous, "zh-CN")} ${next["zh-CN"]}`, en: `${display(previous, "en")} ${next.en}` });
      } else setError(previous);
      if (conflict) await settleInboxAction("close", false, closed.id, closed.title);
    } finally { closeOperation.end(); }
  }
  async function resetRejectCount() {
    if (!data || !workflow.begin()) return;
    pendingHandoff.current = null;
    setError(null);
    try {
      await api.request(`/api/tasks/${data.task.id}/reject-count/reset`, { method: "POST", body: "{}" });
      notify(message("sendBackCountReset"));
      await refreshDetail(false);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { workflow.end(); }
  }
  async function act(path: string, body?: unknown, handoffTarget?: string) {
    if (!workflow.begin()) return;
    setPosting(true);
    suppressWorkspace.current = true;
    setWorkspaceHold(true);
    fetchSeq.current += 1;
    setError(null);
    setHandoffStageId(null);
    pendingHandoff.current = null;
    let conflict: ApiError | null = null;
    const action = path.split("/").pop() ?? "";
    try {
      await api.request(path, { method: "POST", body: JSON.stringify(body ?? {}) });
      if (handoffTarget) pendingHandoff.current = handoffTarget;
      else notify(message(action === "approve" && autoClosing
        ? "manualStageCompletionSubmitted" : workflowNotices[action] ?? "actionSubmitted"));
      setRejectDraft(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        conflict = err;
        if (action === "reject" && (err.code === "stale_reject_context" || err.code === "stale_run" || err.code === "not_current")) {
          setRejectDraft("stale");
        }
      } else setError(errorText(err));
    } finally { setPosting(false); }
    suppressWorkspace.current = false;
    const refreshed = await refreshDetail(false);
    if (conflict) {
      const previous = conflict.displayText;
      const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
      setError({ "zh-CN": `${display(previous, "zh-CN")} ${next["zh-CN"]}`, en: `${display(previous, "en")} ${next.en}` });
    }
    workflow.end();
    if (!conflict) onChanged();
    const actedId = data?.task.id;
    const actedTitle = data?.task.title ?? "";
    if (actedId) await settleInboxAction(action, !conflict, actedId, actedTitle);
  }

  async function settleInboxAction(action: string, ok: boolean, actedId: string, actedTitle: string) {
    const bridge = inboxRef.current;
    if (!bridge || !INBOX_LEAVING_ACTIONS[action]) return;
    let leftInbox: boolean;
    try {
      const body = await api.request<{ items: InboxItemDto[] }>("/api/inbox");
      leftInbox = !body.items.some((item) => item.taskId === actedId);
    } catch {
      leftInbox = false;
    }
    bridge.onInboxAction({ taskId: actedId, title: actedTitle, action, ok, leftInbox });
  }

  const decisionsLocked = Boolean(inbox?.decisionsLocked);
  const narrowInbox = Boolean(inbox && !inbox.wide);
  const detailClass = inbox ? "detail detail-page inbox-embed" : "detail detail-page page-wrap";
  const leaveDialog = (
    <Dialog
      open={pendingLeave !== null}
      onOpenChange={(open) => { if (!open) setPendingLeave(null); }}
      title={t("inboxDiscardDraftTitle")}
      description={t("inboxDiscardDraftBody")}
    >
      <div className="detail-actions">
        <Button type="button" variant="outline" onClick={() => setPendingLeave(null)}>{t("inboxDiscardDraftStay")}</Button>
        <Button type="button" onClick={() => {
          const action = pendingLeave;
          setPendingLeave(null);
          action?.();
        }}>{t("inboxDiscardDraftConfirm")}</Button>
      </div>
    </Dialog>
  );
  if (!data) return <div ref={embedRef} className={detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={taskId}>
    {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : (
      <div className="chips">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>
      </div>
    )}
    {inbox ? <InboxContext inbox={inbox} /> : null}
    <p className="muted">{error ? display(error, language) : t("loadingTasks")}</p>
    {leaveDialog}
  </div>;
  const task = data.task;
  const closed = task.status === "closed" || task.workflowState === "closed";
  const canClose = !closed && task.status !== "done" && task.workflowState !== "completed";
  const closedUpstreams = !closed ? data.closedUpstreams ?? [] : [];
  const blockedWait = !closed && data.stageWait?.blocked ? data.stageWait : null;
  const blockedWaitDetail = blockedWait
    ? blockedWait.conditions.filter((condition) => condition.blocked).map((condition) =>
      t("stageWaitBlocked", quoteTitle(condition.targetTitle, language))).join(language === "en" ? " " : "")
    : null;
  const stages = data.stages;
  const unbound = !closed && task.status !== "done" && task.workflowState === "idle" && stages.length === 0;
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
  const workspace = workspaceHold || closed ? null : data.currentWorkspace;
  // A timeout reminder must never outrank an outage or a permission block.
  const timeoutActive = Boolean(run?.timeoutEscalatedAt && run.status === "running" && current && !closed
    && task.workflowState === "running" && !run.autoRejectParked && !paseoUnreachable && !data.paseoPermissionPending);
  const approval = data.acceptanceAction?.kind === "approve_final_stage" ? data.acceptanceAction : null;
  const acceptance = data.acceptanceAction?.kind === "accept_task" ? data.acceptanceAction : null;
  const proposalBlocks = data.setupProposal?.status === "pending_confirmation" || data.setupProposal?.status === "partial_failed" || data.setupProposal?.status === "applying";
  const autoClosing = isAutoClosingFinalAgent(task, current, last);
  const handoffTarget = current?.kind === "human_only" && nextPending?.id === last?.id
    && last?.kind === "agent" && last.autoAdvance ? last.id : undefined;
  const connectionId = run?.connectionId ?? current?.connectionId ?? projects.find((project) => project.id === task.projectId)?.defaultConnectionId;
  const matchedConnection = connections.find((connection) => connection.id === connectionId);
  const mcpInjected = matchedConnection ? matchedConnection.injectFolioMcp : null;
  const mcpDisabled = autoClosing && mcpInjected === false;
  const rejectPlain = stages.length === 0 && task.status === "awaiting_review";
  const stageId = approval?.stageId ?? task.currentStageId;
  const primary: MessageKey | null = autoClosing ? null : approval ? "accept"
    : advanceDelivered ? "advanceToNextStage"
    : canAdvance ? (task.workflowState === "waiting_timer" ? "skipWaitAdvance" : "approveAdvance") : null;
  const visibleApproval = proposalBlocks ? null : approval;
  const visibleAcceptance = proposalBlocks ? null : acceptance;
  const visiblePrimary = proposalBlocks ? null : primary;

  const latest = data.runs.filter((item) => item.taskStageId === current?.id).sort((a, b) => b.attempt - a.attempt)[0];
  const stop = data.stageStopReason;
  const permissionPending = stop?.kind === "permission";
  const action = detailStatus({ task, stage: current, run, latest, stageCount: stages.length, primary: visiblePrimary ?? (visibleAcceptance ? "acceptTask" : null),
    sendBack: showReject || rejectPlain, paseoUnreachable, language, t, mcpInjected, slotWait: data.slotWait,
    permissionPending, finalAgent: autoClosing ? { canComplete: Boolean(visibleApproval), mcpDisabled } : null });
  const rawOwnedByStop = stop?.kind === "execution_error" && action.rawRunId != null && action.rawRunId === run?.id;
  const mcpOffCopy = visiblePrimary ? t("awaitingDeliveryMcpOff", t(visiblePrimary)) : t("awaitingDeliveryMcpOffSendBack");
  const showMcpOff = mcpInjected === false && Boolean(stop) && !mcpDisabled && action.detail !== mcpOffCopy;
  const waitingOn = task.workflowState === "waiting_dependencies" ? data.links.filter((link) =>
    link.relation === "blocks" && link.targetTaskId === task.id && link.satisfied === false) : [];
  const items = data.acceptanceChecklist ?? parseAcceptanceChecklist(task.acceptanceCriteria).map((item) => ({
    ...item, checked: false, checkedBy: null, checkedAt: null, latestEvidenceStatus: null,
  }));
  const evidenceWarningVisible = !closed && !paseoUnreachable && Boolean(visiblePrimary || visibleApproval || visibleAcceptance || showReject || rejectPlain);
  const checklistRevision = data.acceptanceChecklistRevision;
  function openRejectDraft(preferCurrent: boolean) {
    if (!current) return;
    if (preferCurrent) setTargetStageId(current.id);
    else if (rejectDraft === "stale") setTargetStageId(prior[0]?.id ?? "");
    setRejectDraft({ taskId: task.id, stageId: current.id, expectedRunId: task.currentRunId, expectedUnreconciled: Boolean(run?.unreconciled), reason: "" });
  }
  return (
    <div ref={embedRef} className={detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={task.id}>
      {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : null}
      {inbox ? <InboxContext inbox={inbox} /> : null}
      <header className="task-detail-heading">
        <div className="chips">
          {inbox ? null : <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>}
          {authRequired ? <ShareLinks taskId={task.id} /> : null}
        </div>
        <h2 className="break">{task.title}</h2>
        <div className="chips task-detail-meta">
          <span className="tiny">{task.projectName}</span>
          <span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span>
          {task.priority && task.priority !== "none" ? <PriorityMark priority={task.priority} /> : null}
          <span className="tiny">{formatWhen(task.updatedAt, language)}</span>
        </div>
      </header>
      {templateResource ? <ResourceError label={t("workflowTemplates")} resource={templateResource} /> : null}
      <div className="task-detail-overview">
        <div className="task-detail-actions">
          <section className="decision-panel" data-stopped={task.workflowState === "failed"} aria-label={t("currentAction")}>
            <div className="decision-status">
              {current && <><span className="decision-caption">{t("stagePosition", current.position + 1, stages.length)}</span><strong>{current.name}</strong></>}
              <h3 className="chip" data-kind={run?.unreconciled ? "needs_check" : permissionPending ? "blocked" : task.workflowState}>{action.label}</h3>
            </div>
            {autoClosing && current && handoffStageId === current.id && <p className="decision-handoff" role="status">{t("humanReviewHandedOff", current.name)}</p>}
            {!timeoutActive && <p className={action.outage ? "note" : undefined} id={action.outage ? outageDescription : undefined} role={action.outage || blockedWaitDetail ? "status" : undefined}>
              {blockedWaitDetail
                ?? (task.workflowState === "waiting_dependencies" && closedUpstreams.length
                  ? t("upstreamClosedHelp", closedUpstreams.map(({ title }) => quoteTitle(title, language)).join(language === "en" ? ", " : "、"))
                  : action.detail)}
            </p>}
            {blockedWaitDetail && <div className="detail-actions">
              <Button type="button" size="sm" disabled={workflow.pending || posting || decisionsLocked}
                onClick={() => act(`/api/tasks/${task.id}/stage-wait/cancel`, { expectedRunId: task.currentRunId })}>
                {t("cancelStageWait")}
              </Button>
            </div>}
            {showMcpOff ? <p>{mcpOffCopy}</p> : null}
            {stop ? <StopReasonBlock reason={stop} t={t} /> : null}
            {timeoutActive && run && current && (
              <div className="timeout-warning" role="alert">
                <strong>{t("stageTimeoutTitle")}</strong>
                <p>{t("stageTimeoutBody",
                  formatDuration(elapsedMs(run.startedAt, run.finishedAt)),
                  current.timeoutSeconds === null ? t("notSpecified") : formatDuration(current.timeoutSeconds * 1000))}</p>
                <p className="tiny">
                  {t("stageTimeoutEscalatedAt", formatWhen(run.timeoutEscalatedAt!, language, "absolute"))}
                  {" · "}{t("runTimeoutCount", run.timeoutEscalationCount)}
                </p>
                <div className="detail-actions">
                  <Button type="button" size="sm" variant="outline" className="timeout-continue" disabled={workflow.pending || posting || decisionsLocked}
                    onClick={() => void act(`/api/tasks/${task.id}/stages/${current.id}/timeout/snooze`, { expectedRunId: run.id })}>
                    {t("stageTimeoutSnooze")}
                  </Button>
                  {showReject ? (
                    <Button type="button" size="sm" variant="outline" aria-expanded={Boolean(rejectDraft)}
                      disabled={workflow.pending || closeOperation.pending || decisionsLocked}
                      onClick={() => rejectDraft && targetStageId === current.id ? setRejectDraft(null) : openRejectDraft(true)}>
                      {t("stageTimeoutReroute")}
                    </Button>
                  ) : null}
                  {workspace ? (
                    <Button size="sm" variant="ghost" asChild>
                      <a href={workspace.url} target="_blank" rel="noreferrer noopener" title={t("openWorkspaceForHost", workspace.connectionName)}>
                        <ExternalLink size={14} aria-hidden="true" />{t("openPaseoWorkspace")}
                      </a>
                    </Button>
                  ) : null}
                </div>
              </div>
            )}
            {mcpDisabled && <p>{t("finalAgentMcpDisabled")}</p>}
            {waitingOn.length > 0 && <ul className="waiting-dependencies" aria-label={action.label}>
              {waitingOn.map((link) => <li key={link.id}>
                <button type="button" className="linkish" onClick={() => onOpenTask(link.peer.id)}>{link.peer.title || link.peer.id}</button>
                <span className="tiny">{[
                  link.peer.workflowState === "idle" ? taskStatusLabel(link.peer.status, language) : workflowLabel(link.peer.workflowState, language),
                  link.peer.currentStageName,
                  link.unlockStageName ? t("unlockAtStageDelivery", link.unlockStageName) : t("unlockedWhenTheTaskCompletes"),
                ].filter(Boolean).join(" · ")}</span>
              </li>)}
            </ul>}
            {data.stageWait && <StageWaitNotice taskId={task.id} expectedRunId={task.currentRunId} wait={data.stageWait} pending={workflow.pending || posting} onCancel={(path, body) => act(path, body)} />}
            {closed && <>
              <p className="tiny">{task.closedBy}{task.closedAt && <> · <time dateTime={task.closedAt}>{formatWhen(task.closedAt, language, "absolute")}</time></>}</p>
              <p className="closure-reason"><strong>{t("closeTaskReason")}</strong>{"\n"}{task.closeReason}</p>
              {data.closePreview?.remoteNotice.workspaceArchiveOnClose ? <p className="note">{t("closedWorkspaceNotice")}</p>
                : data.closePreview?.remoteNotice.hadActiveAgent && <div className="note">
                  <p>{t("closedRemoteWarning")}</p>
                  <p className="tiny break">{[data.closePreview.remoteNotice.hostName, data.closePreview.remoteNotice.agentId].filter(Boolean).join(" · ")}</p>
                </div>}
            </>}
            {action.next && !timeoutActive && <p className="decision-next">{action.next}</p>}
            {!closed && stages.length === 0 && task.nextAction && <p className="break">{task.nextAction}</p>}
            {posting && <p role="status">{t("submitting")}</p>}
            {error && <p className="note bad" role="alert">{display(error, language)}</p>}
            {rejectDraft === "stale" && <p className="note" role="status">{t("sendBackDraftCleared")}</p>}
            {evidenceWarningVisible && data.evidencePack && <EvidenceWarning pack={data.evidencePack} items={items} />}
            <div ref={dockRef} className={inbox ? "inbox-decision-dock" : undefined}>
            {decisionsLocked ? <p className="tiny" role="status">{t("inboxDecisionHold")}</p> : null}
            {!closed && <fieldset disabled={workflow.pending || closeOperation.pending || decisionsLocked} aria-busy={workflow.pending || decisionsLocked} className="workflow-controls">
              <WorkflowBar
                key={autoClosing ? `${task.currentStageId}:${task.currentRunId}:${paseoUnreachable}` : "standard"}
                task={task}
                stageCount={stages.length}
                unbound={unbound}
                templates={templates}
                templatesReady={templateResource ? templateResource.loaded && !templateResource.error : true}
                projectDefaultTemplateId={projectDefaultTemplateId}
                project={project}
                stages={stages}
                primary={visiblePrimary}
                stageId={stageId}
                approval={visibleApproval}
                acceptance={visibleAcceptance}
                autoClosing={autoClosing}
                handoffTarget={handoffTarget}
                showReject={showReject}
                rejectPlain={rejectPlain}
                paseoUnreachable={paseoUnreachable}
                outageDescription={outageDescription}
                summary={summary}
                onSummary={setSummary}
                rejectDraft={rejectDraft === "stale" ? null : rejectDraft}
                onRejectOpen={() => openRejectDraft(false)}
                onRejectClose={() => setRejectDraft(null)}
                prior={prior}
                targetStageId={targetStageId || current?.id || ""}
                onTarget={setTargetStageId}
                onReason={(reason) => setRejectDraft((draft) => draft && draft !== "stale" ? { ...draft, reason } : draft)}
                onAct={act}
                onIdleAttach={canAttach && unbound ? (templateId, worktree) => setAttachTarget({ templateId, ...worktree }) : undefined}
              />
            </fieldset>}
            {canClose && <div className="detail-actions inbox-close-row"><Button ref={closeRef} type="button" variant="outline" size="sm"
              disabled={workflow.pending || closeOperation.pending || decisionsLocked} onClick={() => setCloseDraft({ task, preview: data.closePreview })}>{t("closeTask")}</Button></div>}
            </div>
            {action.raw && !rawOwnedByStop && <div className="raw-diagnostic">
              <span id={diagnosticLabel}>{t("detailRawError")}</span>
              <pre className="break" tabIndex={0} role="region" aria-labelledby={diagnosticLabel}>{action.raw}</pre>
            </div>}
          </section>
          {workspace && !timeoutActive ? (
            <div className="chips workspace-link">
              <Button variant="outline" size="sm" asChild>
                <a
                  href={workspace.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  title={t("openWorkspaceForHost", workspace.connectionName)}
                >
                  <ExternalLink size={14} aria-hidden="true" />{t("openPaseoWorkspace")}</a>
              </Button>
              <span className="tiny workspace-host">{workspace.connectionName}</span>
            </div>
          ) : null}
        {data.setupProposal ? <SetupProposalPanel key={`${data.setupProposal.id}:${data.setupProposal.revision}`} taskId={task.id} expectedRunId={task.currentRunId} proposal={data.setupProposal}
          disabled={decisionsLocked || workflow.pending || posting || closeOperation.pending}
          onDone={async (advanced) => {
            await refreshDetail(false);
            onChanged();
            if (advanced) await settleInboxAction("approve", true, task.id, task.title);
          }} /> : null}
        </div>
        {(task.description.trim() || items.length > 0) && <div className="task-detail-body">
          {task.description.trim() && <div><h3>{t("description")}</h3><p className="break">{task.description}</p></div>}
          <AcceptanceChecklist items={items} readOnly={closed || checklistRevision === undefined}
            pending={checkOperation.pending || workflow.pending || closeOperation.pending}
            onCheck={(itemKey, checked) => { if (checklistRevision !== undefined) void checkItem(itemKey, checked, checklistRevision); }} />
        </div>}
      </div>
      {closeDraft && <CloseTaskDialog task={closeDraft.task} preview={closeDraft.preview} pending={closeOperation.pending}
        onCancel={() => setCloseDraft(null)} onConfirm={(reason) => void submitClose(reason)}
        onFocusReturn={() => (closeRef.current ?? backRef.current)?.focus()} />}
      {attachTarget ? <AttachSessionDialog open connections={connections} onOpenChange={(next) => { if (!next) setAttachTarget(null); }}
        preset={"templateId" in attachTarget
          ? { mode: "idle", task, templates, projectDefaultTemplateId, selectedTemplateId: attachTarget.templateId, worktree: { worktreeEnabled: attachTarget.worktreeEnabled, worktreeBase: attachTarget.worktreeBase } }
          : { mode: "stage", task, stage: attachTarget, stages }}
        onDone={() => {
          notify(message("attachDone"));
          setAttachTarget(null);
          void refreshDetail(false);
          onChanged();
        }} /> : null}
      {task.externalRef || task.externalUrl ? (
        <section className="panel flat">
          <h3>{t("externalSource")}</h3>
          <div className="chips">
            {task.externalRef ? <span className="chip">{task.externalRef}</span> : null}
            {task.externalUrl ? <a href={task.externalUrl} target="_blank" rel="noreferrer noopener">{t("openExternalLink")}</a> : null}
          </div>
        </section>
      ) : null}
      {data.evidencePack && <EvidencePack pack={data.evidencePack} taskId={task.id} items={items}
        showRecheck={!closed && task.status !== "done" && task.workflowState !== "completed"}
        runs={data.runs} stages={[...stages, ...data.archivedStages ?? []]} artifacts={data.artifacts} attachments={data.attachments} />}
      <CostCard summary={data.costSummary} currentRunId={task.currentRunId} />
      <Pipeline
        stages={stages}
        reuseStageAgent={task.reuseStageAgent}
        readOnly={closed}
        migrationAction={!closed && task.templateId && stages.length > 0 ? (
          <TemplateMigration key={task.id} taskId={task.id} disabled={workflow.pending || posting}
            onMigrated={async () => { await refreshDetail(false); onChanged(); }} />
        ) : null}
        customWorkflow={stages.length > 0 && task.templateId == null}
        archivedStages={data.archivedStages}
        runs={data.runs}
        currentStageId={task.currentStageId}
        currentRunId={task.currentRunId}
        featuredErrorRunId={action.rawRunId}
        autoRejectCount={task.autoRejectCount}
        maxRejects={task.maxRejects}
        onResetRejectCount={resetRejectCount}
        resetPending={workflow.pending}
        onSavePolicy={async (stageId, body) => {
          await api.request(`/api/tasks/${task.id}/stages/${stageId}`, { method: "PATCH", body: JSON.stringify(body) });
          onChanged();
        }}
        onAttachStage={canAttach ? setAttachTarget : undefined}
        attachStageId={linkableAgentStage(task, stages)?.id ?? null}
        currentLabel={action.label}
      />
      <div className="tabs task-detail-tabs" role="tablist" aria-label={t("taskSections")}>
        <button type="button" role="tab" aria-selected={tab === "activity"} onClick={() => setTab("activity")}>{t("activityComments")}</button>
        <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>{t("attachmentsArtifacts")}</button>
        <button type="button" role="tab" aria-selected={tab === "links"} onClick={() => setTab("links")}>{data.links.length ? t("linksWithCount", data.links.length) : t("links")}</button>
        <button type="button" role="tab" aria-selected={tab === "props"} onClick={() => setTab("props")}>{t("properties")}</button>
      </div>
      <div key={tab} className="view-entry">
        {tab === "activity" ? <ActivityPanel key={task.id} taskId={task.id} comments={data.comments} activity={data.activity} stages={data.stages} commentStageIds={data.commentStageIds} readOnly={closed} onChanged={onChanged} /> : null}
        {tab === "files" ? <FilesPanel taskId={task.id} attachments={data.attachments} artifacts={data.artifacts} readOnly={closed} onChanged={onChanged} /> : null}
        {tab === "links" ? <LinksPanel taskId={task.id} links={data.links} stages={stages} closedUpstreamIds={closedUpstreams.map(({ taskId }) => taskId)} onOpen={onOpenTask}
          onChanged={async () => { await refreshDetail(false); onChanged(); }} /> : null}
        {tab === "props" ? (
          <PropertiesPanel
            task={task}
            stages={stages}
            projects={projects}
            connections={connections}
            templates={templates}
            templatesReady={templateResource?.loaded ?? true}
            associations={data.associations}
            dispatches={data.dispatches}
            idempotencyKey={key}
            onChanged={onChanged}
          />
        ) : null}
      </div>
      {leaveDialog}
    </div>
  );
}

function InboxChrome({ inbox, onClose, backRef }: { inbox: InboxDetailBridge; onClose: () => void; backRef: { current: HTMLButtonElement | null } }) {
  const t = useTranslator();
  return (
    <div className="inbox-chrome">
      <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t(inbox.wide ? "inboxClosePanel" : "inboxBackToList")}</Button>
      {inbox.index ? <span className="inbox-position">{t("inboxPosition", inbox.index, inbox.total)}</span> : null}
      <Button type="button" size="sm" variant="outline" disabled={!inbox.canPrevious} onClick={inbox.onPrevious}>{t("inboxPrevious")}</Button>
      <Button type="button" size="sm" variant="outline" disabled={!inbox.canNext} onClick={inbox.onNext}>{t("inboxNextItem")}</Button>
      {inbox.wide ? <Button type="button" size="sm" variant="outline" onClick={inbox.onExpand}>{t("inboxExpand")}</Button> : null}
    </div>
  );
}

function InboxContext({ inbox }: { inbox: InboxDetailBridge }) {
  const t = useTranslator();
  const language = useLanguage();
  const item = inbox.item;
  if (inbox.handled) return <p className="inbox-context" role="status">{t("inboxHandled")}{item ? ` · ${item.title}` : ""}</p>;
  if (inbox.departed || !item) return <p className="inbox-context" role="status">{t("inboxNoLongerPending")}</p>;
  return (
    <div className="inbox-context" role="status">
      <p className="console-label">{t("inboxWhyWaiting")}</p>
      <p>{item.detailByLanguage?.[language] ?? item.detail}</p>
      <p className="inbox-next">{t("inboxNextStep", t(inboxNext[item.reason]))}</p>
    </div>
  );
}

function WorkflowBar({
  task,
  stageCount,
  unbound,
  templates,
  templatesReady,
  projectDefaultTemplateId,
  project,
  stages,
  primary,
  stageId,
  approval,
  acceptance,
  autoClosing,
  handoffTarget,
  showReject,
  rejectPlain,
  paseoUnreachable,
  outageDescription,
  summary,
  onSummary,
  rejectDraft,
  onRejectOpen,
  onRejectClose,
  prior,
  targetStageId,
  onTarget,
  onReason,
  onAct,
  onIdleAttach,
}: {
  task: TaskDto;
  stageCount: number;
  unbound: boolean;
  templates: WorkflowTemplateDto[];
  templatesReady: boolean;
  projectDefaultTemplateId: string | null;
  project: ProjectDto | undefined;
  stages: TaskStageDto[];
  primary: MessageKey | null;
  stageId: string | null;
  approval: Extract<AcceptanceAction, { kind: "approve_final_stage" }> | null;
  acceptance: Extract<AcceptanceAction, { kind: "accept_task" }> | null;
  autoClosing: boolean;
  handoffTarget?: string;
  showReject: boolean;
  rejectPlain: boolean;
  paseoUnreachable: boolean;
  outageDescription: string;
  summary: string;
  onSummary: (value: string) => void;
  rejectDraft: RejectDraft | null;
  onRejectOpen: () => void;
  onRejectClose: () => void;
  prior: TaskStageDto[];
  targetStageId: string;
  onTarget: (value: string) => void;
  onReason: (value: string) => void;
  onAct: (path: string, body?: unknown, handoffTarget?: string) => Promise<void>;
  onIdleAttach?: (templateId: string, worktree: { worktreeEnabled: boolean | null; worktreeBase: string | null }) => void;
}) {
  const t = useTranslator();
  const [interventionOpen, setInterventionOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualSummary, setManualSummary] = useState("");
  const [templateChoice, setTemplateChoice] = useState<string | null>(null);
  const [worktreeMode, setWorktreeMode] = useState(taskWorktreeMode(task.worktreeEnabled));
  const [worktreeBase, setWorktreeBase] = useState(task.worktreeBase ?? "");
  const interventionId = useId();
  const manualRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const state = task.workflowState;
  const templateIds = new Set(templates.map((item) => item.id));
  const preferredTemplateId = task.templateId && templateIds.has(task.templateId) ? task.templateId
    : !task.templateId && projectDefaultTemplateId && templateIds.has(projectDefaultTemplateId) ? projectDefaultTemplateId
    : "";
  const selectedTemplateId = templateChoice ?? preferredTemplateId;
  const deletedPreference = templatesReady && Boolean(task.templateId) && !templateIds.has(task.templateId!);
  const [candidateIndex, setCandidateIndex] = useState<number | null>(null);
  const candidateStage = prior.find((stage) => stage.id === targetStageId);
  const candidateChoices = candidateStage && candidateStage.id === task.currentStageId && candidateStage.kind === "agent"
    ? candidateStage.modelCandidates : [];
  const chosenCandidate = candidateIndex !== null && candidateChoices[candidateIndex] ? candidateIndex : null;
  const draftOpen = Boolean(rejectDraft);
  const draftRunId = rejectDraft?.expectedRunId;
  const worktreeBody = taskWorktreePayload(worktreeMode, worktreeBase);
  const worktreeFields = (
    <TaskWorktreeFields
      project={project}
      templates={templates}
      templateId={unbound ? selectedTemplateId : task.templateId ?? ""}
      stages={unbound ? undefined : stages}
      mode={worktreeMode}
      base={worktreeBase}
      onMode={setWorktreeMode}
      onBase={setWorktreeBase}
    />
  );
  useEffect(() => { setCandidateIndex(null); }, [draftOpen, draftRunId]);
  useEffect(() => {
    setWorktreeMode(taskWorktreeMode(task.worktreeEnabled));
    setWorktreeBase(task.worktreeBase ?? "");
  }, [task.id, task.worktreeEnabled, task.worktreeBase]);
  useEffect(() => {
    // The timeout banner can open the shared send-back draft directly.
    if (rejectDraft) setInterventionOpen(true);
  }, [rejectDraft]);
  return (
    <section className="section">
      {unbound ? (
        <div className="form-grid start-workflow">
          {deletedPreference && !templateIds.has(selectedTemplateId) ? <p className="note bad" role="status">{t("templatePreferenceDeleted")}</p> : null}
          <Field label={t("workflowTemplate")}>
            <select name="templateId" aria-label={t("workflowTemplate")} value={selectedTemplateId} onChange={(event) => setTemplateChoice(event.target.value)}>
              <option value="">{t("selectWorkflowTemplate")}</option>
              {deletedPreference && task.templateId ? <option value={task.templateId} disabled>{t("deletedTemplateOption")}</option> : null}
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}{item.id === projectDefaultTemplateId ? t("projectDefault") : ""}</option>)}
            </select>
          </Field>
          <div className="detail-actions">
            <Button type="button" disabled={!templatesReady || !templateIds.has(selectedTemplateId)}
              onClick={() => void onAct(`/api/tasks/${task.id}/start`, { templateId: selectedTemplateId, ...worktreeBody })}>{t("startWorkflow")}</Button>
            {onIdleAttach && firstTemplateStage(templates, selectedTemplateId)?.kind === "agent" ? <Button type="button" variant="outline" disabled={!templatesReady || !templateIds.has(selectedTemplateId)} onClick={() => onIdleAttach(selectedTemplateId, worktreeBody)}>{t("linkFreeSessionToStage")}</Button> : null}
          </div>
          {worktreeFields}
        </div>
      ) : state === "idle" && stageCount > 0 ? (
        <div className="form-grid start-workflow">
          <div className="detail-actions bound-start">
            <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/start`, worktreeBody)}>{t("startWorkflow")}</Button>
          </div>
          {worktreeFields}
        </div>
      ) : null}
      {paseoUnreachable ? (
        <div className="detail-actions unavailable-actions" role="group" aria-label={t("actionsUnavailableWhileDisconnected")} aria-describedby={outageDescription}>
          {autoClosing ? <Button type="button" variant="outline" disabled>{t("workflowIntervention")}</Button> : <>
            <Button type="button" variant="outline" disabled>{t("approveAdvance")}</Button>
            <Button type="button" variant="outline" disabled>{t("accept")}</Button>
            <Button type="button" variant="outline" disabled>{t("sendBack")}</Button>
          </>}
        </div>
      ) : autoClosing ? (approval || showReject) && (
        <>
          <Button type="button" variant="outline" aria-expanded={interventionOpen} aria-controls={interventionId} onClick={() => {
            if (interventionOpen) {
              setManualOpen(false);
              setManualSummary("");
              if (rejectDraft) onRejectClose();
            }
            setInterventionOpen(!interventionOpen);
          }}>{t("workflowIntervention")}</Button>
          {interventionOpen && <div id={interventionId} className="workflow-intervention">
            <div className="detail-actions">
              {approval && <Button ref={manualRef} type="button" variant="outline" aria-expanded={manualOpen} onClick={() => {
                if (rejectDraft) onRejectClose();
                setManualOpen(!manualOpen);
              }}>{t("manualStageCompletion")}</Button>}
              {showReject && <Button ref={rejectRef} type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={() => {
                setManualOpen(false);
                if (rejectDraft) onRejectClose();
                else onRejectOpen();
              }}>{t("sendBack")}</Button>}
            </div>
            {approval && manualOpen && <form className="form-grid" onSubmit={(event) => {
              event.preventDefault();
              void onAct(`/api/tasks/${task.id}/stages/${approval.stageId}/approve`, { summary: manualSummary, expectedRunId: approval.expectedRunId });
            }}>
              <p>{t("manualStageCompletionHelp")}</p>
              <Field label={t("manualDeliveryNote")}>
                <textarea rows={2} className="workflow-summary" value={manualSummary} onChange={(event) => setManualSummary(event.target.value)} />
              </Field>
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={() => {
                  setManualOpen(false);
                  setManualSummary("");
                  manualRef.current?.focus();
                }}>{t("cancel")}</Button>
                <Button type="submit">{t("confirmManualStageCompletion")}</Button>
              </div>
            </form>}
          </div>}
        </>
      ) : (primary || showReject) ? (
        <div className="form-grid">
          {primary ? (
            <Field label={t("deliveryOrAcceptanceNote")}>
              <textarea rows={2} className="workflow-summary" value={summary} onChange={(event) => onSummary(event.target.value)} />
            </Field>
          ) : null}
          <div className="detail-actions">
            {primary && stageId ? (
              <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                summary,
                expectedRunId: approval ? approval.expectedRunId : task.currentRunId,
              }, primary === "approveAdvance" ? handoffTarget : undefined)}>{t(primary)}</Button>
            ) : null}
            {showReject ? (
              <Button type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={rejectDraft ? onRejectClose : onRejectOpen}>{t("sendBack")}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!paseoUnreachable && showReject && rejectDraft && (!autoClosing || interventionOpen) ? (
        <form className="form-grid reject-form" onSubmit={(event) => {
          event.preventDefault();
          const effectiveTarget = prior.find((stage) => stage.id === targetStageId)?.id;
          if (!effectiveTarget) return;
          void onAct(`/api/tasks/${rejectDraft.taskId}/stages/${rejectDraft.stageId}/reject`, {
            targetStageId: effectiveTarget,
            reason: rejectDraft.reason,
            expectedRunId: rejectDraft.expectedRunId,
            expectedUnreconciled: rejectDraft.expectedUnreconciled,
            ...(chosenCandidate === null ? {} : { candidateIndex: chosenCandidate }),
          });
        }}>
          <Field label={t("sendBackTo")}>
            <select value={prior.some((stage) => stage.id === targetStageId) ? targetStageId : ""} onChange={(event) => {
              onTarget(event.target.value);
              setCandidateIndex(null);
            }}>
              {prior.map((stage) => <option key={stage.id} value={stage.id}>{stage.position + 1}. {stage.name}</option>)}
            </select>
          </Field>
          {candidateChoices.length > 1 ? (
            <Field label={t("stageTimeoutCandidate")}>
              <select value={chosenCandidate ?? ""} onChange={(event) => setCandidateIndex(event.target.value === "" ? null : Number(event.target.value))}>
                {candidateChoices.map((candidate, index) => (
                  <option key={`${candidate.provider}-${index}`} value={index === 0 ? "" : index}>
                    {index === 0 ? t("stageTimeoutCandidateDefault", candidate.provider) : t("stageTimeoutCandidateOption", index + 1, candidate.provider)}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <ConstraintField label={t("sendBackReason")}><textarea required value={rejectDraft.reason} onChange={(event) => onReason(event.target.value)} /></ConstraintField>
          <div className="detail-actions">
            <Button type="button" variant="outline" onClick={() => { onRejectClose(); rejectRef.current?.focus(); }}>{t("cancel")}</Button>
            <Button type="submit" variant="danger">{t("confirmSendBack")}</Button>
          </div>
        </form>
      ) : null}
      {!paseoUnreachable && (acceptance || rejectPlain) ? (
        <div className="detail-actions">
          {acceptance ? <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/accept`, { expectedRunId: acceptance.expectedRunId })}>{t("acceptTask")}</Button> : null}
          {rejectPlain ? <Button type="button" variant="outline" onClick={() => {
            const note = window.prompt(t("explainWhatIsStillMissing"));
            if (note) void onAct(`/api/tasks/${task.id}/reject`, { note });
          }}>{t("returnForChanges")}</Button> : null}
        </div>
      ) : null}
    </section>
  );
}

function linkableAgentStage(task: TaskDto, stages: TaskStageDto[]): TaskStageDto | null {
  if (task.workflowState !== "idle" && task.workflowState !== "waiting_slot" && task.workflowState !== "failed") return null;
  const target = selectPendingStage(task.currentStageId, stages);
  return target?.kind === "agent" ? target : null;
}

function firstTemplateStage(templates: WorkflowTemplateDto[], templateId: string) {
  return templates.find((template) => template.id === templateId)?.stages.slice().sort((left, right) => left.position - right.position)[0];
}

const STAGE_WAIT_EVENT: Record<StageWaitDto["conditions"][number]["eventType"], MessageKey> = {
  "stage.delivered": "stageWaitDelivered",
  "stage.entered": "stageWaitEntered",
  "stage.rejected": "stageWaitRejected",
  "task.done": "stageWaitDone",
  "task.closed": "stageWaitClosed",
};

function StageWaitNotice({ taskId, expectedRunId, wait, pending, onCancel }: {
  taskId: string;
  expectedRunId: string | null;
  wait: StageWaitDto;
  pending: boolean;
  onCancel: (path: string, body: { expectedRunId: string | null }) => void;
}) {
  const t = useTranslator();
  const open = wait.conditions.filter((condition) => !condition.blocked);
  if (wait.blocked && !wait.reason && open.length === 0) return null;
  return <div className="stage-wait" role="status">
    {(wait.reason || !wait.blocked) && <p>{wait.reason || t("stageWaitActive")}</p>}
    {open.length > 0 && <ul className="waiting-dependencies">
      {open.map((condition) => <li key={`${condition.targetTaskId}:${condition.targetStageId ?? ""}:${condition.eventType}`}>
        {t("stageWaitTarget", condition.targetTitle, t(STAGE_WAIT_EVENT[condition.eventType]))}
        {condition.stageName ? <span className="tiny"> · {condition.stageName}</span> : null}
      </li>)}
    </ul>}
    {!wait.blocked && <div className="detail-actions">
      <Button type="button" size="sm" variant="outline" disabled={pending}
        onClick={() => onCancel(`/api/tasks/${taskId}/stage-wait/cancel`, { expectedRunId })}>
        {t("cancelStageWait")}
      </Button>
    </div>}
  </div>;
}
