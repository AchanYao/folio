import type Database from "better-sqlite3";
import type { SessionWatchHandoffResult, SessionWatchStartPhase } from "@shared/dto/session-watches.js";
import { newId } from "../crypto.js";

export type SessionWatchHandoffKind = "creation" | "migration_manifest" | "migration" | "cancel" | "invalidate";
export type SessionWatchHandoffPhase = "proof_only" | "manifest" | "preflight" | "final" | "final_alias" | "committed" | "aborted";

export type SessionWatchHandoffRow = {
  id: string;
  token_id: string;
  task_id: string | null;
  kind: SessionWatchHandoffKind;
  phase: SessionWatchHandoffPhase;
  start_phase: SessionWatchStartPhase | null;
  handoff_id: string;
  record_key: string | null;
  core_digest: string | null;
  request_digest: string | null;
  cutover_id: string | null;
  cutover_seq: number | null;
  creation_event_seq: number | null;
  cancel_slot_json: string | null;
  token_invalidation_gen: number;
  connection_id: string | null;
  endpoint_generation: number | null;
  server_id: string | null;
  paseo_agent_id: string | null;
  result: SessionWatchHandoffResult | "active" | "superseded" | "revoked";
  reason: string | null;
  proof_expires_at: string | null;
  watch_expires_at: string | null;
  created_at: string;
  updated_at: string;
};

export type SessionWatchGuardRow = {
  id: string;
  guard_type: "cancel_slot" | "cancel_intent" | "invalidate_token_creation" | "recipient_archived" | "migration_cutover";
  guard_key: string;
  generation: number;
  token_id: string | null;
  site_id: string | null;
  connection_id: string | null;
  endpoint_generation: number | null;
  server_id: string | null;
  paseo_agent_id: string | null;
  task_id: string | null;
  record_key: string | null;
  business_base_url: string | null;
  token_invalidation_gen: number | null;
  supersedes_cutover_id: string | null;
  status: "active" | "superseded" | "revoked" | null;
  payload_json: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
};

export type CancelSlotSnapshot = {
  exactKey: string;
  exactGen: number;
  hostKey: string;
  hostGen: number;
};

export function exactCancelSlotKey(input: {
  tokenId: string;
  sourceKind: "manual" | "creation";
  connectionId: string;
  endpointGeneration: number;
  serverId: string;
  paseoAgentId: string;
  taskId: string;
}): string {
  return `exact:${input.tokenId}:${input.sourceKind}:${input.connectionId}:${input.endpointGeneration}:${input.serverId}:${input.paseoAgentId}:${input.taskId}`;
}

export function hostCancelSlotKey(input: {
  tokenId: string;
  sourceKind: "manual" | "creation";
  serverId: string;
  paseoAgentId: string;
  taskId: string;
}): string {
  return `host:${input.tokenId}:${input.sourceKind}:${input.serverId}:${input.paseoAgentId}:${input.taskId}`;
}

export function recipientArchivedGuardKey(serverId: string, paseoAgentId: string): string {
  return `${serverId}\u0000${paseoAgentId}`;
}

export class SessionWatchHandoffsStore {
  constructor(private readonly db: Database.Database) {}

  // --- Guards ---

  getGuardGen(guardType: SessionWatchGuardRow["guard_type"], guardKey: string): number {
    const row = this.db.prepare(
      "SELECT generation FROM session_watch_guards WHERE guard_type = ? AND guard_key = ?",
    ).get(guardType, guardKey) as { generation: number } | undefined;
    return row?.generation ?? 0;
  }

  incrementGuardGen(guardType: SessionWatchGuardRow["guard_type"], guardKey: string, nowIso: string, extras?: {
    tokenId?: string | null;
    serverId?: string | null;
    paseoAgentId?: string | null;
    taskId?: string | null;
    recordKey?: string | null;
  }): number {
    this.db.prepare(
      `INSERT INTO session_watch_guards (
        id, guard_type, guard_key, generation, token_id, server_id, paseo_agent_id, task_id, record_key, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guard_type, guard_key) DO UPDATE SET
        generation = generation + 1,
        updated_at = excluded.updated_at`,
    ).run(
      newId("swgd"),
      guardType,
      guardKey,
      extras?.tokenId ?? null,
      extras?.serverId ?? null,
      extras?.paseoAgentId ?? null,
      extras?.taskId ?? null,
      extras?.recordKey ?? null,
      nowIso,
      nowIso,
    );
    return this.getGuardGen(guardType, guardKey);
  }

