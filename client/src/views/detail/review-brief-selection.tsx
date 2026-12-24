import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Quote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { hasModalDialog, isComposingEvent } from "@/lib/shortcuts";

const MAX_EXCERPT_CHARS = 600;
const BAR_GAP = 8;
const VIEWPORT_MARGIN = 12;

type SelectionTarget = {
  sectionId: string;
  sectionHeading: string;
  quote: string;
  fingerprint: string;
  rect: DOMRect;
};

type Props = {
  containerRef: React.RefObject<HTMLElement | null>;
  disabled: boolean;
  onAnnotateExcerpt: (sectionId: string, sectionHeading: string, quote: string) => void;
};

function normalizeQuote(raw: string): string {
  const collapsed = raw.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!collapsed) return "";
  return collapsed.length > MAX_EXCERPT_CHARS ? `${collapsed.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…` : collapsed;
}

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function findSelectionTarget(root: HTMLElement | null): SelectionTarget | null {
  if (!root || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  if (!startEl || !endEl) return null;
  if (!root.contains(startEl) || !root.contains(endEl)) return null;
  const startSection = startEl.closest<HTMLElement>("[data-brief-section-id]");
  const endSection = endEl.closest<HTMLElement>("[data-brief-section-id]");
  if (!startSection || startSection !== endSection) return null;
  const startMd = startEl.closest(".activity-markdown");
  const endMd = endEl.closest(".activity-markdown");
  if (!startMd || startMd !== endMd) return null;
  const quote = normalizeQuote(sel.toString());
  if (!quote) return null;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const sectionId = startSection.dataset.briefSectionId ?? "";
  const sectionHeading = startSection.dataset.briefSectionHeading ?? "";
  if (!sectionId) return null;
  return {
    sectionId,
    sectionHeading,
    quote,
    fingerprint: `${sectionId}:${quote}`,
    rect,
  };
}

export function ReviewBriefSelectionBar({ containerRef, disabled, onAnnotateExcerpt }: Props) {
  const t = useTranslator();
  const [target, setTarget] = useState<SelectionTarget | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<SelectionTarget | null>(null);
  const dismissedRef = useRef<string | null>(null);
  targetRef.current = target;

  const sync = useCallback(() => {
    if (disabled || hasModalDialog()) {
      setTarget(null);
      return;
    }
    const next = findSelectionTarget(containerRef.current);
    if (!next) {
      dismissedRef.current = null;
      setTarget(null);
      return;
    }
    if (dismissedRef.current === next.fingerprint) {
      setTarget(null);
      return;
    }
    setTarget(next);
  }, [containerRef, disabled]);

  useEffect(() => {
    if (disabled) {
      setTarget(null);
      return;
    }
    const onSelectionChange = () => sync();
    const onScroll = () => setTarget(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposingEvent(event) || hasModalDialog()) return;
      if (targetRef.current) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        dismissedRef.current = targetRef.current.fingerprint;
        setTarget(null);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (barRef.current?.contains(node)) return;
      setTarget(null);
    };
    const onFocusIn = (event: FocusEvent) => {
      const node = event.target as Element | null;
      if (hasModalDialog() || node?.closest?.('[role="dialog"], [aria-modal="true"]')) {
        setTarget(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [disabled, sync]);

  useLayoutEffect(() => {
    if (!target || !barRef.current) {
      setCoords(null);
      return;
    }
    const barRect = barRef.current.getBoundingClientRect();
    const coarse = typeof window.matchMedia === "function" && window.matchMedia("(any-pointer: coarse)").matches;
    const centerLeft = target.rect.left + target.rect.width / 2 - barRect.width / 2;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(centerLeft, window.innerWidth - barRect.width - VIEWPORT_MARGIN));
    const above = target.rect.top - barRect.height - BAR_GAP;
    const below = target.rect.bottom + BAR_GAP;
    const top = coarse
      ? (below + barRect.height <= window.innerHeight - VIEWPORT_MARGIN ? below : Math.max(VIEWPORT_MARGIN, above))
      : (above >= VIEWPORT_MARGIN ? above : Math.min(below, window.innerHeight - barRect.height - VIEWPORT_MARGIN));
    setCoords({ left, top });
  }, [target]);

  if (!target || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={barRef}
      className="rb-selection-bar"
      role="toolbar"
      aria-label={t("rbAnnotateExcerptButton")}
      style={{
        left: `${coords?.left ?? 0}px`,
        top: `${coords?.top ?? 0}px`,
        visibility: coords ? "visible" : "hidden",
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          dismissedRef.current = target.fingerprint;
          onAnnotateExcerpt(target.sectionId, target.sectionHeading, target.quote);
          window.getSelection()?.removeAllRanges();
          setTarget(null);
        }}
      >
        <Quote size={13} aria-hidden="true" />
        {t("rbAnnotateExcerptButton")}
      </Button>
    </div>,
    document.body,
  );
}
