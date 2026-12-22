import { ChevronDown, ChevronRight, ExternalLink, GitBranch, MessageSquare, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentActivityPreviewDto, AgentViewDto, ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { ExecutionKind } from "@shared/liveness";
import {
  buildFleetForest,
  classifyFleetHealth,
  isActiveFleetAgent,
  isAgentLinkedToTask,
  resolveLinkedTask,
  type FleetFilter,
  type FleetHealth,
  type FleetTreeNode,
} from "@shared/fleet-tree";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText, type MessageKey } from "@/lib/messages";
import { PromoteSessionDialog } from "./promote-session-dialog";

type ViewMode = "tree" | "flat";

type ActivityState =
  | { status: "loading" }
  | { status: "ready"; data: AgentActivityPreviewDto }
  | { status: "error"; error: DisplayText };

const sessionLabels: Record<ExecutionKind, MessageKey> = {
  none: "hostSessionNoSnapshot",
  running: "hostSessionRunning",
  idle: "hostSessionIdle",
  finished_turn: "hostSessionFinished",
  permission: "hostSessionPermission",
  error: "hostSessionError",
  closed: "hostSessionClosed",
  initializing: "hostSessionStarting",
  unconfirmed: "hostSessionUnconfirmed",
  unknown: "hostSessionUnknown",
};

function statusTone(agent: AgentViewDto, health: FleetHealth): BadgeTone {
  if (agent.snapshot === "stale") return "danger";
  if (health === "running") return "primary";
  if (agent.execution === "finished_turn") return "warning";
  if (health === "attention" || health === "unconfirmed") return "danger";
  return "neutral";
}

function statusText(agent: AgentViewDto, t: ReturnType<typeof useTranslator>): string {
  const execution = t(sessionLabels[agent.execution as ExecutionKind] ?? "hostSessionUnknown");
  if (agent.snapshot === "stale" && agent.execution !== "unconfirmed") {
    return t("hostSessionStale", execution);
  }
  return execution;
}

function pathBasename(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) || normalized : normalized;
}

function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) {
    const val = (count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1).replace(/\.0$/, "");
    return `${val}M`;
  }
  if (count >= 1_000) {
    const val = (count / 1_000).toFixed(count >= 100_000 ? 0 : 1).replace(/\.0$/, "");
    return `${val}k`;
  }
  return String(count);
}

function contextRatio(used: number | null | undefined, max: number | null | undefined): number | null {
  if (typeof used !== "number" || typeof max !== "number" || max <= 0) return null;
  return Math.max(0, Math.min(1, used / max));
}

function contextTone(ratio: number | null): "primary" | "warning" | "danger" {
  if (ratio === null || ratio < 0.7) return "primary";
  if (ratio < 0.9) return "warning";
  return "danger";
}

