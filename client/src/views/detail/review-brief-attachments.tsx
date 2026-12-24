import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Download,
  FileCode2,
  FileText,
  FolderOpen,
  Maximize2,
  Trash2,
} from "lucide-react";
import type { ReviewBriefAttachmentDto } from "@shared/dto/review-brief";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { formatBytes } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import {
  AuthenticatedAttachmentThumb,
  PREVIEW_MIME,
  attachmentUrl,
  downloadOrOpenAttachment,
  isHtmlAttachment,
  isImageMime,
  normalizeMimeType,
  type LightboxOpenRequest,
} from "./attachment-media";
import type { AttachmentAnnotationStats } from "./comment-attachments-view";
import { HTML_PREVIEW_ALLOW, HTML_PREVIEW_SANDBOX } from "./html-preview-sandbox";
import { useSandboxedHtmlPreview } from "./use-html-preview";

type Props = {
  taskId: string;
  attachmentIds: readonly string[];
  attachments: readonly ReviewBriefAttachmentDto[];
  defaultExpandHtml: boolean;
  annotationStatsByAttachment?: ReadonlyMap<string, AttachmentAnnotationStats>;
  goneIds?: ReadonlySet<string>;
  onStorageSwitched?: (attachmentId: string) => void;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onLocateAttachment?: (attachmentId: string) => void;
};

