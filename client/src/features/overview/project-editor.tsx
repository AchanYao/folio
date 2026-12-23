import type { ConnectionDto, ModelCandidate } from "@shared/dto/connection";
import type { ProjectDto } from "@shared/dto/task";
import type { SchedulingPolicy } from "@shared/vocab";
import { TASK_STATUSES } from "@shared/vocab";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { useLanguage, useTranslator } from "@/lib/language";
import { display, message, type DisplayText } from "@/lib/messages";
import { notify, usePending } from "@/components/ui/feedback";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { cleanProjectModelCandidates, ModelCandidatesEditor } from "@/components/model-candidates-editor";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { ApiError, api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { errorText } from "@/lib/labels";
import type { ModelCatalog, ModelCatalogPayload } from "@/lib/model-catalog";
import { worktreeBasePatch } from "@/lib/worktree-base-patch";
import { type FormEvent, useEffect, useRef, useState } from "react";

export function ProjectEditor({
  project,
  templates,
  templatesLoaded,
  connections,
  focusDeleteButton,
  deleteButtonRef,
  onFocusedDelete,
  onClose,
  onSaved,
  onRefresh,
  onOpenScheduling,
  onOpenDispatchSettings,
  onRequestDelete,
}: {
  project: ProjectDto | null;
  templates: WorkflowTemplateDto[];
  templatesLoaded: boolean;
  connections: ConnectionDto[];
  focusDeleteButton: boolean;
  deleteButtonRef: { current: HTMLButtonElement | null };
  onFocusedDelete: () => void;
  onClose: () => void;
  onSaved: () => void;
  onRefresh?: () => void;
  onOpenScheduling: () => void;
  onOpenDispatchSettings?: () => void;
  onRequestDelete: (project: ProjectDto, trigger: HTMLElement) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const [templateId, setTemplateId] = useState(project?.defaultTemplateId ?? "");
  const [connectionId, setConnectionId] = useState(project?.defaultConnectionId ?? "");
  const [defaultCwd, setDefaultCwd] = useState(project?.defaultCwd ?? "");
  const [modelCandidates, setModelCandidates] = useState<ModelCandidate[]>(project?.defaultModelCandidates ?? []);
  const [defaultPromptTemplate, setDefaultPromptTemplate] = useState(project?.defaultPromptTemplate ?? "");
  const [worktreeBase, setWorktreeBase] = useState(project?.worktreeBase ?? "");
  const [worktreeEnabled, setWorktreeEnabled] = useState(project?.worktreeEnabled !== false);
  const [globalRule, setGlobalRule] = useState<SchedulingPolicy | "loading" | "unavailable">("loading");
  const op = usePending();
  const worktreeBaseTouched = useRef(false);
  const worktreeEnabledTouched = useRef(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const [catalogState, setCatalogState] = useState<{
    connectionId: string;
    projects: CatalogProject[];
    catalog: ModelCatalog | null;
    loading?: boolean;
    error?: DisplayText;
  }>({ connectionId: "", projects: [], catalog: null });
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const catalogSeq = useRef(0);
  const previousCatalogConnection = useRef<string | null>(null);
  const keepCwd = useRef(true);
  const projectId = project?.id;
  const projectRef = useRef(project);
  projectRef.current = project;
  useEffect(() => {
    const current = projectRef.current;
    setError(null);
    setTemplateId(current?.defaultTemplateId ?? "");
    setConnectionId(current?.defaultConnectionId ?? "");
    setDefaultCwd(current?.defaultCwd ?? "");
    setModelCandidates(current?.defaultModelCandidates ?? []);
    setDefaultPromptTemplate(current?.defaultPromptTemplate ?? "");
    setWorktreeBase(current?.worktreeBase ?? "");
    setWorktreeEnabled(current?.worktreeEnabled !== false);
    worktreeBaseTouched.current = false;
    worktreeEnabledTouched.current = false;
    keepCwd.current = true;
  }, [projectId]);
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  useEffect(() => {
    if (!projectId) return;
    let stop = false;
    setGlobalRule("loading");
    api.request<{ schedulingPolicy?: unknown }>("/api/settings/scheduling").then((payload) => {
      if (stop) return;
      setGlobalRule(payload.schedulingPolicy === "earlier_first" ? "earlier_first" : payload.schedulingPolicy === "continue_current" ? "continue_current" : "unavailable");
    }).catch(() => {
      if (!stop) setGlobalRule("unavailable");
    });
    return () => { stop = true; };
  }, [projectId]);
  useEffect(() => {
    const requested = connectionId;
    const connectionChanged = previousCatalogConnection.current !== requested;
    previousCatalogConnection.current = requested;
    if (connectionChanged) {
      if (keepCwd.current) keepCwd.current = false;
      else setDefaultCwd("");
    }
    if (!requested) {
      setCatalogState({ connectionId: "", projects: [], catalog: null });
      return;
    }
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    const connection = connectionsRef.current.find((item) => item.id === requested) ?? null;
    const snapshot = connection?.modelCatalog ?? null;
    const cachedCatalog: ModelCatalog | null = snapshot
      ? { providers: snapshot.providers, ...(snapshot.profiles ? { profiles: snapshot.profiles } : {}) }
      : null;
    setCatalogState((current) => ({
      connectionId: requested,
      projects: current.connectionId === requested ? current.projects : [],
      catalog: current.connectionId === requested && current.catalog ? current.catalog : cachedCatalog,
      loading: true,
    }));
    api.request<ModelCatalogPayload>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCatalogState({
        connectionId: requested,
        projects: catalogProjects(payload),
        catalog: { providers: payload.providers ?? [], ...(payload.profiles ? { profiles: payload.profiles } : {}) },
        loading: false,
      });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCatalogState((current) => current.connectionId === requested
        ? { ...current, loading: false, error: errorText(err) }
        : current);
    });
  }, [connectionId, catalogAttempt]);
  const activeCatalog = catalogState.connectionId === connectionId ? catalogState : null;
  const cwdProjects = activeCatalog?.projects ?? [];
  const catalogError = activeCatalog?.error;
  const catalogLoading = activeCatalog?.loading ?? false;
  const selectedConnection = connections.find((item) => item.id === connectionId) ?? null;
  const snapshot = selectedConnection?.modelCatalog ?? null;
  const selectedCatalog: ModelCatalog | null = activeCatalog?.catalog ?? (snapshot
    ? { providers: snapshot.providers, ...(snapshot.profiles ? { profiles: snapshot.profiles } : {}) }
    : null);
  const modelSources = connectionId
    ? [{ connectionId, hostName: selectedConnection?.name ?? connectionId, catalog: selectedCatalog }]
    : [];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || !op.begin()) return;
    setError(null);
    const form = new FormData(event.currentTarget);
    const templateId = String(form.get("defaultTemplateId") ?? "");
    const connectionId = String(form.get("defaultConnectionId") ?? "");
    try {
      await api.request(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          version: project.version,
          name: form.get("name"),
          summary: form.get("summary"),
          defaultTemplateId: templateId || null,
          defaultConnectionId: connectionId || null,
          defaultCwd: form.get("defaultCwd"),
          defaultModelCandidates: cleanProjectModelCandidates(modelCandidates),
          defaultPromptTemplate,
          ...worktreeBasePatch(worktreeBaseTouched.current, worktreeBase),
          ...(worktreeEnabledTouched.current ? { worktreeEnabled } : {}),
        }),
      });
      notify(message("projectSaved"));
      onSaved();
    } catch (err) {
      setError(errorText(err));
      if (err instanceof ApiError && err.status === 409) {
        onRefresh?.();
      }
    } finally { op.end(); }
  }
  async function toggleArchive() {
    if (!project || project.isDefault || !op.begin()) return;
    setError(null);
    const nextArchived = !project.archivedAt;
    try {
      await api.request(`/api/projects/${project.id}`, {
        method: "PATCH",
        body: JSON.stringify({ version: project.version, archived: nextArchived }),
      });
      notify(nextArchived ? message("projectArchivedToast", project.name) : message("projectRestoredToast", project.name));
      onSaved();
    } catch (err) {
      setError(errorText(err));
      if (err instanceof ApiError && err.status === 409) {
        onRefresh?.();
      }
    } finally { op.end(); }
  }
  const projectTaskTotal = project
    ? TASK_STATUSES.reduce((sum, status) => sum + project.counts[status], 0)
    : 0;
  useEffect(() => {
    if (!error) return;
    (actionsRef.current ?? errorRef.current)?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t("editProject")}
      onOpenAutoFocus={(event) => {
        if (!focusDeleteButton) return;
        event.preventDefault();
        deleteButtonRef.current?.focus();
        onFocusedDelete();
      }}
    >
      {project ? (
        <form className="form-grid" onSubmit={submit}>
          {project.archivedAt ? (
            <div className="project-editor-status">
              <Badge tone="neutral">{t("archivedBadge")}</Badge>
              <span className="tiny">{t("archivedProjectArchivedOn", project.archivedAt.slice(0, 10))}</span>
            </div>
          ) : null}
          <ConstraintField label={t("name")}><input name="name" required defaultValue={project.name} /></ConstraintField>
          <Field label={t("summary")}><input name="summary" defaultValue={project.summary} /></Field>
          <Field label={t("defaultPaseoConnection")}>
            <Select name="defaultConnectionId" value={connectionId} onChange={(event) => setConnectionId(event.target.value)}>
              <option value="">{t("noDefaultConnection")}</option>
              {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </Select>
          </Field>
          <Field label={t("linkAPaseoProject")} hint={t("optional")}>
            <Select aria-label={t("linkAPaseoProject")} value={cwdProjects.find((item) => item.rootPath === defaultCwd)?.id ?? ""} onChange={(event) => {
              const id = event.target.value;
              if (!id) {
                if (cwdProjects.some((item) => item.rootPath === defaultCwd)) setDefaultCwd("");
                return;
              }
              const found = cwdProjects.find((item) => item.id === id);
              if (found) setDefaultCwd(found.rootPath);
            }}>
              <option value="">{t("doNotLink")}</option>
              {cwdProjects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
            </Select>
          </Field>
          <Field label={t("defaultWorkingDirectory")} hint={t("canBeEditedManually")}>
            <input name="defaultCwd" value={defaultCwd} placeholder={t("optionalEachStageCanOverride")} onChange={(event) => setDefaultCwd(event.target.value)} />
          </Field>
          {catalogError ? <p className="note bad">{display(catalogError, language)}</p> : null}
          <div className="field">
            <span className="field-label">{t("modelCandidates")}</span>
            <span className="field-hint">{t("modelCandidatesHint")}</span>
            <ModelCandidatesEditor
              value={modelCandidates}
              onChange={setModelCandidates}
              sources={modelSources}
              onRefresh={connectionId ? () => setCatalogAttempt((value) => value + 1) : undefined}
              refreshing={catalogLoading}
              disabled={op.pending}
            />
          </div>
          <label className="tiny"><input type="checkbox" checked={worktreeEnabled} onChange={(event) => {
            worktreeEnabledTouched.current = true;
            setWorktreeEnabled(event.target.checked);
          }} />{t("worktreeEnabledLabel")}</label>
          <WorktreeBaseField connectionId={connectionId} cwd={defaultCwd} value={worktreeBase} onChange={(value) => {
            worktreeBaseTouched.current = true;
            setWorktreeBase(value);
          }} />
          <div className="settings-scheduling-summary">
            <span className="field-label">{t("schedulingSummary")}</span>
            <p className="field-hint">{globalRule === "loading"
              ? t("schedulingSummaryLoading")
              : globalRule === "unavailable"
                ? t("schedulingSummaryUnavailable")
                : t("schedulingSummaryBody", project.maxConcurrency === 0 ? t("unlimited") : project.maxConcurrency, globalRule === "earlier_first" ? t("schedulingEarlierFirst") : t("schedulingContinueCurrent"))}</p>
            <div className="detail-actions">
              <Button type="button" variant="outline" onClick={() => { onClose(); onOpenScheduling(); }}>{t("openSchedulingSettings")}</Button>
              {project.isDefault ? <Button type="button" variant="outline" onClick={() => { onClose(); onOpenDispatchSettings?.(); }}>{t("openDispatchSettings")}</Button> : null}
            </div>
          </div>
          <Disclosure key={project.id} className="stage-advanced" defaultOpen={Boolean(project.defaultTemplateId)} summary={t("projectWorkflowDefaults")}>
            <div className="form-grid">
              <p className="field-hint">{t("projectWorkflowDefaultsHint")}</p>
              <Field label={t("defaultTemplate")}>
                <Select name="defaultTemplateId" value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                  <option value="">{t("noDefaultTemplate")}</option>
                  {templateId && !templates.some((item) => item.id === templateId) ? (
                    <option value={templateId}>{templatesLoaded ? t("currentTemplateIsUnavailable") : t("currentTemplateIsNotLoaded")}</option>
                  ) : null}
                  {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </Select>
              </Field>
              <Field label={t("defaultExecutionPrompt")} hint={t("defaultExecutionPromptHint")}>
                <textarea name="defaultPromptTemplate" rows={3} value={defaultPromptTemplate} onChange={(event) => setDefaultPromptTemplate(event.target.value)} />
              </Field>
            </div>
          </Disclosure>
          {error ? <p ref={errorRef} className="note bad" role="alert">{display(error, language)}</p> : null}
          <div ref={actionsRef} className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? t("saving") : t("saveProject")}</Button>
            {project.isDefault ? null : (
              <Button type="button" variant="outline" disabled={op.pending} onClick={() => { void toggleArchive(); }}>
                {!project.archivedAt ? t("archiveProject") : t("restoreProject")}
              </Button>
            )}
          </div>
          <div className="project-editor-danger">
            {project.isDefault ? (
              <p className="tiny">{t("defaultProjectProtected")}</p>
            ) : (
              <>
                <p className="tiny">{t("projectDangerZoneHint", projectTaskTotal)}</p>
                <Button disabled={op.pending} ref={deleteButtonRef} type="button" variant="quiet-danger" size="sm" onClick={(event) => onRequestDelete(project, event.currentTarget)}>
                  {t("deleteProject")}
                </Button>
              </>
            )}
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}
