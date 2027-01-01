import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useTranslator } from "@/lib/language";
import {
  detectPlatform,
  hasModalDialog,
  hasUnexpectedAltGraph,
  isComposingEvent,
  type ShortcutPlatform,
} from "@/lib/shortcuts";

const HIGHLIGHT_NAME = "folio-sheet-find";
const HIGHLIGHT_ACTIVE_NAME = "folio-sheet-find-active";

type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
};

type HighlightConstructor = new (...ranges: Range[]) => unknown;

function getCssHighlights(): { registry: HighlightRegistry; HighlightCtor: HighlightConstructor } | null {
  if (typeof globalThis === "undefined") return null;
  const cssObj = (globalThis as unknown as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const HighlightCtor = (globalThis as unknown as { Highlight?: HighlightConstructor }).Highlight;
  if (!cssObj?.highlights || typeof HighlightCtor !== "function") return null;
  return { registry: cssObj.highlights, HighlightCtor };
}

export function isFindModShortcut(event: KeyboardEvent, platform: ShortcutPlatform): boolean {
  if (event.altKey || event.shiftKey || hasUnexpectedAltGraph(event)) return false;
  if (event.key.toLowerCase() !== "f") return false;
  return platform === "apple"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export type SheetFindMatch = {
  range: Range | null;
  entry: HTMLElement | null;
};

const HIT_CONTAINER_SELECTOR = ".sheet-chat-entry, .activity-entry, .stage-fold, .milestone-card";

export function collectFindMatches(root: HTMLElement, query: string): SheetFindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: SheetFindMatch[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".sheet-find-bar, .comment-composer, script, style, noscript, .sheet-html-frame")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.textContent || !node.textContent.toLowerCase().includes(needle)) {
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? "";
    const lower = text.toLowerCase();
    let offset = 0;
    while (offset <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, offset);
      if (idx === -1) break;
      let range: Range | null = null;
      if (typeof document.createRange === "function") {
        try {
          range = document.createRange();
          range.setStart(current, idx);
          range.setEnd(current, idx + needle.length);
        } catch {
          range = null;
        }
      }
      const entry = current.parentElement?.closest<HTMLElement>(HIT_CONTAINER_SELECTOR) ?? null;
      matches.push({ range, entry });
      offset = idx + needle.length;
    }
    current = walker.nextNode();
  }
  return matches;
}

function clearFindHighlights(root: HTMLElement | null) {
  const api = getCssHighlights();
  if (api) {
    try {
      api.registry.delete(HIGHLIGHT_NAME);
      api.registry.delete(HIGHLIGHT_ACTIVE_NAME);
    } catch {
      /* Ignore unsupported cleanup errors. */
    }
  }
  if (!root) return;
  for (const el of root.querySelectorAll("[data-sheet-find-hit], [data-sheet-find-active]")) {
    el.removeAttribute("data-sheet-find-hit");
    el.removeAttribute("data-sheet-find-active");
  }
}

function applyFindHighlights(root: HTMLElement, matches: readonly SheetFindMatch[], activeIndex: number) {
  clearFindHighlights(root);
  if (matches.length === 0) return;
  const active = matches[activeIndex] ?? null;

  const api = getCssHighlights();
  if (api) {
    const allRanges = matches.map((m) => m.range).filter((r): r is Range => r !== null);
    if (allRanges.length > 0) {
      api.registry.set(HIGHLIGHT_NAME, new api.HighlightCtor(...allRanges));
    }
    if (active?.range) {
      api.registry.set(HIGHLIGHT_ACTIVE_NAME, new api.HighlightCtor(active.range));
    }
    // Also mark entry-level hit attribute without modifying React-managed text nodes.
    for (const match of matches) {
      match.entry?.setAttribute("data-sheet-find-hit", "true");
    }
    active?.entry?.setAttribute("data-sheet-find-active", "true");
    return;
  }

  // Fallback for environments without CSS.highlights (e.g. happy-dom): entry-level markers only.
  for (const match of matches) {
    match.entry?.setAttribute("data-sheet-find-hit", "true");
  }
  active?.entry?.setAttribute("data-sheet-find-active", "true");
}

function hasHigherEscapeLayer(): boolean {
  return typeof document !== "undefined"
    && Boolean(document.querySelector(".comment-stage-options, .comment-selection-bar, .bootstrap-picker-capsule"));
}

function scrollMatchIntoView(match: SheetFindMatch | undefined) {
  if (!match) return;
  const target = match.range?.startContainer.parentElement ?? match.entry;
  if (target && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "nearest" });
  }
}

export type SheetFindController = {
  open: boolean;
  query: string;
  count: number;
  activeIndex: number;
  inputRef: RefObject<HTMLInputElement | null>;
  openFind: () => void;
  closeFind: () => void;
  setQuery: (next: string) => void;
  step: (delta: 1 | -1) => void;
};

