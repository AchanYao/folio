import { randomUUID } from "node:crypto";
import type {
  ListTaskSubscriptionsResultDto,
  SessionWatchSubscriptionDto,
  SessionWatchTargetInput,
  SubscribeTaskResultDto,
  UnsubscribeTaskResultDto,
} from "@shared/dto/session-watches.js";
import type { DeskAgentActor } from "../actors.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { CancelSlotSnapshot } from "../store/session-watch-handoffs.js";
import type { SessionWatchSourceRow } from "../store/session-watches.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  deliverSingleItem,
  isSourceTokenValid,
  reconcileHeadsForTask,
  type SessionWatchDeliveryDeps,
} from "./session-watch-delivery.js";
import { SessionWatchHandoffDomain } from "./session-watch-handoff.js";
import { buildTaskProgressSnapshot, taskTerminalOutcome } from "./session-watch-messages.js";
import {
  resolveTargetSelector,
  verifyAndResolveLiveTarget,
  type TargetSourceHeaders,
} from "./session-watch-target.js";

const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;
const MAX_DELIVERY_CONCURRENCY = 4;

export type SessionWatchServiceOptions = {
  store: FolioStore;
  bridge: SessionWatchPaseoPort;
  baseUrl: string;
  demo?: boolean;
  retryDelaysMs?: readonly number[];
  now?: () => Date;
};

export class SessionWatchService {
  readonly handoff: SessionWatchHandoffDomain;
  private readonly store: FolioStore;
  private readonly bridge: SessionWatchPaseoPort;
  private readonly baseUrl: string;
  private readonly demo: boolean;
  private readonly retryDelaysMs: readonly number[];
  private readonly clock: () => Date;
  private readonly deliveryDeps: SessionWatchDeliveryDeps;

  private readonly inFlightDeliveryIds = new Set<string>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeCommit: (() => void) | null = null;
  private unsubscribeTaskChange: (() => void) | null = null;
  private unsubscribeConnection: (() => void) | null = null;
  private unsubscribeAgents: (() => void) | null = null;
  private unsubscribeArchived: (() => void) | null = null;
  private readonly observedArchivedKeys = new Set<string>();
  private closing = false;
  private started = false;

  constructor(options: SessionWatchServiceOptions) {
    this.store = options.store;
    this.bridge = options.bridge;
    this.baseUrl = options.baseUrl;
    this.demo = options.demo === true;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.clock = options.now ?? (() => new Date());
    this.deliveryDeps = {
      store: this.store,
      bridge: this.bridge,
      baseUrl: this.baseUrl,
      retryDelaysMs: this.retryDelaysMs,
      clock: this.clock,
      isClosing: () => this.closing,
    };
    this.handoff = new SessionWatchHandoffDomain(
      this.store,
      this.bridge,
      this.baseUrl,
      this.clock,
      this.deliveryDeps,
      () => {
        this.pump();
        this.armTimer();
      },
    );

    this.unsubscribeCommit = this.store.onCommit((batch) => {
      if (this.closing || batch.events.length === 0) return;
      const taskIds = new Set(batch.events.map((event) => event.taskId));
      let touched = false;
      for (const taskId of taskIds) {
        if (this.handoff.reconcilePendingMigrations(taskId) > 0) touched = true;
        if (this.reconcileTask(taskId) > 0) touched = true;
      }
      if (touched) {
        this.pump();
        this.armTimer();
      }
    });

    this.unsubscribeTaskChange = this.store.onTaskChange((taskIds) => {
      if (this.closing || taskIds.length === 0) return;
      let touched = false;
      for (const taskId of new Set(taskIds)) {
        if (this.handoff.reconcilePendingMigrations(taskId) > 0) touched = true;
        if (this.reconcileTask(taskId) > 0) touched = true;
      }
      if (touched) {
        this.pump();
        this.armTimer();
      }
    });

    this.unsubscribeConnection = this.bridge.onWorkflowConnectionState((connectionId, state) => {
      if (this.closing || !state.ready) return;
      const nowIso = this.clock().toISOString();
      const changed = this.store.sessionWatches.requeueConnectionDeliveries(connectionId, nowIso);
      if (changed > 0) {
        this.pump();
        this.armTimer();
      }
    });

    this.unsubscribeAgents = this.bridge.onAgentsUpdate?.((connectionId, agents) => {
      if (this.closing || agents.length === 0) return;
      for (const agent of agents) {
        if (agent.archivedAt !== null && agent.archivedAt !== undefined && String(agent.archivedAt).trim() !== "") {
          this.recordObservedArchive(connectionId, agent.id, String(agent.archivedAt).trim());
        }
      }
    }) ?? null;

    this.unsubscribeArchived = this.bridge.onAgentArchived?.((connectionId, agentId, archivedAt) => {
      if (this.closing) return;
      this.recordObservedArchive(connectionId, agentId, archivedAt);
    }) ?? null;
  }

