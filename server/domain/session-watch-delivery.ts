import { isTokenExpired, parseStoredTokenPermissions } from "@shared/token-permissions.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { SessionTaskWatchRow } from "../store/session-watches.js";
import { isClientTokenRowActive } from "../token-auth.js";
import type { MessageDeliveryCheckOptions, SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  buildTaskProgressSnapshot,
  buildWatchNotificationMessage,
  classifyAgentEligibility,
  classifySendFailure,
  coordinatedWatchMessageId,
  isCoordinatedLegacyMessageId,
  legacyWakeCheckSpec,
  sessionWatchMessageId,
  taskTerminalOutcome,
  terminalCycleKey,
} from "./session-watch-messages.js";
import type { TaskEventRow } from "./task-events.js";

const EVENT_PAGE_LIMIT = 200;

export type SessionWatchDeliveryDeps = {
  store: FolioStore;
  bridge: SessionWatchPaseoPort;
  baseUrl: string;
  retryDelaysMs: readonly number[];
  clock: () => Date;
  isClosing: () => boolean;
};

export function isParentTokenReadable(store: FolioStore, tokenId: string | null, nowMs: number): boolean {
  if (!tokenId) return false;
  const row = store.auth.getToken(tokenId);
  if (!isClientTokenRowActive(row, nowMs) || !row) return false;
  const perms = parseStoredTokenPermissions(row.permissions_json);
  return Boolean(perms?.includes("tasks:read"));
}

export function reconcileWatchesForTask(deps: SessionWatchDeliveryDeps, taskId: string): number {
  if (deps.isClosing()) return 0;
  const watches = deps.store.sessionWatches.listActiveWatchesForTask(taskId);
  if (watches.length === 0) return 0;
  const nowIso = deps.clock().toISOString();
  const knownSecrets = deps.bridge.knownSecrets();
  let updated = 0;

  deps.store.transaction(() => {
    const task = deps.store.tasks.getTask(taskId);
    const currentWatches = deps.store.sessionWatches.listActiveWatchesForTask(taskId);
    if (currentWatches.length === 0) return;

    if (!task) {
      for (const watch of currentWatches) {
        if (deps.store.sessionWatches.endWatch({
          id: watch.id,
          expectedGeneration: watch.watch_generation,
          status: "missing",
          nowIso,
        })) {
          updated += 1;
        }
      }
      return;
    }

    const snap = buildTaskProgressSnapshot(deps.store, task, deps.baseUrl, knownSecrets);
    for (const watch of currentWatches) {
      if (reconcileSingleWatchInTx(deps, watch, snap, nowIso, knownSecrets)) {
        updated += 1;
      }
    }
  });

  return updated;
}

