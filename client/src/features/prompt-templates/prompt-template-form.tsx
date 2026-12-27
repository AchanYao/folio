import type { PromptLengthConflicts, PromptTemplateDto } from "@shared/dto/prompt-template";
import { PROMPT_TEMPLATE_DESCRIPTION_MAX_LENGTH, PROMPT_TEMPLATE_NAME_MAX_LENGTH } from "@shared/dto/prompt-template";
import { STAGE_PROMPT_MAX_LENGTH } from "@shared/stage-prompt";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";

export type PromptDraft = Pick<PromptTemplateDto, "name" | "description" | "content"> & { id: string | null; version: number | null };
type Props = {
  draft: PromptDraft;
  pending: boolean;
  error: DisplayText | null;
  conflicts: PromptLengthConflicts | null;
  latest: PromptTemplateDto | null;
  conflictVersion: number | null;
  onChange: (next: PromptDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  onUpdateBase: () => void;
  onReloadLatest: () => void;
};

export function PromptTemplateForm({ draft, pending, error, conflicts, latest, conflictVersion, onChange, onSave, onCancel, onUpdateBase, onReloadLatest }: Props) {
  const language = useLanguage(), t = useTranslator();
  const number = (value: number) => value.toLocaleString(language);
  const blocked = pending || conflictVersion !== null || !draft.name.trim() || !draft.content.trim();
  const update = (key: "name" | "description" | "content", value: string) => onChange({ ...draft, [key]: value });
  return <form className="form-grid role-form" onSubmit={(event) => { event.preventDefault(); if (!blocked) onSave(); }}>
    <div className="pool-head">
      <h3 className="break">{draft.id ? t("promptTemplateEdit", draft.name || latest?.name || "") : t("promptTemplateNew")}</h3>
      {draft.version !== null ? <span className="tiny tabular-nums">{t("promptTemplateBaseVersion", draft.version)}</span> : null}
    </div>
    {conflictVersion !== null ? <div className="note bad role-conflict-box" role="alert">
      <p>{t("promptTemplateConflict", conflictVersion)}</p>
      {latest ? <Disclosure summary={t("promptTemplateVersion", latest.name, latest.version)}>
        {latest.description ? <p className="break">{latest.description}</p> : null}
        <pre className="role-prompt-preview">{latest.content}</pre>
      </Disclosure> : null}
      <div>{latest
        ? <Button type="button" variant="outline" disabled={pending} onClick={onUpdateBase}>{t("promptTemplateAdoptBase", conflictVersion)}</Button>
        : <Button type="button" variant="outline" disabled={pending} onClick={onReloadLatest}>{t("promptTemplateLoadLatest")}</Button>}</div>
    </div> : null}
    {error ? <div className="note bad role-conflict-box" role="alert">
      <p>{display(error, language)}</p>
      {conflicts ? <ul className="plain-list">
        {conflicts.conflicts.map((item) => <li key={item.stageId} className="break tabular-nums">{t("promptTemplateConflictRow", item.templateName, item.stageName, number(item.combinedLength), number(item.maxLength))}</li>)}
        {conflicts.omittedCount ? <li>{t("promptTemplateMoreConflicts", conflicts.omittedCount)}</li> : null}
      </ul> : null}
    </div> : null}
    <Field label={t("promptTemplateName")} required><input aria-label={t("promptTemplateName")} required disabled={pending} maxLength={PROMPT_TEMPLATE_NAME_MAX_LENGTH} value={draft.name} onChange={(event) => update("name", event.target.value)} /></Field>
    <Field label={t("promptTemplateDescription")}><textarea aria-label={t("promptTemplateDescription")} rows={3} disabled={pending} maxLength={PROMPT_TEMPLATE_DESCRIPTION_MAX_LENGTH} value={draft.description} onChange={(event) => update("description", event.target.value)} /></Field>
    <Field label={t("promptTemplateContent")} hint={t("promptTemplateUsage")} required>
      <span className="tiny tabular-nums role-field-counter">{t("promptTemplateChars", number(draft.content.length), number(STAGE_PROMPT_MAX_LENGTH))}</span>
      <textarea aria-label={t("promptTemplateContent")} className="role-prompt-textarea" rows={9} required disabled={pending} maxLength={STAGE_PROMPT_MAX_LENGTH} value={draft.content} onChange={(event) => update("content", event.target.value)} />
    </Field>
    <div className="detail-actions">
      <Button type="submit" disabled={blocked}>{t(pending ? "saving" : draft.id ? "templateSave" : "promptTemplateNew")}</Button>
      <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>{t("cancel")}</Button>
    </div>
  </form>;
}
