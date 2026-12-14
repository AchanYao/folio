import type Database from "better-sqlite3";
import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "./crypto.js";
import { HttpError } from "./errors.js";

export type AdminAuditActor = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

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
  timeout_seconds: number | null;
  timeout_escalation: string | null;
  max_concurrency: number | null;
  concurrency_key: string | null;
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

export function insertAdminAudit(
  db: Database.Database,
  action: string,
  subject: { id: string; name: string },
  actor: AdminAuditActor,
  affected: unknown,
  now: string,
): string {
  const id = newId("aud");
  db.prepare(
    `INSERT INTO admin_audit_logs(
      id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, action, subject.id, subject.name, actor.actorType, actor.actorName, actor.actorTokenId, actor.entry, JSON.stringify(affected), now);
  return id;
}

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

export function listTemplateAudits(db: Database.Database, templateId: string, limit: number): TemplateAuditDto[] {
  const rows = db.prepare(
    `SELECT id, action, actor_type, actor_name, entry, affected_json, created_at
     FROM admin_audit_logs
     WHERE subject_id = ? AND action LIKE 'workflow_template.%'
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  ).all(templateId, limit) as Array<{
    id: string;
    action: string;
    actor_type: HumanAgentActorType;
    actor_name: string;
    entry: AdminAuditEntry;
    affected_json: string;
    created_at: string;
  }>;
  return rows.map((row) => {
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
  });
}

export function templateAuditLimit(value: string | undefined): number {
  if (!value) return 20;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new HttpError(400, "bad_limit", "limit 必须是 1 到 100 的整数。");
  return parsed;
}
