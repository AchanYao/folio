import { useLayoutEffect, type RefObject } from "react";
import {
  findCommentScrollport,
  getReadingBounds,
  getVisualViewportHeight,
  measureFollowAnchorRect,
  scrollTargetIntoSafeBand,
  scrollToRevealInDockBand,
  syncDockedComposerLayout,
  type Rect,
} from "./comment-dock-geometry";

export type RevealTarget = {
  id: string | null;
  itemId: string | null;
  section?: number | null;
  block: "nearest" | "center";
  highlight: boolean;
  inSafeBand?: boolean;
};

export type AvoidedState = {
  commentId: string;
  itemId: string | null;
  scrollTop: number;
  vvHeight: number;
  anchorOffset: { top: number; height: number } | null;
};

export function useCommentScrollDock({
  feed,
  composerFormRef,
  docked,
  followTarget,
  earlierAnchor,
  revealTarget,
  pendingFollowAvoidance,
  lastAvoidedRef,
  userScrolledAwayRef,
  highlightTimer,
  setHighlight,
  rowsLength,
  windowSize,
  expanded,
  revealTick,
  followAvoidTick,
}: {
  feed: RefObject<HTMLDivElement | null>;
  composerFormRef: RefObject<HTMLFormElement | null>;
  docked: boolean;
  followTarget: { commentId: string; itemId: string | null } | null;
  earlierAnchor: RefObject<{ height: number; top: number } | null>;
  revealTarget: RefObject<RevealTarget | null>;
  pendingFollowAvoidance: RefObject<{ commentId: string; itemId: string | null; sourceRect: Rect | null } | null>;
  lastAvoidedRef: RefObject<AvoidedState | null>;
  userScrolledAwayRef: RefObject<boolean>;
  highlightTimer: RefObject<number | null>;
  setHighlight: (next: { commentId: string; itemId: string | null; section: number | null } | null) => void;
  rowsLength: number;
  windowSize: number;
  expanded: Set<string>;
  revealTick: number;
  followAvoidTick: number;
}) {
  useLayoutEffect(() => {
    const box = feed.current;
    if (!box) return;
    const anchor = earlierAnchor.current;
    if (anchor) {
      earlierAnchor.current = null;
      const port = box.closest<HTMLElement>(".sheet-scroll, .inbox-detail, .content");
      if (port) port.scrollTop = anchor.top + (port.scrollHeight - anchor.height);
    }
    const reveal = revealTarget.current;
    if (!reveal) return;
    const target = reveal.id
      ? reveal.section != null
        ? box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"] [data-comment-section="${reveal.section}"]`)
        : reveal.itemId
          ? box.querySelector<HTMLElement>(`[data-comment-item="${CSS.escape(`${reveal.id}:${reveal.itemId}`)}"]`)
          : box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"]`)
      : [...box.querySelectorAll<HTMLElement>("[data-comment-id]")].at(-1);
    if (!target) {
      if (reveal.section != null) revealTarget.current = null;
      return;
    }
    revealTarget.current = null;
    const scrollport = findCommentScrollport(box);
    if (reveal.inSafeBand && scrollport) {
      scrollTargetIntoSafeBand(scrollport, target, getReadingBounds(box));
      lastAvoidedRef.current = {
        commentId: reveal.id ?? "",
        itemId: reveal.itemId,
        scrollTop: scrollport.scrollTop,
        vvHeight: getVisualViewportHeight(),
        anchorOffset: null,
      };
      userScrolledAwayRef.current = false;
    } else {
      target.scrollIntoView({ block: reveal.block, inline: "nearest" });
    }
    if (reveal.highlight && reveal.id) {
      setHighlight({ commentId: reveal.id, itemId: reveal.itemId, section: reveal.section ?? null });
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlight(null), 2400);
    }
  }, [rowsLength, windowSize, expanded, revealTick, earlierAnchor, feed, highlightTimer, lastAvoidedRef, revealTarget, setHighlight, userScrolledAwayRef]);

  useLayoutEffect(() => {
    const dock = composerFormRef.current;
    if (!dock) return;
    return syncDockedComposerLayout(dock, docked);
  }, [docked, composerFormRef]);

  useLayoutEffect(() => {
    if (!docked || !followTarget) {
      lastAvoidedRef.current = null;
      userScrolledAwayRef.current = false;
      return;
    }
    const box = feed.current;
    const dock = composerFormRef.current;
    const scrollport = findCommentScrollport(box);
    if (!box || !dock || !scrollport) return;

    const onScroll = () => {
      const last = lastAvoidedRef.current;
      if (!last) return;
      if (Math.abs(scrollport.scrollTop - last.scrollTop) > 24) {
        userScrolledAwayRef.current = true;
      }
    };
    const onVvResize = () => {
      const nextHeight = getVisualViewportHeight();
      const last = lastAvoidedRef.current;
      if (!last || userScrolledAwayRef.current) return;
      if (nextHeight > last.vvHeight) {
        last.vvHeight = nextHeight;
        return;
      }
      if (nextHeight === last.vvHeight) return;
      requestAnimationFrame(() => {
        const latestLast = lastAvoidedRef.current;
        if (!latestLast || dock.dataset.docked !== "true" || userScrolledAwayRef.current) return;
        const latestHeight = getVisualViewportHeight();
        if (latestHeight >= latestLast.vvHeight) return;
        const safeBounds = getReadingBounds(box, { includeDock: false });
        const dockRect = dock.getBoundingClientRect();
        if (dockRect.height <= 0) return;
        const card = latestLast.itemId
          ? null
          : box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(followTarget.commentId)}"]`);
        const anchorRect = latestLast.anchorOffset && card
          ? (() => {
              const cardRect = card.getBoundingClientRect();
              const top = cardRect.top + latestLast.anchorOffset.top;
              return { top, bottom: top + latestLast.anchorOffset.height };
            })()
          : measureFollowAnchorRect(box, followTarget.commentId, followTarget.itemId, Math.max(0, safeBounds.bottom - dockRect.height - safeBounds.top - 16));
        if (!anchorRect) return;
        const effectiveDockTop = Math.min(dockRect.top, safeBounds.bottom - dockRect.height);
        const safeBottom = effectiveDockTop - 8;
        if (anchorRect.bottom <= safeBottom && latestHeight > latestLast.vvHeight - 20) return;
        scrollToRevealInDockBand(scrollport, anchorRect, safeBounds.top, effectiveDockTop, 8);
        lastAvoidedRef.current = {
          commentId: followTarget.commentId,
          itemId: followTarget.itemId,
          scrollTop: scrollport.scrollTop,
          vvHeight: latestHeight,
          anchorOffset: latestLast.anchorOffset,
        };
      });
    };
    scrollport.addEventListener("scroll", onScroll, { passive: true });
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onVvResize);
    return () => {
      scrollport.removeEventListener("scroll", onScroll);
      vv?.removeEventListener("resize", onVvResize);
    };
  }, [docked, followTarget, composerFormRef, feed, lastAvoidedRef, userScrolledAwayRef]);

  useLayoutEffect(() => {
    const pending = pendingFollowAvoidance.current;
    if (!pending) return;
    pendingFollowAvoidance.current = null;
    const box = feed.current;
    const dock = composerFormRef.current;
    if (!box || !dock || dock.dataset.docked !== "true") return;
    const scrollport = findCommentScrollport(box);
    if (!scrollport) return;
    const dockRect = dock.getBoundingClientRect();
    if (dockRect.height <= 0) return;
    const safeBounds = getReadingBounds(box, { includeDock: false });
    const safeTop = safeBounds.top;
    const effectiveDockTop = Math.min(dockRect.top, safeBounds.bottom - dockRect.height);
    const safeBandHeight = Math.max(0, effectiveDockTop - safeTop - 12);
    const anchorRect = pending.sourceRect && pending.sourceRect.height > 0
      ? { top: pending.sourceRect.top, bottom: pending.sourceRect.bottom }
      : measureFollowAnchorRect(box, pending.commentId, pending.itemId, safeBandHeight);
    let anchorOffset: { top: number; height: number } | null = null;
    if (pending.sourceRect && pending.sourceRect.height > 0 && !pending.itemId) {
      const card = box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(pending.commentId)}"]`);
      if (card) {
        const cardRect = card.getBoundingClientRect();
        anchorOffset = { top: pending.sourceRect.top - cardRect.top, height: pending.sourceRect.height };
      }
    }
    if (anchorRect) scrollToRevealInDockBand(scrollport, anchorRect, safeTop, effectiveDockTop);
    lastAvoidedRef.current = {
      commentId: pending.commentId,
      itemId: pending.itemId,
      scrollTop: scrollport.scrollTop,
      vvHeight: getVisualViewportHeight(),
      anchorOffset,
    };
    userScrolledAwayRef.current = false;
  }, [followAvoidTick, composerFormRef, feed, lastAvoidedRef, pendingFollowAvoidance, userScrolledAwayRef]);
}
