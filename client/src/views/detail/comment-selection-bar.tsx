import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { useTranslator } from "@/lib/language";
import { hasModalDialog, isComposingEvent } from "@/lib/shortcuts";
import {
  SelectionActionExtensionButtons,
  useHasSelectionActionExtensions,
  useMatchingSelectionActionExtensions,
} from "@/features/plugins/slot-hosts";
import type { ExtensionSurface } from "@/features/plugins/types";
import { formatCommentQuote } from "./comment-outline";
import { getReadingBounds, type Bounds, type Rect } from "./comment-dock-geometry";

type SelectionFingerprint = {
  commentId: string | null;
  text: string;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
};
type PickedSelection = { commentId: string | null; text: string; rect: Rect; bounds: Bounds; fingerprint: SelectionFingerprint };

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
  return getReadingBounds(article);
}

function resolveSelectionArticle(
  startElement: Element,
  endElement: Element,
  allowAssistantChat: boolean,
): { article: HTMLElement; markdown: Element; commentId: string | null } | null {
  const commentArticle = startElement.closest<HTMLElement>("article.activity-entry[data-comment-id]");
  if (commentArticle && endElement.closest("article.activity-entry[data-comment-id]") === commentArticle) {
    const markdown = startElement.closest(".activity-markdown");
    const commentId = commentArticle.dataset.commentId;
    if (markdown && endElement.closest(".activity-markdown") === markdown && markdown.closest("article.activity-entry") === commentArticle && commentId) {
      return { article: commentArticle, markdown, commentId };
    }
  }
  if (!allowAssistantChat) return null;
  const chatArticle = startElement.closest<HTMLElement>('article.sheet-chat-entry[data-kind="assistant"]');
  if (!chatArticle || endElement.closest('article.sheet-chat-entry[data-kind="assistant"]') !== chatArticle) return null;
  if (chatArticle.closest(".sc-pane, .cmp-timeline")) return null;
  const markdown = startElement.closest(".activity-markdown");
  if (!markdown || endElement.closest(".activity-markdown") !== markdown) return null;
  if (markdown.closest('article.sheet-chat-entry[data-kind="assistant"]') !== chatArticle) return null;
  return { article: chatArticle, markdown, commentId: null };
}

function rawSelectionFingerprint(allowAssistantChat: boolean): SelectionFingerprint | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const startElement = elementOf(range.startContainer);
  const endElement = elementOf(range.endContainer);
  if (!startElement || !endElement) return null;
  const matched = resolveSelectionArticle(startElement, endElement, allowAssistantChat);
  if (!matched) return null;
  return {
    commentId: matched.commentId,
    text,
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function pickSelection(allowAssistantChat: boolean): PickedSelection | null {
  const selection = window.getSelection();
  const fingerprint = rawSelectionFingerprint(allowAssistantChat);
  if (!selection || !fingerprint || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const startElement = elementOf(range.startContainer);
  const endElement = elementOf(range.endContainer);
  if (!startElement || !endElement) return null;
  const matched = resolveSelectionArticle(startElement, endElement, allowAssistantChat);
  if (!matched) return null;
  const { article, markdown } = matched;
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

export function CommentSelectionBar({ enabled, resetKey, onFollow, surface = "task-sheet" }: {
  enabled: boolean;
  resetKey: string;
  onFollow?: (commentId: string, kind: "question" | "change_request", quote: string, sourceRect: Rect) => void;
  surface?: ExtensionSurface;
}) {
  const t = useTranslator();
  const hasSelectionExtensions = useHasSelectionActionExtensions();
  const active = enabled && (Boolean(onFollow) || hasSelectionExtensions);
  const [picked, setPicked] = useState<PickedSelection | null>(null);
  const pickedRef = useRef<PickedSelection | null>(null);
  pickedRef.current = picked;
  const dismissedRef = useRef<SelectionFingerprint | null>(null);
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dismissedRef.current = null;
    setPicked(null);
  }, [resetKey, active]);

  useEffect(() => {
    if (!active) return;
    const update = () => {
      if (hasModalDialog()) {
        setPicked(null);
        return;
      }
      const next = pickSelection(hasSelectionExtensions);
      if (!next) {
        // Keep dismissed fingerprint when the same selection merely scrolled out of visibleBounds.
        const raw = rawSelectionFingerprint(hasSelectionExtensions);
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
      if (document.querySelector(".comment-stage-options, .bootstrap-picker-capsule")) return;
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
  }, [active, hasSelectionExtensions]);

  const showNativeFollow = Boolean(active && picked && picked.commentId !== null && onFollow);
  const extMatch = useMatchingSelectionActionExtensions({
    surface,
    commentId: picked?.commentId ?? null,
    text: picked?.text ?? "",
    enabled: Boolean(active && picked && hasSelectionExtensions),
  });
  const shouldShowBar = Boolean(active && picked && (showNativeFollow || extMatch.matched.length > 0));

  useLayoutEffect(() => {
    if (!shouldShowBar || !picked) return;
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
    if (height > 0 && bounds.bottom > bounds.top) {
      if (y < bounds.top || y + height > bounds.bottom) {
        const minY = bounds.top + 4;
        const maxY = bounds.bottom - height - 4;
        if (maxY < minY) {
          const fallbackMax = bounds.bottom - height;
          if (fallbackMax < bounds.top) {
            setPicked(null);
            return;
          }
          y = Math.min(Math.max(y, bounds.top), fallbackMax);
        } else {
          y = Math.min(Math.max(y, minY), maxY);
        }
      }
    }
    if (height === 0 && y < bounds.top) y = bounds.top;
    const left = Math.min(
      Math.max(rect.left + rect.width / 2 - width / 2, bounds.left),
      Math.max(bounds.left, bounds.right - width),
    );
    box.style.left = `${left}px`;
    box.style.top = `${y}px`;
    box.style.visibility = "visible";
  }, [shouldShowBar, picked]);

  if (!shouldShowBar || !picked) return null;

  function follow(kind: "question" | "change_request") {
    if (!picked || picked.commentId === null || !onFollow) return;
    const quote = formatCommentQuote(picked.text);
    const commentId = picked.commentId;
    const sourceRect = picked.rect;
    window.getSelection()?.removeAllRanges();
    setPicked(null);
    onFollow(commentId, kind, quote, sourceRect);
  }

  return createPortal(
    <div ref={bar} className="comment-selection-bar" role="group" aria-label={t("commentSelectionActions")} style={{ visibility: "hidden" }}>
      {showNativeFollow ? (
        <>
          <Button type="button" size="sm" variant="outline" onMouseDown={(event) => event.preventDefault()} onClick={() => follow("question")}>
            {t("commentFollowQuestion")}
          </Button>
          <Button type="button" size="sm" variant="outline" onMouseDown={(event) => event.preventDefault()} onClick={() => follow("change_request")}>
            {t("commentFollowChangeRequest")}
          </Button>
        </>
      ) : null}
      {extMatch.matched.length > 0 ? (
        <SelectionActionExtensionButtons
          surface={surface}
          commentId={picked.commentId}
          text={picked.text}
          hasNativeActions={showNativeFollow}
          matched={extMatch.matched}
          context={extMatch.context}
          onAfterAction={() => {
            window.getSelection()?.removeAllRanges();
            setPicked(null);
          }}
        />
      ) : null}
    </div>,
    document.body,
  );
}