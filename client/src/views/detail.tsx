import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { CommentEntityRefDto } from "@shared/dto/collaboration";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { CommentEntityRefKind } from "@shared/vocab";
import { Button } from "@/components/ui/button";
import { ResourceError } from "@/components/ui/feedback";
import { boardReviewRoundKey } from "@/features/board/review-queue";
import type { BoardReviewBridge } from "@/features/board/use-board-review";
import { ThreadSlotContextProvider } from "@/features/plugins/slot-context";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { ResolvedWatchPin, WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import { useWorkspaceToolsController } from "@/features/workspace-tools/use-workspace-tools-controller";
import { inboxItemFingerprint } from "@/lib/inbox-session";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { useSheetLens } from "@/lib/sheet-lens";
import { useMinWidth } from "@/lib/use-min-width";
import { ActivityPanel } from "./detail/activity";
import type { LightboxOpenRequest } from "./detail/attachment-lightbox";
import { buildAnnotationStatsByAttachment } from "./detail/comment-attachments-view";
import { computeGateFlags, DetailActiveBriefHost, supportsTaskWorkspaceFiles, supportsTaskWorkspaceTerminal } from "./detail/detail-brief-section";
import { DetailGateStrip, isGateActionable } from "./detail/detail-gate-strip";
import { DetailHeader } from "./detail/detail-header";
import { DetailModals } from "./detail/detail-modals";
import { DetailPaperActions, DetailPaperSideChat, DetailWatchPins, useDetailPaperSideChat } from "./detail/detail-paper-sidechat";
import { buildDetailView } from "./detail/detail-view";
import { InboxChrome, InboxContext, InboxLeaveDialog, ReviewChrome, ReviewContext } from "./detail/inbox-chrome";
import { childProgressBreakdown } from "./detail/links";
import type { BriefReceiptBanner } from "./detail/review-brief-panel";
import { useShareLinks } from "./detail/share-links";
import { hasAgentChatHistory, resolveSelectedStageId } from "./detail/sheet/sheet-lens-filter";
import { useStageChat } from "./detail/sheet/use-stage-chat";
import { TaskDossierDrawer, type DossierTab } from "./detail/task-dossier-drawer";
import type { InboxDetailBridge } from "./detail/types";
import { useTaskDetail } from "./detail/use-task-detail";

export type { InboxDetailBridge, TaskDetailSnapshot } from "./detail/types";

export function TaskDetail({
  taskId, projects, taskTypes = [], connections, templates = [], templateResource, revision,
  onChanged, onClose, onOpenTask, onOpenAgents, onOpenWorkspace, authRequired = false, demo = false,
  inbox = null, reviewQueue = null, dispatchEnabled = true, visible = true, sseLive = false, refreshTick = 0,
  onNeedFullConnections, onBindLeaveGuard, onBindFocusComment,
  activeTasks = [], watchPins = null, resolvedWatchPins = [], taskEventNotice = null, onSideChatOpenChange, onExpired,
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
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  authRequired?: boolean;
  demo?: boolean;
  inbox?: InboxDetailBridge | null;
  reviewQueue?: BoardReviewBridge | null;
  dispatchEnabled?: boolean;
  visible?: boolean;
  sseLive?: boolean;
  refreshTick?: number;
  onNeedFullConnections?: (needed: boolean) => void;
  onBindLeaveGuard?: (guard: (action: () => void) => void) => void;
  onBindFocusComment?: (fn: (() => void) | null) => void;
  activeTasks?: TaskDto[];
  watchPins?: WatchPinsModel | null;
  resolvedWatchPins?: ResolvedWatchPin[];
  taskEventNotice?: TaskEventNotice | null;
  onSideChatOpenChange?: (open: boolean) => void;
  onExpired?: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const { lens, setLens } = useSheetLens();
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
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [gateOverride, setGateOverride] = useState<{ taskId: string; expanded: boolean } | null>(null);
  const [dossierOpen, setDossierOpen] = useState(false);
  const [dossierTab, setDossierTab] = useState<DossierTab>("overview");
  const [panelBriefDirty, setPanelBriefDirty] = useState(false);
  const [trackedLens, setTrackedLens] = useState(lens);
  const panelBriefDirtyRef = useRef(false);
  const workflowHistoryBriefDirtyRef = useRef(false);
  const dossierHistoryBriefDirtyRef = useRef(false);
  const propertiesDirtyRef = useRef(false);
  const entityFocusTimer = useRef<number | null>(null);
  const entityFocusTickRef = useRef(0);
  const jumpCommentTickRef = useRef(0);
  const confirmedLeaveRef = useRef(false);
  const sheetScrollRef = useRef<HTMLDivElement | null>(null);
  const wideChrome = useMinWidth(641);
  const wideDock = useMinWidth(1180);
  const outageDescription = useId();
  const diagnosticLabel = useId();
  const {
    data, error, visit, isCurrentVisit, posting, summary, setSummary, handoffStageId, rejectDraft, setRejectDraft,
    targetStageId, setTargetStageId, idempotencyKey, embedRef, dockRef, pendingLeave, setPendingLeave,
    leaveReturnFocusRef, setActivityDirty, setPropertiesDirty, setBriefDirty, workspaceHold, backRef, closeRef,
    closeDraft, setCloseDraft, attachTarget, setAttachTarget, workflow, closeOperation, checkOperation,
    refreshDetail, checkItem, submitClose, resetRejectCount, act, settleQueueAction,
  } = detail;
  const shareReady = Boolean(data && data.task.id === taskId);
  const share = useShareLinks(taskId, shareReady);
  const isClosed = Boolean(data && (data.task.status === "closed" || data.task.workflowState === "closed"));
  const sheetChat = useStageChat({
    taskId, runs: data?.runs ?? [], stages: data?.stages ?? [], comments: data?.comments ?? [],
    currentRunId: data?.task.currentRunId ?? null, currentStageId: data?.task.currentStageId ?? null,
    closed: isClosed, visible,
  });
  const needsFullConnections = Boolean(attachTarget) || Boolean(data && dossierOpen && dossierTab === "props" && data.stages.length === 0);
  useEffect(() => {
    if (!onNeedFullConnections) return;
    onNeedFullConnections(needsFullConnections);
    return () => onNeedFullConnections(false);
  }, [onNeedFullConnections, needsFullConnections]);
  useEffect(() => () => { if (entityFocusTimer.current !== null) window.clearTimeout(entityFocusTimer.current); }, []);
  useEffect(() => {
    setEntityFocus(null); setLightbox(null); setHtmlPreviewId(null); setGoneAttachmentIds(new Set());
    setJumpComment(null); setBriefReceipt(null); setBriefConflict(null); setSelectedStageId(null);
    setGateOverride(null); setDossierOpen(false); setDossierTab("overview");
    setPanelBriefDirty(false);
    panelBriefDirtyRef.current = false;
    workflowHistoryBriefDirtyRef.current = false; dossierHistoryBriefDirtyRef.current = false; propertiesDirtyRef.current = false;
    if (entityFocusTimer.current !== null) { window.clearTimeout(entityFocusTimer.current); entityFocusTimer.current = null; }
  }, [taskId]);

  const syncBriefDirty = useCallback(() => {
    setBriefDirty(panelBriefDirtyRef.current || workflowHistoryBriefDirtyRef.current || dossierHistoryBriefDirtyRef.current);
  }, [setBriefDirty]);
  const handlePanelBriefDirty = useCallback((d: boolean) => { panelBriefDirtyRef.current = d; setPanelBriefDirty(d); syncBriefDirty(); }, [syncBriefDirty]);
  const handleWorkflowHistoryBriefDirty = useCallback((d: boolean) => { workflowHistoryBriefDirtyRef.current = d; syncBriefDirty(); }, [syncBriefDirty]);
  const handleDossierHistoryBriefDirty = useCallback((d: boolean) => { dossierHistoryBriefDirtyRef.current = d; syncBriefDirty(); }, [syncBriefDirty]);
  const handlePropertiesDirty = useCallback((d: boolean) => { propertiesDirtyRef.current = d; setPropertiesDirty(d); }, [setPropertiesDirty]);
  const handleBriefReceipt = useCallback((next: BriefReceiptBanner | null) => { setBriefConflict(null); setBriefReceipt(next); }, []);
  const confirmDiscard = useCallback((action: () => void) => {
    leaveReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPendingLeave(() => action);
  }, [leaveReturnFocusRef, setPendingLeave]);
  const guardDossierUnmount = useCallback((nextTab: DossierTab | null, action: () => void) => {
    const leavingProps = dossierOpen && dossierTab === "props" && nextTab !== "props" && propertiesDirtyRef.current;
    const leavingOverview = dossierOpen && dossierTab === "overview" && nextTab !== "overview" && dossierHistoryBriefDirtyRef.current;
    if (leavingProps || leavingOverview) confirmDiscard(action);
    else action();
  }, [dossierOpen, dossierTab, confirmDiscard]);

  const closeDossierForSideChat = useCallback(() => { if (dossierOpen) setDossierOpen(false); }, [dossierOpen]);
  const sideChat = useDetailPaperSideChat({ taskId, paper: true, onOpenSideChat: closeDossierForSideChat, onSideChatOpenChange });
  const handleSendToSideChat = useCallback((rawText: string) => {
    if (dossierOpen) guardDossierUnmount(null, () => { setDossierOpen(false); sideChat.handleSendToSideChat(rawText); });
    else sideChat.handleSendToSideChat(rawText);
  }, [dossierOpen, guardDossierUnmount, sideChat]);

  const rejectDirty = Boolean(rejectDraft && rejectDraft !== "stale" && rejectDraft.reason.trim().length > 0);
  const gateHasDirtyDraft = panelBriefDirty || rejectDirty || summary.trim().length > 0;
  let activeGateOverride = gateOverride;
  if (trackedLens !== lens) {
    setTrackedLens(lens);
    if (trackedLens === "chat" && selectedStageId !== null) setSelectedStageId(null);
    if (trackedLens !== "chat" && lens === "chat" && gateHasDirtyDraft) {
      activeGateOverride = { taskId, expanded: true };
      setGateOverride(activeGateOverride);
    }
  }

  const activeRunForTools = data?.task.currentRunId ? data.runs.find((run) => run.id === data.task.currentRunId) ?? null : null;
  const workspaceTools = useWorkspaceToolsController({
    taskId,
    workspace: data?.currentWorkspace ?? null,
    canOpen: Boolean(data?.currentWorkspace && supportsTaskWorkspaceFiles(data, connections) && !isClosed),
    isWebhook: activeRunForTools?.driverType === "webhook",
    supportsTerminal: supportsTaskWorkspaceTerminal(data, connections),
    demo,
  });
  const markAttachmentGone = useCallback((id: string) => {
    setGoneAttachmentIds((current) => (current.has(id) ? current : new Set(current).add(id)));
  }, []);
  const annotationStatsByAttachment = useMemo(() => buildAnnotationStatsByAttachment(data?.comments ?? []), [data?.comments]);
  const triggerEntityFocus = useCallback((kind: CommentEntityRefKind, id: string) => {
    const tick = ++entityFocusTickRef.current;
    setEntityFocus({ kind, id, tick });
    if (entityFocusTimer.current !== null) window.clearTimeout(entityFocusTimer.current);
    entityFocusTimer.current = window.setTimeout(() => setEntityFocus(null), 2400);
  }, []);
  const openDossierTo = useCallback((nextTab: DossierTab, after?: () => void) => {
    sideChat.setSideChatOpen(false);
    if (dossierOpen && dossierTab !== nextTab) {
      guardDossierUnmount(nextTab, () => { setDossierTab(nextTab); after?.(); });
      return;
    }
    setDossierTab(nextTab); setDossierOpen(true); after?.();
  }, [sideChat, dossierOpen, dossierTab, guardDossierUnmount]);
  const toggleDossier = useCallback(() => {
    if (dossierOpen) guardDossierUnmount(null, () => setDossierOpen(false));
    else { sideChat.setSideChatOpen(false); setDossierOpen(true); }
  }, [dossierOpen, guardDossierUnmount, sideChat]);
  const toggleSideChat = useCallback(() => {
    if (sideChat.sideChatOpen) { sideChat.setSideChatOpen(false); return; }
    if (dossierOpen) guardDossierUnmount(null, () => { setDossierOpen(false); sideChat.setSideChatOpen(true); });
    else sideChat.setSideChatOpen(true);
  }, [sideChat, dossierOpen, guardDossierUnmount]);
  const navigateEntity = useCallback((ref: CommentEntityRefDto) => {
    const targetTab: DossierTab = ref.kind === "attachment" || ref.kind === "artifact" ? "files" : ref.kind === "stage_run" ? "props" : "overview";
    openDossierTo(targetTab, () => triggerEntityFocus(ref.kind, ref.id));
  }, [openDossierTo, triggerEntityFocus]);
  const jumpToComment = useCallback((commentId: string) => {
    const fire = () => { if (lens === "chat") setLens("hybrid"); setJumpComment({ commentId, tick: ++jumpCommentTickRef.current }); };
    if (dossierOpen && (Boolean(inbox) || !wideDock)) guardDossierUnmount(null, () => { setDossierOpen(false); fire(); });
    else fire();
  }, [lens, setLens, dossierOpen, inbox, wideDock, guardDossierUnmount]);

  useEffect(() => {
    if (!onBindFocusComment) return;
    if (!data || isClosed) { onBindFocusComment(null); return; }
    onBindFocusComment(() => {
      if (dossierOpen && (Boolean(inbox) || !wideDock)) {
        guardDossierUnmount(null, () => { setDossierOpen(false); setCommentFocusTick((v) => v + 1); });
      } else setCommentFocusTick((v) => v + 1);
    });
    return () => onBindFocusComment(null);
  }, [onBindFocusComment, data, isClosed, dossierOpen, inbox, wideDock, guardDossierUnmount]);

  const decisionsLocked = Boolean(inbox?.decisionsLocked || activeReview?.decisionsLocked);
  const narrowInbox = Boolean(inbox && !inbox.wide);
  const hasChrome = Boolean(inbox || activeReview);
  const inlineShare = hasChrome && !wideChrome;
  const detailClass = inbox ? "detail detail-page inbox-embed sheet-paper" : activeReview ? "detail detail-page review-page page-wrap sheet-paper" : "detail detail-page page-wrap sheet-paper";
  const leaveDialog = (
    <InboxLeaveDialog
      pendingLeave={pendingLeave}
      onDismiss={() => { confirmedLeaveRef.current = false; setPendingLeave(null); }}
      onConfirm={() => { const action = pendingLeave; confirmedLeaveRef.current = true; leaveReturnFocusRef.current = null; setPendingLeave(null); action?.(); }}
      onCloseAutoFocus={(event) => {
        if (confirmedLeaveRef.current) { confirmedLeaveRef.current = false; leaveReturnFocusRef.current = null; event.preventDefault(); return; }
        const target = leaveReturnFocusRef.current; leaveReturnFocusRef.current = null;
        if (target?.isConnected) { event.preventDefault(); target.focus(); }
      }}
    />
  );

  const view = data ? buildDetailView({ data, projects, connections, workspaceHold, language, t }) : null;
  const gateFlags = data && view ? computeGateFlags(data, view) : null;
  const scopedBriefReceipt = data && briefReceipt && briefReceipt.taskId === data.task.id ? briefReceipt : null;
  const scopedBriefConflict = data && briefConflict && briefConflict.taskId === data.task.id ? briefConflict.text : null;
  const hasActionableGate = Boolean(data && view && gateFlags && isGateActionable({
    data, view, hasActiveBrief: Boolean(gateFlags.activeBrief), hasFault: gateFlags.hasFault,
    hasBanner: Boolean(scopedBriefReceipt || scopedBriefConflict || error || workflow.pending),
  }));

  const inlineGateExpanded = activeGateOverride?.taskId === taskId
    ? activeGateOverride.expanded
    : Boolean(data && !hasAgentChatHistory(data.runs) && hasActionableGate);

  if (!data || !view || !gateFlags) {
    return (
      <div ref={embedRef} className={detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={taskId} data-sheet-lens={lens}>
        {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : activeReview ? <ReviewChrome review={activeReview} onClose={onClose} backRef={backRef} /> : (
          <div className="chips"><Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button></div>
        )}
        {inbox ? <InboxContext inbox={inbox} /> : activeReview ? <ReviewContext review={activeReview} /> : null}
        <p className="muted">{error ? display(error, language) : t("loadingTasks")}</p>
        {leaveDialog}
      </div>
    );
  }

  const { task, closed, stages, items, canAttach, projectDefaultTemplateId } = view;
  const { hasFault, agentActivelyRunning, replaceDecisionWithBrief } = gateFlags;
  const effectiveSelectedStageId = lens === "chat" ? resolveSelectedStageId(selectedStageId, task.currentStageId, stages) : null;

  function openRejectDraft(preferCurrent: boolean) {
    if (!view!.current) return;
    if (preferCurrent) setTargetStageId(view!.current.id);
    else if (rejectDraft === "stale") setTargetStageId(view!.prior[0]?.id ?? "");
    setRejectDraft({
      taskId: task.id, stageId: view!.current.id, expectedRunId: task.currentRunId,
      expectedUnreconciled: Boolean(view!.run?.unreconciled), reason: "",
    });
  }
  function handleSelectStage(stageId: string) {
    if (stageId === task.currentStageId) { setSelectedStageId(null); return; }
    if (lens === "chat") { setSelectedStageId(stageId); sheetChat.ensureStageLoaded?.(stageId); return; }
    setSelectedStageId(null);
    sheetChat.ensureStageLoaded?.(stageId, { expand: true });
    window.requestAnimationFrame(() => {
      sheetScrollRef.current?.querySelector<HTMLElement>(`.stage-fold[data-stage-id="${CSS.escape(stageId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }
  function handleCollapseGate() {
    if (gateHasDirtyDraft) {
      confirmDiscard(() => {
        setRejectDraft(null);
        setSummary("");
        setGateOverride({ taskId, expanded: false });
      });
    } else {
      setGateOverride({ taskId, expanded: false });
    }
  }

  const parents = data.parents ?? [];
  const childProgress = data.childProgress ?? null;
  const childSummaryText = childProgress
    ? childProgress.done === childProgress.total
      ? t("subtaskCountDone", childProgress.done, childProgress.total)
      : [t("subtaskCountSummary", childProgress.done, childProgress.total), ...childProgressBreakdown(childProgress, t)].join(" · ")
    : "";
  const briefPanelElement = (
    <DetailActiveBriefHost
      data={data} view={view} visit={visit} inbox={inbox}
      disabled={decisionsLocked || workflow.pending || posting || closeOperation.pending}
      agentActivelyRunning={agentActivelyRunning}
      annotationStatsByAttachment={annotationStatsByAttachment} goneAttachmentIds={goneAttachmentIds}
      isCurrentVisit={isCurrentVisit} refreshDetail={refreshDetail} settleQueueAction={settleQueueAction}
      onDirtyChange={handlePanelBriefDirty} onReceipt={handleBriefReceipt} onConflictBanner={setBriefConflict}
      onStorageSwitched={markAttachmentGone} onOpenLightbox={setLightbox} onOpenHtmlPreview={setHtmlPreviewId}
      onLocateAttachment={(id) => navigateEntity({ kind: "attachment", id, label: id })} onChanged={onChanged}
    />
  );
  const rightPane = sideChat.sideChatOpen ? "sidechat" : dossierOpen ? "dossier" : undefined;

  return (
    <ThreadSlotContextProvider taskId={task.id} connectionId={view.run?.connectionId ?? view.workspace?.connectionId ?? null} workspaceId={view.run?.paseoWorkspaceId ?? view.workspace?.workspaceId ?? null} agentId={view.run?.paseoAgentId ?? null}>
      <div
        ref={embedRef} className={detailClass} data-inbox-narrow={narrowInbox ? "true" : undefined} data-task-id={task.id}
        data-sheet-lens={lens} data-right-pane={rightPane}
        data-sidechat-open={sideChat.sideChatOpen ? "true" : undefined} data-dossier-open={dossierOpen ? "true" : undefined}
      >
        {inbox ? <InboxChrome inbox={inbox} onClose={onClose} backRef={backRef} /> : activeReview ? <ReviewChrome review={activeReview} onClose={onClose} backRef={backRef} /> : null}
        {inbox && (!replaceDecisionWithBrief || inbox.handled || inbox.departed) ? <InboxContext inbox={inbox} /> : activeReview ? <ReviewContext review={activeReview} /> : null}
        <DetailHeader
          task={task} stages={stages} runs={data.runs} selectedStageId={effectiveSelectedStageId}
          activeRun={view.run ?? null} connections={connections} parents={parents}
          hasChildProgress={Boolean(childProgress)} childSummaryText={childSummaryText}
          hasChrome={hasChrome} narrowInbox={narrowInbox} authRequired={authRequired} inlineShare={inlineShare} shareReady={shareReady}
          paper backRef={backRef}
          paperActions={
            <DetailPaperActions
              task={task} closed={closed} watchPins={watchPins}
              dossierOpen={dossierOpen} onToggleDossier={toggleDossier}
              sideChatOpen={sideChat.sideChatOpen} onToggleSideChat={toggleSideChat}
            />
          }
          watchPinsNode={<DetailWatchPins watchPins={watchPins} resolvedWatchPins={resolvedWatchPins} onOpenTask={onOpenTask} />}
          onSelectStage={handleSelectStage} onClose={onClose} onOpenShare={share.openDialog}
          onOpenTask={onOpenTask} onOpenLinks={() => openDossierTo("links")} onOpenWorkspace={onOpenWorkspace}
        />
        <div ref={sheetScrollRef} className="sheet-scroll">
          {templateResource ? <ResourceError label={t("workflowTemplates")} resource={templateResource} /> : null}
          <DetailGateStrip
            lens={lens} data={data} view={view} expanded={inlineGateExpanded}
            hasActionableGate={hasActionableGate} hasFault={hasFault} replaceDecisionWithBrief={replaceDecisionWithBrief}
            briefPanelElement={briefPanelElement} scopedBriefReceipt={scopedBriefReceipt} scopedBriefConflict={scopedBriefConflict}
            posting={posting} workflowPending={workflow.pending} closePending={closeOperation.pending} checkPending={checkOperation.pending}
            decisionsLocked={decisionsLocked} inboxDock={Boolean(inbox)} dockRef={dockRef} closeRef={closeRef}
            outageDescription={outageDescription} diagnosticLabel={diagnosticLabel}
            summary={summary} setSummary={setSummary} rejectDraft={rejectDraft} setRejectDraft={setRejectDraft}
            targetStageId={targetStageId} setTargetStageId={setTargetStageId} handoffStageId={handoffStageId}
            error={error} templates={templates} templateResource={templateResource} dispatchEnabled={dispatchEnabled}
            annotationStatsByAttachment={annotationStatsByAttachment} goneAttachmentIds={goneAttachmentIds} entityFocus={entityFocus}
            onAct={act} openRejectDraft={openRejectDraft} onOpenTask={onOpenTask}
            onCloseDraft={() => setCloseDraft({ task, preview: data.closePreview })}
            onIdleAttach={canAttach && view.unbound ? (templateId, worktree) => setAttachTarget({ templateId, ...worktree }) : undefined}
            onOpenHosts={onOpenAgents}
            onRefresh={async () => { const refreshed = await refreshDetail(false); if (refreshed) onChanged(); return Boolean(refreshed); }}
            onSetupProposalDone={async (advanced) => {
              const prevStageId = task.currentStageId ?? null;
              const captured = { actedFingerprint: inbox?.item ? inboxItemFingerprint(inbox.item) : undefined, actedRoundKey: boardReviewRoundKey(data) };
              const refreshed = await refreshDetail(false, { fromAction: advanced });
              onChanged();
              if (advanced) await settleQueueAction("approve", true, false, task.id, task.title, prevStageId, refreshed, captured);
            }}
            onCheckItem={(itemKey, checked, rev) => { void checkItem(itemKey, checked, rev); }}
            onExpand={() => setGateOverride({ taskId, expanded: true })} onCollapse={handleCollapseGate}
            onSwitchHybrid={() => setLens("hybrid")} onOpenDossier={() => openDossierTo("overview")}
            onBriefReceipt={handleBriefReceipt} onWorkflowHistoryBriefDirty={handleWorkflowHistoryBriefDirty}
            onStorageSwitched={markAttachmentGone} onOpenLightbox={setLightbox} onOpenHtmlPreview={setHtmlPreviewId}
            onLocateAttachment={(id) => navigateEntity({ kind: "attachment", id, label: id })}
          />
          <div className="sheet-paper-entry">
            <ActivityPanel
              key={task.id} taskId={task.id} lens={lens} selectedStageId={effectiveSelectedStageId}
              onClearSelectedStage={() => setSelectedStageId(null)}
              comments={data.comments} stages={data.stages} archivedStages={data.archivedStages} runs={data.runs}
              attachments={data.attachments} artifacts={data.artifacts} acceptanceItems={items}
              currentStageId={task.currentStageId} commentStageIds={data.commentStageIds} readOnly={closed}
              externalFocusTick={commentFocusTick} externalJumpComment={jumpComment}
              onOpenLightbox={setLightbox} onOpenHtmlPreview={setHtmlPreviewId} onNavigateEntity={navigateEntity}
              onDirtyChange={setActivityDirty} onChanged={onChanged} connections={connections} onOpenWorkspace={onOpenWorkspace}
              onOpenWorkspaceTools={workspaceTools.canOpen ? () => workspaceTools.openOverlay("files") : undefined}
              unified={sheetChat} composerPortal composerContainer={composerHost}
              onSendToSideChat={handleSendToSideChat} onOpenWorkspaceFile={workspaceTools.openFileLink}
              externalInsertDraft={sideChat.activeMainInsert} onExternalInsertConsumed={sideChat.handleMainInsertConsumed}
            />
          </div>
        </div>
        <div ref={setComposerHost} className="sheet-composer-dock" />
        <DetailPaperSideChat
          open={sideChat.sideChatOpen} mainScopeKey={sideChat.mainScopeKey}
          mainContext={{
            kind: "task", taskId: task.id, projectId: task.projectId,
            connectionId: view.run?.connectionId ?? view.workspace?.connectionId ?? null,
            workspaceId: view.run?.paseoWorkspaceId ?? view.workspace?.workspaceId ?? null,
            cwd: view.project?.defaultCwd ?? null, agentId: view.run?.paseoAgentId ?? null,
          }}
          mainReadOnly={closed} connections={connections} activeTasks={activeTasks} visible={visible}
          taskEventNotice={taskEventNotice} pendingInsert={sideChat.pendingSideInsert}
          onPendingInsertConsumed={sideChat.handleSideInsertConsumed}
          onClose={() => sideChat.setSideChatOpen(false)} onBringToMain={sideChat.handleBringFromSideChat}
          onOpenTask={onOpenTask} onExpired={onExpired}
        />
        <TaskDossierDrawer
          open={dossierOpen} tab={dossierTab} data={data} view={view}
          projects={projects} taskTypes={taskTypes} connections={connections} templates={templates}
          templatesReady={templateResource?.loaded ?? true} idempotencyKey={idempotencyKey}
          posting={posting} workflowPending={workflow.pending} closePending={closeOperation.pending} checkPending={checkOperation.pending}
          decisionsLocked={decisionsLocked} replaceDecisionWithBrief={replaceDecisionWithBrief}
          canOpenWorkspaceTools={workspaceTools.canOpen} closeRef={closeRef} entityFocus={entityFocus}
          annotationStatsByAttachment={annotationStatsByAttachment} goneAttachmentIds={goneAttachmentIds}
          onSelectTab={(nextTab) => { if (nextTab !== dossierTab) guardDossierUnmount(nextTab, () => setDossierTab(nextTab)); }}
          onRequestClose={() => guardDossierUnmount(null, () => setDossierOpen(false))}
          onOpenTask={onOpenTask} onCheckItem={(itemKey, checked, rev) => { void checkItem(itemKey, checked, rev); }}
          onOpenWorkspaceTools={() => workspaceTools.openOverlay("files")}
          onCloseDraft={() => setCloseDraft({ task, preview: data.closePreview })}
          onPropertiesDirtyChange={handlePropertiesDirty} onDossierHistoryBriefDirtyChange={handleDossierHistoryBriefDirty}
          onBriefReceipt={handleBriefReceipt} onStorageSwitched={markAttachmentGone}
          onOpenLightbox={setLightbox} onOpenHtmlPreview={setHtmlPreviewId}
          onLocateAttachment={(id) => navigateEntity({ kind: "attachment", id, label: id })}
          onAttachStage={canAttach ? setAttachTarget : undefined} onResetRejectCount={resetRejectCount}
          onRefresh={async () => Boolean(await refreshDetail(false))} onChanged={onChanged}
        />
        <DetailModals
          data={data} closed={closed} connections={connections} templates={templates} projectDefaultTemplateId={projectDefaultTemplateId}
          closeDraft={closeDraft} closePending={closeOperation.pending} closeRef={closeRef} backRef={backRef}
          attachTarget={attachTarget} lightbox={lightbox} htmlPreviewId={htmlPreviewId} authRequired={authRequired}
          share={share} workspaceTools={workspaceTools} leaveDialog={leaveDialog}
          onCloseCancel={() => setCloseDraft(null)} onCloseConfirm={(reason) => void submitClose(reason)}
          onAttachTargetChange={setAttachTarget} onLightboxChange={setLightbox} onHtmlPreviewClose={() => setHtmlPreviewId(null)}
          onStorageSwitched={markAttachmentGone} onJumpToComment={jumpToComment}
          onRefresh={() => { void refreshDetail(false); }} onChanged={onChanged}
        />
      </div>
    </ThreadSlotContextProvider>
  );
}