function reconcileSingleWatchInTx(
  deps: SessionWatchDeliveryDeps,
  watch: SessionTaskWatchRow,
  snap: ReturnType<typeof buildTaskProgressSnapshot>,
  nowIso: string,
  knownSecrets: readonly string[],
): boolean {
  // Only defer while an actual wire send() is actively in flight; an unconfirmed
  // previous message must never block superseding with a newer round/terminal state
  // or clearing after resolution/reopen.
  if (watch.pending_state === "sending") {
    return false;
  }

  const events = readTaskEventsAfter(deps.store, watch.task_id, watch.cursor_seq);
  const latestSeq = events.length > 0 ? events[events.length - 1]!.seq : watch.cursor_seq;
  const latestAttentionEventSeq = latestMatchingSeq(events, (event) => (
    event.type === "inbox.entered" || event.type === "stage.timeout_escalated"
  ));
  const latestTerminalEventSeq = latestMatchingSeq(events, (event) => (
    event.type === "workflow.completed"
    || event.type === "task.closed"
    || event.type === "stage.delivered"
  ));

  if (snap.outcome !== null) {
    const key = terminalCycleKey(snap.outcome);
    if (watch.pending_state !== "idle" && watch.pending_kind === snap.outcome && watch.pending_key === key) {
      return advanceWatchCursorOnly(deps.store, watch, latestSeq, null, nowIso);
    }
    if (watch.last_notified_key === key && latestSeq <= watch.last_notified_seq) {
      return deps.store.sessionWatches.endWatch({
        id: watch.id,
        expectedGeneration: watch.watch_generation,
        status: snap.outcome,
        nowIso,
        cursorSeq: latestSeq,
      });
    }
    const nextRound = watch.active_attention_round + 1;
    const eventSeq = latestTerminalEventSeq ?? latestSeq;
    const pendingMessageId = coordinatedWatchMessageId({
      taskId: watch.task_id,
      paseoAgentId: watch.paseo_agent_id,
      kind: snap.outcome,
      reason: snap.outcome,
      round: nextRound,
    }) ?? sessionWatchMessageId({
      watchId: watch.id,
      watchGeneration: watch.watch_generation,
      kind: snap.outcome,
      round: nextRound,
      eventSeq,
      cycleKey: key,
    });
    return deps.store.sessionWatches.updateReconciledWatch({
      id: watch.id,
      expectedGeneration: watch.watch_generation,
      cursorSeq: latestSeq,
      activeAttentionKey: null,
      activeAttentionRound: nextRound,
      pendingKind: snap.outcome,
      pendingKey: key,
      pendingReason: snap.outcome,
      pendingRound: nextRound,
      pendingEventSeq: eventSeq,
      pendingMessageId,
      pendingMessageText: buildWatchNotificationMessage({ kind: snap.outcome, progress: snap.progress, knownSecrets }),
      pendingState: "queued",
      pendingAttempts: 0,
      pendingNextAttemptAt: nowIso,
      pendingLastError: null,
      updatedAt: nowIso,
    });
  }

  if (snap.evaluated !== null) {
    const cycleKey = snap.evaluated.cycleKey;
    const reason = snap.evaluated.chosen.reason;
    const hasNewEventRound = latestAttentionEventSeq !== null && latestAttentionEventSeq > watch.last_notified_seq;
    const alreadyPendingSame = watch.pending_state !== "idle"
      && watch.pending_kind === "attention"
      && watch.pending_key === cycleKey
      && (latestAttentionEventSeq === null || latestAttentionEventSeq <= watch.pending_event_seq);

    if (alreadyPendingSame) {
      return advanceWatchCursorOnly(deps.store, watch, latestSeq, cycleKey, nowIso);
    }

    const isSupersedingStaleTerminal = watch.pending_state !== "idle"
      && (watch.pending_kind === "completed" || watch.pending_kind === "closed");
    const isNewRound = isSupersedingStaleTerminal
      || cycleKey !== watch.last_notified_key
      || hasNewEventRound
      || watch.active_attention_key === null;

    if (isNewRound) {
      const refiningUnsentSameCycle = (watch.pending_state === "queued" || watch.pending_state === "retry")
        && watch.pending_kind === "attention"
        && watch.pending_key === cycleKey
        && watch.last_notified_key !== cycleKey;
      const nextRound = refiningUnsentSameCycle
        ? Math.max(1, watch.active_attention_round)
        : watch.active_attention_round + 1;
      const eventSeq = latestAttentionEventSeq ?? latestSeq;
      const pendingMessageId = coordinatedWatchMessageId({
        taskId: watch.task_id,
        paseoAgentId: watch.paseo_agent_id,
        kind: "attention",
        reason,
        round: nextRound,
        status: snap.progress.status,
        workflowState: snap.progress.workflowState,
        stageId: snap.progress.attention?.stageId,
        stageName: snap.progress.attention?.stageName,
        runId: snap.progress.attention?.runId,
      }) ?? sessionWatchMessageId({
        watchId: watch.id,
        watchGeneration: watch.watch_generation,
        kind: "attention",
        round: nextRound,
        eventSeq,
        cycleKey,
      });
      return deps.store.sessionWatches.updateReconciledWatch({
        id: watch.id,
        expectedGeneration: watch.watch_generation,
        cursorSeq: latestSeq,
        activeAttentionKey: cycleKey,
        activeAttentionRound: nextRound,
        pendingKind: "attention",
        pendingKey: cycleKey,
        pendingReason: reason,
        pendingRound: nextRound,
        pendingEventSeq: eventSeq,
        pendingMessageId,
        pendingMessageText: buildWatchNotificationMessage({ kind: "attention", progress: snap.progress, knownSecrets }),
        pendingState: "queued",
        pendingAttempts: 0,
        pendingNextAttemptAt: nowIso,
        pendingLastError: null,
        updatedAt: nowIso,
      });
    }

    if (latestSeq === watch.cursor_seq && watch.active_attention_key === cycleKey && watch.pending_state === "idle") {
      return false;
    }
    return clearPendingState(deps.store, watch, latestSeq, cycleKey, nowIso);
  }

  if (watch.active_attention_key === null && watch.pending_state === "idle" && latestSeq === watch.cursor_seq) {
    return false;
  }
  return clearPendingState(deps.store, watch, latestSeq, null, nowIso);
}

