import { diffAuditedTemplates, type AuditedStage, type AuditedTemplateSide } from "@shared/template-diff.js";
import { HttpError } from "./errors.js";
import {
  type TemplateAuditOrigin,
  type TemplateAuditSide,
  type TemplateChangeAudit,
} from "./admin-audit.js";
import type { AdminAuditActor } from "./store/audit.js";

export function auditOriginOf(body: Record<string, unknown>, fallback: TemplateAuditOrigin): TemplateAuditOrigin {
  if (body.auditOrigin === undefined) return fallback;
  if (body.auditOrigin === "import") return "import";
  throw new HttpError(400, "bad_field", "auditOrigin 只能是 import。");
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
      maxConcurrency: stage.max_concurrency,
      concurrencyKey: stage.concurrency_key,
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
