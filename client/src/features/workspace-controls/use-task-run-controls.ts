import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentCapabilitiesDto, AgentUsageDto, ConnectionDto, NormalizedAgent } from "@shared/dto/connection";
import type { ChatEntry } from "@shared/dto/stage-chat";
import type {
  AgentCommandDto,
  AgentQueueItemDto,
  HostControlFeaturesDto,
  RewindModeDto,
  SubagentItemDto,
  UploadedAttachmentReceiptDto,
  WorkspaceSummaryDto,
} from "@shared/dto/workspace-controls";
import { notify } from "@/components/ui/feedback";
import { ApiError } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { message } from "@/lib/messages";
import { createClientMessageId } from "@/views/detail/sheet/stage-chat-receipts";
import {
  cancelAgentApi,
  fetchAgentCommandsApi,
  fetchAgentQueueApi,
  fetchFreeAgentTimelineApi,
  fetchSubagentsApi,
  fetchSubagentTimelineApi,
  fetchWorkspaceDetail,
  forkAgentApi,
  promoteQueueItemApi,
  rewindAgentApi,
  uploadConnectionFileApi,
  withdrawQueueItemApi,
} from "./api";
import { supportedRewindModes } from "./rewind-dialog";

export type TaskActiveRunControlInfo = {
  runId: string;
  connectionId: string | null;
  workspaceId: string | null;
  agentId: string | null;
  driverType: string | null;
  status: string;
  provider: string | null;
  usage: AgentUsageDto | null;
};

