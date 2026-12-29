import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import type { AdminAuditRow, AdminAuditStore } from "./store/audit.js";
import { httpError } from "./errors.js";

export type TemplateAuditOrigin = "human_rest" | "admin_rest" | "mcp" | "import";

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