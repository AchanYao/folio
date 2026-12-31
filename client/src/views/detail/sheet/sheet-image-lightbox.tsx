import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ExternalLink, Minus, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useTranslator } from "@/lib/language";
import { hasUnexpectedAltGraph, isComposingEvent, isEditableTarget } from "@/lib/shortcuts";
import type { InlineImageOpenTarget } from "./renderers/inline-image";

const ZOOM_STEPS = [0.5, 0.75, 1, 1.5, 2, 3] as const;

export function SheetImageLightbox({
  target,
  onClose,
}: {
  target: InlineImageOpenTarget | null;
  onClose: () => void;
}) {
  const t = useTranslator();
  const [zoomIdx, setZoomIdx] = useState(2); // 1x

  if (!target) return null;

  const zoom = ZOOM_STEPS[zoomIdx] ?? 1;
  const isExternalHttp = /^https?:\/\//i.test(target.src);
  const title = target.alt || t("sheetImageLightboxTitle");

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || isComposingEvent(event.nativeEvent) || hasUnexpectedAltGraph(event.nativeEvent)) {
      return;
    }
    if (isEditableTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      setZoomIdx((idx) => Math.min(ZOOM_STEPS.length - 1, idx + 1));
    } else if (event.key === "-") {
      event.preventDefault();
      setZoomIdx((idx) => Math.max(0, idx - 1));
    } else if (event.key === "0") {
      event.preventDefault();
      setZoomIdx(2);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      onKeyDown={handleKeyDown}
      title={title}
      className="sheet-image-lightbox-dialog"
      titleExtra={(
        <Button type="button" size="sm" variant="ghost" aria-label={t("lightboxClose")} onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </Button>
      )}
    >
      <div className="sheet-image-lightbox-toolbar">
        <div className="sheet-image-lightbox-zoom">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={zoomIdx <= 0}
            aria-label={t("lightboxZoomOut")}
            onClick={() => setZoomIdx((idx) => Math.max(0, idx - 1))}
          >
            <Minus size={14} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={zoomIdx === 2}
            aria-label={t("lightboxZoomReset")}
            onClick={() => setZoomIdx(2)}
          >
            <span className="tabular-nums">{Math.round(zoom * 100)}%</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={zoomIdx >= ZOOM_STEPS.length - 1}
            aria-label={t("lightboxZoomIn")}
            onClick={() => setZoomIdx((idx) => Math.min(ZOOM_STEPS.length - 1, idx + 1))}
          >
            <Plus size={14} aria-hidden="true" />
          </Button>
        </div>
        {isExternalHttp ? (
          <Button type="button" size="sm" variant="outline" asChild>
            <a href={target.src} target="_blank" rel="noreferrer noopener">
              <ExternalLink size={14} aria-hidden="true" />
              <span>{t("lightboxOpenOriginal")}</span>
            </a>
          </Button>
        ) : null}
      </div>
      <div className="sheet-image-lightbox-stage">
        <img
          className="sheet-image-lightbox-img"
          src={target.src}
          alt={target.alt}
          referrerPolicy="no-referrer"
          style={zoom === 1 ? undefined : { width: `${Math.round(zoom * 100)}%`, maxWidth: "none", maxHeight: "none" }}
        />
      </div>
    </Dialog>
  );
}
