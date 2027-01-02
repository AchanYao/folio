import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto } from "@shared/dto/task";
import { HighlightMatch } from "@/components/highlight-match";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import {
  freeSessionStatusLabelKey,
  listLivePaseoHosts,
  projectLiveFreeSessions,
  type ProjectedFreeSession,
} from "@/lib/free-sessions";
import { useLanguage, useTranslator } from "@/lib/language";
import type { ShortcutPlatform } from "@/lib/shortcuts";

function taskStatusDot(status: TaskDto["status"]): "primary" | "warning" | "danger" | "neutral" {
  if (status === "in_progress") return "primary";
  if (status === "awaiting_review") return "warning";
  if (status === "blocked") return "danger";
  return "neutral";
}

export const SESSION_DRAWER_ID = "site-session-drawer";

export function SessionDrawer({
  open,
  connections,
  activeTasks,
  platform,
  currentConnectionId = null,
  currentAgentId = null,
  currentTaskId = null,
  includeResumable,
  onIncludeResumableChange,
  onClose,
  onOpenSession,
  onOpenTask,
  onOpenSearch,
  onOpenAgents,
}: {
  open: boolean;
  connections: ConnectionDto[];
  activeTasks: TaskDto[];
  platform: ShortcutPlatform;
  currentConnectionId?: string | null;
  currentAgentId?: string | null;
  currentTaskId?: string | null;
  includeResumable: boolean;
  onIncludeResumableChange: (next: boolean) => void;
  onClose: (restoreFocus?: boolean) => void;
  onOpenSession: (session: ProjectedFreeSession) => void;
  onOpenTask: (taskId: string) => void;
  onOpenSearch: () => void;
  onOpenAgents: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [filter, setFilter] = useState("");
  const [selectedHostId, setSelectedHostId] = useState<string>("all");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const liveHosts = useMemo(() => listLivePaseoHosts(connections), [connections]);
  const allSessions = useMemo(
    () => projectLiveFreeSessions(connections, { includeResumable }),
    [connections, includeResumable],
  );

  const activeHostId = selectedHostId !== "all" && liveHosts.some((host) => host.id === selectedHostId)
    ? selectedHostId
    : "all";

  const hostCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of allSessions) {
      counts.set(session.connectionId, (counts.get(session.connectionId) ?? 0) + 1);
    }
    return counts;
  }, [allSessions]);

  const filteredSessions = useMemo(
    () => projectLiveFreeSessions(connections, {
      includeResumable,
      connectionId: activeHostId === "all" ? null : activeHostId,
      query: filter,
    }),
    [connections, includeResumable, activeHostId, filter],
  );

  const filteredTasks = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return activeTasks
      .filter((task) => task.status !== "done" && task.status !== "closed")
      .filter((task) => {
        if (!needle) return true;
        return [
          task.title,
          task.id,
          task.projectName,
          task.currentStageName ?? "",
        ].some((field) => field.toLowerCase().includes(needle));
      });
  }, [activeTasks, filter]);

  if (!open) return null;

  const modDrawer = platform === "apple" ? "⌘B" : "Ctrl B";
  const modSearch = platform === "apple" ? "⌘K" : "Ctrl K";
  const isOffline = liveHosts.length === 0;
  const hasFilter = filter.trim().length > 0;

  return (
    <div className="session-drawer-layer" data-open="true">
      <div
        className="session-drawer-backdrop"
        aria-hidden="true"
        onClick={() => onClose(true)}
      />
      <aside
        id={SESSION_DRAWER_ID}
        className="session-drawer"
        role="region"
        aria-label={t("sessionDrawerTitle")}
      >
        <div className="drawer-head">
          <div className="drawer-head-title">
            <h2>{t("sessionDrawerTitle")}</h2>
            <kbd className="kbd hide-mob">{modDrawer}</kbd>
          </div>
          <button
            type="button"
            className="drawer-close"
            aria-label={t("sessionDrawerClose")}
            title={t("sessionDrawerClose")}
            onClick={() => onClose(true)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="drawer-controls">
          <div className="drawer-search-box">
            <Search size={13} className="drawer-search-icon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              className="drawer-search-input"
              aria-label={t("sessionDrawerFilterPlaceholder")}
              placeholder={t("sessionDrawerFilterPlaceholder")}
              autoComplete="off"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter.length > 0 ? (
              <button
                type="button"
                className="drawer-search-clear"
                aria-label={t("clearSearch")}
                onClick={() => {
                  setFilter("");
                  inputRef.current?.focus();
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {liveHosts.length >= 2 ? (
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
        </div>

        <div className="drawer-body">
          {hasFilter && filteredSessions.length === 0 && filteredTasks.length === 0 ? (
            <div className="drawer-empty-state">
              <p className="tiny">{t("sessionDrawerEmptyFilter")}</p>
            </div>
          ) : (
            <>
              <section className="drawer-section" aria-label={t("sessionDrawerFreeSection")}>
                <div className="drawer-section-head">
                  <span>{t("sessionDrawerFreeSection")}</span>
                  <span className="tabular-nums">{filteredSessions.length}</span>
                </div>
                {isOffline ? (
                  <div className="drawer-empty-state">
                    <p className="tiny">{t("freeSessionsOfflineTitle")}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onClose(false);
                        onOpenAgents();
                      }}
                    >
                      {t("freeSessionManageHosts")}
                    </Button>
                  </div>
                ) : filteredSessions.length === 0 ? (
                  <p className="tiny drawer-empty-inline">
                    {hasFilter ? t("sessionDrawerEmptyFilter") : t("freeSessionsEmptyTitle")}
                  </p>
                ) : (
                  filteredSessions.map((session) => {
                    const statusKey = freeSessionStatusLabelKey(session.state);
                    const isCurrent = Boolean(
                      currentAgentId
                      && currentAgentId === session.id
                      && (!currentConnectionId || currentConnectionId === session.connectionId),
                    );
                    const pathMeta = session.dirName
                      ? `${session.hostName} · ${session.dirName}`
                      : session.hostName;
                    return (
                      <button
                        key={`${session.connectionId}:${session.id}`}
                        type="button"
                        className="drawer-item"
                        data-drawer-session={session.id}
                        data-connection-id={session.connectionId}
                        data-current={isCurrent ? "true" : undefined}
                        data-attention={session.attention ? "true" : undefined}
                        data-resumable={session.resumable ? "true" : undefined}
                        aria-current={isCurrent ? "true" : undefined}
                        onClick={() => onOpenSession(session)}
                      >
                        <span className="drawer-item-top">
                          <i className={`dot ${session.dotTone}`} aria-hidden="true" />
                          <span className="drawer-item-title" title={session.title}>
                            <HighlightMatch text={session.title} query={filter} />
                          </span>
                          <span className="drawer-item-time">{formatWhen(session.activityAt, language)}</span>
                        </span>
                        <span className="drawer-item-sub">
                          <span className="drawer-item-path" title={session.cwd}>
                            <HighlightMatch text={pathMeta} query={filter} />
                          </span>
                          {session.badgeTone && statusKey ? (
                            <span className="drawer-status-tag" data-tone={session.badgeTone}>
                              {t(statusKey)}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </section>

              <section className="drawer-section drawer-section-tasks" aria-label={t("sessionDrawerTasksSection")}>
                <div className="drawer-section-head">
                  <span>{t("sessionDrawerTasksSection")}</span>
                  <span className="tabular-nums">{filteredTasks.length}</span>
                </div>
                {filteredTasks.length === 0 ? (
                  <p className="tiny drawer-empty-inline">{t("noActiveTasks")}</p>
                ) : (
                  filteredTasks.map((task) => {
                    const isCurrent = Boolean(currentTaskId && currentTaskId === task.id);
                    const sub = task.currentStageName?.trim()
                      ? `${task.projectName} · ${task.currentStageName}`
                      : task.projectName;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className="drawer-item"
                        data-drawer-task={task.id}
                        data-current={isCurrent ? "true" : undefined}
                        aria-current={isCurrent ? "true" : undefined}
                        onClick={() => {
                          onClose(false);
                          onOpenTask(task.id);
                        }}
                      >
                        <span className="drawer-item-top">
                          <i className={`dot ${taskStatusDot(task.status)}`} aria-hidden="true" />
                          <span className="drawer-item-title" title={task.title}>
                            <HighlightMatch text={task.title} query={filter} />
                          </span>
                          <span className="drawer-item-time">{formatWhen(task.updatedAt, language)}</span>
                        </span>
                        <span className="drawer-item-sub">
                          <span className="drawer-item-path">
                            <HighlightMatch text={sub} query={filter} />
                          </span>
                        </span>
                      </button>
                    );
                  })
                )}
              </section>
            </>
          )}
        </div>

        <div className="drawer-foot">
          <label className="quiet-toggle">
            <input
              type="checkbox"
              checked={includeResumable}
              onChange={(event) => onIncludeResumableChange(event.target.checked)}
            />
            <span>{t("recentSessionsIncludeResumable")}</span>
          </label>
          <button
            type="button"
            className="drawer-cmd-link"
            onClick={() => {
              onClose(false);
              onOpenSearch();
            }}
          >
            <span>{t("sessionDrawerGlobalSearch")}</span>
            <kbd className="kbd hide-mob">{modSearch}</kbd>
          </button>
        </div>
      </aside>
    </div>
  );
}
