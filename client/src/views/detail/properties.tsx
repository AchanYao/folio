import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { TASK_STATUSES, TASK_PRIORITIES } from "@shared/vocab";
import type { ActivityDto } from "@shared/dto/collaboration";
import type { AssociationDto, ConnectionDto, DispatchDto } from "@shared/dto/connection";
import type { ProjectDto, TaskDto, TaskTypeDto } from "@shared/dto/task";
import type { TaskStageDto, WorkflowTemplateDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { dispatchLabel, errorText, taskPriorityLabel, taskStatusLabel, taskTypeOptionLabel } from "@/lib/labels";
import { projectOptionText } from "@/lib/project-label";
import { TaskWorktreeFields, taskWorktreeMode, taskWorktreePayload, type WorktreeMode } from "@/components/task-worktree-fields";
import { ActivityLogSection } from "./activity-log";

export function PropertiesPanel({
  task,
  stages,
  projects,
  taskTypes = [],
  connections,
  templates = [],
  templatesReady = true,
  associations,
  dispatches,
  activity = [],
  idempotencyKey,
  onDirtyChange,
  onChanged,
}: {
  task: TaskDto;
  stages: TaskStageDto[];
  projects: ProjectDto[];
  taskTypes?: TaskTypeDto[];
  connections: ConnectionDto[];
  templates?: WorkflowTemplateDto[];
  templatesReady?: boolean;
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  activity?: ActivityDto[];
  idempotencyKey: string;
  onDirtyChange?: (dirty: boolean) => void;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const op = usePending();
  const [editing, setEditing] = useState(false);
  const [statusEdit, setStatusEdit] = useState<string | null>(null);
  const [templateEdit, setTemplateEdit] = useState<string | null>(null);
  const [projectEdit, setProjectEdit] = useState(task.projectId);
  const [taskTypeEdit, setTaskTypeEdit] = useState(task.taskTypeId ?? "");
  const [pendingProjectMove, setPendingProjectMove] = useState<Record<string, unknown> | null>(null);
  const [worktreeMode, setWorktreeMode] = useState<WorktreeMode>(taskWorktreeMode(task.worktreeEnabled));
  const [worktreeBase, setWorktreeBase] = useState(task.worktreeBase ?? "");
  const worktreeModeTouched = useRef(false);
  const worktreeBaseTouched = useRef(false);
  const dirty = (editing && task.status !== "closed" && task.workflowState !== "closed") || op.pending;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);
  const closed = task.status === "closed" || task.workflowState === "closed";
  const locked = stages.length > 0 && (task.status === "done" || task.workflowState === "completed");
  const unboundEditable = !closed && task.status !== "done" && task.workflowState === "idle" && stages.length === 0;
  const projectDefaultTemplateId = projects.find((item) => item.id === task.projectId)?.defaultTemplateId ?? null;
  const editedProject = projects.find((item) => item.id === projectEdit);
  const worktreeProject = projects.find((item) => item.id === task.projectId);
  const defaultTemplate = templates.find((item) => item.id === projectDefaultTemplateId);
  const knownTemplate = templateEdit ?? task.templateId ?? "";
  const preferenceLabel = task.templateId
    ? templates.find((item) => item.id === task.templateId)?.name ?? (templatesReady ? t("deletedTemplateOption") : task.templateId)
    : t("followProjectDefaultShort");
  const liveAgents = connections.flatMap((connection) =>
    connection.freshness === "live" ? connection.agents.map((agent) => ({ connection, agent })) : [],
  );

  async function submit(body: Record<string, unknown>) {
    if (!locked && statusEdit && statusEdit !== task.status) body.status = statusEdit;
    if (unboundEditable && templateEdit !== null) body.templateId = templateEdit || null;
    if (unboundEditable && worktreeModeTouched.current) body.worktreeEnabled = taskWorktreePayload(worktreeMode, worktreeBase).worktreeEnabled;
    if (unboundEditable && worktreeBaseTouched.current) body.worktreeBase = taskWorktreePayload(worktreeMode, worktreeBase).worktreeBase;
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(body) });
      notify(message("taskPropertiesSaved"));
      onDirtyChange?.(false);
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body: Record<string, unknown> = {
      title: form.get("title"),
      projectId: form.get("projectId"),
      description: form.get("description"),
      nextAction: form.get("nextAction"),
      acceptanceCriteria: form.get("acceptanceCriteria"),
      priority: form.get("priority"),
    };
    const currentTypeId = task.taskTypeId ?? "";
    if (taskTypeEdit !== currentTypeId) body.taskTypeId = taskTypeEdit || null;
    if (stages.length > 0 && body.projectId !== task.projectId) {
      setPendingProjectMove(body);
      return;
    }
    void submit(body);
  }

  async function act(path: string, body?: unknown, method = "POST") {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(path, { method, body: body ? JSON.stringify(body) : method === "DELETE" ? undefined : "{}" });
      notify(path.endsWith("/dispatch") ? message("dispatchRequested") : method === "DELETE" ? message("sessionUnlinked") : message("sessionLinked"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <section className="section">
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <Dialog
        open={pendingProjectMove !== null}
        onOpenChange={(open) => { if (!open) setPendingProjectMove(null); }}
        title={t("changeProjectConfirmTitle")}
        description={t("changeProjectConfirmDescription")}
      >
        <div className="detail-actions">
          <Button type="button" variant="outline" disabled={op.pending} onClick={() => setPendingProjectMove(null)}>{t("cancel")}</Button>
          <Button type="button" disabled={op.pending} onClick={() => {
            const next = pendingProjectMove;
            setPendingProjectMove(null);
            if (next) void submit({ ...next, keepBoundWorkflow: true });
          }}>{t("confirmProjectChange")}</Button>
        </div>
      </Dialog>
      {editing && !closed ? <form className="form-grid" onSubmit={save}>
        <Field label={t("title")}><input name="title" defaultValue={task.title} /></Field>
        <div className="split">
          <Field label={t("project")}>
            <Select name="projectId" value={projectEdit} onChange={(event) => setProjectEdit(event.target.value)}>
              {projects
                .filter((project) => !project.archivedAt || project.id === task.projectId || project.id === projectEdit)
                .map((project) => (
                  <option key={project.id} value={project.id}>
                    {projectOptionText(project.name, project.isDefault, t("defaultProjectMark"), Boolean(project.archivedAt), t("archivedProjectMark"))}
                  </option>
                ))}
            </Select>
          </Field>
          {locked ? <p className="tiny">{t("completedWorkflowTasksCannotChange")}</p> : (
            <Field label={t("status")}>
              <Select name="status" value={statusEdit ?? task.status} onChange={(event) => setStatusEdit(event.target.value === task.status ? null : event.target.value)}>
                {task.status === "done" ? <option value="done" disabled>{t("currentValue", taskStatusLabel("done", language))}</option> : null}
                {TASK_STATUSES.filter((status) => status !== "done" && status !== "closed").map((status) => (
                  <option key={status} value={status} disabled={stages.length > 0 && status === "awaiting_review"}>
                    {taskStatusLabel(status, language)}{stages.length > 0 && status === "awaiting_review" ? t("managedByWorkflow") : ""}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        {unboundEditable ? <Field label={t("workflowTemplate")}>
          <Select name="templateId" aria-label={t("workflowTemplate")} value={knownTemplate} disabled={!templatesReady} onChange={(event) => setTemplateEdit(event.target.value)}>
            <option value="">{projectDefaultTemplateId
              ? defaultTemplate ? t("followProjectDefaultNow", defaultTemplate.name) : t("followProjectDefault")
              : t("noTemplatePreference")}</option>
            {task.templateId && !templates.some((item) => item.id === task.templateId)
              ? <option value={task.templateId} disabled>{preferenceLabel}</option> : null}
            {templates.map((item) => <option key={item.id} value={item.id}>{item.name}{item.id === projectDefaultTemplateId ? t("projectDefault") : ""}</option>)}
          </Select>
        </Field> : null}
        <Field label={t("nextStep")}><input name="nextAction" defaultValue={task.nextAction} /></Field>
        <Field label={t("taskPriority")}>
          <Select name="priority" aria-label={t("taskPriority")} defaultValue={task.priority ?? "none"}>
            {TASK_PRIORITIES.map((item) => <option key={item} value={item}>{taskPriorityLabel(item, language)}</option>)}
          </Select>
        </Field>
        <Field label={t("taskType")}>
          <Select name="taskTypeId" aria-label={t("taskType")} value={taskTypeEdit} onChange={(event) => setTaskTypeEdit(event.target.value)}>
            <option value="">{t("taskTypeNone")}</option>
            {task.taskType && (!task.taskType.enabled || !taskTypes.some((item) => item.id === task.taskType!.id && item.enabled)) ? (
              <option value={task.taskType.id}>{taskTypeOptionLabel(task.taskType, language)}</option>
            ) : null}
            {taskTypes.filter((item) => item.enabled).map((item) => (
              <option key={item.id} value={item.id}>{taskTypeOptionLabel(item, language)}</option>
            ))}
          </Select>
        </Field>
        <Field label={t("description")}><textarea name="description" defaultValue={task.description} /></Field>
        <Field label={t("acceptanceCriteria")}><textarea name="acceptanceCriteria" defaultValue={task.acceptanceCriteria} /></Field>
        {unboundEditable ? (
          <TaskWorktreeFields
            project={editedProject}
            templates={templates}
            templateId={knownTemplate}
            mode={worktreeMode}
            base={worktreeBase}
            onMode={(next) => { worktreeModeTouched.current = true; setWorktreeMode(next); }}
            onBase={(next) => { worktreeBaseTouched.current = true; setWorktreeBase(next); }}
          />
        ) : null}
        <div className="detail-actions"><Button type="submit" disabled={op.pending}>{op.pending ? t("saving") : t("saveChanges")}</Button><Button type="button" variant="ghost" disabled={op.pending} onClick={() => { setEditing(false); setTemplateEdit(null); setError(null); }}>{t("cancel")}</Button></div>
      </form> : <div className="section"><div className="pool-head"><h3>{t("taskProperties")}</h3>{!closed && <Button type="button" variant="outline" size="sm" onClick={() => {
        setStatusEdit(null);
        setTemplateEdit(null);
        setProjectEdit(task.projectId);
        setTaskTypeEdit(task.taskTypeId ?? "");
        setWorktreeMode(taskWorktreeMode(task.worktreeEnabled));
        setWorktreeBase(task.worktreeBase ?? "");
        worktreeModeTouched.current = false;
        worktreeBaseTouched.current = false;
        setEditing(true);
      }}>{t("editProperties")}</Button>}</div>
        <dl className="read-values">{[
          [t("project"), task.projectName],
          [t("status"), taskStatusLabel(task.status, language)],
          [t("taskType"), task.taskType ? taskTypeOptionLabel(task.taskType, language) : t("taskTypeNone")],
          [t("taskPriority"), taskPriorityLabel(task.priority ?? "none", language)],
          ...(unboundEditable ? [[t("workflowTemplate"), preferenceLabel]] : []),
          [t("worktreeMode"), task.worktreeEnabled === true ? t("worktreeOn") : task.worktreeEnabled === false ? t("worktreeOff") : t("followProjectWorktree", worktreeProject?.worktreeEnabled === false ? t("worktreeOff") : t("worktreeOn"))],
          [t("worktreeBaseBranch"), task.worktreeBase || (worktreeProject?.worktreeBase ? t("followProjectBase", worktreeProject.worktreeBase) : t("followProjectPaseoDefault"))],
        ].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}</dl>
        {closed && <p className="tiny">{t("closedTaskLocked")}</p>}
        <div><h3>{t("nextStep")}</h3><p className="break">{task.nextAction || t("notProvided")}</p></div>
      </div>}
      {stages.length === 0 && (
        <fieldset disabled={op.pending}><LegacyDispatch
          taskId={task.id}
          associations={associations}
          dispatches={dispatches}
          options={liveAgents}
          idempotencyKey={idempotencyKey}
          readOnly={closed}
          onAct={act}
        /></fieldset>
      )}
      <ActivityLogSection key={task.id} activity={activity} />
    </section>
  );
}

function LegacyDispatch({
  taskId,
  associations,
  dispatches,
  options,
  idempotencyKey,
  onAct,
  readOnly,
}: {
  taskId: string;
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  options: Array<{ connection: ConnectionDto; agent: ConnectionDto["agents"][number] }>;
  idempotencyKey: string;
  onAct: (path: string, body?: unknown, method?: string) => Promise<void>;
  readOnly: boolean;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [value, setValue] = useState("");
  const [target, setTarget] = useState(associations[0] ? `${associations[0].connectionId}|${associations[0].agentId}` : "");
  const [allowInterrupt, setAllowInterrupt] = useState(false);
  return (
    <div className="section">
      <h3>{t("linkedSessions")}</h3>
      {!readOnly && <p className="tiny">{t("aLinkOnlyIdentifiesA")}</p>}
      {associations.map((link) => (
        <div key={link.id} className="chips">
          <span>{link.agentTitle}</span>
          <span className="mono break">{link.agentId}</span>
          {!readOnly && <Button type="button" size="sm" variant="ghost" onClick={() => void onAct(`/api/tasks/${taskId}/associations/${link.id}`, undefined, "DELETE")}>{t("unlink")}</Button>}
        </div>
      ))}
      {!readOnly && <><form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        const [connectionId, agentId] = value.split("|");
        if (connectionId && agentId) void onAct(`/api/tasks/${taskId}/associations`, { connectionId, agentId });
      }}>
        <Field label={t("linkFromLiveDirectory")}>
          <Select value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">{options.length ? t("chooseSession") : t("noLiveSessions")}</option>
            {options.map((option) => (
              <option key={`${option.connection.id}:${option.agent.id}`} value={`${option.connection.id}|${option.agent.id}`}>
                {option.connection.name} · {option.agent.title || option.agent.id}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" variant="outline" size="sm" disabled={!value}>{t("linkWithoutSending")}</Button>
      </form>
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        const [connectionId, agentId] = target.split("|");
        if (!connectionId || !agentId) return;
        void onAct(`/api/tasks/${taskId}/dispatch`, { connectionId, agentId, idempotencyKey, allowInterrupt });
      }}>
        <Field label={t("dispatchToALinkedSession")}>
          <Select value={target} onChange={(event) => setTarget(event.target.value)}>
            {associations.length === 0 ? <option value="">{t("linkASessionFirst")}</option> : null}
            {associations.map((link) => <option key={link.id} value={`${link.connectionId}|${link.agentId}`}>{link.agentTitle}</option>)}
          </Select>
        </Field>
        <label className="tiny"><input type="checkbox" checked={allowInterrupt} onChange={(event) => setAllowInterrupt(event.target.checked)} />{t("explicitlyInterrupt")}</label>
        <Button type="submit" disabled={!target}>{t("dispatchTask")}</Button>
      </form></>}
      <h3>{t("dispatchHistory")}</h3>
      {dispatches.length === 0 ? <p className="tiny">{t("noDispatchesYet")}</p> : dispatches.map((item) => (
        <article key={item.id}>
          <div className="chips">
            <strong>{item.agentTitle}</strong>
            <span className="chip">{dispatchLabel(item.state, language)}</span>
          </div>
          {item.lastMessage ? <p className="break">{item.lastMessage}</p> : null}
          {item.error ? <p className="tiny break">{item.error}</p> : null}
        </article>
      ))}
    </div>
  );
}
