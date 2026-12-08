import { useId, useRef, useState } from "react";
import { rejectHardLimit } from "@shared/reject-policy";
import type { MigrationScope, TaskTemplateMigrationPreview } from "@shared/types";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { notify, usePending } from "@/components/ui/feedback";
import { api } from "@/lib/api";
import { errorText, stageKindLabel, stageStatusLabel } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText, type MessageKey } from "@/lib/messages";

type Action = TaskTemplateMigrationPreview["stageDiff"][number]["action"];

const ACTION_LABEL: Record<Action, MessageKey> = {
  unchanged: "migrationUnchanged",
  updated: "migrationUpdated",
  added: "migrationAdded",
  removed: "migrationRemoved",
  reordered: "migrationReordered",
  ambiguous: "migrationAmbiguous",
};

const RESULT_LABEL: Record<NonNullable<TaskTemplateMigrationPreview["stageDiff"][number]["resultStatus"]>, MessageKey> = {
  delivered: "migrationKeepDelivery",
  pending: "migrationStagePending",
  archived_history: "migrationArchiveStage",
};

const CATEGORY_LABEL: Record<TaskTemplateMigrationPreview["taskCategory"], MessageKey> = {
  unstarted: "notStarted",
  in_progress: "inProgress",
  completed: "completed",
};

