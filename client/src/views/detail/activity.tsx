import { display, message, wrapMessage, type DisplayText, type Language, type MessageKey } from "@/lib/messages";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, FormEvent } from "react";
import { createPortal } from "react-dom";
import { Pencil, Trash2 } from "lucide-react";
import type { ActivityDto, CommentDto, CommentMention, CommentNotification } from "@shared/dto/collaboration";
import type { TaskStageDto } from "@shared/dto/workflow";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field } from "@/components/ui/field";
import { api } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { errorText } from "@/lib/labels";
import { ActivityMarkdown } from "./activity-markdown";
import { CommentStageField } from "./comment-stage-field";

type Filter = "all" | "comments" | "flow";
type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position">;
const GROUP_WINDOW_MS = 5 * 60 * 1000;
type Row = {
  rowKey: string;
  commentId?: string;
  at: string;
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  mentions: CommentMention[];
  notifications: CommentNotification[];
  kind: "comment" | "flow";
};
type Group = { key: string; kind: "comment"; actorType: Row["actorType"]; actorName: string; rows: Row[] }
  | { key: string; kind: "flow"; row: Row };

export function ActivityPanel({
  taskId,
  comments,
  activity,
  stages = [],
  commentStageIds,
  readOnly = false,
  onChanged,
}: {
  taskId: string;
  comments: CommentDto[];
  activity: ActivityDto[];
  stages?: CommentStage[];
  commentStageIds?: string[];
  readOnly?: boolean;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [filter, setFilter] = useState<Filter>("all");
  const [body, setBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const submission = useRef<{ payload: string; id: string } | null>(null);
  const eligible = readOnly ? [] : stages.filter((stage) => stage.kind === "agent" && commentStageIds?.includes(stage.id));
  const op = usePending();
  const [error, setError] = useState<DisplayText | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<{ commentId: string; actor: string; body: string } | null>(null);
  const [deleteError, setDeleteError] = useState<DisplayText | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const revealCommentId = useRef<string | undefined>(undefined);
  const scrollReason = useRef<"mount" | "filter" | "post" | null>("mount");
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null);
  const [hoveredAction, setHoveredAction] = useState<HTMLButtonElement | null>(null);
  const [focusedAction, setFocusedAction] = useState<HTMLButtonElement | null>(null);
  const rows = useMemo(() => timeline(comments, activity)
    .filter((row) => filter === "all" || (filter === "comments" ? row.kind === "comment" : row.kind === "flow")), [comments, activity, filter]);
  const [windowSize, setWindowSize] = useState(20);
  const hiddenCount = Math.max(0, rows.length - windowSize);
  const visibleRows = useMemo(
    () => (hiddenCount > 0 ? rows.slice(rows.length - windowSize) : rows),
    [rows, hiddenCount, windowSize],
  );
  const groups = useMemo(() => groupTimeline(visibleRows), [visibleRows]);
  const hintEvents: Pick<ComponentProps<"button">, "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur"> = {
    onPointerEnter(event) {
      if (event.pointerType !== "touch" && window.matchMedia("(hover: hover)").matches) setHoveredAction(event.currentTarget);
    },
    onPointerLeave() { setHoveredAction(null); },
    onFocus(event) { if (event.currentTarget.matches(":focus-visible")) setFocusedAction(event.currentTarget); },
    onBlur() { setFocusedAction(null); },
  };

  function scrollToLatest() {
    const box = feed.current;
    if (box) box.scrollTop = box.scrollHeight;
  }

  useLayoutEffect(() => {
    const box = feed.current;
    if (!box) return;
    const anchor = earlierAnchor.current;
    if (anchor) {
      earlierAnchor.current = null;
      box.scrollTop = anchor.top + (box.scrollHeight - anchor.height);
      return;
    }
    const reason = scrollReason.current;
    scrollReason.current = null;
    if (reason) {
      box.scrollTop = box.scrollHeight;
      return;
    }
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }, [taskId, filter, rows, windowSize]);

  useLayoutEffect(() => {
    const id = revealCommentId.current;
    if (!id) return;
    const bubble = feed.current?.querySelector(`[data-comment-id="${CSS.escape(id)}"]`);
    if (!bubble) return;
    revealCommentId.current = undefined;
    // Switching filters can make the feed taller, moving the saved bubble below the outer viewport.
    bubble.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }, [rows]);

  function clearActionHint() {
    setHoveredAction(null);
    setFocusedAction(null);
  }

  function changeFilter(next: Filter) {
    clearActionHint();
    revealCommentId.current = undefined;
    scrollReason.current = "filter";
    setFilter(next);
  }

  function loadEarlier() {
    const box = feed.current;
    if (box) earlierAnchor.current = { height: box.scrollHeight, top: box.scrollTop };
    setWindowSize((size) => size + 20);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const draft = trimmedDraft(body, mentions);
    if (readOnly || !draft.body) return;
    if (!op.begin()) return;
    setError(null);
    try {
      const notifyStageIds = [...new Set(draft.mentions.map((mention) => mention.stageId))];
      const payload: { body: string; notifyStageIds?: string[]; mentions?: CommentMention[] } = {
        body: draft.body,
        ...(draft.mentions.length ? { notifyStageIds, mentions: draft.mentions } : {}),
      };
      const signature = JSON.stringify(payload);
      let record = submission.current;
      if (!record || record.payload !== signature) {
        // getRandomValues also works on private, non-HTTPS Folio deployments.
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        record = submission.current = { payload: signature, id };
      }
      const result = await api.request<{ comment: CommentDto }>(`/api/tasks/${taskId}/comments`, {
        method: "POST", body: JSON.stringify({ ...payload, submissionId: record.id }),
      });
      setBody("");
      setMentions([]);
      submission.current = null;
      if (filter === "flow") {
        revealCommentId.current = result.comment?.id;
        setFilter("all");
      }
      scrollReason.current = "post";
      scrollToLatest();
      const receipts = result.comment?.notifications ?? [];
      notify(receipts.length ? wrapMessage("commentPostedWithNotification", notificationSummary(receipts)) : message("commentPosted"));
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
    <fieldset className="section activity-panel" disabled={op.pending} aria-busy={op.pending} data-read-only={readOnly ? "true" : undefined}>
      <div ref={filters} className="seg" role="group" aria-label={t("timelineFilters")}>
        <button type="button" aria-pressed={filter === "all"} onClick={() => changeFilter("all")}>{t("all")}</button>
        <button type="button" aria-pressed={filter === "comments"} onClick={() => changeFilter("comments")}>{t("comment")}</button>
        <button type="button" aria-pressed={filter === "flow"} onClick={() => changeFilter("flow")}>{t("workflowActivity")}</button>
      </div>
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div ref={feed} className="activity" role="log" aria-live="polite" aria-relevant="additions" tabIndex={0}>
        {hiddenCount > 0 ? <button type="button" className="linkish inbox-earlier" onClick={loadEarlier}>{t("inboxLoadEarlier", hiddenCount)}</button> : null}
        {groups.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : groups.map((group) => (
          group.kind === "flow" ? (
            <article key={group.key} className="activity-flow" data-align="center">
              <div className="tiny comment-meta">{group.row.actorName} · {t("workflow")} · {formatWhen(group.row.at, language)}</div>
              <ActivityMarkdown body={group.row.body} mentions={group.row.mentions} />
            </article>
          ) : <section key={group.key} className="activity-group" data-actor-kind={group.actorType}
            data-align={group.actorType === "human" ? "right" : "left"}>
            {group.rows.map((row, index) => (
              <article key={row.rowKey} className="activity-bubble" data-comment-id={row.commentId}
                data-first-in-group={index === 0 ? "true" : "false"} data-align={group.actorType === "human" ? "right" : "left"}>
                <header className="comment-head">
                  {index === 0 ? <div className="tiny comment-meta">{row.actorName} · {t("comment")} · {formatWhen(row.at, language)}</div> : null}
                  {!readOnly && editing !== row.commentId ? (
                    <div className="comment-actions" role="group" aria-label={t("commentActions")}>
                      <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action" aria-label={t("editComment")}
                        onClick={() => { clearActionHint(); setEditing(row.commentId!); setDraft(row.body); }}>
                        <Pencil size={14} aria-hidden="true" />
                      </Button>
                      <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action comment-action-delete" aria-label={t("deleteComment")}
                        onClick={(event) => {
                          clearActionHint();
                          deleteTrigger.current = event.currentTarget;
                          setDeleteError(null);
                          setDeleteTarget({ commentId: row.commentId!, actor: row.actorName, body: row.body });
                        }}>
                        <Trash2 size={14} aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null}
                </header>
                {!readOnly && editing === row.commentId ? (
                  <form className="form-grid" onSubmit={(event) => { event.preventDefault(); void save(row.commentId!); }}>
                    <Field label={t("editComment")}><textarea value={draft} onChange={(event) => setDraft(event.target.value)} /></Field>
                    <div className="detail-actions">
                      <Button type="submit" size="sm">{t("save")}</Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{t("cancel")}</Button>
                    </div>
                  </form>
                ) : <ActivityMarkdown body={row.body} mentions={row.mentions} />}
                {row.notifications.length ? <ul className="comment-notifications">
                  {row.notifications.map((receipt, receiptIndex) => <li key={`${receipt.stageId}:${receiptIndex}`} className="comment-notification tiny"
                    data-stage-id={receipt.stageId} data-status={receipt.status}>{display(notificationText(receipt), language)}</li>)}
                </ul> : null}
              </article>
            ))}
          </section>
        ))}
      </div>
      {!readOnly ? <form className="form-grid comment-composer" onSubmit={send}>
        <CommentStageField body={body} mentions={mentions} options={eligible}
          onChange={(nextBody, nextMentions) => { setBody(nextBody); setMentions(nextMentions); }} />
        <Button type="submit">{t("postComment")}</Button>
      </form> : null}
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

function timeline(comments: CommentDto[], activity: ActivityDto[]): Row[] {
  const rows: Row[] = [
    ...comments.map((item) => ({
      rowKey: `c:${item.id}`, commentId: item.id, at: item.createdAt, actorType: item.actorType, actorName: item.actorName,
      body: item.body, mentions: item.mentions ?? [], notifications: item.notifications ?? [], kind: "comment" as const,
    })),
    ...activity.map((item) => ({
      rowKey: `a:${item.id}`, at: item.createdAt, actorType: item.actorType, actorName: item.actorName,
      body: item.body, mentions: [], notifications: [], kind: "flow" as const,
    })),
  ];
  return rows.sort((left, right) => left.at.localeCompare(right.at));
}

function groupTimeline(rows: Row[]): Group[] {
  const groups: Group[] = [];
  for (const row of rows) {
    const previous = groups.at(-1);
    if (row.kind === "flow") {
      groups.push({ key: `f:${row.rowKey}`, kind: "flow", row });
      continue;
    }
    if (previous?.kind === "comment" && previous.actorType === row.actorType && previous.actorName === row.actorName) {
      const last = previous.rows.at(-1)!;
      if (Date.parse(row.at) - Date.parse(last.at) <= GROUP_WINDOW_MS) {
        previous.rows.push(row);
        continue;
      }
    }
    groups.push({ key: `g:${row.rowKey}`, kind: "comment", actorType: row.actorType, actorName: row.actorName, rows: [row] });
  }
  return groups;
}

function trimmedDraft(body: string, mentions: CommentMention[]) {
  const text = body.trim();
  const lead = body.length - body.trimStart().length;
  const tail = body.trimEnd().length;
  return {
    body: text,
    mentions: mentions.flatMap((mention) => {
      if (mention.end <= lead || mention.start >= tail) return [];
      const start = Math.max(0, mention.start - lead);
      const end = Math.min(text.length, mention.end - lead);
      return end > start ? [{ ...mention, start, end }] : [];
    }),
  };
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

function notificationSummary(receipts: CommentNotification[]): DisplayText {
  return {
    "zh-CN": receipts.map((receipt) => display(notificationText(receipt), "zh-CN")).join("；"),
    en: receipts.map((receipt) => display(notificationText(receipt), "en")).join("; "),
  };
}
