import { AlertTriangle, Check, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLanguage, useTranslator } from "@/lib/language";
import { display } from "@/lib/messages";
import type { CrystallizeController } from "./use-crystallize";

export function CrystallizeUndoBar({
  model,
  agentId,
  managedTaskId,
  onOpenTask,
}: {
  model: CrystallizeController;
  agentId: string | null;
  managedTaskId: string | null;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useTranslator();
  const language = useLanguage();

  const warningNotice = model.undoConflict && agentId && model.undoConflict.agentId === agentId
    ? { notice: model.undoConflict, onDismiss: model.dismissUndoConflict }
    : model.remoteRunningNotice && agentId && model.remoteRunningNotice.agentId === agentId
      ? { notice: model.remoteRunningNotice, onDismiss: model.dismissRemoteRunningNotice }
      : null;

  if (warningNotice) {
    return (
      <div className="crystallize-undo-bar crystallize-undo-conflict" role="status" data-slot-id="crystallize.undo">
        <div className="crystallize-undo-copy">
          <span className="crystallize-undo-headline">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{display(warningNotice.notice.error, language)}</span>
          </span>
        </div>
        <div className="crystallize-undo-actions">
          <Button type="button" size="sm" variant="ghost" onClick={warningNotice.onDismiss}>
            {t("closeDialog")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onOpenTask(warningNotice.notice.taskId)}>
            {t("crystallizeViewTask")}
          </Button>
        </div>
      </div>
    );
  }

  const undo = model.undoState;
  if (!undo || !agentId || undo.agentId !== agentId) return null;
  if (managedTaskId !== null && managedTaskId !== undo.taskId) return null;

  const modeText = undo.mode === "adopt" ? t("crystallizeUndoModeAdopt") : t("crystallizeUndoModeDetach");

  return (
    <div className="crystallize-undo-bar" role="status" data-slot-id="crystallize.undo">
      <div className="crystallize-undo-copy">
        <span className="crystallize-undo-headline">
          <Check size={14} aria-hidden="true" />
          <strong>{t("crystallizeUndoTitle", undo.projectName, modeText)}</strong>
        </span>
        <span className="tiny">
          <span className="mono">{undo.taskId}</span> · {t("crystallizeUndoSub")}
        </span>
        {undo.labelSyncWarning ? (
          <span className="tiny crystallize-undo-warn">{undo.labelSyncWarning}</span>
        ) : null}
      </div>
      <div className="crystallize-undo-actions">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={model.undoing}
          onClick={() => void model.executeUndo()}
        >
          <RotateCcw size={13} aria-hidden="true" />
          <span className="crystallize-countdown">
            {model.undoing ? t("crystallizeUndoing") : t("crystallizeUndoAction", undo.remainingSec)}
          </span>
        </Button>
        <Button type="button" size="sm" variant="default" onClick={() => onOpenTask(undo.taskId)}>
          {t("crystallizeViewTask")}
        </Button>
      </div>
    </div>
  );
}
