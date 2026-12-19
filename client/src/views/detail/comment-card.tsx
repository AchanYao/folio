import { useMemo, useState } from "react";
import type { ComponentProps } from "react";
import { Pencil, Trash2 } from "lucide-react";
import type { CommentDto, CommentItemDto, CommentMention, CommentNotification } from "@shared/dto/collaboration";
import { commentItemRef, commentRef } from "@shared/comment-semantics";
import type { CommentKind, CommentStatus } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field } from "@/components/ui/field";
import { display } from "@/lib/messages";
import { notificationText } from "./comment-notifications";
import { useLanguage, useTranslator } from "@/lib/language";
import { formatWhen } from "@/lib/format";
import { ActivityMarkdown } from "./activity-markdown";
import { extractCommentOutline, isLongComment, shouldShowCommentOutline, type CommentOutlineHeading } from "./comment-outline";

export { isLongComment };

export type CommentCardRow = {
  commentId: string;
  at: string;
  actorType: "human" | "agent" | "system";
  actorName: string;
  body: string;
  mentions: CommentMention[];
  notifications: CommentNotification[];
};

export type CommentCardProps = {
  comment: CommentDto;
  row: CommentCardRow;
  firstInGroup: boolean;
  readOnly: boolean;
  editing: boolean;
  draft: string;
  expanded: boolean;
  highlight: boolean;
  highlightedItemId: string | null;
  highlightedSection?: number | null;
  parentComment: CommentDto | null;
  stageName: string | null;
  hintEvents?: Pick<ComponentProps<"button">, "onPointerEnter" | "onPointerLeave" | "onFocus" | "onBlur">;
  onEditStart: () => void;
  onDraftChange: (value: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onDelete: (trigger: HTMLButtonElement) => void;
  onToggleExpand: (open: boolean) => void;
  onFollow: (commentId: string, itemId: string | null, kind: "question" | "change_request") => void;
  onPatch: (commentId: string, payload: Record<string, unknown>) => void;
  onJump: (commentId: string, itemId: string | null) => void;
  onSectionJump: (commentId: string, section: number) => void;
};

export function kindLabel(t: ReturnType<typeof useTranslator>, kind: CommentKind): string {
  switch (kind) {
    case "decision": return t("commentKindDecision");
    case "review": return t("commentKindReview");
    case "handoff": return t("commentKindHandoff");
    case "question": return t("commentKindQuestion");
    case "change_request": return t("commentKindChangeRequest");
    case "note": return t("commentKindNote");
  }
}

export function statusLabel(t: ReturnType<typeof useTranslator>, status: CommentStatus): string {
  switch (status) {
    case "open": return t("commentStatusOpen");
    case "addressed": return t("commentStatusAddressed");
    case "superseded": return t("commentStatusSuperseded");
  }
}

export function statusTone(status: CommentStatus): "warning" | "success" | "neutral" {
  if (status === "open") return "warning";
  if (status === "addressed") return "success";
  return "neutral";
}

export function shouldCollapseComment(comment: CommentDto): boolean {
  return isLongComment(comment.body) || comment.status === "addressed" || comment.status === "superseded";
}

export function CommentCard({
  comment, row, firstInGroup, readOnly, editing, draft, expanded, highlight, highlightedItemId, highlightedSection = null,
  parentComment, stageName, hintEvents, onEditStart, onDraftChange, onSaveEdit, onCancelEdit, onDelete,
  onToggleExpand, onFollow, onPatch, onJump, onSectionJump,
}: CommentCardProps) {
  const language = useLanguage();
  const t = useTranslator();
  const seq = comment.seq;
  const refLabel = comment.ref || commentRef(seq);
  const summary = comment.summary?.trim() ?? "";
  const collapsible = shouldCollapseComment(comment) && summary.length > 0;
  const collapsed = collapsible && !expanded;
  const items = comment.items ?? [];
  const outline = useMemo(() => extractCommentOutline(row.body), [row.body]);
  const showOutline = shouldShowCommentOutline(row.body, outline);
  const followRef = comment.parentCommentId && parentComment
    ? `${parentComment.ref || commentRef(parentComment.seq)}${comment.targetItemId ? `.${comment.targetItemId}` : ""}`
    : null;

  return (
    <article className="activity-entry" data-comment-id={comment.id} data-comment-ref={refLabel}
      data-actor-kind={row.actorType} data-first-in-group={firstInGroup ? "true" : "false"}
      data-kind={comment.kind} data-status={comment.status ?? "none"} data-highlight={highlight ? "true" : undefined}>
      <header className="comment-head">
        <div className="comment-head-main">
          {firstInGroup ? (
            <div className="tiny comment-meta">
              {row.actorName} · <Badge tone="neutral" className="activity-role">{t(row.actorType === "human" ? "commentActorHuman" : row.actorType === "agent" ? "commentActorAgent" : "commentActorSystem")}</Badge> · {formatWhen(row.at, language)}
            </div>
          ) : null}
          <div className="comment-tags">
            <span className="comment-ref" data-comment-ref-label="true">{refLabel}</span>
            <Badge tone={comment.kind === "decision" ? "primary" : "neutral"}>{kindLabel(t, comment.kind)}</Badge>
            {comment.status ? <Badge tone={statusTone(comment.status)}>{statusLabel(t, comment.status)}</Badge> : null}
            {comment.scope === "stage" ? (
              <Badge tone="neutral">{stageName ? t("commentScopeStageNamed", stageName) : t("commentScopeStage")}</Badge>
            ) : null}
            {comment.parentCommentId ? (
              followRef ? (
                <button type="button" className="comment-follow-anchor"
                  onClick={() => onJump(parentComment!.id, comment.targetItemId ?? null)}>
                  {t("commentFollowTarget", followRef)}
                </button>
              ) : <span className="tiny comment-follow-deleted">{t("commentFollowDeleted")}</span>
            ) : null}
          </div>
        </div>
        {!readOnly && !editing ? (
          <div className="comment-actions" role="group" aria-label={t("commentActions")}>
            <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action" aria-label={t("editComment")}
              onClick={onEditStart}>
              <Pencil size={14} aria-hidden="true" />
            </Button>
            <Button {...hintEvents} type="button" size="sm" variant="outline" className="comment-action comment-action-delete" aria-label={t("deleteComment")}
              onClick={(event) => onDelete(event.currentTarget)}>
              <Trash2 size={14} aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </header>
      {!readOnly && editing ? (
        <form className="form-grid" onSubmit={(event) => { event.preventDefault(); onSaveEdit(); }}>
          <Field label={t("editComment")}><textarea value={draft} onChange={(event) => onDraftChange(event.target.value)} /></Field>
          <div className="detail-actions">
            <Button type="submit" size="sm">{t("save")}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={onCancelEdit}>{t("cancel")}</Button>
          </div>
        </form>
      ) : collapsed ? (
        <>
          <Disclosure className="comment-collapse" open={false} onOpenChange={onToggleExpand}
            summary={<span className="comment-summary">{summary}</span>}
            meta={<span className="tiny">{t("commentExpand")}</span>}>
            {null}
          </Disclosure>
          {showOutline ? <CommentOutline headings={outline} onJump={(section) => onSectionJump(comment.id, section)} /> : null}
        </>
      ) : collapsible ? (
        <Disclosure className="comment-collapse" open={true} onOpenChange={onToggleExpand}
          summary={<span className="comment-summary">{summary}</span>}
          meta={<span className="tiny">{t("commentCollapse")}</span>}>
          {showOutline ? <CommentOutline headings={outline} onJump={(section) => onSectionJump(comment.id, section)} /> : null}
          <ActivityMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} />
        </Disclosure>
      ) : (
        <>
          {showOutline ? <CommentOutline headings={outline} onJump={(section) => onSectionJump(comment.id, section)} /> : null}
          <ActivityMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} />
        </>
      )}
      {items.length ? (
        <div className="comment-items">
          {items.map((item) => (
            <CommentItemRow key={item.id} comment={comment} item={item} readOnly={readOnly}
              highlighted={highlightedItemId === item.id}
              onFollow={onFollow} onPatch={onPatch} />
          ))}
        </div>
      ) : null}
      {!readOnly ? (
        <div className="comment-footer-actions">
          <Button type="button" size="sm" variant="outline" onClick={() => onFollow(comment.id, null, "question")}>
            {t("commentFollowQuestion")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onFollow(comment.id, null, "change_request")}>
            {t("commentFollowChangeRequest")}
          </Button>
          {comment.status === "open" ? (
            <Button type="button" size="sm" variant="outline" onClick={() => onPatch(comment.id, { status: "addressed" })}>
              {t("commentResolve")}
            </Button>
          ) : null}
          {comment.kind === "decision" && comment.status !== "superseded" ? (
            <Button type="button" size="sm" variant="outline" onClick={() => onPatch(comment.id, { status: "superseded" })}>
              {t("commentSupersede")}
            </Button>
          ) : null}
          {comment.status === "addressed" || comment.status === "superseded" ? (
            <Button type="button" size="sm" variant="outline"
              onClick={() => onPatch(comment.id, { status: comment.kind === "decision" ? null : "open" })}>
              {t("commentReopen")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {row.notifications.length ? (
        <ul className="comment-notifications">
          {row.notifications.map((receipt, receiptIndex) => (
            <li key={`${receipt.stageId}:${receiptIndex}`} className="comment-notification tiny"
              data-stage-id={receipt.stageId} data-status={receipt.status}>
              {display(notificationText(receipt), language)}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function CommentOutline({ headings, onJump }: {
  headings: CommentOutlineHeading[];
  onJump: (section: number) => void;
}) {
  const t = useTranslator();
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? headings : headings.slice(0, 8);
  const hidden = headings.length - visible.length;
  return (
    <div className="comment-outline" role="navigation" aria-label={t("commentOutline")}>
      {visible.map((heading) => (
        <Button key={heading.index} type="button" size="sm" variant="ghost" className="comment-outline-item"
          data-section={heading.index} data-signal={heading.highSignal ? "true" : undefined} title={heading.text || "#"}
          onClick={() => onJump(heading.index)}>
          <span className="comment-outline-label">{heading.text || "#"}</span>
        </Button>
      ))}
      {!showAll && hidden > 0 ? (
        <Button type="button" size="sm" variant="ghost" className="comment-outline-item comment-outline-more"
          aria-label={t("commentOutlineMore", hidden)} onClick={() => setShowAll(true)}>+{hidden}</Button>
      ) : null}
    </div>
  );
}

function CommentItemRow({ comment, item, readOnly, highlighted, onFollow, onPatch }: {
  comment: CommentDto;
  item: CommentItemDto;
  readOnly: boolean;
  highlighted: boolean;
  onFollow: CommentCardProps["onFollow"];
  onPatch: CommentCardProps["onPatch"];
}) {
  const t = useTranslator();
  const refLabel = commentItemRef(comment.seq, item.id);
  return (
    <div className="comment-item" data-comment-item={`${comment.id}:${item.id}`} data-item-ref={refLabel}
      data-status={item.status} data-highlight={highlighted ? "true" : undefined}>
      <div className="comment-item-head">
        <span className="comment-ref">{comment.ref || commentRef(comment.seq)}.{item.id}</span>
        <Badge tone="neutral">{kindLabel(t, item.kind)}</Badge>
        <Badge tone={item.status === "open" ? "warning" : "success"}>
          {item.status === "open" ? t("commentStatusOpen") : t("commentStatusAddressed")}
        </Badge>
        {item.status === "addressed" && item.resolvedBy ? (
          <span className="tiny">{t("commentResolvedBy", item.resolvedBy)}</span>
        ) : null}
      </div>
      <p className="comment-item-text">{item.text}</p>
      {!readOnly ? (
        <div className="comment-item-actions">
          <Button type="button" size="sm" variant="outline" onClick={() => onFollow(comment.id, item.id, "question")}>
            {t("commentFollowQuestion")}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => onFollow(comment.id, item.id, "change_request")}>
            {t("commentFollowChangeRequest")}
          </Button>
          {item.status === "open" ? (
            <Button type="button" size="sm" variant="outline"
              onClick={() => onPatch(comment.id, { itemUpdates: [{ itemId: item.id, status: "addressed" }] })}>
              {t("commentResolve")}
            </Button>
          ) : (
            <Button type="button" size="sm" variant="outline"
              onClick={() => onPatch(comment.id, { itemUpdates: [{ itemId: item.id, status: "open" }] })}>
              {t("commentReopen")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

