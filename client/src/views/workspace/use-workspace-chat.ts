import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry, ChatFrame } from "@shared/dto/stage-chat";
import { freeChatMessageId } from "@shared/dto/stage-chat";
import type {
  AgentCommandDto,
  AgentQueueItemDto,
  ProviderSwitchInputDto,
  SubagentItemDto,
  UploadedAttachmentReceiptDto,
  WorkspaceAgentItemDto,
  WorkspaceDetailResponseDto,
} from "@shared/dto/workspace-controls";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { type DisplayText } from "@/lib/messages";
import {
  applyFreeAgentConfigApi,
  cancelAgentApi,
  fetchAgentCommandsApi,
  fetchAgentQueueApi,
  fetchFreeAgentTimelineApi,
  fetchFreeMessageStatusApi,
  fetchSubagentsApi,
  fetchWorkspaceDetail,
  freeAgentStreamPath,
  promoteQueueItemApi,
  restoreFreeAgentApi,
  sendFreeAgentMessageApi,
  uploadConnectionFileApi,
  withdrawQueueItemApi,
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

export function useWorkspaceChat({
  connectionId,
  workspaceId,
  requestedAgentId,
  visible,
  onSelectAgentUrl,
}: {
  connectionId: string;
  workspaceId: string;
  requestedAgentId: string | null;
  visible: boolean;
  onSelectAgentUrl: (agentId: string) => void;
}) {
  const [detail, setDetail] = useState<WorkspaceDetailResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DisplayText | null>(null);
  const [timeline, setTimeline] = useState<ChatTimelineState>(createChatTimelineState);
  const timelineRef = useRef(timeline);
  const [timelineArchived, setTimelineArchived] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [localItems, setLocalItems] = useState<SheetLocalItem[]>([]);
  const [reconciling, setReconciling] = useState(false);
  const [queueItems, setQueueItems] = useState<AgentQueueItemDto[]>([]);
  const [commands, setCommands] = useState<AgentCommandDto[]>([]);
  const [subagents, setSubagents] = useState<SubagentItemDto[]>([]);
  const [attachments, setAttachments] = useState<UploadedAttachmentReceiptDto[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [stagedProviderSwitch, setStagedProviderSwitch] = useState<ProviderSwitchInputDto | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<DisplayText | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [liveTick, setLiveTick] = useState(0);
  const detailGenRef = useRef(0);

  const commitTimeline = useCallback((next: ChatTimelineState) => {
    timelineRef.current = next;
    setTimeline(next);
  }, []);

  const refresh = useCallback(() => setRefreshTick((v) => v + 1), []);

  const refreshDetailOnly = useCallback(() => {
    if (!visible) return;
    const gen = ++detailGenRef.current;
    void fetchWorkspaceDetail(connectionId, workspaceId)
      .then((res) => {
        if (detailGenRef.current !== gen) return;
        setDetail(res);
      })
      .catch(() => {
        /* Silent detail refresh must not disrupt an active SSE timeline. */
      });
  }, [connectionId, workspaceId, visible]);

  useEffect(() => {
    if (!visible) return;
    const gen = ++detailGenRef.current;
    setLoading(true);
    setError(null);
    void fetchWorkspaceDetail(connectionId, workspaceId)
      .then((res) => {
        if (detailGenRef.current !== gen) return;
        setDetail(res);
        setLoading(false);
      })
      .catch((err) => {
        if (detailGenRef.current !== gen) return;
        setError(err instanceof ApiError ? err.displayText : errorText(err));
        setLoading(false);
      });
  }, [connectionId, workspaceId, refreshTick, visible]);

  const activeAgent: WorkspaceAgentItemDto | null = useMemo(() => {
    const agents = detail?.agents ?? [];
    if (requestedAgentId) {
      const exact = agents.find((a) => a.id === requestedAgentId);
      if (exact) return exact;
    }
    return agents.find((a) => a.archivedAt === null) ?? agents[0] ?? null;
  }, [detail, requestedAgentId]);

  const activeAgentId = activeAgent?.id ?? null;
  const endpointGeneration = detail?.endpointGeneration ?? 0;

  useEffect(() => {
    if (activeAgentId && requestedAgentId !== activeAgentId) {
      onSelectAgentUrl(activeAgentId);
    }
  }, [activeAgentId, requestedAgentId, onSelectAgentUrl]);

  // Reset per-agent ephemeral state on switch
  useEffect(() => {
    const fresh = createChatTimelineState();
    timelineRef.current = fresh;
    setTimeline(fresh);
    setTimelineArchived(false);
    setLocalItems([]);
    setQueueItems([]);
    setCommands([]);
    setSubagents([]);
    setAttachments([]);
    setStagedProviderSwitch(null);
    setRestoreError(null);
  }, [connectionId, workspaceId, activeAgentId]);

  // Load queue, commands, subagents on active agent change & refresh (paused when hidden)
  const refreshAuxiliary = useCallback(() => {
    if (!visible || !activeAgentId || activeAgent?.archivedAt != null) return;
    const scope = { kind: "free" as const, connectionId, agentId: activeAgentId };
    void fetchAgentQueueApi(scope).then((res) => setQueueItems(Array.isArray(res?.items) ? res.items : [])).catch(() => {});
    void fetchAgentCommandsApi(scope).then((res) => setCommands(Array.isArray(res?.commands) ? res.commands : [])).catch(() => {});
    void fetchSubagentsApi(scope).then((res) => setSubagents(Array.isArray(res?.subagents) ? res.subagents : [])).catch(() => {});
  }, [visible, connectionId, activeAgentId, activeAgent?.archivedAt]);

  // Refresh detail when returning to foreground (INV-9)
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const wasHidden = !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (wasHidden && visible) {
      setRefreshTick((v) => v + 1);
    }
  }, [visible]);

  // Load initial timeline + live SSE (strictly pauses when tab hidden per INV-9!)
  const detailReady = detail !== null;
  const detailEndpointGen = detail?.endpointGeneration ?? 0;
  useEffect(() => {
    if (!visible || !activeAgentId || !detailReady) return;
    let cancelled = false;
    let stream: StageChatStreamHandle | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    const isArchived = activeAgent?.archivedAt != null;

    const frameMatchesBinding = (frame: ChatFrame): boolean => {
      if (frame.type === "closed") return true;
      return (
        frame.connectionId === connectionId
        && frame.endpointGeneration === detailEndpointGen
        && frame.agentId === activeAgentId
      );
    };

    const scheduleReconnect = () => {
      if (cancelled || !visible || isArchived) return;
      const delay = Math.min(8000, 800 * Math.pow(2, attempt));
      attempt = Math.min(attempt + 1, 5);
      reconnectTimer = window.setTimeout(() => {
        if (!cancelled && visible) void loadAndConnect();
      }, delay);
    };

    const loadAndConnect = async () => {
      stream?.close();
      stream = null;
      const page = await fetchFreeAgentTimelineApi(connectionId, activeAgentId, { direction: "tail", limit: 32 }).catch(() => null);
      if (cancelled || !page || !page.available) return;
      setTimelineArchived(page.archived);
      commitTimeline(applySnapshot(page, null));
      if (!page.archived && !isArchived && visible) {
        stream = openStageChatStream(
          freeAgentStreamPath(connectionId, activeAgentId, timelineCursor(timelineRef.current)),
          {
            onOpen: () => { attempt = 0; },
            onError: () => {
              stream?.close();
              stream = null;
              scheduleReconnect();
            },
            onFrame: (frame: ChatFrame) => {
              if (cancelled || !frameMatchesBinding(frame)) return;
              if (frame.type === "closed") {
                stream?.close();
                stream = null;
                scheduleReconnect();
                return;
              }
              if (frame.type === "snapshot") {
                commitTimeline(applySnapshot(frame.page, null));
                setLiveTick((v) => v + 1);
                refreshAuxiliary();
              } else if (frame.type === "reset") {
                commitTimeline(applySnapshot(frame.page, frame.reason));
                setLiveTick((v) => v + 1);
                refreshAuxiliary();
              } else if (frame.type === "page") {
                commitTimeline(applyChatPage(timelineRef.current, frame.page, "append"));
              } else if (frame.type === "entry") {
                const applied = applyLiveEntry(timelineRef.current, frame.epoch, frame.entry);
                if (applied.gap) {
                  stream?.close();
                  stream = null;
                  void loadAndConnect();
                  return;
                }
                if (!applied.stale) commitTimeline(applied.state);
                if (frame.entry.clientMessageId) {
                  setLocalItems((prev) => prev.filter((item) => item.messageId !== frame.entry.clientMessageId));
                }
                setLiveTick((v) => v + 1);
                refreshAuxiliary();
              } else if (frame.type === "rewind") {
                const applied = applyRewindFrame(timelineRef.current, frame.epoch, frame.retirement);
                if (applied.gap) {
                  stream?.close();
                  stream = null;
                  void loadAndConnect();
                  return;
                }
                if (!applied.stale) commitTimeline(applied.state);
                refreshAuxiliary();
              }
            },
          },
        );
      }
    };
    void loadAndConnect();
    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      stream?.close();
    };
  }, [connectionId, activeAgentId, activeAgent?.archivedAt, detailReady, detailEndpointGen, visible, commitTimeline, refreshAuxiliary, refreshTick]);

  useEffect(() => {
    refreshAuxiliary();
  }, [refreshAuxiliary, refreshTick]);

  const loadEarlier = useCallback(async () => {
    if (!activeAgentId || loadingEarlier || !timelineRef.current.hasOlder || !timelineRef.current.startCursor) return;
    setLoadingEarlier(true);
    try {
      const page = await fetchFreeAgentTimelineApi(connectionId, activeAgentId, {
        direction: "before",
        cursor: timelineRef.current.startCursor,
        limit: 32,
      });
      if (page.available) {
        commitTimeline(applyChatPage(timelineRef.current, page, "prepend"));
      }
    } finally {
      setLoadingEarlier(false);
    }
  }, [connectionId, activeAgentId, loadingEarlier, commitTimeline]);

  const uploadFiles = useCallback(async (files: File[]): Promise<DisplayText | null> => {
    if (files.length === 0) return null;
    setUploadingCount((c) => c + files.length);
    let lastError: DisplayText | null = null;
    try {
      for (const file of files) {
        try {
          const receipt = await uploadConnectionFileApi(connectionId, file);
          setAttachments((prev) => [...prev, receipt]);
        } catch (err) {
          lastError = err instanceof ApiError ? err.displayText : errorText(err);
        }
      }
    } finally {
      setUploadingCount((c) => Math.max(0, c - files.length));
    }
    return lastError;
  }, [connectionId]);

  const removeAttachment = useCallback((uploadId: string) => {
    setAttachments((prev) => prev.filter((item) => item.uploadId !== uploadId));
  }, []);

  // Filter out local items already visible in timeline by exact 4-tuple (connectionId, endpointGeneration, agentId, messageId) (B9 / INV-7)
  const visibleLocalItems = useMemo(() => {
    const seenIds = new Set<string>();
    for (const entry of timeline.entries) {
      if (entry.clientMessageId) seenIds.add(entry.clientMessageId);
      if (entry.messageId) seenIds.add(entry.messageId);
    }
    return localItems.filter((item) => {
      const sameBinding =
        item.binding.connectionId === connectionId
        && item.binding.endpointGeneration === endpointGeneration
        && item.binding.agentId === activeAgentId;
      if (!sameBinding) return false;
      return !seenIds.has(item.messageId);
    });
  }, [timeline.entries, localItems, connectionId, endpointGeneration, activeAgentId]);

  const unknownItems = useMemo(
    () => visibleLocalItems.filter((item) => item.state === "unknown"),
    [visibleLocalItems],
  );

  const sendMessage = useCallback(async (
    text: string,
    activeTurnBehavior: "queue" | "steer",
  ): Promise<{ ok: true; status: "accepted" | "unknown" } | { ok: false; error: DisplayText }> => {
    if (!activeAgentId || unknownItems.length > 0) {
      return { ok: false, error: errorText(new Error("locked")) };
    }
    const clientMessageId = createClientMessageId();
    const messageId = freeChatMessageId(activeAgentId, clientMessageId);
    const binding = { connectionId, endpointGeneration, agentId: activeAgentId };
    const uploadIds = attachments.map((item) => item.uploadId);
    const behavior: "queue" | "steer" = stagedProviderSwitch ? "queue" : activeTurnBehavior;

    const local: SheetLocalItem = {
      key: `${connectionId}:${endpointGeneration}:${activeAgentId}:${messageId}`,
      messageId,
      clientMessageId,
      text,
      at: new Date().toISOString(),
      runId: null,
      binding,
      state: "pending",
      source: "chat",
      reason: null,
      reconcile: null,
    };
    setLocalItems((prev) => [...prev, local]);

    try {
      const res = await sendFreeAgentMessageApi(connectionId, activeAgentId, {
        text,
        clientMessageId,
        activeTurnBehavior: behavior,
        ...(uploadIds.length > 0 ? { uploadIds } : {}),
        ...(stagedProviderSwitch ? { providerSwitch: stagedProviderSwitch } : {}),
      });
      if (res.status === "accepted") {
        setAttachments([]);
        setStagedProviderSwitch(null);
        setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "queued" } : item)));
        refreshAuxiliary();
        refresh();
        return { ok: true, status: "accepted" };
      }
      setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "unknown", reason: "unconfirmed" } : item)));
      return { ok: true, status: "unknown" };
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) {
        setLocalItems((prev) => prev.filter((item) => item.key !== local.key));
        return { ok: false, error: err.displayText };
      }
      setLocalItems((prev) => prev.map((item) => (item.key === local.key ? { ...item, state: "unknown", reason: "unconfirmed" } : item)));
      return { ok: true, status: "unknown" };
    }
  }, [activeAgentId, connectionId, endpointGeneration, attachments, stagedProviderSwitch, unknownItems.length, refreshAuxiliary, refresh]);

  const reconcile = useCallback(async (item: SheetLocalItem) => {
    if (!activeAgentId || reconciling) return;
    setReconciling(true);
    try {
      const res = await fetchFreeMessageStatusApi(connectionId, activeAgentId, item.messageId);
      setLocalItems((prev) => {
        if (res.status === "not_sent") {
          // B9: Unlock composer when host confirms message was not sent.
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
      if (res.status === "confirmed_timeline" || res.status === "confirmed_queued") {
        refreshAuxiliary();
        refresh();
      }
    } catch {
      setLocalItems((prev) => prev.map((row) => (row.key === item.key ? { ...row, reconcile: "unknown" } : row)));
    } finally {
      setReconciling(false);
    }
  }, [connectionId, activeAgentId, reconciling, refreshAuxiliary, refresh]);

  const restoreArchivedAgent = useCallback(async () => {
    if (!activeAgentId || restoring) return false;
    setRestoring(true);
    setRestoreError(null);
    try {
      await restoreFreeAgentApi(connectionId, activeAgentId);
      refresh();
      return true;
    } catch (err) {
      setRestoreError(err instanceof ApiError ? err.displayText : errorText(err));
      return false;
    } finally {
      setRestoring(false);
    }
  }, [connectionId, activeAgentId, restoring, refresh]);

  const applyConfig = useCallback(async (patch: { provider?: string; modelId?: string | null; modeId?: string | null; thinkingOptionId?: string | null }) => {
    if (!activeAgentId) return;
    await applyFreeAgentConfigApi(connectionId, activeAgentId, patch);
    refresh();
  }, [connectionId, activeAgentId, refresh]);

  const stopAgent = useCallback(async () => {
    if (!activeAgentId) return;
    await cancelAgentApi({ kind: "free", connectionId, agentId: activeAgentId });
    refresh();
  }, [connectionId, activeAgentId, refresh]);

  const promoteQueued = useCallback(async (messageId: string) => {
    if (!activeAgentId) return;
    await promoteQueueItemApi({ kind: "free", connectionId, agentId: activeAgentId }, messageId);
    refreshAuxiliary();
  }, [connectionId, activeAgentId, refreshAuxiliary]);

  const withdrawQueued = useCallback(async (messageId: string) => {
    if (!activeAgentId) return;
    await withdrawQueueItemApi({ kind: "free", connectionId, agentId: activeAgentId }, messageId);
    refreshAuxiliary();
  }, [connectionId, activeAgentId, refreshAuxiliary]);

  const entries: ChatEntry[] = timeline.entries;

  return {
    detail,
    loading,
    error,
    activeAgent,
    entries,
    hasOlder: timeline.hasOlder,
    loadingEarlier,
    loadEarlier,
    archived: timelineArchived || activeAgent?.archivedAt != null,
    visibleLocalItems,
    unknownItems,
    reconciling,
    reconcile,
    queueItems,
    commands,
    subagents,
    attachments,
    uploadingCount,
    uploadFiles,
    removeAttachment,
    stagedProviderSwitch,
    setStagedProviderSwitch,
    sendMessage,
    applyConfig,
    stopAgent,
    promoteQueued,
    withdrawQueued,
    restoring,
    restoreError,
    restoreArchivedAgent,
    refresh,
    refreshDetailOnly,
    liveTick,
  };
}
