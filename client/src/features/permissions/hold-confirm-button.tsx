import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";
import { useTranslator } from "@/lib/language";

export function HoldConfirmButton({
  holdMs = 500,
  disabled = false,
  busy = false,
  onConfirm,
}: {
  holdMs?: number;
  disabled?: boolean;
  busy?: boolean;
  onConfirm: () => void;
}) {
  const t = useTranslator();
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [remainingSec, setRemainingSec] = useState(() => (holdMs / 1000).toFixed(1));
  const [announcement, setAnnouncement] = useState("");
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number | null>(null);
  const activeModeRef = useRef<"pointer" | "keyboard" | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const stopHold = useCallback((announceCancel: boolean) => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const wasHolding = activeModeRef.current !== null;
    startRef.current = null;
    activeModeRef.current = null;
    activePointerIdRef.current = null;
    setHolding(false);
    setProgress(0);
    setRemainingSec((holdMs / 1000).toFixed(1));
    if (announceCancel && wasHolding) {
      setAnnouncement(t("permHoldCancelledSr"));
    }
  }, [holdMs, t]);

  useEffect(() => () => {
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
  }, []);

  useEffect(() => {
    if (disabled || busy) stopHold(false);
  }, [disabled, busy, stopHold]);

  const beginHold = useCallback((mode: "pointer" | "keyboard") => {
    if (disabled || busy || activeModeRef.current !== null) return;
    activeModeRef.current = mode;
    startRef.current = performance.now();
    setHolding(true);
    setProgress(0);
    setRemainingSec((holdMs / 1000).toFixed(1));
    setAnnouncement("");

    const tick = (now: number) => {
      if (startRef.current === null || activeModeRef.current === null) return;
      const elapsed = now - startRef.current;
      const ratio = Math.min(1, Math.max(0, elapsed / holdMs));
      setProgress(ratio);
      const left = Math.max(0, (holdMs - elapsed) / 1000);
      setRemainingSec(left.toFixed(1));
      if (ratio >= 1) {
        rafRef.current = null;
        startRef.current = null;
        activeModeRef.current = null;
        activePointerIdRef.current = null;
        setHolding(false);
        setProgress(0);
        setRemainingSec((holdMs / 1000).toFixed(1));
        setAnnouncement(t("permHoldConfirmedSr"));
        onConfirmRef.current();
        return;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, [busy, disabled, holdMs, t]);

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || disabled || busy) return;
    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    beginHold("pointer");
  }

  function handlePointerEnd(event: PointerEvent<HTMLButtonElement>) {
    if (activeModeRef.current !== "pointer") return;
    if (activePointerIdRef.current !== null && event.pointerId !== activePointerIdRef.current) return;
    stopHold(true);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (event.repeat) return;
    beginHold("keyboard");
  }

  function handleKeyUp(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (activeModeRef.current === "keyboard") stopHold(true);
  }

  const label = busy
    ? t("permSending")
    : holding
      ? t("permHoldAllowActive", remainingSec)
      : t("permHoldAllowIdle");

  const style = { "--hold-progress": String(progress) } as CSSProperties;

  return (
    <>
      <button
        type="button"
        className="ui-button perm-hold-btn"
        data-holding={holding ? "true" : undefined}
        data-busy={busy ? "true" : undefined}
        style={style}
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        aria-label={label}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onPointerLeave={(event) => {
          if (activeModeRef.current === "pointer" && !event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            stopHold(true);
          }
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={() => stopHold(false)}
        onClick={(event) => {
          // Short taps/clicks must never trigger high-risk allow.
          event.preventDefault();
        }}
      >
        <span className="perm-hold-fill" aria-hidden="true" />
        <span className="perm-hold-label tabular-nums">{label}</span>
        <span className="perm-hold-label perm-hold-label-invert tabular-nums" aria-hidden="true">{label}</span>
      </button>
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </>
  );
}
