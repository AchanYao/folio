import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import type { FolioStore } from "../../store/index.js";
import type { StageRunRow } from "../../store/stage-runs.js";
import { sameEndpoint } from "../ports/paseo-helpers.js";
import type { ObservationTicket, SettledTurnIdentity, WorkflowPaseoPort } from "../ports/paseo.js";
import { isTaskClosed } from "../task-closure.js";
import { hasNewUsageTotals, readUsageSegments, updateUsageHistory } from "../task-cost.js";
import type { WorkflowObservations } from "../workflow-observations.js";
import { parseHistory, reuseMessageId, type ReuseBaseline } from "./model-switch-state.js";
import type { AgentNote } from "./observation-notes.js";

const windowMs = 60_000;
type CommittedStatus = "delivered" | "rejected";
type Watch = {
  taskId: string; runId: string; status: CommittedStatus; candidateIndex: number;
  connectionId: string; endpointGeneration: number; generation: number; agentId: string; key: string;
  segmentCount: number; segmentSeq: number; scope: string | null; lastUserMessageAt: string | null | undefined;
  identity: SettledTurnIdentity; deadline: number; expiry: NodeJS.Timeout; expired: AbortController;
  active: boolean; queued?: NormalizedAgent; inspectPending?: boolean; directoryRevision?: number;
};

type Deps = {
  store: FolioStore;
  bridge: Pick<WorkflowPaseoPort, "cachedAgent" | "track">;
  observations: WorkflowObservations;
  clock: () => Date;
  stopped: () => boolean;
  exclusive: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
};

/** A committed run can accept counters only while its original turn is still provable. */
export class LateUsageSettlement {
  private readonly byAgent = new Map<string, Watch>();
  private readonly byRun = new Map<string, Watch>();
  private readonly byConnection = new Map<string, Set<Watch>>();
  private readonly byTask = new Map<string, Set<Watch>>();
  private readonly unsubscribe: () => void;
  private directoryRevision = 0;

  constructor(private readonly deps: Deps) {
    this.unsubscribe = deps.store.onTaskChange((taskIds) => {
      if (!this.byTask.size) return;
      for (const taskId of taskIds) {
        const watches = this.byTask.get(taskId);
        if (!watches) continue;
        const task = deps.store.tasks.getTask(taskId);
        if (!task || isTaskClosed(task)) for (const watch of watches) this.drop(watch);
      }
    });
  }

  /** Call inside the committing transaction. Only the returned callback enrolls the run. */
  prepare(run: StageRunRow, status: CommittedStatus, note?: AgentNote, watchedTurn?: string | null): (() => void) | undefined {
    const { store, bridge, observations, clock } = this.deps;
    const { id: runId, task_id: taskId, connection_id: connectionId, paseo_agent_id: agentId, candidate_index: candidateIndex } = run;
    if (run.kind !== "agent" || run.auto_reject_parked === 1 || !connectionId || !agentId) return;
    const connection = store.connections.getConnection(connectionId);
    if (!sameEndpoint(run, connection)) return;
    const endpointGeneration = connection.endpoint_generation;
    const generation = observations.connectionGeneration(connectionId);
    if (!observations.observedConnectionCurrent(connectionId, generation)) return;
    const snapshot = bridge.cachedAgent(connectionId, agentId);
    if (snapshot?.archivedAt || snapshot?.nextTurnPending) return;
    const current = store.runs.getStageRun(runId)!; // captureCachedUsage ran in the same transaction
    const segments = readUsageSegments(current.usage_json);
    const last = segments.at(-1);
    const tracked = note?.generation === generation && note.candidateIndex === candidateIndex ? note : undefined;
    const turn = tracked && (!snapshot || tracked.updatedAt > snapshot.updatedAt) ? tracked.turnId : snapshot?.activeTurn?.turnId ?? tracked?.turnId;
    const identity = turnIdentity(run, turn ?? watchedTurn ?? null, Boolean(last?.baseline || last?.baselineIncomplete));
    if (!identity) return;
    const scope = last?.usageScopeKey ?? snapshot?.usageScopeKey ?? null;
    let segmentCount = segments.length;
    let segmentSeq = last?.segmentSeq ?? -1;
    if (!last || (last.latest === null && last.usageScopeKey == null && scope !== null)) {
      const history = updateUsageHistory(current, null, undefined, { usageScopeKey: scope });
      if (!history) return;
      store.runs.updateStageRunUsage(runId, history, current.updated_at);
      if (!last) { segmentCount = 1; segmentSeq = 0; }
    }
    const key = `${connectionId}:${agentId}`;
    return () => {
      if (this.deps.stopped()) return;
      this.invalidateAgent(connectionId, agentId);
      const expired = new AbortController();
      const watch: Watch = { taskId, runId, status, candidateIndex, connectionId, endpointGeneration, generation, agentId, key,
        segmentCount, segmentSeq, scope, lastUserMessageAt: snapshot?.lastUserMessageAt, identity, active: false,
        directoryRevision: snapshot ? this.directoryRevision : undefined,
        deadline: clock().getTime() + windowMs, expired, expiry: setTimeout(() => this.expire(watch), windowMs).unref() };
      this.byAgent.set(key, watch);
      this.byRun.set(runId, watch);
      this.index(this.byConnection, connectionId, watch);
      this.index(this.byTask, taskId, watch);
    };
  }

