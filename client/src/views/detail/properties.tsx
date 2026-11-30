import { notify, usePending } from "@/components/ui/feedback";
import { useState } from "react";
import type { FormEvent } from "react";
import {
  DISPATCH_LABEL,
  STATUS_LABEL,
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
import { explainError } from "@/lib/labels";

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
  const [error, setError] = useState<string | null>(null);
  const op = usePending();
  const [editing, setEditing] = useState(false);
  const [statusEdit, setStatusEdit] = useState<string | null>(null);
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
      notify("任务属性已保存");
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function act(path: string, body?: unknown, method = "POST") {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(path, { method, body: body ? JSON.stringify(body) : method === "DELETE" ? undefined : "{}" });
      notify(path.endsWith("/dispatch") ? "派发请求已提交" : method === "DELETE" ? "已取消关联" : "会话已关联");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  return (
    <section className="section">
      {error ? <p className="note bad">{error}</p> : null}
      {editing ? <form className="form-grid" onSubmit={save}>
        <Field label="标题"><input name="title" defaultValue={task.title} /></Field>
        <div className="split">
          <Field label="项目">
            <select name="projectId" defaultValue={task.projectId}>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </Field>
          {locked ? <p className="tiny">已完成的流程任务不能从看板上改状态。要重开，请打回阶段。</p> : (
            <Field label="状态">
              <select name="status" value={statusEdit ?? task.status} onChange={(event) => setStatusEdit(event.target.value === task.status ? null : event.target.value)}>
                {task.status === "done" ? <option value="done" disabled>{STATUS_LABEL.done}（当前）</option> : null}
                {TASK_STATUSES.filter((status) => status !== "done").map((status) => (
                  <option key={status} value={status} disabled={stages.length > 0 && status === "awaiting_review"}>
                    {STATUS_LABEL[status]}{stages.length > 0 && status === "awaiting_review" ? "（由流程推进）" : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <OwnerFields task={task} identities={identities} humanName={humanName} />
        <Field label="验收人"><input name="reviewerName" defaultValue={task.reviewerName} /></Field>
        <Field label="下一步"><input name="nextAction" defaultValue={task.nextAction} /></Field>
        <Field label="说明"><textarea name="description" defaultValue={task.description} /></Field>
        <Field label="验收标准"><textarea name="acceptanceCriteria" defaultValue={task.acceptanceCriteria} /></Field>
        <div className="detail-actions"><Button type="submit" disabled={op.pending}>{op.pending ? "保存中…" : "保存修改"}</Button><Button type="button" variant="ghost" disabled={op.pending} onClick={() => { setEditing(false); setError(null); }}>取消</Button></div>
      </form> : <div className="section"><div className="pool-head"><h3>任务属性</h3><Button type="button" variant="outline" size="sm" onClick={() => { setStatusEdit(null); setEditing(true); }}>编辑属性</Button></div>
        <dl className="read-values">{[["项目", task.projectName], ["状态", STATUS_LABEL[task.status]], ["负责人", task.ownerName], ["验收人", task.reviewerName]].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value || "—"}</dd></div>)}</dl>
        {[["说明",task.description],["下一步",task.nextAction],["验收标准",task.acceptanceCriteria]].map(([label,value]) => <div key={label}><h3>{label}</h3><p className="break">{value || "未填写"}</p></div>)}
      </div>}
      {stages.length > 0 ? <p className="tiny">流程任务由工作流引擎派发，这里不再手工派发到旧会话。</p> : (
        <fieldset disabled={op.pending}><LegacyDispatch
          taskId={task.id}
          associations={associations}
          dispatches={dispatches}
          options={liveAgents}
          idempotencyKey={idempotencyKey}
          onAct={act}
        /></fieldset>
      )}
    </section>
  );
}

function OwnerFields({ task, identities, humanName }: { task: TaskDto; identities: AgentIdentityDto[]; humanName: string }) {
  const [type, setType] = useState(task.ownerType);
  const [agentKey, setAgentKey] = useState(task.ownerAgentKey ?? identities[0]?.agentKey ?? "");
  return (
    <div className="split">
      <Field label="负责人">
        <select name="ownerType" value={type} onChange={(event) => setType(event.target.value as "human" | "agent")}>
          <option value="human">人</option>
          <option value="agent">代理身份</option>
        </select>
      </Field>
      {type === "human" ? (
        <Field label="人名"><input name="ownerName" defaultValue={task.ownerType === "human" ? task.ownerName : humanName} /></Field>
      ) : (
        <Field label="代理身份">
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
}: {
  taskId: string;
  associations: AssociationDto[];
  dispatches: DispatchDto[];
  options: Array<{ connection: ConnectionDto; agent: ConnectionDto["agents"][number] }>;
  idempotencyKey: string;
  onAct: (path: string, body?: unknown, method?: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [target, setTarget] = useState(associations[0] ? `${associations[0].connectionId}|${associations[0].agentId}` : "");
  const [allowInterrupt, setAllowInterrupt] = useState(false);
  return (
    <div className="section">
      <h3>关联的会话</h3>
      <p className="tiny">关联只记住任务和哪个 Paseo 会话有关。派发是另一步，默认不打断正在跑的回合。</p>
      {associations.map((link) => (
        <div key={link.id} className="chips">
          <span>{link.agentTitle}</span>
          <span className="mono break">{link.agentId}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => void onAct(`/api/tasks/${taskId}/associations/${link.id}`, undefined, "DELETE")}>取消关联</Button>
        </div>
      ))}
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        const [connectionId, agentId] = value.split("|");
        if (connectionId && agentId) void onAct(`/api/tasks/${taskId}/associations`, { connectionId, agentId });
      }}>
        <Field label="从实时目录关联">
          <select value={value} onChange={(event) => setValue(event.target.value)}>
            <option value="">{options.length ? "选择会话" : "没有实时会话"}</option>
            {options.map((option) => (
              <option key={`${option.connection.id}:${option.agent.id}`} value={`${option.connection.id}|${option.agent.id}`}>
                {option.connection.name} · {option.agent.title || option.agent.id}
              </option>
            ))}
          </select>
        </Field>
        <Button type="submit" variant="outline" size="sm" disabled={!value}>只关联，不发送</Button>
      </form>
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        const [connectionId, agentId] = target.split("|");
        if (!connectionId || !agentId) return;
        void onAct(`/api/tasks/${taskId}/dispatch`, { connectionId, agentId, idempotencyKey, allowInterrupt });
      }}>
        <Field label="派发到已关联的会话">
          <select value={target} onChange={(event) => setTarget(event.target.value)}>
            {associations.length === 0 ? <option value="">先关联会话</option> : null}
            {associations.map((link) => <option key={link.id} value={`${link.connectionId}|${link.agentId}`}>{link.agentTitle}</option>)}
          </select>
        </Field>
        <label className="tiny"><input type="checkbox" checked={allowInterrupt} onChange={(event) => setAllowInterrupt(event.target.checked)} /> 对方正在执行时，明确打断并发送</label>
        <Button type="submit" disabled={!target}>派发这条任务</Button>
      </form>
      <h3>派发记录</h3>
      {dispatches.length === 0 ? <p className="tiny">还没有派发。</p> : dispatches.map((item) => (
        <article key={item.id}>
          <div className="chips">
            <strong>{item.agentTitle}</strong>
            <span className="chip">{DISPATCH_LABEL[item.state]}</span>
          </div>
          {item.lastMessage ? <p className="break">{item.lastMessage}</p> : null}
          {item.error ? <p className="tiny break">{item.error}</p> : null}
        </article>
      ))}
    </div>
  );
}