  private recordObservedArchive(connectionId: string, agentId: string, archivedAt: string): void {
    const conn = this.store.connections.getConnection(connectionId);
    const serverId = this.bridge.liveServerId(connectionId)?.trim() || conn?.server_id?.trim() || "";
    if (!serverId || !agentId.trim()) return;
    const key = `${serverId}\u0000${agentId}\u0000${archivedAt}`;
    if (this.observedArchivedKeys.has(key)) return;
    if (this.observedArchivedKeys.size > 4096) this.observedArchivedKeys.clear();
    this.observedArchivedKeys.add(key);
    const nowIso = this.clock().toISOString();
    this.store.transaction(() => {
      this.store.sessionWatches.archiveRecipientGuard(serverId, agentId, nowIso);
    });
  }

  start(): void {
    if (this.closing || this.started) return;
    this.started = true;
    const nowIso = this.clock().toISOString();
    this.store.sessionWatches.recoverInterruptedSending(nowIso);
    this.store.sessionWatches.expireOverdueSources(nowIso);
    this.handoff.reconcilePendingMigrations();
    this.reconcileAllActiveHeads();
    this.pump();
    this.armTimer();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.unsubscribeCommit?.();
    this.unsubscribeCommit = null;
    this.unsubscribeTaskChange?.();
    this.unsubscribeTaskChange = null;
    this.unsubscribeConnection?.();
    this.unsubscribeConnection = null;
    this.unsubscribeAgents?.();
    this.unsubscribeAgents = null;
    this.unsubscribeArchived?.();
    this.unsubscribeArchived = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await Promise.allSettled([...this.inFlightTasks]);
  }

  async drainOnce(): Promise<void> {
    if (this.closing) return;
    for (let pass = 0; pass < 8; pass += 1) {
      const nowIso = this.clock().toISOString();
      this.store.sessionWatches.expireOverdueSources(nowIso);
      this.handoff.reconcilePendingMigrations();
      this.reconcileAllActiveHeads();
      this.pump();
      if (this.inFlightTasks.size === 0) break;
      await Promise.allSettled([...this.inFlightTasks]);
    }
    this.armTimer();
  }

