import { useEffect, useRef, useState } from "react";
import type { RoleReferencesDto } from "@shared/dto/role";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, type DisplayText } from "@/lib/messages";

export function DeleteRoleDialog({
  target,
  triggerRef,
  onClose,
  onDeleted,
}: {
  target: { id: string; name: string } | null;
  triggerRef: { current: HTMLElement | null };
  onClose: () => void;
  onDeleted: () => Promise<void>;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [references, setReferences] = useState<RoleReferencesDto | null>(null);
  const [loadError, setLoadError] = useState<DisplayText | null>(null);
  const [deleteError, setDeleteError] = useState<DisplayText | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deletedRef = useRef(false);
  const targetId = target?.id;

  useEffect(() => {
    if (!targetId) return;
    let cancelled = false;
    setReferences(null);
    setLoadError(null);
    setDeleteError(null);
    setBusy(false);
    deletedRef.current = false;
    api.request<RoleReferencesDto>(`/api/roles/${encodeURIComponent(targetId)}/references`).then(
      (data) => { if (!cancelled) setReferences(data); },
      (err: unknown) => { if (!cancelled) setLoadError(errorText(err)); },
    );
    return () => { cancelled = true; };
  }, [targetId, attempt]);

  const hasReferences = references != null
    && (references.templateStages.length > 0 || references.activeTaskStages.length > 0);
  const canDelete = references !== null && !hasReferences && !busy;

  async function confirmDelete() {
    if (!target || !canDelete) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api.request(`/api/roles/${encodeURIComponent(target.id)}`, { method: "DELETE" });
      deletedRef.current = true;
      await onDeleted();
    } catch (err) {
      setDeleteError(errorText(err));
      setBusy(false);
      if (err instanceof ApiError && err.status === 409) {
        setAttempt((value) => value + 1);
      }
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={t("roleDeleteTitle")}
      description={hasReferences ? t("roleDeleteDescription") : t("roleDeleteHistoryNote")}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (deletedRef.current) {
          document.getElementById("role-list-heading")?.focus();
          return;
        }
        const trigger = triggerRef.current;
        if (trigger?.isConnected) trigger.focus();
      }}
    >
      {target ? (
        <div className="stack">
          {!references && !loadError ? <p className="tiny" role="status">{t("roleReferencesLoading")}</p> : null}
          {loadError ? <p className="note bad" role="alert">{t("roleReferencesLoadFailed", display(loadError, language))}</p> : null}
          {references && hasReferences ? (
            <>
              <p className="break">{t("roleDeleteBlockedBody", target.name, target.id)}</p>
              <ul className="close-task-impacts">
                {references.templateStages.map((item) => (
                  <li key={`${item.templateId}:${item.stageId}`} className="break">
                    {t("roleDeleteTemplateRef", item.templateName, item.position + 1, item.stageName)}
                  </li>
                ))}
                {references.activeTaskStages.map((item) => (
                  <li key={`${item.taskId}:${item.stageId}`} className="break">
                    {t("roleDeleteTaskRef", item.taskTitle, item.position + 1, item.stageName)}
                  </li>
                ))}
              </ul>
              <p className="note warn">{t("roleDeleteBlockedHint")}</p>
            </>
          ) : null}
          {references && !hasReferences ? (
            <>
              <p className="break">{t("roleDeleteConfirmBody", target.name, target.id)}</p>
              <p className="tiny">{t("roleReferencesEmpty")}</p>
            </>
          ) : null}
          {deleteError ? <p className="note bad" role="alert">{display(deleteError, language)}</p> : null}
          <div className="detail-actions">
            <Button type="button" variant="danger" disabled={!canDelete} onClick={() => void confirmDelete()}>
              {busy ? t("deleting") : t("roleDeleteConfirmAction")}
            </Button>
            {loadError ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
                {t("retry")}
              </Button>
            ) : null}
            <Button ref={cancelRef} type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {hasReferences ? t("roleDeleteClose") : t("cancel")}
            </Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
