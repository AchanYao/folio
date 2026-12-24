import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useLayoutEffect, useRef, useState } from "react";
import type { DragEvent, FormEvent } from "react";
import type { ArtifactDto, AttachmentDto } from "@shared/dto/collaboration";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { MAX_ATTACHMENT_BYTES, errorText, formatBytes } from "@/lib/labels";
import {
  AuthenticatedAttachmentThumb,
  PREVIEW_MIME,
  attachmentUrl,
  downloadOrOpenAttachment,
  isHtmlAttachment,
  isImageMime,
  normalizeMimeType,
} from "./attachment-media";
import type { AttachmentAnnotationStats } from "./comment-attachments-view";

export function FilesPanel({
  taskId,
  attachments,
  artifacts,
  onChanged,
  readOnly = false,
  focusedEntity = null,
  annotationStatsByAttachment,
  goneIds,
  onOpenLightbox,
  onOpenHtmlPreview,
}: {
  taskId: string;
  attachments: AttachmentDto[];
  artifacts: ArtifactDto[];
  onChanged: () => void;
  readOnly?: boolean;
  focusedEntity?: { kind: "artifact" | "attachment"; id: string; tick: number } | null;
  annotationStatsByAttachment?: ReadonlyMap<string, AttachmentAnnotationStats>;
  goneIds?: ReadonlySet<string>;
  onOpenLightbox?: (attachmentId: string, galleryAttachmentIds?: string[]) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const op = usePending();
  const panelRef = useRef<HTMLFieldSetElement>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [gone, setGone] = useState<Record<string, true>>({});
  const [label, setLabel] = useState("");
  const [href, setHref] = useState("");

  useLayoutEffect(() => {
    if (!focusedEntity || !focusedEntity.tick) return;
    const selector = focusedEntity.kind === "attachment"
      ? `[data-attachment-id="${CSS.escape(focusedEntity.id)}"]`
      : `[data-artifact-id="${CSS.escape(focusedEntity.id)}"]`;
    const node = panelRef.current?.querySelector<HTMLElement>(selector);
    node?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [focusedEntity, attachments, artifacts]);

  async function upload(files: File[]) {
    setError(null);
    if (!op.begin()) return;
    let uploaded = 0;
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setError(message("fileTooLarge", file.name));
        continue;
      }
      const body = new FormData();
      body.set("file", file);
      setProgress(0);
      try {
        await api.upload(`/api/tasks/${taskId}/attachments`, body, setProgress);
        uploaded++;
      } catch (err) {
        setError(errorText(err));
      } finally {
        setProgress(null);
      }
    }
    op.end();
    if (uploaded) { notify(message("attachmentsUploaded", uploaded)); onChanged(); }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    void upload(Array.from(event.dataTransfer.files));
  }

  async function remove(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/attachments/${id}`, { method: "DELETE" });
      notify(message("attachmentDeleted"));
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) setGone((current) => ({ ...current, [id]: true }));
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function addArtifact(event: FormEvent) {
    event.preventDefault();
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/artifacts`, { method: "POST", body: JSON.stringify({ label, href }) });
      setLabel("");
      setHref("");
      notify(message("linkedArtifactAdded"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function openAttachment(id: string, filename: string, inline: boolean) {
    setError(null);
    const failed = await downloadOrOpenAttachment(taskId, id, filename, inline);
    if (!failed) return;
    if (failed.storage) setGone((current) => ({ ...current, [id]: true }));
    setError(failed.message);
  }

  const galleryAttachmentIds = attachments
    .filter((item) => isImageMime(item.mimeType) && gone[item.id] !== true && goneIds?.has(item.id) !== true)
    .map((item) => item.id);

  return (
    <fieldset ref={panelRef} className="section" disabled={op.pending} aria-busy={op.pending}>
      <h3>{t("fileAttachments")}</h3>
      {!readOnly && <><p className="tiny">{t("attachmentHelp")}</p>
      <label className={dragging ? "dropzone active" : "dropzone"} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
        <span>{t("dropFilesHereOrChoose")}</span>
        <input
          className="visually-hidden"
          type="file"
          multiple
          aria-label={t("chooseAttachments")}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            void upload(files);
          }}
        />
      </label></>}
      {progress !== null ? <progress max={1} value={progress} aria-label={t("uploadProgress")} /> : null}
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      {attachments.length === 0 ? <p className="tiny">{t("noFileAttachmentsYet")}</p> : attachments.map((item) => {
        const isImage = isImageMime(item.mimeType);
        const isHtml = isHtmlAttachment(item);
        const isGone = gone[item.id] === true || goneIds?.has(item.id) === true;
        const preview = (isHtml && Boolean(onOpenHtmlPreview)) || PREVIEW_MIME[normalizeMimeType(item.mimeType)] === true;
        const stats = annotationStatsByAttachment?.get(item.id);
        const focused = focusedEntity?.kind === "attachment" && focusedEntity.id === item.id;
        return (
          <article key={item.id} className="file-row" data-attachment-id={item.id} data-highlight={focused ? "true" : undefined}>
            <div className="break">
              <strong>{item.filename}</strong>
              <div className="tiny">{formatBytes(item.sizeBytes)} · {item.uploadedByName} · {formatWhen(item.createdAt, language)} · {item.mimeType}</div>
            </div>
            {isGone ? <p className="note bad">{t("attachmentOnPreviousBackend")}</p> : null}
            {isImage && !isGone ? (
              <AuthenticatedAttachmentThumb
                href={attachmentUrl(taskId, item.id, true)}
                alt={item.filename}
                badge={stats && stats.total > 0 ? <Badge tone={stats.open > 0 ? "warning" : "neutral"}>{stats.total}</Badge> : undefined}
                onOpen={onOpenLightbox ? () => onOpenLightbox(item.id, galleryAttachmentIds) : undefined}
                onDownload={() => void openAttachment(item.id, item.filename, false)}
                onFailure={(failure) => {
                  if (failure.storage) setGone((current) => ({ ...current, [item.id]: true }));
                  setError(failure.message);
                }}
              />
            ) : null}
            <div className="detail-actions">
              {preview ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    if (isHtml && onOpenHtmlPreview) onOpenHtmlPreview(item.id);
                    else if (isImage && onOpenLightbox && !isGone) onOpenLightbox(item.id, galleryAttachmentIds);
                    else if (!isHtml) void openAttachment(item.id, item.filename, true);
                  }}
                >
                  {t("preview")}
                </Button>
              ) : null}
              <Button type="button" size="sm" variant="outline" onClick={() => void openAttachment(item.id, item.filename, false)}>{t("download")}</Button>
              {!readOnly && <Button type="button" size="sm" variant="ghost" onClick={() => void remove(item.id)}>{t("delete")}</Button>}
            </div>
          </article>
        );
      })}
      <h3>{t("linkedArtifacts")}</h3>
      {artifacts.length === 0 ? <p className="tiny">{t("noExternalLinksYet")}</p> : artifacts.map((artifact) => {
        const focused = focusedEntity?.kind === "artifact" && focusedEntity.id === artifact.id;
        return (
          <div key={artifact.id} className="artifact-row" data-artifact-id={artifact.id} data-highlight={focused ? "true" : undefined}>
            {/^https?:\/\//i.test(artifact.href)
              ? <a href={artifact.href} target="_blank" rel="noreferrer noopener">{artifact.label}</a>
              : <span className="break">{artifact.label} · {artifact.href}</span>}
            <div className="tiny">{artifact.createdBy} · {formatWhen(artifact.createdAt, language)}</div>
          </div>
        );
      })}
      {!readOnly && <form className="form-grid" onSubmit={addArtifact}>
        <Field label={t("artifactName")}><input value={label} onChange={(event) => setLabel(event.target.value)} /></Field>
        <Field label={t("uRLOrPath")}><input value={href} onChange={(event) => setHref(event.target.value)} /></Field>
        <Button type="submit" variant="outline" size="sm">{t("addExternalLink")}</Button>
      </form>}
    </fieldset>
  );
}
