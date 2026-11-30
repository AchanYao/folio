import { notify, usePending } from "@/components/ui/feedback";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { STATUS_LABEL, type AcceptanceAction, type ActivityDto, type AgentIdentityDto, type ArtifactDto, type AssociationDto, type AttachmentDto, type CommentDto, type ConnectionDto, type CurrentWorkspaceDto, type DispatchDto, type ProjectDto, type StageRunDto, type TaskDto, type TaskLinkDto, type TaskStageDto, type WorkflowState } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { formatWhen, newIdempotencyKey } from "@/lib/format";
import { EXECUTION_ERROR_HELP, PASEO_UNREACHABLE_BANNER, PASEO_UNREACHABLE_DETAIL, explainError } from "@/lib/labels";
import { ActivityPanel } from "./detail/activity";
import { FilesPanel } from "./detail/files";
import { LinksPanel } from "./detail/links";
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
  runs: StageRunDto[];
  comments: CommentDto[];
  attachments: AttachmentDto[];
  links: TaskLinkDto[];
  currentWorkspace: CurrentWorkspaceDto | null;
};

// A receipt is not a new attempt. Ignore unrelated task metadata (comments, edits).
function retrySnapshot({ task, runs }: DetailPayload) {
  const latest = runs.filter((run) => run.taskStageId === task.currentStageId).reduce<StageRunDto | undefined>((last, run) => !last || run.attempt > last.attempt ? run : last, undefined);
  return JSON.stringify([task.currentStageId, task.currentRunId, task.workflowState, latest?.id, latest?.status]);
}

