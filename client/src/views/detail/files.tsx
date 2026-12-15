import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { DragEvent, FormEvent } from "react";
import type { ArtifactDto, AttachmentDto } from "@shared/dto/collaboration";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { MAX_ATTACHMENT_BYTES, errorText, formatBytes } from "@/lib/labels";

type AttachmentFailure = { storage: boolean; message: DisplayText };

const IMAGE: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
};
const PREVIEW_MIME: Record<string, true> = {
  ...IMAGE,
  "text/plain": true,
  "application/pdf": true,
};

export function FilesPanel({
  taskId,
  attachments,
  artifacts,
  onChanged,
  readOnly = false,
}: {
  taskId: string;
  attachments: AttachmentDto[];
  artifacts: ArtifactDto[];
  onChanged: () => void;
  readOnly?: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const op = usePending();
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [gone, setGone] = useState<Record<string, true>>({});
  const [label, setLabel] = useState("");
  const [href, setHref] = useState("");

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
    try {
      const response = await fetch(`/api/tasks/${taskId}/attachments/${id}${inline ? "?inline=1" : ""}`, { credentials: "same-origin", headers: api.headers() });
      const failed = await attachmentFailure(response);
      if (failed) {
        if (failed.storage) setGone((current) => ({ ...current, [id]: true }));
        setError(failed.message);
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      if (inline) {
        window.open(url, "_blank", "noopener");
      } else {
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      setError(message("theAttachmentRequestDidNot"));
    }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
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
        const href = `/api/tasks/${taskId}/attachments/${item.id}`;
        const preview = PREVIEW_MIME[item.mimeType] === true;
        return (
          <article key={item.id} className="file-row">
            <div className="break">
              <strong>{item.filename}</strong>
              <div className="tiny">{formatBytes(item.sizeBytes)} · {item.uploadedByName} · {formatWhen(item.createdAt, language)} · {item.mimeType}</div>
            </div>
            {gone[item.id] ? <p className="note bad">{t("attachmentOnPreviousBackend")}</p> : null}
            {IMAGE[item.mimeType] && !gone[item.id] ? (
              <AttachmentThumb
                href={`${href}?inline=1`}
                alt={item.filename}
                onDownload={() => void openAttachment(item.id, item.filename, false)}
                onFailure={(failure) => {
                  if (failure.storage) setGone((current) => ({ ...current, [item.id]: true }));
                  setError(failure.message);
                }}
              />
            ) : null}
            <div className="detail-actions">
              {preview ? <Button type="button" size="sm" variant="outline" onClick={() => void openAttachment(item.id, item.filename, true)}>{t("preview")}</Button> : null}
              <Button type="button" size="sm" variant="outline" onClick={() => void openAttachment(item.id, item.filename, false)}>{t("download")}</Button>
              {!readOnly && <Button type="button" size="sm" variant="ghost" onClick={() => void remove(item.id)}>{t("delete")}</Button>}
            </div>
          </article>
        );
      })}
      <h3>{t("linkedArtifacts")}</h3>
      {artifacts.length === 0 ? <p className="tiny">{t("noExternalLinksYet")}</p> : artifacts.map((artifact) => (
        <div key={artifact.id}>
          {/^https?:\/\//i.test(artifact.href)
            ? <a href={artifact.href} target="_blank" rel="noreferrer noopener">{artifact.label}</a>
            : <span className="break">{artifact.label} · {artifact.href}</span>}
          <div className="tiny">{artifact.createdBy} · {formatWhen(artifact.createdAt, language)}</div>
        </div>
      ))}
      {!readOnly && <form className="form-grid" onSubmit={addArtifact}>
        <Field label={t("artifactName")}><input value={label} onChange={(event) => setLabel(event.target.value)} /></Field>
        <Field label={t("uRLOrPath")}><input value={href} onChange={(event) => setHref(event.target.value)} /></Field>
        <Button type="submit" variant="outline" size="sm">{t("addExternalLink")}</Button>
      </form>}
    </fieldset>
  );
}

function AttachmentThumb({ href, alt, onDownload, onFailure }: { href: string; alt: string; onDownload: () => void; onFailure: (failure: AttachmentFailure) => void }) {
  const t = useTranslator();
  const [src, setSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(() => typeof IntersectionObserver === "undefined");
  const report = useRef(onFailure);
  report.current = onFailure;
  useEffect(() => {
    if (active) return;
    const node = host.current;
    const box = node?.getBoundingClientRect();
    const laidOut = Boolean(box && (box.width > 0 || box.height > 0));
    if (!node || typeof IntersectionObserver === "undefined" || !laidOut) {
      setActive(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setActive(true);
    }, { rootMargin: "200px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, href]);
  useEffect(() => {
    if (!active) return;
    let stop = false;
    let objectUrl = "";
    setDecodeError(false);
    setSrc(null);
    fetch(href, { credentials: "same-origin", headers: api.headers() }).then(async (response) => {
      const failed = await attachmentFailure(response);
      if (stop) return;
      if (failed) {
        report.current(failed);
        return;
      }
      const blob = await response.blob();
      objectUrl = URL.createObjectURL(blob);
      if (!stop) setSrc(objectUrl);
    }).catch(() => {
      if (!stop) report.current({ storage: false, message: message("theImageDidNotFinish") });
    });
    return () => {
      stop = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [href, attempt, active]);
  if (decodeError) {
    return (
      <div ref={host} className="thumb-slot">
        <p className="note bad">{t("theImageCouldNotBe")}</p>
        <div className="detail-actions">
          <Button type="button" size="sm" variant="outline" onClick={onDownload}>{t("downloadOriginalFile")}</Button>
          <Button type="button" size="sm" onClick={() => setAttempt((value) => value + 1)}>{t("retry")}</Button>
        </div>
      </div>
    );
  }
  return <div ref={host} className="thumb-slot">{src ? <img className="thumb" src={src} alt={alt} loading="lazy" decoding="async" onError={() => { setDecodeError(true); setSrc(null); }} /> : null}</div>;
}

async function attachmentFailure(response: Response): Promise<AttachmentFailure | null> {
  if (response.ok) return null;
  const body = await response.clone().json().catch(() => ({}));
  const error = ApiError.fromResponse(response.status, body, message("attachmentRequestFailed", response.status));
  if (response.status === 410 && error.code === "storage_switched") {
    return { storage: true, message: message("attachmentOnPreviousBackend") };
  }
  return { storage: false, message: error.displayText };
}
