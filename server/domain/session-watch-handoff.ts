import { randomUUID } from "node:crypto";
import type {
  CreationWatchIntentDto,
  SessionWatchCutoverDto,
  SessionWatchHandoffReceiptDto,
  SessionWatchStartPhase,
} from "@shared/dto/session-watches.js";
import { SessionWatchCutoverDomain } from "./session-watch-cutovers.js";
import { SessionWatchMigrationDomain } from "./session-watch-migration.js";
import type { DeskAgentActor } from "../actors.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { CancelSlotSnapshot, SessionWatchHandoffRow } from "../store/session-watch-handoffs.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  MAX_CREATION_PROOF_TTL_MS,
  assertExactAllowedKeys,
  capCreationWatchExpiry,
  computeCreationCoreDigest,
  computeRequestDigest,
  effectiveMinExpiryIso,
  normalizeBusinessBaseUrl,
} from "./session-watch-canonical.js";
import {
  isSourceTokenValid,
  reconcileHeadsForTask,
  resolveCurrentTaskRound,
  type SessionWatchDeliveryDeps,
} from "./session-watch-delivery.js";
import { buildTaskProgressSnapshot } from "./session-watch-messages.js";
import { resolveTargetSelector, verifyAndResolveLiveTarget } from "./session-watch-target.js";

const CANCEL_KEYS = new Set(["cancelId", "paseoAgentId", "serverId", "connectionId", "recordKey"]);
const INVALIDATE_KEYS = new Set(["invalidateId", "expectedInvalidationGen"]);
const ACTIVATE_KEYS = new Set(["handoffId"]);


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

export class SessionWatchHandoffDomain {
  private readonly migrations: SessionWatchMigrationDomain;
  private readonly cutovers: SessionWatchCutoverDomain;
  constructor(
    private readonly store: FolioStore,
    private readonly bridge: SessionWatchPaseoPort,
    private readonly baseUrl: string,
    private readonly clock: () => Date,
    private readonly deliveryDeps: SessionWatchDeliveryDeps,
    private readonly wakeDelivery: () => void,
  ) {
    this.migrations = new SessionWatchMigrationDomain(store, bridge, baseUrl, clock, deliveryDeps, wakeDelivery);
    this.cutovers = new SessionWatchCutoverDomain(store, bridge, baseUrl, clock);
  }

  canonicalBaseUrl(): string {
    return normalizeBusinessBaseUrl(this.baseUrl);
  }

