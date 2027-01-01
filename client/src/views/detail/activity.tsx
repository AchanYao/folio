import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FormEvent } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentDto,
  CommentEntityRefDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import type { CommentKind } from "@shared/vocab";
import { AttachmentTray } from "@/features/workspace-controls/attachment-tray";
import { DailyControlBar } from "@/features/workspace-controls/daily-control-bar";
import { useComposerDictation } from "@/features/voice/use-voice-dictation";
import { QueueTray } from "@/features/workspace-controls/queue-tray";
import { RewindDialog } from "@/features/workspace-controls/rewind-dialog";
import { SlashMentionPopover } from "@/features/workspace-controls/slash-mention-popover";
import { SubagentsStrip } from "@/features/workspace-controls/subagents-strip";
import { useSlashMention } from "@/features/workspace-controls/use-slash-mention";
import { useTaskRunControls } from "@/features/workspace-controls/use-task-run-controls";
import type { OpenFileLinkHandler } from "@/features/workspace-tools/use-workspace-tools-controller";
import { api } from "@/lib/api";
import { MAX_ATTACHMENT_BYTES, errorText } from "@/lib/labels";
import type { LightboxOpenRequest } from "./attachment-media";
import { buildAnnotationStatsByAttachment } from "./comment-attachments-view";
import { ActivityCommentRow, ActivityOpenQueue } from "./activity-comment-row";
import { CommentComposer } from "./comment-composer";
import type { ComposerTray, PendingUploadDraft } from "./comment-composer-extras";
import { findCommentScrollport, type Rect } from "./comment-dock-geometry";
import { useCommentScrollDock, type AvoidedState, type RevealTarget } from "./use-comment-scroll-dock";
import { buildFollowDraft, resolveFollowStage } from "./comment-outline";
import { CommentSelectionBar } from "./comment-selection-bar";
import {
  buildOpenEntries,
  commentTimeline,
  groupRows,
  sameMentions,
  trimmedDraft,
} from "./comment-timeline-utils";
import { notificationSummary } from "./comment-notifications";
import { createCommentDraftHandlers } from "./comment-draft-handlers";
import { submitCommentDraft } from "./comment-submit";
import { buildSheetFeed } from "./sheet/sheet-feed";
import { formatProviderModelLabel, formatSheetAgentTitle } from "./sheet/sheet-format";
import { SheetLocalRow, type RunDisplay, type SheetResolveRun } from "./sheet/sheet-chat-entry";
import { renderChatBlocks, SheetRoutingControls, SheetStageFolds, SheetUnknownNotice } from "./sheet/sheet-timeline";
import { useSheetReading } from "./sheet/use-sheet-reading";
import type { SheetTimelineController } from "./sheet/sheet-types";

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & {
  attempt?: number; kind?: StageRunDto["kind"]; driverType?: StageRunDto["driverType"];
  status?: string;
  connectionId?: string | null;
  paseoWorkspaceId?: string | null;
  paseoAgentId?: string | null;
  capabilities?: Pick<NonNullable<StageRunDto["capabilities"]>, "interactiveChat">;
  paseoAgentTitle?: string | null; provider?: string | null;
  usage?: StageRunDto["usage"];
};

