import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatBinding, ChatEntry, ChatFrame } from "@shared/dto/stage-chat";
import { freeChatMessageId } from "@shared/dto/stage-chat";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import type { DisplayText } from "@/lib/messages";
import {
  fetchFreeAgentTimelineApi,
  fetchFreeMessageStatusApi,
  freeAgentStreamPath,
  sendFreeAgentMessageApi,
} from "@/features/workspace-controls/api";
import {
  applyChatPage,
  applyLiveEntry,
  applyRewindFrame,
  applySnapshot,
  createChatTimelineState,
  timelineCursor,
  type ChatTimelineState,
} from "@/views/detail/sheet/stage-chat-timeline";
import { openStageChatStream, type StageChatStreamHandle } from "@/views/detail/sheet/stage-chat-stream";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";
import type { SheetLocalItem } from "@/views/detail/sheet/sheet-types";
import type { ChatStreamStatus } from "@/views/detail/sheet/stage-chat-types";

const MAX_RECONNECT_ATTEMPTS = 2;
const RECONNECT_BASE_MS = 800;

export type OwnedByTaskFence = {
  taskId: string;
  taskTitle: string;
  runId: string | null;
};

function parseOwnedByTaskDetails(details: Record<string, unknown> | undefined): OwnedByTaskFence | null {
  if (!details) return null;
  const taskId = typeof details.taskId === "string" && details.taskId.trim() ? details.taskId.trim() : null;
  if (!taskId) return null;
  const taskTitle = typeof details.taskTitle === "string" && details.taskTitle.trim() ? details.taskTitle.trim() : taskId;
  const runId = typeof details.runId === "string" && details.runId.trim() ? details.runId.trim() : null;
  return { taskId, taskTitle, runId };
}

/**
 * A7: Agent-scoped lightweight hook for Side Chat & ComparePane free-agent targets.
 * Never rewrites URL, never manages workspace-level controls, and strictly enforces SSE budgets.
 */
