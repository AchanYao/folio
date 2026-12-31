import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import type { CommentEntityRefDto } from "@shared/dto/collaboration";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskTypeDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { CommentEntityRefKind } from "@shared/vocab";
import { PriorityMark } from "@/components/priority-mark";
import { Button } from "@/components/ui/button";
import { ResourceError, notify } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { useMinWidth } from "@/lib/use-min-width";
import { AcceptanceChecklist, EvidencePack } from "./detail/acceptance";
import { ActivityPanel } from "./detail/activity";
import { AttachmentLightbox, type LightboxOpenRequest } from "./detail/attachment-lightbox";
import { AttachSessionDialog } from "./detail/attach-session";
import { buildAnnotationStatsByAttachment } from "./detail/comment-attachments-view";
import { CloseTaskDialog } from "./detail/close-task";
import { CostCard } from "./detail/cost-card";
import { DecisionPanel } from "./detail/decision-panel";
import { buildDetailView } from "./detail/detail-view";
import { FilesPanel } from "./detail/files";
import { HtmlPreviewDialog } from "./detail/html-preview-dialog";
import { boardReviewRoundKey } from "@/features/board/review-queue";
import type { BoardReviewBridge } from "@/features/board/use-board-review";
import { inboxItemFingerprint } from "@/lib/inbox-session";
import { InboxChrome, InboxContext, InboxLeaveDialog, ReviewChrome, ReviewContext } from "./detail/inbox-chrome";
import { childProgressBreakdown, LinksPanel } from "./detail/links";
import { TemplateMigration } from "./detail/migration";
import { Pipeline } from "./detail/pipeline";
import { PropertiesPanel } from "./detail/properties";
import { ReviewBriefHistory } from "./detail/review-brief-history";
import { ReviewBriefPanel, ReviewBriefReceiptBanner, type BriefReceiptBanner } from "./detail/review-brief-panel";
import { SetupProposalPanel } from "./detail/setup-proposal";
import { ShareLinksDialog, ShareLinksTrigger, useShareLinks } from "./detail/share-links";
import type { InboxDetailBridge } from "./detail/types";
import { useTaskDetail } from "./detail/use-task-detail";
import { useStageChat } from "./detail/sheet/use-stage-chat";

export type { InboxDetailBridge, TaskDetailSnapshot } from "./detail/types";

