import type Database from "better-sqlite3";
import type {
  SessionWatchPendingKind,
  SessionWatchPendingState,
  SessionWatchStatus,
} from "@shared/dto/session-watches.js";

export type SessionWatchGrantRow = {
  id: string;
  token_hash: string;
  token_prefix: string;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  parent_token_id: string | null;
  require_parent_token: number;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
};

export type SessionTaskWatchRow = {
  id: string;
  grant_id: string;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  task_id: string;
  status: SessionWatchStatus;
  watch_generation: number;
  cursor_seq: number;
  active_attention_key: string | null;
  active_attention_round: number;
  last_notified_key: string | null;
  last_notified_seq: number;
  pending_kind: SessionWatchPendingKind | null;
  pending_key: string | null;
  pending_reason: string | null;
  pending_round: number;
  pending_event_seq: number;
  pending_message_id: string | null;
  pending_message_text: string | null;
  pending_state: SessionWatchPendingState;
  pending_attempts: number;
  pending_next_attempt_at: string | null;
  pending_last_error: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
};

export type SessionWatchTargetKey = {
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  taskId: string;
};

export class SessionWatchesStore {
  constructor(private db: Database.Database) {}

  insertGrant(row: SessionWatchGrantRow): void {
    this.db.prepare(
      `INSERT INTO session_watch_grants (
        id, token_hash, token_prefix, connection_id, endpoint_generation, server_id,
        paseo_agent_id, parent_token_id, require_parent_token, created_at, expires_at, revoked_at, last_used_at
      ) VALUES (
        @id, @token_hash, @token_prefix, @connection_id, @endpoint_generation, @server_id,
        @paseo_agent_id, @parent_token_id, @require_parent_token, @created_at, @expires_at, @revoked_at, @last_used_at
      )`,
    ).run(row);
  }

  getGrant(id: string): SessionWatchGrantRow | null {
    return (this.db.prepare("SELECT * FROM session_watch_grants WHERE id = ?").get(id) as SessionWatchGrantRow | undefined) ?? null;
  }

  findGrantByHash(tokenHash: string): SessionWatchGrantRow | null {
    return (this.db.prepare("SELECT * FROM session_watch_grants WHERE token_hash = ?").get(tokenHash) as SessionWatchGrantRow | undefined) ?? null;
  }

  listGrants(): SessionWatchGrantRow[] {
    return this.db.prepare("SELECT * FROM session_watch_grants ORDER BY created_at DESC, id DESC").all() as SessionWatchGrantRow[];
  }

  touchGrantUsed(id: string, at: string): void {
    this.db.prepare("UPDATE session_watch_grants SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  revokeGrant(id: string, at: string): boolean {
    const info = this.db.prepare(
      "UPDATE session_watch_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
    ).run(at, id);
    return info.changes > 0;
  }

  revokeWatchesForGrant(grantId: string, at: string): number {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET status = 'revoked',
           watch_generation = watch_generation + 1,
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE grant_id = ? AND status = 'active'`,
    ).run(at, at, grantId);
    return info.changes;
  }

  revokeWatchesForParentToken(parentTokenId: string, at: string): number {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET status = 'revoked',
           watch_generation = watch_generation + 1,
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE status = 'active'
         AND grant_id IN (SELECT id FROM session_watch_grants WHERE parent_token_id = ?)`,
    ).run(at, at, parentTokenId);
    return info.changes;
  }

  getWatch(id: string): SessionTaskWatchRow | null {
    return (this.db.prepare("SELECT * FROM session_task_watches WHERE id = ?").get(id) as SessionTaskWatchRow | undefined) ?? null;
  }

  getWatchByTarget(target: SessionWatchTargetKey): SessionTaskWatchRow | null {
    return (this.db.prepare(
      `SELECT * FROM session_task_watches
       WHERE connection_id = ? AND endpoint_generation = ? AND server_id = ? AND paseo_agent_id = ? AND task_id = ?`,
    ).get(target.connectionId, target.endpointGeneration, target.serverId, target.paseoAgentId, target.taskId) as SessionTaskWatchRow | undefined) ?? null;
  }

