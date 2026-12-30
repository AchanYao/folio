import { afterEach, describe, expect, it, vi } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { WorkflowObservations } from "../server/domain/workflow-observations.js";
import { createPaseoTestEngine } from "./execution-engine-fixture.js";
import { isTempWorktreePath } from "../server/domain/ports/paseo-helpers.js";
import type {
  CommentNotificationPaseoPort,
  DispatchPaseoPort,
  PaseoPort,
  SetupHistoryPaseoPort,
  SetupTaskPaseoPort,
  WorkflowArchivePaseoPort,
  WorkflowConnectionState,
  WorkflowObservation,
  WorkflowObservationPaseoPort,
  WorkflowPaseoPort,
} from "../server/domain/ports/paseo.js";

type Covers<T> = PaseoPort extends T ? true : never;
type PortCoversNarrowSlices = Covers<CommentNotificationPaseoPort>
  & Covers<DispatchPaseoPort>
  & Covers<SetupHistoryPaseoPort>
  & Covers<SetupTaskPaseoPort>
  & Covers<WorkflowArchivePaseoPort>
  & Covers<WorkflowObservationPaseoPort>
  & Covers<WorkflowPaseoPort>;

const idle: WorkflowConnectionState = { phase: "idle", ready: false, reason: null, retryAttempt: 0 };

function observationPort(ready = false): WorkflowObservationPaseoPort & {
  emit: (connectionId: string, state: WorkflowConnectionState) => void;
  inspects: number;
  hold: Promise<null>;
  release: () => void;
} {
  let emit: (connectionId: string, state: WorkflowConnectionState) => void = () => undefined;
  const { promise: hold, resolve } = Promise.withResolvers<null>();
  const port: WorkflowObservationPaseoPort & {
    emit: (connectionId: string, state: WorkflowConnectionState) => void;
    inspects: number;
    hold: Promise<null>;
    release: () => void;
  } = {
    inspects: 0,
    hold,
    release: () => resolve(null),
    emit: (connectionId, state) => emit(connectionId, state),
    knownSecrets: () => ["sekret"],
    onWorkflowConnectionState: (listener) => {
      emit = listener;
      return () => undefined;
    },
    onAgentsUpdate: () => () => undefined,
    workflowConnectionState: () => idle,
    sampleWorkflowConnection: () => ({ phase: ready ? "connected" : "idle", ready, reason: null, retryAttempt: 0 }),
    acceptWorkflowObservation: () => undefined,
    wait: async () => ({ status: "idle", error: null, lastMessage: null }),
    inspectLive: async () => {
      port.inspects += 1;
      return port.hold;
    },
    listAgentsLive: async () => [],
    matchPromptTurn: async () => null,
    openingPrompt: async () => null,
    inspectClosedTurn: async () => ({ kind: "finished", lastMessage: null }),
    verifySettledTurnUsage: async () => ({ kind: "inconclusive" }),
  };
  return port;
}

function workflowPort(): WorkflowPaseoPort {
  const observed = observationPort();
  return {
    ...observed,
    isLive: () => false,
    listCatalog: async () => ({ providers: [], workspaces: [] }),
    track: () => undefined,
    cachedAgent: () => null,
    cachedAgents: () => [],
    inspect: async () => null,
    markAgentArchived: () => undefined,
    archiveAgent: async () => ({ archivedAt: "2026-12-15T00:00:00.000Z" }),
    archiveWorkspace: async () => ({ workspaceId: "ws", archivedAt: null, error: null }),
    listAgentsForWorkspaceArchive: async () => [],
    inspectCreation: async () => ({ supported: false }),
    listArchivedAgents: async () => [],
    createAgent: async () => ({ agentId: "agt", title: null, status: "idle", workspaceId: null, cwd: null, endpointGeneration: 0 }),
    send: async () => undefined,
    switchAgentModel: async () => undefined,
    providerSwitching: () => null,
    switchAgentProvider: async () => ({ accepted: false, reason: "unused", agent: null }),
    liveServerId: () => null,
    updateAgentLabels: async () => undefined,
  };
}

