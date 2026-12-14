import { rm } from "node:fs/promises";
import { Readable } from "node:stream";
import type { Context } from "hono";
import type { Hono } from "hono";
import {
  FOLIO_LANGUAGE_HEADER,
  MAX_JSON_BYTES,
  normalizeStageModels,
  STAGE_TIMEOUT_MAX_SECONDS,
  STAGE_TIMEOUT_MIN_SECONDS,
  type CommentMention,
  type LinkStageDto,
  type ModelCandidate,
  type StageKind,
  type TaskLinkDto,
  type TimeoutEscalationMode,
} from "@shared/types.js";
import { commentMentionLabel } from "@shared/comment-mentions.js";
import { MAX_REJECT_LIMIT_PROMPT } from "@shared/reject-policy.js";
import { isolationGroupKey, isolationRoles, normalizeIsolation } from "@shared/workspace-isolation.js";
import { concurrencyKeyError, concurrencyLimitError, normalizeConcurrencyKey } from "@shared/stage-concurrency.js";
import { exportTemplateShare, TEMPLATE_SHARE_FORMAT, type PortableTemplate, type TemplateImportPreview } from "@shared/template-share.js";
import { newId } from "./crypto.js";
import type { CommentRow, DeskStore, TaskLinkRow, TaskRow, WorkflowStageInput, WorkflowTemplateRow } from "./db.js";
import type { AttachmentRow } from "./db.js";
import { seedStandardWorkflowTemplate } from "./db.js";
import { HttpError } from "./errors.js";
import { startWorktreeFromBody } from "./project-fields.js";
import { publishComment } from "./events/bus.js";
import { readExplained } from "./paseo/explain.js";
import { readBoundedBody, readJsonObject } from "./http-body.js";
import { requestLanguage } from "./i18n.js";
import { createOrReuseSetupTask } from "./domain/setup-task.js";
import { blocksWouldCycle, isBlockSatisfied, type WorkflowEngine } from "./domain/workflow.js";
import { migrateTaskTemplate, previewTaskTemplateMigration } from "./domain/template-migration.js";
import { deletedTemplateOrThrow, type TemplateDeleteAudit } from "./template-deletion.js";
import { applyTemplateTaskMigration, planTemplateTaskMigration } from "./domain/template-batch-migration.js";
import { drainTaskProjects } from "./domain/stage-slot.js";
import { assertTaskNotClosed } from "./domain/task-closure.js";
import { notifyCommentStages, pendingCommentReceipt } from "./domain/comment-notification.js";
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
  attachmentContentHeaders,
  AttachmentStorageError,
  drainPendingAttachmentDeletes,
  schedulePendingAttachmentDeleteDrain,
  type AttachmentStorage,
} from "./storage/attachments.js";
import { MultipartReadError, parseStreamingUpload } from "./storage/multipart.js";

type Human = { kind: "human"; name: string };

function humanTemplateDeleteAudit(name: string): TemplateDeleteAudit {
  return { actorType: "human", actorName: name, actorTokenId: null, entry: "human_rest" };
}

const MAX_MODEL_CANDIDATES = 16;
// Drafts add local bindings and, when editing, stage IDs to the portable content.
const MAX_TEMPLATE_DRAFT_BYTES = 2 * MAX_JSON_BYTES;
const TEMPLATE_DRAFT_SIZE_ERROR = "模板草稿 JSON 不能超过 2 MiB。";

