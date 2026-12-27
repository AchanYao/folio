import { randomBytes } from "node:crypto";
import {
  SESSION_WATCH_TOKEN_PREFIX,
  type ListTaskSubscriptionsResultDto,
  type SessionWatchGrantDto,
  type SessionWatchSubscriptionDto,
  type SubscribeTaskResultDto,
  type UnsubscribeTaskResultDto,
} from "@shared/dto/session-watches.js";
import { isTokenExpired } from "@shared/token-permissions.js";
import type { SessionWatchActor } from "../actors.js";
import { hashToken, newId } from "../crypto.js";
import { httpError } from "../errors.js";
import type { FolioStore } from "../store/index.js";
import type { SessionTaskWatchRow, SessionWatchGrantRow } from "../store/session-watches.js";
import type { SessionWatchPaseoPort } from "./ports/paseo.js";
import {
  deliverSingleWatch,
  isParentTokenReadable,
  reconcileWatchesForTask,
  type SessionWatchDeliveryDeps,
} from "./session-watch-delivery.js";
import {
  buildTaskProgressSnapshot,
  classifyAgentEligibility,
} from "./session-watch-messages.js";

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

export type IssueSessionWatchGrantInput = {
  connectionId: string;
  paseoAgentId: string;
  parentTokenId?: string | null;
  expiresAt?: string | null;
};

export type IssueSessionWatchGrantResult = {
  grant: SessionWatchGrantDto;
  secret: string;
};

