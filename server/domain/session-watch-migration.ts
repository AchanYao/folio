import { randomUUID } from "node:crypto";
import type { SessionWatchHandoffReceiptDto } from "@shared/dto/session-watches.js";
import type { DeskAgentActor } from "../actors.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { SessionWatchHandoffRow } from "../store/session-watch-handoffs.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  assertExactAllowedKeys,
  computeCoreDigest,
  computeRecordKey,
  computeRequestDigest,
  effectiveMinExpiryIso,
  isMigrationTerminalStatus,
  normalizeBusinessBaseUrl,
  normalizeMigrationRecordV1,
} from "./session-watch-canonical.js";
import {
  isHeadRoundCovered,
  isSourceTokenValid,
  reconcileHeadsForTask,
  resolveCurrentTaskRound,
  type SessionWatchDeliveryDeps,
} from "./session-watch-delivery.js";
import { buildTaskProgressSnapshot } from "./session-watch-messages.js";
import { verifyAndResolveLiveTarget } from "./session-watch-target.js";

const MIGRATION_KEYS = new Set(["handoffId", "mode", "cutoverId", "record"]);

function requireStr(obj: Record<string, unknown>, key: string, maxLen = 200): string {
  const val = obj[key];
  if (typeof val !== "string") throw httpError(400, "bad_field", "field.wrong_type", { label: key });
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) throw httpError(400, "bad_field", "field.required", { label: key });
  return trimmed;
}

function presentReceipt(row: SessionWatchHandoffRow, extra?: { alreadyMigrated?: boolean }): SessionWatchHandoffReceiptDto {
  return {
    handoffId: row.handoff_id,
    result: row.result === "accepted" || row.result === "ignored" || row.result === "pending" ? row.result : "pending",
    reason: row.reason,
    ...(row.record_key ? { recordKey: row.record_key } : {}),
    tokenInvalidationGen: row.token_invalidation_gen,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.start_phase ? { startPhase: row.start_phase } : {}),
    ...(extra?.alreadyMigrated ? { alreadyMigrated: true } : {}),
  };
}

export class SessionWatchMigrationDomain {
  constructor(
    private readonly store: FolioStore,
    private readonly bridge: SessionWatchPaseoPort,
    private readonly baseUrl: string,
    private readonly clock: () => Date,
    private readonly deliveryDeps: SessionWatchDeliveryDeps,
    private readonly wakeDelivery: () => void,
  ) {}

  canonicalBaseUrl(): string {
    return normalizeBusinessBaseUrl(this.baseUrl);
  }

  // --- 2. POST /session-watch-handoff/migrations ---

