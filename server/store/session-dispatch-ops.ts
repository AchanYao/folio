import type Database from "better-sqlite3";

export type SessionDispatchOpRow = {
  actor_token_id: string;
  idempotency_key: string;
  request_hash: string;
  task_id: string;
  response_json: string;
  created_at: string;
};

/**
 * Single-write idempotency store for `dispatch_from_session` (A4).
 * Rows are inserted inside the dispatch transaction and never mutated post-commit.
 */
export class SessionDispatchOpsStore {
  constructor(private readonly db: Database.Database) {}

  getOp(actorTokenId: string, idempotencyKey: string): SessionDispatchOpRow | null {
    return (
      (this.db
        .prepare("SELECT * FROM session_dispatch_ops WHERE actor_token_id = ? AND idempotency_key = ?")
        .get(actorTokenId, idempotencyKey) as SessionDispatchOpRow | undefined) ?? null
    );
  }

  insertOp(row: SessionDispatchOpRow): void {
    this.db
      .prepare(
        `INSERT INTO session_dispatch_ops(actor_token_id, idempotency_key, request_hash, task_id, response_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.actor_token_id,
        row.idempotency_key,
        row.request_hash,
        row.task_id,
        row.response_json,
        row.created_at,
      );
  }

  findBoundTaskIdForAgent(
    agentId: string,
    endpoints: ReadonlyArray<{ connectionId: string; endpointGeneration: number | null }>,
    excludeTaskId: string | null = null,
  ): string | null {
    for (const endpoint of endpoints) {
      const row = endpoint.endpointGeneration === null
        ? (excludeTaskId
            ? this.db.prepare(
                `SELECT task_id FROM stage_runs
                 WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled' AND task_id <> ?
                 ORDER BY started_at DESC, rowid DESC LIMIT 1`,
              ).get(endpoint.connectionId, agentId, excludeTaskId) as { task_id: string } | undefined
            : this.db.prepare(
                `SELECT task_id FROM stage_runs
                 WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled'
                 ORDER BY started_at DESC, rowid DESC LIMIT 1`,
              ).get(endpoint.connectionId, agentId) as { task_id: string } | undefined)
        : (excludeTaskId
            ? this.db.prepare(
                `SELECT task_id FROM stage_runs
                 WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled'
                   AND COALESCE(paseo_endpoint_generation, 0) = ? AND task_id <> ?
                 ORDER BY started_at DESC, rowid DESC LIMIT 1`,
              ).get(endpoint.connectionId, agentId, endpoint.endpointGeneration, excludeTaskId) as { task_id: string } | undefined
            : this.db.prepare(
                `SELECT task_id FROM stage_runs
                 WHERE connection_id = ? AND paseo_agent_id = ? AND status <> 'canceled'
                   AND COALESCE(paseo_endpoint_generation, 0) = ?
                 ORDER BY started_at DESC, rowid DESC LIMIT 1`,
              ).get(endpoint.connectionId, agentId, endpoint.endpointGeneration) as { task_id: string } | undefined);
      if (row?.task_id) return row.task_id;
    }
    return null;
  }
}
