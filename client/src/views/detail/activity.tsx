import { display, message, wrapMessage, type DisplayText, type Language } from "@/lib/messages";
import { formatWhen } from "@/lib/format";
import { useLanguage, useTranslator } from "@/lib/language";
import { notify, usePending } from "@/components/ui/feedback";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, FormEvent } from "react";
import { createPortal } from "react-dom";
import type { ActivityDto, CommentDto, CommentMention, CommentNotification } from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import type { CommentKind } from "@shared/vocab";
import { COMMENT_KINDS } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import { ActivityMarkdown } from "./activity-markdown";
import { CommentCard, kindLabel } from "./comment-card";
import { buildFollowDraft, resolveFollowStage } from "./comment-outline";
import { CommentSelectionBar } from "./comment-selection-bar";
import { CommentStageField } from "./comment-stage-field";
import { notificationSummary } from "./comment-notifications";

type Filter = "all" | "comments" | "flow";
type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };
type CommentRun = Pick<StageRunDto, "id" | "taskStageId">;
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
  comment?: CommentDto;
};
type Group = { key: string; kind: "comment"; actorType: Row["actorType"]; actorName: string; rows: Row[] }
  | { key: string; kind: "flow"; row: Row };
type RevealTarget = { id: string | null; itemId: string | null; section?: number | null; block: "nearest" | "center"; highlight: boolean };
type OpenEntry = {
  key: string;
  commentId: string;
  itemId: string | null;
  ref: string;
  kind: CommentKind;
  summary: string;
};

