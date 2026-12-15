import type { Hono } from "hono";
import { FOLIO_LANGUAGE_HEADER, MAX_JSON_BYTES } from "@shared/types.js";
import { exportTemplateShare } from "@shared/template-share.js";
import { stringifyTemplateShare } from "@shared/template-yaml.js";
import { listTemplateAudits, templateAuditLimit } from "../../admin-audit.js";
import { newId } from "../../crypto.js";
import { drainTaskProjects } from "../../domain/stage-slot.js";
import type { WorkflowEngine } from "../../domain/workflow.js";
import { applyTemplateTaskMigration, planTemplateTaskMigration } from "../../domain/template-batch-migration.js";
import {
  maxRejectsOf,
  parseCatalogConnectionId,
  parseStages,
  parseWorkflowFlag,
  rejectLimitPromptOf,
  shareParseDeps,
  templateNeedsCatalogConnection,
} from "../../domain/templates/stages.js";
import { HttpError } from "../../errors.js";
import { readBoundedBody, readJsonObject } from "../../http-body.js";
import { text } from "../../http/validate.js";
import { requestLanguage } from "../../i18n.js";
import { presentTemplate } from "../../present.js";
import type { DeskStore } from "../../store/index.js";
import { seedStandardWorkflowTemplate, type WorkflowTemplateRow } from "../../store/templates.js";
import { auditOriginOf, templateChangeAudit } from "../../template-change.js";
import { deletedTemplateOrThrow, type TemplateDeleteAudit } from "../../template-deletion.js";
import { decodeShareBody, wantsYaml } from "../../template-document.js";
import { previewTemplateImport } from "../../template-share-parse.js";
import { importPreviewResponse } from "../../template-share-preview.js";
import { bindPortableStages } from "../../template-stage-bind.js";
import { readStrictBody, requireHuman, type AppEnv } from "./context.js";

function humanTemplateDeleteAudit(name: string): TemplateDeleteAudit {
  return { actorType: "human", actorName: name, actorTokenId: null, entry: "human_rest" };
}

// Drafts add local bindings and, when editing, stage IDs to the portable content.
const MAX_TEMPLATE_DRAFT_BYTES = 2 * MAX_JSON_BYTES;
const TEMPLATE_DRAFT_SIZE_ERROR = "模板草稿 JSON 不能超过 2 MiB。";

function rejectRunShare(c: { req: { header(name: string): string | undefined } }): void {
  if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) {
    throw new HttpError(403, "forbidden", "阶段令牌不能导入或导出流程模板。");
  }
}

export function mountHumanTemplatesApi(app: Hono<AppEnv>, opts: { store: DeskStore; engine: WorkflowEngine }): void {
  app.get("/api/templates", (c) => {
    requireHuman(c, opts.store);
    return c.json({ templates: opts.store.templates.listWorkflowTemplates().map((row) => presentTemplate(opts.store, row)) });
  });

  app.post("/api/templates/seed-defaults", (c) => {
    requireHuman(c, opts.store);
    const seeded = seedStandardWorkflowTemplate(opts.store.templates);
    const row = opts.store.templates.getWorkflowTemplate(seeded.id);
    if (!row) throw new HttpError(500, "internal", "预设模板没有写上。");
    return c.json({ template: presentTemplate(opts.store, row), created: seeded.created }, seeded.created ? 201 : 200);
  });

  // Both share actions require the same CSRF and same-origin checks as template writes.
  app.post("/api/templates/:id/export", (c) => {
    rejectRunShare(c);
    requireHuman(c, opts.store);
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
    requireHuman(c, opts.store);
    const bytes = await readBoundedBody(c.req.raw, MAX_JSON_BYTES, "模板内容不能超过 1 MiB。");
    const preview = previewTemplateImport(decodeShareBody(bytes), shareParseDeps());
    return c.json(importPreviewResponse(opts.store, preview, c.req.query("targetTemplateId")?.trim() ?? ""));
  });

  app.post("/api/templates", async (c) => {
    const actor = requireHuman(c, opts.store);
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
    requireHuman(c, opts.store);
    const row = opts.store.templates.getWorkflowTemplate(c.req.param("id"));
    if (!row) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ template: presentTemplate(opts.store, row) });
  });

  app.get("/api/templates/:id/references", (c) => {
    requireHuman(c, opts.store);
    const preview = opts.store.templates.previewWorkflowTemplateReferences(c.req.param("id"));
    if (!preview) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json(preview);
  });

  app.patch("/api/templates/:id", async (c) => {
    const actor = requireHuman(c, opts.store);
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
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    if (!opts.store.templates.getWorkflowTemplate(id)) throw new HttpError(404, "not_found", "流程模板不存在。");
    return c.json({ audits: listTemplateAudits(opts.store.audit, id, templateAuditLimit(c.req.query("limit"))) });
  });

  app.post("/api/templates/:id/task-migration/preview", (c) => {
    requireHuman(c, opts.store);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const migration = planTemplateTaskMigration(opts.store, c.req.param("id"), request.explicit ? request.language : undefined);
    return c.json({ migration });
  });

  app.post("/api/templates/:id/task-migration", async (c) => {
    const actor = requireHuman(c, opts.store);
    const request = requestLanguage(c.req.header(FOLIO_LANGUAGE_HEADER));
    const body = await readStrictBody(c);
    const migration = applyTemplateTaskMigration(opts.store, c.req.param("id"), body.entries, actor, request.explicit ? request.language : undefined);
    await drainTaskProjects(opts.engine, opts.store, migration.results.filter((item) => item.outcome === "migrated").map((item) => item.taskId));
    return c.json({ migration });
  });

  app.delete("/api/templates/:id", (c) => {
    const actor = requireHuman(c, opts.store);
    const deleted = deletedTemplateOrThrow(opts.store.templates.deleteWorkflowTemplate(c.req.param("id"), humanTemplateDeleteAudit(actor.name)));
    return c.json({ ok: true, ...deleted });
  });
}