export function ReviewBriefAttachments({
  taskId,
  attachmentIds,
  attachments,
  defaultExpandHtml,
  annotationStatsByAttachment,
  goneIds,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
}: Props) {
  const language = useLanguage();
  const t = useTranslator();

  const grouped = useMemo(() => {
    const byId = new Map(attachments.map((item) => [item.id, item]));
    const html: ReviewBriefAttachmentDto[] = [];
    const images: ReviewBriefAttachmentDto[] = [];
    const others: ReviewBriefAttachmentDto[] = [];
    const deleted: string[] = [];
    const seen = new Set<string>();
    for (const id of attachmentIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const att = byId.get(id);
      if (!att) {
        deleted.push(id);
      } else if (isHtmlAttachment(att)) {
        html.push(att);
      } else if (isImageMime(att.mimeType)) {
        images.push(att);
      } else {
        others.push(att);
      }
    }
    return { html, images, others, deleted };
  }, [attachmentIds, attachments]);

  const [selectedHtmlId, setSelectedHtmlId] = useState<string>(grouped.html[0]?.id ?? "");
  const [htmlExpanded, setHtmlExpanded] = useState<boolean>(defaultExpandHtml);

  useEffect(() => {
    if (grouped.html.length === 0) {
      setSelectedHtmlId("");
      return;
    }
    setSelectedHtmlId((prev) => (grouped.html.some((item) => item.id === prev) ? prev : grouped.html[0]!.id));
  }, [grouped.html]);

  const selectedHtml = grouped.html.find((item) => item.id === selectedHtmlId) ?? grouped.html[0] ?? null;
  const selectedHtmlGone = Boolean(selectedHtml && goneIds?.has(selectedHtml.id));
  const preview = useSandboxedHtmlPreview({
    taskId,
    attachment: selectedHtml,
    active: htmlExpanded && Boolean(selectedHtml),
    gone: selectedHtmlGone,
    onStorageSwitched,
  });

  if (attachmentIds.length === 0) return null;

  const summaryParts: string[] = [];
  if (grouped.html.length > 0) summaryParts.push(t("rbAttCountHtml", grouped.html.length));
  if (grouped.images.length > 0) summaryParts.push(t("rbAttCountImages", grouped.images.length));
  if (grouped.others.length > 0) summaryParts.push(t("rbAttCountFiles", grouped.others.length));
  if (grouped.deleted.length > 0) summaryParts.push(t("rbAttCountDeleted", grouped.deleted.length));

  const galleryAttachmentIds = grouped.images
    .filter((item) => !goneIds?.has(item.id))
    .map((item) => item.id);

  async function handleDownload(att: ReviewBriefAttachmentDto, inline = false) {
    const failed = await downloadOrOpenAttachment(taskId, att.id, att.filename, inline);
    if (!failed) return;
    if (failed.storage) {
      if (att.id === selectedHtml?.id) preview.markStorageSwitched();
      onStorageSwitched?.(att.id);
      return;
    }
    notify(failed.message);
  }

  const stageShowsInlineDownload = htmlExpanded && (
    preview.state.status === "too_large"
    || preview.state.status === "invalid_text"
    || preview.state.status === "empty"
    || preview.state.status === "network_error"
  );
  const stageGone = selectedHtmlGone || preview.state.status === "storage_switched";
  const galleryMode = grouped.images.length === 1 ? "single" : grouped.images.length === 2 ? "pair" : "multi";
  const isMultiHtml = grouped.html.length > 1;

  return (
    <section className="rb-att" aria-label={t("rbAttHeading")}>
      <div className="rb-att-head">
        <span className="rb-att-title">{t("rbAttHeading")}</span>
        <span className="rb-att-summary tiny">{summaryParts.join(" · ")}</span>
      </div>

      {selectedHtml ? (
        <div className="rb-html-card">
          <div className="rb-html-bar" data-multi={isMultiHtml ? "true" : undefined}>
            <div className="rb-html-bar-left">
              {isMultiHtml ? (
                <div className="rb-html-tabs" role="group" aria-label={t("rbAttHtmlTabsAria")}>
                  {grouped.html.map((item) => {
                    const active = item.id === selectedHtml.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="rb-html-tab"
                        aria-pressed={active}
                        title={item.filename}
                        onClick={() => setSelectedHtmlId(item.id)}
                      >
                        <span className="rb-html-tab-label">{item.filename}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <span className="rb-html-name-wrap">
                  <FileCode2 size={14} className="rb-att-icon" aria-hidden="true" />
                  <span className="rb-html-name" title={selectedHtml.filename}>{selectedHtml.filename}</span>
                </span>
              )}
              <span className="rb-html-meta">
                <span className="rb-att-size">{formatBytes(selectedHtml.sizeBytes)}</span>
                <Badge tone="neutral">{t("htmlPreviewSandboxed")}</Badge>
              </span>
            </div>

            <div className="rb-html-actions">
              {!stageGone && onOpenHtmlPreview ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenHtmlPreview(selectedHtml.id)}
                >
                  <Maximize2 size={13} aria-hidden="true" />
                  <span>{t("rbAttFullscreenViewport")}</span>
                </Button>
              ) : null}
              {!stageGone && !stageShowsInlineDownload ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={t("rbAttDownloadFile", selectedHtml.filename)}
                  title={t("downloadOriginalFile")}
                  onClick={() => void handleDownload(selectedHtml, false)}
                >
                  <Download size={14} aria-hidden="true" />
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={htmlExpanded}
                onClick={() => setHtmlExpanded((prev) => !prev)}
              >
                {htmlExpanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                <span>{htmlExpanded ? t("rbAttCollapsePreview") : t("rbAttExpandPreview")}</span>
              </Button>
            </div>
          </div>

          {htmlExpanded ? (
            <div className="rb-html-stage" data-state={preview.state.status}>
              {preview.state.status === "ready" && preview.srcDoc !== null ? (
                <iframe
                  className="rb-html-frame"
                  title={t("htmlPreviewFrameTitle", selectedHtml.filename)}
                  sandbox={HTML_PREVIEW_SANDBOX}
                  referrerPolicy="no-referrer"
                  allow={HTML_PREVIEW_ALLOW}
                  srcDoc={preview.srcDoc}
                />
              ) : null}

              {preview.state.status === "loading" ? (
                <div className="rb-html-state">
                  <p className="tiny">{t("htmlPreviewLoading")}</p>
                </div>
              ) : null}

              {preview.state.status === "too_large" ? (
                <div className="rb-html-state">
                  <p className="note">{t("htmlPreviewTooLarge", formatBytes(preview.state.sizeBytes))}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(selectedHtml, false)}>
                    <Download size={14} aria-hidden="true" />
                    <span>{t("downloadOriginalFile")}</span>
                  </Button>
                </div>
              ) : null}

              {preview.state.status === "invalid_text" ? (
                <div className="rb-html-state">
                  <p className="note bad">{t("htmlPreviewInvalidText")}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(selectedHtml, false)}>
                    <Download size={14} aria-hidden="true" />
                    <span>{t("downloadOriginalFile")}</span>
                  </Button>
                </div>
              ) : null}

              {preview.state.status === "empty" ? (
                <div className="rb-html-state">
                  <p className="tiny">{t("htmlPreviewEmpty")}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(selectedHtml, false)}>
                    <Download size={14} aria-hidden="true" />
                    <span>{t("downloadOriginalFile")}</span>
                  </Button>
                </div>
              ) : null}

              {preview.state.status === "storage_switched" ? (
                <div className="rb-html-state">
                  <p className="note bad">{t("attachmentOnPreviousBackend")}</p>
                </div>
              ) : null}

              {preview.state.status === "network_error" ? (
                <div className="rb-html-state">
                  <p className="note bad">{display(preview.state.message, language)}</p>
                  <div className="rb-html-state-actions">
                    <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(selectedHtml, false)}>
                      <Download size={14} aria-hidden="true" />
                      <span>{t("downloadOriginalFile")}</span>
                    </Button>
                    <Button type="button" size="sm" onClick={preview.retry}>
                      {t("retry")}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {grouped.images.length > 0 ? (
        <div className="rb-gallery" data-count={galleryMode}>
          {grouped.images.map((img) => {
            const isGone = goneIds?.has(img.id) === true;
            const stats = annotationStatsByAttachment?.get(img.id);
            const hasAnnotations = Boolean(stats && stats.total > 0);
            const badgeTitle = hasAnnotations ? t("commentAnnotationCount", stats!.total) : undefined;
            const triggerAriaLabel = hasAnnotations
              ? t("rbAttOpenImageWithAnnotations", img.filename, stats!.total)
              : `${t("commentOpenPreview")}: ${img.filename}`;

            return (
              <figure key={img.id} className={isGone ? "rb-gallery-card rb-gallery-gone" : "rb-gallery-card"} data-attachment-id={img.id}>
                {isGone ? (
                  <div className="rb-gallery-gone-body">
                    <p className="note bad">{t("attachmentOnPreviousBackend")}</p>
                  </div>
                ) : (
                  <AuthenticatedAttachmentThumb
                    href={attachmentUrl(taskId, img.id, true)}
                    alt={img.filename}
                    triggerAriaLabel={triggerAriaLabel}
                    badge={hasAnnotations ? (
                      <Badge tone={stats!.open > 0 ? "warning" : "neutral"} title={badgeTitle}>{stats!.total}</Badge>
                    ) : undefined}
                    onOpen={onOpenLightbox ? () => onOpenLightbox({
                      attachmentId: img.id,
                      sourceCommentId: null,
                      galleryAttachmentIds,
                    }) : undefined}
                    onDownload={() => void handleDownload(img, false)}
                    onFailure={(failure) => {
                      if (failure.storage) onStorageSwitched?.(img.id);
                    }}
                  />
                )}
                <figcaption className="rb-gallery-meta">
                  <span className="rb-gallery-name" title={img.filename}>{img.filename}</span>
                  <span className="rb-att-size">{formatBytes(img.sizeBytes)}</span>
                </figcaption>
              </figure>
            );
          })}
        </div>
      ) : null}

      {grouped.others.length > 0 || grouped.deleted.length > 0 ? (
        <div className="rb-file-list">
          {grouped.others.map((file) => {
            const isGone = goneIds?.has(file.id) === true;
            const canPreview = !isGone && PREVIEW_MIME[normalizeMimeType(file.mimeType)] === true;
            return (
              <div key={file.id} className="rb-file-bar" data-gone={isGone ? "true" : undefined} data-attachment-id={file.id}>
                <div className="rb-file-info">
                  <FileText size={14} className="rb-att-icon" aria-hidden="true" />
                  <span className="rb-file-name" title={file.filename}>{file.filename}</span>
                  <span className="rb-att-size">{formatBytes(file.sizeBytes)}</span>
                </div>
                {isGone ? (
                  <span className="rb-file-gone-text">{t("attachmentOnPreviousBackend")}</span>
                ) : (
                  <div className="rb-file-actions">
                    {canPreview ? (
                      <Button type="button" size="sm" variant="outline" onClick={() => void handleDownload(file, true)}>
                        {t("preview")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={t("rbAttDownloadFile", file.filename)}
                      title={t("downloadOriginalFile")}
                      onClick={() => void handleDownload(file, false)}
                    >
                      <Download size={14} aria-hidden="true" />
                    </Button>
                    {onLocateAttachment ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t("rbAttLocateFile", file.filename)}
                        title={t("commentLocateInFiles")}
                        onClick={() => onLocateAttachment(file.id)}
                      >
                        <FolderOpen size={14} aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}

          {grouped.deleted.map((id) => (
            <div key={id} className="rb-file-bar" data-deleted="true">
              <div className="rb-file-info">
                <Trash2 size={14} className="rb-att-icon" aria-hidden="true" />
                <span>{t("rbAttDeletedPrefix")}</span>
                <code className="rb-file-deleted-id">{id}</code>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
