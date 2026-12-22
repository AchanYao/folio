import { useEffect, useRef, useState } from "react";
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import type { TaskDto } from "@shared/dto/task";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { message, type DisplayText } from "@/lib/messages";
import type { View } from "@/lib/page-route";
import type { BoardStartResult } from "@/views/board";
import { inboxHeadingHash } from "@/features/shell/use-page-route";

function taskListKey(query: string, projectId: string, status: string, onlyWaiting: boolean, priority: string, taskTypeId: string): string {
  return `${query.trim()}\n${projectId}\n${status}\n${onlyWaiting}\n${priority}\n${taskTypeId}`;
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
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const returnFocusTaskRef = useRef<string | null>(null);
  const taskSeq = useRef(0);
  const startHolds = useRef(new Map<string, StartHold>());
  const startHoldDrops = useRef<string[]>([]);
  const startingTasks = useRef(new Set<string>());
  const tasksKeyRef = useRef("");

  useEffect(() => {
    if (query.trim() === debouncedQuery.trim()) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query), 280);
    return () => window.clearTimeout(timer);
  }, [query, debouncedQuery]);

  useEffect(() => {
    if (!signedIn || view !== "board" || taskId) return;
    let stop = false;
    const load = (announce: boolean) => {
      const seq = ++taskSeq.current;
      const key = taskListKey(debouncedQuery, projectId, status, onlyWaiting, priority, taskTypeId);
      if (announce) setTasksPhase("loading");
      const params = new URLSearchParams();
      if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
      if (projectId) params.set("projectId", projectId);
      if (status) params.set("status", status);
      if (taskTypeId) params.set("taskTypeId", taskTypeId);
      if (priority) params.set("priority", priority);
      if (onlyWaiting) params.set("workflowState", "waiting_dependencies");
      api.request<{ tasks: TaskDto[] }>(`/api/tasks?${params.toString()}`).then((taskData) => {
        if (stop || seq !== taskSeq.current) return;
        tasksKeyRef.current = key;
        setTasks(() => {
          const applied = overlayStartHolds(taskData.tasks, seq, startHolds.current);
          startHoldDrops.current.push(...applied.drop);
          return applied.tasks;
        });
        setTasksFor(key);
        setTasksPhase("ready");
        setTasksError(null);
      }).catch((err: unknown) => {
        if (stop || seq !== taskSeq.current) return;
        if (err instanceof ApiError && err.status === 401) {
          onExpired();
          return;
        }
        setTasksPhase("error");
        setTasksError(errorText(err));
        if (tasksKeyRef.current !== key) {
          tasksKeyRef.current = key;
          setTasks([]);
        }
        setTasksFor(key);
      });
    };
    load(true);
    const timer = window.setInterval(() => load(false), 5000);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [signedIn, onExpired, revision, debouncedQuery, projectId, status, taskTypeId, priority, onlyWaiting, taskReload, view, taskId]);

  useEffect(() => {
    if (startHoldDrops.current.length === 0) return;
    for (const id of startHoldDrops.current.splice(0)) startHolds.current.delete(id);
  }, [tasks]);

  const taskListAligned = tasksFor === taskListKey(query, projectId, status, onlyWaiting, priority, taskTypeId);
  const boardTasks = taskListAligned ? tasks : [];
  const visibleTasks = onlyFinished ? boardTasks.filter((item) => item.status === "done" || item.status === "closed") : boardTasks;
  const boardPhase = taskListAligned ? tasksPhase : "loading";
  const boardError = taskListAligned ? tasksError : null;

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
    const seq = ++taskSeq.current;
    const key = taskListKey(debouncedQuery, projectId, status, onlyWaiting, priority, taskTypeId);
    const params = new URLSearchParams();
    if (debouncedQuery.trim()) params.set("q", debouncedQuery.trim());
    if (projectId) params.set("projectId", projectId);
    if (status) params.set("status", status);
    if (taskTypeId) params.set("taskTypeId", taskTypeId);
    if (priority) params.set("priority", priority);
    if (onlyWaiting) params.set("workflowState", "waiting_dependencies");
    const taskData = await api.request<{ tasks: TaskDto[] }>(`/api/tasks?${params.toString()}`);
    if (seq !== taskSeq.current) return;
    tasksKeyRef.current = key;
    setTasks(() => {
      const applied = overlayStartHolds(taskData.tasks, seq, startHolds.current);
      startHoldDrops.current.push(...applied.drop);
      return applied.tasks;
    });
    setTasksFor(key);
    setTasksPhase("ready");
    setTasksError(null);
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