export function TaskDetail({
  taskId,
  projects,
  taskTypes = [],
  connections,
  templates = [],
  templateResource,
  revision,
  onChanged,
  onClose,
  onOpenTask,
  onOpenAgents,
  authRequired = false,
  inbox = null,
  reviewQueue = null,
  dispatchEnabled = true,
  visible = true,
  sseLive = false,
  refreshTick = 0,
  onNeedFullConnections,
  onBindLeaveGuard,
  onBindFocusComment,
}: {
  taskId: string;
  projects: ProjectDto[];
  taskTypes?: TaskTypeDto[];
  connections: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  templateResource?: { loaded: boolean; error: DisplayText | null; retry: () => void };
  revision: number;
  onChanged: () => void;
  onClose: () => void;
  onOpenTask: (id: string) => void;
  onOpenAgents?: () => void;
  authRequired?: boolean;
  inbox?: InboxDetailBridge | null;
  reviewQueue?: BoardReviewBridge | null;
  dispatchEnabled?: boolean;
  visible?: boolean;
  sseLive?: boolean;
  refreshTick?: number;
  onNeedFullConnections?: (needed: boolean) => void;
  onBindLeaveGuard?: (guard: (action: () => void) => void) => void;
  onBindFocusComment?: (fn: (() => void) | null) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const activeReview = inbox ? null : reviewQueue;
  const detail = useTaskDetail({ taskId, revision, inbox, reviewQueue: activeReview, onBindLeaveGuard, onChanged, visible, sseLive, refreshTick });
  const [composerHost, setComposerHost] = useState<HTMLDivElement | null>(null);
  const [commentFocusTick, setCommentFocusTick] = useState(0);
  const [entityFocus, setEntityFocus] = useState<{ kind: CommentEntityRefKind; id: string; tick: number } | null>(null);
  const [lightbox, setLightbox] = useState<LightboxOpenRequest | null>(null);
  const [htmlPreviewId, setHtmlPreviewId] = useState<string | null>(null);
  const [goneAttachmentIds, setGoneAttachmentIds] = useState<Set<string>>(() => new Set());
  const [jumpComment, setJumpComment] = useState<{ commentId: string; tick: number } | null>(null);
  const [briefReceipt, setBriefReceipt] = useState<BriefReceiptBanner | null>(null);
  const [briefConflict, setBriefConflict] = useState<{ taskId: string; text: DisplayText } | null>(null);
  const panelBriefDirtyRef = useRef(false);
  const historyBriefDirtyRef = useRef(false);
  const entityFocusTimer = useRef<number | null>(null);
  const entityFocusTickRef = useRef(0);
  const jumpCommentTickRef = useRef(0);
  const confirmedLeaveRef = useRef(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const wideChrome = useMinWidth(641);
  const outageDescription = useId();
  const diagnosticLabel = useId();
  const {
    data, error, visit, isCurrentVisit, tab, setTab, posting, summary, setSummary, handoffStageId, rejectDraft, setRejectDraft,
    targetStageId, setTargetStageId, idempotencyKey, embedRef, dockRef, pendingLeave, setPendingLeave,
    leaveReturnFocusRef, guardAction, setActivityDirty, setPropertiesDirty, setBriefDirty,
    workspaceHold, backRef, closeRef, closeDraft, setCloseDraft, attachTarget, setAttachTarget,
    workflow, closeOperation, checkOperation, refreshDetail, checkItem, submitClose, resetRejectCount,
    act, settleQueueAction,
  } = detail;
  const shareReady = Boolean(data && data.task.id === taskId);
  const share = useShareLinks(taskId, shareReady);
  const sheetChat = useStageChat({
    taskId,
    runs: data?.runs ?? [],
    stages: data?.stages ?? [],
    comments: data?.comments ?? [],
    currentRunId: data?.task.currentRunId ?? null,
    currentStageId: data?.task.currentStageId ?? null,
    closed: Boolean(data && (data.task.status === "closed" || data.task.workflowState === "closed")),
    visible,
  });
  const isClosed = Boolean(data && (data.task.status === "closed" || data.task.workflowState === "closed"));
  const needsFullConnections = Boolean(attachTarget) || Boolean(data && tab === "props" && data.stages.length === 0);
  useEffect(() => {
    if (!onNeedFullConnections) return;
    onNeedFullConnections(needsFullConnections);
    return () => onNeedFullConnections(false);
  }, [onNeedFullConnections, needsFullConnections]);
  useEffect(() => () => {
    if (entityFocusTimer.current !== null) window.clearTimeout(entityFocusTimer.current);
  }, []);
  useEffect(() => {
    setEntityFocus(null);
    setLightbox(null);
    setHtmlPreviewId(null);
    setGoneAttachmentIds(new Set());
    setJumpComment(null);
    setBriefReceipt(null);
    setBriefConflict(null);
    panelBriefDirtyRef.current = false;
    historyBriefDirtyRef.current = false;
    if (entityFocusTimer.current !== null) {
      window.clearTimeout(entityFocusTimer.current);
      entityFocusTimer.current = null;
    }
  }, [taskId]);
  const handlePanelBriefDirty = useCallback((dirty: boolean) => {
    panelBriefDirtyRef.current = dirty;
    setBriefDirty(panelBriefDirtyRef.current || historyBriefDirtyRef.current);
  }, [setBriefDirty]);
  const handleHistoryBriefDirty = useCallback((dirty: boolean) => {
    historyBriefDirtyRef.current = dirty;
    setBriefDirty(panelBriefDirtyRef.current || historyBriefDirtyRef.current);
  }, [setBriefDirty]);
  const handleBriefReceipt = useCallback((next: BriefReceiptBanner | null) => {
    setBriefConflict(null);
    setBriefReceipt(next);
  }, []);
  const markAttachmentGone = useCallback((id: string) => {
    setGoneAttachmentIds((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }, []);
  const annotationStatsByAttachment = useMemo(
    () => buildAnnotationStatsByAttachment(data?.comments ?? []),
    [data?.comments],
  );
  function triggerEntityFocus(kind: CommentEntityRefKind, id: string) {
    const tick = ++entityFocusTickRef.current;
    setEntityFocus({ kind, id, tick });
    if (entityFocusTimer.current !== null) window.clearTimeout(entityFocusTimer.current);
    entityFocusTimer.current = window.setTimeout(() => setEntityFocus(null), 2400);
  }
  function navigateEntity(ref: CommentEntityRefDto) {
    if (ref.kind === "attachment" || ref.kind === "artifact") {
      if (tab === "files") {
        triggerEntityFocus(ref.kind, ref.id);
      } else {
        guardAction(() => {
          setTab("files");
          triggerEntityFocus(ref.kind, ref.id);
        });
      }
      return;
    }
    triggerEntityFocus(ref.kind, ref.id);
  }
  function jumpToComment(commentId: string) {
    const trigger = () => {
      const tick = ++jumpCommentTickRef.current;
      setJumpComment({ commentId, tick });
    };
    if (tab === "activity") {
      trigger();
    } else {
      guardAction(() => {
        setTab("activity");
        trigger();
      });
    }
  }
  useEffect(() => {
    if (!onBindFocusComment) return;
    if (!data || isClosed) {
      onBindFocusComment(null);
      return;
    }
    onBindFocusComment(() => {
      if (tab === "activity") {
        setCommentFocusTick((value) => value + 1);
      } else {
        guardAction(() => {
          setTab("activity");
          setCommentFocusTick((value) => value + 1);
        });
      }
    });
    return () => onBindFocusComment(null);
  }, [onBindFocusComment, data, isClosed, tab, guardAction, setTab]);
  const decisionsLocked = Boolean(inbox?.decisionsLocked || activeReview?.decisionsLocked);
  const narrowInbox = Boolean(inbox && !inbox.wide);
  const hasChrome = Boolean(inbox || activeReview);
  const inlineShare = hasChrome && !wideChrome;
  const ensureSelectedTabVisible = useCallback(() => {
    const strip = tabsRef.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const selected = strip.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    if (!selected) return;
    const stripRect = strip.getBoundingClientRect();
    const tabRect = selected.getBoundingClientRect();
    if (tabRect.left < stripRect.left) {
      strip.scrollLeft -= stripRect.left - tabRect.left;
    } else if (tabRect.right > stripRect.right) {
      strip.scrollLeft += tabRect.right - stripRect.right;
    }
  }, []);
  const linksCount = data?.links.length ?? 0;
  useLayoutEffect(() => {
    ensureSelectedTabVisible();
  }, [tab, data?.task.id, language, linksCount, ensureSelectedTabVisible]);
  useEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(ensureSelectedTabVisible);
      observer.observe(strip);
      for (const button of strip.querySelectorAll('[role="tab"]')) observer.observe(button);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", ensureSelectedTabVisible);
    return () => window.removeEventListener("resize", ensureSelectedTabVisible);
  }, [data?.task.id, ensureSelectedTabVisible]);
  const detailClass = inbox ? "detail detail-page inbox-embed" : activeReview ? "detail detail-page review-page page-wrap" : "detail detail-page page-wrap";
  const leaveDialog = (
    <InboxLeaveDialog
      pendingLeave={pendingLeave}
      onDismiss={() => {
        confirmedLeaveRef.current = false;
        setPendingLeave(null);
      }}
      onConfirm={() => {
        const action = pendingLeave;
        confirmedLeaveRef.current = true;
        leaveReturnFocusRef.current = null;
        setPendingLeave(null);
        action?.();
      }}
      onCloseAutoFocus={(event) => {
        if (confirmedLeaveRef.current) {
          confirmedLeaveRef.current = false;
          leaveReturnFocusRef.current = null;
          event.preventDefault();
          return;
        }
        const target = leaveReturnFocusRef.current;
        leaveReturnFocusRef.current = null;
        if (target?.isConnected) {
          event.preventDefault();
          target.focus();
        }
      }}
    />
  );
  function switchTab(next: typeof tab) {
    if (next === tab) return;
    guardAction(() => setTab(next));
  }
  if (!data) return <div ref={embedRef} className={detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={taskId}>
    {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : activeReview ? <ReviewChrome review={activeReview} onClose={onClose} backRef={backRef} /> : (
      <div className="chips">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>
      </div>
    )}
    {inbox ? <InboxContext inbox={inbox} /> : activeReview ? <ReviewContext review={activeReview} /> : null}
    <p className="muted">{error ? display(error, language) : t("loadingTasks")}</p>
    {leaveDialog}
  </div>;
  const view = buildDetailView({ data, projects, connections, workspaceHold, language, t });
  const { task, closed, stages, items, checklistRevision, workspace, historicalAgent, timeoutActive, action, closedUpstreams, canAttach, attachStageId, projectDefaultTemplateId } = view;
  const historicalCaption = historicalAgent ? [historicalAgent.stageName, historicalAgent.connectionName].filter(Boolean).join(" · ") : "";
  function openRejectDraft(preferCurrent: boolean) {
    if (!view.current) return;
    if (preferCurrent) setTargetStageId(view.current.id);
    else if (rejectDraft === "stale") setTargetStageId(view.prior[0]?.id ?? "");
    setRejectDraft({
      taskId: task.id,
      stageId: view.current.id,
      expectedRunId: task.currentRunId,
      expectedUnreconciled: Boolean(view.run?.unreconciled),
      reason: "",
    });
  }
  const parents = data.parents ?? [];
  const childProgress = data.childProgress ?? null;
  const childSummaryText = childProgress
    ? childProgress.done === childProgress.total
      ? t("subtaskCountDone", childProgress.done, childProgress.total)
      : [t("subtaskCountSummary", childProgress.done, childProgress.total), ...childProgressBreakdown(childProgress, t)].join(" · ")
    : "";
  const activeBrief = !closed && data.activeBrief ? data.activeBrief : null;
  const hasFaultNeedingDecisionPanel = view.paseoUnreachable
    || view.permissionPending
    || Boolean(data.permissionContext)
    || timeoutActive
    || Boolean(view.run?.unreconciled)
    || Boolean(data.stageWait)
    || Boolean(data.resourceResume)
    || task.workflowState === "failed"
    || task.workflowState === "waiting_dependencies"
    || task.workflowState === "waiting_slot"
    || task.status === "blocked"
    || Boolean(view.stop && (view.stop.kind === "execution_error" || view.stop.kind === "runtime_interrupted" || view.stop.kind === "permission"));
  const agentActivelyRunning = Boolean(
    view.run
    && view.run.status === "running"
    && task.workflowState === "running"
    && !hasFaultNeedingDecisionPanel
    && !view.stop,
  );
  const revisionNeedsDecisionPanel = Boolean(
    activeBrief?.status === "revision_requested"
    && (!agentActivelyRunning || task.workflowState === "awaiting_delivery" || Boolean(view.stop)),
  );
  const replaceDecisionWithBrief = Boolean(
    activeBrief
    && (activeBrief.status === "pending_review" || activeBrief.status === "revision_requested")
    && !hasFaultNeedingDecisionPanel
    && !revisionNeedsDecisionPanel,
  );
  const scopedBriefReceipt = briefReceipt && briefReceipt.taskId === task.id ? briefReceipt : null;
  const scopedBriefConflict = briefConflict && briefConflict.taskId === task.id ? briefConflict.text : null;
  const briefPanelElement = activeBrief ? (
    <ReviewBriefPanel
      key={activeBrief.id}
      task={task}
      stages={stages}
      brief={activeBrief}
      disabled={decisionsLocked || workflow.pending || posting || closeOperation.pending}
      agentActivelyRunning={agentActivelyRunning}
      onDirtyChange={handlePanelBriefDirty}
      onReceipt={handleBriefReceipt}
      onConflict={async (errDisplay) => {
        const expectedTaskId = task.id;
        const expectedVisit = visit;
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        const prevStageId = task.currentStageId ?? null;
        const captured = {
          actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined,
          actedRoundKey: boardReviewRoundKey(data),
        };
        const refreshed = await refreshDetail(false, { fromAction: true });
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
        setBriefReceipt(null);
        setBriefConflict({
          taskId: expectedTaskId,
          text: {
            "zh-CN": `${display(errDisplay, "zh-CN")} ${next["zh-CN"]}`,
            en: `${display(errDisplay, "en")} ${next.en}`,
          },
        });
        await settleQueueAction("approve", false, true, expectedTaskId, task.title, prevStageId, refreshed, captured, expectedTaskId, expectedVisit);
      }}
      onRefresh={async () => (isCurrentVisit(task.id, visit) ? Boolean(await refreshDetail(false)) : false)}
      annotationStatsByAttachment={annotationStatsByAttachment}
      goneAttachmentIds={goneAttachmentIds}
      onStorageSwitched={markAttachmentGone}
      onOpenLightbox={setLightbox}
      onOpenHtmlPreview={setHtmlPreviewId}
      onLocateAttachment={(id) => navigateEntity({ kind: "attachment", id, label: id })}
      onActionSettled={async (briefAction, completedStage) => {
        const expectedTaskId = task.id;
        const expectedVisit = visit;
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        setBriefConflict(null);
        const prevStageId = task.currentStageId ?? null;
        const captured = {
          actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined,
          actedRoundKey: boardReviewRoundKey(data),
        };
        const shouldSettleQueue = briefAction === "reject" || (briefAction === "approve" && completedStage);
        const refreshed = await refreshDetail(false, { fromAction: shouldSettleQueue });
        if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
        onChanged();
        if (shouldSettleQueue) {
          await settleQueueAction(briefAction, true, false, expectedTaskId, task.title, prevStageId, refreshed, captured, expectedTaskId, expectedVisit);
        }
      }}
    />
  ) : null;
  const paper = !inbox && !activeReview && !replaceDecisionWithBrief && data.runs.some((run) => run.kind === "agent"
    && (run.driverType === "webhook" || (run.paseoAgentId && run.paseoEndpointGeneration != null)));
  const tabsNode = (
      <div ref={tabsRef} className="tabs task-detail-tabs" role="tablist" aria-label={t("taskSections")}>
        <button type="button" role="tab" aria-selected={tab === "activity"} onClick={() => switchTab("activity")}>{t("unifiedTimelineTab")}</button>
        <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => switchTab("files")}>{t("attachmentsArtifacts")}</button>
        {!paper ? <button type="button" role="tab" aria-selected={tab === "links"} onClick={() => switchTab("links")}>{data.links.length ? t("linksWithCount", data.links.length) : t("links")}</button> : null}
        <button type="button" role="tab" aria-selected={tab === "props" || (paper && tab === "links")} onClick={() => switchTab("props")}>{paper ? `${t("properties")} · ${t("links")}` : t("properties")}</button>
      </div>
  );
  const tabPanel = (
      <div key={tab} className={paper ? "sheet-paper-entry" : "view-entry"}>
        {tab === "activity" ? (
          <ActivityPanel
            key={task.id}
            taskId={task.id}
            comments={data.comments}
            stages={data.stages}
            archivedStages={data.archivedStages}
            runs={data.runs}
            attachments={data.attachments}
            artifacts={data.artifacts}
            acceptanceItems={items}
            currentStageId={task.currentStageId}
            commentStageIds={data.commentStageIds}
            readOnly={closed}
            externalFocusTick={commentFocusTick}
            externalJumpComment={jumpComment}
            onOpenLightbox={setLightbox}
            onOpenHtmlPreview={setHtmlPreviewId}
            onNavigateEntity={navigateEntity}
            onDirtyChange={setActivityDirty}
            onChanged={onChanged}
            unified={sheetChat}
            composerPortal={paper}
            composerContainer={paper ? composerHost : null}
          />
        ) : null}
        {tab === "files" ? (
          <FilesPanel
            taskId={task.id}
            attachments={data.attachments}
            artifacts={data.artifacts}
            readOnly={closed}
            focusedEntity={entityFocus && (entityFocus.kind === "attachment" || entityFocus.kind === "artifact")
              ? { kind: entityFocus.kind, id: entityFocus.id, tick: entityFocus.tick }
              : null}
            annotationStatsByAttachment={annotationStatsByAttachment}
            goneIds={goneAttachmentIds}
            onOpenLightbox={(attachmentId, galleryAttachmentIds) => setLightbox({
              attachmentId,
              sourceCommentId: null,
              galleryAttachmentIds,
            })}
            onOpenHtmlPreview={setHtmlPreviewId}
            onChanged={onChanged}
          />
        ) : null}
        {(tab === "links" || (paper && tab === "props")) ? <LinksPanel taskId={task.id} links={data.links} stages={stages} childProgress={childProgress} closedUpstreamIds={closedUpstreams.map(({ taskId: upstreamId }) => upstreamId)} onOpen={onOpenTask}
          onChanged={async () => { await refreshDetail(false); onChanged(); }} /> : null}
        {(tab === "props" || (paper && tab === "links")) ? (
          <PropertiesPanel
            key={task.id}
            task={task}
            stages={stages}
            projects={projects}
            taskTypes={taskTypes}
            connections={connections}
            templates={templates}
            templatesReady={templateResource?.loaded ?? true}
            associations={data.associations}
            dispatches={data.dispatches}
            activity={data.activity}
            idempotencyKey={idempotencyKey}
            onDirtyChange={setPropertiesDirty}
            onChanged={onChanged}
          />
        ) : null}
      </div>
  );
  const headerNodeEl = (
      <header className="task-detail-heading">
        {!hasChrome || (authRequired && !inlineShare) ? (
          <div className="chips">
            {hasChrome ? null : <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>}
            {authRequired && !inlineShare ? <ShareLinksTrigger disabled={!shareReady} onOpen={share.openDialog} /> : null}
          </div>
        ) : null}
        <h2 className="break">{task.title}</h2>
        <div className="chips task-detail-meta">
          <div className="chips task-detail-meta-items">
            <span className="tiny">{task.projectName}</span>
            {task.taskType ? <span className="tiny">{taskTypeOptionLabel(task.taskType, language)}</span> : null}
            <span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span>
            {task.priority && task.priority !== "none" ? <PriorityMark priority={task.priority} /> : null}
            <span className="tiny">{formatWhen(task.updatedAt, language)}</span>
          </div>
          {inlineShare && authRequired ? <ShareLinksTrigger disabled={!shareReady} onOpen={share.openDialog} /> : null}
        </div>
        {parents.length > 0 || childProgress ? (
          <div className="task-detail-hierarchy">
            {parents.length > 0 ? (
              <span className="task-detail-hierarchy-group">
                <span>{t("parentTaskPrefix")}</span>
                {parents.map((parent) => (
                  <button key={parent.id} type="button" className="linkish break" onClick={() => onOpenTask(parent.id)}>
                    {parent.title || parent.id}
                  </button>
                ))}
              </span>
            ) : null}
            {childProgress ? (
              <button type="button" className="linkish" onClick={() => switchTab("links")}>
                {childSummaryText}
              </button>
            ) : null}
          </div>
        ) : null}
        {paper ? <>
          {tabsNode}
          <div className="sheet-stage-strip" aria-label={t("workflowRun")}>
            {stages.map((stage) => <span key={stage.id} className="stage-pill" aria-current={stage.id === task.currentStageId ? "step" : undefined}>
              {stage.position + 1} · {stage.name}
            </span>)}
            <a className="linkish sheet-workflow-jump" href="#sheet-workflow">{t("workflowRun")}</a>
          </div>
        </> : null}
      </header>
  );
  const bodyContent = (
    <>
      {paper ? tabPanel : null}
      {templateResource ? <ResourceError label={t("workflowTemplates")} resource={templateResource} /> : null}
      <div id={paper ? "sheet-workflow" : undefined} className="task-detail-overview" data-review-brief={replaceDecisionWithBrief ? "active" : undefined}>
        <div className="task-detail-actions">
          {scopedBriefReceipt ? <ReviewBriefReceiptBanner banner={scopedBriefReceipt} /> : null}
          {scopedBriefConflict ? <div className="rb-error" role="alert">{display(scopedBriefConflict, language)}</div> : null}
          {replaceDecisionWithBrief ? briefPanelElement : (
            <>
              <DecisionPanel
                data={data}
                view={view}
                posting={posting}
                workflowPending={workflow.pending}
                closePending={closeOperation.pending}
                decisionsLocked={decisionsLocked}
                inboxDock={Boolean(inbox)}
                dockRef={dockRef}
                closeRef={closeRef}
                outageDescription={outageDescription}
                diagnosticLabel={diagnosticLabel}
                summary={summary}
                setSummary={setSummary}
                rejectDraft={rejectDraft}
                setRejectDraft={setRejectDraft}
                targetStageId={targetStageId}
                setTargetStageId={setTargetStageId}
                handoffStageId={handoffStageId}
                error={error}
                templates={templates}
                templateResource={templateResource}
                dispatchEnabled={dispatchEnabled}
                onAct={act}
                openRejectDraft={openRejectDraft}
                onOpenTask={onOpenTask}
                onCloseDraft={() => setCloseDraft({ task, preview: data.closePreview })}
                onIdleAttach={canAttach && view.unbound ? (templateId, worktree) => setAttachTarget({ templateId, ...worktree }) : undefined}
                onOpenHosts={onOpenAgents}
                onRefresh={async () => { const refreshed = await refreshDetail(false); if (refreshed) onChanged(); }}
              />
              {briefPanelElement}
            </>
          )}
          {(workspace && !timeoutActive) || (historicalAgent && !workspace && !timeoutActive) || (replaceDecisionWithBrief && view.canClose) ? (
            <div className="rb-utility-bar">
              {workspace && !timeoutActive ? (
                <div className="chips workspace-link">
                  <Button variant="outline" size="sm" asChild>
                    <a href={workspace.url} target="_blank" rel="noreferrer noopener" title={t("openWorkspaceForHost", workspace.connectionName)}>
                      <ExternalLink size={14} aria-hidden="true" />{t("openPaseoWorkspace")}</a>
                  </Button>
                  <span className="tiny workspace-host">{workspace.connectionName}</span>
                </div>
              ) : historicalAgent && !workspace && !timeoutActive ? (
                <div className="chips workspace-link">
                  <Button variant="outline" size="sm" asChild>
                    <a href={historicalAgent.url} target="_blank" rel="noreferrer noopener" title={historicalCaption ? `${historicalCaption} · ${t("openPaseoSession")}` : t("openPaseoSession")}>
                      <ExternalLink size={14} aria-hidden="true" />{t("openPaseoSession")}</a>
                  </Button>
                  <span className="tiny workspace-host">{historicalCaption}</span>
                </div>
              ) : <span />}
              {replaceDecisionWithBrief && view.canClose ? (
                <Button
                  ref={closeRef}
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={decisionsLocked || workflow.pending || posting || closeOperation.pending}
                  onClick={() => setCloseDraft({ task, preview: data.closePreview })}
                >
                  {t("closeTask")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {data.setupProposal ? <SetupProposalPanel key={`${data.setupProposal.id}:${data.setupProposal.revision}`} taskId={task.id} expectedRunId={task.currentRunId} proposal={data.setupProposal}
            disabled={decisionsLocked || workflow.pending || posting || closeOperation.pending}
            onDone={async (advanced) => {
              const prevStageId = task.currentStageId ?? null;
              const captured = {
                actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined,
                actedRoundKey: boardReviewRoundKey(data),
              };
              const refreshed = await refreshDetail(false, { fromAction: advanced });
              onChanged();
              if (advanced) await settleQueueAction("approve", true, false, task.id, task.title, prevStageId, refreshed, captured);
            }} /> : null}
        </div>
        {(task.description.trim() || items.length > 0) && <div className="task-detail-body">
          {task.description.trim() && <div><h3>{t("description")}</h3><p className="break">{task.description}</p></div>}
          <AcceptanceChecklist items={items} readOnly={closed || checklistRevision === undefined}
            showRecheck={!closed && task.status !== "done" && task.workflowState !== "completed"}
            currentCycleSince={data.evidencePack?.currentCycleSince ?? null}
            focusedItemKey={entityFocus?.kind === "criterion" ? entityFocus.id : null}
            focusTick={entityFocus?.kind === "criterion" ? entityFocus.tick : 0}
            pending={checkOperation.pending || workflow.pending || closeOperation.pending}
            onCheck={(itemKey, checked) => { if (checklistRevision !== undefined) void checkItem(itemKey, checked, checklistRevision); }} />
        </div>}
      </div>
      {task.externalRef || task.externalUrl ? (
        <section className="panel flat">
          <h3>{t("externalSource")}</h3>
          <div className="chips">
            {task.externalRef ? <span className="chip">{task.externalRef}</span> : null}
            {task.externalUrl ? <a href={task.externalUrl} target="_blank" rel="noreferrer noopener">{t("openExternalLink")}</a> : null}
          </div>
        </section>
      ) : null}
      {data.evidencePack && data.evidencePack.evidences.length > 0 && <EvidencePack pack={data.evidencePack} taskId={task.id} items={items}
        runs={data.runs} stages={[...stages, ...data.archivedStages ?? []]} artifacts={data.artifacts} attachments={data.attachments} />}
      <CostCard summary={data.costSummary} currentRunId={task.currentRunId} />
      <ReviewBriefHistory
        key={task.id}
        task={task}
        briefs={data.briefs ?? []}
        excludeBriefId={activeBrief?.id ?? null}
        readOnly={closed}
        onChanged={async () => Boolean(await refreshDetail(false))}
        onReceipt={handleBriefReceipt}
        onDirtyChange={handleHistoryBriefDirty}
        annotationStatsByAttachment={annotationStatsByAttachment}
        goneAttachmentIds={goneAttachmentIds}
        onStorageSwitched={markAttachmentGone}
        onOpenLightbox={setLightbox}
        onOpenHtmlPreview={setHtmlPreviewId}
        onLocateAttachment={(id) => navigateEntity({ kind: "attachment", id, label: id })}
      />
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
        attachStageId={attachStageId}
        focusedRunId={entityFocus?.kind === "stage_run" ? entityFocus.id : null}
        focusTick={entityFocus?.kind === "stage_run" ? entityFocus.tick : 0}
        stageResources={data.stageResources}
        resourceWaitActive={Boolean(data.slotWait || data.resourceResume?.phase === "unknown")}
        currentLabel={action.label}
      />
      {!paper ? <>{tabsNode}{tabPanel}</> : null}
    </>
  );
  return (
    <div ref={embedRef} className={paper ? `${detailClass} sheet-paper` : detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={task.id}>
      {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : activeReview ? <ReviewChrome review={activeReview} onClose={onClose} backRef={backRef} /> : null}
      {inbox && (!replaceDecisionWithBrief || inbox.handled || inbox.departed) ? <InboxContext inbox={inbox} /> : activeReview ? <ReviewContext review={activeReview} /> : null}
      {headerNodeEl}
      {paper ? <><div className="sheet-scroll">{bodyContent}</div><div ref={setComposerHost} className="sheet-composer-dock" /></> : bodyContent}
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
      {lightbox ? (
        <AttachmentLightbox
          request={lightbox}
          taskId={task.id}
          attachment={data.attachments.find((item) => item.id === lightbox.attachmentId) ?? null}
          attachments={data.attachments}
          comments={data.comments}
          stages={data.stages}
          runs={data.runs}
          currentStageId={task.currentStageId}
          commentStageIds={data.commentStageIds}
          readOnly={closed}
          onClose={() => setLightbox(null)}
          onSelectAttachment={(attachmentId) => setLightbox((current) => (
            current
              ? {
                  ...current,
                  attachmentId,
                  focusCommentId: null,
                  focusAnnotationId: null,
                }
              : current
          ))}
          onJumpToComment={jumpToComment}
          onCreated={(created) => {
            onChanged();
            void refreshDetail(false);
            if (created?.id) jumpToComment(created.id);
          }}
        />
      ) : null}
      {htmlPreviewId ? (() => {
        const htmlAttachment = data.attachments.find((item) => item.id === htmlPreviewId) ?? null;
        return htmlAttachment ? (
          <HtmlPreviewDialog
            taskId={task.id}
            attachment={htmlAttachment}
            onClose={() => setHtmlPreviewId(null)}
            onStorageSwitched={markAttachmentGone}
          />
        ) : null;
      })() : null}
      {authRequired ? <ShareLinksDialog share={share} /> : null}
      {leaveDialog}
    </div>
  );
}
