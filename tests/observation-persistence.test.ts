import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "../shared/dto/connection.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const opened: Array<{ desk: OpenedFolio; root: string }> = [];
const bridges: PaseoBridge[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const bridge of bridges.splice(0)) await bridge.shutdown().catch(() => undefined);
  for (const item of opened.splice(0)) {
    await item.desk.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
  vi.restoreAllMocks();
});

async function openDesk(agents: NormalizedAgent[], flushMs = 50) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-observation-sync-"));
  const session = new FakeSession();
  session.agents = agents;
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") },
    { opener: () => session, waitTimeoutMs: 30, observationFlushMs: flushMs },
  );
  opened.push({ desk, root });
  const connectionId = catalogConnectionFor(desk.store);
  return { desk, root, session, connectionId };
}

type DbCounts = { select: number; insert: number; update: number; delete: number; commits: number };

function dbCounts(desk: OpenedFolio): DbCounts {
  const snapshot = desk.store.observability.registry.snapshot();
  const query = (op: string) => snapshot["folio_db_queries_total"]?.series.find((entry) => entry.labels.op === op)?.value ?? 0;
  const commits = snapshot["folio_db_transactions_total"]?.series.find((entry) => entry.labels.outcome === "commit")?.value ?? 0;
  return { select: query("select"), insert: query("insert"), update: query("update"), delete: query("delete"), commits };
}

function deltas(before: DbCounts, after: DbCounts): { insert: number; delete: number; commits: number } {
  return {
    insert: after.insert - before.insert,
    delete: after.delete - before.delete,
    commits: after.commits - before.commits,
  };
}

function storedAgent(desk: OpenedFolio, connectionId: string, agentId: string): NormalizedAgent {
  const row = desk.store.connections.getObservation(connectionId, agentId);
  if (!row) throw new Error(`missing observation ${agentId}`);
  return JSON.parse(row.payload_json) as NormalizedAgent;
}

function usage(inputTokens: number): NormalizedAgent["lastUsage"] {
  return {
    inputTokens,
    cachedInputTokens: null,
    outputTokens: null,
    totalCostUsd: null,
    contextWindowUsedTokens: null,
    contextWindowMaxTokens: null,
  };
}

it("writes only new, removed, or critically changed agents and skips no-op snapshots", async () => {
  const f = await openDesk([
    sampleAgent({ id: "agent_a" }),
    sampleAgent({ id: "agent_b" }),
    sampleAgent({ id: "agent_c" }),
  ]);
  const replace = vi.spyOn(f.desk.store.connections, "replaceObservations");
  await f.desk.bridge.watch(f.connectionId);
  expect(f.desk.store.connections.listObservations(f.connectionId)).toHaveLength(3);
  const initialA = f.desk.store.connections.getObservation(f.connectionId, "agent_a");
  const initialB = f.desk.store.connections.getObservation(f.connectionId, "agent_b");

  let before = dbCounts(f.desk);
  f.session.emitAgents();
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });

  const listenerStates: string[] = [];
  const off = f.desk.bridge.onAgentsUpdate((_connectionId, agents) => {
    const row = f.desk.store.connections.getObservation(f.connectionId, "agent_b");
    listenerStates.push(`${agents.find((agent) => agent.id === "agent_b")?.status}:${row ? (JSON.parse(row.payload_json) as NormalizedAgent).status : "missing"}`);
  });
  const b = f.session.agents.find((agent) => agent.id === "agent_b")!;
  b.status = "running";
  b.activeTurn = { turnId: "turn-1", startedAt: null };
  before = dbCounts(f.desk);
  f.session.emitAgents();
  expect(listenerStates).toEqual(["running:running"]);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_a")).toEqual(initialA);
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_c")).toBeTruthy();
  expect(storedAgent(f.desk, f.connectionId, "agent_b").status).toBe("running");
  expect(storedAgent(f.desk, f.connectionId, "agent_b").activeTurn?.turnId).toBe("turn-1");
  expect(initialB?.observed_at).toBeTruthy();

  f.session.agents = f.session.agents.filter((agent) => agent.id !== "agent_c");
  before = dbCounts(f.desk);
  f.session.emitAgents();
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 1, commits: 1 });
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_c")).toBeNull();
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_a")).toEqual(initialA);

  f.session.agents = [];
  before = dbCounts(f.desk);
  f.session.emitAgents();
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 2, commits: 1 });
  expect(f.desk.store.connections.listObservations(f.connectionId)).toEqual([]);

  expect(replace).not.toHaveBeenCalled();
  off();
});

