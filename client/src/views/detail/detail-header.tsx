import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ChevronDown, MoreHorizontal, Share2, Terminal } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto, TaskParentRefDto } from "@shared/dto/task";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { HeaderLensControl } from "@/components/sheet-lens-control";
import { PriorityMark } from "@/components/priority-mark";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { useMinWidth } from "@/lib/use-min-width";
import { TaskWorkspaceHeader } from "@/features/workspace-controls/task-workspace-header";
import { MOBILE_SHEET_MAX_WIDTH } from "./sheet/mobile-composer-state";
import { isStageSelectable } from "./sheet/sheet-lens-filter";
import { ShareLinksTrigger } from "./share-links";

export function DetailHeader({
  task,
  stages,
  runs = [],
  selectedStageId = null,
  activeRun,
  connections,
  parents,
  hasChildProgress,
  childSummaryText,
  hasChrome,
  narrowInbox = false,
  authRequired,
  inlineShare,
  shareReady,
  paper = true,
  backRef,
  paperActions,
  watchPinsNode,
  onSelectStage,
  onClose,
  onOpenShare,
  onOpenTask,
  onOpenLinks,
  onOpenWorkspace,
}: {
  task: TaskDto;
  stages: TaskStageDto[];
  runs?: StageRunDto[];
  selectedStageId?: string | null;
  activeRun: StageRunDto | null;
  connections: ConnectionDto[];
  parents: TaskParentRefDto[];
  hasChildProgress: boolean;
  childSummaryText: string;
  hasChrome: boolean;
  narrowInbox?: boolean;
  authRequired: boolean;
  inlineShare: boolean;
  shareReady: boolean;
  paper?: boolean;
  backRef: RefObject<HTMLButtonElement | null>;
  paperActions?: ReactNode;
  watchPinsNode?: ReactNode;
  onSelectStage?: (stageId: string) => void;
  onClose: () => void;
  onOpenShare: () => void;
  onOpenTask: (id: string) => void;
  onOpenLinks: () => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const isDesktop = useMinWidth(MOBILE_SHEET_MAX_WIDTH + 1);
  const isMobilePaper = paper && !isDesktop;
  const showHeaderLens = !isDesktop || narrowInbox;
  const [titleExpanded, setTitleExpanded] = useState(false);
  const [openDrawer, setOpenDrawer] = useState<"stages" | "workspace" | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const moreMenuId = useId();
  const showTopRow = !hasChrome || (authRequired && !inlineShare) || Boolean(paper && paperActions) || showHeaderLens;

  useEffect(() => {
    setTitleExpanded(false);
    setOpenDrawer(null);
    setMoreOpen(false);
  }, [task.id]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && moreRef.current?.contains(event.target)) return;
      setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMoreOpen(false);
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  const isPaseoRun = Boolean(
    activeRun
    && activeRun.kind === "agent"
    && (activeRun.driverType ?? "paseo") === "paseo"
    && activeRun.connectionId
    && activeRun.paseoWorkspaceId,
  );
  const displayStage = (selectedStageId ? stages.find((stage) => stage.id === selectedStageId) : null)
    ?? stages.find((stage) => stage.id === task.currentStageId)
    ?? stages[0]
    ?? null;
  const hasOverflowItems = authRequired;

  const hierarchyNode = parents.length > 0 || hasChildProgress ? (
    <div className="task-detail-hierarchy">
      {parents.length > 0 ? (
        <span className="task-detail-hierarchy-group">
          <span>{t("parentTaskPrefix")}</span>
          {parents.map((parent) => (
            <button key={parent.id} type="button" className="linkish break" onClick={() => onOpenTask(parent.id)}>
              {parent.title || parent.id}
            </button>
          ))}
        </span>
      ) : null}
      {hasChildProgress ? (
        <button type="button" className="linkish" onClick={onOpenLinks}>
          {childSummaryText}
        </button>
      ) : null}
    </div>
  ) : null;

  const stageStripNode = stages.length > 0 ? (
    <div className="sheet-stage-strip" role="navigation" aria-label={t("workflowRun")}>
      {stages.map((stage) => {
        const selectable = isStageSelectable(stage, task.currentStageId, runs);
        const isCurrent = stage.id === task.currentStageId;
        const isSelected = selectedStageId ? stage.id === selectedStageId : isCurrent;
        return (
          <button
            key={stage.id}
            type="button"
            className="stage-pill"
            disabled={!selectable}
            aria-current={isCurrent ? "step" : undefined}
            aria-pressed={selectable ? isSelected : undefined}
            data-stage-id={stage.id}
            data-stage-status={stage.status}
            data-stage-selected={isSelected ? "true" : undefined}
            onClick={() => {
              if (!selectable) return;
              onSelectStage?.(stage.id);
              setOpenDrawer(null);
            }}
          >
            {stage.position + 1} · {stage.name}
          </button>
        );
      })}
    </div>
  ) : null;

  if (isMobilePaper) {
    return (
      <header className="task-detail-heading">
        <div className="sheet-mobile-top-row">
          {hasChrome ? null : (
            <button
              ref={backRef}
              type="button"
              className="sheet-mobile-icon-btn"
              aria-label={t("backToTasks")}
              title={t("backToTasks")}
              onClick={onClose}
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </button>
          )}
          <h2 className="sheet-mobile-title-heading">
            <button
              type="button"
              className="sheet-mobile-title-btn"
              data-expanded={titleExpanded ? "true" : undefined}
              aria-expanded={titleExpanded}
              aria-label={t("sheetMobileToggleTitle")}
              onClick={() => setTitleExpanded((expanded) => !expanded)}
            >
              <span className="sheet-mobile-title-text">{task.title}</span>
            </button>
          </h2>
          <div className="sheet-mobile-top-actions">
            {paperActions ? <div className="task-detail-paper-actions">{paperActions}</div> : null}
            {hasOverflowItems ? (
              <div ref={moreRef} className="sheet-mobile-more-anchor">
                <button
                  type="button"
                  className="sheet-mobile-icon-btn sheet-mobile-more-btn"
                  aria-label={t("sheetMobileMoreActions")}
                  title={t("sheetMobileMoreActions")}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-controls={moreMenuId}
                  onClick={() => setMoreOpen((open) => !open)}
                >
                  <MoreHorizontal size={18} aria-hidden="true" />
                </button>
                {moreOpen ? (
                  <div id={moreMenuId} className="sheet-mobile-more-popover" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="sheet-mobile-more-item"
                      disabled={!shareReady}
                      onClick={() => {
                        setMoreOpen(false);
                        onOpenShare();
                      }}
                    >
                      <Share2 size={15} aria-hidden="true" />
                      <span>{t("shareOpen")}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        <div className="sheet-mobile-meta-row">
          <div className="sheet-mobile-meta-left">
            <span className="sheet-mobile-meta-project">{task.projectName}</span>
            <span className="sheet-mobile-meta-sep" aria-hidden="true">·</span>
            <span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span>
            {task.priority && task.priority !== "none" ? <PriorityMark priority={task.priority} /> : null}
            <span className="sheet-mobile-meta-sep sheet-mobile-meta-time-sep" aria-hidden="true">·</span>
            <span className="sheet-mobile-meta-time">{formatWhen(task.updatedAt, language)}</span>
          </div>
          <div className="sheet-mobile-meta-triggers">
            {showHeaderLens ? <HeaderLensControl compact /> : null}
            {isPaseoRun ? (
              <button
                type="button"
                className="sheet-mobile-pill-btn"
                data-mobile-drawer="workspace"
                aria-expanded={openDrawer === "workspace"}
                aria-label={t("sheetMobileWorkspaceTrigger")}
                onClick={() => setOpenDrawer((cur) => (cur === "workspace" ? null : "workspace"))}
              >
                <span className="sheet-mobile-pill-inner">
                  <Terminal size={12} aria-hidden="true" />
                  <span>{t("sheetMobileWorkspaceTrigger")}</span>
                  <ChevronDown size={12} className="sheet-mobile-pill-chev" aria-hidden="true" />
                </span>
              </button>
            ) : null}
            {stages.length > 0 ? (
              <button
                type="button"
                className="sheet-mobile-pill-btn"
                data-mobile-drawer="stages"
                aria-expanded={openDrawer === "stages"}
                aria-label={t("sheetMobileStagesTrigger")}
                onClick={() => setOpenDrawer((cur) => (cur === "stages" ? null : "stages"))}
              >
                <span className="sheet-mobile-pill-inner">
                  <span className="sheet-mobile-stage-label">
                    {displayStage ? `${displayStage.position + 1}/${stages.length} ${displayStage.name}` : `${stages.length}`}
                  </span>
                  <ChevronDown size={12} className="sheet-mobile-pill-chev" aria-hidden="true" />
                </span>
              </button>
            ) : null}
          </div>
        </div>
        {hierarchyNode}
        {openDrawer === "stages" && stageStripNode ? (
          <div className="sheet-mobile-drawer">{stageStripNode}</div>
        ) : openDrawer === "workspace" ? (
          <div className="sheet-mobile-drawer">
            <TaskWorkspaceHeader activeRun={activeRun} connections={connections} onOpenWorkspace={onOpenWorkspace} />
          </div>
        ) : null}
        {watchPinsNode}
      </header>
    );
  }

  return (
    <header className="task-detail-heading">
      {showTopRow ? (
        <div className="chips task-detail-top-bar">
          <div className="chips">
            {hasChrome ? null : (
              <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}>
                <ArrowLeft size={14} aria-hidden="true" />
                {t("backToTasks")}
              </Button>
            )}
            {authRequired && !inlineShare ? <ShareLinksTrigger disabled={!shareReady} onOpen={onOpenShare} /> : null}
          </div>
          {paperActions || showHeaderLens ? (
            <div className="chips task-detail-paper-actions">
              {showHeaderLens ? <HeaderLensControl /> : null}
              {paperActions}
            </div>
          ) : null}
        </div>
      ) : null}
      <h2 className="break">{task.title}</h2>
      <div className="chips task-detail-meta">
        <div className="chips task-detail-meta-items">
          <span className="tiny">{task.projectName}</span>
          {task.taskType ? <span className="tiny">{taskTypeOptionLabel(task.taskType, language)}</span> : null}
          <span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span>
          {task.priority && task.priority !== "none" ? <PriorityMark priority={task.priority} /> : null}
          <span className="tiny">{formatWhen(task.updatedAt, language)}</span>
        </div>
        {inlineShare && authRequired ? <ShareLinksTrigger disabled={!shareReady} onOpen={onOpenShare} /> : null}
      </div>
      {hierarchyNode}
      {paper ? (
        <>
          <TaskWorkspaceHeader activeRun={activeRun} connections={connections} onOpenWorkspace={onOpenWorkspace} />
          {stageStripNode}
          {watchPinsNode}
        </>
      ) : null}
    </header>
  );
}