function retryStateFor(watch: Pick<SessionTaskWatchRow, "pending_state">): "retry" | "unconfirmed" {
  return watch.pending_state === "unconfirmed" ? "unconfirmed" : "retry";
}

function verifyLiveHostForWatch(deps: SessionWatchDeliveryDeps, watch: SessionTaskWatchRow): "ok" | "offline" | "changed" {
  if (!deps.bridge.isLive(watch.connection_id)) return "offline";
  const liveServerId = deps.bridge.liveServerId(watch.connection_id)?.trim() ?? "";
  if (!liveServerId) return "offline";
  if (liveServerId !== watch.server_id.trim()) return "changed";
  return "ok";
}

export async function deliverSingleWatch(
  deps: SessionWatchDeliveryDeps,
  watchId: string,
  expectedGeneration: number,
): Promise<void> {
  const initial = loadAndValidateDeliverable(deps, watchId, expectedGeneration, false);
  if (!initial) return;
  const hostState = verifyLiveHostForWatch(deps, initial);
  if (hostState === "offline") {
    scheduleRetry(deps, initial, retryStateFor(initial), "Paseo 连接或宿主机身份暂未就绪，等待重连。", true);
    return;
  }
  if (hostState === "changed") {
    endWatchSafe(deps, initial, "endpoint_changed");
    return;
  }

  let agent;
  try {
    agent = await deps.bridge.inspectLive(initial.connection_id, initial.paseo_agent_id);
  } catch {
    scheduleRetry(deps, initial, retryStateFor(initial), "查证收件会话失败，稍后重试。", true);
    return;
  }
  if (deps.isClosing()) return;

  const hostAfterInitialInspect = verifyLiveHostForWatch(deps, initial);
  if (hostAfterInitialInspect === "offline") {
    scheduleRetry(deps, initial, retryStateFor(initial), "Paseo 连接或宿主机身份暂未就绪，等待重连。", true);
    return;
  }
  if (hostAfterInitialInspect === "changed") {
    endWatchSafe(deps, initial, "endpoint_changed");
    return;
  }

  const eligibility = classifyAgentEligibility(
    agent,
    initial.paseo_agent_id,
    deps.store.sessionWatches.isAgentBoundToStageRun(initial.connection_id, initial.paseo_agent_id),
  );
  if (eligibility !== "eligible") {
    endWatchSafe(deps, initial, eligibility);
    return;
  }

  const beforeCheck = loadAndValidateDeliverable(deps, watchId, expectedGeneration, false);
  if (!beforeCheck || !beforeCheck.pending_kind || !beforeCheck.pending_key || !beforeCheck.pending_message_id || !beforeCheck.pending_message_text) {
    return;
  }

  const checkOptions = buildDeliveryCheckOptions(deps.store, beforeCheck);
  const check = await deps.bridge.inspectMessageDelivery(
    beforeCheck.connection_id,
    beforeCheck.paseo_agent_id,
    checkOptions,
    beforeCheck.endpoint_generation,
  ).catch(() => ({ status: "unknown" as const }));
  if (deps.isClosing()) return;

  if (check.status === "confirmed") {
    commitDeliverySuccess(deps, beforeCheck);
    return;
  }
  if (check.status === "conflict") {
    switchFromConflictedCoordinatedId(deps, beforeCheck);
    return;
  }
  if (beforeCheck.pending_state === "unconfirmed" && check.status === "unknown") {
    scheduleRetry(deps, beforeCheck, "unconfirmed", "上次投递回执未确认且暂无法完整核对队列或时间线，不盲目重发。", true);
    return;
  }

  // Re-verify live host identity and live recipient session eligibility AFTER
  // async inspectMessageDelivery returns, then perform all final ledger/task/CAS
  // checks synchronously immediately before calling send().
  const hostBeforeReverify = verifyLiveHostForWatch(deps, beforeCheck);
  if (hostBeforeReverify === "offline") {
    scheduleRetry(deps, beforeCheck, retryStateFor(beforeCheck), "发送前宿主连接或身份未就绪，稍后重试。", true);
    return;
  }
  if (hostBeforeReverify === "changed") {
    endWatchSafe(deps, beforeCheck, "endpoint_changed");
    return;
  }

  let freshAgent;
  try {
    freshAgent = await deps.bridge.inspectLive(beforeCheck.connection_id, beforeCheck.paseo_agent_id);
  } catch {
    scheduleRetry(deps, beforeCheck, retryStateFor(beforeCheck), "发送前复核收件会话失败，稍后重试。", true);
    return;
  }
  if (deps.isClosing()) return;

  // Synchronous fence: zero awaits between these final checks and bridge.send().
  const hostRightBeforeSend = verifyLiveHostForWatch(deps, beforeCheck);
  if (hostRightBeforeSend === "offline") {
    scheduleRetry(deps, beforeCheck, retryStateFor(beforeCheck), "发送前宿主连接或身份未就绪，稍后重试。", true);
    return;
  }
  if (hostRightBeforeSend === "changed") {
    endWatchSafe(deps, beforeCheck, "endpoint_changed");
    return;
  }

  const boundToStage = deps.store.sessionWatches.isAgentBoundToStageRun(beforeCheck.connection_id, beforeCheck.paseo_agent_id);
  const freshEligibility = classifyAgentEligibility(freshAgent, beforeCheck.paseo_agent_id, boundToStage);
  if (freshEligibility !== "eligible") {
    endWatchSafe(deps, beforeCheck, freshEligibility);
    return;
  }
  const cachedAgent = deps.bridge.cachedAgent(beforeCheck.connection_id, beforeCheck.paseo_agent_id);
  if (cachedAgent !== null) {
    const cachedEligibility = classifyAgentEligibility(cachedAgent, beforeCheck.paseo_agent_id, boundToStage);
    if (cachedEligibility !== "eligible") {
      endWatchSafe(deps, beforeCheck, cachedEligibility);
      return;
    }
  }

  const ready = loadAndValidateDeliverable(deps, watchId, expectedGeneration, true);
  if (!ready || !ready.pending_kind || !ready.pending_key || !ready.pending_message_id || !ready.pending_message_text) {
    return;
  }
  if (ready.pending_message_id !== beforeCheck.pending_message_id) {
    return;
  }
  const nowIso = deps.clock().toISOString();
  if (!deps.store.sessionWatches.claimPendingForSending(ready.id, ready.watch_generation, ready.pending_message_id, nowIso)) {
    return;
  }

  try {
    await deps.bridge.send(
      ready.connection_id,
      ready.paseo_agent_id,
      ready.pending_message_text,
      { messageId: ready.pending_message_id, activeTurnBehavior: "queue" },
      ready.endpoint_generation,
    );
  } catch (error) {
    if (deps.isClosing()) return;
    const failure = classifySendFailure(error);
    const summary = redactSensitiveText(
      error instanceof Error ? error.message : "发送失败。",
      deps.bridge.knownSecrets(),
    ).slice(0, 240);
    if (failure === "archived") {
      endWatchSafe(deps, ready, "archived");
      return;
    }
    if (failure === "missing") {
      endWatchSafe(deps, ready, "missing");
      return;
    }
    if (failure === "key_conflict") {
      // Coordinated messageId already exists on Paseo (simultaneous legacy send or older event
      // that may predate the timeline floor/page window). Inspect once right away:
      // - confirmed: legacy won the simultaneous race -> mark delivered with 0 duplicates.
      // - conflict | not_found: Paseo already proved the coordinated key is occupied by an
      //   older/unrelated payload -> switch immediately to Folio's unique folio-watch:... ID.
      // - unknown (or non-coordinated ID): stay unconfirmed with exponential backoff.
      if (isCoordinatedLegacyMessageId(ready.pending_message_id)) {
        const postConflict = await deps.bridge.inspectMessageDelivery(
          ready.connection_id,
          ready.paseo_agent_id,
          buildDeliveryCheckOptions(deps.store, ready),
          ready.endpoint_generation,
        ).catch(() => ({ status: "unknown" as const }));
        if (deps.isClosing()) return;
        if (postConflict.status === "confirmed") {
          commitDeliverySuccess(deps, ready);
          return;
        }
        if (postConflict.status === "conflict" || postConflict.status === "not_found") {
          switchFromConflictedCoordinatedId(deps, ready);
          reconcileWatchesForTask(deps, ready.task_id);
          return;
        }
      }
      scheduleRetry(deps, ready, "unconfirmed", summary, false);
      reconcileWatchesForTask(deps, ready.task_id);
      return;
    }
    if (failure === "not_sent" || failure === "rejected") {
      scheduleRetry(deps, ready, "retry", summary, false);
      reconcileWatchesForTask(deps, ready.task_id);
      return;
    }
    scheduleRetry(deps, ready, "unconfirmed", summary, false);
    reconcileWatchesForTask(deps, ready.task_id);
    return;
  }

  commitDeliverySuccess(deps, ready);
}

