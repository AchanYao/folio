import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { STATUS_LABEL, type ConnectionDto, type InboxItemDto, type ProjectDto, type WorkflowTemplateDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { WorktreeBaseField } from "@/components/worktree-base-field";
import { api } from "@/lib/api";
import { catalogProjects, type CatalogProject } from "@/lib/catalog-projects";
import { formatWhen } from "@/lib/format";
import { explainError, inboxBadge } from "@/lib/labels";
import { worktreeBasePatch } from "@/lib/worktree-base-patch";

const inboxNext: Record<InboxItemDto["reason"], string> = {
  permission: "在 Paseo 检查权限或回合",
  blocked: "打开任务确认受阻原因",
  needs_check: "打开任务核对派发结果",
  awaiting_review: "查看交付并作出决定",
  awaiting_delivery: "补交付，或在任务中通过或打回",
  workflow_failed: "检查失败原因并决定是否重试",
  execution_error: "在 Paseo 继续，或在任务中通过、打回、重试",
  paseo_unreachable: "等待自动查证，恢复后再操作",
};

export function Overview({
  projects,
  templates,
  templatesLoaded = true,
  onEditingChange,
  inbox,
  connections,
  onOpenTask,
  onOpenProject,
  onOpenStatus,
  onOpenAgents,
  onProjectDeleted,
  onChanged,
}: {
  projects: ProjectDto[];
  templates: WorkflowTemplateDto[];
  templatesLoaded?: boolean;
  onEditingChange?: (editing: boolean) => void;
  inbox: InboxItemDto[];
  connections: ConnectionDto[];
  onOpenTask: (id: string) => void;
  onOpenProject: (id: string) => void;
  onOpenStatus: (status: string) => void;
  onOpenAgents: () => void;
  onProjectDeleted?: (id: string) => void;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<ProjectDto | null>(null);
  const [deleting, setDeleting] = useState<ProjectDto | null>(null);
  const [restoreEditor, setRestoreEditor] = useState<ProjectDto | null>(null);
  const editingOpen = editing !== null;
  useEffect(() => {
    if (!editingOpen) return;
    onEditingChange?.(true);
    return () => onEditingChange?.(false);
  }, [editingOpen, onEditingChange]);
  const deleteTriggerRef = useRef<HTMLElement | null>(null);
  const editDeleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const names = new Map(templates.map((item) => [item.id, item.name]));
  const inProgress = projects.reduce((sum, project) => sum + project.counts.in_progress, 0);
  const awaiting = projects.reduce((sum, project) => sum + project.counts.awaiting_review, 0);
  const liveHosts = connections.filter((item) => item.freshness === "live").length;
  return (
    <div className="stack page-wrap">
      <section className="panel" id="overview-inbox" aria-labelledby="overview-inbox-heading">
        <header className="inbox-head"><div><p className="console-label">工作 / 总览</p><h2 id="overview-inbox-heading" tabIndex={-1}>需要你处理</h2></div><span className="chip">{inbox.length} 项</span></header>
        {inbox.length === 0 ? (
          <div className="empty">
            <h2>现在没有等你拍板的事</h2>
            <p>待人工阶段、受阻任务、权限请求和结果不明的派发会出现在这里。没有连接时，这里也不会编造代理动态。</p>
          </div>
        ) : (
          inbox.map((item) => (
            <button key={item.taskId} type="button" className="row-link" onClick={() => onOpenTask(item.taskId)}>
              <div className="row-title">{item.title}</div>
              <div className="inbox-reason">{item.stageName && <strong>{item.stageName} · </strong>}{item.detail}</div>
              <div className="inbox-next">下一步 · {inboxNext[item.reason]}</div>
              <div className="chips">
                <span className="chip" data-kind={item.reason}>{inboxBadge(item)}</span>
                <span className="tiny">{item.projectName}</span>
                <span className="tiny">{formatWhen(item.updatedAt)}</span>
              </div>
            </button>
          ))
        )}
      </section>
      <div className="metric-row" role="group" aria-label="工作摘要">
        <button type="button" className="metric" data-hot={inbox.length > 0 ? "true" : undefined} onClick={() => document.getElementById("overview-inbox-heading")?.focus()}>
          <span className="metric-value">{inbox.length}</span>
          <span className="metric-label">待处理</span>
        </button>
        <button type="button" className="metric" onClick={() => onOpenStatus("in_progress")}>
          <span className="metric-value">{inProgress}</span>
          <span className="metric-label">进行中</span>
        </button>
        <button type="button" className="metric" onClick={() => onOpenStatus("awaiting_review")}>
          <span className="metric-value">{awaiting}</span>
          <span className="metric-label">待验收</span>
        </button>
        <button type="button" className="metric" onClick={onOpenAgents}>
          <span className="metric-value">{liveHosts}</span>
          <span className="metric-label">{connections.length > 0 ? `在线宿主 / ${connections.length}` : "在线宿主"}</span>
        </button>
      </div>
      <section className="panel" id="overview-projects">
        <h3 id="overview-projects-heading" tabIndex={-1}>项目</h3>
        {projects.length === 0 ? (
          <div className="empty">
            <h2>还没有项目</h2>
            <p>先建一个项目，把验收标准写清楚，再决定交给哪一个本机代理。</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="project-table">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>默认模板</th>
                  <th>并发</th>
                  <th>进行中</th>
                  <th>待验收</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((project) => (
                  <tr key={project.id}>
                    <td>
                      <button type="button" onClick={() => onOpenProject(project.id)}>{project.name}</button>
                      <div className="tiny">{project.summary || "没有简介"}</div>
                    </td>
                    <td>{project.defaultTemplateId ? names.get(project.defaultTemplateId) ?? (templatesLoaded ? "模板已删除" : "模板尚未载入") : "未设置"}</td>
                    <td>{project.maxConcurrency === 0 ? "不限" : project.maxConcurrency}</td>
                    <td>{project.counts.in_progress}</td>
                    <td>{project.counts.awaiting_review}</td>
                    <td className="row-actions">
                      <div className="detail-actions">
                        <Button type="button" size="sm" variant="outline" onClick={() => setEditing(project)}>编辑</Button>
                        <Button type="button" size="sm" variant="ghost" onClick={(event) => { deleteTriggerRef.current = event.currentTarget; setDeleting(project); }}>删除</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel">
        <div className="pool-head">
          <h3>Paseo 宿主机</h3>
          <button type="button" className="linkish" onClick={onOpenAgents}>查看宿主机</button>
        </div>
        {connections.length === 0 ? (
          <p className="muted">还没有连接。本机填 WebSocket，其他设备粘贴中继配对链接。</p>
        ) : (
          connections.map((connection) => (
            <div key={connection.id} className="plain-row">
              <div className="chips">
                <strong>{connection.name}</strong>
                <span className="chip" data-kind={connection.freshness === "live" ? "live" : connection.lastError ? "error" : "stale"}>
                  {connection.freshness === "live" ? "在线" : connection.retrying ? `重连中 #${connection.retryAttempt}` : connection.freshness === "stale" ? "离线快照" : "未连接"}
                </span>
                <span className="chip">{connection.transport === "relay" ? "中继" : "本机"}</span>
                <span className="tiny">{connection.agents.length} 个会话</span>
              </div>
              <div className="tiny">{connection.lastError?.message ?? connection.place}</div>
            </div>
          ))
        )}
        <p className="tiny">状态 {STATUS_LABEL.in_progress} 只表示任务在做，不表示某个代理的心跳。</p>
      </section>
      <ProjectEditor
        project={editing}
        templates={templates}
        templatesLoaded={templatesLoaded}
        connections={connections}
        focusDeleteButton={restoreEditor !== null && editing?.id === restoreEditor.id}
        deleteButtonRef={editDeleteTriggerRef}
        onFocusedDelete={() => setRestoreEditor(null)}
        onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); onChanged(); }}
        onRequestDelete={(project, trigger) => {
          deleteTriggerRef.current = trigger;
          setRestoreEditor(project);
          setEditing(null);
          setDeleting(project);
        }}
      />
      <DeleteProjectDialog
        project={deleting}
        triggerRef={deleteTriggerRef}
        reopenEditor={restoreEditor !== null}
        onClose={() => {
          const prev = restoreEditor;
          setDeleting(null);
          if (prev) setEditing(prev);
        }}
        onDeleted={(id) => {
          setRestoreEditor(null);
          setDeleting(null);
          onProjectDeleted?.(id);
          onChanged();
        }}
      />
    </div>
  );
}

function ProjectEditor({
  project,
  templates,
  templatesLoaded,
  connections,
  focusDeleteButton,
  deleteButtonRef,
  onFocusedDelete,
  onClose,
  onSaved,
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
  onRequestDelete: (project: ProjectDto, trigger: HTMLElement) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState(project?.defaultTemplateId ?? "");
  const [connectionId, setConnectionId] = useState(project?.defaultConnectionId ?? "");
  const [defaultCwd, setDefaultCwd] = useState(project?.defaultCwd ?? "");
  const [worktreeBase, setWorktreeBase] = useState(project?.worktreeBase ?? "");
  const op = usePending();
  const worktreeBaseTouched = useRef(false);
  const [cwdCatalog, setCwdCatalog] = useState<{ connectionId: string; projects: CatalogProject[]; error?: string }>({ connectionId: "", projects: [] });
  const catalogSeq = useRef(0);
  const keepCwd = useRef(true);
  useEffect(() => {
    setTemplateId(project?.defaultTemplateId ?? "");
  }, [project?.id, project?.defaultTemplateId]);
  useEffect(() => {
    setConnectionId(project?.defaultConnectionId ?? "");
    setDefaultCwd(project?.defaultCwd ?? "");
    setWorktreeBase(project?.worktreeBase ?? "");
    worktreeBaseTouched.current = false;
    keepCwd.current = true;
  }, [project?.id, project?.defaultConnectionId, project?.defaultCwd, project?.worktreeBase]);
  useEffect(() => {
    const requested = connectionId;
    const ticket = catalogSeq.current + 1;
    catalogSeq.current = ticket;
    if (keepCwd.current) keepCwd.current = false;
    else setDefaultCwd("");
    if (!requested) {
      setCwdCatalog({ connectionId: "", projects: [] });
      return;
    }
    setCwdCatalog({ connectionId: requested, projects: [] });
    api.request<{ projects?: CatalogProject[]; workspaces?: Array<{ id?: string; cwd: string; title?: string | null }> }>(`/api/connections/${requested}/catalog`).then((payload) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: catalogProjects(payload) });
    }).catch((err: unknown) => {
      if (ticket !== catalogSeq.current) return;
      setCwdCatalog({ connectionId: requested, projects: [], error: explainError(err) });
    });
  }, [connectionId]);
  const cwdProjects = cwdCatalog.connectionId === connectionId ? cwdCatalog.projects : [];
  const catalogError = cwdCatalog.connectionId === connectionId ? cwdCatalog.error : undefined;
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
          name: form.get("name"),
          summary: form.get("summary"),
          defaultTemplateId: templateId || null,
          defaultConnectionId: connectionId || null,
          defaultCwd: form.get("defaultCwd"),
          ...worktreeBasePatch(worktreeBaseTouched.current, worktreeBase),
          maxConcurrency: Number(form.get("maxConcurrency") ?? 0),
        }),
      });
      notify("项目已保存");
      onSaved();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="编辑项目"
      description="默认模板会带给新建任务，仍可在创建时改掉。并发 0 表示不限。"
      onOpenAutoFocus={(event) => {
        if (!focusDeleteButton) return;
        event.preventDefault();
        deleteButtonRef.current?.focus();
        onFocusedDelete();
      }}
    >
      {project ? (
        <form className="form-grid" onSubmit={submit}>
          <Field label="名称"><input name="name" required defaultValue={project.name} /></Field>
          <Field label="简介"><input name="summary" defaultValue={project.summary} /></Field>
          <Field label="默认模板">
            <select name="defaultTemplateId" value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
              <option value="">不设默认模板</option>
              {templateId && !templates.some((item) => item.id === templateId) ? (
                <option value={templateId}>{templatesLoaded ? "当前模板不可用" : "当前模板尚未载入"}</option>
              ) : null}
              {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <Field label="默认 Paseo 连接">
            <select name="defaultConnectionId" value={connectionId} onChange={(event) => setConnectionId(event.target.value)}>
              <option value="">不设默认连接</option>
              {connections.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <Field label="绑定 Paseo 项目" hint="选填">
            <select aria-label="绑定 Paseo 项目" value={cwdProjects.find((item) => item.rootPath === defaultCwd)?.id ?? ""} onChange={(event) => {
              const id = event.target.value;
              if (!id) {
                if (cwdProjects.some((item) => item.rootPath === defaultCwd)) setDefaultCwd("");
                return;
              }
              const found = cwdProjects.find((item) => item.id === id);
              if (found) setDefaultCwd(found.rootPath);
            }}>
              <option value="">不绑定</option>
              {cwdProjects.map((item) => <option key={item.id} value={item.id}>{item.name} — {item.rootPath}</option>)}
            </select>
          </Field>
          <Field label="默认工作目录" hint="可手工修改">
            <input name="defaultCwd" value={defaultCwd} placeholder="可空，阶段也可单独覆写" onChange={(event) => setDefaultCwd(event.target.value)} />
          </Field>
          {catalogError ? <p className="note bad">{catalogError}</p> : null}
          <WorktreeBaseField connectionId={connectionId} cwd={defaultCwd} value={worktreeBase} onChange={(value) => {
            worktreeBaseTouched.current = true;
            setWorktreeBase(value);
          }} />
          <Field label="最大并发数"><input name="maxConcurrency" type="number" min={0} max={100} defaultValue={project.maxConcurrency} /></Field>
          {error ? <p className="note bad">{error}</p> : null}
          <div className="detail-actions">
            <Button type="submit" disabled={op.pending}>{op.pending ? "保存中…" : "保存项目"}</Button>
            <Button disabled={op.pending} ref={deleteButtonRef} type="button" variant="danger" onClick={(event) => onRequestDelete(project, event.currentTarget)}>删除项目</Button>
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}

function DeleteProjectDialog({
  project,
  triggerRef,
  reopenEditor,
  onClose,
  onDeleted,
}: {
  project: ProjectDto | null;
  triggerRef: { current: HTMLElement | null };
  reopenEditor: boolean;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deletedRef = useRef(false);
  useEffect(() => {
    if (project) deletedRef.current = false;
    setError(null);
    setBusy(false);
  }, [project?.id]);
  const taskTotal = project
    ? project.counts.backlog + project.counts.ready + project.counts.in_progress + project.counts.blocked + project.counts.awaiting_review + project.counts.done
    : 0;
  async function confirmDelete() {
    if (!project) return;
    const targetId = project.id;
    setBusy(true);
    setError(null);
    try {
      await api.request(`/api/projects/${targetId}`, { method: "DELETE" });
      deletedRef.current = true;
      notify("项目已删除");
      onDeleted(targetId);
    } catch (err) {
      setError(explainError(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title="删除项目"
      description="删除项目会同时删除它名下的全部任务、运行历史、评论和附件，且无法撤销。"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        cancelRef.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (deletedRef.current) {
          focusProjectSection();
          return;
        }
        if (reopenEditor) return;
        const trigger = triggerRef.current;
        if (trigger?.isConnected) trigger.focus();
        else focusProjectSection();
      }}
    >
      {project ? (
        <div className="stack">
          <p className="note bad">
            即将删除项目「{project.name}」（ID：{project.id}），共包含 {taskTotal} 个任务。流程模板和宿主机连接不会被删掉。
          </p>
          {error ? <p className="note bad">{error}</p> : null}
          <div className="detail-actions">
            <Button type="button" variant="danger" disabled={busy} onClick={() => void confirmDelete()}>
              {busy ? "正在删除…" : "确认删除项目"}
            </Button>
            <Button ref={cancelRef} type="button" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          </div>
        </div>
      ) : null}
    </Dialog>
  );
}

function focusProjectSection(): void {
  const heading = document.getElementById("overview-projects-heading");
  if (heading instanceof HTMLElement) {
    heading.focus();
    return;
  }
  document.querySelector<HTMLElement>("#overview-projects button")?.focus();
}
