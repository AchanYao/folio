import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { message, type DisplayText } from "@/lib/messages";
import { useAppearance } from "@/lib/theme";
import { attachmentFailure, attachmentUrl } from "./attachment-media";
import {
  MAX_HTML_PREVIEW_BYTES,
  buildSandboxedHtml,
  decodeHtmlBytes,
  readBoundedBytes,
} from "./html-preview-sandbox";

export type HtmlPreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready" }
  | { status: "too_large"; sizeBytes: number }
  | { status: "invalid_text" }
  | { status: "empty" }
  | { status: "storage_switched" }
  | { status: "network_error"; message: DisplayText };

export function useSandboxedHtmlPreview({
  taskId,
  attachment,
  active = true,
  gone = false,
  onStorageSwitched,
}: {
  taskId: string;
  attachment: { id: string; sizeBytes: number } | null;
  active?: boolean;
  gone?: boolean;
  onStorageSwitched?: (attachmentId: string) => void;
}): {
  state: HtmlPreviewState;
  srcDoc: string | null;
  retry: () => void;
  markStorageSwitched: () => void;
} {
  const { theme, style } = useAppearance();
  const [attempt, setAttempt] = useState(0);
  const [rawHtml, setRawHtml] = useState<string | null>(null);
  const [state, setState] = useState<HtmlPreviewState>(() => {
    if (!attachment) return { status: "idle" };
    if (gone) return { status: "storage_switched" };
    if (!active) return { status: "idle" };
    return attachment.sizeBytes > MAX_HTML_PREVIEW_BYTES
      ? { status: "too_large", sizeBytes: attachment.sizeBytes }
      : { status: "loading" };
  });
  const reportSwitched = useRef(onStorageSwitched);
  reportSwitched.current = onStorageSwitched;

  const attachmentId = attachment?.id ?? null;
  const attachmentSize = attachment?.sizeBytes ?? 0;

  useEffect(() => {
    setRawHtml(null);
    if (!attachmentId) {
      setState({ status: "idle" });
      return;
    }
    if (gone) {
      setState({ status: "storage_switched" });
      return;
    }
    if (!active) {
      setState({ status: "idle" });
      return;
    }
    if (attachmentSize > MAX_HTML_PREVIEW_BYTES) {
      setState({ status: "too_large", sizeBytes: attachmentSize });
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setState({ status: "loading" });

    fetch(attachmentUrl(taskId, attachmentId, false), {
      credentials: "same-origin",
      headers: api.headers(),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (cancelled) return;
        const failed = await attachmentFailure(response);
        if (cancelled) return;
        if (failed) {
          if (failed.storage) {
            setState({ status: "storage_switched" });
            reportSwitched.current?.(attachmentId);
          } else {
            setState({ status: "network_error", message: failed.message });
          }
          return;
        }
        const bounded = await readBoundedBytes(response, controller, MAX_HTML_PREVIEW_BYTES);
        if (cancelled) return;
        if (!bounded.ok) {
          setState({ status: "too_large", sizeBytes: bounded.sizeBytes });
          return;
        }
        const decoded = decodeHtmlBytes(bounded.bytes);
        if (cancelled) return;
        if (!decoded.ok) {
          setState({ status: decoded.reason });
          return;
        }
        setRawHtml(decoded.html);
        setState({ status: "ready" });
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setState({ status: "network_error", message: message("theAttachmentRequestDidNot") });
      });

    return () => {
      cancelled = true;
      controller.abort();
      setRawHtml(null);
    };
  }, [taskId, attachmentId, attachmentSize, active, gone, attempt]);

  const srcDoc = useMemo(
    () => (rawHtml === null ? null : buildSandboxedHtml(rawHtml, theme, style)),
    [rawHtml, style, theme],
  );

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);

  const markStorageSwitched = useCallback(() => {
    setRawHtml(null);
    setState({ status: "storage_switched" });
  }, []);

  return { state, srcDoc, retry, markStorageSwitched };
}