function linkStages(store: DeskStore, taskId: string): LinkStageDto[] {
  return store.listTaskStages(taskId).map(({ id, position, name }) => ({ id, position, name }));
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
    return c.json({ templates: opts.store.listWorkflowTemplates().map((row) => presentTemplate(opts.store, row)) });
  });

  app.post("/api/templates/seed-defaults", (c) => {
    human(c);
    const seeded = seedStandardWorkflowTemplate(opts.store);
    const row = opts.store.getWorkflowTemplate(seeded.id);
    if (!row) throw new HttpError(500, "internal", "预设模板没有写上。");
    return c.json({ template: presentTemplate(opts.store, row), created: seeded.created }, seeded.created ? 201 : 200);
  });

  // Both share actions require the same CSRF and same-origin checks as template writes.
  app.post("/api/templates/:id/export", (c) => {
    rejectRunShare(c);
    human(c);
    const row = opts.store.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    const json = JSON.stringify(exportTemplateShare(presentTemplate(opts.store, row), new Date().toISOString()));
    if (Buffer.byteLength(json) > MAX_JSON_BYTES) throw new HttpError(413, "too_large", "导出 JSON 超过 1 MiB。请缩短模板内容后重试。");
    return c.body(json, 200, { "Content-Type": "application/json; charset=utf-8" });
  });

  app.post("/api/templates/import/preview", async (c) => {
    rejectRunShare(c);
    human(c);
    const bytes = await readBoundedBody(c.req.raw, MAX_JSON_BYTES, "模板 JSON 不能超过 1 MiB。");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new HttpError(400, "bad_json", "模板内容不是合法的 UTF-8 JSON。");
    }
    return c.json(previewTemplateImport(value));
  });

  app.post("/api/templates", async (c) => {
    human(c);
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
    opts.store.insertWorkflowTemplate(created, stages);
    const row = opts.store.getWorkflowTemplate(id);
    if (!row) throw new HttpError(500, "internal", "模板没有写上。");
    return c.json({ template: presentTemplate(opts.store, row) }, 201);
  });

  app.get("/api/templates/:id", (c) => {
    human(c);
    const row = opts.store.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, row) });
  });

  app.get("/api/templates/:id/references", (c) => {
    human(c);
    const preview = opts.store.previewWorkflowTemplateReferences(c.req.param("id"));
    if (!preview) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json(preview);
  });

  app.patch("/api/templates/:id", async (c) => {
    human(c);
    const id = c.req.param("id");
    const body = await readJsonObject(c.req.raw, MAX_TEMPLATE_DRAFT_BYTES, TEMPLATE_DRAFT_SIZE_ERROR);
    const current = opts.store.getWorkflowTemplate(id);
    if (!current) throw new HttpError(404, "not_found", "流程模板不存在。");
    const stages = body.stages === undefined ? undefined : parseStages(body.stages, { preserveIds: true });
    const catalogConnectionId = body.catalogConnectionId === undefined ? undefined : parseCatalogConnectionId(opts.store, body.catalogConnectionId);
    const effectiveStages = stages ?? opts.store.listWorkflowStages(id);
    const effectiveCatalog = catalogConnectionId === undefined ? current.catalog_connection_id : catalogConnectionId;
    if (templateNeedsCatalogConnection(effectiveStages) && !effectiveCatalog) {
      throw new HttpError(400, "catalog_connection_required", "含 Agent 阶段的模板必须选择加载模型列表的宿主机。");
    }
    const updated = opts.store.updateWorkflowTemplate(id, {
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
    });
    if (!updated) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, updated) });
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
    const deleted = deletedTemplateOrThrow(opts.store.deleteWorkflowTemplate(c.req.param("id"), humanTemplateDeleteAudit(actor.name)));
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
        const existing = opts.store.getCommentBySubmission(task.id, submissionId);
        if (existing) return { task, row: existing, stages: [], replay: true };
      }
      assertTaskNotClosed(task);
      const stages = notifyStageIds.map((id) => {
        const stage = opts.store.getTaskStage(id);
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
      opts.store.insertComment(row, submissionId);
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
    const comment = opts.store.getComment(c.req.param("commentId"));
    if (!comment || comment.task_id !== task.id) throw new HttpError(404, "not_found", "评论不存在。");
    opts.store.deleteComment(comment.id);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/comments/:commentId", async (c) => {
    const actor = human(c);
    const body = await readJson(c);
    const next = text(body.body, "评论", 1, 20000);
    const task = requireTask(opts.store, c.req.param("id"));
    assertTaskNotClosed(task);
    const updated = opts.store.updateTaskComment(task.id, c.req.param("commentId"), next, {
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
    if (!opts.store.getTask(peerId)) throw new HttpError(404, "not_found", "要关联的任务不存在。");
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
      opts.store.insertTaskLink(row);
    } catch (error) {
      if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
      throw error;
    }
    return c.json({ link: presentHumanTaskLink(opts.store, row, task.id) }, 201);
  });

  app.delete("/api/tasks/:id/links/:linkId", async (c) => {
    human(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const link = opts.store.getTaskLink(c.req.param("linkId"));
    if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
      throw new HttpError(404, "not_found", "关联不存在。");
    }
    const downstream = link.relation === "blocks" ? link.target_task_id : null;
    opts.store.deleteTaskLink(link.id);
    if (downstream) await opts.engine.wakeTasks([downstream]);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/links/:linkId", async (c) => {
    human(c);
    const body = await readJson(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const current = opts.store.getTaskLink(c.req.param("linkId"));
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
      const updated = opts.store.updateOwnedTaskLink(task.id, c.req.param("linkId"), relation, unlockStageId);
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
    const task = requireTask(opts.store, c.req.param("id"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES, undefined, true);
    await opts.engine.startWorkflow(task.id, { kind: "human", name: actor.name }, {
      templateId: optionalTaskTemplateId(body.templateId),
      worktree: startWorktreeFromBody(body),
    });
    return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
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
    return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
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
      const current = opts.store.getActiveTaskStage(c.req.param("stageId"));
      if (targetStageId !== c.req.param("stageId") || current?.kind !== "agent") {
        throw new HttpError(400, "bad_field", "只有重派当前 Agent 阶段才能指定候选模型序号。");
      }
    }
    const reason = text(body.reason, "打回原因", 1, 4000);
    await opts.engine.rejectStage(task.id, targetStageId, { kind: "human", name: actor.name }, {
      reason, expectedRunId, expectedUnreconciled, ...(candidateIndex === undefined ? {} : { candidateIndex }),
    });
    return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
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
    return c.json({ task: presentTask(opts.store.getTask(task.id)!) });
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
    const stage = opts.store.getActiveTaskStage(c.req.param("stageId"));
    if (!stage || stage.task_id !== task.id) throw new HttpError(404, "not_found", "阶段不存在。");
    const patch = parseTaskStagePolicy(body, stage.kind);
    opts.store.patchTaskStagePolicy(stage.id, { ...patch, updated_at: new Date().toISOString() });
    const saved = opts.store.getTaskStage(stage.id);
    if (!saved) throw new HttpError(404, "not_found", "阶段不存在。");
    return c.json({ stage: presentTaskStage(saved) });
  });

  app.get("/api/connections/:id/catalog", async (c) => {
    human(c);
    const id = c.req.param("id");
    if (!opts.store.getConnection(id)) throw new HttpError(404, "not_found", "连接不存在。");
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
      const row = opts.store.getAttachment(c.req.param("attId"));
      if (!row || row.task_id !== task.id) throw new HttpError(404, "not_found", "附件不存在。");
      // Commit the visible deletion before touching storage: close must never observe a row
      // whose bytes are already scheduled for irreversible deletion.
      const activeBackend = row.storage_backend === opts.storage.backend;
      if (activeBackend) opts.store.enqueuePendingAttachmentDelete(row.storage_backend, row.storage_key);
      opts.store.deleteAttachment(row.id);
      return activeBackend;
    });
    if (cleanup) await drainPendingAttachmentDeletes(opts.store, opts.storage);
    return c.json({ ok: true });
  });
}

