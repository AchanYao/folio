import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, PointerEvent as ReactPointerEvent } from "react";
import { Download, ExternalLink, Pencil, Trash2, X } from "lucide-react";
import {
  COMMENT_ANNOTATION_NOTE_MAX,
  COMMENT_ANNOTATIONS_MAX,
  commentRef,
  normalizeAnnotationBox,
} from "@shared/comment-semantics";
import type {
  AttachmentDto,
  CommentDto,
  CommentImageAnnotationDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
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

export type { LightboxOpenRequest };

type LightboxStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type LightboxRun = Pick<StageRunDto, "id" | "taskStageId">;

type SavedAnnotationEntry = {
  key: string;
  comment: CommentDto;
  annotation: CommentImageAnnotationDto;
  refLabel: string;
};

type DraftBox = {
  localId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  note: string;
};

type DragState = {
  pointerId: number;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
};

const MIN_DRAG_RATIO = 0.015;

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function isCoarsePointerDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(any-pointer: coarse)").matches;
}

function boxToneForComment(comment: CommentDto, focused: boolean): "primary" | "warning" | "success" {
  if (focused) return "primary";
  if (comment.status === "open") return "warning";
  if (comment.status === "addressed") return "success";
  return "primary";
}

function stripMentionsText(body: string, mentions: readonly CommentMention[]): string {
  const ordered = [...mentions].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const mention of ordered) {
    if (mention.start < cursor || mention.end > body.length) continue;
    out += body.slice(cursor, mention.start);
    cursor = mention.end;
  }
  out += body.slice(cursor);
  return out;
}

function synthesizeAnnotatedBody(
  rawBody: string,
  rawMentions: readonly CommentMention[],
  drafts: readonly DraftBox[],
): { body: string; mentions: CommentMention[] } {
  const notesText = drafts.length === 1
    ? drafts[0]!.note.trim()
    : drafts.map((draft, index) => `[#${index + 1}] ${draft.note.trim()}`).join("\n");
  const withoutMentions = stripMentionsText(rawBody, rawMentions).trim();
  const combined = withoutMentions.length > 0
    ? rawBody
    : rawBody.trim().length > 0
      ? `${rawBody.trimEnd()}\n\n${notesText}`
      : notesText;
  const trimmed = combined.trim();
  const lead = combined.length - combined.trimStart().length;
  const tail = combined.trimEnd().length;
  const mentions = rawMentions.flatMap((mention) => {
    if (mention.end <= lead || mention.start >= tail) return [];
    const start = Math.max(0, mention.start - lead);
    const end = Math.min(trimmed.length, mention.end - lead);
    return end > start ? [{ ...mention, start, end }] : [];
  });
  return { body: trimmed, mentions };
}