it("coalesces usage/timestamp churn within a fixed window and keeps listeners instant", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" }), sampleAgent({ id: "agent_b" })], 50);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const seen: Array<number | null> = [];
  const off = f.desk.bridge.onAgentsUpdate((_connectionId, agents) => {
    seen.push(agents.find((agent) => agent.id === "agent_a")?.lastUsage?.inputTokens ?? null);
  });
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;
  const before = dbCounts(f.desk);

  a.lastUsage = usage(10);
  a.updatedAt = "2026-11-22T00:00:01.000Z";
  f.session.emitAgents();
  expect(seen).toEqual([10]);
  expect(f.desk.bridge.viewOne(f.connectionId).agents.find((agent) => agent.id === "agent_a")?.lastUsage?.inputTokens).toBe(10);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage).toBeUndefined();

  a.lastUsage = usage(20);
  f.session.emitAgents();
  await vi.advanceTimersByTimeAsync(30);
  a.lastUsage = usage(30);
  f.session.emitAgents();
  expect(seen).toEqual([10, 20, 30]);
  await vi.advanceTimersByTimeAsync(19);
  expect(dbCounts(f.desk).insert).toBe(before.insert);
  await vi.advanceTimersByTimeAsync(1);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage?.inputTokens).toBe(30);
  await vi.advanceTimersByTimeAsync(200);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  off();
});

it("commits critical fields immediately and flushes pending usage rows in the same transaction", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" }), sampleAgent({ id: "agent_b" })], 500);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;
  const b = f.session.agents.find((agent) => agent.id === "agent_b")!;
  const before = dbCounts(f.desk);

  a.lastUsage = usage(7);
  f.session.emitAgents();
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage).toBeUndefined();

  const observed: string[] = [];
  const off = f.desk.bridge.onAgentsUpdate((_connectionId, agents) => {
    const storedA = storedAgent(f.desk, f.connectionId, "agent_a");
    const storedB = storedAgent(f.desk, f.connectionId, "agent_b");
    observed.push(`${storedA.lastUsage?.inputTokens}:${storedB.pendingPermissions.length}:${agents.find((agent) => agent.id === "agent_b")?.pendingPermissions.length}`);
  });
  b.pendingPermissions = [{ id: "perm_1", name: "Bash", kind: "exec", title: "Run ls", description: "ls" }];
  f.session.emitAgents();
  expect(observed).toEqual(["7:1:1"]);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 2, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_b").pendingPermissions).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 2, delete: 0, commits: 1 });
  off();
});

it("persists inspect and workflow observations for one agent without rewriting the rest", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" }), sampleAgent({ id: "agent_b" })]);
  await f.desk.bridge.watch(f.connectionId);
  const initialA = f.desk.store.connections.getObservation(f.connectionId, "agent_a");
  const initialB = f.desk.store.connections.getObservation(f.connectionId, "agent_b");

  let before = dbCounts(f.desk);
  const observed = await f.desk.bridge.inspect(f.connectionId, "agent_b");
  expect(observed?.status).toBe("idle");
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });

  const sessionB = f.session.agents.find((agent) => agent.id === "agent_b")!;
  sessionB.status = "error";
  sessionB.lastError = "boom";
  sessionB.updatedAt = "2026-11-22T00:00:02.000Z";
  before = dbCounts(f.desk);
  const refreshed = await f.desk.bridge.inspect(f.connectionId, "agent_b");
  expect(refreshed).toMatchObject({ id: "agent_b", status: "error", lastError: "boom" });
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_a")).toEqual(initialA);
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_b")?.observed_at).not.toBe(initialB?.observed_at);

  before = dbCounts(f.desk);
  f.desk.bridge.acceptWorkflowObservation(f.connectionId, {
    ...sessionB,
    status: "idle",
    attentionReason: "finished",
    requiresAttention: true,
    updatedAt: "2026-11-22T00:00:03.000Z",
  });
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_b")).toMatchObject({ status: "idle", attentionReason: "finished", requiresAttention: true });
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_a")).toEqual(initialA);

  before = dbCounts(f.desk);
  f.desk.bridge.acceptWorkflowObservation(f.connectionId, {
    ...sessionB,
    status: "idle",
    attentionReason: "finished",
    requiresAttention: true,
    updatedAt: "2026-11-22T00:00:03.000Z",
  });
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
});

