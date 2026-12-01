import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useState } from "react";
import type { FormEvent } from "react";
import {
  TASK_STATUSES,
  type AgentIdentityDto,
  type AssociationDto,
  type ConnectionDto,
  type DispatchDto,
  type ProjectDto,
  type TaskDto,
  type TaskStageDto,
} from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { dispatchLabel, taskStatusLabel, errorText } from "@/lib/labels";

export function PropertiesPanel({
  task,
  stages,
  projects,
  identities,
  connections,
  associations,
  dispatches,
  humanName,
  idempotencyKey,
  onChanged,
}: {
  task: TaskDto;
  stages: TaskStageDto[];
  projects: ProjectDto[];
  identities: AgentIdentityDto[];
  connections: ConnectionDto[];
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  humanName: string;
  idempotencyKey: string;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [error, setError] = useState<DisplayText | null>(null);
  const op = usePending();
  const [editing, setEditing] = useState(false);
  const [statusEdit, setStatusEdit] = useState<string | null>(null);
  const closed = task.status === "closed" || task.workflowState === "closed";
  const locked = stages.length > 0 && (task.status === "done" || task.workflowState === "completed");
  const liveAgents = connections.flatMap((connection) =>
    connection.freshness === "live" ? connection.agents.map((agent) => ({ connection, agent })) : [],
  );

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const ownerType = String(form.get("ownerType") ?? "human");
    const body: Record<string, unknown> = {
      title: form.get("title"),
      projectId: form.get("projectId"),
      description: form.get("description"),
      ownerType,
      ownerName: form.get("ownerName") || humanName,
      ownerAgentKey: ownerType === "agent" ? form.get("ownerAgentKey") : null,
      reviewerName: form.get("reviewerName"),
      nextAction: form.get("nextAction"),
      acceptanceCriteria: form.get("acceptanceCriteria"),
    };
    if (!locked && statusEdit && statusEdit !== task.status) body.status = statusEdit;
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(body) });
      notify(message("taskPropertiesSaved"));
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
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
      {editing && !closed ? <form className="form-grid" onSubmit={save}>
        <Field label={t("title")}><input name="title" defaultValue={task.title} /></Field>
        <div className="split">
          <Field label={t("project")}>
            <select name="projectId" defaultValue={task.projectId}>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </Field>
          {locked ? <p className="tiny">{t("completedWorkflowTasksCannotChange")}</p> : (
            <Field label={t("status")}>
              <select name="status" value={statusEdit ?? task.status} onChange={(event) => setStatusEdit(event.target.value === task.status ? null : event.target.value)}>
                {task.status === "done" ? <option value="done" disabled>{t("currentValue", taskStatusLabel("done", language))}</option> : null}
                {TASK_STATUSES.filter((status) => status !== "done" && status !== "closed").map((status) => (
                  <option key={status} value={status} disabled={stages.length > 0 && status === "awaiting_review"}>
                    {taskStatusLabel(status, language)}{stages.length > 0 && status === "awaiting_review" ? t("managedByWorkflow") : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <OwnerFields task={task} identities={identities} humanName={humanName} />
        <Field label={t("reviewer")}><input name="reviewerName" defaultValue={task.reviewerName} /></Field>
        <Field label={t("nextStep")}><input name="nextAction" defaultValue={task.nextAction} /></Field>
        <Field label={t("description")}><textarea name="description" defaultValue={task.description} /></Field>
        <Field label={t("acceptanceCriteria")}><textarea name="acceptanceCriteria" defaultValue={task.acceptanceCriteria} /></Field>
        <div className="detail-actions"><Button type="submit" disabled={op.pending}>{op.pending ? t("saving") : t("saveChanges")}</Button><Button type="button" variant="ghost" disabled={op.pending} onClick={() => { setEditing(false); setError(null); }}>{t("cancel")}</Button></div>
      </form> : <div className="section"><div className="pool-head"><h3>{t("taskProperties")}</h3>{!closed && <Button type="button" variant="outline" size="sm" onClick={() => { setStatusEdit(null); setEditing(true); }}>{t("editProperties")}</Button>}</div>
        <dl className="read-values">{[[t("project"), task.projectName], [t("status"), taskStatusLabel(task.status, language)], [t("owner"), task.ownerName], [t("reviewer"), task.reviewerName]].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}</dl>
        {closed && <p className="tiny">{t("closedTaskLocked")}</p>}
        {[[t("description"),task.description],[t("nextStep"),task.nextAction],[t("acceptanceCriteria"),task.acceptanceCriteria]].map(([label,value]) => <div key={label}><h3>{label}</h3><p className="break">{value || t("notProvided")}</p></div>)}
      </div>}
      {stages.length > 0 ? (!closed && <p className="tiny">{t("theWorkflowEngineDispatchesThis")}</p>) : (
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
    </section>
  );
}

function OwnerFields({ task, identities, humanName }: { task: TaskDto; identities: AgentIdentityDto[]; humanName: string }) {
  const t = useTranslator();
  const [type, setType] = useState(task.ownerType);
  const [agentKey, setAgentKey] = useState(task.ownerAgentKey ?? identities[0]?.agentKey ?? "");
  return (
    <div className="split">
      <Field label={t("owner")}>
        <select name="ownerType" value={type} onChange={(event) => setType(event.target.value as "human" | "agent")}>
          <option value="human">{t("human")}</option>
          <option value="agent">{t("agentIdentity")}</option>
        </select>
      </Field>
      {type === "human" ? (
        <Field label={t("personSName")}><input name="ownerName" defaultValue={task.ownerType === "human" ? task.ownerName : humanName} /></Field>
      ) : (
        <Field label={t("agentIdentity")}>
          <select name="ownerAgentKey" value={agentKey} onChange={(event) => setAgentKey(event.target.value)}>
            {identities.map((identity) => <option key={identity.agentKey} value={identity.agentKey}>{identity.displayName}</option>)}
          </select>
        </Field>
      )}
    </div>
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
          <select value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">{options.length ? t("chooseSession") : t("noLiveSessions")}</option>
            {options.map((option) => (
              <option key={`${option.connection.id}:${option.agent.id}`} value={`${option.connection.id}|${option.agent.id}`}>
                {option.connection.name} · {option.agent.title || option.agent.id}
              </option>
            ))}
          </select>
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
          <select value={target} onChange={(event) => setTarget(event.target.value)}>
            {associations.length === 0 ? <option value="">{t("linkASessionFirst")}</option> : null}
            {associations.map((link) => <option key={link.id} value={`${link.connectionId}|${link.agentId}`}>{link.agentTitle}</option>)}
          </select>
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
