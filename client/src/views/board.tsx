import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { display, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { TASK_PRIORITIES, isTaskStatus } from "@shared/vocab";
import type { ConnectionDto } from "@shared/dto/connection";
import { compareTaskPriority, type ProjectDto, type TaskDto, type TaskTypeDto } from "@shared/dto/task";
import { TASK_TYPE_NONE_FILTER } from "@shared/task-types";
import { Button } from "@/components/ui/button";
import { PriorityMark, PrioritySlot } from "@/components/priority-mark";
import { formatWhen } from "@/lib/format";
import { compareFinishedDesc, FINISHED_BOARD_PREVIEW_LIMIT } from "@/lib/finished-lane";
import { partitionBacklogBoard, type BacklogBoardEntry } from "@/lib/backlog-lane";
import { taskPriorityLabel, taskStatusHint, taskStatusLabel, taskTypeLabel, taskTypeOptionLabel, workflowLabel } from "@/lib/labels";
import { BoardToolbar } from "@/features/board/board-toolbar";
import { projectFreeSessions, type BoardFreeSession } from "@/features/board/free-sessions";
import { archiveNoticeFor, noticeFor, type BoardStartResult, type StartNotice } from "@/features/board/board-notices";
import { findVerticalScroller, TOUCH_CANCEL_PX, TOUCH_LONG_PRESS_MS, touchAutoScrollDelta } from "@/features/board/touch-autoscroll";
import type { BoardArchiveResult } from "@/features/board/use-free-session-archive";
import { BacklogGroupCard } from "./board-backlog-group";
import { FreeSessionCard, FreeSessionRow } from "./board-free-session";
import { TaskAgentRow, TaskMarks, triggeredFromLink } from "./board-task-marks";

export type { BoardStartResult } from "@/features/board/board-notices";

const ACTIVE_BOARD_STATUSES = ["backlog", "in_progress", "blocked", "awaiting_review"] as const;
const DRAG_THRESHOLD_PX = 5;

type DragSubject =
  | { kind: "task_start"; key: string; taskId: string }
  | { kind: "free_archive"; key: string; connectionId: string; agentId: string; title: string };

type DragSession = {
  drag: DragSubject;
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  active: boolean;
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

function canDragStart(task: TaskDto, pending: ReadonlySet<string>, enabled: boolean) {
  return enabled && task.status === "backlog" && task.workflowState === "idle" && !pending.has(task.id);
}

function freeSessionKey(session: Pick<BoardFreeSession, "connectionId" | "id">): string {
  return `${session.connectionId}:${session.id}`;
}

export function Board({
  tasks,
  totalCount,
  finishedTotal,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  projects,
  taskTypes = [],
  projectId,
  status,
  taskTypeId = "",
  onlyWaiting,
  onlyFinished,
  priority = "",
  inboxCount,
  query,
  mode,
  sort: controlledSort,
  onSort: controlledOnSort,
  activeId,
  phase,
  error,
  onProject,
  onStatus,
  onTaskType = () => {},
  onOnlyWaiting,
  onOnlyFinished,
  onPriority = () => {},
  onOpenInbox,
  onMode,
  onFinishedHistory,
  onOpenBacklogProject = () => {},
  onBacklogHistory = () => {},
  onOpen,
  onOpenAwaiting,
  onClearQuery,
  onClearFilters,
  onRetry,
  onStartTask,
  onArchiveFreeSession,
  onRetryConnections,
  connections = [],
  showFreeSessions = false,
}: {
  tasks: TaskDto[];
  totalCount?: number;
  finishedTotal?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  projects: ProjectDto[];
  taskTypes?: TaskTypeDto[];
  connections?: ConnectionDto[];
  showFreeSessions?: boolean;
  projectId: string;
  status: string;
  taskTypeId?: string;
  onlyWaiting: boolean;
  onlyFinished: boolean;
  priority?: string;
  inboxCount: number;
  query: string;
  mode: "board" | "list";
  sort?: "updated" | "priority";
  onSort?: (sort: "updated" | "priority") => void;
  activeId: string | null;
  phase: "loading" | "ready" | "error";
  error: DisplayText | null;
  onProject: (id: string) => void;
  onStatus: (status: string) => void;
  onTaskType?: (id: string) => void;
  onOnlyWaiting: (waiting: boolean) => void;
  onOnlyFinished: (finished: boolean) => void;
  onPriority?: (priority: string) => void;
  onOpenInbox: () => void;
  onMode: (mode: "board" | "list") => void;
  onFinishedHistory: () => void;
  onOpenBacklogProject?: (projectId: string) => void;
  onBacklogHistory?: () => void;
  onOpen: (id: string, trigger?: HTMLElement | null) => void;
  onOpenAwaiting?: (id: string, orderedAwaiting: TaskDto[], trigger?: HTMLElement | null) => void;
  onClearQuery: () => void;
  onClearFilters: () => void;
  onRetry: () => void;
  onStartTask?: (taskId: string) => Promise<BoardStartResult>;
  onArchiveFreeSession?: (connectionId: string, agentId: string, title: string) => Promise<BoardArchiveResult>;
  onRetryConnections?: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const listStale = Boolean(error) && tasks.length > 0;
  const listModeButton = useRef<HTMLButtonElement>(null);
  const drag = useRef<DragSession | null>(null);
  const overRef = useRef<string | null>(null);
  const dragClickTarget = useRef<HTMLElement | null>(null);
  const startRef = useRef(onStartTask);
  const archiveRef = useRef(onArchiveFreeSession);
  const pendingRef = useRef(new Set<string>());
  const pendingFreeRef = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [archivingKeys, setArchivingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragKind, setDragKind] = useState<DragSubject["kind"] | null>(null);
  const [dropStatus, setDropStatus] = useState<string | null>(null);
  const [notice, setNotice] = useState<StartNotice | null>(null);
  const [localSort, setLocalSort] = useState<"updated" | "priority">("updated");
  const sort = controlledSort ?? localSort;
  const setSort = controlledOnSort ?? setLocalSort;
  function openBoardItem(task: TaskDto, trigger?: HTMLElement | null) {
    if (task.status === "awaiting_review" && onOpenAwaiting) {
      const awaiting = tasks.filter((item) => item.status === "awaiting_review");
      const ordered = sort === "priority" ? [...awaiting].sort(compareTaskPriority) : awaiting;
      onOpenAwaiting(task.id, ordered, trigger);
      return;
    }
    onOpen(task.id, trigger);
  }
  startRef.current = onStartTask;
  archiveRef.current = onArchiveFreeSession;
  const selectedProject = projects.find((project) => project.id === projectId);
  const projectName = selectedProject
    ? (selectedProject.archivedAt ? `${selectedProject.name}${t("archivedProjectMark")}` : selectedProject.name)
    : undefined;
  const selectedType = taskTypeId && taskTypeId !== TASK_TYPE_NONE_FILTER
    ? taskTypes.find((item) => item.id === taskTypeId) ?? null
    : null;
  const taskTypeFilterLabel = !taskTypeId
    ? null
    : taskTypeId === TASK_TYPE_NONE_FILTER
      ? t("taskTypeNone")
      : selectedType
        ? taskTypeOptionLabel(selectedType, language)
        : taskTypeId;
  const priorityLabel = TASK_PRIORITIES.find((item) => item === priority);
  const filters = [
    query.trim() ? { id: "q", label: t("search", query.trim()), clear: onClearQuery } : null,
    projectId ? { id: "project", label: projectName ?? t("project"), clear: () => onProject("") } : null,
    status ? { id: "status", label: isTaskStatus(status) ? taskStatusLabel(status, language) : status, clear: () => onStatus("") } : null,
    taskTypeFilterLabel ? { id: "taskType", label: taskTypeFilterLabel, clear: () => onTaskType("") } : null,
    priorityLabel ? { id: "priority", label: taskPriorityLabel(priorityLabel, language), clear: () => onPriority("") } : null,
    onlyWaiting ? { id: "waiting", label: workflowLabel("waiting_dependencies", language), clear: () => onOnlyWaiting(false) } : null,
    onlyFinished ? { id: "finished", label: t("finishedLane"), clear: () => onOnlyFinished(false) } : null,
  ].filter((item): item is { id: string; label: string; clear: () => void } => item !== null);
  const filtered = filters.length > 0;
  const updating = phase === "loading" && tasks.length > 0;
  const freeSessions = projectFreeSessions({
    connections, projects, enabled: showFreeSessions,
    filters: { projectId, status, priority, taskTypeId, onlyWaiting, onlyFinished, query },
  });
  const hasBoardContent = tasks.length > 0 || freeSessions.length > 0;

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

  function finish(session: DragSession) {
    if (drag.current !== session) return;
    drag.current = null;
    detach(session);
    const over = overRef.current;
    overRef.current = null;
    setDraggingId(null);
    setDragKind(null);
    setDropStatus(null);
    if (!session.active) return;
    // Only the dragged card's own release click is swallowed. Escape finishes while the button is still down,
    // so the next deliberate pointer gesture clears the suppression instead of a timer that could run too early.
    dragClickTarget.current = session.target;
    if (session.cancelled) return;
    if (session.drag.kind === "task_start" && over === "in_progress") void beginStart(session.drag.taskId);
    if (session.drag.kind === "free_archive" && over === "finished") void beginArchiveFreeSession(session.drag);
  }

  async function beginStart(taskId: string) {
    const start = startRef.current;
    if (!start || pendingRef.current.has(taskId)) return;
    pendingRef.current.add(taskId);
    setPendingIds(new Set(pendingRef.current));
    try {
      setNotice(noticeFor(await start(taskId), taskId));
    } finally {
      pendingRef.current.delete(taskId);
      setPendingIds(new Set(pendingRef.current));
    }
  }

  async function beginArchiveFreeSession(drag: Extract<DragSubject, { kind: "free_archive" }>) {
    const archive = archiveRef.current;
    const key = `${drag.connectionId}:${drag.agentId}`;
    if (!archive || pendingFreeRef.current.has(key)) return;
    pendingFreeRef.current.add(key);
    setArchivingKeys(new Set(pendingFreeRef.current));
    try {
      setNotice(archiveNoticeFor(await archive(drag.connectionId, drag.agentId, drag.title), drag.title));
    } finally {
      pendingFreeRef.current.delete(key);
      setArchivingKeys(new Set(pendingFreeRef.current));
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
    if (touch) {
      if (subject.kind !== "free_archive") return;
    } else if (event.pointerType !== "mouse" || event.button !== 0 || window.innerWidth <= 960) {
      return;
    }
    const target = event.currentTarget;
    const session: DragSession = {
      drag: subject,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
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
      // The card stays under the pointer, so hit-testing has to see the column beneath it.
      target.style.pointerEvents = "none";
      setDraggingId(subject.key);
      setDragKind(subject.kind);
      updateDrop(session.lastX, session.lastY);
      const board = target.closest(".board");
      const canAutoScroll = (board ? board.scrollWidth > board.clientWidth : false)
        || findVerticalScroller(target) !== null
        || document.documentElement.scrollHeight > window.innerHeight;
      if (touch && canAutoScroll) session.raf = window.requestAnimationFrame(session.scroll);
    };
    session.scroll = () => {
      if (drag.current !== session || !session.active) return;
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
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        const deltaY = touchAutoScrollDelta(session.lastY, rect.top, rect.bottom);
        if (deltaY !== 0) {
          const before = scroller.scrollTop;
          scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, before + deltaY));
          if (scroller.scrollTop !== before) scrolled = true;
        }
      } else {
        const deltaY = touchAutoScrollDelta(session.lastY, 0, window.innerHeight);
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
      }
      updateDrop(ev.clientX, ev.clientY);
    };
    session.end = (ev) => {
      if (ev.pointerId !== session.pointerId) return;
      if (ev.type === "pointercancel") session.cancelled = true;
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

  function onCardPointerDown(event: ReactPointerEvent<HTMLButtonElement>, task: TaskDto) {
    if (!canDragStart(task, pendingRef.current, Boolean(startRef.current))) return;
    beginPointerDrag(event, { kind: "task_start", key: task.id, taskId: task.id });
  }

  function onFreeSessionPointerDown(event: ReactPointerEvent<HTMLElement>, session: BoardFreeSession) {
    if (mode !== "board" || !session.archivable || !archiveRef.current) return;
    const key = freeSessionKey(session);
    if (pendingFreeRef.current.has(key)) return;
    beginPointerDrag(event, {
      kind: "free_archive", key: `free:${key}`,
      connectionId: session.connectionId, agentId: session.id, title: session.title,
    });
  }

  useEffect(() => () => {
    dragClickTarget.current = null;
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    detach(session);
  }, []);

  return (
    <div className={mode === "list" ? "page-wrap wide" : "page-wrap lanes"}>
      <header className="page-head">
        <div>
          <h2>{t("tasks")}</h2>
        </div>
        <div className="seg" role="group" aria-label={t("taskView")}>
          <button type="button" aria-pressed={mode === "board"} onClick={() => onMode("board")}>{t("board")}</button>
          <button ref={listModeButton} type="button" aria-pressed={mode === "list"} onClick={() => onMode("list")}>{t("list")}</button>
        </div>
      </header>
      <BoardToolbar
        projects={projects}
        taskTypes={taskTypes}
        projectId={projectId}
        status={status}
        taskTypeId={taskTypeId}
        priority={priority}
        onlyWaiting={onlyWaiting}
        inboxCount={inboxCount}
        sort={sort}
        onProject={onProject}
        onStatus={onStatus}
        onTaskType={onTaskType}
        onPriority={onPriority}
        onOnlyWaiting={onOnlyWaiting}
        onOpenInbox={onOpenInbox}
        onSort={setSort}
      />
      <div className="filter-bar">
        <p className="tiny" role="status">{updating ? t("updating") : phase === "loading" ? t("loadingTasks") : t("taskCount", totalCount ?? tasks.length)}</p>
        {filters.map((filter) => (
          <button key={filter.id} type="button" className="chip chip-remove" onClick={filter.clear} aria-label={t("removeFilter", filter.label)}>
            {filter.label}
            <span aria-hidden="true">×</span>
          </button>
        ))}
        {filters.length > 1 || onlyWaiting || onlyFinished ? <button type="button" className="linkish" onClick={onClearFilters}>{t("clearFilters")}</button> : null}
      </div>
      {error && tasks.length > 0 ? (
        <p className="note bad">{display(error, language)} <button type="button" className="linkish" onClick={onRetry}>{t("retry")}</button></p>
      ) : null}
      {notice ? (
        <div className={`note board-start-note${notice.tone === "bad" ? " bad" : notice.tone === "ok" ? " ok" : ""}`} role={notice.tone === "bad" ? "alert" : "status"}>
          <p>{display(notice.text, language)}</p>
          {notice.action === "template" && notice.taskId ? (
            <button type="button" className="linkish" onClick={() => onOpen(notice.taskId!)}>{t("boardStartChooseTemplate")}</button>
          ) : null}
          {notice.action === "details" && notice.taskId ? (
            <button type="button" className="linkish" onClick={() => onOpen(notice.taskId!)}>{t("boardStartOpenDetails")}</button>
          ) : null}
          {notice.refreshFailed ? (
            <button type="button" className="linkish" onClick={() => {
              if (notice.retry === "connections" && onRetryConnections) onRetryConnections();
              else onRetry();
            }}>{t("retry")}</button>
          ) : null}
          <button type="button" className="linkish" onClick={() => setNotice(null)}>{t("boardStartDismiss")}</button>
        </div>
      ) : null}
      {!hasBoardContent ? (
        <div className="empty">
          {phase === "error" ? (
            <>
              <h2>{t("couldNotLoadTasks")}</h2>
              <p>{error ? display(error, language) : t("theListRequestFailed")}</p>
              <Button type="button" variant="outline" onClick={onRetry}>{t("retry")}</Button>
            </>
          ) : phase === "loading" ? (
            <>
              <h2>{t("loadingTasks")}</h2>
              <p>{t("filterAndSearchResultsAppear")}</p>
            </>
          ) : filtered ? (
            <>
              <h2>{t("noMatchingTasks")}</h2>
              <p>{t("noResultsMatchTheseFilters")}</p>
              <Button type="button" variant="outline" onClick={onClearFilters}>{t("clearFilters")}</Button>
            </>
          ) : (
            <>
              <h2>{t("noTasksInThisView")}</h2>
              <p>{t("changeTheFiltersOrCreate")}</p>
            </>
          )}
        </div>
      ) : mode === "list" ? (
        <div className="table-wrap">
          <table className="list task-list">
            <thead>
              <tr>
                <th>{t("status")}</th>
                <th>{t("tasks")}</th>
                <th>{t("nextStep")}</th>
                <th>{t("updated")}</th>
              </tr>
            </thead>
            <tbody>
              {(sort === "priority" ? [...tasks].sort(compareTaskPriority) : tasks).map((task) => (
                <tr
                  key={task.id}
                  data-active={task.id === activeId}
                  data-task-id={task.id}
                  tabIndex={0}
                  aria-label={task.title}
                  onClick={(event) => {
                    if (triggeredFromLink(event)) return;
                    openBoardItem(task, event.currentTarget);
                  }}
                  onKeyDown={(event) => {
                    if (triggeredFromLink(event)) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    openBoardItem(task, event.currentTarget);
                  }}
                >
                  <td><span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span></td>
                  <td>
                    <div className="task-row-title">
                      <PrioritySlot priority={task.priority ?? "none"} />
                      <div className="row-title">{task.title}</div>
                    </div>
                    <TaskMarks task={task} project listStale={listStale} />
                    {task.currentAgent ? <TaskAgentRow agent={task.currentAgent} listStale={listStale} /> : null}
                  </td>
                  <td>{task.nextAction || "—"}</td>
                  <td>{formatWhen(task.updatedAt, language)}</td>
                </tr>
              ))}
              {freeSessions.map((session) => <FreeSessionRow key={`free:${freeSessionKey(session)}`} session={session} />)}
            </tbody>
          </table>
          {hasMore && onLoadMore ? (
            <div className="list-load-more">
              <Button type="button" variant="outline" disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? t("loadingMoreTasks") : t("loadMoreTasks", tasks.length, totalCount ?? tasks.length)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="board" aria-busy={phase === "loading"} data-dragging={draggingId ? "true" : undefined}>
          {ACTIVE_BOARD_STATUSES.map((column) => {
            const items = tasks.filter((task) => task.status === column);
            const ordered = sort === "priority" ? [...items].sort(compareTaskPriority) : items;
            if (column === "backlog") {
              const folded = partitionBacklogBoard(ordered, { singleProject: Boolean(projectId) });
              return lane(column, taskStatusLabel(column, language), taskStatusHint(column, language), ordered, folded.entries, false, folded.hiddenCount, () => {
                onBacklogHistory();
                listModeButton.current?.focus({ preventScroll: true });
              });
            }
            return lane(column, taskStatusLabel(column, language), taskStatusHint(column, language), ordered, ordered.map((task) => ({ kind: "task", task })), false, 0);
          })}
          {finishedColumn()}
        </div>
      )}
    </div>
  );

  function finishedColumn() {
    const finished = tasks.filter((task) => task.status === "done" || task.status === "closed").sort(compareFinishedDesc);
    const preview = finished.slice(0, FINISHED_BOARD_PREVIEW_LIMIT);
    const laneCount = finishedTotal !== undefined ? finishedTotal : finished.length;
    const hiddenCount = Math.max(0, laneCount - preview.length);
    return lane("finished", t("finishedLane"), t("finishedLaneHint"), finished, preview.map((task) => ({ kind: "task", task })), true, hiddenCount, () => {
      onFinishedHistory();
      listModeButton.current?.focus({ preventScroll: true });
    }, laneCount);
  }

  function lane(key: string, label: string, hint: string, items: TaskDto[], entries: BacklogBoardEntry[], outcome: boolean, hiddenCount: number, onViewAll?: () => void, headerCountOverride?: number) {
    const free = freeSessions.filter((session) => session.column === key);
    const dropTarget = dragKind === "task_start" ? key === "in_progress" : dragKind === "free_archive" ? key === "finished" : false;
    return (
      <section
        key={key}
        className="column"
        data-status={key}
        data-drop-target={dropTarget ? "true" : undefined}
        data-drop-active={dropTarget && dropStatus === key ? "true" : undefined}
        aria-label={label}
      >
        <header>
          <strong>{label}</strong>
          <span>{(headerCountOverride ?? items.length) + free.length}</span>
        </header>
        <p className="tiny">{hint}</p>
        <div className="cards">
          {dropTarget ? <p className="drop-hint">{t(dragKind === "free_archive" ? "boardDropToArchiveFreeSession" : "boardDropToStart")}</p> : null}
          {items.length === 0 && free.length === 0 ? <p className="column-empty">{t("noTasks")}</p> : null}
          {entries.map((entry) => {
            if (entry.kind === "project_group") {
              return (
                <BacklogGroupCard key={`group:${entry.projectId}`} entry={entry} onOpen={(targetProjectId) => {
                  onOpenBacklogProject(targetProjectId);
                  listModeButton.current?.focus({ preventScroll: true });
                }} />
              );
            }
            const task = entry.task;
            return (
            <div
              key={task.id}
              className="task-card-shell"
              data-active={task.id === activeId}
              data-dragging={draggingId === task.id ? "true" : undefined}
              data-starting={pendingIds.has(task.id) ? "true" : undefined}
            >
              <button
                type="button"
                className="task-card"
                data-active={task.id === activeId}
                data-task-id={task.id}
                data-dragging={draggingId === task.id ? "true" : undefined}
                data-starting={pendingIds.has(task.id) ? "true" : undefined}
                aria-busy={pendingIds.has(task.id) || undefined}
                onPointerDown={(event) => {
                  if (dragClickTarget.current === event.currentTarget) dragClickTarget.current = null;
                  if (canDragStart(task, pendingIds, Boolean(onStartTask))) onCardPointerDown(event, task);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") dragClickTarget.current = null;
                }}
                onClick={(event) => {
                  if (dragClickTarget.current === event.currentTarget) {
                    dragClickTarget.current = null;
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                  }
                  openBoardItem(task, event.currentTarget);
                }}
              >
                <div className="task-card-top">
                  <span className="task-card-lead">
                    <span className="tiny task-card-project">{task.projectName}</span>
                    {task.taskType ? (
                      <>
                        <span className="tiny task-card-sep" aria-hidden="true">·</span>
                        <span className="tiny task-card-type">{taskTypeLabel(task.taskType, language)}</span>
                      </>
                    ) : null}
                    {task.priority && task.priority !== "none" ? <PriorityMark priority={task.priority} /> : null}
                  </span>
                  {outcome ? <span className="chip task-outcome" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span> : null}
                </div>
                <h3 title={task.title}>{task.title}</h3>
                {pendingIds.has(task.id) ? <p className="tiny">{t("boardStartStarting")}</p> : null}
                <TaskMarks task={task} listStale={listStale} board finished={outcome} />
              </button>
              {task.currentAgent ? <TaskAgentRow agent={task.currentAgent} listStale={listStale} /> : null}
            </div>
            );
          })}
          {free.map((session) => {
            const key = freeSessionKey(session);
            const archiving = archivingKeys.has(key);
            const canDragArchive = session.archivable && !archiving;
            return (
              <FreeSessionCard
                key={`free:${key}`}
                session={session}
                archiving={archiving}
                dragging={draggingId === `free:${key}`}
                onPointerDown={(event) => {
                  if (dragClickTarget.current === event.currentTarget) dragClickTarget.current = null;
                  if (canDragArchive) onFreeSessionPointerDown(event, session);
                }}
                onClick={(event) => {
                  if (dragClickTarget.current === event.currentTarget) {
                    dragClickTarget.current = null;
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") dragClickTarget.current = null;
                }}
                onDragStart={(event) => {
                  if (canDragArchive) event.preventDefault();
                }}
                onContextMenu={(event) => {
                  if (drag.current) event.preventDefault();
                }}
              />
            );
          })}
          {hiddenCount > 0 && onViewAll ? (
            <Button type="button" variant="outline" className="done-history h-auto min-h-8 min-w-0 whitespace-normal px-2 py-1.5 text-xs"
              onClick={onViewAll}>{t("viewAllDone", hiddenCount)}</Button>
          ) : null}
        </div>
      </section>
    );
  }
}
