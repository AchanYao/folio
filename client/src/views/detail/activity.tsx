import { notify, usePending } from "@/components/ui/feedback";
import { useState } from "react";
import type { FormEvent } from "react";
import type { ActivityDto, CommentDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { explainError } from "@/lib/labels";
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
  const [filter, setFilter] = useState<Filter>("all");
  const [body, setBody] = useState("");
  const op = usePending();
  const [error, setError] = useState<string | null>(null);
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
      notify("评论已发送");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function save(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${id}`, { method: "PATCH", body: JSON.stringify({ body: draft }) });
      setEditing(null);
      notify("评论已保存");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  async function remove(id: string) {
    if (!op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${id}`, { method: "DELETE" });
      notify("评论已删除");
      onChanged();
    } catch (err) {
      setError(explainError(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      <div className="seg" role="group" aria-label="时间线筛选">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
        <button type="button" aria-pressed={filter === "comments"} onClick={() => setFilter("comments")}>评论</button>
        <button type="button" aria-pressed={filter === "flow"} onClick={() => setFilter("flow")}>流程节点</button>
      </div>
      {error ? <p className="note bad">{error}</p> : null}
      <div className="activity">
        {rows.length === 0 ? <p className="tiny">这一栏还没有记录。</p> : rows.map((row) => (
          <article key={row.rowKey}>
            <div className="tiny">{row.actor} · {row.kind === "comment" ? "评论" : "流程"} · {formatWhen(row.at)}</div>
            {row.kind === "comment" && editing === row.commentId ? (
              <form className="form-grid" onSubmit={(event) => { event.preventDefault(); if (row.commentId) void save(row.commentId); }}>
                <Field label="编辑评论"><textarea value={draft} onChange={(event) => setDraft(event.target.value)} /></Field>
                <div className="detail-actions">
                  <Button type="submit" size="sm">保存</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>取消</Button>
                </div>
              </form>
            ) : <ActivityMarkdown body={row.body} />}
            {row.kind === "comment" && row.commentId && editing !== row.commentId ? (
              <div className="detail-actions">
                <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(row.commentId ?? null); setDraft(row.body); }}>编辑</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => { if (row.commentId) void remove(row.commentId); }}>删除</Button>
              </div>
            ) : null}
          </article>
        ))}
      </div>
      <form className="form-grid" onSubmit={send}>
        <Field label="评论"><textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder="写给后面的阶段和验收人" /></Field>
        <Button type="submit">发送评论</Button>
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