export function AttachmentLightbox({
  request,
  taskId,
  attachment,
  comments,
  stages,
  runs,
  currentStageId,
  commentStageIds,
  readOnly,
  onClose,
  onJumpToComment,
  onCreated,
}: {
  request: LightboxOpenRequest | null;
  taskId: string;
  attachment: AttachmentDto | null;
  comments: CommentDto[];
  stages: LightboxStage[];
  runs: LightboxRun[];
  currentStageId: string | null;
  commentStageIds?: string[];
  readOnly: boolean;
  onClose: () => void;
  onJumpToComment: (commentId: string) => void;
  onCreated: (comment: CommentDto) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const op = usePending();
  const overlayRef = useRef<HTMLDivElement>(null);
  const submissionRef = useRef<{ signature: string; id: string } | null>(null);
  const nextDraftSeq = useRef(1);

  const [drawEnabled, setDrawEnabled] = useState(() => !isCoarsePointerDevice());
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [drafts, setDrafts] = useState<DraftBox[]>([]);
  const [intent, setIntent] = useState<"change_request" | "question">("change_request");
  const [overallBody, setOverallBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const [error, setError] = useState<DisplayText | null>(null);
  const [selectedSavedKey, setSelectedSavedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<
    | { action: "close" }
    | { action: "jump"; commentId: string }
    | null
  >(null);

  const eligible = useMemo(
    () => (readOnly ? [] : stages.filter((stage) => stage.kind === "agent" && commentStageIds?.includes(stage.id))),
    [readOnly, stages, commentStageIds],
  );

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

  useEffect(() => {
    setDecodeError(false);
  }, [href, attempt]);

  useEffect(() => {
    if (!request || !attachment) return;
    setError(null);
    setDrafts([]);
    setAttempt(0);
    setDecodeError(false);
    setConfirmDiscard(null);
    dragRef.current = null;
    setDrag(null);
    setIntent("change_request");
    setDrawEnabled(!isCoarsePointerDevice());
    submissionRef.current = null;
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
  // eslint-disable-next-line react-hooks/exhaustive-deps -- initialize draft state when opening a specific lightbox request
  }, [request]);

  const selectedSaved = useMemo(
    () => (selectedSavedKey ? savedEntries.find((entry) => entry.key === selectedSavedKey) ?? null : null),
    [savedEntries, selectedSavedKey],
  );

  if (!request || !attachment) return null;

  function pointInOverlay(clientX: number, clientY: number): { x: number; y: number } | null {
    const box = overlayRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    return {
      x: clampUnit((clientX - box.left) / box.width),
      y: clampUnit((clientY - box.top) / box.height),
    };
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (readOnly || op.pending || !drawEnabled) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as HTMLElement).closest("[data-annotation-box]")) return;
    if (drafts.length >= COMMENT_ANNOTATIONS_MAX) {
      setError(message("lightboxAnnotationsCapReached", COMMENT_ANNOTATIONS_MAX));
      return;
    }
    const point = pointInOverlay(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setError(null);
    const nextDrag: DragState = {
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      currentX: point.x,
      currentY: point.y,
    };
    dragRef.current = nextDrag;
    setDrag(nextDrag);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const point = pointInOverlay(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    const updated: DragState = { ...active, currentX: point.x, currentY: point.y };
    dragRef.current = updated;
    setDrag(updated);
  }

  function finishDrag(event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const currentDrag = dragRef.current;
    if (!currentDrag || currentDrag.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    dragRef.current = null;
    setDrag(null);
    if (cancelled) return;
    const point = pointInOverlay(event.clientX, event.clientY);
    const endX = point ? point.x : currentDrag.currentX;
    const endY = point ? point.y : currentDrag.currentY;
    const x = Math.min(currentDrag.startX, endX);
    const y = Math.min(currentDrag.startY, endY);
    const width = Math.abs(endX - currentDrag.startX);
    const height = Math.abs(endY - currentDrag.startY);
    if (width < MIN_DRAG_RATIO || height < MIN_DRAG_RATIO) return;
    const normalized = normalizeAnnotationBox({ x, y, width, height });
    if (!normalized) return;
    setDrafts((current) => {
      if (current.length >= COMMENT_ANNOTATIONS_MAX) return current;
      const localId = `draft-${nextDraftSeq.current++}`;
      return [...current, { localId, ...normalized, note: "" }];
    });
  }

  const activeDragBox = drag
    ? {
        x: Math.min(drag.startX, drag.currentX),
        y: Math.min(drag.startY, drag.currentY),
        width: Math.abs(drag.currentX - drag.startX),
        height: Math.abs(drag.currentY - drag.startY),
      }
    : null;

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

  function confirmDiscardAndProceed() {
    if (op.pending) return;
    const pendingAction = confirmDiscard;
    setConfirmDiscard(null);
    setDrafts([]);
    onClose();
    if (pendingAction?.action === "jump") {
      onJumpToComment(pendingAction.commentId);
    }
  }

  return (
    <Dialog
      open={Boolean(request)}
      onOpenChange={(open) => { if (!open) requestClose(); }}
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
              {t("lightboxDiscardClose")}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="lightbox-layout">
        <div className="lightbox-stage-col">
          <div className="lightbox-toolbar">
            {!readOnly ? (
              <Button
                type="button"
                size="sm"
                variant={drawEnabled ? "default" : "outline"}
                aria-pressed={drawEnabled}
                onClick={() => setDrawEnabled((value) => !value)}
              >
                <Pencil size={13} aria-hidden="true" />
                {t("lightboxDrawMode")}
              </Button>
            ) : null}
            <div className="lightbox-toolbar-actions">
              <Button type="button" size="sm" variant="outline" onClick={() => void openOrDownloadOriginal(false)}>
                <Download size={14} aria-hidden="true" />
                {t("download")}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void openOrDownloadOriginal(true)}>
                <ExternalLink size={14} aria-hidden="true" />
                {t("lightboxOpenOriginal")}
              </Button>
            </div>
            {!readOnly ? (
              <span className="tiny lightbox-hint">
                {isCoarsePointerDevice() ? t("lightboxDrawHintTouch") : t("lightboxDrawHintDesktop")}
              </span>
            ) : null}
          </div>

          <div className="lightbox-stage">
            {failure ? (
              <div className="lightbox-state">
                <p className="note bad">{display(failure.message, language)}</p>
                {!failure.storage ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
                    {t("retry")}
                  </Button>
                ) : null}
              </div>
            ) : loading || !src ? (
              <p className="tiny lightbox-state">{t("loadingTasks")}</p>
            ) : decodeError ? (
              <div className="lightbox-state">
                <p className="note bad">{t("theImageCouldNotBe")}</p>
                <div className="detail-actions">
                  <Button type="button" size="sm" variant="outline" onClick={() => void openOrDownloadOriginal(false)}>
                    {t("downloadOriginalFile")}
                  </Button>
                  <Button type="button" size="sm" onClick={() => setAttempt((value) => value + 1)}>
                    {t("retry")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="lightbox-image-frame">
                <img
                  className="lightbox-image"
                  src={src}
                  alt={attachment.filename}
                  draggable={false}
                  onError={() => setDecodeError(true)}
                />
                <div
                  ref={overlayRef}
                  className="lightbox-overlay"
                  data-draw-enabled={drawEnabled && !readOnly ? "true" : "false"}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={(event) => finishDrag(event, false)}
                  onPointerCancel={(event) => finishDrag(event, true)}
                  onLostPointerCapture={(event) => finishDrag(event, true)}
                >
                  {savedEntries.map((entry) => {
                    const isFocused = selectedSavedKey === entry.key
                      || (!selectedSavedKey && request.focusCommentId === entry.comment.id);
                    const tone = boxToneForComment(entry.comment, isFocused);
                    return (
                      <button
                        key={entry.key}
                        type="button"
                        data-annotation-box="saved"
                        data-annotation-key={entry.key}
                        data-tone={tone}
                        data-selected={selectedSavedKey === entry.key ? "true" : undefined}
                        className="lightbox-box"
                        style={{
                          left: `${entry.annotation.x * 100}%`,
                          top: `${entry.annotation.y * 100}%`,
                          width: `${entry.annotation.width * 100}%`,
                          height: `${entry.annotation.height * 100}%`,
                        }}
                        aria-label={`${entry.refLabel} #${entry.annotation.id}: ${entry.annotation.note}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedSavedKey(entry.key);
                        }}
                      >
                        <span className="lightbox-box-tag">{entry.refLabel} #{entry.annotation.id}</span>
                      </button>
                    );
                  })}

                  {drafts.map((draft, index) => (
                    <div
                      key={draft.localId}
                      data-annotation-box="draft"
                      data-tone="primary"
                      data-draft="true"
                      className="lightbox-box"
                      style={{
                        left: `${draft.x * 100}%`,
                        top: `${draft.y * 100}%`,
                        width: `${draft.width * 100}%`,
                        height: `${draft.height * 100}%`,
                      }}
                    >
                      <span className="lightbox-box-tag">#{index + 1}</span>
                    </div>
                  ))}

                  {activeDragBox ? (
                    <div
                      data-annotation-box="drawing"
                      data-tone="primary"
                      data-draft="true"
                      className="lightbox-box"
                      style={{
                        left: `${activeDragBox.x * 100}%`,
                        top: `${activeDragBox.y * 100}%`,
                        width: `${activeDragBox.width * 100}%`,
                        height: `${activeDragBox.height * 100}%`,
                      }}
                    />
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </div>

        <aside className="lightbox-sidebar">
          {error ? <p className="note bad">{display(error, language)}</p> : null}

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
      </div>
    </Dialog>
  );
}
