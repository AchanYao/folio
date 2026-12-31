import { useLayoutEffect, useState } from "react";
import type { ClipboardEvent, CSSProperties, DragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { CornerDownLeft, Link2, Paperclip } from "lucide-react";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentEntityRefDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { COMMENT_KINDS, type CommentKind } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useTranslator } from "@/lib/language";
import { kindLabel } from "./comment-card";
import {
  ComposerDraftBar,
  ComposerMediaTray,
  ComposerRefsTray,
  type ComposerTray,
  type PendingUploadDraft,
} from "./comment-composer-extras";
import { getOverlayPortalTarget, getReadingBounds, getVisualViewportBox, getVisualViewportHeight } from "./comment-dock-geometry";
import { CommentStageField } from "./comment-stage-field";

type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId"> & { attempt?: number };

export function CommentComposer({
  formRef,
  compact = false,
  docked,
  dragging,
  pending,
  body,
  mentions,
  intent,
  followTarget,
  followRefLabel,
  eligible,
  focusTick,
  pendingUploads,
  selectedAttachmentIds,
  selectedArtifactIds,
  selectedRefs,
  tray,
  attachments,
  artifacts,
  acceptanceItems,
  stages,
  archivedStages,
  runs,
  attachmentsById,
  artifactsById,
  onSubmit,
  onDragOver,
  onDragLeave,
  onDrop,
  onPaste,
  onBodyChange,
  onIntentChange,
  onJumpToFollow,
  onCancelFollow,
  onAddFiles,
  onRemovePending,
  onToggleAttachment,
  onToggleArtifact,
  onToggleRef,
  onSetTray,
  placeholder,
  submitLabel,
  submitDisabled = false,
  hideIntent = false,
  hideTools = false,
  routingSlot,
  noticeSlot,
  topSlot,
  controlBarSlot,
  textareaRef,
  onCaretChange,
  onExtraKeyDown,
}: {
  formRef: RefObject<HTMLFormElement | null>;
  compact?: boolean;
  docked: boolean;
  dragging: boolean;
  pending: boolean;
  body: string;
  mentions: CommentMention[];
  intent: CommentKind;
  followTarget: { commentId: string; itemId: string | null } | null;
  followRefLabel: string | null;
  eligible: CommentStage[];
  focusTick: number;
  pendingUploads: PendingUploadDraft[];
  selectedAttachmentIds: string[];
  selectedArtifactIds: string[];
  selectedRefs: CommentEntityRefDto[];
  tray: ComposerTray;
  attachments: AttachmentDto[];
  artifacts: ArtifactDto[];
  acceptanceItems: AcceptanceChecklistItemDto[];
  stages: CommentStage[];
  archivedStages: Pick<TaskStageDto, "id" | "name">[];
  runs: CommentRun[];
  attachmentsById: ReadonlyMap<string, AttachmentDto>;
  artifactsById: ReadonlyMap<string, ArtifactDto>;
  onSubmit: (event: FormEvent) => void;
  onDragOver: (event: DragEvent<HTMLFormElement>) => void;
  onDragLeave: (event: DragEvent<HTMLFormElement>) => void;
  onDrop: (event: DragEvent<HTMLFormElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onBodyChange: (nextBody: string, nextMentions: CommentMention[]) => void;
  onIntentChange: (nextIntent: CommentKind) => void;
  onJumpToFollow: () => void;
  onCancelFollow: () => void;
  onAddFiles: (files: File[]) => void;
  onRemovePending: (localId: string) => void;
  onToggleAttachment: (id: string) => void;
  onToggleArtifact: (id: string) => void;
  onToggleRef: (ref: CommentEntityRefDto) => void;
  onSetTray: (next: ComposerTray | ((current: ComposerTray) => ComposerTray)) => void;
  placeholder?: string;
  submitLabel?: string;
  submitDisabled?: boolean;
  hideIntent?: boolean;
  hideTools?: boolean;
  routingSlot?: ReactNode;
  noticeSlot?: ReactNode;
  topSlot?: ReactNode;
  controlBarSlot?: ReactNode;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onCaretChange?: (value: string, caret: number) => void;
  onExtraKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean;
}) {
  const t = useTranslator();
  const [floatingTray, setFloatingTray] = useState<{ style: CSSProperties; host: HTMLElement } | null>(null);
  const [inlineTrayMaxHeight, setInlineTrayMaxHeight] = useState<number | null>(null);
  const mediaCount = pendingUploads.length + selectedAttachmentIds.length + selectedArtifactIds.length;
  const draftCount = mediaCount + selectedRefs.length;

  useLayoutEffect(() => {
    const dock = formRef.current;
    if (!docked || !tray || !dock) {
      setFloatingTray((prev) => (prev === null ? prev : null));
      setInlineTrayMaxHeight((prev) => (prev === null ? prev : null));
      return;
    }
    const updateTrayBounds = () => {
      const vv = getVisualViewportBox();
      const vvHeight = getVisualViewportHeight();
      const isShort = vvHeight > 0 && vvHeight <= 520;
      const reading = getReadingBounds(dock, { includeDock: false });
      const dockRect = dock.getBoundingClientRect();
      const availableH = Math.max(0, reading.bottom - reading.top);
      const inlineSlot = dock.querySelector<HTMLElement>(".comment-composer-tray-slot");
      const currentInlineTrayH = inlineSlot ? inlineSlot.getBoundingClientRect().height : 0;
      const nonTrayH = Math.max(0, dockRect.height - currentInlineTrayH);
      const inlineBudget = availableH > 0 ? Math.floor(availableH - nonTrayH - 110) : 176;

      // Use clamped floating portal on short viewports or when inline tray would breach the 110px reading band.
      if (isShort || (availableH > 0 && inlineBudget < 60)) {
        const { host, zIndex } = getOverlayPortalTarget(dock, "tray");
        const layoutHeight = document.documentElement.clientHeight || window.innerHeight || vv.bottom;
        const safeTop = Math.max(vv.top + 6, reading.top + 6);
        const projectedDockTop = reading.bottom - nonTrayH;
        const effectiveDockTop = Math.min(dockRect.top + currentInlineTrayH, projectedDockTop);
        const safeBottom = Math.max(safeTop, effectiveDockTop - 6);
        const maxHeight = Math.max(0, Math.floor(safeBottom - safeTop));
        const left = Math.max(vv.left + 8, dockRect.left);
        const width = Math.max(180, Math.min(dockRect.width, vv.right - left - 8));
        const style: CSSProperties = {
          position: "fixed",
          left: `${Math.round(left)}px`,
          width: `${Math.round(width)}px`,
          bottom: `${Math.round(Math.max(6, layoutHeight - safeBottom))}px`,
          maxHeight: `${maxHeight}px`,
          zIndex,
        };
        setFloatingTray((prev) => (
          prev && prev.host === host
            && prev.style.left === style.left && prev.style.width === style.width
            && prev.style.bottom === style.bottom && prev.style.maxHeight === style.maxHeight
            && prev.style.zIndex === style.zIndex
            ? prev
            : { style, host }
        ));
        setInlineTrayMaxHeight((prev) => (prev === null ? prev : null));
        return;
      }

      const nextMax = Math.min(176, inlineBudget);
      setFloatingTray((prev) => (prev === null ? prev : null));
      setInlineTrayMaxHeight((prev) => (prev === nextMax ? prev : nextMax));
    };
    updateTrayBounds();
    const vv = window.visualViewport;
    window.addEventListener("resize", updateTrayBounds);
    window.addEventListener("scroll", updateTrayBounds, true);
    vv?.addEventListener("resize", updateTrayBounds);
    vv?.addEventListener("scroll", updateTrayBounds);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateTrayBounds);
      observer.observe(dock);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateTrayBounds);
      window.removeEventListener("scroll", updateTrayBounds, true);
      vv?.removeEventListener("resize", updateTrayBounds);
      vv?.removeEventListener("scroll", updateTrayBounds);
    };
  }, [docked, tray, formRef, draftCount]);

  const trayNode = tray === "media" ? (
    <ComposerMediaTray
      attachments={attachments}
      artifacts={artifacts}
      selectedAttachmentIds={selectedAttachmentIds}
      selectedArtifactIds={selectedArtifactIds}
      pendingCount={pendingUploads.length}
      onPickFiles={onAddFiles}
      onToggleAttachment={onToggleAttachment}
      onToggleArtifact={onToggleArtifact}
    />
  ) : tray === "refs" ? (
    <ComposerRefsTray
      acceptanceItems={acceptanceItems}
      stages={stages}
      archivedStages={archivedStages}
      runs={runs}
      artifacts={artifacts}
      attachments={attachments}
      selectedRefs={selectedRefs}
      onToggleRef={onToggleRef}
      onClose={() => onSetTray(null)}
    />
  ) : null;

  const renderedTray = trayNode
    ? floatingTray
      ? createPortal(
          <fieldset className="comment-composer-tray-portal" disabled={pending} data-floating-tray="true" style={floatingTray.style}>
            {trayNode}
          </fieldset>,
          floatingTray.host,
        )
      : (
          <div className="comment-composer-tray-slot" style={inlineTrayMaxHeight !== null ? { maxHeight: `${inlineTrayMaxHeight}px`, overflowY: "auto" } : undefined}>
            {trayNode}
          </div>
        )
    : null;
  const intentControl = (
    <label className="comment-intent-field">
      <span className={docked ? "visually-hidden" : "tiny"}>{t("commentIntent")}</span>
      <Select
        size={docked ? "sm" : "default"}
        aria-label={t("commentIntent")}
        value={intent}
        onChange={(event) => onIntentChange(event.target.value as CommentKind)}
      >
        {COMMENT_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabel(t, kind)}</option>)}
      </Select>
    </label>
  );

  const actionsNode = (
    <div className="comment-composer-actions">
      <div className="comment-composer-primary-group">
        <Button type="submit" disabled={pending || submitDisabled}>{submitLabel ?? t("postComment")}</Button>
        {hideTools ? null : <div className="comment-composer-tools">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={tray === "media"}
            title={t("commentAttachMediaTitle")}
            onClick={() => onSetTray((current) => (current === "media" ? null : "media"))}
          >
            <Paperclip size={14} aria-hidden="true" />
            <span>{t("commentAttachMedia")}</span>
            {mediaCount > 0 ? <Badge tone="neutral">{mediaCount}</Badge> : null}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={tray === "refs"}
            title={t("commentAddRefTitle")}
            onClick={() => onSetTray((current) => (current === "refs" ? null : "refs"))}
          >
            <Link2 size={14} aria-hidden="true" />
            <span>{t("commentAddRef")}</span>
            {selectedRefs.length > 0 ? <Badge tone="neutral">{selectedRefs.length}</Badge> : null}
          </Button>
        </div>}
      </div>
      {docked ? (
        <span className="tiny comment-composer-shortcut">
          {eligible.length > 0 ? t("commentShortcutCompact") : t("commentShortcutCompactNoStage")}
        </span>
      ) : null}
    </div>
  );

  return (
    <form
      ref={formRef}
      className={dragging ? "form-grid comment-composer dragging" : "form-grid comment-composer"}
      data-docked={docked ? "true" : undefined}
      data-sheet-compact={compact ? "true" : undefined}
      onSubmit={onSubmit}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {noticeSlot}
      {topSlot ? <div className="ws-composer-top-anchor">{topSlot}</div> : null}
      {followTarget ? (
        <div className="comment-follow-banner" data-follow-ref={followRefLabel ?? undefined}>
          {followRefLabel ? (
            <button
              type="button"
              className="comment-follow-jump"
              title={t("commentFollowJumpTitle", followRefLabel)}
              onClick={onJumpToFollow}
            >
              <CornerDownLeft size={13} aria-hidden="true" />
              <span>{t("commentFollowing", followRefLabel)}</span>
              <span className="comment-follow-jump-hint tiny">{t("commentFollowJumpHint")}</span>
            </button>
          ) : (
            <span className="comment-follow-deleted">{t("commentFollowDeleted")}</span>
          )}
          <div className="comment-follow-banner-controls">
            {hideIntent ? null : intentControl}
            <Button type="button" size="sm" variant="ghost" onClick={onCancelFollow}>
              {t("commentCancelFollow")}
            </Button>
          </div>
        </div>
      ) : hideIntent || compact ? null : intentControl}
      <CommentStageField
        body={body}
        mentions={mentions}
        options={eligible}
        focusTick={focusTick}
        docked={docked}
        preventScroll={docked}
        placeholder={placeholder}
        onPaste={onPaste}
        onChange={onBodyChange}
        onMentionMenuOpen={() => onSetTray(null)}
        externalTextareaRef={textareaRef}
        onCaretChange={onCaretChange}
        onExtraKeyDown={onExtraKeyDown}
      />
      {dragging ? <p className="tiny comment-drop-hint">{t("commentDropActive")}</p> : null}
      <ComposerDraftBar
        pendingUploads={pendingUploads}
        selectedAttachmentIds={selectedAttachmentIds}
        selectedArtifactIds={selectedArtifactIds}
        selectedRefs={selectedRefs}
        attachmentsById={attachmentsById}
        artifactsById={artifactsById}
        onRemovePending={onRemovePending}
        onRemoveAttachment={onToggleAttachment}
        onRemoveArtifact={onToggleArtifact}
        onRemoveRef={(kind, id) => onToggleRef({ kind, id, label: "" })}
      />
      {renderedTray}
      {controlBarSlot ? (
        <>
          {routingSlot ? <div className="sheet-composer-routing">{routingSlot}</div> : null}
          {controlBarSlot}
        </>
      ) : compact ? (
        <div className="sheet-composer-footer">
          <div className="sheet-composer-footer-main">
            {followTarget || hideIntent ? null : intentControl}
            {routingSlot ? <div className="sheet-composer-routing">{routingSlot}</div> : null}
          </div>
          {actionsNode}
        </div>
      ) : (
        <>
          {routingSlot ? <div className="sheet-composer-routing">{routingSlot}</div> : null}
          {actionsNode}
        </>
      )}
    </form>
  );
}
