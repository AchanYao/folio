import { useState } from "react";
import type { PromptTemplateDto } from "@shared/dto/prompt-template";
import { composeEffectiveStagePrompt, effectiveStagePromptLength, STAGE_PROMPT_MAX_LENGTH, STAGE_PROMPT_WARN_LENGTH } from "@shared/stage-prompt";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";

export function StagePromptEditor({ id, value, prompts, onBinding, onText, unboundHint }: {
  id: string; value: string; prompts: PromptTemplateDto[]; onBinding: (id: string) => void; onText: (value: string) => void; unboundHint?: string;
}) {
  const t = useTranslator(), language = useLanguage();
  const [open, setOpen] = useState(false);
  const selected = prompts.find((item) => item.id === id);
  const localTooLong = value.length > STAGE_PROMPT_MAX_LENGTH;
  const length = selected ? effectiveStagePromptLength(selected.content, value) : 0;
  const num = (n: number) => n.toLocaleString(language);
  const summary = selected ? [`v${selected.version}`, selected.description.trim().replace(/[.。]+$/, ""), t("promptTemplateBytes", num(selected.content.length))].filter(Boolean).join(" · ") : null;
  return <>
    <div className="stage-role-picker">
      <Field label={t("stageSharedPrompt")}>
        <Select aria-label={t("stageSharedPrompt")} value={id} onChange={(event) => onBinding(event.target.value)}>
          <option value="">{t("stageSharedPromptNone")}</option>
          {prompts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          {id && !selected ? <option value={id}>{t("stageSharedPromptMissing")}</option> : null}
        </Select>
      </Field>
      {summary ? <p className="tiny tabular-nums role-picker-summary">{summary}</p> : null}
    </div>
    <Field label={t(id ? "stagePromptSupplement" : "templateRolePrompt")} hint={!id ? unboundHint : undefined}>
      <textarea aria-label={t(id ? "stagePromptSupplement" : "templateRolePrompt")} className="prompt-compact" rows={3} value={value} onChange={(event) => onText(event.target.value)} />
    </Field>
    {localTooLong ? <p className="note bad" role="alert">{t("templateStagePromptLength")}</p> : null}
    {selected ? <>
      {localTooLong ? null : length > STAGE_PROMPT_MAX_LENGTH ? <p className="note bad" role="alert">{t("stagePromptCombinedTooLong")}</p>
        : length > STAGE_PROMPT_WARN_LENGTH ? <p className="note warn">{t("promptCheckStageHint", num(length), num(STAGE_PROMPT_WARN_LENGTH))}</p> : null}
      <Disclosure open={open} onOpenChange={setOpen} summary={t("stagePromptEffectivePreview")} meta={<span className="tabular-nums">{t("promptTemplateChars", num(length), num(STAGE_PROMPT_MAX_LENGTH))}</span>}>
        {open ? <pre className="role-prompt-preview">{composeEffectiveStagePrompt(selected.content, value)}</pre> : null}
      </Disclosure>
    </> : null}
  </>;
}
