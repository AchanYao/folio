import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { DragEvent, FormEvent } from "react";
import type { ArtifactDto, AttachmentDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { MAX_ATTACHMENT_BYTES, explainError, formatBytes } from "@/lib/labels";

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
}: {
  taskId: string;
  attachments: AttachmentDto[];
  artifacts: ArtifactDto[];
  onChanged: () => void;
}) {
  const op = usePending();
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState<Record<string, true>>({});
  const [label, setLabel] = useState("");
  const [href, setHref] = useState("");

  async function upload(files: File[]) {
    setError(null);
    if (!op.begin()) return;
    let uploaded = 0;
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setError(`${file.name} 超过 25MB，没有上传。`);
        continue;
      }
      const body = new FormData();
      body.set("file", file);
      setProgress(0);
      try {
        await api.upload(`/api/tasks/${taskId}/attachments`, body, setProgress);
        uploaded++;
      } catch (err) {
        setError(explainError(err));
      } finally {
        setProgress(null);
      }
    }
    op.end();
    if (uploaded) { notify(`已上传 ${uploaded} 个附件`); onChanged(); }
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
      notify("附件已删除");
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) setGone((current) => ({ ...current, [id]: true }));
      setError(explainError(err));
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
      notify("外链产物已添加");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function openAttachment(id: string, filename: string, inline: boolean) {
    setError(null);
    try {
      const response = await fetch(`/api/tasks/${taskId}/attachments/${id}${inline ? "?inline=1" : ""}`, { credentials: "same-origin" });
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
      setError("附件请求没有完成，可以重试。");
    }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      <h3>文件附件</h3>
      <p className="tiny">单个文件不超过 25MB。图片可直接预览，文本和 PDF 在新标签打开。</p>
      <label className={dragging ? "dropzone active" : "dropzone"} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
        <span>把文件拖到这里，或选择文件</span>
        <input
          className="visually-hidden"
          type="file"
          multiple
          aria-label="选择附件"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            void upload(files);
          }}
        />
      </label>
      {progress !== null ? <progress max={1} value={progress} aria-label="上传进度" /> : null}
      {error ? <p className="note bad">{error}</p> : null}
      {attachments.length === 0 ? <p className="tiny">还没有文件附件。</p> : attachments.map((item) => {
        const href = `/api/tasks/${taskId}/attachments/${item.id}`;
        const preview = PREVIEW_MIME[item.mimeType] === true;
        return (
          <article key={item.id} className="file-row">
            <div className="break">
              <strong>{item.filename}</strong>
              <div className="tiny">{formatBytes(item.sizeBytes)} · {item.uploadedByName} · {formatWhen(item.createdAt)} · {item.mimeType}</div>
            </div>
            {gone[item.id] ? <p className="note bad">该附件存于旧存储后端，当前不可访问</p> : null}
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
              {preview ? <Button type="button" size="sm" variant="outline" onClick={() => void openAttachment(item.id, item.filename, true)}>预览</Button> : null}
              <Button type="button" size="sm" variant="outline" onClick={() => void openAttachment(item.id, item.filename, false)}>下载</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void remove(item.id)}>删除</Button>
            </div>
          </article>
        );
      })}
      <h3>外链产物</h3>
      {artifacts.length === 0 ? <p className="tiny">还没有外链。</p> : artifacts.map((artifact) => (
        <div key={artifact.id}>
          {/^https?:\/\//i.test(artifact.href)
            ? <a href={artifact.href} target="_blank" rel="noreferrer noopener">{artifact.label}</a>
            : <span className="break">{artifact.label} · {artifact.href}</span>}
          <div className="tiny">{artifact.createdBy} · {formatWhen(artifact.createdAt)}</div>
        </div>
      ))}
      <form className="form-grid" onSubmit={addArtifact}>
        <Field label="产物名称"><input value={label} onChange={(event) => setLabel(event.target.value)} /></Field>
        <Field label="链接或路径"><input value={href} onChange={(event) => setHref(event.target.value)} /></Field>
        <Button type="submit" variant="outline" size="sm">加上外链</Button>
      </form>
    </fieldset>
  );
}

function AttachmentThumb({ href, alt, onDownload, onFailure }: { href: string; alt: string; onDownload: () => void; onFailure: (failure: { storage: boolean; message: string }) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const report = useRef(onFailure);
  report.current = onFailure;
  useEffect(() => {
    let stop = false;
    let objectUrl = "";
    setDecodeError(false);
    setSrc(null);
    fetch(href, { credentials: "same-origin" }).then(async (response) => {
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
      if (!stop) report.current({ storage: false, message: "图片加载没有完成，可以重试。" });
    });
    return () => {
      stop = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [href, attempt]);
  if (decodeError) {
    return (
      <div>
        <p className="note bad">图片无法解码预览</p>
        <div className="detail-actions">
          <Button type="button" size="sm" variant="outline" onClick={onDownload}>下载原文件</Button>
          <Button type="button" size="sm" onClick={() => setAttempt((value) => value + 1)}>重试</Button>
        </div>
      </div>
    );
  }
  if (!src) return null;
  return <img className="thumb" src={src} alt={alt} onError={() => { setDecodeError(true); setSrc(null); }} />;
}

async function attachmentFailure(response: Response): Promise<{ storage: boolean; message: string } | null> {
  if (response.ok) return null;
  let code = "";
  let message = "";
  try {
    const data = await response.clone().json() as { error?: { code?: string; message?: string } };
    code = data.error?.code ?? "";
    message = data.error?.message ?? "";
  } catch {
    // 非 JSON 错误体沿用状态码文案。
  }
  if (response.status === 410 && code === "storage_switched") {
    return { storage: true, message: "该附件存于旧存储后端，当前不可访问" };
  }
  return { storage: false, message: message || `附件请求失败（${response.status}），可以重试。` };
}
