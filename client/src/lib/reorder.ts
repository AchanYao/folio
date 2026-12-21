import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

type Box = { left: number; top: number; width: number; height: number };

const DRAG_THRESHOLD_PX = 4;

export function reorderList<T>(items: readonly T[], from: number, to: number): T[] {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= items.length || to < 0 || to > items.length || to === from || to === from + 1) {
    return items as T[];
  }
  const next = items.slice();
  const [item] = next.splice(from, 1);
  if (item === undefined) return items as T[];
  next.splice(to > from ? to - 1 : to, 0, item);
  return next;
}

// Stage index is a column until the editor is ≤53rem, then a wrapping grid.
// Insertion follows that reading order: vertical midpoint, or row then left-to-right.
// A tie in the gap between rows goes to the lower row.
export function readingOrderDropIndex(pointer: { x: number; y: number }, rects: readonly Box[]): number {
  if (rects.length === 0) return 0;
  const boxes = rects.map((rect) => ({
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    bottom: rect.top + rect.height,
    cx: rect.left + rect.width / 2,
    cy: rect.top + rect.height / 2,
  }));
  const singleColumn = boxes.every((box, index) => index === 0 || box.top >= boxes[index - 1]!.top + boxes[index - 1]!.height / 2);
  if (singleColumn) {
    for (let index = 0; index < boxes.length; index += 1) {
      if (pointer.y < boxes[index]!.cy) return index;
    }
    return boxes.length;
  }
  const rows: number[][] = [];
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index]!;
    const row = rows[rows.length - 1];
    const ref = row ? boxes[row[0]!] : null;
    const sameRow = ref != null && Math.abs(box.cy - ref.cy) <= Math.min(box.height, ref.height) * 0.6;
    if (row && sameRow) row.push(index);
    else rows.push([index]);
  }
  let rowIndex = 0;
  let nearest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < rows.length; index += 1) {
    const members = rows[index]!.map((item) => boxes[item]!);
    const top = Math.min(...members.map((item) => item.top));
    const bottom = Math.max(...members.map((item) => item.bottom));
    if (pointer.y >= top && pointer.y <= bottom) {
      rowIndex = index;
      break;
    }
    const distance = pointer.y < top ? top - pointer.y : pointer.y - bottom;
    if (distance <= nearest) {
      nearest = distance;
      rowIndex = index;
    }
  }
  const row = rows[rowIndex]!;
  for (const index of row) {
    if (pointer.x < boxes[index]!.cx) return index;
  }
  return row[row.length - 1]! + 1;
}

export function dropEdge(index: number, count: number, source: number | null, target: number | null): "before" | "after" | null {
  if (source == null || target == null || target === source || target === source + 1) return null;
  if (target === index) return "before";
  if (target === count && index === count - 1) return "after";
  return null;
}

const CLIP_OVERFLOW: Record<string, true> = { auto: true, scroll: true, hidden: true, clip: true };

function clipsAxis(style: CSSStyleDeclaration, axis: "overflowX" | "overflowY"): boolean {
  const specific = style[axis];
  if (specific) return CLIP_OVERFLOW[specific] === true;
  return CLIP_OVERFLOW[style.overflow] === true;
}

// A list rect can extend under the top bar or outside a scrollport. Those points are not drops.
export function listDropIndex(list: HTMLElement, x: number, y: number): number | null {
  const bounds = list.getBoundingClientRect();
  if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return null;
  let node = list.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const clipX = clipsAxis(style, "overflowX");
    const clipY = clipsAxis(style, "overflowY");
    if (clipX || clipY) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        if ((clipX && (x < rect.left || x > rect.right)) || (clipY && (y < rect.top || y > rect.bottom))) return null;
      }
    }
    node = node.parentElement;
  }
  const hit = document.elementFromPoint?.(x, y) ?? null;
  if (hit && hit !== list && !list.contains(hit) && !hit.contains(list)) return null;
  const rects = [...list.querySelectorAll<HTMLElement>("[data-reorder-index]")].map((item) => item.getBoundingClientRect());
  const to = readingOrderDropIndex({ x, y }, rects);
  const marker = insertionMarker(list, to, rects);
  if (!marker || !markerVisible(list, marker)) return null;
  return to;
}