export function SessionFleetBoard({
  connection,
  projects = [],
  onOpenTask,
  onRefresh,
}: {
  connection: ConnectionDto;
  projects?: readonly ProjectDto[];
  onOpenTask?: (taskId: string) => void;
  onRefresh?: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const agents = connection.agents;
  const activeCount = agents.filter(isActiveFleetAgent).length;

  const [scope, setScope] = useState<"active" | "all">(activeCount > 0 ? "active" : "all");
  const [filter, setFilter] = useState<FleetFilter>("all");
  const [userMode, setUserMode] = useState<ViewMode | null>(null);
  const [expandedFlat, setExpandedFlat] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [openActivityId, setOpenActivityId] = useState<string | null>(null);
  const [activityMap, setActivityMap] = useState<Record<string, ActivityState>>({});
  const [promotingTarget, setPromotingTarget] = useState<{ id: string; fallback: AgentViewDto } | null>(null);
  const mountedRef = useRef(true);
  const connectionIdRef = useRef(connection.id);
  const activityTicketRef = useRef<Record<string, number>>({});
  connectionIdRef.current = connection.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setOpenActivityId(null);
    setActivityMap({});
    activityTicketRef.current = {};
    setPromotingTarget(null);
    setCollapsed({});
  }, [connection.id]);

  useEffect(() => {
    if (connection.freshness === "live") return;
    activityTicketRef.current = {};
    setOpenActivityId(null);
    setActivityMap({});
  }, [connection.freshness]);

  // Base forest for truthful scope counts + detecting parent-child hierarchy.
  const baseForest = buildFleetForest(agents, { scope });
  const filteredForest = buildFleetForest(agents, { scope, filter, query });
  const mode: ViewMode = userMode ?? (baseForest.hasHierarchy ? "tree" : "flat");

  const needle = query.trim().toLowerCase();
  const flatMatched = agents
    .filter((agent) => scope === "all" || isActiveFleetAgent(agent))
    .filter((agent) => {
      const health = classifyFleetHealth(agent);
      const linkedTask = resolveLinkedTask(agent);
      const linked = isAgentLinkedToTask(agent);
      if (filter === "running" && health !== "running") return false;
      if (filter === "attention" && health !== "attention") return false;
      if (filter === "unlinked" && linked) return false;
      if (!needle) return true;
      return `${agent.title ?? ""} ${agent.id} ${agent.provider} ${agent.cwd} ${agent.model ?? ""} ${agent.branch ?? ""} ${linkedTask?.taskTitle ?? ""} ${linkedTask?.stageName ?? ""}`
        .toLowerCase()
        .includes(needle);
    })
    .slice()
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const truncateFlat = mode === "flat" && activeCount === 0 && scope === "all" && filter === "all" && !expandedFlat && needle.length === 0 && flatMatched.length > 8;
  const shownFlat = truncateFlat ? flatMatched.slice(0, 8) : flatMatched;

  async function fetchActivity(agentId: string) {
    const requestConnectionId = connection.id;
    const ticket = (activityTicketRef.current[agentId] ?? 0) + 1;
    activityTicketRef.current[agentId] = ticket;
    setActivityMap((current) => ({ ...current, [agentId]: { status: "loading" } }));
    try {
      const data = await api.request<AgentActivityPreviewDto>(
        `/api/connections/${requestConnectionId}/agents/${encodeURIComponent(agentId)}/activity?limit=8`,
      );
      if (!mountedRef.current || connectionIdRef.current !== requestConnectionId || activityTicketRef.current[agentId] !== ticket) return;
      setActivityMap((current) => ({ ...current, [agentId]: { status: "ready", data } }));
    } catch (err) {
      if (!mountedRef.current || connectionIdRef.current !== requestConnectionId || activityTicketRef.current[agentId] !== ticket) return;
      setActivityMap((current) => ({ ...current, [agentId]: { status: "error", error: errorText(err) } }));
    }
  }

  function handleToggleActivity(agentId: string) {
    if (openActivityId === agentId) {
      setOpenActivityId(null);
      return;
    }
    setOpenActivityId(agentId);
    if (!activityMap[agentId] || activityMap[agentId]?.status === "error") {
      void fetchActivity(agentId);
    }
  }

  function handleToggleCollapse(agentId: string) {
    setCollapsed((current) => ({ ...current, [agentId]: !current[agentId] }));
  }

  const promoting = promotingTarget
    ? (connection.agents.find((item) => item.id === promotingTarget.id) ?? promotingTarget.fallback)
    : null;
  const promotingPreview = promoting && activityMap[promoting.id]?.status === "ready"
    ? (activityMap[promoting.id] as { status: "ready"; data: AgentActivityPreviewDto }).data
    : null;

  return (
    <div className="section fleet-section">
      <div className="fleet-head">
        <h3>{t("hostSessions")}</h3>
        {baseForest.counts.totalNodes > 0 ? (
          <span className="tiny fleet-summary-line">
            {t("fleetSummaryLine", baseForest.counts.runningCount, baseForest.counts.attentionCount, baseForest.counts.unlinkedCount)}
          </span>
        ) : null}
      </div>

      {connection.freshness === "stale" && agents.length > 0 ? (
        <p className="note bad fleet-stale-banner" role="status">
          {connection.observedAt
            ? t("fleetStaleBanner", formatWhen(connection.observedAt, language))
            : t("fleetStaleBannerNoTime")}
        </p>
      ) : null}

      <div className="toolbar fleet-toolbar">
        <div className="seg" role="group" aria-label={t("fleetViewMode")}>
          <button type="button" aria-pressed={mode === "tree"} onClick={() => setUserMode("tree")}>
            {t("fleetViewTree")}
          </button>
          <button type="button" aria-pressed={mode === "flat"} onClick={() => setUserMode("flat")}>
            {t("fleetViewFlat")}
          </button>
        </div>
        <div className="seg" role="group" aria-label={t("hostSessionScope")}>
          <button type="button" aria-pressed={scope === "active"} onClick={() => setScope("active")}>
            {t("hostActiveSessions", activeCount)}
          </button>
          <button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>
            {t("hostAllSessions", agents.length)}
          </button>
        </div>
        <input
          className="session-search"
          aria-label={t("hostSearchSessions")}
          placeholder={t("hostSessionSearchHint")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {agents.length > 0 ? (
        <div className="fleet-filters" role="group" aria-label={t("fleetFilter")}>
          <div className="seg">
            <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
              {t("fleetFilterAll", baseForest.counts.totalNodes)}
            </button>
            <button type="button" aria-pressed={filter === "running"} onClick={() => setFilter("running")}>
              {t("fleetFilterRunning", baseForest.counts.runningCount)}
            </button>
            <button type="button" aria-pressed={filter === "attention"} onClick={() => setFilter("attention")}>
              {t("fleetFilterAttention", baseForest.counts.attentionCount)}
            </button>
            <button type="button" aria-pressed={filter === "unlinked"} onClick={() => setFilter("unlinked")}>
              {t("fleetFilterUnlinked", baseForest.counts.unlinkedCount)}
            </button>
          </div>
        </div>
      ) : null}

      {agents.length === 0 ? <p className="tiny">{t("hostNoSessions")}</p> : null}

      {agents.length > 0 && mode === "tree" ? (
        filteredForest.roots.length === 0 ? (
          <p className="tiny">{t(scope === "active" && filter === "all" && needle.length === 0 ? "hostNoActiveSessions" : "hostNoMatchingSessions")}</p>
        ) : (
          <div className="fleet-tree" role="tree" aria-label={t("fleetViewTree")}>
            {filteredForest.roots.map((node) => (
              <FleetTreeBranch
                key={node.agent.id}
                node={node}
                connection={connection}
                collapsed={collapsed}
                onToggleCollapse={handleToggleCollapse}
                openActivityId={openActivityId}
                activityMap={activityMap}
                onToggleActivity={handleToggleActivity}
                onRefreshActivity={(agentId) => { void fetchActivity(agentId); }}
                onPromote={(agent) => setPromotingTarget({ id: agent.id, fallback: agent })}
                onOpenTask={onOpenTask}
              />
            ))}
          </div>
        )
      ) : null}

      {agents.length > 0 && mode === "flat" ? (
        <>
          {shownFlat.length === 0 ? (
            <p className="tiny">{t(scope === "active" && filter === "all" && needle.length === 0 ? "hostNoActiveSessions" : "hostNoMatchingSessions")}</p>
          ) : null}
          {truncateFlat ? <p className="tiny">{t("hostRecentClosedSessions", shownFlat.length)}</p> : null}
          <div className="session-grid">
            {shownFlat.map((agent) => (
              <FlatSessionCard
                key={agent.id}
                agent={agent}
                connection={connection}
                activityOpen={openActivityId === agent.id}
                activityState={activityMap[agent.id]}
                onToggleActivity={() => handleToggleActivity(agent.id)}
                onRefreshActivity={() => { void fetchActivity(agent.id); }}
                onPromote={() => setPromotingTarget({ id: agent.id, fallback: agent })}
                onOpenTask={onOpenTask}
              />
            ))}
          </div>
          {truncateFlat ? (
            <button type="button" className="linkish" onClick={() => setExpandedFlat(true)}>
              {t("hostExpandSessions", flatMatched.length)}
            </button>
          ) : null}
        </>
      ) : null}

      <PromoteSessionDialog
        connection={connection}
        agent={promoting}
        projects={projects}
        activityPreview={promotingPreview}
        onClose={() => setPromotingTarget(null)}
        onPromoted={(taskId, openAfter) => {
          setPromotingTarget(null);
          onRefresh?.();
          if (openAfter) onOpenTask?.(taskId);
        }}
      />
    </div>
  );
}

