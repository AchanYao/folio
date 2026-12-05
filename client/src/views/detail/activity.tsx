import { display, message, wrapMessage, type DisplayText, type Language, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, FormEvent } from "react";
import { createPortal } from "react-dom";
import { Pencil, Trash2 } from "lucide-react";
import type { ActivityDto, CommentDto, CommentNotification, TaskStageDto } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { ActivityMarkdown } from "./activity-markdown";
import { CommentStageField } from "./comment-stage-field";

type Filter = "all" | "comments" | "flow";

export function ActivityPanel({
  taskId,
  comments,
  activity,
  stages = [],
  readOnly = false,
  onChanged,
}: {
  taskId: string;
  comments: CommentDto[];
  activity: ActivityDto[];
  stages?: Pick<TaskStageDto, "id" | "kind" | "name" | "position">[];
  readOnly?: boolean;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [filter, setFilter] = useState<Filter>("all");
  const [body, setBody] = useState("");
  const [stageId, setStageId] = useState<string | null>(null);
  const submission = useRef<{ payload: string; id: string } | null>(null);
  const agentStages = readOnly ? [] : stages.filter((stage) => stage.kind === "agent");
  const target = agentStages.find((stage) => stage.id === stageId);
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ commentId: string; actor: string; body: string } | null>(null);
  const [deleteError, setDeleteError] = useState<DisplayText | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const [hoveredAction, setHoveredAction] = useState<HTMLButtonElement | null>(null);
  const [focusedAction, setFocusedAction] = useState<HTMLButtonElement | null>(null);
  const rows = timeline(comments, activity).filter((row) => filter === "all" || (filter === "comments" ? row.kind === "comment" : row.kind === "flow"));
  const hintEvents: Pick<ComponentProps<"button">, "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur"> = {
    onPointerEnter(event) {
      if (event.pointerType !== "touch" && window.matchMedia("(hover: hover)").matches) setHoveredAction(event.currentTarget);
    },
    onPointerLeave() { setHoveredAction(null); },
    onFocus(event) { if (event.currentTarget.matches(":focus-visible")) setFocusedAction(event.currentTarget); },
    onBlur() { setFocusedAction(null); },
  };

  function clearActionHint() {
    setHoveredAction(null);
    setFocusedAction(null);
  }

  function changeFilter(next: Filter) {
    clearActionHint();
    setFilter(next);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = body.trim();
    if (!text) return;
    if (!op.begin()) return;
    setError(null);
    try {
      const payload = { body: text, ...(target ? { notifyStageId: target.id } : {}) };
      const signature = JSON.stringify(payload);
      if (target && submission.current?.payload !== signature) {
        // getRandomValues also works on private, non-HTTPS Folio deployments.
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        submission.current = { payload: signature, id };
      }
      const result = await api.request<{ comment: CommentDto }>(`/api/tasks/${taskId}/comments`, {
        method: "POST", body: JSON.stringify({ ...payload, ...(target && submission.current ? { submissionId: submission.current.id } : {}) }),
      });
      setBody("");
      setStageId(null);
      submission.current = null;
      const receipt = result.comment?.notification;
      notify(receipt ? wrapMessage("commentPostedWithNotification", notificationText(receipt)) : message("commentPosted"));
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

  async function remove() {
    if (!deleteTarget || !op.begin()) return;
    setDeleteError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${deleteTarget.commentId}`, { method: "DELETE" });
      deleteTrigger.current = null;
      setDeleteTarget(null);
      notify(message("commentDeleted"));
      onChanged();
    } catch (err) {
      setDeleteError(errorText(err));
    } finally { op.end(); }
  }

  return (
    <fieldset className="section" disabled={op.pending} aria-busy={op.pending}>
      <div ref={filters} className="seg" role="group" aria-label={t("timelineFilters")}>
        <button type="button" aria-pressed={filter === "all"} onClick={() => changeFilter("all")}>{t("all")}</button>
        <button type="button" aria-pressed={filter === "comments"} onClick={() => changeFilter("comments")}>{t("comment")}</button>
        <button type="button" aria-pressed={filter === "flow"} onClick={() => changeFilter("flow")}>{t("workflowActivity")}</button>
      </div>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div className="activity">
        {rows.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : rows.map((row) => (
          <article key={row.rowKey}>
            {row.kind === "comment" ? (
              <><header className="comment-head">
                <div className="tiny comment-meta">{row.actor} · {t("comment")} · {formatWhen(row.at, language)}</div>
                {!readOnly && editing !== row.commentId ? (
                  <div className="comment-actions" role="group" aria-label={t("commentActions")}>
                    <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action" aria-label={t("editComment")}
                      onClick={() => { clearActionHint(); setEditing(row.commentId); setDraft(row.body); }}>
                      <Pencil size={14} aria-hidden="true" />
                    </Button>
                    <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action comment-action-delete" aria-label={t("deleteComment")}
                      onClick={(event) => { clearActionHint(); deleteTrigger.current = event.currentTarget; setDeleteError(null); setDeleteTarget(row); }}>
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </header>
              {row.notification ? <p className="comment-notification tiny" data-status={row.notification.status}>{display(notificationText(row.notification), language)}</p> : null}</>
            ) : <div className="tiny">{row.actor} · {t("workflow")} · {formatWhen(row.at, language)}</div>}
            {!readOnly && row.kind === "comment" && editing === row.commentId ? (
              <form className="form-grid" onSubmit={(event) => { event.preventDefault(); void save(row.commentId); }}>
                <Field label={t("editComment")}><textarea value={draft} onChange={(event) => setDraft(event.target.value)} /></Field>
                <div className="detail-actions">
                  <Button type="submit" size="sm">{t("save")}</Button>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{t("cancel")}</Button>
                </div>
              </form>
            ) : <ActivityMarkdown body={row.body} />}
          </article>
        ))}
      </div>
      <form className="form-grid" onSubmit={send}>
        <CommentStageField body={body} onBodyChange={setBody} options={agentStages} target={target} onTargetChange={setStageId} />
        <Button type="submit">{t("postComment")}</Button>
      </form>
      {!readOnly && !op.pending && !deleteTarget && (focusedAction || hoveredAction) ? (
        <CommentActionHint focused={focusedAction} hovered={hoveredAction} language={language} />
      ) : null}
      <Dialog
        open={!readOnly && deleteTarget !== null}
        onOpenChange={(open) => { if (!open && !op.pending) setDeleteTarget(null); }}
        title={t("deleteComment")}
        description={t("deleteCommentWarning")}
        onOpenAutoFocus={(event) => { event.preventDefault(); cancelDelete.current?.focus(); }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = deleteTrigger.current;
          if (trigger?.isConnected) trigger.focus();
          else filters.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
          deleteTrigger.current = null;
        }}
      >
        {deleteTarget ? (
          <div className="stack">
            <div className="note">
              <p className="tiny comment-meta">{deleteTarget.actor}</p>
              <p className="comment-meta">{deleteTarget.body.length > 160 ? `${deleteTarget.body.slice(0, 160)}…` : deleteTarget.body}</p>
            </div>
            {deleteError ? <p className="note bad" role="alert">{display(deleteError, language)}</p> : null}
            <div className="detail-actions comment-delete-actions">
              <Button ref={cancelDelete} type="button" variant="outline" disabled={op.pending} onClick={() => setDeleteTarget(null)}>{t("cancel")}</Button>
              <Button type="button" variant="danger" disabled={op.pending} onClick={() => void remove()}>{t(op.pending ? "deleting" : "confirmCommentDeletion")}</Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </fieldset>
  );
}

function CommentActionHint({ focused, hovered, language }: {
  focused: HTMLButtonElement | null;
  hovered: HTMLButtonElement | null;
  language: Language;
}) {
  const hint = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const bubble = hint.current!;
    const scrollport = (focused ?? hovered)?.closest(".content");
    const rail = scrollport?.closest(".shell")?.querySelector(".rail");
    function show(button: HTMLButtonElement | null, selector: string) {
      if (!button?.isConnected || !button.matches(selector)) return false;
      const trigger = button.getBoundingClientRect();
      const port = scrollport?.getBoundingClientRect();
      const viewport = document.documentElement;
      const top = Math.max(0, port?.top ?? 0);
      const left = Math.max(0, port?.left ?? 0);
      const right = Math.min(viewport.clientWidth, port && scrollport ? port.left + scrollport.clientWidth : viewport.clientWidth);
      // On narrow layouts the fixed navigation rail covers the bottom of the scrollport.
      const visibleBottom = rail && getComputedStyle(rail).position === "fixed" ? rail.getBoundingClientRect().top : viewport.clientHeight;
      const bottom = Math.min(visibleBottom, port && scrollport ? port.top + scrollport.clientHeight : viewport.clientHeight);
      if (trigger.top < top || trigger.bottom > bottom || trigger.left < left || trigger.right > right) return false;

      // The visible hint repeats the accessible name, without a second announcement.
      const text = button.getAttribute("aria-label");
      if (bubble.textContent !== text) bubble.textContent = text;
      const { width, height } = bubble.getBoundingClientRect();
      const gap = 4;
      const below = trigger.bottom + gap;
      const above = trigger.top - gap - height;
      const y = below + height <= bottom ? below : above;
      if (y < top) return false;
      bubble.style.left = `${Math.max(left, Math.min(trigger.right, right) - width)}px`;
      bubble.style.top = `${y}px`;
      return true;
    }
    function update() {
      bubble.style.visibility = show(focused, ":focus-visible") || show(hovered, ":hover") ? "visible" : "hidden";
    }
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [focused, hovered, language]);

  // The timeline scrollport must not clip hints at its edges.
  return createPortal(<span ref={hint} className="comment-action-hint" aria-hidden="true" />, document.body);
}

function timeline(comments: CommentDto[], activity: ActivityDto[]) {
  const rows = [
    ...comments.map((item) => ({ rowKey: `c:${item.id}`, commentId: item.id, at: item.createdAt, actor: item.actorName, body: item.body, notification: item.notification, kind: "comment" as const })),
    ...activity.map((item) => ({ rowKey: `a:${item.id}`, at: item.createdAt, actor: item.actorName, body: item.body, kind: "flow" as const })),
  ];
  return rows.sort((left, right) => left.at.localeCompare(right.at));
}

const skipMessages = {
  no_agent: "commentNotifyNoAgent", endpoint_changed: "commentNotifyEndpoint", archiving: "commentNotifyArchiving",
  offline: "commentNotifyOffline", inspection_failed: "commentNotifyInspection", agent_missing: "commentNotifyMissing",
  archived: "commentNotifyArchived", permissions: "commentNotifyPermissions", agent_closed: "commentNotifyClosedAgent",
  agent_unknown: "commentNotifyUnknownAgent", agent_mismatch: "commentNotifyMismatch", task_closed: "commentNotifyClosedTask",
  target_changed: "commentNotifyTargetChanged",
} satisfies Record<Extract<CommentNotification, { status: "skipped" }>["reason"], MessageKey>;

function notificationText(receipt: CommentNotification) {
  const stage = `#${receipt.stagePosition + 1} ${receipt.stageName}`;
  switch (receipt.status) {
    case "pending": return message(receipt.phase === "checking" ? "commentNotifyChecking" : "commentNotifySending", stage);
    case "sent": return message("commentNotifySent", stage);
    case "unknown": return message("commentNotifyUnconfirmed", stage);
    case "failed": return message("commentNotifyRejected", stage);
    case "skipped": return message(skipMessages[receipt.reason], stage);
  }
}