export function optionalTaskTemplateId(value: unknown): string | null {
  return value == null || value === "" ? null : text(value, "模板", 1, 80);
}

export function taskTemplatePreference(store: DeskStore, value: unknown): string | null {
  const id = optionalTaskTemplateId(value);
  if (id) store.requireTaskTemplate(id);
  return id;
}

export function taskTemplatePreferencePatch(store: DeskStore, task: TaskRow, body: Record<string, unknown>): { template_id?: string | null } {
  if (body.templateId === undefined) return {};
  if (task.closed_at || task.status === "closed" || task.status === "done" || task.workflow_state !== "idle" || store.taskHasStages(task.id)) {
    throw new HttpError(409, "already_bound", "只有尚未绑定流程且未完成或关闭的任务才能修改模板偏好。", undefined,
      "Only open, unfinished tasks that have not bound a workflow can change their template preference.");
  }
  return { template_id: taskTemplatePreference(store, body.templateId) };
}

function requireTask(store: DeskStore, id: string): TaskRow {
  const task = store.getTask(id);
  if (!task) throw new HttpError(404, "not_found", "任务不存在。");
  return task;
}

function rejectRunShare(c: { req: { header(name: string): string | undefined } }): void {
  if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) {
    throw new HttpError(403, "forbidden", "阶段令牌不能导入或导出流程模板。");
  }
}

const SHARE_TEMPLATE_FIELDS = ["name", "description", "maxRejects", "rejectLimitPrompt", "archiveAgentOnStageDeliver", "archiveWorkspaceOnWorkflowComplete", "reuseStageAgent", "stages"];
const SHARE_STAGE_FIELDS = ["position", "name", "kind", "promptTemplate", "defaultRejectPosition", "allowAgentEditTask"];
const SHARE_AGENT_FIELDS = ["autoAdvance", "isolateWorkspace", "modelCandidates"];

function shareObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "bad_template_share", `${label}必须是 JSON 对象。`);
  return value as Record<string, unknown>;
}

function shareFields(record: Record<string, unknown>, label: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new HttpError(400, "bad_template_share", `${label}缺少字段 ${key}。`);
  }
  if (Object.keys(record).some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new HttpError(400, "bad_template_share", `${label}含有不支持或不可移植的字段。请使用 Folio 导出的模板 JSON。`);
  }
}

