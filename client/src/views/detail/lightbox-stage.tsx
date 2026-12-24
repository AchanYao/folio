import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, Ref } from "react";
import { COMMENT_ANNOTATIONS_MAX, normalizeAnnotationBox } from "@shared/comment-semantics";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import type { AttachmentFailure } from "./attachment-media";
import {
  MIN_DRAG_RATIO,
  boxToneForComment,
  captureZoomAnchor,
  clampUnit,
  computeAnchoredScrollDelta,
  stepZoomStop,
  type DraftBox,
  type DragState,
  type FitSize,
  type SavedAnnotationEntry,
  type ZoomAnchor,
  type ZoomStop,
} from "./lightbox-model";

export type LightboxStageHandle = {
  zoomTo: (nextZoom: ZoomStop, clientPoint?: { clientX: number; clientY: number }) => void;
  stepZoom: (direction: 1 | -1, clientPoint?: { clientX: number; clientY: number }) => void;
  resetScroll: () => void;
};

type PanState = {
  pointerId: number;
  startX: number;
  startY: number;
  startScrollLeft: number;
  startScrollTop: number;
  moved: boolean;
};

const PAN_THRESHOLD_PX = 2;
const WHEEL_ZOOM_THRESHOLD = 40;
const WHEEL_ZOOM_RESET_MS = 250;

