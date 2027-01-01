export type Rect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

export type Bounds = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

const AVOIDANCE_MARGIN = 12;
const SHORT_VIEWPORT_MAX_PX = 520;

function isNonScrollOverflow(overflowY: string): boolean {
  return overflowY === "visible" || overflowY === "clip";
}

function resolveSheetScrollport(paper: HTMLElement): HTMLElement {
  const sheetScroll = paper.querySelector<HTMLElement>(":scope > .sheet-scroll");
  if (!sheetScroll) return paper;
  const overflowY = getComputedStyle(sheetScroll).overflowY;
  return isNonScrollOverflow(overflowY) ? paper : sheetScroll;
}

export function findCommentScrollport(element: HTMLElement | null): HTMLElement | null {
  const candidate = element?.closest<HTMLElement>(".sheet-scroll, .sheet-paper, .ws-sheet-body, .ws-sheet-shell, .inbox-detail, .content") ?? null;
  if (!candidate) return null;
  if (candidate.classList.contains("ws-sheet-body")) {
    const shell = candidate.closest<HTMLElement>(".ws-sheet-shell");
    if (shell && isNonScrollOverflow(getComputedStyle(candidate).overflowY)) return shell;
    return candidate;
  }
  if (candidate.classList.contains("sheet-scroll")) {
    const paper = candidate.closest<HTMLElement>(".sheet-paper");
    if (paper && isNonScrollOverflow(getComputedStyle(candidate).overflowY)) return paper;
    return candidate;
  }
  if (candidate.classList.contains("sheet-paper")) {
    return resolveSheetScrollport(candidate);
  }
  return candidate;
}

export function getOverlayPortalTarget(
  anchorEl: HTMLElement,
  layer: "tray" | "menu",
): { host: HTMLElement; zIndex: number } {
  const scrollport = findCommentScrollport(anchorEl);
  // Keep narrow-inbox portals inside .inbox-detail (z-index: 50) so modal dialogs (50/51) always sit above them.
  if (scrollport?.classList.contains("inbox-detail")) {
    const workspace = scrollport.closest<HTMLElement>(".inbox-workspace");
    if (workspace?.dataset.open === "true" && workspace.dataset.wide !== "true") {
      return { host: scrollport, zIndex: layer === "menu" ? 25 : 20 };
    }
  }
  return { host: document.body, zIndex: layer === "menu" ? 49 : 48 };
}

export function getVisualViewportBox(): Bounds {
  const viewport = document.documentElement;
  const layoutWidth = viewport.clientWidth || window.innerWidth || Number.MAX_SAFE_INTEGER;
  const layoutHeight = viewport.clientHeight || window.innerHeight || Number.MAX_SAFE_INTEGER;
  const vv = window.visualViewport;
  if (!vv || vv.height <= 0 || vv.width <= 0) {
    return { top: 0, left: 0, right: layoutWidth, bottom: layoutHeight };
  }
  return {
    top: Math.max(0, vv.offsetTop),
    left: Math.max(0, vv.offsetLeft),
    right: Math.min(layoutWidth, vv.offsetLeft + vv.width),
    bottom: Math.min(layoutHeight, vv.offsetTop + vv.height),
  };
}

export function getVisualViewportHeight(): number {
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight || 0;
  const vv = window.visualViewport;
  if (vv && vv.height > 0) return Math.round(vv.height);
  return Math.round(layoutHeight);
}

