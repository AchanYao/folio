import type { FormEvent } from "react";
import {
  ROLE_DESCRIPTION_MAX_LENGTH,
  ROLE_NAME_MAX_LENGTH,
  ROLE_SYSTEM_PROMPT_MAX_LENGTH,
  hasRoleControlChars,
} from "@shared/dto/role";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";

export type RoleDraft = {
  id: string | null;
  version: number | null;
  name: string;
  description: string;
  systemPrompt: string;
};

export function validateRoleDraft(draft: RoleDraft): DisplayText | null {
  const name = draft.name.trim();
  if (!name || name.length > ROLE_NAME_MAX_LENGTH || hasRoleControlChars(draft.name)) {
    return message("roleNameRequired");
  }
  if (draft.description.trim().length > ROLE_DESCRIPTION_MAX_LENGTH) {
    return message("roleDescriptionTooLong");
  }
  const prompt = draft.systemPrompt.trim();
  if (!prompt || prompt.length > ROLE_SYSTEM_PROMPT_MAX_LENGTH) {
    return message("rolePromptRequired");
  }
  return null;
}

export function RoleForm({
  draft,
  busy,
  error,
  conflictLatestVersion,
  onChange,
  onAdoptLatestVersion,
  onSave,
  onCancel,
}: {
  draft: RoleDraft;
  busy: boolean;
  error: DisplayText | null;
  conflictLatestVersion: number | null;
  onChange: (next: RoleDraft) => void;
  onAdoptLatestVersion: () => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const editing = draft.id !== null;
  const nameLen = draft.name.trim().length;
  const descLen = draft.description.trim().length;
  const promptLen = draft.systemPrompt.trim().length;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!busy) onSave();
  }

  return (
    <form className="form-grid role-form" noValidate onSubmit={handleSubmit}>
      <div className="pool-head">
        <h3 className="break">{editing ? t("roleEditTitle", draft.name.trim() || draft.id) : t("roleCreateTitle")}</h3>
        {editing && draft.version !== null ? (
          <span className="tiny tabular-nums">{t("roleBaselineVersion", draft.version)}</span>
        ) : null}
      </div>
      {error ? (
        <div className="note bad role-conflict-box" role="alert">
          <p>{display(error, language)}</p>
          {conflictLatestVersion !== null ? (
            <div className="detail-actions">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onAdoptLatestVersion}>
                {t("roleConflictAdoptVersion", conflictLatestVersion)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <Field label={t("roleNameLabel")} required>
        <input
          aria-label={t("roleNameLabel")}
          required
          maxLength={ROLE_NAME_MAX_LENGTH}
          placeholder={t("roleNamePlaceholder")}
          value={draft.name}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
        />
        <span className="tiny tabular-nums role-field-counter">{t("roleCountCap", nameLen, ROLE_NAME_MAX_LENGTH)}</span>
      </Field>
      <Field label={t("roleDescriptionLabel")}>
        <textarea
          aria-label={t("roleDescriptionLabel")}
          rows={2}
          maxLength={ROLE_DESCRIPTION_MAX_LENGTH}
          placeholder={t("roleDescriptionPlaceholder")}
          value={draft.description}
          onChange={(event) => onChange({ ...draft, description: event.target.value })}
        />
        <span className="tiny tabular-nums role-field-counter">{t("roleCountCap", descLen, ROLE_DESCRIPTION_MAX_LENGTH)}</span>
      </Field>
      <Field
        label={t("roleSystemPromptLabel")}
        hint={t("rolePromptFormHint")}
        required
      >
        <textarea
          aria-label={t("roleSystemPromptLabel")}
          className="role-prompt-textarea"
          rows={10}
          maxLength={ROLE_SYSTEM_PROMPT_MAX_LENGTH}
          placeholder={t("roleSystemPromptPlaceholder")}
          value={draft.systemPrompt}
          onChange={(event) => onChange({ ...draft, systemPrompt: event.target.value })}
        />
        <span className="tiny tabular-nums role-field-counter">
          {t("roleCountCap", promptLen.toLocaleString(), ROLE_SYSTEM_PROMPT_MAX_LENGTH.toLocaleString())}
        </span>
      </Field>
      <div className="detail-actions">
        <Button type="submit" disabled={busy}>
          {busy ? t("roleSaving") : editing ? t("roleSaveChanges") : t("roleCreateSubmit")}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </form>
  );
}
