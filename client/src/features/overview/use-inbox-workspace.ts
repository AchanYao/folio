import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MutableRefObject, RefObject } from "react";
import type { InboxItemDto } from "@shared/dto/inbox";
import { notify } from "@/components/ui/feedback";
import { createDetailCache } from "@/lib/detail-cache";
import { inboxActionVerb } from "@/lib/inbox-copy";
import { readInboxAfterAction } from "@/lib/inbox-preference";
import {
  AUTO_NEXT_ACTION_GUARD_MS,
  applyLiveInbox,
  completeInboxItem,
  freezeInbox,
  inboxItemFingerprint,
  mergeInboxPending,
  reopenInboxTask,
  resortInbox,
  selectInboxTask,
  sortInbox,
  type InboxSession,
  type InboxSort,
} from "@/lib/inbox-session";
import { message, translate } from "@/lib/messages";
import { inboxSelectionFromSearch, type View } from "@/lib/page-route";
import type { TaskDetailSnapshot } from "@/views/detail";

export type InboxWorkspaceModel = {
  wideInbox: boolean;
  inboxSession: InboxSession | null;
  caughtUp: boolean;
  inboxDetailOpen: boolean;
  inboxPanelOpen: boolean;
  selectedIndex: number;
  selectedRow: InboxSession["rows"][number] | null;
  selectedReentryTick: number;
  selectionDecisionsLocked: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  sessionRef: RefObject<InboxSession | null>;
  openInboxTask: (id: string, ordered: InboxItemDto[]) => void;
  closeInbox: () => void;
  stepInbox: (delta: number) => void;
  onInboxSort: (sort: InboxSort) => void;
  onInboxAction: (event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean; actedFingerprint?: string }) => void;
  onInboxRefresh: () => void;
  reopenInboxList: () => void;
  expandInbox: () => void;
  captureInboxScroll: () => void;
  clearForTaskOpen: () => void;
  readDetailCache: (id: string) => TaskDetailSnapshot | null;
  writeDetailCache: (id: string, payload: TaskDetailSnapshot) => void;
  onFreshDetail: (id: string) => void;
  onFreshFailed: (id: string) => void;
  resetPanelScroll: () => void;
};

