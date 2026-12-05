import { useState } from "react";
import type { TemplateTaskMigrationPlan, TemplateTaskMigrationReason, TemplateTaskMigrationReport } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { display, message, translate, type DisplayText, type Language, type MessageKey } from "@/lib/messages";

export function TemplateBatchMigrationDialog({
  templateId,
  plan,
  language,
  onClose,
}: {
  templateId: string;
  plan: TemplateTaskMigrationPlan;
  language: Language;
  onClose: () => void;
}) {
  const t = (key: MessageKey, ...values: unknown[]) => translate(language, key, ...values);
  const [report, setReport] = useState<TemplateTaskMigrationReport | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<DisplayText | null>(null);
  const ready = plan.results.filter((item) => item.outcome === "migrated" && item.planToken && item.scope);
  const full = plan.results.filter((item) => item.outcome === "migrated" && item.scope === "full");
  const prompts = plan.results.filter((item) => item.outcome === "migrated" && item.scope === "prompts_only");
  const skipped = plan.results.filter((item) => item.outcome === "skipped");
  const reasonText = (reasons: TemplateTaskMigrationReason[]) => {
    const first = reasons[0];
    if (!first) return t("templateMigrationNoReason");
    return first.messageByLanguage?.[language] ?? first.message;
  };

  async function apply() {
    if (pending || ready.length === 0) return;
    setPending(true);
    setError(null);
    try {
      const response = await api.request<{ migration: TemplateTaskMigrationReport }>(`/api/templates/${templateId}/task-migration`, {
        method: "POST",
        body: JSON.stringify({
          entries: ready.map((item) => ({ taskId: item.taskId, scope: item.scope, planToken: item.planToken })),
        }),
      });
      setReport(response.migration);
    } catch (err) {
      setError(err instanceof ApiError ? errorText(err) : message("templateSavedMigrationUnchecked"));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open className="migration-dialog" lang={language} title={t("templateMigrationSavedTitle")} onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
      <div className="migration-body">
        {report ? (
          <ul className="template-batch-list">
            {report.results.map((item) => (
              <li key={item.taskId}>
                {item.title}
                {" · "}
                {item.outcome === "migrated" ? t("templateMigrationResultMigrated") : t("templateMigrationResultSkipped")}
                {item.outcome === "skipped" ? ` · ${reasonText(item.reasons)}` : null}
              </li>
            ))}
          </ul>
        ) : (
          <>
            {full.length > 0 ? <section>
              <p className="tiny">{t("templateMigrationFullHeading")}</p>
              <ul className="template-batch-list">{full.map((item) => <li key={item.taskId}>{item.title}</li>)}</ul>
            </section> : null}
            {prompts.length > 0 ? <section>
              <p className="tiny">{t("templateMigrationPromptsHeading")}</p>
              <ul className="template-batch-list">{prompts.map((item) => <li key={item.taskId}>{item.title}</li>)}</ul>
              <p className="note">{t("templateMigrationPromptsNote")}</p>
            </section> : null}
            {skipped.length > 0 ? <section>
              <p className="tiny">{t("templateMigrationSkippedHeading")}</p>
              <ul className="template-batch-list">{skipped.map((item) => <li key={item.taskId}>{item.title} · {reasonText(item.reasons)}</li>)}</ul>
            </section> : null}
            <p className="tiny">{t("templateMigrationUpToDate", plan.counts.upToDate)}</p>
            {error ? <p className="note bad">{display(error, language)}</p> : null}
          </>
        )}
      </div>
      <div className="detail-actions migration-actions">
        {report || ready.length === 0 ? <Button type="button" onClick={onClose}>{t("templateMigrationClose")}</Button> : <>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{t("templateMigrationKeep")}</Button>
          <Button type="button" disabled={pending} onClick={() => void apply()}>{pending ? t("templateMigrationApplying") : t("templateMigrationApply", ready.length)}</Button>
        </>}
      </div>
    </Dialog>
  );
}
