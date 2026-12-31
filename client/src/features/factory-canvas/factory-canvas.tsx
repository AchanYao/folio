import { useEffect, useMemo, useRef, useState } from "react";
import { Columns2, Pin, ShieldCheck } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { InboxItemDto } from "@shared/dto/inbox";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { inboxBadge, taskStatusLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import { DeckEntry } from "@/features/overview/deck-entry";
import type { WatchPinsModel } from "@/features/side-chat/watch-pins-store";
import type { TaskEventNotice } from "@/features/side-chat/use-side-chat-target";
import type { DeckMode, FactoryGroupBy } from "./deck-mode";
import { DualCompareView } from "./dual-compare-view";
import { classifyBatchCandidate } from "./safe-batch";
import { SafeBatchDialog } from "./safe-batch-dialog";
import {
  buildFactorySwimlanes,
  type FactoryCard,
  type FactorySwimlane,
} from "./swimlanes";

export function DeckModeSwitch({
  mode,
  onChange,
}: {
  mode: DeckMode;
  onChange: (next: DeckMode) => void;
}) {
  const t = useTranslator();
  return (
    <div className="seg fc-mode-seg" role="group" aria-label={t("deckModeSwitchLabel")}>
      <button type="button" aria-pressed={mode === "tide"} onClick={() => onChange("tide")}>
        {t("deckModeTide")}
      </button>
      <button type="button" aria-pressed={mode === "factory"} onClick={() => onChange("factory")}>
        {t("deckModeFactory")}
      </button>
    </div>
  );
}

function cardPrimaryBadge(card: FactoryCard, language: "zh-CN" | "en", t: ReturnType<typeof useTranslator>): {
  tone: "primary" | "warning" | "danger" | "neutral" | "success";
  label: string;
} {
  if (card.kind === "free_agent") {
    if (card.pendingPermissionsCount > 0 || card.execution === "permission" || card.status === "error" || card.execution === "error") {
      return { tone: "danger", label: t("factoryCardFreeSession") };
    }
    return { tone: "primary", label: t("factoryCardFreeSession") };
  }
  const item = card.inboxItem;
  if (item) {
    if (item.reason === "permission" || item.reason === "paseo_unreachable" || item.reason === "workflow_failed" || item.reason === "execution_error" || item.reason === "runtime_interrupted" || item.reason === "blocked" || item.reason === "needs_check" || item.reason === "upstream_closed" || item.reason === "stage_wait_blocked") {
      return { tone: "danger", label: inboxBadge(item, language) };
    }
    if (item.reason === "awaiting_review") {
      if (item.briefSummary) {
        if (item.briefSummary.decisionCount > 0) {
          return { tone: "warning", label: t("factoryCardDecisionBrief") };
        }
        return { tone: "success", label: t("factoryCardPureBrief") };
      }
      if (item.stageKind === "human_only" && !item.rejectRisk?.parked) {
        return { tone: "success", label: t("factoryCardHumanConfirm") };
      }
      return { tone: "warning", label: inboxBadge(item, language) };
    }
    return { tone: "warning", label: inboxBadge(item, language) };
  }
  if (card.status === "blocked") return { tone: "danger", label: taskStatusLabel(card.status, language) };
  if (card.status === "awaiting_review") return { tone: "warning", label: taskStatusLabel(card.status, language) };
  if (card.status === "in_progress") return { tone: "primary", label: taskStatusLabel(card.status, language) };
  return { tone: "neutral", label: taskStatusLabel(card.status, language) };
}

function laneHeaderInfo(lane: FactorySwimlane, language: "zh-CN" | "en", t: ReturnType<typeof useTranslator>) {
  if (lane.kind === "host_unknown") {
    return { title: t("factoryHostUnknownLane"), subtitle: t("factoryHostUnknownSub"), freshnessLabel: null };
  }
  if (lane.kind === "unassigned_free") {
    return { title: t("factoryUnassignedFreeLane"), subtitle: t("factoryUnassignedFreeSub"), freshnessLabel: null };
  }
  const subtitle = lane.subtitleByLanguage?.[language] ?? lane.subtitle;
  const freshnessLabel = lane.freshness === "live"
    ? t("factoryHostLive")
    : lane.freshness === "stale"
      ? t("factoryHostStale")
      : lane.freshness === "none"
        ? t("factoryHostOffline")
        : null;
  return { title: lane.title, subtitle, freshnessLabel };
}

export function FactoryCanvas({
  mode,
  groupBy,
  connections,
  projects,
  templates,
  inbox,
  activeTasks,
  visible,
  watchPins,
  taskEventNotice = null,
  onModeChange,
  onGroupByChange,
  onOpenTask,
  onOpenCreateTask,
  onOpenWorkspace,
  onChanged,
  onExpired,
}: {
  mode: DeckMode;
  groupBy: FactoryGroupBy;
  connections: readonly ConnectionDto[];
  projects: readonly ProjectDto[];
  templates: readonly WorkflowTemplateDto[];
  inbox: readonly InboxItemDto[];
  activeTasks: readonly TaskDto[];
  visible: boolean;
  watchPins: WatchPinsModel;
  taskEventNotice?: TaskEventNotice | null;
  onModeChange: (next: DeckMode) => void;
  onGroupByChange: (next: FactoryGroupBy) => void;
  onOpenTask: (taskId: string) => void;
  onOpenCreateTask?: (projectId?: string) => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
  onChanged: () => void;
  onExpired: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const isDesktop = useMinWidth(1024);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [comparingIds, setComparingIds] = useState<[string, string] | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const inboxRef = useRef<readonly InboxItemDto[]>(inbox);
  inboxRef.current = inbox;

  const { lanes, cards, liveHostCount } = useMemo(
    () => buildFactorySwimlanes({ connections, projects, inbox, activeTasks, groupBy, templates }),
    [connections, projects, inbox, activeTasks, groupBy, templates],
  );

  const hostLaneCount = connections.length;
  const activeProjectCount = useMemo(
    () => projects.filter((p) => !p.archivedAt).length,
    [projects],
  );

  const cardById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);

  // Prune selection IDs that are no longer present.
  useEffect(() => {
    setSelectedIds((current) => {
      const next = current.filter((id) => cardById.has(id));
      return next.length === current.length ? current : next;
    });
  }, [cardById]);

  const selectedCards = useMemo(
    () => selectedIds.map((id) => cardById.get(id)).filter((card): card is FactoryCard => Boolean(card)),
    [selectedIds, cardById],
  );

  const eligibleBatchCount = useMemo(
    () => selectedCards.filter((card) => classifyBatchCandidate(card).eligible).length,
    [selectedCards],
  );

  const comparePair = useMemo<[FactoryCard, FactoryCard] | null>(() => {
    if (!comparingIds) return null;
    const first = cardById.get(comparingIds[0]);
    const second = cardById.get(comparingIds[1]);
    return first && second ? [first, second] : null;
  }, [comparingIds, cardById]);

  function toggleCardSelection(cardId: string) {
    setSelectedIds((current) => (
      current.includes(cardId) ? current.filter((id) => id !== cardId) : [...current, cardId]
    ));
  }

  if (comparePair) {
    return (
      <DualCompareView
        pair={comparePair}
        groupBy={groupBy}
        visible={visible}
        taskEventNotice={taskEventNotice}
        onClose={() => setComparingIds(null)}
        onOpenTask={onOpenTask}
        onOpenWorkspace={onOpenWorkspace}
        onExpired={onExpired}
      />
    );
  }

  return (
    <div className="deck-root fc-root">
      <div className="fc-wrap">
        <div className="fc-toolbar">
          <div className="fc-toolbar-left">
            <DeckModeSwitch mode={mode} onChange={onModeChange} />
            <span className="tiny fc-summary">
              {t("factorySummaryCounts", liveHostCount, cards.length)}
            </span>
          </div>
          <div className="seg fc-group-seg" role="group" aria-label={t("factoryGroupSwitchLabel")}>
            <button
              type="button"
              aria-pressed={groupBy === "host"}
              onClick={() => onGroupByChange("host")}
            >
              {t("factoryGroupByHost", hostLaneCount)}
            </button>
            <button
              type="button"
              aria-pressed={groupBy === "project"}
              onClick={() => onGroupByChange("project")}
            >
              {t("factoryGroupByProject", activeProjectCount)}
            </button>
          </div>
        </div>

        {lanes.length === 0 ? (
          <div className="empty fc-empty-state">
            <h2>{t(groupBy === "host" ? "factoryNoHostsTitle" : "factoryNoProjectsTitle")}</h2>
            {groupBy === "host" ? <p>{t("factoryNoHostsBody")}</p> : null}
          </div>
        ) : (
          <div className="fc-lanes" data-group-by={groupBy}>
            {lanes.map((lane) => {
              const info = laneHeaderInfo(lane, language, t);
              const dotTone = lane.freshness === "live"
                ? "success"
                : lane.freshness === "stale" || lane.freshness === "none"
                  ? "danger"
                  : "neutral";
              const isOffline = lane.kind === "host" && lane.freshness !== "live";
              return (
                <section key={lane.id} className="fc-lane" data-lane-kind={lane.kind} data-lane-id={lane.id}>
                  <header className="fc-lane-head">
                    <div className="fc-lane-title-row">
                      <span className="fc-lane-name-group">
                        {lane.kind === "host" ? <i className={`dot ${dotTone}`} aria-hidden="true" /> : null}
                        <h2 className="fc-lane-title">{info.title}</h2>
                        {lane.driverType ? (
                          <Badge tone={lane.driverType === "paseo" ? "primary" : "neutral"}>
                            {t(lane.driverType === "paseo" ? "driverPaseo" : "driverWebhook")}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="tiny fc-lane-count">
                        {t("factoryLaneThreadCount", lane.cards.length)}
                      </span>
                    </div>
                    <div className="fc-lane-sub-row">
                      <span className="tiny mono fc-lane-place" title={info.subtitle}>{info.subtitle || "—"}</span>
                      {info.freshnessLabel ? (
                        <span className="tiny fc-lane-freshness" data-tone={dotTone}>{info.freshnessLabel}</span>
                      ) : null}
                    </div>
                  </header>

                  {lane.cards.length === 0 ? (
                    <p className="tiny fc-lane-empty">
                      {t(isOffline ? "factoryLaneEmptyOffline" : "factoryLaneEmptyLive")}
                    </p>
                  ) : (
                    <div className="fc-lane-cards">
                      {lane.cards.map((card) => {
                        const selected = selectedIds.includes(card.id);
                        const badge = cardPrimaryBadge(card, language, t);
                        const pinned = card.kind === "task" && watchPins.isPinned(card.taskId);
                        const canOpenCard = card.kind === "task" || Boolean(card.workspaceId && onOpenWorkspace);
                        const stageDotsCount = card.kind === "task" ? Math.min(card.stageCount, 6) : 0;
                        const activeDotIndex = card.kind === "task" && card.stagePosition ? card.stagePosition - 1 : -1;
                        return (
                          <article
                            key={card.id}
                            className="fc-card"
                            data-selected={selected ? "true" : undefined}
                            data-card-kind={card.kind}
                            data-card-id={card.id}
                          >
                            {/* Layer 1: Selection + project/workspace context + primary status badge */}
                            <div className="fc-card-top">
                              <label className="fc-card-check">
                                <input
                                  type="checkbox"
                                  checked={selected}
                                  aria-label={t("factoryCardSelectAria", card.title)}
                                  onChange={() => toggleCardSelection(card.id)}
                                />
                                <span className="tiny fc-card-context">
                                  {card.kind === "task"
                                    ? card.projectName
                                    : [card.projectName ?? t("factoryUnassignedFreeLane"), card.branch || card.cwd.split("/").filter(Boolean).at(-1) || card.cwd].filter(Boolean).join(" · ")}
                                </span>
                              </label>
                              <Badge tone={badge.tone}>{badge.label}</Badge>
                            </div>

                            {/* Layer 2: Title + stage wire / session summary */}
                            <div className="fc-card-mid">
                              <h3 className="fc-card-title break">{card.title}</h3>
                              <div className="fc-card-progress">
                                {card.kind === "task" ? (
                                  <>
                                    {stageDotsCount > 0 ? (
                                      <span className="fc-stage-dots" aria-hidden="true">
                                        {Array.from({ length: stageDotsCount }, (_, idx) => (
                                          <i
                                            key={idx}
                                            className="fc-stage-dot"
                                            data-state={idx < activeDotIndex ? "done" : idx === activeDotIndex ? "active" : "pending"}
                                          />
                                        ))}
                                      </span>
                                    ) : null}
                                    <span className="tiny fc-card-stage-text">
                                      {card.stageName
                                        ? (card.stagePosition && card.stageCount
                                          ? `${card.stageName} · ${card.stagePosition}/${card.stageCount}`
                                          : card.stageName)
                                        : t("noActiveStage")}
                                    </span>
                                  </>
                                ) : (
                                  <span className="tiny fc-card-stage-text">
                                    {[card.provider, card.model].filter(Boolean).join(" · ") || t("factoryCardFreeSession")}
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* Layer 3: Driver/time footer + Watch Pin (desktop task only) + Open Sheet */}
                            <div className="fc-card-foot">
                              <span className="tiny fc-card-foot-meta">
                                {[
                                  card.kind === "task"
                                    ? (card.driverType === "webhook" ? t("driverWebhook") : card.driverType === "paseo" ? t("driverPaseo") : null)
                                    : t("driverPaseo"),
                                  card.updatedAt ? formatWhen(card.updatedAt, language) : null,
                                ].filter(Boolean).join(" · ")}
                              </span>
                              <div className="fc-card-foot-actions">
                                {isDesktop && card.kind === "task" ? (
                                  <button
                                    type="button"
                                    className="fc-card-pin-btn"
                                    data-pinned={pinned ? "true" : undefined}
                                    aria-pressed={pinned}
                                    aria-label={pinned ? t("factoryCardUnpinAria", card.title) : t("factoryCardPinAria", card.title)}
                                    onClick={() => watchPins.togglePin(card.taskId)}
                                  >
                                    <Pin size={12} aria-hidden="true" />
                                    <span>{t(pinned ? "factoryCardPinned" : "factoryCardPin")}</span>
                                  </button>
                                ) : null}
                                {canOpenCard ? (
                                  <button
                                    type="button"
                                    className="fc-card-open-btn"
                                    onClick={() => {
                                      if (card.kind === "task") onOpenTask(card.taskId);
                                      else if (card.workspaceId && onOpenWorkspace) onOpenWorkspace(card.connectionId, card.workspaceId, card.agentId);
                                    }}
                                  >
                                    {t("factoryCardOpenSheet")}
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {selectedCards.length > 0 ? (
        <div className="fc-selection-dock" role="region" aria-label={t("factoryDockSelected", selectedCards.length)}>
          <span className="fc-dock-count">{t("factoryDockSelected", selectedCards.length)}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => setSelectedIds([])}>
            {t("factoryDockClear")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={selectedCards.length === 2 ? "default" : "outline"}
            disabled={selectedCards.length !== 2}
            onClick={() => {
              if (selectedCards.length === 2) {
                setComparingIds([selectedCards[0]!.id, selectedCards[1]!.id]);
              }
            }}
          >
            <Columns2 size={14} aria-hidden="true" />
            <span>{selectedCards.length === 2 ? t("factoryDockCompare") : t("factoryDockCompareNeedTwo")}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setBatchOpen(true)}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{t("factoryDockSafeBatch", eligibleBatchCount, selectedCards.length)}</span>
          </Button>
        </div>
      ) : null}

      <DeckEntry
        projects={projects as ProjectDto[]}
        connections={connections as ConnectionDto[]}
        templates={templates as WorkflowTemplateDto[]}
        onChanged={onChanged}
        onOpenTask={onOpenTask}
        onOpenCreateTask={(projectId) => onOpenCreateTask?.(projectId)}
        onOpenWorkspace={onOpenWorkspace}
      />

      <SafeBatchDialog
        open={batchOpen}
        selectedCards={selectedCards}
        inboxRef={inboxRef}
        onClose={() => setBatchOpen(false)}
        onOpenTask={onOpenTask}
        onChanged={onChanged}
        onExpired={onExpired}
      />
    </div>
  );
}
