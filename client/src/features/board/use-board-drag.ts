import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { findVerticalScroller, TOUCH_CANCEL_PX, TOUCH_LONG_PRESS_MS, touchAutoScrollDelta } from "@/features/board/touch-autoscroll";

const DRAG_THRESHOLD_PX = 5;

export type DragSubject =
  | { kind: "task_start"; key: string; taskId: string }
  | { kind: "free_archive"; key: string; connectionId: string; agentId: string; title: string; hostName: string };

type DragSession = {
  drag: DragSubject;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  activatedX: number;
  activatedY: number;
  lastX: number;
  lastY: number;
  active: boolean;
  moved: boolean;
  cancelled: boolean;
  touch: boolean;
  timer: number | null;
  raf: number;
  target: HTMLElement;
  move: (event: PointerEvent) => void;
  end: (event: PointerEvent) => void;
  key: (event: KeyboardEvent) => void;
  touchMove: (event: TouchEvent) => void;
  scroll: () => void;
};

/** Manages desktop pointer drag and mobile touch long-press drag for the board. */
export function useBoardDrag({
  mode,
  freeArchiveEnabled,
  onStartTask,
  onArchiveFreeSession,
  onRequestTouchArchive,
}: {
  mode: "board" | "list";
  freeArchiveEnabled: boolean;
  onStartTask: (taskId: string) => void;
  onArchiveFreeSession: (subject: Extract<DragSubject, { kind: "free_archive" }>) => void;
  onRequestTouchArchive: (subject: Extract<DragSubject, { kind: "free_archive" }>) => void;
}) {
  const drag = useRef<DragSession | null>(null);
  const overRef = useRef<string | null>(null);
  const dragClickTarget = useRef<HTMLElement | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragKind, setDragKind] = useState<DragSubject["kind"] | null>(null);
  const [dragTouch, setDragTouch] = useState(false);
  const [dropStatus, setDropStatus] = useState<string | null>(null);
  const modeRef = useRef(mode);
  const freeArchiveEnabledRef = useRef(freeArchiveEnabled);
  modeRef.current = mode;
  freeArchiveEnabledRef.current = freeArchiveEnabled;
  const startCbRef = useRef(onStartTask);
  const archiveCbRef = useRef(onArchiveFreeSession);
  const touchArchiveCbRef = useRef(onRequestTouchArchive);
  startCbRef.current = onStartTask;
  archiveCbRef.current = onArchiveFreeSession;
  touchArchiveCbRef.current = onRequestTouchArchive;

  function detach(session: DragSession) {
    if (session.timer !== null) {
      window.clearTimeout(session.timer);
      session.timer = null;
    }
    if (session.raf) {
      window.cancelAnimationFrame(session.raf);
      session.raf = 0;
    }
    window.removeEventListener("pointermove", session.move);
    window.removeEventListener("pointerup", session.end);
    window.removeEventListener("pointercancel", session.end);
    window.removeEventListener("keydown", session.key, true);
    window.removeEventListener("touchmove", session.touchMove);
    session.target.style.pointerEvents = "";
  }

  const clearSessionState = useCallback((session: DragSession) => {
    drag.current = null;
    detach(session);
    overRef.current = null;
    setDraggingId(null);
    setDragKind(null);
    setDragTouch(false);
    setDropStatus(null);
  }, []);

  const cancelDrag = useCallback((onlyKind?: DragSubject["kind"]) => {
    const session = drag.current;
    if (!session) return;
    if (onlyKind && session.drag.kind !== onlyKind) return;
    clearSessionState(session);
    if (session.active) dragClickTarget.current = session.target;
  }, [clearSessionState]);

  function finish(session: DragSession) {
    if (drag.current !== session) return;
    const over = overRef.current;
    clearSessionState(session);
    if (!session.active) return;
    // Only the dragged card's own release click is swallowed. Escape finishes while the button is still down,
    // so the next deliberate pointer gesture clears the suppression instead of a timer that could run too early.
    dragClickTarget.current = session.target;
    if (session.cancelled || (session.touch && !session.moved)) return;
    if (modeRef.current !== "board") return;
    if (session.drag.kind === "task_start" && over === "in_progress") startCbRef.current(session.drag.taskId);
    if (session.drag.kind === "free_archive" && over === "finished" && freeArchiveEnabledRef.current) {
      if (session.touch) touchArchiveCbRef.current(session.drag);
      else archiveCbRef.current(session.drag);
    }
  }

  function updateDrop(x: number, y: number) {
    const hit = document.elementFromPoint(x, y);
    const column = hit instanceof Element ? hit.closest(".board .column") : null;
    const status = column?.getAttribute("data-status") ?? null;
    if (overRef.current === status) return;
    overRef.current = status;
    setDropStatus(status);
  }

  function beginPointerDrag(event: ReactPointerEvent<HTMLElement>, subject: DragSubject) {
    const touch = event.pointerType === "touch";
    if (drag.current) return;
    if (modeRef.current !== "board") return;
    if (touch) {
      if (subject.kind !== "free_archive" || !freeArchiveEnabledRef.current) return;
    } else if (event.pointerType !== "mouse" || event.button !== 0 || window.innerWidth <= 960) {
      return;
    } else if (subject.kind === "free_archive" && !freeArchiveEnabledRef.current) {
      return;
    }
    const target = event.currentTarget;
    const session: DragSession = {
      drag: subject,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      activatedX: event.clientX,
      activatedY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
      moved: false,
      cancelled: false,
      touch,
      timer: null,
      raf: 0,
      target,
      move: () => {},
      end: () => {},
      key: () => {},
      touchMove: () => {},
      scroll: () => {},
    };
    const activate = () => {
      if (drag.current !== session || session.active || session.cancelled) return;
      if (session.timer !== null) {
        window.clearTimeout(session.timer);
        session.timer = null;
      }
      session.active = true;
      session.activatedX = session.lastX;
      session.activatedY = session.lastY;
      // The card stays under the pointer, so hit-testing has to see the column beneath it.
      target.style.pointerEvents = "none";
      setDraggingId(subject.key);
      // Require actual finger movement after touch long-press before revealing drop state,
      // updating the drop target, or auto-scrolling, so stationary/jittery presses stay inert.
      if (!touch) {
        setDragKind(subject.kind);
        setDragTouch(false);
        updateDrop(session.lastX, session.lastY);
      } else {
        session.raf = window.requestAnimationFrame(session.scroll);
      }
    };
    session.scroll = () => {
      if (drag.current !== session || !session.active) return;
      if (touch && !session.moved) {
        session.raf = window.requestAnimationFrame(session.scroll);
        return;
      }
      let scrolled = false;
      const board = target.closest(".board");
      if (board && board.scrollWidth > board.clientWidth) {
        const rect = board.getBoundingClientRect();
        const delta = touchAutoScrollDelta(session.lastX, rect.left, rect.right);
        if (delta !== 0) {
          const before = board.scrollLeft;
          board.scrollLeft = Math.max(0, before + delta);
          if (board.scrollLeft !== before) scrolled = true;
        }
      }
      const scroller = findVerticalScroller(target);
      const rail = document.querySelector(".rail");
      const railTop = rail && window.getComputedStyle(rail).position === "fixed"
        ? rail.getBoundingClientRect().top
        : Infinity;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        const visibleBottom = railTop > rect.top ? Math.min(rect.bottom, railTop) : rect.bottom;
        const deltaY = touchAutoScrollDelta(session.lastY, rect.top, visibleBottom);
        if (deltaY !== 0) {
          const before = scroller.scrollTop;
          scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + deltaY));
          if (scroller.scrollTop !== before) scrolled = true;
        }
      } else {
        const visibleBottom = railTop > 0 ? Math.min(window.innerHeight, railTop) : window.innerHeight;
        const deltaY = touchAutoScrollDelta(session.lastY, 0, visibleBottom);
        if (deltaY !== 0) {
          const before = window.scrollY;
          window.scrollBy(0, deltaY);
          if (window.scrollY !== before) scrolled = true;
        }
      }
      if (scrolled) updateDrop(session.lastX, session.lastY);
      session.raf = window.requestAnimationFrame(session.scroll);
    };
    session.touchMove = (ev) => {
      if (drag.current === session && session.active) ev.preventDefault();
    };
    session.move = (ev) => {
      if (drag.current !== session || ev.pointerId !== session.pointerId) return;
      session.lastX = ev.clientX;
      session.lastY = ev.clientY;
      if (!session.active) {
        const distance = Math.hypot(ev.clientX - session.startX, ev.clientY - session.startY);
        if (touch) {
          if (distance >= TOUCH_CANCEL_PX) finish(session);
          return;
        }
        if (distance < DRAG_THRESHOLD_PX) return;
        activate();
        session.moved = true;
      } else if (touch && !session.moved) {
        const distance = Math.hypot(ev.clientX - session.activatedX, ev.clientY - session.activatedY);
        if (distance < DRAG_THRESHOLD_PX) return;
        session.moved = true;
        setDragKind(subject.kind);
        setDragTouch(true);
      }
      updateDrop(ev.clientX, ev.clientY);
    };
    session.end = (ev) => {
      if (ev.pointerId !== session.pointerId) return;
      if (ev.type === "pointercancel") {
        session.cancelled = true;
      } else if (session.active && session.touch && session.moved && modeRef.current === "board") {
        updateDrop(ev.clientX, ev.clientY);
      }
      finish(session);
    };
    session.key = (ev) => {
      if (ev.key !== "Escape" || drag.current !== session) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      session.cancelled = true;
      finish(session);
    };
    drag.current = session;
    window.addEventListener("pointermove", session.move);
    window.addEventListener("pointerup", session.end);
    window.addEventListener("pointercancel", session.end);
    window.addEventListener("keydown", session.key, true);
    if (touch) {
      // Keep native scrolling until the long-press lifts the card, then suppress it for the rest of the drag.
      window.addEventListener("touchmove", session.touchMove, { passive: false });
      session.timer = window.setTimeout(activate, TOUCH_LONG_PRESS_MS);
    } else {
      try { target.setPointerCapture(event.pointerId); } catch { /* Window listeners still track the gesture. */ }
    }
  }

  useEffect(() => {
    if (mode !== "board") cancelDrag();
    else if (!freeArchiveEnabled) cancelDrag("free_archive");
  }, [mode, freeArchiveEnabled, cancelDrag]);

  useEffect(() => () => {
    dragClickTarget.current = null;
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    detach(session);
  }, []);

  return {
    drag,
    dragClickTarget,
    draggingId,
    dragKind,
    dragTouch,
    dropStatus,
    beginPointerDrag,
    cancelDrag,
  };
}
