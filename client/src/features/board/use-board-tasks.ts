import { useEffect, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import type { TaskDto, TaskListResponseDto, TaskListSort } from "@shared/dto/task";
import { ApiError, api } from "@/lib/api";
import { FINISHED_BOARD_PREVIEW_LIMIT } from "@/lib/finished-lane";
import { errorText } from "@/lib/labels";
import { message, type DisplayText } from "@/lib/messages";
import type { View } from "@/lib/page-route";
import type { BoardStartResult } from "@/views/board";
import { inboxHeadingHash } from "@/features/shell/use-page-route";

const LIST_PAGE_SIZE = 50;
const LIST_MAX_LIMIT = 200;

type TaskQuerySpec = {
  query: string;
  projectId: string;
  status: string;
  onlyWaiting: boolean;
  onlyFinished: boolean;
  priority: string;
  taskTypeId: string;
  mode: "board" | "list";
  sort: "updated" | "priority";
};

function effectiveRequestSort(spec: TaskQuerySpec): TaskListSort {
  if (spec.mode === "board") {
    if (spec.status === "done" || spec.status === "closed" || spec.onlyFinished) return "finished";
    return spec.status ? spec.sort : "updated";
  }
  return spec.onlyFinished && spec.sort === "updated" ? "finished" : spec.sort;
}

function taskListKey(spec: TaskQuerySpec): string {
  const sort = effectiveRequestSort(spec);
  return `${spec.query.trim()}\n${spec.projectId}\n${spec.status}\n${spec.onlyWaiting}\n${spec.onlyFinished}\n${spec.priority}\n${spec.taskTypeId}\n${spec.mode}\n${sort}`;
}

function buildTaskParams(spec: TaskQuerySpec, page?: { limit: number; offset: number }): URLSearchParams {
  const params = new URLSearchParams();
  params.set("summary", "true");
  const trimmed = spec.query.trim();
  if (trimmed) params.set("q", trimmed);
  if (spec.projectId) params.set("projectId", spec.projectId);
  if (spec.status) params.set("status", spec.status);
  if (spec.taskTypeId) params.set("taskTypeId", spec.taskTypeId);
  if (spec.priority) params.set("priority", spec.priority);
  if (spec.onlyWaiting) params.set("workflowState", "waiting_dependencies");
  const sort = effectiveRequestSort(spec);
  if (spec.mode === "board") {
    if (spec.status === "done" || spec.status === "closed") {
      params.set("limit", String(FINISHED_BOARD_PREVIEW_LIMIT));
      params.set("sort", "finished");
    } else if (spec.onlyFinished) {
      params.set("finishedOnly", "true");
      params.set("limit", String(FINISHED_BOARD_PREVIEW_LIMIT));
      params.set("sort", "finished");
    } else if (spec.status) {
      params.set("sort", sort);
    } else {
      params.set("finishedLimit", String(FINISHED_BOARD_PREVIEW_LIMIT));
      params.set("sort", "updated");
    }
    return params;
  }
  if (spec.onlyFinished) params.set("finishedOnly", "true");
  params.set("sort", sort);
  params.set("limit", String(page?.limit ?? LIST_PAGE_SIZE));
  params.set("offset", String(page?.offset ?? 0));
  return params;
}

async function fetchExpandedList(spec: TaskQuerySpec, targetCount: number): Promise<TaskListResponseDto> {
  if (targetCount <= LIST_MAX_LIMIT) {
    return api.request<TaskListResponseDto>(`/api/tasks?${buildTaskParams(spec, { limit: targetCount, offset: 0 }).toString()}`);
  }
  const merged: TaskDto[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let hasMore = false;
  let offset = 0;
  while (offset < targetCount) {
    const chunkLimit = Math.min(LIST_MAX_LIMIT, targetCount - offset);
    const page = await api.request<TaskListResponseDto>(`/api/tasks?${buildTaskParams(spec, { limit: chunkLimit, offset }).toString()}`);
    for (const item of page.tasks) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
    total = page.total;
    hasMore = Boolean(page.hasMore);
    if (!hasMore || page.tasks.length < chunkLimit) break;
    offset += page.tasks.length;
  }
  return { tasks: merged, total, hasMore };
}

function appendUniqueTasks(existing: TaskDto[], incoming: TaskDto[]): TaskDto[] {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map((item) => item.id));
  const out = [...existing];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

type StartHold = { task: TaskDto; minSeq: number };

function mergeStartedTask(listed: TaskDto, started: TaskDto): TaskDto {
  const currentAgent = started.currentAgent !== undefined && started.currentRunId === listed.currentRunId
    ? started.currentAgent
    : null;
  return {
    ...listed,
    ...started,
    projectName: started.projectName || listed.projectName,
    currentStageName: started.currentStageName ?? listed.currentStageName,
    currentStageKind: started.currentStageKind ?? listed.currentStageKind,
    currentStagePosition: started.currentStagePosition ?? listed.currentStagePosition,
    stageCount: started.stageCount ?? listed.stageCount,
    linkCount: started.linkCount ?? listed.linkCount,
    waitingOn: started.waitingOn ?? (started.workflowState === "waiting_dependencies" ? listed.waitingOn : undefined),
    currentAgent,
  };
}

function overlayStartHolds(incoming: TaskDto[], seq: number, holds: Map<string, StartHold>) {
  const drop: string[] = [];
  const seen = new Set(incoming.map((item) => item.id));
  for (const [id, hold] of holds) {
    if (!seen.has(id) && seq >= hold.minSeq) drop.push(id);
  }
  const tasks = incoming.map((item) => {
    const hold = holds.get(item.id);
    if (!hold || seq < hold.minSeq || item.updatedAt < hold.task.updatedAt) {
      if (!hold) return item;
      const merged = mergeStartedTask(item, hold.task);
      if (item.currentRunId !== hold.task.currentRunId) return merged;
      return { ...merged, currentAgent: item.currentAgent ?? null };
    }
    drop.push(item.id);
    return item;
  });
  return { tasks, drop };
}

export function useBoardTasks({
  signedIn,
  onExpired,
  revision,
  setRevision,
  view,
  taskId,
  contentRef,
  searchRef,
  navigate,
  leaveGuard,
  closeSearch,
  clearInbox,
  clearBoardReview,
  writeBoardTaskUrl,
  visible = true,
  sseLive = false,
  refreshTick = 0,
}: {
  signedIn: boolean;
  onExpired: () => void;
  revision: number;
  setRevision: Dispatch<SetStateAction<number>>;
  view: View;
  taskId: string | null;
  contentRef: RefObject<HTMLDivElement | null>;
  searchRef: RefObject<HTMLInputElement | null>;
  navigate: (nextView: View, nextTaskId?: string | null, hash?: string) => void;
  leaveGuard: MutableRefObject<(action: () => void) => void>;
  closeSearch: () => void;
  clearInbox: () => void;
  clearBoardReview?: () => void;
  writeBoardTaskUrl?: (nextTaskId: string | null, mode: "push" | "replace") => void;
  visible?: boolean;
  sseLive?: boolean;
  refreshTick?: number;
}) {
  const [query, setQuery] = useState("");
  const [projectId, setProjectId] = useState("");
  const [status, setStatus] = useState("");
  const [taskTypeId, setTaskTypeId] = useState("");
  const [priority, setPriority] = useState("");
  const [onlyWaiting, setOnlyWaiting] = useState(false);
  const [onlyFinished, setOnlyFinished] = useState(false);
  const [mode, setMode] = useState<"board" | "list">("board");
  const [sort, setSort] = useState<"updated" | "priority">("updated");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [tasksPhase, setTasksPhase] = useState<"loading" | "ready" | "error">("loading");
  const [tasksError, setTasksError] = useState<DisplayText | null>(null);
  const [taskReload, setTaskReload] = useState(0);
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [tasksFor, setTasksFor] = useState("");
  const [totalCount, setTotalCount] = useState<number | undefined>(undefined);
  const [finishedTotal, setFinishedTotal] = useState<number | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const returnFocusTaskRef = useRef<string | null>(null);
  const taskSeq = useRef(0);
  const startHolds = useRef(new Map<string, StartHold>());
  const startHoldDrops = useRef<string[]>([]);
  const startingTasks = useRef(new Set<string>());
  const tasksKeyRef = useRef("");
  const tasksRef = useRef<TaskDto[]>([]);
  tasksRef.current = tasks;
  const loadRef = useRef<(announce: boolean) => void>(() => {});
  const cancelledRef = useRef(false);

  const currentSpec: TaskQuerySpec = {
    query: debouncedQuery,
    projectId,
    status,
    onlyWaiting,
    onlyFinished,
    priority,
    taskTypeId,
    mode,
    sort,
  };
  const currentSpecKey = taskListKey(currentSpec);
  const currentSpecRef = useRef(currentSpec);
  currentSpecRef.current = currentSpec;

  useEffect(() => {
    if (query.trim() === debouncedQuery.trim()) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query), 280);
    return () => window.clearTimeout(timer);
  }, [query, debouncedQuery]);

  const applyResponse = (spec: TaskQuerySpec, key: string, taskData: TaskListResponseDto, seq: number) => {
    tasksKeyRef.current = key;
    setTasks(() => {
      const applied = overlayStartHolds(taskData.tasks, seq, startHolds.current);
      startHoldDrops.current.push(...applied.drop);
      return applied.tasks;
    });
    setTotalCount(taskData.total);
    if (spec.mode === "board") {
      if (taskData.finishedTotal !== undefined) setFinishedTotal(taskData.finishedTotal);
      else if (spec.status === "done" || spec.status === "closed" || spec.onlyFinished) setFinishedTotal(taskData.total ?? taskData.tasks.length);
      else setFinishedTotal(undefined);
      setHasMore(false);
    } else {
      setFinishedTotal(undefined);
      setHasMore(Boolean(taskData.hasMore));
    }
    setLoadingMore(false);
    setTasksFor(key);
    setTasksPhase("ready");
    setTasksError(null);
  };

  useEffect(() => {
    if (!signedIn || view !== "board" || taskId) {
      cancelledRef.current = true;
      loadRef.current = () => {};
      return;
    }
    cancelledRef.current = false;
    const load = (announce: boolean) => {
      const spec = currentSpecRef.current;
      const key = taskListKey(spec);
      const seq = ++taskSeq.current;
      if (announce) setTasksPhase("loading");
      const preserveCount = !announce && spec.mode === "list" && tasksKeyRef.current === key
        ? Math.max(LIST_PAGE_SIZE, Math.ceil(tasksRef.current.length / LIST_PAGE_SIZE) * LIST_PAGE_SIZE)
        : LIST_PAGE_SIZE;
      const request = spec.mode === "list" && preserveCount > LIST_PAGE_SIZE
        ? fetchExpandedList(spec, preserveCount)
        : api.request<TaskListResponseDto>(`/api/tasks?${buildTaskParams(spec).toString()}`);
      request.then((taskData) => {
        if (cancelledRef.current || seq !== taskSeq.current) return;
        applyResponse(spec, key, taskData, seq);
      }).catch((err: unknown) => {
        if (cancelledRef.current || seq !== taskSeq.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setLoadingMore(false);
        setTasksPhase("error");
        setTasksError(errorText(err));
        if (tasksKeyRef.current !== key) {
          tasksKeyRef.current = key;
          setTasks([]);
          setTotalCount(undefined);
          setFinishedTotal(undefined);
          setHasMore(false);
        }
        setTasksFor(key);
      });
    };
    loadRef.current = load;
    load(tasksKeyRef.current !== currentSpecKey);
    return () => {
      cancelledRef.current = true;
    };
  }, [signedIn, onExpired, revision, currentSpecKey, taskReload, view, taskId]);

  const lastRefreshTickRef = useRef(refreshTick);
  useEffect(() => {
    if (refreshTick === lastRefreshTickRef.current) return;
    lastRefreshTickRef.current = refreshTick;
    if (!signedIn || view !== "board" || taskId) return;
    loadRef.current(false);
  }, [refreshTick, signedIn, view, taskId]);

  useEffect(() => {
    if (!signedIn || view !== "board" || taskId || !visible) return;
    const intervalMs = sseLive ? 30_000 : 15_000;
    const timer = window.setInterval(() => loadRef.current(false), intervalMs);
    return () => window.clearInterval(timer);
  }, [signedIn, view, taskId, visible, sseLive]);

  useEffect(() => {
    if (startHoldDrops.current.length === 0) return;
    for (const id of startHoldDrops.current.splice(0)) startHolds.current.delete(id);
  }, [tasks]);

  const alignedSpec: TaskQuerySpec = {
    query,
    projectId,
    status,
    onlyWaiting,
    onlyFinished,
    priority,
    taskTypeId,
    mode,
    sort,
  };
  const taskListAligned = tasksFor === taskListKey(alignedSpec);
  const boardTasks = taskListAligned ? tasks : [];
  const visibleTasks = onlyFinished ? boardTasks.filter((item) => item.status === "done" || item.status === "closed") : boardTasks;
  const boardPhase = taskListAligned ? tasksPhase : "loading";
  const boardError = taskListAligned ? tasksError : null;
  const alignedTotal = taskListAligned ? totalCount : undefined;
  const alignedFinishedTotal = taskListAligned ? finishedTotal : undefined;
  const alignedHasMore = taskListAligned ? hasMore : false;

  useEffect(() => {
    if (taskId) {
      returnFocusTaskRef.current = taskId;
      // On either return path, wait for refreshed results before restoring focus.
      setTasksPhase("loading");
      return;
    }
    if (view !== "board") {
      returnFocusTaskRef.current = null;
      return;
    }
    const id = returnFocusTaskRef.current;
    if (!id || boardPhase === "loading") return;
    returnFocusTaskRef.current = null;
    const item = contentRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`);
    const trigger = taskTriggerRef.current;
    (item ?? (trigger?.isConnected ? trigger : searchRef.current))?.focus();
  }, [view, taskId, boardPhase, contentRef, searchRef]);

  function clearQuery() {
    setQuery("");
    setDebouncedQuery("");
  }

  function clearFilters() {
    clearQuery();
    setProjectId("");
    setStatus("");
    setTaskTypeId("");
    setPriority("");
    setOnlyWaiting(false);
    setOnlyFinished(false);
  }

  function openFilteredStatus(next: string) {
    leaveGuard.current(() => {
      clearInbox();
      clearBoardReview?.();
      clearQuery();
      setProjectId("");
      setTaskTypeId("");
      setPriority("");
      setOnlyWaiting(false);
      setOnlyFinished(false);
      setStatus(next);
      navigate("board");
      closeSearch();
      contentRef.current?.scrollTo({ top: 0 });
    });
  }

  function openProjectOnBoard(id: string) {
    leaveGuard.current(() => {
      clearInbox();
      clearBoardReview?.();
      setProjectId(id);
      navigate("board");
      closeSearch();
      contentRef.current?.scrollTo({ top: 0 });
    });
  }

  function finishOpenTask(id: string, trigger?: HTMLElement | null, options?: { keepReview?: boolean; pushState?: "board-review" }) {
    clearInbox();
    if (!options?.keepReview) clearBoardReview?.();
    const focusTarget = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (focusTarget) taskTriggerRef.current = focusTarget;
    if (options?.pushState === "board-review" && writeBoardTaskUrl) writeBoardTaskUrl(id, "push");
    else navigate("board", id);
    closeSearch();
    contentRef.current?.scrollTo({ top: 0 });
  }

  function openTask(id: string, trigger?: HTMLElement | null) {
    leaveGuard.current(() => finishOpenTask(id, trigger));
  }

  function closeTask() {
    leaveGuard.current(() => navigate("board"));
  }

  function showFinishedHistory() {
    setMode("list");
    setOnlyFinished(status !== "done" && status !== "closed");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function openBacklogProject(targetProjectId: string) {
    setProjectId(targetProjectId);
    setStatus("backlog");
    setOnlyFinished(false);
    setMode("list");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function showBacklogHistory() {
    setStatus("backlog");
    setOnlyFinished(false);
    setMode("list");
    contentRef.current?.scrollTo({ top: 0 });
  }

  function showOnBoard() {
    leaveGuard.current(() => {
      clearBoardReview?.();
      navigate("board");
      closeSearch();
      contentRef.current?.scrollTo({ top: 0 });
    });
  }

  function showSearchOnBoard() {
    leaveGuard.current(() => {
      setProjectId("");
      setStatus("");
      setTaskTypeId("");
      setPriority("");
      setOnlyWaiting(false);
      setOnlyFinished(false);
      clearBoardReview?.();
      navigate("board");
      closeSearch();
      contentRef.current?.scrollTo({ top: 0 });
    });
  }

  function openSearchHit(id: string, trigger?: HTMLElement | null) {
    leaveGuard.current(() => {
      setProjectId("");
      setStatus("");
      setTaskTypeId("");
      setPriority("");
      setOnlyWaiting(false);
      setOnlyFinished(false);
      finishOpenTask(id, trigger);
    });
  }

  function openAttentionInbox() {
    navigate("overview", null, inboxHeadingHash);
    closeSearch();
  }

  function onStatus(next: string) {
    setStatus(next);
    setOnlyFinished(false);
  }

  async function reloadBoardTasks() {
    const spec = currentSpecRef.current;
    const key = taskListKey(spec);
    const seq = ++taskSeq.current;
    const taskData = spec.mode === "list" && tasksRef.current.length > LIST_PAGE_SIZE
      ? await fetchExpandedList(spec, Math.ceil(tasksRef.current.length / LIST_PAGE_SIZE) * LIST_PAGE_SIZE)
      : await api.request<TaskListResponseDto>(`/api/tasks?${buildTaskParams(spec).toString()}`);
    if (seq !== taskSeq.current) return;
    applyResponse(spec, key, taskData, seq);
  }

  async function loadMore() {
    const spec = currentSpecRef.current;
    if (spec.mode !== "list" || !hasMore || loadingMore) return;
    const key = taskListKey(spec);
    const offset = tasksRef.current.length;
    const seq = ++taskSeq.current;
    setLoadingMore(true);
    try {
      const page = await api.request<TaskListResponseDto>(`/api/tasks?${buildTaskParams(spec, { limit: LIST_PAGE_SIZE, offset }).toString()}`);
      if (cancelledRef.current || seq !== taskSeq.current || tasksKeyRef.current !== key) return;
      setTasks((current) => {
        const applied = overlayStartHolds(page.tasks, seq, startHolds.current);
        startHoldDrops.current.push(...applied.drop);
        return appendUniqueTasks(current, applied.tasks);
      });
      setTotalCount(page.total);
      setHasMore(Boolean(page.hasMore));
      setTasksError(null);
      setTasksPhase("ready");
    } catch (err: unknown) {
      if (cancelledRef.current || seq !== taskSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onExpired();
        return;
      }
      setTasksError(errorText(err));
      setTasksPhase("error");
    } finally {
      if (!cancelledRef.current && seq === taskSeq.current) setLoadingMore(false);
    }
  }

  async function startTaskFromBoard(id: string): Promise<BoardStartResult> {
    if (startingTasks.current.has(id)) return { ok: false, status: 0, code: "duplicate", message: message("boardStartStarting") };
    startingTasks.current.add(id);
    try {
      const started = await api.request<{ task: TaskDto }>(`/api/tasks/${id}/start`, { method: "POST", body: "{}" });
      const task = started.task;
      taskSeq.current += 1;
      startHolds.current.set(task.id, { task, minSeq: taskSeq.current + 1 });
      setTasks((current) => current.map((item) => item.id === task.id ? mergeStartedTask(item, task) : item));
      setRevision((value) => value + 1);
      return { ok: true, task };
    } catch (err) {
      if (!(err instanceof ApiError)) return { ok: false, status: 0, code: "network", message: errorText(err) };
      if (err.status === 401) return { ok: false, status: err.status, code: err.code, message: err.displayText };
      let refreshFailed = false;
      if (err.status === 404 || err.status === 409) {
        try {
          taskSeq.current += 1;
          await reloadBoardTasks();
        } catch (refreshErr) {
          if (refreshErr instanceof ApiError && refreshErr.status === 401) {
            return { ok: false, status: refreshErr.status, code: refreshErr.code, message: refreshErr.displayText };
          }
          refreshFailed = true;
        }
      }
      return { ok: false, status: err.status, code: err.code, message: err.displayText, refreshFailed };
    } finally {
      startingTasks.current.delete(id);
    }
  }

  return {
    query,
    setQuery,
    debouncedQuery,
    projectId,
    setProjectId,
    status,
    taskTypeId,
    setTaskTypeId,
    priority,
    onlyWaiting,
    setOnlyWaiting,
    onlyFinished,
    setOnlyFinished,
    mode,
    setMode,
    sort,
    setSort,
    setPriority,
    visibleTasks,
    totalCount: alignedTotal,
    finishedTotal: alignedFinishedTotal,
    hasMore: alignedHasMore,
    loadingMore,
    loadMore,
    boardPhase,
    boardError,
    openTask,
    finishOpenTask,
    closeTask,
    clearQuery,
    clearFilters,
    openFilteredStatus,
    openProjectOnBoard,
    showFinishedHistory,
    openBacklogProject,
    showBacklogHistory,
    showOnBoard,
    showSearchOnBoard,
    openSearchHit,
    openAttentionInbox,
    onStatus,
    setTaskReload,
    startTaskFromBoard,
  };
}
