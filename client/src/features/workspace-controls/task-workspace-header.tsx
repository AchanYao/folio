import { useEffect, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { StageRunDto } from "@shared/dto/workflow";
import type { WorkspaceDetailResponseDto } from "@shared/dto/workspace-controls";
import { fetchWorkspaceDetail } from "./api";
import { WorkspaceHeader } from "./workspace-header";

/**
 * Layer 2 Task Sheet header strip (D2 = o1).
 * Zero DOM for Webhook / non-Paseo runs. Clicking sibling agents or `+ New Agent`
 * navigates to `/workspaces/:cid/:wid?agent=...` and NEVER mutates the task's `currentRunId`.
 */
export function TaskWorkspaceHeader({
  activeRun,
  connections,
  onOpenWorkspace,
}: {
  activeRun: StageRunDto | null;
  connections: ConnectionDto[];
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const [detail, setDetail] = useState<WorkspaceDetailResponseDto | null>(null);
  const [tick, setTick] = useState(0);

  const isPaseo = Boolean(
    activeRun
    && activeRun.kind === "agent"
    && (activeRun.driverType ?? "paseo") === "paseo"
    && activeRun.connectionId
    && activeRun.paseoWorkspaceId
    && activeRun.paseoEndpointGeneration != null,
  );
  const connectionId = isPaseo ? activeRun!.connectionId! : null;
  const workspaceId = isPaseo ? activeRun!.paseoWorkspaceId! : null;
  const currentAgentId = isPaseo ? activeRun!.paseoAgentId ?? null : null;

  useEffect(() => {
    if (!connectionId || !workspaceId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    void fetchWorkspaceDetail(connectionId, workspaceId)
      .then((res) => {
        if (!cancelled) setDetail(res && res.workspace && Array.isArray(res.agents) ? res : null);
      })
      .catch(() => { if (!cancelled) setDetail(null); });
    return () => { cancelled = true; };
  }, [connectionId, workspaceId, tick]);

  const catalog = connectionId ? (connections.find((c) => c.id === connectionId)?.modelCatalog ?? null) : null;

  if (!isPaseo || !connectionId || !workspaceId || !detail) return null;

  return (
    <WorkspaceHeader
      mode="task"
      connectionId={connectionId}
      connectionName={detail.connectionName}
      workspace={detail.workspace}
      agents={detail.agents}
      activeAgentId={currentAgentId}
      managedTaskOwner={detail.managedTaskOwner}
      hostFeatures={detail.hostFeatures}
      providers={catalog?.providers ?? []}
      onSelectWorkspace={(cid, wid) => onOpenWorkspace?.(cid, wid, null)}
      onSelectAgent={(aid) => {
        if (aid === currentAgentId) return;
        onOpenWorkspace?.(connectionId, workspaceId, aid);
      }}
      onRefresh={() => setTick((v) => v + 1)}
      onNewAgentCreated={(aid) => onOpenWorkspace?.(connectionId, workspaceId, aid)}
    />
  );
}