  async subscribeTask(
    actor: DeskAgentActor,
    rawTaskId: string,
    target: SessionWatchTargetInput = {},
    headers?: TargetSourceHeaders,
  ): Promise<SubscribeTaskResultDto> {
    const taskId = rawTaskId.trim();
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const selector = resolveTargetSelector(target, headers);
    if (!selector) throw httpError(400, "bad_field", "agent.session_identity_unverified");

    // Pre-capture [B, commit] watermark & cancel-slot watermarks BEFORE first await.
    const baselineSeq = this.store.workflow.maxTaskEventSeq();
    const initialTask = this.store.tasks.getTask(taskId);
    if (!initialTask) throw httpError(404, "not_found", "task.not_found");
    const wasTerminalAtB = taskTerminalOutcome(initialTask) !== null;
    const preHostCancelGen = selector.serverId
      ? this.store.sessionWatches.handoffs.captureCancelSlot({
        tokenId: actor.tokenId,
        sourceKind: "manual",
        connectionId: selector.connectionId ?? "",
        endpointGeneration: 0,
        serverId: selector.serverId,
        paseoAgentId: selector.paseoAgentId,
        taskId,
      })
      : null;

    // Pre-capture cancel slots across all candidate connections for this agent/task.
    const preCancelByTarget = new Map<string, CancelSlotSnapshot>();
    const knownConns = this.store.connections.listPaseoConnections();
    for (const c of knownConns) {
      const sid = this.bridge.liveServerId(c.id)?.trim() || c.server_id?.trim() || "";
      if (!sid) continue;
      if (selector.serverId && sid !== selector.serverId) continue;
      if (selector.connectionId && c.id !== selector.connectionId) continue;
      const key = `${c.id}\u0000${c.endpoint_generation}\u0000${sid}`;
      preCancelByTarget.set(
        key,
        this.store.sessionWatches.handoffs.captureCancelSlot({
          tokenId: actor.tokenId,
          sourceKind: "manual",
          connectionId: c.id,
          endpointGeneration: c.endpoint_generation,
          serverId: sid,
          paseoAgentId: selector.paseoAgentId,
          taskId,
        }),
      );
    }

    const nowIso0 = this.clock().toISOString();
    const verified = await verifyAndResolveLiveTarget(this.store, this.bridge, selector, nowIso0);
    const knownSecrets = this.bridge.knownSecrets();

    const result = this.store.transaction((): SubscribeTaskResultDto => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();

      if (!isSourceTokenValid(this.store, actor.tokenId, nowMs)) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }

      // Check cancel-slot fence for the final selected target.
      const targetKey = `${verified.connectionId}\u0000${verified.endpointGeneration}\u0000${verified.serverId}`;
      const preSnap = preCancelByTarget.get(targetKey);
      if (preSnap && !this.store.sessionWatches.handoffs.isCancelSlotEqual(preSnap)) {
        throw httpError(409, "conflict", "agent.session_watch_conflict");
      }
      if (!preSnap && preHostCancelGen) {
        const currentHostGen = this.store.sessionWatches.handoffs.getGuardGen("cancel_slot", preHostCancelGen.hostKey);
        if (currentHostGen !== preHostCancelGen.hostGen) {
          throw httpError(409, "conflict", "agent.session_watch_conflict");
        }
      }
      if (!preSnap && !preHostCancelGen) {
        // Fallback: check host slot was not bumped to > 0 during async inspect.
        const currentHostSnap = this.store.sessionWatches.handoffs.captureCancelSlot({
          tokenId: actor.tokenId,
          sourceKind: "manual",
          connectionId: verified.connectionId,
          endpointGeneration: verified.endpointGeneration,
          serverId: verified.serverId,
          paseoAgentId: verified.paseoAgentId,
          taskId,
        });
        if (currentHostSnap.exactGen > 0 || currentHostSnap.hostGen > 0) {
          // Only reject if bumped after baseline (we didn't know serverId beforehand, so check exact).
          const headSlot = this.store.sessionWatches.handoffs.getGuardGen("cancel_slot", currentHostSnap.hostKey);
          if (headSlot > 0) {
            throw httpError(409, "conflict", "agent.session_watch_conflict");
          }
        }
      }

      if (this.store.sessionWatches.handoffs.getRecipientArchivedGen(verified.serverId, verified.paseoAgentId) !== verified.archivedGuardGen) {
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }

      const task = this.store.tasks.getTask(taskId);
      if (!task) throw httpError(404, "not_found", "task.not_found");
      const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, knownSecrets);

      const existing = this.store.sessionWatches.getSourceByTokenTarget({
        tokenId: actor.tokenId,
        sourceKind: "manual",
        connectionId: verified.connectionId,
        endpointGeneration: verified.endpointGeneration,
        serverId: verified.serverId,
        paseoAgentId: verified.paseoAgentId,
        taskId: task.id,
      });

      // Case 1: Repeat POST while already active or terminal_pending -> strictly idempotent, never end source or advance watermark!
      if (existing && existing.status === "active") {
        return {
          subscribed: true,
          created: false,
          alreadySubscribed: true,
          alreadyTerminal: snap.outcome !== null,
          outcome: snap.outcome,
          watch: presentSource(existing, snap.progress),
          progress: snap.progress,
        };
      }
      if (existing && existing.status === "terminal_pending") {
        return {
          subscribed: false,
          created: false,
          alreadySubscribed: true,
          alreadyTerminal: true,
          terminalPending: true,
          outcome: snap.outcome,
          watch: null,
          progress: snap.progress,
        };
      }

