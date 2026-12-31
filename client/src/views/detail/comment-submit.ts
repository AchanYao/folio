import type { MutableRefObject } from "react";
import type {
  AttachmentDto,
  CommentDto,
  CommentEntityRefDto,
  CommentMention,
} from "@shared/dto/collaboration";
import type { CommentKind } from "@shared/vocab";
import { ApiError, api } from "@/lib/api";
import { errorText } from "@/lib/labels";
import type { DisplayText } from "@/lib/messages";
import type { PendingUploadDraft } from "./comment-composer-extras";

export type CommentSubmissionPayload = {
  body: string;
  notifyStageIds?: string[];
  mentions?: CommentMention[];
  kind?: CommentKind;
  parentCommentId?: string;
  targetItemId?: string;
  attachmentIds?: string[];
  artifactIds?: string[];
  refs?: Array<{ kind: CommentEntityRefDto["kind"]; id: string }>;
  submissionId: string;
  stageChat?: { expectedRunId: string; mode: "work_turn" };
};

export type SubmitCommentDraftParams = {
  taskId: string;
  body: string;
  mentions: CommentMention[];
  intent: CommentKind;
  followTarget: { commentId: string; itemId: string | null } | null;
  pendingUploads: PendingUploadDraft[];
  selectedAttachmentIds: string[];
  selectedArtifactIds: string[];
  selectedRefs: CommentEntityRefDto[];
  wasFollowing: boolean;
  submission: MutableRefObject<{ payload: string; id: string } | null>;
  stageChat?: { expectedRunId: string; mode: "work_turn" };
  onPendingUploads: (next: PendingUploadDraft[]) => void;
  onClear: () => void;
  onReveal: (commentId: string | null) => void;
  onPosted: (comment: CommentDto) => void;
  onUnconfirmed?: (input: { submissionId: string; runId: string; text: string }) => void;
  onError: (error: DisplayText) => void;
};

function newSubmissionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Posts a Folio comment, uploading pending media first and reusing one submissionId per identical
 * intent so a retried click never duplicates the comment.
 */
export async function submitCommentDraft({
  taskId, body, mentions, intent, followTarget, pendingUploads, selectedAttachmentIds, selectedArtifactIds, selectedRefs,
  wasFollowing, submission, stageChat, onPendingUploads, onClear, onReveal, onPosted, onUnconfirmed, onError,
}: SubmitCommentDraftParams): Promise<boolean> {
  let postedSubmissionId: string | null = null;
  try {
    const uploadedIds: string[] = [];
    let workingDrafts = [...pendingUploads];
    for (let index = 0; index < workingDrafts.length; index += 1) {
      const draft = workingDrafts[index]!;
      if (draft.uploadedAttachmentId) {
        uploadedIds.push(draft.uploadedAttachmentId);
        continue;
      }
      const formData = new FormData();
      formData.set("file", draft.file);
      const uploaded = await api.upload<{ attachment: AttachmentDto }>(`/api/tasks/${taskId}/attachments`, formData);
      const attachmentId = uploaded.attachment.id;
      uploadedIds.push(attachmentId);
      workingDrafts = workingDrafts.map((item, itemIndex) => (
        itemIndex === index ? { ...item, uploadedAttachmentId: attachmentId } : item
      ));
      onPendingUploads(workingDrafts);
    }

    const attachmentIds = [...new Set([...selectedAttachmentIds, ...uploadedIds])];
    const artifactIds = [...new Set(selectedArtifactIds)];
    const refs = selectedRefs.map((ref) => ({ kind: ref.kind, id: ref.id }));
    const notifyStageIds = [...new Set(mentions.map((mention) => mention.stageId))];
    const payload: Omit<CommentSubmissionPayload, "submissionId"> = {
      body,
      ...(mentions.length && !stageChat ? { notifyStageIds, mentions } : {}),
      ...(intent !== "note" || followTarget ? { kind: intent } : {}),
      ...(followTarget ? { parentCommentId: followTarget.commentId } : {}),
      ...(followTarget?.itemId ? { targetItemId: followTarget.itemId } : {}),
      ...(attachmentIds.length ? { attachmentIds } : {}),
      ...(artifactIds.length ? { artifactIds } : {}),
      ...(refs.length ? { refs } : {}),
      ...(stageChat ? { stageChat } : {}),
    };
    const signature = JSON.stringify(payload);
    let record = submission.current;
    if (!record || record.payload !== signature) {
      record = submission.current = { payload: signature, id: newSubmissionId() };
    }
    postedSubmissionId = record.id;
    const result = await api.request<{ comment: CommentDto }>(`/api/tasks/${taskId}/comments`, {
      method: "POST", body: JSON.stringify({ ...payload, submissionId: record.id }),
    });
    if (stageChat && !result.comment?.id) throw new Error("Unconfirmed comment response");
    onClear();
    submission.current = null;
    onReveal(wasFollowing ? null : result.comment?.id ?? null);
    onPosted(result.comment);
    return true;
  } catch (err) {
    if (stageChat && postedSubmissionId && onUnconfirmed && (!(err instanceof ApiError) || err.status >= 500)) {
      onUnconfirmed({ submissionId: postedSubmissionId, runId: stageChat.expectedRunId, text: body });
      onClear();
      return false;
    }
    onError(errorText(err));
    return false;
  }
}
