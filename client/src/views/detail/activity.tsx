import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, FormEvent } from "react";
import { Link2, Paperclip } from "lucide-react";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentDto,
  CommentEntityRefDto,
  CommentMention,
  CommentNotification,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import {
  COMMENT_ARTIFACTS_MAX,
  COMMENT_ATTACHMENTS_MAX,
  COMMENT_REFS_MAX,
} from "@shared/comment-semantics";
import type { CommentKind } from "@shared/vocab";
import { COMMENT_KINDS } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { MAX_ATTACHMENT_BYTES, errorText } from "@/lib/labels";
import { isImageMime, type LightboxOpenRequest } from "./attachment-media";
import { buildAnnotationStatsByAttachment } from "./comment-attachments-view";
import { CommentCard, kindLabel } from "./comment-card";
import {
  ComposerDraftBar,
  ComposerMediaTray,
  ComposerRefsTray,
  type ComposerTray,
  type PendingUploadDraft,
} from "./comment-composer-extras";
import { buildFollowDraft, resolveFollowStage } from "./comment-outline";
import { CommentSelectionBar } from "./comment-selection-bar";
import { CommentStageField } from "./comment-stage-field";
import { notificationSummary } from "./comment-notifications";

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & { attempt?: number };
const GROUP_WINDOW_MS = 5 * 60 * 1000;
type Row = {
  rowKey: string;
  commentId: string;
  at: string;
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  mentions: CommentMention[];
  notifications: CommentNotification[];
  comment: CommentDto;
};
type Group = { key: string; actorType: Row["actorType"]; actorName: string; rows: Row[] };
type RevealTarget = { id: string | null; itemId: string | null; section?: number | null; block: "nearest" | "center"; highlight: boolean };
type OpenEntry = {
  key: string;
  commentId: string;
  itemId: string | null;
  ref: string;
  kind: CommentKind;
  summary: string;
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
  const revealTarget = useRef<RevealTarget | null>(null);
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null);
  const commentById = useMemo(() => new Map(comments.map((comment) => [comment.id, comment])), [comments]);
  const attachmentsById = useMemo(() => new Map(attachments.map((item) => [item.id, item])), [attachments]);
  const artifactsById = useMemo(() => new Map(artifacts.map((item) => [item.id, item])), [artifacts]);
  const acceptanceKeySet = useMemo(() => new Set(acceptanceItems.map((item) => item.itemKey)), [acceptanceItems]);
  const runIdSet = useMemo(() => new Set(runs.map((item) => item.id)), [runs]);
  const annotationStatsByAttachment = useMemo(() => buildAnnotationStatsByAttachment(comments), [comments]);
  const rows = useMemo(() => commentTimeline(comments), [comments]);
  const [windowSize, setWindowSize] = useState(20);
  const hiddenCount = Math.max(0, rows.length - windowSize);
  const visibleRows = useMemo(
    () => (hiddenCount > 0 ? rows.slice(rows.length - windowSize) : rows),
    [rows, hiddenCount, windowSize],
  );
  const groups = useMemo(() => groupRows(visibleRows), [visibleRows]);
  const openEntries = useMemo<OpenEntry[]>(() => {
    const entries: OpenEntry[] = [];
    for (const comment of comments) {
      const commentReference = comment.ref || `#C${comment.seq}`;
      if (comment.status === "open") {
        entries.push({
          key: `${comment.id}:comment`, commentId: comment.id, itemId: null, ref: commentReference,
          kind: comment.kind, summary: comment.summary || comment.body.slice(0, 200),
        });
      }
      for (const item of comment.items ?? []) {
        if (item.status !== "open") continue;
        entries.push({
          key: `${comment.id}:${item.id}`, commentId: comment.id, itemId: item.id,
          ref: `${commentReference}.${item.id}`, kind: item.kind, summary: item.text,
        });
      }
    }
    return entries;
  }, [comments]);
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
    target.scrollIntoView({ block: reveal.block, inline: "nearest" });
    if (reveal.highlight && reveal.id) {
      setHighlight({ commentId: reveal.id, itemId: reveal.itemId, section: reveal.section ?? null });
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlight(null), 2400);
    }
  }, [rows, windowSize, expanded, revealTick]);

  function loadEarlier() {
    const box = feed.current;
    const port = box?.closest<HTMLElement>(".inbox-detail, .content");
    if (port) earlierAnchor.current = { height: port.scrollHeight, top: port.scrollTop };
    setWindowSize((size) => size + 20);
  }

  function locateTarget(commentId: string, itemId: string | null = null) {
    const rowIndex = rows.findIndex((row) => row.commentId === commentId);
    if (rowIndex >= 0) {
      const needed = rows.length - rowIndex;
      setWindowSize((size) => Math.max(size, needed));
    }
    setExpanded((current) => {
      if (current.has(commentId)) return current;
      const next = new Set(current);
      next.add(commentId);
      return next;
    });
    revealTarget.current = { id: commentId, itemId, block: "center", highlight: true };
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

  function startFollow(commentId: string, itemId: string | null, kind: "question" | "change_request", quote: string | null = null) {
    setError(null);
    setFollowTarget({ commentId, itemId });
    setIntent(kind);
    const target = commentById.get(commentId);
    const stage = target ? resolveFollowStage(target, runs, currentStageId, eligible) : null;
    const auto = autoDraft.current;
    const untouched = body.trim().length === 0
      || (auto !== null && body === auto.body && sameMentions(mentions, auto.mentions));
    const next = untouched
      ? buildFollowDraft({ body: "", mentions: [], quote, stage })
      : buildFollowDraft({ body, mentions, quote, stage });
    setBody(next.body);
    setMentions(next.mentions);
    autoDraft.current = untouched && next.body.trim().length > 0 ? { body: next.body, mentions: next.mentions } : null;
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
      revealTarget.current = {
        id: result.comment?.id ?? null,
        itemId: null,
        block: "nearest",
        highlight: false,
      };
      setRevealTick((value) => value + 1);
      const receipts = result.comment?.notifications ?? [];
      notify(receipts.length ? wrapMessage("commentPostedWithNotification", notificationSummary(receipts)) : message("commentPosted"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section activity-panel" disabled={op.pending} aria-busy={op.pending} data-read-only={readOnly ? "true" : undefined}>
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
        <form
          className={composerDragging ? "form-grid comment-composer dragging" : "form-grid comment-composer"}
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
        >
          {followTarget ? (
            <div className="comment-follow-banner" data-follow-ref={followRefLabel ?? undefined}>
              <span>{followRefLabel ? t("commentFollowing", followRefLabel) : t("commentFollowDeleted")}</span>
              <Button type="button" size="sm" variant="outline" onClick={cancelFollow}>
                {t("commentCancelFollow")}
              </Button>
            </div>
          ) : null}
          <label className="comment-intent-field">
            <span className="tiny">{t("commentIntent")}</span>
            <Select aria-label={t("commentIntent")} value={intent} onChange={(event) => setIntent(event.target.value as CommentKind)}>
              {COMMENT_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabel(t, kind)}</option>)}
            </Select>
          </label>
          <CommentStageField
            body={body}
            mentions={mentions}
            options={eligible}
            focusTick={focusTick}
            onPaste={handleComposerPaste}
            onChange={(nextBody, nextMentions) => { setBody(nextBody); setMentions(nextMentions); }}
          />
          {composerDragging ? <p className="tiny comment-drop-hint">{t("commentDropActive")}</p> : null}
          <ComposerDraftBar
            pendingUploads={pendingUploads}
            selectedAttachmentIds={selectedAttachmentIds}
            selectedArtifactIds={selectedArtifactIds}
            selectedRefs={selectedRefs}
            attachmentsById={attachmentsById}
            artifactsById={artifactsById}
            onRemovePending={removePendingUpload}
            onRemoveAttachment={toggleExistingAttachment}
            onRemoveArtifact={toggleExistingArtifact}
            onRemoveRef={(kind, id) => toggleEntityRef({ kind, id, label: "" })}
          />
          {tray === "media" ? (
            <ComposerMediaTray
              attachments={attachments}
              artifacts={artifacts}
              selectedAttachmentIds={selectedAttachmentIds}
              selectedArtifactIds={selectedArtifactIds}
              pendingCount={pendingUploads.length}
              onPickFiles={addPendingFiles}
              onToggleAttachment={toggleExistingAttachment}
              onToggleArtifact={toggleExistingArtifact}
            />
          ) : null}
          {tray === "refs" ? (
            <ComposerRefsTray
              acceptanceItems={acceptanceItems}
              stages={stages}
              archivedStages={archivedStages}
              runs={runs}
              artifacts={artifacts}
              attachments={attachments}
              selectedRefs={selectedRefs}
              onToggleRef={toggleEntityRef}
              onClose={() => setTray(null)}
            />
          ) : null}
          <div className="comment-composer-actions">
            <Button type="submit">{t("postComment")}</Button>
            <div className="comment-composer-tools">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={tray === "media"}
                title={t("commentAttachMediaTitle")}
                onClick={() => setTray((current) => (current === "media" ? null : "media"))}
              >
                <Paperclip size={14} aria-hidden="true" />
                <span>{t("commentAttachMedia")}</span>
                {pendingUploads.length + selectedAttachmentIds.length + selectedArtifactIds.length > 0 ? (
                  <Badge tone="neutral">{pendingUploads.length + selectedAttachmentIds.length + selectedArtifactIds.length}</Badge>
                ) : null}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={tray === "refs"}
                title={t("commentAddRefTitle")}
                onClick={() => setTray((current) => (current === "refs" ? null : "refs"))}
              >
                <Link2 size={14} aria-hidden="true" />
                <span>{t("commentAddRef")}</span>
                {selectedRefs.length > 0 ? <Badge tone="neutral">{selectedRefs.length}</Badge> : null}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
      <CommentSelectionBar enabled={!readOnly} resetKey={taskId}
        onFollow={(commentId, kind, quote) => startFollow(commentId, null, kind, quote)} />
    </fieldset>
  );
}