export function getReadingBounds(anchorEl: HTMLElement, options: { includeDock?: boolean } = {}): Bounds {
  const { includeDock = true } = options;
  const vv = getVisualViewportBox();
  const scrollport = findCommentScrollport(anchorEl);
  const port = scrollport?.getBoundingClientRect();
  const measured = Boolean(scrollport && (scrollport.clientWidth > 0 || scrollport.clientHeight > 0));
  const left = measured && port ? Math.max(vv.left, port.left) : vv.left;
  const right = measured && port ? Math.min(vv.right, port.left + scrollport!.clientWidth) : vv.right;
  let top = measured && port ? Math.max(vv.top, port.top) : vv.top;
  let bottom = measured && port ? Math.min(vv.bottom, port.top + scrollport!.clientHeight) : vv.bottom;

  const chrome = scrollport?.querySelector<HTMLElement>(".inbox-chrome");
  if (chrome && getComputedStyle(chrome).position === "sticky") {
    const chromeRect = chrome.getBoundingClientRect();
    if (chromeRect.height > 0 && chromeRect.bottom > top && chromeRect.top < bottom) {
      top = Math.min(bottom, chromeRect.bottom);
    }
  }

  const decisionDock = scrollport?.querySelector<HTMLElement>(".inbox-decision-dock");
  if (decisionDock) {
    const decisionStyle = getComputedStyle(decisionDock);
    if (decisionStyle.display !== "none" && (decisionStyle.position === "fixed" || decisionStyle.position === "sticky")) {
      const decisionRect = decisionDock.getBoundingClientRect();
      if (decisionRect.height > 0 && decisionRect.top < bottom) {
        bottom = Math.max(top, decisionRect.top);
      }
    }
  }

  if (includeDock) {
    const dock = scrollport?.querySelector<HTMLElement>('.comment-composer[data-docked="true"]');
    if (dock) {
      const dockRect = dock.getBoundingClientRect();
      if (dockRect.height > 0 && dockRect.top > top && dockRect.top < bottom) {
        bottom = Math.max(top, dockRect.top);
      }
    }
  }

  const wsShell = scrollport?.closest<HTMLElement>(".ws-sheet-shell");
  if (wsShell) {
    const wsHead = wsShell.querySelector<HTMLElement>(":scope > .ws-sheet-head");
    if (wsHead) {
      const headRect = wsHead.getBoundingClientRect();
      if (headRect.height > 0 && headRect.bottom > top && headRect.top < bottom) {
        top = Math.min(bottom, headRect.bottom);
      }
    }
    const wsComposer = wsShell.querySelector<HTMLElement>(":scope > .ws-sheet-composer");
    if (wsComposer) {
      const compRect = wsComposer.getBoundingClientRect();
      if (compRect.height > 0 && compRect.top > top && compRect.top < bottom) {
        bottom = Math.max(top, compRect.top);
      }
    }
  }

  return { top, left, right, bottom };
}

export function measureFollowAnchorRect(
  feed: HTMLElement,
  commentId: string,
  itemId: string | null,
  safeBandHeight: number,
): Pick<Rect, "top" | "bottom"> | null {
  if (itemId) {
    const item = feed.querySelector<HTMLElement>(`[data-comment-item="${CSS.escape(`${commentId}:${itemId}`)}"]`);
    if (!item) return null;
    const rect = item.getBoundingClientRect();
    return rect.height > 0 ? { top: rect.top, bottom: rect.bottom } : null;
  }

  const card = feed.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(commentId)}"]`);
  if (!card) return null;
  const cardRect = card.getBoundingClientRect();
  if (cardRect.height <= 0) return null;
  // Never scroll down to reveal the footer of an oversized comment card; anchor on its header / visible band.
  if (safeBandHeight > 0 && cardRect.height > safeBandHeight) {
    const head = card.querySelector<HTMLElement>(".comment-head");
    const headHeight = head ? head.getBoundingClientRect().height : 0;
    const anchorHeight = Math.min(cardRect.height, Math.max(headHeight + 24, Math.min(120, safeBandHeight)));
    return { top: cardRect.top, bottom: cardRect.top + anchorHeight };
  }
  return { top: cardRect.top, bottom: cardRect.bottom };
}

export function scrollToRevealInDockBand(
  scrollport: HTMLElement,
  anchorRect: Pick<Rect, "top" | "bottom">,
  safeTop: number,
  dockTop: number,
  margin = AVOIDANCE_MARGIN,
): void {
  const safeBottom = dockTop - margin;
  if (safeBottom <= safeTop || anchorRect.bottom <= safeBottom) return;
  const needed = anchorRect.bottom - safeBottom;
  const maxScroll = Math.max(0, anchorRect.top - (safeTop + margin));
  const delta = Math.min(needed, maxScroll);
  if (delta > 0) scrollport.scrollTop += delta;
}

