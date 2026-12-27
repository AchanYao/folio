import { useEffect, useRef, useState, type RefObject } from "react";
import type { PromptTemplateDto, PromptTemplateReferencesDto, PromptWorkflowReference } from "@shared/dto/prompt-template";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";
import { promptTemplatePath, promptTemplateReferences } from "./prompt-api";
import { WorkflowPromptReferences } from "./prompt-reference-list";

export function DeletePromptTemplateDialog({ row, returnFocus, onClose, onDeleted }: {
  row: PromptTemplateDto;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const language = useLanguage(), t = useTranslator();
  const cancel = useRef<HTMLButtonElement>(null);
  const [refs, setRefs] = useState<PromptTemplateReferencesDto | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const op = usePending();
  useEffect(() => {
    let active = true;
    void promptTemplateReferences(row.id).then((data) => { if (active) setRefs(data); }, (err: unknown) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [row.id]);

  const blockers = refs?.workflowStages;
  async function remove() {
    if (!refs || refs.workflowStages.length || !op.begin()) return;
    setError(null);
    try {
      await api.request(promptTemplatePath(row.id), { method: "DELETE" });
      onDeleted(row.id);
    } catch (err) {
      if (err instanceof ApiError && err.code === "prompt_template_in_use" && Array.isArray(err.details?.workflowStages)) {
        const workflowStages = err.details.workflowStages as PromptWorkflowReference[];
        setRefs((current) => current ? { ...current, workflowStages } : current);
        cancel.current?.focus();
      } else setError(errorText(err));
    } finally { op.end(); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !op.pending) onClose(); }} title={t("promptTemplateDelete")} description={t("promptTemplateDeleteRule")}
    className="prompt-template-dialog" onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
    onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus.current?.focus(); }}>
    <div className="section">
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {!refs && !error ? <p role="status" className="tiny">{t("roleReferencesLoading")}</p> : null}
      {refs && blockers?.length ? <div className="section">
        <p className="break">{t("promptTemplateDeleteBlocked", row.name)}</p>
        <WorkflowPromptReferences rows={blockers} />
      </div> : null}
      {refs && blockers?.length === 0 ? <>
        <p className="break">{t("promptTemplateDeleteQuestion", row.name)}</p>
        {refs.openTaskStages.length ? <p className="note">{t("promptTemplateDeleteFrozen")}</p> : null}
      </> : null}
      <div className="detail-actions">
        <Button type="button" variant="danger" disabled={op.pending || !refs || Boolean(blockers?.length)} onClick={() => void remove()}>{t("delete")}</Button>
        <Button ref={cancel} type="button" variant="ghost" disabled={op.pending} onClick={onClose}>{t(blockers?.length ? "closeDialog" : "cancel")}</Button>
      </div>
    </div>
  </Dialog>;
}
