import { useId, useRef, useState } from "react";
import type { CloseTaskResult, TaskDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField } from "@/components/ui/field";
import { useLanguage, useTranslator } from "@/lib/language";
import { taskStatusLabel, workflowLabel } from "@/lib/labels";

export type ClosePreview = Pick<CloseTaskResult, "remoteNotice" | "blockedDependents">;

export function CloseTaskDialog({ task, preview, pending, onCancel, onConfirm, onFocusReturn }: {
  task: TaskDto;
  preview?: ClosePreview;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
  onFocusReturn: () => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [reason, setReason] = useState("");
  const [invalid, setInvalid] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const reasonError = useId();
  return <Dialog open title={t("closeTask")} description={t("closeTaskDescription")}
    onOpenChange={(open) => { if (!open && !pending) onCancel(); }}
    onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
    onCloseAutoFocus={(event) => { event.preventDefault(); onFocusReturn(); }}>
    <form className="form-grid" aria-busy={pending} noValidate onSubmit={(event) => {
      event.preventDefault();
      if (pending) return;
      const trimmed = reason.trim();
      if (!trimmed || trimmed.length > 4000) {
        setInvalid(true);
        input.current?.focus();
        return;
      }
      onConfirm(trimmed);
    }}>
      <p className="break"><strong>{task.title}</strong></p>
      {task.archiveWorkspaceOnWorkflowComplete ? <div className="note">
        <p>{t("closeWorkspaceWarning")}</p>
        <p><strong>{t("closeWorkspaceLoss")}</strong> {t("closeWorkspaceImpact")}</p>
        <p>{t("closeWorkspaceResultHint")}</p>
      </div> : preview?.remoteNotice.hadActiveAgent && <p className="note">{t("closeRemoteWarning")}</p>}
      {preview && preview.blockedDependents.length > 0 && <div className="note">
        <p>{t("closeBlockedDependents")}</p>
        <ul className="close-task-impacts">{preview.blockedDependents.map((item) => <li key={item.taskId}>
          <strong>{item.title}</strong>{" · "}{item.workflowState === "idle" ? taskStatusLabel(item.status, language) : workflowLabel(item.workflowState, language)}
          {item.unlockStageName && <> · {t("unlockAtStageDelivery", item.unlockStageName)}</>}
        </li>)}</ul>
      </div>}
      <ConstraintField label={t("closeTaskReason")}>
        <textarea ref={input} rows={3} required value={reason} disabled={pending} aria-invalid={invalid || undefined}
          aria-describedby={invalid ? reasonError : undefined} placeholder={t("closeTaskPlaceholder")}
          onChange={(event) => { setReason(event.target.value); setInvalid(false); }} />
      </ConstraintField>
      {invalid && <p id={reasonError} className="note bad" role="alert">{t("closeReasonLength")}</p>}
      <div className="detail-actions">
        <Button ref={cancel} type="button" variant="outline" disabled={pending} onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" variant="danger" disabled={pending}>{t(pending ? "submitting" : "confirmCloseTask")}</Button>
      </div>
    </form>
  </Dialog>;
}
