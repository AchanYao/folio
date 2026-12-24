import { useId } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { ExternalLink } from "lucide-react";
import type { RuntimeInterruptedCause, StageStopReasonDto, StageWaitDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import type { TimeoutTriageStatus } from "@shared/stage-timeout";
import { EvidenceWarning } from "./acceptance";
import { Button } from "@/components/ui/button";
import { elapsedMs, formatDuration, formatWhen, quoteTitle } from "@/lib/format";
import { taskStatusLabel, workflowLabel } from "@/lib/labels";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { display, type DisplayText, type MessageKey } from "@/lib/messages";
import type { DetailView } from "./detail-view";
import { WorkflowBar } from "./workflow-bar";
import type { DetailPayload, RejectDraft } from "./types";

const STOP_LABEL: Record<StageStopReasonDto["kind"], MessageKey> = {
  permission: "stopPermission",
  execution_error: "stopExecutionError",
  runtime_interrupted: "stopRuntimeInterrupted",
  runtime_collected: "stopRuntimeCollected",
  turn_finished: "stopTurnFinished",
  unrecorded: "stopUnrecorded",
};

const INTERRUPTED_CAUSE: Record<RuntimeInterruptedCause, MessageKey> = {
  unsafe_tool: "stopInterruptedUnsafeTool",
  unverified_timeline: "stopInterruptedUnverified",
  resume_limit: "stopInterruptedLimit",
  resume_unconfirmed: "stopInterruptedUnconfirmed",
  resume_failed: "stopInterruptedFailed",
  blocked_state: "stopInterruptedBlocked",
};

const BLOCKED_STATE_LABEL: Record<string, MessageKey> = {
  human_blocked: "stopInterruptedBlockedHuman",
  external_session: "stopInterruptedBlockedExternal",
  auto_reject_parked: "stopInterruptedBlockedParked",
  endpoint_changed: "stopInterruptedBlockedEndpoint",
  pending_permission: "stopInterruptedBlockedPermission",
  not_current: "stopInterruptedBlockedNotCurrent",
};

function InterruptedDetails({ reason, t }: { reason: StageStopReasonDto; t: Translator }) {
  const info = reason.interruption ?? null;
  if (!info) return reason.text ? <Quoted text={reason.text} label={t("stopInterruptedHeading")} /> : <p>{t("stopReasonMissing")}</p>;
  const blocked = info.cause === "blocked_state" && info.detail ? BLOCKED_STATE_LABEL[info.detail] : undefined;
  const cause = blocked ? t(blocked)
    : info.cause === "resume_limit" ? t("stopInterruptedLimit", info.attempts, info.maxAttempts)
    : t(INTERRUPTED_CAUSE[info.cause]);
  const showDetail = Boolean(info.detail) && info.cause !== "unverified_timeline" && info.cause !== "resume_limit"
    && !(info.cause === "blocked_state" && blocked);
  return (
    <>
      <p>{t("stopInterruptedNote")}</p>
      <p>{cause}</p>
      {showDetail && info.detail ? <Quoted text={info.detail} label={t("stopInterruptedHeading")} /> : null}
    </>
  );
}

function StopReasonBlock({ reason, t }: { reason: StageStopReasonDto; t: Translator }) {
  return (
    <div className="stop-reason" data-kind={reason.kind}>
      <strong className="chip" data-stop-label>{t(STOP_LABEL[reason.kind])}</strong>
      {reason.kind === "execution_error" && reason.collected ? <p>{t("stopCollectedNote")}</p> : null}
      {reason.kind === "execution_error" && reason.text ? <Quoted text={reason.text} label={t("stopErrorHeading")} /> : null}
      {reason.kind === "permission" && reason.text ? <Quoted text={reason.text} label={t("stopPermissionHeading")} /> : null}
      {reason.kind === "permission" && !reason.text ? <p>{t("stopPermissionMissing")}</p> : null}
      {reason.kind === "runtime_interrupted" ? <InterruptedDetails reason={reason} t={t} /> : null}
      {reason.kind === "unrecorded" ? <p>{t("stopReasonMissing")}</p> : null}
    </div>
  );
}

function Quoted({ label, text }: { label: string; text: string }) {
  const id = useId();
  return (
    <div className="raw-diagnostic">
      <span id={id}>{label}</span>
      <pre className="break" tabIndex={0} role="region" aria-labelledby={id}>{text}</pre>
    </div>
  );
}

const STAGE_WAIT_EVENT: Record<StageWaitDto["conditions"][number]["eventType"], MessageKey> = {
  "stage.delivered": "stageWaitDelivered",
  "stage.entered": "stageWaitEntered",
  "stage.rejected": "stageWaitRejected",
  "task.done": "stageWaitDone",
  "task.closed": "stageWaitClosed",
  "task.terminal": "stageWaitTerminal",
};

const TRIAGE_STATUS_LABEL: Record<TimeoutTriageStatus, MessageKey> = {
  pending: "stageTimeoutTriagePending",
  launching: "stageTimeoutTriageLaunching",
  running: "stageTimeoutTriageRunning",
  delivered: "stageTimeoutTriageDelivered",
  failed: "stageTimeoutTriageFailed",
  skipped: "stageTimeoutTriageSkipped",
  canceled: "stageTimeoutTriageCanceled",
};

function StageWaitNotice({ taskId, expectedRunId, wait, pending, onCancel }: {
  taskId: string;
  expectedRunId: string | null;
  wait: StageWaitDto;
  pending: boolean;
  onCancel: (path: string, body: { expectedRunId: string | null }) => void;
}) {
  const t = useTranslator();
  const open = wait.conditions.filter((condition) => !condition.blocked);
  if (wait.blocked && !wait.reason && open.length === 0) return null;
  return <div className="stage-wait" role="status">
    {(wait.reason || !wait.blocked) && <p>{wait.reason || t("stageWaitActive")}</p>}
    {open.length > 0 && <ul className="waiting-dependencies">
      {open.map((condition) => <li key={`${condition.targetTaskId}:${condition.targetStageId ?? ""}:${condition.eventType}`}>
        {t("stageWaitTarget", condition.targetTitle, t(STAGE_WAIT_EVENT[condition.eventType]))}
        {condition.stageName ? <span className="tiny"> · {condition.stageName}</span> : null}
      </li>)}
    </ul>}
    {!wait.blocked && <div className="detail-actions">
      <Button type="button" size="sm" variant="outline" disabled={pending}
        onClick={() => onCancel(`/api/tasks/${taskId}/stage-wait/cancel`, { expectedRunId })}>
        {t("cancelStageWait")}
      </Button>
    </div>}
  </div>;
}

export function DecisionPanel({
  data,
  view,
  posting,
  workflowPending,
  closePending,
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
  dispatchEnabled = true,
  onAct,
  openRejectDraft,
  onOpenTask,
  onCloseDraft,
  onIdleAttach,
}: {
  data: DetailPayload;
  view: DetailView;
  posting: boolean;
  workflowPending: boolean;
  closePending: boolean;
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
  dispatchEnabled?: boolean;
  onAct: (path: string, body?: unknown, handoffTarget?: string) => Promise<void>;
  openRejectDraft: (preferCurrent: boolean) => void;
  onOpenTask: (id: string) => void;
  onCloseDraft: () => void;
  onIdleAttach?: (templateId: string, worktree: { worktreeEnabled: boolean | null; worktreeBase: string | null }) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const {
    task, current, stages, run, action, permissionPending, autoClosing, timeoutActive, blockedWaitDetail, closedUpstreams,
    showMcpOff, mcpOffCopy, stop, showReject, workspace, mcpDisabled, waitingOn, closed, prior, visiblePrimary, stageId,
    visibleApproval, visibleAcceptance, handoffTarget, rejectPlain, paseoUnreachable, unbound, projectDefaultTemplateId,
    project, canClose, agentStage, closeInIntervention, interventionAdvance, evidenceWarningVisible, items, rawOwnedByStop,
  } = view;
  return (
    <section className="decision-panel" data-stopped={task.workflowState === "failed"} aria-label={t("currentAction")}>
      <div className="decision-status">
        {current && <><span className="decision-caption">{t("stagePosition", current.position + 1, stages.length)}</span><strong>{current.name}</strong></>}
        <h3 className="chip" data-kind={run?.unreconciled ? "needs_check" : permissionPending ? "blocked" : !closed && rejectPlain ? "awaiting_review" : task.workflowState}>{action.label}</h3>
      </div>
      {autoClosing && current && handoffStageId === current.id && <p className="decision-handoff" role="status">{t("humanReviewHandedOff", current.name)}</p>}
      {!timeoutActive && <p className={action.outage ? "note" : undefined} id={action.outage ? outageDescription : undefined} role={action.outage || blockedWaitDetail ? "status" : undefined}>
        {blockedWaitDetail
          ?? (task.workflowState === "waiting_dependencies" && closedUpstreams.length
            ? t("upstreamClosedHelp", closedUpstreams.map(({ title }) => quoteTitle(title, language)).join(language === "en" ? ", " : "、"))
            : action.detail)}
      </p>}
      {blockedWaitDetail && <div className="detail-actions">
        <Button type="button" size="sm" disabled={workflowPending || posting || decisionsLocked}
          onClick={() => onAct(`/api/tasks/${task.id}/stage-wait/cancel`, { expectedRunId: task.currentRunId })}>
          {t("cancelStageWait")}
        </Button>
      </div>}
      {showMcpOff ? <p>{mcpOffCopy}</p> : null}
      {stop ? <StopReasonBlock reason={stop} t={t} /> : null}
      {data.timeoutTriage?.role === "triage" && (
        <div className="timeout-warning" role="status">
          <strong>{t("stageTimeoutTriageBannerTitle")}</strong>
          <p className="tiny">
            {t(
              "stageTimeoutTriageSourceLine",
              data.timeoutTriage.sourceStageName || data.timeoutTriage.sourceStageId,
              t(data.timeoutTriage.sourceTimeoutSource === "site_default" ? "stageTimeoutSourceDefault" : "stageTimeoutSourceStage"),
            )}
            {" · "}
            <button type="button" className="linkish" onClick={() => onOpenTask(data.timeoutTriage!.role === "triage" ? data.timeoutTriage!.sourceTaskId : task.id)}>
              {data.timeoutTriage.sourceTaskTitle || data.timeoutTriage.sourceTaskId}
            </button>
          </p>
        </div>
      )}
      {timeoutActive && run && current && (() => {
        const effectiveSeconds = run.timeoutEffectiveSeconds ?? current.timeoutSeconds;
        const timeoutSource = run.timeoutSource ?? (current.timeoutSeconds !== null ? "stage" : "site_default");
        const sourceTriage = data.timeoutTriage?.role === "source" ? data.timeoutTriage : null;
        return (
          <div className="timeout-warning" role="alert">
            <strong>{t("stageTimeoutTitle")}</strong>
            <p className="tabular-nums">{t("stageTimeoutBodyWithSource",
              formatDuration(elapsedMs(run.startedAt, run.finishedAt)),
              effectiveSeconds === null ? t("notSpecified") : formatDuration(effectiveSeconds * 1000),
              t(timeoutSource === "site_default" ? "stageTimeoutSourceDefault" : "stageTimeoutSourceStage"))}</p>
            <p className="tiny tabular-nums">
              {t("stageTimeoutEscalatedAt", formatWhen(run.timeoutEscalatedAt!, language, "absolute"))}
              {" · "}{t("runTimeoutCount", run.timeoutEscalationCount)}
            </p>
            {sourceTriage ? (
              <p className="tiny">
                {t(TRIAGE_STATUS_LABEL[sourceTriage.status])}
                {sourceTriage.triageTaskId ? (
                  <>
                    {" · "}
                    <button type="button" className="linkish" onClick={() => onOpenTask(sourceTriage.triageTaskId!)}>
                      {sourceTriage.triageTaskTitle || sourceTriage.triageTaskId}
                    </button>
                  </>
                ) : null}
              </p>
            ) : null}
            <div className="detail-actions">
              <Button type="button" size="sm" variant="outline" className="timeout-continue" disabled={workflowPending || posting || decisionsLocked}
                onClick={() => void onAct(`/api/tasks/${task.id}/stages/${current.id}/timeout/snooze`, { expectedRunId: run.id })}>
                {t("stageTimeoutSnooze")}
              </Button>
              {showReject ? (
                <Button type="button" size="sm" variant="outline" aria-expanded={Boolean(rejectDraft)}
                  disabled={workflowPending || closePending || decisionsLocked}
                  onClick={() => rejectDraft && targetStageId === current.id ? setRejectDraft(null) : openRejectDraft(true)}>
                  {t("stageTimeoutReroute")}
                </Button>
              ) : null}
              {workspace ? (
                <Button size="sm" variant="ghost" asChild>
                  <a href={workspace.url} target="_blank" rel="noreferrer noopener" title={t("openWorkspaceForHost", workspace.connectionName)}>
                    <ExternalLink size={14} aria-hidden="true" />{t("openPaseoWorkspace")}
                  </a>
                </Button>
              ) : null}
            </div>
          </div>
        );
      })()}
      {mcpDisabled && <p>{t("finalAgentMcpDisabled")}</p>}
      {waitingOn.length > 0 && <ul className="waiting-dependencies" aria-label={action.label}>
        {waitingOn.map((link) => <li key={link.id}>
          <button type="button" className="linkish" onClick={() => onOpenTask(link.peer.id)}>{link.peer.title || link.peer.id}</button>
          <span className="tiny">{[
            link.peer.workflowState === "idle" ? taskStatusLabel(link.peer.status, language) : workflowLabel(link.peer.workflowState, language),
            link.peer.currentStageName,
            link.unlockStageName ? t("unlockAtStageDelivery", link.unlockStageName) : t("unlockedWhenTheTaskCompletes"),
          ].filter(Boolean).join(" · ")}</span>
        </li>)}
      </ul>}
      {data.stageWait && <StageWaitNotice taskId={task.id} expectedRunId={task.currentRunId} wait={data.stageWait} pending={workflowPending || posting} onCancel={(path, body) => onAct(path, body)} />}
      {closed && <>
        <p className="tiny">{task.closedBy}{task.closedAt && <> · <time dateTime={task.closedAt}>{formatWhen(task.closedAt, language, "absolute")}</time></>}</p>
        <p className="closure-reason"><strong>{t("closeTaskReason")}</strong>{"\n"}{task.closeReason}</p>
        {data.closePreview?.remoteNotice.workspaceArchiveOnClose ? <p className="note">{t("closedWorkspaceNotice")}</p>
          : data.closePreview?.remoteNotice.hadActiveAgent && <div className="note">
            <p>{t("closedRemoteWarning")}</p>
            <p className="tiny break">{[data.closePreview.remoteNotice.hostName, data.closePreview.remoteNotice.agentId].filter(Boolean).join(" · ")}</p>
          </div>}
      </>}
      {action.next && !timeoutActive && <p className="decision-next">{action.next}</p>}
      {!closed && stages.length === 0 && task.nextAction && <p className="break">{task.nextAction}</p>}
      {posting && <p role="status">{t("submitting")}</p>}
      {error && <p className="note bad" role="alert">{display(error, language)}</p>}
      {rejectDraft === "stale" && <p className="note" role="status">{t("sendBackDraftCleared")}</p>}
      {evidenceWarningVisible && data.evidencePack && <EvidenceWarning pack={data.evidencePack} items={items} />}
      <div ref={dockRef} className={inboxDock ? "inbox-decision-dock decision-dock" : "decision-dock"}>
        {decisionsLocked ? <p className="tiny" role="status">{t("inboxDecisionHold")}</p> : null}
        {!closed && <fieldset disabled={workflowPending || closePending || decisionsLocked} aria-busy={workflowPending || decisionsLocked} className="workflow-controls">
          <WorkflowBar
            key={agentStage
              ? [
                task.id, task.currentStageId ?? "", task.currentRunId ?? "", task.workflowState, task.status,
                current?.status ?? "", run?.status ?? "", Boolean(run?.unreconciled), Boolean(run?.autoRejectParked),
                task.autoRejectCount, paseoUnreachable, autoClosing, interventionAdvance, closeInIntervention,
              ].join(":")
              : "standard"}
            task={task}
            stageCount={stages.length}
            unbound={unbound}
            templates={templates}
            templatesReady={templateResource ? templateResource.loaded && !templateResource.error : true}
            projectDefaultTemplateId={projectDefaultTemplateId}
            dispatchEnabled={dispatchEnabled}
            project={project}
            stages={stages}
            primary={visiblePrimary}
            stageId={stageId}
            approval={visibleApproval}
            acceptance={visibleAcceptance}
            autoClosing={autoClosing}
            agentStage={agentStage}
            interventionAdvance={interventionAdvance}
            closeInIntervention={closeInIntervention}
            closeRef={closeRef}
            onCloseDraft={onCloseDraft}
            handoffTarget={handoffTarget}
            showReject={showReject}
            rejectPlain={rejectPlain}
            paseoUnreachable={paseoUnreachable}
            outageDescription={outageDescription}
            summary={summary}
            onSummary={setSummary}
            rejectDraft={rejectDraft === "stale" ? null : rejectDraft}
            onRejectOpen={() => openRejectDraft(false)}
            onRejectClose={() => setRejectDraft(null)}
            prior={prior}
            targetStageId={targetStageId || current?.id || ""}
            onTarget={setTargetStageId}
            onReason={(reason) => setRejectDraft((draft) => draft && draft !== "stale" ? { ...draft, reason } : draft)}
            onAct={onAct}
            onIdleAttach={onIdleAttach}
          />
        </fieldset>}
        {canClose && !closeInIntervention && <div className="detail-actions inbox-close-row"><Button ref={closeRef} type="button" variant="outline" size="sm"
          disabled={workflowPending || closePending || decisionsLocked} onClick={onCloseDraft}>{t("closeTask")}</Button></div>}
      </div>
      {action.raw && !rawOwnedByStop && <div className="raw-diagnostic">
        <span id={diagnosticLabel}>{t("detailRawError")}</span>
        <pre className="break" tabIndex={0} role="region" aria-labelledby={diagnosticLabel}>{action.raw}</pre>
      </div>}
    </section>
  );
}