function shareText(value: unknown, label: string, min: number, max: number): void {
  if (typeof value === "string" && value.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  text(value, label, min, max);
}

function previewTemplateImport(value: unknown): TemplateImportPreview {
  const envelope = shareObject(value, "模板交换包");
  if (envelope.format !== TEMPLATE_SHARE_FORMAT) throw new HttpError(400, "bad_template_format", "不是 Folio 流程模板交换格式。");
  if (envelope.schemaVersion !== 1) throw new HttpError(400, "bad_template_version", "不支持此模板格式版本；当前仅支持版本 1。");
  shareFields(envelope, "模板交换包", ["format", "schemaVersion", "template"], ["exportedAt"]);
  if (Object.hasOwn(envelope, "exportedAt")) canonicalWaitUntil(envelope.exportedAt, "导出时间");
  const template = shareObject(envelope.template, "模板");
  shareFields(template, "模板", SHARE_TEMPLATE_FIELDS);
  shareText(template.name, "模板名", 1, 80);
  shareText(template.description, "模板说明", 0, 2000);
  maxRejectsOf(template.maxRejects);
  shareText(template.rejectLimitPrompt, "超限引导提示词", 0, MAX_REJECT_LIMIT_PROMPT);
  parseWorkflowFlag(template, "archiveAgentOnStageDeliver");
  parseWorkflowFlag(template, "archiveWorkspaceOnWorkflowComplete");
  parseWorkflowFlag(template, "reuseStageAgent");
  if (!Array.isArray(template.stages) || template.stages.length < 1 || template.stages.length > 30) {
    throw new HttpError(400, "bad_stages", "模板必须包含 1 到 30 个阶段。");
  }
  const stages = template.stages.map((value, position) => {
    const label = `阶段 ${position + 1}`;
    const stage = shareObject(value, label);
    if (stage.position !== position) throw new HttpError(400, "bad_position", "阶段必须按位置从 0 连续排列。");
    const kind = stageKindOf(typeof stage.kind === "string" ? stage.kind : "");
    shareText(stage.name, `${label}的名称`, 1, 80);
    shareText(stage.promptTemplate, `${label}的说明`, 0, 20000);
    if (kind === "agent") {
      shareFields(stage, label, [...SHARE_STAGE_FIELDS, ...SHARE_AGENT_FIELDS], ["allowAgentEditFutureStages", "rebindHints", "timeoutSeconds", "timeoutEscalation", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
      if (!Array.isArray(stage.modelCandidates) || stage.modelCandidates.length > MAX_MODEL_CANDIDATES) {
        throw new HttpError(400, "bad_models", `${label}候选模型必须是最多 16 项的列表。`);
      }
      for (const value of stage.modelCandidates) {
        const candidate = shareObject(value, `${label}的候选模型`);
        shareFields(candidate, `${label}的候选模型`, ["provider", "modeId", "thinkingOptionId"]);
        shareText(candidate.provider, "候选模型", 1, 200);
        if (candidate.modeId !== null) shareText(candidate.modeId, "模式", 0, 2000);
        if (candidate.thinkingOptionId !== null) shareText(candidate.thinkingOptionId, "思考档位", 0, 2000);
      }
      if (Object.hasOwn(stage, "rebindHints")) {
        const hints = shareObject(stage.rebindHints, `${label}的重绑提示`);
        shareFields(hints, `${label}的重绑提示`, [], ["hadConnectionOverride", "hadCwdOverride"]);
        if (Object.values(hints).some((item) => typeof item !== "boolean")) throw new HttpError(400, "bad_template_share", `${label}的重绑提示只能是布尔值。`);
      }
    } else if (kind === "delay") {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
      if (["delaySeconds", "waitUntil", "waitUntilTime", "waitTimezone"].some((key) => stage[key] === null)) {
        throw new HttpError(400, "bad_field", `${label}不能使用空值等待规则。`);
      }
      if (typeof stage.waitTimezone === "string" && /^[+-]/.test(stage.waitTimezone.trim())) {
        throw new HttpError(400, "bad_field", `${label}的时区必须是 IANA 时区名称。`);
      }
    } else {
      shareFields(stage, label, SHARE_STAGE_FIELDS, ["allowAgentEditFutureStages", "allowAgentSpawnTasks", "maxConcurrency", "concurrencyKey"]);
    }
    // Validate before normalization so an invalid isolation value cannot be discarded.
    const isolation = flagOf(stage.isolateWorkspace, "并行隔离") === 1;
    return { stage, position, kind, isolateWorkspace: isolation, connectionId: null, cwd: null };
  });
  const isolationReducedPositions: number[] = [];
  const normalized = normalizeIsolation(stages).map((item) => {
    if (item.kind !== "agent") return item.stage;
    if (stages[item.position]?.isolateWorkspace && !item.isolateWorkspace) isolationReducedPositions.push(item.position);
    return { ...item.stage, isolateWorkspace: item.isolateWorkspace };
  });
  parseStages(normalized);
  // The strict envelope/field checks precede the same value validation used on save.
  return { template: { ...template, stages: normalized } as PortableTemplate, isolationReducedPositions };
}

export function parseStages(value: unknown, opts: { preserveIds?: boolean } = {}): WorkflowStageInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, "bad_stages", "阶段需要是非空列表。");
  if (value.length > 30) throw new HttpError(400, "bad_stages", "阶段太多。");
  const stages = value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "bad_stages", "阶段格式不对。");
    const record = item as Record<string, unknown>;
    const id = opts.preserveIds ? record.id : undefined;
    if (id !== undefined && (typeof id !== "string" || !id.trim() || id.length > 80)) {
      throw new HttpError(400, "bad_stages", "阶段 ID 格式不对。");
    }
    const kind = stageKindOf(text(record.kind, "阶段类型", 1, 40));
    const position = record.position === undefined ? index : positionOf(record.position);
    if (kind === "delay") assertDelayHasNoExecutionConfig(record);
    const timers = timerConfigOf(kind, record);
    const timeout = timeoutPolicyOf(kind, record);
    if (kind === "delay" && record.autoAdvance === false) {
      throw new HttpError(400, "bad_field", "定时阶段不能关闭自动推进。");
    }
    const models = normalizeStageModels({
      provider: blankToNull(record.provider),
      modeId: blankToNull(record.modeId),
      thinkingOptionId: blankToNull(record.thinkingOptionId),
      modelCandidates: record.modelCandidates === undefined ? null : parseCandidates(record.modelCandidates),
    });
    if (kind !== "delay") {
      for (const candidate of models.modelCandidates) assertProviderModelFormat(candidate.provider);
    }
    return {
      ...(id ? { id } : {}),
      position,
      name: text(record.name, "阶段名", 1, 80),
      kind,
      prompt_template: record.promptTemplate === undefined ? "" : text(record.promptTemplate, "阶段说明", 0, 20000),
      connection_id: blankToNull(record.connectionId),
      cwd: blankToNull(record.cwd),
      provider: kind === "delay" ? null : models.provider,
      mode_id: kind === "delay" ? null : models.modeId,
      thinking_option_id: kind === "delay" ? null : models.thinkingOptionId,
      model_candidates_json: kind === "delay" ? "[]" : JSON.stringify(models.modelCandidates),
      isolate_workspace: kind === "delay" ? 0 : flagOf(record.isolateWorkspace, "并行隔离"),
      delay_seconds: timers.delay_seconds,
      wait_until: timers.wait_until,
      wait_until_time: timers.wait_until_time,
      wait_timezone: timers.wait_timezone,
      auto_advance: kind === "delay" ? 1 : autoAdvanceOf(record.autoAdvance),
      default_reject_position: defaultRejectPositionOf(record.defaultRejectPosition),
      allow_agent_edit_task: allowAgentEditTaskOf(record.allowAgentEditTask),
      allow_agent_spawn_tasks: allowAgentSpawnTasksOf(kind, record.allowAgentSpawnTasks),
      allow_agent_edit_future_stages: allowAgentEditFutureStagesOf(kind, record.allowAgentEditFutureStages),
      allow_agent_submit_setup_proposal: allowAgentSubmitSetupProposalOf(kind, record.allowAgentSubmitSetupProposal),
      ...stageConcurrencyOf(kind, record),
      timeout_seconds: timeout.timeout_seconds,
      timeout_escalation: timeout.timeout_escalation,
    };
  });
  const positions = stages.map((stage) => stage.position).sort((left, right) => left - right);
  if (positions.some((position, index) => position !== index)) {
    throw new HttpError(400, "bad_position", "阶段位置必须从 0 连续编号。");
  }
  for (const stage of stages) {
    if (stage.default_reject_position === null) continue;
    const target = stages.find((item) => item.position === stage.default_reject_position);
    if (!target || target.position >= stage.position) {
      throw new HttpError(400, "bad_field", "默认打回目标必须是更早的阶段。");
    }
  }
  assertWorkspaceIsolation(stages);
  return stages.sort((left, right) => left.position - right.position);
}

