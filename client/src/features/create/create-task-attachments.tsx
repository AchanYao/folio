import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { normalizeClipboardFilename } from "@/lib/clipboard-files";
import { MAX_ATTACHMENT_BYTES, formatBytes } from "@/lib/labels";
import { useTranslator } from "@/lib/language";
import { message, type DisplayText } from "@/lib/messages";
import { isImageMime, normalizeMimeType } from "@/views/detail/attachment-media";

export const CREATE_TASK_ATTACHMENTS_MAX = 20;

export type CreateTaskPendingUpload = {
  localId: string;
  file: File;
  previewUrl: string | null;
  uploadedAttachmentId: string | null;
};

function revokeDraftUrls(drafts: readonly CreateTaskPendingUpload[]): void {
  for (const draft of drafts) {
    if (draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
  }
}

export function useCreateTaskAttachments() {
  const [pendingUploads, setPendingUploads] = useState<CreateTaskPendingUpload[]>([]);
  const draftsRef = useRef<CreateTaskPendingUpload[]>([]);
  const nextLocalSeq = useRef(1);
  const nextFallbackNameSeq = useRef(1);

  const commit = useCallback((next: CreateTaskPendingUpload[]) => {
    draftsRef.current = next;
    setPendingUploads(next);
  }, []);

  const addFiles = useCallback((rawFiles: readonly File[]): DisplayText | null => {
    if (rawFiles.length === 0) return null;
    const additions: CreateTaskPendingUpload[] = [];
    let remaining = CREATE_TASK_ATTACHMENTS_MAX - draftsRef.current.length;
    let issue: DisplayText | null = null;

    for (const rawFile of rawFiles) {
      const normalized = normalizeClipboardFilename(rawFile, nextFallbackNameSeq.current);
      if (normalized.usedFallback) nextFallbackNameSeq.current += 1;
      const file = normalized.file;
      if (file.size > MAX_ATTACHMENT_BYTES) {
        issue = message("fileTooLarge", file.name);
        continue;
      }
      if (remaining <= 0) {
        issue = message("createTaskAttachmentsCapReached", CREATE_TASK_ATTACHMENTS_MAX);
        break;
      }
      remaining -= 1;
      const previewUrl = isImageMime(normalizeMimeType(file.type)) ? URL.createObjectURL(file) : null;
      additions.push({
        localId: `create-pending-${nextLocalSeq.current++}`,
        file,
        previewUrl,
        uploadedAttachmentId: null,
      });
    }

    if (additions.length > 0) {
      commit([...draftsRef.current, ...additions]);
    }
    return issue;
  }, [commit]);

  const remove = useCallback((localId: string) => {
    const current = draftsRef.current;
    const target = current.find((item) => item.localId === localId);
    if (!target || target.uploadedAttachmentId) return;
    if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
    commit(current.filter((item) => item.localId !== localId));
  }, [commit]);

  const markUploaded = useCallback((localId: string, attachmentId: string) => {
    const current = draftsRef.current;
    const next = current.map((item) => (
      item.localId === localId ? { ...item, uploadedAttachmentId: attachmentId } : item
    ));
    commit(next);
  }, [commit]);

  const clear = useCallback(() => {
    if (draftsRef.current.length > 0) {
      revokeDraftUrls(draftsRef.current);
    }
    nextFallbackNameSeq.current = 1;
    if (draftsRef.current.length > 0) {
      commit([]);
    }
  }, [commit]);

  useEffect(() => () => {
    revokeDraftUrls(draftsRef.current);
    draftsRef.current = [];
  }, []);

  return {
    pendingUploads,
    draftsRef,
    hasPendingUploads: pendingUploads.some((item) => !item.uploadedAttachmentId),
    addFiles,
    remove,
    markUploaded,
    clear,
  };
}

export function CreateTaskAttachmentDraftBar({
  pendingUploads,
  disabled = false,
  onRemove,
}: {
  pendingUploads: readonly CreateTaskPendingUpload[];
  disabled?: boolean;
  onRemove: (localId: string) => void;
}) {
  const t = useTranslator();
  if (pendingUploads.length === 0) return null;

  return (
    <div className="comment-draft-bar create-task-draft-bar">
      {pendingUploads.map((item) => (
        <span
          key={item.localId}
          className="comment-draft-pill"
          data-kind="upload"
          data-uploaded={item.uploadedAttachmentId ? "true" : undefined}
        >
          {item.previewUrl ? (
            <img className="comment-draft-thumb" src={item.previewUrl} alt="" />
          ) : (
            <FileText size={13} aria-hidden="true" />
          )}
          <span className="comment-draft-label" title={item.file.name}>{item.file.name}</span>
          <span className="tiny">{formatBytes(item.file.size)}</span>
          <Badge tone={item.uploadedAttachmentId ? "success" : "neutral"}>
            {item.uploadedAttachmentId ? t("commentUploadedReady") : t("commentPendingUpload")}
          </Badge>
          {item.uploadedAttachmentId ? null : (
            <button
              type="button"
              className="comment-draft-remove"
              disabled={disabled}
              aria-label={t("commentRemoveDraftItem", item.file.name)}
              onClick={() => onRemove(item.localId)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
