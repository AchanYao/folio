import { randomUUID } from "node:crypto";
import { isTokenExpired, parseStoredTokenPermissions } from "@shared/token-permissions.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type {
  SessionWatchDeliveryRow,
  SessionWatchHeadRow,
  SessionWatchSourceRow,
} from "../store/session-watches.js";
import { isClientTokenRowActive } from "../token-auth.js";
import type {
  MessageDeliveryCheckOptions,
  MessageDeliveryHostAnchor,
  SessionWatchPaseoPort,
} from "./ports/paseo.js";
import {
  buildTaskProgressSnapshot,
  buildWatchNotificationMessage,
  canonicalPayloadHash,
  classifyAgentEligibility,
  classifySendFailure,
  isCoordinatedLegacyMessageId,
  legacyWakeCheckSpec,
  sessionWatchMessageIdV2,
  taskTerminalOutcome,
} from "./session-watch-messages.js";
import {
  isHeadRoundCovered,
  matchesBlockedRound,
  resolveCurrentTaskRound,
} from "./session-watch-round.js";

export { findCanonicalTerminalSeq, isHeadRoundCovered, matchesBlockedRound, resolveCurrentTaskRound, type CurrentTaskRound } from "./session-watch-round.js";

export type SessionWatchDeliveryDeps = {
  store: FolioStore;
  bridge: SessionWatchPaseoPort;
  baseUrl: string;
  retryDelaysMs: readonly number[];
  clock: () => Date;
  isClosing: () => boolean;
};

export function isSourceTokenValid(store: FolioStore, tokenId: string | null, nowMs: number): boolean {
  if (!tokenId) return false;
  const row = store.auth.getToken(tokenId);
  if (!isClientTokenRowActive(row, nowMs) || !row) return false;
  const perms = parseStoredTokenPermissions(row.permissions_json);
  return Boolean(perms?.includes("session_watches:write"));
}

export function isSourceBindingValid(store: FolioStore, source: SessionWatchSourceRow, nowMs: number): boolean {
  if (source.status !== "active" && source.status !== "terminal_pending") return false;
  if (isTokenExpired(source.expires_at, nowMs)) return false;
  if (!isSourceTokenValid(store, source.token_id, nowMs)) return false;
  const conn = store.connections.getConnection(source.connection_id);
  if (!conn || conn.endpoint_generation !== source.endpoint_generation) return false;
  const serverId = source.server_id.trim();
  if (!serverId) return false;
  if (conn.server_id && conn.server_id.trim() !== serverId) return false;
  return true;
}

function validateAndPruneSourcesForHeadInTx(
  store: FolioStore,
  head: SessionWatchHeadRow,
  nowMs: number,
  nowIso: string,
): SessionWatchSourceRow[] {
  const archivedGen = store.sessionWatches.handoffs.getRecipientArchivedGen(head.server_id, head.paseo_agent_id);
  const sources = store.sessionWatches.listLiveSourcesForHead(head.id);
  const valid: SessionWatchSourceRow[] = [];
  for (const source of sources) {
    if (archivedGen > 0 && source.status !== "archived") {
      // Only check if archive guard applies when we already confirmed archive;
      // fresh re-subscription after unarchive starts after higher generation (handled by new source creation).
    }
    if (isTokenExpired(source.expires_at, nowMs)) {
      store.sessionWatches.endSource(source.id, "expired", nowIso);
      continue;
    }
    if (!isSourceTokenValid(store, source.token_id, nowMs)) {
      store.sessionWatches.endSource(source.id, "revoked", nowIso);
      continue;
    }
    const conn = store.connections.getConnection(source.connection_id);
    if (!conn || conn.endpoint_generation !== source.endpoint_generation || (conn.server_id && conn.server_id.trim() !== source.server_id.trim())) {
      store.sessionWatches.endSource(source.id, "endpoint_changed", nowIso);
      continue;
    }
    valid.push(source);
  }
  return valid;
}

