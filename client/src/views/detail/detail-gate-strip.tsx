import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { ChevronDown, ChevronUp, PanelRight } from "lucide-react";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import type { SheetLens } from "@/lib/sheet-lens";
import { AcceptanceChecklist, EvidencePack } from "./acceptance";
import { DecisionPanel } from "./decision-panel";
import type { DetailView } from "./detail-view";
import { ReviewBriefHistory } from "./review-brief-history";
import { ReviewBriefReceiptBanner, type BriefReceiptBanner } from "./review-brief-panel";
import { SetupProposalPanel } from "./setup-proposal";
import type { LightboxOpenRequest } from "./attachment-lightbox";
import type { DetailPayload, RejectDraft } from "./types";

export function isGateActionable({
  data,
  view,
  hasActiveBrief,
  hasFault,
  hasBanner,
}: {
  data: DetailPayload;
  view: DetailView;
  hasActiveBrief: boolean;
  hasFault: boolean;
  hasBanner: boolean;
}): boolean {
  if (hasActiveBrief || hasFault || hasBanner || Boolean(data.setupProposal)) return true;
  if (view.closed) return false;
  return Boolean(
    view.visiblePrimary
    || view.visibleApproval
    || view.visibleAcceptance
    || view.unbound
    || view.rejectPlain
    || data.task.workflowState === "idle"
    || data.task.workflowState === "waiting_human"
    || data.task.workflowState === "awaiting_delivery"
    || data.task.status === "awaiting_review",
  );
}

