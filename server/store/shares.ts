import type Database from "better-sqlite3";

export type TaskShareLinkRow = {
  id: string;
  task_id: string;
  token_hash: string;
  include_comments: number;
  include_workflow: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
};

export class SharesStore {
  constructor(private readonly db: Database.Database) {}

  insertTaskShareLink(row: TaskShareLinkRow): void {
    this.db.prepare(`INSERT INTO task_share_links(
      id, task_id, token_hash, include_comments, include_workflow, expires_at, revoked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.id, row.task_id, row.token_hash, row.include_comments, row.include_workflow, row.expires_at, row.revoked_at, row.created_at,
    );
  }

  listTaskShareLinks(taskId: string): TaskShareLinkRow[] {
    return this.db.prepare("SELECT * FROM task_share_links WHERE task_id = ? ORDER BY created_at DESC, id DESC").all(taskId) as TaskShareLinkRow[];
  }

  getTaskShareLink(id: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE id = ?").get(id) as TaskShareLinkRow | undefined) ?? null;
  }

  findTaskShareLinkByHash(hash: string): TaskShareLinkRow | null {
    return (this.db.prepare("SELECT * FROM task_share_links WHERE token_hash = ?").get(hash) as TaskShareLinkRow | undefined) ?? null;
  }

  revokeTaskShareLink(id: string, taskId: string, revokedAt: string): boolean {
    return this.db.prepare("UPDATE task_share_links SET revoked_at = ? WHERE id = ? AND task_id = ? AND revoked_at IS NULL")
      .run(revokedAt, id, taskId).changes === 1;
  }

  deleteAllTaskShareLinks(): void {
    this.db.prepare("DELETE FROM task_share_links").run();
  }
}