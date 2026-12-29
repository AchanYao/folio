import type Database from "better-sqlite3";
import type {
  SessionWatchDeliveryState,
  SessionWatchOriginKind,
  SessionWatchPendingKind,
  SessionWatchSourceKind,
  SessionWatchStatus,
} from "@shared/dto/session-watches.js";
import { SessionWatchHandoffsStore } from "./session-watch-handoffs.js";

export type SessionWatchHeadRow = {
  id: string;
  server_id: string;
  paseo_agent_id: string;
  task_id: string;
  head_generation: number;
  cursor_seq: number;
  active_attention_key: string | null;
  active_attention_entered_seq: number | null;
  last_covered_attention_key: string | null;
  last_covered_attention_seq: number | null;
  last_covered_terminal_kind: string | null;
  last_covered_terminal_seq: number | null;
  blocked_round_kind: string | null;
  blocked_round_key: string | null;
  blocked_round_event_seq: number | null;
  created_at: string;
  updated_at: string;
};

export type SessionWatchSourceRow = {
  id: string;
  head_id: string;
  token_id: string | null;
  source_kind: SessionWatchSourceKind;
  origin_kind: SessionWatchOriginKind;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  task_id: string;
  status: SessionWatchStatus;
  source_generation: number;
  cursor_seq: number;
  activated_after_seq: number;
  expires_at: string | null;
  handoff_id: string | null;
  legacy_record_key: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
};