export function useTaskRunControls({
  taskId,
  activeRun,
  connections,
  enabled,
  timelineVersion = "",
  onOpenWorkspace,
  onChanged,
}: {
  taskId: string;
  activeRun: TaskActiveRunControlInfo | null;
  connections: ConnectionDto[];
  enabled: boolean;
  timelineVersion?: string;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onChanged: () => void;
}) {
  const isPaseoRun = Boolean(
    enabled
    && activeRun
    && (activeRun.driverType ?? "paseo") === "paseo"
    && activeRun.connectionId
    && activeRun.agentId,
  );
  const runId = isPaseoRun ? activeRun!.runId : null;
  const connectionId = isPaseoRun ? activeRun!.connectionId! : null;
  const workspaceId = isPaseoRun ? activeRun!.workspaceId : null;
  const agentId = isPaseoRun ? activeRun!.agentId! : null;

  const [fetchedAgent, setFetchedAgent] = useState<NormalizedAgent | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummaryDto | null>(null);
  const [hostFeatures, setHostFeatures] = useState<HostControlFeaturesDto | null>(null);
  const [queueItems, setQueueItems] = useState<AgentQueueItemDto[]>([]);
  const [commands, setCommands] = useState<AgentCommandDto[]>([]);
  const [subagents, setSubagents] = useState<SubagentItemDto[]>([]);
  const [attachments, setAttachments] = useState<UploadedAttachmentReceiptDto[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [turnBehavior, setTurnBehavior] = useState<"queue" | "steer">("queue");
  const [stopping, setStopping] = useState(false);
  const [rewindTarget, setRewindTarget] = useState<ChatEntry | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const refreshSeqRef = useRef(0);

  const conn = useMemo(
    () => (connectionId ? connections.find((c) => c.id === connectionId) ?? null : null),
    [connections, connectionId],
  );
  const connAgent = useMemo(
    () => (agentId ? conn?.agents.find((a) => a.id === agentId) ?? null : null),
    [conn, agentId],
  );

  const liveAgent = fetchedAgent ?? connAgent;
  const effectiveHostFeatures = hostFeatures ?? conn?.hostFeatures ?? null;

  const refreshLiveMeta = useCallback(() => {
    if (!connectionId || !agentId) return;
    const seq = ++refreshSeqRef.current;
    if (workspaceId) {
      void fetchWorkspaceDetail(connectionId, workspaceId)
        .then((res) => {
          if (refreshSeqRef.current !== seq) return;
          setHostFeatures(res.hostFeatures ?? null);
          setWorkspace(res.workspace ?? null);
          setFetchedAgent(res.agents.find((a) => a.id === agentId) ?? null);
        })
        .catch(() => {});
      return;
    }
    void fetchFreeAgentTimelineApi(connectionId, agentId, { direction: "tail", limit: 1 })
      .then((res) => {
        if (refreshSeqRef.current !== seq) return;
        setFetchedAgent(res.available ? res.agent : null);
      })
      .catch(() => {});
  }, [connectionId, workspaceId, agentId]);

  const refresh = useCallback(() => {
    if (!runId) return;
    const scope = { kind: "task" as const, taskId, runId };
    void fetchAgentQueueApi(scope).then((res) => setQueueItems(Array.isArray(res?.items) ? res.items : [])).catch(() => {});
    void fetchAgentCommandsApi(scope).then((res) => setCommands(Array.isArray(res?.commands) ? res.commands : [])).catch(() => {});
    void fetchSubagentsApi(scope).then((res) => setSubagents(Array.isArray(res?.subagents) ? res.subagents : [])).catch(() => {});
    refreshLiveMeta();
  }, [taskId, runId, refreshLiveMeta]);

  useEffect(() => {
    setAttachments([]);
    setFetchedAgent(null);
    setWorkspace(null);
    setHostFeatures(null);
    setQueueItems([]);
    setCommands([]);
    setSubagents([]);
    setRewindTarget(null);
    if (runId) refresh();
  }, [taskId, runId, refresh]);

  const prevTimelineVersionRef = useRef(timelineVersion);
  useEffect(() => {
    if (prevTimelineVersionRef.current === timelineVersion) return;
    prevTimelineVersionRef.current = timelineVersion;
    if (!runId) return;
    const scope = { kind: "task" as const, taskId, runId };
    void fetchAgentQueueApi(scope).then((res) => setQueueItems(Array.isArray(res?.items) ? res.items : [])).catch(() => {});
    void fetchSubagentsApi(scope).then((res) => setSubagents(Array.isArray(res?.subagents) ? res.subagents : [])).catch(() => {});
    refreshLiveMeta();
  }, [timelineVersion, taskId, runId, refreshLiveMeta]);

  const uploadFiles = useCallback(async (files: File[]) => {
    if (!connectionId || files.length === 0) return;
    setUploadingCount((c) => c + files.length);
    try {
      for (const file of files) {
        try {
          const receipt = await uploadConnectionFileApi(connectionId, file);
          setAttachments((prev) => [...prev, receipt]);
        } catch (err) {
          notify(err instanceof ApiError ? err.displayText : errorText(err));
        }
      }
    } finally {
      setUploadingCount((c) => Math.max(0, c - files.length));
    }
  }, [connectionId]);

  const removeAttachment = useCallback((uploadId: string) => {
    setAttachments((prev) => prev.filter((item) => item.uploadId !== uploadId));
  }, []);

  const clearAttachments = useCallback(() => setAttachments([]), []);

  const stop = useCallback(async () => {
    if (!runId || stopping) return;
    setStopping(true);
    try {
      await cancelAgentApi({ kind: "task", taskId, runId });
      notify(message("ctrlStoppedAgent"));
      onChanged();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setStopping(false);
    }
  }, [taskId, runId, stopping, onChanged]);

  const promote = useCallback(async (messageId: string) => {
    if (!runId) return;
    try {
      await promoteQueueItemApi({ kind: "task", taskId, runId }, messageId);
      notify(message("ctrlQueuePromoted"));
      refresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }, [taskId, runId, refresh]);

  const withdraw = useCallback(async (messageId: string) => {
    if (!runId) return;
    try {
      await withdrawQueueItemApi({ kind: "task", taskId, runId }, messageId);
      notify(message("ctrlQueueWithdrawn"));
      refresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }, [taskId, runId, refresh]);

  const fork = useCallback(async (entry: ChatEntry) => {
    if (!runId) return;
    try {
      const res = await forkAgentApi(
        { kind: "task", taskId, runId },
        {
          clientRequestId: createClientMessageId(),
          ...(entry.messageId ? { boundaryMessageId: entry.messageId } : {}),
        },
      );
      if (res.status === "created") {
        notify(message("ctrlForkCreated"));
        const targetWs = res.workspaceId || activeRun?.workspaceId;
        if (targetWs) onOpenWorkspace?.(res.connectionId, targetWs, res.agent.id);
      } else {
        notify(message("ctrlForkUnknown"));
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    }
  }, [taskId, runId, activeRun?.workspaceId, onOpenWorkspace]);

  const confirmRewind = useCallback(async (mode: RewindModeDto, confirmFiles: boolean) => {
    if (!runId || !rewindTarget?.messageId) return;
    setRewinding(true);
    try {
      await rewindAgentApi(
        { kind: "task", taskId, runId },
        { messageId: rewindTarget.messageId, mode, confirmFiles },
      );
      notify(message("ctrlRewindSuccess"));
      setRewindTarget(null);
      onChanged();
    } catch (err) {
      notify(err instanceof ApiError ? err.displayText : errorText(err));
    } finally {
      setRewinding(false);
    }
  }, [taskId, runId, rewindTarget, onChanged]);

  const loadSubagentTimeline = useCallback(async (subagentId: string) => {
    if (!runId) return { subagentId, source: "provider" as const, entries: [], hasOlder: false };
    return fetchSubagentTimelineApi({ kind: "task", taskId, runId }, subagentId);
  }, [taskId, runId]);

  const capabilities: AgentCapabilitiesDto | undefined = liveAgent?.capabilities;
  const rewindModes = useMemo(() => supportedRewindModes(capabilities), [capabilities]);
  const isRunning = liveAgent
    ? (liveAgent.status === "running" || liveAgent.status === "initializing")
    : activeRun?.status === "running";
  const usage: AgentUsageDto | null | undefined = liveAgent?.lastUsage ?? activeRun?.usage;
  const modelConfig = {
    provider: liveAgent?.provider ?? activeRun?.provider?.split("/")[0] ?? "",
    modelId: liveAgent?.model ?? (activeRun?.provider?.includes("/") ? activeRun.provider.slice(activeRun.provider.indexOf("/") + 1) : activeRun?.provider ?? null),
    modeId: liveAgent?.modeId ?? null,
    thinkingOptionId: liveAgent?.thinkingOptionId ?? null,
  };

  return {
    active: isPaseoRun,
    connectionId,
    workspaceId: activeRun?.workspaceId ?? null,
    workspace,
    hostFeatures: effectiveHostFeatures,
    isRunning,
    usage,
    modelConfig,
    queueItems,
    commands,
    subagents,
    attachments,
    uploadingCount,
    uploadFiles,
    removeAttachment,
    clearAttachments,
    turnBehavior,
    setTurnBehavior,
    stopping,
    stop,
    promote,
    withdraw,
    fork,
    rewindTarget,
    setRewindTarget,
    rewindModes,
    rewinding,
    confirmRewind,
    loadSubagentTimeline,
    refresh,
  };
}
