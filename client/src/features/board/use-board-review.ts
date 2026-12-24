import { useEffect, useRef, useState } from "react";
import type { MutableRefObject, RefObject } from "react";
import type { TaskDto } from "@shared/dto/task";
import { notify } from "@/components/ui/feedback";
import { createDetailCache } from "@/lib/detail-cache";
import { inboxActionVerb } from "@/lib/inbox-copy";
import {
  INBOX_AFTER_ACTION_KEY,
  INBOX_PREFERENCE_EVENT,
  readInboxAfterAction,
  writeInboxAfterAction,
  type InboxAfterAction,
} from "@/lib/inbox-preference";
import { AUTO_NEXT_ACTION_GUARD_MS } from "@/lib/inbox-session";
import { message, translate } from "@/lib/messages";
import type { View } from "@/lib/page-route";
import type { TaskDetailSnapshot } from "@/views/detail/types";
import {
  applyFreshBoardReview,
  boardReviewNextTarget,
  boardReviewPosition,
  completeBoardReviewItem,
  freezeBoardReview,
  markBoardReviewDeparted,
  reopenBoardReviewTask,
  selectBoardReviewTask,
  type BoardReviewSession,
} from "./review-queue";

export type BoardReviewActionEvent = {
  taskId: string;
  title: string;
  action: string;
  ok: boolean;
  conflict: boolean;
  leftQueue: boolean;
  departed: boolean;
  actedRoundKey?: string;
  settledRoundKey?: string;
};

export type BoardReviewBridge = {
  title: string;
  handled: boolean;
  departed: boolean;
  index: number | null;
  total: number;
  canPrevious: boolean;
  canNext: boolean;
  autoNext: boolean;
  decisionsLocked: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onAutoNextChange: (enabled: boolean) => void;
  onReviewAction: (event: BoardReviewActionEvent) => void;
  readCache: (taskId: string) => TaskDetailSnapshot | null;
  writeCache: (taskId: string, payload: TaskDetailSnapshot) => void;
  onFresh: (taskId: string, payload?: TaskDetailSnapshot, options?: { fromAction?: boolean }) => void;
  onFreshFailed?: (taskId: string) => void;
  onBindLeaveGuard: (guard: (action: () => void) => void) => void;
  resetScroll: () => void;
};