  close(): void {
    this.unsubscribe();
    for (const watch of this.byAgent.values()) this.drop(watch);
  }

  hasPendingForConnection(connectionId: string): boolean { return this.byConnection.has(connectionId); }

  onConnection(connectionId: string, generation: number, ready: boolean): void {
    for (const watch of this.byConnection.get(connectionId) ?? []) if (!ready || watch.generation !== generation) this.drop(watch);
  }

  invalidateAgent(connectionId: string, agentId: string, endpointGeneration?: number): void {
    const watch = this.byAgent.get(`${connectionId}:${agentId}`);
    if (watch && (endpointGeneration === undefined || watch.endpointGeneration === endpointGeneration)) this.drop(watch);
  }

  onDirectoryAgents(connectionId: string, generation: number, agents: NormalizedAgent[]): void {
    const revision = ++this.directoryRevision;
    for (const agent of agents) {
      const watch = this.byAgent.get(`${connectionId}:${agent.id}`);
      if (watch?.generation !== generation) continue;
      watch.directoryRevision = revision;
      this.offer(watch, agent);
    }
    // The bridge publishes the entire directory cache after applying each
    // update, including removals when the daemon hides archived agents.
    for (const watch of this.byConnection.get(connectionId) ?? []) {
      if (watch.generation === generation && watch.directoryRevision !== undefined && watch.directoryRevision !== revision) this.drop(watch);
    }
  }

  onWaitHint(ticket: ObservationTicket, counters: AgentUsageDto): void {
    const watch = this.observedWatch(ticket);
    if (watch && hasNewUsageTotals(null, counters)) this.offer(watch);
  }

  onCheck(ticket: ObservationTicket, snapshot: NormalizedAgent | null): void {
    const watch = this.observedWatch(ticket);
    if (!watch) return;
    if (snapshot) this.offer(watch, snapshot);
    else this.drop(watch);
  }

  trySettleBeforeReuse(connectionId: string, agentId: string, snapshot: NormalizedAgent, generation: number): Promise<void> | undefined {
    const watch = this.byAgent.get(`${connectionId}:${agentId}`);
    if (!watch || watch.generation !== generation || !this.live(watch) || !this.accepts(watch, snapshot) || !this.newUsage(watch, snapshot)) return;
    return this.deps.exclusive(`late-usage:${watch.key}`, () => this.settle(watch, snapshot));
  }

  private observedWatch(ticket: ObservationTicket): Watch | undefined {
    const watch = this.byRun.get(ticket.runId);
    return watch?.connectionId === ticket.connectionId && watch.generation === ticket.generation
      && watch.agentId === ticket.agentId && watch.candidateIndex === ticket.candidateIndex ? watch : undefined;
  }

  private offer(watch: Watch, candidate?: NormalizedAgent): void {
    if (!this.live(watch)) return;
    if (candidate) {
      if (!this.accepts(watch, candidate) || !candidate.lastUsage || !hasNewUsageTotals(null, candidate.lastUsage)) return;
      if (!watch.queued || candidate.updatedAt >= watch.queued.updatedAt) watch.queued = candidate;
    } else watch.inspectPending = true;
    if (watch.active) return;
    watch.active = true;
    this.deps.bridge.track(this.deps.exclusive(`late-usage:${watch.key}`, async () => {
      try {
        while ((watch.queued || watch.inspectPending) && this.live(watch)) {
          const queued = watch.queued;
          watch.queued = undefined;
          if (queued) await this.settle(watch, queued);
          if (watch.inspectPending && this.live(watch)) {
            watch.inspectPending = false;
            const answer = await untilInvalidated(watch, this.deps.observations.inspect(watch.connectionId, watch.agentId));
            if (answer?.ok) {
              if (answer.value) await this.settle(watch, answer.value);
              else this.drop(watch);
            }
          }
        }
      } finally { watch.active = false; }
    }));
  }

  private async settle(watch: Watch, snapshot: NormalizedAgent): Promise<void> {
    const { observations, store, clock } = this.deps;
    if (!this.live(watch) || !this.accepts(watch, snapshot) || !this.newUsage(watch, snapshot)) return;
    const answer = await untilInvalidated(watch, observations.verifySettledTurnUsage(watch.connectionId, snapshot, watch.identity, watch.endpointGeneration));
    if (!this.live(watch) || !answer?.ok) return;
    if (answer.value.kind === "invalidated") { this.drop(watch); return; }
    if (answer.value.kind !== "verified") return;
    store.transaction(() => {
      if (!this.live(watch, false)) return;
      const run = this.newUsage(watch, snapshot);
      if (!run || !snapshot.lastUsage) return;
      if (store.runs.hasOtherOpenRunForAgent(run.id, watch.connectionId, watch.endpointGeneration, watch.agentId)) {
        this.drop(watch);
        return;
      }
      const usage = updateUsageHistory(run, { usage: snapshot.lastUsage, updatedAt: snapshot.updatedAt,
        usageScopeKey: snapshot.usageScopeKey, observedAt: clock().toISOString() }, undefined, { noNewSegment: true });
      if (usage) store.runs.updateStageRunUsage(run.id, usage, run.updated_at);
    });
  }