export function presentSessionWatchGrant(row: SessionWatchGrantRow): SessionWatchGrantDto {
  return {
    id: row.id,
    tokenPrefix: row.token_prefix,
    connectionId: row.connection_id,
    endpointGeneration: row.endpoint_generation,
    serverId: row.server_id,
    paseoAgentId: row.paseo_agent_id,
    parentTokenId: row.parent_token_id,
    requireParentToken: row.require_parent_token === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

export class SessionWatchService {
  private readonly store: FolioStore;
  private readonly bridge: SessionWatchPaseoPort;
  private readonly baseUrl: string;
  private readonly demo: boolean;
  private readonly retryDelaysMs: readonly number[];
  private readonly clock: () => Date;
  private readonly deliveryDeps: SessionWatchDeliveryDeps;

  private readonly inFlightWatchIds = new Set<string>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeCommit: (() => void) | null = null;
  private unsubscribeTaskChange: (() => void) | null = null;
  private unsubscribeConnection: (() => void) | null = null;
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

    this.unsubscribeCommit = this.store.onCommit((batch) => {
      if (this.closing || batch.events.length === 0) return;
      const taskIds = new Set(batch.events.map((event) => event.taskId));
      let touched = false;
      for (const taskId of taskIds) {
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
      const changed = this.store.sessionWatches.requeueConnectionPending(connectionId, nowIso);
      if (changed > 0) {
        this.pump();
        this.armTimer();
      }
    });
  }

  start(): void {
    if (this.closing || this.started) return;
    this.started = true;
    const nowIso = this.clock().toISOString();
    this.store.sessionWatches.recoverInterruptedSending(nowIso);
    this.reconcileAllActiveWatches();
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
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await Promise.allSettled([...this.inFlightTasks]);
  }

  async drainOnce(): Promise<void> {
    if (this.closing) return;
    for (let pass = 0; pass < 8; pass += 1) {
      this.reconcileAllActiveWatches();
      this.pump();
      if (this.inFlightTasks.size === 0) break;
      await Promise.allSettled([...this.inFlightTasks]);
    }
    this.armTimer();
  }

  async issueGrant(input: IssueSessionWatchGrantInput): Promise<IssueSessionWatchGrantResult> {
    const connectionId = input.connectionId.trim();
    const paseoAgentId = input.paseoAgentId.trim();
    if (!connectionId) throw httpError(400, "bad_field", "field.required", { label: "connectionId" });
    if (!paseoAgentId) throw httpError(400, "bad_field", "field.required", { label: "paseoAgentId" });

    const connection = this.store.connections.getConnection(connectionId);
    if (!connection) throw httpError(404, "not_found", "connection.not_found");
    if (!this.bridge.isLive(connectionId)) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    const initialServerId = this.bridge.liveServerId(connectionId)?.trim() ?? "";
    if (!initialServerId) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }

    const parentTokenId = input.parentTokenId?.trim() || null;
    if (parentTokenId) this.assertParentTokenReadable(parentTokenId);

    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
      const parsed = Date.parse(input.expiresAt);
      if (!Number.isFinite(parsed) || parsed <= this.clock().getTime()) {
        throw httpError(400, "bad_field", "agent.session_watch_expires_invalid");
      }
      expiresAt = new Date(parsed).toISOString();
    }

    const liveAgent = await this.bridge.inspectLive(connectionId, paseoAgentId).catch(() => {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    });
    const boundToStage = liveAgent
      ? this.store.sessionWatches.isAgentBoundToStageRun(connectionId, liveAgent.id)
      : false;
    const eligibility = classifyAgentEligibility(liveAgent, paseoAgentId, boundToStage);
    if (eligibility !== "eligible") {
      throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
    }

    const liveServerId = this.bridge.liveServerId(connectionId)?.trim() ?? "";
    if (!liveServerId) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    if (liveServerId !== initialServerId) {
      throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
    const freshConnection = this.store.connections.getConnection(connectionId);
    if (
      !freshConnection
      || freshConnection.endpoint_generation !== connection.endpoint_generation
      || (freshConnection.server_id && freshConnection.server_id !== liveServerId)
    ) {
      throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }

    const secret = `${SESSION_WATCH_TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
    const nowIso = this.clock().toISOString();
    const row: SessionWatchGrantRow = {
      id: newId("swg"),
      token_hash: hashToken(secret),
      token_prefix: secret.slice(0, 18),
      connection_id: freshConnection.id,
      endpoint_generation: freshConnection.endpoint_generation,
      server_id: liveServerId,
      paseo_agent_id: liveAgent!.id,
      parent_token_id: parentTokenId,
      require_parent_token: parentTokenId ? 1 : 0,
      created_at: nowIso,
      expires_at: expiresAt,
      revoked_at: null,
      last_used_at: null,
    };
    this.store.transaction(() => {
      if (parentTokenId) this.assertParentTokenReadable(parentTokenId);
      const txConn = this.store.connections.getConnection(connectionId);
      if (
        !txConn
        || txConn.endpoint_generation !== freshConnection.endpoint_generation
        || (txConn.server_id && txConn.server_id !== liveServerId)
      ) {
        throw httpError(409, "endpoint_changed", "agent.session_watch_endpoint_changed");
      }
      if (this.store.sessionWatches.isAgentBoundToStageRun(connectionId, liveAgent!.id)) {
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }
      this.store.sessionWatches.insertGrant(row);
    });
    return { grant: presentSessionWatchGrant(row), secret };
  }

  listGrants(): SessionWatchGrantDto[] {
    return this.store.sessionWatches.listGrants().map(presentSessionWatchGrant);
  }

  revokeGrant(grantId: string): boolean {
    const nowIso = this.clock().toISOString();
    return this.store.transaction(() => {
      const revoked = this.store.sessionWatches.revokeGrant(grantId, nowIso);
      if (!revoked) return false;
      this.store.sessionWatches.revokeWatchesForGrant(grantId, nowIso);
      return true;
    });
  }

  authenticateWatchToken(rawToken: string): SessionWatchActor {
    const nowMs = this.clock().getTime();
    const grant = this.store.sessionWatches.findGrantByHash(hashToken(rawToken));
    if (!grant || grant.revoked_at !== null || isTokenExpired(grant.expires_at, nowMs)) {
      throw httpError(401, "agent_auth", "agent.token_invalid");
    }
    this.validateGrantBinding(grant, nowMs);
    this.store.sessionWatches.touchGrantUsed(grant.id, new Date(nowMs).toISOString());
    return {
      kind: "session_watch",
      grantId: grant.id,
      tokenPrefix: grant.token_prefix,
      connectionId: grant.connection_id,
      endpointGeneration: grant.endpoint_generation,
      serverId: grant.server_id,
      paseoAgentId: grant.paseo_agent_id,
      parentTokenId: grant.parent_token_id,
      requireParentToken: grant.require_parent_token === 1,
      name: `SessionWatch(${grant.token_prefix})`,
    };
  }

  async subscribeTask(actor: SessionWatchActor, rawTaskId: string): Promise<SubscribeTaskResultDto> {
    const taskId = rawTaskId.trim();
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    await this.assertLiveSessionEligible(actor);

    const nowIso = this.clock().toISOString();
    const knownSecrets = this.bridge.knownSecrets();
    return this.store.transaction((): SubscribeTaskResultDto => {
      this.revalidateActorInTx(actor);
      const task = this.store.tasks.getTask(taskId);
      if (!task) throw httpError(404, "not_found", "task.not_found");
      const maxSeq = this.store.workflow.maxTaskEventSeq();
      const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, knownSecrets);
      const existing = this.store.sessionWatches.getWatchByTarget({
        connectionId: actor.connectionId,
        endpointGeneration: actor.endpointGeneration,
        serverId: actor.serverId,
        paseoAgentId: actor.paseoAgentId,
        taskId: task.id,
      });

      if (snap.outcome !== null) {
        if (existing && existing.status === "active") {
          this.store.sessionWatches.endWatch({
            id: existing.id,
            expectedGeneration: existing.watch_generation,
            status: snap.outcome,
            nowIso,
            cursorSeq: maxSeq,
          });
        }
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

      if (existing && existing.status === "active") {
        const cycleKey = snap.evaluated?.cycleKey ?? null;
        const shouldClearPending = existing.pending_state !== "idle" && existing.pending_state !== "sending";
        this.store.sessionWatches.alignActiveWatchOnRead({
          id: existing.id,
          expectedGeneration: existing.watch_generation,
          grantId: actor.grantId,
          cursorSeq: maxSeq,
          activeAttentionKey: cycleKey,
          lastNotifiedKey: cycleKey ?? existing.last_notified_key,
          lastNotifiedSeq: cycleKey !== null ? maxSeq : existing.last_notified_seq,
          clearPendingAndBumpGeneration: shouldClearPending,
          updatedAt: nowIso,
        });
        const refreshed = this.store.sessionWatches.getWatch(existing.id) ?? existing;
        return {
          subscribed: true,
          created: false,
          alreadySubscribed: true,
          alreadyTerminal: false,
          outcome: null,
          watch: presentWatch(refreshed, snap.progress),
          progress: snap.progress,
        };
      }

      const attentionKey = snap.evaluated?.cycleKey ?? null;
      const attentionRound = attentionKey ? 1 : 0;
      const lastNotifiedSeq = attentionKey ? maxSeq : 0;
      let saved: SessionTaskWatchRow;
      if (existing) {
        const reactivated = this.store.sessionWatches.reactivateWatch({
          id: existing.id,
          expectedGeneration: existing.watch_generation,
          grantId: actor.grantId,
          serverId: actor.serverId,
          cursorSeq: maxSeq,
          activeAttentionKey: attentionKey,
          activeAttentionRound: attentionRound,
          lastNotifiedKey: attentionKey,
          lastNotifiedSeq,
          nowIso,
        });
        if (!reactivated) throw httpError(409, "conflict", "agent.session_watch_conflict");
        saved = reactivated;
      } else {
        saved = {
          id: newId("sw"),
          grant_id: actor.grantId,
          connection_id: actor.connectionId,
          endpoint_generation: actor.endpointGeneration,
          server_id: actor.serverId,
          paseo_agent_id: actor.paseoAgentId,
          task_id: task.id,
          status: "active",
          watch_generation: 1,
          cursor_seq: maxSeq,
          active_attention_key: attentionKey,
          active_attention_round: attentionRound,
          last_notified_key: attentionKey,
          last_notified_seq: lastNotifiedSeq,
          pending_kind: null,
          pending_key: null,
          pending_reason: null,
          pending_round: 0,
          pending_event_seq: 0,
          pending_message_id: null,
          pending_message_text: null,
          pending_state: "idle",
          pending_attempts: 0,
          pending_next_attempt_at: null,
          pending_last_error: null,
          created_at: nowIso,
          updated_at: nowIso,
          ended_at: null,
        };
        this.store.sessionWatches.insertWatch(saved);
      }

      return {
        subscribed: true,
        created: true,
        alreadySubscribed: false,
        alreadyTerminal: false,
        outcome: null,
        watch: presentWatch(saved, snap.progress),
        progress: snap.progress,
      };
    });
  }

  async listSubscriptions(actor: SessionWatchActor): Promise<ListTaskSubscriptionsResultDto> {
    await this.assertLiveSessionEligible(actor);
    const knownSecrets = this.bridge.knownSecrets();
    const subscriptions = this.store.transaction(() => {
      this.revalidateActorInTx(actor);
      const rows = this.store.sessionWatches.listActiveWatchesForSession(
        actor.connectionId,
        actor.endpointGeneration,
        actor.serverId,
        actor.paseoAgentId,
      );
      const items: SessionWatchSubscriptionDto[] = [];
      for (const row of rows) {
        const task = this.store.tasks.getTask(row.task_id);
        if (!task) continue;
        const snap = buildTaskProgressSnapshot(this.store, task, this.baseUrl, knownSecrets);
        items.push(presentWatch(row, snap.progress));
      }
      return items;
    });
    return { subscriptions };
  }

  unsubscribeTask(actor: SessionWatchActor, rawTaskId: string): UnsubscribeTaskResultDto {
    const taskId = rawTaskId.trim();
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const nowIso = this.clock().toISOString();
    return this.store.transaction(() => {
      this.revalidateActorInTx(actor);
      const existing = this.store.sessionWatches.getWatchByTarget({
        connectionId: actor.connectionId,
        endpointGeneration: actor.endpointGeneration,
        serverId: actor.serverId,
        paseoAgentId: actor.paseoAgentId,
        taskId,
      });
      if (!existing || existing.status !== "active") {
        return { unsubscribed: true as const, wasActive: false, taskId };
      }
      const changed = this.store.sessionWatches.endWatch({
        id: existing.id,
        expectedGeneration: existing.watch_generation,
        status: "canceled",
        nowIso,
      });
      return { unsubscribed: true as const, wasActive: changed, taskId };
    });
  }

  reconcileAllActiveWatches(): number {
    const active = this.store.sessionWatches.listAllActiveWatches();
    const taskIds = new Set(active.map((row) => row.task_id));
    let changed = 0;
    for (const taskId of taskIds) {
      changed += this.reconcileTask(taskId);
    }
    return changed;
  }

  reconcileTask(taskId: string): number {
    return reconcileWatchesForTask(this.deliveryDeps, taskId);
  }

  private pump(): void {
    if (this.closing || this.demo) return;
    const available = MAX_DELIVERY_CONCURRENCY - this.inFlightWatchIds.size;
    if (available <= 0) return;
    const nowIso = this.clock().toISOString();
    const due = this.store.sessionWatches.listDuePendingWatches(nowIso, available + this.inFlightWatchIds.size);
    for (const row of due) {
      if (this.inFlightWatchIds.size >= MAX_DELIVERY_CONCURRENCY) break;
      if (this.inFlightWatchIds.has(row.id)) continue;
      this.inFlightWatchIds.add(row.id);
      const task = deliverSingleWatch(this.deliveryDeps, row.id, row.watch_generation)
        .catch((error: unknown) => {
          console.error("[folio] session watch delivery error", error instanceof Error ? error.name : "error");
        })
        .finally(() => {
          this.inFlightWatchIds.delete(row.id);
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
    const nextAt = this.store.sessionWatches.nextPendingAttemptAt();
    if (!nextAt) return;
    const delayMs = Math.max(25, Math.min(60_000, Date.parse(nextAt) - this.clock().getTime()));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
      this.armTimer();
    }, delayMs);
    this.timer.unref?.();
  }

  private async assertLiveSessionEligible(actor: SessionWatchActor): Promise<void> {
    if (!this.bridge.isLive(actor.connectionId)) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    const liveServerId = this.bridge.liveServerId(actor.connectionId)?.trim() ?? "";
    if (!liveServerId) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    if (liveServerId !== actor.serverId) {
      this.endSessionWatches(actor, "endpoint_changed");
      throw httpError(403, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
    let agent;
    try {
      agent = await this.bridge.inspectLive(actor.connectionId, actor.paseoAgentId);
    } catch {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    const liveServerAfter = this.bridge.liveServerId(actor.connectionId)?.trim() ?? "";
    if (!liveServerAfter) {
      throw httpError(503, "paseo_unreachable", "agent.session_watch_host_offline");
    }
    if (liveServerAfter !== actor.serverId) {
      this.endSessionWatches(actor, "endpoint_changed");
      throw httpError(403, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
    const bound = this.store.sessionWatches.isAgentBoundToStageRun(actor.connectionId, actor.paseoAgentId);
    const eligibility = classifyAgentEligibility(agent, actor.paseoAgentId, bound);
    if (eligibility !== "eligible") {
      this.endSessionWatches(actor, eligibility);
      throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
    }
    const cached = this.bridge.cachedAgent(actor.connectionId, actor.paseoAgentId);
    if (cached !== null) {
      const cachedEligibility = classifyAgentEligibility(cached, actor.paseoAgentId, bound);
      if (cachedEligibility !== "eligible") {
        this.endSessionWatches(actor, cachedEligibility);
        throw httpError(403, "session_watch_ineligible", "agent.session_watch_ineligible");
      }
    }
  }

  private endSessionWatches(actor: SessionWatchActor, status: "archived" | "missing" | "ineligible" | "endpoint_changed"): void {
    this.store.sessionWatches.endActiveWatchesForSession({
      connectionId: actor.connectionId,
      endpointGeneration: actor.endpointGeneration,
      serverId: actor.serverId,
      paseoAgentId: actor.paseoAgentId,
      status,
      nowIso: this.clock().toISOString(),
    });
  }

  private revalidateActorInTx(actor: SessionWatchActor): void {
    const nowMs = this.clock().getTime();
    const grant = this.store.sessionWatches.getGrant(actor.grantId);
    if (!grant || grant.revoked_at !== null || isTokenExpired(grant.expires_at, nowMs)) {
      throw httpError(401, "agent_auth", "agent.token_invalid");
    }
    this.validateGrantBinding(grant, nowMs);
  }

  private validateGrantBinding(grant: SessionWatchGrantRow, nowMs: number): void {
    const grantServerId = grant.server_id.trim();
    if (!grantServerId) {
      throw httpError(403, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
    if (grant.require_parent_token === 1 && !isParentTokenReadable(this.store, grant.parent_token_id, nowMs)) {
      throw httpError(401, "agent_auth", "agent.token_invalid");
    }
    const conn = this.store.connections.getConnection(grant.connection_id);
    if (
      !conn
      || conn.endpoint_generation !== grant.endpoint_generation
      || (conn.server_id ? conn.server_id.trim() !== grantServerId : false)
    ) {
      this.store.sessionWatches.endActiveWatchesForSession({
        connectionId: grant.connection_id,
        endpointGeneration: grant.endpoint_generation,
        serverId: grantServerId,
        paseoAgentId: grant.paseo_agent_id,
        status: "endpoint_changed",
        nowIso: new Date(nowMs).toISOString(),
      });
      throw httpError(403, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
    const liveServerId = this.bridge.liveServerId(grant.connection_id)?.trim() ?? "";
    if (liveServerId && liveServerId !== grantServerId) {
      this.store.sessionWatches.endActiveWatchesForSession({
        connectionId: grant.connection_id,
        endpointGeneration: grant.endpoint_generation,
        serverId: grantServerId,
        paseoAgentId: grant.paseo_agent_id,
        status: "endpoint_changed",
        nowIso: new Date(nowMs).toISOString(),
      });
      throw httpError(403, "endpoint_changed", "agent.session_watch_endpoint_changed");
    }
  }

  private assertParentTokenReadable(tokenId: string): void {
    if (!isParentTokenReadable(this.store, tokenId, this.clock().getTime())) {
      throw httpError(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "tasks:read" });
    }
  }
}

function presentWatch(row: SessionTaskWatchRow, progress: SessionWatchSubscriptionDto["progress"]): SessionWatchSubscriptionDto {
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status,
    watchGeneration: row.watch_generation,
    cursorSeq: row.cursor_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    progress,
  };
}
