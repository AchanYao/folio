import { useState } from "react";
import type { SetupProposalDto, SetupProposalItemResult, SetupProposalStageView } from "@shared/dto/setup";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { errorText } from "@/lib/labels";
import { formatProviderModelLabel } from "./sheet/sheet-format";

type ApplyResult = {
  proposal: SetupProposalDto;
  advanced: boolean;
  warning: DisplayText | null;
};

export function SetupProposalPanel({
  taskId,
  expectedRunId,
  proposal,
  disabled,
  onDone,
}: {
  taskId: string;
  expectedRunId: string | null;
  proposal: SetupProposalDto;
  disabled: boolean;
  onDone: (advanced: boolean) => Promise<void>;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [templates, setTemplates] = useState(() => new Set(proposal.templates.map((item) => item.key)));
  const [projects, setProjects] = useState(() => new Set(proposal.projects.map((item) => item.key)));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const [warning, setWarning] = useState<DisplayText | null>(null);
  const selecting = proposal.status === "pending_confirmation";
  const failed = failedItems(proposal);
  const noneSelected = templates.size + projects.size === 0;
  const workflowOnly = proposal.projects.length === 0;
  const partialLead = proposal.status === "partial_failed" && failed === 0
    ? t(workflowOnly ? "setupProposalPartialClearWorkflow" : "setupProposalPartialClear")
    : null;

  function toggle(kind: "template" | "project", key: string, checked: boolean) {
    const update = kind === "template" ? setTemplates : setProjects;
    update((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function submit(path: "apply" | "retry") {
    if (pending || disabled) return;
    setPending(true);
    setError(null);
    setWarning(null);
    try {
      const body = path === "apply"
        ? {
            proposalId: proposal.id,
            revision: proposal.revision,
            selectedTemplateKeys: [...templates],
            selectedProjectKeys: [...projects],
            expectedRunId,
          }
        : { proposalId: proposal.id, revision: proposal.revision, expectedRunId };
      const result = await api.request<ApplyResult>(`/api/tasks/${encodeURIComponent(taskId)}/setup-proposal/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (result.warning) setWarning(result.warning);
      await onDone(result.advanced);
    } catch (err) {
      setError(err instanceof ApiError ? errorText(err) : err instanceof Error ? err.message : t("requestFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="setup-proposal" data-setup-proposal={proposal.status} aria-label={t("setupProposalTitle")}>
      <header>
        <h3>{t("setupProposalTitle")}</h3>
        <p>{partialLead ?? (proposal.status === "partial_failed" ? t(workflowOnly ? "setupProposalPartialWorkflow" : "setupProposalPartial")
          : proposal.status === "applied" ? t(workflowOnly ? "setupProposalAppliedWorkflow" : "setupProposalApplied")
            : proposal.status === "applying" ? t(workflowOnly ? "setupProposalApplyingWorkflow" : "setupProposalApplying")
              : t(workflowOnly ? "setupProposalPendingWorkflow" : "setupProposalPending"))}</p>
        {proposal.summary ? <p className="break">{proposal.summary}</p> : null}
      </header>
      {proposal.templates.length > 0 && <div>
        <h4>{t("setupProposalTemplates")}</h4>
        <ul>
          {proposal.templates.map((item) => {
            return (
              <li key={item.key} className="setup-proposal-item">
                {selecting ? <input type="checkbox" checked={templates.has(item.key)} disabled={pending || disabled}
                  aria-label={item.name} onChange={(event) => toggle("template", item.key, event.target.checked)} /> : <span />}
                <div>
                  <strong className="break">{item.name}</strong>
                  <ResultMark result={item.result} />
                  {item.connectionMissing ? <span className="chip">{t("setupProposalConnectionMissing")}</span> : null}
                  <p className="tiny">{t("setupProposalHost")}{t("setupProposalColon")}{item.connectionName ?? t("notSpecified")}</p>
                  {item.description ? <p className="break">{item.description}</p> : null}
                  {item.rationale ? <p className="tiny break">{item.rationale}</p> : null}
                  <Disclosure summary={t("setupProposalStages")}>
                    {item.stages.map((stage) => <StageBlock key={`${item.key}-${stage.position}`} stage={stage} />)}
                  </Disclosure>
                </div>
              </li>
            );
          })}
        </ul>
      </div>}
      {proposal.projects.length > 0 && <div>
        <h4>{t("setupProposalProjects")}</h4>
        <ul>
          {proposal.projects.map((item) => {
            const templateDropped = Boolean(item.templateKey && selecting && projects.has(item.key) && !templates.has(item.templateKey));
            return (
              <li key={item.key} className="setup-proposal-item">
                {selecting ? <input type="checkbox" checked={projects.has(item.key)} disabled={pending || disabled}
                  aria-label={item.name} onChange={(event) => toggle("project", item.key, event.target.checked)} /> : <span />}
                <div>
                  <strong className="break">{item.name}</strong>
                  <ResultMark result={item.result} />
                  {item.existingProject && proposal.status === "pending_confirmation" ? <span className="chip">{t("setupProposalExisting")}</span> : null}
                  {item.connectionMissing ? <span className="chip">{t("setupProposalConnectionMissing")}</span> : null}
                  <p className="tiny break">{t("setupProposalHost")}{t("setupProposalColon")}{item.connectionName ?? t("notSpecified")}</p>
                  <p className="tiny break">{t("setupProposalRoot")}{t("setupProposalColon")}{item.defaultCwd}</p>
                  <p className="tiny break">{t("setupProposalDefaultWorkflow")}{t("setupProposalColon")}{templateDropped ? t("setupProposalNoDefault") : item.defaultTemplateName ?? t("setupProposalNoDefault")}</p>
                  {templateDropped ? <p className="note">{t("setupProposalUnselectedTemplate")}</p> : null}
                  {item.rationale ? <p className="tiny break">{item.rationale}</p> : null}
                </div>
              </li>
            );
          })}
        </ul>
      </div>}
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {warning ? <p className="note" role="status">{display(warning, language)}</p> : null}
      {selecting && noneSelected ? <p className="tiny">{t("setupProposalNoneSelected")}</p> : null}
      <div className="detail-actions">
        {selecting ? <Button type="button" disabled={disabled || pending || noneSelected} onClick={() => void submit("apply")}>
          {pending ? t("submitting") : t(workflowOnly ? "setupProposalConfirmWorkflow" : "setupProposalConfirm")}
        </Button> : null}
        {proposal.status === "partial_failed" ? <Button type="button" disabled={disabled || pending} onClick={() => void submit("retry")}>
          {pending ? t("submitting") : failed === 0 ? t("setupProposalFinish") : t("setupProposalRetry", failed)}
        </Button> : null}
      </div>
    </section>
  );
}

function StageBlock({ stage }: { stage: SetupProposalStageView }) {
  const t = useTranslator();
  const kind = stage.kind === "human_only" ? t("setupProposalStageHuman") : stage.kind === "delay" ? t("setupProposalStageDelay") : t("setupProposalStageAgent");
  const models = stage.modelCandidates.map((item) => formatProviderModelLabel(item.provider)).filter(Boolean);
  return (
    <article>
      <p><strong className="break">{stage.name}</strong> · {kind}</p>
      {models.length > 0 ? <p className="tiny break">{t("setupProposalModels")}{t("setupProposalColon")}{models.join(t("setupProposalComma"))}</p> : null}
      {stage.promptTemplate ? <p className="break"><span className="tiny">{t("setupProposalPrompt")}</span>{"\n"}{stage.promptTemplate}</p> : null}
    </article>
  );
}

function ResultMark({ result }: { result: SetupProposalItemResult | null }) {
  const t = useTranslator();
  if (!result || result.status === "pending") return null;
  const label = result.status === "created" ? t("setupProposalCreated")
    : result.status === "already_exists" ? t("setupProposalAlreadyExists")
      : result.status === "unselected" ? t("setupProposalUnselected")
        : t("setupProposalFailed");
  const reason = result.errorCode === "interrupted" ? t("setupProposalInterrupted") : result.errorMessage;
  const binding = result.binding?.status === "bound" ? t("setupProposalBound")
    : result.binding?.status === "failed" ? t("setupProposalFailed")
      : result.binding && result.binding.status !== "not_requested" && result.binding.status !== "pending" ? t("setupProposalBindingSkipped")
        : null;
  const bindingReason = result.binding?.errorCode === "interrupted" ? t("setupProposalInterrupted") : result.binding?.errorMessage;
  return (
    <p className="tiny">
      <span className="chip">{label}</span>
      {reason ? <span className="break"> {reason}</span> : null}
      {binding ? <span className="chip">{binding}</span> : null}
      {bindingReason ? <span className="break"> {bindingReason}</span> : null}
    </p>
  );
}

function failedItems(proposal: SetupProposalDto): number {
  const items = [...proposal.templates, ...proposal.projects];
  return items.filter((item) => item.result?.status === "failed").length
    + proposal.projects.filter((item) => item.result?.status === "created" && item.result.binding?.status === "failed").length;
}
