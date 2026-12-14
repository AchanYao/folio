import { notify } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { GripVertical } from "lucide-react";
import type { ConnectionDto, ModelCandidate, StageKind, TemplateTaskMigrationPlan, WorkflowStageDto, WorkflowTemplateDto } from "@shared/types";
import { MAX_REJECT_LIMIT_PROMPT, rejectHardLimit } from "@shared/reject-policy";
import type { PortableStage, RebindHints, TemplateImportPreview } from "@shared/template-share";
import { isolationGroupKey, isolationRoles, normalizeIsolation } from "@shared/workspace-isolation";
import { concurrencyKeyError } from "@shared/stage-concurrency";
import { isStageTimeoutSeconds } from "@shared/stage-timeout";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { workflowTemplateDocsUrl, type WorkflowDocsSection } from "@/lib/docs";
import { locateModel, modelChoices, type ModelCatalog } from "@/lib/model-catalog";
import { dropEdge, reorderList, useListReorder } from "@/lib/reorder";
import { errorText, stageKindLabel } from "@/lib/labels";
import { display, message, translate, type DisplayText, type Language, type LocalizedText, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import {
  catalogConnectionPatch,
  clearRejectedCatalog,
  knownCatalogConnectionId,
  templateSaveDecision,
  stageCatalogConnectionId,
  upsertTemplate,
} from "./template-catalog";
import { ExportTemplateDialog, ImportTemplateDialog } from "./template-share-dialogs";
import { TemplateAuditPanel } from "./template-audit-panel";
import { TemplateBatchMigrationDialog } from "./template-batch-migration";

type Catalog = ModelCatalog & {
  workspaces: Array<{ id?: string; cwd: string; title: string | null }>;
  projects?: CatalogProject[];
  fetchedAt?: string;
  source?: "live" | "snapshot";
};

type CandidateDraft = { key: string; provider: string; modeId: string; thinkingOptionId: string };

type DelayMode = "relative" | "absolute" | "daily";

type StageDraft = {
  key: string;
  sourceStageId: string | null;
  name: string;
  kind: StageKind;
  promptTemplate: string;
  connectionId: string;
  cwd: string;
  isolateWorkspace: boolean;
  autoAdvance: boolean;
  allowAgentEditTask: boolean;
  allowAgentSpawnTasks: boolean;
  allowAgentEditFutureStages: boolean;
  allowAgentSubmitSetupProposal: boolean;
  defaultRejectKey: string | null;
  candidates: CandidateDraft[];
  delayMode: DelayMode;
  delayAmount: string;
  delayUnit: "seconds" | "minutes" | "hours" | "days";
  waitUntil: string;
  waitUntilOriginal: string;
  waitUntilEdited: boolean;
  waitUntilTime: string;
  waitTimezone: string;
  timeoutAmount: string;
  timeoutUnit: "seconds" | "minutes" | "hours" | "days";
  timeoutEscalation: "inbox" | "inbox_and_notify";
  maxConcurrency: string;
  concurrencyKey: string;
};

type ArchivePolicy = Pick<WorkflowTemplateDto, "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete">;
type ImportReviewStage = { rebindHints?: RebindHints; isolationReduced: boolean };
type EditorState = ArchivePolicy & Pick<WorkflowTemplateDto, "reuseStageAgent"> & {
  id: string | null; name: string; description: string; maxRejects: string; rejectLimitPrompt: string;
  catalogConnectionId: string; stages: StageDraft[]; importReview?: Map<string, ImportReviewStage>;
};

const ARCHIVE_OPTIONS = [
  { key: "archiveAgentOnStageDeliver", label: "templateArchiveAgent", hint: "templateArchiveAgentHint" },
  { key: "archiveWorkspaceOnWorkflowComplete", label: "templateArchiveWorkspace", hint: "templateArchiveWorkspaceHint" },
] as const;

const DOC_LINK_TEXT = {
  "send-back": "templateSendBackDocs",
  "auto-archive": "templateArchiveDocs",
  "reuse-stage-agent": "templateReuseDocs",
  "workspace-isolation": "templateWorkspaceDocs",
  delay: "templateDelayDocs",
} as const;

function TemplateDocsLink({ language, section }: { language: Language; section?: WorkflowDocsSection }) {
  return (
    <a className="tiny whitespace-nowrap underline underline-offset-2" lang={language} href={workflowTemplateDocsUrl(language, section)} target="_blank" rel="noopener noreferrer">
      {translate(language, section ? DOC_LINK_TEXT[section] : "templateRulesDocs")} <span aria-hidden="true">↗</span>
    </a>
  );
}

function PolicyOption({ id, label, checked, onChange, hint, interaction, language, section }: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  hint: string;
  interaction?: string;
  language: Language;
  section: WorkflowDocsSection;
}) {
  return (
    <div className="min-w-0" lang={language}>
      <label className="template-archive-option">
        <input type="checkbox" checked={checked} aria-labelledby={`${id}-label`} aria-describedby={checked ? `${id}-hint` : undefined}
          onChange={(event) => onChange(event.target.checked)} />
        <span id={`${id}-label`}>{label}</span>
      </label>
      {checked ? <small id={`${id}-hint`} className="tiny block ps-5">
        {hint}{interaction ? ` ${interaction}` : null}{" "}<TemplateDocsLink language={language} section={section} />
      </small> : null}
    </div>
  );
}

let draftSeq = 0;
function nextKey(): string {
  draftSeq += 1;
  return `stg_${draftSeq}`;
}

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

type TemplateReferencePreview = {
  template: { id: string; name: string };
  references: {
    projectDefaults: Array<{ id: string; name: string }>;
    eventSourceDefaults: Array<{ id: string; name: string }>;
    eventSourceRoutingRules: Array<{ id: string; name: string; matchedRulesCount: number }>;
    unboundPreferenceTaskCount: number;
    boundTaskCount: number;
  };
};

function DeleteTemplateDialog({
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
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setPreview(null);
    setLoadError(null);
    setDeleteError(null);
    setBusy(false);
    deletedRef.current = false;
    api.request<TemplateReferencePreview>(`/api/templates/${target.id}/references`).then(
      (data) => { if (!cancelled) setPreview(data); },
      (err: unknown) => { if (!cancelled) setLoadError(errorText(err)); },
    );
    return () => { cancelled = true; };
  }, [target?.id, attempt]);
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