function insertionMarker(list: HTMLElement, to: number, rects: readonly Box[]): { left: number; top: number; right: number; bottom: number } | null {
  const host = rects[to] ?? rects[rects.length - 1];
  if (!host) return null;
  const after = to >= rects.length;
  // Narrow editors paint a vertical line on every grid cell, including a one-column grid.
  // A wide stage index stays a column and paints the horizontal edge instead.
  const side = list.classList.contains("template-stage-index") && getComputedStyle(list).display === "grid";
  const right = host.left + host.width;
  const bottom = host.top + host.height;
  if (side) {
    return after
      ? { left: right - 2, top: host.top + 6, right, bottom: bottom - 6 }
      : { left: host.left, top: host.top + 6, right: host.left + 2, bottom: bottom - 6 };
  }
  return after
    ? { left: host.left + 8, top: bottom - 2, right: right - 8, bottom }
    : { left: host.left + 8, top: host.top, right: right - 8, bottom: host.top + 2 };
}

function markerVisible(list: HTMLElement, marker: { left: number; top: number; right: number; bottom: number }): boolean {
  if (marker.right - marker.left < 1 || marker.bottom - marker.top < 1) return false;
  let left = 0;
  let top = 0;
  let right = window.innerWidth;
  let bottom = window.innerHeight;
  let node = list.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    if ((rect.width > 0 || rect.height > 0) && (clipsAxis(style, "overflowX") || clipsAxis(style, "overflowY"))) {
      if (clipsAxis(style, "overflowX")) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      if (clipsAxis(style, "overflowY")) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
    }
    node = node.parentElement;
  }
  return marker.left >= left && marker.right <= right && marker.top >= top && marker.bottom <= bottom
    && markerHitVisible(list, (marker.left + marker.right) / 2, (marker.top + marker.bottom) / 2);
}

function markerHitVisible(list: HTMLElement, x: number, y: number): boolean {
  const hit = document.elementFromPoint?.(x, y) ?? null;
  return !hit || hit === list || list.contains(hit) || hit.contains(list);
}

export function useListReorder<T extends HTMLElement = HTMLElement>(onReorder: (from: number, to: number) => void) {
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const listRef = useRef<T | null>(null);
  const session = useRef<{ active: boolean; handle: HTMLElement; end: () => void } | null>(null);
  const [drag, setDrag] = useState<{ id: string; to: number | null } | null>(null);

  useEffect(() => () => session.current?.end(), []);

  function onHandlePointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (session.current && !session.current.handle.isConnected) session.current.end();
    if (event.button !== 0 || session.current) return;
    const list = listRef.current;
    const handle = event.currentTarget;
    const id = handle.closest<HTMLElement>("[data-reorder-id]")?.getAttribute("data-reorder-id");
    if (!list || !id || list.querySelectorAll("[data-reorder-id]").length < 2) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    try { handle.setPointerCapture(pointerId); } catch { /* pointer capture is optional */ }

    let closed = false;
    const observer = new MutationObserver(() => {
      if (!handle.isConnected) end();
    });
    const end = () => {
      if (closed) return;
      closed = true;
      observer.disconnect();
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
      handle.removeEventListener("lostpointercapture", onLost);
      window.removeEventListener("keydown", onKey, true);
      if (session.current?.end === end) session.current = null;
      setDrag(null);
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || !session.current) return;
      if (!session.current.active && Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
      session.current.active = true;
      const to = listDropIndex(list, ev.clientX, ev.clientY);
      setDrag((prev) => prev && prev.id === id && prev.to === to ? prev : { id, to });
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const active = session.current?.active ?? false;
      const to = listDropIndex(list, ev.clientX, ev.clientY);
      const from = [...list.querySelectorAll<HTMLElement>("[data-reorder-id]")].findIndex((item) => item.getAttribute("data-reorder-id") === id);
      end();
      if (!active || to == null || from < 0) return;
      onReorderRef.current(from, to);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end();
    };
    const onLost = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      end();
    };
    session.current = { active: false, handle, end };
    observer.observe(list, { childList: true, subtree: true });
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", onLost);
    window.addEventListener("keydown", onKey, true);
  }

  return { listRef, sourceId: drag?.id ?? null, target: drag ? drag.to : null, onHandlePointerDown };
}
