import { useEffect, useRef } from "react";
import { Crosshair, PanelBottomOpen, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import { isComposingEvent, isSubmitModShortcut } from "@/lib/shortcuts";
import { ElementPicker } from "./element-picker";
import type { SelfBootstrapController } from "./use-self-bootstrap";

export function isInsideBootstrapSlip(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-slot-id="self-bootstrap.slip"]'));
}

export function SelfBootstrapSlip({
  model,
  onOpenTask,
}: {
  model: SelfBootstrapController;
  onOpenTask?: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!model.visible || model.picking) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [model.visible, model.picking, model.focusSeq]);

  if (!model.visible) return null;

  if (model.picking) {
    return (
      <ElementPicker
        active={model.picking}
        onPick={model.handlePick}
        onCancel={model.cancelPicking}
      />
    );
  }

  const { pageContext, pickedTarget } = model;
  const formLocked = model.submitting || model.createdTaskId !== null;

  return (
    <aside
      className="bootstrap-slip"
      role="region"
      aria-label={t("bootstrapSlipTitle")}
      data-slot-id="self-bootstrap.slip"
      data-bootstrap-ignore="true"
    >
      <header className="bootstrap-slip-head">
        <div className="bootstrap-slip-title">
          <PanelBottomOpen size={14} aria-hidden="true" />
          <strong>{t("bootstrapSlipTitle")}</strong>
        </div>
        <button
          type="button"
          className="bootstrap-slip-close"
          aria-label={t("closeDialog")}
          onClick={model.closeSlip}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>

      <div className="bootstrap-context-tray">
        <div className="bootstrap-context-row">
          <span className="tiny">{t("bootstrapContextPath")}</span>
          <span className="mono truncate">{pageContext.pathname}</span>
        </div>
        <div className="bootstrap-context-row">
          <span className="tiny">{t("bootstrapContextAppearance")}</span>
          <span className="mono">
            {pageContext.style} · {pageContext.theme} · {pageContext.viewport.width}×{pageContext.viewport.height}
          </span>
        </div>
        {pickedTarget ? (
          <div className="bootstrap-context-row">
            <span className="tiny">{t("bootstrapContextTarget")}</span>
            <span className="mono bootstrap-target-path truncate" title={pickedTarget.path}>
              {pickedTarget.path}
            </span>
          </div>
        ) : null}
      </div>

      <p className="bootstrap-privacy-note">
        <ShieldCheck size={13} aria-hidden="true" />
        <span>{t("bootstrapPrivacyShield")}</span>
      </p>

      <textarea
        ref={textareaRef}
        className="bootstrap-note-input"
        rows={3}
        aria-label={t("bootstrapNoteLabel")}
        placeholder={t("bootstrapNotePlaceholder")}
        value={model.note}
        disabled={formLocked}
        onChange={(event) => model.setNote(event.target.value)}
        onKeyDown={(event) => {
          if (isComposingEvent(event.nativeEvent)) return;
          if (isSubmitModShortcut(event.nativeEvent)) {
            event.preventDefault();
            if (model.createdTaskId !== null) void model.retryStart();
            else void model.submit();
          }
        }}
      />

      <div className="bootstrap-project-row">
        <Select
          size="sm"
          aria-label={t("bootstrapTargetProject")}
          value={model.projectId}
          disabled={formLocked || model.activeProjects.length === 0}
          onChange={(event) => model.setProjectId(event.target.value)}
        >
          {model.activeProjects.length === 0 ? (
            <option value="">{t("bootstrapNoActiveProject")}</option>
          ) : (
            model.activeProjects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.isDefault ? t("bootstrapProjectDefaultOption", project.name) : project.name}
              </option>
            ))
          )}
        </Select>
        {model.canStart ? (
          <label className="bootstrap-start-check">
            <input
              type="checkbox"
              checked={model.startImmediately}
              disabled={formLocked}
              onChange={(event) => model.setStartImmediately(event.target.checked)}
            />
            <span>{t("bootstrapStartAfterCreate")}</span>
          </label>
        ) : null}
      </div>

      {model.error ? <p className="note bad">{display(model.error, language)}</p> : null}

      {model.createdTaskId ? (
        <div className="bootstrap-recovery-row" role="alert">
          <Button type="button" size="sm" variant="outline" disabled={model.submitting} onClick={() => void model.retryStart()}>
            {t("crystallizeRetryStart")}
          </Button>
          {onOpenTask ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                const targetId = model.createdTaskId!;
                model.dismissCreatedTask();
                onOpenTask(targetId);
              }}
            >
              {t("bootstrapOpenTask")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <footer className="bootstrap-slip-foot">
        <div className="bootstrap-pick-actions">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={formLocked}
            onClick={model.startPicking}
          >
            <Crosshair size={13} aria-hidden="true" />
            <span>{pickedTarget ? t("bootstrapRepickElement") : t("bootstrapPickElement")}</span>
          </Button>
          {pickedTarget ? (
            <Button type="button" size="sm" variant="ghost" disabled={formLocked} onClick={model.clearTarget}>
              {t("bootstrapClearTarget")}
            </Button>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="default"
          disabled={formLocked || !model.note.trim() || !model.projectId}
          onClick={() => void model.submit()}
        >
          {model.submitting ? t("bootstrapSubmitting") : t("bootstrapSubmit")}
        </Button>
      </footer>
    </aside>
  );
}