export function TemplateMigration({
  taskId,
  disabled,
  onMigrated,
}: {
  taskId: string;
  disabled?: boolean;
  onMigrated: () => Promise<void> | void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const scopeId = useId();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<MigrationScope>("full");
  const [preview, setPreview] = useState<TaskTemplateMigrationPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const seq = useRef(0);
  const op = usePending();

  function close() {
    seq.current += 1;
    setOpen(false);
    setPreview(null);
    setLoading(false);
    setError(null);
  }

  async function load(nextScope: MigrationScope) {
    const current = ++seq.current;
    setScope(nextScope);
    setPreview(null);
    setLoading(true);
    setError(null);
    try {
      const next = await api.request<TaskTemplateMigrationPreview>(`/api/tasks/${taskId}/template-migration/preview`, { method: "POST", body: JSON.stringify({ scope: nextScope }) });
      if (seq.current === current) setPreview(next);
    } catch (err) {
      if (seq.current === current) setError(errorText(err));
    } finally {
      if (seq.current === current) setLoading(false);
    }
  }

  function start() {
    setOpen(true);
    void load("full");
  }

  async function confirm() {
    if (loading || !preview?.canMigrate || !preview.hasChanges || preview.scope !== scope || !preview.planToken || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/template-migration`, { method: "POST", body: JSON.stringify({ scope: preview.scope, planToken: preview.planToken }) });
      notify(message("migrationSuccess"));
      close();
      await onMigrated();
    } catch (err) {
      setPreview(null);
      setError(errorText(err));
    } finally {
      op.end();
    }
  }

  const canConfirm = Boolean(preview?.canMigrate && preview.scope === scope && preview.planToken && preview.hasChanges) && !op.pending && !loading;
  const promptsOnly = scope === "prompts_only";
  const flag = (value: boolean) => t(value ? "migrationOn" : "migrationOff");
  const warnings = preview?.warningsByLanguage?.[language] ?? preview?.warnings ?? [];

  return (
    <>
      <Button ref={trigger} type="button" size="sm" variant="quiet" disabled={disabled} onClick={start}>{t("migrateTemplateVersion")}</Button>
      <Dialog
        open={open}
        className="migration-dialog"
        onOpenChange={(next) => { if (!next && !op.pending) close(); }}
        onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); trigger.current?.focus(); }}
        title={t("migrateTemplateVersion")}
        description={t("migrationDescription")}
      >
        <div className="migration-scope">
          <label htmlFor={scopeId}>{t("migrationScope")}</label>
          <select id={scopeId} value={scope} disabled={op.pending} onChange={(event) => {
            const value = event.target.value;
            void load(value === "prompts_only" || value === "tail" ? value : "full");
          }}>
            <option value="full">{t("migrationScopeFull")}</option>
            <option value="prompts_only">{t("migrationScopePrompts")}</option>
            <option value="tail">{t("migrationScopeTail")}</option>
          </select>
        </div>
        {!promptsOnly && preview?.nextStage ? <p className="note migration-next"><strong>{t("migrationNext")}</strong>{preview.nextStage.name} · {stageKindLabel(preview.nextStage.kind, language)}</p> : null}
        <div className="migration-body" tabIndex={preview ? 0 : undefined} aria-label={preview ? t("migrationPreviewDetails") : undefined}>
          {loading ? <p className="tiny" role="status">{t("migrationLoading")}</p> : null}
          {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
          {preview ? (
            <div className="stack">
              <div className="chips">
                <span className="chip">{t(CATEGORY_LABEL[preview.taskCategory])}</span>
                <span className="chip">{t(preview.hasChanges ? "migrationHasChanges" : "migrationNoChanges")}</span>
                {preview.canMigrate ? null : <span className="chip">{t("migrationUnavailable")}</span>}
              </div>
              {preview.blockingReasons.length > 0 ? (
                <div className="note bad" role="alert">
                  <strong>{t("migrationBlocked")}</strong>
                  <ul>
                    {preview.blockingReasons.map((reason) => <li key={`${reason.code}:${reason.message}`}>{reason.messageByLanguage?.[language] ?? reason.message}</li>)}
                  </ul>
                </div>
              ) : null}
              {promptsOnly ? <div className="note">
                <p>{t("migrationScopePromptsHint")}</p>
                {warnings.length > 0 ? <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}
              </div> : null}
              {scope === "tail" ? <div className="note"><p>{t("migrationScopeTailHint")}</p></div> : null}
              <section aria-label={t("migrationStageChanges")}>
                <h4>{t("migrationStageChanges")} <small className="tiny">{preview.stageDiff.length}</small></h4>
                {preview.stageDiff.length === 0 ? <p className="tiny">{t("migrationNoStageChanges")}</p> : (
                  <ul className="migration-stages">
                    {preview.stageDiff.map((row, index) => (
                      <li key={row.next?.id ?? row.previous?.id ?? index}>
                        <div className="migration-stage-pair">
                          <span className="break"><small>{t("migrationPreviousStage")}</small>{row.previous ? `${row.previous.position + 1}. ${row.previous.name} · ${stageStatusLabel(row.previous.status, language)}` : "—"}</span>
                          <span aria-hidden="true">→</span>
                          <span className="break"><small>{t("migrationNewStage")}</small>{row.next ? `${row.next.position + 1}. ${row.next.name} · ${stageKindLabel(row.next.kind, language)}` : "—"}</span>
                        </div>
                        {promptsOnly ? <PromptScopeRowNote row={row} /> : <div className="chips"><span className="chip">{t(ACTION_LABEL[row.action])}</span>
                          {row.kept ? <span className="chip">{t("migrationKept")}</span> : null}
                          {row.otherConfigurationChanged ? <span className="tiny">{t("migrationConfigUpdated")}</span> : null}
                          {row.resultStatus && preview.canMigrate ? <span className="tiny">{t(RESULT_LABEL[row.resultStatus])}</span> : null}
                        </div>}
                        {row.promptDiff ? <StagePromptDiff {...row.promptDiff} /> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {!promptsOnly && <><section aria-label={t("migrationPolicyChanges")}>
                <h4>{t("migrationPolicyChanges")}</h4>
                <dl className="read-values">
                  <div><dt>{t("sendBackThreshold")}</dt><dd>{preview.policyDiff.maxRejects.before} → {preview.policyDiff.maxRejects.after}</dd></div>
                  <div><dt>{t("sendBackHardLimit")}</dt><dd>{rejectHardLimit(preview.policyDiff.maxRejects.before)} → {rejectHardLimit(preview.policyDiff.maxRejects.after)}</dd></div>
                  {preview.policyDiff.rejectLimitPrompt.before !== preview.policyDiff.rejectLimitPrompt.after && <>
                    <div><dt>{t("migrationPreviousGuidance")}</dt><dd className="break">{preview.policyDiff.rejectLimitPrompt.before || t("sendBackDefaultGuidance")}</dd></div>
                    <div><dt>{t("migrationUpdatedGuidance")}</dt><dd className="break">{preview.policyDiff.rejectLimitPrompt.after || t("sendBackDefaultGuidance")}</dd></div>
                  </>}
                  <div><dt>{t("migrationSendBacksUsed")}</dt><dd>{t("migrationSendBacksKept", preview.policyDiff.autoRejectCount.before)}</dd></div>
                  <div><dt>{t("migrationArchiveAgent")}</dt><dd>{flag(preview.policyDiff.archiveAgentOnStageDeliver.before)} → {flag(preview.policyDiff.archiveAgentOnStageDeliver.after)}</dd></div>
                  <div><dt>{t("migrationArchiveWorkspace")}</dt><dd>{flag(preview.policyDiff.archiveWorkspaceOnWorkflowComplete.before)} → {flag(preview.policyDiff.archiveWorkspaceOnWorkflowComplete.after)}</dd></div>
                  <div><dt>{t("reuseStageAgent")}</dt><dd>{flag(preview.policyDiff.reuseStageAgent.before)} → {flag(preview.policyDiff.reuseStageAgent.after)}</dd></div>
                </dl>
              </section>
              <section aria-label={t("migrationUnlockLinks")}>
                <h4>{t("migrationUnlockLinks")}</h4>
                {preview.affectedUnlockLinks.length === 0 ? <p className="tiny">{t("migrationNoUnlockLinks")}</p> : (
                  <ul className="read-values">
                    {preview.affectedUnlockLinks.map((link) => (
                      <li className="plain-row" key={link.id}>
                        <span className="break">{link.targetTaskTitle}</span>
                        <span className="tiny break">{link.previousStageName} → {link.nextStageName ?? t("migrationNoStageMatch")}</span>
                        <span className="chip">{t(link.compatible ? "migrationCompatible" : "migrationManualAction")}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {warnings.length > 0 ? (
                <section aria-label={t("migrationNotes")}>
                  <h4>{t("migrationNotesHeading")}</h4>
                  <ul className="note">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                </section>
              ) : null}</>}
            </div>
          ) : null}
        </div>
        <div className="detail-actions migration-actions">
          <Button ref={cancel} type="button" variant="ghost" disabled={op.pending} onClick={close}>{t("cancel")}</Button>
          {error && !preview ? <Button type="button" disabled={loading || op.pending} onClick={() => void load(scope)}>{t("migrationRefreshPreview")}</Button> : null}
          <Button type="button" variant={canConfirm || op.pending ? "default" : "outline"} disabled={!canConfirm} onClick={() => void confirm()}>{t(op.pending ? "migrationInProgress" : "migrationConfirm")}</Button>
        </div>
      </Dialog>
    </>
  );
}

function PromptScopeRowNote({ row }: { row: TaskTemplateMigrationPreview["stageDiff"][number] }) {
  const t = useTranslator();
  const key = row.action === "ambiguous" ? "migrationAmbiguous"
    : row.promptSkipReason === "added" ? "migrationPromptSkipAdded"
      : row.promptSkipReason === "removed" ? "migrationPromptSkipRemoved"
        : row.promptSkipReason === "kind_changed" ? "migrationPromptSkipKind" : null;
  return key ? <span className="tiny">{t(key)}</span> : null;
}

function StagePromptDiff({ before, after }: { before: string; after: string }) {
  const t = useTranslator();
  const prompts = [["migrationPreviousStagePrompt", before], ["migrationUpdatedStagePrompt", after]] as const;
  return (
    <details className="migration-prompt">
      <summary>{t("migrationStagePromptChanged")}</summary>
      <dl className="migration-prompt-values">
        {prompts.map(([key, value]) => {
          const label = t(key);
          return <div key={key}>
            <dt className="tiny">{label}</dt>
            <dd>{value === "" ? <span className="tiny">{t("migrationEmptyStagePrompt")}</span>
              : <pre tabIndex={0} role="region" aria-label={label}>{value}</pre>}</dd>
          </div>;
        })}
      </dl>
    </details>
  );
}