export function scrollTargetIntoSafeBand(
  scrollport: HTMLElement,
  target: HTMLElement,
  readingBounds: Bounds,
): void {
  const bandTop = readingBounds.top + 8;
  const bandBottom = readingBounds.bottom - 8;
  const bandHeight = bandBottom - bandTop;
  if (bandHeight <= 0) return;
  const targetRect = target.getBoundingClientRect();
  const desiredTop = targetRect.height <= bandHeight
    ? bandTop + (bandHeight - targetRect.height) / 2
    : bandTop;
  const delta = targetRect.top - desiredTop;
  if (Math.abs(delta) > 0.5) scrollport.scrollTop += delta;
}

export function syncDockedComposerLayout(dock: HTMLElement, docked: boolean): () => void {
  const paper = dock.closest<HTMLElement>(".sheet-paper");
  const inSheetDock = Boolean(dock.closest(".sheet-composer-dock"));
  const panel = dock.closest<HTMLElement>("fieldset.activity-panel")
    ?? (inSheetDock ? paper?.querySelector<HTMLElement>("fieldset.activity-panel") ?? null : null);
  if (!docked) {
    dock.style.removeProperty("--comment-dock-bottom");
    dock.style.removeProperty("--comment-dock-vv-h");
    panel?.style.removeProperty("--comment-dock-kb-space");
    dock.removeAttribute("data-short-vv");
    return () => undefined;
  }

  const scrollport = inSheetDock && paper ? resolveSheetScrollport(paper) : findCommentScrollport(dock);
  const decisionDock = scrollport?.querySelector<HTMLElement>(".inbox-decision-dock") ?? null;
  const inInboxDetail = Boolean(scrollport?.classList.contains("inbox-detail"));

  const apply = () => {
    const vv = getVisualViewportBox();
    const vvHeight = getVisualViewportHeight();
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight || vvHeight;
    const keyboardInset = Math.max(0, Math.round(layoutHeight - vv.bottom));
    const isShortVv = vvHeight > 0 && vvHeight <= SHORT_VIEWPORT_MAX_PX;

    if (vvHeight > 0) dock.style.setProperty("--comment-dock-vv-h", `${vvHeight}px`);
    else dock.style.removeProperty("--comment-dock-vv-h");

    if (keyboardInset > 0) panel?.style.setProperty("--comment-dock-kb-space", `${keyboardInset}px`);
    else panel?.style.removeProperty("--comment-dock-kb-space");

    if (isShortVv) dock.dataset.shortVv = "true";
    else dock.removeAttribute("data-short-vv");

    if (inSheetDock || !scrollport) {
      dock.style.removeProperty("--comment-dock-bottom");
      return;
    }

    const portBottom = scrollport.getBoundingClientRect().bottom;
    if (inInboxDetail) {
      const embed = dock.closest<HTMLElement>(".inbox-embed");
      const narrow = embed?.dataset.inboxNarrow === "true";
      if (keyboardInset > 0) {
        const vvOffset = Math.max(0, Math.round(portBottom - vv.bottom));
        const decisionVisible = narrow && !isShortVv && decisionDock && getComputedStyle(decisionDock).display !== "none";
        const decisionHeight = decisionVisible ? Math.ceil(decisionDock.getBoundingClientRect().height) : 0;
        dock.style.setProperty("--comment-dock-bottom", `${Math.max(decisionHeight, vvOffset)}px`);
      } else if (narrow && isShortVv) {
        // Decision dock yields (display: none) on short narrow inbox while docked.
        dock.style.setProperty("--comment-dock-bottom", "0px");
      } else {
        dock.style.removeProperty("--comment-dock-bottom");
      }
      return;
    }

    const padBottom = parseFloat(getComputedStyle(scrollport).paddingBottom) || 0;
    if (keyboardInset > 0) {
      const offset = Math.round(portBottom - vv.bottom - padBottom);
      dock.style.setProperty("--comment-dock-bottom", `${offset}px`);
      return;
    }

    dock.style.removeProperty("--comment-dock-bottom");
  };

  apply();
  window.addEventListener("resize", apply);
  const vv = window.visualViewport;
  vv?.addEventListener("resize", apply);
  vv?.addEventListener("scroll", apply);

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined" && scrollport) {
    observer = new ResizeObserver(apply);
    observer.observe(scrollport);
    if (decisionDock) observer.observe(decisionDock);
  }

  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", apply);
    vv?.removeEventListener("resize", apply);
    vv?.removeEventListener("scroll", apply);
  };
}