  /** Pre-check creation watch intent before inserting task (zero writes, zero key consumption). */
  precheckCreationIntent(actor: DeskAgentActor, intent: CreationWatchIntentDto): void {
    if (!intent.wakeEnabled) return;
    if (!actor.permissionSet.has("session_watches:write")) {
      throw httpError(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "session_watches:write" });
    }
    const siteId = this.store.sessionWatches.siteId();
    if (!siteId || intent.siteId !== siteId) {
      throw httpError(409, "site_mismatch", "agent.session_watch_site_mismatch");
    }
    const nowMs = this.clock().getTime();
    if (intent.expiresAt && Date.parse(intent.expiresAt) <= nowMs) {
      throw httpError(400, "bad_field", "agent.session_watch_expires_invalid");
    }
  }

  /** Checks for an existing creation proof with the same (tokenId, handoffId) for replay/conflict detection. */
  findExistingCreationProof(
    tokenId: string,
    intent: CreationWatchIntentDto,
    createBody: Record<string, unknown>,
  ): SessionWatchHandoffRow | null {
    const existing = this.store.sessionWatches.handoffs.getHandoff(tokenId, "creation", intent.handoffId);
    if (!existing) return null;
    const digest = computeCreationCoreDigest(createBody, intent);
    if (existing.core_digest !== digest) {
      throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
    }
    return existing;
  }

  /**
   * Captures a `creation` proof inside the task-insert transaction BEFORE any
   * same-transaction inbox/status/start edge so `creation_event_seq` strictly
   * precedes subsequent events on the new task.
   */
  captureCreationProofInTx(input: {
    tokenId: string;
    tokenExpiresAt: string | null;
    taskId: string;
    intent: CreationWatchIntentDto;
    createBody: Record<string, unknown>;
    connectionId: string | null;
    endpointGeneration: number;
    autoStart: boolean;
    attached?: boolean;
    selfAttached?: boolean;
  }): SessionWatchHandoffRow {
    const nowMs = this.clock().getTime();
    const nowIso = new Date(nowMs).toISOString();
    const creationEventSeq = this.store.workflow.maxTaskEventSeq();
    const invalidationGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(input.tokenId);
    // Always bind creation proof strictly to intent.connectionId (never attachSession's target connection).
    const connId = input.intent.connectionId ?? "";
    const connRow = connId ? this.store.connections.getConnection(connId) : null;
    const endpointGen = connId ? (connRow?.endpoint_generation ?? input.endpointGeneration) : 0;
    const cancelSlot = this.store.sessionWatches.handoffs.captureCancelSlot({
      tokenId: input.tokenId,
      sourceKind: "creation",
      connectionId: connId,
      endpointGeneration: endpointGen,
      serverId: input.intent.serverId,
      paseoAgentId: input.intent.paseoAgentId,
      taskId: input.taskId,
    });
    const proofExpiresAt = new Date(nowMs + MAX_CREATION_PROOF_TTL_MS).toISOString();
    const watchExpiresAt = capCreationWatchExpiry(input.intent.expiresAt, input.tokenExpiresAt, nowMs);
    const coreDigest = computeCreationCoreDigest(input.createBody, input.intent);

    const row: SessionWatchHandoffRow = {
      id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      token_id: input.tokenId,
      task_id: input.taskId,
      kind: "creation",
      phase: input.selfAttached ? "committed" : "proof_only",
      start_phase: input.selfAttached || input.attached
        ? "started"
        : input.autoStart
          ? "pending_start"
          : "not_started",
      handoff_id: input.intent.handoffId,
      record_key: null,
      core_digest: coreDigest,
      request_digest: coreDigest,
      cutover_id: null,
      cutover_seq: null,
      creation_event_seq: creationEventSeq,
      cancel_slot_json: JSON.stringify(cancelSlot),
      token_invalidation_gen: invalidationGen,
      connection_id: connId || null,
      endpoint_generation: endpointGen,
      server_id: input.intent.serverId,
      paseo_agent_id: input.intent.paseoAgentId,
      result: input.selfAttached ? "ignored" : "pending",
      reason: input.selfAttached ? "self_attached" : "awaiting_activation",
      proof_expires_at: proofExpiresAt,
      watch_expires_at: watchExpiresAt,
      created_at: nowIso,
      updated_at: nowIso,
    };
    this.store.sessionWatches.handoffs.insertHandoff(row);
    return row;
  }

  casStartPhase(proofId: string, expected: SessionWatchStartPhase, next: SessionWatchStartPhase): boolean {
    return this.store.sessionWatches.handoffs.casStartPhase(proofId, expected, next, this.clock().toISOString());
  }

  abortCreationProof(proofId: string, reason = "creation_aborted"): void {
    this.store.sessionWatches.handoffs.abortCreationHandoff(proofId, reason, this.clock().toISOString());
  }

  // --- 1. POST /session-watch-handoff/watches ---

  async activateCreationWatch(actor: DeskAgentActor, body: Record<string, unknown>): Promise<{ status: number; receipt: SessionWatchHandoffReceiptDto }> {
    assertExactAllowedKeys(body, ACTIVATE_KEYS);
    const handoffId = requireStr(body, "handoffId", 160);
    const existing = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId);
    if (!existing) {
      throw httpError(404, "not_found", "agent.session_watch_handoff_not_found");
    }
    if (existing.phase !== "proof_only") {
      return { status: 200, receipt: presentReceipt(existing) };
    }
    const nowMs0 = this.clock().getTime();
    if (existing.proof_expires_at && Date.parse(existing.proof_expires_at) <= nowMs0) {
      this.store.sessionWatches.handoffs.updateHandoffResult({
        id: existing.id,
        phase: "aborted",
        result: "ignored",
        reason: "proof_expired",
        updatedAt: new Date(nowMs0).toISOString(),
      });
      const updated = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!;
      return { status: 200, receipt: presentReceipt(updated) };
    }

    // Online verify target OUTSIDE the write transaction.
    const verified = await verifyAndResolveLiveTarget(
      this.store,
      this.bridge,
      {
        paseoAgentId: existing.paseo_agent_id ?? "",
        ...(existing.server_id ? { serverId: existing.server_id } : {}),
        ...(existing.connection_id ? { connectionId: existing.connection_id } : {}),
        fromEnvHeaders: false,
      },
      new Date(nowMs0).toISOString(),
    );

    const outcome = this.store.transaction((): { status: number; receipt: SessionWatchHandoffReceiptDto } => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const fresh = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId);
      if (!fresh) throw httpError(404, "not_found", "agent.session_watch_handoff_not_found");
      if (fresh.phase !== "proof_only") return { status: 200, receipt: presentReceipt(fresh) };

      if (!isSourceTokenValid(this.store, actor.tokenId, nowMs)) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }
      if (fresh.proof_expires_at && Date.parse(fresh.proof_expires_at) <= nowMs) {
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: fresh.id,
          phase: "aborted",
          result: "ignored",
          reason: "proof_expired",
          updatedAt: nowIso,
        });
        return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
      }
      const currentInvGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId);
      if (fresh.token_invalidation_gen !== currentInvGen) {
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: fresh.id,
          phase: "aborted",
          result: "ignored",
          reason: "canceled_before_commit",
          updatedAt: nowIso,
        });
        return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
      }
      if (fresh.cancel_slot_json) {
        const snapshot = JSON.parse(fresh.cancel_slot_json) as CancelSlotSnapshot;
        if (!this.store.sessionWatches.handoffs.isCancelSlotEqual(snapshot)) {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: fresh.id,
            phase: "aborted",
            result: "ignored",
            reason: "canceled_before_commit",
            updatedAt: nowIso,
          });
          return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
        }
      }
      if (this.store.sessionWatches.handoffs.getRecipientArchivedGen(verified.serverId, verified.paseoAgentId) !== verified.archivedGuardGen) {
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }

      const taskId = fresh.task_id ?? "";
      const task = this.store.tasks.getTask(taskId);
      if (!task) {
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: fresh.id,
          phase: "aborted",
          result: "ignored",
          reason: "task_missing",
          updatedAt: nowIso,
        });
        return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
      }

      const creationEventSeq = fresh.creation_event_seq ?? 0;
      const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, this.bridge.knownSecrets());
      const round = resolveCurrentTaskRound(this.store, task.id, snap);

      // If already terminal at or before creation_event_seq, ignore as ended.
      if (snap.outcome !== null && (!round || round.eventSeq <= creationEventSeq)) {
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: fresh.id,
          phase: "committed",
          result: "ignored",
          reason: "ended",
          updatedAt: nowIso,
        });
        return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
      }

      const isTerminalPending = snap.outcome !== null && round !== null && round.eventSeq > creationEventSeq;
      const sourceStatus = isTerminalPending ? "terminal_pending" : "active";
      const tokenRow = this.store.auth.getToken(actor.tokenId);
      const effectiveExpiry = effectiveMinExpiryIso(fresh.watch_expires_at, tokenRow?.expires_at ?? null);
      if (effectiveExpiry && Date.parse(effectiveExpiry) <= nowMs) {
        this.store.sessionWatches.handoffs.updateHandoffResult({
          id: fresh.id,
          phase: "aborted",
          result: "ignored",
          reason: "expired",
          updatedAt: nowIso,
        });
        return { status: 200, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
      }

      const head = this.store.sessionWatches.ensureHead({
        id: `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        serverId: verified.serverId,
        paseoAgentId: verified.paseoAgentId,
        taskId: task.id,
        cursorSeq: creationEventSeq,
        nowIso,
      });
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
          originKind: "creation",
          status: sourceStatus,
          cursorSeq: creationEventSeq,
          activatedAfterSeq: creationEventSeq,
          expiresAt: effectiveExpiry,
          handoffId: fresh.handoff_id,
          legacyRecordKey: null,
          updatedAt: nowIso,
        });
      } else {
        this.store.sessionWatches.insertSource({
          id: `sws_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          head_id: head.id,
          token_id: actor.tokenId,
          source_kind: "creation",
          origin_kind: "creation",
          connection_id: verified.connectionId,
          endpoint_generation: verified.endpointGeneration,
          server_id: verified.serverId,
          paseo_agent_id: verified.paseoAgentId,
          task_id: task.id,
          status: sourceStatus,
          source_generation: 1,
          cursor_seq: creationEventSeq,
          activated_after_seq: creationEventSeq,
          expires_at: effectiveExpiry,
          handoff_id: fresh.handoff_id,
          legacy_record_key: null,
          created_at: nowIso,
          updated_at: nowIso,
          ended_at: null,
        });
      }
      this.store.sessionWatches.handoffs.updateHandoffResult({
        id: fresh.id,
        phase: "committed",
        result: "accepted",
        reason: isTerminalPending ? "terminal_pending" : "activated",
        updatedAt: nowIso,
      });
      return { status: 201, receipt: presentReceipt(this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "creation", handoffId)!) };
    });

    if (outcome.status === 201) {
      reconcileHeadsForTask(this.deliveryDeps, existing.task_id ?? "");
      this.wakeDelivery();
    }
    return outcome;
  }

  submitMigration(actor: DeskAgentActor, body: Record<string, unknown>): Promise<{ status: number; receipt: SessionWatchHandoffReceiptDto }> {
    return this.migrations.submitMigration(actor, body);
  }

  reconcilePendingMigrations(taskId?: string): number {
    return this.migrations.reconcilePendingMigrations(taskId);
  }

  createCutover(body: Record<string, unknown>): Promise<SessionWatchCutoverDto> {
    return this.cutovers.createCutover(body);
  }

  listCutovers(): SessionWatchCutoverDto[] {
    return this.cutovers.listCutovers();
  }

  revokeCutover(cutoverId: string): boolean {
    return this.cutovers.revokeCutover(cutoverId);
  }

  // --- 3. GET /session-watch-handoff/receipts/:handoffId ---

  getReceipt(actor: DeskAgentActor, handoffId: string): SessionWatchHandoffReceiptDto {
    const clean = handoffId.trim();
    if (!clean) throw httpError(400, "bad_field", "field.required", { label: "handoffId" });
    const row = this.store.sessionWatches.handoffs.getHandoffByIdAnyKind(actor.tokenId, clean);
    if (!row) throw httpError(404, "not_found", "agent.session_watch_handoff_not_found");
    return presentReceipt(row);
  }

  // --- 4. POST /session-watch-handoff/watches/:taskId/cancel ---

  cancelCreationWatch(actor: DeskAgentActor, taskId: string, body: Record<string, unknown>): SessionWatchHandoffReceiptDto {
    assertExactAllowedKeys(body, CANCEL_KEYS);
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const cancelId = requireStr(body, "cancelId", 160);
    const recordKey = body.recordKey === undefined ? undefined : requireStr(body, "recordKey", 128);
    const requestDigest = computeRequestDigest("cancel", {
      taskId: cleanTaskId,
      recordKey: recordKey ?? null,
      paseoAgentId: body.paseoAgentId ?? null,
      serverId: body.serverId ?? null,
      connectionId: body.connectionId ?? null,
    });

    return this.store.transaction(() => {
      const nowIso = this.clock().toISOString();
      const existing = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "cancel", cancelId);
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        return presentReceipt(existing);
      }

      if (recordKey) {
        // Verify recordKey belongs to this token's migration/manifest/preflight history and matches taskId.
        const finalMig = this.store.sessionWatches.handoffs.getFinalMigrationByRecordKey(recordKey);
        const activeManifest = this.store.sessionWatches.handoffs.getActiveManifestByRecordKey(recordKey);
        const anyTokenRecord = this.store.sessionWatches.handoffs.findTokenHandoffByRecordKey(actor.tokenId, recordKey);
        const matched = finalMig?.token_id === actor.tokenId
          ? finalMig
          : activeManifest?.token_id === actor.tokenId
            ? activeManifest
            : anyTokenRecord;
        if (matched && matched.task_id && matched.task_id !== cleanTaskId) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        this.store.sessionWatches.handoffs.recordCancelIntent(actor.tokenId, recordKey, cleanTaskId, nowIso);
        const sources = this.store.sessionWatches.listLiveSourcesByRecordKey(actor.tokenId, recordKey);
        for (const s of sources) {
          this.store.sessionWatches.endSource(s.id, "canceled", nowIso);
          this.store.sessionWatches.handoffs.bumpCancelSlot({
            tokenId: actor.tokenId,
            sourceKind: "creation",
            connectionId: s.connection_id,
            endpointGeneration: s.endpoint_generation,
            serverId: s.server_id,
            paseoAgentId: s.paseo_agent_id,
            taskId: s.task_id,
            nowIso,
          });
        }
        if (finalMig && finalMig.token_id === actor.tokenId && finalMig.result === "pending") {
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: finalMig.id,
            result: "ignored",
            reason: "canceled_before_commit",
            updatedAt: nowIso,
          });
        }
      } else {
        const selector = resolveTargetSelector(
          {
            paseoAgentId: body.paseoAgentId as string | undefined,
            serverId: body.serverId as string | undefined,
            connectionId: body.connectionId as string | undefined,
          },
          undefined,
          { allowMissingForOfflineDelete: true },
        );
        const matches = this.store.sessionWatches.listLiveSourcesForToken({
          tokenId: actor.tokenId,
          sourceKind: "creation",
          taskId: cleanTaskId,
          includeTerminalPending: true,
          ...(selector ? {
            paseoAgentId: selector.paseoAgentId,
            ...(selector.serverId ? { serverId: selector.serverId } : {}),
            ...(selector.connectionId ? { connectionId: selector.connectionId } : {}),
          } : {}),
        });
        const proofMatches = this.store.sessionWatches.handoffs.listCreationProofOnlyForTokenTask({
          tokenId: actor.tokenId,
          taskId: cleanTaskId,
          ...(selector ? {
            paseoAgentId: selector.paseoAgentId,
            ...(selector.serverId ? { serverId: selector.serverId } : {}),
            ...(selector.connectionId ? { connectionId: selector.connectionId } : {}),
          } : {}),
        });
        if (!selector) {
          const targetKeys = new Set<string>();
          for (const s of matches) {
            targetKeys.add(`${s.server_id}\u0000${s.paseo_agent_id}\u0000${s.connection_id}`);
          }
          for (const p of proofMatches) {
            targetKeys.add(`${p.server_id ?? ""}\u0000${p.paseo_agent_id ?? ""}\u0000${p.connection_id ?? ""}`);
          }
          if (targetKeys.size > 1) {
            throw httpError(400, "bad_field", "agent.session_watch_ambiguous_target");
          }
        }
        for (const s of matches) {
          this.store.sessionWatches.endSource(s.id, "canceled", nowIso);
          this.store.sessionWatches.handoffs.bumpCancelSlot({
            tokenId: actor.tokenId,
            sourceKind: "creation",
            connectionId: s.connection_id,
            endpointGeneration: s.endpoint_generation,
            serverId: s.server_id,
            paseoAgentId: s.paseo_agent_id,
            taskId: s.task_id,
            nowIso,
          });
        }
        for (const p of proofMatches) {
          if (p.server_id && p.paseo_agent_id) {
            this.store.sessionWatches.handoffs.bumpCancelSlot({
              tokenId: actor.tokenId,
              sourceKind: "creation",
              ...(p.connection_id ? { connectionId: p.connection_id, endpointGeneration: p.endpoint_generation ?? 0 } : {}),
              serverId: p.server_id,
              paseoAgentId: p.paseo_agent_id,
              taskId: cleanTaskId,
              nowIso,
            });
          }
          this.store.sessionWatches.handoffs.updateHandoffResult({
            id: p.id,
            phase: "aborted",
            result: "ignored",
            reason: "canceled_before_commit",
            updatedAt: nowIso,
          });
        }
        if (selector) {
          if (selector.serverId) {
            this.store.sessionWatches.handoffs.bumpCancelSlot({
              tokenId: actor.tokenId,
              sourceKind: "creation",
              serverId: selector.serverId,
              paseoAgentId: selector.paseoAgentId,
              taskId: cleanTaskId,
              nowIso,
            });
          } else if (selector.connectionId) {
            const conn = this.store.connections.getConnection(selector.connectionId);
            const sid = conn ? (this.bridge.liveServerId(conn.id)?.trim() || conn.server_id?.trim() || "") : "";
            if (conn && sid) {
              this.store.sessionWatches.handoffs.bumpCancelSlot({
                tokenId: actor.tokenId,
                sourceKind: "creation",
                connectionId: conn.id,
                endpointGeneration: conn.endpoint_generation,
                serverId: sid,
                paseoAgentId: selector.paseoAgentId,
                taskId: cleanTaskId,
                nowIso,
              });
            }
          }
        }
      }
      this.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);

      const row: SessionWatchHandoffRow = {
        id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        token_id: actor.tokenId,
        task_id: cleanTaskId,
        kind: "cancel",
        phase: "committed",
        start_phase: null,
        handoff_id: cancelId,
        record_key: recordKey ?? null,
        core_digest: null,
        request_digest: requestDigest,
        cutover_id: null,
        cutover_seq: null,
        creation_event_seq: null,
        cancel_slot_json: null,
        token_invalidation_gen: this.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId),
        connection_id: null,
        endpoint_generation: null,
        server_id: null,
        paseo_agent_id: null,
        result: "accepted",
        reason: "canceled",
        proof_expires_at: null,
        watch_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.store.sessionWatches.handoffs.insertHandoff(row);
      return presentReceipt(row);
    });
  }

  // --- 5. POST /session-watch-handoff/invalidate ---

  invalidateTokenCreation(actor: DeskAgentActor, body: Record<string, unknown>): SessionWatchHandoffReceiptDto {
    assertExactAllowedKeys(body, INVALIDATE_KEYS);
    const invalidateId = requireStr(body, "invalidateId", 160);
    const expectedGen = body.expectedInvalidationGen;
    if (typeof expectedGen !== "number" || !Number.isInteger(expectedGen) || expectedGen < 0) {
      throw httpError(400, "bad_field", "field.wrong_type", { label: "expectedInvalidationGen" });
    }
    const requestDigest = computeRequestDigest("invalidate", { expectedGen });

    return this.store.transaction(() => {
      const nowIso = this.clock().toISOString();
      const existing = this.store.sessionWatches.handoffs.getHandoff(actor.tokenId, "invalidate", invalidateId);
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          throw httpError(409, "conflict", "agent.session_watch_handoff_conflict");
        }
        return presentReceipt(existing);
      }
      const currentGen = this.store.sessionWatches.handoffs.getTokenInvalidationGen(actor.tokenId);
      if (expectedGen !== currentGen) {
        throw httpError(409, "conflict", "agent.session_watch_invalidation_gen_conflict");
      }
      const nextGen = this.store.sessionWatches.handoffs.incrementTokenInvalidationGen(actor.tokenId, nowIso);
      this.store.sessionWatches.revokeCreationSourcesForToken(actor.tokenId, nowIso);
      this.store.sessionWatches.handoffs.revokePendingForToken(actor.tokenId, nowIso, true);
      this.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);

      const row: SessionWatchHandoffRow = {
        id: `swhf_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        token_id: actor.tokenId,
        task_id: null,
        kind: "invalidate",
        phase: "committed",
        start_phase: null,
        handoff_id: invalidateId,
        record_key: null,
        core_digest: null,
        request_digest: requestDigest,
        cutover_id: null,
        cutover_seq: null,
        creation_event_seq: null,
        cancel_slot_json: null,
        token_invalidation_gen: nextGen,
        connection_id: null,
        endpoint_generation: null,
        server_id: null,
        paseo_agent_id: null,
        result: "accepted",
        reason: "invalidated",
        proof_expires_at: null,
        watch_expires_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.store.sessionWatches.handoffs.insertHandoff(row);
      return presentReceipt(row);
    });
  }

}
