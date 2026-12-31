import { X } from "lucide-react";
import { taskStatusLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import type { ResolvedWatchPin } from "./watch-pins-store";

function pinTone(pin: ResolvedWatchPin): "primary" | "warning" | "danger" | "neutral" {
  if (
    pin.inboxReason === "permission"
    || pin.inboxReason === "workflow_failed"
    || pin.inboxReason === "execution_error"
    || pin.inboxReason === "runtime_interrupted"
    || pin.inboxReason === "paseo_unreachable"
    || pin.inboxReason === "blocked"
    || pin.status === "blocked"
  ) {
    return "danger";
  }
  if (pin.status === "awaiting_review" || pin.inboxReason === "awaiting_review" || pin.inboxReason === "awaiting_delivery" || pin.inboxReason === "stage_timeout") {
    return "warning";
  }
  if (pin.status === "in_progress") return "primary";
  return "neutral";
}

/**
 * D2 (o2_header_sticky_strip): Single-row sticky capsule strip rendered inside Layer 2 paper header
 * directly below the stage strip / workspace header. Desktop >=1024px only; returns null (0px) when empty.
 */
export function WatchPinsStrip({
  pins,
  onOpenTask,
  onUnpin,
}: {
  pins: readonly ResolvedWatchPin[];
  onOpenTask: (taskId: string) => void;
  onUnpin: (taskId: string) => void;
}) {
  const isDesktop = useMinWidth(1024);
  const language = useLanguage();
  const t = useTranslator();

  if (!isDesktop || pins.length === 0) return null;

  return (
    <div className="wp-strip" role="region" aria-label={t("watchPinStripLabel")} data-watch-pins-strip>
      {pins.map((pin) => {
        const tone = pinTone(pin);
        const statusText = pin.stageName?.trim() || taskStatusLabel(pin.status, language);
        return (
          <div key={pin.taskId} className="wp-pill" data-tone={tone} data-watch-pin-id={pin.taskId}>
            <button
              type="button"
              className="wp-pill-main"
              onClick={() => onOpenTask(pin.taskId)}
              aria-label={t("watchPinOpenAria", pin.title)}
              title={`${pin.title} · ${statusText}`}
            >
              <i className={`dot ${tone}`} aria-hidden="true" />
              <span className="wp-pill-title">{pin.title}</span>
              <span className="wp-pill-status">{statusText}</span>
            </button>
            <button
              type="button"
              className="wp-pill-remove"
              onClick={() => onUnpin(pin.taskId)}
              aria-label={t("watchPinRemoveAria", pin.title)}
              title={t("watchPinRemoveAria", pin.title)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
