import { useEffect, useRef } from "react";
import { AlertTriangle, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type MessageKey } from "@/lib/messages";
import type { ModeAIneligibleReason } from "./mode-eligibility";
import type { CrystallizeController } from "./use-crystallize";

const INELIGIBLE_KEYS: Record<ModeAIneligibleReason, MessageKey> = {
  archived: "crystallizeIneligibleArchived",
  owned_by_folio: "crystallizeIneligibleOwned",
  status_ineligible: "crystallizeIneligibleStatus",
  pending_permissions: "crystallizeIneligiblePermissions",
  no_project: "crystallizeIneligibleNoProject",
  no_template: "crystallizeIneligibleNoTemplate",
  template_first_stage_not_agent: "crystallizeIneligibleStageKind",
  connection_mismatch: "crystallizeIneligibleConnection",
  directory_mismatch: "crystallizeIneligibleDirectory",
};

export function CrystallizePreviewBar({
  model,
  onOpenTask,
}: {
  model: CrystallizeController;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const sectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!model.open) return;
    sectionRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [model.open]);

  if (!model.open) return null;

  const isModeA = model.effectiveMode === "adopt";
  const showWorktreeFreezeWarn = isModeA && model.eligibility.eligible && model.eligibility.freezesWorktree;
  const formLocked = model.submitting || model.partialRecovery !== null;

  return (
    <section
      ref={sectionRef}
      className="crystallize-bar"
      aria-label={t("crystallizePreviewTitle")}
      data-slot-id="crystallize.preview"
      data-mode={model.effectiveMode}
    >
      <div className="crystallize-head">
        <div className="crystallize-head-title">
          <Sparkles size={14} aria-hidden="true" />
          <strong>{t("crystallizePreviewTitle")}</strong>
          <span className="meta">{t("crystallizePreviewSub")}</span>
        </div>
        <button
          type="button"
          className="crystallize-close"
          aria-label={t("cancel")}
          onClick={model.close}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <input
        type="text"
        className="crystallize-title-input"
        aria-label={t("crystallizeTitleLabel")}
        placeholder={t("crystallizeTitlePlaceholder")}
        maxLength={160}
        value={model.title}
        disabled={formLocked}
        onChange={(event) => model.setTitle(event.target.value)}
      />

      <div className="crystallize-controls">
        <div className="crystallize-control-field">
          <span className="tiny">{t("project")}</span>
          <Select
            size="sm"
            aria-label={t("project")}
            value={model.projectId}
            disabled={formLocked || model.activeProjects.length === 0}
            onChange={(event) => model.setProjectId(event.target.value)}
          >
            {model.activeProjects.map((project) => (
              <option key={project.id} value={project.id}>{project.name}</option>
            ))}
          </Select>
        </div>

        <div className="crystallize-control-field">
          <span className="tiny">{t("workflowTemplate")}</span>
          <Select
            size="sm"
            aria-label={t("workflowTemplate")}
            value={model.templateId}
            disabled={formLocked}
            onChange={(event) => model.setTemplateId(event.target.value)}
          >
            <option value="">{t("crystallizeNoTemplateOption")}</option>
            {model.templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
            ))}
          </Select>
        </div>

        <div className="crystallize-control-field">
          <span className="tiny">{t("crystallizeBindingLabel")}</span>
          <div className="seg crystallize-mode-seg" role="group" aria-label={t("crystallizeBindingLabel")}>
            <button
              type="button"
              aria-pressed={isModeA}
              disabled={formLocked || !model.eligibility.eligible}
              onClick={() => model.setPreferredMode("adopt")}
            >
              {t("crystallizeModeAdopt")}
            </button>
            <button
              type="button"
              aria-pressed={!isModeA}
              disabled={formLocked}
              onClick={() => model.setPreferredMode("detach")}
            >
              {t("crystallizeModeDetach")}
            </button>
          </div>
        </div>
      </div>

      {!model.eligibility.eligible ? (
        <p className="crystallize-warn" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t(INELIGIBLE_KEYS[model.eligibility.reason])}</span>
        </p>
      ) : null}

      {showWorktreeFreezeWarn ? (
        <p className="crystallize-warn" role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t("crystallizeWorktreeFreezeWarn")}</span>
        </p>
      ) : null}

      {!isModeA && model.canStartModeB ? (
        <label className="crystallize-start-check">
          <input
            type="checkbox"
            checked={model.startImmediately}
            disabled={formLocked}
            onChange={(event) => model.setStartImmediately(event.target.checked)}
          />
          <span>{t("crystallizeStartImmediately")}</span>
        </label>
      ) : null}

      {model.error ? <p className="note bad">{display(model.error, language)}</p> : null}

      {model.partialRecovery ? (
        <div className="crystallize-recovery" role="alert">
          <span className="tiny">{display(model.partialRecovery.error, language)}</span>
          <div className="crystallize-recovery-actions">
            {model.partialRecovery.kind === "mode_b_start_failed" ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={model.submitting}
                onClick={() => void model.retryStartModeB()}
              >
                {t("crystallizeRetryStart")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenTask(model.partialRecovery!.taskId)}
            >
              {t("crystallizeViewTask")}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="crystallize-foot">
        <span className="tiny">{t("crystallizeSafeHint")}</span>
        <div className="crystallize-foot-actions">
          <Button type="button" size="sm" variant="ghost" disabled={model.submitting} onClick={model.close}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={formLocked || !model.title.trim() || !model.projectId}
            onClick={() => void model.confirm()}
          >
            {model.submitting ? t("crystallizeConfirming") : t("crystallizeConfirm")}
          </Button>
        </div>
      </div>
    </section>
  );
}
