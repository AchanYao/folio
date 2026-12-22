import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { errorText } from "@/lib/labels";
import { display, type DisplayText } from "@/lib/messages";
import type { TemplateReferencePreview } from "./types";

export function DeleteTemplateDialog({
  target,
  triggerRef,
  onClose,
  onDeleted,
}: {
  target: { id: string; name: string; fromEditor: boolean } | null;
  triggerRef: { current: HTMLElement | null };
  onClose: () => void;
  onDeleted: () => Promise<void>;
}) {
  const language = useLanguage(), t = useTranslator();
  const [preview, setPreview] = useState<TemplateReferencePreview | null>(null);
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
    setPreview(null);
    setLoadError(null);
    setDeleteError(null);
    setBusy(false);
    deletedRef.current = false;
    api.request<TemplateReferencePreview>(`/api/templates/${targetId}/references`).then(
      (data) => { if (!cancelled) setPreview(data); },
      (err: unknown) => { if (!cancelled) setLoadError(errorText(err)); },
    );
    return () => { cancelled = true; };
  }, [targetId, attempt]);
  const references = preview?.references;
  const unreferenced = references != null
    && references.projectDefaults.length === 0
    && references.eventSourceDefaults.length === 0
    && references.eventSourceRoutingRules.length === 0
    && references.unboundPreferenceTaskCount === 0
    && references.boundTaskCount === 0;
  async function confirmDelete() {
    if (!target || busy || !preview) return;
    setBusy(true);
    setDeleteError(null);
    try {
      await api.request(`/api/templates/${target.id}`, { method: "DELETE" });
      deletedRef.current = true;
      await onDeleted();
    } catch (err) {
      setDeleteError(errorText(err));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={t("templateDelete")}
      description={t("templateDeleteDescription")}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (deletedRef.current) {
          document.getElementById("template-list-heading")?.focus();
          return;
        }
        const trigger = triggerRef.current;
        if (trigger?.isConnected) trigger.focus();
      }}
    >
      {target ? (
        <div className="stack">
          <p className="break">{t("templateDeleteBody", target.name, target.id)}</p>
          {!preview && !loadError ? <p>{t("templateDeleteLoading")}</p> : null}
          {loadError ? <p className="note bad">{t("templateDeleteLoadFailed", display(loadError, language))}</p> : null}
          {unreferenced ? <p>{t("templateDeleteUnreferenced")}</p> : null}
          {references && !unreferenced ? (
            <ul className="close-task-impacts">
              {references.projectDefaults.map((item) => <li key={item.id} className="break">{t("templateDeleteClearProject", item.name)}</li>)}
              {references.eventSourceDefaults.map((item) => <li key={item.id} className="break">{t("templateDeleteClearSource", item.name)}</li>)}
              {references.eventSourceRoutingRules.map((item) => (
                <li key={item.id} className="break">{t("templateDeleteRemoveRules", item.name, item.matchedRulesCount)}</li>
              ))}
              {references.unboundPreferenceTaskCount > 0 ? <li>{t("templateDeleteUnboundTasks", references.unboundPreferenceTaskCount)}</li> : null}
              {references.boundTaskCount > 0 ? <li>{t("templateDeleteBoundTasks", references.boundTaskCount)}</li> : null}
            </ul>
          ) : null}
          {deleteError ? <p className="note bad">{display(deleteError, language)}</p> : null}
          <div className="detail-actions">
            <Button type="button" variant="danger" disabled={busy || !preview} onClick={() => void confirmDelete()}>{busy ? t("deleting") : t("templateConfirmDelete")}</Button>
            {loadError ? <Button type="button" variant="outline" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>{t("retry")}</Button> : null}
            <Button ref={cancelRef} type="button" variant="ghost" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}
