import type { ArtifactDto, AttachmentDto, CommentDto, CommentEntityRefDto } from "@shared/dto/collaboration";
import type { TaskStageDto } from "@shared/dto/workflow";
import { Badge } from "@/components/ui/badge";
import { Disclosure } from "@/components/ui/disclosure";
import { useTranslator } from "@/lib/language";
import type { LightboxOpenRequest } from "./attachment-media";
import type { AttachmentAnnotationStats } from "./comment-attachments-view";
import { CommentCard, kindLabel } from "./comment-card";
import type { Rect } from "./comment-dock-geometry";
import type { buildOpenEntries, commentTimeline } from "./comment-timeline-utils";
import { sheetReceiptLabel } from "./sheet/sheet-comment-receipt";
import type { SheetResolveRun } from "./sheet/sheet-chat-entry";
import type { SheetTimelineController } from "./sheet/sheet-types";

type CommentRow = ReturnType<typeof commentTimeline>[number];
type CommentStage = Pick<TaskStageDto, "id" | "kind" | "name" | "position"> & { status?: TaskStageDto["status"] };

export function ActivityCommentRow({
  row,
  firstInGroup,
  lateTarget,
  taskId,
  readOnly,
  stages,
  commentById,
  attachmentsById,
  artifactsById,
  acceptanceKeySet,
  runIdSet,
  annotationStatsByAttachment,
  expanded,
  followTarget,
  highlight,
  unified,
  resolveRun,
  onToggleExpand,
  onFollow,
  onPatch,
  onJump,
  onSectionJump,
  onOpenLightbox,
  onOpenHtmlPreview,
  onNavigateEntity,
}: {
  row: CommentRow;
  firstInGroup: boolean;
  lateTarget?: string | null;
  taskId: string;
  readOnly: boolean;
  stages: CommentStage[];
  commentById: ReadonlyMap<string, CommentDto>;
  attachmentsById: ReadonlyMap<string, AttachmentDto>;
  artifactsById: ReadonlyMap<string, ArtifactDto>;
  acceptanceKeySet: ReadonlySet<string>;
  runIdSet: ReadonlySet<string>;
  annotationStatsByAttachment: ReadonlyMap<string, AttachmentAnnotationStats>;
  expanded: boolean;
  followTarget: { commentId: string; itemId: string | null } | null;
  highlight: { commentId: string; itemId: string | null; section: number | null } | null;
  unified: SheetTimelineController | null;
  resolveRun: SheetResolveRun;
  onToggleExpand: (commentId: string, open: boolean) => void;
  onFollow: (commentId: string, itemId: string | null, kind: "question" | "change_request", quote?: string | null, sourceRect?: Rect | null) => void;
  onPatch: (commentId: string, payload: Record<string, unknown>) => void;
  onJump: (parentId: string, itemId: string | null) => void;
  onSectionJump: (commentId: string, section: number) => void;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onNavigateEntity?: (ref: CommentEntityRefDto) => void;
}) {
  const t = useTranslator();
  const comment = row.comment;
  const parent = comment.parentCommentId ? commentById.get(comment.parentCommentId) ?? null : null;
  const stage = comment.scope === "stage" && comment.scopeStageId
    ? stages.find((item) => item.id === comment.scopeStageId) ?? null
    : null;
  const routeBadge = unified?.pairedCommentIds.has(comment.id) ? (
    <>
      <Badge tone="success">{t("sheetRouteBoth")}</Badge>
      {lateTarget ? <Badge tone="neutral">{t("sheetLateTarget", resolveRun(lateTarget)?.stageLabel ?? lateTarget)}</Badge> : null}
    </>
  ) : null;

  return (
    <CommentCard
      comment={comment}
      row={{
        commentId: row.commentId,
        at: row.at,
        actorType: row.actorType,
        actorName: row.actorName,
        body: row.body,
        mentions: row.mentions,
        notifications: row.notifications,
      }}
      firstInGroup={firstInGroup}
      readOnly={readOnly}
      taskId={taskId}
      attachmentsById={attachmentsById}
      artifactsById={artifactsById}
      acceptanceKeySet={acceptanceKeySet}
      runIdSet={runIdSet}
      annotationStatsByAttachment={annotationStatsByAttachment}
      expanded={expanded}
      following={!readOnly && followTarget?.commentId === comment.id && followTarget.itemId === null}
      followingItemId={!readOnly && followTarget?.commentId === comment.id ? followTarget.itemId : null}
      highlight={highlight?.commentId === comment.id && highlight.itemId == null && highlight.section == null}
      highlightedItemId={highlight?.commentId === comment.id ? highlight.itemId : null}
      highlightedSection={highlight?.commentId === comment.id ? highlight.section : null}
      parentComment={parent}
      stageName={stage?.name ?? null}
      routeBadge={routeBadge}
      richRender={Boolean(unified)}
      receiptLabel={unified ? (receipt) => sheetReceiptLabel(unified, comment.id, receipt) : undefined}
      onToggleExpand={(open) => onToggleExpand(comment.id, open)}
      onFollow={onFollow}
      onPatch={onPatch}
      onJump={onJump}
      onSectionJump={onSectionJump}
      onOpenLightbox={onOpenLightbox}
      onOpenHtmlPreview={onOpenHtmlPreview}
      onNavigateEntity={onNavigateEntity}
    />
  );
}

export function ActivityOpenQueue({
  openEntries,
  queueOpen,
  onOpenChange,
  onLocate,
}: {
  openEntries: ReturnType<typeof buildOpenEntries>;
  queueOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onLocate: (commentId: string, itemId: string | null) => void;
}) {
  const t = useTranslator();
  if (openEntries.length === 0) return null;
  return (
    <Disclosure
      className="activity-open-queue"
      open={queueOpen}
      onOpenChange={onOpenChange}
      summary={<span className="comment-open-title">{t("commentOpenQueue")}</span>}
      meta={<Badge tone="warning" className="comment-open-count">{openEntries.length}</Badge>}
    >
      <ul className="open-queue-list">
        {openEntries.map((entry) => (
          <li key={entry.key}>
            <button type="button" className="open-queue-item" onClick={() => onLocate(entry.commentId, entry.itemId)}>
              <span className="comment-ref">{entry.ref}</span>
              <Badge tone="neutral">{kindLabel(t, entry.kind)}</Badge>
              <span className="open-queue-summary">{entry.summary}</span>
            </button>
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}