export function ActivityPanel({
  taskId,
  comments,
  stages = [],
  archivedStages = [],
  runs = [],
  attachments = [],
  artifacts = [],
  acceptanceItems = [],
  currentStageId = null,
  commentStageIds,
  readOnly = false,
  externalFocusTick = 0,
  externalJumpComment = null,
  onOpenLightbox,
  onOpenHtmlPreview,
  onNavigateEntity,
  onDirtyChange,
  onChanged,
  connections = [],
  onOpenWorkspace,
  unified = null,
  composerPortal = false,
  composerContainer = null,
  onSendToSideChat,
  onOpenWorkspaceFile,
  externalInsertDraft = null,
  onExternalInsertConsumed,
}: {
  taskId: string;
  comments: CommentDto[];
  stages?: CommentStage[];
  archivedStages?: Pick<TaskStageDto, "id" | "name">[];
  runs?: CommentRun[];
  attachments?: AttachmentDto[];
  artifacts?: ArtifactDto[];
  acceptanceItems?: AcceptanceChecklistItemDto[];
  currentStageId?: string | null;
  commentStageIds?: string[];
  readOnly?: boolean;
  externalFocusTick?: number;
  externalJumpComment?: { commentId: string; tick: number } | null;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onNavigateEntity?: (ref: CommentEntityRefDto) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onChanged: () => void;
  connections?: ConnectionDto[];
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  unified?: SheetTimelineController | null;
  composerPortal?: boolean;
  composerContainer?: HTMLElement | null;
  onSendToSideChat?: (rawText: string) => void;
  onOpenWorkspaceFile?: OpenFileLinkHandler;
  externalInsertDraft?: { text: string; tick: number } | null;
  onExternalInsertConsumed?: (tick: number) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [body, setBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const [intent, setIntent] = useState<CommentKind>("note");
  const [recordCrossStage, setRecordCrossStage] = useState(false);
  const [commentOnly, setCommentOnly] = useState(false);
  const [followTarget, setFollowTarget] = useState<{ commentId: string; itemId: string | null } | null>(null);
  const [pendingUploads, setPendingUploads] = useState<PendingUploadDraft[]>([]);
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>([]);
  const [selectedArtifactIds, setSelectedArtifactIds] = useState<string[]>([]);
  const [selectedRefs, setSelectedRefs] = useState<CommentEntityRefDto[]>([]);
  const [tray, setTray] = useState<ComposerTray>(null);
  const [composerDragging, setComposerDragging] = useState(false);
  const nextUploadSeq = useRef(1);
  const pendingUploadsRef = useRef<PendingUploadDraft[]>(pendingUploads);
  pendingUploadsRef.current = pendingUploads;
  const [queueOpen, setQueueOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [highlight, setHighlight] = useState<{ commentId: string; itemId: string | null; section: number | null } | null>(null);
  const highlightTimer = useRef<number | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  const [focusTick, setFocusTick] = useState(0);
  const autoDraft = useRef<{ body: string; mentions: CommentMention[] } | null>(null);
  const submission = useRef<{ payload: string; id: string } | null>(null);
  const eligible = readOnly ? [] : stages.filter((stage) => stage.kind === "agent" && commentStageIds?.includes(stage.id));
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const draftHandlers = createCommentDraftHandlers({
    readOnly,
    pending: op.pending,
    filesMaxBytes: MAX_ATTACHMENT_BYTES,
    selectedAttachmentIds,
    pendingUploads,
    selectedArtifactIds,
    selectedRefs,
    nextUploadSeq,
    setError,
    setPendingUploads,
    setSelectedAttachmentIds,
    setSelectedArtifactIds,
    setSelectedRefs,
    setComposerDragging,
  });
  const {
    addPendingFiles, removePendingUpload, toggleExistingAttachment, toggleExistingArtifact, toggleEntityRef,
    handleComposerPaste, handleDragOver, handleDragLeave, handleComposerDrop,
  } = draftHandlers;
  const feed = useRef<HTMLDivElement>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const revealTarget = useRef<RevealTarget | null>(null);
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null);
  const pendingFollowAvoidance = useRef<{ commentId: string; itemId: string | null; sourceRect: Rect | null } | null>(null);
  const lastAvoidedRef = useRef<AvoidedState | null>(null);
  const userScrolledAwayRef = useRef(false);
  const [followAvoidTick, setFollowAvoidTick] = useState(0);
  const [pinnedStartCommentId, setPinnedStartCommentId] = useState<string | null>(null);
  const commentById = useMemo(() => new Map(comments.map((comment) => [comment.id, comment])), [comments]);
  const attachmentsById = useMemo(() => new Map(attachments.map((item) => [item.id, item])), [attachments]);
  const artifactsById = useMemo(() => new Map(artifacts.map((item) => [item.id, item])), [artifacts]);
  const acceptanceKeySet = useMemo(() => new Set(acceptanceItems.map((item) => item.itemKey)), [acceptanceItems]);
  const runIdSet = useMemo(() => new Set(runs.map((item) => item.id)), [runs]);
  const annotationStatsByAttachment = useMemo(() => buildAnnotationStatsByAttachment(comments), [comments]);
  const rows = useMemo(() => commentTimeline(comments), [comments]);
  const [windowSize, setWindowSize] = useState(20);
  const effectiveWindowSize = useMemo(() => {
    if (!pinnedStartCommentId) return windowSize;
    const pinnedIndex = rows.findIndex((row) => row.commentId === pinnedStartCommentId);
    if (pinnedIndex < 0) return windowSize;
    return Math.max(windowSize, rows.length - pinnedIndex);
  }, [pinnedStartCommentId, rows, windowSize]);
  const hiddenCount = Math.max(0, rows.length - effectiveWindowSize);
  const visibleRows = useMemo(
    () => (hiddenCount > 0 ? rows.slice(rows.length - effectiveWindowSize) : rows),
    [rows, hiddenCount, effectiveWindowSize],
  );
  const docked = !readOnly && followTarget !== null;
  const groups = useMemo(() => groupRows(visibleRows), [visibleRows]);
  const openEntries = useMemo(() => buildOpenEntries(comments), [comments]);
  const composerHasChat = Boolean(unified?.chatRoute);
  const followActive = followTarget !== null;
  const chatOnly = composerHasChat && !commentOnly && !recordCrossStage && !followActive;
  const doubleWrite = composerHasChat && !commentOnly && recordCrossStage && !followActive;
  const unknownLocked = Boolean(unified && unified.unknownItems.length > 0);
  const sheetBlocks = useMemo(() => {
    if (!unified) return null;
    const folded = new Set(unified.folds.flatMap((fold) => fold.expanded ? fold.entries.map((entry) => entry.commentId) : []));
    return buildSheetFeed(visibleRows.filter((row) => !folded.has(row.commentId)), unified, rows);
  }, [unified, visibleRows, rows]);
  const resolveRun = useCallback<SheetResolveRun>((runId) => {
    if (!runId) return null;
    const run = runs.find((item) => item.id === runId);
    const stage = run ? stages.find((item) => item.id === run.taskStageId) : null;
    const display: RunDisplay = {
      stageLabel: stage ? `${stage.position + 1}·${stage.name}` : runId,
      agentTitle: formatSheetAgentTitle(run?.paseoAgentTitle, stage?.name, t("sheetChatActorAgent")),
      model: formatProviderModelLabel(run?.provider),
    };
    return display;
  }, [runs, stages, t]);
  useEffect(() => {
    if (!composerHasChat) setRecordCrossStage(false);
  }, [composerHasChat]);
  const followRefLabel = followTarget
    ? (() => {
        const target = commentById.get(followTarget.commentId);
        return target ? `${target.ref || `#C${target.seq}`}${followTarget.itemId ? `.${followTarget.itemId}` : ""}` : null;
      })()
    : null;

  useEffect(() => () => {
    if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
    for (const draft of pendingUploadsRef.current) {
      if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
    }
  }, []);

  const hasDraftExtras = pendingUploads.length > 0 || selectedAttachmentIds.length > 0 || selectedArtifactIds.length > 0 || selectedRefs.length > 0;
  const dirty = (!readOnly && (body.trim().length > 0 || followTarget !== null || hasDraftExtras)) || op.pending;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  const appliedExternalFocus = useRef(0);
  useEffect(() => {
    if (!externalFocusTick || externalFocusTick === appliedExternalFocus.current) return;
    appliedExternalFocus.current = externalFocusTick;
    setFocusTick((value) => value + 1);
  }, [externalFocusTick]);

  const appliedExternalJump = useRef(0);
  const runExternalJump = useEffectEvent((commentId: string) => {
    locateTarget(commentId, null);
  });
  useEffect(() => {
    if (!externalJumpComment || externalJumpComment.tick === appliedExternalJump.current) return;
    appliedExternalJump.current = externalJumpComment.tick;
    runExternalJump(externalJumpComment.commentId);
  }, [externalJumpComment]);

  // A8: Consume external side-chat bring-back quote at most once and notify parent to clear it.
  const appliedExternalInsert = useRef(0);
  useEffect(() => {
    if (!externalInsertDraft || externalInsertDraft.tick === appliedExternalInsert.current) return;
    appliedExternalInsert.current = externalInsertDraft.tick;
    if (!readOnly && externalInsertDraft.text.trim()) {
      const quoted = externalInsertDraft.text;
      setBody((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${quoted}\n` : `${quoted}\n`));
      setFocusTick((value) => value + 1);
    }
    onExternalInsertConsumed?.(externalInsertDraft.tick);
  }, [externalInsertDraft, readOnly, onExternalInsertConsumed]);

  useCommentScrollDock({
    feed,
    composerFormRef,
    docked,
    followTarget,
    earlierAnchor,
    revealTarget,
    pendingFollowAvoidance,
    lastAvoidedRef,
    userScrolledAwayRef,
    highlightTimer,
    setHighlight,
    rowsLength: rows.length,
    windowSize,
    expanded,
    revealTick,
    followAvoidTick,
  });

  function loadEarlier() {
    const box = feed.current;
    const port = findCommentScrollport(box);
    if (port) earlierAnchor.current = { height: port.scrollHeight, top: port.scrollTop };
    const nextSize = effectiveWindowSize + 20;
    if (followTarget || op.pending) {
      const nextStartId = rows[Math.max(0, rows.length - nextSize)]?.commentId ?? null;
      if (nextStartId) setPinnedStartCommentId(nextStartId);
    } else {
      setPinnedStartCommentId(null);
    }
    setWindowSize(nextSize);
  }

  function locateTarget(commentId: string, itemId: string | null = null, inSafeBand = false) {
    const rowIndex = rows.findIndex((row) => row.commentId === commentId);
    if (rowIndex >= 0) {
      const needed = rows.length - rowIndex;
      setWindowSize((size) => Math.max(size, effectiveWindowSize, needed));
      if (pinnedStartCommentId) {
        const pinnedIndex = rows.findIndex((row) => row.commentId === pinnedStartCommentId);
        if (pinnedIndex >= 0 && rowIndex < pinnedIndex) {
          setPinnedStartCommentId(followTarget || op.pending ? rows[rowIndex]!.commentId : null);
        }
      }
    }
    setExpanded((current) => {
      if (current.has(commentId)) return current;
      const next = new Set(current);
      next.add(commentId);
      return next;
    });
    revealTarget.current = { id: commentId, itemId, block: "center", highlight: true, inSafeBand };
    setRevealTick((value) => value + 1);
  }

  function locateSection(commentId: string, section: number) {
    setExpanded((current) => {
      if (current.has(commentId)) return current;
      const next = new Set(current);
      next.add(commentId);
      return next;
    });
    revealTarget.current = { id: commentId, itemId: null, section, block: "center", highlight: true };
    setRevealTick((value) => value + 1);
  }

  function startFollow(
    commentId: string,
    itemId: string | null,
    kind: "question" | "change_request",
    quote: string | null = null,
    sourceRect: Rect | null = null,
  ) {
    setError(null);
    // Discard any stale ordinary-post auto-reveal so it cannot yank the user away while following.
    revealTarget.current = null;
    if (!pinnedStartCommentId) {
      const oldestVisibleCommentId = visibleRows[0]?.commentId ?? null;
      if (oldestVisibleCommentId) setPinnedStartCommentId(oldestVisibleCommentId);
    }
    const sameTarget = followTarget !== null
      && followTarget.commentId === commentId
      && followTarget.itemId === itemId;
    setRecordCrossStage(false);
    setCommentOnly(false);
    setFollowTarget({ commentId, itemId });
    setIntent(kind);
    const target = commentById.get(commentId);
    const stage = target ? resolveFollowStage(target, runs, currentStageId, eligible) : null;
    const auto = autoDraft.current;
    const matchesAuto = auto !== null && body === auto.body && sameMentions(mentions, auto.mentions);
    const appendSameQuote = quote !== null && sameTarget && body.trim().length > 0;
    const untouched = !appendSameQuote && (body.trim().length === 0 || matchesAuto);
    const next = untouched
      ? buildFollowDraft({ body: "", mentions: [], quote, stage })
      : buildFollowDraft({ body, mentions, quote, stage, quoteTrailingBreak: appendSameQuote });
    setBody(next.body);
    setMentions(next.mentions);
    autoDraft.current = untouched && next.body.trim().length > 0
      ? { body: next.body, mentions: next.mentions }
      : appendSameQuote && matchesAuto
        ? { body: next.body, mentions: next.mentions }
        : null;
    pendingFollowAvoidance.current = { commentId, itemId, sourceRect };
    setFollowAvoidTick((value) => value + 1);
    setFocusTick((value) => value + 1);
  }

  function cancelFollow() {
    const auto = autoDraft.current;
    if (auto && body === auto.body && sameMentions(mentions, auto.mentions)) {
      setBody("");
      setMentions([]);
      autoDraft.current = null;
    }
    setFollowTarget(null);
    setIntent("note");
    if (pinnedStartCommentId) {
      setWindowSize((size) => Math.max(size, effectiveWindowSize));
      setPinnedStartCommentId(null);
    }
  }

  async function patchComment(commentId: string, payload: Record<string, unknown>) {
    if (readOnly || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${commentId}`, { method: "PATCH", body: JSON.stringify(payload) });
      notify(message("commentSaved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  function clearComposer() {
    for (const draft of pendingUploads) {
      if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
    }
    setBody("");
    setMentions([]);
    autoDraft.current = null;
    setIntent("note");
    setFollowTarget(null);
    setPendingUploads([]);
    setSelectedAttachmentIds([]);
    setSelectedArtifactIds([]);
    setSelectedRefs([]);
    setTray(null);
    setRecordCrossStage(false);
  }

  function revealResult(commentId: string | null) {
    revealTarget.current = commentId
      ? { id: commentId, itemId: null, block: "nearest", highlight: false }
      : null;
    setRevealTick((value) => value + 1);
  }

  function handleRecordCrossStageChange(next: boolean) {
    setError(null);
    setRecordCrossStage(next);
    if (next && mentions.length) setMentions([]);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (readOnly || op.pending || unknownLocked) return;
    if (chatOnly && unified) {
      if (hasDraftExtras) { setError(message("sheetChatExtrasRequireComment")); return; }
      const text = body.trim();
      if (!text) {
        setError(message("sheetChatBodyRequired"));
        return;
      }
      if (!op.begin()) return;
      setError(null);
      try {
        const behavior = runControls.isRunning ? runControls.turnBehavior : "queue";
        const uploadIds = runControls.attachments.map((a) => a.uploadId);
        const outcome = behavior === "steer" || uploadIds.length > 0
          ? await unified.sendChat(text, {
              activeTurnBehavior: behavior,
              ...(uploadIds.length > 0 ? { uploadIds } : {}),
            })
          : await unified.sendChat(text);
        if (outcome.kind === "rejected") {
          setError(outcome.displayText || errorText(new Error("rejected")));
          return;
        }
        setBody("");
        setMentions([]);
        runControls.clearAttachments();
        autoDraft.current = null;
        if (outcome.kind === "accepted") {
          notify(message("sheetChatAccepted"));
          runControls.refresh();
        } else {
          notify(message("sheetLocalUnknown"));
        }
      } finally { op.end(); }
      return;
    }
    const stageChat = doubleWrite && unified?.activeRunId
      ? { expectedRunId: unified.activeRunId, mode: "work_turn" as const }
      : undefined;
    const draftBody = trimmedDraft(body, stageChat ? [] : mentions);
    if (!draftBody.body) {
      if (hasDraftExtras || chatOnly) setError(message("commentBodyRequired"));
      return;
    }
    if (!op.begin()) return;
    setError(null);
    const wasFollowing = followTarget !== null;
    if (wasFollowing) {
      // Pin the oldest visible comment BEFORE async uploads/POST so concurrent refreshes never evict it.
      revealTarget.current = null;
      if (!pinnedStartCommentId) {
        const oldestVisibleCommentId = visibleRows[0]?.commentId ?? null;
        if (oldestVisibleCommentId) setPinnedStartCommentId(oldestVisibleCommentId);
      }
    }
    try {
      await submitCommentDraft({
        taskId,
        body: draftBody.body,
        mentions: draftBody.mentions,
        intent,
        followTarget,
        pendingUploads,
        selectedAttachmentIds,
        selectedArtifactIds,
        selectedRefs,
        wasFollowing,
        submission,
        stageChat,
        onPendingUploads: setPendingUploads,
        onClear: clearComposer,
        onReveal: revealResult,
        onError: setError,
        onUnconfirmed: unified?.recordUnknownSubmission,
        onPosted: (comment) => {
          const receipts = comment?.notifications ?? [];
          notify(receipts.length ? wrapMessage("commentPostedWithNotification", notificationSummary(receipts)) : message("commentPosted"));
          onChanged();
        },
      });
    } finally { op.end(); }
  }

  function renderCommentCard(row: (typeof rows)[number], firstInGroup: boolean, lateTarget?: string | null) {
    return (
      <ActivityCommentRow
        key={row.rowKey}
        row={row}
        firstInGroup={firstInGroup}
        lateTarget={lateTarget}
        taskId={taskId}
        readOnly={readOnly}
        stages={stages}
        commentById={commentById}
        attachmentsById={attachmentsById}
        artifactsById={artifactsById}
        acceptanceKeySet={acceptanceKeySet}
        runIdSet={runIdSet}
        annotationStatsByAttachment={annotationStatsByAttachment}
        expanded={expanded.has(row.comment.id)}
        followTarget={followTarget}
        highlight={highlight}
        unified={unified}
        resolveRun={resolveRun}
        onToggleExpand={(commentId, open) => setExpanded((current) => {
          const next = new Set(current);
          if (open) next.add(commentId); else next.delete(commentId);
          return next;
        })}
        onFollow={startFollow}
        onPatch={(commentId, payload) => { void patchComment(commentId, payload); }}
        onJump={(parentId, itemId) => locateTarget(parentId, itemId)}
        onSectionJump={locateSection}
        onOpenLightbox={onOpenLightbox}
        onOpenHtmlPreview={onOpenHtmlPreview}
        onNavigateEntity={onNavigateEntity}
      />
    );
  }

  const activeRun = unified?.activeRunId ? runs.find((run) => run.id === unified.activeRunId) ?? null : null;
  const activeStageKind = (activeRun ? stages.find((stage) => stage.id === activeRun.taskStageId) : currentStageId ? stages.find((stage) => stage.id === currentStageId) : null)?.kind ?? null;
  const runControls = useTaskRunControls({
    taskId,
    activeRun: activeRun ? {
      runId: activeRun.id,
      connectionId: activeRun.connectionId ?? null,
      workspaceId: activeRun.paseoWorkspaceId ?? null,
      agentId: activeRun.paseoAgentId ?? null,
      driverType: activeRun.driverType ?? null,
      status: activeRun.status ?? "running",
      provider: activeRun.provider ?? null,
      usage: activeRun.usage ?? null,
    } : null,
    connections,
    enabled: Boolean(unified && composerPortal && !readOnly),
    timelineVersion: unified ? `${unified.activeItems.length}:${unified.streamStatus}` : "",
    onOpenWorkspace,
    onChanged,
  });
  const taskTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const dictation = useComposerDictation({
    enabled: Boolean(chatOnly && runControls.active && composerPortal && composerContainer && !readOnly), connectionId: runControls.connectionId, dictationSupported: runControls.hostFeatures?.dictation === true,
    scopeKey: `${taskId}:${runControls.connectionId ?? ""}:${activeRun?.id ?? ""}`, textareaRef: taskTextareaRef, value: body, mentions, onApplyText: (nextBody, _, nextMentions) => { setBody(nextBody); setMentions(nextMentions); },
  });
  const slashMention = useSlashMention({
    enabled: Boolean(chatOnly && runControls.active && !readOnly),
    connectionId: runControls.connectionId,
    workspaceId: runControls.workspaceId,
    commands: runControls.commands,
    text: body,
    onReplaceText: useCallback((nextText: string, nextCaret: number) => {
      setBody(nextText);
      window.requestAnimationFrame(() => {
        taskTextareaRef.current?.focus();
        taskTextareaRef.current?.setSelectionRange(nextCaret, nextCaret);
      });
    }, []),
  });
  const reading = useSheetReading({
    enabled: Boolean(unified), readOnly, attachments, artifacts, contentVersion: unified ? `${unified.activeItems.length}:${unified.activeItems.at(-1)?.entry.text.length ?? 0}:${rows.length}:${unified.folds.filter((f) => f.expanded).length}` : rows.length,
    onOpenLightbox, onOpenHtmlPreview, onNavigateEntity,
    onAppendQuote: (quoted) => { setBody((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${quoted}\n` : `${quoted}\n`)); setFocusTick((n) => n + 1); },
    onSendToSideChat,
    onOpenWorkspaceFile,
  });
  const { fork: runFork, setRewindTarget: runSetRewindTarget, active: runControlsActive, isRunning: runControlsRunning, rewindModes: runRewindModes, hostFeatures: runHostFeatures } = runControls;
  const entryActions = useMemo(() => ({
    ...reading.entryActions,
    ...(runControlsActive ? {
      onFork: !runControlsRunning && runHostFeatures?.agentForkContext === true
        ? (entry: Parameters<typeof runFork>[0]) => { void runFork(entry); }
        : undefined,
      onRewind: !runControlsRunning && runRewindModes.length > 0
        ? (entry: Parameters<typeof runSetRewindTarget>[0]) => { runSetRewindTarget(entry); }
        : undefined,
    } : {}),
  }), [reading.entryActions, runControlsActive, runControlsRunning, runRewindModes.length, runHostFeatures?.agentForkContext, runFork, runSetRewindTarget]);
  const handleChatOrCommentDrop: typeof handleComposerDrop = (event) => {
    if (!(chatOnly && runControls.active)) { handleComposerDrop(event); return; }
    setComposerDragging(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    if (runControls.hostFeatures?.uploadedImageAttachments === true) void runControls.uploadFiles(files);
  };
  const handleChatOrCommentPaste: typeof handleComposerPaste = (event) => {
    if (!(chatOnly && runControls.active)) { handleComposerPaste(event); return; }
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    if (runControls.hostFeatures?.uploadedImageAttachments === true) void runControls.uploadFiles(files);
  };
  const composerNode = !readOnly ? (
        <CommentComposer
          formRef={composerFormRef}
          compact={composerPortal}
          docked={docked}
          dragging={composerDragging}
          pending={op.pending}
          body={body}
          mentions={mentions}
          intent={intent}
          followTarget={followTarget}
          followRefLabel={followRefLabel}
          eligible={chatOnly || doubleWrite ? [] : eligible}
          focusTick={focusTick}
          placeholder={unified ? (chatOnly ? t("sheetChatPlaceholder") : t("sheetCommentPlaceholder")) : undefined}
          submitLabel={unified && chatOnly ? t("sheetSendChat") : undefined}
          submitDisabled={unknownLocked}
          hideIntent={chatOnly}
          hideTools={chatOnly}
          routingSlot={unified ? (
            <SheetRoutingControls
              controller={unified}
              recordCrossStage={recordCrossStage}
              commentOnly={commentOnly}
              followActive={followActive}
              onRecordCrossStageChange={handleRecordCrossStageChange}
              onCommentOnlyChange={setCommentOnly}
            />
          ) : undefined}
          noticeSlot={unified ? <SheetUnknownNotice controller={unified} /> : undefined}
          topSlot={chatOnly && runControls.active ? (
            <>
              <QueueTray
                items={runControls.queueItems}
                onPromote={(mid) => void runControls.promote(mid)}
                onWithdraw={(mid) => void runControls.withdraw(mid)}
              />
              <AttachmentTray
                items={runControls.attachments}
                uploadingCount={runControls.uploadingCount}
                onRemove={runControls.removeAttachment}
              />
              {slashMention.trigger ? (
                <SlashMentionPopover
                  trigger={slashMention.trigger}
                  items={slashMention.items}
                  selectedIndex={slashMention.selectedIndex}
                  loading={slashMention.trigger.kind === "mention" && slashMention.mentionLoading}
                  onSelect={slashMention.applyItem}
                  onClose={slashMention.closeTrigger}
                />
              ) : null}
            </>
          ) : undefined}
          textareaRef={taskTextareaRef}
          onCaretChange={slashMention.onTextCaretChange}
          onExtraKeyDown={slashMention.handleKeyDown}
          mobileSheet={composerPortal ? { activeChat: Boolean(unified && chatOnly), running: Boolean(chatOnly && runControls.active && runControls.isRunning), stopping: runControls.stopping, onStop: chatOnly && runControls.active && runControls.isRunning ? () => void runControls.stop() : undefined, hasAttachments: Boolean(chatOnly && runControls.active && (runControls.attachments.length > 0 || runControls.uploadingCount > 0)), hasQueueItems: Boolean(chatOnly && runControls.active && runControls.queueItems.length > 0), hasUnknownItems: unknownLocked, hasError: Boolean(error), hasPopoverOpen: Boolean(chatOnly && runControls.active && (slashMention.trigger || dictation.isOverlayOpen)), onCollapseExtra: () => { slashMention.closeTrigger(); dictation.cancel(); } } : undefined}
          controlBarSlot={chatOnly && runControls.active && composerPortal ? (
            <DailyControlBar
              connectionId={runControls.connectionId}
              running={runControls.isRunning}
              disabled={op.pending}
              submitDisabled={unknownLocked}
              readOnlyConfig
              uploadSupported={runControls.hostFeatures?.uploadedImageAttachments === true}
              attachmentCount={runControls.attachments.length}
              onPickFiles={(files) => void runControls.uploadFiles(files)}
              modelConfig={runControls.modelConfig}
              usage={runControls.usage}
              turnBehavior={runControls.turnBehavior}
              onTurnBehaviorChange={runControls.setTurnBehavior}
              onStop={() => void runControls.stop()}
              stopping={runControls.stopping}
              dictation={dictation}
            />
          ) : undefined}
          pendingUploads={pendingUploads}
          selectedAttachmentIds={selectedAttachmentIds}
          selectedArtifactIds={selectedArtifactIds}
          selectedRefs={selectedRefs}
          tray={tray}
          attachments={attachments}
          artifacts={artifacts}
          acceptanceItems={acceptanceItems}
          stages={stages}
          archivedStages={archivedStages}
          runs={runs}
          attachmentsById={attachmentsById}
          artifactsById={artifactsById}
          onSubmit={send}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleChatOrCommentDrop}
          onPaste={handleChatOrCommentPaste}
          onBodyChange={(nextBody, nextMentions) => { setBody(nextBody); setMentions(nextMentions); }}
          onIntentChange={setIntent}
          onJumpToFollow={() => {
            if (!followTarget) return;
            setTray(null);
            locateTarget(followTarget.commentId, followTarget.itemId, true);
          }}
          onCancelFollow={cancelFollow}
          onAddFiles={addPendingFiles}
          onRemovePending={removePendingUpload}
          onToggleAttachment={toggleExistingAttachment}
          onToggleArtifact={toggleExistingArtifact}
          onToggleRef={toggleEntityRef}
          onSetTray={setTray}
        />
  ) : null;
  return (
    <fieldset ref={reading.rootRef} className="section activity-panel" disabled={op.pending} aria-busy={op.pending}
      data-read-only={readOnly ? "true" : undefined} data-docked={docked ? "true" : undefined}>
      {reading.findBar}
      {runControls.active ? <SubagentsStrip subagents={runControls.subagents} onLoadTimeline={runControls.loadSubagentTimeline} /> : null}
      {unified ? <SheetStageFolds controller={unified} resolveRun={resolveRun} activeRun={activeRun} activeStageKind={activeStageKind} entryActions={reading.entryActions} renderComment={(id, lateTarget) => {
        const row = rows.find((entry) => entry.commentId === id);
        return row ? renderCommentCard(row, true, lateTarget) : null;
      }} /> : null}
      <ActivityOpenQueue openEntries={openEntries} queueOpen={queueOpen} onOpenChange={setQueueOpen} onLocate={locateTarget} />
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div ref={feed} className="activity" role="log" aria-live="polite" aria-relevant="additions">
        {hiddenCount > 0 ? <button type="button" className="linkish inbox-earlier" onClick={loadEarlier}>{t("inboxLoadEarlier", hiddenCount)}</button> : null}
        {unified && sheetBlocks ? (
          sheetBlocks.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : (() => {
            let lastAgentKey: string | null = null;
            return sheetBlocks.map((block) => {
              if (block.kind === "processGroup" || block.kind === "chat") {
                const rendered = renderChatBlocks([block], resolveRun, lastAgentKey, entryActions);
                lastAgentKey = rendered.lastAgentKey;
                return rendered.nodes[0];
              }
              lastAgentKey = null;
              if (block.kind === "pairedComment") return renderCommentCard(block.row, true, block.item.role === "late" ? block.item.targetRunId : null);
              if (block.kind === "local") return <SheetLocalRow key={block.key} item={block.item} reconciling={unified.reconciling} onReconcile={unified.reconcile} />;
              return <section key={block.key} className="activity-group" data-actor-kind={block.actorType}>{block.rows.map((row, index) => renderCommentCard(row, index === 0))}</section>;
            });
          })()
        ) : groups.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : groups.map((group) => (
          <section key={group.key} className="activity-group" data-actor-kind={group.actorType}>{group.rows.map((row, index) => renderCommentCard(row, index === 0))}</section>
        ))}
      </div>
      {composerPortal ? (composerNode && composerContainer ? createPortal(<fieldset className="sheet-composer-fieldset" disabled={op.pending} aria-busy={op.pending}>{composerNode}</fieldset>, composerContainer) : null) : composerNode}
      <CommentSelectionBar enabled={!readOnly && !op.pending} resetKey={taskId}
        onFollow={(commentId, kind, quote, sourceRect) => startFollow(commentId, null, kind, quote, sourceRect)} />
      {reading.overlays}
      <RewindDialog
        open={runControls.rewindTarget !== null}
        modes={runControls.rewindModes}
        busy={runControls.rewinding}
        onOpenChange={(open) => { if (!open) runControls.setRewindTarget(null); }}
        onConfirm={runControls.confirmRewind}
      />
    </fieldset>
  );
}
