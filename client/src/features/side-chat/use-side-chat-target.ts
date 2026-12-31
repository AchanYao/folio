import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry } from "@shared/dto/stage-chat";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import type { DisplayText } from "@/lib/messages";
import type { DetailPayload } from "@/views/detail/types";
import type { SheetLocalItem } from "@/views/detail/sheet/sheet-types";
import type { ChatStreamStatus } from "@/views/detail/sheet/stage-chat-types";
import { useStageChat } from "@/views/detail/sheet/use-stage-chat";
import type { SideChatTarget } from "./side-chat-targets";
import { useFreeAgentChat, type OwnedByTaskFence } from "./use-free-agent-chat";

export type TaskEventNotice = {
  seq: number;
  taskIds: readonly string[];
  wildcard: boolean;
};

export function useSideChatTarget({
  target,
  open,
  visible,
  taskEventNotice = null,
  onExpired,
}: {
  target: SideChatTarget | null;
  open: boolean;
  visible: boolean;
  taskEventNotice?: TaskEventNotice | null;
  onExpired?: () => void;
}) {
  const isFree = target?.kind === "free_agent";
  const isTask = target?.kind === "managed_task";
  const targetTaskId = isTask ? target.taskId : null;

  const [taskDetail, setTaskDetail] = useState<DetailPayload | null>(null);
  const [taskLoading, setTaskLoading] = useState(false);
  const [taskError, setTaskError] = useState<DisplayText | null>(null);
  const [taskReloadTick, setTaskReloadTick] = useState(0);
  const lastAppliedEventSeq = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);

  // Reset managed-task payload when target changes or closes.
  useEffect(() => {
    setTaskDetail(null);
    setTaskError(null);
    setTaskLoading(false);
  }, [targetTaskId]);

  // Fetch managed task detail on open / target switch / matched event reload.
  useEffect(() => {
    if (!open || !targetTaskId) return;
    const controller = new AbortController();
    setTaskLoading(true);
    setTaskError(null);
    void api
      .request<DetailPayload>(`/api/tasks/${encodeURIComponent(targetTaskId)}`, { signal: controller.signal })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setTaskDetail(payload);
        setTaskLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setTaskLoading(false);
        if (err instanceof ApiError && err.status === 401) {
          onExpired?.();
          return;
        }
        setTaskError(err instanceof ApiError ? err.displayText : errorText(err));
      });
    return () => controller.abort();
  }, [open, targetTaskId, taskReloadTick, onExpired]);

  // A7: Only debounce-refetch managed target when a global SSE event actually matches targetTaskId.
  useEffect(() => {
    if (!open || !visible || !targetTaskId || !taskEventNotice) return;
    if (taskEventNotice.seq === lastAppliedEventSeq.current) return;
    const matched = taskEventNotice.wildcard || taskEventNotice.taskIds.includes(targetTaskId);
    if (!matched) return;
    lastAppliedEventSeq.current = taskEventNotice.seq;
    if (debounceTimerRef.current !== null) window.clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      setTaskReloadTick((v) => v + 1);
    }, 400);
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [open, visible, targetTaskId, taskEventNotice]);

  // Managed task chat (reuses useStageChat; SSE gated strictly by open && visible && isTask).
  const taskClosed = Boolean(
    taskDetail && (taskDetail.task.status === "closed" || taskDetail.task.workflowState === "closed"),
  );
  const stageChat = useStageChat({
    taskId: targetTaskId ?? "__none__",
    runs: isTask && open ? (taskDetail?.runs ?? []) : [],
    stages: isTask && open ? (taskDetail?.stages ?? []) : [],
    comments: isTask && open ? (taskDetail?.comments ?? []) : [],
    currentRunId: isTask && open ? (taskDetail?.task.currentRunId ?? null) : null,
    currentStageId: isTask && open ? (taskDetail?.task.currentStageId ?? null) : null,
    closed: !isTask || !open || taskClosed,
    visible: open && visible && isTask,
  });

  // Free agent chat (A7: agent-scoped lightweight hook, never useWorkspaceChat).
  const freeChat = useFreeAgentChat({
    connectionId: isFree ? target.connectionId : null,
    agentId: isFree ? target.agentId : null,
    active: open && isFree,
    visible: open && visible && isFree,
    streamable: isFree ? target.streamable : false,
    readOnly: false,
  });

  const entries = useMemo<ChatEntry[]>(() => {
    if (isFree) return freeChat.entries;
    if (isTask) return stageChat.activeItems.map((item) => item.entry);
    return [];
  }, [isFree, isTask, freeChat.entries, stageChat.activeItems]);

  const localItems: SheetLocalItem[] = isFree
    ? freeChat.visibleLocalItems
    : isTask
      ? stageChat.localItems
      : [];

  const unknownItems: SheetLocalItem[] = isFree
    ? freeChat.unknownItems
    : isTask
      ? stageChat.unknownItems
      : [];

  const streamStatus: ChatStreamStatus = isFree
    ? freeChat.streamStatus
    : isTask
      ? stageChat.streamStatus
      : "idle";

  const canSend = isFree
    ? Boolean(!freeChat.archived && !freeChat.ownedByTaskFence && target.streamable && unknownItems.length === 0)
    : isTask
      ? Boolean(stageChat.chatRoute && !taskClosed && unknownItems.length === 0)
      : false;

  const ownedByTaskFence: OwnedByTaskFence | null = isFree ? freeChat.ownedByTaskFence : null;

  const sendMessage = useCallback(async (
    text: string,
  ): Promise<{ ok: true; status: "accepted" | "unknown" } | { ok: false; error: DisplayText }> => {
    if (isFree) {
      const res = await freeChat.sendMessage(text);
      return res.ok ? res : { ok: false, error: res.error };
    }
    if (isTask) {
      const outcome = await stageChat.sendChat(text);
      if (outcome.kind === "accepted") return { ok: true, status: "accepted" };
      if (outcome.kind === "unknown") return { ok: true, status: "unknown" };
      return { ok: false, error: outcome.displayText || errorText(new Error("rejected")) };
    }
    return { ok: false, error: errorText(new Error("no_target")) };
  }, [isFree, isTask, freeChat, stageChat]);

  const reconcile = useCallback((item: SheetLocalItem) => {
    if (isFree) {
      void freeChat.reconcile(item);
      return;
    }
    if (isTask) {
      stageChat.reconcile(item);
    }
  }, [isFree, isTask, freeChat, stageChat]);

  const loadEarlier = useCallback(() => {
    if (isFree) {
      void freeChat.loadEarlier();
    } else if (isTask) {
      stageChat.loadEarlier();
    }
  }, [isFree, isTask, freeChat, stageChat]);

  const retry = useCallback(() => {
    if (isFree) {
      freeChat.retry();
    } else if (isTask) {
      setTaskReloadTick((v) => v + 1);
      stageChat.retry?.();
    }
  }, [isFree, isTask, freeChat, stageChat]);

  return {
    loading: isFree ? freeChat.loading : isTask ? taskLoading : false,
    error: isTask ? taskError : null,
    entries,
    localItems,
    unknownItems,
    streamStatus,
    canSend,
    hasOlder: isFree ? freeChat.hasOlder : isTask ? stageChat.hasOlder : false,
    loadingEarlier: isFree ? freeChat.loadingEarlier : isTask ? stageChat.loadingEarlier : false,
    reconciling: isFree ? freeChat.reconciling : isTask ? stageChat.reconciling : false,
    ownedByTaskFence,
    readOnly: isFree ? (freeChat.archived || Boolean(freeChat.ownedByTaskFence) || !target.streamable) : isTask ? (!stageChat.chatRoute || taskClosed) : true,
    taskDetail,
    sendMessage,
    reconcile,
    loadEarlier,
    retry,
  };
}
