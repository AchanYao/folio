import { display, LEGACY_WORKSPACE_RESTORE_SUFFIX, message, type DisplayText, type Language, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator, type Translator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { type AcceptanceAction, type ActivityDto, type AgentIdentityDto, type ArtifactDto, type AssociationDto, type AttachmentDto, type CommentDto, type ConnectionDto, type CurrentWorkspaceDto, type DispatchDto, type PaseoSessionFailure, type ProjectDto, type StageRunDto, type TaskDto, type TaskLinkDto, type TaskStageDto, type WorkflowState } from "@shared/types";
import { Button } from "@/components/ui/button";
import { ConstraintField, Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { formatWhen, newIdempotencyKey } from "@/lib/format";
import { errorText, taskStatusLabel } from "@/lib/labels";
import { ActivityPanel } from "./detail/activity";
import { FilesPanel } from "./detail/files";
import { LinksPanel } from "./detail/links";
import { TemplateMigration } from "./detail/migration";
import { Pipeline } from "./detail/pipeline";
import { PropertiesPanel } from "./detail/properties";

type DetailPayload = {
  task: TaskDto;
  acceptanceAction: AcceptanceAction | null;
  artifacts: ArtifactDto[];
  activity: ActivityDto[];
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  stages: TaskStageDto[];
  archivedStages?: TaskStageDto[];
  runs: StageRunDto[];
  comments: CommentDto[];
  attachments: AttachmentDto[];
  links: TaskLinkDto[];
  currentWorkspace: CurrentWorkspaceDto | null;
};

const SESSION_FAILURE_MESSAGE: Record<PaseoSessionFailure, MessageKey> = {
  archived: "paseoSessionArchived",
  missing: "paseoSessionMissing",
  not_resumable: "paseoSessionNotResumable",
  invalid_workspace: "paseoSessionInvalidWorkspace",
};

function decision(task: TaskDto, stage: TaskStageDto | null, run: StageRunDto | null, last: StageRunDto | undefined, hasStages: boolean, language: Language, t: Translator) {
  const name = stage?.name ?? t("currentStage");
  if (!hasStages) return { title: task.status === "awaiting_review" ? t("awaitingReviewer", task.reviewerName) : t("taskWithStatus", taskStatusLabel(task.status, language)), detail: task.nextAction || t("thisTaskHasNoWorkflow"), label: t("noWorkflow") };
  if (run?.paseoUnreachableAt && (run.status === "starting" || run.status === "running")) return { title: t("stageConnectionInterrupted", name), detail: t("paseoUnreachableDetail"), label: t("connectionInterrupted") };
  if (run?.unreconciled) return { title: t("stageNeedsVerification", name), detail: t("unreconciledRunHelp"), label: t("awaitingVerification") };
  if (task.workflowState === "failed") {
    if (last?.paseoSessionFailure) return {
      title: t("lastStageRunFailed", name), detail: t(SESSION_FAILURE_MESSAGE[last.paseoSessionFailure]), label: t("stopped"),
    };
    const error = last?.error ?? "";
    const legacyRestore = task.archiveWorkspaceOnWorkflowComplete && last?.status === "error"
      && !last.workspaceRestoreSuggested && error.endsWith(LEGACY_WORKSPACE_RESTORE_SUFFIX);
    const detail = legacyRestore ? error.slice(0, -LEGACY_WORKSPACE_RESTORE_SUFFIX.length) : error;
    return {
      title: t("lastStageRunFailed", name), detail: detail || t("checkTheStageConfigurationBefore"), label: t("stopped"),
      help: legacyRestore || last?.workspaceRestoreSuggested ? t("restoreWorkspaceBeforeSendBack") : null,
    };
  }
  if (run?.autoRejectParked) return { title: t("needsAHumanDecision", name), detail: task.autoRejectCount >= task.maxRejects
    ? t("autoSendBackLimitReached", task.autoRejectCount, task.maxRejects)
    : t("parkedByAutoSendBackLimit"), label: t("needsHuman") };
  if (task.workflowState === "waiting_timer" || run?.status === "waiting_timer") return {title: t("stageWaitingForTimer", name), detail: run?.wakeAt ? t("resumeAtTime", formatWhen(run.wakeAt, language)) : t("timedWaitsArePartOf"), label: t("timedWait")};
  if (task.workflowState === "awaiting_delivery" && run?.error) return { title: t("stageExecutionError", name), detail: `${run.error} ${t("executionErrorHelp")}`, label: t("needsManualAction") };
  if (task.workflowState === "awaiting_delivery" || (run?.kind === "agent" && run.status === "waiting_human")) return {title: t("stageAwaitingDelivery", name), detail: t("awaitingDeliveryHelp"), label: t("awaitingDelivery")};
  const states: Record<WorkflowState, [string,string,string]> = {
    idle:[t("workflowNotStarted"),t("startTheFirstStageWhen"),t("notStarted")], waiting_dependencies:[t("waitingOnDependencies"),t("theWorkflowResumesWhenThe"),t("waitingOnDependencies193")], waiting_slot:[t("waitingForAProjectSlot"),t("itResumesWhenASlot"),t("queued")], blocked:[t("stageBlocked", name),t("checkTheCurrentTurnAnd"),t("blocked")], waiting_human:[t("stageAwaitingHuman", name),t("reviewTheDeliveryThenApprove"),t("needsHuman")], completed:[t("workflowCompleted"),t("reviewDeliveriesAndAttemptsFor"),t("completed")], running: run?.status === "running" ? [t("stageRunning", name),t("theCurrentAttemptIsStill"),t("running")] : run?.status === "starting" ? [t("stageStarting", name),t("theAgentHasNotStarted"),t("starting")] : [t("stageAwaitingUpdate", name),t("theCurrentAttemptHasNot"),t("awaitingConfirmation")], failed:[t("workflowFailed"),"",t("stopped")], awaiting_delivery:[t("awaitingDelivery"),"",t("awaitingDelivery")],waiting_timer:[t("timedWait"),"",t("timedWait")]
  };
  const [title, detail, label] = states[task.workflowState]; return { title, detail, label };
}

type Tab = "activity" | "files" | "links" | "props";

const APPROVE_STATES: Record<string, true> = {
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  running: true,
};
const REJECT_STATES: Record<string, true> = {
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
  blocked: true,
  failed: true,
  completed: true,
};

const workflowNotices: Partial<Record<string, MessageKey>> = {
  start: "workflowStartRequested", approve: "stageApprovalSubmitted", reject: "sendBackSubmitted", accept: "taskAccepted",
};

const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

type RejectDraft = { taskId: string; stageId: string; expectedRunId: string | null; expectedUnreconciled: boolean; reason: string };

export function TaskDetail({
  taskId,
  projects,
  identities,
  connections,
  humanName,
  revision,
  onChanged,
  onClose,
  onOpenTask,
}: {
  taskId: string;
  projects: ProjectDto[];
  identities: AgentIdentityDto[];
  connections: ConnectionDto[];
  humanName: string;
  revision: number;
  onChanged: () => void;
  onClose: () => void;
  onOpenTask: (id: string) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [data, setData] = useState<DetailPayload | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [tab, setTab] = useState<Tab>("activity");
  const [posting, setPosting] = useState(false);
  const [summary, setSummary] = useState("");
  const [rejectDraft, setRejectDraft] = useState<RejectDraft | "stale" | null>(null);
  const [targetStageId, setTargetStageId] = useState("");
  const [key] = useState(newIdempotencyKey);
  const fetchSeq = useRef(0);
  const suppressWorkspace = useRef(false);
  const [workspaceHold, setWorkspaceHold] = useState(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const focusedOnce = useRef(false);

  const refreshDetail = useCallback(async (showError: boolean): Promise<boolean> => {
    const seq = ++fetchSeq.current;
    const held = suppressWorkspace.current;
    try {
      const payload = await api.request<DetailPayload>(`/api/tasks/${encodeURIComponent(taskId)}`);
      if (fetchSeq.current !== seq) return false;
      const task = payload.task;
      const run = payload.runs.find((item) => item.id === task.currentRunId);
      setRejectDraft((draft) => draft && draft !== "stale" && (
        draft.taskId !== task.id || draft.stageId !== task.currentStageId || draft.expectedRunId !== task.currentRunId
        || draft.expectedUnreconciled !== Boolean(run?.unreconciled)
      ) ? "stale" : draft);
      setData(payload);
      if (!held) setWorkspaceHold(false);
      return true;
    } catch (err: unknown) {
      if (showError && fetchSeq.current === seq) setError(errorText(err));
      return false;
    }
  }, [taskId]);

  useEffect(() => {
    void refreshDetail(true);
    return () => { fetchSeq.current += 1; };
  }, [refreshDetail, revision]);

  const currentRunStatus = data?.runs.find((item) => item.id === data.task.currentRunId)?.status ?? "";
  const dynamic = currentRunStatus === "starting" || currentRunStatus === "running" || currentRunStatus === "waiting_timer";
  useEffect(() => {
    if (!dynamic) return;
    const timer = window.setInterval(() => {
      void refreshDetail(false);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [dynamic, refreshDetail]);

  useEffect(() => {
    if (!data || focusedOnce.current) return;
    focusedOnce.current = true;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) return;
    backRef.current?.focus();
  }, [data]);

  useEffect(() => {
    if (!data) return;
    const currentStage = data.stages.find((stage) => stage.id === data.task.currentStageId) ?? null;
    const targets = currentStage ? data.stages.filter((stage) => stage.position <= currentStage.position) : [];
    setTargetStageId((selected) => (targets.some((stage) => stage.id === selected) ? selected : (targets[0]?.id ?? "")));
  }, [data]);

  const workflow = usePending();
  async function resetRejectCount() {
    if (!data || !workflow.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${data.task.id}/reject-count/reset`, { method: "POST", body: "{}" });
      notify(message("sendBackCountReset"));
      await refreshDetail(false);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { workflow.end(); }
  }
  async function act(path: string, body?: unknown) {
    if (!workflow.begin()) return;
    setPosting(true);
    suppressWorkspace.current = true;
    setWorkspaceHold(true);
    fetchSeq.current += 1;
    setError(null);
    let conflict: ApiError | null = null;
    const action = path.split("/").pop() ?? "";
    try {
      await api.request(path, { method: "POST", body: JSON.stringify(body ?? {}) });
      notify(message(workflowNotices[action] ?? "actionSubmitted"));
      setRejectDraft(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        conflict = err;
        if (action === "reject" && (err.code === "stale_reject_context" || err.code === "stale_run" || err.code === "not_current")) {
          setRejectDraft("stale");
        }
      } else setError(errorText(err));
    } finally { setPosting(false); }
    suppressWorkspace.current = false;
    const refreshed = await refreshDetail(false);
    if (conflict) {
      const previous = conflict.displayText;
      const next = message(refreshed ? "stateReloaded" : "stateReloadFailed");
      setError({ "zh-CN": `${display(previous, "zh-CN")} ${next["zh-CN"]}`, en: `${display(previous, "en")} ${next.en}` });
    }
    workflow.end();
    if (!conflict) onChanged();
  }

  if (!data) return <div className="detail detail-page page-wrap">
    <div className="chips">
      <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>
    </div>
    <p className="muted">{error ? display(error, language) : t("loadingTasks")}</p>
  </div>;
  const task = data.task;
  const stages = data.stages;
  const current = stages.find((stage) => stage.id === task.currentStageId) ?? null;
  const last = stages[stages.length - 1] ?? null;
  const run = data.runs.find((item) => item.id === task.currentRunId) ?? null;
  const canAdvance = Boolean(current && current.id !== last?.id && run && OPEN_RUN[run.status] && APPROVE_STATES[task.workflowState]);
  const nextPending = current ? stages.find((stage) => stage.position > current.position && stage.status === "pending") : null;
  const advanceDelivered = Boolean(current?.status === "delivered" && nextPending && task.workflowState === "waiting_human");
  const prior = current ? stages.filter((stage) => stage.position <= current.position) : [];
  const canReject = Boolean(current && stages.length > 0 && REJECT_STATES[task.workflowState]);
  const paseoUnreachable = Boolean(run?.paseoUnreachableAt && (run.status === "starting" || run.status === "running"));
  const workspace = workspaceHold ? null : data.currentWorkspace;

  const latest = data.runs.filter((item) => item.taskStageId === current?.id).sort((a,b) => b.attempt - a.attempt)[0];
  const action = decision(task, current, run, latest, stages.length > 0, language, t);
  return (
    <div className="detail detail-page page-wrap">
      <div className="chips">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />{t("backToTasks")}</Button>
        <span className="chip" data-kind={task.status}>{taskStatusLabel(task.status, language)}</span>
        <span className="tiny">{task.projectName}</span>
        <span className="tiny">{formatWhen(task.updatedAt, language)}</span>
      </div>
      <h2 className="break">{task.title}</h2>
      <section className="decision-panel" data-stopped={task.workflowState === "failed"} aria-label={t("currentAction")}>
        <div className="decision-caption"><span>{t("currentAction")}</span><span>{current ? t("stagePosition", current.position + 1, stages.length) : task.projectName}</span></div>
        <h3>{action.title}</h3>
        <p>{action.detail}</p>
        {action.help && <p>{action.help}</p>}
        {posting && <p role="status">{t("submitting")}</p>}
        {error && <p className="note bad" role="alert">{display(error, language)}</p>}
        {rejectDraft === "stale" && <p className="note" role="status">{t("sendBackDraftCleared")}</p>}
      <fieldset disabled={workflow.pending} aria-busy={workflow.pending} className="workflow-controls">
      <WorkflowBar
        task={task}
        stageCount={stages.length}
        canAdvance={canAdvance}
        advanceDelivered={advanceDelivered}
        acceptanceAction={data.acceptanceAction}
        canReject={canReject}
        paseoUnreachable={paseoUnreachable}
        summary={summary}
        onSummary={setSummary}
        rejectDraft={rejectDraft === "stale" ? null : rejectDraft}
        onRejectOpen={() => {
          if (!current) return;
          if (rejectDraft === "stale") setTargetStageId(prior[0]?.id ?? "");
          setRejectDraft({ taskId: task.id, stageId: current.id, expectedRunId: task.currentRunId, expectedUnreconciled: Boolean(run?.unreconciled), reason: "" });
        }}
        onRejectClose={() => setRejectDraft(null)}
        prior={prior}
        targetStageId={targetStageId || current?.id || ""}
        onTarget={setTargetStageId}
        onReason={(reason) => setRejectDraft((draft) => draft && draft !== "stale" ? { ...draft, reason } : draft)}
        onAct={act}
      />
      </fieldset>
      </section>
      {workspace ? (
        <div className="chips workspace-link">
          <Button variant="outline" size="sm" asChild>
            <a
              href={workspace.url}
              target="_blank"
              rel="noreferrer noopener"
              title={t("openWorkspaceForHost", workspace.connectionName)}
            >
              <ExternalLink size={14} aria-hidden="true" />{t("openPaseoWorkspace")}</a>
          </Button>
          <span className="tiny workspace-host">{workspace.connectionName}</span>
        </div>
      ) : null}
      {task.externalRef || task.externalUrl ? (
        <section className="panel flat">
          <h3>{t("externalSource")}</h3>
          <div className="chips">
            {task.externalRef ? <span className="chip">{task.externalRef}</span> : null}
            {task.externalUrl ? <a href={task.externalUrl} target="_blank" rel="noreferrer noopener">{t("openExternalLink")}</a> : null}
          </div>
        </section>
      ) : null}
      <Pipeline
        stages={stages}
        migrationAction={task.templateId ? (
          <TemplateMigration key={task.id} taskId={task.id} disabled={workflow.pending || posting}
            onMigrated={async () => { await refreshDetail(false); onChanged(); }} />
        ) : null}
        archivedStages={data.archivedStages}
        runs={data.runs}
        currentStageId={task.currentStageId}
        currentRunId={task.currentRunId}
        featuredErrorRunId={task.workflowState === "failed" && latest?.error ? latest.id : null}
        autoRejectCount={task.autoRejectCount}
        maxRejects={task.maxRejects}
        onResetRejectCount={resetRejectCount}
        resetPending={workflow.pending}
        onSavePolicy={async (stageId, body) => {
          await api.request(`/api/tasks/${task.id}/stages/${stageId}`, { method: "PATCH", body: JSON.stringify(body) });
          onChanged();
        }}
        currentLabel={action.label}
      />
      <div className="tabs" role="tablist" aria-label={t("taskSections")}>
        <button type="button" role="tab" aria-selected={tab === "activity"} onClick={() => setTab("activity")}>{t("activityComments")}</button>
        <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>{t("attachmentsArtifacts")}</button>
        <button type="button" role="tab" aria-selected={tab === "links"} onClick={() => setTab("links")}>{t("links")}</button>
        <button type="button" role="tab" aria-selected={tab === "props"} onClick={() => setTab("props")}>{t("properties")}</button>
      </div>
      {tab === "activity" ? <ActivityPanel taskId={task.id} comments={data.comments} activity={data.activity} onChanged={onChanged} /> : null}
      {tab === "files" ? <FilesPanel taskId={task.id} attachments={data.attachments} artifacts={data.artifacts} onChanged={onChanged} /> : null}
      {tab === "links" ? <LinksPanel taskId={task.id} links={data.links} stages={stages} onOpen={onOpenTask} onChanged={onChanged} /> : null}
      {tab === "props" ? (
        <PropertiesPanel
          task={task}
          stages={stages}
          projects={projects}
          identities={identities}
          connections={connections}
          associations={data.associations}
          dispatches={data.dispatches}
          humanName={humanName}
          idempotencyKey={key}
          onChanged={onChanged}
        />
      ) : null}
    </div>
  );
}

function WorkflowBar({
  task,
  stageCount,
  canAdvance,
  advanceDelivered,
  acceptanceAction,
  canReject,
  paseoUnreachable,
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
}: {
  task: TaskDto;
  stageCount: number;
  canAdvance: boolean;
  advanceDelivered: boolean;
  acceptanceAction: AcceptanceAction | null;
  canReject: boolean;
  paseoUnreachable: boolean;
  summary: string;
  onSummary: (value: string) => void;
  rejectDraft: RejectDraft | null;
  onRejectOpen: () => void;
  onRejectClose: () => void;
  prior: TaskStageDto[];
  targetStageId: string;
  onTarget: (value: string) => void;
  onReason: (value: string) => void;
  onAct: (path: string, body?: unknown) => Promise<void>;
}) {
  const t = useTranslator();
  const state = task.workflowState;
  const outageDescription = useId();
  const showReject = canReject && Boolean(task.currentStageId);
  const approval = acceptanceAction?.kind === "approve_final_stage" ? acceptanceAction : null;
  const acceptance = acceptanceAction?.kind === "accept_task" ? acceptanceAction : null;
  const rejectPlain = stageCount === 0 && task.status === "awaiting_review";
  const stageId = approval?.stageId ?? task.currentStageId;
  const showPrimary = Boolean(approval || (stageId && (canAdvance || advanceDelivered)));
  return (
    <section className="section">
      {paseoUnreachable ? <p className="note" id={outageDescription} role="status">{t("paseoUnreachableBanner")}</p> : null}
      {state === "idle" && stageCount > 0 ? (
        <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/start`, {})}>{t("startWorkflow")}</Button>
      ) : null}
      {paseoUnreachable ? (
        <div className="detail-actions unavailable-actions" role="group" aria-label={t("actionsUnavailableWhileDisconnected")} aria-describedby={outageDescription}>
          <Button type="button" variant="outline" disabled>{t("approveAdvance")}</Button>
          <Button type="button" variant="outline" disabled>{t("accept")}</Button>
          <Button type="button" variant="outline" disabled>{t("sendBack")}</Button>
        </div>
      ) : (showPrimary || showReject) ? (
        <div className="form-grid">
          {showPrimary ? (
            <Field label={t("deliveryOrAcceptanceNote")}>
              <textarea value={summary} onChange={(event) => onSummary(event.target.value)} />
            </Field>
          ) : null}
          <div className="detail-actions">
            {(approval || canAdvance || advanceDelivered) && stageId ? (
              <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                summary,
                expectedRunId: approval ? approval.expectedRunId : task.currentRunId,
              })}>{approval ? t("accept") : advanceDelivered ? t("advanceToNextStage") : state === "waiting_timer" ? t("skipWaitAdvance") : t("approveAdvance")}</Button>
            ) : null}
            {showReject ? (
              <Button type="button" variant="outline" aria-expanded={Boolean(rejectDraft)} onClick={rejectDraft ? onRejectClose : onRejectOpen}>{t("sendBack")}</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!paseoUnreachable && showReject && rejectDraft ? (
        <form className="form-grid reject-form" onSubmit={(event) => {
          event.preventDefault();
          const effectiveTarget = prior.find((stage) => stage.id === targetStageId)?.id;
          if (!effectiveTarget) return;
          void onAct(`/api/tasks/${rejectDraft.taskId}/stages/${rejectDraft.stageId}/reject`, {
            targetStageId: effectiveTarget,
            reason: rejectDraft.reason,
            expectedRunId: rejectDraft.expectedRunId,
            expectedUnreconciled: rejectDraft.expectedUnreconciled,
          });
        }}>
          <Field label={t("sendBackTo")}>
            <select value={prior.some((stage) => stage.id === targetStageId) ? targetStageId : ""} onChange={(event) => onTarget(event.target.value)}>
              {prior.map((stage) => <option key={stage.id} value={stage.id}>{stage.position + 1}. {stage.name}</option>)}
            </select>
          </Field>
          <ConstraintField label={t("sendBackReason")}><textarea required value={rejectDraft.reason} onChange={(event) => onReason(event.target.value)} /></ConstraintField>
          <div className="detail-actions">
            <Button type="button" variant="outline" onClick={onRejectClose}>{t("cancel")}</Button>
            <Button type="submit" variant="danger">{t("confirmSendBack")}</Button>
          </div>
        </form>
      ) : null}
      {!paseoUnreachable && (acceptance || rejectPlain) ? (
        <div className="detail-actions">
          {acceptance ? <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/accept`, { expectedRunId: acceptance.expectedRunId })}>{t("accept254")}</Button> : null}
          {rejectPlain ? <Button type="button" variant="outline" onClick={() => {
            const note = window.prompt(t("explainWhatIsStillMissing"));
            if (note) void onAct(`/api/tasks/${task.id}/reject`, { note });
          }}>{t("returnForChanges")}</Button> : null}
        </div>
      ) : null}
    </section>
  );
}