it("redacts once per batch and still redacts stored secrets on read paths", async () => {
  const f = await openDesk([
    sampleAgent({ id: "agent_a" }),
    sampleAgent({
      id: "agent_b",
      lastError: "failed for late-secret-value",
      pendingPermissions: [{ id: "perm_1", name: "late-secret-value", kind: "exec", title: "use late-secret-value", description: null }],
    }),
  ]);
  f.desk.secrets.set(f.connectionId, "early-secret-value");
  await f.desk.bridge.watch(f.connectionId);
  const secretB = f.session.agents.find((agent) => agent.id === "agent_b")!;
  secretB.lastError = "failed for early-secret-value";
  const allValues = vi.spyOn(f.desk.secrets, "allValues");
  f.session.emitAgents();
  expect(allValues).toHaveBeenCalledTimes(1);
  expect(f.desk.store.connections.getObservation(f.connectionId, "agent_b")?.payload_json).not.toContain("early-secret-value");
  allValues.mockClear();

  f.desk.secrets.set(f.connectionId, "late-secret-value");
  const view = f.desk.bridge.viewOne(f.connectionId).agents.find((agent) => agent.id === "agent_b");
  expect(view?.pendingPermissions[0]?.name).not.toContain("late-secret-value");
  expect(view?.lastError ?? "").not.toContain("late-secret-value");
  const offlineBridge = new PaseoBridge(f.desk.store, f.desk.secrets, () => f.session);
  bridges.push(offlineBridge);
  const offline = await offlineBridge.inspect(f.connectionId, "agent_b");
  expect(offline?.pendingPermissions[0]?.name).not.toContain("late-secret-value");
});

it("flushes pending usage rows on disconnect and unwatch, and stops reading stored rows while live", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" })], 50);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;
  const listObservations = vi.spyOn(f.desk.store.connections, "listObservations");
  listObservations.mockClear();
  expect(f.desk.bridge.viewOne(f.connectionId).agents[0]?.id).toBe("agent_a");
  expect(listObservations).not.toHaveBeenCalled();

  let before = dbCounts(f.desk);
  a.lastUsage = usage(4);
  f.session.emitAgents();
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage).toBeUndefined();
  f.session.state = { status: "disconnected", reason: "socket closed" };
  await f.desk.bridge.pollOnce(f.connectionId);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage?.inputTokens).toBe(4);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });

  f.session.state = { status: "connected" };
  await f.desk.bridge.pollOnce(f.connectionId);
  before = dbCounts(f.desk);
  a.lastUsage = usage(5);
  a.updatedAt = "2026-11-22T00:00:09.000Z";
  f.session.emitAgents();
  await f.desk.bridge.unwatch(f.connectionId);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage?.inputTokens).toBe(5);

  listObservations.mockClear();
  const offline = f.desk.bridge.viewOne(f.connectionId);
  expect(offline.agents[0]?.id).toBe("agent_a");
  expect(offline.agents[0]?.lastUsage?.inputTokens).toBe(5);
  expect(listObservations).toHaveBeenCalledTimes(1);
});

it("flushes pending rows before shutdown", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" })], 1_000);
  await f.desk.bridge.watch(f.connectionId);
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;
  const before = dbCounts(f.desk);
  a.lastUsage = usage(8);
  a.updatedAt = "2026-11-22T00:00:05.000Z";
  f.session.emitAgents();
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage).toBeUndefined();
  await f.desk.bridge.shutdown();
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_a").lastUsage?.inputTokens).toBe(8);
});