function assertWorkspaceIsolation(stages: WorkflowStageInput[]): void {
  for (const stage of stages) {
    if (stage.kind === "human_only" && stage.isolate_workspace === 1) {
      throw new HttpError(400, "bad_isolation", "人工阶段不建 Agent，不能开独立 worktree。");
    }
  }
  const roles = isolationRoles(stages.map((stage) => ({
    position: stage.position,
    kind: stage.kind,
    isolateWorkspace: stage.isolate_workspace === 1,
    groupKey: isolationGroupKey(stage.connection_id, stage.cwd),
  })));
  for (const stage of stages) {
    if (stage.isolate_workspace !== 1) continue;
    const role = roles.get(stage.position);
    if (role?.role !== "follower") continue;
    const owner = stages.find((item) => item.position === role.ownerPosition);
    throw new HttpError(400, "bad_isolation", `同项目前面的阶段「${owner?.name ?? ""}」已开独立 worktree，后面的阶段会复用它，不能再开。`);
  }
}

export function parseCatalogConnectionId(store: DeskStore, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || !store.getConnection(value)) {
    throw new HttpError(400, "bad_catalog_connection", "模型目录宿主机不存在或格式不对。");
  }
  return value;
}

export function templateNeedsCatalogConnection(stages: ReadonlyArray<{ kind: string }>): boolean {
  return stages.some((stage) => stage.kind === "agent");
}

function parseCandidates(value: unknown): ModelCandidate[] {
  if (!Array.isArray(value)) throw new HttpError(400, "bad_models", "候选模型需要是列表。");
  if (value.length > MAX_MODEL_CANDIDATES) throw new HttpError(400, "bad_models", "候选模型太多。");
  const seen: Record<string, true> = {};
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new HttpError(400, "bad_models", "候选模型格式不对。");
    const record = item as Record<string, unknown>;
    const candidate = {
      provider: text(record.provider, "候选模型", 1, 200),
      modeId: blankToNull(record.modeId),
      thinkingOptionId: blankToNull(record.thinkingOptionId),
    };
    assertProviderModel(candidate.provider);
    const key = `${candidate.provider}\0${candidate.modeId ?? ""}\0${candidate.thinkingOptionId ?? ""}`;
    if (seen[key]) throw new HttpError(400, "bad_models", "候选模型不能重复。");
    seen[key] = true;
    return candidate;
  });
}

function assertProviderModel(provider: string): void {
  assertProviderModelFormat(provider);
}

function assertProviderModelFormat(provider: string): void {
  const slash = provider.indexOf("/");
  const name = slash > 0 ? provider.slice(0, slash).trim() : "";
  const model = slash >= 0 ? provider.slice(slash + 1).trim() : "";
  if (!name || !model) throw new HttpError(400, "bad_models", "模型必须是 provider/model。");
}

function positionOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_position", "阶段位置必须从 0 连续编号。");
  }
  return value;
}

function blankToNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  return text(value, "字段", 1, 2000);
}

export function downloadName(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (const char of base) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) cleaned += char;
  }
  const points = Array.from(cleaned.trim());
  if (points.length === 0) throw new HttpError(400, "bad_file", "附件缺少文件名。");
  return points.slice(0, 180).join("");
}

export function normalizeMime(value: string): string {
  const mime = value.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime || "application/octet-stream";
}

export function isTaskLinkDuplicate(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (String(error.code) !== "SQLITE_CONSTRAINT_UNIQUE") return false;
  const message = error instanceof Error ? error.message : "";
  return message.includes("task_links.source_task_id") && message.includes("task_links.relation");
}

function readJson(c: { req: { raw: Request } }): Promise<Record<string, unknown>> {
  return readJsonObject(c.req.raw, MAX_JSON_BYTES);
}

function stageKindOf(value: string): StageKind {
  if (value === "agent" || value === "human_only" || value === "delay") return value;
  throw new HttpError(400, "bad_kind", "阶段类型只能是 agent、human_only 或 delay。");
}

const MAX_DELAY_SECONDS = 365 * 86400;

function assertDelayHasNoExecutionConfig(record: Record<string, unknown>): void {
  const provider = typeof record.provider === "string" ? record.provider.trim() : "";
  const modeId = typeof record.modeId === "string" ? record.modeId.trim() : "";
  const thinking = typeof record.thinkingOptionId === "string" ? record.thinkingOptionId.trim() : "";
  const candidates = Array.isArray(record.modelCandidates) ? record.modelCandidates : [];
  if (provider || modeId || thinking || candidates.length > 0 || record.isolateWorkspace === true) {
    throw new HttpError(400, "bad_field", "定时阶段不能配置模型或并行隔离。");
  }
}

