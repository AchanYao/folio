import type { ReactNode, RefObject } from "react";
import { ArrowLeft } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TaskDto, TaskParentRefDto } from "@shared/dto/task";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { PriorityMark } from "@/components/priority-mark";
import { Button } from "@/components/ui/button";
import { formatWhen } from "@/lib/format";
import { taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { TaskWorkspaceHeader } from "@/features/workspace-controls/task-workspace-header";
import { ShareLinksTrigger } from "./share-links";

export function DetailHeader({
  task,
  stages,
  activeRun,
  connections,
  parents,
  hasChildProgress,
  childSummaryText,
  hasChrome,
  authRequired,
  inlineShare,
  shareReady,
  paper,
  backRef,
  tabsNode,
  paperActions,
  watchPinsNode,
  onClose,
  onOpenShare,
  onOpenTask,
  onOpenLinks,
  onOpenWorkspace,
}: {
  task: TaskDto;
  stages: TaskStageDto[];
  activeRun: StageRunDto | null;
  connections: ConnectionDto[];
  parents: TaskParentRefDto[];
  hasChildProgress: boolean;
  childSummaryText: string;
  hasChrome: boolean;
  authRequired: boolean;
  inlineShare: boolean;
  shareReady: boolean;
  paper: boolean;
  backRef: RefObject<HTMLButtonElement | null>;
  tabsNode: ReactNode;
  paperActions?: ReactNode;
  watchPinsNode?: ReactNode;
  onClose: () => void;
  onOpenShare: () => void;
  onOpenTask: (id: string) => void;
  onOpenLinks: () => void;
  onOpenWorkspace?: (connectionId: string, workspaceId: string, agentId?: string | null) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const showTopRow = !hasChrome || (authRequired && !inlineShare) || Boolean(paper && paperActions);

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
          {paper && paperActions ? <div className="chips task-detail-paper-actions">{paperActions}</div> : null}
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
      {parents.length > 0 || hasChildProgress ? (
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
      ) : null}
      {paper ? (
        <>
          <TaskWorkspaceHeader activeRun={activeRun} connections={connections} onOpenWorkspace={onOpenWorkspace} />
          {tabsNode}
          <div className="sheet-stage-strip" aria-label={t("workflowRun")}>
            {stages.map((stage) => (
              <span key={stage.id} className="stage-pill" aria-current={stage.id === task.currentStageId ? "step" : undefined}>
                {stage.position + 1} · {stage.name}
              </span>
            ))}
            <a className="linkish sheet-workflow-jump" href="#sheet-workflow">{t("workflowRun")}</a>
          </div>
          {watchPinsNode}
        </>
      ) : null}
    </header>
  );
}
