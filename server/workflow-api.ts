import { rm } from "node:fs/promises";
import type { Context, Hono } from "hono";
import {
  FOLIO_LANGUAGE_HEADER,
  MAX_JSON_BYTES,
  type CommentMention,
  type LinkStageDto,
  type TaskLinkDto,
} from "@shared/types.js";
import { commentMentionLabel } from "@shared/comment-mentions.js";
import { isStageTimeoutSeconds } from "@shared/stage-timeout.js";
import { exportTemplateShare } from "@shared/template-share.js";
import { stringifyTemplateShare } from "@shared/template-yaml.js";
import { listTemplateAudits, templateAuditLimit } from "./admin-audit.js";
import { auditOriginOf, templateChangeAudit } from "./template-change.js";
import { decodeShareBody, wantsYaml } from "./template-document.js";
import { previewTemplateImport } from "./template-share-parse.js";
import { importPreviewResponse } from "./template-share-preview.js";
import { bindPortableStages } from "./template-stage-bind.js";
import { newId } from "./crypto.js";
import type { DeskStore } from "./store/index.js";
import type { WorkflowTemplateRow } from "./store/templates.js";
import type { TaskLinkRow, TaskRow } from "./store/tasks.js";
import type { CommentRow } from "./store/collaboration.js";
import { seedStandardWorkflowTemplate } from "./store/templates.js";
import { HttpError } from "./errors.js";
import { requiredRunId, text } from "./http/validate.js";
import { publishComment } from "./events/bus.js";
import { readExplained } from "./paseo/explain.js";
import { readBoundedBody, readJsonObject } from "./http-body.js";
import { requestLanguage } from "./i18n.js";
import { createOrReuseSetupTask } from "./domain/setup-task.js";
import type { WorkflowEngine } from "./domain/workflow.js";
import { blocksWouldCycle, isBlockSatisfied } from "./domain/workflow/rules.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "./domain/template-migration.js";
import { startTask } from "./domain/tasks/service.js";
import { deletedTemplateOrThrow, type TemplateDeleteAudit } from "./template-deletion.js";
import { applyTemplateTaskMigration, planTemplateTaskMigration } from "./domain/template-batch-migration.js";
import { drainTaskProjects } from "./domain/stage-slot.js";
import { assertTaskNotClosed } from "./domain/task-closure.js";
import { notifyCommentStages, pendingCommentReceipt } from "./domain/comment-notification.js";
import { isTaskLinkDuplicate, relationOf, unlockOf } from "./domain/task-links.js";
import {
  maxRejectsOf,
  parseCatalogConnectionId,
  parseStages,
  parseTaskStagePolicy,
  parseWorkflowFlag,
  rejectLimitPromptOf,
  shareParseDeps,
  templateNeedsCatalogConnection,
} from "./domain/templates/stages.js";
import type { PaseoBridge } from "./paseo/bridge.js";
import { presentTask } from "./present.js";
import {
  presentAttachment,
  presentComment,
  presentTaskStage,
  presentTaskLink,
  presentTemplate,
} from "./present.js";
import {
  drainPendingAttachmentDeletes,
  type AttachmentStorage,
} from "./storage/attachments.js";
import { parseStreamingUpload } from "./storage/multipart.js";
import { persistTaskAttachment, sendTaskAttachment, uploadFailure } from "./storage/task-attachments.js";

type Human = { kind: "human"; name: string };

function humanTemplateDeleteAudit(name: string): TemplateDeleteAudit {
  return { actorType: "human", actorName: name, actorTokenId: null, entry: "human_rest" };
}

// Drafts add local bindings and, when editing, stage IDs to the portable content.
const MAX_TEMPLATE_DRAFT_BYTES = 2 * MAX_JSON_BYTES;
const TEMPLATE_DRAFT_SIZE_ERROR = "模板草稿 JSON 不能超过 2 MiB。";

function linkStages(store: DeskStore, taskId: string): LinkStageDto[] {
  return store.workflow.listTaskStages(taskId).map(({ id, position, name }) => ({ id, position, name }));
}