function decision(task: TaskDto, stage: TaskStageDto | null, run: StageRunDto | null, last: StageRunDto | undefined, hasStages: boolean) {
  const name = stage?.name ?? "当前阶段";
  if (!hasStages) return { title: task.status === "awaiting_review" ? `等待 ${task.reviewerName} 验收` : `任务${STATUS_LABEL[task.status]}`, detail: task.nextAction || "这条任务未挂载流程。", label: "无流程" };
  if (run?.paseoUnreachableAt && (run.status === "starting" || run.status === "running")) return { title: `${name}与 Paseo 通信中断`, detail: PASEO_UNREACHABLE_DETAIL, label: "通信中断" };
  if (run?.unreconciled) return { title: `${name}的代理状态尚待核对`, detail: "暂不能判断远端是否仍在执行。请先在 Paseo 确认，不要重复启动。", label: "待对账" };
  if (task.workflowState === "failed") return { title: `${name}上次运行失败，流程停在这里`, detail: last?.error || "请检查阶段配置，再决定重试或打回。", label: "已停止" };
  if (run?.autoRejectParked) return { title: `${name}需要人工决定`, detail: task.autoRejectCount >= task.maxRejects
    ? `自动打回已达上限（${task.autoRejectCount}/${task.maxRejects}），请选择通过或打回。`
    : "此前因自动打回达到上限而挂起。仍需人工通过或打回。", label: "待人工" };
  if (task.workflowState === "waiting_timer" || run?.status === "waiting_timer") return {title: `${name}正在等待定时唤醒`, detail: run?.wakeAt ? `到 ${formatWhen(run.wakeAt)} 自动继续，也可以手动跳过等待。` : "定时等待是正常流程，无需重试。", label: "定时等待"};
  if (task.workflowState === "awaiting_delivery" && run?.error) return { title: `${name}执行报错，待人工处理`, detail: `${run.error} ${EXECUTION_ERROR_HELP}`, label: "待人工处理" };
  if (task.workflowState === "awaiting_delivery" || (run?.kind === "agent" && run.status === "waiting_human")) return {title: `${name}待补交付`, detail: "代理已停下，回合结束不等于交付。可在 Paseo 继续对话，或在这里通过或打回。", label: "待补交付"};
  const states: Record<WorkflowState, [string,string,string]> = {
    idle:["流程尚未启动","准备好后启动第一个阶段。","未启动"], waiting_dependencies:["等待前置依赖","上游交付或完成后会自动继续。","等前置"], waiting_slot:["等待项目并发槽位","空出槽位后继续，不需要重试。","排队中"], blocked:[`${name}受阻，需要确认`,"先在 Paseo 检查当前回合和权限请求，Folio 不会代批。","受阻"], waiting_human:[`${name}等待人工确认`,"检查交付后选择通过、推进或打回。","待人工"], completed:["流程已完成","各阶段的交付和尝试可在下方查看。","已完成"], running: run?.status === "running" ? [`${name}正在运行`,"当前尝试仍在执行，尚无交付结果。","运行中"] : run?.status === "starting" ? [`${name}正在启动`,"代理尚未进入运行状态。","启动中"] : [`${name}等待状态更新`,"尚未确认当前尝试正在执行。","待确认"], failed:["流程失败","","已停止"], awaiting_delivery:["待补交付","","待补交付"],waiting_timer:["定时等待","","定时等待"]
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

const OPEN_RUN: Record<string, true> = {
  starting: true,
  running: true,
  waiting_human: true,
  waiting_timer: true,
  awaiting_delivery: true,
};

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
  const [data, setData] = useState<DetailPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("activity");
  const [receipt, setReceipt] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const [summary, setSummary] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [targetStageId, setTargetStageId] = useState("");
  const [reason, setReason] = useState("");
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
      const payload = await api.request<DetailPayload>(`/api/tasks/${taskId}`);
      if (fetchSeq.current !== seq) return false;
      setData(payload);
      if (!held) setWorkspaceHold(false);
      return true;
    } catch (err: unknown) {
      if (showError && fetchSeq.current === seq) setError(explainError(err));
      return false;
    }
  }, [taskId]);

  useEffect(() => {
    void refreshDetail(true);
    return () => { fetchSeq.current += 1; };
  }, [refreshDetail, revision]);

  const currentRunStatus = data?.runs.find((item) => item.id === data.task.currentRunId)?.status ?? "";
  const awaitingRetry = Boolean(receipt && data && receipt === retrySnapshot(data));
  useEffect(() => {
    if (receipt && data && !awaitingRetry) setReceipt(null);
  }, [receipt, data, awaitingRetry]);
  const dynamic = awaitingRetry || currentRunStatus === "starting" || currentRunStatus === "running" || currentRunStatus === "waiting_timer";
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
      notify("打回次数已重置");
      await refreshDetail(false);
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { workflow.end(); }
  }
  async function act(path: string, body?: unknown) {
    if (awaitingRetry || !workflow.begin()) return;
    setPosting(true);
    suppressWorkspace.current = true;
    setWorkspaceHold(true);
    fetchSeq.current += 1;
    setError(null);
    let conflict: ApiError | null = null;
    try {
      await api.request(path, { method: "POST", body: JSON.stringify(body ?? {}) });
      if (path.endsWith("/retry") && data) setReceipt(retrySnapshot(data));
      else notify(({ start: "已提交流程启动", approve: "已提交阶段通过", reject: "已提交打回", accept: "任务已验收" } as Record<string, string>)[path.split("/").pop() ?? ""] ?? "操作已提交");
      setRejecting(false);
      setReason("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) conflict = err;
      else setError(explainError(err));
    } finally { setPosting(false); }
    suppressWorkspace.current = false;
    const refreshed = await refreshDetail(false);
    if (conflict) setError(`${explainError(conflict)} ${refreshed ? "已重新读取当前状态。" : "暂未能读取当前状态，请刷新后再操作。"}`);
    workflow.end();
    if (!conflict) onChanged();
  }

  if (!data) return <div className="detail detail-page page-wrap"><p className="muted">{error ?? "正在读取任务…"}</p></div>;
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
  const unreconciled = run?.unreconciled === true;
  const paseoUnreachable = Boolean(run?.paseoUnreachableAt && (run.status === "starting" || run.status === "running"));
  const workspace = workspaceHold ? null : data.currentWorkspace;

  const latest = data.runs.filter((item) => item.taskStageId === current?.id).sort((a,b) => b.attempt - a.attempt)[0];
  const action = decision(task, current, run, latest, stages.length > 0);
  return (
    <div className="detail detail-page page-wrap">
      <div className="chips">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}><ArrowLeft size={14} aria-hidden="true" />返回任务</Button>
        <span className="chip" data-kind={task.status}>{STATUS_LABEL[task.status]}</span>
        <span className="tiny">{task.projectName}</span>
        <span className="tiny">{formatWhen(task.updatedAt)}</span>
      </div>
      <h2 className="break">{task.title}</h2>
      <section className="decision-panel" data-stopped={!awaitingRetry && task.workflowState === "failed"} aria-label="当前行动">
        <div className="decision-caption"><span>当前行动</span><span>{current ? `阶段 ${current.position + 1} / ${stages.length}` : task.projectName}</span></div>
        <h3>{awaitingRetry ? "重试已提交，等待服务端新状态" : action.title}</h3>
        <p>{awaitingRetry ? "新尝试尚未确认，下方运行记录属于此前的尝试。" : action.detail}</p>
        {posting && <p role="status">正在提交，请稍候…</p>}
        {error && <p className="note bad" role="alert">{error}</p>}
      <fieldset disabled={workflow.pending || awaitingRetry} aria-busy={workflow.pending} className="workflow-controls">
      <WorkflowBar
        task={task}
        stageCount={stages.length}
        canAdvance={canAdvance}
        advanceDelivered={advanceDelivered}
        acceptanceAction={data.acceptanceAction}
        canReject={canReject}
        unreconciled={unreconciled}
        paseoUnreachable={paseoUnreachable}
        executionError={Boolean(run?.status === "awaiting_delivery" && run.error)}
        runId={run?.id ?? null}
        spawnNonce={run?.spawnNonce ?? null}
        summary={summary}
        onSummary={setSummary}
        rejecting={rejecting}
        onRejecting={setRejecting}
        prior={prior}
        targetStageId={targetStageId || current?.id || ""}
        onTarget={setTargetStageId}
        reason={reason}
        onReason={setReason}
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
              title={`在 Paseo Web 打开 ${workspace.connectionName} 的当前 workspace`}
            >
              <ExternalLink size={14} aria-hidden="true" />
              打开 Paseo Workspace
            </a>
          </Button>
          <span className="tiny workspace-host">{workspace.connectionName}</span>
        </div>
      ) : null}
      {task.externalRef || task.externalUrl ? (
        <section className="panel flat">
          <h3>外部来源</h3>
          <div className="chips">
            {task.externalRef ? <span className="chip">{task.externalRef}</span> : null}
            {task.externalUrl ? <a href={task.externalUrl} target="_blank" rel="noreferrer noopener">打开外部链接</a> : null}
          </div>
        </section>
      ) : null}
      <Pipeline
        stages={stages}
        runs={data.runs}
        currentStageId={task.currentStageId}
        currentRunId={awaitingRetry ? null : task.currentRunId}
        featuredErrorRunId={!awaitingRetry && task.workflowState === "failed" && latest?.error ? latest.id : null}
        autoRejectCount={task.autoRejectCount}
        maxRejects={task.maxRejects}
        onResetRejectCount={resetRejectCount}
        resetPending={workflow.pending}
        onSavePolicy={async (stageId, body) => {
          await api.request(`/api/tasks/${task.id}/stages/${stageId}`, { method: "PATCH", body: JSON.stringify(body) });
          onChanged();
        }}
        currentLabel={awaitingRetry ? "等待新状态" : action.label}
      />
      <div className="tabs" role="tablist" aria-label="任务分区">
        <button type="button" role="tab" aria-selected={tab === "activity"} onClick={() => setTab("activity")}>活动与评论</button>
        <button type="button" role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>附件与产物</button>
        <button type="button" role="tab" aria-selected={tab === "links"} onClick={() => setTab("links")}>关联</button>
        <button type="button" role="tab" aria-selected={tab === "props"} onClick={() => setTab("props")}>属性</button>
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
  unreconciled,
  paseoUnreachable,
  executionError,
  runId,
  spawnNonce,
  summary,
  onSummary,
  rejecting,
  onRejecting,
  prior,
  targetStageId,
  onTarget,
  reason,
  onReason,
  onAct,
}: {
  task: TaskDto;
  stageCount: number;
  canAdvance: boolean;
  advanceDelivered: boolean;
  acceptanceAction: AcceptanceAction | null;
  canReject: boolean;
  unreconciled: boolean;
  paseoUnreachable: boolean;
  executionError: boolean;
  runId: string | null;
  spawnNonce: string | null;
  summary: string;
  onSummary: (value: string) => void;
  rejecting: boolean;
  onRejecting: (value: boolean) => void;
  prior: TaskStageDto[];
  targetStageId: string;
  onTarget: (value: string) => void;
  reason: string;
  onReason: (value: string) => void;
  onAct: (path: string, body?: unknown) => Promise<void>;
}) {
  const state = task.workflowState;
  const outageDescription = useId();
  const [confirmTarget, setConfirmTarget] = useState<{ runId: string; spawnNonce: string } | null>(null);
  const confirmActive = Boolean(
    unreconciled
    && confirmTarget
    && runId
    && spawnNonce
    && confirmTarget.runId === runId
    && confirmTarget.spawnNonce === spawnNonce,
  );
  useEffect(() => {
    if (!confirmTarget) return;
    if (!unreconciled || !runId || !spawnNonce || confirmTarget.runId !== runId || confirmTarget.spawnNonce !== spawnNonce) {
      setConfirmTarget(null);
    }
  }, [confirmTarget, unreconciled, runId, spawnNonce]);
  const retry = state === "failed" || state === "awaiting_delivery" || state === "blocked" || unreconciled;
  const showReject = canReject && Boolean(task.currentStageId);
  const approval = acceptanceAction?.kind === "approve_final_stage" ? acceptanceAction : null;
  const acceptance = acceptanceAction?.kind === "accept_task" ? acceptanceAction : null;
  const rejectPlain = stageCount === 0 && task.status === "awaiting_review";
  const stageId = approval?.stageId ?? task.currentStageId;
  const showPrimary = Boolean(approval || (stageId && (canAdvance || advanceDelivered)));
  function cancelReject() {
    onReason("");
    onRejecting(false);
  }
  return (
    <section className="section">
      {paseoUnreachable ? <p className="note" id={outageDescription} role="status">{PASEO_UNREACHABLE_BANNER}</p> : null}
      {state === "idle" && stageCount > 0 ? (
        <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/start`, {})}>启动流程</Button>
      ) : null}
      {paseoUnreachable ? (
        <div className="detail-actions unavailable-actions" role="group" aria-label="通信中断期间不可操作" aria-describedby={outageDescription}>
          <Button type="button" variant="outline" disabled>通过并推进</Button>
          <Button type="button" variant="outline" disabled>验收完成</Button>
          <Button type="button" variant="outline" disabled>打回重做</Button>
          <Button type="button" variant="outline" disabled>重试当前阶段</Button>
        </div>
      ) : (showPrimary || showReject || (retry && !unreconciled)) ? (
        <div className="form-grid">
          {showPrimary ? (
            <Field label="交付或验收备注">
              <textarea value={summary} onChange={(event) => onSummary(event.target.value)} />
            </Field>
          ) : null}
          <div className="detail-actions">
            {retry && !unreconciled ? <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/retry`, {})}>重试当前阶段</Button> : null}
            {(approval || canAdvance || advanceDelivered) && stageId ? (
              <Button type="button" variant={executionError ? "outline" : "default"} onClick={() => void onAct(`/api/tasks/${task.id}/stages/${stageId}/approve`, {
                summary,
                expectedRunId: approval ? approval.expectedRunId : task.currentRunId,
              })}>{approval ? "验收完成" : advanceDelivered ? "进入下一阶段" : state === "waiting_timer" ? "跳过等待并推进" : "通过并推进"}</Button>
            ) : null}
            {showReject ? (
              <Button type="button" variant="outline" aria-expanded={rejecting} onClick={() => rejecting ? cancelReject() : onRejecting(true)}>打回重做</Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {!paseoUnreachable && showReject && rejecting && task.currentStageId ? (
        <form className="form-grid reject-form" onSubmit={(event) => {
          event.preventDefault();
          const effectiveTarget = prior.find((stage) => stage.id === targetStageId)?.id;
          if (!effectiveTarget || !task.currentStageId) return;
          void onAct(`/api/tasks/${task.id}/stages/${task.currentStageId}/reject`, {
            targetStageId: effectiveTarget,
            reason,
            expectedRunId: task.currentRunId,
          });
        }}>
          <Field label="打回到">
            <select value={prior.some((stage) => stage.id === targetStageId) ? targetStageId : ""} onChange={(event) => onTarget(event.target.value)}>
              {prior.map((stage) => <option key={stage.id} value={stage.id}>{stage.position + 1}. {stage.name}</option>)}
            </select>
          </Field>
          <Field label="打回原因"><textarea required value={reason} onChange={(event) => onReason(event.target.value)} /></Field>
          <div className="detail-actions">
            <Button type="button" variant="outline" onClick={cancelReject}>取消</Button>
            <Button type="submit" variant="danger">确认打回</Button>
          </div>
        </form>
      ) : null}
      {!paseoUnreachable && retry && unreconciled ? (
        <div className="form-grid">
          <Button type="button" variant="outline" onClick={() => {
            if (runId && spawnNonce) setConfirmTarget({ runId, spawnNonce });
          }}>重建当前阶段</Button>
          {confirmActive && confirmTarget ? (
            <div className="form-grid">
              <p className="note">该代理在远端可能仍在运行，重建会吊销原令牌并新建代理，请确认远端未启动</p>
              <div className="detail-actions">
                <Button type="button" variant="danger" onClick={() => {
                  const target = confirmTarget;
                  setConfirmTarget(null);
                  void onAct(`/api/tasks/${task.id}/retry`, {
                    confirmUnreconciled: true,
                    expectedRunId: target.runId,
                    expectedSpawnNonce: target.spawnNonce,
                  });
                }}>确认远端未启动并重建</Button>
                <Button type="button" variant="ghost" onClick={() => setConfirmTarget(null)}>取消</Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {!paseoUnreachable && (acceptance || rejectPlain) ? (
        <div className="detail-actions">
          {acceptance ? <Button type="button" onClick={() => void onAct(`/api/tasks/${task.id}/accept`, { expectedRunId: acceptance.expectedRunId })}>验收通过</Button> : null}
          {rejectPlain ? <Button type="button" variant="outline" onClick={() => {
            const note = window.prompt("退回时要写明还差什么");
            if (note) void onAct(`/api/tasks/${task.id}/reject`, { note });
          }}>退回</Button> : null}
        </div>
      ) : null}
    </section>
  );
}
