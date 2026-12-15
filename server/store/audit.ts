import type Database from "better-sqlite3";
import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import { newId } from "../crypto.js";

export type AdminAuditActor = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

export type AdminAuditRow = {
  id: string;
  action: string;
  actor_type: HumanAgentActorType;
  actor_name: string;
  entry: AdminAuditEntry;
  affected_json: string;
  created_at: string;
};

export class AdminAuditStore {
  constructor(private readonly db: Database.Database) {}

  insert(
    action: string,
    subject: { id: string; name: string },
    actor: AdminAuditActor,
    affected: unknown,
    now: string,
  ): string {
    const id = newId("aud");
    this.db.prepare(
      `INSERT INTO admin_audit_logs(
        id, action, subject_id, subject_name, actor_type, actor_name, actor_token_id, entry, affected_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, action, subject.id, subject.name, actor.actorType, actor.actorName, actor.actorTokenId, actor.entry, JSON.stringify(affected), now);
    return id;
  }

  listTemplateAuditRows(templateId: string, limit: number): AdminAuditRow[] {
    return this.db.prepare(
      `SELECT id, action, actor_type, actor_name, entry, affected_json, created_at
       FROM admin_audit_logs
       WHERE subject_id = ? AND action LIKE 'workflow_template.%'
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    ).all(templateId, limit) as AdminAuditRow[];
  }
}