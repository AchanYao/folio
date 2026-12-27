import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  LEGACY_12_TOKEN_PERMISSIONS,
  TOKEN_PERMISSIONS,
  isTokenExpired,
  normalizeTokenPermissions,
  parseStoredTokenPermissions,
  type TokenPermission,
} from "@shared/token-permissions.js";
import { ensureColumn } from "./helpers.js";
import type { IncrementalMigration } from "./types.js";

function tableExists(db: Database.Database, name: string): boolean {
  const row = db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(name) as { n: number } | undefined;
  return row !== undefined;
}

function isExactLegacy12(perms: readonly TokenPermission[] | null): boolean {
  if (!perms || perms.length !== LEGACY_12_TOKEN_PERMISSIONS.length) return false;
  const expected = normalizeTokenPermissions([...LEGACY_12_TOKEN_PERMISSIONS]);
  return perms.every((perm, index) => perm === expected[index]);
}

function minExpiry(a: string | null, b: string | null): string | null {
  const aMs = a ? Date.parse(a) : NaN;
  const bMs = b ? Date.parse(b) : NaN;
  const hasA = Number.isFinite(aMs);
  const hasB = Number.isFinite(bMs);
  if (hasA && hasB) return new Date(Math.min(aMs, bMs)).toISOString();
  if (hasA) return new Date(aMs).toISOString();
  if (hasB) return new Date(bMs).toISOString();
  return null;
}

type LegacyGrantRow = {
  id: string;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  parent_token_id: string | null;
  require_parent_token: number;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
};

type LegacyWatchRow = {
  id: string;
  grant_id: string;
  connection_id: string;
  endpoint_generation: number;
  server_id: string;
  paseo_agent_id: string;
  task_id: string;
  status: string;
  watch_generation: number;
  cursor_seq: number;
  active_attention_key: string | null;
  active_attention_round: number;
  last_notified_key: string | null;
  last_notified_seq: number;
  pending_kind: string | null;
  pending_key: string | null;
  pending_reason: string | null;
  pending_round: number;
  pending_event_seq: number;
  pending_message_id: string | null;
  pending_message_text: string | null;
  pending_state: string;
  pending_attempts: number;
  pending_next_attempt_at: string | null;
  pending_last_error: string | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
};

type TokenRowLite = {
  id: string;
  permissions_json: string | null;
  expires_at: string | null;
  revoked_at: string | null;
};

type ConnRowLite = {
  id: string;
  endpoint_generation: number;
  server_id: string | null;
};

/**
 * Unifies ordinary session task watches under the fine-grained `agent_tokens`
 * permission system (`session_watches:write`), replaces the 2 legacy tables
 * with 5 canonical tables, upgrades pre-existing exact 12-permission tokens
 * exactly once, preserves legacy in-flight facts as readonly `unconfirmed`
 * deliveries without trusting legacy `last_notified_*` as host coverage, and
 * drops the legacy grant/watch tables child-first.
 */