  captureCancelSlot(input: {
    tokenId: string;
    sourceKind: "manual" | "creation";
    connectionId: string;
    endpointGeneration: number;
    serverId: string;
    paseoAgentId: string;
    taskId: string;
  }): CancelSlotSnapshot {
    const exactKey = exactCancelSlotKey(input);
    const hostKey = hostCancelSlotKey(input);
    return {
      exactKey,
      exactGen: this.getGuardGen("cancel_slot", exactKey),
      hostKey,
      hostGen: this.getGuardGen("cancel_slot", hostKey),
    };
  }

  isCancelSlotEqual(snapshot: CancelSlotSnapshot): boolean {
    return this.getGuardGen("cancel_slot", snapshot.exactKey) === snapshot.exactGen
      && this.getGuardGen("cancel_slot", snapshot.hostKey) === snapshot.hostGen;
  }

  bumpCancelSlot(input: {
    tokenId: string;
    sourceKind: "manual" | "creation";
    connectionId?: string;
    endpointGeneration?: number;
    serverId: string;
    paseoAgentId: string;
    taskId: string;
    nowIso: string;
  }): void {
    const hostKey = hostCancelSlotKey(input);
    this.incrementGuardGen("cancel_slot", hostKey, input.nowIso, {
      tokenId: input.tokenId,
      serverId: input.serverId,
      paseoAgentId: input.paseoAgentId,
      taskId: input.taskId,
    });
    if (input.connectionId !== undefined && input.endpointGeneration !== undefined) {
      const exactKey = exactCancelSlotKey({
        tokenId: input.tokenId,
        sourceKind: input.sourceKind,
        connectionId: input.connectionId,
        endpointGeneration: input.endpointGeneration,
        serverId: input.serverId,
        paseoAgentId: input.paseoAgentId,
        taskId: input.taskId,
      });
      this.incrementGuardGen("cancel_slot", exactKey, input.nowIso, {
        tokenId: input.tokenId,
        serverId: input.serverId,
        paseoAgentId: input.paseoAgentId,
        taskId: input.taskId,
      });
    }
  }

  getTokenInvalidationGen(tokenId: string): number {
    return this.getGuardGen("invalidate_token_creation", tokenId);
  }

  incrementTokenInvalidationGen(tokenId: string, nowIso: string): number {
    return this.incrementGuardGen("invalidate_token_creation", tokenId, nowIso, { tokenId });
  }

  getRecipientArchivedGen(serverId: string, paseoAgentId: string): number {
    return this.getGuardGen("recipient_archived", recipientArchivedGuardKey(serverId, paseoAgentId));
  }

  incrementRecipientArchived(serverId: string, paseoAgentId: string, nowIso: string): number {
    return this.incrementGuardGen("recipient_archived", recipientArchivedGuardKey(serverId, paseoAgentId), nowIso, {
      serverId,
      paseoAgentId,
    });
  }

  hasCancelIntent(tokenId: string, recordKey: string): boolean {
    return this.getGuardGen("cancel_intent", `${tokenId}:${recordKey}`) > 0;
  }

  recordCancelIntent(tokenId: string, recordKey: string, taskId: string, nowIso: string): void {
    this.incrementGuardGen("cancel_intent", `${tokenId}:${recordKey}`, nowIso, { tokenId, taskId, recordKey });
  }

  // --- Cutovers ---