export function useBoardReview({
  view,
  taskId,
  contentRef,
  leaveGuard,
  replaceTaskUrl,
  openFirstTask,
  returnToBoardUrl,
}: {
  view: View;
  taskId: string | null;
  contentRef: RefObject<HTMLDivElement | null>;
  leaveGuard: MutableRefObject<(action: () => void) => void>;
  replaceTaskUrl: (nextTaskId: string) => void;
  openFirstTask: (nextTaskId: string, trigger?: HTMLElement | null) => void;
  returnToBoardUrl: () => void;
}) {
  const [session, setSession] = useState<BoardReviewSession | null>(null);
  const [caughtUp, setCaughtUp] = useState(false);
  const [decisionsLocked, setDecisionsLocked] = useState(false);
  const [afterAction, setAfterAction] = useState<InboxAfterAction>(() => readInboxAfterAction());
  const detailCache = useRef(createDetailCache<TaskDetailSnapshot>(8));
  const sessionRef = useRef<BoardReviewSession | null>(null);
  const caughtUpRef = useRef(false);
  const lockedTask = useRef<string | null>(null);
  const guardTimer = useRef<number | null>(null);
  const replaceTaskUrlRef = useRef(replaceTaskUrl);
  replaceTaskUrlRef.current = replaceTaskUrl;

  function commitSession(next: BoardReviewSession | null) {
    sessionRef.current = next;
    setSession(next);
  }

  function commitCaughtUp(next: boolean) {
    caughtUpRef.current = next;
    setCaughtUp(next);
  }

  function clearDecisionGuard() {
    lockedTask.current = null;
    if (guardTimer.current !== null) window.clearTimeout(guardTimer.current);
    guardTimer.current = null;
    setDecisionsLocked(false);
  }

  function armDecisionGuard(id: string) {
    if (guardTimer.current !== null) window.clearTimeout(guardTimer.current);
    guardTimer.current = null;
    lockedTask.current = id;
    setDecisionsLocked(true);
  }

  useEffect(() => {
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (detail === "stay" || detail === "auto_next") setAfterAction(detail);
      else setAfterAction(readInboxAfterAction());
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === INBOX_AFTER_ACTION_KEY) setAfterAction(readInboxAfterAction());
    };
    window.addEventListener(INBOX_PREFERENCE_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(INBOX_PREFERENCE_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  useEffect(() => () => {
    if (guardTimer.current !== null) window.clearTimeout(guardTimer.current);
  }, []);

  useEffect(() => {
    if (view !== "board") {
      clearDecisionGuard();
      commitCaughtUp(false);
      commitSession(null);
      return;
    }
    if (taskId === null) {
      if (!caughtUpRef.current) {
        clearDecisionGuard();
        commitSession(null);
      }
      return;
    }
    const current = sessionRef.current;
    if (current && current.selectedId !== taskId) {
      clearDecisionGuard();
      commitCaughtUp(false);
      commitSession(null);
    }
  }, [view, taskId]);

  useEffect(() => {
    const onPopState = () => {
      if (caughtUpRef.current) {
        commitCaughtUp(false);
        clearDecisionGuard();
        commitSession(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function clearForNavigation() {
    clearDecisionGuard();
    commitCaughtUp(false);
    commitSession(null);
  }

  function openQueue(
    selectedId: string,
    awaitingTasks: ReadonlyArray<Pick<TaskDto, "id" | "title">>,
    trigger?: HTMLElement | null,
  ) {
    leaveGuard.current(() => {
      clearDecisionGuard();
      commitCaughtUp(false);
      commitSession(freezeBoardReview(awaitingTasks, selectedId));
      openFirstTask(selectedId, trigger);
    });
  }

  function selectTask(nextId: string) {
    leaveGuard.current(() => {
      const current = sessionRef.current;
      if (!current) return;
      clearDecisionGuard();
      commitCaughtUp(false);
      commitSession(selectBoardReviewTask(current, nextId));
      replaceTaskUrlRef.current(nextId);
    });
  }

  function step(delta: number) {
    const current = sessionRef.current;
    if (!current?.selectedId) return;
    if (delta > 0) {
      const target = boardReviewNextTarget(current, current.selectedId);
      if (target) selectTask(target);
      return;
    }
    const index = current.rows.findIndex((row) => row.taskId === current.selectedId);
    const target = index > 0 ? current.rows[index - 1]?.taskId : null;
    if (target) selectTask(target);
  }

  function closeQueue() {
    leaveGuard.current(() => {
      clearForNavigation();
      returnToBoardUrl();
    });
  }

  function returnToBoard() {
    clearForNavigation();
    returnToBoardUrl();
  }

  function setAutoNext(enabled: boolean) {
    const next: InboxAfterAction = enabled ? "auto_next" : "stay";
    writeInboxAfterAction(next);
    setAfterAction(next);
  }

  function readCache(id: string) {
    return detailCache.current.get(id);
  }

  function writeCache(id: string, payload: TaskDetailSnapshot) {
    detailCache.current.set(id, payload);
  }

  function onFresh(id: string, payload?: TaskDetailSnapshot, options?: { fromAction?: boolean }) {
    if (lockedTask.current === id && guardTimer.current === null) {
      guardTimer.current = window.setTimeout(() => {
        if (lockedTask.current !== id) return;
        lockedTask.current = null;
        guardTimer.current = null;
        setDecisionsLocked(false);
      }, AUTO_NEXT_ACTION_GUARD_MS);
    }
    if (options?.fromAction || !payload) return;
    const current = sessionRef.current;
    if (!current) return;
    const next = applyFreshBoardReview(current, id, payload);
    if (next !== current) commitSession(next);
  }

  function onFreshFailed(id: string) {
    if (lockedTask.current !== id) return;
    clearDecisionGuard();
  }

  function onReviewAction(event: BoardReviewActionEvent) {
    const current = sessionRef.current;
    if (!current) return;
    if (!event.ok) {
      if (event.conflict && event.departed) {
        commitSession(markBoardReviewDeparted(current, event.taskId));
      }
      return;
    }
    if (!event.leftQueue) return;
    const source = current.rows.find((row) => row.taskId === event.taskId) ?? {
      taskId: event.taskId,
      title: event.title,
    };
    const mode = readInboxAfterAction();
    const outcome = completeBoardReviewItem(current, event.taskId, mode, {
      handledKey: event.actedRoundKey,
      settledKey: event.settledRoundKey,
    });
    if (mode !== "auto_next") {
      commitSession(outcome.session);
      return;
    }
    const verbKey = inboxActionVerb[event.action] ?? "inboxHandled";
    const notifySettled = () => {
      notify(
        {
          "zh-CN": translate("zh-CN", "inboxSettled", translate("zh-CN", verbKey), event.title),
          en: translate("en", "inboxSettled", translate("en", verbKey), event.title),
        },
        {
          label: message("inboxViewHandled"),
          onClick: () => {
            clearDecisionGuard();
            commitCaughtUp(false);
            commitSession(reopenBoardReviewTask(sessionRef.current ?? outcome.session, {
              taskId: source.taskId,
              title: event.title || source.title,
              handledKey: event.actedRoundKey,
              settledKey: event.settledRoundKey,
            }));
            replaceTaskUrlRef.current(source.taskId);
          },
        },
      );
    };
    commitSession(outcome.session);
    notifySettled();
    if (outcome.nextId) {
      armDecisionGuard(outcome.nextId);
      replaceTaskUrlRef.current(outcome.nextId);
    } else {
      clearDecisionGuard();
      commitCaughtUp(true);
      returnToBoardUrl();
    }
  }

  function resetScroll() {
    contentRef.current?.scrollTo({ top: 0 });
  }

  const active = view === "board" && Boolean(taskId) && session !== null && session.selectedId === taskId;
  const selectedIndex = active && session ? session.rows.findIndex((row) => row.taskId === taskId) : -1;
  const selectedRow = selectedIndex >= 0 && session ? session.rows[selectedIndex]! : null;
  const position = active && session ? boardReviewPosition(session, taskId) : null;
  const nextTarget = active && session ? boardReviewNextTarget(session, taskId) : null;
  const selectionDecisionsLocked = active && decisionsLocked && lockedTask.current === taskId;

  const bridge: BoardReviewBridge | null = active && session && selectedRow ? {
    title: selectedRow.title,
    handled: selectedRow.handled,
    departed: selectedRow.departed,
    index: position?.index ?? null,
    total: position?.total ?? 0,
    canPrevious: selectedIndex > 0,
    canNext: nextTarget !== null,
    autoNext: afterAction === "auto_next",
    decisionsLocked: selectionDecisionsLocked,
    onPrevious: () => step(-1),
    onNext: () => step(1),
    onAutoNextChange: setAutoNext,
    onReviewAction,
    readCache,
    writeCache,
    onFresh,
    onFreshFailed,
    onBindLeaveGuard: (guard) => { leaveGuard.current = guard; },
    resetScroll,
  } : null;

  return {
    session,
    sessionRef,
    caughtUp: view === "board" && caughtUp && !session?.selectedId,
    active,
    bridge,
    openQueue,
    closeQueue,
    returnToBoard,
    clearForNavigation,
  };
}
