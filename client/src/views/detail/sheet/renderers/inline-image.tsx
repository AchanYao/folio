import { useEffect, useState } from "react";
import { ImageOff } from "lucide-react";
import { useTranslator } from "@/lib/language";
import { useAuthenticatedImageSrc } from "../../attachment-media";

const SAFE_RASTER_DATA_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const TASK_ATTACHMENT_PATH_RE = /^\/api\/tasks\/([^/?#]+)\/attachments\/([^/?#]+)(?:[?#].*)?$/;

export type InlineImageOpenTarget = {
  src: string;
  alt: string;
  attachmentId?: string;
};

export type ValidatedImageSource =
  | { kind: "attachment"; src: string; taskId: string; attachmentId: string }
  | { kind: "external"; src: string }
  | { kind: "data"; src: string };

function isSafePathSegment(segment: string): boolean {
  const decoded = decodeSafe(segment);
  if (!decoded || decoded === "." || decoded === "..") return false;
  if (decoded.includes("/") || decoded.includes("\\")) return false;
  return true;
}

export function validateInlineImageSrc(raw: string | undefined): ValidatedImageSource | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject any control chars used for scheme obfuscation.
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }

  // Explicitly allow only restricted raster base64 data URIs (never svg+xml).
  if (/^data:/i.test(trimmed)) {
    if (SAFE_RASTER_DATA_RE.test(trimmed)) {
      return { kind: "data", src: trimmed };
    }
    return null;
  }

  // Same-origin task attachment route: /api/tasks/:taskId/attachments/:attachmentId
  const attachmentMatch = TASK_ATTACHMENT_PATH_RE.exec(trimmed);
  if (attachmentMatch) {
    const rawTaskId = attachmentMatch[1]!;
    const rawAttachmentId = attachmentMatch[2]!;
    if (!isSafePathSegment(rawTaskId) || !isSafePathSegment(rawAttachmentId)) return null;
    return {
      kind: "attachment",
      src: trimmed,
      taskId: decodeSafe(rawTaskId),
      attachmentId: decodeSafe(rawAttachmentId),
    };
  }

  // Allow only explicit http:// or https:// absolute URLs.
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return { kind: "external", src: trimmed };
  } catch {
    return null;
  }
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function AttachmentInlineImage({
  validated,
  alt,
  onOpen,
}: {
  validated: Extract<ValidatedImageSource, { kind: "attachment" }>;
  alt: string;
  onOpen?: (target: InlineImageOpenTarget) => void;
}) {
  const t = useTranslator();
  const [broken, setBroken] = useState(false);
  const { src, loading, failure } = useAuthenticatedImageSrc(validated.src, true, 0);

  useEffect(() => {
    setBroken(false);
  }, [validated.src]);

  if (loading) {
    return <span className="sheet-inline-image-fallback">{alt || t("sheetImageLoading")}</span>;
  }
  if (failure || broken || !src) {
    return (
      <span className="sheet-inline-image-fallback" data-image-error="true">
        <ImageOff size={13} aria-hidden="true" />
        <span>{alt || t("sheetImageFailed")}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="sheet-inline-image-btn"
      onClick={() => onOpen?.({ src, alt, attachmentId: validated.attachmentId })}
      aria-label={alt ? t("sheetImageOpenLabel", alt) : t("sheetImageOpen")}
    >
      <img
        className="sheet-inline-image"
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setBroken(true)}
      />
    </button>
  );
}

export function InlineImage({
  src,
  alt = "",
  onOpen,
}: {
  src?: string;
  alt?: string;
  onOpen?: (target: InlineImageOpenTarget) => void;
}) {
  const t = useTranslator();
  const [broken, setBroken] = useState(false);
  const validated = validateInlineImageSrc(src);

  useEffect(() => {
    setBroken(false);
  }, [src]);

  if (!validated) {
    return (
      <span className="sheet-inline-image-blocked" data-image-blocked="true">
        {alt || t("sheetImageBlocked")}
      </span>
    );
  }

  if (validated.kind === "attachment") {
    return <AttachmentInlineImage validated={validated} alt={alt} onOpen={onOpen} />;
  }

  if (broken) {
    return (
      <span className="sheet-inline-image-fallback" data-image-error="true">
        <ImageOff size={13} aria-hidden="true" />
        <span>{alt || t("sheetImageFailed")}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="sheet-inline-image-btn"
      onClick={() => onOpen?.({ src: validated.src, alt })}
      aria-label={alt ? t("sheetImageOpenLabel", alt) : t("sheetImageOpen")}
    >
      <img
        className="sheet-inline-image"
        src={validated.src}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    </button>
  );
}