  insertCutover(input: {
    cutoverId: string;
    tokenId: string;
    siteId: string;
    connectionId: string;
    endpointGeneration: number;
    serverId: string;
    businessBaseUrl: string;
    tokenInvalidationGen: number;
    supersedesCutoverId: string | null;
    nowIso: string;
  }): SessionWatchGuardRow {
    this.db.prepare(
      `INSERT INTO session_watch_guards (
        id, guard_type, guard_key, generation, token_id, site_id, connection_id,
        endpoint_generation, server_id, business_base_url, token_invalidation_gen,
        supersedes_cutover_id, status, created_at, updated_at, revoked_at
      ) VALUES (?, 'migration_cutover', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
    ).run(
      input.cutoverId,
      input.cutoverId,
      input.tokenId,
      input.siteId,
      input.connectionId,
      input.endpointGeneration,
      input.serverId,
      input.businessBaseUrl,
      input.tokenInvalidationGen,
      input.supersedesCutoverId,
      input.nowIso,
      input.nowIso,
    );
    return this.getCutover(input.cutoverId)!;
  }

  getCutover(cutoverId: string): SessionWatchGuardRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_guards WHERE guard_type = 'migration_cutover' AND guard_key = ?",
    ).get(cutoverId) as SessionWatchGuardRow | undefined) ?? null;
  }

  listCutovers(): SessionWatchGuardRow[] {
    return this.db.prepare(
      "SELECT * FROM session_watch_guards WHERE guard_type = 'migration_cutover' ORDER BY created_at DESC, id DESC",
    ).all() as SessionWatchGuardRow[];
  }

  setCutoverStatus(cutoverId: string, status: "superseded" | "revoked", nowIso: string): boolean {
    const info = this.db.prepare(
      `UPDATE session_watch_guards
       SET status = ?,
           updated_at = ?,
           revoked_at = CASE WHEN ? = 'revoked' THEN COALESCE(revoked_at, ?) ELSE revoked_at END
       WHERE guard_type = 'migration_cutover' AND guard_key = ? AND status = 'active'`,
    ).run(status, nowIso, status, nowIso, cutoverId);
    return info.changes === 1;
  }

  // --- Handoffs ---

  getHandoff(tokenId: string, kind: SessionWatchHandoffKind, handoffId: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_handoffs WHERE token_id = ? AND kind = ? AND handoff_id = ?",
    ).get(tokenId, kind, handoffId) as SessionWatchHandoffRow | undefined) ?? null;
  }

  getHandoffByIdAnyKind(tokenId: string, handoffId: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      `SELECT * FROM session_watch_handoffs
       WHERE token_id = ? AND handoff_id = ?
       ORDER BY CASE kind WHEN 'creation' THEN 0 WHEN 'migration' THEN 1 ELSE 2 END, created_at DESC
       LIMIT 1`,
    ).get(tokenId, handoffId) as SessionWatchHandoffRow | undefined) ?? null;
  }

  getManifestItem(cutoverId: string, recordKey: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_handoffs WHERE kind = 'migration_manifest' AND cutover_id = ? AND record_key = ?",
    ).get(cutoverId, recordKey) as SessionWatchHandoffRow | undefined) ?? null;
  }

  getActiveManifestByRecordKey(recordKey: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_handoffs WHERE kind = 'migration_manifest' AND record_key = ? AND result = 'active'",
    ).get(recordKey) as SessionWatchHandoffRow | undefined) ?? null;
  }

  listManifestItems(cutoverId: string): SessionWatchHandoffRow[] {
    return this.db.prepare(
      "SELECT * FROM session_watch_handoffs WHERE kind = 'migration_manifest' AND cutover_id = ? ORDER BY created_at ASC, id ASC",
    ).all(cutoverId) as SessionWatchHandoffRow[];
  }

  getFinalMigrationByRecordKey(recordKey: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      "SELECT * FROM session_watch_handoffs WHERE kind = 'migration' AND phase = 'final' AND record_key = ?",
    ).get(recordKey) as SessionWatchHandoffRow | undefined) ?? null;
  }

  findTokenHandoffByRecordKey(tokenId: string, recordKey: string): SessionWatchHandoffRow | null {
    return (this.db.prepare(
      `SELECT * FROM session_watch_handoffs
       WHERE token_id = ? AND record_key = ?
         AND kind IN ('migration', 'migration_manifest')
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    ).get(tokenId, recordKey) as SessionWatchHandoffRow | undefined) ?? null;
  }

  listCreationProofOnlyForTokenTask(input: {
    tokenId: string;
    taskId: string;
    paseoAgentId?: string;
    serverId?: string;
    connectionId?: string;
  }): SessionWatchHandoffRow[] {
    const clauses = ["token_id = ?", "kind = 'creation'", "phase = 'proof_only'", "task_id = ?"];
    const params: unknown[] = [input.tokenId, input.taskId];
    if (input.paseoAgentId !== undefined) {
      clauses.push("paseo_agent_id = ?");
      params.push(input.paseoAgentId);
    }
    if (input.serverId !== undefined) {
      clauses.push("server_id = ?");
      params.push(input.serverId);
    }
    if (input.connectionId !== undefined) {
      clauses.push("connection_id = ?");
      params.push(input.connectionId);
    }
    return this.db.prepare(
      `SELECT * FROM session_watch_handoffs WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC`,
    ).all(...params) as SessionWatchHandoffRow[];
  }

  listPendingUnverifiedMigrationsForTask(taskId: string): SessionWatchHandoffRow[] {
    return this.db.prepare(
      `SELECT * FROM session_watch_handoffs
       WHERE kind = 'migration' AND phase = 'final' AND result = 'pending' AND reason = 'delivery_unverified' AND task_id = ?
       ORDER BY created_at ASC, id ASC`,
    ).all(taskId) as SessionWatchHandoffRow[];
  }

  listAllPendingUnverifiedMigrations(): SessionWatchHandoffRow[] {
    return this.db.prepare(
      `SELECT * FROM session_watch_handoffs
       WHERE kind = 'migration' AND phase = 'final' AND result = 'pending' AND reason = 'delivery_unverified'
       ORDER BY created_at ASC, id ASC`,
    ).all() as SessionWatchHandoffRow[];
  }

  earliestPendingMigrationExpiry(): string | null {
    const row = this.db.prepare(
      `SELECT MIN(watch_expires_at) AS next_at
       FROM session_watch_handoffs
       WHERE kind = 'migration' AND phase = 'final' AND result = 'pending' AND watch_expires_at IS NOT NULL`,
    ).get() as { next_at: string | null } | undefined;
    return row?.next_at ?? null;
  }

  insertHandoff(row: SessionWatchHandoffRow): void {
    this.db.prepare(
      `INSERT INTO session_watch_handoffs (
        id, token_id, task_id, kind, phase, start_phase, handoff_id, record_key,
        core_digest, request_digest, cutover_id, cutover_seq, creation_event_seq,
        cancel_slot_json, token_invalidation_gen, connection_id, endpoint_generation,
        server_id, paseo_agent_id, result, reason, proof_expires_at, watch_expires_at,
        created_at, updated_at
      ) VALUES (
        @id, @token_id, @task_id, @kind, @phase, @start_phase, @handoff_id, @record_key,
        @core_digest, @request_digest, @cutover_id, @cutover_seq, @creation_event_seq,
        @cancel_slot_json, @token_invalidation_gen, @connection_id, @endpoint_generation,
        @server_id, @paseo_agent_id, @result, @reason, @proof_expires_at, @watch_expires_at,
        @created_at, @updated_at
      )`,
    ).run(row);
  }

  updateHandoffResult(input: {
    id: string;
    phase?: SessionWatchHandoffPhase;
    result: SessionWatchHandoffRow["result"];
    reason: string | null;
    updatedAt: string;
  }): void {
    if (input.phase) {
      this.db.prepare(
        "UPDATE session_watch_handoffs SET phase = ?, result = ?, reason = ?, updated_at = ? WHERE id = ?",
      ).run(input.phase, input.result, input.reason, input.updatedAt, input.id);
      return;
    }
    this.db.prepare(
      "UPDATE session_watch_handoffs SET result = ?, reason = ?, updated_at = ? WHERE id = ?",
    ).run(input.result, input.reason, input.updatedAt, input.id);
  }

  casStartPhase(id: string, expected: SessionWatchStartPhase, next: SessionWatchStartPhase, updatedAt: string): boolean {
    const info = this.db.prepare(
      "UPDATE session_watch_handoffs SET start_phase = ?, updated_at = ? WHERE id = ? AND start_phase = ?",
    ).run(next, updatedAt, id, expected);
    return info.changes === 1;
  }

  abortCreationHandoff(id: string, reason: string, updatedAt: string): void {
    this.db.prepare(
      `UPDATE session_watch_handoffs
       SET phase = 'aborted', start_phase = 'aborted_deleted', result = 'ignored', reason = ?, updated_at = ?
       WHERE id = ?`,
    ).run(reason, updatedAt, id);
  }

  deactivateManifestItems(cutoverId: string, result: "superseded" | "revoked", updatedAt: string): number {
    const info = this.db.prepare(
      "UPDATE session_watch_handoffs SET result = ?, updated_at = ? WHERE kind = 'migration_manifest' AND cutover_id = ? AND result = 'active'",
    ).run(result, updatedAt, cutoverId);
    return info.changes;
  }

  revokePendingForToken(tokenId: string, nowIso: string, alsoRevokeManifests: boolean): void {
    this.db.prepare(
      `UPDATE session_watch_handoffs
       SET phase = 'aborted', result = 'ignored', reason = 'canceled_before_commit', updated_at = ?
       WHERE token_id = ? AND kind = 'creation' AND phase = 'proof_only'`,
    ).run(nowIso, tokenId);
    this.db.prepare(
      `UPDATE session_watch_handoffs
       SET result = 'ignored', reason = 'canceled_before_commit', updated_at = ?
       WHERE token_id = ? AND kind = 'migration' AND phase = 'final' AND result = 'pending'`,
    ).run(nowIso, tokenId);
    this.db.prepare(
      `UPDATE session_watch_guards
       SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?), updated_at = ?
       WHERE guard_type = 'migration_cutover' AND token_id = ? AND status = 'active'`,
    ).run(nowIso, nowIso, tokenId);
    if (alsoRevokeManifests) {
      this.db.prepare(
        `UPDATE session_watch_handoffs
         SET result = 'revoked', updated_at = ?
         WHERE token_id = ? AND kind = 'migration_manifest' AND result = 'active'`,
      ).run(nowIso, tokenId);
    }
  }
}
