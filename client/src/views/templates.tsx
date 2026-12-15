import { useEffect, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { TemplateTaskMigrationPlan, WorkflowTemplateDto } from "@shared/dto/workflow";
import type { TemplateImportPreview } from "@shared/template-share";
import { rejectHardLimit } from "@shared/reject-policy";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api";
import { useLanguage, useTranslator } from "@/lib/language";
import { errorText, stageKindLabel } from "@/lib/labels";
import { display, message, type DisplayText } from "@/lib/messages";
import { TemplateAuditPanel } from "./template-audit-panel";
import { TemplateBatchMigrationDialog } from "./template-batch-migration";
import { clearRejectedCatalog, templateSaveDecision, upsertTemplate } from "./template-catalog";
import { ExportTemplateDialog, ImportTemplateDialog } from "./template-share-dialogs";
import { DeleteTemplateDialog } from "./templates/delete-dialog";
import { blankEditor, fromImport, fromTemplate } from "./templates/draft";
import { TemplateForm } from "./templates/template-form";
import { ARCHIVE_OPTIONS, type EditorState } from "./templates/types";

export function Templates({ connections, onChanged }: { connections: ConnectionDto[]; onChanged?: (deletedTemplateId?: string) => void }) {
  const language = useLanguage(), t = useTranslator();
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = templates.find((item) => item.id === selectedId) ?? templates[0];
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [error, setError] = useState<DisplayText | null>(null);
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef(0);
  const draftRef = useRef(0);
  const listTicket = useRef(0);
  const [dialog, setDialog] = useState<"import" | { exportId: string } | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; name: string; fromEditor: boolean } | null>(null);
  const deleteTrigger = useRef<HTMLElement | null>(null);
  const [migrationPlan, setMigrationPlan] = useState<TemplateTaskMigrationPlan | null>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const exportButton = useRef<HTMLButtonElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const beforeImport = useRef<{ editor: EditorState | null; error: DisplayText | null } | null>(null);
  const focusImportAfterCancel = useRef(false);

  function updateEditor(next: EditorState | null | ((current: EditorState | null) => EditorState | null)) {
    draftRef.current += 1;
    setEditor(next);
  }

  function selectEditor(next: EditorState | null) {
    beforeImport.current = null;
    sessionRef.current += 1;
    draftRef.current += 1;
    setEditor(next);
  }

  function reviewImport(preview: TemplateImportPreview) {
    selectEditor(fromImport(preview));
    beforeImport.current = { editor, error };
    setError(null);
    setDialog(null);
  }

  function cancelEditor() {
    const previous = beforeImport.current;
    focusImportAfterCancel.current = Boolean(previous);
    selectEditor(previous?.editor ?? null);
    setError(previous?.error ?? null);
  }

  async function load(selectId?: string) {
    const ticket = ++listTicket.current;
    const payload = await api.request<{ templates: WorkflowTemplateDto[] }>("/api/templates");
    if (ticket !== listTicket.current) return payload.templates;
    setTemplates(payload.templates);
    if (selectId) {
      const found = payload.templates.find((item) => item.id === selectId);
      if (found) { setSelectedId(found.id); selectEditor(null); }
    }
    return payload.templates;
  }

  useEffect(() => {
    load().catch((err: unknown) => setError(errorText(err)));
  }, []);

  useEffect(() => {
    if (!focusImportAfterCancel.current) return;
    focusImportAfterCancel.current = false;
    importButton.current?.focus();
  }, [editor]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError) setError(errorText(err));
      else if (err instanceof Error && err.message) setError(err.message);
      else setError(message("actionFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function offerMigration(templateId: string) {
    try {
      const plan = await api.request<{ migration?: TemplateTaskMigrationPlan }>(`/api/templates/${templateId}/task-migration/preview`, { method: "POST", body: "{}" });
      const results = plan.migration?.results;
      if (!Array.isArray(results)) {
        notify(message("templateSavedMigrationUnchecked"));
        return;
      }
      if (results.some((item) => item.outcome === "migrated" || item.outcome === "skipped")) {
        setMigrationPlan(plan.migration ?? null);
        return;
      }
      notify(message("templateSaved"));
    } catch {
      notify(message("templateSavedMigrationUnchecked"));
    }
  }

  return (
    <div className="stack page-wrap wide">
      <header className="page-head">
        <div>
          <h2>{t("workflowTemplates")}</h2>
        </div>
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
            const seeded = await api.request<{ template: WorkflowTemplateDto }>("/api/templates/seed-defaults", { method: "POST", body: "{}" });
            onChanged?.();
            await load(seeded.template.id);
            notify(message("standardTemplateReady"));
          })}>{t("templateSeedStandard")}</Button>
          <Button ref={importButton} type="button" variant="outline" disabled={busy || Boolean(editor?.importReview)} onClick={() => setDialog("import")}>{t("templateImport")}</Button>
          <Button type="button" disabled={busy} onClick={() => selectEditor(blankEditor())}>{t("templateNew")}</Button>
        </div>
      </header>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div className="master">
        <section className="panel">
          <h3 id="template-list-heading" tabIndex={-1}>{t("templateListHeading")}</h3>
          {templates.length === 0 ? <p className="tiny">{editor ? t("templateEmptyEditing") : t("templateEmptyIdle")}</p> : templates.map((item) => (
            <button key={item.id} type="button" className="row-link" data-active={(editor ? editor.id : selected?.id) === item.id} onClick={() => { setSelectedId(item.id); selectEditor(null); setError(null); }}>
              <div className="row-title">{item.name}</div>
              <div className="tiny">{t("stageCount", item.stages.length)}</div>
            </button>
          ))}
        </section>
        <section className="panel">
          {editor ? (
            <TemplateForm
              key={`${editor.id ?? "draft"}:${sessionRef.current}`}
              editor={editor}
              connections={connections}
              busy={busy}
              duplicateName={templates.some((item) => item.name === editor.name.trim())}
              reviewHeading={reviewHeading}
              onChange={updateEditor}
              onChanged={onChanged}
              onSave={(body) => void run(async () => {
                const snapshot = editor;
                const request = { session: sessionRef.current, draft: draftRef.current, templateId: snapshot.id };
                try {
                  const saved = snapshot.id
                    ? await api.request<{ template: WorkflowTemplateDto }>(`/api/templates/${snapshot.id}`, { method: "PATCH", body: JSON.stringify(body) })
                    : await api.request<{ template: WorkflowTemplateDto }>("/api/templates", { method: "POST", body: JSON.stringify(body) });
                  setTemplates((current) => upsertTemplate(current, saved.template));
                  onChanged?.();
                  if (sessionRef.current === request.session) {
                    beforeImport.current = null;
                    setSelectedId(saved.template.id);
                  }
                  setEditor((current) => {
                    const decision = templateSaveDecision(current, sessionRef.current, draftRef.current, request);
                    if (decision === "reset") return null;
                    if (decision === "adopt-created-id" && current) return { ...current, id: saved.template.id, importReview: undefined };
                    return current;
                  });
                  if (!snapshot.id || snapshot.importReview) notify(snapshot.importReview ? message("templateImported") : message("templateCreated"));
                  else await offerMigration(saved.template.id);
                } catch (err) {
                  if (snapshot.importReview && sessionRef.current !== request.session) {
                    notify(errorText(err));
                    return;
                  }
                  const sameDraft = sessionRef.current === request.session && draftRef.current === request.draft;
                  if (err instanceof ApiError && err.code === "bad_catalog_connection" && sameDraft) {
                    draftRef.current += 1;
                    setEditor((current) => current && current.id === snapshot.id && current.catalogConnectionId ? clearRejectedCatalog(current) : current);
                  }
                  throw err;
                }
              })}
              onCancel={cancelEditor}
              onCopy={() => selectEditor({
                ...editor,
                id: null,
                name: t("templateCopyName", editor.name).slice(0, 80),
                stages: editor.stages.map((stage) => ({ ...stage, sourceStageId: null })),
              })}
              onDelete={(event) => {
                if (!editor.id) { selectEditor(null); return; }
                deleteTrigger.current = event.currentTarget;
                setDeleting({ id: editor.id, name: editor.name, fromEditor: true });
              }}
            />
          ) : selected ? <div className="section">
            <div className="pool-head"><strong className="break">{selected.name}</strong><div className="detail-actions">
              <Button ref={exportButton} type="button" size="sm" variant="outline" onClick={() => setDialog({ exportId: selected.id })}>{t("templateExport")}</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => selectEditor(fromTemplate(selected))}>{t("templateEdit")}</Button>
              <Button type="button" size="sm" variant="quiet-danger" onClick={(event) => {
                deleteTrigger.current = event.currentTarget;
                setDeleting({ id: selected.id, name: selected.name, fromEditor: false });
              }}>{t("templateDelete")}</Button>
            </div></div>
            <p className="muted">{selected.description || t("templateNoDescription")}</p>
            <p>{t("sendBackThresholdSummary", selected.maxRejects, rejectHardLimit(selected.maxRejects))}</p>
            <div>
              <strong>{t("sendBackGuidance")}</strong>
              <p className="break muted">{selected.rejectLimitPrompt || t("sendBackDefaultGuidance")}</p>
            </div>
            <p className="tiny">{ARCHIVE_OPTIONS.filter(({ key }) => selected[key]).map(({ label }) => t(label)).join(" · ") || t("templateArchiveOff")}</p>
            <p className="tiny">{t("stageAgentReuseStatus", t(selected.reuseStageAgent ? "stageAgentReuseOn" : "stageAgentReuseOff"))}</p>
            <h3>{t("templateStagesHeading", selected.stages.length)}</h3>
            {selected.stages.map((stage) => <div className="plain-row" key={stage.id}><strong>{stage.position + 1}. {stage.name}</strong><span className="tiny">{stageKindLabel(stage.kind, language)}</span></div>)}
            <TemplateAuditPanel templateId={selected.id} language={language} />
          </div> : <div className="empty"><h2>{t("templateChooseOrCreate")}</h2></div>}
        </section>
      </div>
      {dialog === "import" ? <ImportTemplateDialog onClose={() => setDialog(null)} onPreview={reviewImport} onImported={(template) => { setTemplates((current) => upsertTemplate(current, template)); onChanged?.(); setSelectedId(template.id); void offerMigration(template.id); }} onCloseAutoFocus={(event) => {
        event.preventDefault();
        (reviewHeading.current ?? importButton.current)?.focus();
      }} /> : dialog ? <ExportTemplateDialog id={dialog.exportId} onClose={() => setDialog(null)} onCloseAutoFocus={(event) => {
        event.preventDefault();
        exportButton.current?.focus();
      }} /> : null}
      <DeleteTemplateDialog
        target={deleting}
        triggerRef={deleteTrigger}
        onClose={() => setDeleting(null)}
        onDeleted={async () => {
          const target = deleting;
          if (!target) return;
          listTicket.current += 1;
          setDeleting(null);
          setTemplates((current) => current.filter((item) => item.id !== target.id));
          setSelectedId((current) => current === target.id ? null : current);
          if (target.fromEditor) selectEditor(null);
          onChanged?.(target.id);
          notify(message("templateDeleted"));
          const remaining = await load();
          setSelectedId((current) => remaining.some((item) => item.id === current) ? current : remaining[0]?.id ?? null);
        }}
      />
      {migrationPlan ? <TemplateBatchMigrationDialog templateId={migrationPlan.templateId} plan={migrationPlan} language={language} onClose={() => setMigrationPlan(null)} /> : null}
    </div>
  );
}
