import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { WorkspaceSummaryDto } from "@shared/dto/workspace-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { fetchRecentWorkspaces } from "@/features/workspace-controls/api";

function workspaceDotTone(ws: WorkspaceSummaryDto): "primary" | "danger" | "neutral" {
  if (ws.archivedAt) return "neutral";
  if (ws.runningCount > 0 || ws.status === "running") return "primary";
  if (ws.status === "failed") return "danger";
  return "neutral";
}

export function RecentWorkspacesBand({
  connections,
  revision = 0,
  visible = true,
  onOpenWorkspace,
}: {
  connections: ConnectionDto[];
  revision?: number;
  visible?: boolean;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [workspaces, setWorkspaces] = useState<WorkspaceSummaryDto[]>([]);
  const [degraded, setDegraded] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const hasPaseoHost = connections.some((conn) => (conn.driverType ?? "paseo") === "paseo");

  useEffect(() => {
    if (!hasPaseoHost || !visible) return;
    let cancelled = false;
    void fetchRecentWorkspaces(4)
      .then((res) => {
        if (cancelled) return;
        setWorkspaces(Array.isArray(res?.workspaces) ? res.workspaces : []);
        setDegraded(Array.isArray(res?.degradedConnections) && res.degradedConnections.length > 0);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => { cancelled = true; };
  }, [hasPaseoHost, visible, revision]);

  if (!hasPaseoHost || !loaded || workspaces.length === 0) return null;

  const first = workspaces[0] ?? null;

  return (
    <section className="band" id="overview-recent-workspaces" aria-labelledby="band-recent-ws-h">
      <div className="band-head">
        <div className="band-title-group">
          <h2 id="band-recent-ws-h">{t("recentWorkspacesTitle")}</h2>
          <span className="meta tabular-nums">{workspaces.length}</span>
        </div>
        {first && onOpenWorkspace ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenWorkspace(first.connectionId, first.id)}>
            {t("openFreeWorkspaceSheet")}
          </Button>
        ) : null}
      </div>
      {degraded ? <p className="tiny">{t("recentWorkspacesDegraded")}</p> : null}
      <div className="stream-list">
        {workspaces.map((ws) => {
          const when = ws.activityAt ?? ws.updatedAt;
          const subtitle = [ws.connectionName, ws.branch, t("workspaceAgentCount", ws.agentCount)].filter(Boolean).join(" · ");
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
                <span className="meta mono">{subtitle}</span>
              </span>
              <span className="stream-right">
                {when ? <span className="meta">{formatWhen(when, language)}</span> : null}
                <ChevronRight size={14} aria-hidden="true" />
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