function stageConcurrencyOf(kind: StageKind, record: Record<string, unknown>): { max_concurrency: number | null; concurrency_key: string | null } {
  const maxConcurrency = record.maxConcurrency === undefined ? null : record.maxConcurrency;
  const concurrencyKey = record.concurrencyKey === undefined ? null : record.concurrencyKey;
  let max: number | null = null;
  let key: string | null = null;
  if (maxConcurrency !== null) {
    if (typeof maxConcurrency !== "number" || concurrencyLimitError(maxConcurrency)) {
      throw new HttpError(400, "bad_field", "阶段并发上限须为 1 到 100 的整数，或留空。");
    }
    max = maxConcurrency;
  }
  if (concurrencyKey !== null) {
    if (typeof concurrencyKey !== "string") throw new HttpError(400, "bad_field", "共享并发键须为文字，或留空。");
    const normalized = normalizeConcurrencyKey(concurrencyKey);
    if (normalized && concurrencyKeyError(normalized)) {
      throw new HttpError(400, "bad_field", "共享并发键须为 1 到 80 个字符，且不能含控制字符。");
    }
    key = normalized;
  }
  if (kind !== "agent" && (max !== null || key !== null)) {
    throw new HttpError(400, "bad_field", "只有代理阶段可以设置并发上限或共享并发键。");
  }
  return { max_concurrency: max, concurrency_key: key };
}

function timerConfigOf(kind: StageKind, record: Record<string, unknown>): {
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
} {
  const hasSeconds = record.delaySeconds !== undefined && record.delaySeconds !== null;
  const hasUntil = record.waitUntil !== undefined && record.waitUntil !== null;
  const hasTime = record.waitUntilTime !== undefined && record.waitUntilTime !== null;
  const hasZone = record.waitTimezone !== undefined && record.waitTimezone !== null;
  if (kind !== "delay") {
    if (hasSeconds || hasUntil || hasTime || hasZone) {
      throw new HttpError(400, "bad_field", "只有定时阶段可以设置等待时间。");
    }
    return { delay_seconds: null, wait_until: null, wait_until_time: null, wait_timezone: null };
  }
  if (hasZone && !hasTime) throw new HttpError(400, "bad_field", "时区只能和每日时刻一起使用。");
  const selected = [hasSeconds, hasUntil, hasTime].filter(Boolean).length;
  if (selected !== 1) throw new HttpError(400, "bad_field", "定时阶段必须且只能设置一种等待方式。");
  if (hasSeconds) {
    return { delay_seconds: delaySecondsOf(record.delaySeconds), wait_until: null, wait_until_time: null, wait_timezone: null };
  }
  if (hasUntil) {
    return { delay_seconds: null, wait_until: canonicalWaitUntil(record.waitUntil), wait_until_time: null, wait_timezone: null };
  }
  return {
    delay_seconds: null,
    wait_until: null,
    wait_until_time: clockTimeOf(record.waitUntilTime),
    wait_timezone: hasZone ? ianaZoneOf(record.waitTimezone) : "Asia/Shanghai",
  };
}

function delaySecondsOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DELAY_SECONDS) {
    throw new HttpError(400, "bad_field", "相对延时必须是 1 到 365 天的整数秒。");
  }
  return value;
}

function timeoutPolicyOf(kind: StageKind, record: Record<string, unknown>): {
  timeout_seconds: number | null;
  timeout_escalation: TimeoutEscalationMode | null;
} {
  const seconds = record.timeoutSeconds;
  const rawMode = record.timeoutEscalation;
  if (seconds === undefined || seconds === null) {
    if (rawMode !== undefined && rawMode !== null) {
      throw new HttpError(400, "bad_field", "配置超时升级提醒方式前请先设置超时秒数。");
    }
    return { timeout_seconds: null, timeout_escalation: null };
  }
  if (kind !== "agent") {
    throw new HttpError(400, "bad_field", "只有 Agent 阶段可以配置超时升级。");
  }
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < STAGE_TIMEOUT_MIN_SECONDS || seconds > STAGE_TIMEOUT_MAX_SECONDS) {
    throw new HttpError(400, "bad_field", "超时秒数必须是 60 到 30 天的整数。");
  }
  const mode = rawMode ?? "inbox";
  if (mode !== "inbox" && mode !== "inbox_and_notify") {
    throw new HttpError(400, "bad_field", "超时升级提醒方式只能是 inbox 或 inbox_and_notify。");
  }
  return { timeout_seconds: seconds, timeout_escalation: mode };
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
  if (typeof value !== "number" || !Number.isInteger(value) || value < STAGE_TIMEOUT_MIN_SECONDS || value > STAGE_TIMEOUT_MAX_SECONDS) {
    throw new HttpError(400, "bad_field", "延后秒数必须是 60 到 30 天的整数。");
  }
  return value;
}

function clockTimeOf(value: unknown): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new HttpError(400, "bad_field", "每日时刻必须是 HH:mm。");
  }
  return value;
}

function ianaZoneOf(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", "时区无效。");
  const zone = value.trim();
  if (!zone) throw new HttpError(400, "bad_field", "时区无效。");
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
  } catch {
    throw new HttpError(400, "bad_field", "时区无效。");
  }
  return zone;
}