function switchFromConflictedCoordinatedId(deps: SessionWatchDeliveryDeps, watch: SessionTaskWatchRow): void {
  if (!watch.pending_kind || !watch.pending_key || !watch.pending_message_id) return;
  const fallbackId = sessionWatchMessageId({
    watchId: watch.id,
    watchGeneration: watch.watch_generation,
    kind: watch.pending_kind,
    round: watch.pending_round,
    eventSeq: watch.pending_event_seq,
    cycleKey: watch.pending_key,
  });
  const nowIso = deps.clock().toISOString();
  if (fallbackId === watch.pending_message_id) {
    scheduleRetry(deps, watch, "unconfirmed", "消息 ID 冲突且无法确认既有回执。", true);
    return;
  }
  deps.store.sessionWatches.replacePendingMessageId({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    expectedMessageId: watch.pending_message_id,
    nextMessageId: fallbackId,
    nextAttemptAt: nowIso,
    updatedAt: nowIso,
  });
}

function commitDeliverySuccess(deps: SessionWatchDeliveryDeps, watch: SessionTaskWatchRow): void {
  if (!watch.pending_kind || !watch.pending_key || !watch.pending_message_id) return;
  const nowIso = deps.clock().toISOString();
  const task = deps.store.tasks.getTask(watch.task_id);
  const currentOutcome = task ? taskTerminalOutcome(task) : null;
  const nextStatus: "active" | "completed" | "closed" = (
    (watch.pending_kind === "completed" || watch.pending_kind === "closed")
    && currentOutcome === watch.pending_kind
  )
    ? watch.pending_kind
    : "active";
  const committed = deps.store.sessionWatches.markDeliverySucceeded({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    expectedMessageId: watch.pending_message_id,
    nextStatus,
    activeAttentionKey: nextStatus === "active" && watch.pending_kind === "attention" ? watch.pending_key : null,
    lastNotifiedKey: watch.pending_key,
    lastNotifiedSeq: watch.pending_event_seq,
    nowIso,
  });
  if (committed && nextStatus === "active") {
    reconcileWatchesForTask(deps, watch.task_id);
  }
}