export const migration: IncrementalMigration = {
  id: "20261228010000-unify-session-watches",
  up(db: Database.Database) {
    const hadNewSchema = tableExists(db, "session_watch_heads");

    db.exec(`
      CREATE TABLE IF NOT EXISTS session_watch_heads (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL CHECK(length(trim(paseo_agent_id)) > 0),
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        head_generation INTEGER NOT NULL DEFAULT 1 CHECK(head_generation >= 1),
        cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK(cursor_seq >= 0),
        active_attention_key TEXT,
        active_attention_entered_seq INTEGER,
        last_covered_attention_key TEXT,
        last_covered_attention_seq INTEGER,
        last_covered_terminal_kind TEXT,
        last_covered_terminal_seq INTEGER,
        blocked_round_kind TEXT,
        blocked_round_key TEXT,
        blocked_round_event_seq INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(server_id, paseo_agent_id, task_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_watch_heads_task
        ON session_watch_heads(task_id);

      CREATE TABLE IF NOT EXISTS session_watch_sources (
        id TEXT PRIMARY KEY,
        head_id TEXT NOT NULL REFERENCES session_watch_heads(id) ON DELETE CASCADE,
        token_id TEXT REFERENCES agent_tokens(id) ON DELETE SET NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('manual', 'creation')),
        origin_kind TEXT NOT NULL CHECK(origin_kind IN ('manual', 'creation', 'migration')),
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL CHECK(length(trim(paseo_agent_id)) > 0),
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN (
          'active', 'terminal_pending', 'canceled', 'revoked', 'expired',
          'archived', 'missing', 'ineligible', 'endpoint_changed', 'completed', 'closed'
        )),
        source_generation INTEGER NOT NULL DEFAULT 1 CHECK(source_generation >= 1),
        cursor_seq INTEGER NOT NULL DEFAULT 0 CHECK(cursor_seq >= 0),
        activated_after_seq INTEGER NOT NULL DEFAULT 0 CHECK(activated_after_seq >= 0),
        expires_at TEXT,
        handoff_id TEXT,
        legacy_record_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        CHECK(status NOT IN ('active', 'terminal_pending') OR token_id IS NOT NULL)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_sources_token_target
        ON session_watch_sources(token_id, source_kind, connection_id, endpoint_generation, server_id, paseo_agent_id, task_id)
        WHERE token_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_session_watch_sources_task_status
        ON session_watch_sources(task_id, status);

      CREATE INDEX IF NOT EXISTS idx_session_watch_sources_head_status
        ON session_watch_sources(head_id, status);

      CREATE INDEX IF NOT EXISTS idx_session_watch_sources_token_status
        ON session_watch_sources(token_id, source_kind, status)
        WHERE token_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS session_watch_deliveries (
        id TEXT PRIMARY KEY,
        head_id TEXT NOT NULL REFERENCES session_watch_heads(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL CHECK(length(trim(paseo_agent_id)) > 0),
        kind TEXT NOT NULL CHECK(kind IN ('attention', 'completed', 'closed')),
        cycle_key TEXT NOT NULL,
        reason TEXT,
        event_seq INTEGER NOT NULL DEFAULT 0 CHECK(event_seq >= 0),
        head_generation INTEGER NOT NULL DEFAULT 1 CHECK(head_generation >= 1),
        message_id TEXT NOT NULL,
        message_text TEXT NOT NULL,
        canonical_payload_hash TEXT NOT NULL,
        delivery_state TEXT NOT NULL CHECK(delivery_state IN ('queued', 'sending', 'confirmed', 'unconfirmed', 'abandoned')),
        has_unknown_attempt INTEGER NOT NULL DEFAULT 0 CHECK(has_unknown_attempt IN (0, 1)),
        claim_nonce TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
        next_attempt_at TEXT,
        host_anchor_json TEXT,
        replaced_from_delivery_id TEXT,
        is_legacy_readonly INTEGER NOT NULL DEFAULT 0 CHECK(is_legacy_readonly IN (0, 1)),
        legacy_watch_id TEXT,
        legacy_candidate_ids_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_deliveries_msg
        ON session_watch_deliveries(message_id)
        WHERE is_legacy_readonly = 0;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_deliveries_legacy
        ON session_watch_deliveries(legacy_watch_id)
        WHERE is_legacy_readonly = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_deliveries_round
        ON session_watch_deliveries(head_id, kind, cycle_key, event_seq)
        WHERE is_legacy_readonly = 0 AND delivery_state <> 'abandoned';

      CREATE INDEX IF NOT EXISTS idx_session_watch_deliveries_due
        ON session_watch_deliveries(delivery_state, next_attempt_at)
        WHERE delivery_state IN ('queued', 'sending', 'unconfirmed');

      CREATE INDEX IF NOT EXISTS idx_session_watch_deliveries_head
        ON session_watch_deliveries(head_id, delivery_state);

      CREATE TABLE IF NOT EXISTS session_watch_handoffs (
        id TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        task_id TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('creation', 'migration_manifest', 'migration', 'cancel', 'invalidate')),
        phase TEXT NOT NULL CHECK(phase IN ('proof_only', 'manifest', 'preflight', 'final', 'final_alias', 'committed', 'aborted')),
        start_phase TEXT CHECK(start_phase IS NULL OR start_phase IN ('not_started', 'pending_start', 'starting', 'started', 'start_failed_kept', 'aborted_deleted')),
        handoff_id TEXT NOT NULL,
        record_key TEXT,
        core_digest TEXT,
        request_digest TEXT,
        cutover_id TEXT,
        cutover_seq INTEGER,
        creation_event_seq INTEGER,
        cancel_slot_json TEXT,
        token_invalidation_gen INTEGER NOT NULL DEFAULT 0 CHECK(token_invalidation_gen >= 0),
        connection_id TEXT,
        endpoint_generation INTEGER,
        server_id TEXT,
        paseo_agent_id TEXT,
        result TEXT NOT NULL,
        reason TEXT,
        proof_expires_at TEXT,
        watch_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(token_id, kind, handoff_id)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_handoffs_manifest_item
        ON session_watch_handoffs(cutover_id, record_key)
        WHERE kind = 'migration_manifest';

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_handoffs_active_manifest
        ON session_watch_handoffs(record_key)
        WHERE kind = 'migration_manifest' AND result = 'active';

      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watch_handoffs_final_record
        ON session_watch_handoffs(record_key)
        WHERE kind = 'migration' AND phase = 'final' AND record_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_session_watch_handoffs_pending_unverified
        ON session_watch_handoffs(task_id)
        WHERE kind = 'migration' AND phase = 'final' AND result = 'pending' AND reason = 'delivery_unverified';

      CREATE INDEX IF NOT EXISTS idx_session_watch_handoffs_token_pending
        ON session_watch_handoffs(token_id, result, watch_expires_at)
        WHERE kind = 'migration' AND phase = 'final' AND result = 'pending';

      CREATE TABLE IF NOT EXISTS session_watch_guards (
        id TEXT PRIMARY KEY,
        guard_type TEXT NOT NULL CHECK(guard_type IN (
          'cancel_slot', 'cancel_intent', 'invalidate_token_creation',
          'recipient_archived', 'migration_cutover'
        )),
        guard_key TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
        token_id TEXT,
        site_id TEXT,
        connection_id TEXT,
        endpoint_generation INTEGER,
        server_id TEXT,
        paseo_agent_id TEXT,
        task_id TEXT,
        record_key TEXT,
        business_base_url TEXT,
        token_invalidation_gen INTEGER,
        supersedes_cutover_id TEXT,
        status TEXT CHECK(status IS NULL OR status IN ('active', 'superseded', 'revoked')),
        payload_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revoked_at TEXT,
        UNIQUE(guard_type, guard_key)
      );

      CREATE INDEX IF NOT EXISTS idx_session_watch_guards_cutover_token
        ON session_watch_guards(guard_type, token_id, status)
        WHERE guard_type = 'migration_cutover';
    `);

    ensureColumn(db, "inbox_notification_state", "entered_seq", "entered_seq INTEGER DEFAULT NULL");

    const nowIso = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('folio.site_id.v1', ?)").run(randomUUID());

    // Step 3: ONLY on the first upgrade from the pre-unification schema,
    // grant `session_watches:write` strictly to tokens holding the exact old 12-item full set.
    if (!hadNewSchema) {
      const tokens = db.prepare("SELECT id, permissions_json FROM agent_tokens").all() as Array<{ id: string; permissions_json: string | null }>;
      const upgradedJson = JSON.stringify(TOKEN_PERMISSIONS);
      const updateToken = db.prepare("UPDATE agent_tokens SET permissions_json = ?, scope = 'admin' WHERE id = ?");
      for (const row of tokens) {
        const parsed = parseStoredTokenPermissions(row.permissions_json);
        if (isExactLegacy12(parsed)) {
          updateToken.run(upgradedJson, row.id);
        }
      }
    }

    // Step 4: Migrate any existing rows from `session_task_watches` before dropping legacy tables.
    if (tableExists(db, "session_task_watches")) {
      const legacyWatches = db.prepare("SELECT * FROM session_task_watches ORDER BY created_at ASC, id ASC").all() as LegacyWatchRow[];
      if (legacyWatches.length > 0) {
        const grantsById = new Map<string, LegacyGrantRow>();
        if (tableExists(db, "session_watch_grants")) {
          const grants = db.prepare(
            `SELECT id, connection_id, endpoint_generation, server_id, paseo_agent_id,
                    parent_token_id, require_parent_token, created_at, expires_at, revoked_at
             FROM session_watch_grants`,
          ).all() as LegacyGrantRow[];
          for (const g of grants) grantsById.set(g.id, g);
        }

        const nowMs = Date.now();
        const findHead = db.prepare(
          "SELECT id FROM session_watch_heads WHERE server_id = ? AND paseo_agent_id = ? AND task_id = ?",
        );
        const insertHead = db.prepare(
          `INSERT INTO session_watch_heads (
            id, server_id, paseo_agent_id, task_id, head_generation, cursor_seq,
            active_attention_key, active_attention_entered_seq,
            last_covered_attention_key, last_covered_attention_seq,
            last_covered_terminal_kind, last_covered_terminal_seq,
            blocked_round_kind, blocked_round_key, blocked_round_event_seq,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
        );
        const updateHeadBlocked = db.prepare(
          `UPDATE session_watch_heads
           SET blocked_round_kind = COALESCE(blocked_round_kind, ?),
               blocked_round_key = COALESCE(blocked_round_key, ?),
               blocked_round_event_seq = COALESCE(blocked_round_event_seq, ?),
               updated_at = ?
           WHERE id = ?`,
        );
        const insertSource = db.prepare(
          `INSERT OR IGNORE INTO session_watch_sources (
            id, head_id, token_id, source_kind, origin_kind, connection_id,
            endpoint_generation, server_id, paseo_agent_id, task_id, status,
            source_generation, cursor_seq, activated_after_seq, expires_at,
            handoff_id, legacy_record_key, created_at, updated_at, ended_at
          ) VALUES (?, ?, ?, 'manual', 'migration', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        );
        const insertDelivery = db.prepare(
          `INSERT OR IGNORE INTO session_watch_deliveries (
            id, head_id, task_id, connection_id, endpoint_generation, server_id, paseo_agent_id,
            kind, cycle_key, reason, event_seq, head_generation, message_id, message_text,
            canonical_payload_hash, delivery_state, has_unknown_attempt, claim_nonce, attempts,
            next_attempt_at, host_anchor_json, replaced_from_delivery_id,
            is_legacy_readonly, legacy_watch_id, legacy_candidate_ids_json, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'unconfirmed', 1, NULL, ?, ?, NULL, NULL, 1, ?, ?, ?, ?, ?)`,
        );
        const getToken = db.prepare("SELECT id, permissions_json, expires_at, revoked_at FROM agent_tokens WHERE id = ?");
        const getConn = db.prepare("SELECT id, endpoint_generation, server_id FROM connections WHERE id = ?");
        const getTask = db.prepare("SELECT id, status, workflow_state FROM tasks WHERE id = ?");
        const getInbox = db.prepare("SELECT cycle_key, entered_seq FROM inbox_notification_state WHERE task_id = ?");

        const VALID_SOURCE_STATUSES = new Set([
          "active", "canceled", "completed", "closed", "revoked",
          "archived", "missing", "ineligible", "endpoint_changed", "expired",
        ]);

        for (const watch of legacyWatches) {
          const task = getTask.get(watch.task_id) as { id: string; status: string; workflow_state: string } | undefined;
          if (!task) continue;
          const serverId = watch.server_id.trim();
          if (!serverId) continue;
          const grant = grantsById.get(watch.grant_id);
          const conn = getConn.get(watch.connection_id) as ConnRowLite | undefined;
          const parentToken = grant?.parent_token_id
            ? (getToken.get(grant.parent_token_id) as TokenRowLite | undefined)
            : undefined;
          const parentPerms = parentToken ? parseStoredTokenPermissions(parentToken.permissions_json) : null;
          const parentValid = Boolean(
            parentToken
            && parentToken.revoked_at === null
            && !isTokenExpired(parentToken.expires_at, nowMs)
            && parentPerms?.includes("tasks:read")
            && parentPerms?.includes("session_watches:write"),
          );
          const grantValid = Boolean(
            grant
            && grant.revoked_at === null
            && !isTokenExpired(grant.expires_at, nowMs),
          );
          const connValid = Boolean(
            conn
            && conn.endpoint_generation === watch.endpoint_generation
            && (!conn.server_id || conn.server_id.trim() === serverId),
          );
          const grantTargetMatches = Boolean(
            grant
            && grant.connection_id === watch.connection_id
            && grant.endpoint_generation === watch.endpoint_generation
            && grant.server_id.trim() === serverId
            && grant.paseo_agent_id === watch.paseo_agent_id,
          );

          let migratedStatus = VALID_SOURCE_STATUSES.has(watch.status) ? watch.status : "revoked";
          let migratedTokenId: string | null = null;
          let migratedExpiresAt: string | null = grant?.expires_at ?? null;

          if (watch.status === "active") {
            if (!grant || grant.revoked_at !== null) {
              migratedStatus = "revoked";
            } else if (isTokenExpired(grant.expires_at, nowMs)) {
              migratedStatus = "expired";
            } else if (!connValid || !grantTargetMatches) {
              migratedStatus = "endpoint_changed";
            } else if (!parentValid || !grantValid || !parentToken) {
              migratedStatus = "revoked";
            } else {
              migratedStatus = "active";
              migratedTokenId = parentToken.id;
              migratedExpiresAt = minExpiry(grant.expires_at, parentToken.expires_at);
            }
          }

          // Only set blocked_round if an old in-flight or active key matches the current real round.
          // Never treat legacy last_notified_* as host coverage!
          const inboxState = getInbox.get(watch.task_id) as { cycle_key: string; entered_seq: number | null } | undefined;
          let blockedKind: string | null = null;
          let blockedKey: string | null = null;
          let blockedSeq: number | null = null;
          if (watch.pending_state !== "idle" && watch.pending_kind && watch.pending_key) {
            if (watch.pending_kind === "attention" && inboxState?.cycle_key === watch.pending_key) {
              blockedKind = "attention";
              blockedKey = watch.pending_key;
              blockedSeq = watch.pending_event_seq > 0 ? watch.pending_event_seq : (inboxState.entered_seq ?? null);
            } else if (
              (watch.pending_kind === "completed" && (task.status === "done" || task.workflow_state === "completed"))
              || (watch.pending_kind === "closed" && (task.status === "closed" || task.workflow_state === "closed"))
            ) {
              blockedKind = watch.pending_kind;
              blockedKey = watch.pending_key;
              blockedSeq = watch.pending_event_seq > 0 ? watch.pending_event_seq : null;
            }
          } else if (watch.active_attention_key && inboxState?.cycle_key === watch.active_attention_key && inboxState.entered_seq !== null) {
            blockedKind = "attention";
            blockedKey = watch.active_attention_key;
            blockedSeq = inboxState.entered_seq;
          }

          let headRow = findHead.get(serverId, watch.paseo_agent_id, watch.task_id) as { id: string } | undefined;
          if (!headRow) {
            const headId = `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
            insertHead.run(
              headId,
              serverId,
              watch.paseo_agent_id,
              watch.task_id,
              watch.cursor_seq,
              blockedKind,
              blockedKey,
              blockedSeq,
              watch.created_at,
              watch.updated_at,
            );
            headRow = { id: headId };
          } else if (blockedKind && blockedKey) {
            updateHeadBlocked.run(blockedKind, blockedKey, blockedSeq, watch.updated_at, headRow.id);
          }

          insertSource.run(
            `sws_${watch.id}`,
            headRow.id,
            migratedTokenId,
            watch.connection_id,
            watch.endpoint_generation,
            serverId,
            watch.paseo_agent_id,
            watch.task_id,
            migratedStatus,
            Math.max(1, watch.watch_generation),
            Math.max(0, watch.cursor_seq),
            Math.max(0, watch.cursor_seq),
            migratedExpiresAt,
            `legacy:${watch.id}`,
            watch.created_at,
            watch.updated_at,
            migratedStatus === "active" ? null : (watch.ended_at ?? nowIso),
          );

          // Every non-idle legacy in-flight watch (including old queued/attempts=0)
          // becomes a readonly `unconfirmed` delivery with `has_unknown_attempt=1`.
          if (watch.pending_state !== "idle" && watch.pending_kind && watch.pending_key) {
            const pendingMsgId = watch.pending_message_id ?? "";
            const candidates = pendingMsgId ? [pendingMsgId] : [];
            insertDelivery.run(
              `swd_leg_${watch.id}`,
              headRow.id,
              watch.task_id,
              watch.connection_id,
              watch.endpoint_generation,
              serverId,
              watch.paseo_agent_id,
              watch.pending_kind,
              watch.pending_key,
              watch.pending_reason,
              Math.max(0, watch.pending_event_seq),
              pendingMsgId,
              watch.pending_message_text ?? "",
              "",
              Math.max(0, watch.pending_attempts),
              watch.pending_next_attempt_at ?? nowIso,
              watch.id,
              JSON.stringify(candidates),
              watch.pending_last_error,
              watch.created_at,
              watch.updated_at,
            );
          }
        }
      }

      // Drop child table first, then parent table.
      db.exec("DROP TABLE IF EXISTS session_task_watches");
    }
    if (tableExists(db, "session_watch_grants")) {
      db.exec("DROP TABLE IF EXISTS session_watch_grants");
    }
  },
};
