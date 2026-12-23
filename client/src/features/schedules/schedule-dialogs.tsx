import type { ProjectDto } from "@shared/dto/task";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { projectOptionText } from "@/lib/project-label";
import { api } from "@/lib/api";
import { useTranslator } from "@/lib/language";
import { display, message } from "@/lib/messages";
import type { ImportDialog } from "./schedule-model";
import type { SchedulesWorkspace } from "./use-schedules-workspace";

export function ScheduleDialogs({
  projects, confirm, setConfirm, busy, t, language, commit, selectedRef, load, refreshAfterWrite,
  importing, closeImport, importTrigger, setImporting, confirmImport, onOpenTask, selectionVersion, setSelected,
}: { projects: ProjectDto[] } & SchedulesWorkspace) {
  return (
    <>
      <Dialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }} title={confirm?.action === "delete" ? t("scheduleDeleteTitle") : t("scheduleRunNow")} description={confirm?.action === "delete"
        ? t("scheduleDeleteDescription")
        : t("scheduleRunDescription")}>
        {confirm ? (
          <div className="form-grid">
            <p data-confirm-host>{t("scheduleConfirmHost", confirm.connectionName)}</p>
            <p data-confirm-schedule>{t("scheduleConfirmSchedule", confirm.scheduleName, confirm.scheduleId)}</p>
            <div className="detail-actions">
              <Button type="button" variant="outline" onClick={() => setConfirm(null)}>{t("cancel")}</Button>
              <Button type="button" variant={confirm.action === "delete" ? "danger" : "default"} disabled={busy} onClick={() => {
                const target = confirm;
                void commit(async () => {
                  if (target.action === "delete") {
                    await api.request(`/api/connections/${target.connectionId}/schedules/${target.scheduleId}`, { method: "DELETE" });
                    return;
                  }
                  await api.request(`/api/connections/${target.connectionId}/schedules/${target.scheduleId}/run-once`, { method: "POST", body: "{}" });
                }, message(target.action === "delete" ? "scheduleDeleted" : "scheduleRunTriggered"), async () => {
                  setConfirm(null);
                  if (target.action === "delete") {
                    if (selectedRef.current?.connectionId === target.connectionId && selectedRef.current.id === target.scheduleId) {
                      selectionVersion.current += 1;
                      setSelected(null);
                    }
                    await load(null);
                    return;
                  }
                  await refreshAfterWrite({ connectionId: target.connectionId, id: target.scheduleId });
                });
              }}>{confirm.action === "delete" ? t("confirmCommentDeletion") : t("scheduleConfirmRun")}</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
      <Dialog
        open={importing !== null}
        onOpenChange={(open) => { if (!open && !busy) closeImport(); }}
        onCloseAutoFocus={(event) => {
          const trigger = importTrigger.current;
          if (!trigger) return;
          event.preventDefault();
          trigger.focus();
        }}
        className="import-dialog"
        title={t("scheduleConvert")}
        description={t("scheduleImportDescription")}
      >
        {importing ? (
          <div className="form-grid">
            {importing.phase === "loading" ? <p className="muted">{t("scheduleImportLoading")}</p> : null}
            {importing.error ? <p className="note bad" role="status">{display(importing.error, language)}</p> : null}
            {importing.preview ? <ImportPreview importing={importing} projects={projects} busy={busy} onProject={(projectId) => setImporting((item) => item ? { ...item, projectId } : item)} onTitle={(title) => setImporting((item) => item ? { ...item, title } : item)} onCancel={closeImport} onConfirm={() => void confirmImport()} onOpen={() => { const id = importing.preview?.existingTask?.id; closeImport(); if (id) onOpenTask?.(id); }} /> : importing.phase === "error" ? (
              <div className="detail-actions">
                <Button type="button" variant="outline" onClick={closeImport}>{t("cancel")}</Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

function ImportPreview({
  importing,
  projects,
  busy,
  onProject,
  onTitle,
  onCancel,
  onConfirm,
  onOpen,
}: {
  importing: ImportDialog;
  projects: ProjectDto[];
  busy: boolean;
  onProject: (projectId: string) => void;
  onTitle: (title: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  onOpen: () => void;
}) {
  const preview = importing.preview;
  const t = useTranslator();
  if (!preview) return null;
  const activeProjects = projects.filter((project) => !project.archivedAt);
  const existing = preview.existingTask;
  return (
    <>
      <p className="import-source">{t("scheduleImportHost", preview.source.connectionName, preview.source.connectionId)}</p>
      <p className="import-source">{t("scheduleImportSchedule", preview.source.scheduleName || t("scheduleUntitled"), preview.source.scheduleId)}</p>
      <p className="import-source">{t("scheduleImportRun", preview.source.runId)}</p>
      {existing ? <p className="note" role="status">{t("scheduleImportExists", existing.title, existing.projectName)}</p> : (
        <>
          <label className="field">
            <span className="field-label">{t("project")}</span>
            <Select aria-label={t("scheduleSelectProject")} value={importing.projectId} onChange={(event) => onProject(event.target.value)}>
              <option value="">{t("scheduleChooseProject")}</option>
              {activeProjects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
            </Select>
          </label>
          {activeProjects.length === 0 ? <p className="note">{t("scheduleNoProjects")}</p> : null}
          <label className="field">
            <span className="field-label">{t("title")}</span>
            <input aria-label={t("scheduleTaskTitle")} value={importing.title} onChange={(event) => onTitle(event.target.value)} />
          </label>
          <p className="muted">{t("scheduleImportNoAutoStart")}</p>
        </>
      )}
      {busy ? <p className="note" role="status">{t("scheduleImportCreating")}</p> : null}
      {preview.truncation.truncated ? (
        <p className="note" role="status">{t("scheduleImportTruncated", preview.truncation.originalOutputLength, preview.truncation.savedOutputLength)}</p>
      ) : null}
      <pre className="import-preview">{preview.draft.description}</pre>
      <div className="detail-actions">
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("cancel")}</Button>
        {existing ? <Button type="button" onClick={onOpen}>{t("openTask")}</Button> : (
          <Button type="button" disabled={busy || importing.projectId === "" || importing.title.trim().length === 0 || !preview.previewToken} onClick={onConfirm}>{t("scheduleConfirmCreate")}</Button>
        )}
      </div>
    </>
  );
}
