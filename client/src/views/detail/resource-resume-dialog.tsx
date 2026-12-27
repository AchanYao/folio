import { useEffect, useState, type FormEvent } from "react";
import type { ResourceResumeDto, ResourceResumeReconcileBlockReason } from "@shared/resource-pools";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ConstraintField } from "@/components/ui/field";
import { notify, usePending } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type MessageKey } from "@/lib/messages";

const BLOCK_REASON_KEY: Record<ResourceResumeReconcileBlockReason, MessageKey> = {
  offline: "resourceResumeBlockedOffline",
  running: "resourceResumeBlockedRunning",
  permissions: "resourceResumeBlockedPermissions",
  waiting_on: "resourceResumeBlockedWaitingOn",
  archived: "resourceResumeBlockedArchived",
  endpoint_changed: "resourceResumeBlockedEndpoint",
  no_session: "resourceResumeBlockedNoSession",
  create_retry: "resourceResumeBlockedCreateRetry",
  missing: "resourceResumeBlockedNoSession",
};

export function ResourceResumeIntervention({
  taskId,
  expectedRunId,
  resourceResume,
  onReconciled,
}: {
  taskId: string;
  expectedRunId: string | null;
  resourceResume: ResourceResumeDto;
  onReconciled?: () => Promise<void>;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<"consumed" | "not_sent">("not_sent");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const op = usePending();

  useEffect(() => {
    setOpen(false);
    setReason("");
    setError(null);
  }, [taskId, expectedRunId]);

  if (resourceResume.phase !== "unknown") return null;

  const blockText = resourceResume.blockReason ? t(BLOCK_REASON_KEY[resourceResume.blockReason]) : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!expectedRunId || !resourceResume.canReconcile || !op.begin()) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      op.end();
      return;
    }
    setError(null);
    try {
      await api.request(`/api/tasks/${encodeURIComponent(taskId)}/resource-resume/reconcile`, {
        method: "POST",
        body: JSON.stringify({
          expectedRunId,
          messageId: resourceResume.messageId,
          expectedUpdatedAt: resourceResume.updatedAt,
          outcome,
          reason: trimmed,
        }),
      });
      notify(message("resourceResumeReconciled"));
      setOpen(false);
      setReason("");
      await onReconciled?.();
    } catch (err) {
      setError(err instanceof ApiError ? display(err.displayText, language) : t("requestFailed"));
      if (err instanceof ApiError && err.status === 409) {
        void onReconciled?.();
      }
    } finally {
      op.end();
    }
  }

  return (
    <div className="resource-resume-intervention">
      <p className="tiny">{t("resourceResumeInterventionHint")}</p>
      {blockText ? <p className="tiny">{blockText}</p> : null}
      <div className="detail-actions">
        <Button
          type="button"
          variant="outline"
          disabled={!resourceResume.canReconcile || !expectedRunId}
          onClick={() => {
            setError(null);
            setOpen(true);
          }}
        >
          {t("resourceResumeReconcileAction")}
        </Button>
      </div>

      <Dialog
        open={open}
        onOpenChange={(next) => { if (!op.pending) setOpen(next); }}
        title={t("resourceResumeReconcileTitle")}
        description={t("resourceResumeReconcileDesc")}
        className="resource-resume-dialog"
      >
        <form className="form-grid" onSubmit={(event) => { void submit(event); }}>
          <div className="resource-resume-outcomes" role="radiogroup" aria-label={t("resourceResumeReconcileTitle")}>
            <label className="settings-choice">
              <input
                type="radio"
                name="resumeOutcome"
                value="consumed"
                checked={outcome === "consumed"}
                disabled={op.pending}
                onChange={() => setOutcome("consumed")}
              />
              <span>
                <strong>{t("resourceResumeOutcomeConsumed")}</strong>
                <span className="field-hint">{t("resourceResumeOutcomeConsumedHint")}</span>
              </span>
            </label>
            <label className="settings-choice">
              <input
                type="radio"
                name="resumeOutcome"
                value="not_sent"
                checked={outcome === "not_sent"}
                disabled={op.pending}
                onChange={() => setOutcome("not_sent")}
              />
              <span>
                <strong>{t("resourceResumeOutcomeNotSent")}</strong>
                <span className="field-hint">{t("resourceResumeOutcomeNotSentHint")}</span>
              </span>
            </label>
          </div>

          <ConstraintField label={t("resourceResumeReasonLabel")} required>
            <textarea
              required
              rows={3}
              maxLength={2000}
              disabled={op.pending}
              placeholder={t("resourceResumeReasonPlaceholder")}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </ConstraintField>

          {!resourceResume.canReconcile && blockText ? <p className="note" role="status">{blockText}</p> : null}
          {error ? <p className="note bad" role="alert">{error}</p> : null}

          <div className="detail-actions resource-resume-actions">
            <Button type="button" variant="outline" disabled={op.pending} onClick={() => setOpen(false)}>
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={op.pending || !reason.trim() || !resourceResume.canReconcile} aria-busy={op.pending || undefined}>
              {op.pending ? t("saving") : t("resourceResumeConfirm")}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