it("collapses high-frequency churn across many agents into a single row write", async () => {
  const agents = Array.from({ length: 40 }, (_, index) => sampleAgent({ id: `agent_${index}` }));
  const f = await openDesk(agents, 50);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const active = f.session.agents[0]!;
  const before = dbCounts(f.desk);
  for (let tick = 1; tick <= 100; tick += 1) {
    active.lastUsage = usage(tick);
    active.updatedAt = `2026-11-22T00:00:${String(tick % 60).padStart(2, "0")}.000Z`;
    f.session.emitAgents();
  }
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
  await vi.advanceTimersByTimeAsync(50);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 1, delete: 0, commits: 1 });
  expect(storedAgent(f.desk, f.connectionId, "agent_0").lastUsage?.inputTokens).toBe(100);
});

it("restores agent snapshots and the newest observedAt after restart without rewriting unchanged rows", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" }), sampleAgent({ id: "agent_b" })], 50);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;
  const b = f.session.agents.find((agent) => agent.id === "agent_b")!;
  await vi.advanceTimersByTimeAsync(1_000);
  a.lastUsage = usage(1);
  a.updatedAt = "2026-11-22T00:00:10.000Z";
  f.session.emitAgents();
  await vi.advanceTimersByTimeAsync(50);
  await vi.advanceTimersByTimeAsync(1_000);
  b.status = "running";
  b.activeTurn = { turnId: "turn-restart", startedAt: null };
  f.session.emitAgents();
  const rows = f.desk.store.connections.listObservations(f.connectionId);
  const newest = rows.map((row) => row.observed_at).sort().at(-1)!;
  expect(new Set(rows.map((row) => row.observed_at)).size).toBe(2);
  await f.desk.bridge.shutdown();

  const offline = new PaseoBridge(f.desk.store, f.desk.secrets, () => f.session, { observationFlushMs: 50 });
  bridges.push(offline);
  const offlineView = offline.viewOne(f.connectionId);
  expect(offlineView.observedAt).toBe(newest);
  expect(offlineView.agents.map((agent) => agent.id).sort()).toEqual(["agent_a", "agent_b"]);

  const before = dbCounts(f.desk);
  await offline.watch(f.connectionId);
  expect(deltas(before, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
  expect(offline.viewOne(f.connectionId).observedAt).toBe(newest);
  expect(offline.viewOne(f.connectionId).agents.find((agent) => agent.id === "agent_b")?.status).toBe("running");
});

it("drops pending rows and cancels timers when retargeting or deleting a connection", async () => {
  const f = await openDesk([sampleAgent({ id: "agent_a" })], 50);
  vi.useFakeTimers();
  await f.desk.bridge.watch(f.connectionId);
  const auth = await login(f.desk.app, fixturePassphrase(f.desk.store));
  const a = f.session.agents.find((agent) => agent.id === "agent_a")!;

  a.lastUsage = usage(2);
  a.updatedAt = "2026-11-22T00:00:20.000Z";
  f.session.emitAgents();
  const patched = await f.desk.app.request(`http://localhost/api/connections/${f.connectionId}`, authed(auth, {
    method: "PATCH",
    body: JSON.stringify({ url: "ws://127.0.0.1:7001/ws" }),
  }));
  expect(patched.status).toBe(200);
  expect(f.desk.store.connections.getConnection(f.connectionId)?.endpoint_generation).toBe(1);
  expect(f.desk.store.connections.listObservations(f.connectionId)).toEqual([]);
  const afterPatch = dbCounts(f.desk);
  await vi.advanceTimersByTimeAsync(100);
  expect(deltas(afterPatch, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
  expect(f.desk.store.connections.listObservations(f.connectionId)).toEqual([]);

  await f.desk.bridge.watch(f.connectionId);
  a.lastUsage = usage(3);
  a.updatedAt = "2026-11-22T00:00:21.000Z";
  f.session.emitAgents();
  const deleted = await f.desk.app.request(`http://localhost/api/connections/${f.connectionId}`, authed(auth, { method: "DELETE" }));
  expect(deleted.status).toBe(200);
  expect(f.desk.store.connections.getConnection(f.connectionId)).toBeNull();
  expect(f.desk.store.connections.listObservations(f.connectionId)).toEqual([]);
  const afterDelete = dbCounts(f.desk);
  await vi.advanceTimersByTimeAsync(100);
  expect(deltas(afterDelete, dbCounts(f.desk))).toEqual({ insert: 0, delete: 0, commits: 0 });
});