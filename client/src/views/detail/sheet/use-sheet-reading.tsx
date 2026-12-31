import { useCallback, useMemo, useRef, useState } from "react";
import type { ArtifactDto, AttachmentDto, CommentEntityRefDto } from "@shared/dto/collaboration";
import type { LightboxOpenRequest } from "../attachment-media";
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
}) {
  const rootRef = useRef<HTMLFieldSetElement | null>(null);
  const [filePreview, setFilePreview] = useState<FileLinkInfo | null>(null);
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

  const entryActions = useMemo<SheetEntryActions>(() => ({
    readOnly,
    onQuote: readOnly ? undefined : handleQuote,
    onSendToSideChat,
    onOpenFileLink: setFilePreview,
    onOpenInlineImage: handleOpenInlineImage,
  }), [readOnly, handleQuote, onSendToSideChat, handleOpenInlineImage]);

  const findBar = enabled ? <SheetFindBar controller={find} /> : null;

  const overlays = (
    <>
      {filePreview ? (
        <SheetFilePreviewDialog
          info={filePreview}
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
