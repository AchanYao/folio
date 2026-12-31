import type { Hono } from "hono";
import type { CommentMention } from "@shared/dto/collaboration.js";
import { commentMentionLabel } from "@shared/comment-mentions.js";
import { COMMENT_BODY_MAX } from "@shared/comment-semantics.js";
import { planCommentNotifications, planWorkTurnNotification, scheduleCommentNotifications } from "../../domain/comment-notification.js";
import {
  admitStageChatRun,
  httpErrorForAdmissionFailure,
  type AdmittedStageChat,
} from "../../domain/stage-chat-admission.js";
import { assertStageChatReplay, parseStageChatCommentInput, stageChatSubmissionDigest } from "../../domain/stage-chat-submission.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { httpError } from "../../errors.js";
import { publishComment } from "../../events/bus.js";
import { text } from "../../http/validate.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { readRedactor } from "../../read-redact.js";
import { presentComment } from "../present.js";
import type { FolioStore } from "../../store/index.js";
import { readStrictBody, requireHuman, requireTask, type AppEnv } from "./context.js";
import { createTaskComment as createCommentService, updateTaskComment as updateCommentService } from "../../domain/comments.js";

function readCommentMentions(value: unknown, body: string, labels: Map<string, string>): CommentMention[] | undefined {
  if (value === undefined) return undefined; // Legacy clients submit stage IDs without rendering metadata.
  const invalid = () => httpError(400, "invalid_comment_mentions", "comment.mentions_mismatch");
  if (!Array.isArray(value) || value.length > 30) throw invalid();
  const mentions: CommentMention[] = [];
  const represented = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid();
    const { stageId, label, start, end } = item as Record<string, unknown>;
    if (typeof stageId !== "string" || typeof label !== "string" || labels.get(stageId) !== label
      || typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end)
      || start < 0 || end <= start || end > body.length || body.slice(start, end) !== label) throw invalid();
    mentions.push({ stageId, label, start, end });
    represented.add(stageId);
  }
  mentions.sort((left, right) => left.start - right.start);
  if (represented.size !== labels.size || mentions.some((mention, index) => index > 0 && mention.start < mentions[index - 1]!.end)) throw invalid();
  return mentions;
}

export function mountHumanCommentsApi(app: Hono<AppEnv>, opts: { store: FolioStore; bridge: PaseoBridge; engine: WorkflowEngine }): void {
  app.post("/api/tasks/:id/comments", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const taskId = c.req.param("id");
    const commentBody = text(body.body, "评论", 1, COMMENT_BODY_MAX);
    const rawTargets = body.notifyStageIds ?? [];
    if (body.notifyStageId !== undefined || !Array.isArray(rawTargets) || rawTargets.length > 30) {
      throw httpError(400, "invalid_notify_stage", "comment.notify_targets");
    }
    const notifyStageIds = [...new Set(rawTargets.map((id) => text(id, "通知阶段", 1, 120)))];
    const submissionId = body.submissionId == null ? undefined : text(body.submissionId, "提交 ID", 1, 120);
    const stageChat = body.stageChat === undefined ? undefined : parseStageChatCommentInput(body.stageChat, notifyStageIds, submissionId);
    const digest = stageChat ? stageChatSubmissionDigest({ ...body, submissionId }, commentBody, stageChat) : null;
    const { task, row, plan, replay } = opts.store.transaction(() => {
      const task = requireTask(opts.store, taskId);
      // Replaying a saved submission only reads its receipt, even if a target is no longer writable.
      if (submissionId) {
        const existing = opts.store.collaboration.getCommentBySubmission(task.id, submissionId);
        if (existing) {
          assertStageChatReplay(existing, digest);
          return { task, row: existing, plan: null, replay: true };
        }
      }
      let admittedChat: AdmittedStageChat | null = null;
      if (stageChat) {
        const admitted = admitStageChatRun(opts, task, stageChat.expectedRunId);
        if (!admitted.ok) throw httpErrorForAdmissionFailure(admitted.reason);
        admittedChat = admitted.value;
      } else assertTaskNotClosed(task);
      const stages = notifyStageIds.map((id) => {
        const stage = opts.store.workflow.getTaskStage(id);
        if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || stage.archived_at !== null) {
          throw httpError(400, "invalid_notify_stage", "comment.notify_stage");
        }
        return stage;
      });
      const mentions = readCommentMentions(body.mentions, commentBody, new Map(stages.map((stage) => [stage.id, commentMentionLabel(stage)])));
      const created = createCommentService(opts.store, task.id, { kind: "human", name: actor.name }, {
        ...body, body: commentBody, ...(mentions === undefined ? {} : { mentions }),
      }, { notifySubmissionId: submissionId });
      const row = created.row;
      const plan = admittedChat ? planWorkTurnNotification(admittedChat, row, digest!)
        : stages.length ? planCommentNotifications(opts, task, stages) : null;
      if (plan || mentions?.length) {
        opts.store.collaboration.updateCommentSemantics(task.id, row.id, {
          notification_json: plan ? JSON.stringify(plan.receipts) : null,
          mentions_json: mentions?.length ? JSON.stringify(mentions) : null,
        });
      }
      return { task, row: opts.store.collaboration.getComment(row.id) ?? row, plan, replay: created.replay };
    });
    const redactor = readRedactor(opts.store);
    if (replay) return c.json({ comment: presentComment(row, redactor, { includeChatDelivery: true }) }, 200);
    publishComment(row);
    if (plan) scheduleCommentNotifications(opts, task, row, plan);
    return c.json({ comment: presentComment(row, redactor, { includeChatDelivery: true }) }, 201);
  });

  app.delete("/api/tasks/:id/comments/:commentId", (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const comment = opts.store.collaboration.getComment(c.req.param("commentId"));
    if (!comment || comment.task_id !== task.id) throw httpError(404, "not_found", "comment.not_found");
    throw httpError(403, "forbidden", "comment.field_forbidden");
  });

  app.patch("/api/tasks/:id/comments/:commentId", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const updated = updateCommentService(opts.store, task.id, c.req.param("commentId"), { kind: "human", name: actor.name }, body);
    return c.json({ comment: presentComment(updated, readRedactor(opts.store), { includeChatDelivery: true }) });
  });
}