import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowLeft, ArrowUp, ChevronDown, MessageSquare, Plus, Sparkles, Square } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import type { ChatEntry } from "@shared/dto/stage-chat";
import type { RewindModeDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import { display, message, type DisplayText } from "@/lib/messages";
import {
  fetchSubagentTimelineApi,
  forkAgentApi,
  rewindAgentApi,
} from "@/features/workspace-controls/api";
import { AttachmentTray } from "@/features/workspace-controls/attachment-tray";
import { DailyControlBar } from "@/features/workspace-controls/daily-control-bar";
import { useComposerDictation } from "@/features/voice/use-voice-dictation";
import { QueueTray } from "@/features/workspace-controls/queue-tray";
import { RewindDialog, supportedRewindModes } from "@/features/workspace-controls/rewind-dialog";
import { SlashMentionPopover } from "@/features/workspace-controls/slash-mention-popover";
import { useSlashMention } from "@/features/workspace-controls/use-slash-mention";
import { SubagentsStrip } from "@/features/workspace-controls/subagents-strip";
import { WorkspaceHeader } from "@/features/workspace-controls/workspace-header";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";
import { SheetChatEntryRow, SheetLocalRow, type SheetResolveRun } from "@/views/detail/sheet/sheet-chat-entry";
import { MOBILE_SHEET_MAX_WIDTH, useMobileSheetComposer } from "@/views/detail/sheet/mobile-composer-state";
import { formatMarkdownQuote } from "@/views/detail/sheet/sheet-turn-actions";
import { projectForDirectory } from "@/features/board/free-sessions";
import { appendQuoteDraft, SideChatPane } from "@/features/side-chat/side-chat-pane";
import type { SideChatMainContext } from "@/features/side-chat/side-chat-targets";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { ResolvedWatchPin, WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import { WatchPinsStrip } from "@/features/side-chat/watch-pins-strip";
import { CrystallizePreviewBar } from "@/features/crystallize/crystallize-preview-bar";
import { CrystallizeUndoBar } from "@/features/crystallize/crystallize-undo-bar";
import { useCrystallize } from "@/features/crystallize/use-crystallize";
import { ThreadSlotContextProvider } from "@/features/plugins/slot-context";
import { CommentSelectionBar } from "@/views/detail/comment-selection-bar";
import { ArchivedAgentBanner, ArchivedReadOnlyFooter, ManagedReadOnlyFooter } from "./archived-agent-banner";
import { useWorkspaceChat } from "./use-workspace-chat";

export function WorkspaceSheetView({
  connectionId,
  workspaceId,
  requestedAgentId,
  connections,
  projects = [],
  templates = [],
  dispatchEnabled = true,
  activeTasks = [],
  visible,
  watchPins = null,
  resolvedWatchPins = [],
  taskEventNotice = null,
  onSideChatOpenChange,
  onTaskChanged,
  onExpired,
  onBackToDeck,
  onOpenWorkspace,
  onOpenTask,
}: {
  connectionId: string;
  workspaceId: string;
  requestedAgentId: string | null;
  connections: ConnectionDto[];
  projects?: ProjectDto[];
  templates?: WorkflowTemplateDto[];
  dispatchEnabled?: boolean;
  activeTasks?: TaskDto[];
  visible: boolean;
  watchPins?: WatchPinsModel | null;
  resolvedWatchPins?: ResolvedWatchPin[];
  taskEventNotice?: TaskEventNotice | null;
  onSideChatOpenChange?: (open: boolean) => void;
  onTaskChanged?: () => void;
  onExpired?: () => void;
  onBackToDeck: () => void;
  onOpenWorkspace: (connectionId: string, workspaceId: string, agentId?: string | null, mode?: "push" | "replace") => void;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [draft, setDraft] = useState("");
  const [turnBehavior, setTurnBehavior] = useState<"queue" | "steer">("queue");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<DisplayText | null>(null);
  const [dragging, setDragging] = useState(false);
  const [rewindTarget, setRewindTarget] = useState<ChatEntry | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [catalog, setCatalog] = useState<ConnectionDto["modelCatalog"]>(null);
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const [pendingSideInsert, setPendingSideInsert] = useState<{ text: string; tick: number; scopeKey: string } | null>(null);
  const [composerFocusTick, setComposerFocusTick] = useState(0);
  const sideInsertTickRef = useRef(0);
  const wsFormRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isMobile = !useMinWidth(MOBILE_SHEET_MAX_WIDTH + 1);

  const onSelectAgentUrl = useCallback(
    (agentId: string) => onOpenWorkspace(connectionId, workspaceId, agentId, "replace"),
    [connectionId, workspaceId, onOpenWorkspace],
  );

  const chat = useWorkspaceChat({
    connectionId,
    workspaceId,
    requestedAgentId,
    visible,
    onSelectAgentUrl,
  });

  // B7: /api/connections/:id/catalog returns top-level ConnectionDto["modelCatalog"] ({ providers, profiles, ... }).
  const conn = useMemo(() => connections.find((c) => c.id === connectionId) ?? null, [connections, connectionId]);
  useEffect(() => {
    if (conn?.modelCatalog) {
      setCatalog(conn.modelCatalog);
      return;
    }
    let cancelled = false;
    void api.request<ConnectionDto["modelCatalog"]>(`/api/connections/${encodeURIComponent(connectionId)}/catalog`)
      .then((res) => {
        if (!cancelled && res && Array.isArray(res.providers)) setCatalog(res);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [connectionId, conn?.modelCatalog]);

  const agent = chat.activeAgent;
  const managedOwner = agent?.managedTask ?? null;
  const isReadOnly = chat.archived || managedOwner !== null;
  const isRunning = agent?.status === "running" || agent?.status === "initializing";
  const hostFeatures = chat.detail?.hostFeatures ?? conn?.hostFeatures ?? null;
  const rewindModes = useMemo(() => supportedRewindModes(agent?.capabilities), [agent?.capabilities]);
  const unknownLocked = chat.unknownItems.length > 0;

  const dictation = useComposerDictation({
    enabled: !isReadOnly && Boolean(agent),
    connectionId,
    dictationSupported: hostFeatures?.dictation === true,
    scopeKey: `ws:${connectionId}:${workspaceId}:${agent?.id ?? ""}`,
    textareaRef,
    value: draft,
    onApplyText: useCallback((nextText: string) => { setDraft(nextText); }, []),
  });

  const slashMention = useSlashMention({
    enabled: !isReadOnly && Boolean(agent),
    connectionId,
    workspaceId,
    commands: chat.commands,
    text: draft,
    onReplaceText: useCallback((nextText: string, nextCaret: number) => {
      setDraft(nextText);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
    }, []),
  });

  const resolveRun = useCallback<SheetResolveRun>(() => ({
    stageLabel: agent?.title || agent?.id || t("workspaceBadgeFree"),
    agentTitle: agent?.title || agent?.model || agent?.provider || t("sheetChatActorAgent"),
    model: agent?.model ?? null,
  }), [agent, t]);

  function handleDraftChange(nextValue: string, caret: number) {
    setDraft(nextValue);
    slashMention.onTextCaretChange(nextValue, caret);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (slashMention.handleKeyDown(event)) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitMessage();
    }
  }

  async function submitMessage(event?: FormEvent) {
    event?.preventDefault();
    if (sending || isReadOnly || unknownLocked) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSending(true);
    setSendError(null);
    try {
      const outcome = await chat.sendMessage(trimmed, isRunning ? turnBehavior : "queue");
      if (outcome.ok) {
        setDraft("");
        slashMention.closeTrigger();
        if (outcome.status === "unknown") notify(message("sheetLocalUnknown"));
      } else {
        setSendError(outcome.error);
      }
    } finally {
      setSending(false);
    }
  }

  async function handleFiles(files: File[]) {
    if (!hostFeatures?.uploadedImageAttachments) return;
    const err = await chat.uploadFiles(files);
    if (err) notify(err);
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files ?? []);
    if (files.length === 0 || !hostFeatures?.uploadedImageAttachments) return;
    event.preventDefault();
    void handleFiles(files);
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    setDragging(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0 && hostFeatures?.uploadedImageAttachments) void handleFiles(files);
  }

  async function handleFork(entry: ChatEntry) {
    if (!agent) return;
    try {
      const res = await forkAgentApi(
        { kind: "free", connectionId, agentId: agent.id },
        {
          clientRequestId: createClientMessageId(),
          ...(entry.messageId ? { boundaryMessageId: entry.messageId } : {}),
        },
      );
      if (res.status === "created") {
        notify(message("ctrlForkCreated"));
        onOpenWorkspace(connectionId, res.workspaceId || workspaceId, res.agent.id, "push");
      } else {
        notify(message("ctrlForkUnknown"));
        chat.refresh();
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }

  async function handleConfirmRewind(mode: RewindModeDto, confirmFiles: boolean) {
    if (!agent || !rewindTarget?.messageId) return;
    setRewinding(true);
    try {
      await rewindAgentApi(
        { kind: "free", connectionId, agentId: agent.id },
        { messageId: rewindTarget.messageId, mode, confirmFiles },
      );
      notify(message("ctrlRewindSuccess"));
      setRewindTarget(null);
      chat.refresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setRewinding(false);
    }
  }

  const ws = chat.detail?.workspace;
  const displayTitle = ws?.title || ws?.name || workspaceId;
  const mainScopeKey = `ws:${connectionId}:${workspaceId}:${agent?.id ?? ""}`;
  const matchedProject = useMemo(
    () => (ws?.workspaceDirectory ? projectForDirectory(projects, connectionId, ws.workspaceDirectory) : null),
    [projects, connectionId, ws?.workspaceDirectory],
  );
  const sideChatContext = useMemo<SideChatMainContext>(() => ({
    kind: "workspace",
    connectionId,
    workspaceId,
    cwd: ws?.workspaceDirectory ?? null,
    projectId: matchedProject?.id ?? null,
    agentId: agent?.id ?? null,
  }), [connectionId, workspaceId, ws?.workspaceDirectory, matchedProject?.id, agent?.id]);

  // INV-SC-ISOLATION: Collapse side chat & discard pending inserts on main workspace/agent change.
  const prevMainScopeRef = useRef(mainScopeKey);
  useEffect(() => {
    if (prevMainScopeRef.current === mainScopeKey) return;
    prevMainScopeRef.current = mainScopeKey;
    setSideChatOpen(false);
    setPendingSideInsert(null);
  }, [mainScopeKey]);

  useEffect(() => {
    if (!onSideChatOpenChange) return;
    onSideChatOpenChange(sideChatOpen);
    return () => onSideChatOpenChange(false);
  }, [onSideChatOpenChange, sideChatOpen]);

  const handleSendToSideChat = useCallback((rawText: string) => {
    const tick = ++sideInsertTickRef.current;
    setSideChatOpen(true);
    setPendingSideInsert({ text: rawText, tick, scopeKey: mainScopeKey });
  }, [mainScopeKey]);

  const handleSideInsertConsumed = useCallback((tick: number) => {
    setPendingSideInsert((current) => (current && current.tick === tick ? null : current));
  }, []);

  const handleBringFromSideChat = useCallback((quotedText: string) => {
    if (isReadOnly) return;
    setDraft((prev) => appendQuoteDraft(prev, quotedText));
    setComposerFocusTick((tick) => tick + 1);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [isReadOnly]);

  const triggerStopAgent = useCallback(() => {
    if (stopping) return;
    setStopping(true);
    void chat.stopAgent()
      .then(() => notify(message("ctrlStoppedAgent")))
      .catch((e) => notify(e instanceof ApiError ? e.displayText : errorText(e)))
      .finally(() => setStopping(false));
  }, [stopping, chat]);

  const mobileComposer = useMobileSheetComposer({
    enabled: !isReadOnly,
    focusTick: composerFocusTick,
    formRef: wsFormRef,
    textareaRef,
    signals: {
      hasDraft: draft.trim().length > 0,
      hasAttachments: chat.attachments.length > 0 || chat.uploadingCount > 0,
      hasRefs: false,
      hasFollowTarget: false,
      hasQueueItems: chat.queueItems.length > 0,
      hasUnknownItems: unknownLocked,
      hasError: sendError !== null,
      hasTrayOpen: false,
      hasPopoverOpen: slashMention.trigger !== null || dictation.isOverlayOpen,
      hasStagedSwitch: chat.stagedProviderSwitch !== null,
      dragging,
    },
  });
  const wsStatusDotTone = managedOwner || isRunning ? "primary" : chat.archived ? "warning" : "neutral";
  const crystallize = useCrystallize({
    connectionId,
    connectionName: chat.detail?.connectionName || conn?.name || connectionId,
    workspaceId,
    workspaceTitle: displayTitle,
    workspaceDirectory: ws?.workspaceDirectory ?? null,
    hostOnline: conn ? conn.freshness === "live" : Boolean(chat.detail),
    archived: chat.archived,
    agent,
    entries: chat.entries,
    projects,
    templates,
    dispatchEnabled,
    onRefreshChat: chat.refresh,
    onTaskChanged,
  });
  const wsSendDisabled = !agent || sending || unknownLocked || draft.trim().length === 0;
  const wsPlaceholder = mobileComposer.collapsed
    ? (isRunning ? t("sheetMobileChatRunningPlaceholder") : t("sheetMobileWorkspacePlaceholder"))
    : (isRunning ? t("wsRunningPlaceholder") : t("wsFreeChatPlaceholder"));

  return (
    <ThreadSlotContextProvider connectionId={connectionId} workspaceId={workspaceId} agentId={agent?.id ?? null}>
    <div className="sheet-shell ws-sheet-shell" data-sidechat-open={sideChatOpen ? "true" : undefined}>
      <header className="sheet-fixed-head ws-sheet-head">
        {isMobile ? (
          <div className="ws-mobile-top-row">
            <button
              type="button"
              className="sheet-mobile-icon-btn"
              aria-label={t("wsBackToDeck")}
              title={t("wsBackToDeck")}
              onClick={onBackToDeck}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
            <div className="ws-mobile-title-wrap">
              <i className={`dot ${wsStatusDotTone}`} aria-hidden="true" />
              <h1 className="ws-mobile-title">{displayTitle}</h1>
              {managedOwner ? (
                <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge>
              ) : chat.archived ? (
                <Badge tone="warning">{t("workspaceStatusArchivedReadOnly")}</Badge>
              ) : null}
            </div>
            {crystallize.canTrigger ? (
              <button
                type="button"
                className="sheet-mobile-icon-btn crystallize-mobile-trigger"
                aria-label={t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}
                title={t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}
                aria-pressed={crystallize.open}
                onClick={crystallize.toggleOpen}
              >
                <Sparkles size={17} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="sheet-mobile-icon-btn"
              aria-label={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
              title={t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}
              aria-pressed={sideChatOpen}
              onClick={() => setSideChatOpen((open) => !open)}
            >
              <MessageSquare size={17} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <>
            <div className="ws-sheet-topline">
              <Button type="button" variant="ghost" size="sm" onClick={onBackToDeck}>
                <ArrowLeft size={14} aria-hidden="true" />
                <span>{t("wsBackToDeck")}</span>
              </Button>
              <div className="ws-sheet-top-badges">
                {managedOwner ? (
                  <Badge tone="primary">{t("workspaceBadgeManaged")}</Badge>
                ) : chat.archived ? (
                  <Badge tone="warning">{t("workspaceStatusArchivedReadOnly")}</Badge>
                ) : isRunning ? (
                  <Badge tone="primary">{t("workspaceStatusRunning")}</Badge>
                ) : (
                  <Badge tone="neutral">{t("workspaceBadgeFree")}</Badge>
                )}
                {crystallize.canTrigger ? (
                  <Button type="button" size="sm" variant={crystallize.open ? "default" : "outline"} aria-pressed={crystallize.open} onClick={crystallize.toggleOpen}>
                    <Sparkles size={13} aria-hidden="true" />
                    <span>{t(crystallize.open ? "crystallizeActionClose" : "crystallizeActionButton")}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-pressed={sideChatOpen}
                  onClick={() => setSideChatOpen((open) => !open)}
                >
                  <MessageSquare size={13} aria-hidden="true" />
                  <span>{t(sideChatOpen ? "sideChatToggleClose" : "sideChatToggleOpen")}</span>
                </Button>
              </div>
            </div>
            <div className="ws-sheet-title-row">
              <h1 className="ws-sheet-title break">{displayTitle}</h1>
              {ws?.workspaceDirectory || ws?.branch ? (
                <span className="meta mono ws-sheet-path">
                  {[ws.workspaceDirectory, ws.branch].filter(Boolean).join(" · ")}
                </span>
              ) : null}
            </div>
          </>
        )}
        {chat.detail && ws ? (
          <WorkspaceHeader
            mode="free"
            connectionId={connectionId}
            connectionName={chat.detail.connectionName}
            workspace={ws}
            agents={chat.detail.agents}
            activeAgentId={agent?.id ?? null}
            managedTaskOwner={chat.detail.managedTaskOwner}
            hostFeatures={chat.detail.hostFeatures}
            providers={catalog?.providers ?? []}
            onSelectWorkspace={(cid, wid) => onOpenWorkspace(cid, wid, null, "push")}
            onSelectAgent={(aid) => onOpenWorkspace(connectionId, workspaceId, aid, "push")}
            onRefresh={chat.refresh}
            onNewAgentCreated={(aid) => {
              chat.refresh();
              onOpenWorkspace(connectionId, workspaceId, aid, "push");
            }}
          />
        ) : null}
        {watchPins ? (
          <WatchPinsStrip pins={resolvedWatchPins} onOpenTask={onOpenTask} onUnpin={watchPins.unpin} />
        ) : null}
      </header>

      <div className="sheet-body ws-sheet-body">
        {chat.error ? <p className="note bad">{display(chat.error, language)}</p> : null}
        {managedOwner ? (
          <div className="ws-managed-banner" role="status">
            <span>{t("wsManagedAgentNotice", managedOwner.taskTitle)}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => onOpenTask(managedOwner.taskId)}>
              {t("wsGoToTaskSheet")}
            </Button>
          </div>
        ) : null}
        {chat.archived && !managedOwner ? (
          <ArchivedAgentBanner
            supportsNativeUnarchive={hostFeatures?.unarchiveAgent === true}
            restoring={chat.restoring}
            error={chat.restoreError}
            onRestore={() => void chat.restoreArchivedAgent().then((ok) => { if (ok) notify(message("wsRestoreAgentSuccess")); })}
          />
        ) : null}
        {agent && !chat.archived ? (
          <SubagentsStrip
            subagents={chat.subagents}
            onLoadTimeline={(subId) => fetchSubagentTimelineApi({ kind: "free", connectionId, agentId: agent.id }, subId)}
          />
        ) : null}

        {chat.hasOlder ? (
          <button type="button" className="linkish inbox-earlier" disabled={chat.loadingEarlier} onClick={() => void chat.loadEarlier()}>
            {t("sheetLoadEarlier")}
          </button>
        ) : null}

        {chat.loading && chat.entries.length === 0 ? (
          <p className="meta">{t("ctrlCompletionLoading")}</p>
        ) : !agent ? (
          <p className="empty">{t("wsEmptyAgents")}</p>
        ) : chat.entries.length === 0 && chat.visibleLocalItems.length === 0 ? (
          <p className="tiny">{t("noEntriesHereYet")}</p>
        ) : (
          <div className="activity ws-sheet-timeline" role="log" aria-live="polite">
            {chat.entries.map((entry) => (
              <SheetChatEntryRow
                key={`${entry.seq}:${entry.kind}`}
                item={{
                  key: `${entry.seq}`,
                  entry,
                  role: "active",
                  targetRunId: null,
                  windowRunId: null,
                  unprovenReason: null,
                }}
                resolveRun={resolveRun}
                surface="workspace-sheet"
                actions={{
                  readOnly: isReadOnly,
                  onQuote: (raw) => {
                    const q = formatMarkdownQuote(raw);
                    if (!q) return;
                    setDraft((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${q}\n` : `${q}\n`));
                    setComposerFocusTick((tick) => tick + 1);
                    textareaRef.current?.focus();
                  },
                  onSendToSideChat: handleSendToSideChat,
                  onFork: hostFeatures?.agentForkContext && entry.messageId && !isRunning
                    ? () => void handleFork(entry)
                    : undefined,
                  onRewind: !isReadOnly && !isRunning && entry.kind === "user" && entry.messageId && rewindModes.length > 0
                    ? () => setRewindTarget(entry)
                    : undefined,
                }}
              />
            ))}
            {chat.visibleLocalItems.map((item) => (
              <SheetLocalRow
                key={item.key}
                item={item}
                reconciling={chat.reconciling}
                onReconcile={(target) => void chat.reconcile(target)}
              />
            ))}
          </div>
        )}
        <CrystallizePreviewBar model={crystallize} onOpenTask={onOpenTask} />
      </div>

      <div className="sheet-composer-dock ws-sheet-composer">
        <CrystallizeUndoBar model={crystallize} agentId={agent?.id ?? null} managedTaskId={managedOwner?.taskId ?? null} onOpenTask={onOpenTask} />
        {managedOwner ? (
          <ManagedReadOnlyFooter />
        ) : isReadOnly ? (
          <ArchivedReadOnlyFooter />
        ) : (
          <form
            ref={wsFormRef}
            className={dragging ? "ws-composer-box dragging" : "ws-composer-box"}
            data-mobile-collapsed={mobileComposer.collapsed ? "true" : undefined}
            data-mobile-expanded={mobileComposer.active && mobileComposer.expanded ? "true" : undefined}
            onSubmit={(e) => void submitMessage(e)}
            onFocusCapture={mobileComposer.onFocusCapture}
            onBlurCapture={mobileComposer.onBlurCapture}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            {chat.stagedProviderSwitch ? (
              <div className="ws-cross-provider-banner" role="status">
                <span>
                  {t(
                    "ctrlCrossProviderBanner",
                    [chat.stagedProviderSwitch.provider, chat.stagedProviderSwitch.model].filter(Boolean).join(" · "),
                  )}
                </span>
                <button type="button" className="linkish" onClick={() => chat.setStagedProviderSwitch(null)}>
                  {t("ctrlCrossProviderCancel")}
                </button>
              </div>
            ) : null}
            <QueueTray
              items={chat.queueItems}
              onPromote={(mid) => void chat.promoteQueued(mid).then(() => notify(message("ctrlQueuePromoted"))).catch((e) => notify(e instanceof ApiError ? e.displayText : errorText(e)))}
              onWithdraw={(mid) => void chat.withdrawQueued(mid).then(() => notify(message("ctrlQueueWithdrawn"))).catch((e) => notify(e instanceof ApiError ? e.displayText : errorText(e)))}
            />
            <AttachmentTray
              items={chat.attachments}
              uploadingCount={chat.uploadingCount}
              onRemove={chat.removeAttachment}
            />
            {slashMention.trigger && !mobileComposer.collapsed ? (
              <SlashMentionPopover
                trigger={slashMention.trigger}
                items={slashMention.items}
                selectedIndex={slashMention.selectedIndex}
                loading={slashMention.trigger.kind === "mention" && slashMention.mentionLoading}
                onSelect={slashMention.applyItem}
                onClose={slashMention.closeTrigger}
              />
            ) : null}
            {sendError ? <p className="note bad">{display(sendError, language)}</p> : null}
            {mobileComposer.active ? (
              <div className="sheet-composer-input-row">
                {mobileComposer.collapsed ? (
                  <button
                    type="button"
                    className="sheet-mobile-plus-btn"
                    aria-expanded="false"
                    aria-label={t("sheetComposerExpand")}
                    title={t("sheetComposerExpand")}
                    onClick={() => mobileComposer.expand(true)}
                  >
                    <Plus size={18} aria-hidden="true" />
                    {mobileComposer.hasHiddenDraft ? <i className="sheet-mobile-draft-dot" aria-hidden="true" /> : null}
                  </button>
                ) : null}
                <textarea
                  ref={textareaRef}
                  className="ws-composer-input"
                  rows={mobileComposer.collapsed ? 1 : 2}
                  value={draft}
                  disabled={!agent || sending || unknownLocked}
                  placeholder={wsPlaceholder}
                  onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                />
                {mobileComposer.collapsed ? (
                  <>
                    {isRunning ? (
                      <button
                        type="button"
                        className="sheet-mobile-stop-btn"
                        data-no-composer-expand="true"
                        disabled={stopping}
                        aria-label={t("ctrlStopAgent")}
                        title={t("ctrlStopAgent")}
                        onClick={triggerStopAgent}
                      >
                        <span className="sheet-mobile-stop-pill">
                          <Square size={12} fill="currentColor" aria-hidden="true" />
                        </span>
                      </button>
                    ) : null}
                    <button
                      type="submit"
                      className="sheet-mobile-send-btn"
                      data-no-composer-expand="true"
                      disabled={wsSendDisabled}
                      aria-label={t("sheetSendChat")}
                      title={t("sheetSendChat")}
                    >
                      <span className="sheet-mobile-send-pill">
                        <ArrowUp size={16} aria-hidden="true" />
                      </span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="sheet-mobile-collapse-btn"
                    data-no-composer-expand="true"
                    aria-label={t("sheetComposerCollapse")}
                    title={t("sheetComposerCollapse")}
                    onClick={() => {
                      slashMention.closeTrigger();
                      dictation.cancel();
                      mobileComposer.collapse();
                    }}
                  >
                    <ChevronDown size={18} aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <textarea
                ref={textareaRef}
                className="ws-composer-input"
                rows={2}
                value={draft}
                disabled={!agent || sending || unknownLocked}
                placeholder={wsPlaceholder}
                onChange={(e) => handleDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
              />
            )}
            <DailyControlBar
              connectionId={connectionId}
              running={isRunning}
              disabled={!agent || sending}
              submitDisabled={wsSendDisabled}
              uploadSupported={hostFeatures?.uploadedImageAttachments === true}
              attachmentCount={chat.attachments.length}
              onPickFiles={(files) => void handleFiles(files)}
              modelConfig={{
                provider: agent?.provider ?? "",
                modelId: agent?.model ?? null,
                modeId: agent?.modeId ?? null,
                thinkingOptionId: agent?.thinkingOptionId ?? null,
              }}
              providers={catalog?.providers ?? []}
              profiles={catalog?.profiles ?? []}
              providerSwitchingSupported={hostFeatures?.providerSwitching === true}
              stagedProviderSwitch={chat.stagedProviderSwitch}
              onApplyConfig={async (next) => {
                await chat.applyConfig(next);
                notify(message("ctrlConfigApplied"));
              }}
              onStageProviderSwitch={chat.setStagedProviderSwitch}
              usage={agent?.lastUsage}
              turnBehavior={turnBehavior}
              onTurnBehaviorChange={setTurnBehavior}
              onStop={triggerStopAgent}
              stopping={stopping}
              dictation={dictation}
            />
          </form>
        )}
      </div>

      <SideChatPane
        open={sideChatOpen}
        mainScopeKey={mainScopeKey}
        mainContext={sideChatContext}
        mainReadOnly={isReadOnly}
        connections={connections}
        activeTasks={activeTasks}
        visible={visible}
        taskEventNotice={taskEventNotice}
        pendingInsert={pendingSideInsert}
        onPendingInsertConsumed={handleSideInsertConsumed}
        onClose={() => setSideChatOpen(false)}
        onBringToMain={handleBringFromSideChat}
        onOpenTask={onOpenTask}
        onExpired={onExpired}
      />

      <RewindDialog
        open={rewindTarget !== null}
        modes={rewindModes}
        busy={rewinding}
        onOpenChange={(open) => { if (!open) setRewindTarget(null); }}
        onConfirm={handleConfirmRewind}
      />
      <CommentSelectionBar enabled={!chat.loading} resetKey={mainScopeKey} surface="workspace-sheet" />
    </div>
    </ThreadSlotContextProvider>
  );
}
