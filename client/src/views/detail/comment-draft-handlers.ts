import type { ClipboardEvent, DragEvent, MutableRefObject } from "react";
import type { CommentEntityRefDto } from "@shared/dto/collaboration";
import { COMMENT_ARTIFACTS_MAX, COMMENT_ATTACHMENTS_MAX, COMMENT_REFS_MAX } from "@shared/comment-semantics";
import { MAX_ATTACHMENT_BYTES } from "@/lib/labels";
import { message, type DisplayText } from "@/lib/messages";
import { isImageMime } from "./attachment-media";
import type { PendingUploadDraft } from "./comment-composer-extras";

export type CommentDraftHandlersInput = {
  readOnly: boolean;
  pending: boolean;
  filesMaxBytes: number;
  selectedAttachmentIds: string[];
  pendingUploads: PendingUploadDraft[];
  selectedArtifactIds: string[];
  selectedRefs: CommentEntityRefDto[];
  nextUploadSeq: MutableRefObject<number>;
  setError: (error: DisplayText | null) => void;
  setPendingUploads: (next: PendingUploadDraft[] | ((current: PendingUploadDraft[]) => PendingUploadDraft[])) => void;
  setSelectedAttachmentIds: (next: string[] | ((current: string[]) => string[])) => void;
  setSelectedArtifactIds: (next: string[] | ((current: string[]) => string[])) => void;
  setSelectedRefs: (next: CommentEntityRefDto[] | ((current: CommentEntityRefDto[]) => CommentEntityRefDto[])) => void;
  setComposerDragging: (dragging: boolean) => void;
};

export function createCommentDraftHandlers(input: CommentDraftHandlersInput) {
  const {
    readOnly, pending, selectedAttachmentIds, pendingUploads, selectedArtifactIds, selectedRefs, nextUploadSeq,
    setError, setPendingUploads, setSelectedAttachmentIds, setSelectedArtifactIds, setSelectedRefs, setComposerDragging,
  } = input;
  const filesMaxBytes = input.filesMaxBytes || MAX_ATTACHMENT_BYTES;

  function addPendingFiles(files: File[]) {
    if (readOnly || pending || files.length === 0) return;
    setError(null);
    const additions: PendingUploadDraft[] = [];
    let remaining = COMMENT_ATTACHMENTS_MAX - selectedAttachmentIds.length - pendingUploads.length;
    for (const file of files) {
      if (file.size > filesMaxBytes) {
        setError(message("fileTooLarge", file.name));
        continue;
      }
      if (remaining <= 0) {
        setError(message("commentAttachmentsCapReached", COMMENT_ATTACHMENTS_MAX));
        break;
      }
      remaining -= 1;
      const previewUrl = isImageMime(file.type) ? URL.createObjectURL(file) : null;
      additions.push({ localId: `pending-${nextUploadSeq.current++}`, file, previewUrl, uploadedAttachmentId: null });
    }
    if (additions.length) setPendingUploads((current) => [...current, ...additions]);
  }

  function removePendingUpload(localId: string) {
    setError(null);
    setPendingUploads((current) => {
      const target = current.find((item) => item.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return current.filter((item) => item.localId !== localId);
    });
  }

  function toggleExistingAttachment(id: string) {
    setError(null);
    if (selectedAttachmentIds.includes(id)) {
      setSelectedAttachmentIds((current) => current.filter((item) => item !== id));
      return;
    }
    if (selectedAttachmentIds.length + pendingUploads.length >= COMMENT_ATTACHMENTS_MAX) {
      setError(message("commentAttachmentsCapReached", COMMENT_ATTACHMENTS_MAX));
      return;
    }
    setSelectedAttachmentIds((current) => (current.includes(id) ? current : [...current, id]));
  }

  function toggleExistingArtifact(id: string) {
    setError(null);
    if (selectedArtifactIds.includes(id)) {
      setSelectedArtifactIds((current) => current.filter((item) => item !== id));
      return;
    }
    if (selectedArtifactIds.length >= COMMENT_ARTIFACTS_MAX) {
      setError(message("commentArtifactsCapReached", COMMENT_ARTIFACTS_MAX));
      return;
    }
    setSelectedArtifactIds((current) => (current.includes(id) ? current : [...current, id]));
  }

  function toggleEntityRef(ref: CommentEntityRefDto) {
    setError(null);
    const exists = selectedRefs.some((item) => item.kind === ref.kind && item.id === ref.id);
    if (exists) {
      setSelectedRefs((current) => current.filter((item) => !(item.kind === ref.kind && item.id === ref.id)));
      return;
    }
    if (selectedRefs.length >= COMMENT_REFS_MAX) {
      setError(message("commentRefsCapReached", COMMENT_REFS_MAX));
      return;
    }
    setSelectedRefs((current) => (
      current.some((item) => item.kind === ref.kind && item.id === ref.id) ? current : [...current, ref]
    ));
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (readOnly || pending) return;
    const files: File[] = [];
    if (event.clipboardData?.files?.length) {
      files.push(...Array.from(event.clipboardData.files));
    } else if (event.clipboardData?.items?.length) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    addPendingFiles(files);
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (readOnly || pending || !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    setComposerDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setComposerDragging(false);
  }

  function handleComposerDrop(event: DragEvent<HTMLFormElement>) {
    setComposerDragging(false);
    if (readOnly || pending) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    addPendingFiles(files);
  }

  return {
    addPendingFiles, removePendingUpload, toggleExistingAttachment, toggleExistingArtifact, toggleEntityRef,
    handleComposerPaste, handleDragOver, handleDragLeave, handleComposerDrop,
  };
}