function TemplateForm({
  editor,
  connections,
  busy,
  duplicateName,
  reviewHeading,
  onChange,
  onChanged,
  onSave,
  onCancel,
  onCopy,
  onDelete,
}: {
  editor: EditorState;
  connections: ConnectionDto[];
  busy: boolean;
  duplicateName: boolean;
  reviewHeading: React.RefObject<HTMLHeadingElement | null>;
  onChange: (next: EditorState | null | ((current: EditorState | null) => EditorState | null)) => void;
  onChanged?: () => void;
  onSave: (body: ReturnType<typeof serialize>) => void;
  onCancel: () => void;
  onCopy: () => void;
  onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const language = useLanguage(), t = useTranslator();
  const [stageKey, setStageKey] = useState(editor.stages[0]?.key);
  const [invalidKey, setInvalidKey] = useState<string>();
  const [validationError, setValidationError] = useState<DisplayText | { key: "sendBackInvalidThreshold" | "sendBackGuidanceTooLong" } | null>(null);
  const [liveCatalogs, setLiveCatalogs] = useState<Record<string, Catalog>>({});
  const [catalogError, setCatalogError] = useState<{ id: string; message: DisplayText } | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const catalogTicket = useRef(0);
  const connectionIds = connections.map((item) => item.id);
  const catalogSelectedId = knownCatalogConnectionId(editor.catalogConnectionId, connectionIds);
  const needsCatalog = editor.stages.some((stage) => stage.kind === "agent");
  const catalogBlocked = needsCatalog && !catalogSelectedId;
  const showCatalogControl = needsCatalog || (editor.catalogConnectionId !== "" && catalogSelectedId === "");
  const importing = Boolean(editor.importReview);
  function catalogFor(id: string): Catalog | null {
    const snapshot = connections.find((item) => item.id === id)?.modelCatalog ?? null;
    const live = liveCatalogs[id];
    if (live && snapshot) return { ...live, fetchedAt: snapshot.fetchedAt, source: "live" };
    if (live) return live;
    if (!snapshot) return null;
    return { providers: snapshot.providers, workspaces: [], fetchedAt: snapshot.fetchedAt, source: "snapshot" };
  }
  useEffect(() => {
    setLiveCatalogs((current) => {
      const ids = Object.keys(current);
      if (ids.length === 0) return current;
      let changed = false;
      const next = { ...current };
      for (const id of ids) {
        const connection = connections.find((item) => item.id === id);
        if (!connection?.modelCatalog) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [connections]);
  function reorderStages(from: number, to: number) {
    onChange((current) => {
      if (!current) return current;
      const stages = reorderList(current.stages, from, to);
      if (stages === current.stages) return current;
      return { ...current, stages: withIsolation(stages) };
    });
  }
  const stageReorder = useListReorder<HTMLElement>(reorderStages);
  function fetchCatalog(id: string) {
    if (!id) return;
    const mine = catalogTicket.current + 1;
    catalogTicket.current = mine;
    setCatalogBusy(true);
    setCatalogError(null);
    api.request<Catalog>(`/api/connections/${id}/catalog`).then((payload) => {
      if (mine !== catalogTicket.current) return;
      setLiveCatalogs((current) => ({ ...current, [id]: { ...payload, source: "live", fetchedAt: new Date().toISOString() } }));
      onChanged?.();
    }).catch((err: unknown) => {
      if (mine !== catalogTicket.current) return;
      setCatalogError({ id, message: errorText(err) });
    }).finally(() => {
      if (mine === catalogTicket.current) setCatalogBusy(false);
    });
  }
  function chooseCatalog(id: string) {
    if (!id) return;
    onChange((current) => current ? { ...current, catalogConnectionId: id } : current);
  }
  function patchStage(key: string, patch: Partial<StageDraft>) {
    onChange((current) => current ? { ...current, stages: withIsolation(current.stages.map((stage) => stage.key === key ? { ...stage, ...patch } : stage)) } : current);
  }
  const roles = draftRoles(editor.stages);
  const index = Math.max(0, editor.stages.findIndex((item) => item.key === stageKey));
  const stage = editor.stages[index];
  const maxRejects = Number(editor.maxRejects);
  const validThreshold = Number.isInteger(maxRejects) && maxRejects >= 1 && maxRejects <= 20;
  const archivesBoth = editor.archiveAgentOnStageDeliver && editor.archiveWorkspaceOnWorkflowComplete;
  const thresholdHint = validThreshold ? t("sendBackThresholdHint", rejectHardLimit(maxRejects)) : validationError !== null && typeof validationError === "object" && "key" in validationError && validationError.key === "sendBackInvalidThreshold" ? undefined : t("sendBackInvalidThreshold");
  function save() {
    if (busy || catalogBlocked) return;
    setValidationError(null);
    setInvalidKey(undefined);
    if (!editor.name.trim() || editor.name.trim().length > 80) {
      setValidationError(message("templateNameRequired"));
      return;
    }
    if (!validThreshold) {
      setValidationError({ key: "sendBackInvalidThreshold" });
      return;
    }
    if (editor.rejectLimitPrompt.trim().length > MAX_REJECT_LIMIT_PROMPT) {
      setValidationError({ key: "sendBackGuidanceTooLong" });
      return;
    }
    const stages = [];
    for (const [position, item] of editor.stages.entries()) {
      try {
        stages.push(stagePayload(item, position, editor.stages, editor.id ? item.sourceStageId : null));
      } catch (err) {
        setStageKey(item.key);
        setInvalidKey(item.key);
        const detail = isDraftIssue(err) ? err.text : err instanceof Error && err.message ? err.message : errorText(err);
        setValidationError(fillMessage("templateStageIssue", position + 1, item.name.trim() || message("templateUnnamed"), detail));
        return;
      }
    }
    onSave(serialize(editor, connectionIds, stages));
  }
  const draggedStage = stageReorder.sourceId == null ? -1 : editor.stages.findIndex((entry) => entry.key === stageReorder.sourceId);
  return (
    <form className="form-grid template-editor" noValidate onSubmit={(event: FormEvent) => {
      event.preventDefault();
      if (!importing) save();
    }}>
      {editor.importReview ? <section className="template-import-summary" aria-labelledby="template-import-title">
        <p className="tiny">{t("templateImportStep")}</p>
        <h3 id="template-import-title" ref={reviewHeading} tabIndex={-1}>{t("templateImportReviewTitle")}</h3>
        <p>{t("templateImportReviewBody")}</p>
        {duplicateName ? <p className="note">{t("templateImportDuplicateName")}</p> : null}
        {catalogBlocked ? <p className="note">{connections.length ? t("templateImportPickCatalog") : t("templateImportAddHost")}</p> : null}
        <ul className="template-import-checks">
          {editor.stages.map((item, position) => {
            const review = editor.importReview?.get(item.key);
            const hints = review?.rebindHints;
            const overrideKey = hints?.hadConnectionOverride && hints.hadCwdOverride ? "templateImportOverrideHostDir" as const : hints?.hadConnectionOverride ? "templateImportOverrideHost" as const : hints?.hadCwdOverride ? "templateImportOverrideDir" as const : null;
            const catalogId = stageCatalogConnectionId(item.connectionId, editor.catalogConnectionId, connectionIds);
            const catalog = catalogId ? catalogFor(catalogId) : null;
            const title = `${position + 1}. ${item.name || t("templateStageUnnamed")}`;
            const emptyPool = item.kind === "agent" && !item.candidates.some((candidate) => candidate.provider.trim());
            const unmatched = item.kind === "agent" && catalog && item.candidates.some((candidate) => catalogMismatches(catalog, candidate, language).length);
            const expired = item.kind === "delay" && item.delayMode === "absolute" && Date.parse(item.waitUntil) < Date.now();
            const reduced = review?.isolationReduced && roles.get(position)?.role === "follower";
            if (overrideKey == null && !reduced && !emptyPool && !unmatched && !expired) return null;
            return <li key={item.key}>
              <button type="button" className="template-import-jump" onClick={() => setStageKey(item.key)}>{title}</button>
              {overrideKey && item.kind === "agent" ? <div>{t(overrideKey)}</div> : null}
              {reduced ? <div>{t("templateImportIsolationReduced")}</div> : null}
              {expired ? <div>{t("templateImportExpired")}</div> : null}
              {emptyPool ? <div>{t("templateImportEmptyPool", item.name || t("templateImportThisStage"))}</div> : null}
              {unmatched ? <div>{t("templateImportUnmatched")}</div> : null}
            </li>;
          })}
        </ul>
      </section> : null}
      <div className="flex justify-end"><TemplateDocsLink language={language} /></div>
      <div className="split template-head">
        <Field label={t("templateName")} required><input required value={editor.name} onChange={(event) => onChange({ ...editor, name: event.target.value })} /></Field>
        <Field label={t("description")}><textarea className="template-note" rows={2} value={editor.description} onChange={(event) => onChange({ ...editor, description: event.target.value })} /></Field>
      </div>
      <div className="form-grid">
        <div className="flex flex-wrap items-end gap-x-2 gap-y-1">
          <Field label={t("sendBackThreshold")} hint={thresholdHint}>
            <input aria-label={t("sendBackThreshold")} className="max-w-28" type="number" min={1} max={20} value={editor.maxRejects} onChange={(event) => onChange({ ...editor, maxRejects: event.target.value })} />
          </Field>
          <TemplateDocsLink language={language} section="send-back" />
        </div>
        <Field label={t("sendBackGuidance")}>
          <textarea aria-label={t("sendBackGuidance")} rows={3} maxLength={MAX_REJECT_LIMIT_PROMPT} placeholder={t("sendBackGuidancePlaceholder")} value={editor.rejectLimitPrompt} onChange={(event) => onChange({ ...editor, rejectLimitPrompt: event.target.value })} />
        </Field>
      </div>
      <fieldset className="template-archive">
        <legend className="tiny">{t("templateArchiveTitle")}</legend>
        <div className="split">
          {ARCHIVE_OPTIONS.map(({ key, label, hint }) => (
            <PolicyOption key={key} id={key} label={t(label)} checked={editor[key]}
              onChange={(checked) => onChange((current) => current && { ...current, [key]: checked })}
              hint={t(hint)} language={language} section="auto-archive"
              interaction={archivesBoth && key === "archiveWorkspaceOnWorkflowComplete" ? t("templateArchiveBothHint") : undefined} />
          ))}
        </div>
      </fieldset>
      <PolicyOption id="reuse-stage-agent" label={t("reuseStageAgent")} checked={editor.reuseStageAgent}
        onChange={(checked) => onChange((current) => current && { ...current, reuseStageAgent: checked })}
        hint={t("reuseStageAgentHint")} language={language} section="reuse-stage-agent"
        interaction={editor.archiveAgentOnStageDeliver ? t("reuseStageAgentArchiveHint") : undefined} />
      {showCatalogControl ? (
        <label className="tiny pool-host template-catalog">
          <span>{t("templateCatalogHost")}</span>
          <select aria-label={t("templateCatalogHost")} value={catalogSelectedId} onChange={(event) => chooseCatalog(event.target.value)}>
            {catalogSelectedId === "" ? <option value="">{t("templateCatalogPlaceholder")}</option> : null}
            {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      ) : null}
      {validationError ? <p className="note bad" role="alert">{typeof validationError === "object" && "key" in validationError ? t(validationError.key, MAX_REJECT_LIMIT_PROMPT) : display(validationError, language)}</p> : null}
      <section className="console-frame" aria-label={t("templateStagesLabel")}>
        <div className="console-grid">
          <nav className="console-index template-stage-index" aria-label={t("templateStageIndex")} ref={stageReorder.listRef}>
            {editor.stages.map((item, position) => {
              const edge = dropEdge(position, editor.stages.length, draggedStage < 0 ? null : draggedStage, stageReorder.target);
              const name = item.name.trim() || t("templateStageUnnamed");
              return (
                <div key={item.key} className={`stage-index-item${edge ? ` is-drop-${edge}` : ""}${draggedStage === position ? " is-reorder-source" : ""}`} data-reorder-id={item.key} data-reorder-index={position} data-drop={edge ?? undefined}>
                  <button type="button" className="stage-index-select" aria-pressed={item.key === stage?.key} onClick={() => setStageKey(item.key)}>
                    <span className="stage-index">{position + 1}</span>
                    <span><strong>{name}</strong><small>{invalidKey === item.key ? t("templateNeedsFix") : stageKindLabel(item.kind, language)}</small></span>
                  </button>
                  {editor.stages.length > 1 ? (
                    <button type="button" className="reorder-handle" tabIndex={-1} aria-label={t("templateDragStage", name)} onPointerDown={stageReorder.onHandlePointerDown}>
                      <GripVertical aria-hidden="true" size={16} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </nav>
          {stage && (
        <StageEditor
          key={stage.key}
          index={index}
          stage={stage}
          followerName={roles.get(index)?.role === "follower" ? (editor.stages[roles.get(index)?.ownerPosition ?? index]?.name.trim() || t("templateFollowerStage", (roles.get(index)?.ownerPosition ?? index) + 1)) : null}
          connections={connections}
          catalogConnectionId={editor.catalogConnectionId}
          catalogFor={catalogFor}
          catalogError={catalogError}
          catalogBusy={catalogBusy}
          importing={importing}
          canDelete={editor.stages.length > 1}
          onChange={(patch) => patchStage(stage.key, patch)}
          stageCount={editor.stages.length}
          onMove={(delta) => reorderStages(index, index + (delta > 0 ? delta + 1 : delta))}
          onDelete={() => {
            setStageKey((editor.stages[index + 1] ?? editor.stages[index - 1])?.key);
            if (invalidKey === stage.key) {
              setInvalidKey(undefined);
              setValidationError(null);
            }
            onChange((current) => current ? { ...current, stages: withIsolation(current.stages.filter((item) => item.key !== stage.key)) } : current);
          }}
          earlier={editor.stages.slice(0, index)}
          onFetch={fetchCatalog}
        />
          )}
        </div>
      </section>
      <Button type="button" variant="outline" disabled={editor.stages.length >= 30} onClick={() => {
        const next = blankStage("agent");
        setStageKey(next.key);
        onChange({ ...editor, stages: withIsolation([...editor.stages, next]) });
      }}>{t("templateAddStage")}</Button>
      <div className="detail-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{importing ? t("templateAbandonImport") : t("cancel")}</Button>
        {importing ? <Button type="button" disabled={busy || catalogBlocked} onClick={save}>{t("templateConfirmImport")}</Button>
          : <Button type="submit" disabled={busy || catalogBlocked}>{editor.id ? t("templateSave") : t("templateCreate")}</Button>}
        {catalogBlocked ? <span className="tiny">{t(connections.length === 0 ? "templateAddHost" : "templateChooseHost")}</span> : null}
        {!importing ? <>
          <Button type="button" variant="outline" onClick={onCopy}>{t("copy")}</Button>
          <Button type="button" variant={editor.id ? "quiet-danger" : "quiet"} size="sm" onClick={onDelete}>{editor.id ? t("templateDelete") : t("templateDiscardDraft")}</Button>
        </> : null}
      </div>
    </form>
  );
}

function StageEditor({
  index,
  stage,
  followerName,
  connections,
  catalogConnectionId,
  catalogFor,
  catalogError,
  catalogBusy,
  importing,
  canDelete,
  onChange,
  onMove,
  onDelete,
  earlier,
  onFetch,
  stageCount,
}: {
  index: number;
  stage: StageDraft;
  followerName: string | null;
  connections: ConnectionDto[];
  catalogConnectionId: string;
  catalogFor: (id: string) => Catalog | null;
  catalogError: { id: string; message: DisplayText } | null;
  catalogBusy: boolean;
  importing: boolean;
  canDelete: boolean;
  onChange: (patch: Partial<StageDraft>) => void;
  onMove: (delta: number) => void;
  onDelete: () => void;
  earlier: StageDraft[];
  onFetch: (connectionId: string) => void;
  stageCount: number;
}) {
  const language = useLanguage(), t = useTranslator();
  const agent = stage.kind === "agent";
  const candidateReorder = useListReorder<HTMLDivElement>((from, to) => {
    onChange({ candidates: reorderList(stage.candidates, from, to) });
  });
  const activeConnectionId = stageCatalogConnectionId(stage.connectionId, catalogConnectionId, connections.map((item) => item.id));
  const catalog = activeConnectionId ? catalogFor(activeConnectionId) : null;
  const projects = catalog?.source === "live" ? catalogProjects(catalog) : [];
  const choices = modelChoices(catalog);
  const rejectTarget = <Field label={t("templateDefaultReject")}>
    <select aria-label={t("templateDefaultReject")} value={earlier.some((item) => item.key === stage.defaultRejectKey) ? stage.defaultRejectKey ?? "" : ""} onChange={(event) => onChange({ defaultRejectKey: event.target.value || null })}>
      <option value="">{t("templateRejectUnspecified")}</option>
      {earlier.map((item, itemIndex) => <option key={item.key} value={item.key}>{itemIndex + 1}. {item.name || t("templateUnnamed")}</option>)}
    </select>
  </Field>;
  const draggedCandidate = candidateReorder.sourceId == null ? -1 : stage.candidates.findIndex((item) => item.key === candidateReorder.sourceId);
  return (
    <fieldset className="stage-box">
      <div className="stage-head">
        <span className="stage-title">{t("templateStageHeading", index + 1)}</span>
        <div className="detail-actions">
          <Button type="button" size="sm" variant="ghost" disabled={index === 0} onClick={() => onMove(-1)}>{t("templateMoveUp")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={index + 1 >= stageCount} onClick={() => onMove(1)}>{t("templateMoveDown")}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={!canDelete} onClick={onDelete}>{t("delete")}</Button>
        </div>
      </div>
      <div className="split stage-pair">
        <Field label={t("templateStageName")} required><input required value={stage.name} onChange={(event) => onChange({ name: event.target.value })} /></Field>
        <Field label={t("templateStageKind")} required>
          <select value={stage.kind} onChange={(event) => onChange({ kind: event.target.value as StageKind })}>
            {(["agent", "human_only", "delay"] as const).map((kind) => <option key={kind} value={kind}>{stageKindLabel(kind, language)}</option>)}
          </select>
        </Field>
      </div>
      {stage.kind === "human_only" ? (
        <Field label={t("templateReviewNotes")}>
          <textarea className="prompt-compact" rows={3} value={stage.promptTemplate} onChange={(event) => onChange({ promptTemplate: event.target.value })} />
        </Field>
      ) : null}
      {agent ? (
        <>
          <div className="section template-candidate-pool">
            <div className="pool-head">
              <h3>{t("templateCandidatePool")} <abbr className="req" title={t("required")}>*</abbr></h3>
              <div className="pool-tools">
                {stage.connectionId ? <span className="tiny">{t("templateHostOverridden")}</span> : null}
                {activeConnectionId ? (
                  <Button type="button" size="sm" variant="outline" disabled={catalogBusy} onClick={() => onFetch(activeConnectionId)}>{catalogBusy ? t("templateFetchingModels") : catalog ? t("templateRefreshModels") : t("templateFetchModels")}</Button>
                ) : null}
              </div>
            </div>
            {catalog?.fetchedAt ? <p className="tiny">{t("templateLastFetched", formatWhen(catalog.fetchedAt, language))}{catalog.source === "snapshot" ? t("templateSnapshotNote") : ""}</p> : null}
            {catalogError && catalogError.id === activeConnectionId ? (
              <p className="note bad" role="alert">{catalog ? t("templateRefreshFailed", display(catalogError.message, language)) : display(catalogError.message, language)}</p>
            ) : null}
            {activeConnectionId && !catalog && catalogError?.id !== activeConnectionId ? <p className="tiny">{t("templateModelsNotFetched")}</p> : null}
            {catalog && choices.length === 0 ? <p className="tiny">{t("templateNoModels")}</p> : null}
            {choices.length > 0 ? (
              <div className="candidate-head" aria-hidden="true">
                <span>{t("templateModelColumn")} <abbr className="req" title={t("required")}>*</abbr></span>
                <span>{t("templateModeColumn")}</span>
                <span>{t("templateThinkingColumn")}</span>
                <span />
              </div>
            ) : null}
            <div className="candidate-list" ref={candidateReorder.listRef}>
              {stage.candidates.map((candidate, candidateIndex) => {
                const edge = dropEdge(candidateIndex, stage.candidates.length, draggedCandidate < 0 ? null : draggedCandidate, candidateReorder.target);
                return (
                  <CandidateRow
                    key={candidate.key}
                    index={candidateIndex}
                    count={stage.candidates.length}
                    candidate={candidate}
                    catalog={catalog}
                    choices={choices}
                    importing={importing}
                    drop={edge}
                    dragging={draggedCandidate === candidateIndex}
                    onDragStart={candidateReorder.onHandlePointerDown}
                    onProvider={(provider) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, sanitizeOnSwitch(catalog, { ...candidate, provider })) })}
                    onMode={(modeId) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, { ...candidate, modeId }) })}
                    onThinking={(thinkingOptionId) => onChange({ candidates: replaceAt(stage.candidates, candidateIndex, { ...candidate, thinkingOptionId }) })}
                    onMove={(delta) => onChange({ candidates: reorderList(stage.candidates, candidateIndex, candidateIndex + (delta > 0 ? delta + 1 : delta)) })}
                    onDelete={() => onChange({ candidates: stage.candidates.filter((_, item) => item !== candidateIndex) })}
                  />
                );
              })}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => onChange({ candidates: [...stage.candidates, { key: nextKey(), provider: "", modeId: "", thinkingOptionId: "" }] })}>{t("templateAddModel")}</Button>
          </div>
          <Field label={t("templateRolePrompt")}>
            <textarea className="prompt-compact" rows={3} value={stage.promptTemplate} onChange={(event) => onChange({ promptTemplate: event.target.value })} />
          </Field>
          <details className="stage-advanced">
            <summary>{advancedSummary(stage, followerName, connections, projects, earlier, language)}</summary>
            <div className="stack">
              <Field label={t("templateOverrideConnection")}>
                <select value={stage.connectionId} onChange={(event) => onChange({ connectionId: event.target.value })}>
                  <option value="">{t("templateUseProjectConnection")}</option>
                  {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </Field>
              {catalog && catalog.source !== "live" ? <p className="tiny">{t("templateProjectsNotInSnapshot")}</p> : null}
              <Field label={t("templateChooseProject")}>
                <select aria-label={t("templateChooseProject")} value={projects.find((item) => item.rootPath === stage.cwd)?.id ?? ""} onChange={(event) => {
                  const id = event.target.value;
                  if (!id) {
                    if (projects.some((item) => item.rootPath === stage.cwd)) onChange({ cwd: "" });
                    return;
                  }
                  const project = projects.find((item) => item.id === id);
                  if (project) onChange({ cwd: project.rootPath });
                }}>
                  <option value="">{t("templateProjectUnbound")}</option>
                  {projects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
                </select>
              </Field>
              <Field label={t("templateCustomDirectory")}>
                <input value={stage.cwd} placeholder={t("templateProjectDefaultDirectory")} onChange={(event) => onChange({ cwd: event.target.value })} />
              </Field>
              <label className="tiny"><input type="checkbox" checked={followerName ? true : stage.isolateWorkspace} disabled={Boolean(followerName)} onChange={(event) => onChange({ isolateWorkspace: event.target.checked })} /> {t("templateWorktreeStart")}</label>
              {followerName ? <p className="tiny">{t("templateWorktreeInherited", followerName)} <TemplateDocsLink language={language} section="workspace-isolation" /></p> : null}
              <label className="tiny"><input type="checkbox" checked={stage.autoAdvance} onChange={(event) => onChange({ autoAdvance: event.target.checked })} /> {t("templateAutoAdvance")}</label>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentEditTask} onChange={(event) => onChange({ allowAgentEditTask: event.target.checked })} /> {t("templateAllowEditTask")}</label>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentSpawnTasks} onChange={(event) => onChange({ allowAgentSpawnTasks: event.target.checked })} /> {t("allowAgentSpawnTasks")}</label>
              <p className="tiny">{t("allowAgentSpawnRisk")}</p>
              <label className="tiny"><input type="checkbox" checked={stage.allowAgentEditFutureStages} onChange={(event) => onChange({ allowAgentEditFutureStages: event.target.checked })} />{t("allowAgentFutureStages")}</label>
              {rejectTarget}
              <div className="split">
                <Field label={t("templateTimeoutThreshold")} hint={t("templateTimeoutRange")}>
                  <input aria-label={t("templateTimeoutThreshold")} type="text" inputMode="numeric"
                    placeholder={t("templateTimeoutDisabled")} value={stage.timeoutAmount}
                    onChange={(event) => onChange({ timeoutAmount: event.target.value })} />
                </Field>
                <Field label={t("templateTimeoutUnit")}>
                  <select aria-label={t("templateTimeoutUnit")} disabled={stage.timeoutAmount.trim() === ""} value={stage.timeoutUnit}
                    onChange={(event) => onChange({ timeoutUnit: event.target.value as StageDraft["timeoutUnit"] })}>
                    <option value="seconds">{t("templateTimeoutSeconds")}</option>
                    <option value="minutes">{t("templateTimeoutMinutes")}</option>
                    <option value="hours">{t("templateTimeoutHours")}</option>
                    <option value="days">{t("templateTimeoutDays")}</option>
                  </select>
                </Field>
              </div>
              {stage.timeoutAmount.trim() !== "" ? (
                <Field label={t("templateTimeoutEscalation")}>
                  <select aria-label={t("templateTimeoutEscalation")} value={stage.timeoutEscalation}
                    onChange={(event) => onChange({ timeoutEscalation: event.target.value as StageDraft["timeoutEscalation"] })}>
                    <option value="inbox">{t("templateTimeoutInbox")}</option>
                    <option value="inbox_and_notify">{t("templateTimeoutInboxNotify")}</option>
                  </select>
                </Field>
              ) : null}
              <div className="split">
                <Field label={t("stageConcurrencyLimit")} hint={t("stageConcurrencyLimitHint")}>
                  <input aria-label={t("stageConcurrencyLimit")} inputMode="numeric"
                    placeholder={t("stageConcurrencyUnlimited")} value={stage.maxConcurrency}
                    onChange={(event) => onChange({ maxConcurrency: event.target.value })} />
                </Field>
                <Field label={t("stageConcurrencyKey")} hint={t("stageConcurrencyKeyHint")}>
                  <input aria-label={t("stageConcurrencyKey")}
                    placeholder={t("stageConcurrencyKeyPlaceholder")} value={stage.concurrencyKey}
                    onChange={(event) => onChange({ concurrencyKey: event.target.value })} />
                </Field>
              </div>
            </div>
          </details>
        </>
      ) : null}
      {stage.kind === "delay" ? (
        <DelayFields stage={stage} onChange={onChange} />
      ) : null}
      {importing && stage.kind === "delay" ? <Field label={t("templateStageNotes")}>
        <textarea className="prompt-compact" rows={3} value={stage.promptTemplate} onChange={(event) => onChange({ promptTemplate: event.target.value })} />
      </Field> : null}
      {(importing || stage.defaultRejectKey) && !agent && earlier.length > 0 ? rejectTarget : null}
    </fieldset>
  );
}

function CandidateRow({
  index,
  count,
  candidate,
  catalog,
  choices,
  importing,
  drop,
  dragging,
  onDragStart,
  onProvider,
  onMode,
  onThinking,
  onMove,
  onDelete,
}: {
  index: number;
  count: number;
  candidate: CandidateDraft;
  catalog: Catalog | null;
  choices: string[];
  importing: boolean;
  drop: "before" | "after" | null;
  dragging: boolean;
  onDragStart: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onProvider: (provider: string) => void;
  onMode: (modeId: string) => void;
  onThinking: (thinkingOptionId: string) => void;
  onMove: (delta: number) => void;
  onDelete: () => void;
}) {
  const language = useLanguage(), t = useTranslator();
  const located = locateModel(catalog, candidate.provider);
  const modeKnown = located.provider?.modes.some((mode) => mode.id === candidate.modeId) ?? false;
  const thinkingOptions = located.model?.thinkingOptions ?? [];
  const thinkingKnown = thinkingOptions.some((option) => option.id === candidate.thinkingOptionId);
  const mismatches = importing ? catalogMismatches(catalog, candidate, language) : [];
  return (
    <div className={`candidate-row${drop ? ` is-drop-${drop}` : ""}${dragging ? " is-reorder-source" : ""}`} data-reorder-id={candidate.key} data-reorder-index={index} data-drop={drop ?? undefined}>
      <Field label={t("templateModelN", index + 1)} required>
        {choices.length > 0 ? (
          <select aria-label={t("templateModelN", index + 1)} value={candidate.provider} onChange={(event) => onProvider(event.target.value)}>
            <option value="">{t("templateChooseModel")}</option>
            {candidate.provider && !choices.includes(candidate.provider) ? <option value={candidate.provider}>{candidate.provider}</option> : null}
            {choices.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        ) : (
          <input aria-label={t("templateModelN", index + 1)} value={candidate.provider} placeholder="omp/viate/grok-4.7" onChange={(event) => onProvider(event.target.value)} />
        )}
      </Field>
      <Field label={t("templateModeColumn")}>
        {located.provider ? (
          <select aria-label={t("templateModeN", index + 1)} value={candidate.modeId} onChange={(event) => onMode(event.target.value)}>
            <option value="">{t("templateDefaultOption")}</option>
            {candidate.modeId && !modeKnown ? <option value={candidate.modeId}>{candidate.modeId}</option> : null}
            {located.provider.modes.map((mode) => <option key={mode.id} value={mode.id}>{mode.label || mode.id}</option>)}
          </select>
        ) : (
          <input aria-label={t("templateModeN", index + 1)} value={candidate.modeId} onChange={(event) => onMode(event.target.value)} />
        )}
      </Field>
      <Field label={t("templateThinkingColumn")}>
        {located.model && thinkingOptions.length === 0 && !(importing && candidate.thinkingOptionId) ? (
          <select aria-label={t("templateThinkingN", index + 1)} disabled value=""><option value="">{t("templateNoThinking")}</option></select>
        ) : located.model ? (
          <select aria-label={t("templateThinkingN", index + 1)} value={candidate.thinkingOptionId} onChange={(event) => onThinking(event.target.value)}>
            <option value="">{t("templateDefaultOption")}</option>
            {candidate.thinkingOptionId && !thinkingKnown ? <option value={candidate.thinkingOptionId}>{candidate.thinkingOptionId}</option> : null}
            {thinkingOptions.map((option) => <option key={option.id} value={option.id}>{option.label || option.id}</option>)}
          </select>
        ) : (
          <input aria-label={t("templateThinkingN", index + 1)} value={candidate.thinkingOptionId} onChange={(event) => onThinking(event.target.value)} />
        )}
      </Field>
      <div className="candidate-ops">
        {count > 1 ? (
          <button type="button" className="reorder-handle" tabIndex={-1} aria-label={t("templateDragModel", index + 1)} onPointerDown={onDragStart}>
            <GripVertical aria-hidden="true" size={16} />
          </button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateMoveModelUp")} disabled={index === 0} onClick={() => onMove(-1)}>↑</Button>
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateMoveModelDown")} disabled={index + 1 >= count} onClick={() => onMove(1)}>↓</Button>
        <Button type="button" size="sm" variant="ghost" aria-label={t("templateDeleteModel")} onClick={onDelete}>×</Button>
      </div>
      {mismatches.length ? <p className="template-import-candidate note" role="status">{t("templateCatalogMissing", mismatches.join(language === "en" ? ", " : "、"))}</p> : null}
    </div>
  );
}

function catalogMismatches(catalog: Catalog | null, candidate: CandidateDraft, language: Language): string[] {
  if (!catalog || !candidate.provider) return [];
  const { model, provider } = locateModel(catalog, candidate.provider);
  const issues: string[] = [];
  if (!model) issues.push(translate(language, "templateMismatchModel", candidate.provider));
  if (candidate.modeId && !provider?.modes.some((mode) => mode.id === candidate.modeId)) issues.push(translate(language, "templateMismatchMode", candidate.modeId));
  if (candidate.thinkingOptionId && !model?.thinkingOptions?.some((option) => option.id === candidate.thinkingOptionId)) issues.push(translate(language, "templateMismatchThinking", candidate.thinkingOptionId));
  return issues;
}

function sanitizeOnSwitch(catalog: Catalog | null, candidate: CandidateDraft): CandidateDraft {
  const located = locateModel(catalog, candidate.provider);
  if (!located.model || !located.provider) return candidate;
  const modes = new Set(located.provider.modes.map((mode) => mode.id));
  const thinking = new Set((located.model.thinkingOptions ?? []).map((option) => option.id));
  return {
    ...candidate,
    modeId: candidate.modeId && modes.has(candidate.modeId) ? candidate.modeId : "",
    thinkingOptionId: candidate.thinkingOptionId && thinking.has(candidate.thinkingOptionId) ? candidate.thinkingOptionId : "",
  };
}

function advancedSummary(stage: StageDraft, followerName: string | null, connections: ConnectionDto[], projects: CatalogProject[], earlier: StageDraft[], language: Language): string {
  const tags: string[] = [];
  if (stage.connectionId) tags.push(connections.find((item) => item.id === stage.connectionId)?.name ?? translate(language, "templateStageHostOverride"));
  if (stage.cwd.trim()) tags.push(projects.find((item) => item.rootPath === stage.cwd)?.name ?? translate(language, "templateStageCustomDir"));
  if (followerName) tags.push(translate(language, "templateStageReuseWorktree"));
  else if (stage.isolateWorkspace) tags.push("worktree");
  if (!stage.autoAdvance) tags.push(translate(language, "templateStageNoAutoAdvance"));
  const target = earlier.find((item) => item.key === stage.defaultRejectKey);
  if (target) tags.push(translate(language, "templateStageDefaultSendBack", target.name || translate(language, "templateStageUnnamed")));
  if (stage.allowAgentEditTask) tags.push(translate(language, "templateStageCanEditTask"));
  if (stage.allowAgentSpawnTasks) tags.push(translate(language, "templateStageCanSpawnTasks"));
  if (stage.allowAgentEditFutureStages) tags.push(translate(language, "templateStageCanEditFuture"));
  if (stage.timeoutAmount.trim()) {
    const unit = { seconds: "templateTimeoutSeconds", minutes: "templateTimeoutMinutes", hours: "templateTimeoutHours", days: "templateTimeoutDays" } as const;
    tags.push(translate(language, "templateTimeoutSummary", stage.timeoutAmount, translate(language, unit[stage.timeoutUnit])));
    if (stage.timeoutEscalation === "inbox_and_notify") tags.push(translate(language, "templateTimeoutNotifySummary"));
  }
  const limitText = stage.maxConcurrency.trim();
  const keyText = stage.concurrencyKey.trim();
  if (keyText) tags.push(translate(language, "templateStageConcurrencyKey", keyText, limitText || "1"));
  else if (limitText) tags.push(translate(language, "templateStageConcurrency", limitText));
  return tags.length === 0 ? translate(language, "templateStageAdvanced")
    : translate(language, "templateStageAdvancedOverrides", tags.join(" · "));
}

type LocalTimeIssue = "templateInvalidLocalTime" | "templateLocalTimeGap" | "templateLocalTimeOverlap";

function DelayFields({ stage, onChange }: { stage: StageDraft; onChange: (patch: Partial<StageDraft>) => void }) {
  const language = useLanguage(), t = useTranslator();
  const [localHint, setLocalHint] = useState<LocalTimeIssue | null>(null);
  const [offsetChoices, setOffsetChoices] = useState<Array<{ offset: string; iso: string }>>([]);
  function clearLocal() {
    setLocalHint(null);
    setOffsetChoices([]);
  }
  return (
    <fieldset className="stage-box">
      <legend>{t("templateDelayLegend")}</legend>
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "relative"} onChange={() => { clearLocal(); onChange({ delayMode: "relative" }); }} /> {t("templateDelayRelative")}</label>
      {stage.delayMode === "relative" ? (
        <div className="split">
          <Field label={t("templateDelayAmount")} required><input type="number" min={1} value={stage.delayAmount} onChange={(event) => onChange({ delayAmount: event.target.value })} /></Field>
          <Field label={t("templateTimeoutUnit")} required>
            <select value={stage.delayUnit} onChange={(event) => onChange({ delayUnit: event.target.value as StageDraft["delayUnit"] })}>
              <option value="seconds">{t("templateTimeoutSeconds")}</option>
              <option value="minutes">{t("templateTimeoutMinutes")}</option>
              <option value="hours">{t("templateTimeoutHours")}</option>
              <option value="days">{t("templateTimeoutDays")}</option>
            </select>
          </Field>
        </div>
      ) : null}
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "absolute"} onChange={() => { clearLocal(); onChange({ delayMode: "absolute" }); }} /> {t("templateDelayAbsolute")}</label>
      {stage.delayMode === "absolute" ? (
        <>
          <Field label={t("templateWaitUntilIso")} required>
            <input value={stage.waitUntil} onChange={(event) => { clearLocal(); onChange({ waitUntil: event.target.value, waitUntilEdited: true }); }} placeholder="2026-12-01T09:00:45.123+08:00" />
          </Field>
          <Field label={t("templateFillIsoFromLocal")}>
            <input type="datetime-local" step={1} onChange={(event) => {
              const parsed = localDateTimeToIso(event.target.value);
              if (!parsed.ok) {
                setOffsetChoices(parsed.choices ?? []);
                setLocalHint(parsed.error);
                return;
              }
              setOffsetChoices([]);
              onChange({ waitUntil: parsed.iso, waitUntilEdited: true });
              setLocalHint(null);
            }} />
          </Field>
          {localHint ? <p className={offsetChoices.length ? "note" : "note bad"}>
            {t(localHint)} <TemplateDocsLink language={language} section="delay" />
          </p> : null}
          {offsetChoices.length > 0 ? (
            <div className="detail-actions">
              {offsetChoices.map((choice) => (
                <Button key={choice.iso} type="button" size="sm" variant="outline" onClick={() => {
                  onChange({ waitUntil: choice.iso, waitUntilEdited: true });
                  setOffsetChoices([]);
                  setLocalHint(null);
                }}>{choice.offset}</Button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
      <label className="tiny"><input type="radio" name={`delay-${stage.key}`} checked={stage.delayMode === "daily"} onChange={() => { clearLocal(); onChange({ delayMode: "daily" }); }} /> {t("templateDelayDaily")}</label>
      {stage.delayMode === "daily" ? (
        <div className="split">
          <Field label={t("templateDelayTime")} required><input type="time" value={stage.waitUntilTime} onChange={(event) => onChange({ waitUntilTime: event.target.value })} /></Field>
          <Field label={t("templateDelayTimezone")} required><input value={stage.waitTimezone} onChange={(event) => onChange({ waitTimezone: event.target.value })} /></Field>
        </div>
      ) : null}
    </fieldset>
  );
}

function blankStage(kind: StageKind): StageDraft {
  return {
    key: nextKey(),
    sourceStageId: null,
    name: "",
    kind,
    promptTemplate: "",
    connectionId: "",
    cwd: "",
    isolateWorkspace: false,
    autoAdvance: true,
    allowAgentEditTask: false,
    allowAgentSpawnTasks: false,
    allowAgentEditFutureStages: false,
    allowAgentSubmitSetupProposal: false,
    defaultRejectKey: null,
    candidates: [{ key: nextKey(), provider: "", modeId: "", thinkingOptionId: "" }],
    delayMode: "relative",
    delayAmount: "30",
    delayUnit: "minutes",
    waitUntil: "",
    waitUntilOriginal: "",
    waitUntilEdited: false,
    waitUntilTime: "09:00",
    waitTimezone: "Asia/Shanghai",
    timeoutAmount: "",
    timeoutUnit: "minutes",
    timeoutEscalation: "inbox",
    maxConcurrency: "",
    concurrencyKey: "",
  };
}

function blankEditor(): EditorState {
  return { id: null, name: "", description: "", maxRejects: "3", rejectLimitPrompt: "", catalogConnectionId: "", archiveAgentOnStageDeliver: false, archiveWorkspaceOnWorkflowComplete: false, reuseStageAgent: false, stages: [blankStage("agent")] };
}

function fromTemplate(template: WorkflowTemplateDto): EditorState {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    maxRejects: String(template.maxRejects),
    rejectLimitPrompt: template.rejectLimitPrompt,
    catalogConnectionId: template.catalogConnectionId ?? "",
    archiveAgentOnStageDeliver: template.archiveAgentOnStageDeliver,
    archiveWorkspaceOnWorkflowComplete: template.archiveWorkspaceOnWorkflowComplete,
    reuseStageAgent: template.reuseStageAgent,
    stages: editorStages(template.stages),
  };
}

function fromImport({ template, isolationReducedPositions }: TemplateImportPreview): EditorState {
  const stages = editorStages(template.stages);
  const importReview = new Map<string, ImportReviewStage>();
  for (const [position, stage] of template.stages.entries()) {
    const key = stages[position]?.key;
    if (key && stage.kind === "agent") importReview.set(key, { rebindHints: stage.rebindHints, isolationReduced: isolationReducedPositions.includes(position) });
  }
  return {
    ...template, id: null, maxRejects: String(template.maxRejects), catalogConnectionId: "", stages, importReview,
  };
}

function editorStages(source: readonly (WorkflowStageDto | PortableStage)[]): StageDraft[] {
  const stages = source.map(fromStage);
  for (const [index, stage] of source.entries()) {
    const position = stage.defaultRejectPosition;
    const target = position == null ? null : stages[position];
    const draft = stages[index];
    if (draft && target && position != null && position < index) draft.defaultRejectKey = target.key;
  }
  return withIsolation(stages);
}

function withIsolation(stages: StageDraft[]): StageDraft[] {
  const input = stages.map((stage, position) => ({
    ...stage,
    position,
    connectionId: stage.connectionId.trim() || null,
    cwd: stage.cwd,
  }));
  const normalized = normalizeIsolation(input);
  return stages.map((original, index) => {
    const item = normalized[index];
    if (!item || item.isolateWorkspace === original.isolateWorkspace) return original;
    return { ...original, isolateWorkspace: item.isolateWorkspace };
  });
}

function draftRoles(stages: StageDraft[]) {
  return isolationRoles(stages.map((stage, position) => ({
    position,
    kind: stage.kind,
    isolateWorkspace: stage.isolateWorkspace,
    groupKey: isolationGroupKey(stage.connectionId.trim() || null, stage.cwd),
  })));
}

function fromStage(stage: WorkflowStageDto | PortableStage): StageDraft {
  const draft = blankStage(stage.kind);
  let candidates: ModelCandidate[] = [];
  if ("id" in stage) {
    draft.sourceStageId = stage.id;
    draft.connectionId = stage.connectionId ?? "";
    draft.cwd = stage.cwd ?? "";
    candidates = stage.modelCandidates.length > 0 ? stage.modelCandidates : stage.provider ? [{ provider: stage.provider, modeId: stage.modeId, thinkingOptionId: stage.thinkingOptionId }] : [];
  } else if (stage.kind === "agent") candidates = stage.modelCandidates;
  draft.name = stage.name;
  draft.promptTemplate = stage.promptTemplate;
  draft.isolateWorkspace = "isolateWorkspace" in stage && stage.isolateWorkspace;
  draft.autoAdvance = "autoAdvance" in stage ? stage.autoAdvance : true;
  draft.allowAgentEditTask = stage.allowAgentEditTask;
  draft.allowAgentSpawnTasks = stage.allowAgentSpawnTasks === true;
  draft.allowAgentEditFutureStages = stage.allowAgentEditFutureStages === true;
  draft.allowAgentSubmitSetupProposal = "allowAgentSubmitSetupProposal" in stage && stage.allowAgentSubmitSetupProposal === true;
  draft.candidates = candidates.map((item) => ({
    key: nextKey(),
    provider: item.provider,
    modeId: item.modeId ?? "",
    thinkingOptionId: item.thinkingOptionId ?? "",
  }));
  if ("timeoutSeconds" in stage && typeof stage.timeoutSeconds === "number") {
    const split = splitTimeout(stage.timeoutSeconds);
    draft.timeoutAmount = split.amount;
    draft.timeoutUnit = split.unit;
  }
  if ("timeoutEscalation" in stage && stage.timeoutEscalation) draft.timeoutEscalation = stage.timeoutEscalation;
  if ("maxConcurrency" in stage && typeof stage.maxConcurrency === "number") draft.maxConcurrency = String(stage.maxConcurrency);
  if ("concurrencyKey" in stage && typeof stage.concurrencyKey === "string") draft.concurrencyKey = stage.concurrencyKey;
  if ("delaySeconds" in stage && stage.delaySeconds) {
    draft.delayMode = "relative";
    const split = splitDelay(stage.delaySeconds);
    draft.delayAmount = split.amount;
    draft.delayUnit = split.unit;
  } else if ("waitUntil" in stage && stage.waitUntil) {
    draft.delayMode = "absolute";
    draft.waitUntil = stage.waitUntil;
    draft.waitUntilOriginal = stage.waitUntil;
    draft.waitUntilEdited = false;
  } else if ("waitUntilTime" in stage && stage.waitUntilTime) {
    draft.delayMode = "daily";
    draft.waitUntilTime = stage.waitUntilTime;
    draft.waitTimezone = stage.waitTimezone || "Asia/Shanghai";
  }
  return draft;
}

function splitDelay(seconds: number): { amount: string; unit: StageDraft["delayUnit"] } {
  if (seconds % 86400 === 0) return { amount: String(seconds / 86400), unit: "days" };
  if (seconds % 3600 === 0) return { amount: String(seconds / 3600), unit: "hours" };
  if (seconds % 60 === 0) return { amount: String(seconds / 60), unit: "minutes" };
  return { amount: String(seconds), unit: "seconds" };
}

/** Keeps valid server seconds untouched when they do not divide evenly. */
function splitTimeout(seconds: number): { amount: string; unit: StageDraft["timeoutUnit"] } {
  if (seconds % 86400 === 0) return { amount: String(seconds / 86400), unit: "days" };
  if (seconds % 3600 === 0) return { amount: String(seconds / 3600), unit: "hours" };
  if (seconds % 60 === 0) return { amount: String(seconds / 60), unit: "minutes" };
  return { amount: String(seconds), unit: "seconds" };
}

function serialize(editor: EditorState, connectionIds: readonly string[], stages: ReturnType<typeof stagePayload>[]) {
  return {
    name: editor.name.trim(),
    description: editor.description,
    maxRejects: Number(editor.maxRejects),
    rejectLimitPrompt: editor.rejectLimitPrompt.trim(),
    archiveAgentOnStageDeliver: editor.archiveAgentOnStageDeliver,
    archiveWorkspaceOnWorkflowComplete: editor.archiveWorkspaceOnWorkflowComplete,
    reuseStageAgent: editor.reuseStageAgent,
    ...catalogConnectionPatch(editor.catalogConnectionId, connectionIds),
    stages,
  };
}

function fillMessage(key: MessageKey, ...values: Array<string | number | DisplayText>): LocalizedText { const at = (language: Language) => translate(language, key, ...values.map((value) => typeof value === "object" ? display(value, language) : value)); return { "zh-CN": at("zh-CN"), en: at("en") }; }
function isDraftIssue(err: unknown): err is Error & { text: DisplayText } { return err instanceof Error && "text" in err; }
function draftIssue(key: MessageKey): never { const text = message(key); throw Object.assign(new Error(text["zh-CN"]), { text }); }

function stagePayload(stage: StageDraft, position: number, stages: StageDraft[], sourceStageId: string | null) {
  const name = stage.name.trim();
  if (!name || name.length > 80) draftIssue("templateStageNameLength");
  if (stage.promptTemplate.trim().length > 20000) draftIssue("templateStagePromptLength");
  const targetIndex = stages.findIndex((item) => item.key === stage.defaultRejectKey);
  const base = {
    position,
    ...(sourceStageId ? { id: sourceStageId } : {}),
    name,
    kind: stage.kind,
    promptTemplate: stage.promptTemplate,
    allowAgentEditTask: stage.allowAgentEditTask,
    allowAgentSpawnTasks: stage.kind === "agent" && stage.allowAgentSpawnTasks,
    allowAgentEditFutureStages: stage.kind === "agent" && stage.allowAgentEditFutureStages,
    allowAgentSubmitSetupProposal: stage.kind === "agent" && stage.allowAgentSubmitSetupProposal,
    defaultRejectPosition: targetIndex >= 0 && targetIndex < position ? targetIndex : null,
  };
  if (stage.kind === "delay") {
    if (stage.delayMode === "absolute") {
      if (!stage.waitUntilEdited && stage.waitUntilOriginal) return { ...base, waitUntil: stage.waitUntilOriginal };
      const text = stage.waitUntil.trim();
      const civilDate = new Date(`${text.slice(0, 10)}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)
        || Number.isNaN(Date.parse(text)) || Number.isNaN(civilDate.getTime()) || !civilDate.toISOString().startsWith(text.slice(0, 10))) {
        draftIssue("templateWaitUntilRequired");
      }
      return { ...base, waitUntil: text };
    }
    if (stage.delayMode === "daily") {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(stage.waitUntilTime)) draftIssue("templateDailyTimeFormat");
      const waitTimezone = stage.waitTimezone.trim() || "Asia/Shanghai";
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: waitTimezone });
      } catch {
        draftIssue("templateTimezoneInvalid");
      }
      return { ...base, waitUntilTime: stage.waitUntilTime, waitTimezone };
    }
    const amount = Number(stage.delayAmount);
    if (!Number.isInteger(amount) || amount < 1) draftIssue("templateDelayPositive");
    const factor = stage.delayUnit === "days" ? 86400 : stage.delayUnit === "hours" ? 3600 : stage.delayUnit === "minutes" ? 60 : 1;
    if (amount * factor > 365 * 86400) draftIssue("templateDelayMax");
    return { ...base, delaySeconds: amount * factor };
  }
  if (stage.kind === "human_only") return base;
  const candidates = stage.candidates.filter((item) => item.provider.trim()).map((item) => ({
    provider: item.provider.trim(),
    modeId: item.modeId.trim() || null,
    thinkingOptionId: item.thinkingOptionId.trim() || null,
  }));
  if (candidates.length > 16) draftIssue("templateCandidateLimit");
  if (stage.cwd.trim().length > 2000) draftIssue("templateDirectoryLength");
  const seen = new Set<string>();
  for (const item of candidates) {
    const slash = item.provider.indexOf("/");
    if (!item.provider.split("/", 1)[0]?.trim() || slash < 0 || !item.provider.slice(slash + 1).trim() || item.provider.length > 200) {
      draftIssue("templateCandidateFormat");
    }
    if ((item.modeId?.length ?? 0) > 2000 || (item.thinkingOptionId?.length ?? 0) > 2000) {
      draftIssue("templateCandidateOptionLength");
    }
    const key = JSON.stringify(item);
    if (seen.has(key)) draftIssue("templateCandidateDuplicate");
    seen.add(key);
  }
  let timeoutSeconds: number | null = null;
  if (stage.timeoutAmount.trim()) {
    const amount = Number(stage.timeoutAmount);
    const factor = stage.timeoutUnit === "days" ? 86400 : stage.timeoutUnit === "hours" ? 3600 : stage.timeoutUnit === "minutes" ? 60 : 1;
    const seconds = amount * factor;
    if (!Number.isFinite(amount) || !isStageTimeoutSeconds(seconds)) {
      draftIssue("templateTimeoutRange");
    }
    timeoutSeconds = seconds;
  }
  const rawLimit = stage.maxConcurrency.trim();
  let maxConcurrency: number | null = null;
  if (rawLimit) {
    const amount = Number(rawLimit);
    if (!Number.isInteger(amount) || amount < 1 || amount > 100) draftIssue("stageConcurrencyInvalid");
    maxConcurrency = amount;
  }
  const concurrencyKey = stage.concurrencyKey.trim();
  if (concurrencyKey && concurrencyKeyError(concurrencyKey)) {
    draftIssue("stageConcurrencyKeyInvalid");
  }
  return {
    ...base,
    connectionId: stage.connectionId || null,
    cwd: stage.cwd || null,
    timeoutSeconds,
    timeoutEscalation: timeoutSeconds === null ? null : stage.timeoutEscalation,
    maxConcurrency,
    concurrencyKey: concurrencyKey || null,
    isolateWorkspace: stage.isolateWorkspace,
    autoAdvance: stage.autoAdvance,
    modelCandidates: candidates,
  };
}

function localDateTimeToIso(value: string): { ok: true; iso: string } | { ok: false; error: LocalTimeIssue; choices?: Array<{ offset: string; iso: string }> } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?/.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) return { ok: false, error: "templateInvalidLocalTime" };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? "0");
  const fraction = match[7] ?? "";
  const ms = fraction ? Number(fraction.padEnd(3, "0")) : 0;
  const anchor = new Date(year, month - 1, day, hour, minute, second, ms);
  if (Number.isNaN(anchor.getTime())) return { ok: false, error: "templateInvalidLocalTime" };
  const seen = new Set<string>();
  const zoneOffsets = new Set<number>();
  for (let delta = -180; delta <= 180; delta += 15) {
    zoneOffsets.add(new Date(anchor.getTime() + delta * 60 * 1000).getTimezoneOffset());
  }
  const found: Array<{ at: number; iso: string; offset: string }> = [];
  for (const tzOffset of zoneOffsets) {
    if (!Number.isFinite(tzOffset)) continue;
    const at = Date.UTC(year, month - 1, day, hour, minute, second, ms) + tzOffset * 60 * 1000;
    const date = new Date(at);
    if (date.getTimezoneOffset() !== tzOffset) continue;
    if (
      date.getFullYear() !== year
      || date.getMonth() !== month - 1
      || date.getDate() !== day
      || date.getHours() !== hour
      || date.getMinutes() !== minute
      || date.getSeconds() !== second
      || date.getMilliseconds() !== ms
    ) continue;
    const offset = formatOffset(date);
    const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${String(second).padStart(2, "0")}${ms ? `.${String(ms).padStart(3, "0")}` : ""}${offset}`;
    if (seen.has(iso)) continue;
    seen.add(iso);
    found.push({ at, iso, offset });
  }
  found.sort((left, right) => left.at - right.at || left.offset.localeCompare(right.offset));
  const only = found[0];
  if (!only) return { ok: false, error: "templateLocalTimeGap" };
  if (found.length === 1) return { ok: true, iso: only.iso };
  return {
    ok: false,
    error: "templateLocalTimeOverlap",
    choices: found.map((item) => ({ offset: item.offset, iso: item.iso })),
  };
}

function formatOffset(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const pad = (item: number) => String(item).padStart(2, "0");
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function replaceAt<T>(items: T[], index: number, next: T): T[] {
  return items.map((item, itemIndex) => itemIndex === index ? next : item);
}
