import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { hasModalDialog, isComposingEvent } from "@/lib/shortcuts";
import { formatCommentQuote } from "./comment-outline";

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number };
type Bounds = { top: number; bottom: number; left: number; right: number };
type SelectionFingerprint = {
  commentId: string;
  text: string;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
};
type PickedSelection = { commentId: string; text: string; rect: Rect; bounds: Bounds; fingerprint: SelectionFingerprint };

function sameFingerprint(left: SelectionFingerprint | null, right: SelectionFingerprint): boolean {
  return left !== null
    && left.commentId === right.commentId
    && left.text === right.text
    && left.startContainer === right.startContainer
    && left.startOffset === right.startOffset
    && left.endContainer === right.endContainer
    && left.endOffset === right.endOffset;
}

function elementOf(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

function visibleBounds(article: HTMLElement): Bounds {
  const viewport = document.documentElement;
  const width = viewport.clientWidth || window.innerWidth || Number.MAX_SAFE_INTEGER;
  const height = viewport.clientHeight || window.innerHeight || Number.MAX_SAFE_INTEGER;
  const scrollport = article.closest<HTMLElement>(".inbox-detail, .content");
  const port = scrollport?.getBoundingClientRect();
  const measured = Boolean(scrollport && (scrollport.clientWidth > 0 || scrollport.clientHeight > 0));
  const left = measured && port ? Math.max(0, port.left) : 0;
  const right = measured && port ? Math.min(width, port.left + scrollport!.clientWidth) : width;
  const top = measured && port ? Math.max(0, port.top) : 0;
  let bottom = measured && port ? Math.min(height, port.top + scrollport!.clientHeight) : height;
  const rail = scrollport?.closest(".shell")?.querySelector<HTMLElement>(".rail");
  if (rail && getComputedStyle(rail).position === "fixed") {
    const railTop = rail.getBoundingClientRect().top;
    if (railTop > 0) bottom = Math.min(bottom, railTop);
  }
  return { top, left, right, bottom };
}

function rawSelectionFingerprint(): SelectionFingerprint | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const startElement = elementOf(range.startContainer);
  const endElement = elementOf(range.endContainer);
  if (!startElement || !endElement) return null;
  const article = startElement.closest<HTMLElement>("article.activity-entry[data-comment-id]");
  if (!article || endElement.closest("article.activity-entry[data-comment-id]") !== article) return null;
  const markdown = startElement.closest(".activity-markdown");
  if (!markdown || endElement.closest(".activity-markdown") !== markdown) return null;
  if (markdown.closest("article.activity-entry") !== article) return null;
  const commentId = article.dataset.commentId;
  if (!commentId) return null;
  return {
    commentId,
    text,
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function pickSelection(): PickedSelection | null {
  const selection = window.getSelection();
  const fingerprint = rawSelectionFingerprint();
  if (!selection || !fingerprint || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const startElement = elementOf(range.startContainer);
  if (!startElement) return null;
  const article = startElement.closest<HTMLElement>("article.activity-entry[data-comment-id]");
  const markdown = startElement.closest(".activity-markdown");
  if (!article || !markdown) return null;
  let rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  if (!rect || (!rect.width && !rect.height)) {
    const rects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
    rect = rects.find((entry) => entry.width > 0 || entry.height > 0)
      ?? (markdown as HTMLElement).getBoundingClientRect();
  }
  if (!rect || (!rect.width && !rect.height)) rect = article.getBoundingClientRect();
  const bounds = visibleBounds(article);
  if (rect.bottom < bounds.top || rect.top > bounds.bottom || rect.right < bounds.left || rect.left > bounds.right) return null;
  return {
    commentId: fingerprint.commentId,
    text: fingerprint.text,
    rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height },
    bounds,
    fingerprint,
  };
}

export function CommentSelectionBar({ enabled, resetKey, onFollow }: {
  enabled: boolean;
  resetKey: string;
  onFollow: (commentId: string, kind: "question" | "change_request", quote: string) => void;
}) {
  const t = useTranslator();
  const [picked, setPicked] = useState<PickedSelection | null>(null);
  const pickedRef = useRef<PickedSelection | null>(null);
  pickedRef.current = picked;
  const dismissedRef = useRef<SelectionFingerprint | null>(null);
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dismissedRef.current = null;
    setPicked(null);
  }, [resetKey, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const update = () => {
      const next = pickSelection();
      if (!next) {
        // Keep dismissed fingerprint when the same selection merely scrolled out of visibleBounds.
        const raw = rawSelectionFingerprint();
        if (!raw || !sameFingerprint(dismissedRef.current, raw)) {
          dismissedRef.current = null;
        }
        setPicked(null);
        return;
      }
      if (sameFingerprint(dismissedRef.current, next.fingerprint)) return;
      dismissedRef.current = null;
      setPicked(next);
    };
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (target instanceof Node && bar.current?.contains(target)) return;
      dismissedRef.current = null;
      setPicked(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposingEvent(event) || hasModalDialog()) return;
      if (document.querySelector(".comment-stage-options")) return;
      const current = pickedRef.current;
      if (!current) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      dismissedRef.current = current.fingerprint;
      setPicked(null);
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("mouseup", update);
    document.addEventListener("touchend", update);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown, { passive: true });
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("mouseup", update);
      document.removeEventListener("touchend", update);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [enabled]);

  useLayoutEffect(() => {
    if (!enabled || !picked) return;
    const box = bar.current;
    if (!box) return;
    const { rect, bounds } = picked;
    const { width, height } = box.getBoundingClientRect();
    const gap = 6;
    const coarse = window.matchMedia?.("(any-pointer: coarse)").matches ?? false;
    const above = rect.top - gap - height;
    const below = rect.bottom + gap;
    let y = coarse
      ? (below + height <= bounds.bottom || above < bounds.top ? below : above)
      : (above >= bounds.top ? above : below);
    if (height > 0 && bounds.bottom > bounds.top && (y < bounds.top || y + height > bounds.bottom)) {
      setPicked(null);
      return;
    }
    if (height === 0 && y < bounds.top) y = bounds.top;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2 - width / 2, bounds.left),
      Math.max(bounds.left, bounds.right - width),
    );
    box.style.left = `${left}px`;
    box.style.top = `${y}px`;
    box.style.visibility = "visible";
  }, [enabled, picked]);

  if (!enabled || !picked) return null;

  function follow(kind: "question" | "change_request") {
    if (!picked) return;
    const quote = formatCommentQuote(picked.text);
    const commentId = picked.commentId;
    window.getSelection()?.removeAllRanges();
    setPicked(null);
    onFollow(commentId, kind, quote);
  }

  return createPortal(
    <div ref={bar} className="comment-selection-bar" role="group" aria-label={t("commentSelectionActions")} style={{ visibility: "hidden" }}>
      <Button type="button" size="sm" variant="outline" onMouseDown={(event) => event.preventDefault()} onClick={() => follow("question")}>
        {t("commentFollowQuestion")}
      </Button>
      <Button type="button" size="sm" variant="outline" onMouseDown={(event) => event.preventDefault()} onClick={() => follow("change_request")}>
        {t("commentFollowChangeRequest")}
      </Button>
    </div>,
    document.body,
  );
}