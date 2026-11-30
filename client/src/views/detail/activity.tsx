import { display, message, type DisplayText } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useState } from "react";
import type { FormEvent } from "react";
import type { ActivityDto, CommentDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { ActivityMarkdown } from "./activity-markdown";

type Filter = "all" | "comments" | "flow";

export function ActivityPanel({
  taskId,
  comments,
  activity,
  onChanged,
}: {
  taskId: string;
  comments: CommentDto[];
  activity: ActivityDto[];
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [filter, setFilter] = useState<Filter>("all");
  const [body, setBody] = useState("");
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const rows = timeline(comments, activity).filter((row) => filter === "all" || (filter === "comments" ? row.kind === "comment" : row.kind === "flow"));

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = body.trim();
    if (!text) return;
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments`, { method: "POST", body: JSON.stringify({ body: text }) });
      setBody("");
      notify(message("commentPosted"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function save(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${id}`, { method: "PATCH", body: JSON.stringify({ body: draft }) });
      setEditing(null);
      notify(message("commentSaved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function remove(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${id}`, { method: "DELETE" });
      notify(message("commentDeleted"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      <div className="seg" role="group" aria-label={t("timelineFilters")}>
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>{t("all")}</button>
        <button type="button" aria-pressed={filter === "comments"} onClick={() => setFilter("comments")}>{t("comment")}</button>
        <button type="button" aria-pressed={filter === "flow"} onClick={() => setFilter("flow")}>{t("workflowActivity")}</button>
      </div>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div className="activity">
        {rows.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : rows.map((row) => (
          <article key={row.rowKey}>
            <div className="tiny">{row.actor} · {row.kind === "comment" ? t("comment") : t("workflow")} · {formatWhen(row.at, language)}</div>
            {row.kind === "comment" && editing === row.commentId ? (
              <form className="form-grid" onSubmit={(event) => { event.preventDefault(); if (row.commentId) void save(row.commentId); }}>
                <Field label={t("editComment")}><textarea value={draft} onChange={(event) => setDraft(event.target.value)} /></Field>
                <div className="detail-actions">
                  <Button type="submit" size="sm">{t("save")}</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{t("cancel")}</Button>
                </div>
              </form>
            ) : <ActivityMarkdown body={row.body} />}
            {row.kind === "comment" && row.commentId && editing !== row.commentId ? (
              <div className="detail-actions">
                <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(row.commentId ?? null); setDraft(row.body); }}>{t("edit")}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => { if (row.commentId) void remove(row.commentId); }}>{t("delete")}</Button>
              </div>
            ) : null}
          </article>
        ))}
      </div>
      <form className="form-grid" onSubmit={send}>
        <Field label={t("comment")}><textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder={t("writeToPeopleInLater")} /></Field>
        <Button type="submit">{t("postComment")}</Button>
      </form>
    </fieldset>
  );
}

function timeline(comments: CommentDto[], activity: ActivityDto[]) {
  const rows = [
    ...comments.map((item) => ({ rowKey: `c:${item.id}`, commentId: item.id, at: item.createdAt, actor: item.actorName, body: item.body, kind: "comment" as const })),
    ...activity.map((item) => ({ rowKey: `a:${item.id}`, commentId: null as string | null, at: item.createdAt, actor: item.actorName, body: item.body, kind: "flow" as const })),
  ];
  return rows.sort((left, right) => left.at.localeCompare(right.at));
}