function FleetTreeBranch({
  node,
  connection,
  collapsed,
  onToggleCollapse,
  openActivityId,
  activityMap,
  onToggleActivity,
  onRefreshActivity,
  onPromote,
  onOpenTask,
}: {
  node: FleetTreeNode;
  connection: ConnectionDto;
  collapsed: Record<string, boolean>;
  onToggleCollapse: (agentId: string) => void;
  openActivityId: string | null;
  activityMap: Record<string, ActivityState>;
  onToggleActivity: (agentId: string) => void;
  onRefreshActivity: (agentId: string) => void;
  onPromote: (agent: AgentViewDto) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const { agent, health, linkedTask, isLinked, children, counts, depth, missingParentId } = node;
  const hasChildren = children.length > 0;
  const isCollapsed = Boolean(collapsed[agent.id]);
  const descendantCount = counts.totalNodes - 1;
  const title = agent.title?.trim() || agent.id;
  const tone = statusTone(agent, health);
  const label = statusText(agent, t);
  const used = agent.contextUsedTokens ?? agent.lastUsage?.contextWindowUsedTokens ?? null;
  const max = agent.contextMaxTokens ?? agent.lastUsage?.contextWindowMaxTokens ?? null;
  const ratio = contextRatio(used, max);
  const permCount = agent.pendingPermissionCount ?? agent.pendingPermissions.length;
  const cwdBase = pathBasename(agent.cwd);
  const modelLabel = agent.model?.trim() || agent.provider;
  const activityOpen = openActivityId === agent.id;
  const activityState = activityMap[agent.id];
  const canReadActivity = connection.freshness === "live" && agent.snapshot === "live";

  return (
    <div
      className="fleet-branch"
      role="treeitem"
      aria-expanded={hasChildren ? !isCollapsed : undefined}
      data-depth={Math.min(depth, 4)}
      data-agent-id={agent.id}
    >
      <div className="fleet-row" data-matched={node.matched ? "true" : "false"} data-health={health}>
        <div className="fleet-row-main">
          <div className="fleet-row-top">
            {hasChildren ? (
              <button
                type="button"
                className="fleet-collapse-btn"
                aria-label={isCollapsed ? t("fleetExpandChildren") : t("fleetCollapseChildren")}
                onClick={() => onToggleCollapse(agent.id)}
              >
                {isCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              </button>
            ) : (
              <span className="fleet-collapse-spacer" aria-hidden="true" />
            )}
            <span className="fleet-dot" data-tone={tone} aria-hidden="true" />
            <strong className="fleet-title" title={title}>{title}</strong>
            <Badge tone={tone}>{label}</Badge>
            {permCount > 0 ? <Badge tone="danger">{t("fleetPermissionsPending", permCount)}</Badge> : null}
            {hasChildren ? (
              <span className="tiny fleet-rollup">
                {t("fleetSubtreeSummary", descendantCount)}
                {counts.runningCount > (health === "running" ? 1 : 0)
                  ? ` · ${t("fleetSubtreeRunning", counts.runningCount - (health === "running" ? 1 : 0))}`
                  : ""}
                {counts.attentionCount > (health === "attention" ? 1 : 0)
                  ? ` · ${t("fleetSubtreeAttention", counts.attentionCount - (health === "attention" ? 1 : 0))}`
                  : ""}
              </span>
            ) : null}
          </div>

          <div className="fleet-row-meta">
            <span className="mono">{modelLabel}</span>
            {cwdBase ? <span className="mono fleet-cwd" title={agent.cwd}>{cwdBase}</span> : null}
            {agent.branch ? (
              <span className="fleet-branch-tag mono" title={agent.branch}>
                <GitBranch size={11} aria-hidden="true" />
                <span className="fleet-branch-name">{agent.branch}</span>
              </span>
            ) : null}
            {agent.isWorktree ? <Badge tone="neutral">{t("fleetWorktreeBadge")}</Badge> : null}
            {used !== null ? (
              <span className="fleet-context" title={max !== null ? t("fleetContextTokens", used, max) : t("fleetContextUsedOnly", used)}>
                {ratio !== null ? (
                  <span className="fleet-context-track" aria-hidden="true">
                    <span className="fleet-context-fill" data-tone={contextTone(ratio)} style={{ width: `${Math.round(ratio * 100)}%` }} />
                  </span>
                ) : null}
                <span className="mono fleet-context-text">
                  {max !== null ? `${formatCompactTokens(used)}/${formatCompactTokens(max)}` : formatCompactTokens(used)}
                </span>
              </span>
            ) : null}
            {agent.updatedAt ? <span className="tiny">{formatWhen(agent.updatedAt, language)}</span> : null}
            {missingParentId ? <span className="tiny">{t("fleetMissingParent", missingParentId.slice(0, 8))}</span> : null}
          </div>
        </div>

        <div className="fleet-row-actions">
          {linkedTask ? (
            onOpenTask ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="fleet-task-btn"
                aria-label={t("fleetLinkedTaskOpen", linkedTask.taskTitle)}
                onClick={() => onOpenTask(linkedTask.taskId)}
              >
                {linkedTask.stageName ? `${linkedTask.taskTitle} · ${linkedTask.stageName}` : linkedTask.taskTitle}
              </Button>
            ) : (
              <Badge tone="neutral">
                {linkedTask.stageName ? `${linkedTask.taskTitle} · ${linkedTask.stageName}` : linkedTask.taskTitle}
              </Badge>
            )
          ) : !isLinked ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onPromote(agent)}
            >
              <Plus size={13} aria-hidden="true" />
              {t("fleetPromoteAction")}
            </Button>
          ) : null}
          {canReadActivity ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={activityOpen}
              onClick={() => onToggleActivity(agent.id)}
            >
              <MessageSquare size={13} aria-hidden="true" />
              {t("fleetActivityToggle")}
            </Button>
          ) : null}
          {agent.paseoUrl ? (
            <a
              className="fleet-paseo-link"
              href={agent.paseoUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${title} · ${t("fleetOpenPaseo")}`}
              title={t("fleetOpenPaseo")}
            >
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      </div>

      {activityOpen && canReadActivity ? (
        <SessionActivityPreview
          state={activityState}
          onRefresh={() => onRefreshActivity(agent.id)}
        />
      ) : null}

      {hasChildren && !isCollapsed ? (
        <div className="fleet-children" role="group">
          {children.map((child) => (
            <FleetTreeBranch
              key={child.agent.id}
              node={child}
              connection={connection}
              collapsed={collapsed}
              onToggleCollapse={onToggleCollapse}
              openActivityId={openActivityId}
              activityMap={activityMap}
              onToggleActivity={onToggleActivity}
              onRefreshActivity={onRefreshActivity}
              onPromote={onPromote}
              onOpenTask={onOpenTask}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FlatSessionCard({
  agent,
  connection,
  activityOpen,
  activityState,
  onToggleActivity,
  onRefreshActivity,
  onPromote,
  onOpenTask,
}: {
  agent: AgentViewDto;
  connection: ConnectionDto;
  activityOpen: boolean;
  activityState: ActivityState | undefined;
  onToggleActivity: () => void;
  onRefreshActivity: () => void;
  onPromote: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const t = useTranslator();
  const title = agent.title?.trim() || agent.id;
  const health = classifyFleetHealth(agent);
  const tone = statusTone(agent, health);
  const label = statusText(agent, t);
  const linkedTask = resolveLinkedTask(agent);
  const isLinked = isAgentLinkedToTask(agent);
  const meta = [agent.provider, agent.model, agent.branch, agent.cwd].filter((item) => item && item.length > 0).join(" · ");
  const canReadActivity = connection.freshness === "live" && agent.snapshot === "live";

  return (
    <article className="session-card" data-agent-id={agent.id}>
      <div className="session-top">
        <strong className="clamp-2" title={title}>{title}</strong>
        <Badge tone={tone}>{label}</Badge>
      </div>
      <div className="session-meta" title={meta}>{meta}</div>
      <div className="fleet-card-footer">
        {linkedTask ? (
          onOpenTask ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="fleet-task-btn"
              onClick={() => onOpenTask(linkedTask.taskId)}
            >
              {linkedTask.stageName ? `${linkedTask.taskTitle} · ${linkedTask.stageName}` : linkedTask.taskTitle}
            </Button>
          ) : (
            <p className="tiny">
              {t("linkedStageChip")} · {linkedTask.taskTitle}{linkedTask.stageName ? ` · ${linkedTask.stageName}` : ""}
            </p>
          )
        ) : !isLinked ? (
          <Button type="button" size="sm" variant="outline" onClick={onPromote}>
            <Plus size={13} aria-hidden="true" />
            {t("fleetPromoteAction")}
          </Button>
        ) : null}
        {canReadActivity ? (
          <Button type="button" size="sm" variant="ghost" aria-expanded={activityOpen} onClick={onToggleActivity}>
            <MessageSquare size={13} aria-hidden="true" />
            {t("fleetActivityToggle")}
          </Button>
        ) : null}
        {agent.paseoUrl ? (
          <a
            className="fleet-paseo-link"
            href={agent.paseoUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${title} · ${t("fleetOpenPaseo")}`}
            title={t("fleetOpenPaseo")}
          >
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        ) : null}
      </div>
      {activityOpen && canReadActivity ? <SessionActivityPreview state={activityState} onRefresh={onRefreshActivity} /> : null}
    </article>
  );
}

