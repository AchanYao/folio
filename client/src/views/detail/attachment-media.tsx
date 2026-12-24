import { useEffect, useRef, useState, type ReactNode } from "react";
import { COMMENT_PREVIEWABLE_IMAGE_MIMES, isPreviewableImageMime } from "@shared/comment-semantics";
import { Button } from "@/components/ui/button";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

export type AttachmentFailure = { storage: boolean; message: DisplayText };

export type LightboxOpenRequest = {
  attachmentId: string;
  sourceCommentId: string | null;
  focusCommentId?: string | null;
  focusAnnotationId?: string | null;
  galleryAttachmentIds?: readonly string[];
};

export const IMAGE_MIME: Record<string, true> = Object.fromEntries(
  COMMENT_PREVIEWABLE_IMAGE_MIMES.map((mime) => [mime, true] as const),
);

export const PREVIEW_MIME: Record<string, true> = {
  ...IMAGE_MIME,
  "text/plain": true,
  "application/pdf": true,
};

const HTML_FILENAME_RE = /\.html?$/i;

export function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isImageMime(mimeType: string): boolean {
  return isPreviewableImageMime(mimeType);
}

export function isHtmlAttachment(attachment: { filename: string; mimeType: string }): boolean {
  const mime = normalizeMimeType(attachment.mimeType);
  if (mime === "text/html") return true;
  return mime === "application/octet-stream" && HTML_FILENAME_RE.test(attachment.filename);
}

export function attachmentUrl(taskId: string, attachmentId: string, inline = false): string {
  const base = `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return inline ? `${base}?inline=1` : base;
}

export async function attachmentFailure(response: Response): Promise<AttachmentFailure | null> {
  if (response.ok) return null;
  const body = await response.clone().json().catch(() => ({}));
  const error = ApiError.fromResponse(response.status, body, message("attachmentRequestFailed", response.status));
  if (response.status === 410 && error.code === "storage_switched") {
    return { storage: true, message: message("attachmentOnPreviousBackend") };
  }
  return { storage: false, message: error.displayText };
}

export async function downloadOrOpenAttachment(
  taskId: string,
  attachmentId: string,
  filename: string,
  inline: boolean,
): Promise<AttachmentFailure | null> {
  try {
    const response = await fetch(attachmentUrl(taskId, attachmentId, inline), {
      credentials: "same-origin",
      headers: api.headers(),
    });
    const failed = await attachmentFailure(response);
    if (failed) return failed;
    if (inline) {
      const responseMime = normalizeMimeType(response.headers.get("content-type") ?? "");
      if (!responseMime || PREVIEW_MIME[responseMime] !== true) {
        void response.body?.cancel().catch(() => {});
        return { storage: false, message: message("attachmentInlineBlocked") };
      }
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
    return null;
  } catch {
    return { storage: false, message: message("theAttachmentRequestDidNot") };
  }
}

export function useAuthenticatedImageSrc(
  href: string | null,
  active: boolean,
  attempt: number,
  onFailure?: (failure: AttachmentFailure) => void,
): { src: string | null; loading: boolean; failure: AttachmentFailure | null } {
  const [src, setSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<AttachmentFailure | null>(null);
  const report = useRef(onFailure);
  report.current = onFailure;

  useEffect(() => {
    if (!active || !href) {
      setSrc(null);
      setLoading(false);
      return;
    }
    let stop = false;
    let objectUrl = "";
    const controller = new AbortController();
    setFailure(null);
    setLoading(true);
    setSrc(null);
    fetch(href, { credentials: "same-origin", headers: api.headers(), signal: controller.signal })
      .then(async (response) => {
        const failed = await attachmentFailure(response);
        if (stop || controller.signal.aborted) return;
        if (failed) {
          setFailure(failed);
          setLoading(false);
          report.current?.(failed);
          return;
        }
        const blob = await response.blob();
        if (stop || controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
        setLoading(false);
      })
      .catch(() => {
        if (stop || controller.signal.aborted) return;
        const failed: AttachmentFailure = { storage: false, message: message("theImageDidNotFinish") };
        setFailure(failed);
        setLoading(false);
        report.current?.(failed);
      });
    return () => {
      stop = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [href, active, attempt]);

  return { src, loading, failure };
}

export type ThumbOverlayBox = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tone: "primary" | "warning" | "success";
};

export function AuthenticatedAttachmentThumb({
  href,
  alt,
  compact = false,
  onOpen,
  onDownload,
  onFailure,
  badge,
  overlays,
  triggerAriaLabel,
}: {
  href: string;
  alt: string;
  compact?: boolean;
  onOpen?: () => void;
  onDownload: () => void;
  onFailure?: (failure: AttachmentFailure) => void;
  badge?: ReactNode;
  overlays?: readonly ThumbOverlayBox[];
  triggerAriaLabel?: string;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [attempt, setAttempt] = useState(0);
  const [decodeError, setDecodeError] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(() => typeof IntersectionObserver === "undefined");
  const { src, failure } = useAuthenticatedImageSrc(href, active, attempt, onFailure);

  useEffect(() => {
    setDecodeError(false);
  }, [href, attempt]);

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

  if (failure?.storage) {
    return (
      <div ref={host} className="thumb-slot">
        <p className="note bad">{t("attachmentOnPreviousBackend")}</p>
      </div>
    );
  }

  if (failure) {
    return (
      <div ref={host} className="thumb-slot">
        <p className="note bad">{display(failure.message, language)}</p>
        <div className="detail-actions">
          <Button type="button" size="sm" variant="outline" onClick={onDownload}>{t("downloadOriginalFile")}</Button>
          <Button type="button" size="sm" onClick={() => setAttempt((value) => value + 1)}>{t("retry")}</Button>
        </div>
      </div>
    );
  }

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

  const image = src ? (
    <span className="thumb-frame">
      <img
        className={compact ? "thumb thumb-compact" : "thumb"}
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setDecodeError(true)}
      />
      {overlays && overlays.length > 0 ? (
        <span className="thumb-overlay-layer" aria-hidden="true">
          {overlays.map((box) => (
            <span
              key={box.id}
              className="thumb-overlay-box"
              data-tone={box.tone}
              style={{
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.width * 100}%`,
                height: `${box.height * 100}%`,
              }}
            />
          ))}
        </span>
      ) : null}
      {badge ? <span className="thumb-badge">{badge}</span> : null}
    </span>
  ) : null;

  return (
    <div ref={host} className="thumb-slot">
      {image ? (
        onOpen ? (
          <button type="button" className="thumb-trigger" onClick={onOpen} aria-label={triggerAriaLabel ?? `${t("commentOpenPreview")}: ${alt}`}>
            {image}
          </button>
        ) : image
      ) : null}
    </div>
  );
}