function canonicalWaitUntil(value: unknown, label = "固定时间点"): string {
  const message = `${label}必须是带时区的 ISO-8601。`;
  if (typeof value !== "string") throw new HttpError(400, "bad_field", message);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-](\d{2}):(\d{2}))$/.exec(value.trim());
  if (!match) throw new HttpError(400, "bad_field", message);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const zone = match[8] ?? "";
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw new HttpError(400, "bad_field", message);
  }
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const zoneHour = Number(match[9]);
    const zoneMinute = Number(match[10]);
    if (zoneHour > 23 || zoneMinute > 59) throw new HttpError(400, "bad_field", message);
    offsetMinutes = sign * (zoneHour * 60 + zoneMinute);
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60_000;
  const civil = new Date(utc + offsetMinutes * 60_000);
  if (
    civil.getUTCFullYear() !== year ||
    civil.getUTCMonth() !== month - 1 ||
    civil.getUTCDate() !== day ||
    civil.getUTCHours() !== hour ||
    civil.getUTCMinutes() !== minute ||
    civil.getUTCSeconds() !== second
  ) {
    throw new HttpError(400, "bad_field", message);
  }
  return new Date(utc).toISOString();
}

export function relationOf(value: string): "relates_to" | "blocks" | "parent_of" {
  if (value === "relates_to" || value === "blocks" || value === "parent_of") return value;
  throw new HttpError(400, "bad_relation", "关联类型只能是 relates_to、blocks 或 parent_of。");
}

