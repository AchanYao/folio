import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Minus, PanelRight, Plus, Trash2, X } from "lucide-react";
import {
  COMMENT_ANNOTATION_NOTE_MAX,
  COMMENT_ANNOTATIONS_MAX,
  commentRef,
} from "@shared/comment-semantics";
import type {
  AttachmentDto,
  CommentDto,
  CommentMention,
} from "@shared/dto/collaboration";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { notify, usePending } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText, formatBytes } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { hasUnexpectedAltGraph, isComposingEvent, isEditableTarget } from "@/lib/shortcuts";
import {
  attachmentUrl,
  downloadOrOpenAttachment,
  useAuthenticatedImageSrc,
  type LightboxOpenRequest,
} from "./attachment-media";
import { statusLabel, statusTone } from "./comment-card";
import { notificationSummary } from "./comment-notifications";
import { buildFollowDraft, resolveFollowStage } from "./comment-outline";
import { CommentStageField } from "./comment-stage-field";
import {
  ZOOM_STOPS,
  formatZoomLabel,
  isCoarsePointerDevice,
  resolveGalleryAttachmentIds,
  synthesizeAnnotatedBody,
  type ConfirmDiscardAction,
  type DraftBox,
  type LightboxRun,
  type LightboxStageInfo,
  type SavedAnnotationEntry,
  type ZoomStop,
} from "./lightbox-model";
import { LightboxStage, type LightboxStageHandle } from "./lightbox-stage";

export type { LightboxOpenRequest };