  private live(watch: Watch, sampleConnection = true): boolean {
    const { observations, clock, stopped } = this.deps;
    if (this.byAgent.get(watch.key) !== watch) return false;
    if (stopped() || clock().getTime() >= watch.deadline || !(sampleConnection
      ? observations.currentConnection(watch.connectionId, watch.generation)
      : observations.observedConnectionCurrent(watch.connectionId, watch.generation))) this.drop(watch);
    return this.byAgent.get(watch.key) === watch;
  }

  private accepts(watch: Watch, snapshot: NormalizedAgent): boolean {
    if (snapshot.id !== watch.agentId) return false;
    if (snapshot.archivedAt || snapshot.nextTurnPending || (snapshot.usageScopeKey ?? null) !== watch.scope
      || (snapshot.lastUserMessageAt !== undefined && watch.lastUserMessageAt !== undefined && snapshot.lastUserMessageAt !== watch.lastUserMessageAt)
      || (snapshot.activeTurn && (watch.identity.kind === "turn" ? snapshot.activeTurn.turnId !== watch.identity.turnId
        : watch.identity.kind === "reuse_message" && snapshot.activeTurn.turnId === watch.identity.previousTurnId))) {
      this.drop(watch);
      return false;
    }
    return snapshot.status === "idle" || snapshot.status === "closed" || (snapshot.status === "running" && watch.identity.kind === "turn");
  }

  private newUsage(watch: Watch, snapshot: NormalizedAgent): StageRunRow | null {
    if (!snapshot.lastUsage) return null;
    const { store } = this.deps;
    const run = store.runs.getStageRun(watch.runId);
    const task = store.tasks.getTask(watch.taskId);
    const segments = readUsageSegments(run?.usage_json);
    const segment = segments.at(-1);
    if (!task || isTaskClosed(task) || !run || run.task_id !== watch.taskId || run.status !== watch.status
      || run.candidate_index !== watch.candidateIndex || run.paseo_agent_id !== watch.agentId
      || run.connection_id !== watch.connectionId || (run.paseo_endpoint_generation ?? 0) !== watch.endpointGeneration
      || !sameEndpoint(run, store.connections.getConnection(watch.connectionId)) || segments.length !== watch.segmentCount
      || segment?.segmentSeq !== watch.segmentSeq || (segment.usageScopeKey ?? null) !== watch.scope
      || segment.paseoAgentId !== watch.agentId || segment.endpoint !== `${watch.connectionId}:${watch.endpointGeneration}`) {
      this.drop(watch);
      return null;
    }
    return hasNewUsageTotals(segment.latest, snapshot.lastUsage) ? run : null;
  }

  private index(index: Map<string, Set<Watch>>, key: string, watch: Watch): void {
    let watches = index.get(key);
    if (!watches) index.set(key, watches = new Set());
    watches.add(watch);
  }

  private expire(watch: Watch): void {
    const remaining = watch.deadline - this.deps.clock().getTime();
    if (remaining <= 0) this.drop(watch);
    else watch.expiry = setTimeout(() => this.expire(watch), remaining).unref();
  }

  private drop(watch: Watch): void {
    if (this.byAgent.get(watch.key) !== watch) return;
    this.byAgent.delete(watch.key);
    this.byRun.delete(watch.runId);
    for (const [index, key] of [[this.byConnection, watch.connectionId], [this.byTask, watch.taskId]] as const) {
      const watches = index.get(key);
      watches?.delete(watch);
      if (!watches?.size) index.delete(key);
    }
    clearTimeout(watch.expiry);
    watch.expired.abort();
  }
}

function turnIdentity(run: StageRunRow, turn: string | null, reused: boolean): SettledTurnIdentity | undefined {
  const baseline = run.reuse_baseline_json ? JSON.parse(run.reuse_baseline_json) as ReuseBaseline : null;
  if (turn && turn !== baseline?.turnId) return { kind: "turn", turnId: turn };
  if (baseline || reused) {
    const messageId = baseline?.messageId ?? (run.spawn_nonce && reuseMessageId(run.id, run.spawn_nonce));
    if (messageId) return { kind: "reuse_message", messageId, previousTurnId: baseline?.turnId ?? null };
  }
  if (!reused && !baseline && run.external_session === 0 && !parseHistory(run.fallback_history_json)
    .some((entry) => entry.fromProvider.split("/")[0] !== entry.toProvider.split("/")[0])) return { kind: "single_initial_turn" };
}

async function untilInvalidated<T>(watch: Watch, rpc: Promise<T>): Promise<T | undefined> {
  const signal = watch.expired.signal;
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const abort = () => resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([rpc, promise]); }
  finally { signal.removeEventListener("abort", abort); }
}
