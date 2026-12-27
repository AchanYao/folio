import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import type { AdminAuditActor, AdminAuditRow, AdminAuditStore } from "./store/audit.js";
import { httpError } from "./errors.js";

export type TemplateAuditOrigin = "human_rest" | "admin_rest" | "mcp" | "import";

export type TemplateAuditStage = {
  id: string;
  position: number;
  name: string;
  kind: string;
  prompt_template: string;
  auto_advance: number;
  isolate_workspace: number;
  model_candidates_json: string;
  default_reject_position: number | null;
  allow_agent_edit_task: number;
  allow_agent_spawn_tasks: number;
  allow_agent_edit_future_stages: number;
  allow_agent_submit_setup_proposal: number;
  allow_agent_dispatch: number;
  timeout_seconds: number | null;
  timeout_escalation: string | null;
  host_weight: number | null;
  resource_claims_json: string;
  role_id: string | null;
  shared_prompt_id?: string | null;
  delay_seconds: number | null;
  wait_until: string | null;
  wait_until_time: string | null;
  wait_timezone: string | null;
  connection_id: string | null;
  cwd: string | null;
};

export type TemplateAuditSide = {
  row: {
    name: string;
    description: string;
    catalog_connection_id: string | null;
    max_rejects: number;
    reject_limit_prompt: string;
    archive_agent_on_stage_deliver?: number;
    archive_workspace_on_workflow_complete?: number;
    reuse_stage_agent?: number;
  };
  stages: TemplateAuditStage[];
};

export type TemplateChangeAudit = {
  actor: AdminAuditActor;
  affected: (snapshot: { before: TemplateAuditSide | null; after: TemplateAuditSide }) => unknown;
};

export type TemplateAuditDto = {
  id: string;
  action: string;
  actorType: HumanAgentActorType;
  actorName: string;
  entry: AdminAuditEntry;
  origin: string;
  diff: unknown;
  createdAt: string;
};

export function listTemplateAudits(audit: AdminAuditStore, templateId: string, limit: number): TemplateAuditDto[] {
  return audit.listTemplateAuditRows(templateId, limit).map(presentTemplateAudit);
}

function presentTemplateAudit(row: AdminAuditRow): TemplateAuditDto {
  let affected: unknown;
  try {
    affected = JSON.parse(row.affected_json) as unknown;
  } catch {
    affected = {};
  }
  const record = affected && typeof affected === "object" && !Array.isArray(affected) ? affected as Record<string, unknown> : {};
  const origin = typeof record.origin === "string" ? record.origin : row.entry;
  const diff = "diff" in record ? record.diff : affected;
  return {
    id: row.id,
    action: row.action,
    actorType: row.actor_type,
    actorName: row.actor_name,
    entry: row.entry,
    origin,
    diff,
    createdAt: row.created_at,
  };
}

export function templateAuditLimit(value: string | undefined): number {
  if (!value) return 20;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw httpError(400, "bad_limit", "agent.limit_range");
  return parsed;
}