export function reconcileHeadsForTask(deps: SessionWatchDeliveryDeps, taskId: string): number {
  if (deps.isClosing()) return 0;
  const heads = deps.store.sessionWatches.listHeadsForTask(taskId);
  if (heads.length === 0) return 0;
  const nowMs = deps.clock().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const knownSecrets = deps.bridge.knownSecrets();
  let changed = 0;

  deps.store.transaction(() => {
    const task = deps.store.tasks.getTask(taskId);
    const currentHeads = deps.store.sessionWatches.listHeadsForTask(taskId);
    if (!task) {
      for (const head of currentHeads) {
        changed += deps.store.sessionWatches.endLiveSourcesForHead(head.id, "missing", nowIso);
      }
      deps.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
      return;
    }

    const maxSeq = deps.store.workflow.maxTaskEventSeq();
    const snap = buildTaskProgressSnapshot(deps.store, task, deps.baseUrl, knownSecrets);
    const round = resolveCurrentTaskRound(deps.store, taskId, snap);

    for (const head of currentHeads) {
      const liveSources = validateAndPruneSourcesForHeadInTx(deps.store, head, nowMs, nowIso);
      // Update head attention snapshot.
      const nextAttKey = round?.kind === "attention" ? round.cycleKey : null;
      const nextAttSeq = round?.kind === "attention" ? round.eventSeq : null;
      if (head.cursor_seq !== maxSeq || head.active_attention_key !== nextAttKey || head.active_attention_entered_seq !== nextAttSeq) {
        deps.store.sessionWatches.updateHeadState({
          id: head.id,
          cursorSeq: maxSeq,
          activeAttentionKey: nextAttKey,
          activeAttentionEnteredSeq: nextAttSeq,
          updatedAt: nowIso,
        });
      }

      // Close active / stale terminal_pending sources consistently when task state transitions.
      if (snap.outcome !== null) {
        const covered = round !== null && isHeadRoundCovered(head, round);
        for (const s of liveSources) {
          if (covered) {
            deps.store.sessionWatches.endSource(s.id, snap.outcome, nowIso);
            changed += 1;
          } else if (round === null || s.activated_after_seq >= round.eventSeq) {
            deps.store.sessionWatches.endSource(s.id, snap.outcome, nowIso);
            changed += 1;
          }
        }
      } else {
        // Task reopened / no longer terminal: retire leftover terminal_pending sources so they don't stay hidden & active.
        for (const s of liveSources) {
          if (s.status === "terminal_pending") {
            deps.store.sessionWatches.endSource(s.id, "canceled", nowIso);
            changed += 1;
          }
        }
      }

      const eligibleSources = round
        ? deps.store.sessionWatches.listLiveSourcesForHead(head.id).filter((s) => s.activated_after_seq < round.eventSeq)
        : [];

      // Supersede any queued deliveries whose round no longer matches the current real round.
      const deliveries = deps.store.sessionWatches.listDeliveriesForHead(head.id);
      for (const del of deliveries) {
        if (del.is_legacy_readonly === 1 || del.delivery_state !== "queued") continue;
        const stillCurrent = round !== null
          && del.kind === round.kind
          && del.cycle_key === round.cycleKey
          && del.event_seq === round.eventSeq;
        if (!stillCurrent) {
          if (deps.store.sessionWatches.abandonDelivery(del.id, "superseded", nowIso)) {
            changed += 1;
          }
        } else if (eligibleSources.length === 0) {
          if (deps.store.sessionWatches.abandonDelivery(del.id, "no_live_source", nowIso)) {
            changed += 1;
          }
        } else if (del.last_error === "blocked_round" && round && !matchesBlockedRound(head, round)) {
          deps.store.db.prepare(
            `UPDATE session_watch_deliveries
             SET next_attempt_at = ?, last_error = NULL, updated_at = ?
             WHERE id = ? AND delivery_state = 'queued'`,
          ).run(nowIso, nowIso, del.id);
          changed += 1;
        }
      }

      if (!round || eligibleSources.length === 0) continue;
      if (isHeadRoundCovered(head, round)) continue;
      if (matchesBlockedRound(head, round)) continue;
      const existingLive = deps.store.sessionWatches.findLiveDeliveryForRound(head.id, round.kind, round.cycleKey, round.eventSeq);
      if (existingLive) continue;

      // Pick the first valid eligible source binding for outbound delivery.
      const chosenSource = eligibleSources[0]!;
      const messageText = buildWatchNotificationMessage({ kind: round.kind, progress: snap.progress, knownSecrets });
      const payloadHash = canonicalPayloadHash(messageText);
      const messageId = sessionWatchMessageIdV2({
        headId: head.id,
        kind: round.kind,
        eventSeq: round.eventSeq,
        payloadHash,
      });
      const inserted = deps.store.sessionWatches.insertDelivery({
        id: `swd_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        head_id: head.id,
        task_id: task.id,
        connection_id: chosenSource.connection_id,
        endpoint_generation: chosenSource.endpoint_generation,
        server_id: chosenSource.server_id,
        paseo_agent_id: chosenSource.paseo_agent_id,
        kind: round.kind,
        cycle_key: round.cycleKey,
        reason: round.reason,
        event_seq: round.eventSeq,
        head_generation: head.head_generation,
        message_id: messageId,
        message_text: messageText,
        canonical_payload_hash: payloadHash,
        delivery_state: "queued",
        has_unknown_attempt: 0,
        claim_nonce: null,
        attempts: 0,
        next_attempt_at: nowIso,
        host_anchor_json: null,
        replaced_from_delivery_id: null,
        is_legacy_readonly: 0,
        legacy_watch_id: null,
        legacy_candidate_ids_json: null,
        last_error: null,
        created_at: nowIso,
        updated_at: nowIso,
      });
      if (inserted) changed += 1;
    }
  });

  return changed;
}

function chooseValidSourceForDelivery(
  store: FolioStore,
  delivery: SessionWatchDeliveryRow,
  nowMs: number,
): SessionWatchSourceRow | null {
  const sources = store.sessionWatches.listLiveSourcesForHead(delivery.head_id);
  for (const s of sources) {
    if (s.activated_after_seq >= delivery.event_seq) continue;
    if (!isSourceBindingValid(store, s, nowMs)) continue;
    return s;
  }
  return null;
}

function checkQueueSupported(bridge: SessionWatchPaseoPort, connectionId: string): boolean {
  if (typeof bridge.supportsNonAgentMessageQueue !== "function") {
    return true;
  }
  return bridge.supportsNonAgentMessageQueue(connectionId) === true;
}

function parseHostAnchor(raw: string | null): MessageDeliveryHostAnchor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as MessageDeliveryHostAnchor;
    if (parsed && typeof parsed === "object") {
      return {
        timelineEpoch: typeof parsed.timelineEpoch === "string" ? parsed.timelineEpoch : null,
        tailSeq: typeof parsed.tailSeq === "number" ? parsed.tailSeq : null,
      };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function buildDeliveryCheckOptions(delivery: SessionWatchDeliveryRow): MessageDeliveryCheckOptions {
  const hostAnchor = parseHostAnchor(delivery.host_anchor_json);
  if (delivery.is_legacy_readonly === 1) {
    const spec = legacyWakeCheckSpec({
      taskId: delivery.task_id,
      paseoAgentId: delivery.paseo_agent_id,
      kind: delivery.kind,
      reason: delivery.reason,
    });
    return {
      messageId: delivery.message_id,
      coordinatedMessageId: isCoordinatedLegacyMessageId(delivery.message_id),
      expectedTextPrefixes: spec.expectedTextPrefixes,
      legacyExactIds: spec.legacyExactIds,
      legacyExactTextPrefixes: spec.legacyExactTextPrefixes,
      legacyPrefixes: spec.legacyPrefixes,
      legacyPrefixTextPrefixes: spec.legacyPrefixTextPrefixes,
      legacyPrefixAnySubstrings: spec.legacyPrefixAnySubstrings,
      hostAnchor,
    };
  }
  return {
    messageId: delivery.message_id,
    canonicalPayloadHash: delivery.canonical_payload_hash || null,
    hostAnchor,
  };
}

export async function deliverSingleItem(deps: SessionWatchDeliveryDeps, deliveryId: string): Promise<void> {
  const nowMs0 = deps.clock().getTime();
  const nowIso0 = new Date(nowMs0).toISOString();
  const initial = deps.store.sessionWatches.getDelivery(deliveryId);
  if (!initial || (initial.delivery_state !== "queued" && initial.delivery_state !== "unconfirmed")) return;

  // Validate delivery freshness & source before any remote I/O.
  const preCheck = preValidateDelivery(deps, initial, nowMs0, nowIso0);
  if (!preCheck) return;
  const { delivery: del0, source: src0, binding, preArchivedGen } = preCheck;

  if (!deps.bridge.isLive(binding.connectionId)) {
    deferDelivery(deps, del0, del0.delivery_state === "unconfirmed", "host_offline");
    return;
  }
  const initialServerId = deps.bridge.liveServerId(binding.connectionId)?.trim() ?? "";
  if (!initialServerId) {
    deferDelivery(deps, del0, del0.delivery_state === "unconfirmed", "host_offline");
    return;
  }
  if (initialServerId !== del0.server_id.trim()) {
    if (src0) {
      endEndpointChanged(deps, src0, del0, nowIso0);
    } else {
      deps.store.sessionWatches.abandonDelivery(del0.id, "endpoint_changed", nowIso0);
    }
    return;
  }

  // Always inspect unconfirmed/unknown/legacy readonly deliveries strictly read-only. Never resend or swap keys!
  if (del0.delivery_state === "unconfirmed" || del0.has_unknown_attempt === 1 || del0.is_legacy_readonly === 1) {
    const check = await deps.bridge.inspectMessageDelivery(
      binding.connectionId,
      del0.paseo_agent_id,
      buildDeliveryCheckOptions(del0),
      binding.endpointGeneration,
    ).catch(() => ({ status: "unknown" as const, recipientArchived: false }));
    if (deps.isClosing()) return;
    if (check.recipientArchived) {
      const archNowIso = deps.clock().toISOString();
      deps.store.transaction(() => {
        deps.store.sessionWatches.archiveRecipientGuard(del0.server_id, del0.paseo_agent_id, archNowIso);
      });
    }
    if (check.status === "confirmed") {
      commitDeliveryConfirmed(deps, del0, null);
      return;
    }
    if (check.status === "conflict") {
      deferDelivery(deps, del0, true, "key_conflict");
      return;
    }
    // `absent_in_window` / `unknown` / `not_found` -> stay unconfirmed with backoff (0 resends).
    deferDelivery(deps, del0, true, check.status === "absent_in_window" ? "absent_in_window" : "unconfirmed_unknown");
    return;
  }

  if (!src0) {
    deps.store.sessionWatches.abandonDelivery(del0.id, "no_live_source", nowIso0);
    return;
  }

  // Check queue capability before claiming or sending.
  if (!checkQueueSupported(deps.bridge, src0.connection_id)) {
    deferDelivery(deps, del0, false, "queue_unsupported");
    return;
  }

  // Capture native tail host anchor before first send (persisted atomically with claim).
  let capturedHostAnchorJson: string | null = del0.host_anchor_json;
  if (!capturedHostAnchorJson && typeof deps.bridge.captureHostAnchor === "function") {
    try {
      const anchor = await deps.bridge.captureHostAnchor(src0.connection_id, del0.paseo_agent_id, src0.endpoint_generation);
      if (anchor) {
        capturedHostAnchorJson = JSON.stringify({
          timelineEpoch: anchor.timelineEpoch,
          tailSeq: anchor.tailSeq,
        });
      }
    } catch {
      /* ignore transient anchor read failure */
    }
    if (deps.isClosing()) return;
  }

  // Inspect live recipient eligibility before send.
  let freshAgent;
  try {
    freshAgent = await deps.bridge.inspectLive(src0.connection_id, del0.paseo_agent_id);
  } catch {
    deferDelivery(deps, del0, false, "inspect_failed");
    return;
  }
  if (deps.isClosing()) return;

  // === Synchronous fence: ZERO awaits between here and bridge.send() ===
  const nowMs = deps.clock().getTime();
  const nowIso = new Date(nowMs).toISOString();

  const liveServerRightNow = deps.bridge.liveServerId(src0.connection_id)?.trim() ?? "";
  if (!liveServerRightNow) {
    deferDelivery(deps, del0, false, "host_offline");
    return;
  }
  if (liveServerRightNow !== del0.server_id.trim()) {
    endEndpointChanged(deps, src0, del0, nowIso);
    return;
  }

  // Check recipient archive guard generation against pre-captured value (stale active from alias B cannot clear fence!).
  const currentArchivedGen = deps.store.sessionWatches.handoffs.getRecipientArchivedGen(del0.server_id, del0.paseo_agent_id);
  if (currentArchivedGen !== preArchivedGen) {
    deps.store.sessionWatches.abandonDelivery(del0.id, "recipient_archived", nowIso);
    return;
  }

  // Check confirmed archive from live response or cache.
  if (freshAgent && freshAgent.archivedAt !== null && freshAgent.archivedAt !== undefined && String(freshAgent.archivedAt).trim() !== "") {
    deps.store.transaction(() => {
      deps.store.sessionWatches.archiveRecipientGuard(del0.server_id, del0.paseo_agent_id, nowIso);
    });
    return;
  }
  const cached = deps.bridge.cachedAgent(src0.connection_id, del0.paseo_agent_id);
  if (cached && cached.archivedAt !== null && cached.archivedAt !== undefined && String(cached.archivedAt).trim() !== "") {
    deps.store.transaction(() => {
      deps.store.sessionWatches.archiveRecipientGuard(del0.server_id, del0.paseo_agent_id, nowIso);
    });
    return;
  }

  const boundHere = deps.store.sessionWatches.isAgentBoundToStageRun(src0.connection_id, del0.paseo_agent_id);
  const boundAcross = deps.store.sessionWatches.isAgentStageBoundAcrossAliases(del0.server_id, del0.paseo_agent_id);
  const eligibility = classifyAgentEligibility(freshAgent, del0.paseo_agent_id, boundHere || boundAcross);
  if (eligibility !== "eligible") {
    if (eligibility === "archived") {
      deps.store.transaction(() => {
        deps.store.sessionWatches.archiveRecipientGuard(del0.server_id, del0.paseo_agent_id, nowIso);
      });
    } else {
      deps.store.sessionWatches.endSource(src0.id, eligibility, nowIso);
      deps.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
    }
    return;
  }

  // Re-check queue capability synchronously right before claim.
  if (!checkQueueSupported(deps.bridge, src0.connection_id)) {
    deferDelivery(deps, del0, false, "queue_unsupported");
    return;
  }

  // Final transactional validation + CAS claim with claim_nonce.
  const claimNonce = randomUUID().slice(0, 12);
  let claimed: SessionWatchDeliveryRow | null = null;
  deps.store.transaction(() => {
    const freshDel = deps.store.sessionWatches.getDelivery(del0.id);
    if (!freshDel || freshDel.delivery_state !== "queued" || freshDel.has_unknown_attempt !== 0 || freshDel.is_legacy_readonly === 1) {
      return;
    }
    const freshPre = preValidateDelivery(deps, freshDel, nowMs, nowIso);
    if (!freshPre || !freshPre.source || freshPre.preArchivedGen !== preArchivedGen) return;
    if (
      freshPre.source.connection_id !== src0.connection_id
      || freshPre.source.endpoint_generation !== src0.endpoint_generation
      || freshPre.source.server_id !== src0.server_id
    ) {
      return;
    }
    const ok = deps.store.sessionWatches.claimDeliveryForSending({
      id: freshDel.id,
      claimNonce,
      hostAnchorJson: capturedHostAnchorJson ?? freshDel.host_anchor_json,
      nowIso,
    });
    if (ok) {
      claimed = deps.store.sessionWatches.getDelivery(freshDel.id);
    }
  });
  if (!claimed) return;
  const ready = claimed as SessionWatchDeliveryRow;

  try {
    await deps.bridge.send(
      src0.connection_id,
      ready.paseo_agent_id,
      ready.message_text,
      { messageId: ready.message_id, activeTurnBehavior: "queue" },
      src0.endpoint_generation,
    );
  } catch (error) {
    if (deps.isClosing()) return;
    const failure = classifySendFailure(error);
    const summary = redactSensitiveText(
      error instanceof Error ? error.message : "send_failed",
      deps.bridge.knownSecrets(),
    ).slice(0, 240);
    const errNowIso = deps.clock().toISOString();
    if (failure === "archived") {
      deps.store.transaction(() => {
        deps.store.sessionWatches.archiveRecipientGuard(ready.server_id, ready.paseo_agent_id, errNowIso);
        deps.store.sessionWatches.abandonDelivery(ready.id, "recipient_archived", errNowIso, claimNonce);
      });
      return;
    }
    if (failure === "missing") {
      deps.store.sessionWatches.endSource(src0.id, "missing", errNowIso);
      deps.store.sessionWatches.abandonDelivery(ready.id, "missing", errNowIso, claimNonce);
      return;
    }
    // Only proven `not_sent` with `has_unknown_attempt === 0` retries the same key!
    if (failure === "not_sent") {
      const nextAt = nextBackoffIso(deps, ready.attempts);
      deps.store.sessionWatches.markDeliveryRetryable({
        id: ready.id,
        claimNonce,
        nextAttemptAt: nextAt,
        lastError: summary,
        updatedAt: errNowIso,
      });
      return;
    }
    // Any other failure (timeout, disconnect, generic rejected after send invocation, key_conflict)
    // latches has_unknown_attempt=1 and moves to read-only unconfirmed inspect backoff.
    const nextAt = nextBackoffIso(deps, ready.attempts);
    deps.store.sessionWatches.markDeliveryUnconfirmed({
      id: ready.id,
      claimNonce,
      latchUnknown: true,
      nextAttemptAt: nextAt,
      lastError: summary,
      updatedAt: errNowIso,
    });
    return;
  }

  commitDeliveryConfirmed(deps, ready, claimNonce);
}

function preValidateDelivery(
  deps: SessionWatchDeliveryDeps,
  del: SessionWatchDeliveryRow,
  nowMs: number,
  nowIso: string,
): {
  delivery: SessionWatchDeliveryRow;
  source: SessionWatchSourceRow | null;
  binding: { connectionId: string; endpointGeneration: number; serverId: string };
  preArchivedGen: number;
} | null {
  const head = deps.store.sessionWatches.getHead(del.head_id);
  if (!head) {
    deps.store.sessionWatches.abandonDelivery(del.id, "head_missing", nowIso);
    return null;
  }
  const preArchivedGen = deps.store.sessionWatches.handoffs.getRecipientArchivedGen(del.server_id, del.paseo_agent_id);
  const task = deps.store.tasks.getTask(del.task_id);
  if (!task) {
    deps.store.sessionWatches.abandonDelivery(del.id, "task_missing", nowIso);
    return null;
  }
  // Readonly/unconfirmed deliveries (including migrated legacy in-flight rows where
  // activated_after_seq >= event_seq) must inspect directly by their own binding
  // without requiring an active source. Cleanly close if connection/endpoint is gone.
  if (del.is_legacy_readonly === 1 || del.delivery_state === "unconfirmed") {
    const conn = deps.store.connections.getConnection(del.connection_id);
    if (!conn || conn.endpoint_generation !== del.endpoint_generation || (conn.server_id && conn.server_id.trim() !== del.server_id.trim())) {
      deps.store.sessionWatches.abandonDelivery(del.id, "endpoint_changed", nowIso);
      return null;
    }
    return {
      delivery: del,
      source: null,
      binding: {
        connectionId: del.connection_id,
        endpointGeneration: del.endpoint_generation,
        serverId: del.server_id,
      },
      preArchivedGen,
    };
  }
  const source = chooseValidSourceForDelivery(deps.store, del, nowMs);
  if (!source) {
    deps.store.sessionWatches.abandonDelivery(del.id, "no_live_source", nowIso);
    return null;
  }
  const snap = buildTaskProgressSnapshot(deps.store, task, deps.baseUrl, deps.bridge.knownSecrets());
  const round = resolveCurrentTaskRound(deps.store, task.id, snap);
  if (!round || round.kind !== del.kind || round.cycleKey !== del.cycle_key || round.eventSeq !== del.event_seq) {
    deps.store.sessionWatches.abandonDelivery(del.id, "superseded", nowIso);
    return null;
  }
  if (isHeadRoundCovered(head, round)) {
    deps.store.sessionWatches.abandonDelivery(del.id, "already_covered", nowIso);
    return null;
  }
  if (matchesBlockedRound(head, round)) {
    // Push next_attempt_at forward so pump() does not tight-loop on a locked round.
    const deferUntil = new Date(nowMs + 60_000).toISOString();
    deps.store.db.prepare(
      `UPDATE session_watch_deliveries
       SET next_attempt_at = ?, last_error = 'blocked_round', updated_at = ?
       WHERE id = ? AND delivery_state = 'queued'`,
    ).run(deferUntil, nowIso, del.id);
    return null;
  }
  return {
    delivery: del,
    source,
    binding: {
      connectionId: source.connection_id,
      endpointGeneration: source.endpoint_generation,
      serverId: source.server_id,
    },
    preArchivedGen,
  };
}

function commitDeliveryConfirmed(
  deps: SessionWatchDeliveryDeps,
  delivery: SessionWatchDeliveryRow,
  claimNonce: string | null,
): void {
  const nowIso = deps.clock().toISOString();
  deps.store.transaction(() => {
    const confirmed = deps.store.sessionWatches.markDeliveryConfirmed({
      id: delivery.id,
      claimNonce,
      nowIso,
    });
    if (!confirmed) return;
    deps.store.sessionWatches.markHeadCovered({
      id: delivery.head_id,
      kind: delivery.kind,
      cycleKey: delivery.cycle_key,
      eventSeq: delivery.event_seq,
      updatedAt: nowIso,
    });
    if (delivery.kind === "completed" || delivery.kind === "closed") {
      const task = deps.store.tasks.getTask(delivery.task_id);
      const outcome = task ? taskTerminalOutcome(task) : null;
      if (outcome === delivery.kind) {
        const liveSources = deps.store.sessionWatches.listLiveSourcesForHead(delivery.head_id);
        for (const s of liveSources) {
          if (s.activated_after_seq < delivery.event_seq) {
            deps.store.sessionWatches.endSource(s.id, outcome, nowIso);
          }
        }
      }
    }
  });
}

function deferDelivery(
  deps: SessionWatchDeliveryDeps,
  delivery: SessionWatchDeliveryRow,
  unconfirmed: boolean,
  reason: string,
): void {
  const nowMs = deps.clock().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const nextAttemptAt = nextBackoffIso(deps, delivery.attempts);
  if (unconfirmed) {
    deps.store.sessionWatches.markDeliveryUnconfirmed({
      id: delivery.id,
      latchUnknown: false,
      nextAttemptAt,
      lastError: reason,
      updatedAt: nowIso,
    });
    return;
  }
  deps.store.db.prepare(
    `UPDATE session_watch_deliveries
     SET next_attempt_at = ?, last_error = ?, updated_at = ?
     WHERE id = ? AND delivery_state = 'queued'`,
  ).run(nextAttemptAt, reason, nowIso, delivery.id);
}

function endEndpointChanged(
  deps: SessionWatchDeliveryDeps,
  source: SessionWatchSourceRow,
  delivery: SessionWatchDeliveryRow,
  nowIso: string,
): void {
  deps.store.transaction(() => {
    deps.store.sessionWatches.endSource(source.id, "endpoint_changed", nowIso);
    if (delivery.delivery_state === "queued") {
      deps.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
    }
  });
}

function nextBackoffIso(deps: SessionWatchDeliveryDeps, attempts: number): string {
  const idx = Math.max(0, Math.min(attempts, deps.retryDelaysMs.length - 1));
  const delayMs = deps.retryDelaysMs[idx] ?? 60_000;
  return new Date(deps.clock().getTime() + delayMs).toISOString();
}
