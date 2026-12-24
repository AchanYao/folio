import { useEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import type { AttachmentDto } from "@shared/dto/collaboration";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { notify } from "@/components/ui/feedback";
import { formatWhen } from "@/lib/format";
import { formatBytes } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import { downloadOrOpenAttachment } from "./attachment-media";
import { HTML_PREVIEW_ALLOW, HTML_PREVIEW_SANDBOX } from "./html-preview-sandbox";
import { useSandboxedHtmlPreview } from "./use-html-preview";

type ViewportPreset = "fit" | "desktop" | "tablet" | "narrow";

const VIEWPORT_TARGETS: Record<Exclude<ViewportPreset, "fit">, number> = {
  desktop: 1280,
  tablet: 768,
  narrow: 375,
};

export function HtmlPreviewDialog({
  taskId,
  attachment,
  onClose,
  onStorageSwitched,
}: {
  taskId: string;
  attachment: AttachmentDto;
  onClose: () => void;
  onStorageSwitched?: (attachmentId: string) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [preset, setPreset] = useState<ViewportPreset>("fit");
  const [stageWidth, setStageWidth] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const { state, srcDoc, retry, markStorageSwitched } = useSandboxedHtmlPreview({
    taskId,
    attachment,
    active: true,
    onStorageSwitched,
  });

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const measure = () => setStageWidth(Math.round(node.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number" && Number.isFinite(width)) setStageWidth(Math.round(width));
      else measure();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [state.status]);

  async function handleDownload() {
    const failed = await downloadOrOpenAttachment(taskId, attachment.id, attachment.filename, false);
    if (!failed) return;
    if (failed.storage) {
      markStorageSwitched();
      onStorageSwitched?.(attachment.id);
      return;
    }
    notify(failed.message);
  }

  const showToolbar = state.status === "loading" || state.status === "ready";
  const targetPx = preset === "fit" ? null : VIEWPORT_TARGETS[preset];
  const widthReadout = targetPx === null
    ? "100%"
    : stageWidth > 0 && stageWidth < targetPx
      ? `${stageWidth}px (≤ ${targetPx}px)`
      : `${targetPx}px`;
  const frameWidth = targetPx === null ? "100%" : `${targetPx}px`;
  const description = [
    formatBytes(attachment.sizeBytes),
    attachment.mimeType,
    attachment.uploadedByName,
    formatWhen(attachment.createdAt, language),
  ].join(" · ");

  const presetItems: ReadonlyArray<{ id: ViewportPreset; label: string }> = [
    { id: "fit", label: t("htmlPreviewViewportFit") },
    { id: "desktop", label: t("htmlPreviewViewportDesktop") },
    { id: "tablet", label: t("htmlPreviewViewportTablet") },
    { id: "narrow", label: t("htmlPreviewViewportNarrow") },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={attachment.filename}
      titleTooltip={attachment.filename}
      description={description}
      className="html-preview-dialog"
      titleExtra={(
        <div className="html-preview-header-extra">
          <Badge tone="neutral">{t("htmlPreviewSandboxed")}</Badge>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={t("lightboxClose")}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </div>
      )}
    >
      {showToolbar ? (
        <div className="html-preview-toolbar">
          <div className="html-preview-toolbar-left">
            <div className="seg" role="group" aria-label={t("htmlPreviewViewport")}>
              {presetItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={preset === item.id}
                  disabled={state.status !== "ready"}
                  onClick={() => setPreset(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <span className="html-preview-width">{widthReadout}</span>
            <span className="html-preview-mobile-fit">{t("htmlPreviewMobileFit")}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void handleDownload()}
          >
            <Download size={14} aria-hidden="true" />
            {t("downloadOriginalFile")}
          </Button>
        </div>
      ) : null}

      <div ref={stageRef} className="html-preview-stage" data-state={state.status}>
        {state.status === "ready" && srcDoc !== null ? (
          <iframe
            className="html-preview-frame"
            title={t("htmlPreviewFrameTitle", attachment.filename)}
            sandbox={HTML_PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            allow={HTML_PREVIEW_ALLOW}
            srcDoc={srcDoc}
            style={{ width: frameWidth }}
          />
        ) : null}

        {state.status === "loading" ? (
          <div className="html-preview-state">
            <p className="tiny">{t("htmlPreviewLoading")}</p>
          </div>
        ) : null}

        {state.status === "too_large" ? (
          <div className="html-preview-state">
            <p className="note">{t("htmlPreviewTooLarge", formatBytes(state.sizeBytes))}</p>
            <Button type="button" size="sm" onClick={() => void handleDownload()}>
              <Download size={14} aria-hidden="true" />
              {t("downloadOriginalFile")}
            </Button>
          </div>
        ) : null}

        {state.status === "invalid_text" ? (
          <div className="html-preview-state">
            <p className="note bad">{t("htmlPreviewInvalidText")}</p>
            <Button type="button" size="sm" onClick={() => void handleDownload()}>
              <Download size={14} aria-hidden="true" />
              {t("downloadOriginalFile")}
            </Button>
          </div>
        ) : null}

        {state.status === "empty" ? (
          <div className="html-preview-state">
            <p className="tiny html-preview-empty">{t("htmlPreviewEmpty")}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload()}>
              <Download size={14} aria-hidden="true" />
              {t("downloadOriginalFile")}
            </Button>
          </div>
        ) : null}

        {state.status === "storage_switched" ? (
          <div className="html-preview-state">
            <p className="note bad">{t("attachmentOnPreviousBackend")}</p>
          </div>
        ) : null}

        {state.status === "network_error" ? (
          <div className="html-preview-state">
            <p className="note bad">{display(state.message, language)}</p>
            <div className="detail-actions">
              <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload()}>
                <Download size={14} aria-hidden="true" />
                {t("downloadOriginalFile")}
              </Button>
              <Button type="button" size="sm" onClick={retry}>
                {t("retry")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
