import type { Hono } from "hono";
import { type CommentMention } from "@shared/types.js";
import { commentMentionLabel } from "@shared/comment-mentions.js";
import { newId } from "../../crypto.js";
import { notifyCommentStages, pendingCommentReceipt } from "../../domain/comment-notification.js";
import { assertTaskNotClosed } from "../../domain/task-closure.js";
import type { WorkflowEngine } from "../../domain/workflow.js";
import { HttpError } from "../../errors.js";
import { publishComment } from "../../events/bus.js";
import { text } from "../../http/validate.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { presentComment } from "../../present.js";
import type { CommentRow } from "../../store/collaboration.js";
import type { DeskStore } from "../../store/index.js";
import { readStrictBody, requireHuman, requireTask, type AppEnv } from "./context.js";

function readCommentMentions(value: unknown, body: string, labels: Map<string, string>): CommentMention[] | undefined {
  if (value === undefined) return undefined; // Legacy clients submit stage IDs without rendering metadata.
  const invalid = () => new HttpError(400, "invalid_comment_mentions", "阶段提及与评论正文或通知目标不一致。", undefined,
    "Stage mentions must match the comment text and notification targets.");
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

export function mountHumanCommentsApi(app: Hono<AppEnv>, opts: { store: DeskStore; bridge: PaseoBridge; engine: WorkflowEngine }): void {
  app.post("/api/tasks/:id/comments", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const taskId = c.req.param("id");
    const commentBody = text(body.body, "评论", 1, 20000);
    const rawTargets = body.notifyStageIds ?? [];
    if (body.notifyStageId !== undefined || !Array.isArray(rawTargets) || rawTargets.length > 30) {
      throw new HttpError(400, "invalid_notify_stage", "通知目标必须是至多 30 个阶段 ID 的列表。", undefined, "Notification targets must be a list of up to 30 stage IDs.");
    }
    const notifyStageIds = [...new Set(rawTargets.map((id) => text(id, "通知阶段", 1, 120)))];
    const submissionId = body.submissionId == null ? undefined : text(body.submissionId, "提交 ID", 1, 120);
    const { task, row, stages, replay } = opts.store.transaction(() => {
      const task = requireTask(opts.store, taskId);
      // Replaying a saved submission only reads its receipt, even if a target is no longer writable.
      if (submissionId) {
        const existing = opts.store.collaboration.getCommentBySubmission(task.id, submissionId);
        if (existing) return { task, row: existing, stages: [], replay: true };
      }
      assertTaskNotClosed(task);
      const stages = notifyStageIds.map((id) => {
        const stage = opts.store.workflow.getTaskStage(id);
        if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || stage.archived_at !== null) {
          throw new HttpError(400, "invalid_notify_stage", "请选择本任务的 Agent 阶段。", undefined, "Select an Agent stage on this task.");
        }
        return stage;
      });
      const mentions = readCommentMentions(body.mentions, commentBody, new Map(stages.map((stage) => [stage.id, commentMentionLabel(stage)])));
      const row: CommentRow = {
        id: newId("cmt"), task_id: task.id, stage_run_id: null, actor_type: "human", actor_name: actor.name,
        body: commentBody, created_at: new Date().toISOString(),
        // Reserve the submission before any network call. An interrupted process must not retry it.
        notification_json: stages.length ? JSON.stringify(stages.map(pendingCommentReceipt)) : null,
        mentions_json: mentions?.length ? JSON.stringify(mentions) : null,
      };
      opts.store.collaboration.insertComment(row, submissionId);
      return { task, row, stages, replay: false };
    });
    if (replay) return c.json({ comment: presentComment(row) }, 200);
    publishComment(row);
    const notifications = stages.length ? await notifyCommentStages(opts, task, row, stages) : undefined;
    return c.json({ comment: { ...presentComment(row), ...(notifications && { notifications }) } }, 201);
  });

  app.delete("/api/tasks/:id/comments/:commentId", (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const comment = opts.store.collaboration.getComment(c.req.param("commentId"));
    if (!comment || comment.task_id !== task.id) throw new HttpError(404, "not_found", "评论不存在。");
    opts.store.collaboration.deleteComment(comment.id);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/comments/:commentId", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const next = text(body.body, "评论", 1, 20000);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const updated = opts.store.collaboration.updateTaskComment(task.id, c.req.param("commentId"), next, {
      id: newId("act"),
      task_id: task.id,
      actor_type: "human",
      actor_name: actor.name,
      kind: "comment_updated",
      body: "更新了评论。",
      created_at: new Date().toISOString(),
    });
    if (!updated) throw new HttpError(404, "not_found", "评论不存在。");
    return c.json({ comment: presentComment(updated) });
  });
}