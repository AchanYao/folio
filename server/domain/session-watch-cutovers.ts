import { randomUUID } from "node:crypto";
import type {
  SessionWatchCutoverDto,
  SessionWatchCutoverItemInput,
  SessionWatchMigrationStatus,
} from "@shared/dto/session-watches.js";
import { parseStoredTokenPermissions } from "@shared/token-permissions.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import { isClientTokenRowActive } from "../token-auth.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  assertExactAllowedKeys,
  computeRecordKey,
  isMigrationTerminalStatus,
  normalizeBusinessBaseUrl,
  normalizeIsoUtc,
} from "./session-watch-canonical.js";
import { isHeadRoundCovered, resolveCurrentTaskRound } from "./session-watch-delivery.js";
import { buildTaskProgressSnapshot } from "./session-watch-messages.js";

const CUTOVER_KEYS = new Set(["tokenId", "connectionId", "businessBaseUrl", "supersedesCutoverId", "items"]);
const CUTOVER_ITEM_KEYS = new Set(["taskId", "paseoAgentId", "legacyCreatedAt", "expiresAt", "legacyStatus", "recordKey", "coreDigest"]);
const VALID_MIGRATION_STATUSES = new Set<string>([
  "watching", "pending_delivery", "woken", "expired",
  "skipped_archived", "skipped_missing", "skipped_ineligible", "skipped_deleted",
]);

function requireStr(obj: Record<string, unknown>, key: string, maxLen = 200): string {
  const val = obj[key];
  if (typeof val !== "string") throw httpError(400, "bad_field", "field.wrong_type", { label: key });
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) throw httpError(400, "bad_field", "field.required", { label: key });
  return trimmed;
}

export class SessionWatchCutoverDomain {
  constructor(
    private readonly store: FolioStore,
    private readonly bridge: SessionWatchPaseoPort,
    private readonly baseUrl: string,
    private readonly clock: () => Date,
  ) {}

  canonicalBaseUrl(): string {
    return normalizeBusinessBaseUrl(this.baseUrl);
  }

  // --- Human Control Plane: /api/session-watches/cutovers ---

