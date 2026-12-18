import type { NormalizedAgent } from "@shared/dto/connection.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { ObservationRow } from "../store/connections.js";

export const DEFAULT_OBSERVATION_FLUSH_MS = 1500;

type ChangeKind = "none" | "volatile" | "critical";

type ConnectionSyncState = {
  persisted: Map<string, string>;
  hydrated: boolean;
  pending: Map<string, ObservationRow>;
  watchGen: number;
  timer?: NodeJS.Timeout;
};

export type ObservationSyncOptions = {
  store: FolioStore;
  flushMs: number;
  canWrite: (connectionId: string) => boolean;
  canFlushTimer: (connectionId: string, watchGen: number) => boolean;
};

export function latestObservedAt(rows: readonly ObservationRow[]): string | null {
  let latest: string | null = null;
  for (const row of rows) {
    if (latest === null || row.observed_at > latest) latest = row.observed_at;
  }
  return latest;
}

export function redactAgentSnapshot(agent: NormalizedAgent, known: readonly string[]): NormalizedAgent {
  if (agent.lastError == null && agent.pendingPermissions.length === 0) return { ...agent };
  const clean = (value: string | null): string | null => (value == null ? value : redactSensitiveText(value, known));
  return {
    ...agent,
    lastError: clean(agent.lastError),
    pendingPermissions: agent.pendingPermissions.map((item) => ({
      ...item,
      name: redactSensitiveText(item.name, known),
      title: clean(item.title),
      description: clean(item.description),
    })),
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(",")}}`;
}

function criticalSignature(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(criticalSignature).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, item]) => key !== "lastUsage" && key !== "updatedAt" && item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${criticalSignature(item)}`);
  return `{${entries.join(",")}}`;
}

function classifyChange(previousPayload: string, next: NormalizedAgent, nextPayload: string): ChangeKind {
  if (previousPayload === nextPayload) return "none";
  let previous: unknown;
  try {
    previous = JSON.parse(previousPayload);
  } catch {
    return "critical";
  }
  if (stableStringify(previous) === stableStringify(next)) return "none";
  return criticalSignature(previous) === criticalSignature(next) ? "volatile" : "critical";
}

/**
 * Per-connection observation persistence with two lanes:
 * structural/critical changes and removals commit immediately in one
 * incremental transaction; pure usage/updatedAt churn coalesces per agent
 * inside a fixed window anchored at the first queued change.
 */
export class ObservationSync {
  private readonly states = new Map<string, ConnectionSyncState>();

  constructor(private readonly options: ObservationSyncOptions) {}

  hydrate(connectionId: string, rows: readonly ObservationRow[]): void {
    const state = this.state(connectionId);
    this.cancelTimer(state);
    state.persisted.clear();
    state.pending.clear();
    for (const row of rows) state.persisted.set(row.agent_id, row.payload_json);
    state.hydrated = true;
  }

  applySnapshot(connectionId: string, agents: readonly NormalizedAgent[], observedAt: string, watchGen: number): void {
    if (!this.options.canWrite(connectionId)) return;
    const state = this.ensureHydrated(connectionId);
    state.watchGen = watchGen;
    const upserts = new Map<string, ObservationRow>();
    const deletes: string[] = [];
    const seen = new Set<string>();
    for (const agent of agents) {
      seen.add(agent.id);
      const payload = JSON.stringify(agent);
      const previous = state.persisted.get(agent.id);
      const change = previous === undefined ? "critical" : classifyChange(previous, agent, payload);
      if (change === "none") {
        state.pending.delete(agent.id);
        continue;
      }
      const row: ObservationRow = {
        connection_id: connectionId,
        agent_id: agent.id,
        payload_json: payload,
        observed_at: observedAt,
      };
      if (change === "volatile") {
        state.pending.set(agent.id, row);
        continue;
      }
      state.pending.delete(agent.id);
      upserts.set(agent.id, row);
    }
    for (const agentId of state.persisted.keys()) {
      if (!seen.has(agentId)) deletes.push(agentId);
    }
    for (const agentId of deletes) state.pending.delete(agentId);
    if (upserts.size > 0 || deletes.length > 0) {
      const rows = [...state.pending.values(), ...upserts.values()];
      this.options.store.connections.syncObservations(connectionId, { upserts: rows, deleteAgentIds: deletes });
      for (const row of rows) state.persisted.set(row.agent_id, row.payload_json);
      for (const agentId of deletes) state.persisted.delete(agentId);
      state.pending.clear();
      this.cancelTimer(state);
      return;
    }
    if (state.pending.size > 0) this.scheduleTimer(connectionId, state);
    else this.cancelTimer(state);
  }

  persistAgent(connectionId: string, agent: NormalizedAgent, observedAt: string): void {
    if (!this.options.canWrite(connectionId)) return;
    const state = this.ensureHydrated(connectionId);
    const payload = JSON.stringify(agent);
    state.pending.delete(agent.id);
    if (state.pending.size === 0) this.cancelTimer(state);
    if (state.persisted.get(agent.id) === payload) return;
    const row: ObservationRow = {
      connection_id: connectionId,
      agent_id: agent.id,
      payload_json: payload,
      observed_at: observedAt,
    };
    this.options.store.connections.syncObservations(connectionId, { upserts: [row], deleteAgentIds: [] });
    state.persisted.set(agent.id, payload);
  }

  flush(connectionId: string): void {
    const state = this.states.get(connectionId);
    if (!state) return;
    this.cancelTimer(state);
    if (state.pending.size === 0) return;
    if (!this.options.canWrite(connectionId)) {
      state.pending.clear();
      return;
    }
    const rows = [...state.pending.values()];
    this.options.store.connections.syncObservations(connectionId, { upserts: rows, deleteAgentIds: [] });
    for (const row of rows) state.persisted.set(row.agent_id, row.payload_json);
    state.pending.clear();
  }

  reset(connectionId: string): void {
    this.flush(connectionId);
    const state = this.states.get(connectionId);
    if (state) {
      this.cancelTimer(state);
      state.pending.clear();
    }
    this.states.delete(connectionId);
  }

  private scheduleTimer(connectionId: string, state: ConnectionSyncState): void {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (!this.options.canFlushTimer(connectionId, state.watchGen)) {
        state.pending.clear();
        return;
      }
      this.flush(connectionId);
    }, this.options.flushMs);
    state.timer.unref?.();
  }

  private cancelTimer(state: ConnectionSyncState): void {
    if (!state.timer) return;
    clearTimeout(state.timer);
    state.timer = undefined;
  }

  private state(connectionId: string): ConnectionSyncState {
    let state = this.states.get(connectionId);
    if (!state) {
      state = { persisted: new Map(), hydrated: false, pending: new Map(), watchGen: -1 };
      this.states.set(connectionId, state);
    }
    return state;
  }

  private ensureHydrated(connectionId: string): ConnectionSyncState {
    const state = this.state(connectionId);
    if (!state.hydrated) {
      for (const row of this.options.store.connections.listObservations(connectionId)) {
        state.persisted.set(row.agent_id, row.payload_json);
      }
      state.hydrated = true;
    }
    return state;
  }
}