function scheduleRetry(
  deps: SessionWatchDeliveryDeps,
  watch: SessionTaskWatchRow,
  pendingState: "retry" | "unconfirmed",
  lastError: string,
  incrementAttempts: boolean,
): void {
  if (!watch.pending_message_id) return;
  const nowMs = deps.clock().getTime();
  const attemptIndex = Math.max(0, Math.min(watch.pending_attempts, deps.retryDelaysMs.length - 1));
  const delayMs = deps.retryDelaysMs[attemptIndex] ?? 60_000;
  deps.store.sessionWatches.markDeliveryPendingRetry({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    expectedMessageId: watch.pending_message_id,
    pendingState,
    incrementAttempts,
    nextAttemptAt: new Date(nowMs + delayMs).toISOString(),
    lastError,
    updatedAt: new Date(nowMs).toISOString(),
  });
}

function endWatchSafe(
  deps: SessionWatchDeliveryDeps,
  watch: SessionTaskWatchRow,
  status: "revoked" | "archived" | "missing" | "ineligible" | "endpoint_changed",
): void {
  deps.store.sessionWatches.endWatch({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    status,
    nowIso: deps.clock().toISOString(),
  });
}

function loadAndValidateDeliverable(
  deps: SessionWatchDeliveryDeps,
  watchId: string,
  expectedGeneration: number,
  forceFreshnessCheck: boolean,
): SessionTaskWatchRow | null {
  const nowMs = deps.clock().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const watch = deps.store.sessionWatches.getWatch(watchId);
  if (!watch || watch.status !== "active" || watch.watch_generation !== expectedGeneration) return null;
  if (watch.pending_state !== "queued" && watch.pending_state !== "retry" && watch.pending_state !== "unconfirmed") {
    return null;
  }

  const watchServerId = watch.server_id.trim();
  if (!watchServerId) {
    endWatchSafe(deps, watch, "endpoint_changed");
    return null;
  }

  const grant = deps.store.sessionWatches.getGrant(watch.grant_id);
  if (!grant || grant.revoked_at !== null || isTokenExpired(grant.expires_at, nowMs)) {
    endWatchSafe(deps, watch, "revoked");
    return null;
  }
  if (grant.require_parent_token === 1 && !isParentTokenReadable(deps.store, grant.parent_token_id, nowMs)) {
    endWatchSafe(deps, watch, "revoked");
    return null;
  }
  if (grant.server_id.trim() !== watchServerId) {
    endWatchSafe(deps, watch, "endpoint_changed");
    return null;
  }

  const conn = deps.store.connections.getConnection(watch.connection_id);
  if (
    !conn
    || conn.endpoint_generation !== watch.endpoint_generation
    || (conn.server_id ? conn.server_id.trim() !== watchServerId : false)
  ) {
    endWatchSafe(deps, watch, "endpoint_changed");
    return null;
  }

  const task = deps.store.tasks.getTask(watch.task_id);
  if (!task) {
    endWatchSafe(deps, watch, "missing");
    return null;
  }

  if (
    (watch.pending_kind === "completed" || watch.pending_kind === "closed")
    && (forceFreshnessCheck || watch.pending_state !== "unconfirmed")
  ) {
    const currentOutcome = taskTerminalOutcome(task);
    if (currentOutcome !== watch.pending_kind) {
      clearPendingState(deps.store, watch, watch.cursor_seq, null, nowIso);
      reconcileWatchesForTask(deps, task.id);
      return null;
    }
  }

  if (watch.pending_kind === "attention" && (forceFreshnessCheck || watch.pending_state !== "unconfirmed")) {
    const outcome = taskTerminalOutcome(task);
    if (outcome !== null) {
      if (watch.pending_state === "unconfirmed") clearPendingState(deps.store, watch, watch.cursor_seq, null, nowIso);
      reconcileWatchesForTask(deps, task.id);
      return null;
    }
    const snap = buildTaskProgressSnapshot(deps.store, task, deps.baseUrl, deps.bridge.knownSecrets());
    if (!snap.evaluated) {
      clearPendingState(deps.store, watch, watch.cursor_seq, null, nowIso);
      return null;
    }
    if (snap.evaluated.cycleKey !== watch.pending_key) {
      if (watch.pending_state === "unconfirmed") clearPendingState(deps.store, watch, watch.cursor_seq, null, nowIso);
      reconcileWatchesForTask(deps, task.id);
      return null;
    }
  }

  return watch;
}