export function presentHumanTaskLink(store: DeskStore, row: TaskLinkRow, taskId: string): TaskLinkDto {
  const link = presentTaskLink(store, row, taskId);
  if (row.relation === "blocks") {
    link.satisfied = isBlockSatisfied(store, row);
    link.sourceStages = linkStages(store, row.source_task_id);
  }
  return link;
}

export function mountWorkflowApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: { store: DeskStore; storage: AttachmentStorage; engine: WorkflowEngine; bridge: PaseoBridge },
  human: (c: Context<E>) => Human,
): void {
  app.get("/api/templates", (c) => {
    human(c);
    return c.json({ templates: opts.store.templates.listWorkflowTemplates().map((row) => presentTemplate(opts.store, row)) });
  });

  app.post("/api/templates/seed-defaults", (c) => {
    human(c);
    const seeded = seedStandardWorkflowTemplate(opts.store.templates);
    const row = opts.store.templates.getWorkflowTemplate(seeded.id);
    if (!row) throw new HttpError(500, "internal", "预设模板没有写上。");
    return c.json({ template: presentTemplate(opts.store, row), created: seeded.created }, seeded.created ? 201 : 200);
  });

  // Both share actions require the same CSRF and same-origin checks as template writes.
  app.post("/api/templates/:id/export", (c) => {
    rejectRunShare(c);
    human(c);
    const row = opts.store.templates.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    const share = exportTemplateShare(presentTemplate(opts.store, row), new Date().toISOString());
    const yaml = wantsYaml(c.req.query("format"), c.req.header("accept"));
    const body = yaml ? stringifyTemplateShare(share) : JSON.stringify(share);
    if (Buffer.byteLength(body) > MAX_JSON_BYTES) throw new HttpError(413, "too_large", yaml ? "导出 YAML 超过 1 MiB。请缩短模板内容后重试。" : "导出 JSON 超过 1 MiB。请缩短模板内容后重试。");
    const type = yaml ? "text/yaml; charset=utf-8" : "application/json; charset=utf-8";
    return c.body(body, 200, { "Content-Type": type });
  });

  app.post("/api/templates/import/preview", async (c) => {
    rejectRunShare(c);
    human(c);
    const bytes = await readBoundedBody(c.req.raw, MAX_JSON_BYTES, "模板内容不能超过 1 MiB。");
    const preview = previewTemplateImport(decodeShareBody(bytes), shareParseDeps());
    return c.json(importPreviewResponse(opts.store, preview, c.req.query("targetTemplateId")?.trim() ?? ""));
  });

  app.post("/api/templates", async (c) => {
    const actor = human(c);
    const body = await readJsonObject(c.req.raw, MAX_TEMPLATE_DRAFT_BYTES, TEMPLATE_DRAFT_SIZE_ERROR);
    const now = new Date().toISOString();
    const id = newId("tpl");
    const stages = parseStages(body.stages);
    const catalogConnectionId = body.catalogConnectionId === undefined ? null : parseCatalogConnectionId(opts.store, body.catalogConnectionId);
    if (catalogConnectionId === null && templateNeedsCatalogConnection(stages)) {
      throw new HttpError(400, "catalog_connection_required", "含 Agent 阶段的模板必须选择加载模型列表的宿主机。");
    }
    const created: WorkflowTemplateRow = {
      id,
      name: text(body.name, "模板名", 1, 80),
      description: body.description === undefined ? "" : text(body.description, "模板说明", 0, 2000),
      catalog_connection_id: catalogConnectionId,
      max_rejects: maxRejectsOf(body.maxRejects),
      reject_limit_prompt: rejectLimitPromptOf(body.rejectLimitPrompt),
      archive_agent_on_stage_deliver: parseWorkflowFlag(body, "archiveAgentOnStageDeliver") ?? 0,
      archive_workspace_on_workflow_complete: parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete") ?? 0,
      reuse_stage_agent: parseWorkflowFlag(body, "reuseStageAgent") ?? 0,
      created_at: now,
      updated_at: now,
    };
    opts.store.templates.insertWorkflowTemplate(created, stages, templateChangeAudit({
      actorType: "human", actorName: actor.name, actorTokenId: null, entry: "human_rest",
    }, "human_rest"));
    const row = opts.store.templates.getWorkflowTemplate(id);
    if (!row) throw new HttpError(500, "internal", "模板没有写上。");
    return c.json({ template: presentTemplate(opts.store, row) }, 201);
  });

  app.get("/api/templates/:id", (c) => {
    human(c);
    const row = opts.store.templates.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, row) });
  });

  app.get("/api/templates/:id/references", (c) => {
    human(c);
    const preview = opts.store.templates.previewWorkflowTemplateReferences(c.req.param("id"));
    if (!preview) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json(preview);
  });

  app.patch("/api/templates/:id", async (c) => {
    const actor = human(c);
    const id = c.req.param("id");
    const body = await readJsonObject(c.req.raw, MAX_TEMPLATE_DRAFT_BYTES, TEMPLATE_DRAFT_SIZE_ERROR);
    const current = opts.store.templates.getWorkflowTemplate(id);
    if (!current) throw new HttpError(404, "not_found", "流程模板不存在。");
    const stages = body.stages === undefined ? undefined : parseStages(bindPortableStages(opts.store.templates.listWorkflowStages(id), body.stages), { preserveIds: true });
    const catalogConnectionId = body.catalogConnectionId === undefined ? undefined : parseCatalogConnectionId(opts.store, body.catalogConnectionId);
    const effectiveStages = stages ?? opts.store.templates.listWorkflowStages(id);
    const effectiveCatalog = catalogConnectionId === undefined ? current.catalog_connection_id : catalogConnectionId;
    if (templateNeedsCatalogConnection(effectiveStages) && !effectiveCatalog) {
      throw new HttpError(400, "catalog_connection_required", "含 Agent 阶段的模板必须选择加载模型列表的宿主机。");
    }
    const updated = opts.store.templates.updateWorkflowTemplate(id, {
      name: body.name === undefined ? undefined : text(body.name, "模板名", 1, 80),
      description: body.description === undefined ? undefined : text(body.description, "模板说明", 0, 2000),
      catalog_connection_id: catalogConnectionId,
      max_rejects: body.maxRejects === undefined ? undefined : maxRejectsOf(body.maxRejects),
      reject_limit_prompt: body.rejectLimitPrompt === undefined ? undefined : rejectLimitPromptOf(body.rejectLimitPrompt),
      archive_agent_on_stage_deliver: parseWorkflowFlag(body, "archiveAgentOnStageDeliver"),
      archive_workspace_on_workflow_complete: parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete"),
      reuse_stage_agent: parseWorkflowFlag(body, "reuseStageAgent"),
      updated_at: new Date().toISOString(),
      stages,
    }, templateChangeAudit({
      actorType: "human", actorName: actor.name, actorTokenId: null, entry: "human_rest",
    }, auditOriginOf(body, "human_rest")));
    if (!updated) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, updated) });
  });

  app.get("/api/templates/:id/audits", (c) => {
    human(c);
    const id = c.req.param("id");
    if (!opts.store.templates.getWorkflowTemplate(id)) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ audits: listTemplateAudits(opts.store.audit, id, templateAuditLimit(c.req.query("limit"))) });
  });

  app.post("/api/templates/:id/task-migration/preview", (c) => {
    human(c);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const migration = planTemplateTaskMigration(opts.store, c.req.param("id"), request.explicit ? request.language : undefined);
    return c.json({ migration });
  });

  app.post("/api/templates/:id/task-migration", async (c) => {
    const actor = human(c);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const body = await readJson(c);
    const migration = applyTemplateTaskMigration(opts.store, c.req.param("id"), body.entries, actor, request.explicit ? request.language : undefined);
    await drainTaskProjects(opts.engine, opts.store, migration.results.filter((item) => item.outcome === "migrated").map((item) => item.taskId));
    return c.json({ migration });
  });

  app.delete("/api/templates/:id", (c) => {
    const actor = human(c);
    const deleted = deletedTemplateOrThrow(opts.store.templates.deleteWorkflowTemplate(c.req.param("id"), humanTemplateDeleteAudit(actor.name)));
    return c.json({ ok: true, ...deleted });
  });

  app.post("/api/tasks/:id/comments", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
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
    human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const comment = opts.store.collaboration.getComment(c.req.param("commentId"));
    if (!comment || comment.task_id !== task.id) throw new HttpError(404, "not_found", "评论不存在。");
    opts.store.collaboration.deleteComment(comment.id);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/comments/:commentId", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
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

  app.get("/api/tasks/:id/stages", (c) => {
    human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    return c.json({ stages: linkStages(opts.store, task.id) });
  });

  app.post("/api/tasks/:id/links", async (c) => {
    const actor = human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const body = await readJson(c);
    const peerId = text(body.targetTaskId, "关联任务", 1, 80);
    if (peerId === task.id) throw new HttpError(400, "self_link", "任务不能关联自己。");
    if (!opts.store.tasks.getTask(peerId)) throw new HttpError(404, "not_found", "要关联的任务不存在。");
    const relation = relationOf(text(body.relation, "关联类型", 1, 40));
    const { direction = "outgoing" } = body;
    if (direction !== "outgoing" && (direction !== "incoming" || relation !== "blocks")) {
      throw new HttpError(400, "bad_link_direction", "关联方向无效；只有阻塞关联支持反向添加。");
    }
    const [sourceId, targetId] = direction === "incoming" ? [peerId, task.id] : [task.id, peerId];
    const unlockStageId = unlockOf(opts.store, relation, sourceId, body.unlockStageId);
    if (relation === "blocks" && blocksWouldCycle(opts.store, sourceId, targetId)) {
      throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
    }
    const row = {
      id: newId("lnk"),
      source_task_id: sourceId,
      target_task_id: targetId,
      relation,
      unlock_stage_id: unlockStageId,
      created_by: actor.name,
      created_at: new Date().toISOString(),
    };
    try {
      opts.store.tasks.insertTaskLink(row);
    } catch (error) {
      if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
      throw error;
    }
    return c.json({ link: presentHumanTaskLink(opts.store, row, task.id) }, 201);
  });

  app.delete("/api/tasks/:id/links/:linkId", async (c) => {
    human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const link = opts.store.tasks.getTaskLink(c.req.param("linkId"));
    if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
      throw new HttpError(404, "not_found", "关联不存在。");
    }
    const downstream = link.relation === "blocks" ? link.target_task_id : null;
    opts.store.tasks.deleteTaskLink(link.id);
    if (downstream) await opts.engine.wakeTasks([downstream]);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/links/:linkId", async (c) => {
    human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const current = opts.store.tasks.getTaskLink(c.req.param("linkId"));
    if (!current || (current.source_task_id !== task.id && current.target_task_id !== task.id)) {
      throw new HttpError(404, "not_found", "关联不存在。");
    }
    const unlockOnly = body.relation === undefined && body.unlockStageId !== undefined;
    const relation = unlockOnly ? current.relation : relationOf(text(body.relation, "关联类型", 1, 40));
    if (unlockOnly && relation !== "blocks") {
      throw new HttpError(400, "bad_unlock_stage", "只有阻塞关联可以指定解锁阶段。");
    }
    const unlockStageId = unlockOf(
      opts.store,
      relation,
      current.source_task_id,
      body.unlockStageId === undefined ? (relation === current.relation ? current.unlock_stage_id : null) : body.unlockStageId,
    );
    if (relation === "blocks" && blocksWouldCycle(opts.store, current.source_task_id, current.target_task_id, current.id)) {
      throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
    }
    try {
      const updated = opts.store.tasks.updateOwnedTaskLink(task.id, c.req.param("linkId"), relation, unlockStageId);
      if (!updated) throw new HttpError(404, "not_found", "关联不存在。");
      if (current.relation === "blocks" || updated.relation === "blocks") await opts.engine.wakeTasks([updated.target_task_id]);
      return c.json({ link: presentHumanTaskLink(opts.store, updated, task.id) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
      throw error;
    }
  });

  app.post("/api/tasks/:id/start", async (c) => {
    const actor = human(c);
    const id = c.req.param("id");
    requireTask(opts.store, id);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    const task = await startTask(opts, { kind: "human", name: actor.name }, id, body);
    return c.json({ task: presentTask(task) });
  });

  app.post("/api/setup-task", async (c) => {
    const actor = human(c);
    const header = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const language = header.explicit ? header.language : "zh-CN";
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    const outcome = await createOrReuseSetupTask(opts.store, opts.bridge, opts.engine, { kind: "human", name: actor.name }, body, language);
    return c.json({ ...outcome, task: presentTask(outcome.task) }, outcome.created ? 201 : 200);
  });

  app.post("/api/tasks/:id/template-migration/preview", async (c) => {
    human(c);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    return c.json(previewTaskTemplateMigration(opts.store, c.req.param("id"), body.scope, request.explicit ? request.language : undefined));
  });

  app.post("/api/tasks/:id/template-migration", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    const result = migrateTaskTemplate(opts.store, c.req.param("id"), body.planToken, actor, body.scope);
    await opts.engine.drainWaitingSlots(result.task.project_id);
    return c.json({ task: presentTask(result.task), stages: result.stages.map(presentTaskStage) });
  });

  app.post("/api/tasks/:id/stages/:stageId/approve", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const summary = body.summary === undefined ? "" : text(body.summary, "交付摘要", 0, 20000);
    const expectedRunId = requiredRunId(body.expectedRunId);
    await opts.engine.approveStage(task.id, c.req.param("stageId"), { kind: "human", name: actor.name }, { summary, expectedRunId });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/stages/:stageId/reject", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const expectedRunId = requiredRunId(body.expectedRunId);
    const expectedUnreconciled = body.expectedUnreconciled;
    if (expectedUnreconciled !== undefined && typeof expectedUnreconciled !== "boolean") {
      throw new HttpError(400, "bad_field", "打回草稿的待对账状态需要是布尔值。");
    }
    if (task.current_stage_id !== c.req.param("stageId")) {
      throw new HttpError(409, "not_current", "只能打回当前阶段。");
    }
    const targetStageId = body.targetStageId === undefined || body.targetStageId === null || body.targetStageId === ""
      ? c.req.param("stageId")
      : text(body.targetStageId, "打回阶段", 1, 80);
    const candidateIndex = candidateIndexOf(body.candidateIndex);
    if (candidateIndex !== undefined) {
      const current = opts.store.workflow.getActiveTaskStage(c.req.param("stageId"));
      if (targetStageId !== c.req.param("stageId") || current?.kind !== "agent") {
        throw new HttpError(400, "bad_field", "只有重派当前 Agent 阶段才能指定候选模型序号。");
      }
    }
    const reason = text(body.reason, "打回原因", 1, 4000);
    await opts.engine.rejectStage(task.id, targetStageId, { kind: "human", name: actor.name }, {
      reason, expectedRunId, expectedUnreconciled, ...(candidateIndex === undefined ? {} : { candidateIndex }),
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/stages/:stageId/timeout/snooze", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const expectedRunId = text(body.expectedRunId, "运行", 1, 80);
    const extendSeconds = extendSecondsOf(body.extendSeconds);
    await opts.engine.snoozeTimeout(task.id, c.req.param("stageId"), { kind: "human", name: actor.name }, {
      expectedRunId, ...(extendSeconds === undefined ? {} : { extendSeconds }),
    });
    return c.json({ task: presentTask(opts.store.tasks.getTask(task.id)!) });
  });

  app.post("/api/tasks/:id/reject-count/reset", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    return c.json({ task: presentTask(opts.engine.resetRejectCount(c.req.param("id"), actor, body.reason)) });
  });

  app.patch("/api/tasks/:id/stages/:stageId", async (c) => {
    human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const stage = opts.store.workflow.getActiveTaskStage(c.req.param("stageId"));
    if (!stage || stage.task_id !== task.id) throw new HttpError(404, "not_found", "阶段不存在。");
    const patch = parseTaskStagePolicy(body, stage.kind);
    opts.store.workflow.patchTaskStagePolicy(stage.id, { ...patch, updated_at: new Date().toISOString() });
    const saved = opts.store.workflow.getTaskStage(stage.id);
    if (!saved) throw new HttpError(404, "not_found", "阶段不存在。");
    return c.json({ stage: presentTaskStage(saved) });
  });

  app.get("/api/connections/:id/catalog", async (c) => {
    human(c);
    const id = c.req.param("id");
    if (!opts.store.connections.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
    try {
      return c.json(await opts.bridge.listCatalog(id));
    } catch (error) {
      const explained = readExplained(error);
      if (explained) throw new HttpError(502, explained.code, explained.message, explained.hint);
      throw new HttpError(502, "paseo_unavailable", "暂时读不到这台 Paseo 的目录。");
    }
  });

  app.post("/api/tasks/:id/attachments", async (c) => {
    const actor = human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    let parsed;
    try {
      parsed = await parseStreamingUpload(c.req.raw);
    } catch (error) {
      throw uploadFailure(error);
    }
    try {
      const row = await persistTaskAttachment(opts, {
        taskId: task.id,
        stageRunId: null,
        uploadedByType: "human",
        uploadedByName: actor.name,
        filename: parsed.filename,
        mime: parsed.mime,
        filePath: parsed.filePath,
        size: parsed.size,
        sha256: parsed.sha256,
      });
      return c.json({ attachment: presentAttachment(row) }, 201);
    } finally {
      await rm(parsed.dir, { recursive: true, force: true });
    }
  });

  app.get("/api/tasks/:id/attachments/:attId", async (c) => {
    human(c);
    requireTask(opts.store, c.req.param("id"));
    return sendTaskAttachment(c, opts, c.req.param("id"), c.req.param("attId"));
  });

  app.delete("/api/tasks/:id/attachments/:attId", async (c) => {
    human(c);
    const cleanup = opts.store.transaction(() => {
      const task = requireTask(opts.store, c.req.param("id"));
      assertTaskNotClosed(task);
      const row = opts.store.collaboration.getAttachment(c.req.param("attId"));
      if (!row || row.task_id !== task.id) throw new HttpError(404, "not_found", "附件不存在。");
      // Commit the visible deletion before touching storage: close must never observe a row
      // whose bytes are already scheduled for irreversible deletion.
      const activeBackend = row.storage_backend === opts.storage.backend;
      if (activeBackend) opts.store.collaboration.enqueuePendingAttachmentDelete(row.storage_backend, row.storage_key);
      opts.store.collaboration.deleteAttachment(row.id);
      return activeBackend;
    });
    if (cleanup) await drainPendingAttachmentDeletes(opts.store.collaboration, opts.storage);
    return c.json({ ok: true });
  });
}

function requireTask(store: DeskStore, id: string): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  return task;
}

function rejectRunShare(c: { req: { header(name: string): string | undefined } }): void {
  if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) {
    throw new HttpError(403, "forbidden", "阶段令牌不能导入或导出流程模板。");
  }
}

function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function candidateIndexOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new HttpError(400, "bad_field", "候选模型序号必须是从 0 开始的整数。");
  }
  return value;
}

function extendSecondsOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isStageTimeoutSeconds(value)) {
    throw new HttpError(400, "bad_field", "延后秒数必须是 60 到 30 天的整数。");
  }
  return value;
}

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
