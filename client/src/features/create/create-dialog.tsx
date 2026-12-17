import { display, message, wrapMessage, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { ResourceError } from "@/components/ui/feedback";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { TASK_PRIORITIES, type TaskPriority } from "@shared/vocab";
import type { ConnectionDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto } from "@shared/dto/task";
import type { WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { api } from "@/lib/api";
import { projectOptionText } from "@/lib/project-label";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { errorText, taskPriorityLabel } from "@/lib/labels";

export type CreateResult = { project: ProjectDto } | { taskId: string };

export function CreateDialog({
  kind,
  projects,
  defaultProjectId,
  templates,
  templateResource,
  connections,
  onClose,
  onRefresh,
  onCreated,
}: {
  kind: "project" | "task" | null;
  projects: ProjectDto[];
  defaultProjectId: string;
  templates: WorkflowTemplateDto[];
  templateResource: { loaded: boolean; error: DisplayText | null; retry: () => void };
  connections: ConnectionDto[];
  onClose: () => void;
  onRefresh: () => void;
  onCreated: (created: CreateResult) => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const [projectChoice, setProjectChoice] = useState(defaultProjectId || projects.find((item) => item.isDefault)?.id || projects[0]?.id || "");
  const [templateId, setTemplateId] = useState("");
  const [priorityChoice, setPriorityChoice] = useState<TaskPriority>("none");
  const [startNow, setStartNow] = useState(true);
  const startHintId = useId();
  const [createdTask, setCreatedTask] = useState<Pick<TaskDto, "id" | "templateId"> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [projectConnection, setProjectConnection] = useState("");
  const [defaultCwd, setDefaultCwd] = useState("");
  const [worktreeBase, setWorktreeBase] = useState("");
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [taskWorktreeBase, setTaskWorktreeBase] = useState("");
  const [cwdCatalog, setCwdCatalog] = useState<{ connectionId: string; projects: CatalogProject[]; error?: DisplayText; loading?: boolean }>({ connectionId: "", projects: [] });
  const catalogSeq = useRef(0);
  const catalogConnection = useRef("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [selectedCatalogId, setSelectedCatalogId] = useState("");
  const catalogRadio = useId();
  const importHint = useId();
  const opened = useRef<string | null>(null);
  const creating = useRef(false);

  useEffect(() => {
    if (kind !== "project") return;
    setWorktreeBase("");
    setWorktreeEnabled(true);
  }, [kind]);

  useEffect(() => {
    const requested = projectConnection;
    const switched = catalogConnection.current !== requested;
    catalogConnection.current = requested;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    setSelectedCatalogId("");
    if (switched) setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [] });
      return;
    }
    setCwdCatalog({ connectionId: requested, projects: [], loading: true });
    api.request<{ projects?: CatalogProject[]; workspaces?: Array<{ id?: string; cwd: string; title?: string | null }> }>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: catalogProjects(payload) });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: [], error: errorText(err) });
    });
  }, [projectConnection, catalogAttempt]);
  const catalogLoading = Boolean(projectConnection && cwdCatalog.connectionId === projectConnection && cwdCatalog.loading);
  const cwdProjects = cwdCatalog.connectionId === projectConnection && !catalogLoading ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === projectConnection ? cwdCatalog.error : undefined;
  const selectedCatalog = cwdProjects.find((item) => item.id === selectedCatalogId) ?? null;

  useEffect(() => {
    if (kind !== "task") {
      if (!creating.current) opened.current = null;
      return;
    }
    if (opened.current === "task") return;
    opened.current = "task";
    const preferred = projects.some((item) => item.id === defaultProjectId)
      ? defaultProjectId
      : projects.find((item) => item.isDefault)?.id ?? projects[0]?.id ?? "";
    setProjectChoice(preferred);
    setTemplateId("");
    setPriorityChoice("none");
    setStartNow(true);
    setCreatedTask(null);
    setError(null);
    setSubmitting(false);
  }, [kind, projects, defaultProjectId]);

  useEffect(() => {
    if (kind !== "task") return;
    setTaskWorktreeBase("");
  }, [kind, projectChoice]);

  const chosen = projects.find((item) => item.id === projectChoice);
  const templateList = templates ?? [];
  const defaultTemplate = templateList.find((item) => item.id === chosen?.defaultTemplateId);
  const canStartNow = Boolean(templateId || chosen?.defaultTemplateId);
  const willStartNow = startNow && canStartNow;
  const projectWorktree = chosen?.worktreeEnabled !== false;
  const taskTemplateId = templateId || chosen?.defaultTemplateId || "";
  const taskTemplate = templateList.find((item) => item.id === taskTemplateId);
  const noStartStage = projectWorktree && Boolean(taskTemplate && taskTemplate.stages.length > 0 && taskTemplate.stages.every((stage) => !stage.isolateWorkspace));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || creating.current) return;
    creating.current = true;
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
        if (!templateId && createdTask.templateId) {
          await api.request(path, { method: "PATCH", body: JSON.stringify({ templateId: null }) });
          setCreatedTask({ id: createdTask.id, templateId: null });
        }
        await api.request(`${path}/start`, { method: "POST", body: startBody });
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
          ...worktree,
        }),
      });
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

  return (
    <Dialog open={kind !== null} onOpenChange={(open) => { if (!open && !creating.current) onClose(); }} title={kind === "project" ? t("newProject") : t("newTask")}>
      <form className="form-grid" onSubmit={submit}>
        {!templateResource.loaded && !templateResource.error ? <p className="tiny" role="status">{t("loadingWorkflowTemplates")}</p> : null}
        <ResourceError label={t("workflowTemplates")} resource={templateResource} />
        {kind === "project" ? (
          <>
            <ConstraintField label={t("name")}><input name="name" required /></ConstraintField>
            <Field label={t("summary")}><input name="summary" /></Field>
            <Field label={t("defaultTemplate")}>
              <Select name="defaultTemplateId" defaultValue="">
                <option value="">{t("none")}</option>
                {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </Select>
            </Field>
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
            <label className="tiny"><input type="checkbox" checked={worktreeEnabled} onChange={(event) => setWorktreeEnabled(event.target.checked)} />{t("worktreeEnabledLabel")}</label>
            <WorktreeBaseField connectionId={projectConnection} cwd={defaultCwd} value={worktreeBase} onChange={setWorktreeBase} />
            <ConstraintField label={t("concurrencyLimit")} hint={t("concurrencyLimitHint")}><input name="maxConcurrency" type="number" min={0} max={100} defaultValue={0} /></ConstraintField>
            <p className="field-hint">{t("schedulingGlobalHint")}</p>
          </>
        ) : (
          <>
            <Field label={t("project")}>
              <Select aria-label={t("project")} value={projectChoice} disabled={submitting || Boolean(createdTask)} onChange={(event) => {
                if (creating.current || createdTask) return;
                const next = event.target.value;
                setProjectChoice(next);
                setTemplateId("");
              }}>
                {projects.map((project) => <option key={project.id} value={project.id}>{projectOptionText(project.name, project.isDefault, t("defaultProjectMark"))}</option>)}
              </Select>
            </Field>
            <Field label={t("workflowTemplate")}>
              <Select aria-label={t("workflowTemplate")} value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                <option value="">{chosen?.defaultTemplateId
                  ? defaultTemplate ? t("followProjectDefaultNow", defaultTemplate.name) : t("followProjectDefault")
                  : t("noTemplatePreference")}</option>
                {templateList.map((item) => <option key={item.id} value={item.id}>{item.name}{chosen?.defaultTemplateId === item.id ? t("projectDefault") : ""}</option>)}
              </Select>
            </Field>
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
            <Field label={t("description")}><textarea name="description" /></Field>
            {projectWorktree ? (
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
              <Field label={t("nextStep")}><input name="nextAction" /></Field>
              <Field label={t("acceptanceCriteria")}><textarea name="acceptanceCriteria" /></Field>
            </Disclosure>
          </>
        )}
        {error ? <p className="note bad">{display(error, language)}</p> : null}
        <div className="detail-actions">
          <Button type="submit" disabled={submitting}>{createdTask ? t("retryStartingWorkflow") : t("save")}</Button>
          {createdTask ? <Button type="button" variant="outline" onClick={() => onCreated({ taskId: createdTask.id })}>{t("openTask")}</Button> : null}
        </div>
      </form>
    </Dialog>
  );
}
