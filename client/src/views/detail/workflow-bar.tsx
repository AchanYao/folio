import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { AcceptanceAction, ProjectDto, TaskDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import type { ResourceResumeDto } from "@shared/resource-pools";
import { TaskWorktreeFields, taskWorktreeMode, taskWorktreePayload } from "@/components/task-worktree-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { resolveProjectExecutionMode } from "@/lib/dispatch-settings";
import { useTranslator } from "@/lib/language";
import type { MessageKey } from "@/lib/messages";
import type { RejectDraft } from "./types";
import { ResourceResumeIntervention } from "./resource-resume-dialog";
import { formatProviderModelLabel } from "./sheet/sheet-format";
import { firstTemplateStage } from "./workflow-rules";

export function WorkflowBar({
  task,
  stageCount,
  unbound,
  templates,
  templatesReady,
  projectDefaultTemplateId,
  dispatchEnabled = true,
  project,
  stages,
  primary,
  stageId,
  approval,
  acceptance,
  autoClosing,
  agentStage,
  interventionAdvance,
  closeInIntervention,
  closeRef,
  onCloseDraft,
  handoffTarget,
  showReject,
  rejectPlain,
  paseoUnreachable,
  outageDescription,
  summary,
  onSummary,
  rejectDraft,
  onRejectOpen,
  onRejectClose,
  prior,
  targetStageId,
  onTarget,
  onReason,
  onAct,
  onIdleAttach,
  resourceResume = null,
  onRefresh,
}: {
  task: TaskDto;
  stageCount: number;
  unbound: boolean;
  templates: WorkflowTemplateDto[];
  templatesReady: boolean;
  projectDefaultTemplateId: string | null;
  dispatchEnabled?: boolean;
  project: ProjectDto | undefined;
  stages: TaskStageDto[];
  primary: MessageKey | null;
  stageId: string | null;
  approval: Extract<AcceptanceAction, { kind: "approve_final_stage" }> | null;
  acceptance: Extract<AcceptanceAction, { kind: "accept_task" }> | null;
  autoClosing: boolean;
  agentStage: boolean;
  interventionAdvance: boolean;
  closeInIntervention: boolean;
  closeRef: RefObject<HTMLButtonElement | null>;
  onCloseDraft: () => void;
  handoffTarget?: string;
  showReject: boolean;
  rejectPlain: boolean;
  paseoUnreachable: boolean;
  outageDescription: string;
  summary: string;
  onSummary: (value: string) => void;
  rejectDraft: RejectDraft | null;
  onRejectOpen: () => void;
  onRejectClose: () => void;
  prior: TaskStageDto[];
  targetStageId: string;
  onTarget: (value: string) => void;
  onReason: (value: string) => void;
  onAct: (path: string, body?: unknown, handoffTarget?: string) => Promise<void>;
  onIdleAttach?: (templateId: string, worktree: { worktreeEnabled: boolean | null; worktreeBase: string | null }) => void;
  resourceResume?: ResourceResumeDto | null;
  onRefresh?: () => Promise<void>;
}) {
  const t = useTranslator();
  const [interventionOpen, setInterventionOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualSummary, setManualSummary] = useState("");
  const [templateChoice, setTemplateChoice] = useState<string | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [worktreeMode, setWorktreeMode] = useState(taskWorktreeMode(task.worktreeEnabled));
  const [worktreeBase, setWorktreeBase] = useState(task.worktreeBase ?? "");
  const interventionId = useId();
  const manualRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const state = task.workflowState;
  const templateIds = new Set(templates.map((item) => item.id));
  const preferredTemplateId = task.templateId && templateIds.has(task.templateId) ? task.templateId
    : !task.templateId && projectDefaultTemplateId && templateIds.has(projectDefaultTemplateId) ? projectDefaultTemplateId
    : "";
  const selectedTemplateId = templateChoice ?? preferredTemplateId;
  const deletedPreference = templatesReady && Boolean(task.templateId) && !templateIds.has(task.templateId!);
  const projectBaseMode = resolveProjectExecutionMode(project, dispatchEnabled);
  const templatePreferred = Boolean(task.templateId || projectDefaultTemplateId);
  const executionMode = selectedTemplateId
    ? { kind: "template" as const, templateId: selectedTemplateId }
    : templatePreferred ? null : projectBaseMode;
  const dispatchMode = executionMode?.kind === "dispatch";
  const noTemplateStart = !templatePreferred && !selectedTemplateId
    && (projectBaseMode.kind === "dispatch" || projectBaseMode.kind === "direct");
  const canStartUnbound = (templatesReady && templateIds.has(selectedTemplateId)) || (noTemplateStart && !deletedPreference);
  const collapseTemplate = !projectDefaultTemplateId && !task.templateId;
  const activeTemplate = templates.find((item) => item.id === selectedTemplateId);
  let modeBadge: string | null = null;
  let modeHint: string | null = null;
  if (activeTemplate) {
    modeBadge = t("executionModeTemplateBadge", activeTemplate.name, activeTemplate.stages.length);
    modeHint = t("executionModeTemplateHint");
  } else if (selectedTemplateId || templatePreferred) {
    modeBadge = t("workflowTemplate");
  } else if (executionMode?.kind === "dispatch") {
    modeBadge = t("executionModeAutoDispatch");
    modeHint = t("executionModeAutoDispatchHint");
  } else if (executionMode?.kind === "direct") {
    modeBadge = t("executionModeDirect");
    modeHint = executionMode.model
      ? t("executionModeDirectModelHint", executionMode.model)
      : t("executionModeDirectHint");
  }
  const [candidateIndex, setCandidateIndex] = useState<number | null>(null);
  const candidateStage = prior.find((stage) => stage.id === targetStageId);
  const candidateChoices = candidateStage && candidateStage.id === task.currentStageId && candidateStage.kind === "agent"
    ? candidateStage.modelCandidates : [];
  const chosenCandidate = candidateIndex !== null && candidateChoices[candidateIndex] ? candidateIndex : null;
  const draftOpen = Boolean(rejectDraft);
  const draftRunId = rejectDraft?.expectedRunId;
  const worktreeBody = taskWorktreePayload(worktreeMode, worktreeBase);
  const templateField = (
    <Field label={t("workflowTemplate")}>
      <Select name="templateId" aria-label={t("workflowTemplate")} value={selectedTemplateId} onChange={(event) => setTemplateChoice(event.target.value)}>
        <option value="">{t("selectWorkflowTemplate")}</option>
        {deletedPreference && task.templateId ? <option value={task.templateId} disabled>{t("deletedTemplateOption")}</option> : null}
        {templates.map((item) => <option key={item.id} value={item.id}>{item.name}{item.id === projectDefaultTemplateId ? t("projectDefault") : ""}</option>)}
      </Select>
    </Field>
  );
  const worktreeFields = (
    <TaskWorktreeFields
      project={project}
      templates={templates}
      templateId={unbound ? selectedTemplateId : task.templateId ?? ""}
      stages={unbound ? undefined : stages}
      mode={worktreeMode}
      base={worktreeBase}
      onMode={setWorktreeMode}
      onBase={setWorktreeBase}
    />
  );
  useEffect(() => { setCandidateIndex(null); }, [draftOpen, draftRunId]);
  useEffect(() => {
    setWorktreeMode(taskWorktreeMode(task.worktreeEnabled));
    setWorktreeBase(task.worktreeBase ?? "");
  }, [task.id, task.worktreeEnabled, task.worktreeBase]);
  useEffect(() => {
    // The timeout banner can open the shared send-back draft directly.
    if (rejectDraft && autoClosing) setInterventionOpen(true);
  }, [rejectDraft, autoClosing]);
  const hasResumeReconcile = resourceResume?.phase === "unknown";
  const closeButton = closeInIntervention ? (
    <Button ref={closeRef} type="button" variant="outline" onClick={onCloseDraft}>{t("closeTask")}</Button>
  ) : null;
  const resumeReconcileBlock = hasResumeReconcile && resourceResume ? (
    <ResourceResumeIntervention
      taskId={task.id}
      expectedRunId={task.currentRunId}
      resourceResume={resourceResume}
      onReconciled={onRefresh}
    />
  ) : null;
  const toggleIntervention = () => {
    if (interventionOpen) {
      setManualOpen(false);
      setManualSummary("");
      if (rejectDraft) onRejectClose();
    }
    setInterventionOpen(!interventionOpen);
  };
  const interventionButton = (
    <Button type="button" variant="outline" aria-expanded={interventionOpen} aria-controls={interventionId} onClick={toggleIntervention}>
      {t("workflowIntervention")}
    </Button>
  );
  return (
    <section className="section">
      {unbound ? (
        <div className="form-grid start-workflow">
          {deletedPreference && !templateIds.has(selectedTemplateId) ? <p className="note bad" role="status">{t("templatePreferenceDeleted")}</p> : null}
          {modeBadge ? (
            <div className="execution-mode-line">
              <Badge tone="primary">{modeBadge}</Badge>
              {modeHint ? <span className="execution-mode-hint">{modeHint}</span> : null}
            </div>
          ) : null}
          {collapseTemplate ? (
            <Disclosure
              className="stage-advanced"
              summary={t("engineeringWorkflowTemplateOptional")}
              open={templateOpen || Boolean(templateChoice)}
              onOpenChange={setTemplateOpen}
            >
              <div className="form-grid">
                {templateField}
                <p className="field-hint">{t("workflowTemplateOptionalHint")}</p>
              </div>
            </Disclosure>
          ) : templateField}
          <div className="detail-actions">
            <Button type="button" disabled={!canStartUnbound}
              onClick={() => void onAct(`/api/tasks/${task.id}/start`, { ...(selectedTemplateId ? { templateId: selectedTemplateId } : {}), ...worktreeBody })}>{t("startWorkflow")}</Button>
            {onIdleAttach && firstTemplateStage(templates, selectedTemplateId)?.kind === "agent" ? <Button type="button" variant="outline" disabled={!templatesReady || !templateIds.has(selectedTemplateId)} onClick={() => onIdleAttach(selectedTemplateId, worktreeBody)}>{t("linkFreeSessionToStage")}</Button> : null}
          </div>
          {!dispatchMode ? worktreeFields : null}
        </div>
      ) : state === "idle" && stageCount > 0 ? (
        <div className="form-grid start-workflow">
          <div className="detail-actions bound-start">
            <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/start`, worktreeBody)}>{t("startWorkflow")}</Button>
          </div>
          {worktreeFields}
        </div>
      ) : null}
      {paseoUnreachable ? (agentStage && (closeInIntervention || hasResumeReconcile) ? (
        <>
          {interventionButton}
          {interventionOpen && <div id={interventionId} className="workflow-intervention">
            {resumeReconcileBlock}
            <div className="detail-actions">
              {(autoClosing ? Boolean(approval || showReject) : true) && <div className="detail-actions unavailable-actions"
                role="group" aria-label={t("actionsUnavailableWhileDisconnected")} aria-describedby={outageDescription}>
                {autoClosing ? <>
                  {approval ? <Button type="button" variant="outline" disabled>{t("manualStageCompletion")}</Button> : null}
                  {showReject ? <Button type="button" variant="outline" disabled>{t("sendBack")}</Button> : null}
                </> : <>
                  <Button type="button" variant="outline" disabled>{t("approveAdvance")}</Button>
                  {primary && stageId ? <Button type="button" variant="outline" disabled>{t(primary)}</Button> : null}
                  {showReject ? <Button type="button" variant="outline" disabled>{t("sendBack")}</Button> : null}
                </>}
              </div>}
              {closeButton}
            </div>
          </div>}
        </>
      ) : (
        <div className="detail-actions unavailable-actions" role="group" aria-label={t("actionsUnavailableWhileDisconnected")} aria-describedby={outageDescription}>
          {autoClosing ? <Button type="button" variant="outline" disabled>{t("workflowIntervention")}</Button> : <>
            <Button type="button" variant="outline" disabled>{t("approveAdvance")}</Button>
            <Button type="button" variant="outline" disabled>{t("accept")}</Button>
            <Button type="button" variant="outline" disabled>{t("sendBack")}</Button>
          </>}
        </div>
      )) : autoClosing ? (approval || showReject || closeInIntervention || hasResumeReconcile) && (
        <>
          {interventionButton}
          {interventionOpen && <div id={interventionId} className="workflow-intervention">
            {resumeReconcileBlock}
            <div className="detail-actions">
              {approval && <Button ref={manualRef} type="button" variant="outline" aria-expanded={manualOpen} onClick={() => {
                if (rejectDraft) onRejectClose();
                setManualOpen(!manualOpen);
              }}>{t("manualStageCompletion")}</Button>}
              {showReject && <Button ref={rejectRef} type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={() => {
                setManualOpen(false);
                if (rejectDraft) onRejectClose();
                else onRejectOpen();
              }}>{t("sendBack")}</Button>}
              {closeButton}
            </div>
            {approval && manualOpen && <form className="form-grid" onSubmit={(event) => {
              event.preventDefault();
              void onAct(`/api/tasks/${task.id}/stages/${approval.stageId}/approve`, { summary: manualSummary, expectedRunId: approval.expectedRunId });
            }}>
              <p>{t("manualStageCompletionHelp")}</p>
              <Field label={t("manualDeliveryNote")}>
                <textarea rows={2} className="workflow-summary" value={manualSummary} onChange={(event) => setManualSummary(event.target.value)} />
              </Field>
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={() => {
                  setManualOpen(false);
                  setManualSummary("");
                  manualRef.current?.focus();
                }}>{t("cancel")}</Button>
                <Button type="submit">{t("confirmManualStageCompletion")}</Button>
              </div>
            </form>}
          </div>}
        </>
      ) : agentStage ? (primary || showReject || interventionAdvance || closeInIntervention || hasResumeReconcile) && (
        <>
          <div className="form-grid">
            {primary ? (
              <Field label={t("deliveryOrAcceptanceNote")}>
                <textarea rows={2} className="workflow-summary" value={summary} onChange={(event) => onSummary(event.target.value)} />
              </Field>
            ) : null}
            <div className="detail-actions">
              {primary && stageId ? (
                <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                  summary,
                  expectedRunId: approval ? approval.expectedRunId : task.currentRunId,
                }, primary === "approveAdvance" ? handoffTarget : undefined)}>{t(primary)}</Button>
              ) : null}
              {showReject ? (
                <Button type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={() => {
                  setManualOpen(false);
                  if (rejectDraft) onRejectClose();
                  else onRejectOpen();
                }}>{t("sendBack")}</Button>
              ) : null}
              {(interventionAdvance || closeInIntervention || hasResumeReconcile) ? interventionButton : null}
            </div>
          </div>
          {interventionOpen && (interventionAdvance || closeInIntervention || hasResumeReconcile) && <div id={interventionId} className="workflow-intervention">
            {resumeReconcileBlock}
            <div className="detail-actions">
              {interventionAdvance && <Button ref={manualRef} type="button" variant="outline" aria-expanded={manualOpen} onClick={() => {
                if (rejectDraft) onRejectClose();
                setManualOpen(!manualOpen);
              }}>{t("approveAdvance")}</Button>}
              {closeButton}
            </div>
            {interventionAdvance && manualOpen && <form className="form-grid" onSubmit={(event) => {
              event.preventDefault();
              if (!stageId) return;
              void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                summary: manualSummary,
                expectedRunId: task.currentRunId,
              });
            }}>
              <p>{t("manualAdvanceHelp")}</p>
              <Field label={t("manualDeliveryNote")}>
                <textarea rows={2} className="workflow-summary" value={manualSummary} onChange={(event) => setManualSummary(event.target.value)} />
              </Field>
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={() => {
                  setManualOpen(false);
                  setManualSummary("");
                  manualRef.current?.focus();
                }}>{t("cancel")}</Button>
                <Button type="submit">{t("confirmApproveAdvance")}</Button>
              </div>
            </form>}
          </div>}
        </>
      ) : (primary || showReject) ? (
        <div className="form-grid">
          {primary ? (
            <Field label={t("deliveryOrAcceptanceNote")}>
              <textarea rows={2} className="workflow-summary" value={summary} onChange={(event) => onSummary(event.target.value)} />
            </Field>
          ) : null}
          <div className="detail-actions">
            {primary && stageId ? (
              <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                summary,
                expectedRunId: approval ? approval.expectedRunId : task.currentRunId,
              }, primary === "approveAdvance" ? handoffTarget : undefined)}>{t(primary)}</Button>
            ) : null}
            {showReject ? (
              <Button type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={rejectDraft ? onRejectClose : onRejectOpen}>{t("sendBack")}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!paseoUnreachable && showReject && rejectDraft && (!autoClosing || interventionOpen) ? (
        <form className="form-grid reject-form" onSubmit={(event) => {
          event.preventDefault();
          const effectiveTarget = prior.find((stage) => stage.id === targetStageId)?.id;
          if (!effectiveTarget) return;
          void onAct(`/api/tasks/${rejectDraft.taskId}/stages/${rejectDraft.stageId}/reject`, {
            targetStageId: effectiveTarget,
            reason: rejectDraft.reason,
            expectedRunId: rejectDraft.expectedRunId,
            expectedUnreconciled: rejectDraft.expectedUnreconciled,
            ...(chosenCandidate === null ? {} : { candidateIndex: chosenCandidate }),
          });
        }}>
          <Field label={t("sendBackTo")}>
            <Select value={prior.some((stage) => stage.id === targetStageId) ? targetStageId : ""} onChange={(event) => {
              onTarget(event.target.value);
              setCandidateIndex(null);
            }}>
              {prior.map((stage) => <option key={stage.id} value={stage.id}>{stage.position + 1}. {stage.name}</option>)}
            </Select>
          </Field>
          {candidateChoices.length > 1 ? (
            <Field label={t("stageTimeoutCandidate")}>
              <Select value={chosenCandidate ?? ""} onChange={(event) => setCandidateIndex(event.target.value === "" ? null : Number(event.target.value))}>
                {candidateChoices.map((candidate, index) => (
                  <option key={`${candidate.provider}-${index}`} value={index === 0 ? "" : index}>
                    {index === 0 ? t("stageTimeoutCandidateDefault", formatProviderModelLabel(candidate.provider) ?? candidate.provider) : t("stageTimeoutCandidateOption", index + 1, formatProviderModelLabel(candidate.provider) ?? candidate.provider)}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          <ConstraintField label={t("sendBackReason")}><textarea required value={rejectDraft.reason} onChange={(event) => onReason(event.target.value)} /></ConstraintField>
          <div className="detail-actions">
            <Button type="button" variant="outline" onClick={() => { onRejectClose(); rejectRef.current?.focus(); }}>{t("cancel")}</Button>
            <Button type="submit" variant="danger">{t("confirmSendBack")}</Button>
          </div>
        </form>
      ) : null}
      {!paseoUnreachable && (acceptance || rejectPlain) ? (
        <div className="detail-actions">
          {acceptance ? <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/accept`, { expectedRunId: acceptance.expectedRunId })}>{t("acceptTask")}</Button> : null}
          {rejectPlain ? <Button type="button" variant="outline" onClick={() => {
            const note = window.prompt(t("explainWhatIsStillMissing"));
            if (note) void onAct(`/api/tasks/${task.id}/reject`, { note });
          }}>{t("returnForChanges")}</Button> : null}
        </div>
      ) : null}
    </section>
  );
}