export function useSheetFind({
  enabled,
  containerRef,
  contentVersion,
}: {
  enabled: boolean;
  containerRef: RefObject<HTMLElement | null>;
  contentVersion?: unknown;
}): SheetFindController {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [count, setCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const matchesRef = useRef<SheetFindMatch[]>([]);
  const lastFocusRef = useRef<HTMLElement | null>(null);
  const scrollPendingRef = useRef(false);
  const prevQueryRef = useRef(query);
  const platformRef = useRef<ShortcutPlatform>(detectPlatform());

  const closeFind = useCallback(() => {
    setOpen(false);
    setQueryState("");
    setCount(0);
    setActiveIndex(0);
    matchesRef.current = [];
    clearFindHighlights(containerRef.current);
    const prev = lastFocusRef.current;
    lastFocusRef.current = null;
    if (prev?.isConnected && typeof prev.focus === "function") {
      prev.focus();
    }
  }, [containerRef]);

  const openFind = useCallback(() => {
    if (!enabled) return;
    if (!open && document.activeElement instanceof HTMLElement) {
      lastFocusRef.current = document.activeElement;
    }
    setOpen(true);
    queueMicrotask(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [enabled, open]);

  const setQuery = useCallback((next: string) => {
    scrollPendingRef.current = true;
    setQueryState(next);
    setActiveIndex(0);
  }, []);

  const step = useCallback((delta: 1 | -1) => {
    const total = matchesRef.current.length;
    if (total === 0) return;
    scrollPendingRef.current = true;
    setActiveIndex((current) => (current + delta + total) % total);
  }, []);

  // Recompute highlights whenever query, open state, or streaming content changes.
  useEffect(() => {
    const root = containerRef.current;
    if (!enabled || !open || !root) {
      matchesRef.current = [];
      clearFindHighlights(root);
      prevQueryRef.current = query;
      scrollPendingRef.current = false;
      return;
    }
    const matches = collectFindMatches(root, query);
    matchesRef.current = matches;
    setCount(matches.length);
    const safeIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1);
    if (safeIndex !== activeIndex) {
      setActiveIndex(safeIndex);
      return;
    }
    applyFindHighlights(root, matches, safeIndex);
    if (scrollPendingRef.current || prevQueryRef.current !== query) {
      prevQueryRef.current = query;
      scrollPendingRef.current = false;
      scrollMatchIntoView(matches[safeIndex]);
    }
  }, [enabled, open, query, contentVersion, activeIndex, containerRef]);

  // Intercept platform Mod+F and Layer-5 Escape (yielding to Layer 3/4 popovers, stopping before Layer 6/8).
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isComposingEvent(event) || hasUnexpectedAltGraph(event) || event.key === "Dead") {
        return;
      }
      if (hasModalDialog()) return;
      if (isFindModShortcut(event, platformRef.current)) {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }
      if (open && event.key === "Escape") {
        // Yield to Layer 3 (@ mention popover) and Layer 4 (text selection follow bar).
        if (hasHigherEscapeLayer()) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeFind();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, open, openFind, closeFind]);

  // Cleanup on unmount.
  useEffect(() => {
    const root = containerRef.current;
    return () => { clearFindHighlights(root); };
  }, [containerRef]);

  return { open, query, count, activeIndex, inputRef, openFind, closeFind, setQuery, step };
}

export function SheetFindBar({ controller }: { controller: SheetFindController }) {
  const t = useTranslator();
  if (!controller.open) return null;

  const counterText = controller.count > 0
    ? `${controller.activeIndex + 1} / ${controller.count}`
    : controller.query.trim()
      ? "0 / 0"
      : "";

  return (
    <div className="sheet-find-bar" role="search" aria-label={t("sheetFindLabel")}>
      <Search size={14} aria-hidden="true" className="sheet-find-icon" />
      <input
        ref={controller.inputRef}
        type="search"
        className="sheet-find-input"
        value={controller.query}
        placeholder={t("sheetFindPlaceholder")}
        aria-label={t("sheetFindPlaceholder")}
        onChange={(event) => controller.setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (isComposingEvent(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            controller.step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            if (hasHigherEscapeLayer()) return;
            event.preventDefault();
            event.stopPropagation();
            controller.closeFind();
          }
        }}
      />
      {counterText ? (
        <span className="sheet-find-count tabular-nums" role="status" aria-live="polite">
          {counterText}
        </span>
      ) : null}
      <div className="sheet-find-actions">
        <button
          type="button"
          className="sheet-find-btn"
          disabled={controller.count === 0}
          aria-label={t("sheetFindPrev")}
          title={t("sheetFindPrev")}
          onClick={() => controller.step(-1)}
        >
          <ChevronUp size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="sheet-find-btn"
          disabled={controller.count === 0}
          aria-label={t("sheetFindNext")}
          title={t("sheetFindNext")}
          onClick={() => controller.step(1)}
        >
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="sheet-find-btn"
          aria-label={t("sheetFindClose")}
          title={t("sheetFindClose")}
          onClick={controller.closeFind}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