      // Case 2: Already terminal at B (no live source) -> return current progress, no active source, no delivery.
      if (wasTerminalAtB) {
        return {
          subscribed: false,
          created: false,
          alreadySubscribed: false,
          alreadyTerminal: true,
          outcome: snap.outcome,
          watch: null,
          progress: snap.progress,
        };
      }

      // Case 3: Non-terminal at B, became terminal inside [B, commit] -> one-shot terminal_pending source.
      const head = this.store.sessionWatches.ensureHead({
        id: `swh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        serverId: verified.serverId,
        paseoAgentId: verified.paseoAgentId,
        taskId: task.id,
        cursorSeq: baselineSeq,
        nowIso,
      });

      const isTerminalInWindow = snap.outcome !== null;
      const sourceStatus = isTerminalInWindow ? "terminal_pending" : "active";
      const tokenRow = this.store.auth.getToken(actor.tokenId);
      const expiresAt = tokenRow?.expires_at ?? null;

      let saved: SessionWatchSourceRow;
      if (existing) {
        if (existing.status === "terminal_pending" && isTerminalInWindow) {
          return {
            subscribed: false,
            created: false,
            alreadySubscribed: true,
            alreadyTerminal: true,
            terminalPending: true,
            outcome: snap.outcome,
            watch: null,
            progress: snap.progress,
          };
        }
        const reactivated = this.store.sessionWatches.reactivateSource({
          id: existing.id,
          expectedGeneration: existing.source_generation,
          originKind: "manual",
          status: sourceStatus,
          cursorSeq: baselineSeq,
          activatedAfterSeq: baselineSeq,
          expiresAt,
          handoffId: null,
          legacyRecordKey: null,
          updatedAt: nowIso,
        });
        if (!reactivated) throw httpError(409, "conflict", "agent.session_watch_conflict");
        saved = reactivated;
      } else {
        saved = {
          id: `sws_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          head_id: head.id,
          token_id: actor.tokenId,
          source_kind: "manual",
          origin_kind: "manual",
          connection_id: verified.connectionId,
          endpoint_generation: verified.endpointGeneration,
          server_id: verified.serverId,
          paseo_agent_id: verified.paseoAgentId,
          task_id: task.id,
          status: sourceStatus,
          source_generation: 1,
          cursor_seq: baselineSeq,
          activated_after_seq: baselineSeq,
          expires_at: expiresAt,
          handoff_id: null,
          legacy_record_key: null,
          created_at: nowIso,
          updated_at: nowIso,
          ended_at: null,
        };
        this.store.sessionWatches.insertSource(saved);
      }

      if (isTerminalInWindow) {
        return {
          subscribed: false,
          created: true,
          alreadySubscribed: false,
          alreadyTerminal: true,
          terminalPending: true,
          outcome: snap.outcome,
          watch: null,
          progress: snap.progress,
        };
      }

