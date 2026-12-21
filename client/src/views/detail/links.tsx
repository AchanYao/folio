import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { LinkRelation } from "@shared/vocab";
import type { ChildTaskProgressDto, LinkStageDto, TaskDto, TaskLinkDto } from "@shared/dto/task";
import { matchTaskIdRank, parseTaskIdQuery } from "@shared/task-search";
import { Button } from "@/components/ui/button";
import { ConstraintField, Field } from "@/components/ui/field";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { quoteTitle } from "@/lib/format";
import { errorText, linkLabel, taskStatusLabel, workflowLabel } from "@/lib/labels";

type NewLinkRelation = LinkRelation | "blocks_incoming" | "parent_of_incoming";
type StageLookup = { target: string; stages: LinkStageDto[] } | { target: string; error: DisplayText };

export function childProgressBreakdown(progress: ChildTaskProgressDto, t: ReturnType<typeof useTranslator>): string[] {
  const parts: string[] = [];
  if (progress.byStatus.in_progress > 0) parts.push(t("subtaskBreakdownInProgress", progress.byStatus.in_progress));
  if (progress.byStatus.awaiting_review > 0) parts.push(t("subtaskBreakdownAwaitingReview", progress.byStatus.awaiting_review));
  if (progress.byStatus.blocked > 0) parts.push(t("subtaskBreakdownBlocked", progress.byStatus.blocked));
  if (progress.byStatus.backlog > 0) parts.push(t("subtaskBreakdownBacklog", progress.byStatus.backlog));
  if (progress.closed > 0) parts.push(t("subtaskBreakdownClosed", progress.closed));
  return parts;
}

