import { useEffect, useId, useRef, useState } from "react";
import type { AgentUsageDto } from "@shared/dto/connection";
import { useTranslator } from "@/lib/language";

export function computeContextPercent(usage: AgentUsageDto | null | undefined): number | null {
  const max = usage?.contextWindowMaxTokens;
  const used = usage?.contextWindowUsedTokens;
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) return null;
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0) return null;
  return Math.min(100, Math.round((used / max) * 100));
}

export function contextPercentTone(percent: number | null): "neutral" | "warning" | "danger" {
  if (percent === null || percent < 70) return "neutral";
  if (percent < 90) return "warning";
  return "danger";
}

function formatNumber(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toLocaleString();
}

export function computeCacheHitRate(usage: AgentUsageDto | null | undefined): string | null {
  const input = usage?.inputTokens;
  const cached = usage?.cachedInputTokens;
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) return null;
  if (typeof cached !== "number" || !Number.isFinite(cached) || cached < 0) return null;
  const pct = Math.min(100, (cached / input) * 100);
  return `${pct.toFixed(1)}%`;
}

export function CtxIndicator({ usage }: { usage: AgentUsageDto | null | undefined }) {
  const t = useTranslator();
  const [open, setOpen] = useState(false);
  const popId = useId();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const percent = computeContextPercent(usage);
  const tone = contextPercentTone(percent);
  const cacheHit = computeCacheHitRate(usage);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = percent === null ? `CTX ${t("ctrlCtxMissing")}` : `CTX ${percent}%`;
  const compactLabel = percent === null ? t("ctrlCtxMissing") : `${percent}%`;

  return (
    <div className="ws-ctrl-anchor">
      <button
        ref={btnRef}
        type="button"
        className="ws-ctx-pill"
        data-tone={tone}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popId}
        title={t("ctrlCtxTitle")}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="ws-ctx-full">{label}</span>
        <span className="ws-ctx-short" aria-hidden="true">{compactLabel}</span>
      </button>
      {open ? (
        <div id={popId} ref={popRef} className="ws-ctrl-popover ws-ctx-popover" role="dialog" aria-label={t("ctrlCtxTitle")}>
          <div className="ws-pop-head">
            <strong>{t("ctrlCtxTitle")}</strong>
            <span className="ws-ctx-pct-val" data-tone={tone}>{percent === null ? t("ctrlCtxMissing") : `${percent}%`}</span>
          </div>
          <div className="ws-ctx-bar" aria-hidden="true">
            <div className="ws-ctx-bar-fill" data-tone={tone} style={{ width: `${percent ?? 0}%` }} />
          </div>
          <dl className="ws-ctx-grid">
            <dt>{t("ctrlCtxUsedMax")}</dt>
            <dd className="tabular-nums">
              {usage?.contextWindowMaxTokens && usage.contextWindowMaxTokens > 0
                ? `${formatNumber(usage.contextWindowUsedTokens)} / ${formatNumber(usage.contextWindowMaxTokens)}`
                : t("ctrlCtxMissing")}
            </dd>
            <dt>{t("ctrlCtxCacheHit")}</dt>
            <dd className="tabular-nums">{cacheHit ?? t("ctrlCtxMissing")}</dd>
            <dt>{t("ctrlCtxOutput")}</dt>
            <dd className="tabular-nums">{usage?.outputTokens != null ? t("ctrlCtxOutputTokens", formatNumber(usage.outputTokens)) : t("ctrlCtxMissing")}</dd>
          </dl>
        </div>
      ) : null}
    </div>
  );
}
