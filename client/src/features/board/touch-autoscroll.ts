export const TOUCH_LONG_PRESS_MS = 350;
export const TOUCH_CANCEL_PX = 10;
const TOUCH_EDGE_SCROLL_PX = 56;
const TOUCH_EDGE_SCROLL_MAX_PX = 14;

/** Signed auto-scroll step when a touch drag sits inside an edge zone, else zero. */
export function touchAutoScrollDelta(position: number, start: number, end: number): number {
  if (end - start <= 0) return 0;
  if (position > end - TOUCH_EDGE_SCROLL_PX) {
    return Math.min(TOUCH_EDGE_SCROLL_MAX_PX, (position - (end - TOUCH_EDGE_SCROLL_PX)) / TOUCH_EDGE_SCROLL_PX * TOUCH_EDGE_SCROLL_MAX_PX);
  }
  if (position < start + TOUCH_EDGE_SCROLL_PX) {
    return -Math.min(TOUCH_EDGE_SCROLL_MAX_PX, ((start + TOUCH_EDGE_SCROLL_PX) - position) / TOUCH_EDGE_SCROLL_PX * TOUCH_EDGE_SCROLL_MAX_PX);
  }
  return 0;
}

/** Nearest ancestor that actually scrolls vertically (the app shell uses .content rather than the window). */
export function findVerticalScroller(element: Element): HTMLElement | null {
  let node = element.parentElement;
  while (node) {
    const overflowY = window.getComputedStyle(node).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return null;
}