export function DetailGateStrip({
  lens,
  data,
  view,
  expanded,
  hasActionableGate,
  hasFault,
  replaceDecisionWithBrief,
  briefPanelElement,
  scopedBriefReceipt,
  scopedBriefConflict,
  posting,
  workflowPending,
  closePending,
  checkPending,
  decisionsLocked,
  inboxDock,
  dockRef,
  closeRef,
  outageDescription,
  diagnosticLabel,
  summary,
  setSummary,
  rejectDraft,
  setRejectDraft,
  targetStageId,
  setTargetStageId,
  handoffStageId,
  error,
  templates,
  templateResource,
  dispatchEnabled,
  annotationStatsByAttachment,
  goneAttachmentIds,
  entityFocus,
  onAct,
  openRejectDraft,
  onOpenTask,
  onCloseDraft,
  onIdleAttach,
  onOpenHosts,
  onRefresh,
  onSetupProposalDone,
  onCheckItem,
  onExpand,
  onCollapse,
  onSwitchHybrid,
  onOpenDossier,
  onBriefReceipt,
  onWorkflowHistoryBriefDirty,
  onStorageSwitched,
  onOpenLightbox,
  onOpenHtmlPreview,
  onLocateAttachment,
}: {
  lens: SheetLens;
  data: DetailPayload;
  view: DetailView;
  expanded: boolean;
  hasActionableGate: boolean;
  hasFault: boolean;
  replaceDecisionWithBrief: boolean;
  briefPanelElement: ReactNode;
  scopedBriefReceipt: BriefReceiptBanner | null;
  scopedBriefConflict: DisplayText | null;
  posting: boolean;
  workflowPending: boolean;
  closePending: boolean;
  checkPending: boolean;
  decisionsLocked: boolean;
  inboxDock: boolean;
  dockRef: RefObject<HTMLDivElement | null>;
  closeRef: RefObject<HTMLButtonElement | null>;
  outageDescription: string;
  diagnosticLabel: string;
  summary: string;
  setSummary: (value: string) => void;
  rejectDraft: RejectDraft | "stale" | null;
  setRejectDraft: Dispatch<SetStateAction<RejectDraft | "stale" | null>>;
  targetStageId: string;
  setTargetStageId: (value: string) => void;
  handoffStageId: string | null;
  error: DisplayText | null;
  templates: WorkflowTemplateDto[];
  templateResource?: { loaded: boolean; error: DisplayText | null };
  dispatchEnabled: boolean;
  annotationStatsByAttachment: ReadonlyMap<string, { total: number; open: number }>;
  goneAttachmentIds: ReadonlySet<string>;
  entityFocus: { kind: string; id: string; tick: number } | null;
  onAct: (path: string, body?: unknown, handoffTarget?: string) => Promise<void>;
  openRejectDraft: (preferCurrent: boolean) => void;
  onOpenTask: (id: string) => void;
  onCloseDraft: () => void;
  onIdleAttach?: (templateId: string, worktree: { worktreeEnabled: boolean | null; worktreeBase: string | null }) => void;
  onOpenHosts?: () => void;
  onRefresh: () => Promise<boolean>;
  onSetupProposalDone: (advanced: boolean) => Promise<void>;
  onCheckItem: (itemKey: string, checked: boolean, revision: number) => void;
  onExpand: () => void;
  onCollapse: () => void;
  onSwitchHybrid: () => void;
  onOpenDossier: () => void;
  onBriefReceipt: (next: BriefReceiptBanner | null) => void;
  onWorkflowHistoryBriefDirty: (dirty: boolean) => void;
  onStorageSwitched: (id: string) => void;
  onOpenLightbox: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview: (attachmentId: string) => void;
  onLocateAttachment: (id: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const { task, closed, stages, items, checklistRevision } = view;
  const activeBrief = !closed && data.activeBrief ? data.activeBrief : null;

  const gateSummaryText = activeBrief?.status === "pending_review"
    ? t("sheetGatePendingBrief", activeBrief.title)
    : activeBrief?.status === "revision_requested"
      ? t("sheetGateRevisionBrief", activeBrief.title)
      : data.setupProposal
        ? t("sheetGateSetupProposal")
        : t("sheetGateAttention", view.action.label);
  const stripTone = hasFault || scopedBriefConflict || Boolean(error) ? "danger" : "warning";

  const coreGateContent = (
    <div className="task-detail-actions">
      {scopedBriefReceipt ? <ReviewBriefReceiptBanner banner={scopedBriefReceipt} /> : null}
      {scopedBriefConflict ? <div className="rb-error" role="alert">{display(scopedBriefConflict, language)}</div> : null}
      {replaceDecisionWithBrief ? briefPanelElement : (
        <>
          <DecisionPanel
            data={data}
            view={view}
            posting={posting}
            workflowPending={workflowPending}
            closePending={closePending}
            decisionsLocked={decisionsLocked}
            inboxDock={inboxDock}
            dockRef={dockRef}
            closeRef={closeRef}
            outageDescription={outageDescription}
            diagnosticLabel={diagnosticLabel}
            summary={summary}
            setSummary={setSummary}
            rejectDraft={rejectDraft}
            setRejectDraft={setRejectDraft}
            targetStageId={targetStageId}
            setTargetStageId={setTargetStageId}
            handoffStageId={handoffStageId}
            error={error}
            templates={templates}
            templateResource={templateResource}
            dispatchEnabled={dispatchEnabled}
            onAct={onAct}
            openRejectDraft={openRejectDraft}
            onOpenTask={onOpenTask}
            onCloseDraft={onCloseDraft}
            onIdleAttach={onIdleAttach}
            onOpenHosts={onOpenHosts}
            onRefresh={async () => { await onRefresh(); }}
          />
          {briefPanelElement}
        </>
      )}
      {data.setupProposal ? (
        <SetupProposalPanel
          key={`${data.setupProposal.id}:${data.setupProposal.revision}`}
          taskId={task.id}
          expectedRunId={task.currentRunId}
          proposal={data.setupProposal}
          disabled={decisionsLocked || workflowPending || posting || closePending}
          onDone={onSetupProposalDone}
        />
      ) : null}
    </div>
  );

  if (lens === "chat" && !hasActionableGate) return null;
  if (lens === "chat" && !expanded) {
    return (
      <div className="sheet-gate-strip-wrap">
        <div className="sheet-gate-strip" data-tone={stripTone} data-gate-expanded="false" role="status">
          <div className="sheet-gate-strip-main">
            <i className={`dot ${stripTone}`} aria-hidden="true" />
            <span className="sheet-gate-strip-text">{gateSummaryText}</span>
          </div>
          <div className="sheet-gate-strip-actions">
            <Button type="button" size="sm" variant="outline" data-gate-expand="true" onClick={onExpand}>
              <ChevronDown size={13} aria-hidden="true" />
              <span>{t("sheetGateExpand")}</span>
            </Button>
            <Button type="button" size="sm" variant="ghost" data-gate-switch-hybrid="true" onClick={onSwitchHybrid}>
              {t("sheetGateSwitchHybrid")}
            </Button>
          </div>
        </div>
        {scopedBriefReceipt ? <ReviewBriefReceiptBanner banner={scopedBriefReceipt} /> : null}
        {scopedBriefConflict ? <div className="rb-error" role="alert">{display(scopedBriefConflict, language)}</div> : null}
      </div>
    );
  }

  // Keep coreGateContent at stable child index 1 across expanded chat, hybrid, and workflow lenses
  // so ReviewBriefPanel / DecisionPanel / SetupProposalPanel never unmount on lens switch.
  return (
    <div
      className={lens === "chat" ? "task-detail-overview sheet-gate-expanded" : "task-detail-overview"}
      data-gate-expanded={lens === "chat" ? "true" : undefined}
      data-sheet-gate-lens={lens !== "chat" ? lens : undefined}
      data-review-brief={replaceDecisionWithBrief ? "active" : undefined}
    >
      {lens === "chat" ? (
        <div className="sheet-gate-expanded-bar">
          <div className="sheet-gate-strip-main">
            <i className={`dot ${stripTone}`} aria-hidden="true" />
            <span className="sheet-gate-strip-text">{gateSummaryText}</span>
          </div>
          <div className="sheet-gate-strip-actions">
            <Button type="button" size="sm" variant="ghost" data-gate-collapse="true" onClick={onCollapse}>
              <ChevronUp size={13} aria-hidden="true" />
              <span>{t("sheetGateCollapse")}</span>
            </Button>
            <Button type="button" size="sm" variant="ghost" data-gate-switch-hybrid="true" onClick={onSwitchHybrid}>
              {t("sheetGateSwitchHybrid")}
            </Button>
          </div>
        </div>
      ) : null}
      {coreGateContent}
      {lens === "workflow" ? (
        <div className="sheet-workflow-focus">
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
          <ReviewBriefHistory
            key={`wf:${task.id}`}
            task={task}
            briefs={data.briefs ?? []}
            excludeBriefId={activeBrief?.id ?? null}
            readOnly={closed}
            onChanged={onRefresh}
            onReceipt={onBriefReceipt}
            onDirtyChange={onWorkflowHistoryBriefDirty}
            annotationStatsByAttachment={annotationStatsByAttachment}
            goneAttachmentIds={goneAttachmentIds}
            onStorageSwitched={onStorageSwitched}
            onOpenLightbox={onOpenLightbox}
            onOpenHtmlPreview={onOpenHtmlPreview}
            onLocateAttachment={onLocateAttachment}
          />
          <div className="sheet-workflow-dossier-bar">
            <Button type="button" size="sm" variant="outline" onClick={onOpenDossier}>
              <PanelRight size={13} aria-hidden="true" />
              <span>{t("dossierOpenOverview")}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