function useMinWidth(px: number) {
  const [matches, setMatches] = useState(() => window.innerWidth >= px);
  useEffect(() => {
    const sync = () => setMatches(window.innerWidth >= px);
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [px]);
  return matches;
}

export function useInboxWorkspace({
  view,
  locationSearch,
  inbox,
  inboxLoaded,
  contentRef,
  leaveGuard,
  writeInboxUrl,
  finishOpenTask,
}: {
  view: View;
  locationSearch: string;
  inbox: InboxItemDto[];
  inboxLoaded: boolean;
  contentRef: RefObject<HTMLDivElement | null>;
  leaveGuard: MutableRefObject<(action: () => void) => void>;
  writeInboxUrl: (selection: { taskId: string } | { done: true } | null, mode: "push" | "replace") => void;
  finishOpenTask: (id: string) => void;
}): InboxWorkspaceModel {
  const wideInbox = useMinWidth(1180);
  const [inboxSession, setInboxSession] = useState<InboxSession | null>(null);
  const [caughtUp, setCaughtUp] = useState(false);
  const [decisionsLocked, setDecisionsLocked] = useState(false);
  const [selectedReentryTick, setSelectedReentryTick] = useState(0);
  const detailCache = useRef(createDetailCache<TaskDetailSnapshot>(8));
  const sessionRef = useRef<InboxSession | null>(null);
  const lockedTask = useRef<string | null>(null);
  const guardTimer = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listScrollRestore = useRef<number | null>(null);
  const listScrollHandoff = useRef<number | null>(null);
  const inboxLive = useRef(inbox);
  inboxLive.current = inbox;

  function commitSession(next: InboxSession | null) {
    const prev = sessionRef.current;
    sessionRef.current = next;
    setInboxSession(next);
    if (prev && next && prev.selectedId && prev.selectedId === next.selectedId) {
      const prevRow = prev.rows.find((row) => row.item.taskId === prev.selectedId);
      const nextRow = next.rows.find((row) => row.item.taskId === next.selectedId);
      if (prevRow?.handled && nextRow && !nextRow.handled) {
        setSelectedReentryTick((tick) => tick + 1);
      }
    }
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
  function readDetailCache(id: string) {
    return detailCache.current.get(id);
  }
  function writeDetailCache(id: string, payload: TaskDetailSnapshot) {
    detailCache.current.set(id, payload);
  }
  function onFreshDetail(id: string) {
    if (lockedTask.current !== id || guardTimer.current !== null) return;
    guardTimer.current = window.setTimeout(() => {
      if (lockedTask.current !== id) return;
      lockedTask.current = null;
      guardTimer.current = null;
      setDecisionsLocked(false);
    }, AUTO_NEXT_ACTION_GUARD_MS);
  }
  function onFreshFailed(id: string) {
    if (lockedTask.current !== id) return;
    clearDecisionGuard();
  }
  function captureInboxScroll() {
    // Narrow screens scroll `.content` under the full-page detail. `.inbox-master` is not a scroller there, so its scrollTop is always 0.
    if (!wideInbox) {
      listScrollRestore.current = null;
      return;
    }
    const master = document.querySelector(".inbox-master");
    listScrollRestore.current = master instanceof HTMLElement ? master.scrollTop : 0;
  }
  function openInboxTask(id: string, ordered: InboxItemDto[]) {
    if (!sessionRef.current) listScrollHandoff.current = contentRef.current?.scrollTop ?? 0;
    leaveGuard.current(() => {
      clearDecisionGuard();
      setCaughtUp(false);
      const current = sessionRef.current;
      commitSession(current ? selectInboxTask(current, id) : freezeInbox(ordered, inboxLive.current, id));
      writeInboxUrl({ taskId: id }, current ? "replace" : "push");
    });
  }
  function stepInbox(delta: number) {
    const current = sessionRef.current;
    if (!current?.selectedId) return;
    const index = current.rows.findIndex((row) => row.item.taskId === current.selectedId);
    const row = current.rows[index + delta];
    if (!row) return;
    openInboxTask(row.item.taskId, []);
  }
  function closeInbox() {
    captureInboxScroll();
    leaveGuard.current(() => {
      clearDecisionGuard();
      setCaughtUp(false);
      commitSession(null);
      const state = window.history.state as { folio?: string } | null;
      if (state?.folio === "inbox") window.history.back();
      else writeInboxUrl(null, "replace");
    });
  }
  function refreshInboxList() {
    const current = sessionRef.current;
    if (!current) return;
    commitSession(mergeInboxPending(current, inboxLive.current, "priority"));
  }
  function onInboxSort(sort: InboxSort) {
    if (!wideInbox) return;
    const current = sessionRef.current;
    if (!current) return;
    commitSession(resortInbox(current, sort, inboxLive.current));
  }
  function clearForTaskOpen() {
    clearDecisionGuard();
    setCaughtUp(false);
    commitSession(null);
  }
  function reopenInboxList() {
    setCaughtUp(false);
    commitSession(null);
    writeInboxUrl(null, "replace");
  }
  function onInboxRefresh() {
    if (caughtUp && !sessionRef.current?.selectedId) {
      reopenInboxList();
      return;
    }
    refreshInboxList();
  }
  function expandInbox() {
    const id = sessionRef.current?.selectedId;
    if (!id) return;
    leaveGuard.current(() => finishOpenTask(id));
  }
  function onInboxAction(event: { taskId: string; title: string; action: string; ok: boolean; leftInbox: boolean; actedFingerprint?: string }) {
    const current = sessionRef.current;
    if (!current) return;
    const existingRow = current.rows.find((row) => row.item.taskId === event.taskId);
    const actedKey = event.actedFingerprint ?? (existingRow ? inboxItemFingerprint(existingRow.item) : undefined);
    if (
      existingRow
      && actedKey !== undefined
      && !existingRow.departed
      && inboxItemFingerprint(existingRow.item) !== actedKey
    ) {
      return;
    }
    if (!event.ok) {
      if (!event.leftInbox) return;
      commitSession({
        ...current,
        rows: current.rows.map((row) => row.item.taskId === event.taskId ? { ...row, departed: true } : row),
      });
      return;
    }
    if (!event.leftInbox) return;
    const source = existingRow?.item;
    const mode = readInboxAfterAction();
    const outcome = completeInboxItem(current, event.taskId, mode, actedKey);
    commitSession(outcome.session);
    if (mode !== "auto_next") return;
    const verbKey = inboxActionVerb[event.action] ?? "inboxHandled";
    notify({
      "zh-CN": translate("zh-CN", "inboxSettled", translate("zh-CN", verbKey), event.title),
      en: translate("en", "inboxSettled", translate("en", verbKey), event.title),
    }, source ? {
      label: message("inboxViewHandled"),
      onClick: () => {
        clearDecisionGuard();
        setCaughtUp(false);
        const reopened = reopenInboxTask(sessionRef.current ?? outcome.session, source, actedKey);
        commitSession(applyLiveInbox(reopened, inboxLive.current).session);
        writeInboxUrl({ taskId: source.taskId }, "replace");
      },
    } : undefined);
    if (outcome.nextId) {
      armDecisionGuard(outcome.nextId);
      writeInboxUrl({ taskId: outcome.nextId }, "replace");
    } else {
      setCaughtUp(true);
      writeInboxUrl({ done: true }, "replace");
    }
  }
  function resetPanelScroll() {
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }

  useEffect(() => {
    if (view !== "overview") return;
    const selection = inboxSelectionFromSearch(locationSearch);
    if (selection.done) {
      setCaughtUp(true);
      return;
    }
    setCaughtUp(false);
    if (!selection.taskId) {
      commitSession(null);
      return;
    }
    const current = sessionRef.current;
    if (current?.selectedId === selection.taskId) return;
    if (current) {
      commitSession(selectInboxTask(current, selection.taskId));
      return;
    }
    if (!inboxLoaded) return;
    commitSession(freezeInbox(sortInbox(inboxLive.current, "priority"), inboxLive.current, selection.taskId));
  }, [view, locationSearch, inboxLoaded]);

  useEffect(() => {
    if (view !== "overview" || !sessionRef.current) return;
    commitSession(applyLiveInbox(sessionRef.current, inbox).session);
  }, [inbox, view]);

  useLayoutEffect(() => {
    if (inboxSession) {
      if (listScrollHandoff.current === null) return;
      const top = listScrollHandoff.current;
      listScrollHandoff.current = null;
      const master = document.querySelector(".inbox-master");
      if (master instanceof HTMLElement) master.scrollTop = top;
      return;
    }
    if (caughtUp || listScrollRestore.current === null) return;
    const top = listScrollRestore.current;
    listScrollRestore.current = null;
    if (contentRef.current) contentRef.current.scrollTop = top;
  }, [inboxSession, caughtUp, contentRef]);

  const inboxAddress = view === "overview" ? inboxSelectionFromSearch(locationSearch) : { taskId: null, done: false };
  const inboxDetailOpen = view === "overview" && (inboxSession !== null || caughtUp || inboxAddress.done || inboxAddress.taskId !== null);
  const inboxPanelOpen = inboxSession !== null || caughtUp;
  const selectedIndex = inboxSession?.selectedId ? inboxSession.rows.findIndex((row) => row.item.taskId === inboxSession.selectedId) : -1;
  const selectedRow = selectedIndex >= 0 && inboxSession ? inboxSession.rows[selectedIndex] : null;
  const selectionDecisionsLocked = Boolean(inboxSession?.selectedId) && decisionsLocked && lockedTask.current === inboxSession?.selectedId;

  return {
    wideInbox,
    inboxSession,
    caughtUp,
    inboxDetailOpen,
    inboxPanelOpen,
    selectedIndex,
    selectedRow,
    selectedReentryTick,
    selectionDecisionsLocked,
    panelRef,
    sessionRef,
    openInboxTask,
    closeInbox,
    stepInbox,
    onInboxSort,
    onInboxAction,
    onInboxRefresh,
    reopenInboxList,
    expandInbox,
    captureInboxScroll,
    clearForTaskOpen,
    readDetailCache,
    writeDetailCache,
    onFreshDetail,
    onFreshFailed,
    resetPanelScroll,
  };
}
