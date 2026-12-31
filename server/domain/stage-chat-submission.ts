import { canonicalJson } from "@shared/canonical-json.js";
import type { StageChatCommentInput } from "@shared/dto/stage-chat.js";
import { hashToken } from "../crypto.js";
import { httpError } from "../errors.js";
import type { CommentRow, StoredCommentNotification } from "../store/collaboration.js";

export function parseStageChatCommentInput(value: unknown, notifyStageIds: readonly string[], submissionId: string | undefined): StageChatCommentInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "stage_chat.comment_conflict");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "expectedRunId" && key !== "mode") {
      throw httpError(400, "bad_field", "stage_chat.comment_conflict");
    }
  }
  if (record.mode !== "work_turn" || typeof record.expectedRunId !== "string") {
    throw httpError(400, "bad_field", "stage_chat.comment_conflict");
  }
  const expectedRunId = record.expectedRunId.trim();
  if (!expectedRunId || expectedRunId.length > 120) {
    throw httpError(400, "bad_field", "stage_chat.comment_conflict");
  }
  if (notifyStageIds.length > 0 || !submissionId) {
    throw httpError(400, "bad_field", "stage_chat.comment_conflict");
  }
  return { expectedRunId, mode: "work_turn" };
}

export function stageChatSubmissionDigest(body: Record<string, unknown>, text: string, stageChat: StageChatCommentInput) {
  return hashToken(canonicalJson({ ...body, body: text, stageChat, notifyStageIds: [] }));
}

export function assertStageChatReplay(existing: CommentRow, submittedDigest: string | null): void {
  const receipts = existing.notification_json ? JSON.parse(existing.notification_json) as StoredCommentNotification[] : [];
  const storedDigest = receipts[0]?.submissionDigest ?? null;
  if (storedDigest !== submittedDigest) throw httpError(409, "stage_chat.submission_conflict", "stage_chat.submission_conflict");
}