function buildDeliveryCheckOptions(store: FolioStore, watch: SessionTaskWatchRow): MessageDeliveryCheckOptions {
  const floorIso = deliveryFloorIso(store, watch);
  const spec = legacyWakeCheckSpec({
    taskId: watch.task_id,
    paseoAgentId: watch.paseo_agent_id,
    kind: watch.pending_kind ?? "attention",
    reason: watch.pending_reason,
  });
  return {
    messageId: watch.pending_message_id ?? "",
    sentNotBeforeIso: floorIso,
    coordinatedMessageId: isCoordinatedLegacyMessageId(watch.pending_message_id ?? ""),
    expectedTextPrefixes: spec.expectedTextPrefixes,
    legacyExactIds: spec.legacyExactIds,
    legacyExactTextPrefixes: spec.legacyExactTextPrefixes,
    legacyPrefixes: spec.legacyPrefixes,
    legacyPrefixTextPrefixes: spec.legacyPrefixTextPrefixes,
    legacyPrefixAnySubstrings: spec.legacyPrefixAnySubstrings,
    legacySinceIso: floorIso,
  };
}

function deliveryFloorIso(store: FolioStore, watch: SessionTaskWatchRow): string {
  let floorMs = Date.parse(watch.created_at);
  if (!Number.isFinite(floorMs)) floorMs = 0;
  if (watch.pending_event_seq > 0) {
    const row = store.db.prepare("SELECT at FROM task_events WHERE seq = ?").get(watch.pending_event_seq) as { at: string } | undefined;
    if (row?.at) {
      const eventMs = Date.parse(row.at);
      if (Number.isFinite(eventMs) && eventMs > floorMs) floorMs = eventMs;
    }
  }
  if (watch.pending_kind === "completed" || watch.pending_kind === "closed") {
    const task = store.tasks.getTask(watch.task_id);
    const terminalAt = watch.pending_kind === "completed" ? task?.completed_at : task?.closed_at;
    if (terminalAt) {
      const terminalMs = Date.parse(terminalAt);
      if (Number.isFinite(terminalMs) && terminalMs > floorMs) floorMs = terminalMs;
    }
  }
  return floorMs > 0 ? new Date(floorMs).toISOString() : watch.created_at;
}