  async createCutover(body: Record<string, unknown>): Promise<SessionWatchCutoverDto> {
    assertExactAllowedKeys(body, CUTOVER_KEYS);
    const tokenId = requireStr(body, "tokenId", 120);
    const connectionId = requireStr(body, "connectionId", 120);
    const normalizedUrl = normalizeBusinessBaseUrl(body.businessBaseUrl);
    const supersedesCutoverId = body.supersedesCutoverId === undefined
      ? null
      : requireStr(body, "supersedesCutoverId", 160);

    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 200) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "items" });
    }
    const items: SessionWatchCutoverItemInput[] = [];
    const seenKeys = new Set<string>();
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        throw httpError(400, "bad_field", "field.wrong_type", { label: "items[]" });
      }
      const itemObj = rawItem as Record<string, unknown>;
      assertExactAllowedKeys(itemObj, CUTOVER_ITEM_KEYS);
      const taskId = requireStr(itemObj, "taskId", 120);
      const paseoAgentId = requireStr(itemObj, "paseoAgentId", 200);
      const legacyCreatedAt = normalizeIsoUtc(itemObj.legacyCreatedAt, "legacyCreatedAt");
      const expiresAt = normalizeIsoUtc(itemObj.expiresAt, "expiresAt");
      const legacyStatus = requireStr(itemObj, "legacyStatus", 60);
      if (!VALID_MIGRATION_STATUSES.has(legacyStatus)) {
        throw httpError(400, "bad_field", "field.wrong_type", { label: "legacyStatus" });
      }
      const recordKey = requireStr(itemObj, "recordKey", 128);
      const coreDigest = requireStr(itemObj, "coreDigest", 128);
      if (!/^[0-9a-f]{64}$/.test(coreDigest)) {
        throw httpError(400, "bad_field", "field.wrong_type", { label: "coreDigest" });
      }
      if (seenKeys.has(recordKey)) {
        throw httpError(400, "bad_field", "agent.session_watch_handoff_conflict");
      }
      seenKeys.add(recordKey);
      items.push({
        taskId,
        paseoAgentId,
        legacyCreatedAt,
        expiresAt,
        legacyStatus: legacyStatus as SessionWatchMigrationStatus,
        recordKey,
        coreDigest,
      });
    }

    // Online verify connection outside write transaction.
    const preConn = this.store.connections.getConnection(connectionId);
    if (!preConn) throw httpError(404, "not_found", "connection.not_found");
    if (!this.bridge.isLive(connectionId)) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    const liveServerId = this.bridge.liveServerId(connectionId)?.trim() ?? "";
    if (!liveServerId) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    if (preConn.server_id && preConn.server_id.trim() !== liveServerId) {
      throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }

    const canonicalUrl = this.canonicalBaseUrl();
    const siteId = this.store.sessionWatches.siteId();

    return this.store.transaction(() => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const tokenRow = this.store.auth.getToken(tokenId);
      const perms = tokenRow ? parseStoredTokenPermissions(tokenRow.permissions_json) : null;
      if (!isClientTokenRowActive(tokenRow, nowMs) || !perms?.includes("session_watches:write")) {
        throw httpError(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "session_watches:write" });
      }
      if (normalizedUrl !== canonicalUrl) {
        throw httpError(409, "origin_mismatch", "agent.session_watch_origin_mismatch");
      }
      const freshConn = this.store.connections.getConnection(connectionId);
      if (
        !freshConn
        || freshConn.endpoint_generation !== preConn.endpoint_generation
        || (freshConn.server_id && freshConn.server_id.trim() !== liveServerId)
      ) {
        throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
      }

      const tokenInvalidationGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(tokenId);
      const inheritedSeqByKey = new Map<string, number>();
      if (supersedesCutoverId) {
        const old = this.store.sessionWatches.handoffs.getCutover(supersedesCutoverId);
        if (
          !old
          || old.status !== "active"
          || old.token_id !== tokenId
          || old.site_id !== siteId
          || old.connection_id !== connectionId
          || old.endpoint_generation !== freshConn.endpoint_generation
          || old.server_id !== liveServerId
          || old.business_base_url !== normalizedUrl
        ) {
          throw httpError(409, "conflict", "agent.session_watch_cutover_revoked");
        }
        const oldItems = this.store.sessionWatches.handoffs.listManifestItems(supersedesCutoverId);
        for (const oi of oldItems) {
          if (oi.record_key && oi.core_digest && oi.cutover_seq !== null) {
            const match = items.find((item) => item.recordKey === oi.record_key && item.coreDigest === oi.core_digest);
            if (match && !this.store.sessionWatches.handoffs.hasCancelIntent(tokenId, oi.record_key)) {
              inheritedSeqByKey.set(oi.record_key, oi.cutover_seq);
            }
          }
        }
        this.store.sessionWatches.handoffs.deactivateManifestItems(supersedesCutoverId, "superseded", nowIso);
        this.store.sessionWatches.handoffs.setCutoverStatus(supersedesCutoverId, "superseded", nowIso);
      }

      // Verify all items BEFORE inserting cutover.
      for (const item of items) {
        const recomputedKey = computeRecordKey({
          siteId,
          serverId: liveServerId,
          paseoAgentId: item.paseoAgentId,
          taskId: item.taskId,
          canonicalBusinessBaseUrl: normalizedUrl,
          legacyCreatedAt: item.legacyCreatedAt,
        });
        if (recomputedKey !== item.recordKey) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        if (!this.store.tasks.getTask(item.taskId)) {
          throw httpError(404, "not_found", "task.not_found");
        }
        const activeManifest = this.store.sessionWatches.handoffs.getActiveManifestByRecordKey(item.recordKey);
        if (activeManifest) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        const existingFinal = this.store.sessionWatches.handoffs.getFinalMigrationByRecordKey(item.recordKey);
        if (existingFinal && (existingFinal.token_id !== tokenId || existingFinal.core_digest !== item.coreDigest)) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
      }

      const cutoverId = `swco_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      this.store.sessionWatches.handoffs.insertCutover({
        cutoverId,
        tokenId,
        siteId,
        connectionId,
        endpointGeneration: freshConn.endpoint_generation,
        serverId: liveServerId,
        businessBaseUrl: normalizedUrl,
        tokenInvalidationGen,
        supersedesCutoverId,
        nowIso,
      });

      const currentMaxSeq = this.store.workflow.maxTaskEventSeq();
      const createdItems: SessionWatchCutoverDto["items"] = [];
      for (const item of items) {
        const itemCutoverSeq = inheritedSeqByKey.get(item.recordKey) ?? currentMaxSeq;
        this.store.sessionWatches.handoffs.insertHandoff({
          id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          token_id: tokenId,
          task_id: item.taskId,
          kind: "migration_manifest",
          phase: "manifest",
          start_phase: null,
          handoff_id: `${cutoverId}:${item.recordKey}`,
          record_key: item.recordKey,
          core_digest: item.coreDigest,
          request_digest: null,
          cutover_id: cutoverId,
          cutover_seq: itemCutoverSeq,
          creation_event_seq: null,
          cancel_slot_json: null,
          token_invalidation_gen: tokenInvalidationGen,
          connection_id: connectionId,
          endpoint_generation: freshConn.endpoint_generation,
          server_id: liveServerId,
          paseo_agent_id: item.paseoAgentId,
          result: "active",
          reason: item.legacyStatus,
          proof_expires_at: null,
          watch_expires_at: item.expiresAt,
          created_at: nowIso,
          updated_at: nowIso,
        });

        // Pre-lock open uncovered real rounds on unexpired active items.
        const isExpired = Date.parse(item.expiresAt) <= nowMs;
        if (!isExpired && !isMigrationTerminalStatus(item.legacyStatus)) {
          const task = this.store.tasks.getTask(item.taskId);
          if (task) {
            const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, this.bridge.knownSecrets());
            const round = resolveCurrentTaskRound(this.store, task.id, snap);
            if (round) {
              const head = this.store.sessionWatches.ensureHead({
                id: `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
                serverId: liveServerId,
                paseoAgentId: item.paseoAgentId,
                taskId: task.id,
                cursorSeq: itemCutoverSeq,
                nowIso,
              });
              if (!isHeadRoundCovered(head, round)) {
                this.store.sessionWatches.setHeadBlockedRound({
                  id: head.id,
                  kind: round.kind,
                  key: round.cycleKey,
                  eventSeq: round.eventSeq,
                  updatedAt: nowIso,
                });
              }
            }
          }
        }

        createdItems.push({
          taskId: item.taskId,
          paseoAgentId: item.paseoAgentId,
          recordKey: item.recordKey,
          coreDigest: item.coreDigest,
          cutoverSeq: itemCutoverSeq,
          legacyStatus: item.legacyStatus,
          expiresAt: item.expiresAt,
        });
      }

      return {
        cutoverId,
        tokenId,
        siteId,
        connectionId,
        endpointGeneration: freshConn.endpoint_generation,
        serverId: liveServerId,
        businessBaseUrl: normalizedUrl,
        tokenInvalidationGen,
        supersedesCutoverId,
        status: "active",
        items: createdItems,
        createdAt: nowIso,
        revokedAt: null,
      };
    });
  }

  listCutovers(): SessionWatchCutoverDto[] {
    const cutovers = this.store.sessionWatches.handoffs.listCutovers();
    return cutovers.map((row) => {
      const items = this.store.sessionWatches.handoffs.listManifestItems(row.guard_key);
      return {
        cutoverId: row.guard_key,
        tokenId: row.token_id ?? "",
        siteId: row.site_id ?? "",
        connectionId: row.connection_id ?? "",
        endpointGeneration: row.endpoint_generation ?? 0,
        serverId: row.server_id ?? "",
        businessBaseUrl: row.business_base_url ?? "",
        tokenInvalidationGen: row.token_invalidation_gen ?? 0,
        supersedesCutoverId: row.supersedes_cutover_id ?? null,
        status: row.status === "superseded" || row.status === "revoked" ? row.status : "active",
        items: items.map((item) => ({
          taskId: item.task_id ?? "",
          paseoAgentId: item.paseo_agent_id ?? "",
          recordKey: item.record_key ?? "",
          coreDigest: item.core_digest ?? "",
          cutoverSeq: item.cutover_seq ?? 0,
          legacyStatus: (item.reason ?? "watching") as SessionWatchMigrationStatus,
          expiresAt: item.watch_expires_at ?? "",
        })),
        createdAt: row.created_at,
        revokedAt: row.revoked_at,
      };
    });
  }

  revokeCutover(cutoverId: string): boolean {
    const nowIso = this.clock().toISOString();
    return this.store.transaction(() => {
      const revoked = this.store.sessionWatches.handoffs.setCutoverStatus(cutoverId, "revoked", nowIso);
      if (!revoked) return false;
      this.store.sessionWatches.handoffs.deactivateManifestItems(cutoverId, "revoked", nowIso);
      return true;
    });
  }

}