  async submitMigration(actor: DeskAgentActor, body: Record<string, unknown>): Promise<{ status: number; receipt: SessionWatchHandoffReceiptDto }> {
    assertExactAllowedKeys(body, MIGRATION_KEYS);
    const handoffId = requireStr(body, "handoffId", 160);
    const mode = body.mode;
    if (mode !== "preflight" && mode !== "final") {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "mode" });
    }
    if (mode === "preflight" && body.cutoverId !== undefined) {
      throw httpError(400, "bad_field", "agent.session_watch_disallowed_field", { field: "cutoverId" });
    }
    const cutoverId = mode === "final" ? requireStr(body, "cutoverId", 160) : null;

    const { normalized, connectionId } = normalizeMigrationRecordV1(body.record);
    const siteId = this.store.sessionWatches.siteId();
    if (!siteId || normalized.siteId !== siteId) {
      throw httpError(409, "site_mismatch", "agent.session_watch_site_mismatch");
    }
    const canonicalBase = this.canonicalBaseUrl();
    const recordKey = computeRecordKey({
      siteId: normalized.siteId,
      serverId: normalized.serverId,
      paseoAgentId: normalized.paseoAgentId,
      taskId: normalized.taskId,
      canonicalBusinessBaseUrl: canonicalBase,
      legacyCreatedAt: normalized.legacyCreatedAt,
    });
    const coreDigest = computeCoreDigest(normalized);
    const requestDigest = computeRequestDigest("migration", { mode, cutoverId, coreDigest, connectionId: connectionId ?? null });

    if (mode === "preflight") {
      return this.store.transaction(() => {
        const nowMs = this.clock().getTime();
        const nowIso = new Date(nowMs).toISOString();
        const existing = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "migration", handoffId);
        if (existing) {
          if (existing.phase !== "preflight" || existing.request_digest !== requestDigest) {
            throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
          }
          return { status: 200, receipt: presentReceipt(existing) };
        }
        const expired = Date.parse(normalized.expiresAt) <= nowMs;
        const ended = isMigrationTerminalStatus(normalized.status);
        const result = ended ? "ignored" : expired ? "ignored" : "pending";
        const reason = ended ? "ended" : expired ? "expired" : "cutover_not_drained";
        const row: SessionWatchHandoffRow = {
          id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          token_id: actor.tokenId,
          task_id: normalized.taskId,
          kind: "migration",
          phase: "preflight",
          start_phase: null,
          handoff_id: handoffId,
          record_key: recordKey,
          core_digest: coreDigest,
          request_digest: requestDigest,
          cutover_id: null,
          cutover_seq: null,
          creation_event_seq: null,
          cancel_slot_json: null,
          token_invalidation_gen: this.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId),
          connection_id: connectionId ?? null,
          endpoint_generation: null,
          server_id: normalized.serverId,
          paseo_agent_id: normalized.paseoAgentId,
          result,
          reason,
          proof_expires_at: null,
          watch_expires_at: normalized.expiresAt,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.store.sessionWatches.handoffs.insertHandoff(row);
        return { status: 200, receipt: presentReceipt(row) };
      });
    }

    // mode === "final": check existing handoffId idempotency / cross-phase reuse BEFORE cutover state & online verify.
    const preExistingByHandoff = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "migration", handoffId);
    if (preExistingByHandoff) {
      if (preExistingByHandoff.phase === "preflight" || preExistingByHandoff.request_digest !== requestDigest) {
        throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
      }
      return {
        status: 200,
        receipt: presentReceipt(preExistingByHandoff, { alreadyMigrated: preExistingByHandoff.phase === "final_alias" }),
      };
    }

    const preCutover = this.store.sessionWatches.handoffs.getCutover(cutoverId!);
    if (!preCutover || preCutover.token_id !== actor.tokenId) {
      throw httpError(404, "not_found", "agent.session_watch_cutover_not_found");
    }
    if (preCutover.status !== "active") {
      throw httpError(409, "conflict", "agent.session_watch_cutover_revoked");
    }
    const targetConnId = connectionId ?? preCutover.connection_id ?? "";
    const verified = await verifyAndResolveLiveTarget(
      this.store,
      this.bridge,
      {
        paseoAgentId: normalized.paseoAgentId,
        serverId: normalized.serverId,
        connectionId: targetConnId || undefined,
        fromEnvHeaders: false,
      },
      this.clock().toISOString(),
    );

    const outcome = this.store.transaction((): { status: number; receipt: SessionWatchHandoffReceiptDto } => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();

      if (!isSourceTokenValid(this.store, actor.tokenId, nowMs)) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }
      const existingByHandoff = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "migration", handoffId);
      if (existingByHandoff) {
        if (existingByHandoff.phase === "preflight" || existingByHandoff.request_digest !== requestDigest) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        return {
          status: 200,
          receipt: presentReceipt(existingByHandoff, { alreadyMigrated: existingByHandoff.phase === "final_alias" }),
        };
      }

      const cutover = this.store.sessionWatches.handoffs.getCutover(cutoverId!);
      if (!cutover || cutover.token_id !== actor.tokenId) {
        throw httpError(404, "not_found", "agent.session_watch_cutover_not_found");
      }
      if (cutover.status !== "active") {
        throw httpError(409, "conflict", "agent.session_watch_cutover_revoked");
      }
      if (
        cutover.connection_id !== verified.connectionId
        || cutover.endpoint_generation !== verified.endpointGeneration
        || cutover.server_id !== verified.serverId
      ) {
        throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
      }

      const manifestItem = this.store.sessionWatches.handoffs.getManifestItem(cutoverId!, recordKey);
      if (!manifestItem) {
        throw httpError(403, "migration_out_of_scope", "agent.session_watch_migration_out_of_scope");
      }
      if (manifestItem.core_digest !== coreDigest) {
        throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
      }

      // Check existing final record for this recordKey (cross-token or same-token).
      const existingFinal = this.store.sessionWatches.handoffs.getFinalMigrationByRecordKey(recordKey);
      if (existingFinal) {
        if (existingFinal.token_id !== actor.tokenId || existingFinal.core_digest !== coreDigest) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        const aliasRow: SessionWatchHandoffRow = {
          id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          token_id: actor.tokenId,
          task_id: normalized.taskId,
          kind: "migration",
          phase: "final_alias",
          start_phase: null,
          handoff_id: handoffId,
          record_key: recordKey,
          core_digest: coreDigest,
          request_digest: requestDigest,
          cutover_id: cutoverId!,
          cutover_seq: existingFinal.cutover_seq,
          creation_event_seq: null,
          cancel_slot_json: null,
          token_invalidation_gen: existingFinal.token_invalidation_gen,
          connection_id: verified.connectionId,
          endpoint_generation: verified.endpointGeneration,
          server_id: verified.serverId,
          paseo_agent_id: verified.paseoAgentId,
          result: existingFinal.result,
          reason: existingFinal.reason,
          proof_expires_at: null,
          watch_expires_at: normalized.expiresAt,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.store.sessionWatches.handoffs.insertHandoff(aliasRow);
        return { status: 200, receipt: presentReceipt(aliasRow, { alreadyMigrated: true }) };
      }

      if (this.store.sessionWatches.handoffs.getRecipientArchivedGen(verified.serverId, verified.paseoAgentId) !== verified.archivedGuardGen) {
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }

      const currentInvGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId);
      const cutoverInvGen = cutover.token_invalidation_gen ?? 0;
      const hasCancelIntent = this.store.sessionWatches.handoffs.hasCancelIntent(actor.tokenId, recordKey);
      const itemCutoverSeq = manifestItem.cutover_seq ?? 0;

      let result: "accepted" | "ignored" | "pending";
      let reason: string | null;
      let activateSource = false;

      if (hasCancelIntent || cutoverInvGen !== currentInvGen) {
        result = "ignored";
        reason = "canceled_before_commit";
      } else if (isMigrationTerminalStatus(normalized.status)) {
        result = "ignored";
        reason = "ended";
      } else if (Date.parse(normalized.expiresAt) <= nowMs) {
        result = "ignored";
        reason = "expired";
      } else {
        const task = this.store.tasks.getTask(normalized.taskId);
        if (!task) {
          result = "ignored";
          reason = "ended";
        } else {
          const head = this.store.sessionWatches.ensureHead({
            id: `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
            serverId: verified.serverId,
            paseoAgentId: verified.paseoAgentId,
            taskId: task.id,
            cursorSeq: itemCutoverSeq,
            nowIso,
          });
          const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, this.bridge.knownSecrets());
          const round = resolveCurrentTaskRound(this.store, task.id, snap);

          if (!round && snap.outcome === null && !snap.evaluated) {
            // Case 1: no active attention and non-terminal -> accepted, activate creation source.
            activateSource = true;
            result = "accepted";
            reason = "migrated";
            this.store.sessionWatches.setHeadBlockedRound({ id: head.id, kind: null, key: null, eventSeq: null, updatedAt: nowIso });
          } else if (round && isHeadRoundCovered(head, round)) {
            // Case 2: exact round already covered -> accepted, release lock.
            activateSource = snap.outcome === null;
            result = "accepted";
            reason = "already_covered";
            this.store.sessionWatches.setHeadBlockedRound({ id: head.id, kind: null, key: null, eventSeq: null, updatedAt: nowIso });
          } else if (round && round.eventSeq > itemCutoverSeq) {
            // Case 3: real business edge strictly after itemCutoverSeq -> accepted, deliver 1, release lock.
            activateSource = true;
            result = "accepted";
            reason = snap.outcome !== null ? "terminal_pending" : "migrated";
            this.store.sessionWatches.setHeadBlockedRound({ id: head.id, kind: null, key: null, eventSeq: null, updatedAt: nowIso });
          } else {
            // Case 4: E/T <= itemCutoverSeq or entered_seq IS NULL with no coverage -> pending(delivery_unverified).
            result = "pending";
            reason = "delivery_unverified";
            const blockKind = snap.outcome ?? (snap.evaluated ? "attention" : "attention");
            const blockKey = round?.cycleKey ?? snap.evaluated?.cycleKey ?? `terminal|${snap.outcome}`;
            const blockSeq = round?.eventSeq ?? null;
            this.store.sessionWatches.setHeadBlockedRound({
              id: head.id,
              kind: blockKind,
              key: blockKey,
              eventSeq: blockSeq,
              updatedAt: nowIso,
            });
          }

          if (activateSource) {
            const tokenRow = this.store.auth.getToken(actor.tokenId);
            const effectiveExpiry = effectiveMinExpiryIso(normalized.expiresAt, tokenRow?.expires_at ?? null);
            const sourceStatus = snap.outcome !== null ? "terminal_pending" : "active";
            const existingSource = this.store.sessionWatches.getSourceByTokenTarget({
              tokenId: actor.tokenId,
              sourceKind: "creation",
              connectionId: verified.connectionId,
              endpointGeneration: verified.endpointGeneration,
              serverId: verified.serverId,
              paseoAgentId: verified.paseoAgentId,
              taskId: task.id,
            });
            if (existingSource) {
              this.store.sessionWatches.reactivateSource({
                id: existingSource.id,
                expectedGeneration: existingSource.source_generation,
                originKind: "migration",
                status: sourceStatus,
                cursorSeq: itemCutoverSeq,
                activatedAfterSeq: itemCutoverSeq,
                expiresAt: effectiveExpiry,
                handoffId,
                legacyRecordKey: recordKey,
                updatedAt: nowIso,
              });
            } else {
              this.store.sessionWatches.insertSource({
                id: `sws_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
                head_id: head.id,
                token_id: actor.tokenId,
                source_kind: "creation",
                origin_kind: "migration",
                connection_id: verified.connectionId,
                endpoint_generation: verified.endpointGeneration,
                server_id: verified.serverId,
                paseo_agent_id: verified.paseoAgentId,
                task_id: task.id,
                status: sourceStatus,
                source_generation: 1,
                cursor_seq: itemCutoverSeq,
                activated_after_seq: itemCutoverSeq,
                expires_at: effectiveExpiry,
                handoff_id: handoffId,
                legacy_record_key: recordKey,
                created_at: nowIso,
                updated_at: nowIso,
                ended_at: null,
              });
            }
          }
        }
      }

      const finalRow: SessionWatchHandoffRow = {
        id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        token_id: actor.tokenId,
        task_id: normalized.taskId,
        kind: "migration",
        phase: "final",
        start_phase: null,
        handoff_id: handoffId,
        record_key: recordKey,
        core_digest: coreDigest,
        request_digest: requestDigest,
        cutover_id: cutoverId!,
        cutover_seq: itemCutoverSeq,
        creation_event_seq: null,
        cancel_slot_json: null,
        token_invalidation_gen: cutoverInvGen,
        connection_id: verified.connectionId,
        endpoint_generation: verified.endpointGeneration,
        server_id: verified.serverId,
        paseo_agent_id: verified.paseoAgentId,
        result,
        reason,
        proof_expires_at: null,
        watch_expires_at: normalized.expiresAt,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.store.sessionWatches.handoffs.insertHandoff(finalRow);
      return {
        status: result === "accepted" ? 201 : 200,
        receipt: presentReceipt(finalRow),
      };
    });

    if (outcome.receipt.result === "accepted") {
      reconcileHeadsForTask(this.deliveryDeps, normalized.taskId);
      this.wakeDelivery();
    }
    return outcome;
  }

  /** Automatically reconciles `pending(delivery_unverified)` final migrations on task change/event/timer/startup. */
  reconcilePendingMigrations(taskId?: string): number {
    const rows = taskId
      ? this.store.sessionWatches.handoffs.listPendingUnverifiedMigrationsForTask(taskId)
      : this.store.sessionWatches.handoffs.listAllPendingUnverifiedMigrations();
    if (rows.length === 0) return 0;
    let changed = 0;
    const touchedTasks = new Set<string>();

    this.store.transaction(() => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      for (const row of rows) {
        if (!row.task_id || !row.record_key || !row.cutover_id) continue;
        if (row.watch_expires_at && Date.parse(row.watch_expires_at) <= nowMs) {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: row.id,
            result: "ignored",
            reason: "expired",
            updatedAt: nowIso,
          });
          changed += 1;
          continue;
        }
        if (!isSourceTokenValid(this.store, row.token_id, nowMs)) continue;
        const cutover = this.store.sessionWatches.handoffs.getCutover(row.cutover_id);
        if (!cutover || cutover.status !== "active") continue;
        if (this.store.sessionWatches.handoffs.hasCancelIntent(row.token_id, row.record_key)) {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: row.id,
            result: "ignored",
            reason: "canceled_before_commit",
            updatedAt: nowIso,
          });
          changed += 1;
          continue;
        }
        const currentInvGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(row.token_id);
        if (row.token_invalidation_gen !== currentInvGen) {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: row.id,
            result: "ignored",
            reason: "canceled_before_commit",
            updatedAt: nowIso,
          });
          changed += 1;
          continue;
        }
        const task = this.store.tasks.getTask(row.task_id);
        if (!task) {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: row.id,
            result: "ignored",
            reason: "ended",
            updatedAt: nowIso,
          });
          changed += 1;
          continue;
        }
        const cutoverSeq = row.cutover_seq ?? 0;
        const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, this.bridge.knownSecrets());
        const round = resolveCurrentTaskRound(this.store, task.id, snap);

        const resolvedExited = snap.outcome === null && !snap.evaluated;
        const resolvedNewEdge = round !== null && round.eventSeq > cutoverSeq;
        if (!resolvedExited && !resolvedNewEdge) continue;

        const head = this.store.sessionWatches.ensureHead({
          id: `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          serverId: row.server_id ?? "",
          paseoAgentId: row.paseo_agent_id ?? "",
          taskId: task.id,
          cursorSeq: cutoverSeq,
          nowIso,
        });
        this.store.sessionWatches.setHeadBlockedRound({ id: head.id, kind: null, key: null, eventSeq: null, updatedAt: nowIso });
        const tokenRow = this.store.auth.getToken(row.token_id);
        const effectiveExpiry = effectiveMinExpiryIso(row.watch_expires_at, tokenRow?.expires_at ?? null);
        const sourceStatus = snap.outcome !== null ? "terminal_pending" : "active";
        const connId = row.connection_id ?? cutover.connection_id ?? "";
        const epGen = row.endpoint_generation ?? cutover.endpoint_generation ?? 0;
        const existingSource = this.store.sessionWatches.getSourceByTokenTarget({
          tokenId: row.token_id,
          sourceKind: "creation",
          connectionId: connId,
          endpointGeneration: epGen,
          serverId: row.server_id ?? "",
          paseoAgentId: row.paseo_agent_id ?? "",
          taskId: task.id,
        });
        if (existingSource) {
          this.store.sessionWatches.reactivateSource({
            id: existingSource.id,
            expectedGeneration: existingSource.source_generation,
            originKind: "migration",
            status: sourceStatus,
            cursorSeq: cutoverSeq,
            activatedAfterSeq: cutoverSeq,
            expiresAt: effectiveExpiry,
            handoffId: row.handoff_id,
            legacyRecordKey: row.record_key,
            updatedAt: nowIso,
          });
        } else {
          this.store.sessionWatches.insertSource({
            id: `sws_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
            head_id: head.id,
            token_id: row.token_id,
            source_kind: "creation",
            origin_kind: "migration",
            connection_id: connId,
            endpoint_generation: epGen,
            server_id: row.server_id ?? "",
            paseo_agent_id: row.paseo_agent_id ?? "",
            task_id: task.id,
            status: sourceStatus,
            source_generation: 1,
            cursor_seq: cutoverSeq,
            activated_after_seq: cutoverSeq,
            expires_at: effectiveExpiry,
            handoff_id: row.handoff_id,
            legacy_record_key: row.record_key,
            created_at: nowIso,
            updated_at: nowIso,
            ended_at: null,
          });
        }
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: row.id,
          result: "accepted",
          reason: resolvedNewEdge ? "migrated" : "prior_round_exited",
          updatedAt: nowIso,
        });
        touchedTasks.add(task.id);
        changed += 1;
      }
    });

    for (const tid of touchedTasks) {
      reconcileHeadsForTask(this.deliveryDeps, tid);
    }
    if (touchedTasks.size > 0) this.wakeDelivery();
    return changed;
  }
}