describe("domain Paseo port", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a port double in place of the Paseo adapter", async () => {
    const covers: PortCoversNarrowSlices = true;
    expect(covers).toBe(true);
    const store = new FolioStore(":memory:");
    try {
      const engine = createPaseoTestEngine(store, workflowPort(), "http://127.0.0.1:9");
      await engine.start();
      await engine.close();
    } finally {
      store.close();
    }
  });

  it("bumps the connection generation only when the link actually changes", () => {
    const port = observationPort(true);
    const events: WorkflowObservation[] = [];
    const observations = new WorkflowObservations(port, (event) => {
      events.push(event);
    });
    const connected = { phase: "connected", ready: true, reason: null, retryAttempt: 0 };
    port.emit("c1", connected);
    port.emit("c1", connected);
    expect(observations.connectionGeneration("c1")).toBe(1);
    expect(observations.currentConnection("c1", 1)).toBe(true);
    port.emit("c1", { phase: "disconnected", ready: false, reason: "gone", retryAttempt: 1 });
    expect(observations.connectionGeneration("c1")).toBe(2);
    expect(observations.currentConnection("c1", 1)).toBe(false);
    expect(observations.currentConnection("c1", 2)).toBe(true);
    expect(events.filter((event) => event.kind === "connection")).toHaveLength(2);
    observations.close();
  });

  it("dedupes an in-flight verification for the same target", async () => {
    const port = observationPort(true);
    const observations = new WorkflowObservations(port, () => undefined);
    const target = { runId: "run", connectionId: "c1", agentId: "agt", candidateIndex: 0, turnGeneration: 1 };
    const first = observations.verify(target);
    await expect(observations.verify(target)).resolves.toBe("deduped");
    expect(port.inspects).toBe(1);
    port.release();
    await expect(first).resolves.toBe("started");
    observations.close();
  });

  it("classifies command failures without treating a missing reply as rejection", async () => {
    const port = observationPort();
    const observations = new WorkflowObservations(port, () => undefined);
    await expect(observations.command(async () => 7)).resolves.toEqual({ kind: "accepted", value: 7 });
    const notSent = await observations.command(async () => {
      throw Object.assign(new Error("sekret was not sent"), { code: "not_live" });
    });
    expect(notSent.kind).toBe("not_sent");
    if (notSent.kind !== "accepted") {
      expect(notSent.reason).toContain("[REDACTED]");
      expect(notSent.reason).not.toContain("sekret");
    }
    await expect(observations.command(async () => {
      throw Object.assign(new Error("lost"), { outcome: "unknown" });
    })).resolves.toMatchObject({ kind: "unknown" });
    await expect(observations.command(async () => {
      throw Object.assign(new Error("no"), { name: "DaemonRpcError" });
    })).resolves.toMatchObject({ kind: "rejected" });
    observations.close();
  });

  it("backs off observation retries and drops a timer that is cleared", async () => {
    vi.useFakeTimers();
    const port = observationPort();
    const events: WorkflowObservation[] = [];
    const observations = new WorkflowObservations(port, (event) => {
      events.push(event);
    });
    observations.retry("run", 25);
    observations.retry("run", 25);
    await vi.advanceTimersByTimeAsync(24);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([{ kind: "retry", runId: "run" }]);
    observations.retry("run", 25);
    await vi.advanceTimersByTimeAsync(49);
    expect(events).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([{ kind: "retry", runId: "run" }, { kind: "retry", runId: "run" }]);
    observations.retry("run", 25);
    observations.clearRetry("run");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(2);
    observations.close();
  });

  it("refuses a verification while the sampled connection is not ready", async () => {
    const port = observationPort(false);
    const observations = new WorkflowObservations(port, () => undefined);
    await expect(observations.verify({
      runId: "run", connectionId: "c1", agentId: "agt", candidateIndex: 0, turnGeneration: 0,
    })).resolves.toBe("not_ready");
    expect(port.inspects).toBe(0);
    observations.close();
  });

  it("recognizes temporary worktree paths after the helper left the adapter", () => {
    expect(isTempWorktreePath("/work/app/.paseo/worktrees/tmp")).toBe(true);
    expect(isTempWorktreePath("C:\\repo\\.git\\worktrees\\feature")).toBe(true);
    expect(isTempWorktreePath("/work/app")).toBe(false);
  });
});
