import { effectiveHostWeight, parseResourceClaimsJson } from "@shared/resource-pools.js";
import type { TokenPermission } from "@shared/token-permissions.js";
import { diffAuditedTemplates, type AuditedStage, type AuditedTemplateSide } from "@shared/template-diff.js";
import { httpError } from "./errors.js";
import { assertTemplateStagePermissions } from "./token-auth.js";
import { text } from "./http/validate.js";
import { parseOptimisticVersion } from "./optimistic-version.js";
import {
  maxRejectsOf,
  parseCatalogConnectionId,
  parseStages,
  parseWorkflowFlag,
  rejectLimitPromptOf,
  templateNeedsCatalogConnection,
} from "./domain/templates/stages.js";
import {
  type TemplateAuditOrigin,
  type TemplateAuditSide,
  type TemplateChangeAudit,
} from "./admin-audit.js";
import type { AdminAuditActor } from "./store/audit.js";
import type { FolioStore } from "./store/index.js";
import type { WorkflowTemplateRow } from "./store/templates.js";
import { rejectRetiredResourceFields } from "./domain/resource-pools/settings.js";
import { bindPortableStages } from "./template-stage-bind.js";

export function auditOriginOf(body: Record<string, unknown>, fallback: TemplateAuditOrigin): TemplateAuditOrigin {
  if (body.auditOrigin === undefined) return fallback;
  if (body.auditOrigin === "import") return "import";
  throw httpError(400, "bad_field", "template.audit_origin");
}

export function templateChangeAudit(actor: AdminAuditActor, origin: TemplateAuditOrigin): TemplateChangeAudit {
  return {
    actor,
    affected(snapshot) {
      return { origin, diff: diffAuditedTemplates(snapshot.before ? toAudited(snapshot.before) : null, toAudited(snapshot.after)) };
    },
  };
}

export function agentTemplateAudit(actor: { name: string; tokenId: string }, entry: "admin_rest" | "mcp", origin: TemplateAuditOrigin): TemplateChangeAudit {
  return templateChangeAudit({ actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry }, origin);
}

/**
 * Validates syntax outside the transaction, then runs existence check, mandatory
 * optimistic-lock version check, DB-dependent stage/catalog checks, and write
 * atomically in one BEGIN IMMEDIATE transaction.
 */
export function updateWorkflowTemplateFromBody(
  store: FolioStore,
  id: string,
  body: Record<string, unknown>,
  audit: TemplateChangeAudit | undefined,
  options: { requireCatalogConnection: boolean; permissions?: ReadonlySet<TokenPermission> },
): WorkflowTemplateRow {
  rejectRetiredResourceFields(body);
  const expectedVersion = parseOptimisticVersion(body.version);
  const name = body.name === undefined ? undefined : text(body.name, "模板名", 1, 80);
  const description = body.description === undefined ? undefined : text(body.description, "模板说明", 0, 2000);
  const maxRejects = body.maxRejects === undefined ? undefined : maxRejectsOf(body.maxRejects);
  const rejectLimitPrompt = body.rejectLimitPrompt === undefined ? undefined : rejectLimitPromptOf(body.rejectLimitPrompt);
  const archiveAgent = parseWorkflowFlag(body, "archiveAgentOnStageDeliver");
  const archiveWorkspace = parseWorkflowFlag(body, "archiveWorkspaceOnWorkflowComplete");
  const reuseStageAgent = parseWorkflowFlag(body, "reuseStageAgent");
  return store.transaction(() => {
    const current = store.templates.getWorkflowTemplate(id);
    if (!current) throw httpError(404, "not_found", "template.not_found");
    if (current.version !== expectedVersion) throw httpError(409, "conflict", "template.version_conflict");
    const currentStages = store.templates.listWorkflowStages(id);
    const stages = body.stages === undefined ? undefined : parseStages(bindPortableStages(currentStages, body.stages), { store, preserveIds: true });
    assertTemplateStagePermissions(options.permissions, currentStages, stages);
    const catalogConnectionId = body.catalogConnectionId === undefined ? undefined : parseCatalogConnectionId(store, body.catalogConnectionId);
    if (options.requireCatalogConnection) {
      const effectiveStages = stages ?? currentStages;
      const effectiveCatalog = catalogConnectionId === undefined ? current.catalog_connection_id : catalogConnectionId;
      if (templateNeedsCatalogConnection(effectiveStages) && !effectiveCatalog) {
        throw httpError(400, "catalog_connection_required", "template.catalog_connection_required");
      }
    }
    const updated = store.templates.updateWorkflowTemplate(id, {
      name,
      description,
      catalog_connection_id: catalogConnectionId,
      max_rejects: maxRejects,
      reject_limit_prompt: rejectLimitPrompt,
      archive_agent_on_stage_deliver: archiveAgent,
      archive_workspace_on_workflow_complete: archiveWorkspace,
      reuse_stage_agent: reuseStageAgent,
      expected_version: expectedVersion,
      updated_at: new Date().toISOString(),
      stages,
    }, audit);
    if (!updated) throw httpError(404, "not_found", "template.not_found");
    return updated;
  });
}

function toAudited(side: TemplateAuditSide): AuditedTemplateSide {
  return {
    row: {
      name: side.row.name,
      description: side.row.description,
      catalog_connection_id: side.row.catalog_connection_id,
      max_rejects: side.row.max_rejects,
      reject_limit_prompt: side.row.reject_limit_prompt,
      archive_agent_on_stage_deliver: side.row.archive_agent_on_stage_deliver ?? 0,
      archive_workspace_on_workflow_complete: side.row.archive_workspace_on_workflow_complete ?? 0,
      reuse_stage_agent: side.row.reuse_stage_agent ?? 0,
    },
    stages: side.stages.map((stage): AuditedStage => ({
      id: stage.id,
      position: stage.position,
      name: stage.name,
      kind: stage.kind,
      promptTemplate: stage.prompt_template,
      autoAdvance: stage.auto_advance === 1,
      isolateWorkspace: stage.isolate_workspace === 1,
      modelCandidates: parseJson(stage.model_candidates_json),
      defaultRejectPosition: stage.default_reject_position,
      allowAgentEditTask: stage.allow_agent_edit_task === 1,
      allowAgentSpawnTasks: stage.allow_agent_spawn_tasks === 1,
      allowAgentEditFutureStages: stage.allow_agent_edit_future_stages === 1,
      timeoutSeconds: stage.timeout_seconds,
      timeoutEscalation: stage.timeout_escalation,
      hostWeight: stage.kind === "agent" ? effectiveHostWeight(stage) : null,
      resourceClaims: (() => {
        const parsed = parseResourceClaimsJson(stage.resource_claims_json ?? "[]");
        return parsed.ok ? parsed.claims : stage.resource_claims_json;
      })(),
      roleId: stage.role_id,
      sharedPromptId: stage.shared_prompt_id,
      delaySeconds: stage.delay_seconds,
      waitUntil: stage.wait_until,
      waitUntilTime: stage.wait_until_time,
      waitTimezone: stage.wait_timezone,
      connectionId: stage.connection_id,
      cwd: stage.cwd,
    })),
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
}
