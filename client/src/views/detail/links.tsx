import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { LinkRelation, TaskDto, TaskLinkDto, TaskStageDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { ConstraintField, Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { errorText, linkLabel, taskStatusLabel, workflowLabel } from "@/lib/labels";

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
  const language = useLanguage();
  const t = useTranslator();
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [target, setTarget] = useState("");
  const [relation, setRelation] = useState<LinkRelation>("relates_to");
  const [unlock, setUnlock] = useState("");
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const [projectFilter, setProjectFilter] = useState("");
  const [query, setQuery] = useState("");
  const projectOptions = [...new Map(tasks.map((item) => [item.projectId, item.projectName])).entries()].sort((left, right) => left[1].localeCompare(right[1], "zh"));

  useEffect(() => {
    let stop = false;
    api.request<{ tasks: TaskDto[] }>("/api/tasks").then((payload) => {
      if (!stop) setTasks(payload.tasks.filter((item) => item.id !== taskId));
    }).catch((err: unknown) => {
      if (!stop) setError(errorText(err));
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
      notify(message("taskLinkAdded"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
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
      notify(message("linkRelationshipUpdated"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function remove(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links/${id}`, { method: "DELETE" });
      notify(message("linkRemoved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      {links.length === 0 ? <p className="tiny">{t("noCrossProjectLinksYet")}</p> : links.map((link) => {
        const outgoing = link.sourceTaskId === taskId;
        const unlockText = link.relation === "blocks"
          ? link.unlockStageName ? t("unlockAtStageDelivery", link.unlockStageName) : t("unlockedWhenTheTaskCompletes")
          : "";
        return (
          <article key={link.id} className="file-row">
            <div className="chips">
              <span className="chip">{linkLabel(link.relation, outgoing, language)}</span>
              <span className="tiny">{link.peer.projectName}</span>
              <span className="chip" data-kind={link.peer.status}>{taskStatusLabel(link.peer.status, language)}</span>
              {link.peer.currentStageName ? <span className="tiny">{link.peer.currentStageName} · {workflowLabel(link.peer.workflowState, language)}</span> : null}
            </div>
            <button type="button" className="row-title linkish" onClick={() => onOpen(link.peer.id)}>{link.peer.title || link.peer.id}</button>
            {unlockText ? <div className="tiny">{unlockText}</div> : null}
            <div className="detail-actions">
              <label className="tiny">{t("relationship")}<select aria-label={t("changeRelationship", link.peer.title)} value={link.relation} onChange={(event) => void retarget(link, event.target.value as LinkRelation)}>
                  <option value="relates_to">{t("related")}</option>
                  <option value="blocks">{t("blocks")}</option>
                  <option value="parent_of">{t("parentChild")}</option>
                </select>
              </label>
              <Button type="button" size="sm" variant="ghost" onClick={() => void remove(link.id)}>{t("delete")}</Button>
            </div>
          </article>
        );
      })}
      <form className="form-grid" onSubmit={add}>
        <ConstraintField label={t("targetTask")} prefix={
          <div className="split">
            <select aria-label={t("filterByProject")} value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
              <option value="">{t("allProjects")}</option>
              {projectOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
            <input aria-label={t("searchForTargetTask")} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("titleOrProject")} />
          </div>
        }>
          <select value={target} onChange={(event) => setTarget(event.target.value)} required>
            <option value="">{t("chooseATask")}</option>
            {tasks.filter((item) => (!projectFilter || item.projectId === projectFilter) && (!query.trim() || `${item.title} ${item.projectName}`.toLowerCase().includes(query.trim().toLowerCase()))).map((item) => <option key={item.id} value={item.id}>[{item.projectName}] {item.title}</option>)}
          </select>
        </ConstraintField>
        <Field label={t("relationship")}>
          <select value={relation} onChange={(event) => setRelation(event.target.value as LinkRelation)}>
            <option value="relates_to">{t("related")}</option>
            <option value="blocks">{t("blocksThisTaskIsUpstream")}</option>
            <option value="parent_of">{t("parentChild")}</option>
          </select>
        </Field>
        {relation === "blocks" && stages.length > 0 ? (
          <Field label={t("upstreamStageWhoseDeliveryUnlocks")}>
            <select value={unlock} onChange={(event) => setUnlock(event.target.value)}>
              <option value="">{t("unlockedWhenTheTaskCompletes")}</option>
              {stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
            </select>
          </Field>
        ) : null}
        <Button type="submit" disabled={!target}>{t("addLink")}</Button>
      </form>
    </fieldset>
  );
}