export function LightboxStage({
  handleRef,
  attachmentId,
  filename,
  src,
  loading,
  failure,
  decodeError,
  zoom,
  onZoomChange,
  drawEnabled,
  readOnly,
  pending,
  drafts,
  savedEntries,
  selectedSavedKey,
  focusCommentId,
  onSelectSavedKey,
  onAddDraft,
  onAnnotationsCapReached,
  onClearError,
  onRetry,
  onDownloadOriginal,
  onDecodeError,
}: {
  handleRef?: Ref<LightboxStageHandle>;
  attachmentId: string;
  filename: string;
  src: string | null;
  loading: boolean;
  failure: AttachmentFailure | null;
  decodeError: boolean;
  zoom: ZoomStop;
  onZoomChange: (nextZoom: ZoomStop) => void;
  drawEnabled: boolean;
  readOnly: boolean;
  pending: boolean;
  drafts: readonly DraftBox[];
  savedEntries: readonly SavedAnnotationEntry[];
  selectedSavedKey: string | null;
  focusCommentId: string | null | undefined;
  onSelectSavedKey: (key: string) => void;
  onAddDraft: (box: { x: number; y: number; width: number; height: number }) => void;
  onAnnotationsCapReached: () => void;
  onClearError: () => void;
  onRetry: () => void;
  onDownloadOriginal: () => void;
  onDecodeError: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const panRef = useRef<PanState | null>(null);
  const pendingAnchorRef = useRef<ZoomAnchor | null>(null);
  const wheelAccumRef = useRef<{ delta: number; lastAt: number }>({ delta: 0, lastAt: 0 });
  const zoomRef = useRef<ZoomStop>(zoom);
  zoomRef.current = zoom;

  const [drag, setDrag] = useState<DragState | null>(null);
  const [panning, setPanning] = useState(false);
  const [fitSize, setFitSize] = useState<FitSize | null>(null);

  const imageReady = Boolean(src && !loading && !failure && !decodeError);
  const canDraw = drawEnabled && !readOnly;
  const canPan = zoom > 1 && (!drawEnabled || readOnly);
  const showZoomInCursor = imageReady && !canDraw && zoom === 1;

  const measureFitSize = useCallback((): FitSize | null => {
    if (zoomRef.current !== 1) return null;
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
    return null;
  }, []);

  const applyZoom = useCallback((nextZoom: ZoomStop, clientPoint?: { clientX: number; clientY: number }) => {
    const prevZoom = zoomRef.current;
    if (nextZoom === prevZoom) return;
    if (prevZoom === 1 && nextZoom > 1) {
      const measured = measureFitSize();
      if (measured) setFitSize(measured);
    }
    const stage = stageRef.current;
    const frame = frameRef.current;
    if (nextZoom > 1 && stage && frame) {
      pendingAnchorRef.current = captureZoomAnchor(
        stage.getBoundingClientRect(),
        frame.getBoundingClientRect(),
        clientPoint,
      );
    } else {
      pendingAnchorRef.current = null;
    }
    onZoomChange(nextZoom);
  }, [measureFitSize, onZoomChange]);

  const stepZoom = useCallback((direction: 1 | -1, clientPoint?: { clientX: number; clientY: number }) => {
    applyZoom(stepZoomStop(zoomRef.current, direction), clientPoint);
  }, [applyZoom]);

  const resetScroll = useCallback(() => {
    pendingAnchorRef.current = null;
    const stage = stageRef.current;
    if (stage) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  }, []);

  useImperativeHandle(handleRef, () => ({
    zoomTo: applyZoom,
    stepZoom,
    resetScroll,
  }), [applyZoom, stepZoom, resetScroll]);

  // Reset per-image measurements and active gestures when switching attachments.
  useEffect(() => {
    setFitSize(null);
    dragRef.current = null;
    setDrag(null);
    panRef.current = null;
    setPanning(false);
    pendingAnchorRef.current = null;
    wheelAccumRef.current = { delta: 0, lastAt: 0 };
    const stage = stageRef.current;
    if (stage) {
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
    }
  }, [attachmentId, src]);

  // Keep 1x fitSize in sync with container resizing (never overwrite while zoomed).
  useEffect(() => {
    if (!imageReady || zoom !== 1 || typeof ResizeObserver === "undefined") return;
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(() => {
      const measured = measureFitSize();
      if (measured) setFitSize(measured);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [imageReady, zoom, measureFitSize]);

  // Preserve the clicked/hovered pixel position under the viewport when zoom changes.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (zoom === 1) {
      pendingAnchorRef.current = null;
      stage.scrollLeft = 0;
      stage.scrollTop = 0;
      return;
    }
    const anchor = pendingAnchorRef.current;
    const frame = frameRef.current;
    if (!anchor || !frame) return;
    pendingAnchorRef.current = null;
    const { dx, dy } = computeAnchoredScrollDelta(
      stage.getBoundingClientRect(),
      frame.getBoundingClientRect(),
      anchor,
    );
    if (dx !== 0) stage.scrollLeft += dx;
    if (dy !== 0) stage.scrollTop += dy;
  }, [zoom, fitSize]);

  // Non-passive wheel listener so Ctrl/Cmd+wheel (and trackpad pinch) zooms instead of scaling the page.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => {
      if (!imageReady || (!event.ctrlKey && !event.metaKey)) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      const now = Date.now();
      const acc = wheelAccumRef.current;
      if (
        now - acc.lastAt > WHEEL_ZOOM_RESET_MS
        || (acc.delta !== 0 && Math.sign(acc.delta) !== Math.sign(event.deltaY))
      ) {
        acc.delta = 0;
      }
      acc.lastAt = now;
      acc.delta += event.deltaY;
      if (Math.abs(acc.delta) < WHEEL_ZOOM_THRESHOLD) return;
      const direction: 1 | -1 = acc.delta < 0 ? 1 : -1;
      acc.delta = 0;
      stepZoom(direction, { clientX: event.clientX, clientY: event.clientY });
    };
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [imageReady, stepZoom]);

  function pointInOverlay(clientX: number, clientY: number): { x: number; y: number } | null {
    const box = overlayRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    return {
      x: clampUnit((clientX - box.left) / box.width),
      y: clampUnit((clientY - box.top) / box.height),
    };
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (pending || !imageReady) return;
    if ((event.target as HTMLElement).closest("[data-annotation-box]")) return;

    if (canPan && event.pointerType !== "touch") {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const stage = stageRef.current;
      if (!stage) return;
      // Do not call preventDefault() for mouse so WebKit keeps firing dblclick.
      if (event.pointerType !== "mouse") event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      panRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startScrollLeft: stage.scrollLeft,
        startScrollTop: stage.scrollTop,
        moved: false,
      };
      return;
    }

    if (!canDraw) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (drafts.length >= COMMENT_ANNOTATIONS_MAX) {
      onAnnotationsCapReached();
      return;
    }
    const point = pointInOverlay(event.clientX, event.clientY);
    if (!point) return;
    // Do not call preventDefault() for mouse so WebKit keeps firing dblclick.
    if (event.pointerType !== "mouse") event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onClearError();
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
    const activePan = panRef.current;
    if (activePan && activePan.pointerId === event.pointerId) {
      const stage = stageRef.current;
      if (!stage) return;
      const dx = event.clientX - activePan.startX;
      const dy = event.clientY - activePan.startY;
      if (!activePan.moved && (Math.abs(dx) > PAN_THRESHOLD_PX || Math.abs(dy) > PAN_THRESHOLD_PX)) {
        activePan.moved = true;
        setPanning(true);
      }
      stage.scrollLeft = activePan.startScrollLeft - dx;
      stage.scrollTop = activePan.startScrollTop - dy;
      return;
    }

    const activeDrag = dragRef.current;
    if (!activeDrag || activeDrag.pointerId !== event.pointerId) return;
    const point = pointInOverlay(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    const updated: DragState = { ...activeDrag, currentX: point.x, currentY: point.y };
    dragRef.current = updated;
    setDrag(updated);
  }

  function finishPointer(event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const activePan = panRef.current;
    if (activePan && activePan.pointerId === event.pointerId) {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
      panRef.current = null;
      setPanning(false);
      return;
    }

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
    onAddDraft(normalized);
  }

  function handleDoubleClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!imageReady) return;
    if ((event.target as HTMLElement).closest("[data-annotation-box]")) return;
    event.preventDefault();
    if (zoomRef.current === 1) {
      applyZoom(2, { clientX: event.clientX, clientY: event.clientY });
    } else {
      applyZoom(1);
    }
  }

  const activeDragBox = drag
    ? {
        x: Math.min(drag.startX, drag.currentX),
        y: Math.min(drag.startY, drag.currentY),
        width: Math.abs(drag.currentX - drag.startX),
        height: Math.abs(drag.currentY - drag.startY),
      }
    : null;

  const zoomedImageStyle = zoom > 1 && fitSize && fitSize.width > 0 && fitSize.height > 0
    ? {
        width: `${Math.round(fitSize.width * zoom)}px`,
        height: `${Math.round(fitSize.height * zoom)}px`,
      }
    : undefined;

  return (
    <div ref={stageRef} className="lightbox-stage">
      {failure ? (
        <div className="lightbox-state">
          <p className="note bad">{display(failure.message, language)}</p>
          {!failure.storage ? (
            <Button type="button" size="sm" variant="outline" onClick={onRetry}>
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
            <Button type="button" size="sm" variant="outline" onClick={onDownloadOriginal}>
              {t("downloadOriginalFile")}
            </Button>
            <Button type="button" size="sm" onClick={onRetry}>
              {t("retry")}
            </Button>
          </div>
        </div>
      ) : (
        <div
          ref={frameRef}
          className="lightbox-image-frame"
          data-zoom={String(zoom)}
          data-zoomed={zoom > 1 ? "true" : undefined}
        >
          <img
            ref={imgRef}
            className="lightbox-image"
            style={zoomedImageStyle}
            src={src}
            alt={filename}
            draggable={false}
            onLoad={() => {
              const measured = measureFitSize();
              if (measured) setFitSize(measured);
            }}
            onError={onDecodeError}
          />
          <div
            ref={overlayRef}
            className="lightbox-overlay"
            data-draw-enabled={canDraw ? "true" : "false"}
            data-zoom-fit={showZoomInCursor ? "true" : undefined}
            data-pan-enabled={canPan ? "true" : undefined}
            data-panning={panning ? "true" : undefined}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(event) => finishPointer(event, false)}
            onPointerCancel={(event) => finishPointer(event, true)}
            onLostPointerCapture={(event) => finishPointer(event, true)}
            onDoubleClick={handleDoubleClick}
          >
            {savedEntries.map((entry) => {
              const isFocused = selectedSavedKey === entry.key
                || (!selectedSavedKey && focusCommentId === entry.comment.id);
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
                    onSelectSavedKey(entry.key);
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
  );
}