export function useFreeAgentChat({
  connectionId,
  agentId,
  active,
  visible,
  streamable,
  readOnly = false,
}: {
  connectionId: string | null;
  agentId: string | null;
  active: boolean;
  visible: boolean;
  streamable: boolean;
  readOnly?: boolean;
}) {
  const [timeline, setTimeline] = useState<ChatTimelineState>(createChatTimelineState);
  const timelineRef = useRef(timeline);
  const [binding, setBinding] = useState<ChatBinding | null>(null);
  const bindingRef = useRef<ChatBinding | null>(null);
  const [loading, setLoading] = useState(false);
  const [archived, setArchived] = useState(false);
  const [streamStatus, setStreamStatus] = useState<ChatStreamStatus>("idle");
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [localItems, setLocalItems] = useState<SheetLocalItem[]>([]);
  const [reconciling, setReconciling] = useState(false);
  const [ownedByTaskFence, setOwnedByTaskFence] = useState<OwnedByTaskFence | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const scopeKeyRef = useRef("");
  const currentScopeKey = connectionId && agentId ? `${connectionId}:${agentId}` : "";
  scopeKeyRef.current = currentScopeKey;

  const commit = useCallback((next: ChatTimelineState) => {
    timelineRef.current = next;
    setTimeline(next);
  }, []);

  // Reset ephemeral state whenever target agent changes.
  useEffect(() => {
    const fresh = createChatTimelineState();
    timelineRef.current = fresh;
    setTimeline(fresh);
    bindingRef.current = null;
    setBinding(null);
    setArchived(false);
    setStreamStatus("idle");
    setLocalItems([]);
    setReconciling(false);
    setOwnedByTaskFence(null);
  }, [currentScopeKey]);

  // Snapshot + bounded live SSE lifecycle (INV-1: 0 SSE when inactive, hidden, archived, or non-streamable).
  useEffect(() => {
    if (!active || !connectionId || !agentId) {
      setStreamStatus("idle");
      return;
    }
    const targetConnectionId = connectionId;
    const targetAgentId = agentId;
    let cancelled = false;
    let stream: StageChatStreamHandle | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let lastRecoveryVersion = 0;

    const closeStream = () => {
      if (stream) {
        stream.close();
        stream = null;
      }
    };
    const clearTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const matchesBinding = (frame: ChatFrame): boolean => {
      const bound = bindingRef.current;
      if (!bound) return frame.connectionId === targetConnectionId && frame.agentId === targetAgentId;
      return (
        frame.connectionId === bound.connectionId
        && frame.endpointGeneration === bound.endpointGeneration
        && frame.agentId === bound.agentId
      );
    };

    const scheduleReconnect = () => {
      if (cancelled || !visible || !streamable) {
        setStreamStatus("idle");
        return;
      }
      if (attempt >= MAX_RECONNECT_ATTEMPTS) {
        setStreamStatus("unavailable");
        return;
      }
      setStreamStatus("reconnecting");
      const delay = Math.min(8000, RECONNECT_BASE_MS * (2 ** attempt));
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!cancelled && visible) void loadAndConnect();
      }, delay);
    };

    const openStream = () => {
      closeStream();
      if (cancelled || !visible || !streamable) {
        setStreamStatus("idle");
        return;
      }
      lastRecoveryVersion = 0;
      const handle = openStageChatStream(
        freeAgentStreamPath(targetConnectionId, targetAgentId, timelineCursor(timelineRef.current)),
        {
          onOpen: () => {
            if (cancelled) return;
            attempt = 0;
            setStreamStatus("live");
          },
          onError: () => {
            if (cancelled) return;
            closeStream();
            scheduleReconnect();
          },
          onFrame: (frame: ChatFrame) => {
            if (cancelled || !matchesBinding(frame)) return;
            if (frame.recoveryVersion < lastRecoveryVersion) return;
            if (frame.recoveryVersion > lastRecoveryVersion) lastRecoveryVersion = frame.recoveryVersion;
            if (frame.type === "closed") {
              closeStream();
              scheduleReconnect();
              return;
            }
            if (frame.type === "snapshot") {
              commit(applySnapshot(frame.page, null));
              setStreamStatus("live");
            } else if (frame.type === "reset") {
              commit(applySnapshot(frame.page, frame.reason));
              setStreamStatus("live");
            } else if (frame.type === "page") {
              commit(applyChatPage(timelineRef.current, frame.page, "append"));
              setStreamStatus("live");
            } else if (frame.type === "entry") {
              const applied = applyLiveEntry(timelineRef.current, frame.epoch, frame.entry);
              if (applied.gap) {
                closeStream();
                void loadAndConnect();
                return;
              }
              if (!applied.stale) commit(applied.state);
              if (frame.entry.clientMessageId) {
                setLocalItems((prev) => prev.filter((item) => item.messageId !== frame.entry.clientMessageId));
              }
            } else if (frame.type === "rewind") {
              const applied = applyRewindFrame(timelineRef.current, frame.epoch, frame.retirement);
              if (applied.gap) {
                closeStream();
                void loadAndConnect();
                return;
              }
              if (!applied.stale) commit(applied.state);
            }
          },
        },
      );
      if (!handle) {
        setStreamStatus("idle");
        return;
      }
      stream = handle;
    };

    const loadAndConnect = async () => {
      closeStream();
      clearTimer();
      setLoading(timelineRef.current.entries.length === 0);
      setStreamStatus(visible && streamable ? "connecting" : "idle");
      try {
        const page = await fetchFreeAgentTimelineApi(targetConnectionId, targetAgentId, { direction: "tail", limit: 32 });
        if (cancelled) return;
        setLoading(false);
        if (!page || !page.available) {
          setStreamStatus("unavailable");
          return;
        }
        const nextBinding: ChatBinding = {
          connectionId: page.connectionId,
          endpointGeneration: page.endpointGeneration,
          agentId: page.agentId,
        };
        bindingRef.current = nextBinding;
        setBinding(nextBinding);
        setArchived(Boolean(page.archived));
        commit(applySnapshot(page, null));
        if (!page.archived && visible && streamable) {
          openStream();
        } else {
          setStreamStatus("idle");
        }
      } catch {
        if (cancelled) return;
        setLoading(false);
        setStreamStatus("unavailable");
      }
    };

    void loadAndConnect();

    return () => {
      cancelled = true;
      clearTimer();
      closeStream();
    };
  }, [active, connectionId, agentId, visible, streamable, retryTick, commit]);

  const loadEarlier = useCallback(async () => {
    if (!connectionId || !agentId || loadingEarlier || !timelineRef.current.hasOlder || !timelineRef.current.startCursor) return;
    const reqScope = scopeKeyRef.current;
    setLoadingEarlier(true);
    try {
      const page = await fetchFreeAgentTimelineApi(connectionId, agentId, {
        direction: "before",
        cursor: timelineRef.current.startCursor,
        limit: 32,
      });
      if (scopeKeyRef.current !== reqScope || !page?.available) return;
      commit(applyChatPage(timelineRef.current, page, "prepend"));
    } finally {
      setLoadingEarlier(false);
    }
  }, [connectionId, agentId, loadingEarlier, commit]);

  const visibleLocalItems = useMemo(() => {
    const seenIds = new Set<string>();
    for (const entry of timeline.entries) {
      if (entry.clientMessageId) seenIds.add(entry.clientMessageId);
      if (entry.messageId) seenIds.add(entry.messageId);
    }
    return localItems.filter((item) => !seenIds.has(item.messageId));
  }, [timeline.entries, localItems]);

  const unknownItems = useMemo(
    () => visibleLocalItems.filter((item) => item.state === "unknown"),
    [visibleLocalItems],
  );

  const sendMessage = useCallback(async (
    text: string,
  ): Promise<{ ok: true; status: "accepted" | "unknown" } | { ok: false; error: DisplayText; fenced?: boolean }> => {
    if (readOnly || archived || ownedByTaskFence || !connectionId || !agentId || unknownItems.length > 0) {
      return { ok: false, error: errorText(new Error("read_only")) };
    }
    const reqScope = scopeKeyRef.current;
    const clientMessageId = createClientMessageId();
    const messageId = freeChatMessageId(agentId, clientMessageId);
    const activeBinding: ChatBinding = bindingRef.current ?? {
      connectionId,
      endpointGeneration: 0,
      agentId,
    };
    const local: SheetLocalItem = {
      key: `${connectionId}:${activeBinding.endpointGeneration}:${agentId}:${messageId}`,
      messageId,
      clientMessageId,
      text,
      at: new Date().toISOString(),
      runId: null,
      binding: activeBinding,
      state: "pending",
      source: "chat",
      reason: null,
      reconcile: null,
    };
    setLocalItems((prev) => [...prev, local]);

    try {
      const res = await sendFreeAgentMessageApi(connectionId, agentId, {
        text,
        clientMessageId,
        activeTurnBehavior: "queue",
      });
      if (scopeKeyRef.current !== reqScope) return { ok: true, status: "accepted" };
      if (res.status === "accepted") {
        setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "queued" } : item)));
        return { ok: true, status: "accepted" };
      }
      setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "unknown", reason: "unconfirmed" } : item)));
      return { ok: true, status: "unknown" };
    } catch (err) {
      if (scopeKeyRef.current !== reqScope) return { ok: false, error: errorText(err) };
      // A2 write fence: 409 agent_owned_by_task -> remove optimistic row, switch to read-only banner.
      if (err instanceof ApiError && err.status === 409 && err.code === "agent_owned_by_task") {
        setLocalItems((prev) => prev.filter((item) => item.key !== local.key));
        const fence = parseOwnedByTaskDetails(err.details) ?? { taskId: "", taskTitle: "", runId: null };
        setOwnedByTaskFence(fence);
        return { ok: false, error: err.displayText, fenced: true };
      }
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        setLocalItems((prev) => prev.filter((item) => item.key !== local.key));
        return { ok: false, error: err.displayText };
      }
      setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "unknown", reason: "unconfirmed" } : item)));
      return { ok: true, status: "unknown" };
    }
  }, [readOnly, archived, ownedByTaskFence, connectionId, agentId, unknownItems.length]);

  const reconcile = useCallback(async (item: SheetLocalItem) => {
    if (!connectionId || !agentId || reconciling) return;
    const reqScope = scopeKeyRef.current;
    setReconciling(true);
    try {
      const res = await fetchFreeMessageStatusApi(connectionId, agentId, item.messageId);
      if (scopeKeyRef.current !== reqScope) return;
      setLocalItems((prev) => {
        if (res.status === "not_sent") {
          return prev.filter((row) => row.key !== item.key);
        }
        return prev.map((row) => {
          if (row.key !== item.key) return row;
          if (res.status === "confirmed_queued" || res.status === "confirmed_timeline") {
            return { ...row, state: res.status, reconcile: res.status };
          }
          return { ...row, reconcile: res.status };
        });
      });
    } catch {
      if (scopeKeyRef.current !== reqScope) return;
      setLocalItems((prev) => prev.map((row) => (row.key === item.key ? { ...row, reconcile: "unknown" } : row)));
    } finally {
      if (scopeKeyRef.current === reqScope) setReconciling(false);
    }
  }, [connectionId, agentId, reconciling]);

  const retry = useCallback(() => setRetryTick((v) => v + 1), []);

  return {
    entries: timeline.entries as ChatEntry[],
    binding,
    loading,
    archived,
    streamStatus,
    hasOlder: timeline.hasOlder,
    loadingEarlier,
    loadEarlier,
    visibleLocalItems,
    unknownItems,
    reconciling,
    reconcile,
    ownedByTaskFence,
    sendMessage,
    retry,
  };
}
