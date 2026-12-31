import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FormEvent } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { MAX_ATTACHMENT_BYTES, errorText } from "@/lib/labels";
import type { LightboxOpenRequest } from "./attachment-media";
import { buildAnnotationStatsByAttachment } from "./comment-attachments-view";
import { CommentCard, kindLabel } from "./comment-card";
import { CommentComposer } from "./comment-composer";
import type { ComposerTray, PendingUploadDraft } from "./comment-composer-extras";
import {
  findCommentScrollport,
  getReadingBounds,
  getVisualViewportHeight,
  measureFollowAnchorRect,
  scrollTargetIntoSafeBand,
  scrollToRevealInDockBand,
  syncDockedComposerLayout,
  type Rect,
} from "./comment-dock-geometry";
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
import { sheetReceiptLabel } from "./sheet/sheet-comment-receipt";
import { SheetLocalRow, type RunDisplay, type SheetResolveRun } from "./sheet/sheet-chat-entry";
import { renderChatBlocks, SheetRoutingControls, SheetStageFolds, SheetUnknownNotice } from "./sheet/sheet-timeline";
import { useSheetReading } from "./sheet/use-sheet-reading";
import type { SheetTimelineController } from "./sheet/sheet-types";

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & {
  attempt?: number; kind?: StageRunDto["kind"]; driverType?: StageRunDto["driverType"];
  capabilities?: Pick<NonNullable<StageRunDto["capabilities"]>, "interactiveChat">;
  paseoAgentTitle?: string | null; provider?: string | null;
};
type RevealTarget = { id: string | null; itemId: string | null; section?: number | null; block: "nearest" | "center"; highlight: boolean; inSafeBand?: boolean };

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
  onChanged, unified = null, composerPortal = false, composerContainer = null,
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
  unified?: SheetTimelineController | null;
  composerPortal?: boolean; composerContainer?: HTMLElement | null;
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
  const lastAvoidedRef = useRef<{
    commentId: string;
    itemId: string | null;
    scrollTop: number;
    vvHeight: number;
    anchorOffset: { top: number; height: number } | null;
  } | null>(null);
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

  useLayoutEffect(() => {
    const box = feed.current;
    if (!box) return;
    const anchor = earlierAnchor.current;
    if (anchor) {
      earlierAnchor.current = null;
      const port = box.closest<HTMLElement>(".sheet-scroll, .inbox-detail, .content");
      if (port) port.scrollTop = anchor.top + (port.scrollHeight - anchor.height);
    }
    const reveal = revealTarget.current;
    if (!reveal) return;
    const target = reveal.id
      ? reveal.section != null
        ? box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"] [data-comment-section="${reveal.section}"]`)
        : reveal.itemId
          ? box.querySelector<HTMLElement>(`[data-comment-item="${CSS.escape(`${reveal.id}:${reveal.itemId}`)}"]`)
          : box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"]`)
      : [...box.querySelectorAll<HTMLElement>("[data-comment-id]")].at(-1);
    if (!target) {
      if (reveal.section != null) revealTarget.current = null;
      return;
    }
    revealTarget.current = null;
    const scrollport = findCommentScrollport(box);
    if (reveal.inSafeBand && scrollport) {
      scrollTargetIntoSafeBand(scrollport, target, getReadingBounds(box));
      lastAvoidedRef.current = {
        commentId: reveal.id ?? "",
        itemId: reveal.itemId,
        scrollTop: scrollport.scrollTop,
        vvHeight: getVisualViewportHeight(),
        anchorOffset: null,
      };
      userScrolledAwayRef.current = false;
    } else {
      target.scrollIntoView({ block: reveal.block, inline: "nearest" });
    }
    if (reveal.highlight && reveal.id) {
      setHighlight({ commentId: reveal.id, itemId: reveal.itemId, section: reveal.section ?? null });
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlight(null), 2400);
    }
  }, [rows, windowSize, expanded, revealTick]);

  useLayoutEffect(() => {
    const dock = composerFormRef.current;
    if (!dock) return;
    return syncDockedComposerLayout(dock, docked);
  }, [docked]);

  useLayoutEffect(() => {
    if (!docked || !followTarget) {
      lastAvoidedRef.current = null;
      userScrolledAwayRef.current = false;
      return;
    }
    const box = feed.current;
    const dock = composerFormRef.current;
    const scrollport = findCommentScrollport(box);
    if (!box || !dock || !scrollport) return;

    const onScroll = () => {
      const last = lastAvoidedRef.current;
      if (!last) return;
      if (Math.abs(scrollport.scrollTop - last.scrollTop) > 24) {
        userScrolledAwayRef.current = true;
      }
    };
    const onVvResize = () => {
      const nextHeight = getVisualViewportHeight();
      const last = lastAvoidedRef.current;
      if (!last || userScrolledAwayRef.current) return;
      if (nextHeight > last.vvHeight) {
        last.vvHeight = nextHeight;
        return;
      }
      if (nextHeight === last.vvHeight) return;
      requestAnimationFrame(() => {
        const latestLast = lastAvoidedRef.current;
        if (!latestLast || dock.dataset.docked !== "true" || userScrolledAwayRef.current) return;
        const latestHeight = getVisualViewportHeight();
        if (latestHeight >= latestLast.vvHeight) return;
        const safeBounds = getReadingBounds(box, { includeDock: false });
        const dockRect = dock.getBoundingClientRect();
        if (dockRect.height <= 0) return;
        const card = latestLast.itemId
          ? null
          : box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(followTarget.commentId)}"]`);
        const anchorRect = latestLast.anchorOffset && card
          ? (() => {
              const cardRect = card.getBoundingClientRect();
              const top = cardRect.top + latestLast.anchorOffset.top;
              return { top, bottom: top + latestLast.anchorOffset.height };
            })()
          : measureFollowAnchorRect(box, followTarget.commentId, followTarget.itemId, Math.max(0, safeBounds.bottom - dockRect.height - safeBounds.top - 16));
        if (!anchorRect) return;
        const effectiveDockTop = Math.min(dockRect.top, safeBounds.bottom - dockRect.height);
        const safeBottom = effectiveDockTop - 8;
        if (anchorRect.bottom <= safeBottom && latestHeight > latestLast.vvHeight - 20) return;
        scrollToRevealInDockBand(scrollport, anchorRect, safeBounds.top, effectiveDockTop, 8);
        lastAvoidedRef.current = {
          commentId: followTarget.commentId,
          itemId: followTarget.itemId,
          scrollTop: scrollport.scrollTop,
          vvHeight: latestHeight,
          anchorOffset: latestLast.anchorOffset,
        };
      });
    };
    scrollport.addEventListener("scroll", onScroll, { passive: true });
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onVvResize);
    return () => {
      scrollport.removeEventListener("scroll", onScroll);
      vv?.removeEventListener("resize", onVvResize);
    };
  }, [docked, followTarget]);

  useLayoutEffect(() => {
    const pending = pendingFollowAvoidance.current;
    if (!pending) return;
    pendingFollowAvoidance.current = null;
    const box = feed.current;
    const dock = composerFormRef.current;
    if (!box || !dock || dock.dataset.docked !== "true") return;
    const scrollport = findCommentScrollport(box);
    if (!scrollport) return;
    const dockRect = dock.getBoundingClientRect();
    if (dockRect.height <= 0) return;
    const safeBounds = getReadingBounds(box, { includeDock: false });
    const safeTop = safeBounds.top;
    const effectiveDockTop = Math.min(dockRect.top, safeBounds.bottom - dockRect.height);
    const safeBandHeight = Math.max(0, effectiveDockTop - safeTop - 12);
    const anchorRect = pending.sourceRect && pending.sourceRect.height > 0
      ? { top: pending.sourceRect.top, bottom: pending.sourceRect.bottom }
      : measureFollowAnchorRect(box, pending.commentId, pending.itemId, safeBandHeight);
    let anchorOffset: { top: number; height: number } | null = null;
    if (pending.sourceRect && pending.sourceRect.height > 0 && !pending.itemId) {
      const card = box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(pending.commentId)}"]`);
      if (card) {
        const cardRect = card.getBoundingClientRect();
        anchorOffset = { top: pending.sourceRect.top - cardRect.top, height: pending.sourceRect.height };
      }
    }
    if (anchorRect) scrollToRevealInDockBand(scrollport, anchorRect, safeTop, effectiveDockTop);
    lastAvoidedRef.current = {
      commentId: pending.commentId,
      itemId: pending.itemId,
      scrollTop: scrollport.scrollTop,
      vvHeight: getVisualViewportHeight(),
      anchorOffset,
    };
    userScrolledAwayRef.current = false;
  }, [followAvoidTick]);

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
        const outcome = await unified.sendChat(text);
        if (outcome.kind === "rejected") {
          setError(outcome.displayText || errorText(new Error("rejected")));
          return;
        }
        setBody("");
        setMentions([]);
        autoDraft.current = null;
        if (outcome.kind === "accepted") notify(message("sheetChatAccepted"));
        else notify(message("sheetLocalUnknown"));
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
    const comment = row.comment;
    const parent = comment.parentCommentId ? commentById.get(comment.parentCommentId) ?? null : null;
    const stage = comment.scope === "stage" && comment.scopeStageId
      ? stages.find((item) => item.id === comment.scopeStageId) ?? null : null;
    const routeBadge = unified?.pairedCommentIds.has(comment.id) ? <>
      <Badge tone="success">{t("sheetRouteBoth")}</Badge>
      {lateTarget ? <Badge tone="neutral">{t("sheetLateTarget", resolveRun(lateTarget)?.stageLabel ?? lateTarget)}</Badge> : null}
    </> : null;
    return (
      <CommentCard key={row.rowKey} comment={comment} row={{ commentId: row.commentId, at: row.at, actorType: row.actorType, actorName: row.actorName, body: row.body, mentions: row.mentions, notifications: row.notifications }} firstInGroup={firstInGroup} readOnly={readOnly}
        taskId={taskId}
        attachmentsById={attachmentsById}
        artifactsById={artifactsById}
        acceptanceKeySet={acceptanceKeySet}
        runIdSet={runIdSet}
        annotationStatsByAttachment={annotationStatsByAttachment}
        expanded={expanded.has(comment.id)}
        following={!readOnly && followTarget?.commentId === comment.id && followTarget.itemId === null}
        followingItemId={!readOnly && followTarget?.commentId === comment.id ? followTarget.itemId : null}
        highlight={highlight?.commentId === comment.id && highlight.itemId == null && highlight.section == null}
        highlightedItemId={highlight?.commentId === comment.id ? highlight.itemId : null}
        highlightedSection={highlight?.commentId === comment.id ? highlight.section : null}
        parentComment={parent} stageName={stage?.name ?? null}
        routeBadge={routeBadge}
        richRender={Boolean(unified)}
        receiptLabel={unified ? (receipt) => sheetReceiptLabel(unified, comment.id, receipt) : undefined}
        onToggleExpand={(open) => setExpanded((current) => {
          const next = new Set(current);
          if (open) next.add(comment.id); else next.delete(comment.id);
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
  const reading = useSheetReading({
    enabled: Boolean(unified), readOnly, attachments, artifacts, contentVersion: unified ? `${unified.activeItems.length}:${unified.activeItems.at(-1)?.entry.text.length ?? 0}:${rows.length}:${unified.folds.filter((f) => f.expanded).length}` : rows.length,
    onOpenLightbox, onOpenHtmlPreview, onNavigateEntity,
    onAppendQuote: (quoted) => { setBody((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")}\n\n${quoted}\n` : `${quoted}\n`)); setFocusTick((n) => n + 1); },
  });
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
          onDrop={handleComposerDrop}
          onPaste={handleComposerPaste}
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
      {unified ? <SheetStageFolds controller={unified} resolveRun={resolveRun} activeRun={activeRun} activeStageKind={activeStageKind} entryActions={reading.entryActions} renderComment={(id, lateTarget) => {
        const row = rows.find((entry) => entry.commentId === id);
        return row ? renderCommentCard(row, true, lateTarget) : null;
      }} /> : null}
      {openEntries.length > 0 ? (
        <Disclosure className="activity-open-queue" open={queueOpen} onOpenChange={setQueueOpen}
          summary={<span className="comment-open-title">{t("commentOpenQueue")}</span>}
          meta={<Badge tone="warning" className="comment-open-count">{openEntries.length}</Badge>}>
          <ul className="open-queue-list">
            {openEntries.map((entry) => (
              <li key={entry.key}>
                <button type="button" className="open-queue-item" onClick={() => locateTarget(entry.commentId, entry.itemId)}>
                  <span className="comment-ref">{entry.ref}</span>
                  <Badge tone="neutral">{kindLabel(t, entry.kind)}</Badge>
                  <span className="open-queue-summary">{entry.summary}</span>
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div ref={feed} className="activity" role="log" aria-live="polite" aria-relevant="additions">
        {hiddenCount > 0 ? <button type="button" className="linkish inbox-earlier" onClick={loadEarlier}>{t("inboxLoadEarlier", hiddenCount)}</button> : null}
        {unified && sheetBlocks ? (
          sheetBlocks.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : (() => {
            let lastAgentKey: string | null = null;
            return sheetBlocks.map((block) => {
              if (block.kind === "processGroup" || block.kind === "chat") {
                const rendered = renderChatBlocks([block], resolveRun, lastAgentKey, reading.entryActions);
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
    </fieldset>
  );
}
