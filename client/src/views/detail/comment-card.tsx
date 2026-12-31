import { useMemo, useState, type ReactNode } from "react";
import type { ArtifactDto, AttachmentDto, CommentDto, CommentEntityRefDto, CommentItemDto, CommentMention, CommentNotification } from "@shared/dto/collaboration";
import { commentItemRef, commentRef, defaultCommentStatus } from "@shared/comment-semantics";
import type { CommentKind, CommentStatus } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { display, type DisplayText } from "@/lib/messages";
import { notificationText } from "./comment-notifications";
import { useLanguage, useTranslator } from "@/lib/language";
import { formatWhen } from "@/lib/format";
import { ActivityMarkdown } from "./activity-markdown";
import { SheetMarkdown } from "./sheet/renderers/sheet-markdown";
import type { LightboxOpenRequest } from "./attachment-media";
import { CommentMediaAndRefs, type AttachmentAnnotationStats } from "./comment-attachments-view";
import { extractCommentOutline, isLongComment, shouldShowCommentOutline, type CommentOutlineHeading } from "./comment-outline";

const EMPTY_ATTACHMENTS = new Map<string, AttachmentDto>();
const EMPTY_ARTIFACTS = new Map<string, ArtifactDto>();
const EMPTY_STRINGS = new Set<string>();
const EMPTY_STATS = new Map<string, AttachmentAnnotationStats>();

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
  expanded: boolean;
  highlight: boolean;
  highlightedItemId: string | null;
  highlightedSection?: number | null;
  following?: boolean;
  followingItemId?: string | null;
  parentComment: CommentDto | null;
  stageName: string | null;
  onToggleExpand: (open: boolean) => void;
  onFollow: (commentId: string, itemId: string | null, kind: "question" | "change_request") => void;
  onPatch: (commentId: string, payload: Record<string, unknown>) => void;
  onJump: (commentId: string, itemId: string | null) => void;
  onSectionJump: (commentId: string, section: number) => void;
  taskId?: string;
  attachmentsById?: ReadonlyMap<string, AttachmentDto>;
  artifactsById?: ReadonlyMap<string, ArtifactDto>;
  acceptanceKeySet?: ReadonlySet<string>;
  runIdSet?: ReadonlySet<string>;
  annotationStatsByAttachment?: ReadonlyMap<string, AttachmentAnnotationStats>;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onNavigateEntity?: (ref: CommentEntityRefDto) => void;
  routeBadge?: ReactNode;
  receiptLabel?: (receipt: CommentNotification) => DisplayText | null;
  richRender?: boolean;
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
  comment, row, firstInGroup, readOnly, expanded, highlight, highlightedItemId, highlightedSection = null,
  following = false, followingItemId = null,
  parentComment, stageName, onToggleExpand, onFollow, onPatch, onJump, onSectionJump,
  taskId = comment.taskId,
  attachmentsById = EMPTY_ATTACHMENTS,
  artifactsById = EMPTY_ARTIFACTS,
  acceptanceKeySet = EMPTY_STRINGS,
  runIdSet = EMPTY_STRINGS,
  annotationStatsByAttachment = EMPTY_STATS,
  onOpenLightbox,
  onOpenHtmlPreview,
  onNavigateEntity,
  routeBadge,
  receiptLabel,
  richRender = false,
}: CommentCardProps) {
  const language = useLanguage();
  const t = useTranslator();
  const [outlineShowAll, setOutlineShowAll] = useState(false);
  const seq = comment.seq;
  const refLabel = comment.ref || commentRef(seq);
  const summary = comment.summary?.trim() ?? "";
  const settled = comment.status === "addressed" || comment.status === "superseded";
  const collapsible = shouldCollapseComment(comment) && summary.length > 0;
  const collapsed = collapsible && !expanded;
  const compactFooter = settled && collapsed;
  const items = comment.items ?? [];
  const visibleItems = compactFooter ? items.filter((item) => item.status === "open") : items;
  const hiddenResolvedCount = items.length - visibleItems.length;
  const hasVisibleItems = visibleItems.length > 0;
  const attachmentCount = comment.attachmentIds?.length ?? 0;
  const artifactCount = comment.artifactIds?.length ?? 0;
  const annotationCount = comment.imageAnnotations?.length ?? 0;
  const refCount = comment.refs?.length ?? 0;
  const hasMediaExtras = attachmentCount > 0 || artifactCount > 0 || annotationCount > 0 || refCount > 0;
  const collapsedMetaParts: string[] = [];
  if (hiddenResolvedCount > 0) collapsedMetaParts.push(t("commentResolvedItemsCount", hiddenResolvedCount));
  if (compactFooter) {
    if (attachmentCount > 0) collapsedMetaParts.push(t("commentMediaCount", attachmentCount));
    if (artifactCount > 0) collapsedMetaParts.push(t("commentArtifactCount", artifactCount));
    if (annotationCount > 0) collapsedMetaParts.push(t("commentAnnotationCount", annotationCount));
    if (refCount > 0) collapsedMetaParts.push(t("commentRefCount", refCount));
  }
  collapsedMetaParts.push(t("commentExpand"));
  const outline = useMemo(() => extractCommentOutline(row.body), [row.body]);
  const showOutline = shouldShowCommentOutline(row.body, outline);
  const showOutlineInCollapsed = showOutline && !settled;
  const showSupersede = comment.kind === "decision" && comment.status !== "superseded";
  const footerTitle = (label: string) => t("commentScopedActionTitle", refLabel, label);
  const followRef = comment.parentCommentId && parentComment
    ? `${parentComment.ref || commentRef(parentComment.seq)}${comment.targetItemId ? `.${comment.targetItemId}` : ""}`
    : null;

  return (
    <article className="activity-entry" data-comment-id={comment.id} data-comment-ref={refLabel}
      data-actor-kind={row.actorType} data-first-in-group={firstInGroup ? "true" : "false"}
      data-kind={comment.kind} data-status={comment.status ?? "none"}
      data-following={following ? "true" : undefined}
      data-highlight={highlight ? "true" : undefined}>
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
            {routeBadge ?? null}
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
            {following ? <span className="comment-following-flag">{t("commentFollowingFlag")}</span> : null}
          </div>
        </div>
      </header>
      {collapsed ? (
        <>
          <Disclosure className="comment-collapse" open={false} onOpenChange={onToggleExpand}
            summary={<span className="comment-summary">{summary}</span>}
            meta={(
              <span className="tiny comment-collapse-meta">
                {collapsedMetaParts.join(" · ")}
              </span>
            )}>
            {null}
          </Disclosure>
          {showOutlineInCollapsed ? (
            <CommentOutline headings={outline} showAll={outlineShowAll} onShowAll={() => setOutlineShowAll(true)}
              onJump={(section) => onSectionJump(comment.id, section)} />
          ) : null}
        </>
      ) : collapsible ? (
        <Disclosure className="comment-collapse" open={true} onOpenChange={onToggleExpand}
          summary={<span className="comment-summary">{summary}</span>}
          meta={<span className="tiny comment-collapse-meta">{t("commentCollapse")}</span>}>
          {showOutline ? (
            <CommentOutline headings={outline} showAll={outlineShowAll} onShowAll={() => setOutlineShowAll(true)}
              onJump={(section) => onSectionJump(comment.id, section)} />
          ) : null}
          {richRender
            ? <SheetMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} enableMediaAndFiles={false} />
            : <ActivityMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} />}
        </Disclosure>
      ) : (
        <>
          {showOutline ? (
            <CommentOutline headings={outline} showAll={outlineShowAll} onShowAll={() => setOutlineShowAll(true)}
              onJump={(section) => onSectionJump(comment.id, section)} />
          ) : null}
          {richRender
            ? <SheetMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} enableMediaAndFiles={false} />
            : <ActivityMarkdown body={row.body} mentions={row.mentions} highlightedSection={highlightedSection} />}
        </>
      )}
      {hasMediaExtras && !compactFooter ? (
        <CommentMediaAndRefs
          taskId={taskId}
          comment={comment}
          attachmentsById={attachmentsById}
          artifactsById={artifactsById}
          acceptanceKeySet={acceptanceKeySet}
          runIdSet={runIdSet}
          annotationStatsByAttachment={annotationStatsByAttachment}
          onOpenLightbox={onOpenLightbox}
          onOpenHtmlPreview={onOpenHtmlPreview}
          onNavigateEntity={onNavigateEntity}
        />
      ) : null}
      {hasVisibleItems ? (
        <div className="comment-items">
          {visibleItems.map((item) => (
            <CommentItemRow key={item.id} comment={comment} item={item} readOnly={readOnly}
              following={followingItemId === item.id}
              highlighted={highlightedItemId === item.id}
              onFollow={onFollow} onPatch={onPatch} />
          ))}
        </div>
      ) : null}
      {!readOnly ? (
        compactFooter ? (
          <div className="comment-footer-actions" data-compact="true">
            {hasVisibleItems ? <span className="comment-actions-scope tiny">{t("commentActionsWhole", refLabel)}</span> : null}
            <Button type="button" size="sm" variant="ghost"
              title={footerTitle(t("commentReopen"))}
              onClick={() => onPatch(comment.id, { status: defaultCommentStatus(comment.kind) })}>
              {t("commentReopen")}
            </Button>
          </div>
        ) : (
          <div className="comment-footer-actions">
            {hasVisibleItems ? <span className="comment-actions-scope tiny">{t("commentActionsWhole", refLabel)}</span> : null}
            <div className="comment-footer-primary">
              <Button type="button" size="sm" variant="outline"
                title={footerTitle(t("commentFollowQuestion"))}
                onClick={() => onFollow(comment.id, null, "question")}>
                {t("commentFollowQuestion")}
              </Button>
              <Button type="button" size="sm" variant="outline"
                title={footerTitle(t("commentFollowChangeRequest"))}
                onClick={() => onFollow(comment.id, null, "change_request")}>
                {t("commentFollowChangeRequest")}
              </Button>
              {comment.status === "open" ? (
                <Button type="button" size="sm" variant="outline"
                  title={footerTitle(t("commentResolve"))}
                  onClick={() => onPatch(comment.id, { status: "addressed" })}>
                  {t("commentResolve")}
                </Button>
              ) : null}
            </div>
            {showSupersede || settled ? (
              <div className="comment-footer-secondary">
                {showSupersede ? (
                  <Button type="button" size="sm" variant="ghost"
                    title={footerTitle(t("commentSupersede"))}
                    onClick={() => onPatch(comment.id, { status: "superseded" })}>
                    {t("commentSupersede")}
                  </Button>
                ) : null}
                {settled ? (
                  <Button type="button" size="sm" variant="ghost"
                    title={footerTitle(t("commentReopen"))}
                    onClick={() => onPatch(comment.id, { status: defaultCommentStatus(comment.kind) })}>
                    {t("commentReopen")}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      ) : null}
      {row.notifications.length ? (
        <ul className="comment-notifications">
          {row.notifications.map((receipt, receiptIndex) => (
            <li key={`${receipt.stageId}:${receiptIndex}`} className="comment-notification tiny"
              data-stage-id={receipt.stageId} data-status={receipt.status}>
              {display(receiptLabel?.(receipt) ?? notificationText(receipt), language)}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function CommentOutline({ headings, showAll, onShowAll, onJump }: {
  headings: CommentOutlineHeading[];
  showAll: boolean;
  onShowAll: () => void;
  onJump: (section: number) => void;
}) {
  const t = useTranslator();
  const visible = showAll ? headings : headings.slice(0, 8);
  const hidden = headings.length - visible.length;
  return (
    <nav className="comment-outline" aria-label={t("commentOutline")}>
      <span className="comment-outline-prefix">{t("commentOutlineLabel")}</span>
      {visible.map((heading) => (
        <button key={heading.index} type="button" className="comment-outline-item"
          data-section={heading.index} data-signal={heading.highSignal ? "true" : undefined} title={heading.text || "#"}
          onClick={() => onJump(heading.index)}>
          <span className="comment-outline-label">{heading.text || "#"}</span>
        </button>
      ))}
      {!showAll && hidden > 0 ? (
        <button type="button" className="comment-outline-item comment-outline-more"
          aria-label={t("commentOutlineMore", hidden)} onClick={onShowAll}>+{hidden}</button>
      ) : null}
    </nav>
  );
}

function CommentItemRow({ comment, item, readOnly, following, highlighted, onFollow, onPatch }: {
  comment: CommentDto;
  item: CommentItemDto;
  readOnly: boolean;
  following: boolean;
  highlighted: boolean;
  onFollow: CommentCardProps["onFollow"];
  onPatch: CommentCardProps["onPatch"];
}) {
  const t = useTranslator();
  const refLabel = commentItemRef(comment.seq, item.id);
  const itemTitle = (label: string) => t("commentScopedActionTitle", refLabel, label);
  return (
    <div className="comment-item" data-comment-item={`${comment.id}:${item.id}`} data-item-ref={refLabel}
      data-status={item.status} data-following={following ? "true" : undefined} data-highlight={highlighted ? "true" : undefined}>
      <div className="comment-item-head">
        <span className="comment-ref">{comment.ref || commentRef(comment.seq)}.{item.id}</span>
        <Badge tone="neutral">{kindLabel(t, item.kind)}</Badge>
        <Badge tone={item.status === "open" ? "warning" : "success"}>
          {item.status === "open" ? t("commentStatusOpen") : t("commentStatusAddressed")}
        </Badge>
        {item.status === "addressed" && item.resolvedBy ? (
          <span className="tiny">{t("commentResolvedBy", item.resolvedBy)}</span>
        ) : null}
        {following ? <span className="comment-following-flag">{t("commentFollowingFlag")}</span> : null}
        {!readOnly ? (
          <div className="comment-item-actions">
            {item.status === "open" ? (
              <>
                <Button type="button" size="sm" variant="ghost"
                  title={itemTitle(t("commentFollowQuestion"))}
                  onClick={() => onFollow(comment.id, item.id, "question")}>
                  {t("commentFollowQuestion")}
                </Button>
                <Button type="button" size="sm" variant="ghost"
                  title={itemTitle(t("commentFollowChangeRequest"))}
                  onClick={() => onFollow(comment.id, item.id, "change_request")}>
                  {t("commentFollowChangeRequest")}
                </Button>
                <Button type="button" size="sm" variant="ghost" data-action="resolve"
                  title={itemTitle(t("commentResolve"))}
                  onClick={() => onPatch(comment.id, { itemUpdates: [{ itemId: item.id, status: "addressed" }] })}>
                  {t("commentResolve")}
                </Button>
              </>
            ) : (
              <Button type="button" size="sm" variant="ghost" data-action="reopen"
                title={itemTitle(t("commentReopen"))}
                onClick={() => onPatch(comment.id, { itemUpdates: [{ itemId: item.id, status: "open" }] })}>
                {t("commentReopen")}
              </Button>
            )}
          </div>
        ) : null}
      </div>
      <p className="comment-item-text">{item.text}</p>
    </div>
  );
}

