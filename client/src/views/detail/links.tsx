import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { STATUS_LABEL, type LinkRelation, type TaskDto, type TaskLinkDto, type TaskStageDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { WORKFLOW_LABEL, explainError, linkLabel } from "@/lib/labels";

export function LinksPanel({
  taskId,
  links,
  stages,
  onOpen,
  onChanged,
}: {
  taskId: string;
  links: TaskLinkDto[];
  stages: TaskStageDto[];
  onOpen: (id: string) => void;
  onChanged: () => void;
}) {
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [target, setTarget] = useState("");
  const [relation, setRelation] = useState<LinkRelation>("relates_to");
  const [unlock, setUnlock] = useState("");
  const op = usePending();
  const [error, setError] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState("");
  const [query, setQuery] = useState("");
  const projectOptions = [...new Map(tasks.map((item) => [item.projectId, item.projectName])).entries()].sort((left, right) => left[1].localeCompare(right[1], "zh"));

  useEffect(() => {
    let stop = false;
    api.request<{ tasks: TaskDto[] }>("/api/tasks").then((payload) => {
      if (!stop) setTasks(payload.tasks.filter((item) => item.id !== taskId));
    }).catch((err: unknown) => {
      if (!stop) setError(explainError(err));
    });
    return () => { stop = true; };
  }, [taskId]);

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links`, {
        method: "POST",
        body: JSON.stringify({
          targetTaskId: target,
          relation,
          unlockStageId: relation === "blocks" ? unlock || null : null,
        }),
      });
      setTarget("");
      setUnlock("");
      notify("任务关联已添加");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function retarget(link: TaskLinkDto, next: LinkRelation) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links/${link.id}`, {
        method: "PATCH",
        body: JSON.stringify({ relation: next, unlockStageId: next === "blocks" ? link.unlockStageId : null }),
      });
      notify("关联关系已更新");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function remove(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links/${id}`, { method: "DELETE" });
      notify("关联已删除");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      {error ? <p className="note bad">{error}</p> : null}
      {links.length === 0 ? <p className="tiny">还没有跨项目关联。</p> : links.map((link) => {
        const outgoing = link.sourceTaskId === taskId;
        const unlockText = link.relation === "blocks"
          ? link.unlockStageName ? `交付「${link.unlockStageName}」即解锁` : "整单完成解锁"
          : "";
        return (
          <article key={link.id} className="file-row">
            <div className="chips">
              <span className="chip">{linkLabel(link.relation, outgoing)}</span>
              <span className="tiny">{link.peer.projectName}</span>
              <span className="chip" data-kind={link.peer.status}>{STATUS_LABEL[link.peer.status]}</span>
              {link.peer.currentStageName ? <span className="tiny">{link.peer.currentStageName} · {WORKFLOW_LABEL[link.peer.workflowState]}</span> : null}
            </div>
            <button type="button" className="row-title linkish" onClick={() => onOpen(link.peer.id)}>{link.peer.title || link.peer.id}</button>
            {unlockText ? <div className="tiny">{unlockText}</div> : null}
            <div className="detail-actions">
              <label className="tiny">关系
                <select aria-label={`修改 ${link.peer.title} 的关系`} value={link.relation} onChange={(event) => void retarget(link, event.target.value as LinkRelation)}>
                  <option value="relates_to">相关</option>
                  <option value="blocks">阻塞</option>
                  <option value="parent_of">父子</option>
                </select>
              </label>
              <Button type="button" size="sm" variant="ghost" onClick={() => void remove(link.id)}>删除</Button>
            </div>
          </article>
        );
      })}
      <form className="form-grid" onSubmit={add}>
        <Field label="目标任务">
          <div className="split">
            <select aria-label="按项目筛选" value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
              <option value="">全部项目</option>
              {projectOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <input aria-label="搜索目标任务" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="标题或项目" />
          </div>
          <select value={target} onChange={(event) => setTarget(event.target.value)} required>
            <option value="">选择任务</option>
            {tasks.filter((item) => (!projectFilter || item.projectId === projectFilter) && (!query.trim() || `${item.title} ${item.projectName}`.toLowerCase().includes(query.trim().toLowerCase()))).map((item) => <option key={item.id} value={item.id}>[{item.projectName}] {item.title}</option>)}
          </select>
        </Field>
        <Field label="关系">
          <select value={relation} onChange={(event) => setRelation(event.target.value as LinkRelation)}>
            <option value="relates_to">相关</option>
            <option value="blocks">阻塞（本任务是上游）</option>
            <option value="parent_of">父子</option>
          </select>
        </Field>
        {relation === "blocks" && stages.length > 0 ? (
          <Field label="上游哪个阶段交付即解锁">
            <select value={unlock} onChange={(event) => setUnlock(event.target.value)}>
              <option value="">整单完成解锁</option>
              {stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
            </select>
          </Field>
        ) : null}
        <Button type="submit" disabled={!target}>添加关联</Button>
      </form>
    </fieldset>
  );
}
