import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionDto } from "@shared/dto/connection";
import type { PromptTemplateDto } from "@shared/dto/prompt-template";
import { effectiveStagePromptLength } from "@shared/stage-prompt";
import type { RoleDto } from "@shared/dto/role";
import type { ProjectDto } from "@shared/dto/task";
import type { TemplateTaskMigrationPlan, WorkflowTemplateDto } from "@shared/dto/workflow";
import { DEFAULT_HOST_WEIGHT, type ResourcePoolDto, type SchedulingSettingsDto } from "@shared/resource-pools";
import { analyzeTemplatePrompts, type TemplatePromptCheck } from "@shared/template-prompt-lint";
import type { TemplateImportPreview, TemplateImportRoleMatch } from "@shared/template-share";
import { rejectHardLimit } from "@shared/reject-policy";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { TemplatesHeader } from "@/features/prompt-templates/templates-header";
import { listPromptTemplates, sharedPromptLabel } from "@/features/prompt-templates/prompt-api";
import type { TemplatesTab } from "@/lib/page-route";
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
import { PromptCheckPanel } from "./templates/prompt-check-panel";
import { TemplateForm } from "./templates/template-form";
import { ARCHIVE_OPTIONS, type EditorState } from "./templates/types";

export function Templates({ connections, projects = [], onChanged, onTab }: { connections: ConnectionDto[]; projects?: ProjectDto[]; onChanged?: (deletedTemplateId?: string) => void; onTab?: (tab: TemplatesTab) => void }) {
  const language = useLanguage(), t = useTranslator();
  const [templates, setTemplates] = useState<WorkflowTemplateDto[]>([]);
  const [roles, setRoles] = useState<RoleDto[]>([]);
  const [prompts, setPrompts] = useState<PromptTemplateDto[]>([]);
  const [resourcePools, setResourcePools] = useState<ResourcePoolDto[]>([]);
  const [resourcePoolsLoaded, setResourcePoolsLoaded] = useState(false);
  const [resourcePoolsError, setResourcePoolsError] = useState<DisplayText | null>(null);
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
  const [savedCheck, setSavedCheck] = useState<{ templateId: string; updatedAt: string; check: TemplatePromptCheck; seq: number; autoOpen: boolean } | null>(null);
  const [initialStagePosition, setInitialStagePosition] = useState<number | null>(null);
  const savedCheckSeq = useRef(0);
  const importButton = useRef<HTMLButtonElement>(null);
  const exportButton = useRef<HTMLButtonElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const beforeImport = useRef<{ editor: EditorState | null; error: DisplayText | null } | null>(null);
  const focusImportAfterCancel = useRef(false);

  function updateEditor(next: EditorState | null | ((current: EditorState | null) => EditorState | null)) {
    draftRef.current += 1;
    setEditor(next);
  }

  const selectEditor = useCallback((next: EditorState | null, stagePosition: number | null = null) => {
    beforeImport.current = null;
    sessionRef.current += 1;
    draftRef.current += 1;
    setInitialStagePosition(stagePosition);
    setEditor(next);
  }, []);

  function reviewImport(preview: TemplateImportPreview & { roleMatches?: TemplateImportRoleMatch[] }) {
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

  const load = useCallback(async (selectId?: string) => {
    const ticket = ++listTicket.current;
    const payload = await api.request<{ templates: WorkflowTemplateDto[] }>("/api/templates");
    if (ticket !== listTicket.current) return payload.templates;
    setTemplates(payload.templates);
    setSavedCheck(null);
    if (selectId) {
      const found = payload.templates.find((item) => item.id === selectId);
      if (found) { setSelectedId(found.id); selectEditor(null); }
    }
    return payload.templates;
  }, [selectEditor]);

  useEffect(() => {
    load().catch((err: unknown) => setError(errorText(err)));
    api.request<{ roles: RoleDto[] }>("/api/roles")
      .then((payload) => { if (Array.isArray(payload.roles)) setRoles(payload.roles); })
      .catch(() => undefined);
    api.request<SchedulingSettingsDto>("/api/settings/scheduling")
      .then((payload) => {
        if (Array.isArray(payload.resourcePools)) setResourcePools(payload.resourcePools);
        setResourcePoolsLoaded(true);
        setResourcePoolsError(null);
      })
      .catch((err: unknown) => {
        setResourcePoolsLoaded(false);
        setResourcePoolsError(errorText(err));
      });
  }, [load]);

  useEffect(() => {
    let active = true;
    listPromptTemplates().then((items) => { if (active && Array.isArray(items)) setPrompts(items); }, (err: unknown) => { if (active && onTab) setError(errorText(err)); });
    return () => { active = false; };
  }, [onTab]);

  const promptById = useMemo(() => new Map(prompts.map((item) => [item.id, item])), [prompts]);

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

  async function offerMigration(templateId: string, updatedAt: string, promptCheck?: TemplatePromptCheck) {
    const warnings = promptCheck?.summary.hasIssues ? promptCheck.summary.totalIssues : 0;
    const recordSavedCheck = (autoOpen: boolean) => {
      if (promptCheck) {
        setSavedCheck({ templateId, updatedAt, check: promptCheck, seq: ++savedCheckSeq.current, autoOpen });
      } else {
        setSavedCheck((current) => current?.templateId === templateId ? null : current);
      }
    };
    try {
      const plan = await api.request<{ migration?: TemplateTaskMigrationPlan }>(`/api/templates/${templateId}/task-migration/preview`, { method: "POST", body: "{}" });
      const results = plan.migration?.results;
      if (!Array.isArray(results)) {
        if (warnings > 0 && promptCheck) {
          recordSavedCheck(true);
          notify(message("templateSavedMigrationUncheckedWithWarnings", warnings));
        } else {
          recordSavedCheck(false);
          notify(message("templateSavedMigrationUnchecked"));
        }
        return;
      }
      if (results.some((item) => item.outcome === "migrated" || item.outcome === "skipped")) {
        recordSavedCheck(false);
        setMigrationPlan(plan.migration ?? null);
        return;
      }
      if (warnings > 0 && promptCheck) {
        recordSavedCheck(true);
        notify(message("templateSavedWithWarnings", warnings));
      } else {
        recordSavedCheck(false);
        notify(message("templateSaved"));
      }
    } catch {
      if (warnings > 0 && promptCheck) {
        recordSavedCheck(true);
        notify(message("templateSavedMigrationUncheckedWithWarnings", warnings));
      } else {
        recordSavedCheck(false);
        notify(message("templateSavedMigrationUnchecked"));
      }
    }
  }

  const savedCheckForSelected =
    selected && savedCheck?.templateId === selected.id && savedCheck.updatedAt === selected.updatedAt
      ? savedCheck
      : null;

  const selectedPromptCheck = useMemo(() => {
    if (!selected) return null;
    if (savedCheckForSelected) return savedCheckForSelected.check;
    return analyzeTemplatePrompts(
      {
        id: selected.id,
        name: selected.name,
        stages: selected.stages.map((s) => {
          const shared = s.sharedPromptId ? promptById.get(s.sharedPromptId) : undefined;
          return { position: s.position, name: s.name, promptTemplate: s.promptTemplate,
            ...(shared ? { effectivePromptLength: effectiveStagePromptLength(shared.content, s.promptTemplate) } : {}) };
        }),
      },
      templates
        .filter((item) => item.id !== selected.id)
        .map((item) => ({
          id: item.id,
          name: item.name,
          stages: item.stages.map((s) => ({
            position: s.position,
            name: s.name,
            promptTemplate: s.promptTemplate,
          })),
        })),
    );
  }, [selected, savedCheckForSelected, templates, promptById]);

  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  return (
    <div className="stack page-wrap wide">
      <TemplatesHeader tab="workflows" onTab={onTab}>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run(async () => {
            const seeded = await api.request<{ template: WorkflowTemplateDto }>("/api/templates/seed-defaults", { method: "POST", body: "{}" });
            onChanged?.();
            await load(seeded.template.id);
            notify(message("standardTemplateReady"));
          })}>{t("templateSeedStandard")}</Button>
          <Button ref={importButton} type="button" variant="outline" disabled={busy || Boolean(editor?.importReview)} onClick={() => setDialog("import")}>{t("templateImport")}</Button>
          <Button type="button" disabled={busy} onClick={() => selectEditor(blankEditor())}>{t("templateNew")}</Button>
      </TemplatesHeader>
      {error ? <p ref={errorRef} className="note bad" role="alert">{display(error, language)}</p> : null}
      <div className="master">
        <section className="panel">
          <h3 id="template-list-heading" tabIndex={-1}>{t("templateListHeading")}</h3>
          {templates.length === 0 ? <p className="tiny">{editor ? t("templateEmptyEditing") : t("templateEmptyIdle")}</p> : templates.map((item) => (
            <button key={item.id} type="button" className="row-link" data-active={(editor ? editor.id : selected?.id) === item.id} onClick={() => { setSavedCheck(null); setSelectedId(item.id); selectEditor(null); setError(null); }}>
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
              templates={templates}
              connections={connections}
              roles={roles}
              prompts={prompts}
              projects={projects}
              resourcePools={resourcePools}
              resourcePoolsLoaded={resourcePoolsLoaded}
              resourcePoolsError={resourcePoolsError}
              busy={busy}
              duplicateName={templates.some((item) => item.name === editor.name.trim())}
              reviewHeading={reviewHeading}
              initialStagePosition={initialStagePosition}
              onChange={updateEditor}
              onChanged={onChanged}
              onSave={(body) => void run(async () => {
                const snapshot = editor;
                const request = { session: sessionRef.current, draft: draftRef.current, templateId: snapshot.id };
                try {
                  const saved = snapshot.id
                    ? await api.request<{ template: WorkflowTemplateDto; promptCheck?: TemplatePromptCheck }>(`/api/templates/${snapshot.id}`, { method: "PATCH", body: JSON.stringify({ ...body, version: snapshot.version }) })
                    : await api.request<{ template: WorkflowTemplateDto; promptCheck?: TemplatePromptCheck }>("/api/templates", { method: "POST", body: JSON.stringify(body) });
                  setTemplates((current) => upsertTemplate(current, saved.template));
                  onChanged?.();
                  if (sessionRef.current === request.session) {
                    beforeImport.current = null;
                    setSelectedId(saved.template.id);
                  }
                  setEditor((current) => {
                    const decision = templateSaveDecision(current, sessionRef.current, draftRef.current, request);
                    if (decision === "reset") return null;
                    if (decision === "adopt-created-id" && current) {
                      return { ...current, id: saved.template.id, version: saved.template.version, importReview: undefined };
                    }
                    if (current && sessionRef.current === request.session && current.id === saved.template.id && current.version === snapshot.version) {
                      return { ...current, version: saved.template.version };
                    }
                    return current;
                  });
                  if (!snapshot.id || snapshot.importReview) {
                    const warnings = saved.promptCheck?.summary.hasIssues ? saved.promptCheck.summary.totalIssues : 0;
                    if (saved.promptCheck) {
                      setSavedCheck({
                        templateId: saved.template.id,
                        updatedAt: saved.template.updatedAt,
                        check: saved.promptCheck,
                        seq: ++savedCheckSeq.current,
                        autoOpen: warnings > 0,
                      });
                    } else {
                      setSavedCheck((current) => current?.templateId === saved.template.id ? null : current);
                    }
                    if (warnings > 0) {
                      notify(snapshot.importReview
                        ? message("templateImportedWithWarnings", warnings)
                        : message("templateCreatedWithWarnings", warnings));
                    } else {
                      notify(snapshot.importReview ? message("templateImported") : message("templateCreated"));
                    }
                  } else {
                    if (saved.promptCheck) {
                      setSavedCheck({
                        templateId: saved.template.id,
                        updatedAt: saved.template.updatedAt,
                        check: saved.promptCheck,
                        seq: ++savedCheckSeq.current,
                        autoOpen: false,
                      });
                    } else {
                      setSavedCheck((current) => current?.templateId === saved.template.id ? null : current);
                    }
                    await offerMigration(saved.template.id, saved.template.updatedAt, saved.promptCheck);
                  }
                } catch (err) {
                  if (snapshot.importReview && sessionRef.current !== request.session) {
                    notify(errorText(err));
                    return;
                  }
                  if (err instanceof ApiError && err.status === 409) {
                    void load().catch(() => undefined);
                    onChanged?.();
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
                version: null,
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
              <Button ref={exportButton} type="button" size="sm" variant="outline" disabled={selected.stages.some((stage) => stage.sharedPromptId)} onClick={() => setDialog({ exportId: selected.id })}>{t("templateExport")}</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => selectEditor(fromTemplate(selected))}>{t("templateEdit")}</Button>
              <Button type="button" size="sm" variant="quiet-danger" onClick={(event) => {
                deleteTrigger.current = event.currentTarget;
                setDeleting({ id: selected.id, name: selected.name, fromEditor: false });
              }}>{t("templateDelete")}</Button>
            </div></div>
            {selected.stages.some((stage) => stage.sharedPromptId) ? <p className="tiny">{t("templateExportSharedPromptBlocked")}</p> : null}
            <p className="muted">{selected.description || t("templateNoDescription")}</p>
            <p>{t("sendBackThresholdSummary", selected.maxRejects, rejectHardLimit(selected.maxRejects))}</p>
            <div>
              <strong>{t("sendBackGuidance")}</strong>
              <p className="break muted">{selected.rejectLimitPrompt || t("sendBackDefaultGuidance")}</p>
            </div>
            <p className="tiny">{ARCHIVE_OPTIONS.filter(({ key }) => selected[key]).map(({ label }) => t(label)).join(" · ") || t("templateArchiveOff")}</p>
            <p className="tiny">{t("stageAgentReuseStatus", t(selected.reuseStageAgent ? "stageAgentReuseOn" : "stageAgentReuseOff"))}</p>
            <h3>{t("templateStagesHeading", selected.stages.length)}</h3>
            {selected.stages.map((stage) => (
              <div className="plain-row" key={stage.id}>
                <strong>{stage.position + 1}. {stage.name}</strong>
                <span className="tiny">
                  {[
                    stageKindLabel(stage.kind, language),
                    stage.kind === "agent" && stage.roleId ? t("stageRoleMeta", stage.roleName || t("roleDeletedLabel")) : null,
                    stage.kind === "agent" && stage.sharedPromptId ? t("stageSharedPromptMeta", sharedPromptLabel(stage, t)) : null,
                    stage.kind === "agent" && stage.hostWeight != null && stage.hostWeight !== DEFAULT_HOST_WEIGHT
                      ? t("templateStageWeightTag", stage.hostWeight)
                      : null,
                    stage.kind === "agent" && stage.resourceClaims.length > 0
                      ? t("templateStageClaimsTag", stage.resourceClaims.length)
                      : null,
                  ].filter(Boolean).join(" · ")}
                </span>
              </div>
            ))}
            {selectedPromptCheck ? (
              <PromptCheckPanel
                key={savedCheckForSelected ? `saved:${selected.id}:${savedCheckForSelected.seq}` : `browse:${selected.id}`}
                check={selectedPromptCheck}
                defaultOpen={savedCheckForSelected ? savedCheckForSelected.autoOpen : false}
                onJumpToStage={(position) => {
                  setSavedCheck(null);
                  selectEditor(fromTemplate(selected), position);
                }}
              />
            ) : null}
            <TemplateAuditPanel templateId={selected.id} language={language} />
          </div> : <div className="empty"><h2>{t("templateChooseOrCreate")}</h2></div>}
        </section>
      </div>
      {dialog === "import" ? <ImportTemplateDialog onClose={() => setDialog(null)} onPreview={reviewImport} onConflictRefresh={() => {
        void load().catch(() => undefined);
        onChanged?.();
      }} onImported={(template, promptCheck) => {
        setTemplates((current) => upsertTemplate(current, template));
        onChanged?.();
        setSelectedId(template.id);
        if (promptCheck) {
          setSavedCheck({
            templateId: template.id,
            updatedAt: template.updatedAt,
            check: promptCheck,
            seq: ++savedCheckSeq.current,
            autoOpen: false,
          });
        } else {
          setSavedCheck((current) => current?.templateId === template.id ? null : current);
        }
        void offerMigration(template.id, template.updatedAt, promptCheck);
      }} onCloseAutoFocus={(event) => {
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
          setSavedCheck(null);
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
