import type Database from "better-sqlite3";
import type { TokenScope } from "@shared/token-permissions.js";

export type TokenRow = {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  scope: TokenScope;
  can_approve_human_stages: 0 | 1;
  permissions_json: string | null;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
};

export type SessionRow = {
  id: string;
  csrf: string;
  created_at: string;
  expires_at: string;
};

export type RunTokenRow = {
  id: string;
  stage_run_id: string;
  task_id: string;
  token_hash: string;
  actor_name: string;
  created_at: string;
  revoked_at: string | null;
};

export class AuthStore {
  constructor(private readonly db: Database.Database) {}

  listTokens(): TokenRow[] {
    return this.db.prepare("SELECT * FROM agent_tokens ORDER BY created_at DESC").all() as TokenRow[];
  }

  insertToken(row: TokenRow): void {
    this.db
      .prepare(
        `INSERT INTO agent_tokens(
          id, name, token_hash, token_prefix, scope, can_approve_human_stages, permissions_json, expires_at, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.token_hash,
        row.token_prefix,
        row.scope,
        row.can_approve_human_stages,
        row.permissions_json,
        row.expires_at,
        row.created_at,
        row.revoked_at,
      );
  }

  getToken(id: string): TokenRow | null {
    return (this.db.prepare("SELECT * FROM agent_tokens WHERE id = ?").get(id) as TokenRow | undefined) ?? null;
  }

  revokeToken(id: string, revokedAt: string): void {
    this.db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(revokedAt, id);
  }

  findTokenByHash(hash: string): TokenRow | null {
    return (
      (this.db.prepare("SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(hash) as
        | TokenRow
        | undefined) ?? null
    );
  }

  insertSession(row: SessionRow): void {
    this.db
      .prepare("INSERT INTO sessions(id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(row.id, row.csrf, row.created_at, row.expires_at);
  }

  getSession(id: string): SessionRow | null {
    return (this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined) ?? null;
  }

  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  insertRunToken(row: RunTokenRow): void {
    this.db
      .prepare(
        "INSERT INTO run_tokens(id, stage_run_id, task_id, token_hash, actor_name, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.stage_run_id, row.task_id, row.token_hash, row.actor_name, row.created_at, row.revoked_at);
  }

  findRunTokenByHash(hash: string): RunTokenRow | null {
    return (
      (this.db.prepare("SELECT * FROM run_tokens WHERE token_hash = ? AND revoked_at IS NULL").get(hash) as RunTokenRow | undefined) ??
      null
    );
  }

  getRunToken(id: string): RunTokenRow | null {
    return (this.db.prepare("SELECT * FROM run_tokens WHERE id = ?").get(id) as RunTokenRow | undefined) ?? null;
  }

  rebindRevokedRunToken(id: string, run: { id: string; task_id: string }, actorName: string): boolean {
    return this.db.prepare(`UPDATE run_tokens SET stage_run_id = ?, actor_name = ?, revoked_at = NULL
      WHERE id = ? AND task_id = ? AND revoked_at IS NOT NULL`).run(run.id, actorName, id, run.task_id).changes === 1;
  }

  listRunTokens(stageRunId: string): RunTokenRow[] {
    return this.db.prepare("SELECT * FROM run_tokens WHERE stage_run_id = ? ORDER BY created_at ASC").all(stageRunId) as RunTokenRow[];
  }

  revokeRunToken(id: string, revokedAt: string): void {
    this.db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE id = ?").run(revokedAt, id);
  }

  revokeRunTokens(stageRunId: string, revokedAt: string): void {
    this.db
      .prepare("UPDATE run_tokens SET revoked_at = ? WHERE stage_run_id = ? AND revoked_at IS NULL")
      .run(revokedAt, stageRunId);
  }

  revokeTaskRunTokens(taskId: string, revokedAt: string): void {
    this.db.prepare("UPDATE run_tokens SET revoked_at = ? WHERE task_id = ? AND revoked_at IS NULL").run(revokedAt, taskId);
  }

  activeRunTokens(stageRunId: string): RunTokenRow[] {
    return this.db
      .prepare("SELECT * FROM run_tokens WHERE stage_run_id = ? AND revoked_at IS NULL ORDER BY created_at ASC")
      .all(stageRunId) as RunTokenRow[];
  }
}
