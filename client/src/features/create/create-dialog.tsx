import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { ResourceError } from "@/components/ui/feedback";
import { useEffect, useId, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { TASK_PRIORITIES, type TaskPriority } from "@shared/vocab";
import type { AttachmentDto } from "@shared/dto/collaboration";
import type { ConnectionDto, ModelCandidate } from "@shared/dto/connection";
import type { ProjectDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { cleanProjectModelCandidates, ModelCandidatesEditor } from "@/components/model-candidates-editor";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { api } from "@/lib/api";
import { extractClipboardFiles } from "@/lib/clipboard-files";
import { resolveProjectExecutionMode } from "@/lib/dispatch-settings";
import { projectOptionText } from "@/lib/project-label";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { errorText, taskPriorityLabel, taskTypeOptionLabel } from "@/lib/labels";
import type { ModelCatalog, ModelCatalogPayload } from "@/lib/model-catalog";
import {
  detectPlatform,
  isComposingEvent,
  isSubmitModShortcut,
  submitAriaKeyShortcuts,
  type ShortcutPlatform,
} from "@/lib/shortcuts";
import { CreateTaskAttachmentDraftBar, useCreateTaskAttachments } from "./create-task-attachments";

export type CreateResult = { project: ProjectDto } | { taskId: string };

export function CreateDialog({
  kind,
  platform,
  projects,
  taskTypes = [],
  defaultProjectId,
  templates,
  templateResource,
  connections,
  dispatchEnabled = true,
  onClose,
  onRefresh,
  onCreated,
}: {
  kind: "project" | "task" | null;
  platform?: ShortcutPlatform;
  projects: ProjectDto[];
  taskTypes?: TaskTypeDto[];
  defaultProjectId: string;
  templates: WorkflowTemplateDto[];
  templateResource: { loaded: boolean; error: DisplayText | null; retry: () => void };
  connections: ConnectionDto[];
  dispatchEnabled?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onCreated: (created: CreateResult) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const effectivePlatform = platform ?? detectPlatform();
  const activeProjects = projects.filter((item) => !item.archivedAt);
  const [error, setError] = useState<DisplayText | null>(null);
  const [projectChoice, setProjectChoice] = useState(
    (activeProjects.some((item) => item.id === defaultProjectId) ? defaultProjectId : "")
      || activeProjects.find((item) => item.isDefault)?.id
      || activeProjects[0]?.id
      || "",
  );
  const [templateId, setTemplateId] = useState("");
  const [priorityChoice, setPriorityChoice] = useState<TaskPriority>("none");
  const [taskTypeChoice, setTaskTypeChoice] = useState("");
  const [startNow, setStartNow] = useState(true);
  const startHintId = useId();
  const [createdTask, setCreatedTask] = useState<Pick<TaskDto, "id" | "templateId"> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [projectConnection, setProjectConnection] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [projectModelCandidates, setProjectModelCandidates] = useState<ModelCandidate[]>([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [worktreeBase, setWorktreeBase] = useState("");
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [taskWorktreeBase, setTaskWorktreeBase] = useState("");
  const [cwdCatalog, setCwdCatalog] = useState<{
    connectionId: string;
    projects: CatalogProject[];
    catalog: ModelCatalog | null;
    error?: DisplayText;
    loading?: boolean;
  }>({ connectionId: "", projects: [], catalog: null });
  const catalogSeq = useRef(0);
  const catalogConnection = useRef("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [selectedCatalogId, setSelectedCatalogId] = useState("");
  const catalogRadio = useId();
  const importHint = useId();
  const opened = useRef<string | null>(null);
  const creating = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const [descriptionDragging, setDescriptionDragging] = useState(false);
  const attachments = useCreateTaskAttachments();
  const clearAttachments = attachments.clear;

  useEffect(() => {
    if (kind !== "project") return;
    setWorktreeBase("");
    setWorktreeEnabled(true);
    setProjectModelCandidates([]);
    setTemplateOpen(false);
  }, [kind]);

  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;

  useEffect(() => {
    const requested = projectConnection;
    const switched = catalogConnection.current !== requested;
    catalogConnection.current = requested;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    setSelectedCatalogId("");
    if (switched) setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [], catalog: null });
      return;
    }
    const connection = connectionsRef.current.find((item) => item.id === requested) ?? null;
    const snapshot = connection?.modelCatalog ?? null;
    const cachedCatalog: ModelCatalog | null = snapshot
      ? { providers: snapshot.providers, ...(snapshot.profiles ? { profiles: snapshot.profiles } : {}) }
      : null;
    setCwdCatalog((current) => ({
      connectionId: requested,
      projects: current.connectionId === requested ? current.projects : [],
      catalog: current.connectionId === requested && current.catalog ? current.catalog : cachedCatalog,
      loading: true,
    }));
    api.request<ModelCatalogPayload>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({
        connectionId: requested,
        projects: catalogProjects(payload),
        catalog: { providers: payload.providers ?? [], ...(payload.profiles ? { profiles: payload.profiles } : {}) },
        loading: false,
      });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog((current) => current.connectionId === requested
        ? { ...current, loading: false, error: errorText(err) }
        : current);
    });
  }, [projectConnection, catalogAttempt]);
  const catalogLoading = Boolean(projectConnection && cwdCatalog.connectionId === projectConnection && cwdCatalog.loading);
  const cwdProjects = cwdCatalog.connectionId === projectConnection && !catalogLoading ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === projectConnection ? cwdCatalog.error : undefined;
  const selectedCatalog = cwdProjects.find((item) => item.id === selectedCatalogId) ?? null;

  useEffect(() => {
    if (kind !== "task") {
      if (!creating.current) {
        opened.current = null;
        clearAttachments();
        setDescriptionDragging(false);
      }
      return;
    }
    if (opened.current === "task") return;
    opened.current = "task";
    const active = projects.filter((item) => !item.archivedAt);
    const preferred = active.some((item) => item.id === defaultProjectId)
      ? defaultProjectId
      : active.find((item) => item.isDefault)?.id ?? active[0]?.id ?? "";
    setProjectChoice(preferred);
    setTemplateId("");
    setTemplateOpen(false);
    setPriorityChoice("none");
    setTaskTypeChoice("");
    setStartNow(true);
    setCreatedTask(null);
    setError(null);
    setSubmitting(false);
    setDescriptionDragging(false);
    clearAttachments();
  }, [kind, projects, defaultProjectId, clearAttachments]);

  useEffect(() => {
    if (kind !== "task") return;
    setTaskWorktreeBase("");
  }, [kind, projectChoice]);

  const chosen = activeProjects.find((item) => item.id === projectChoice);
  const projectCatalogConnection = connections.find((item) => item.id === projectConnection) ?? null;
  const projectCatalogSnapshot = projectCatalogConnection?.modelCatalog ?? null;
  const liveProjectCatalog = cwdCatalog.connectionId === projectConnection ? cwdCatalog.catalog : null;
  const projectCatalog: ModelCatalog | null = liveProjectCatalog ?? (projectCatalogSnapshot
    ? { providers: projectCatalogSnapshot.providers, ...(projectCatalogSnapshot.profiles ? { profiles: projectCatalogSnapshot.profiles } : {}) }
    : null);
  const projectCatalogSources = projectConnection
    ? [{ connectionId: projectConnection, hostName: projectCatalogConnection?.name ?? projectConnection, catalog: projectCatalog }]
    : [];
  const templateList = templates ?? [];
  const defaultTemplate = templateList.find((item) => item.id === chosen?.defaultTemplateId);
  const executionMode = resolveProjectExecutionMode(chosen, dispatchEnabled, templateId || null);
  const canStartNow = executionMode.kind !== "unset";
  const willStartNow = startNow && canStartNow;
  const projectWorktree = chosen?.worktreeEnabled !== false;
  const taskTemplateId = templateId || chosen?.defaultTemplateId || "";
  const taskTemplate = templateList.find((item) => item.id === taskTemplateId);
  const noStartStage = projectWorktree && Boolean(taskTemplate && taskTemplate.stages.length > 0 && taskTemplate.stages.every((stage) => !stage.isolateWorkspace));
  const dispatchMode = executionMode.kind === "dispatch";
  let modeBadge: string | null = null;
  let modeHint: string | null = null;
  if (executionMode.kind === "template") {
    const template = templateList.find((item) => item.id === executionMode.templateId);
    modeBadge = template ? t("executionModeTemplateBadge", template.name, template.stages.length) : t("workflowTemplate");
    modeHint = template ? t("executionModeTemplateHint") : null;
  } else if (executionMode.kind === "dispatch") {
    modeBadge = t("executionModeAutoDispatch");
    modeHint = t("executionModeAutoDispatchHint");
  } else if (executionMode.kind === "direct") {
    modeBadge = t("executionModeDirect");
    modeHint = executionMode.model
      ? t("executionModeDirectModelHint", executionMode.model)
      : t("executionModeDirectHint");
  }
  const templateSelect = (
    <Field label={t("workflowTemplate")}>
      <Select name="templateId" aria-label={t("workflowTemplate")} value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
        <option value="">{chosen?.defaultTemplateId
          ? defaultTemplate ? t("followProjectDefaultNow", defaultTemplate.name) : t("followProjectDefault")
          : t("noTemplatePreference")}</option>
        {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}{chosen?.defaultTemplateId === item.id ? t("projectDefault") : ""}</option>)}
      </Select>
    </Field>
  );

  async function uploadPendingAttachments(taskId: string): Promise<void> {
    const drafts = attachments.draftsRef.current;
    for (const draft of drafts) {
      if (draft.uploadedAttachmentId) continue;
      const formData = new FormData();
      formData.set("file", draft.file);
      const uploaded = await api.upload<{ attachment: AttachmentDto }>(
        `/api/tasks/${encodeURIComponent(taskId)}/attachments`,
        formData,
      );
      attachments.markUploaded(draft.localId, uploaded.attachment.id);
    }
  }

  function handleDescriptionPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (submitting || creating.current) return;
    const files = extractClipboardFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    const issue = attachments.addFiles(files);
    setError(issue);
  }

  function handleDescriptionDrop(event: DragEvent<HTMLDivElement>) {
    setDescriptionDragging(false);
    if (submitting || creating.current) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    const issue = attachments.addFiles(files);
    setError(issue);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || creating.current) return;
    creating.current = true;
    setDescriptionDragging(false);
    const form = new FormData(event.currentTarget);
    setError(null);
    setSubmitting(true);
    try {
      if (kind === "project") {
        const template = String(form.get("defaultTemplateId") ?? "");
        const connection = String(form.get("defaultConnectionId") ?? "");
        const { project } = await api.request<{ project: ProjectDto }>("/api/projects", {
          method: "POST",
          body: JSON.stringify({
            name: form.get("name"),
            summary: form.get("summary"),
            defaultTemplateId: template || null,
            defaultConnectionId: connection || null,
            defaultCwd: form.get("defaultCwd") ?? "",
            defaultModelCandidates: cleanProjectModelCandidates(projectModelCandidates),
            defaultPromptTemplate: String(form.get("defaultPromptTemplate") ?? ""),
            worktreeBase: worktreeBase || null,
            worktreeEnabled,
            maxConcurrency: Number(form.get("maxConcurrency") ?? 0),
          }),
        });
        onCreated({ project });
        return;
      }
      const worktree = {
        worktreeEnabled: null,
        worktreeBase: chosen?.worktreeEnabled === false || taskWorktreeBase === "" ? null : taskWorktreeBase,
      };
      const startBody = JSON.stringify({ ...(templateId ? { templateId } : {}), ...worktree });
      if (createdTask) {
        const path = `/api/tasks/${createdTask.id}`;
        if (attachments.draftsRef.current.some((item) => !item.uploadedAttachmentId)) {
          try {
            await uploadPendingAttachments(createdTask.id);
          } catch (err) {
            setError(wrapMessage(
              willStartNow ? "taskCreatedAttachmentsFailedNotStarted" : "taskCreatedAttachmentsFailed",
              errorText(err),
            ));
            return;
          }
        }
        if (!willStartNow) {
          clearAttachments();
          onCreated({ taskId: createdTask.id });
          return;
        }
        try {
          if (!templateId && createdTask.templateId) {
            await api.request(path, { method: "PATCH", body: JSON.stringify({ templateId: null }) });
            setCreatedTask({ id: createdTask.id, templateId: null });
          }
          await api.request(`${path}/start`, { method: "POST", body: startBody });
        } catch (err) {
          setError(wrapMessage("taskCreatedWithoutStarting", errorText(err)));
          return;
        }
        clearAttachments();
        onCreated({ taskId: createdTask.id });
        return;
      }
      const created = await api.request<{ task: TaskDto }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          projectId: projectChoice,
          templateId: templateId || null,
          title: form.get("title"),
          description: form.get("description"),
          acceptanceCriteria: form.get("acceptanceCriteria"),
          nextAction: form.get("nextAction"),
          priority: priorityChoice,
          taskTypeId: taskTypeChoice || null,
          ...worktree,
        }),
      });
      if (attachments.draftsRef.current.some((item) => !item.uploadedAttachmentId)) {
        try {
          await uploadPendingAttachments(created.task.id);
        } catch (err) {
          setCreatedTask({ id: created.task.id, templateId: created.task.templateId });
          onRefresh();
          setError(wrapMessage(
            willStartNow ? "taskCreatedAttachmentsFailedNotStarted" : "taskCreatedAttachmentsFailed",
            errorText(err),
          ));
          return;
        }
      }
      if (willStartNow) {
        try {
          await api.request(`/api/tasks/${created.task.id}/start`, { method: "POST", body: startBody });
        } catch (err) {
          setCreatedTask({ id: created.task.id, templateId: created.task.templateId });
          onRefresh();
          setError(wrapMessage("taskCreatedWithoutStarting", errorText(err)));
          return;
        }
      }
      clearAttachments();
      onCreated({ taskId: created.task.id });
    } catch (err) {
      setError(errorText(err));
    } finally {
      creating.current = false;
      setSubmitting(false);
    }
  }

  function chooseCatalog(id: string) {
    if (creating.current) return;
    setError(null);
    if (!id) {
      const current = cwdProjects.find((item) => item.id === selectedCatalogId);
      setSelectedCatalogId("");
      if (current && defaultCwd === current.rootPath) setDefaultCwd("");
      return;
    }
    const project = cwdProjects.find((item) => item.id === id);
    if (!project) return;
    setSelectedCatalogId(project.id);
    setDefaultCwd(project.rootPath);
  }

  async function importSelected() {
    const project = selectedCatalog;
    if (submitting || creating.current || !project || !projectConnection || cwdCatalog.connectionId !== projectConnection) return;
    const name = project.name.trim();
    const root = project.rootPath.trim();
    if (!name) {
      setError(message("importNameMissing"));
      return;
    }
    if (name.length > 80) {
      setError(message("importNameTooLong"));
      return;
    }
    if (!root || root.length > 2000) {
      setError(message("importPathTooLong"));
      return;
    }
    creating.current = true;
    setError(null);
    setSubmitting(true);
    try {
      const { project: created } = await api.request<{ project: ProjectDto }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          importPaseo: true,
          name,
          defaultConnectionId: projectConnection,
          defaultCwd: root,
        }),
      });
      onCreated({ project: created });
    } catch (err) {
      setError(errorText(err));
    } finally {
      creating.current = false;
      setSubmitting(false);
    }
  }

  function handleDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (kind !== "task") return;
    const nativeEvent = event.nativeEvent;
    if (nativeEvent.defaultPrevented || isComposingEvent(nativeEvent)) return;
    if (!isSubmitModShortcut(nativeEvent)) return;
    event.preventDefault();
    if (nativeEvent.repeat || submitting || creating.current) return;
    formRef.current?.requestSubmit();
  }

  const submitLabel = createdTask
    ? (attachments.hasPendingUploads
      ? (willStartNow ? t("retryUploadAndStart") : t("retryUploadingAttachments"))
      : (willStartNow ? t("retryStartingWorkflow") : t("openTask")))
    : t("save");
  const showOpenTaskButton = Boolean(createdTask && (attachments.hasPendingUploads || willStartNow));

  return (
    <Dialog
      open={kind !== null}
      onOpenChange={(open) => { if (!open && !creating.current) { clearAttachments(); setDescriptionDragging(false); onClose(); } }}
      title={kind === "project" ? t("newProject") : t("newTask")}
      onKeyDown={kind === "task" ? handleDialogKeyDown : undefined}
    >
      <form ref={formRef} className="form-grid" onSubmit={submit}>
        {!templateResource.loaded && !templateResource.error ? <p className="tiny" role="status">{t("loadingWorkflowTemplates")}</p> : null}
        <ResourceError label={t("workflowTemplates")} resource={templateResource} />
        {kind === "project" ? (
          <>
            <ConstraintField label={t("name")}><input name="name" required /></ConstraintField>
            <Field label={t("summary")}><input name="summary" /></Field>
            <Field label={t("defaultPaseoConnection")}>
              <Select name="defaultConnectionId" value={projectConnection} onChange={(event) => setProjectConnection(event.target.value)}>
                <option value="">{t("none")}</option>
                {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </Select>
            </Field>
            <fieldset className="catalog-projects">
              <legend>{t("linkAPaseoProject")}</legend>
              {!projectConnection ? <p className="tiny">{t("importNoHost")}</p> : <p id={importHint} className="tiny">{t("importPaseoHint")}</p>}
              {projectConnection && catalogError ? (
                <>
                  <p className="note bad" role="alert">{display(catalogError, language)}</p>
                  <Button type="button" variant="outline" onClick={() => setCatalogAttempt((value) => value + 1)}>{t("retry")}</Button>
                </>
              ) : null}
              {catalogLoading ? <p className="tiny" role="status">{t("importCatalogLoading")}</p> : null}
              {projectConnection && !catalogError && !catalogLoading && cwdProjects.length === 0 ? <p className="tiny" role="status">{t("importNoProjects")}</p> : null}
              {cwdProjects.length > 0 ? (
                <>
                  <label className="choice">
                    <input type="radio" name={catalogRadio} checked={!selectedCatalog} onChange={() => chooseCatalog("")} />
                    <span>{t("doNotLink")}</span>
                  </label>
                  {cwdProjects.map((item) => (
                    <label className="choice" key={item.id}>
                      <input type="radio" name={catalogRadio} checked={selectedCatalog?.id === item.id} onChange={() => chooseCatalog(item.id)} />
                      <span>
                        <span className="catalog-project-name">{item.name}</span>
                        <span className="catalog-project-root">{item.rootPath}</span>
                      </span>
                    </label>
                  ))}
                  {selectedCatalog ? null : <p className="tiny">{t("importChooseFirst")}</p>}
                  <Button type="button" className="catalog-import" disabled={!selectedCatalog || submitting} aria-describedby={importHint} onClick={() => void importSelected()}>{t("importPaseoProject")}</Button>
                </>
              ) : null}
            </fieldset>
            <Field label={t("defaultWorkingDirectory")} hint={t("canBeEditedManually")}>
              <input name="defaultCwd" value={defaultCwd} onChange={(event) => setDefaultCwd(event.target.value)} />
            </Field>
            <div className="field">
              <span className="field-label">{t("modelCandidates")}</span>
              <span className="field-hint">{t("modelCandidatesHint")}</span>
              <ModelCandidatesEditor
                value={projectModelCandidates}
                onChange={setProjectModelCandidates}
                sources={projectCatalogSources}
                onRefresh={projectConnection ? () => setCatalogAttempt((value) => value + 1) : undefined}
                refreshing={catalogLoading}
                disabled={submitting}
              />
            </div>
            <label className="tiny"><input type="checkbox" checked={worktreeEnabled} onChange={(event) => setWorktreeEnabled(event.target.checked)} />{t("worktreeEnabledLabel")}</label>
            <WorktreeBaseField connectionId={projectConnection} cwd={defaultCwd} value={worktreeBase} onChange={setWorktreeBase} />
            <ConstraintField label={t("concurrencyLimit")} hint={t("concurrencyLimitHint")}><input name="maxConcurrency" type="number" min={0} max={100} defaultValue={0} /></ConstraintField>
            <p className="field-hint">{t("schedulingGlobalHint")}</p>
            <Disclosure className="stage-advanced" summary={t("projectWorkflowDefaults")}>
              <div className="form-grid">
                <p className="field-hint">{t("projectWorkflowDefaultsHint")}</p>
                <Field label={t("defaultTemplate")}>
                  <Select name="defaultTemplateId" defaultValue="">
                    <option value="">{t("none")}</option>
                    {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </Select>
                </Field>
                <Field label={t("defaultExecutionPrompt")} hint={t("defaultExecutionPromptHint")}>
                  <textarea name="defaultPromptTemplate" rows={3} />
                </Field>
              </div>
            </Disclosure>
          </>
        ) : (
          <>
            <Field label={t("project")}>
              <Select aria-label={t("project")} value={projectChoice} disabled={submitting || Boolean(createdTask)} onChange={(event) => {
                if (creating.current || createdTask) return;
                const next = event.target.value;
                setProjectChoice(next);
                setTemplateId("");
                setTemplateOpen(false);
              }}>
                {activeProjects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
              </Select>
            </Field>
            {chosen?.defaultTemplateId ? templateSelect : (
              <Disclosure
                className="stage-advanced"
                summary={t("workflowTemplateOptional")}
                open={templateOpen || Boolean(templateId)}
                onOpenChange={setTemplateOpen}
              >
                <div className="form-grid">
                  {templateSelect}
                  <p className="field-hint">{t("workflowTemplateOptionalHint")}</p>
                </div>
              </Disclosure>
            )}
            {modeBadge ? (
              <div className="execution-mode-line">
                <Badge tone="primary">{modeBadge}</Badge>
                {modeHint ? <span className="execution-mode-hint">{modeHint}</span> : null}
              </div>
            ) : null}
            <label className="tiny"><input type="checkbox" checked={willStartNow} disabled={!canStartNow} aria-describedby={templateId ? startHintId : undefined} onChange={(event) => setStartNow(event.target.checked)} />{t("startAfterCreating")}</label>
            {templateId ? <p className="tiny" id={startHintId}>{t("createTaskHelp")}</p> : null}
            {!willStartNow ? <p className="tiny">{t("createTaskDeferredHelp")}</p> : null}
            <ConstraintField label={t("title")}><input name="title" required /></ConstraintField>
            <Field label={t("taskPriority")}>
              <Select aria-label={t("taskPriority")} value={priorityChoice} onChange={(event) => {
                const next = event.target.value;
                if (TASK_PRIORITIES.some((item) => item === next)) setPriorityChoice(next as TaskPriority);
              }}>
                {TASK_PRIORITIES.map((item) => <option key={item} value={item}>{taskPriorityLabel(item, language)}</option>)}
              </Select>
            </Field>
            <div
              className={descriptionDragging ? "create-description-field dragging" : "create-description-field"}
              onDragOver={(event) => {
                if (submitting || creating.current || !event.dataTransfer?.types?.includes("Files")) return;
                event.preventDefault();
                setDescriptionDragging(true);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDescriptionDragging(false);
              }}
              onDrop={handleDescriptionDrop}
            >
              <Field label={t("description")} hint={t("createTaskDescriptionPasteHint")}>
                <textarea name="description" onPaste={handleDescriptionPaste} />
              </Field>
              {descriptionDragging ? <p className="tiny comment-drop-hint">{t("createTaskDropActive")}</p> : null}
              <CreateTaskAttachmentDraftBar
                pendingUploads={attachments.pendingUploads}
                disabled={submitting}
                onRemove={(localId) => {
                  if (submitting || creating.current) return;
                  setError(null);
                  attachments.remove(localId);
                }}
              />
            </div>
            {projectWorktree && !dispatchMode ? (
              <>
                <WorktreeBaseField
                  connectionId={chosen?.defaultConnectionId ?? ""}
                  cwd={chosen?.defaultCwd ?? ""}
                  value={taskWorktreeBase}
                  emptyLabel={chosen?.worktreeBase ? t("followProjectBase", chosen.worktreeBase) : t("followProjectPaseoDefault")}
                  onChange={setTaskWorktreeBase}
                />
                {!chosen?.defaultConnectionId || !(chosen.defaultCwd ?? "").trim() ? <p className="note">{t("worktreeBaseNeedsProjectDir")}</p> : null}
                {noStartStage ? <p className="tiny" role="status">{t("worktreeNoStartStage")}</p> : null}
              </>
            ) : null}
            <Disclosure className="stage-advanced" summary={t("advancedSettings")}>
              <Field label={t("taskType")}>
                <Select aria-label={t("taskType")} value={taskTypeChoice} onChange={(event) => setTaskTypeChoice(event.target.value)}>
                  <option value="">{t("taskTypeNone")}</option>
                  {taskTypes.filter((item) => item.enabled).map((item) => (
                    <option key={item.id} value={item.id}>{taskTypeOptionLabel(item, language)}</option>
                  ))}
                </Select>
              </Field>
              <Field label={t("nextStep")}><input name="nextAction" /></Field>
              <Field label={t("acceptanceCriteria")}><textarea name="acceptanceCriteria" /></Field>
            </Disclosure>
          </>
        )}
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button
            type="submit"
            disabled={submitting}
            aria-keyshortcuts={kind === "task" ? submitAriaKeyShortcuts(effectivePlatform) : undefined}
          >
            {submitLabel}
          </Button>
          {showOpenTaskButton ? (
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => {
                if (creating.current || !createdTask) return;
                clearAttachments();
                onCreated({ taskId: createdTask.id });
              }}
            >
              {t("openTask")}
            </Button>
          ) : null}
          {kind === "task" ? (
            <span className="tiny create-submit-hint">
              {t(effectivePlatform === "apple" ? "createTaskSubmitHintApple" : "createTaskSubmitHintOther")}
            </span>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