export type SessionWatchDeliveryRow = {
  id: string;
  head_id: string;
  task_id: string;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  kind: SessionWatchPendingKind;
  cycle_key: string;
  reason: string | null;
  event_seq: number;
  head_generation: number;
  message_id: string;
  message_text: string;
  canonical_payload_hash: string;
  delivery_state: SessionWatchDeliveryState;
  has_unknown_attempt: number;
  claim_nonce: string | null;
  attempts: number;
  next_attempt_at: string | null;
  host_anchor_json: string | null;
  replaced_from_delivery_id: string | null;
  is_legacy_readonly: number;
  legacy_watch_id: string | null;
  legacy_candidate_ids_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export const SITE_ID_SETTING_KEY = "folio.site_id.v1";

const ACTIVE_SOURCE_STATUSES = "'active', 'terminal_pending'";

export class SessionWatchesStore {
  readonly handoffs: SessionWatchHandoffsStore;

  constructor(private readonly db: Database.Database) {
    this.handoffs = new SessionWatchHandoffsStore(db);
  }

  siteId(): string {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(SITE_ID_SETTING_KEY) as { value: string } | undefined;
    return row?.value ?? "";
  }

  // --- Heads ---

  getHead(id: string): SessionWatchHeadRow | null {
    return (this.db.prepare("SELECT * FROM session_watch_heads WHERE id = ?").get(id) as SessionWatchHeadRow | undefined) ?? null;
  }

  getHeadByKey(serverId: string, paseoAgentId: string, taskId: string): SessionWatchHeadRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_heads WHERE server_id = ? AND paseo_agent_id = ? AND task_id = ?",
    ).get(serverId, paseoAgentId, taskId) as SessionWatchHeadRow | undefined) ?? null;
  }

  ensureHead(input: {
    id: string;
    serverId: string;
    paseoAgentId: string;
    taskId: string;
    cursorSeq: number;
    nowIso: string;
  }): SessionWatchHeadRow {
    const existing = this.getHeadByKey(input.serverId, input.paseoAgentId, input.taskId);
    if (existing) return existing;
    this.db.prepare(
      `INSERT OR IGNORE INTO session_watch_heads (
        id, server_id, paseo_agent_id, task_id, head_generation, cursor_seq,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(input.id, input.serverId, input.paseoAgentId, input.taskId, Math.max(0, input.cursorSeq), input.nowIso, input.nowIso);
    return this.getHeadByKey(input.serverId, input.paseoAgentId, input.taskId)!;
  }

  listHeadsForTask(taskId: string): SessionWatchHeadRow[] {
    return this.db.prepare(
      "SELECT * FROM session_watch_heads WHERE task_id = ? ORDER BY created_at ASC, id ASC",
    ).all(taskId) as SessionWatchHeadRow[];
  }

  listActiveHeadTaskIds(): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT task_id FROM session_watch_sources WHERE status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).all() as Array<{ task_id: string }>;
    return rows.map((row) => row.task_id);
  }

  updateHeadState(input: {
    id: string;
    cursorSeq: number;
    activeAttentionKey: string | null;
    activeAttentionEnteredSeq: number | null;
    updatedAt: string;
  }): void {
    this.db.prepare(
      `UPDATE session_watch_heads
       SET cursor_seq = MAX(cursor_seq, ?),
           active_attention_key = ?,
           active_attention_entered_seq = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(input.cursorSeq, input.activeAttentionKey, input.activeAttentionEnteredSeq, input.updatedAt, input.id);
  }

  markHeadCovered(input: {
    id: string;
    kind: SessionWatchPendingKind;
    cycleKey: string;
    eventSeq: number;
    updatedAt: string;
  }): void {
    if (input.kind === "attention") {
      this.db.prepare(
        `UPDATE session_watch_heads
         SET last_covered_attention_key = CASE WHEN ? >= COALESCE(last_covered_attention_seq, 0) THEN ? ELSE last_covered_attention_key END,
             last_covered_attention_seq = MAX(COALESCE(last_covered_attention_seq, 0), ?),
             blocked_round_kind = CASE WHEN blocked_round_kind = 'attention' AND blocked_round_key = ? THEN NULL ELSE blocked_round_kind END,
             blocked_round_key = CASE WHEN blocked_round_kind = 'attention' AND blocked_round_key = ? THEN NULL ELSE blocked_round_key END,
             blocked_round_event_seq = CASE WHEN blocked_round_kind = 'attention' AND blocked_round_key = ? THEN NULL ELSE blocked_round_event_seq END,
             updated_at = ?
         WHERE id = ?`,
      ).run(input.eventSeq, input.cycleKey, input.eventSeq, input.cycleKey, input.cycleKey, input.cycleKey, input.updatedAt, input.id);
      return;
    }
    this.db.prepare(
      `UPDATE session_watch_heads
       SET last_covered_terminal_kind = CASE WHEN ? >= COALESCE(last_covered_terminal_seq, 0) THEN ? ELSE last_covered_terminal_kind END,
           last_covered_terminal_seq = MAX(COALESCE(last_covered_terminal_seq, 0), ?),
           blocked_round_kind = CASE WHEN blocked_round_kind = ? THEN NULL ELSE blocked_round_kind END,
           blocked_round_key = CASE WHEN blocked_round_kind = ? THEN NULL ELSE blocked_round_key END,
           blocked_round_event_seq = CASE WHEN blocked_round_kind = ? THEN NULL ELSE blocked_round_event_seq END,
           updated_at = ?
       WHERE id = ?`,
    ).run(input.eventSeq, input.kind, input.eventSeq, input.kind, input.kind, input.kind, input.updatedAt, input.id);
  }

  setHeadBlockedRound(input: {
    id: string;
    kind: string | null;
    key: string | null;
    eventSeq: number | null;
    updatedAt: string;
  }): void {
    this.db.prepare(
      `UPDATE session_watch_heads
       SET blocked_round_kind = ?,
           blocked_round_key = ?,
           blocked_round_event_seq = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(input.kind, input.key, input.eventSeq, input.updatedAt, input.id);
  }

  bumpHeadGeneration(id: string, updatedAt: string): void {
    this.db.prepare(
      "UPDATE session_watch_heads SET head_generation = head_generation + 1, updated_at = ? WHERE id = ?",
    ).run(updatedAt, id);
  }

  // --- Sources ---

  getSource(id: string): SessionWatchSourceRow | null {
    return (this.db.prepare("SELECT * FROM session_watch_sources WHERE id = ?").get(id) as SessionWatchSourceRow | undefined) ?? null;
  }

  getSourceByTokenTarget(input: {
    tokenId: string;
    sourceKind: SessionWatchSourceKind;
    connectionId: string;
    endpointGeneration: number;
    serverId: string;
    paseoAgentId: string;
    taskId: string;
  }): SessionWatchSourceRow | null {
    return (this.db.prepare(
      `SELECT * FROM session_watch_sources
       WHERE token_id = ? AND source_kind = ? AND connection_id = ?
         AND endpoint_generation = ? AND server_id = ? AND paseo_agent_id = ? AND task_id = ?`,
    ).get(
      input.tokenId,
      input.sourceKind,
      input.connectionId,
      input.endpointGeneration,
      input.serverId,
      input.paseoAgentId,
      input.taskId,
    ) as SessionWatchSourceRow | undefined) ?? null;
  }

  listLiveSourcesForHead(headId: string): SessionWatchSourceRow[] {
    return this.db.prepare(
      `SELECT * FROM session_watch_sources
       WHERE head_id = ? AND status IN (${ACTIVE_SOURCE_STATUSES})
       ORDER BY created_at ASC, id ASC`,
    ).all(headId) as SessionWatchSourceRow[];
  }

  listLiveSourcesForToken(input: {
    tokenId: string;
    sourceKind: SessionWatchSourceKind;
    connectionId?: string;
    endpointGeneration?: number;
    serverId?: string;
    paseoAgentId?: string;
    taskId?: string;
    includeTerminalPending?: boolean;
  }): SessionWatchSourceRow[] {
    const clauses = ["token_id = ?", "source_kind = ?"];
    const params: unknown[] = [input.tokenId, input.sourceKind];
    if (input.includeTerminalPending) {
      clauses.push(`status IN (${ACTIVE_SOURCE_STATUSES})`);
    } else {
      clauses.push("status = 'active'");
    }
    if (input.connectionId !== undefined) {
      clauses.push("connection_id = ?");
      params.push(input.connectionId);
    }
    if (input.endpointGeneration !== undefined) {
      clauses.push("endpoint_generation = ?");
      params.push(input.endpointGeneration);
    }
    if (input.serverId !== undefined) {
      clauses.push("server_id = ?");
      params.push(input.serverId);
    }
    if (input.paseoAgentId !== undefined) {
      clauses.push("paseo_agent_id = ?");
      params.push(input.paseoAgentId);
    }
    if (input.taskId !== undefined) {
      clauses.push("task_id = ?");
      params.push(input.taskId);
    }
    return this.db.prepare(
      `SELECT * FROM session_watch_sources WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`,
    ).all(...params) as SessionWatchSourceRow[];
  }

  listLiveSourcesByRecordKey(tokenId: string, recordKey: string): SessionWatchSourceRow[] {
    return this.db.prepare(
      `SELECT * FROM session_watch_sources
       WHERE token_id = ? AND source_kind = 'creation' AND legacy_record_key = ? AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).all(tokenId, recordKey) as SessionWatchSourceRow[];
  }

  insertSource(row: SessionWatchSourceRow): void {
    this.db.prepare(
      `INSERT INTO session_watch_sources (
        id, head_id, token_id, source_kind, origin_kind, connection_id,
        endpoint_generation, server_id, paseo_agent_id, task_id, status,
        source_generation, cursor_seq, activated_after_seq, expires_at,
        handoff_id, legacy_record_key, created_at, updated_at, ended_at
      ) VALUES (
        @id, @head_id, @token_id, @source_kind, @origin_kind, @connection_id,
        @endpoint_generation, @server_id, @paseo_agent_id, @task_id, @status,
        @source_generation, @cursor_seq, @activated_after_seq, @expires_at,
        @handoff_id, @legacy_record_key, @created_at, @updated_at, @ended_at
      )`,
    ).run(row);
  }

  reactivateSource(input: {
    id: string;
    expectedGeneration: number;
    originKind: SessionWatchOriginKind;
    status: "active" | "terminal_pending";
    cursorSeq: number;
    activatedAfterSeq: number;
    expiresAt: string | null;
    handoffId: string | null;
    legacyRecordKey: string | null;
    updatedAt: string;
  }): SessionWatchSourceRow | null {
    const info = this.db.prepare(
      `UPDATE session_watch_sources
       SET origin_kind = ?,
           status = ?,
           source_generation = source_generation + 1,
           cursor_seq = ?,
           activated_after_seq = ?,
           expires_at = ?,
           handoff_id = ?,
           legacy_record_key = ?,
           updated_at = ?,
           ended_at = NULL
       WHERE id = ? AND source_generation = ?`,
    ).run(
      input.originKind,
      input.status,
      Math.max(0, input.cursorSeq),
      Math.max(0, input.activatedAfterSeq),
      input.expiresAt,
      input.handoffId,
      input.legacyRecordKey,
      input.updatedAt,
      input.id,
      input.expectedGeneration,
    );
    return info.changes === 1 ? this.getSource(input.id) : null;
  }

  endSource(id: string, status: Exclude<SessionWatchStatus, "active" | "terminal_pending">, nowIso: string): boolean {
    const info = this.db.prepare(
      `UPDATE session_watch_sources
       SET status = ?,
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE id = ? AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).run(status, nowIso, nowIso, id);
    return info.changes === 1;
  }

  endLiveSourcesForHead(headId: string, status: Exclude<SessionWatchStatus, "active" | "terminal_pending">, nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_sources
       SET status = ?,
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE head_id = ? AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).run(status, nowIso, nowIso, headId);
    return info.changes;
  }

  revokeCreationSourcesForToken(tokenId: string, nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_sources
       SET status = 'revoked',
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE token_id = ? AND source_kind = 'creation' AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).run(nowIso, nowIso, tokenId);
    return info.changes;
  }

  /** Revokes all watch sources, proof_only handoffs, pending migrations, and active cutovers for a revoked client token. */
  revokeAllForToken(tokenId: string, nowIso: string): number {
    const sourcesInfo = this.db.prepare(
      `UPDATE session_watch_sources
       SET status = 'revoked',
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE token_id = ? AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).run(nowIso, nowIso, tokenId);
    this.handoffs.revokePendingForToken(tokenId, nowIso, true);
    this.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
    return sourcesInfo.changes;
  }

  /** Atomically records a confirmed recipient archive across all aliases/tokens/sources. */
  archiveRecipientGuard(serverId: string, paseoAgentId: string, nowIso: string): number {
    const gen = this.handoffs.incrementRecipientArchived(serverId, paseoAgentId, nowIso);
    this.db.prepare(
      `UPDATE session_watch_sources
       SET status = 'archived',
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE server_id = ? AND paseo_agent_id = ? AND status IN (${ACTIVE_SOURCE_STATUSES})`,
    ).run(nowIso, nowIso, serverId, paseoAgentId);
    this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'abandoned',
           last_error = 'recipient_archived',
           next_attempt_at = NULL,
           updated_at = ?
       WHERE server_id = ? AND paseo_agent_id = ? AND is_legacy_readonly = 0 AND delivery_state = 'queued'`,
    ).run(nowIso, serverId, paseoAgentId);
    // Invalidate pre-archive proof_only creation proofs and pending migrations so unarchive cannot revive them.
    this.db.prepare(
      `UPDATE session_watch_handoffs
       SET phase = 'aborted',
           result = 'ignored',
           reason = 'recipient_archived',
           updated_at = ?
       WHERE server_id = ? AND paseo_agent_id = ? AND kind = 'creation' AND phase = 'proof_only'`,
    ).run(nowIso, serverId, paseoAgentId);
    this.db.prepare(
      `UPDATE session_watch_handoffs
       SET result = 'ignored',
           reason = 'recipient_archived',
           updated_at = ?
       WHERE server_id = ? AND paseo_agent_id = ? AND kind = 'migration' AND phase = 'final' AND result = 'pending'`,
    ).run(nowIso, serverId, paseoAgentId);
    return gen;
  }

  expireOverdueSources(nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_sources
       SET status = 'expired',
           source_generation = source_generation + 1,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE status IN (${ACTIVE_SOURCE_STATUSES}) AND expires_at IS NOT NULL AND expires_at <= ?`,
    ).run(nowIso, nowIso, nowIso);
    if (info.changes > 0) this.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
    return info.changes;
  }

  earliestActiveSourceExpiry(): string | null {
    const row = this.db.prepare(
      `SELECT MIN(expires_at) AS next_at
       FROM session_watch_sources
       WHERE status IN (${ACTIVE_SOURCE_STATUSES}) AND expires_at IS NOT NULL`,
    ).get() as { next_at: string | null } | undefined;
    return row?.next_at ?? null;
  }

  abandonQueuedDeliveriesWithoutLiveSources(nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'abandoned',
           last_error = 'no_live_source',
           next_attempt_at = NULL,
           updated_at = ?
       WHERE is_legacy_readonly = 0
         AND delivery_state = 'queued'
         AND NOT EXISTS (
           SELECT 1 FROM session_watch_sources s
           WHERE s.head_id = session_watch_deliveries.head_id
             AND s.status IN (${ACTIVE_SOURCE_STATUSES})
             AND s.activated_after_seq < session_watch_deliveries.event_seq
         )`,
    ).run(nowIso);
    return info.changes;
  }

  // --- Deliveries ---

  getDelivery(id: string): SessionWatchDeliveryRow | null {
    return (this.db.prepare("SELECT * FROM session_watch_deliveries WHERE id = ?").get(id) as SessionWatchDeliveryRow | undefined) ?? null;
  }

  findLiveDeliveryForRound(headId: string, kind: SessionWatchPendingKind, cycleKey: string, eventSeq: number): SessionWatchDeliveryRow | null {
    return (this.db.prepare(
      `SELECT * FROM session_watch_deliveries
       WHERE head_id = ? AND kind = ? AND cycle_key = ? AND event_seq = ?
         AND is_legacy_readonly = 0 AND delivery_state <> 'abandoned'
       LIMIT 1`,
    ).get(headId, kind, cycleKey, eventSeq) as SessionWatchDeliveryRow | undefined) ?? null;
  }

  listDeliveriesForHead(headId: string): SessionWatchDeliveryRow[] {
    return this.db.prepare(
      "SELECT * FROM session_watch_deliveries WHERE head_id = ? ORDER BY created_at DESC, id DESC",
    ).all(headId) as SessionWatchDeliveryRow[];
  }

  insertDelivery(row: SessionWatchDeliveryRow): boolean {
    const info = this.db.prepare(
      `INSERT OR IGNORE INTO session_watch_deliveries (
        id, head_id, task_id, connection_id, endpoint_generation, server_id, paseo_agent_id,
        kind, cycle_key, reason, event_seq, head_generation, message_id, message_text,
        canonical_payload_hash, delivery_state, has_unknown_attempt, claim_nonce, attempts,
        next_attempt_at, host_anchor_json, replaced_from_delivery_id,
        is_legacy_readonly, legacy_watch_id, legacy_candidate_ids_json, last_error, created_at, updated_at
      ) VALUES (
        @id, @head_id, @task_id, @connection_id, @endpoint_generation, @server_id, @paseo_agent_id,
        @kind, @cycle_key, @reason, @event_seq, @head_generation, @message_id, @message_text,
        @canonical_payload_hash, @delivery_state, @has_unknown_attempt, @claim_nonce, @attempts,
        @next_attempt_at, @host_anchor_json, @replaced_from_delivery_id,
        @is_legacy_readonly, @legacy_watch_id, @legacy_candidate_ids_json, @last_error, @created_at, @updated_at
      )`,
    ).run(row);
    return info.changes === 1;
  }

  listDueDeliveries(nowIso: string, limit = 50): SessionWatchDeliveryRow[] {
    return this.db.prepare(
      `SELECT * FROM session_watch_deliveries
       WHERE delivery_state IN ('queued', 'unconfirmed')
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY COALESCE(next_attempt_at, updated_at) ASC, id ASC
       LIMIT ?`,
    ).all(nowIso, limit) as SessionWatchDeliveryRow[];
  }

  nextPendingDeliveryAt(): string | null {
    const row = this.db.prepare(
      `SELECT MIN(next_attempt_at) AS next_at
       FROM session_watch_deliveries
       WHERE delivery_state IN ('queued', 'unconfirmed') AND next_attempt_at IS NOT NULL`,
    ).get() as { next_at: string | null } | undefined;
    return row?.next_at ?? null;
  }

  recoverInterruptedSending(nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'unconfirmed',
           has_unknown_attempt = 1,
           next_attempt_at = ?,
           updated_at = ?
       WHERE delivery_state = 'sending'`,
    ).run(nowIso, nowIso);
    return info.changes;
  }

  rescheduleQueuedDelivery(input: { id: string; nextAttemptAt: string; lastError: string | null; updatedAt: string }): boolean {
    return this.db.prepare(
      `UPDATE session_watch_deliveries SET next_attempt_at = ?, last_error = ?, updated_at = ?
       WHERE id = ? AND delivery_state = 'queued'`,
    ).run(input.nextAttemptAt, input.lastError, input.updatedAt, input.id).changes === 1;
  }

  requeueConnectionDeliveries(connectionId: string, nowIso: string): number {
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET next_attempt_at = ?,
           updated_at = ?
       WHERE delivery_state IN ('queued', 'unconfirmed')
         AND (
           connection_id = ?
           OR server_id IN (
             SELECT trim(server_id) FROM connections
             WHERE id = ? AND server_id IS NOT NULL AND trim(server_id) <> ''
           )
         )`,
    ).run(nowIso, nowIso, connectionId, connectionId);
    return info.changes;
  }

  claimDeliveryForSending(input: {
    id: string;
    claimNonce: string;
    hostAnchorJson: string | null;
    nowIso: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'sending',
           claim_nonce = ?,
           attempts = attempts + 1,
           next_attempt_at = NULL,
           host_anchor_json = COALESCE(?, host_anchor_json),
           updated_at = ?
       WHERE id = ? AND is_legacy_readonly = 0 AND delivery_state = 'queued' AND has_unknown_attempt = 0`,
    ).run(input.claimNonce, input.hostAnchorJson, input.nowIso, input.id);
    return info.changes === 1;
  }

  markDeliveryConfirmed(input: {
    id: string;
    claimNonce?: string | null;
    nowIso: string;
  }): boolean {
    const info = input.claimNonce
      ? this.db.prepare(
        `UPDATE session_watch_deliveries
         SET delivery_state = 'confirmed',
             next_attempt_at = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE id = ? AND claim_nonce = ? AND delivery_state IN ('sending', 'queued', 'unconfirmed')`,
      ).run(input.nowIso, input.id, input.claimNonce)
      : this.db.prepare(
        `UPDATE session_watch_deliveries
         SET delivery_state = 'confirmed',
             next_attempt_at = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE id = ? AND delivery_state IN ('sending', 'queued', 'unconfirmed')`,
      ).run(input.nowIso, input.id);
    return info.changes === 1;
  }

  markDeliveryUnconfirmed(input: {
    id: string;
    claimNonce?: string | null;
    latchUnknown: boolean;
    nextAttemptAt: string;
    lastError: string | null;
    updatedAt: string;
  }): boolean {
    const whereNonce = input.claimNonce ? " AND claim_nonce = ?" : "";
    const params: unknown[] = [
      input.latchUnknown ? 1 : 0,
      input.nextAttemptAt,
      input.lastError,
      input.updatedAt,
      input.id,
    ];
    if (input.claimNonce) params.push(input.claimNonce);
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'unconfirmed',
           has_unknown_attempt = CASE WHEN ? = 1 THEN 1 ELSE has_unknown_attempt END,
           next_attempt_at = ?,
           last_error = ?,
           updated_at = ?
       WHERE id = ?${whereNonce} AND delivery_state IN ('sending', 'queued', 'unconfirmed')`,
    ).run(...params);
    return info.changes === 1;
  }

  markDeliveryRetryable(input: {
    id: string;
    claimNonce: string;
    nextAttemptAt: string;
    lastError: string | null;
    updatedAt: string;
  }): boolean {
    const info = this.db.prepare(
      `UPDATE session_watch_deliveries
       SET delivery_state = 'queued',
           claim_nonce = NULL,
           next_attempt_at = ?,
           last_error = ?,
           updated_at = ?
       WHERE id = ? AND claim_nonce = ? AND has_unknown_attempt = 0 AND delivery_state = 'sending'`,
    ).run(input.nextAttemptAt, input.lastError, input.updatedAt, input.id, input.claimNonce);
    return info.changes === 1;
  }

  abandonDelivery(id: string, reason: string, updatedAt: string, claimNonce?: string | null): boolean {
    const info = claimNonce
      ? this.db.prepare(
        `UPDATE session_watch_deliveries
         SET delivery_state = 'abandoned',
             last_error = ?,
             next_attempt_at = NULL,
             updated_at = ?
         WHERE id = ? AND claim_nonce = ? AND delivery_state IN ('queued', 'sending', 'unconfirmed')`,
      ).run(reason, updatedAt, id, claimNonce)
      : this.db.prepare(
        `UPDATE session_watch_deliveries
         SET delivery_state = 'abandoned',
             last_error = ?,
             next_attempt_at = NULL,
             updated_at = ?
         WHERE id = ? AND delivery_state IN ('queued', 'unconfirmed')`,
      ).run(reason, updatedAt, id);
    return info.changes === 1;
  }

  isAgentBoundToStageRun(connectionId: string, paseoAgentId: string): boolean {
    const row = this.db.prepare(
      "SELECT 1 AS n FROM stage_runs WHERE connection_id = ? AND paseo_agent_id = ? LIMIT 1",
    ).get(connectionId, paseoAgentId) as { n: number } | undefined;
    return row !== undefined;
  }

  /**
   * Returns true if `paseoAgentId` is bound to any stage_run on a connection
   * whose server_id matches `serverId` OR whose server_id is unknown (cannot be
   * proven to belong to a different host).
   */
  isAgentStageBoundAcrossAliases(serverId: string, paseoAgentId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS n
       FROM stage_runs r
       LEFT JOIN connections c ON c.id = r.connection_id
       WHERE r.paseo_agent_id = ?
         AND (
           c.server_id IS NULL
           OR trim(c.server_id) = ''
           OR trim(c.server_id) = ?
           OR r.paseo_endpoint_generation IS NULL
           OR c.endpoint_generation IS NULL
           OR r.paseo_endpoint_generation != c.endpoint_generation
         )
       LIMIT 1`,
    ).get(paseoAgentId, serverId) as { n: number } | undefined;
    return row !== undefined;
  }
}
