import { useEffect, type RefObject } from "react";
import { PanelRight, X } from "lucide-react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskTypeDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import type { CommentEntityRefKind } from "@shared/vocab";
import { Button } from "@/components/ui/button";
import { WorkspaceUtilityBar } from "@/features/workspace-tools/workspace-tools-trigger";
import { api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import { AcceptanceChecklist, EvidencePack } from "./acceptance";
import type { LightboxOpenRequest } from "./attachment-lightbox";
import { CostCard } from "./cost-card";
import type { DetailView } from "./detail-view";
import { FilesPanel } from "./files";
import { LinksPanel } from "./links";
import { TemplateMigration } from "./migration";
import { Pipeline } from "./pipeline";
import { PropertiesPanel } from "./properties";
import { ReviewBriefHistory } from "./review-brief-history";
import type { BriefReceiptBanner } from "./review-brief-panel";
import type { DetailPayload } from "./types";

export type DossierTab = "overview" | "files" | "links" | "props";

const DOSSIER_TABS: readonly DossierTab[] = ["overview", "files", "links", "props"];

export function TaskDossierDrawer({
  open,
  tab,
  data,
  view,
  projects,
  taskTypes,
  connections,
  templates,
  templatesReady,
  idempotencyKey,
  posting,
  workflowPending,
  closePending,
  checkPending,
  decisionsLocked,
  replaceDecisionWithBrief,
  canOpenWorkspaceTools,
  closeRef,
  entityFocus,
  annotationStatsByAttachment,
  goneAttachmentIds,
  onSelectTab,
  onRequestClose,
  onOpenTask,
  onCheckItem,
  onOpenWorkspaceTools,
  onCloseDraft,
  onPropertiesDirtyChange,
  onDossierHistoryBriefDirtyChange,
  onBriefReceipt,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
  onAttachStage,
  onResetRejectCount,
  onRefresh,
  onChanged,
}: {
  open: boolean;
  tab: DossierTab;
  data: DetailPayload;
  view: DetailView;
  projects: ProjectDto[];
  taskTypes: TaskTypeDto[];
  connections: ConnectionDto[];
  templates: WorkflowTemplateDto[];
  templatesReady: boolean;
  idempotencyKey: string;
  posting: boolean;
  workflowPending: boolean;
  closePending: boolean;
  checkPending: boolean;
  decisionsLocked: boolean;
  replaceDecisionWithBrief: boolean;
  canOpenWorkspaceTools: boolean;
  closeRef: RefObject<HTMLButtonElement | null>;
  entityFocus: { kind: CommentEntityRefKind; id: string; tick: number } | null;
  annotationStatsByAttachment: ReadonlyMap<string, { total: number; open: number }>;
  goneAttachmentIds: ReadonlySet<string>;
  onSelectTab: (next: DossierTab) => void;
  onRequestClose: () => void;
  onOpenTask: (id: string) => void;
  onCheckItem: (itemKey: string, checked: boolean, revision: number) => void;
  onOpenWorkspaceTools: () => void;
  onCloseDraft: () => void;
  onPropertiesDirtyChange: (dirty: boolean) => void;
  onDossierHistoryBriefDirtyChange: (dirty: boolean) => void;
  onBriefReceipt: (next: BriefReceiptBanner | null) => void;
  onStorageSwitched: (id: string) => void;
  onOpenLightbox: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview: (attachmentId: string) => void;
  onLocateAttachment: (id: string) => void;
  onAttachStage?: (stage: TaskStageDto) => void;
  onResetRejectCount: () => Promise<void>;
  onRefresh: () => Promise<boolean>;
  onChanged: () => void;
}) {
  const t = useTranslator();
  const {
    task, closed, stages, items, checklistRevision, workspace, historicalAgent, timeoutActive,
    action, closedUpstreams, attachStageId,
  } = view;
  const activeBrief = !closed && data.activeBrief ? data.activeBrief : null;
  const historicalCaption = historicalAgent
    ? [historicalAgent.stageName, historicalAgent.connectionName].filter(Boolean).join(" · ")
    : "";

  // Close on Escape when open (never hijack Escape from modal dialogs, IME, or higher SessionDrawer).
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"], .session-drawer')) return;
      event.preventDefault();
      event.stopPropagation();
      onRequestClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onRequestClose]);

  if (!open) return null;

  const filesCount = data.attachments.length + data.artifacts.length;
  const linksCount = data.links.length;
  const tabLabel = (item: DossierTab): string => {
    if (item === "overview") return t("dossierTabOverview");
    if (item === "files") return filesCount > 0 ? `${t("dossierTabFiles")} (${filesCount})` : t("dossierTabFiles");
    if (item === "links") return linksCount > 0 ? t("linksWithCount", linksCount) : t("dossierTabLinks");
    return t("dossierTabProps");
  };

  const hasOverviewBody = Boolean(
    task.description.trim()
    || items.length > 0
    || task.externalRef
    || task.externalUrl
    || data.costSummary
    || workspace
    || historicalAgent
    || (data.briefs ?? []).some((b) => b.id !== activeBrief?.id),
  );

  return (
    <>
      <div className="dossier-backdrop" onClick={onRequestClose} aria-hidden="true" />
      <aside className="dossier-pane" aria-label={t("dossierTitle")} data-dossier-pane="true" data-dossier-active-tab={tab}>
        <header className="dossier-head">
          <div className="dossier-head-row">
            <div className="dossier-head-title">
              <PanelRight size={14} aria-hidden="true" />
              <strong>{t("dossierTitle")}</strong>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="dossier-close-btn"
              aria-label={t("dossierClose")}
              title={t("dossierClose")}
              onClick={onRequestClose}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          </div>
          <div className="tabs dossier-tabs" role="tablist" aria-label={t("taskSections")}>
            {DOSSIER_TABS.map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={tab === item}
                data-dossier-tab={item}
                onClick={() => onSelectTab(item)}
              >
                {tabLabel(item)}
              </button>
            ))}
          </div>
        </header>

        <div className="dossier-body">
          {tab === "overview" ? (
            <div className="dossier-section-stack" data-dossier-panel="overview">
              {task.description.trim() ? (
                <section className="dossier-block">
                  <h3>{t("description")}</h3>
                  <p className="break">{task.description}</p>
                </section>
              ) : null}
              {items.length > 0 ? (
                <AcceptanceChecklist
                  items={items}
                  readOnly={closed || checklistRevision === undefined}
                  showRecheck={!closed && task.status !== "done" && task.workflowState !== "completed"}
                  currentCycleSince={data.evidencePack?.currentCycleSince ?? null}
                  focusedItemKey={entityFocus?.kind === "criterion" ? entityFocus.id : null}
                  focusTick={entityFocus?.kind === "criterion" ? entityFocus.tick : 0}
                  pending={checkPending || workflowPending || closePending}
                  onCheck={(itemKey, checked) => {
                    if (checklistRevision !== undefined) onCheckItem(itemKey, checked, checklistRevision);
                  }}
                />
              ) : null}
              {task.externalRef || task.externalUrl ? (
                <section className="panel flat">
                  <h3>{t("externalSource")}</h3>
                  <div className="chips">
                    {task.externalRef ? <span className="chip">{task.externalRef}</span> : null}
                    {task.externalUrl ? (
                      <a href={task.externalUrl} target="_blank" rel="noreferrer noopener">{t("openExternalLink")}</a>
                    ) : null}
                  </div>
                </section>
              ) : null}
              <WorkspaceUtilityBar
                workspace={workspace}
                historicalAgent={historicalAgent}
                historicalCaption={historicalCaption}
                timeoutActive={timeoutActive}
                canOpenWorkspaceTools={canOpenWorkspaceTools}
                showCloseButton={Boolean(replaceDecisionWithBrief && view.canClose)}
                closeDisabled={decisionsLocked || workflowPending || posting || closePending}
                closeRef={closeRef}
                onOpenWorkspaceTools={onOpenWorkspaceTools}
                onCloseDraft={onCloseDraft}
              />
              <CostCard summary={data.costSummary} currentRunId={task.currentRunId} />
              <ReviewBriefHistory
                key={`dossier:${task.id}`}
                task={task}
                briefs={data.briefs ?? []}
                excludeBriefId={activeBrief?.id ?? null}
                readOnly={closed}
                onChanged={onRefresh}
                onReceipt={onBriefReceipt}
                onDirtyChange={onDossierHistoryBriefDirtyChange}
                annotationStatsByAttachment={annotationStatsByAttachment}
                goneAttachmentIds={goneAttachmentIds}
                onStorageSwitched={onStorageSwitched}
                onOpenLightbox={onOpenLightbox}
                onOpenHtmlPreview={onOpenHtmlPreview}
                onLocateAttachment={onLocateAttachment}
              />
              {!hasOverviewBody ? <p className="tiny">{t("dossierEmptyOverview")}</p> : null}
            </div>
          ) : null}

          {tab === "files" ? (
            <div className="dossier-section-stack" data-dossier-panel="files">
              <FilesPanel
                taskId={task.id}
                attachments={data.attachments}
                artifacts={data.artifacts}
                readOnly={closed}
                focusedEntity={
                  entityFocus && (entityFocus.kind === "attachment" || entityFocus.kind === "artifact")
                    ? { kind: entityFocus.kind, id: entityFocus.id, tick: entityFocus.tick }
                    : null
                }
                annotationStatsByAttachment={annotationStatsByAttachment}
                goneIds={goneAttachmentIds}
                onOpenLightbox={(attachmentId, galleryAttachmentIds) =>
                  onOpenLightbox({ attachmentId, sourceCommentId: null, galleryAttachmentIds })
                }
                onOpenHtmlPreview={onOpenHtmlPreview}
                onChanged={onChanged}
              />
              {data.evidencePack && data.evidencePack.evidences.length > 0 ? (
                <EvidencePack
                  pack={data.evidencePack}
                  taskId={task.id}
                  items={items}
                  runs={data.runs}
                  stages={[...stages, ...(data.archivedStages ?? [])]}
                  artifacts={data.artifacts}
                  attachments={data.attachments}
                />
              ) : null}
            </div>
          ) : null}

          {tab === "links" ? (
            <div className="dossier-section-stack" data-dossier-panel="links">
              <LinksPanel
                taskId={task.id}
                links={data.links}
                stages={stages}
                childProgress={data.childProgress ?? null}
                closedUpstreamIds={closedUpstreams.map(({ taskId: upstreamId }) => upstreamId)}
                onOpen={onOpenTask}
                onChanged={async () => {
                  await onRefresh();
                  onChanged();
                }}
              />
            </div>
          ) : null}

          {tab === "props" ? (
            <div className="dossier-section-stack" data-dossier-panel="props">
              <PropertiesPanel
                key={task.id}
                task={task}
                stages={stages}
                projects={projects}
                taskTypes={taskTypes}
                connections={connections}
                templates={templates}
                templatesReady={templatesReady}
                associations={data.associations}
                dispatches={data.dispatches}
                activity={data.activity}
                idempotencyKey={idempotencyKey}
                onDirtyChange={onPropertiesDirtyChange}
                onChanged={onChanged}
              />
              <Pipeline
                stages={stages}
                reuseStageAgent={task.reuseStageAgent}
                readOnly={closed}
                migrationAction={
                  !closed && task.templateId && stages.length > 0 ? (
                    <TemplateMigration
                      key={task.id}
                      taskId={task.id}
                      disabled={workflowPending || posting}
                      onMigrated={async () => {
                        await onRefresh();
                        onChanged();
                      }}
                    />
                  ) : null
                }
                customWorkflow={stages.length > 0 && task.templateId == null}
                archivedStages={data.archivedStages}
                runs={data.runs}
                currentStageId={task.currentStageId}
                currentRunId={task.currentRunId}
                featuredErrorRunId={action.rawRunId}
                autoRejectCount={task.autoRejectCount}
                maxRejects={task.maxRejects}
                onResetRejectCount={onResetRejectCount}
                resetPending={workflowPending}
                onSavePolicy={async (stageId, body) => {
                  await api.request(`/api/tasks/${task.id}/stages/${stageId}`, {
                    method: "PATCH",
                    body: JSON.stringify(body),
                  });
                  onChanged();
                }}
                onAttachStage={onAttachStage}
                attachStageId={attachStageId}
                focusedRunId={entityFocus?.kind === "stage_run" ? entityFocus.id : null}
                focusTick={entityFocus?.kind === "stage_run" ? entityFocus.tick : 0}
                stageResources={data.stageResources}
                resourceWaitActive={Boolean(data.slotWait || data.resourceResume?.phase === "unknown")}
                currentLabel={action.label}
              />
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
}
