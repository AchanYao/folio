import type Database from "better-sqlite3";
import { HUMAN_ACTOR_NAME } from "@shared/human-identity.js";
import { newId } from "../../crypto.js";
import { CLIENT_TOKEN_COLUMNS } from "./001-base-schema.js";
import { ensureColumn } from "./helpers.js";

export function ensureCommentAndTaskStatusMigrations(db: Database.Database): void {
  ensureColumn(db, "comments", "notification_json", "notification_json TEXT");
  ensureColumn(db, "comments", "mentions_json", "mentions_json TEXT");
  ensureColumn(db, "comments", "notify_submission_id", "notify_submission_id TEXT");
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_comments_notify_submission
        ON comments(task_id, notify_submission_id) WHERE notify_submission_id IS NOT NULL`);
  ensureColumn(db, "tasks", "completed_at", "completed_at TEXT");
  ensureColumn(db, "tasks", "acceptance_checklist_revision", "acceptance_checklist_revision INTEGER NOT NULL DEFAULT 0");
  db.exec(`
        UPDATE tasks SET status = 'backlog' WHERE status = 'ready'; UPDATE tasks SET status = 'awaiting_review' WHERE workflow_state = 'waiting_timer' AND status = 'in_progress';
        UPDATE tasks SET completed_at = COALESCE((
          SELECT created_at FROM activity
          WHERE task_id = tasks.id AND kind = 'accepted' ORDER BY rowid DESC LIMIT 1
        ), updated_at)
        WHERE status = 'done' AND completed_at IS NULL
      `);
}

export function migrateClientTokens(db: Database.Database): void {
  ensureColumn(db, "agent_tokens", "scope", "scope TEXT NOT NULL DEFAULT 'admin'");
  ensureColumn(db, "agent_tokens", "can_approve_human_stages", "can_approve_human_stages INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "tasks", "owner_agent_key", "owner_agent_key TEXT");
  const tokenColumns = db.pragma("table_info(agent_tokens)") as Array<{ name: string }>;
  if (tokenColumns.some(({ name }) => name === "agent_key")) {
    // Remove the legacy token key, including any FK, before dropping the identity table.
    db.exec(`
        CREATE TABLE agent_tokens_new (${CLIENT_TOKEN_COLUMNS});
        INSERT INTO agent_tokens_new (id, name, token_hash, token_prefix, created_at, revoked_at)
          SELECT id, name, token_hash, token_prefix, created_at, revoked_at FROM agent_tokens;
        DROP TABLE agent_tokens;
        ALTER TABLE agent_tokens_new RENAME TO agent_tokens;
      `);
  } else if (!tokenColumns.some(({ name }) => name === "permissions_json")) {
    db.exec(`UPDATE agent_tokens SET scope = 'admin', can_approve_human_stages = 1
        WHERE scope IS NOT 'admin' OR can_approve_human_stages IS NOT 1`);
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_identities'").get()) {
    db.exec(`UPDATE tasks SET owner_name = COALESCE(
        (SELECT display_name FROM agent_identities WHERE agent_key = tasks.owner_agent_key), owner_name)
        WHERE (owner_type = 'agent' OR owner_agent_key IS NOT NULL) AND TRIM(owner_name) = ''`);
  }
  db.exec(`
      UPDATE tasks SET owner_type = 'human', owner_agent_key = NULL
        WHERE owner_type = 'agent' OR owner_agent_key IS NOT NULL;
      DROP TABLE IF EXISTS agent_identities;
    `);
}
export function backfillLegacyModelCandidates(db: Database.Database): void {
  for (const table of ["workflow_stages", "task_stages"]) {
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!columns.has("provider") || !columns.has("model_candidates_json")) continue;
    const mode = columns.has("mode_id") ? "mode_id" : "NULL";
    const thinking = columns.has("thinking_option_id") ? "thinking_option_id" : "NULL";
    db.exec(`
        UPDATE ${table}
        SET model_candidates_json = json_array(json_object(
          'provider', provider,
          'modeId', ${mode},
          'thinkingOptionId', ${thinking}
        ))
        WHERE provider IS NOT NULL
          AND length(trim(provider)) > 0
          AND (
            model_candidates_json IS NULL
            OR model_candidates_json = '[]'
            OR model_candidates_json = ''
          )
      `);
  }
}
export function archiveOpenBlockers(db: Database.Database): void {
  const exists = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'blockers'").get();
  if (!exists) return;
  const rows = db.prepare(`
      SELECT body, source, actor_name, task_id
      FROM blockers
      WHERE resolved_at IS NULL
        AND EXISTS (SELECT 1 FROM tasks WHERE tasks.id = blockers.task_id)
      ORDER BY created_at ASC
    `).all() as Array<{ body: string; source: string; actor_name: string; task_id: string }>;
  const now = new Date().toISOString();
  const insert = db.prepare(
    "INSERT INTO activity(id, task_id, actor_type, actor_name, kind, body, created_at) VALUES (?, ?, 'system', 'Folio', 'blocker_archived', ?, ?)",
  );
  for (const row of rows) {
    const actorName = row.source === "human" ? HUMAN_ACTOR_NAME : row.actor_name;
    insert.run(newId("act"), row.task_id, `归档未解除阻塞（${row.source}/${actorName}）：${row.body}`, now);
  }
  db.exec("DROP TABLE IF EXISTS blockers");
}
export function dropAllowAgentRejectColumn(db: Database.Database): void {
  for (const table of ["workflow_stages", "task_stages"]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === "allow_agent_reject")) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN allow_agent_reject`);
    }
  }
}
export function migrateRejectBudget(db: Database.Database): void {
  for (const [owner, stages, foreignKey] of [
    ["workflow_templates", "workflow_stages", "template_id"],
    ["tasks", "task_stages", "task_id"],
  ]) {
    ensureColumn(db, owner, "max_rejects", "max_rejects INTEGER NOT NULL DEFAULT 3");
    const columns = db.prepare(`PRAGMA table_info(${stages})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "max_rejects")) continue;
    // The older CHECK constraints (and agent kind aliases) are rebuilt after this transaction.
    db.exec(`
        UPDATE ${owner} SET max_rejects = MIN(20, MAX(1, COALESCE((
          SELECT MAX(max_rejects) FROM ${stages}
          WHERE ${stages}.${foreignKey} = ${owner}.id AND kind IN ('agent', 'agent_auto', 'agent_human')
        ), 3)));
        ALTER TABLE ${stages} DROP COLUMN max_rejects;
      `);
  }
  db.exec("UPDATE tasks SET auto_reject_source_stage_id = NULL WHERE auto_reject_source_stage_id IS NOT NULL");
}
export function migrateSchedulingPolicy(db: Database.Database, schedulingSettingKey: string): void {
  const columns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "scheduling_policy")) return;
  const stored = db.prepare("SELECT value FROM settings WHERE key = ?").get(schedulingSettingKey) as { value: string } | undefined;
  if ((stored?.value ?? null) === null) {
    const earlier = db.prepare("SELECT 1 AS ok FROM projects WHERE scheduling_policy = 'earlier_first' LIMIT 1").get();
    db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(schedulingSettingKey, JSON.stringify({
      schedulingPolicy: earlier ? "earlier_first" : "continue_current",
      version: 1,
      updatedAt: new Date().toISOString(),
    }));
  }
  db.exec("ALTER TABLE projects DROP COLUMN scheduling_policy");
}
