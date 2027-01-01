import { useCallback, useEffect, useRef, useState } from "react";
import { DICTATION_AUDIO_FORMAT } from "@shared/dto/workspace-controls";
import type { DisplayText } from "@/lib/messages";
import {
  cancelDictationApi,
  cancelDictationKeepalive,
  finishDictationApi,
  sendDictationChunkApi,
  startDictationApi,
} from "./api";
import { AudioCaptureError, createBrowserAudioCapture, type BrowserAudioCapture } from "./audio-capture";
import {
  mapDictationError,
  useTextareaSelection,
  type DictationController,
  type DictationPhase,
  type UseComposerDictationOptions,
} from "./selection-tracker";
import { insertDictationText } from "./text-insert";

export type { DictationController, DictationPhase, UseComposerDictationOptions } from "./selection-tracker";

const DEFAULT_MAX_DURATION_SEC = 180;
const NEAR_LIMIT_LEAD_SEC = 15;

export function useComposerDictation({
  enabled,
  connectionId,
  dictationSupported,
  scopeKey,
  textareaRef,
  value,
  mentions = [],
  onApplyText,
  captureFactory = createBrowserAudioCapture,
  isSecureContextOverride,
}: UseComposerDictationOptions): DictationController {
  const isSecure = isSecureContextOverride ?? (typeof window !== "undefined" ? window.isSecureContext : true);
  const visible = Boolean(enabled && connectionId && dictationSupported);

  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [insecureNoticeOpen, setInsecureNoticeOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [maxDurationSec, setMaxDurationSec] = useState(DEFAULT_MAX_DURATION_SEC);
  const [volume, setVolume] = useState(0);
  const [errorMessage, setErrorMessage] = useState<DisplayText | null>(null);

  const runTokenRef = useRef(0);
  const phaseRef = useRef<DictationPhase>("idle");
  const valueRef = useRef(value);
  const mentionsRef = useRef(mentions);
  const onApplyTextRef = useRef(onApplyText);
  const connectionIdRef = useRef(connectionId);
  const { selectionRef, snapshotFocusedSelection, onMicMouseDown } = useTextareaSelection(textareaRef, enabled);

  const captureRef = useRef<BrowserAudioCapture | null>(null);
  const dictationIdRef = useRef<string | null>(null);
  const startPromiseRef = useRef<Promise<string | null> | null>(null);
  const pendingChunksRef = useRef<string[]>([]);
  const nextSeqRef = useRef(0);
  const pumpPromiseRef = useRef<Promise<void> | null>(null);
  const streamErrorRef = useRef<unknown>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxDurationSecRef = useRef(DEFAULT_MAX_DURATION_SEC);
  const confirmRef = useRef<() => Promise<void>>(async () => {});

  const updatePhase = useCallback((next: DictationPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  useEffect(() => {
    valueRef.current = value;
    mentionsRef.current = mentions;
    onApplyTextRef.current = onApplyText;
    connectionIdRef.current = connectionId;
  }, [value, mentions, onApplyText, connectionId]);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const failRun = useCallback((token: number, err: unknown) => {
    if (runTokenRef.current !== token) return;
    stopTimer();
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) void capture.stop({ flush: false }).catch(() => undefined);
    const activeId = dictationIdRef.current;
    const cid = connectionIdRef.current;
    dictationIdRef.current = null;
    if (activeId && cid) void cancelDictationApi(cid, activeId).catch(() => undefined);
    setVolume(0);
    setErrorMessage(mapDictationError(err));
    updatePhase("error");
  }, [stopTimer, updatePhase]);

  const pumpQueue = useCallback((token: number): Promise<void> => {
    if (pumpPromiseRef.current) return pumpPromiseRef.current;
    const run = (async () => {
      while (runTokenRef.current === token && !streamErrorRef.current) {
        const dictationId = dictationIdRef.current;
        const cid = connectionIdRef.current;
        if (!dictationId || !cid) break;
        const nextAudio = pendingChunksRef.current.shift();
        if (nextAudio === undefined) break;
        const seq = nextSeqRef.current;
        try {
          await sendDictationChunkApi(cid, dictationId, {
            seq,
            audio: nextAudio,
            format: DICTATION_AUDIO_FORMAT,
          });
          if (runTokenRef.current !== token) return;
          nextSeqRef.current = seq + 1;
        } catch (err) {
          streamErrorRef.current = err;
          failRun(token, err);
          return;
        }
      }
    })().finally(() => {
      if (pumpPromiseRef.current === run) pumpPromiseRef.current = null;
    });
    pumpPromiseRef.current = run;
    return run;
  }, [failRun]);

  const cancelInternal = useCallback((useKeepalive: boolean) => {
    runTokenRef.current += 1;
    stopTimer();
    pendingChunksRef.current = [];
    streamErrorRef.current = null;
    startPromiseRef.current = null;
    pumpPromiseRef.current = null;
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) void capture.stop({ flush: false }).catch(() => undefined);
    const activeId = dictationIdRef.current;
    const cid = connectionIdRef.current;
    dictationIdRef.current = null;
    if (activeId && cid) {
      if (useKeepalive) cancelDictationKeepalive(cid, activeId);
      else void cancelDictationApi(cid, activeId).catch(() => undefined);
    }
    updatePhase("idle");
    setErrorMessage(null);
    setElapsedSec(0);
    setVolume(0);
    setInsecureNoticeOpen(false);
  }, [stopTimer, updatePhase]);

  const cancel = useCallback(() => {
    cancelInternal(false);
  }, [cancelInternal]);

  const confirm = useCallback(async () => {
    const currentPhase = phaseRef.current;
    if (currentPhase !== "recording" && currentPhase !== "near_limit") return;
    const token = runTokenRef.current;
    const cid = connectionIdRef.current;
    if (!cid) {
      cancelInternal(false);
      return;
    }
    stopTimer();
    updatePhase("transcribing");
    setVolume(0);

    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) {
      try {
        await capture.stop({ flush: true });
      } catch (err) {
        failRun(token, err);
        return;
      }
    }
    if (runTokenRef.current !== token) return;

    if (startPromiseRef.current) {
      try {
        await startPromiseRef.current;
      } catch {
        return;
      }
    }
    if (runTokenRef.current !== token || streamErrorRef.current) return;

    await pumpQueue(token);
    if (runTokenRef.current !== token || streamErrorRef.current) return;

    const dictationId = dictationIdRef.current;
    if (!dictationId) {
      failRun(token, new Error("missing_dictation_id"));
      return;
    }

    // INV-2: Never send finalSeq = -1 when zero audio segments were captured.
    if (nextSeqRef.current === 0) {
      dictationIdRef.current = null;
      void cancelDictationApi(cid, dictationId).catch(() => undefined);
      updatePhase("empty");
      return;
    }

    try {
      const result = await finishDictationApi(cid, dictationId, nextSeqRef.current - 1);
      if (runTokenRef.current !== token) return;
      dictationIdRef.current = null;
      const transcript = result.text.trim();
      if (!transcript) {
        updatePhase("empty");
        return;
      }
      const inserted = insertDictationText(valueRef.current, selectionRef.current, transcript, mentionsRef.current);
      selectionRef.current = { start: inserted.caret, end: inserted.caret };
      onApplyTextRef.current(inserted.text, inserted.caret, inserted.mentions);
      updatePhase("idle");
      setElapsedSec(0);
      setErrorMessage(null);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(inserted.caret, inserted.caret);
      });
    } catch (err) {
      failRun(token, err);
    }
  }, [cancelInternal, failRun, pumpQueue, selectionRef, stopTimer, textareaRef, updatePhase]);

  useEffect(() => {
    confirmRef.current = confirm;
  }, [confirm]);

  const start = useCallback(async () => {
    const cid = connectionIdRef.current;
    if (!enabled || !cid || !dictationSupported) return;
    if (!isSecure) {
      setInsecureNoticeOpen(true);
      return;
    }
    snapshotFocusedSelection();

    cancelInternal(false);
    const token = ++runTokenRef.current;
    nextSeqRef.current = 0;
    pendingChunksRef.current = [];
    streamErrorRef.current = null;
    maxDurationSecRef.current = DEFAULT_MAX_DURATION_SEC;
    setMaxDurationSec(DEFAULT_MAX_DURATION_SEC);
    setElapsedSec(0);
    setErrorMessage(null);
    setInsecureNoticeOpen(false);
    updatePhase("requesting_mic");

    const capture = captureFactory({
      onPcmSegment: (base64Pcm) => {
        if (runTokenRef.current !== token) return;
        pendingChunksRef.current.push(base64Pcm);
        if (dictationIdRef.current) void pumpQueue(token);
      },
      onVolume: (level) => {
        if (runTokenRef.current !== token) return;
        setVolume(level);
      },
      onError: (err) => {
        streamErrorRef.current = err;
        failRun(token, err);
      },
    });
    captureRef.current = capture;

    // INV-6: Initialize mic capture before calling /start so permission prompt time never trips 15s idle TTL.
    try {
      await capture.start(() => runTokenRef.current !== token);
    } catch (err) {
      if (runTokenRef.current !== token) return;
      captureRef.current = null;
      if (err instanceof AudioCaptureError && err.code === "insecure_context") {
        updatePhase("idle");
        setInsecureNoticeOpen(true);
        return;
      }
      failRun(token, err);
      return;
    }

    if (runTokenRef.current !== token) {
      void capture.stop({ flush: false }).catch(() => undefined);
      return;
    }

    updatePhase("recording");
    const startedAt = Date.now();
    timerRef.current = setInterval(() => {
      if (runTokenRef.current !== token) {
        stopTimer();
        return;
      }
      const nextElapsed = Math.floor((Date.now() - startedAt) / 1000);
      const limit = maxDurationSecRef.current;
      setElapsedSec(Math.min(nextElapsed, limit));
      if (nextElapsed >= limit) {
        stopTimer();
        void confirmRef.current();
      } else if (limit - nextElapsed <= NEAR_LIMIT_LEAD_SEC) {
        if (phaseRef.current === "recording") updatePhase("near_limit");
      }
    }, 500);

    const startPromise = startDictationApi(cid, DICTATION_AUDIO_FORMAT)
      .then((res) => {
        if (runTokenRef.current !== token) {
          cancelDictationKeepalive(cid, res.dictationId);
          return null;
        }
        dictationIdRef.current = res.dictationId;
        const limitSec = Math.max(10, Math.round(res.maxDurationMs / 1000));
        maxDurationSecRef.current = limitSec;
        setMaxDurationSec(limitSec);
        if (pendingChunksRef.current.length > 0) void pumpQueue(token);
        return res.dictationId;
      })
      .catch((err) => {
        streamErrorRef.current = err;
        failRun(token, err);
        throw err;
      });
    startPromiseRef.current = startPromise;
    void startPromise.catch(() => undefined);
  }, [cancelInternal, captureFactory, dictationSupported, enabled, failRun, isSecure, pumpQueue, snapshotFocusedSelection, stopTimer, updatePhase]);

  // Cancel & release resources when scope changes, composer becomes disabled, or page hides/unmounts.
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      selectionRef.current = null;
      cancelInternal(false);
    }
  }, [scopeKey, cancelInternal, selectionRef]);

  useEffect(() => {
    if (!enabled || !dictationSupported) cancelInternal(false);
  }, [enabled, dictationSupported, cancelInternal]);

  useEffect(() => {
    const onPageHide = () => {
      if (dictationIdRef.current || captureRef.current) cancelInternal(true);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      cancelInternal(true);
    };
  }, [cancelInternal]);

  const dismissInsecureNotice = useCallback(() => {
    setInsecureNoticeOpen(false);
  }, []);

  return {
    visible,
    isSecureContext: isSecure,
    phase,
    isOverlayOpen: phase !== "idle" || insecureNoticeOpen,
    insecureNoticeOpen,
    elapsedSec,
    maxDurationSec,
    volume,
    errorMessage,
    onMicMouseDown,
    start,
    confirm,
    cancel,
    dismissInsecureNotice,
  };
}