export function AttachmentLightbox({
  request,
  taskId,
  attachment,
  attachments,
  comments,
  stages,
  runs,
  currentStageId,
  commentStageIds,
  readOnly,
  onClose,
  onJumpToComment,
  onCreated,
  onSelectAttachment,
}: {
  request: LightboxOpenRequest | null;
  taskId: string;
  attachment: AttachmentDto | null;
  attachments?: readonly AttachmentDto[];
  comments: CommentDto[];
  stages: LightboxStageInfo[];
  runs: LightboxRun[];
  currentStageId: string | null;
  commentStageIds?: string[];
  readOnly: boolean;
  onClose: () => void;
  onJumpToComment: (commentId: string) => void;
  onCreated: (comment: CommentDto) => void;
  onSelectAttachment?: (attachmentId: string) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const op = usePending();
  const stageHandleRef = useRef<LightboxStageHandle>(null);
  const submissionRef = useRef<{ signature: string; id: string } | null>(null);
  const pendingSwitchIdRef = useRef<string | null>(null);
  const nextDraftSeq = useRef(1);

  const [drawEnabled, setDrawEnabled] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => Boolean(request?.focusCommentId || request?.focusAnnotationId));
  const [zoom, setZoom] = useState<ZoomStop>(1);
  const [drafts, setDrafts] = useState<DraftBox[]>([]);
  const [intent, setIntent] = useState<"change_request" | "question">("change_request");
  const [overallBody, setOverallBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const [error, setError] = useState<DisplayText | null>(null);
  const [selectedSavedKey, setSelectedSavedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<ConfirmDiscardAction | null>(null);

  const eligible = useMemo(
    () => (readOnly ? [] : stages.filter((stage) => stage.kind === "agent" && commentStageIds?.includes(stage.id))),
    [readOnly, stages, commentStageIds],
  );

  const galleryIds = useMemo(
    () => (attachment ? resolveGalleryAttachmentIds(request?.galleryAttachmentIds, attachments, attachment.id) : []),
    [request?.galleryAttachmentIds, attachments, attachment],
  );
  const currentIndex = attachment ? galleryIds.indexOf(attachment.id) : -1;
  const showGalleryNav = galleryIds.length > 1 && currentIndex >= 0 && Boolean(onSelectAttachment);
  const prevAttachmentId = showGalleryNav && currentIndex > 0 ? galleryIds[currentIndex - 1] ?? null : null;
  const nextAttachmentId = showGalleryNav && currentIndex < galleryIds.length - 1 ? galleryIds[currentIndex + 1] ?? null : null;

  const savedEntries = useMemo<SavedAnnotationEntry[]>(() => {
    if (!attachment) return [];
    const entries: SavedAnnotationEntry[] = [];
    for (const comment of comments) {
      const refLabel = comment.ref || commentRef(comment.seq);
      for (const annotation of comment.imageAnnotations ?? []) {
        if (annotation.attachmentId !== attachment.id) continue;
        entries.push({
          key: `${comment.id}:${annotation.id}`,
          comment,
          annotation,
          refLabel,
        });
      }
    }
    return entries;
  }, [attachment, comments]);

  const href = request && attachment ? attachmentUrl(taskId, attachment.id, true) : null;
  const { src, loading, failure } = useAuthenticatedImageSrc(href, Boolean(request && attachment), attempt);
  const imageReady = Boolean(src && !loading && !failure && !decodeError);

  useEffect(() => {
    setDecodeError(false);
  }, [href, attempt]);

  useEffect(() => {
    if (!request || !attachment) return;
    const isInternalSwitch = pendingSwitchIdRef.current === request.attachmentId;
    pendingSwitchIdRef.current = null;
    setError(null);
    setDrafts([]);
    setAttempt(0);
    setDecodeError(false);
    setConfirmDiscard(null);
    setZoom(1);
    stageHandleRef.current?.resetScroll();
    submissionRef.current = null;
    if (!isInternalSwitch) {
      setIntent("change_request");
      setDrawEnabled(false);
      setSidebarOpen(Boolean(request.focusCommentId || request.focusAnnotationId));
    }
    if (request.focusCommentId && request.focusAnnotationId) {
      setSelectedSavedKey(`${request.focusCommentId}:${request.focusAnnotationId}`);
    } else if (request.focusCommentId) {
      const first = savedEntries.find((entry) => entry.comment.id === request.focusCommentId);
      setSelectedSavedKey(first?.key ?? null);
    } else {
      setSelectedSavedKey(null);
    }
    const sourceComment = request.sourceCommentId
      ? comments.find((comment) => comment.id === request.sourceCommentId) ?? null
      : null;
    const stage = resolveFollowStage(
      sourceComment ?? { stageRunId: attachment.stageRunId, scopeStageId: null },
      runs,
      currentStageId,
      eligible,
    );
    const initial = buildFollowDraft({ body: "", mentions: [], quote: null, stage });
    setOverallBody(initial.body);
    setMentions(initial.mentions);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- initialize draft state when opening or switching a lightbox request
  }, [request]);

  const selectedSaved = useMemo(
    () => (selectedSavedKey ? savedEntries.find((entry) => entry.key === selectedSavedKey) ?? null : null),
    [savedEntries, selectedSavedKey],
  );

  if (!request || !attachment) return null;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (readOnly || !attachment || drafts.length === 0) return;
    if (drafts.some((draft) => {
      const note = draft.note.trim();
      return note.length === 0 || note.length > COMMENT_ANNOTATION_NOTE_MAX;
    })) {
      setError(message("lightboxRegionNoteRequired"));
      return;
    }
    if (!op.begin()) return;
    setError(null);
    setConfirmDiscard(null);
    try {
      const drafted = synthesizeAnnotatedBody(overallBody, mentions, drafts);
      const notifyStageIds = [...new Set(drafted.mentions.map((mention) => mention.stageId))];
      const payload = {
        body: drafted.body,
        kind: intent,
        ...(request?.sourceCommentId ? { parentCommentId: request.sourceCommentId } : {}),
        ...(drafted.mentions.length ? { notifyStageIds, mentions: drafted.mentions } : {}),
        imageAnnotations: drafts.map((draft) => ({
          attachmentId: attachment.id,
          x: draft.x,
          y: draft.y,
          width: draft.width,
          height: draft.height,
          note: draft.note.trim(),
        })),
      };
      const signature = JSON.stringify(payload);
      let record = submissionRef.current;
      if (!record || record.signature !== signature) {
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        record = submissionRef.current = { signature, id };
      }
      const result = await api.request<{ comment: CommentDto }>(`/api/tasks/${encodeURIComponent(taskId)}/comments`, {
        method: "POST",
        body: JSON.stringify({ ...payload, submissionId: record.id }),
      });
      submissionRef.current = null;
      const receipts = result.comment?.notifications ?? [];
      notify(receipts.length ? wrapMessage("commentPostedWithNotification", notificationSummary(receipts)) : message("commentPosted"));
      onCreated(result.comment);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      op.end();
    }
  }

  async function openOrDownloadOriginal(inline: boolean) {
    if (!attachment) return;
    setError(null);
    const failed = await downloadOrOpenAttachment(taskId, attachment.id, attachment.filename, inline);
    if (failed) setError(failed.message);
  }

  function requestClose() {
    if (op.pending) return;
    if (!readOnly && drafts.length > 0) {
      setConfirmDiscard({ action: "close" });
      return;
    }
    setConfirmDiscard(null);
    onClose();
  }

  function requestJumpToComment(commentId: string) {
    if (op.pending) return;
    if (!readOnly && drafts.length > 0) {
      setConfirmDiscard({ action: "jump", commentId });
      return;
    }
    setConfirmDiscard(null);
    onClose();
    onJumpToComment(commentId);
  }

  function requestSwitchAttachment(targetAttachmentId: string) {
    if (op.pending || !onSelectAttachment || !attachment || targetAttachmentId === attachment.id) return;
    if (!readOnly && drafts.length > 0) {
      setConfirmDiscard({ action: "switch", attachmentId: targetAttachmentId });
      return;
    }
    setConfirmDiscard(null);
    pendingSwitchIdRef.current = targetAttachmentId;
    onSelectAttachment(targetAttachmentId);
  }

  function confirmDiscardAndProceed() {
    if (op.pending) return;
    const pendingAction = confirmDiscard;
    setConfirmDiscard(null);
    setDrafts([]);
    if (pendingAction?.action === "switch") {
      pendingSwitchIdRef.current = pendingAction.attachmentId;
      onSelectAttachment?.(pendingAction.attachmentId);
      return;
    }
    onClose();
    if (pendingAction?.action === "jump") {
      onJumpToComment(pendingAction.commentId);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isComposingEvent(event.nativeEvent) || hasUnexpectedAltGraph(event.nativeEvent) || event.key === "Dead") {
      return;
    }
    if (isEditableTarget(event.target)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === "ArrowLeft" && !event.shiftKey) {
      if (!showGalleryNav) return;
      event.preventDefault();
      if (prevAttachmentId && !op.pending) requestSwitchAttachment(prevAttachmentId);
      return;
    }
    if (event.key === "ArrowRight" && !event.shiftKey) {
      if (!showGalleryNav) return;
      event.preventDefault();
      if (nextAttachmentId && !op.pending) requestSwitchAttachment(nextAttachmentId);
      return;
    }
    if (event.key === "+" || event.key === "=") {
      if (!imageReady) return;
      event.preventDefault();
      stageHandleRef.current?.stepZoom(1);
      return;
    }
    if (event.key === "-" && !event.shiftKey) {
      if (!imageReady) return;
      event.preventDefault();
      stageHandleRef.current?.stepZoom(-1);
      return;
    }
    if (event.key === "0" && !event.shiftKey) {
      if (!imageReady) return;
      event.preventDefault();
      stageHandleRef.current?.zoomTo(1);
      return;
    }
    if ((event.key === "a" || event.key === "A") && !event.shiftKey && !readOnly) {
      event.preventDefault();
      setDrawEnabled((value) => !value);
    }
  }

  const maxZoom = ZOOM_STOPS[ZOOM_STOPS.length - 1];
  const minZoom = ZOOM_STOPS[0];
  const zoomLabel = formatZoomLabel(zoom, t("lightboxZoomFit"));
  const coarsePointer = isCoarsePointerDevice();
  const annotationCount = savedEntries.length + drafts.length;
  const hasOpenAnnotation = savedEntries.some((entry) => entry.comment.status === "open") || drafts.length > 0;
  const sidebarToggleLabel = `${t(sidebarOpen ? "lightboxAnnotationsHide" : "lightboxAnnotationsShow")}${annotationCount > 0 ? ` (${annotationCount})` : ""}`;
  const hintText = readOnly
    ? (coarsePointer ? t("lightboxHintReadOnlyTouch") : t("lightboxHintReadOnlyDesktop"))
    : drawEnabled
      ? (coarsePointer ? t("lightboxHintAnnotateTouch") : t("lightboxHintAnnotateDesktop"))
      : (coarsePointer ? t("lightboxHintBrowseTouch") : t("lightboxHintBrowseDesktop"));

  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => { if (!open) requestClose(); }}
      onKeyDown={handleKeyDown}
      title={attachment.filename}
      titleExtra={(
        <Button type="button" size="sm" variant="ghost" disabled={op.pending} aria-label={t("lightboxClose")} onClick={requestClose}>
          <X size={14} aria-hidden="true" />
        </Button>
      )}
      description={`${formatBytes(attachment.sizeBytes)} · ${attachment.uploadedByName} · ${formatWhen(attachment.createdAt, language)}`}
      className="lightbox-dialog"
    >
      {confirmDiscard ? (
        <div className="lightbox-discard-bar" role="alert">
          <span className="note">{t("lightboxUnsavedDraftsConfirm", drafts.length)}</span>
          <div className="lightbox-discard-actions">
            <Button type="button" size="sm" variant="outline" disabled={op.pending} onClick={() => setConfirmDiscard(null)}>
              {t("lightboxKeepEditing")}
            </Button>
            <Button type="button" size="sm" variant="danger" disabled={op.pending} onClick={confirmDiscardAndProceed}>
              {confirmDiscard.action === "switch" ? t("lightboxDiscardSwitch") : t("lightboxDiscardClose")}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <p className="note bad lightbox-error" role="alert">{display(error, language)}</p> : null}
      <div className="lightbox-layout" data-sidebar-open={sidebarOpen ? "true" : undefined}>
        <div className="lightbox-stage-col">
          <div className="lightbox-toolbar">
            <div className="lightbox-toolbar-left">
              {!readOnly ? (
                <div className="seg" role="group" aria-label={t("lightboxModeGroup")}>
                  <button
                    type="button"
                    data-mode="browse"
                    aria-pressed={!drawEnabled}
                    onClick={() => setDrawEnabled(false)}
                  >
                    {t("lightboxModeBrowse")}
                  </button>
                  <button
                    type="button"
                    data-mode="annotate"
                    aria-pressed={drawEnabled}
                    onClick={() => setDrawEnabled(true)}
                  >
                    {t("lightboxModeAnnotate")}
                  </button>
                </div>
              ) : null}
              {showGalleryNav ? (
                <div className="lightbox-nav-group">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="lightbox-icon-btn"
                    disabled={op.pending || !prevAttachmentId}
                    aria-label={t("lightboxPrevImage")}
                    title={t("lightboxPrevImage")}
                    onClick={() => { if (prevAttachmentId) requestSwitchAttachment(prevAttachmentId); }}
                  >
                    <ChevronLeft size={14} aria-hidden="true" />
                  </Button>
                  <span
                    className="lightbox-nav-count mono tiny"
                    role="status"
                    aria-live="polite"
                    aria-label={t("lightboxImagePosition", currentIndex + 1, galleryIds.length)}
                  >
                    {currentIndex + 1} / {galleryIds.length}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="lightbox-icon-btn"
                    disabled={op.pending || !nextAttachmentId}
                    aria-label={t("lightboxNextImage")}
                    title={t("lightboxNextImage")}
                    onClick={() => { if (nextAttachmentId) requestSwitchAttachment(nextAttachmentId); }}
                  >
                    <ChevronRight size={14} aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="lightbox-toolbar-right">
              <div className="lightbox-zoom-group">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="lightbox-icon-btn"
                  disabled={!imageReady || zoom <= minZoom}
                  aria-label={t("lightboxZoomOut")}
                  title={t("lightboxZoomOut")}
                  onClick={() => stageHandleRef.current?.stepZoom(-1)}
                >
                  <Minus size={14} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="lightbox-zoom-readout"
                  disabled={!imageReady || zoom === 1}
                  aria-label={t("lightboxZoomReset")}
                  title={t("lightboxZoomReset")}
                  onClick={() => stageHandleRef.current?.zoomTo(1)}
                >
                  {zoomLabel}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="lightbox-icon-btn"
                  disabled={!imageReady || zoom >= maxZoom}
                  aria-label={t("lightboxZoomIn")}
                  title={t("lightboxZoomIn")}
                  onClick={() => stageHandleRef.current?.stepZoom(1)}
                >
                  <Plus size={14} aria-hidden="true" />
                </Button>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="lightbox-sidebar-toggle"
                data-active={sidebarOpen ? "true" : undefined}
                aria-expanded={sidebarOpen}
                aria-pressed={sidebarOpen}
                aria-label={sidebarToggleLabel}
                title={sidebarToggleLabel}
                onClick={() => setSidebarOpen((value) => !value)}
              >
                <PanelRight size={14} aria-hidden="true" />
                <span className="lightbox-sidebar-toggle-label">{t("lightboxAnnotationsToggle")}</span>
                {annotationCount > 0 ? (
                  <span className="lightbox-sidebar-count mono">
                    <span className="lightbox-sidebar-paren">(</span>
                    {annotationCount}
                    <span className="lightbox-sidebar-paren">)</span>
                  </span>
                ) : null}
                {hasOpenAnnotation ? <span className="lightbox-sidebar-dot" aria-hidden="true" /> : null}
              </Button>
              <div className="lightbox-toolbar-actions">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="lightbox-icon-btn"
                  aria-label={t("download")}
                  title={t("download")}
                  onClick={() => void openOrDownloadOriginal(false)}
                >
                  <Download size={14} aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="lightbox-icon-btn"
                  aria-label={t("lightboxOpenOriginal")}
                  title={t("lightboxOpenOriginal")}
                  onClick={() => void openOrDownloadOriginal(true)}
                >
                  <ExternalLink size={14} aria-hidden="true" />
                </Button>
              </div>
            </div>

            <span className="tiny lightbox-hint">{hintText}</span>
          </div>

          <LightboxStage
            handleRef={stageHandleRef}
            attachmentId={attachment.id}
            filename={attachment.filename}
            src={src}
            loading={loading}
            failure={failure}
            decodeError={decodeError}
            zoom={zoom}
            onZoomChange={setZoom}
            drawEnabled={drawEnabled}
            readOnly={readOnly}
            pending={op.pending}
            drafts={drafts}
            savedEntries={savedEntries}
            selectedSavedKey={selectedSavedKey}
            focusCommentId={request.focusCommentId}
            onSelectSavedKey={(key) => {
              setSelectedSavedKey(key);
              setSidebarOpen(true);
            }}
            onAddDraft={(normalized) => {
              if (drafts.length >= COMMENT_ANNOTATIONS_MAX) return;
              const wasEmpty = drafts.length === 0;
              const localId = `draft-${nextDraftSeq.current++}`;
              setDrafts((current) => {
                if (current.length >= COMMENT_ANNOTATIONS_MAX) return current;
                return [...current, { localId, ...normalized, note: "" }];
              });
              if (wasEmpty) setSidebarOpen(true);
            }}
            onAnnotationsCapReached={() => setError(message("lightboxAnnotationsCapReached", COMMENT_ANNOTATIONS_MAX))}
            onClearError={() => setError(null)}
            onRetry={() => setAttempt((value) => value + 1)}
            onDownloadOriginal={() => void openOrDownloadOriginal(false)}
            onDecodeError={() => setDecodeError(true)}
          />
        </div>

        {sidebarOpen ? (
        <aside className="lightbox-sidebar">

          {!readOnly && drafts.length > 0 ? (
            <form className="lightbox-draft-form" onSubmit={(event) => void handleSubmit(event)}>
              <div className="lightbox-section-head">
                <h4>{t("lightboxDraftRegions", drafts.length)}</h4>
                <Select
                  aria-label={t("commentIntent")}
                  value={intent}
                  onChange={(event) => setIntent(event.target.value as "change_request" | "question")}
                >
                  <option value="change_request">{t("commentKindChangeRequest")}</option>
                  <option value="question">{t("commentKindQuestion")}</option>
                </Select>
              </div>
              <ul className="lightbox-draft-list">
                {drafts.map((draft, index) => (
                  <li key={draft.localId} className="lightbox-draft-item">
                    <div className="lightbox-draft-item-head">
                      <Badge tone="primary">#{index + 1}</Badge>
                      <span className="mono tiny">
                        {draft.x.toFixed(2)},{draft.y.toFixed(2)} · {Math.round(draft.width * 100)}%×{Math.round(draft.height * 100)}%
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t("lightboxRemoveRegion", index + 1)}
                        onClick={() => {
                          setError(null);
                          if (drafts.length <= 1) setConfirmDiscard(null);
                          setDrafts((current) => current.filter((item) => item.localId !== draft.localId));
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </Button>
                    </div>
                    <input
                      type="text"
                      maxLength={COMMENT_ANNOTATION_NOTE_MAX}
                      value={draft.note}
                      placeholder={t("lightboxRegionNotePlaceholder", index + 1)}
                      aria-label={t("lightboxRegionNotePlaceholder", index + 1)}
                      onChange={(event) => {
                        const value = event.target.value;
                        setDrafts((current) => current.map((item) => (
                          item.localId === draft.localId ? { ...item, note: value } : item
                        )));
                      }}
                    />
                  </li>
                ))}
              </ul>
              <CommentStageField
                body={overallBody}
                mentions={mentions}
                options={eligible}
                label={t("lightboxOverallNote")}
                placeholder={t("lightboxOverallNotePlaceholder")}
                onChange={(nextBody, nextMentions) => {
                  setOverallBody(nextBody);
                  setMentions(nextMentions);
                }}
              />
              <Button type="submit" disabled={op.pending}>{t("lightboxSubmitFollowUp")}</Button>
            </form>
          ) : null}

          <section className="lightbox-saved-section">
            <h4>{t("lightboxExistingAnnotations", savedEntries.length)}</h4>
            {savedEntries.length === 0 ? (
              <p className="tiny">{t("lightboxNoAnnotations")}</p>
            ) : (
              <ul className="lightbox-saved-list">
                {savedEntries.map((entry) => {
                  const selected = selectedSaved?.key === entry.key;
                  return (
                    <li key={entry.key} className="lightbox-saved-item" data-selected={selected ? "true" : undefined}>
                      <button
                        type="button"
                        className="lightbox-saved-trigger"
                        onClick={() => setSelectedSavedKey(entry.key)}
                      >
                        <div className="lightbox-saved-head">
                          <span className="comment-ref">{entry.refLabel} #{entry.annotation.id}</span>
                          {entry.comment.status ? (
                            <Badge tone={statusTone(entry.comment.status)}>{statusLabel(t, entry.comment.status)}</Badge>
                          ) : null}
                        </div>
                        <p className="lightbox-saved-note break">{entry.annotation.note}</p>
                      </button>
                      <div className="lightbox-saved-foot">
                        <span className="tiny">{entry.comment.actorName}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="lightbox-jump-btn"
                          disabled={op.pending}
                          onClick={() => requestJumpToComment(entry.comment.id)}
                        >
                          {t("lightboxJumpToComment", entry.refLabel)}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </aside>
        ) : null}
      </div>
    </Dialog>
  );
}
