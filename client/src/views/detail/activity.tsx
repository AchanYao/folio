import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, FormEvent } from "react";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentDto,
  CommentEntityRefDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import {
  COMMENT_ARTIFACTS_MAX,
  COMMENT_ATTACHMENTS_MAX,
  COMMENT_REFS_MAX,
} from "@shared/comment-semantics";
import type { CommentKind } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { api } from "@/lib/api";
import { MAX_ATTACHMENT_BYTES, errorText } from "@/lib/labels";
import { isImageMime, type LightboxOpenRequest } from "./attachment-media";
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

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & { attempt?: number };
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
  onChanged,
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
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [body, setBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const [intent, setIntent] = useState<CommentKind>("note");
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
      const port = box.closest<HTMLElement>(".inbox-detail, .content");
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

  function addPendingFiles(files: File[]) {
    if (readOnly || op.pending || files.length === 0) return;
    setError(null);
    const additions: PendingUploadDraft[] = [];
    let remaining = COMMENT_ATTACHMENTS_MAX - selectedAttachmentIds.length - pendingUploads.length;
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setError(message("fileTooLarge", file.name));
        continue;
      }
      if (remaining <= 0) {
        setError(message("commentAttachmentsCapReached", COMMENT_ATTACHMENTS_MAX));
        break;
      }
      remaining -= 1;
      const previewUrl = isImageMime(file.type) ? URL.createObjectURL(file) : null;
      additions.push({
        localId: `pending-${nextUploadSeq.current++}`,
        file,
        previewUrl,
        uploadedAttachmentId: null,
      });
    }
    if (additions.length) setPendingUploads((current) => [...current, ...additions]);
  }

  function removePendingUpload(localId: string) {
    setError(null);
    setPendingUploads((current) => {
      const target = current.find((item) => item.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return current.filter((item) => item.localId !== localId);
    });
  }

  function toggleExistingAttachment(id: string) {
    setError(null);
    if (selectedAttachmentIds.includes(id)) {
      setSelectedAttachmentIds((current) => current.filter((item) => item !== id));
      return;
    }
    if (selectedAttachmentIds.length + pendingUploads.length >= COMMENT_ATTACHMENTS_MAX) {
      setError(message("commentAttachmentsCapReached", COMMENT_ATTACHMENTS_MAX));
      return;
    }
    setSelectedAttachmentIds((current) => (current.includes(id) ? current : [...current, id]));
  }

  function toggleExistingArtifact(id: string) {
    setError(null);
    if (selectedArtifactIds.includes(id)) {
      setSelectedArtifactIds((current) => current.filter((item) => item !== id));
      return;
    }
    if (selectedArtifactIds.length >= COMMENT_ARTIFACTS_MAX) {
      setError(message("commentArtifactsCapReached", COMMENT_ARTIFACTS_MAX));
      return;
    }
    setSelectedArtifactIds((current) => (current.includes(id) ? current : [...current, id]));
  }

  function toggleEntityRef(ref: CommentEntityRefDto) {
    setError(null);
    const exists = selectedRefs.some((item) => item.kind === ref.kind && item.id === ref.id);
    if (exists) {
      setSelectedRefs((current) => current.filter((item) => !(item.kind === ref.kind && item.id === ref.id)));
      return;
    }
    if (selectedRefs.length >= COMMENT_REFS_MAX) {
      setError(message("commentRefsCapReached", COMMENT_REFS_MAX));
      return;
    }
    setSelectedRefs((current) => (
      current.some((item) => item.kind === ref.kind && item.id === ref.id) ? current : [...current, ref]
    ));
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (readOnly || op.pending) return;
    const files: File[] = [];
    if (event.clipboardData?.files?.length) {
      files.push(...Array.from(event.clipboardData.files));
    } else if (event.clipboardData?.items?.length) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    addPendingFiles(files);
  }

  function handleComposerDrop(event: DragEvent<HTMLFormElement>) {
    setComposerDragging(false);
    if (readOnly || op.pending) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    addPendingFiles(files);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const draftBody = trimmedDraft(body, mentions);
    if (readOnly) return;
    if (!draftBody.body) {
      if (hasDraftExtras) setError(message("commentBodyRequired"));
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
      const uploadedIds: string[] = [];
      let workingDrafts = [...pendingUploads];
      for (let index = 0; index < workingDrafts.length; index += 1) {
        const draft = workingDrafts[index]!;
        if (draft.uploadedAttachmentId) {
          uploadedIds.push(draft.uploadedAttachmentId);
          continue;
        }
        const formData = new FormData();
        formData.set("file", draft.file);
        const uploaded = await api.upload<{ attachment: AttachmentDto }>(`/api/tasks/${taskId}/attachments`, formData);
        const attachmentId = uploaded.attachment.id;
        uploadedIds.push(attachmentId);
        workingDrafts = workingDrafts.map((item, itemIndex) => (
          itemIndex === index ? { ...item, uploadedAttachmentId: attachmentId } : item
        ));
        setPendingUploads(workingDrafts);
      }

      const attachmentIds = [...new Set([...selectedAttachmentIds, ...uploadedIds])];
      const artifactIds = [...new Set(selectedArtifactIds)];
      const refs = selectedRefs.map((ref) => ({ kind: ref.kind, id: ref.id }));
      const notifyStageIds = [...new Set(draftBody.mentions.map((mention) => mention.stageId))];
      const payload: {
        body: string;
        notifyStageIds?: string[];
        mentions?: CommentMention[];
        kind?: CommentKind;
        parentCommentId?: string;
        targetItemId?: string;
        attachmentIds?: string[];
        artifactIds?: string[];
        refs?: Array<{ kind: CommentEntityRefDto["kind"]; id: string }>;
      } = {
        body: draftBody.body,
        ...(draftBody.mentions.length ? { notifyStageIds, mentions: draftBody.mentions } : {}),
        ...(intent !== "note" || followTarget ? { kind: intent } : {}),
        ...(followTarget ? { parentCommentId: followTarget.commentId } : {}),
        ...(followTarget?.itemId ? { targetItemId: followTarget.itemId } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(artifactIds.length ? { artifactIds } : {}),
        ...(refs.length ? { refs } : {}),
      };
      const signature = JSON.stringify(payload);
      let record = submission.current;
      if (!record || record.payload !== signature) {
        // getRandomValues also works on private, non-HTTPS Folio deployments.
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        record = submission.current = { payload: signature, id };
      }
      const result = await api.request<{ comment: CommentDto }>(`/api/tasks/${taskId}/comments`, {
        method: "POST", body: JSON.stringify({ ...payload, submissionId: record.id }),
      });
      for (const draft of workingDrafts) {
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
      submission.current = null;
      if (wasFollowing) {
        revealTarget.current = null;
      } else {
        revealTarget.current = {
          id: result.comment?.id ?? null,
          itemId: null,
          block: "nearest",
          highlight: false,
        };
        setRevealTick((value) => value + 1);
      }
      const receipts = result.comment?.notifications ?? [];
      notify(receipts.length ? wrapMessage("commentPostedWithNotification", notificationSummary(receipts)) : message("commentPosted"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section activity-panel" disabled={op.pending} aria-busy={op.pending}
      data-read-only={readOnly ? "true" : undefined} data-docked={docked ? "true" : undefined}>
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
        {groups.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : groups.map((group) => (
          <section key={group.key} className="activity-group" data-actor-kind={group.actorType}>
            {group.rows.map((row, index) => {
              const comment = row.comment;
              const parent = comment.parentCommentId ? commentById.get(comment.parentCommentId) ?? null : null;
              const stage = comment.scope === "stage" && comment.scopeStageId
                ? stages.find((item) => item.id === comment.scopeStageId) ?? null : null;
              return (
                <CommentCard key={row.rowKey} comment={comment} row={{ commentId: row.commentId, at: row.at, actorType: row.actorType, actorName: row.actorName, body: row.body, mentions: row.mentions, notifications: row.notifications }} firstInGroup={index === 0} readOnly={readOnly}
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
            })}
          </section>
        ))}
      </div>
      {!readOnly ? (
        <CommentComposer
          formRef={composerFormRef}
          docked={docked}
          dragging={composerDragging}
          pending={op.pending}
          body={body}
          mentions={mentions}
          intent={intent}
          followTarget={followTarget}
          followRefLabel={followRefLabel}
          eligible={eligible}
          focusTick={focusTick}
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
          onDragOver={(event) => {
            if (readOnly || op.pending || !event.dataTransfer?.types?.includes("Files")) return;
            event.preventDefault();
            setComposerDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setComposerDragging(false);
          }}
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
      ) : null}
      <CommentSelectionBar enabled={!readOnly && !op.pending} resetKey={taskId}
        onFollow={(commentId, kind, quote, sourceRect) => startFollow(commentId, null, kind, quote, sourceRect)} />
    </fieldset>
  );
}
