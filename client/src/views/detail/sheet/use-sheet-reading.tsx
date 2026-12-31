import { useCallback, useMemo, useRef, useState } from "react";
import type { ArtifactDto, AttachmentDto, CommentEntityRefDto } from "@shared/dto/collaboration";
import type { LightboxOpenRequest } from "../attachment-media";
import type { FileLinkFallbackReason, OpenFileLinkHandler } from "@/features/workspace-tools/use-workspace-tools-controller";
import type { FileLinkInfo } from "./renderers/file-link";
import type { InlineImageOpenTarget } from "./renderers/inline-image";
import type { SheetEntryActions } from "./sheet-chat-entry";
import { SheetFilePreviewDialog } from "./sheet-file-preview-dialog";
import { SheetFindBar, useSheetFind } from "./sheet-find";
import { SheetImageLightbox } from "./sheet-image-lightbox";
import { formatMarkdownQuote } from "./sheet-turn-actions";

export function useSheetReading({
  enabled,
  readOnly,
  attachments,
  artifacts,
  contentVersion,
  onOpenLightbox,
  onOpenHtmlPreview,
  onNavigateEntity,
  onAppendQuote,
  onSendToSideChat,
  onOpenWorkspaceFile,
}: {
  enabled: boolean;
  readOnly: boolean;
  attachments: readonly AttachmentDto[];
  artifacts: readonly ArtifactDto[];
  contentVersion: unknown;
  onOpenLightbox?: (request: LightboxOpenRequest) => void;
  onOpenHtmlPreview?: (attachmentId: string) => void;
  onNavigateEntity?: (ref: CommentEntityRefDto) => void;
  onAppendQuote: (quotedText: string) => void;
  onSendToSideChat?: (rawText: string) => void;
  onOpenWorkspaceFile?: OpenFileLinkHandler;
}) {
  const rootRef = useRef<HTMLFieldSetElement | null>(null);
  const [filePreview, setFilePreview] = useState<{ info: FileLinkInfo; fallbackReason: FileLinkFallbackReason | null } | null>(null);
  const [inlineImage, setInlineImage] = useState<InlineImageOpenTarget | null>(null);

  const find = useSheetFind({
    enabled,
    containerRef: rootRef,
    contentVersion,
  });

  const handleOpenInlineImage = useCallback((target: InlineImageOpenTarget) => {
    if (target.attachmentId && onOpenLightbox && attachments.some((item) => item.id === target.attachmentId)) {
      onOpenLightbox({
        attachmentId: target.attachmentId,
        sourceCommentId: null,
        focusCommentId: null,
        focusAnnotationId: null,
      });
      return;
    }
    setInlineImage(target);
  }, [attachments, onOpenLightbox]);

  const handleQuote = useCallback((rawText: string) => {
    const quoted = formatMarkdownQuote(rawText);
    if (quoted) onAppendQuote(quoted);
  }, [onAppendQuote]);

  const handleOpenFileLink = useCallback((info: FileLinkInfo) => {
    if (onOpenWorkspaceFile) {
      onOpenWorkspaceFile(info, (reason) => setFilePreview({ info, fallbackReason: reason }));
      return;
    }
    setFilePreview({ info, fallbackReason: null });
  }, [onOpenWorkspaceFile]);

  const entryActions = useMemo<SheetEntryActions>(() => ({
    readOnly,
    onQuote: readOnly ? undefined : handleQuote,
    onSendToSideChat,
    onOpenFileLink: handleOpenFileLink,
    onOpenInlineImage: handleOpenInlineImage,
  }), [readOnly, handleQuote, onSendToSideChat, handleOpenFileLink, handleOpenInlineImage]);

  const findBar = enabled ? <SheetFindBar controller={find} /> : null;

  const overlays = (
    <>
      {filePreview ? (
        <SheetFilePreviewDialog
          info={filePreview.info}
          fallbackReason={filePreview.fallbackReason}
          attachments={attachments}
          artifacts={artifacts}
          onClose={() => setFilePreview(null)}
          onOpenAttachment={(attachment) => {
            if (attachment.mimeType === "text/html" && onOpenHtmlPreview) {
              onOpenHtmlPreview(attachment.id);
            } else if (attachment.mimeType.startsWith("image/") && onOpenLightbox) {
              onOpenLightbox({
                attachmentId: attachment.id,
                sourceCommentId: null,
                focusCommentId: null,
                focusAnnotationId: null,
              });
            } else {
              onNavigateEntity?.({ kind: "attachment", id: attachment.id, label: attachment.filename });
            }
          }}
          onLocateArtifact={(artifact) => {
            onNavigateEntity?.({ kind: "artifact", id: artifact.id, label: artifact.label });
          }}
        />
      ) : null}
      {inlineImage ? (
        <SheetImageLightbox target={inlineImage} onClose={() => setInlineImage(null)} />
      ) : null}
    </>
  );

  return { rootRef, find, findBar, entryActions, overlays };
}
