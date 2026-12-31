import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { copyText, notify, usePending } from "@/components/ui/feedback";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { rejectHardLimit } from "@shared/reject-policy";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import { DEFAULT_HOST_WEIGHT, type StageResourceReadoutDto } from "@shared/resource-pools";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { sharedPromptLabel } from "@/features/prompt-templates/prompt-api";
import { ExternalLink } from "lucide-react";
import { ApiError } from "@/lib/api";
import { elapsedMs, formatDuration, formatPercent, formatTokenCount, formatUsd, formatWhen } from "@/lib/format";
import { errorText, runStatusLabel, stageKindLabel, stageStatusLabel } from "@/lib/labels";
import { formatProviderModelLabel } from "./sheet/sheet-format";
import { StageResourcesPanel } from "./stage-resources";

export function Pipeline({
  stages,
  archivedStages = [],
  runs,
  currentStageId,
  currentRunId,
  featuredErrorRunId,
  autoRejectCount,
  maxRejects,
  onResetRejectCount,
  resetPending,
  onSavePolicy,
  currentLabel,
  migrationAction,
  customWorkflow = false,
  readOnly = false,
  onAttachStage,
  attachStageId = null,
  focusedRunId = null,
  focusTick = 0,
  stageResources,
  resourceWaitActive = false,
}: {
  currentLabel?: string;
  migrationAction?: ReactNode;
  customWorkflow?: boolean;
  readOnly?: boolean;
  onAttachStage?: (stage: TaskStageDto) => void;
  attachStageId?: string | null;
  focusedRunId?: string | null;
  focusTick?: number;
  stageResources?: Record<string, StageResourceReadoutDto>;
  resourceWaitActive?: boolean;
  stages: TaskStageDto[];
  archivedStages?: TaskStageDto[];
  runs: StageRunDto[];
  currentStageId: string | null;
  currentRunId: string | null;
  featuredErrorRunId?: string | null;
  autoRejectCount: number;
  reuseStageAgent: boolean;
  maxRejects: number;
  onResetRejectCount: () => Promise<void>;
  resetPending?: boolean;
  onSavePolicy: (stageId: string, body: { allowAgentEditTask: boolean; allowAgentEditFutureStages: boolean }) => Promise<void>;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [openId, setOpenId] = useState<string | null>(currentStageId ?? stages[0]?.id ?? null);
  const [openHistoryRuns, setOpenHistoryRuns] = useState<Set<string>>(() => new Set());
  const [openArchivedStages, setOpenArchivedStages] = useState<Set<string>>(() => new Set());
  const frameRef = useRef<HTMLElement>(null);
  const appliedFocusTick = useRef(0);

  useEffect(() => {
    if (!focusedRunId || !focusTick || focusTick === appliedFocusTick.current) return;
    appliedFocusTick.current = focusTick;
    const run = runs.find((item) => item.id === focusedRunId);
    if (!run) return;
    if (stages.some((stage) => stage.id === run.taskStageId)) {
      setOpenId(run.taskStageId);
      setOpenHistoryRuns((current) => {
        if (current.has(run.id)) return current;
        const next = new Set(current);
        next.add(run.id);
        return next;
      });
    } else if (archivedStages.some((stage) => stage.id === run.taskStageId)) {
      setOpenArchivedStages((current) => {
        if (current.has(run.taskStageId)) return current;
        const next = new Set(current);
        next.add(run.taskStageId);
        return next;
      });
      setOpenHistoryRuns((current) => {
        if (current.has(run.id)) return current;
        const next = new Set(current);
        next.add(run.id);
        return next;
      });
    }
  }, [focusedRunId, focusTick, runs, stages, archivedStages]);

  useLayoutEffect(() => {
    if (!focusedRunId || !focusTick) return;
    const node = frameRef.current?.querySelector<HTMLElement>(`[data-stage-run-id="${CSS.escape(focusedRunId)}"]`);
    node?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [focusedRunId, focusTick, openId, openHistoryRuns, openArchivedStages]);

  const open = stages.find((stage) => stage.id === openId) ?? stages.find((stage) => stage.id === currentStageId) ?? stages[0];
  if (!open) return migrationAction ?? null;
  const attempts = runs.filter((run) => run.taskStageId === open.id).sort((a, b) => b.attempt - a.attempt);
  const latest = attempts[0];
  const current = open.id === currentStageId;
  const featured = current ? attempts.find((run) => run.id === currentRunId) : latest;
  const featuredText = featured && ((featured.id !== featuredErrorRunId && featured.error) || featured.deliverySummary);
  const history = attempts.filter((run) => run.id !== featured?.id);
  const target = stages.find((stage) => stage.position === open.defaultRejectPosition);
  const showRejectStatus = autoRejectCount > 0;
  const openRoleLabel = open.kind === "agent" && open.roleId
    ? (open.roleName
      || (() => {
        const historical = attempts.find((item) => item.roleId === open.roleId && item.roleName)?.roleName;
        return historical ? t("roleDeletedNamed", historical) : t("roleDeletedLabel");
      })())
    : null;
  return (
    <section ref={frameRef} className="console-frame" aria-label={t("workflowRun")}>
      <header className="console-top pipeline-top">
        <div className="chips"><strong>{t("workflowRun")}</strong><span className="tiny">{t("stageCount", stages.length)}</span>{customWorkflow ? <span className="tiny">{t("customWorkflow")}</span> : null}</div>
        {(showRejectStatus || migrationAction) && (
          <div className="chips">
            {showRejectStatus && (
              <span className="tiny" aria-live="polite">
                {t("sendBacksUsed", autoRejectCount, maxRejects, rejectHardLimit(maxRejects))}
                {autoRejectCount >= maxRejects && <span className="block">{t("sendBackGuidanceActive")}</span>}
              </span>
            )}
            {!readOnly && showRejectStatus && <Button type="button" variant="quiet" size="sm" disabled={resetPending} onClick={() => void onResetRejectCount()}>{t("resetSendBackCount")}</Button>}
            {migrationAction}
          </div>
        )}
      </header>
      <div className="console-grid">
        <nav className="console-index" aria-label={t("workflowStages")}>
          <p className="console-label">{t("workflowStages")}</p>
          {stages.map((stage) => (
            <button key={stage.id} type="button" aria-current={stage.id === currentStageId ? "step" : undefined} aria-pressed={stage.id === open.id} aria-label={`${stage.position + 1}. ${stage.name} · ${(stage.id === currentStageId && currentLabel ? currentLabel : stageStatusLabel(stage.status, language))}${stage.id === currentStageId ? t("currentStageSuffix") : ""}`} onClick={() => setOpenId(stage.id)}>
              <span className="stage-index" aria-hidden="true">{stage.status === "delivered" ? "✓" : number(stage.position + 1)}</span>
              <span><strong>{stage.name}</strong><small>{(stage.id === currentStageId && currentLabel ? currentLabel : stageStatusLabel(stage.status, language))}</small></span>
            </button>
          ))}
        </nav>
        <article className="console-body" key={open.id}>
          <p className="console-label">
            {t("stagePositionAndKind", number(open.position + 1), number(stages.length), stageKindLabel(open.kind, language))}
            {openRoleLabel ? <> · {t("stageRoleMeta", openRoleLabel)}</> : null}
          </p>
          <h3>{open.name}</h3>
          {(!current || featured) && <div className="run-result" data-kind={featured?.status} data-stage-run-id={featured?.id} data-highlight={featured && focusedRunId === featured.id ? "true" : undefined}>
            <div className="chips">
              <strong>{featured ? `${current ? t("currentAttempt") : t("latestRun")} · ${runStatusLabel(featured.status, language)}` : t("notRunYet")}</strong>
              {featured && <span className="tiny">{t("attemptAndTime", featured.attempt, formatWhen(featured.finishedAt ?? featured.startedAt, language))}</span>}
              {featured?.driverType === "webhook" ? <WebhookRunReceipt run={featured} /> : featured?.paseoAgentUrl ? <a className="linkish run-agent-link" href={featured.paseoAgentUrl} target="_blank" rel="noopener noreferrer" title={t("openPaseoSession")}><ExternalLink size={12} aria-hidden="true" />{t("openPaseoSession")}</a> : null}
            </div>
            {featured && <>
              {featuredText && <p className="break">{featuredText}</p>}
              <Disclosure summary={t("runInformation")}><RunInfo run={featured} omit={featuredText} errorShownAbove={featured.id === featuredErrorRunId} agentLinkShownAbove={Boolean(featured.paseoAgentUrl)} /></Disclosure>
            </>}
          </div>}
          {history.length > 0 && (
            <div className="console-block"><header><h4>{t("runHistory")}</h4><small>{t("attemptCount", history.length)}</small></header>
              {history.map((run) => (
                <Disclosure
                  className="history-run"
                  key={run.id}
                  open={openHistoryRuns.has(run.id)}
                  onOpenChange={(nextOpen) => setOpenHistoryRuns((currentSet) => {
                    const next = new Set(currentSet);
                    if (nextOpen) next.add(run.id); else next.delete(run.id);
                    return next;
                  })}
                  data-stage-run-id={run.id}
                  data-highlight={focusedRunId === run.id ? "true" : undefined}
                  summary={<><span className="mono">#{number(run.attempt)}</span>&#x3000;{runStatusLabel(run.status, language)}&#x3000;<span className="tiny">{formatProviderModelLabel(run.provider)}</span></>}
                >
                  <RunInfo run={run} errorShownAbove={run.id === featuredErrorRunId} />
                </Disclosure>
              ))}
            </div>
          )}
          {open.kind === "agent" && (
            <>
              <StageResourcesPanel
                key={`${open.id}:${current && resourceWaitActive ? "open" : "closed"}`}
                stage={open}
                readout={stageResources?.[open.id]}
                defaultOpen={Boolean(current && resourceWaitActive)}
              />
              <Disclosure
                className="stage-config-disclosure"
                defaultOpen={false}
                summary={t("stageConfiguration")}
                meta={<StageConfigurationMeta stage={open} roleLabel={openRoleLabel} />}
              >
                <PolicySection stage={open} roleLabel={openRoleLabel} target={target?.name} onSave={onSavePolicy} readOnly={readOnly} />
                {featured?.driverType !== "webhook" && <ConfiguredModels stage={open} />}
              </Disclosure>
            </>
          )}
          {open.kind === "agent" && open.sharedPromptId && open.sharedPromptContent != null ? <Disclosure
            className="stage-config-disclosure" summary={t("stagePromptFrozenPreview")}
            meta={<span className="tabular-nums">v{open.sharedPromptVersion} · {t("promptTemplateBytes", open.sharedPromptContent.length.toLocaleString(language))}</span>}>
            <pre className="role-prompt-preview">{open.sharedPromptContent}</pre>
            <p className="tiny">{t("stagePromptFrozenHint")}</p>
          </Disclosure> : null}
          {onAttachStage && attachStageId === open.id && featured?.driverType !== "webhook" ? (
            <div className="detail-actions"><Button type="button" variant="outline" size="sm" onClick={() => onAttachStage(open)}>{t("linkFreeSession")}</Button></div>
          ) : null}
        </article>
      </div>
      {archivedStages.length > 0 && (
        <section className="console-block archived-stage-history" aria-label={t("archivedStageHistory")}>
          <header><h4>{t("archivedStageHistory")}</h4><small>{t("stageCount", archivedStages.length)}</small></header>
          <p className="tiny">{t("archivedStageHistoryHelp")}</p>
          {archivedStages.map((stage) => {
            const attempts = runs.filter((run) => run.taskStageId === stage.id).sort((a, b) => b.attempt - a.attempt);
            return (
              <Disclosure
                className="history-run"
                key={stage.id}
                open={openArchivedStages.has(stage.id)}
                onOpenChange={(nextOpen) => setOpenArchivedStages((currentSet) => {
                  const next = new Set(currentSet);
                  if (nextOpen) next.add(stage.id); else next.delete(stage.id);
                  return next;
                })}
                summary={
                  <>
                    <strong className="break">{t("previousWorkflowStage", stage.name)}</strong>&#x3000;
                    <span className="tiny">{t("archivedStageState", attempts.length, stageStatusLabel(stage.status, language))}</span>
                  </>
                }
              >
                {attempts.length === 0
                  ? <p className="tiny">{t("archivedStageNoRuns")}</p>
                  : attempts.map((run) => (
                    <Disclosure
                      className="history-run"
                      key={run.id}
                      open={openHistoryRuns.has(run.id)}
                      onOpenChange={(nextOpen) => setOpenHistoryRuns((currentSet) => {
                        const next = new Set(currentSet);
                        if (nextOpen) next.add(run.id); else next.delete(run.id);
                        return next;
                      })}
                      data-stage-run-id={run.id}
                      data-highlight={focusedRunId === run.id ? "true" : undefined}
                      summary={<><span className="mono">#{number(run.attempt)}</span>&#x3000;{runStatusLabel(run.status, language)}&#x3000;<span className="tiny">{formatWhen(run.finishedAt ?? run.startedAt, language)}</span></>}
                    >
                      <RunInfo run={run} />
                    </Disclosure>
                  ))}
              </Disclosure>
            );
          })}
        </section>
      )}
    </section>
  );
}

function number(value: number) { return String(value).padStart(2, "0"); }

function WebhookRunReceipt({ run }: { run: StageRunDto }) {
  const t = useTranslator();
  const receipt = run.driverDispatch;
  const state = receipt?.state;
  const key = state === "unknown" || run.unreconciled ? "webhookDispatchUnknown"
    : state === "rejected" || state === "not_sent" || run.status === "error" ? "webhookDispatchFailed"
      : state === "accepted" ? "webhookDispatchAccepted"
        : run.finishedAt ? "webhookDispatchNotConfirmed" : "webhookDispatchPending";
  return <><Badge tone="neutral">Webhook</Badge><span className="tiny tabular-nums">{t(key)}
    {receipt?.durationMs != null ? <> · {receipt.durationMs} ms</> : null}</span></>;
}

function RunInfo({ run, omit, errorShownAbove, agentLinkShownAbove }: { run: StageRunDto; omit?: string | null; errorShownAbove?: boolean; agentLinkShownAbove?: boolean }) {
  const language = useLanguage();
  const t = useTranslator();
  const usage = run.usage;
  const token = (value: number | null) => value === null ? t("notReported") : formatTokenCount(value);
  const contextRatio = usage && usage.contextWindowUsedTokens !== null && usage.contextWindowMaxTokens
    ? usage.contextWindowUsedTokens / usage.contextWindowMaxTokens : null;
  return <div className="run-info">
    <div className="kv">
      {run.driverType === "webhook" ? <><span>{t("executionDriver")}</span><span className="chips"><WebhookRunReceipt run={run} /></span></> : <>
      <span>{t("provider")}</span><span className="mono break">{formatProviderModelLabel(run.provider) || "—"}</span>
      <span>Agent</span><span className="break">{run.paseoAgentTitle} {run.paseoAgentId || "—"}{run.paseoAgentId && <>{" "}<button type="button" className="linkish" onClick={() => void copyText(run.paseoAgentId!)}>{t("copy")}</button></>}{run.paseoAgentUrl && !agentLinkShownAbove && <>{" "}<a className="linkish run-agent-link" href={run.paseoAgentUrl} target="_blank" rel="noopener noreferrer" title={t("openPaseoSession")}><ExternalLink size={12} aria-hidden="true" />{t("openPaseoSession")}</a></>}</span>
      </>}
      {(run.roleId || run.roleName) ? (
        <>
          <span>{t("roleLabel")}</span>
          <span className="break run-role-value">
            {run.roleName || t("roleDeletedLabel")}
            {run.roleVersion != null ? <span className="tiny tabular-nums"> (v{run.roleVersion})</span> : null}
            {run.rolePromptDelivery === "prompt_fallback" ? <>{" "}<Badge tone="neutral">{t("rolePromptFallbackBadge")}</Badge></> : null}
          </span>
        </>
      ) : null}
      {run.sharedPromptId ? <><span>{t("stageSharedPrompt")}</span><span className="break tabular-nums">{sharedPromptLabel(run, t)}</span></> : null}
    </div>
    {usage ? (
      <div className="kv run-usage">
        <span>{t("usageTokenTitle")}</span>
        <span className="break">{t("runUsageLine", token(usage.inputTokens), token(usage.cachedInputTokens), token(usage.outputTokens))}</span>
        <span>{t("usageCost")}</span>
        <span className="mono">{usage.totalCostUsd === null ? t("usageCostUnavailable") : formatUsd(usage.totalCostUsd)}</span>
        {usage.contextWindowUsedTokens !== null ? <>
          <span>{t("usageContextWindow")}</span>
          <span className="mono">
            {formatTokenCount(usage.contextWindowUsedTokens)}
            {usage.contextWindowMaxTokens === null ? "" : ` / ${formatTokenCount(usage.contextWindowMaxTokens)}`}
            {contextRatio === null || !Number.isFinite(contextRatio) ? "" : ` (${formatPercent(contextRatio)})`}
          </span>
        </> : null}
      </div>
    ) : null}
    <p>{t("runElapsed", formatDuration(elapsedMs(run.startedAt, run.finishedAt)))}</p>
    {run.timeoutEscalationCount > 0 ? <p>{t("runTimeoutCount", run.timeoutEscalationCount)}</p> : null}
    {run.timeoutSnoozedUntil ? <p>{t("runTimeoutSnoozedUntil", formatWhen(run.timeoutSnoozedUntil, language))}</p> : null}
    {run.wakeAt && <p>{t("scheduledWakeTime", formatWhen(run.wakeAt, language), formatWhen(run.wakeAt, language, "absolute"))}</p>}
    {run.fallbackHistory.map((item, i) => <p className="break" key={i}>{item.fromProvider} → {item.toProvider} · {item.mode === "in_place" ? t("inPlace") : item.mode === "continue" ? t("sameChat") : t("recreated")}{item.ruleName ? ` · ${t("modelSwitchRule")} ${item.ruleName}` : ""}{item.source ? ` · ${t(item.source === "mapping" ? "modelSwitchSourceMapping" : item.source === "global_fallback" ? "modelSwitchSourceGlobal" : "modelSwitchSourceStage")}` : ""} · {item.reason} · {formatWhen(item.switchedAt, language)}</p>)}
    {[...new Set([run.deliverySummary, run.lastMessage, errorShownAbove ? null : run.error])].filter((value) => value && value !== omit).map((value) => <p className="break" key={value}>{value}</p>)}
  </div>;
}

type PolicyProps = {
  stage: TaskStageDto;
  onSave: (stageId: string, body: { allowAgentEditTask: boolean; allowAgentEditFutureStages: boolean }) => Promise<void>;
};
function PolicySection({target, readOnly, roleLabel, ...props}: PolicyProps & {target?: string; readOnly: boolean; roleLabel?: string | null}) {
  const t = useTranslator();
  const [editing, setEditing] = useState(false);
  return <section className="console-block"><header><h4>{t("stagePolicy")}</h4>{!readOnly && !editing && <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>{t("editPolicy")}</Button>}</header>
    {!readOnly && editing ? <StagePolicy {...props} onClose={() => setEditing(false)} /> : <dl className="read-values">
      {roleLabel ? <div><dt>{t("stageBoundRole")}</dt><dd className="break">{roleLabel}</dd></div> : null}
      {props.stage.sharedPromptId ? <div><dt>{t("stageSharedPrompt")}</dt><dd className="break tabular-nums">{sharedPromptLabel(props.stage, t)}</dd></div> : null}
      <div><dt>{t("editTaskContent")}</dt><dd>{props.stage.allowAgentEditTask ? t("allowed") : t("notAllowed")}</dd></div>
      <div><dt>{t("createChildTasks")}</dt><dd>{props.stage.allowAgentSpawnTasks ? t("allowed") : t("notAllowed")}</dd></div>
      <div><dt>{t("editFutureStages")}</dt><dd>{props.stage.allowAgentEditFutureStages ? t("allowed") : t("notAllowed")}</dd></div>
      {props.stage.allowAgentSubmitSetupProposal ? <div><dt>{t("submitSetupProposalMark")}</dt><dd>{t("allowed")}</dd></div> : null}
      <div><dt>{t("defaultSendBackTarget")}</dt><dd>{target ?? t("notSpecified")}</dd></div>
    </dl>}
  </section>;
}

function StagePolicy({
  stage,
  onSave,
  onClose,
}: PolicyProps & {onClose: () => void}) {
  const language = useLanguage();
  const t = useTranslator();
  const [editTask, setEditTask] = useState(stage.allowAgentEditTask);
  const [editFuture, setEditFuture] = useState(stage.allowAgentEditFutureStages);
  const [error, setError] = useState<DisplayText | null>(null);
  const op = usePending();
  return (
    <form className="form-grid" onSubmit={(event) => {
      event.preventDefault();
      if (!op.begin()) return;
      setError(null);
      void onSave(stage.id, { allowAgentEditTask: editTask, allowAgentEditFutureStages: editFuture })
        .then(() => { notify(message("stagePolicySaved")); onClose(); })
        .catch((err: unknown) => setError(err instanceof ApiError ? errorText(err) : message("couldNotSave")))
        .finally(op.end);
    }}>
      <label className="tiny"><input type="checkbox" checked={editTask} onChange={(event) => setEditTask(event.target.checked)} />{t("allowAgentEditing")}</label>
      <label className="tiny"><input type="checkbox" checked={editFuture} onChange={(event) => setEditFuture(event.target.checked)} />{t("allowAgentFutureStages")}</label>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div className="detail-actions"><Button type="submit" size="sm" disabled={op.pending}>{op.pending ? t("saving") : t("saveStagePolicy")}</Button><Button type="button" size="sm" variant="ghost" disabled={op.pending} onClick={onClose}>{t("cancel")}</Button></div>
    </form>
  );
}

function ConfiguredModels({ stage }: { stage: TaskStageDto }) {
  const t = useTranslator();
  const models = stage.modelCandidates;
  return <section className="console-block"><header><h4>{t("configuredModels")}</h4></header>
    {models.length === 0 ? <p className="tiny">{t("modelNotConfigured")}</p> : <dl className="read-values">{models.map((model, index) => <div key={`${model.provider}\0${model.modeId ?? ""}\0${model.thinkingOptionId ?? ""}\0${index}`}><dt>{index === 0 ? t("preferredModel") : t("fallbackModel", index)}</dt><dd className="mono break">{[formatProviderModelLabel(model.provider), model.modeId, model.thinkingOptionId].filter(Boolean).join(" · ")}</dd></div>)}</dl>}
  </section>;
}

function StageConfigurationMeta({ stage, roleLabel }: { stage: TaskStageDto; roleLabel?: string | null }) {
  const t = useTranslator();
  const first = stage.modelCandidates[0];
  const modelText = first
    ? [formatProviderModelLabel(first.provider), first.modeId, first.thinkingOptionId].filter(Boolean).join(" · ")
    : "";
  const extraModels = stage.modelCandidates.length > 1 ? ` (+${stage.modelCandidates.length - 1})` : "";
  const flags: string[] = [];
  if (stage.sharedPromptId) flags.push(t("stageSharedPromptMeta", sharedPromptLabel(stage, t)));
  if (stage.allowAgentEditTask) flags.push(t("stagePolicyShortEditTask"));
  if (stage.allowAgentSpawnTasks) flags.push(t("stagePolicyShortSpawnTasks"));
  if (stage.allowAgentEditFutureStages) flags.push(t("stagePolicyShortEditFuture"));
  if (stage.allowAgentSubmitSetupProposal) flags.push(t("stagePolicyShortSetupProposal"));
  const effectiveWeight = stage.hostWeight ?? DEFAULT_HOST_WEIGHT;
  if (effectiveWeight !== DEFAULT_HOST_WEIGHT) {
    flags.push(t("stagePolicyShortWeight", effectiveWeight));
  }
  const claims = stage.resourceClaims ?? [];
  if (claims.length > 0) {
    flags.push(t("stagePolicyShortClaims", claims.length));
  }
  if (!roleLabel && !modelText && flags.length === 0) return <>{t("stageConfigurationDefault")}</>;
  return (
    <span className="stage-config-meta">
      {roleLabel ? <span>{t("stageRoleMeta", roleLabel)}</span> : null}
      {roleLabel && (modelText || flags.length > 0) ? " · " : null}
      {modelText ? <span className="mono">{modelText}{extraModels}</span> : null}
      {modelText && flags.length > 0 ? " · " : null}
      {flags.length > 0 ? <span>{flags.join(" · ")}</span> : null}
    </span>
  );
}
