import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Layers } from "lucide-react";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import { SHEET_LENS_OPTIONS, useSheetLens, type SheetLens } from "@/lib/sheet-lens";

const LENS_LABEL_KEY: Record<SheetLens, MessageKey> = {
  chat: "sheetLensChat",
  hybrid: "sheetLensHybrid",
  workflow: "sheetLensWorkflow",
};

const LENS_DESC_KEY: Record<SheetLens, MessageKey> = {
  chat: "sheetLensChatDesc",
  hybrid: "sheetLensHybridDesc",
  workflow: "sheetLensWorkflowDesc",
};

export function sheetLensLabelKey(lens: SheetLens): MessageKey {
  return LENS_LABEL_KEY[lens];
}

export function SheetLensSegmented({
  className = "",
  source = "horizon",
}: {
  className?: string;
  source?: "horizon" | "header";
}) {
  const t = useTranslator();
  const { lens, setLens } = useSheetLens();

  return (
    <div
      className={className ? `lens-seg ${className}` : "lens-seg"}
      role="group"
      aria-label={t("sheetLensLabel")}
      data-lens-group={source}
    >
      {SHEET_LENS_OPTIONS.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={lens === option}
          data-sheet-lens={option}
          onClick={() => setLens(option)}
        >
          {t(LENS_LABEL_KEY[option])}
        </button>
      ))}
    </div>
  );
}

export function SheetLensPopoverMenu({
  onSelect,
}: {
  onSelect?: () => void;
}) {
  const t = useTranslator();
  const { lens, setLens } = useSheetLens();

  return (
    <div className="lens-pop-list" role="radiogroup" aria-label={t("sheetLensLabel")}>
      <div className="pop-section-label">{t("sheetLensLabel")}</div>
      {SHEET_LENS_OPTIONS.map((option) => {
        const active = lens === option;
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={active}
            className="lens-pop-opt"
            data-sheet-lens={option}
            onClick={() => {
              setLens(option);
              onSelect?.();
            }}
          >
            <span className="lens-pop-opt-head">
              <span>{t(LENS_LABEL_KEY[option])}</span>
              {active ? <Check size={14} aria-hidden="true" /> : null}
            </span>
            <span className="lens-pop-opt-desc">{t(LENS_DESC_KEY[option])}</span>
          </button>
        );
      })}
    </div>
  );
}

export function HeaderLensControl({
  compact = false,
}: {
  compact?: boolean;
}) {
  const t = useTranslator();
  const { lens } = useSheetLens();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuId = useId();
  const currentLabel = t(LENS_LABEL_KEY[lens]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && anchorRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={anchorRef} className="header-lens-anchor" data-lens-group="header">
      <button
        ref={triggerRef}
        type="button"
        className={compact ? "sheet-mobile-pill-btn header-lens-pill" : "header-lens-trigger"}
        aria-label={t("sheetLensTrigger", currentLabel)}
        title={t("sheetLensTrigger", currentLabel)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={menuId}
        data-sheet-lens-trigger="header"
        data-sheet-lens-active={lens}
        onClick={() => setOpen((current) => !current)}
      >
        {compact ? (
          <span className="sheet-mobile-pill-inner">
            <Layers size={12} aria-hidden="true" />
            <span>{currentLabel}</span>
            <ChevronDown size={12} className="sheet-mobile-pill-chev" aria-hidden="true" />
          </span>
        ) : (
          <>
            <Layers size={13} aria-hidden="true" />
            <span>{currentLabel}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </>
        )}
      </button>
      {open ? (
        <div
          id={menuId}
          className="header-lens-popover"
          role="dialog"
          aria-label={t("sheetLensLabel")}
        >
          <SheetLensPopoverMenu onSelect={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}
