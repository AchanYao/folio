import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CloseTaskResult } from "@shared/dto/task";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { TaskStageDto } from "@shared/dto/workflow";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { newIdempotencyKey } from "@/lib/format";
import { INBOX_LEAVING_ACTIONS, inboxItemFingerprint } from "@/lib/inbox-session";
import { display, message, type DisplayText } from "@/lib/messages";
import { errorText } from "@/lib/labels";
import { isAutoClosingFinalAgent, workflowNotices } from "./workflow-rules";
import { boardReviewRoundKey } from "@/features/board/review-queue";
import type { BoardReviewBridge } from "@/features/board/use-board-review";
import type { ClosePreview } from "./close-task";
import type { DetailPayload, InboxDetailBridge, RejectDraft, Tab } from "./types";

type PendingLockToken = { visit: number; opId: number };

function useOwnedPending(activeVisit: number) {
  const nextOpIdRef = useRef(0);
  const ownerRef = useRef<PendingLockToken | null>(null);
  const [pendingVisit, setPendingVisit] = useState<number | null>(null);
  const begin = useCallback((visit: number): PendingLockToken | null => {
    if (ownerRef.current?.visit === visit) return null;
    const token: PendingLockToken = { visit, opId: ++nextOpIdRef.current };
    ownerRef.current = token;
    setPendingVisit(visit);
    return token;
  }, []);
  const end = useCallback((token: PendingLockToken) => {
    if (ownerRef.current?.opId === token.opId) {
      ownerRef.current = null;
      setPendingVisit(null);
    }
  }, []);
  const reset = useCallback(() => {
    ownerRef.current = null;
    setPendingVisit(null);
  }, []);
  return { pending: pendingVisit === activeVisit, begin, end, reset };
}
export function useTaskDetail({
  taskId,
  revision,
  inbox,
  reviewQueue = null,
  onBindLeaveGuard,
  onChanged,
  visible = true,
  sseLive = false,
  refreshTick = 0,
}: {
  taskId: string;
  revision: number;
  inbox: InboxDetailBridge | null;
  reviewQueue?: BoardReviewBridge | null;
  onBindLeaveGuard?: (guard: (action: () => void) => void) => void;
  onChanged: () => void;
  visible?: boolean;
  sseLive?: boolean;
  refreshTick?: number;
}) {
  const [data, setData] = useState<DetailPayload | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [tab, setTab] = useState<Tab>("activity");
  const [posting, setPosting] = useState(false);
  const [summary, setSummary] = useState("");
  const [handoffStageId, setHandoffStageId] = useState<string | null>(null);
  const pendingHandoff = useRef<string | null>(null);
  const [rejectDraft, setRejectDraft] = useState<RejectDraft | "stale" | null>(null);
  const [targetStageId, setTargetStageId] = useState("");
  const [idempotencyKey] = useState(newIdempotencyKey);
  const fetchSeq = useRef(0);
  const refreshAbort = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const activeTaskIdRef = useRef(taskId);
  const visitRef = useRef(0);
  if (activeTaskIdRef.current !== taskId) {
    activeTaskIdRef.current = taskId;
    visitRef.current += 1;
    refreshAbort.current?.abort();
    refreshAbort.current = null;
    fetchSeq.current += 1;
  }
  const renderVisit = visitRef.current;
  const isCurrentVisit = useCallback(
    (expectedTaskId: string, expectedVisit: number) =>
      mountedRef.current && activeTaskIdRef.current === expectedTaskId && visitRef.current === expectedVisit,
    [],
  );
  const inboxRef = useRef(inbox);
  inboxRef.current = inbox;
  const reviewRef = useRef(reviewQueue);
  reviewRef.current = inbox ? null : reviewQueue;
  const queue = inbox ?? reviewQueue;
  const loadedFor = useRef<string | null>(null);
  const embedRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
  const leaveReturnFocusRef = useRef<HTMLElement | null>(null);
  const draftRef = useRef(rejectDraft);
  draftRef.current = rejectDraft;
  const summaryRef = useRef(summary);
  summaryRef.current = summary;
  const activityDirtyRef = useRef(false);
  const propertiesDirtyRef = useRef(false);
  const briefDirtyRef = useRef(false);
  const postingRef = useRef(posting);
  postingRef.current = posting;
  const setActivityDirty = useCallback((dirty: boolean) => { activityDirtyRef.current = dirty; }, []);
  const setPropertiesDirty = useCallback((dirty: boolean) => { propertiesDirtyRef.current = dirty; }, []);
  const setBriefDirty = useCallback((dirty: boolean) => { briefDirtyRef.current = dirty; }, []);
  const suppressWorkspace = useRef(false);
  const [workspaceHold, setWorkspaceHold] = useState(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [closeDraft, setCloseDraft] = useState<{ task: DetailPayload["task"]; preview?: ClosePreview } | null>(null);
  const [attachTarget, setAttachTarget] = useState<TaskStageDto | { templateId: string; worktreeEnabled: boolean | null; worktreeBase: string | null } | null>(null);
  const focusedOnce = useRef(false);

  const refreshDetail = useCallback(async (showError: boolean, options?: { fromAction?: boolean }): Promise<DetailPayload | null> => {
    const requestedId = taskId;
    const requestedVisit = renderVisit;
    if (!isCurrentVisit(requestedId, requestedVisit)) return null;
    refreshAbort.current?.abort();
    const controller = new AbortController();
    refreshAbort.current = controller;
    const seq = ++fetchSeq.current;
    const held = suppressWorkspace.current;
    try {
      const payload = await api.request<DetailPayload>(`/api/tasks/${encodeURIComponent(requestedId)}`, { signal: controller.signal });
      if (fetchSeq.current !== seq || !isCurrentVisit(requestedId, requestedVisit) || payload.task.id !== requestedId) return null;
      const task = payload.task;
      const run = payload.runs.find((item) => item.id === task.currentRunId);
      setRejectDraft((draft) => draft && draft !== "stale" && (
        draft.taskId !== task.id || draft.stageId !== task.currentStageId || draft.expectedRunId !== task.currentRunId
        || draft.expectedUnreconciled !== Boolean(run?.unreconciled)
      ) ? "stale" : draft);
      const target = pendingHandoff.current;
      if (target) {
        // The first GET can fail or be superseded by a poll or revision reload.
        // Let the first winning snapshot settle the successful POST's handoff.
        pendingHandoff.current = null;
        const final = payload.stages.at(-1);
        if (task.currentStageId === target && final?.id === target && isAutoClosingFinalAgent(task, final, final)) {
          setHandoffStageId(target);
          setSummary("");
          setError(null);
        } else {
          setError(task.status === "done" || task.workflowState === "completed" ? null : message("handoffNotConfirmed"));
        }
      } else setHandoffStageId((stageId) => stageId === task.currentStageId ? stageId : null);
      setData(payload);
      if (inboxRef.current) {
        inboxRef.current.writeCache(requestedId, payload);
        inboxRef.current.onFresh(requestedId);
      } else if (reviewRef.current) {
        reviewRef.current.writeCache(requestedId, payload);
        reviewRef.current.onFresh(requestedId, payload, options);
      }
      if (!held) setWorkspaceHold(false);
      return payload;
    } catch (err: unknown) {
      if (controller.signal.aborted || !isCurrentVisit(requestedId, requestedVisit)) return null;
      if (fetchSeq.current === seq) {
        inboxRef.current?.onFreshFailed?.(requestedId);
        reviewRef.current?.onFreshFailed?.(requestedId);
        if (pendingHandoff.current) setError(message("stateReloadFailed"));
        else if (showError) setError(errorText(err));
      }
      return null;
    }
  }, [taskId, renderVisit, isCurrentVisit]);

  useLayoutEffect(() => {
    const root = embedRef.current;
    const dock = dockRef.current;
    const bridge = inboxRef.current;
    if (!root || !dock || !bridge || bridge.wide) {
      root?.style.removeProperty("--inbox-dock-height");
      return;
    }
    const apply = () => {
      const height = Math.ceil(dock.getBoundingClientRect().height);
      root.style.setProperty("--inbox-dock-height", `${height}px`);
    };
    apply();
    window.addEventListener("resize", apply);
    if (typeof ResizeObserver === "undefined") return () => window.removeEventListener("resize", apply);
    const observer = new ResizeObserver(apply);
    observer.observe(dock);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [inbox?.wide, data, rejectDraft, closeDraft]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAbort.current?.abort();
      fetchSeq.current += 1;
    };
  }, []);

  useEffect(() => {
    void refreshDetail(true);
    return () => {
      refreshAbort.current?.abort();
      fetchSeq.current += 1;
    };
  }, [refreshDetail, revision]);

  const lastRefreshTickRef = useRef(refreshTick);
  useEffect(() => {
    if (refreshTick === lastRefreshTickRef.current) return;
    lastRefreshTickRef.current = refreshTick;
    void refreshDetail(false);
  }, [refreshTick, refreshDetail]);

  const workflow = useOwnedPending(renderVisit);
  const closeOperation = useOwnedPending(renderVisit);
  const checkOperation = useOwnedPending(renderVisit);
  const { reset: resetWorkflowLock } = workflow;
  const { reset: resetCloseLock } = closeOperation;
  const { reset: resetCheckLock } = checkOperation;
  const inFlightRef = useRef(false);
  inFlightRef.current = posting || workflow.pending || closeOperation.pending || checkOperation.pending;

  useLayoutEffect(() => {
    if (loadedFor.current === taskId) return;
    const switching = loadedFor.current !== null;
    loadedFor.current = taskId;
    if (switching) {
      resetWorkflowLock();
      resetCloseLock();
      resetCheckLock();
      suppressWorkspace.current = false;
      setWorkspaceHold(false);
      activityDirtyRef.current = false;
      propertiesDirtyRef.current = false;
      briefDirtyRef.current = false;
      setError(null);
      setTab("activity");
      setSummary("");
      setHandoffStageId(null);
      pendingHandoff.current = null;
      setRejectDraft(null);
      setTargetStageId("");
      setCloseDraft(null);
      setAttachTarget(null);
      setPosting(false);
      inboxRef.current?.resetScroll();
      reviewRef.current?.resetScroll();
    }
    const cached = inboxRef.current?.readCache(taskId) ?? reviewRef.current?.readCache(taskId) ?? null;
    if (cached?.task.id === taskId) setData(cached);
    else if (switching) setData(null);
  }, [taskId, resetWorkflowLock, resetCloseLock, resetCheckLock]);

  const currentRunStatus = data?.runs.find((item) => item.id === data.task.currentRunId)?.status ?? "";
  const dynamic = currentRunStatus === "starting" || currentRunStatus === "running" || currentRunStatus === "waiting_timer"
    || data?.task.workflowState === "waiting_dependencies";
  const hasPendingCommentNotifications = Boolean(
    data?.comments.some((comment) => comment.notifications?.some((receipt) => receipt.status === "pending")),
  );
  useEffect(() => {
    if (!visible || (!hasPendingCommentNotifications && !dynamic)) return;
    if (hasPendingCommentNotifications) {
      let cancelled = false;
      let timer: number | undefined;
      const schedule = () => {
        if (cancelled) return;
        timer = window.setTimeout(() => {
          void refreshDetail(false).finally(schedule);
        }, 1000);
      };
      schedule();
      return () => {
        cancelled = true;
        if (timer !== undefined) window.clearTimeout(timer);
      };
    }
    const timer = window.setInterval(() => {
      void refreshDetail(false);
    }, sseLive ? 20_000 : 10_000);
    return () => window.clearInterval(timer);
  }, [visible, sseLive, hasPendingCommentNotifications, dynamic, refreshDetail]);

  useEffect(() => {
    if (!data || focusedOnce.current) return;
    focusedOnce.current = true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) return;
    backRef.current?.focus();
  }, [data]);

  useEffect(() => {
    if (!data) return;
    const currentStage = data.stages.find((stage) => stage.id === data.task.currentStageId) ?? null;
    const targets = currentStage ? data.stages.filter((stage) => stage.position <= currentStage.position) : [];
    setTargetStageId((selected) => (targets.some((stage) => stage.id === selected) ? selected : (targets[0]?.id ?? "")));
  }, [data]);

  const guardAction = useCallback((action: () => void) => {
    const draft = draftRef.current;
    const rejectDirty = Boolean(draft && draft !== "stale" && draft.reason.trim().length > 0);
    const summaryDirty = summaryRef.current.trim().length > 0;
    const dirty = rejectDirty || summaryDirty || activityDirtyRef.current || propertiesDirtyRef.current || briefDirtyRef.current || inFlightRef.current;
    if (dirty) {
      leaveReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPendingLeave(() => action);
    } else {
      action();
    }
  }, []);

  const bindLeaveGuardRef = useRef(onBindLeaveGuard);
  bindLeaveGuardRef.current = onBindLeaveGuard;
  useEffect(() => {
    const binder = bindLeaveGuardRef.current ?? queue?.onBindLeaveGuard;
    if (!binder) return;
    binder(guardAction);
    return () => binder((action) => action());
  }, [queue, guardAction, onBindLeaveGuard]);
  async function checkItem(itemKey: string, checked: boolean, expectedRevision: number) {
    const startedTaskId = taskId;
    const startedVisit = renderVisit;
    if (!isCurrentVisit(startedTaskId, startedVisit)) return;
    const lockToken = checkOperation.begin(startedVisit);
    if (!lockToken) return;
    try {
      await api.request(`/api/tasks/${encodeURIComponent(startedTaskId)}/acceptance-checks/${encodeURIComponent(itemKey)}`, {
        method: "PUT", body: JSON.stringify({ checked, expectedRevision }),
      });
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      if (!await refreshDetail(false)) {
        if (isCurrentVisit(startedTaskId, startedVisit)) notify(message("stateReloadFailed"));
      }
    } catch (err) {
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      notify(errorText(err));
      if (err instanceof ApiError && (err.status === 404 || err.status === 409) && !await refreshDetail(false)) {
        if (isCurrentVisit(startedTaskId, startedVisit)) notify(message("stateReloadFailed"));
      }
    } finally { checkOperation.end(lockToken); }
  }
  async function submitClose(reason: string) {
    const startedTaskId = taskId;
    const startedVisit = renderVisit;
    if (!closeDraft || !isCurrentVisit(startedTaskId, startedVisit)) return;
    const lockToken = closeOperation.begin(startedVisit);
    if (!lockToken) return;
    const targetTask = closeDraft.task;
    const prevStageId = targetTask.currentStageId ?? null;
    const captured = {
      actedFingerprint: inboxRef.current?.item ? inboxItemFingerprint(inboxRef.current.item) : undefined,
      actedRoundKey: data ? boardReviewRoundKey(data) : undefined,
    };
    pendingHandoff.current = null;
    setError(null);
    try {
      const result = await api.request<CloseTaskResult>(`/api/tasks/${encodeURIComponent(targetTask.id)}/close`, {
        method: "POST", body: JSON.stringify({ reason, expectedRunId: targetTask.currentRunId }),
      });
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      fetchSeq.current += 1;
      setData((payload) => payload?.task.id === result.task.id ? {
        ...payload, task: result.task, acceptanceAction: null, currentWorkspace: null, latestHistoricalAgent: null, closePreview: result,
        runs: payload.runs.map((run) => result.canceledRunIds.includes(run.id) ? { ...run, status: "canceled", finishedAt: result.task.closedAt } : run),
      } : payload);
      setCloseDraft(null);
      notify(message("taskClosedNotice"));
      const refreshed = await refreshDetail(false, { fromAction: true });
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      onChanged();
      await settleQueueAction("close", true, false, result.task.id, result.task.title, prevStageId, refreshed, captured, startedTaskId, startedVisit);
    } catch (err) {
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      setCloseDraft(null);
      const previous = errorText(err);
      const conflict = err instanceof ApiError && err.status === 409;
      if (conflict) {
        const refreshed = await refreshDetail(false, { fromAction: true });
        if (!isCurrentVisit(startedTaskId, startedVisit)) return;
        const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
        setError({ "zh-CN": `${display(previous, "zh-CN")} ${next["zh-CN"]}`, en: `${display(previous, "en")} ${next.en}` });
        await settleQueueAction("close", false, true, targetTask.id, targetTask.title, prevStageId, refreshed, captured, startedTaskId, startedVisit);
      } else setError(previous);
    } finally { closeOperation.end(lockToken); }
  }
  async function resetRejectCount() {
    const startedTaskId = taskId;
    const startedVisit = renderVisit;
    if (!data || !isCurrentVisit(startedTaskId, startedVisit)) return;
    const lockToken = workflow.begin(startedVisit);
    if (!lockToken) return;
    const targetTaskId = data.task.id;
    pendingHandoff.current = null;
    setError(null);
    try {
      await api.request(`/api/tasks/${encodeURIComponent(targetTaskId)}/reject-count/reset`, { method: "POST", body: "{}" });
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      notify(message("sendBackCountReset"));
      await refreshDetail(false);
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      onChanged();
    } catch (err) {
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      setError(errorText(err));
    } finally { workflow.end(lockToken); }
  }
  async function act(path: string, body?: unknown, handoffTarget?: string) {
    const startedTaskId = taskId;
    const startedVisit = renderVisit;
    if (!isCurrentVisit(startedTaskId, startedVisit)) return;
    const lockToken = workflow.begin(startedVisit);
    if (!lockToken) return;
    let lockReleased = false;
    const releaseLock = () => {
      if (lockReleased) return;
      lockReleased = true;
      workflow.end(lockToken);
    };
    const actedTask = data?.task ?? null;
    setPosting(true);
    suppressWorkspace.current = true;
    setWorkspaceHold(true);
    fetchSeq.current += 1;
    setError(null);
    setHandoffStageId(null);
    pendingHandoff.current = null;
    let conflict: ApiError | null = null;
    let failed = false;
    const action = path.split("/").pop() ?? "";
    const prevStageId = actedTask?.currentStageId ?? null;
    const captured = {
      actedFingerprint: inboxRef.current?.item ? inboxItemFingerprint(inboxRef.current.item) : undefined,
      actedRoundKey: data ? boardReviewRoundKey(data) : undefined,
    };
    const stages = data?.stages ?? [];
    const current = data ? stages.find((stage) => stage.id === data.task.currentStageId) ?? null : null;
    const autoClosing = data ? isAutoClosingFinalAgent(data.task, current, stages.at(-1)) : false;
    try {
      try {
        await api.request(path, { method: "POST", body: JSON.stringify(body ?? {}) });
        if (!isCurrentVisit(startedTaskId, startedVisit)) return;
        if (handoffTarget) pendingHandoff.current = handoffTarget;
        else notify(message(action === "approve" && autoClosing
          ? "manualStageCompletionSubmitted" : workflowNotices[action] ?? "actionSubmitted"));
        setRejectDraft(null);
      } catch (err) {
        failed = true;
        if (!isCurrentVisit(startedTaskId, startedVisit)) return;
        if (err instanceof ApiError && err.status === 409) {
          conflict = err;
          if (action === "reject" && (err.code === "stale_reject_context" || err.code === "stale_run" || err.code === "not_current")) {
            setRejectDraft("stale");
          }
        } else setError(errorText(err));
      } finally {
        if (isCurrentVisit(startedTaskId, startedVisit)) {
          setPosting(false);
          suppressWorkspace.current = false;
        }
      }
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      const refreshed = await refreshDetail(false, { fromAction: true });
      if (!isCurrentVisit(startedTaskId, startedVisit)) return;
      if (conflict) {
        const previous = conflict.displayText;
        const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
        setError({ "zh-CN": `${display(previous, "zh-CN")} ${next["zh-CN"]}`, en: `${display(previous, "en")} ${next.en}` });
      }
      releaseLock();
      if (!conflict) onChanged();
      if (actedTask?.id) {
        await settleQueueAction(action, !failed, conflict !== null, actedTask.id, actedTask.title, prevStageId, refreshed, captured, startedTaskId, startedVisit);
      }
    } finally {
      releaseLock();
    }
  }

  async function settleQueueAction(
    action: string,
    ok: boolean,
    conflict: boolean,
    actedId: string,
    actedTitle: string,
    prevStageId: string | null,
    refreshed: DetailPayload | null,
    captured?: { actedFingerprint?: string; actedRoundKey?: string },
    expectedTaskId = taskId,
    expectedVisit = renderVisit,
  ) {
    if (!INBOX_LEAVING_ACTIONS[action]) return;
    if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
    const inboxBridge = inboxRef.current;
    if (inboxBridge) {
      if (!ok && !conflict) return;
      const actedFingerprint = captured?.actedFingerprint
        ?? (inboxBridge.item ? inboxItemFingerprint(inboxBridge.item) : undefined);
      let leftInbox: boolean;
      try {
        const body = await api.request<{ items: InboxItemDto[] }>("/api/inbox");
        leftInbox = !body.items.some((item) => item.taskId === actedId);
      } catch {
        leftInbox = false;
      }
      if (!isCurrentVisit(expectedTaskId, expectedVisit)) return;
      inboxBridge.onInboxAction({ taskId: actedId, title: actedTitle, action, ok, leftInbox, actedFingerprint });
      return;
    }
    const reviewBridge = reviewRef.current;
    if (!reviewBridge) return;
    if (!ok && !conflict) return;
    const departed = Boolean(refreshed && refreshed.task.status !== "awaiting_review");
    const leftQueue = ok && Boolean(
      refreshed && (
        refreshed.task.status !== "awaiting_review"
        || (refreshed.task.workflowState === "waiting_timer" && prevStageId !== null && refreshed.task.currentStageId !== prevStageId)
      ),
    );
    const settledRoundKey = leftQueue && refreshed?.task.status === "awaiting_review"
      ? boardReviewRoundKey(refreshed)
      : undefined;
    reviewBridge.onReviewAction({
      taskId: actedId,
      title: actedTitle,
      action,
      ok,
      conflict,
      leftQueue,
      departed,
      actedRoundKey: captured?.actedRoundKey,
      settledRoundKey,
    });
  }

  return {
    data,
    error,
    visit: renderVisit,
    isCurrentVisit,
    tab,
    setTab,
    posting,
    summary,
    setSummary,
    handoffStageId,
    rejectDraft,
    setRejectDraft,
    targetStageId,
    setTargetStageId,
    idempotencyKey,
    embedRef,
    dockRef,
    pendingLeave,
    setPendingLeave,
    leaveReturnFocusRef,
    guardAction,
    setActivityDirty,
    setPropertiesDirty,
    setBriefDirty,
    workspaceHold,
    backRef,
    closeRef,
    closeDraft,
    setCloseDraft,
    attachTarget,
    setAttachTarget,
    workflow,
    closeOperation,
    checkOperation,
    refreshDetail,
    checkItem,
    submitClose,
    resetRejectCount,
    act,
    settleQueueAction,
  };
}
