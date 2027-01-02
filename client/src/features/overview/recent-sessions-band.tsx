import { useEffect, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import {
  freeSessionStatusLabelKey,
  hasAnyPaseoHost,
  listLivePaseoHosts,
  projectLiveFreeSessions,
  type ProjectedFreeSession,
} from "@/lib/free-sessions";
import { useLanguage, useTranslator } from "@/lib/language";
import { fetchRecentWorkspaces } from "@/features/workspace-controls/api";

const DEFAULT_VISIBLE_LIMIT = 8;

type BandMode = "sessions" | "workspaces";

function workspaceDotTone(ws: WorkspaceSummaryDto): "primary" | "danger" | "neutral" {
  if (ws.archivedAt) return "neutral";
  if (ws.runningCount > 0 || ws.status === "running") return "primary";
  if (ws.status === "failed") return "danger";
  return "neutral";
}

function formatDirBranch(session: ProjectedFreeSession): string {
  if (session.dirName && session.branch) return `${session.dirName} (${session.branch})`;
  return session.dirName || session.branch || "";
}

export function RecentSessionsBand({
  connections,
  revision = 0,
  visible = true,
  includeResumable = false,
  onIncludeResumableChange,
  onOpenFreeSession,
  onOpenWorkspace,
  onOpenAgents,
}: {
  connections: ConnectionDto[];
  revision?: number;
  visible?: boolean;
  includeResumable?: boolean;
  onIncludeResumableChange?: (next: boolean) => void;
  onOpenFreeSession?: (session: ProjectedFreeSession) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onOpenAgents?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [mode, setMode] = useState<BandMode>("sessions");
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const [expandedAll, setExpandedAll] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummaryDto[]>([]);
  const [workspacesDegraded, setWorkspacesDegraded] = useState(false);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);

  const hasPaseo = useMemo(() => hasAnyPaseoHost(connections), [connections]);
  const liveHosts = useMemo(() => listLivePaseoHosts(connections), [connections]);
  const allSessions = useMemo(
    () => projectLiveFreeSessions(connections, { includeResumable }),
    [connections, includeResumable],
  );

  const activeHostId = selectedHostId !== "all" && liveHosts.some((host) => host.id === selectedHostId)
    ? selectedHostId
    : "all";

  const filteredSessions = useMemo(
    () => (activeHostId === "all" ? allSessions : allSessions.filter((item) => item.connectionId === activeHostId)),
    [allSessions, activeHostId],
  );

  const hostCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of allSessions) {
      counts.set(session.connectionId, (counts.get(session.connectionId) ?? 0) + 1);
    }
    return counts;
  }, [allSessions]);

  useEffect(() => {
    if (mode !== "workspaces" || !hasPaseo || !visible) return;
    let cancelled = false;
    setWorkspacesLoading(true);
    void fetchRecentWorkspaces(12)
      .then((res) => {
        if (cancelled) return;
        setWorkspaces(Array.isArray(res?.workspaces) ? res.workspaces : []);
        setWorkspacesDegraded(Array.isArray(res?.degradedConnections) && res.degradedConnections.length > 0);
        setWorkspacesLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setWorkspacesLoaded(true);
      })
      .finally(() => {
        if (!cancelled) setWorkspacesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, hasPaseo, visible, revision]);

  if (!hasPaseo) return null;

  const isOffline = liveHosts.length === 0;
  const shownSessions = expandedAll ? filteredSessions : filteredSessions.slice(0, DEFAULT_VISIBLE_LIMIT);
  const hiddenCount = filteredSessions.length - shownSessions.length;
  const headerCount = mode === "workspaces" ? workspaces.length : filteredSessions.length;

  const handleOpenSession = (session: ProjectedFreeSession) => {
    if (onOpenFreeSession) {
      onOpenFreeSession(session);
      return;
    }
    if (session.workspaceId) {
      onOpenWorkspace?.(session.connectionId, session.workspaceId, session.id);
    }
  };

  return (
    <section className="band" id="overview-recent-sessions" aria-labelledby="band-recent-sessions-h">
      <div className="band-head">
        <div className="band-title-group">
          <h2 id="band-recent-sessions-h">{t("recentSessionsTitle")}</h2>
          <span className="meta tabular-nums">{headerCount}</span>
        </div>
        <div className="band-tools">
          {mode === "sessions" && !isOffline && onIncludeResumableChange ? (
            <label className="quiet-toggle">
              <input
                type="checkbox"
                checked={includeResumable}
                onChange={(event) => onIncludeResumableChange(event.target.checked)}
              />
              <span>{t("recentSessionsIncludeResumable")}</span>
            </label>
          ) : null}
          <div className="seg" role="group" aria-label={t("recentSessionsViewSwitch")}>
            <button
              type="button"
              aria-pressed={mode === "sessions"}
              onClick={() => setMode("sessions")}
            >
              {t("recentSessionsModeChats")}
            </button>
            <button
              type="button"
              aria-pressed={mode === "workspaces"}
              onClick={() => setMode("workspaces")}
            >
              {t("recentSessionsModeWorkspaces")}
            </button>
          </div>
        </div>
      </div>

      {mode === "sessions" && liveHosts.length >= 2 ? (
        <div className="session-host-bar">
          <div className="host-pill-group" role="group" aria-label={t("recentSessionsHostFilter")}>
            <button
              type="button"
              className="host-pill"
              data-host-filter="all"
              aria-pressed={activeHostId === "all"}
              onClick={() => setSelectedHostId("all")}
            >
              <span>{t("recentSessionsAllHosts")}</span>
              <span className="host-pill-count">{allSessions.length}</span>
            </button>
            {liveHosts.map((host) => (
              <button
                key={host.id}
                type="button"
                className="host-pill"
                data-host-filter={host.id}
                aria-pressed={activeHostId === host.id}
                onClick={() => setSelectedHostId(host.id)}
              >
                <span>{host.name}</span>
                <span className="host-pill-count">{hostCounts.get(host.id) ?? 0}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {mode === "workspaces" ? (
        <>
          {workspacesDegraded ? <p className="tiny">{t("recentWorkspacesDegraded")}</p> : null}
          {workspacesLoading && !workspacesLoaded ? (
            <div className="band-empty">
              <div className="band-empty-copy">
                <span>{t("readingLocalData")}</span>
              </div>
            </div>
          ) : workspaces.length === 0 ? (
            <div className="band-empty">
              <div className="band-empty-copy">
                <strong>{isOffline ? t("freeSessionsOfflineTitle") : t("recentWorkspacesEmpty")}</strong>
                {isOffline ? <span>{t("freeSessionsOfflineDesc")}</span> : null}
              </div>
              {isOffline && onOpenAgents ? (
                <Button type="button" size="sm" variant="outline" onClick={onOpenAgents}>
                  {t("freeSessionManageHosts")}
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="stream-list">
              {workspaces.map((ws) => {
                const when = ws.activityAt ?? ws.updatedAt;
                const timeText = when ? formatWhen(when, language) : "";
                const heading = ws.projectName && ws.title && ws.title !== ws.projectName
                  ? `${ws.projectName} · ${ws.title}`
                  : ws.title || ws.name;
                return (
                  <button
                    key={`${ws.connectionId}:${ws.id}`}
                    type="button"
                    className="stream-row ws-recent-row"
                    onClick={() => onOpenWorkspace?.(ws.connectionId, ws.id)}
                  >
                    <span className="stream-main">
                      <span className="stream-title-row">
                        <i className={`dot ${workspaceDotTone(ws)}`} aria-hidden="true" />
                        <span className="stream-title">{heading}</span>
                        {ws.archivedAt ? (
                          <Badge tone="neutral">{t("workspaceStatusArchived")}</Badge>
                        ) : ws.runningCount > 0 ? (
                          <Badge tone="primary">{t("workspaceStatusRunning")}</Badge>
                        ) : null}
                      </span>
                      <span className="session-meta-line">
                        <span className="session-meta-seg session-meta-fixed">{ws.connectionName}</span>
                        {ws.branch ? (
                          <>
                            <span className="session-meta-sep" aria-hidden="true">·</span>
                            <span className="session-meta-seg mono">{ws.branch}</span>
                          </>
                        ) : null}
                        <span className="session-meta-sep" aria-hidden="true">·</span>
                        <span className="session-meta-seg session-meta-fixed tabular-nums">{t("workspaceAgentCount", ws.agentCount)}</span>
                        {timeText ? <span className="session-meta-mobile-time">{timeText}</span> : null}
                      </span>
                    </span>
                    <span className="stream-right">
                      {timeText ? <span className="meta tabular-nums">{timeText}</span> : null}
                      <ChevronRight className="stream-chev" size={14} aria-hidden="true" />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      ) : isOffline ? (
        <div className="band-empty">
          <div className="band-empty-copy">
            <strong>{t("freeSessionsOfflineTitle")}</strong>
            <span>{t("freeSessionsOfflineDesc")}</span>
          </div>
          {onOpenAgents ? (
            <Button type="button" size="sm" variant="outline" onClick={onOpenAgents}>
              {t("freeSessionManageHosts")}
            </Button>
          ) : null}
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="band-empty">
          <div className="band-empty-copy">
            <strong>{t("freeSessionsEmptyTitle")}</strong>
            <span>{t("freeSessionsEmptyDesc")}</span>
          </div>
        </div>
      ) : (
        <div className="stream-list">
          {shownSessions.map((session) => {
            const statusKey = freeSessionStatusLabelKey(session.state);
            const dirBranch = formatDirBranch(session);
            const modelLabel = session.model ?? session.provider;
            const timeText = formatWhen(session.activityAt, language);
            return (
              <button
                key={`${session.connectionId}:${session.id}`}
                type="button"
                className="stream-row session-stream-row"
                data-session-id={session.id}
                data-connection-id={session.connectionId}
                data-attention={session.attention ? "true" : undefined}
                data-resumable={session.resumable ? "true" : undefined}
                onClick={() => handleOpenSession(session)}
              >
                <span className="stream-main">
                  <span className="stream-title-row">
                    <i className={`dot ${session.dotTone}`} aria-hidden="true" />
                    <span className="stream-title" title={session.title}>{session.title}</span>
                    {session.badgeTone && statusKey ? (
                      <Badge tone={session.badgeTone}>{t(statusKey)}</Badge>
                    ) : null}
                  </span>
                  <span className="session-meta-line">
                    <span className="session-meta-seg session-meta-fixed">{session.hostName}</span>
                    {dirBranch ? (
                      <>
                        <span className="session-meta-sep" aria-hidden="true">·</span>
                        <span className="session-meta-seg mono" title={session.cwd}>{dirBranch}</span>
                      </>
                    ) : null}
                    {modelLabel ? (
                      <>
                        <span className="session-meta-sep session-meta-model-sep" aria-hidden="true">·</span>
                        <span className="session-meta-seg session-meta-model">{modelLabel}</span>
                      </>
                    ) : null}
                    <span className="session-meta-mobile-time">{timeText}</span>
                  </span>
                </span>
                <span className="stream-right">
                  <span className="meta tabular-nums">{timeText}</span>
                  <ChevronRight className="stream-chev" size={14} aria-hidden="true" />
                </span>
              </button>
            );
          })}
          {filteredSessions.length > DEFAULT_VISIBLE_LIMIT ? (
            <button
              type="button"
              className="session-expand-row"
              onClick={() => setExpandedAll((current) => !current)}
            >
              {expandedAll ? t("recentSessionsCollapse") : t("recentSessionsExpandAll", hiddenCount)}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