function advanceWatchCursorOnly(
  store: FolioStore,
  watch: SessionTaskWatchRow,
  cursorSeq: number,
  activeAttentionKey: string | null,
  updatedAt: string,
): boolean {
  if (cursorSeq === watch.cursor_seq && activeAttentionKey === watch.active_attention_key) return false;
  return store.sessionWatches.updateReconciledWatch({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    cursorSeq,
    activeAttentionKey,
    activeAttentionRound: watch.active_attention_round,
    pendingKind: watch.pending_kind,
    pendingKey: watch.pending_key,
    pendingReason: watch.pending_reason,
    pendingRound: watch.pending_round,
    pendingEventSeq: watch.pending_event_seq,
    pendingMessageId: watch.pending_message_id,
    pendingMessageText: watch.pending_message_text,
    pendingState: watch.pending_state,
    pendingAttempts: watch.pending_attempts,
    pendingNextAttemptAt: watch.pending_next_attempt_at,
    pendingLastError: watch.pending_last_error,
    updatedAt,
  });
}

function clearPendingState(
  store: FolioStore,
  watch: SessionTaskWatchRow,
  cursorSeq: number,
  activeAttentionKey: string | null,
  updatedAt: string,
): boolean {
  return store.sessionWatches.updateReconciledWatch({
    id: watch.id,
    expectedGeneration: watch.watch_generation,
    cursorSeq,
    activeAttentionKey,
    activeAttentionRound: watch.active_attention_round,
    pendingKind: null,
    pendingKey: null,
    pendingReason: null,
    pendingRound: 0,
    pendingEventSeq: 0,
    pendingMessageId: null,
    pendingMessageText: null,
    pendingState: "idle",
    pendingAttempts: 0,
    pendingNextAttemptAt: null,
    pendingLastError: null,
    updatedAt,
  });
}

function readTaskEventsAfter(store: FolioStore, taskId: string, afterSeq: number): TaskEventRow[] {
  const collected: TaskEventRow[] = [];
  let cursor = afterSeq;
  for (;;) {
    const page = store.db.prepare(
      `SELECT seq, id, type, task_id, project_id, stage_id, stage_run_id, at, payload_json
       FROM task_events
       WHERE task_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    ).all(taskId, cursor, EVENT_PAGE_LIMIT) as TaskEventRow[];
    if (page.length === 0) break;
    collected.push(...page);
    cursor = page[page.length - 1]!.seq;
    if (page.length < EVENT_PAGE_LIMIT) break;
  }
  return collected;
}

function latestMatchingSeq(events: readonly TaskEventRow[], predicate: (event: TaskEventRow) => boolean): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (predicate(event)) return event.seq;
  }
  return null;
}