function commentTimeline(comments: CommentDto[]): Row[] {
  return comments.map((item) => ({
    rowKey: `c:${item.id}`,
    commentId: item.id,
    at: item.createdAt,
    actorType: item.actorType,
    actorName: item.actorName,
    body: item.body,
    mentions: item.mentions ?? [],
    notifications: item.notifications ?? [],
    comment: item,
  })).sort((left, right) => left.at.localeCompare(right.at));
}

function groupRows(rows: Row[]): Group[] {
  const groups: Group[] = [];
  for (const row of rows) {
    const previous = groups.at(-1);
    if (previous && previous.actorType === row.actorType && previous.actorName === row.actorName) {
      const last = previous.rows.at(-1)!;
      if (Date.parse(row.at) - Date.parse(last.at) <= GROUP_WINDOW_MS) {
        previous.rows.push(row);
        continue;
      }
    }
    groups.push({ key: `g:${row.rowKey}`, actorType: row.actorType, actorName: row.actorName, rows: [row] });
  }
  return groups;
}

function trimmedDraft(body: string, mentions: CommentMention[]) {
  const text = body.trim();
  const lead = body.length - body.trimStart().length;
  const tail = body.trimEnd().length;
  return {
    body: text,
    mentions: mentions.flatMap((mention) => {
      if (mention.end <= lead || mention.start >= tail) return [];
      const start = Math.max(0, mention.start - lead);
      const end = Math.min(text.length, mention.end - lead);
      return end > start ? [{ ...mention, start, end }] : [];
    }),
  };
}

function sameMentions(left: readonly CommentMention[], right: readonly CommentMention[]) {
  return left.length === right.length && left.every((mention, index) => {
    const other = right[index]!;
    return mention.stageId === other.stageId && mention.label === other.label
      && mention.start === other.start && mention.end === other.end;
  });
}