      return {
        subscribed: true,
        created: true,
        alreadySubscribed: false,
        alreadyTerminal: false,
        outcome: null,
        watch: presentSource(saved, snap.progress),
        progress: snap.progress,
      };
    });

    // Reconcile immediately so B < E or B < T queues 1 delivery without waiting.
    reconcileHeadsForTask(this.deliveryDeps, taskId);
    this.pump();
    this.armTimer();
    return result;
  }

  async listSubscriptions(
    actor: DeskAgentActor,
    target: SessionWatchTargetInput = {},
    headers?: TargetSourceHeaders,
  ): Promise<ListTaskSubscriptionsResultDto> {
    const selector = resolveTargetSelector(target, headers);
    if (!selector) throw httpError(400, "bad_field", "agent.session_identity_unverified");
    const nowIso = this.clock().toISOString();
    const verified = await verifyAndResolveLiveTarget(this.store, this.bridge, selector, nowIso);
    const knownSecrets = this.bridge.knownSecrets();

    const subscriptions = this.store.transaction(() => {
      const nowMs = this.clock().getTime();
      if (!isSourceTokenValid(this.store, actor.tokenId, nowMs)) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }
      if (this.store.sessionWatches.handoffs.getRecipientArchivedGen(verified.serverId, verified.paseoAgentId) !== verified.archivedGuardGen) {
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }
      // Strictly list active manual sources for THIS token & target (hides terminal_pending and creation sources).
      const rows = this.store.sessionWatches.listLiveSourcesForToken({
        tokenId: actor.tokenId,
        sourceKind: "manual",
        connectionId: verified.connectionId,
        endpointGeneration: verified.endpointGeneration,
        serverId: verified.serverId,
        paseoAgentId: verified.paseoAgentId,
        includeTerminalPending: false,
      });
      const items: SessionWatchSubscriptionDto[] = [];
      for (const row of rows) {
        const task = this.store.tasks.getTask(row.task_id);
        if (!task) continue;
        const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, knownSecrets);
        items.push(presentSource(row, snap.progress));
      }
      return items;
    });
    return { subscriptions };
  }

  unsubscribeTask(
    actor: DeskAgentActor,
    rawTaskId: string,
    target: SessionWatchTargetInput = {},
    headers?: TargetSourceHeaders,
  ): UnsubscribeTaskResultDto {
    const taskId = rawTaskId.trim();
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const selector = resolveTargetSelector(target, headers);
    if (!selector) throw httpError(400, "bad_field", "agent.session_identity_unverified");

    const out = this.store.transaction((): UnsubscribeTaskResultDto => {
      const nowMs = this.clock().getTime();
      const nowIso = new Date(nowMs).toISOString();
      if (!isSourceTokenValid(this.store, actor.tokenId, nowMs)) {
        throw httpError(401, "agent_auth", "agent.token_invalid");
      }

      // Disambiguate matching active/terminal_pending manual sources for this token & selector.
      const matching = this.store.sessionWatches.listLiveSourcesForToken({
        tokenId: actor.tokenId,
        sourceKind: "manual",
        taskId,
        paseoAgentId: selector.paseoAgentId,
        ...(selector.serverId ? { serverId: selector.serverId } : {}),
        ...(selector.connectionId ? { connectionId: selector.connectionId } : {}),
        includeTerminalPending: true,
      });

      if (matching.length > 1 && !selector.connectionId) {
        throw httpError(409, "conflict", "agent.session_watch_ambiguous_target");
      }

      let wasActive = false;
      for (const row of matching) {
        if (row.status === "active") wasActive = true;
        this.store.sessionWatches.endSource(row.id, "canceled", nowIso);
        this.store.sessionWatches.handoffs.bumpCancelSlot({
          tokenId: actor.tokenId,
          sourceKind: "manual",
          connectionId: row.connection_id,
          endpointGeneration: row.endpoint_generation,
          serverId: row.server_id,
          paseoAgentId: row.paseo_agent_id,
          taskId,
          nowIso,
        });
      }

      // Bump cancel slot for the unambiguous target even when no live row exists (prevents racing async POST),
      // without polluting unrelated hosts!
      if (selector.serverId) {
        this.store.sessionWatches.handoffs.bumpCancelSlot({
          tokenId: actor.tokenId,
          sourceKind: "manual",
          serverId: selector.serverId,
          paseoAgentId: selector.paseoAgentId,
          taskId,
          nowIso,
        });
      } else if (matching.length === 0) {
        if (selector.connectionId) {
          const conn = this.store.connections.getConnection(selector.connectionId);
          const sid = conn ? (this.bridge.liveServerId(conn.id)?.trim() || conn.server_id?.trim() || "") : "";
          if (conn && sid) {
            this.store.sessionWatches.handoffs.bumpCancelSlot({
              tokenId: actor.tokenId,
              sourceKind: "manual",
              connectionId: conn.id,
              endpointGeneration: conn.endpoint_generation,
              serverId: sid,
              paseoAgentId: selector.paseoAgentId,
              taskId,
              nowIso,
            });
          }
        } else {
          const allConns = this.store.connections.listPaseoConnections()
            .map((c) => ({ conn: c, sid: this.bridge.liveServerId(c.id)?.trim() || c.server_id?.trim() || "" }));
          const hasUnknownServerId = allConns.some((item) => !item.sid);
          const knownConns = allConns.filter((item) => Boolean(item.sid));
          const distinctHosts = new Set(knownConns.map((item) => item.sid));
          if (hasUnknownServerId || distinctHosts.size > 1) {
            throw httpError(409, "conflict", "agent.session_watch_ambiguous_target");
          }
          if (knownConns.length === 1) {
            const only = knownConns[0]!;
            this.store.sessionWatches.handoffs.bumpCancelSlot({
              tokenId: actor.tokenId,
              sourceKind: "manual",
              connectionId: only.conn.id,
              endpointGeneration: only.conn.endpoint_generation,
              serverId: only.sid,
              paseoAgentId: selector.paseoAgentId,
              taskId,
              nowIso,
            });
          } else if (knownConns.length > 1) {
            const [soleServerId] = distinctHosts;
            this.store.sessionWatches.handoffs.bumpCancelSlot({
              tokenId: actor.tokenId,
              sourceKind: "manual",
              serverId: soleServerId!,
              paseoAgentId: selector.paseoAgentId,
              taskId,
              nowIso,
            });
          }
        }
      }

      this.store.sessionWatches.abandonQueuedDeliveriesWithoutLiveSources(nowIso);
      return { unsubscribed: true, wasActive, taskId };
    });

    this.armTimer();
    return out;
  }

  reconcileAllActiveHeads(): number {
    const taskIds = this.store.sessionWatches.listActiveHeadTaskIds();
    let changed = 0;
    for (const taskId of taskIds) {
      changed += this.reconcileTask(taskId);
    }
    return changed;
  }

  reconcileTask(taskId: string): number {
    return reconcileHeadsForTask(this.deliveryDeps, taskId);
  }

  private pump(): void {
    if (this.closing || this.demo) return;
    const available = MAX_DELIVERY_CONCURRENCY - this.inFlightDeliveryIds.size;
    if (available <= 0) return;
    const nowIso = this.clock().toISOString();
    const due = this.store.sessionWatches.listDueDeliveries(nowIso, available + this.inFlightDeliveryIds.size);
    for (const row of due) {
      if (this.inFlightDeliveryIds.size >= MAX_DELIVERY_CONCURRENCY) break;
      if (this.inFlightDeliveryIds.has(row.id)) continue;
      this.inFlightDeliveryIds.add(row.id);
      const task = deliverSingleItem(this.deliveryDeps, row.id)
        .catch((error: unknown) => {
          console.error("[folio] session watch delivery error", error instanceof Error ? error.name : "error");
        })
        .finally(() => {
          this.inFlightDeliveryIds.delete(row.id);
          this.inFlightTasks.delete(task);
          if (!this.closing) {
            this.pump();
            this.armTimer();
          }
        });
      this.inFlightTasks.add(task);
      this.bridge.track(task);
    }
  }

  private armTimer(): void {
    if (this.closing || this.demo) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const candidates = [
      this.store.sessionWatches.nextPendingDeliveryAt(),
      this.store.sessionWatches.handoffs.earliestPendingMigrationExpiry(),
      this.store.sessionWatches.earliestActiveSourceExpiry(),
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    if (candidates.length === 0) return;
    const earliestMs = Math.min(...candidates.map((iso) => Date.parse(iso)).filter(Number.isFinite));
    if (!Number.isFinite(earliestMs)) return;
    const delayMs = Math.max(25, Math.min(60_000, earliestMs - this.clock().getTime()));
    this.timer = setTimeout(() => {
      this.timer = null;
      const nowIso = this.clock().toISOString();
      this.store.sessionWatches.expireOverdueSources(nowIso);
      this.handoff.reconcilePendingMigrations();
      this.reconcileAllActiveHeads();
      this.pump();
      this.armTimer();
    }, delayMs);
    this.timer.unref?.();
  }
}

function presentSource(row: SessionWatchSourceRow, progress: SessionWatchSubscriptionDto["progress"]): SessionWatchSubscriptionDto {
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status,
    sourceKind: row.source_kind,
    originKind: row.origin_kind,
    connectionId: row.connection_id,
    endpointGeneration: row.endpoint_generation,
    serverId: row.server_id,
    paseoAgentId: row.paseo_agent_id,
    watchGeneration: row.source_generation,
    cursorSeq: row.cursor_seq,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    progress,
  };
}
