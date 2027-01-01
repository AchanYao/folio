import { useCallback, useEffect, useRef, type MouseEvent, type RefObject } from "react";
import type { CommentMention } from "@shared/dto/collaboration";
import { ApiError } from "@/lib/api";
import { message, type DisplayText } from "@/lib/messages";
import { AudioCaptureError, type createBrowserAudioCapture } from "./audio-capture";
import type { TextSelectionRange } from "./text-insert";

export type DictationPhase =
  | "idle"
  | "requesting_mic"
  | "recording"
  | "near_limit"
  | "transcribing"
  | "empty"
  | "error";

export type DictationController = {
  visible: boolean;
  isSecureContext: boolean;
  phase: DictationPhase;
  isOverlayOpen: boolean;
  insecureNoticeOpen: boolean;
  elapsedSec: number;
  maxDurationSec: number;
  volume: number;
  errorMessage: DisplayText | null;
  onMicMouseDown: (event: MouseEvent<HTMLButtonElement>) => void;
  start: () => Promise<void>;
  confirm: () => Promise<void>;
  cancel: () => void;
  dismissInsecureNotice: () => void;
};

export type UseComposerDictationOptions = {
  enabled: boolean;
  connectionId: string | null;
  dictationSupported: boolean;
  scopeKey: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  mentions?: readonly CommentMention[];
  onApplyText: (nextText: string, nextCaret: number, nextMentions: CommentMention[]) => void;
  captureFactory?: typeof createBrowserAudioCapture;
  isSecureContextOverride?: boolean;
};

export function mapDictationError(error: unknown): DisplayText {
  if (error instanceof AudioCaptureError) {
    if (error.code === "permission_denied") return message("voiceDictateErrPermission");
    if (error.code === "no_microphone") return message("voiceDictateErrNoDevice");
    if (error.code === "unsupported") return message("voiceDictateErrUnsupported");
    return message("voiceDictateErrFailed");
  }
  if (error instanceof ApiError) {
    if (error.code === "dictation_host_disconnected" || error.code === "not_live") {
      return message("voiceDictateErrDisconnected");
    }
    if (error.code === "dictation_busy") return message("voiceDictateErrBusy");
    if (error.code === "dictation_timeout") return message("voiceDictateErrTimeout");
    return error.displayText;
  }
  return message("voiceDictateErrFailed");
}

/** Tracks caret/selection and Chinese IME composition state on a textarea without disturbing IME input. */
export function useTextareaSelection(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  enabled: boolean,
) {
  const selectionRef = useRef<TextSelectionRange | null>(null);
  const composingRef = useRef(false);
  const boundElRef = useRef<HTMLTextAreaElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  // Sync listeners whenever enabled or the mounted textarea instance changes (including Portal delayed mounts).
  useEffect(() => {
    const nextEl = enabled ? textareaRef.current : null;
    if (boundElRef.current === nextEl) return;
    cleanupRef.current?.();
    cleanupRef.current = null;
    boundElRef.current = nextEl;
    composingRef.current = false;
    if (!nextEl) return;

    const captureSelection = () => {
      if (composingRef.current) return;
      selectionRef.current = {
        start: nextEl.selectionStart ?? nextEl.value.length,
        end: nextEl.selectionEnd ?? nextEl.value.length,
      };
    };
    const onCompositionStart = () => {
      composingRef.current = true;
    };
    const onCompositionEnd = () => {
      composingRef.current = false;
      captureSelection();
    };
    nextEl.addEventListener("select", captureSelection);
    nextEl.addEventListener("keyup", captureSelection);
    nextEl.addEventListener("mouseup", captureSelection);
    nextEl.addEventListener("input", captureSelection);
    nextEl.addEventListener("blur", captureSelection);
    nextEl.addEventListener("compositionstart", onCompositionStart);
    nextEl.addEventListener("compositionend", onCompositionEnd);
    cleanupRef.current = () => {
      nextEl.removeEventListener("select", captureSelection);
      nextEl.removeEventListener("keyup", captureSelection);
      nextEl.removeEventListener("mouseup", captureSelection);
      nextEl.removeEventListener("input", captureSelection);
      nextEl.removeEventListener("blur", captureSelection);
      nextEl.removeEventListener("compositionstart", onCompositionStart);
      nextEl.removeEventListener("compositionend", onCompositionEnd);
    };
  });

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    boundElRef.current = null;
    composingRef.current = false;
  }, []);

  const snapshotFocusedSelection = useCallback(() => {
    const el = textareaRef.current;
    if (el && document.activeElement === el && !composingRef.current) {
      selectionRef.current = {
        start: el.selectionStart ?? el.value.length,
        end: el.selectionEnd ?? el.value.length,
      };
    }
  }, [textareaRef]);

  const onMicMouseDown = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (!composingRef.current) event.preventDefault();
  }, []);

  return { selectionRef, snapshotFocusedSelection, onMicMouseDown };
}