export function parseWorkflowFlag(body: Record<string, unknown>, key: "archiveAgentOnStageDeliver" | "archiveWorkspaceOnWorkflowComplete" | "reuseStageAgent"): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${key} 必须是布尔值。`);
  return value ? 1 : 0;
}

function autoAdvanceOf(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "自动推进需要是布尔值。");
  return value ? 1 : 0;
}

function allowAgentEditTaskOf(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 编辑任务需求正文需要是布尔值。");
  return value ? 1 : 0;
}

function allowAgentSpawnTasksOf(kind: string, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") {
    throw new HttpError(400, "bad_field", "允许阶段 Agent 创建子任务需要是布尔值。", undefined, "Allowing the stage agent to create child tasks must be a boolean.");
  }
  if (value && kind !== "agent") {
    throw new HttpError(400, "bad_field", "只有代理阶段可以创建子任务。", undefined, "Only an agent stage can create child tasks.");
  }
  return value ? 1 : 0;
}

function allowAgentEditFutureStagesOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 调整后续未开始阶段需要是布尔值。");
  if (value && kind !== "agent") throw new HttpError(400, "bad_field", "只有 Agent 阶段可以允许调整后续未开始阶段。");
  return value ? 1 : 0;
}

function allowAgentSubmitSetupProposalOf(kind: StageKind, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", "允许阶段 Agent 提交初始化方案需要是布尔值。");
  if (value && kind !== "agent") throw new HttpError(400, "bad_field", "只有 Agent 阶段可以提交初始化方案。");
  return value ? 1 : 0;
}

export function maxRejectsOf(value: unknown): number {
  if (value === undefined) return 3;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 20) {
    throw new HttpError(400, "bad_field", "打回提示阈值必须是 1 到 20 的整数。");
  }
  return value;
}

function defaultRejectPositionOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new HttpError(400, "bad_field", "默认打回目标必须是阶段位置。");
  }
  return value;
}

export function rejectLimitPromptOf(value: unknown): string {
  return text(value ?? "", "超限引导提示词", 0, MAX_REJECT_LIMIT_PROMPT);
}

function parseTaskStagePolicy(body: Record<string, unknown>, kind: StageKind): { allow_agent_edit_task?: number; allow_agent_edit_future_stages?: number } {
  if (["maxRejects", "defaultRejectPosition", "rejectLimitPrompt"].some((key) => Object.hasOwn(body, key))) {
    throw new HttpError(400, "bad_field", "打回提示阈值、默认打回目标和超限引导提示词请在流程模板配置，不支持在任务内修改。");
  }
  const hasEdit = Object.hasOwn(body, "allowAgentEditTask");
  const hasFuture = Object.hasOwn(body, "allowAgentEditFutureStages");
  if (!hasEdit && !hasFuture) throw new HttpError(400, "bad_field", "请指定要修改的阶段策略。");
  if (hasEdit && typeof body.allowAgentEditTask !== "boolean") {
    throw new HttpError(400, "bad_field", "允许阶段 Agent 编辑任务需求正文需要是布尔值。");
  }
  return {
    ...(hasEdit ? { allow_agent_edit_task: allowAgentEditTaskOf(body.allowAgentEditTask) } : {}),
    ...(hasFuture ? { allow_agent_edit_future_stages: allowAgentEditFutureStagesOf(kind, body.allowAgentEditFutureStages) } : {}),
  };
}

function flagOf(value: unknown, label: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "boolean") throw new HttpError(400, "bad_field", `${label}需要是布尔值。`);
  return value ? 1 : 0;
}

export function unlockOf(store: DeskStore, relation: "relates_to" | "blocks" | "parent_of", sourceTaskId: string, value: unknown): string | null {
  if (value == null || value === "") {
    if (relation !== "blocks") return null;
    return null;
  }
  if (relation !== "blocks") throw new HttpError(400, "bad_unlock_stage", "只有阻塞关联可以指定解锁阶段。");
  const id = text(value, "解锁阶段", 1, 80);
  const stage = store.getActiveTaskStage(id);
  if (!stage || stage.task_id !== sourceTaskId) {
    throw new HttpError(400, "bad_unlock_stage", "解锁阶段必须属于上游任务。");
  }
  return id;
}

function uploadFailure(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof MultipartReadError) return new HttpError(error.status, error.code, error.message);
  if (error instanceof AttachmentStorageError) {
    const tooLarge = error.message.includes("25");
    return new HttpError(tooLarge ? 413 : 400, tooLarge ? "too_large" : "bad_file", error.message);
  }
  return new HttpError(502, "storage_unavailable", "附件存储暂时不可用。");
}

async function compensateStoredObject(
  opts: { store: DeskStore; storage: AttachmentStorage },
  key: string,
): Promise<void> {
  try {
    await opts.storage.delete(key);
  } catch (error) {
    opts.store.enqueuePendingAttachmentDelete(opts.storage.backend, key);
    schedulePendingAttachmentDeleteDrain(opts.store, opts.storage);
    console.warn("[folio] 附件补偿删除失败", error instanceof Error ? error.name : "error");
  }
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

function text(value: unknown, label: string, min: number, max: number): string {
  if (typeof value !== "string") throw new HttpError(400, "bad_field", `${label}需要是文字。`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, "bad_field", `${label}不能为空。`);
  if (trimmed.length > max) throw new HttpError(400, "bad_field", `${label}太长。`);
  return trimmed;
}

function requiredRunId(value: unknown): string | null {
  if (value === undefined) {
    throw new HttpError(400, "expected_run_required", "请传入当前运行节点 expectedRunId 以防止并发误操作。");
  }
  if (value === null || value === "" || value === "none") return null;
  return text(value, "运行", 1, 80);
}

export async function persistTaskAttachment(
  opts: { store: DeskStore; storage: AttachmentStorage },
  input: {
    taskId: string;
    stageRunId: string | null;
    uploadedByType: "human" | "agent";
    uploadedByName: string;
    filename: string;
    mime: string;
    filePath: string;
    size: number;
    sha256: string;
    tokenId?: string | null;
  },
): Promise<AttachmentRow> {
  const filename = downloadName(input.filename);
  const mime = normalizeMime(input.mime);
  const assertWritable = () => {
    if (input.stageRunId) assertStageRunCurrent(opts.store, input.taskId, input.stageRunId, input.tokenId);
    assertTaskNotClosed(requireTask(opts.store, input.taskId));
  };
  assertWritable();
  const id = newId("att");
  const key = opts.storage.objectKey(input.taskId, id);
  let saved;
  try {
    saved = await opts.storage.put(key, input.filePath, input.size, mime);
  } catch (error) {
    throw uploadFailure(error);
  }
  if (saved.sha256 !== input.sha256 || saved.size !== input.size) {
    await compensateStoredObject(opts, key);
    throw new HttpError(500, "internal", "附件校验失败。");
  }
  const row: AttachmentRow = {
    id,
    task_id: input.taskId,
    stage_run_id: input.stageRunId,
    filename,
    mime_type: mime,
    size_bytes: saved.size,
    sha256: saved.sha256,
    storage_backend: opts.storage.backend,
    storage_key: key,
    uploaded_by_type: input.uploadedByType,
    uploaded_by_name: input.uploadedByName,
    created_at: new Date().toISOString(),
  };
  try {
    opts.store.transaction(() => {
      assertWritable();
      opts.store.insertAttachment(row);
    });
  } catch (error) {
    await compensateStoredObject(opts, key);
    throw error;
  }
  return row;
}

export function assertStageRunCurrent(store: DeskStore, taskId: string, stageRunId: string, tokenId?: string | null): void {
  const token = tokenId ? store.getRunToken(tokenId) : null;
  const task = store.getTask(taskId);
  const run = store.getStageRun(stageRunId);
  const open = run != null && (run.status === "starting" || run.status === "running" || run.status === "waiting_human" || run.status === "waiting_timer" || run.status === "awaiting_delivery");
  if (
    !token ||
    token.revoked_at !== null ||
    token.task_id !== taskId ||
    token.stage_run_id !== stageRunId ||
    !task ||
    !run ||
    run.task_id !== taskId ||
    task.current_run_id !== run.id
  ) {
    throw new HttpError(401, "agent_auth", "令牌无效或已吊销。");
  }
  if (!open) throw new HttpError(409, "not_active", "这次运行已经结束。");
}

export async function sendTaskAttachment(
  c: Context,
  opts: { store: DeskStore; storage: AttachmentStorage },
  taskId: string,
  attId: string,
): Promise<Response> {
  const row = opts.store.getAttachment(attId);
  if (!row || row.task_id !== taskId) throw new HttpError(404, "not_found", "附件不存在。");
  if (row.storage_backend !== opts.storage.backend) {
    throw new HttpError(410, "storage_switched", "该附件存于旧存储后端，当前不可访问。");
  }
  const headers = attachmentContentHeaders(row.mime_type, c.req.query("inline") === "1", row.filename);
  const found = await opts.storage.get(row.storage_key);
  if (!found) throw new HttpError(404, "not_found", "附件文件不存在。");
  const web = Readable.toWeb(found.stream) as ReadableStream;
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Content-Type", headers.contentType);
  c.header("Content-Disposition", headers.contentDisposition);
  if (found.size != null) c.header("Content-Length", String(found.size));
  return c.body(web);
}
