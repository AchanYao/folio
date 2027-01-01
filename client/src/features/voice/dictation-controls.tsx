import { Check, Mic, MicOff, RotateCcw, X } from "lucide-react";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import type { DictationController } from "./use-voice-dictation";

const METER_WEIGHTS = [0.35, 0.55, 0.78, 0.96, 0.84, 1, 0.92, 0.76, 0.88, 0.68, 0.5, 0.34] as const;

function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function DictationMicButton({
  controller,
  disabled = false,
}: {
  controller: DictationController;
  disabled?: boolean;
}) {
  const t = useTranslator();
  if (!controller.visible) return null;

  if (!controller.isSecureContext) {
    return (
      <button
        type="button"
        className="ws-mic-btn"
        data-state="insecure"
        aria-disabled="true"
        aria-label={t("voiceDictateInsecureTitle")}
        title={t("voiceDictateInsecureTitle")}
        onClick={() => void controller.start()}
      >
        <MicOff size={14} aria-hidden="true" />
      </button>
    );
  }

  return (
    <button
      type="button"
      className="ws-mic-btn"
      data-state="ready"
      disabled={disabled}
      aria-label={t("voiceDictateStart")}
      title={t("voiceDictateStart")}
      onMouseDown={controller.onMicMouseDown}
      onClick={() => void controller.start()}
    >
      <Mic size={14} aria-hidden="true" />
    </button>
  );
}

export function DictationOverlayBar({ controller }: { controller: DictationController }) {
  const t = useTranslator();
  const language = useLanguage();

  if (controller.insecureNoticeOpen && controller.phase === "idle") {
    return (
      <div className="ws-dictation-bar" data-tone="warning" role="status" aria-live="polite">
        <span className="ws-dict-status">{t("voiceDictateInsecureNotice")}</span>
        <button
          type="button"
          className="ws-dict-cancel"
          aria-label={t("voiceDictateDismissAria")}
          title={t("voiceDictateDismissAria")}
          onClick={controller.dismissInsecureNotice}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const { phase, elapsedSec, maxDurationSec, volume, errorMessage } = controller;
  const tone =
    phase === "error"
      ? "danger"
      : phase === "near_limit" || phase === "empty"
        ? "warning"
        : "primary";
  const remainingSec = Math.max(0, maxDurationSec - elapsedSec);

  return (
    <div className="ws-dictation-bar" data-tone={tone} data-phase={phase} role="status" aria-live="polite">
      <button
        type="button"
        className="ws-dict-cancel"
        aria-label={t("voiceDictateCancelAria")}
        title={t("voiceDictateCancelAria")}
        onClick={controller.cancel}
      >
        <X size={14} aria-hidden="true" />
      </button>

      <div className="ws-dict-center">
        {phase === "requesting_mic" ? (
          <>
            <span className="ws-spinner" aria-hidden="true" />
            <span className="ws-dict-status">{t("voiceDictateRequesting")}</span>
          </>
        ) : phase === "recording" || phase === "near_limit" ? (
          <>
            <span className="ws-dict-pulse" aria-hidden="true" />
            <span className="ws-dict-meter" aria-hidden="true">
              {METER_WEIGHTS.map((weight, index) => {
                const scale = Math.min(1, Math.max(0.22, 0.22 + volume * weight * 0.78));
                return (
                  <i
                    key={index}
                    className={index >= 9 ? "ws-dict-meter-extra" : undefined}
                    style={{ transform: `scaleY(${scale.toFixed(2)})` }}
                  />
                );
              })}
            </span>
            <span className="ws-dict-timer tabular-nums">{formatElapsed(elapsedSec)}</span>
            <span className="ws-dict-hint">
              {phase === "near_limit"
                ? t("voiceDictateNearLimit", remainingSec)
                : t("voiceDictateRecordingHint")}
            </span>
          </>
        ) : phase === "transcribing" ? (
          <>
            <span className="ws-spinner" aria-hidden="true" />
            <span className="ws-dict-status">{t("voiceDictateTranscribing")}</span>
            <span className="ws-dict-timer tabular-nums">{formatElapsed(elapsedSec)}</span>
            <span className="ws-dict-hint">{t("voiceDictateHostTranscribing")}</span>
          </>
        ) : phase === "empty" ? (
          <span className="ws-dict-status">{t("voiceDictateEmpty")}</span>
        ) : (
          <span className="ws-dict-status">
            {errorMessage ? display(errorMessage, language) : t("voiceDictateErrFailed")}
          </span>
        )}
      </div>

      <div className="ws-dict-actions">
        {phase === "recording" || phase === "near_limit" ? (
          <button
            type="button"
            className="ws-dict-confirm"
            aria-label={t("voiceDictateInsertAria")}
            title={t("voiceDictateInsertAria")}
            onClick={() => void controller.confirm()}
          >
            <Check size={14} aria-hidden="true" />
            <span className="ws-dict-btn-label">{t("voiceDictateInsert")}</span>
          </button>
        ) : phase === "empty" || phase === "error" ? (
          <button
            type="button"
            className="ws-dict-retry"
            onClick={() => void controller.start()}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t("voiceDictateRetry")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