export function LinksPanel({
  taskId,
  links,
  stages,
  childProgress = null,
  onOpen,
  onChanged,
  closedUpstreamIds = [],
}: {
  taskId: string;
  links: TaskLinkDto[];
  stages: LinkStageDto[];
  childProgress?: ChildTaskProgressDto | null;
  onOpen: (id: string) => void;
  onChanged: () => Promise<void>;
  closedUpstreamIds?: string[];
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [tasks, setTasks] = useState<TaskDto[]>([]);
  const [target, setTarget] = useState("");
  const [relation, setRelation] = useState<NewLinkRelation>("relates_to");
  const [unlock, setUnlock] = useState("");
  const [lookup, setLookup] = useState<StageLookup | null>(null);
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const [projectFilter, setProjectFilter] = useState("");
  const [query, setQuery] = useState("");
  const projectOptions = [...new Map(tasks.map((item) => [item.projectId, item.projectName])).entries()].sort((left, right) => left[1].localeCompare(right[1], language));
  const parsedQuery = parseTaskIdQuery(query);
  const candidateTasks = tasks
    .filter((item) => !projectFilter || item.projectId === projectFilter)
    .flatMap((item) => {
      if (!parsedQuery) return [{ item, rank: 4 }];
      const idRank = matchTaskIdRank(item.id, parsedQuery);
      const qLower = parsedQuery.q.toLowerCase();
      const textMatch = item.title.toLowerCase().includes(qLower) || item.projectName.toLowerCase().includes(qLower);
      if (idRank === null && !textMatch) return [];
      return [{ item, rank: idRank ?? 4 }];
    });
  if (parsedQuery) candidateTasks.sort((a, b) => a.rank - b.rank);
  const blocksIncoming = relation === "blocks_incoming";
  const parentIncoming = relation === "parent_of_incoming";
  const incoming = blocksIncoming || parentIncoming;
  const blocking = blocksIncoming || relation === "blocks";
  const selectedLookup = blocksIncoming && lookup?.target === target ? lookup : null;
  const stageError = selectedLookup && "error" in selectedLookup ? selectedLookup.error : null;
  const loadingStages = blocksIncoming && Boolean(target) && !selectedLookup;
  const stageOptions = blocksIncoming ? (selectedLookup && "stages" in selectedLookup ? selectedLookup.stages : []) : stages;
  const canAdd = Boolean(target) && !loadingStages && !stageError;

  useEffect(() => {
    let stop = false;
    api.request<{ tasks: TaskDto[] }>("/api/tasks").then((payload) => {
      if (!stop) setTasks(payload.tasks.filter((item) => item.id !== taskId));
    }).catch((err: unknown) => {
      if (!stop) setError(errorText(err));
    });
    return () => { stop = true; };
  }, [taskId]);

  useEffect(() => {
    if (!blocksIncoming || !target) return;
    let active = true;
    api.request<{ stages: LinkStageDto[] }>(`/api/tasks/${encodeURIComponent(target)}/stages`).then((payload) => {
      if (active) setLookup({ target, stages: payload.stages });
    }).catch((err: unknown) => {
      if (active) setLookup({ target, error: errorText(err) });
    });
    return () => { active = false; };
  }, [blocksIncoming, target, lookupAttempt]);

  function chooseTarget(next: string) {
    setTarget(next);
    setUnlock("");
    setLookup(null);
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!canAdd || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links`, {
        method: "POST",
        body: JSON.stringify({
          targetTaskId: target,
          relation: parentIncoming ? "parent_of" : blocksIncoming ? "blocks" : relation,
          ...(incoming ? { direction: "incoming" } : {}),
          unlockStageId: blocking ? unlock || null : null,
        }),
      });
      chooseTarget("");
      notify(message("taskLinkAdded"));
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function update(link: TaskLinkDto, patch: { relation: LinkRelation } | { unlockStageId: string | null }) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/links/${link.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      notify(message("relation" in patch ? "linkRelationshipUpdated" : "linkUnlockUpdated"));
      await onChanged();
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
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  const breakdown = childProgress && childProgress.done < childProgress.total ? childProgressBreakdown(childProgress, t) : [];
  const progressText = childProgress
    ? [t("subtaskProgressSummary", childProgress.done, childProgress.total), ...breakdown].join(" · ")
    : "";
  return (
    <fieldset className="section links-panel" disabled={op.pending} aria-busy={op.pending}>
      {error ? <p className="note bad" role="alert">{display(error, language)}</p> : null}
      {childProgress ? (
        <div className="links-progress">
          <span>{progressText}</span>
          <progress value={childProgress.done} max={childProgress.total} aria-label={t("subtaskProgressSummary", childProgress.done, childProgress.total)} />
        </div>
      ) : null}
      {links.length === 0 ? <p className="tiny">{t("noCrossProjectLinksYet")}</p> : links.map((link) => {
        const outgoing = link.sourceTaskId === taskId;
        const sourceStages = link.sourceStages ?? (outgoing ? stages : []);
        const archivedStageId = sourceStages.some((stage) => stage.id === link.unlockStageId) ? null : link.unlockStageId;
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
            <button type="button" className="row-title linkish break" onClick={() => onOpen(link.peer.id)}>{link.peer.title || link.peer.id}</button>
            {unlockText ? <div className="tiny">{unlockText}</div> : null}
            {!outgoing && link.relation === "blocks" && closedUpstreamIds.includes(link.peer.id)
              && <p className="note">{t("upstreamClosedHelp", quoteTitle(link.peer.title, language))}</p>}
            <div className="detail-actions">
              <label className="tiny">{t("relationship")}<Select aria-label={t("changeRelationship", link.peer.title)} value={link.relation} onChange={(event) => void update(link, { relation: event.target.value as LinkRelation })}>
                  <option value="relates_to">{t("related")}</option>
                  <option value="blocks">{linkLabel("blocks", outgoing, language)}</option>
                  <option value="parent_of">{linkLabel("parent_of", outgoing, language)}</option>
                </Select>
              </label>
              {link.relation === "blocks" && (sourceStages.length > 0 || archivedStageId) ? (
                <label className="tiny">{t("unlockCondition")}
                  <Select name="unlockStageId" aria-label={t("changeUnlockStage", link.peer.title)} value={link.unlockStageId ?? ""} onChange={(event) => void update(link, { unlockStageId: event.target.value || null })}>
                    <option value="">{t("unlockedWhenTheTaskCompletes")}</option>
                    {archivedStageId ? <option value={archivedStageId} disabled>{link.unlockStageName ? t("archivedUnlockStage", link.unlockStageName) : t("unavailableUnlockStage")}</option> : null}
                    {sourceStages.map((stage) => <option value={stage.id} key={stage.id}>{stage.name}</option>)}
                  </Select>
                </label>
              ) : null}
              <Button type="button" size="sm" variant="ghost" onClick={() => void remove(link.id)}>{t("delete")}</Button>
            </div>
          </article>
        );
      })}
      <form className="form-grid" onSubmit={add}>
        <ConstraintField label={t("targetTask")} prefix={
          <div className="split">
            <Select aria-label={t("filterByProject")} value={projectFilter} onChange={(event) => { setProjectFilter(event.target.value); chooseTarget(""); }}>
              <option value="">{t("allProjects")}</option>
              {projectOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </Select>
            <input aria-label={t("searchForTargetTask")} value={query} onChange={(event) => { setQuery(event.target.value); chooseTarget(""); }} placeholder={t("titleOrProject")} />
          </div>
        }>
          <Select value={target} onChange={(event) => chooseTarget(event.target.value)} required>
            <option value="">{t("chooseATask")}</option>
            {candidateTasks.map(({ item }) => <option key={item.id} value={item.id}>[{item.projectName}] {item.title}</option>)}
          </Select>
        </ConstraintField>
        <Field label={t("relationship")}>
          <Select name="relation" value={relation} onChange={(event) => { setRelation(event.target.value as NewLinkRelation); setLookup(null); setUnlock(""); }}>
            <option value="relates_to">{t("related")}</option>
            <option value="blocks">{t("blocksThisTaskIsUpstream")}</option>
            <option value="blocks_incoming">{t("blockedByThisTaskWaits")}</option>
            <option value="parent_of">{t("childTaskThisIsParent")}</option>
            <option value="parent_of_incoming">{t("parentTaskThisIsChild")}</option>
          </Select>
        </Field>
        {loadingStages ? <p className="tiny" role="status">{t("loadingUpstreamStages")}</p> : null}
        {stageError ? <div className="note bad">
          <p role="alert">{t("couldNotLoadUpstreamStages")} {display(stageError, language)}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setLookup(null); setLookupAttempt((count) => count + 1); }}>{t("retry")}</Button>
        </div> : null}
        {blocking && stageOptions.length > 0 ? (
          <Field label={t("upstreamStageWhoseDeliveryUnlocks")} hint={stageOptions.find((stage) => stage.id === unlock)?.name}>
            <Select name="unlockStageId" value={unlock} onChange={(event) => setUnlock(event.target.value)}>
              <option value="">{t("unlockedWhenTheTaskCompletes")}</option>
              {stageOptions.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
            </Select>
          </Field>
        ) : blocking && canAdd ? <p className="tiny">{t("unlockedWhenTheTaskCompletes")}</p> : null}
        <Button type="submit" disabled={!canAdd}>{t("addLink")}</Button>
      </form>
    </fieldset>
  );
}
