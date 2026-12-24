import { Download, ExternalLink, FileText, FolderOpen, Link2 } from "lucide-react";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentDto,
  CommentEntityRefDto,
  CommentImageAnnotationDto,
} from "@shared/dto/collaboration";
import type { StageRunDto } from "@shared/dto/workflow";
import type { CommentEntityRefKind } from "@shared/vocab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/feedback";
import { formatBytes } from "@/lib/labels";
import { useTranslator } from "@/lib/language";
import {
  AuthenticatedAttachmentThumb,
  PREVIEW_MIME,
  attachmentUrl,
  downloadOrOpenAttachment,
  isHtmlAttachment,
  isImageMime,
  normalizeMimeType,
  type LightboxOpenRequest,
  type ThumbOverlayBox,
} from "./attachment-media";

export type AttachmentAnnotationStats = { total: number; open: number };

export function refKindLabel(t: ReturnType<typeof useTranslator>, kind: CommentEntityRefKind): string {
  switch (kind) {
    case "criterion": return t("commentRefKindCriterion");
    case "stage_run": return t("commentRefKindStageRun");
    case "artifact": return t("commentRefKindArtifact");
    case "attachment": return t("commentRefKindAttachment");
  }
}

export function CommentMediaAndRefs({
  taskId,
  comment,
  attachmentsById,
  artifactsById,
  acceptanceKeySet,
  runIdSet,
  annotationStatsByAttachment,
  onOpenLightbox,
  onOpenHtmlPreview,
  onNavigateEntity,
}: {
  taskId: string;
  comment: CommentDto;
  attachmentsById: ReadonlyMap<string, AttachmentDto>;
  artifactsById: ReadonlyMap<string, ArtifactDto>;
  acceptanceKeySet: ReadonlySet<string>;
  runIdSet: ReadonlySet<string>;
  annotationStatsByAttachment: ReadonlyMap<string, AttachmentAnnotationStats>;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onNavigateEntity?: (ref: CommentEntityRefDto) => void;
}) {
  const t = useTranslator();
  const attachmentIds = comment.attachmentIds ?? [];
  const artifactIds = comment.artifactIds ?? [];
  const annotations = comment.imageAnnotations ?? [];
  const refs = comment.refs ?? [];

  const imageAttachments: AttachmentDto[] = [];
  const fileAttachments: AttachmentDto[] = [];
  const missingAttachmentIds: string[] = [];
  for (const id of attachmentIds) {
    const attachment = attachmentsById.get(id);
    if (!attachment) missingAttachmentIds.push(id);
    else if (isImageMime(attachment.mimeType)) imageAttachments.push(attachment);
    else fileAttachments.push(attachment);
  }

  const annotationGroups = groupAnnotationsByAttachment(annotations);
  const galleryAttachmentIds: string[] = [];
  const seenGalleryIds = new Set<string>();
  for (const img of imageAttachments) {
    if (seenGalleryIds.has(img.id)) continue;
    seenGalleryIds.add(img.id);
    galleryAttachmentIds.push(img.id);
  }
  for (const group of annotationGroups) {
    if (seenGalleryIds.has(group.attachmentId)) continue;
    const attachment = attachmentsById.get(group.attachmentId);
    if (!attachment || !isImageMime(attachment.mimeType)) continue;
    seenGalleryIds.add(group.attachmentId);
    galleryAttachmentIds.push(group.attachmentId);
  }
  const annotationTone: ThumbOverlayBox["tone"] = comment.status === "open"
    ? "warning"
    : comment.status === "addressed"
      ? "success"
      : "primary";

  const hasMedia = attachmentIds.length > 0 || artifactIds.length > 0;

  async function openOrDownload(attachmentId: string, filename: string, inline: boolean) {
    const failed = await downloadOrOpenAttachment(taskId, attachmentId, filename, inline);
    if (failed) notify(failed.message);
  }

  return (
    <>
      {hasMedia ? (
        <div className="comment-media">
          {imageAttachments.length > 0 ? (
            <div className="comment-media-images">
              {imageAttachments.map((attachment) => {
                const stats = annotationStatsByAttachment.get(attachment.id);
                const badge = stats && stats.total > 0 ? (
                  <Badge tone={stats.open > 0 ? "warning" : "neutral"}>{stats.total}</Badge>
                ) : null;
                return (
                  <div key={attachment.id} className="comment-media-thumb-card" data-attachment-id={attachment.id}>
                    <AuthenticatedAttachmentThumb
                      href={attachmentUrl(taskId, attachment.id, true)}
                      alt={attachment.filename}
                      compact
                      badge={badge}
                      onOpen={onOpenLightbox ? () => onOpenLightbox({
                        attachmentId: attachment.id,
                        sourceCommentId: comment.id,
                        galleryAttachmentIds,
                      }) : undefined}
                      onDownload={() => void openOrDownload(attachment.id, attachment.filename, false)}
                    />
                    <span className="tiny comment-media-caption" title={attachment.filename}>{attachment.filename}</span>
                  </div>
                );
              })}
            </div>
          ) : null}

          {fileAttachments.length > 0 || missingAttachmentIds.length > 0 ? (
            <div className="comment-media-files">
              {fileAttachments.map((attachment) => {
                const isHtml = isHtmlAttachment(attachment);
                const canPreview = (isHtml && Boolean(onOpenHtmlPreview)) || PREVIEW_MIME[normalizeMimeType(attachment.mimeType)] === true;
                return (
                <div key={attachment.id} className="comment-media-bar" data-attachment-id={attachment.id}>
                  <FileText size={13} aria-hidden="true" />
                  <span className="comment-media-bar-name">{attachment.filename}</span>
                  <span className="tiny">{formatBytes(attachment.sizeBytes)}</span>
                  <div className="comment-media-bar-actions">
                    {canPreview ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          if (isHtml && onOpenHtmlPreview) onOpenHtmlPreview(attachment.id);
                          else if (!isHtml) void openOrDownload(attachment.id, attachment.filename, true);
                        }}
                      >
                        {t("preview")}
                      </Button>
                    ) : null}
                    <Button type="button" size="sm" variant="ghost" aria-label={t("download")} onClick={() => void openOrDownload(attachment.id, attachment.filename, false)}>
                      <Download size={13} aria-hidden="true" />
                    </Button>
                    {onNavigateEntity ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t("commentLocateInFiles")}
                        title={t("commentLocateInFiles")}
                        onClick={() => onNavigateEntity({ kind: "attachment", id: attachment.id, label: attachment.filename })}
                      >
                        <FolderOpen size={13} aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </div>
                );
              })}
              {missingAttachmentIds.map((id) => (
                <span key={id} className="comment-media-missing tiny" data-missing="true">
                  {t("commentAttachmentDeleted")} · <span className="mono">{id}</span>
                </span>
              ))}
            </div>
          ) : null}

          {artifactIds.length > 0 ? (
            <div className="comment-media-artifacts">
              {artifactIds.map((id) => {
                const artifact = artifactsById.get(id);
                if (!artifact) {
                  return (
                    <span key={id} className="comment-media-missing tiny" data-missing="true">
                      {t("commentArtifactDeleted")} · <span className="mono">{id}</span>
                    </span>
                  );
                }
                const isHttp = /^https?:\/\//i.test(artifact.href);
                return (
                  <div key={artifact.id} className="comment-media-bar" data-artifact-id={artifact.id}>
                    <Link2 size={13} aria-hidden="true" />
                    {isHttp ? (
                      <a className="comment-media-artifact-link" href={artifact.href} target="_blank" rel="noreferrer noopener">
                        <span>{artifact.label}</span>
                        <ExternalLink size={12} aria-hidden="true" />
                      </a>
                    ) : (
                      <span className="comment-media-bar-name">
                        <strong>{artifact.label}</strong>
                        {" · "}
                        <span className="mono">{artifact.href}</span>
                      </span>
                    )}
                    {onNavigateEntity ? (
                      <div className="comment-media-bar-actions">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={t("commentLocateInFiles")}
                          title={t("commentLocateInFiles")}
                          onClick={() => onNavigateEntity({ kind: "artifact", id: artifact.id, label: artifact.label })}
                        >
                          <FolderOpen size={13} aria-hidden="true" />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {annotationGroups.length > 0 ? (
        <div className="comment-annotations">
          {annotationGroups.map((group) => {
            const attachment = attachmentsById.get(group.attachmentId);
            const overlays: ThumbOverlayBox[] = group.items.map((item) => ({
              id: item.id,
              x: item.x,
              y: item.y,
              width: item.width,
              height: item.height,
              tone: annotationTone,
            }));
            return (
              <div key={group.attachmentId} className="comment-annotation-group" data-attachment-id={group.attachmentId}>
                {attachment && isImageMime(attachment.mimeType) ? (
                  <AuthenticatedAttachmentThumb
                    href={attachmentUrl(taskId, attachment.id, true)}
                    alt={attachment.filename}
                    compact
                    overlays={overlays}
                    onOpen={onOpenLightbox ? () => onOpenLightbox({
                      attachmentId: attachment.id,
                      sourceCommentId: comment.id,
                      focusCommentId: comment.id,
                      galleryAttachmentIds,
                    }) : undefined}
                    onDownload={() => void openOrDownload(attachment.id, attachment.filename, false)}
                  />
                ) : (
                  <span className="comment-media-missing tiny" data-missing="true">
                    {t("commentAnnotationImageDeleted")}
                  </span>
                )}
                <ul className="comment-annotation-notes">
                  {group.items.map((item) => (
                    <li key={item.id}>
                      {attachment && isImageMime(attachment.mimeType) && onOpenLightbox ? (
                        <button
                          type="button"
                          className="comment-annotation-note-btn"
                          onClick={() => onOpenLightbox({
                            attachmentId: attachment.id,
                            sourceCommentId: comment.id,
                            focusCommentId: comment.id,
                            focusAnnotationId: item.id,
                            galleryAttachmentIds,
                          })}
                        >
                          <span className="comment-ref">#{item.id}</span>
                          <span className="break">{item.note}</span>
                        </button>
                      ) : (
                        <span className="comment-annotation-note-static">
                          <span className="comment-ref">#{item.id}</span>
                          <span className="break">{item.note}</span>
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      ) : null}

      {refs.length > 0 ? (
        <div className="comment-refs" aria-label={t("commentAddRef")}>
          {refs.map((ref) => {
            const exists = isEntityRefLive(ref, attachmentsById, artifactsById, acceptanceKeySet, runIdSet);
            const prefix = refKindLabel(t, ref.kind);
            if (!exists) {
              const missingTag = ref.kind === "criterion" ? t("commentRefChanged") : t("commentRefDeleted");
              return (
                <span
                  key={`${ref.kind}:${ref.id}`}
                  className="comment-ref-item comment-ref-missing"
                  data-ref-kind={ref.kind}
                  data-missing="true"
                >
                  <span className="comment-ref-prefix">{prefix}</span>
                  <span className="comment-ref-label">{ref.label}</span>
                  <span className="comment-ref-status">({missingTag})</span>
                </span>
              );
            }
            if (!onNavigateEntity) {
              return (
                <span key={`${ref.kind}:${ref.id}`} className="comment-ref-item" data-ref-kind={ref.kind}>
                  <span className="comment-ref-prefix">{prefix}</span>
                  <span className="comment-ref-label">{ref.label}</span>
                </span>
              );
            }
            return (
              <button
                key={`${ref.kind}:${ref.id}`}
                type="button"
                className="comment-ref-item"
                data-ref-kind={ref.kind}
                onClick={() => onNavigateEntity(ref)}
              >
                <span className="comment-ref-prefix">{prefix}</span>
                <span className="comment-ref-label">{ref.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

function groupAnnotationsByAttachment(annotations: readonly CommentImageAnnotationDto[]) {
  const map = new Map<string, CommentImageAnnotationDto[]>();
  for (const item of annotations) {
    const list = map.get(item.attachmentId);
    if (list) list.push(item);
    else map.set(item.attachmentId, [item]);
  }
  return [...map.entries()].map(([attachmentId, items]) => ({ attachmentId, items }));
}

function isEntityRefLive(
  ref: CommentEntityRefDto,
  attachmentsById: ReadonlyMap<string, AttachmentDto>,
  artifactsById: ReadonlyMap<string, ArtifactDto>,
  acceptanceKeySet: ReadonlySet<string>,
  runIdSet: ReadonlySet<string>,
): boolean {
  switch (ref.kind) {
    case "criterion": return acceptanceKeySet.has(ref.id);
    case "stage_run": return runIdSet.has(ref.id);
    case "artifact": return artifactsById.has(ref.id);
    case "attachment": return attachmentsById.has(ref.id);
  }
}

export function buildAnnotationStatsByAttachment(comments: readonly CommentDto[]): Map<string, AttachmentAnnotationStats> {
  const stats = new Map<string, AttachmentAnnotationStats>();
  for (const comment of comments) {
    const isOpen = comment.status === "open";
    for (const annotation of comment.imageAnnotations ?? []) {
      const current = stats.get(annotation.attachmentId) ?? { total: 0, open: 0 };
      current.total += 1;
      if (isOpen) current.open += 1;
      stats.set(annotation.attachmentId, current);
    }
  }
  return stats;
}

export type RefLookupInputs = {
  acceptanceItems?: readonly AcceptanceChecklistItemDto[];
  runs?: readonly Pick<StageRunDto, "id">[];
};
