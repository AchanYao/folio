import { useRef } from "react";
import { FileText, Link2, Paperclip, Upload, X } from "lucide-react";
import type {
  AcceptanceChecklistItemDto,
  ArtifactDto,
  AttachmentDto,
  CommentEntityRefDto,
} from "@shared/dto/collaboration";
import type { StageRunDto, TaskStageDto } from "@shared/dto/workflow";
import {
  COMMENT_ARTIFACTS_MAX,
  COMMENT_ATTACHMENTS_MAX,
  COMMENT_REF_LABEL_MAX,
  COMMENT_REFS_MAX,
  truncateText,
} from "@shared/comment-semantics";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/labels";
import { useTranslator } from "@/lib/language";
import { refKindLabel } from "./comment-attachments-view";

export type PendingUploadDraft = {
  localId: string;
  file: File;
  previewUrl: string | null;
  uploadedAttachmentId: string | null;
};

export type ComposerTray = null | "media" | "refs";

export function ComposerDraftBar({
  pendingUploads,
  selectedAttachmentIds,
  selectedArtifactIds,
  selectedRefs,
  attachmentsById,
  artifactsById,
  onRemovePending,
  onRemoveAttachment,
  onRemoveArtifact,
  onRemoveRef,
}: {
  pendingUploads: readonly PendingUploadDraft[];
  selectedAttachmentIds: readonly string[];
  selectedArtifactIds: readonly string[];
  selectedRefs: readonly CommentEntityRefDto[];
  attachmentsById: ReadonlyMap<string, AttachmentDto>;
  artifactsById: ReadonlyMap<string, ArtifactDto>;
  onRemovePending: (localId: string) => void;
  onRemoveAttachment: (id: string) => void;
  onRemoveArtifact: (id: string) => void;
  onRemoveRef: (kind: CommentEntityRefDto["kind"], id: string) => void;
}) {
  const t = useTranslator();
  if (
    pendingUploads.length === 0
    && selectedAttachmentIds.length === 0
    && selectedArtifactIds.length === 0
    && selectedRefs.length === 0
  ) {
    return null;
  }

  return (
    <div className="comment-draft-bar">
      {pendingUploads.map((item) => (
        <span key={item.localId} className="comment-draft-pill" data-kind="upload" data-uploaded={item.uploadedAttachmentId ? "true" : undefined}>
          {item.previewUrl ? (
            <img className="comment-draft-thumb" src={item.previewUrl} alt="" />
          ) : (
            <FileText size={13} aria-hidden="true" />
          )}
          <span className="comment-draft-label">{item.file.name}</span>
          <span className="tiny">{formatBytes(item.file.size)}</span>
          <Badge tone={item.uploadedAttachmentId ? "success" : "neutral"}>
            {item.uploadedAttachmentId ? t("commentUploadedReady") : t("commentPendingUpload")}
          </Badge>
          <button
            type="button"
            className="comment-draft-remove"
            aria-label={t("commentRemoveDraftItem", item.file.name)}
            onClick={() => onRemovePending(item.localId)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}

      {selectedAttachmentIds.map((id) => {
        const attachment = attachmentsById.get(id);
        const label = attachment?.filename ?? id;
        return (
          <span key={`att:${id}`} className="comment-draft-pill" data-kind="attachment">
            <Paperclip size={12} aria-hidden="true" />
            <span className="comment-draft-label">{label}</span>
            <button
              type="button"
              className="comment-draft-remove"
              aria-label={t("commentRemoveDraftItem", label)}
              onClick={() => onRemoveAttachment(id)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        );
      })}

      {selectedArtifactIds.map((id) => {
        const artifact = artifactsById.get(id);
        const label = artifact?.label ?? id;
        return (
          <span key={`art:${id}`} className="comment-draft-pill" data-kind="artifact">
            <Link2 size={12} aria-hidden="true" />
            <span className="comment-draft-label">{label}</span>
            <button
              type="button"
              className="comment-draft-remove"
              aria-label={t("commentRemoveDraftItem", label)}
              onClick={() => onRemoveArtifact(id)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        );
      })}

      {selectedRefs.map((ref) => (
        <span key={`ref:${ref.kind}:${ref.id}`} className="comment-draft-pill" data-kind="ref">
          <span className="comment-ref-prefix">{refKindLabel(t, ref.kind)}</span>
          <span className="comment-draft-label">{ref.label}</span>
          <button
            type="button"
            className="comment-draft-remove"
            aria-label={t("commentRemoveDraftItem", ref.label)}
            onClick={() => onRemoveRef(ref.kind, ref.id)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
    </div>
  );
}

export function ComposerMediaTray({
  attachments,
  artifacts,
  selectedAttachmentIds,
  selectedArtifactIds,
  pendingCount,
  onPickFiles,
  onToggleAttachment,
  onToggleArtifact,
}: {
  attachments: readonly AttachmentDto[];
  artifacts: readonly ArtifactDto[];
  selectedAttachmentIds: readonly string[];
  selectedArtifactIds: readonly string[];
  pendingCount: number;
  onPickFiles: (files: File[]) => void;
  onToggleAttachment: (id: string) => void;
  onToggleArtifact: (id: string) => void;
}) {
  const t = useTranslator();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentSet = new Set(selectedAttachmentIds);
  const artifactSet = new Set(selectedArtifactIds);
  const attachmentCapHit = selectedAttachmentIds.length + pendingCount >= COMMENT_ATTACHMENTS_MAX;
  const artifactCapHit = selectedArtifactIds.length >= COMMENT_ARTIFACTS_MAX;

  return (
    <div className="comment-composer-tray" data-tray="media">
      <div className="comment-tray-upload-row">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="comment-tray-file-btn"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={13} aria-hidden="true" />
          <span>{t("commentChooseFiles")}</span>
        </Button>
        <input
          ref={fileInputRef}
          className="visually-hidden"
          type="file"
          multiple
          aria-label={t("commentChooseFiles")}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length) onPickFiles(files);
          }}
        />
        <span className="tiny">{t("commentPasteDropHint")}</span>
      </div>

      {attachments.length === 0 && artifacts.length === 0 ? (
        <p className="tiny">{t("commentNoExistingMedia")}</p>
      ) : (
        <div className="comment-tray-groups">
          {attachments.length > 0 ? (
            <div className="comment-tray-group">
              <p className="tiny comment-tray-heading">{t("commentExistingAttachments")}</p>
              <div className="comment-tray-options">
                {attachments.map((item) => {
                  const checked = attachmentSet.has(item.id);
                  return (
                    <label key={item.id} className="comment-tray-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && attachmentCapHit}
                        onChange={() => onToggleAttachment(item.id)}
                      />
                      <span className="comment-tray-option-label">{item.filename}</span>
                      <span className="tiny comment-tray-option-meta">{formatBytes(item.sizeBytes)}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}

          {artifacts.length > 0 ? (
            <div className="comment-tray-group">
              <p className="tiny comment-tray-heading">{t("commentExistingArtifacts")}</p>
              <div className="comment-tray-options">
                {artifacts.map((item) => {
                  const checked = artifactSet.has(item.id);
                  return (
                    <label key={item.id} className="comment-tray-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && artifactCapHit}
                        onChange={() => onToggleArtifact(item.id)}
                      />
                      <span className="comment-tray-option-label">{item.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function ComposerRefsTray({
  acceptanceItems,
  stages,
  archivedStages,
  runs,
  artifacts,
  attachments,
  selectedRefs,
  onToggleRef,
  onClose,
}: {
  acceptanceItems: readonly AcceptanceChecklistItemDto[];
  stages: readonly Pick<TaskStageDto, "id" | "name">[];
  archivedStages: readonly Pick<TaskStageDto, "id" | "name">[];
  runs: readonly (Pick<StageRunDto, "id" | "taskStageId"> & { attempt?: number })[];
  artifacts: readonly ArtifactDto[];
  attachments: readonly AttachmentDto[];
  selectedRefs: readonly CommentEntityRefDto[];
  onToggleRef: (ref: CommentEntityRefDto) => void;
  onClose: () => void;
}) {
  const t = useTranslator();
  const selectedKeys = new Set(selectedRefs.map((ref) => `${ref.kind}:${ref.id}`));
  const capHit = selectedRefs.length >= COMMENT_REFS_MAX;
  const stageNames = new Map([...stages, ...archivedStages].map((stage) => [stage.id, stage.name]));

  const rawGroups: Array<{ kind: CommentEntityRefDto["kind"]; items: CommentEntityRefDto[] }> = [
    {
      kind: "criterion",
      items: acceptanceItems.map((item) => ({
        kind: "criterion",
        id: item.itemKey,
        label: truncateText(`#${item.index} ${item.text}`, COMMENT_REF_LABEL_MAX),
      })),
    },
    {
      kind: "stage_run",
      items: [...runs].reverse().map((run) => ({
        kind: "stage_run",
        id: run.id,
        label: truncateText(`${stageNames.get(run.taskStageId) ?? run.taskStageId} #${run.attempt ?? 1}`, COMMENT_REF_LABEL_MAX),
      })),
    },
    {
      kind: "artifact",
      items: artifacts.map((artifact) => ({
        kind: "artifact",
        id: artifact.id,
        label: truncateText(artifact.label, COMMENT_REF_LABEL_MAX),
      })),
    },
    {
      kind: "attachment",
      items: attachments.map((attachment) => ({
        kind: "attachment",
        id: attachment.id,
        label: truncateText(attachment.filename, COMMENT_REF_LABEL_MAX),
      })),
    },
  ];
  const groups = rawGroups.filter((group) => group.items.length > 0);

  return (
    <div className="comment-composer-tray" data-tray="refs">
      <div className="comment-tray-head">
        <span className="tiny comment-tray-heading">{t("commentAddRefTitle")}</span>
        <Button type="button" size="sm" variant="ghost" onClick={onClose} aria-label={t("lightboxClose")}>
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
      {groups.length === 0 ? (
        <p className="tiny">{t("commentNoRefTargets")}</p>
      ) : (
        <div className="comment-tray-groups">
          {groups.map((group) => (
            <div key={group.kind} className="comment-tray-group">
              <p className="tiny comment-tray-heading">{refKindLabel(t, group.kind)}</p>
              <div className="comment-tray-options">
                {group.items.map((item) => {
                  const key = `${item.kind}:${item.id}`;
                  const checked = selectedKeys.has(key);
                  return (
                    <label key={key} className="comment-tray-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && capHit}
                        onChange={() => onToggleRef(item)}
                      />
                      <span className="comment-tray-option-label">{item.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