export function ActivityPanel({
  taskId,
  comments,
  activity,
  stages = [],
  runs = [],
  currentStageId = null,
  commentStageIds,
  readOnly = false,
  onChanged,
}: {
  taskId: string;
  comments: CommentDto[];
  activity: ActivityDto[];
  stages?: CommentStage[];
  runs?: CommentRun[];
  currentStageId?: string | null;
  commentStageIds?: string[];
  readOnly?: boolean;
  onChanged: () => void;
}) {
  const language = useLanguage();
  const t = useTranslator();
  const [filter, setFilter] = useState<Filter>("all");
  const [body, setBody] = useState("");
  const [mentions, setMentions] = useState<CommentMention[]>([]);
  const [intent, setIntent] = useState<CommentKind>("note");
  const [followTarget, setFollowTarget] = useState<{ commentId: string; itemId: string | null } | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [highlight, setHighlight] = useState<{ commentId: string; itemId: string | null; section: number | null } | null>(null);
  const highlightTimer = useRef<number | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  const [focusTick, setFocusTick] = useState(0);
  const autoDraft = useRef<{ body: string; mentions: CommentMention[] } | null>(null);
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
  const revealTarget = useRef<RevealTarget | null>(null);
  const earlierAnchor = useRef<{ height: number; top: number } | null>(null);
  const [hoveredAction, setHoveredAction] = useState<HTMLButtonElement | null>(null);
  const [focusedAction, setFocusedAction] = useState<HTMLButtonElement | null>(null);
  const commentById = useMemo(() => new Map(comments.map((comment) => [comment.id, comment])), [comments]);
  const allRows = useMemo(() => timeline(comments, activity), [comments, activity]);
  const rows = useMemo(() => allRows
    .filter((row) => filter === "all" || (filter === "comments" ? row.kind === "comment" : row.kind === "flow")), [allRows, filter]);
  const [windowSize, setWindowSize] = useState(20);
  const hiddenCount = Math.max(0, rows.length - windowSize);
  const visibleRows = useMemo(
    () => (hiddenCount > 0 ? rows.slice(rows.length - windowSize) : rows),
    [rows, hiddenCount, windowSize],
  );
  const groups = useMemo(() => groupTimeline(visibleRows), [visibleRows]);
  const openEntries = useMemo<OpenEntry[]>(() => {
    const entries: OpenEntry[] = [];
    for (const comment of comments) {
      const commentReference = comment.ref || `#C${comment.seq}`;
      if (comment.status === "open") {
        entries.push({
          key: `${comment.id}:comment`, commentId: comment.id, itemId: null, ref: commentReference,
          kind: comment.kind, summary: comment.summary || comment.body.slice(0, 200),
        });
      }
      for (const item of comment.items ?? []) {
        if (item.status !== "open") continue;
        entries.push({
          key: `${comment.id}:${item.id}`, commentId: comment.id, itemId: item.id,
          ref: `${commentReference}.${item.id}`, kind: item.kind, summary: item.text,
        });
      }
    }
    return entries;
  }, [comments]);
  const followRefLabel = followTarget
    ? (() => {
        const target = commentById.get(followTarget.commentId);
        return target ? `${target.ref || `#C${target.seq}`}${followTarget.itemId ? `.${followTarget.itemId}` : ""}` : null;
      })()
    : null;
  const hintEvents: Pick<ComponentProps<"button">, "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur"> = {
    onPointerEnter(event) {
      if (event.pointerType !== "touch" && window.matchMedia("(hover: hover)").matches) setHoveredAction(event.currentTarget);
    },
    onPointerLeave() { setHoveredAction(null); },
    onFocus(event) { if (event.currentTarget.matches(":focus-visible")) setFocusedAction(event.currentTarget); },
    onBlur() { setFocusedAction(null); },
  };

  useEffect(() => () => {
    if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
  }, []);

  useLayoutEffect(() => {
    const box = feed.current;
    if (!box) return;
    const anchor = earlierAnchor.current;
    if (anchor) {
      earlierAnchor.current = null;
      const port = box.closest<HTMLElement>(".inbox-detail, .content");
      if (port) port.scrollTop = anchor.top + (port.scrollHeight - anchor.height);
    }
    const reveal = revealTarget.current;
    if (!reveal) return;
    const target = reveal.id
      ? reveal.section != null
        ? box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"] [data-comment-section="${reveal.section}"]`)
        : reveal.itemId
          ? box.querySelector<HTMLElement>(`[data-comment-item="${CSS.escape(`${reveal.id}:${reveal.itemId}`)}"]`)
          : box.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(reveal.id)}"]`)
      : [...box.querySelectorAll<HTMLElement>("[data-comment-id]")].at(-1);
    if (!target) {
      if (reveal.section != null) revealTarget.current = null;
      return;
    }
    revealTarget.current = null;
    target.scrollIntoView({ block: reveal.block, inline: "nearest" });
    if (reveal.highlight && reveal.id) {
      setHighlight({ commentId: reveal.id, itemId: reveal.itemId, section: reveal.section ?? null });
      if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlight(null), 2400);
    }
  }, [rows, windowSize, filter, expanded, revealTick]);

  function clearActionHint() {
    setHoveredAction(null);
    setFocusedAction(null);
  }

  function changeFilter(next: Filter) {
    clearActionHint();
    revealTarget.current = null;
    setFilter(next);
  }

  function loadEarlier() {
    const box = feed.current;
    const port = box?.closest<HTMLElement>(".inbox-detail, .content");
    if (port) earlierAnchor.current = { height: port.scrollHeight, top: port.scrollTop };
    setWindowSize((size) => size + 20);
  }

  function locateTarget(commentId: string, itemId: string | null = null) {
    clearActionHint();
    setFilter("all");
    const index = allRows.findIndex((row) => row.commentId === commentId);
    if (index >= 0) {
      const needed = allRows.length - index;
      setWindowSize((size) => Math.max(size, needed));
    }
    setExpanded((current) => {
      if (current.has(commentId)) return current;
      const next = new Set(current);
      next.add(commentId);
      return next;
    });
    revealTarget.current = { id: commentId, itemId, block: "center", highlight: true };
    setRevealTick((value) => value + 1);
  }

  function locateSection(commentId: string, section: number) {
    clearActionHint();
    setExpanded((current) => {
      if (current.has(commentId)) return current;
      const next = new Set(current);
      next.add(commentId);
      return next;
    });
    revealTarget.current = { id: commentId, itemId: null, section, block: "center", highlight: true };
    setRevealTick((value) => value + 1);
  }

  function startFollow(commentId: string, itemId: string | null, kind: "question" | "change_request", quote: string | null = null) {
    setError(null);
    setFollowTarget({ commentId, itemId });
    setIntent(kind);
    const target = commentById.get(commentId);
    const stage = target ? resolveFollowStage(target, runs, currentStageId, eligible) : null;
    const auto = autoDraft.current;
    const untouched = body.trim().length === 0
      || (auto !== null && body === auto.body && sameMentions(mentions, auto.mentions));
    const next = untouched
      ? buildFollowDraft({ body: "", mentions: [], quote, stage })
      : buildFollowDraft({ body, mentions, quote, stage });
    setBody(next.body);
    setMentions(next.mentions);
    autoDraft.current = untouched && next.body.trim().length > 0 ? { body: next.body, mentions: next.mentions } : null;
    setFocusTick((value) => value + 1);
  }

  function cancelFollow() {
    const auto = autoDraft.current;
    if (auto && body === auto.body && sameMentions(mentions, auto.mentions)) {
      setBody("");
      setMentions([]);
      autoDraft.current = null;
    }
    setFollowTarget(null);
    setIntent("note");
  }

  async function patchComment(commentId: string, payload: Record<string, unknown>) {
    if (readOnly || !op.begin()) return;
    setError(null);
    try {
      await api.request(`/api/tasks/${taskId}/comments/${commentId}`, { method: "PATCH", body: JSON.stringify(payload) });
      notify(message("commentSaved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally { op.end(); }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const draftBody = trimmedDraft(body, mentions);
    if (readOnly || !draftBody.body) return;
    if (!op.begin()) return;
    setError(null);
    try {
      const notifyStageIds = [...new Set(draftBody.mentions.map((mention) => mention.stageId))];
      const payload: { body: string; notifyStageIds?: string[]; mentions?: CommentMention[]; kind?: CommentKind; parentCommentId?: string; targetItemId?: string } = {
        body: draftBody.body,
        ...(draftBody.mentions.length ? { notifyStageIds, mentions: draftBody.mentions } : {}),
        ...(intent !== "note" || followTarget ? { kind: intent } : {}),
        ...(followTarget ? { parentCommentId: followTarget.commentId } : {}),
        ...(followTarget?.itemId ? { targetItemId: followTarget.itemId } : {}),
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
      autoDraft.current = null;
      setIntent("note");
      setFollowTarget(null);
      submission.current = null;
      const switchingFilter = filter === "flow";
      revealTarget.current = {
        id: result.comment?.id ?? null,
        itemId: null,
        block: switchingFilter ? "center" : "nearest",
        highlight: false,
      };
      if (switchingFilter) setFilter("all");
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
      {openEntries.length > 0 ? (
        <Disclosure className="activity-open-queue" open={queueOpen} onOpenChange={setQueueOpen}
          summary={<span className="comment-open-title">{t("commentOpenQueue")}</span>}
          meta={<Badge tone="warning" className="comment-open-count">{openEntries.length}</Badge>}>
          <ul className="open-queue-list">
            {openEntries.map((entry) => (
              <li key={entry.key}>
                <button type="button" className="open-queue-item" onClick={() => locateTarget(entry.commentId, entry.itemId)}>
                  <span className="comment-ref">{entry.ref}</span>
                  <Badge tone="neutral">{kindLabel(t, entry.kind)}</Badge>
                  <span className="open-queue-summary">{entry.summary}</span>
                </button>
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
      {error ? <p className="note bad">{display(error, language)}</p> : null}
      <div ref={feed} className="activity" role="log" aria-live="polite" aria-relevant="additions">
        {hiddenCount > 0 ? <button type="button" className="linkish inbox-earlier" onClick={loadEarlier}>{t("inboxLoadEarlier", hiddenCount)}</button> : null}
        {groups.length === 0 ? <p className="tiny">{t("noEntriesHereYet")}</p> : groups.map((group) => (
          group.kind === "flow" ? (
            <article key={group.key} className="activity-flow" data-actor-kind={group.row.actorType}>
              <div className="tiny comment-meta">{group.row.actorName} · {t("workflow")} · {formatWhen(group.row.at, language)}</div>
              <ActivityMarkdown body={group.row.body} mentions={group.row.mentions} />
            </article>
          ) : <section key={group.key} className="activity-group" data-actor-kind={group.actorType}>
            {group.rows.map((row, index) => {
              const comment = row.comment;
              if (!comment) return null;
              const parent = comment.parentCommentId ? commentById.get(comment.parentCommentId) ?? null : null;
              const stage = comment.scope === "stage" && comment.scopeStageId
                ? stages.find((item) => item.id === comment.scopeStageId) ?? null : null;
              return (
                <CommentCard key={row.rowKey} comment={comment} row={{ commentId: row.commentId!, at: row.at, actorType: row.actorType, actorName: row.actorName, body: row.body, mentions: row.mentions, notifications: row.notifications }} firstInGroup={index === 0} readOnly={readOnly}
                  editing={editing === row.commentId} draft={draft}
                  expanded={expanded.has(comment.id)}
                  highlight={highlight?.commentId === comment.id}
                  highlightedItemId={highlight?.commentId === comment.id ? highlight.itemId : null}
                  highlightedSection={highlight?.commentId === comment.id ? highlight.section : null}
                  parentComment={parent} stageName={stage?.name ?? null} hintEvents={hintEvents}
                  onEditStart={() => { clearActionHint(); setEditing(row.commentId!); setDraft(row.body); }}
                  onDraftChange={setDraft}
                  onSaveEdit={() => { void save(row.commentId!); }}
                  onCancelEdit={() => setEditing(null)}
                  onDelete={(trigger) => {
                    clearActionHint();
                    deleteTrigger.current = trigger;
                    setDeleteError(null);
                    setDeleteTarget({ commentId: row.commentId!, actor: row.actorName, body: row.body });
                  }}
                  onToggleExpand={(open) => setExpanded((current) => {
                    const next = new Set(current);
                    if (open) next.add(comment.id); else next.delete(comment.id);
                    return next;
                  })}
                  onFollow={startFollow}
                  onPatch={(commentId, payload) => { void patchComment(commentId, payload); }}
                  onJump={(parentId, itemId) => locateTarget(parentId, itemId)}
                  onSectionJump={locateSection}
                />
              );
            })}
          </section>
        ))}
      </div>
      {!readOnly ? <form className="form-grid comment-composer" onSubmit={send}>
        {followTarget ? (
          <div className="comment-follow-banner" data-follow-ref={followRefLabel ?? undefined}>
            <span>{followRefLabel ? t("commentFollowing", followRefLabel) : t("commentFollowDeleted")}</span>
            <Button type="button" size="sm" variant="outline" onClick={cancelFollow}>
              {t("commentCancelFollow")}
            </Button>
          </div>
        ) : null}
        <label className="comment-intent-field">
          <span className="tiny">{t("commentIntent")}</span>
          <Select aria-label={t("commentIntent")} value={intent} onChange={(event) => setIntent(event.target.value as CommentKind)}>
            {COMMENT_KINDS.map((kind) => <option key={kind} value={kind}>{kindLabel(t, kind)}</option>)}
          </Select>
        </label>
        <CommentStageField body={body} mentions={mentions} options={eligible}
          focusTick={focusTick}
          onChange={(nextBody, nextMentions) => { setBody(nextBody); setMentions(nextMentions); }} />
        <Button type="submit">{t("postComment")}</Button>
      </form> : null}
      <CommentSelectionBar enabled={!readOnly && editing === null && deleteTarget === null} resetKey={filter}
        onFollow={(commentId, kind, quote) => startFollow(commentId, null, kind, quote)} />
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
      body: item.body, mentions: item.mentions ?? [], notifications: item.notifications ?? [], kind: "comment" as const, comment: item,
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

function sameMentions(left: readonly CommentMention[], right: readonly CommentMention[]) {
  return left.length === right.length && left.every((mention, index) => {
    const other = right[index]!;
    return mention.stageId === other.stageId && mention.label === other.label
      && mention.start === other.start && mention.end === other.end;
  });
}