function SessionActivityPreview({
  state,
  onRefresh,
}: {
  state: ActivityState | undefined;
  onRefresh: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  return (
    <div className="fleet-activity-panel">
      {!state || state.status === "loading" ? (
        <p className="tiny">{t("fleetActivityLoading")}</p>
      ) : state.status === "error" ? (
        <div className="fleet-activity-error">
          <p className="note bad" role="alert">{display(state.error, language)}</p>
          <Button type="button" size="sm" variant="outline" onClick={onRefresh}>{t("fleetActivityRefresh")}</Button>
        </div>
      ) : state.data.entries.length === 0 ? (
        <div className="fleet-activity-head">
          <p className="tiny">{t("fleetActivityEmpty")}</p>
          <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>{t("fleetActivityRefresh")}</Button>
        </div>
      ) : (
        <>
          <div className="fleet-activity-head">
            <span className="tiny">
              {state.data.truncated ? t("fleetActivityTruncated", state.data.entries.length) : t("fleetActivityToggle")}
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>{t("fleetActivityRefresh")}</Button>
          </div>
          <ol className="fleet-activity-list">
            {state.data.entries.map((entry, index) => (
              <li key={`${entry.at ?? "t"}-${index}`} className="fleet-activity-item">
                <div className="fleet-activity-item-head">
                  <Badge tone={entry.role === "assistant" ? "primary" : "neutral"}>
                    {t(entry.role === "assistant" ? "fleetActivityRoleAssistant" : "fleetActivityRoleUser")}
                  </Badge>
                  {entry.at ? <span className="tiny">{formatWhen(entry.at, language)}</span> : null}
                </div>
                <p className="fleet-activity-text">{entry.text}</p>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