  insertWatch(row: SessionTaskWatchRow): void {
    this.db.prepare(
      `INSERT INTO session_task_watches (
        id, grant_id, connection_id, endpoint_generation, server_id, paseo_agent_id, task_id,
        status, watch_generation, cursor_seq, active_attention_key, active_attention_round,
        last_notified_key, last_notified_seq, pending_kind, pending_key, pending_reason,
        pending_round, pending_event_seq, pending_message_id, pending_message_text,
        pending_state, pending_attempts, pending_next_attempt_at, pending_last_error,
        created_at, updated_at, ended_at
      ) VALUES (
        @id, @grant_id, @connection_id, @endpoint_generation, @server_id, @paseo_agent_id, @task_id,
        @status, @watch_generation, @cursor_seq, @active_attention_key, @active_attention_round,
        @last_notified_key, @last_notified_seq, @pending_kind, @pending_key, @pending_reason,
        @pending_round, @pending_event_seq, @pending_message_id, @pending_message_text,
        @pending_state, @pending_attempts, @pending_next_attempt_at, @pending_last_error,
        @created_at, @updated_at, @ended_at
      )`,
    ).run(row);
  }

  alignActiveWatchOnRead(input: {
    id: string;
    expectedGeneration: number;
    grantId: string;
    cursorSeq: number;
    activeAttentionKey: string | null;
    lastNotifiedKey: string | null;
    lastNotifiedSeq: number;
    clearPendingAndBumpGeneration: boolean;
    updatedAt: string;
  }): boolean {
    if (input.clearPendingAndBumpGeneration) {
      const info = this.db.prepare(
        `UPDATE session_task_watches
         SET grant_id = ?,
             watch_generation = watch_generation + 1,
             cursor_seq = MAX(cursor_seq, ?),
             active_attention_key = ?,
             last_notified_key = ?,
             last_notified_seq = MAX(last_notified_seq, ?),
             pending_kind = NULL,
             pending_key = NULL,
             pending_reason = NULL,
             pending_round = 0,
             pending_event_seq = 0,
             pending_message_id = NULL,
             pending_message_text = NULL,
             pending_state = 'idle',
             pending_attempts = 0,
             pending_next_attempt_at = NULL,
             pending_last_error = NULL,
             updated_at = ?
         WHERE id = ? AND watch_generation = ? AND status = 'active' AND pending_state <> 'sending'`,
      ).run(
        input.grantId,
        input.cursorSeq,
        input.activeAttentionKey,
        input.lastNotifiedKey,
        input.lastNotifiedSeq,
        input.updatedAt,
        input.id,
        input.expectedGeneration,
      );
      return info.changes === 1;
    }
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET grant_id = ?,
           cursor_seq = MAX(cursor_seq, ?),
           active_attention_key = COALESCE(?, active_attention_key),
           last_notified_key = COALESCE(?, last_notified_key),
           last_notified_seq = MAX(last_notified_seq, ?),
           updated_at = ?
       WHERE id = ? AND watch_generation = ? AND status = 'active'`,
    ).run(
      input.grantId,
      input.cursorSeq,
      input.activeAttentionKey,
      input.lastNotifiedKey,
      input.lastNotifiedSeq,
      input.updatedAt,
      input.id,
      input.expectedGeneration,
    );
    return info.changes === 1;
  }

  replacePendingMessageId(input: {
    id: string;
    expectedGeneration: number;
    expectedMessageId: string;
    nextMessageId: string;
    nextAttemptAt: string;
    updatedAt: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET pending_message_id = ?,
           pending_state = 'queued',
           pending_attempts = 0,
           pending_next_attempt_at = ?,
           pending_last_error = NULL,
           updated_at = ?
       WHERE id = ? AND watch_generation = ? AND status = 'active' AND pending_message_id = ?`,
    ).run(
      input.nextMessageId,
      input.nextAttemptAt,
      input.updatedAt,
      input.id,
      input.expectedGeneration,
      input.expectedMessageId,
    );
    return info.changes === 1;
  }

  reactivateWatch(input: {
    id: string;
    expectedGeneration: number;
    grantId: string;
    serverId: string;
    cursorSeq: number;
    activeAttentionKey: string | null;
    activeAttentionRound: number;
    lastNotifiedKey: string | null;
    lastNotifiedSeq: number;
    nowIso: string;
  }): SessionTaskWatchRow | null {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET grant_id = ?,
           server_id = ?,
           status = 'active',
           watch_generation = watch_generation + 1,
           cursor_seq = ?,
           active_attention_key = ?,
           active_attention_round = ?,
           last_notified_key = ?,
           last_notified_seq = ?,
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = NULL
       WHERE id = ? AND watch_generation = ?`,
    ).run(
      input.grantId,
      input.serverId,
      input.cursorSeq,
      input.activeAttentionKey,
      input.activeAttentionRound,
      input.lastNotifiedKey,
      input.lastNotifiedSeq,
      input.nowIso,
      input.id,
      input.expectedGeneration,
    );
    return info.changes === 1 ? this.getWatch(input.id) : null;
  }

  listActiveWatchesForSession(connectionId: string, endpointGeneration: number, serverId: string, paseoAgentId: string): SessionTaskWatchRow[] {
    return this.db.prepare(
      `SELECT * FROM session_task_watches
       WHERE connection_id = ? AND endpoint_generation = ? AND server_id = ? AND paseo_agent_id = ? AND status = 'active'
       ORDER BY created_at DESC, id DESC`,
    ).all(connectionId, endpointGeneration, serverId, paseoAgentId) as SessionTaskWatchRow[];
  }

  listActiveWatchesForTask(taskId: string): SessionTaskWatchRow[] {
    return this.db.prepare(
      "SELECT * FROM session_task_watches WHERE task_id = ? AND status = 'active' ORDER BY created_at ASC, id ASC",
    ).all(taskId) as SessionTaskWatchRow[];
  }

  listAllActiveWatches(): SessionTaskWatchRow[] {
    return this.db.prepare(
      "SELECT * FROM session_task_watches WHERE status = 'active' ORDER BY updated_at ASC, id ASC",
    ).all() as SessionTaskWatchRow[];
  }

  listDuePendingWatches(nowIso: string, limit = 50): SessionTaskWatchRow[] {
    return this.db.prepare(
      `SELECT * FROM session_task_watches
       WHERE status = 'active'
         AND pending_state IN ('queued', 'retry', 'unconfirmed')
         AND (pending_next_attempt_at IS NULL OR pending_next_attempt_at <= ?)
       ORDER BY COALESCE(pending_next_attempt_at, updated_at) ASC, id ASC
       LIMIT ?`,
    ).all(nowIso, limit) as SessionTaskWatchRow[];
  }

  nextPendingAttemptAt(): string | null {
    const row = this.db.prepare(
      `SELECT MIN(pending_next_attempt_at) AS next_at
       FROM session_task_watches
       WHERE status = 'active'
         AND pending_state IN ('queued', 'retry', 'unconfirmed')
         AND pending_next_attempt_at IS NOT NULL`,
    ).get() as { next_at: string | null } | undefined;
    return row?.next_at ?? null;
  }

  recoverInterruptedSending(nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET pending_state = 'unconfirmed',
           pending_next_attempt_at = ?,
           updated_at = ?
       WHERE status = 'active' AND pending_state = 'sending'`,
    ).run(nowIso, nowIso);
    return info.changes;
  }

  requeueConnectionPending(connectionId: string, nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET pending_next_attempt_at = ?,
           updated_at = ?
       WHERE status = 'active'
         AND connection_id = ?
         AND pending_state IN ('queued', 'retry', 'unconfirmed')`,
    ).run(nowIso, nowIso, connectionId);
    return info.changes;
  }

  updateReconciledWatch(input: {
    id: string;
    expectedGeneration: number;
    cursorSeq: number;
    activeAttentionKey: string | null;
    activeAttentionRound: number;
    pendingKind: SessionWatchPendingKind | null;
    pendingKey: string | null;
    pendingReason: string | null;
    pendingRound: number;
    pendingEventSeq: number;
    pendingMessageId: string | null;
    pendingMessageText: string | null;
    pendingState: SessionWatchPendingState;
    pendingAttempts: number;
    pendingNextAttemptAt: string | null;
    pendingLastError: string | null;
    updatedAt: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET cursor_seq = ?,
           active_attention_key = ?,
           active_attention_round = ?,
           pending_kind = ?,
           pending_key = ?,
           pending_reason = ?,
           pending_round = ?,
           pending_event_seq = ?,
           pending_message_id = ?,
           pending_message_text = ?,
           pending_state = ?,
           pending_attempts = ?,
           pending_next_attempt_at = ?,
           pending_last_error = ?,
           updated_at = ?
       WHERE id = ? AND watch_generation = ? AND status = 'active'`,
    ).run(
      input.cursorSeq,
      input.activeAttentionKey,
      input.activeAttentionRound,
      input.pendingKind,
      input.pendingKey,
      input.pendingReason,
      input.pendingRound,
      input.pendingEventSeq,
      input.pendingMessageId,
      input.pendingMessageText,
      input.pendingState,
      input.pendingAttempts,
      input.pendingNextAttemptAt,
      input.pendingLastError,
      input.updatedAt,
      input.id,
      input.expectedGeneration,
    );
    return info.changes === 1;
  }

  claimPendingForSending(id: string, expectedGeneration: number, expectedMessageId: string, updatedAt: string): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET pending_state = 'sending',
           pending_attempts = pending_attempts + 1,
           pending_next_attempt_at = NULL,
           updated_at = ?
       WHERE id = ? AND watch_generation = ? AND status = 'active'
         AND pending_message_id = ?
         AND pending_state IN ('queued', 'retry', 'unconfirmed')`,
    ).run(updatedAt, id, expectedGeneration, expectedMessageId);
    return info.changes === 1;
  }

  markDeliverySucceeded(input: {
    id: string;
    expectedGeneration: number;
    expectedMessageId: string;
    nextStatus: "active" | "completed" | "closed";
    activeAttentionKey: string | null;
    lastNotifiedKey: string;
    lastNotifiedSeq: number;
    nowIso: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET status = ?,
           active_attention_key = ?,
           last_notified_key = ?,
           last_notified_seq = MAX(last_notified_seq, ?),
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = CASE WHEN ? = 'active' THEN NULL ELSE COALESCE(ended_at, ?) END
       WHERE id = ? AND watch_generation = ? AND status = 'active'
         AND pending_message_id = ?`,
    ).run(
      input.nextStatus,
      input.activeAttentionKey,
      input.lastNotifiedKey,
      input.lastNotifiedSeq,
      input.nowIso,
      input.nextStatus,
      input.nowIso,
      input.id,
      input.expectedGeneration,
      input.expectedMessageId,
    );
    return info.changes === 1;
  }

  markDeliveryPendingRetry(input: {
    id: string;
    expectedGeneration: number;
    expectedMessageId: string;
    pendingState: "retry" | "unconfirmed";
    incrementAttempts: boolean;
    nextAttemptAt: string | null;
    lastError: string | null;
    updatedAt: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET pending_state = CASE WHEN pending_state = 'unconfirmed' THEN 'unconfirmed' ELSE ? END,
           pending_attempts = pending_attempts + ?,
           pending_next_attempt_at = ?,
           pending_last_error = ?,
           updated_at = ?
       WHERE id = ? AND watch_generation = ? AND status = 'active'
         AND pending_message_id = ?`,
    ).run(
      input.pendingState,
      input.incrementAttempts ? 1 : 0,
      input.nextAttemptAt,
      input.lastError,
      input.updatedAt,
      input.id,
      input.expectedGeneration,
      input.expectedMessageId,
    );
    return info.changes === 1;
  }

  endWatch(input: {
    id: string;
    expectedGeneration: number;
    status: Exclude<SessionWatchStatus, "active">;
    nowIso: string;
    cursorSeq?: number;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET status = ?,
           watch_generation = watch_generation + 1,
           cursor_seq = CASE WHEN ? IS NULL THEN cursor_seq ELSE MAX(cursor_seq, ?) END,
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE id = ? AND watch_generation = ? AND status = 'active'`,
    ).run(
      input.status,
      input.cursorSeq ?? null,
      input.cursorSeq ?? null,
      input.nowIso,
      input.nowIso,
      input.id,
      input.expectedGeneration,
    );
    return info.changes === 1;
  }

  endActiveWatchesForSession(input: {
    connectionId: string;
    endpointGeneration: number;
    serverId: string;
    paseoAgentId: string;
    status: Exclude<SessionWatchStatus, "active">;
    nowIso: string;
  }): number {
    const info = this.db.prepare(
      `UPDATE session_task_watches
       SET status = ?,
           watch_generation = watch_generation + 1,
           pending_kind = NULL,
           pending_key = NULL,
           pending_reason = NULL,
           pending_round = 0,
           pending_event_seq = 0,
           pending_message_id = NULL,
           pending_message_text = NULL,
           pending_state = 'idle',
           pending_attempts = 0,
           pending_next_attempt_at = NULL,
           pending_last_error = NULL,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE connection_id = ? AND endpoint_generation = ? AND server_id = ? AND paseo_agent_id = ? AND status = 'active'`,
    ).run(
      input.status,
      input.nowIso,
      input.nowIso,
      input.connectionId,
      input.endpointGeneration,
      input.serverId,
      input.paseoAgentId,
    );
    return info.changes;
  }

  isAgentBoundToStageRun(connectionId: string, paseoAgentId: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS n FROM stage_runs WHERE connection_id = ? AND paseo_agent_id = ? LIMIT 1",
    ).get(connectionId, paseoAgentId) as { n: number } | undefined;
    return row !== undefined;
  }
}
