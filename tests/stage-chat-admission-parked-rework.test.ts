import type { PaseoClient } from "@getpaseo/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentDto } from "@shared/dto/collaboration.js";
import type { WorkflowConnectionState, WorkflowObservationPaseoPort } from "../server/domain/ports/paseo.js";
import type { FolioStore } from "../server/store/index.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { verifyParkedChatTurn } from "../server/domain/workflow/parked-chat-turn.js";
import { WorkflowObservations } from "../server/domain/workflow-observations.js";
import { normalizeAgent, type RawAgentSnapshot } from "../server/paseo/normalize.js";
import { OfficialSession } from "../server/paseo/official.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: Array<{ root: string; close: () => Promise<void> }> = [];
const owner = { kind: "human" as const, name: "Owner" };
const UUID_1 = "550e8400-e29b-41d4-a716-446655440001";
const timestamp = "2026-12-31T00:00:00.000Z";

afterEach(async () => {
  vi.restoreAllMocks();
  while (desks.length) {
    const item = desks.pop()!;
    await item.close();
    await cleanup(item.root);
  }
});

function rawAgent(turnId: string) {
  return {
    id: "agt_p",
    status: "running",
    activeTurn: { turnId, startedAt: timestamp },
    updatedAt: timestamp,
    pendingPermissions: [],
  };
}

function userEntry(seq: number, turnId: string, clientMessageId: string) {
  return { turnId, seqStart: seq, seqEnd: seq, item: { type: "user_message", text: "msg", clientMessageId } };
}

function assistantEntry(seq: number, turnId: string) {
  return { turnId, seqStart: seq, seqEnd: seq, item: { type: "assistant_message", text: "ok" } };
}

function page(agent: Record<string, unknown>, patch: Record<string, unknown>) {
  return {
    agentId: "agt_p",
    agent,
    epoch: "e1",
    hasNewer: false,
    hasOlder: false,
    gap: false,
    staleCursor: false,
    retirements: [],
    entries: [],
    ...patch,
  };
}

type RefetchOptions = { direction: string; cursor?: { epoch: string; seq: number } };

function pagedClient(pages: Array<Record<string, unknown>>) {
  let index = 0;
  const refetch = vi.fn(async (_options: RefetchOptions) => {
    const next = pages[index];
    index += 1;
    if (!next) throw new Error("unexpected timeline page request");
    return next;
  });
  const client = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoClient;
  return { client, refetch };
}

const connectedState: WorkflowConnectionState = { phase: "connected", ready: true, reason: null, retryAttempt: 0 };

function observationsFor(
  session: OfficialSession | null,
  overrides: Partial<WorkflowObservationPaseoPort> = {},
): WorkflowObservations {
  const port: WorkflowObservationPaseoPort = {
    knownSecrets: () => [],
    onWorkflowConnectionState: () => () => undefined,
    onAgentsUpdate: () => () => undefined,
    workflowConnectionState: () => connectedState,
    sampleWorkflowConnection: () => connectedState,
    acceptWorkflowObservation: () => undefined,
    wait: async () => ({ status: "idle", error: null, lastMessage: null }),
    inspectLive: async () => null,
    listAgentsLive: async () => [],
    matchPromptTurn: async () => null,
    openingPrompt: async () => session?.openingPrompt("agt_p", normalizeAgent(rawAgent("t_long") as unknown as RawAgentSnapshot)) ?? null,
    inspectClosedTurn: async () => ({ kind: "finished", lastMessage: null }),
    verifySettledTurnUsage: async () => ({ kind: "inconclusive" }),
    ...(session ? { parkedTurnHumanMessages: (_connectionId, snapshot) => session.parkedTurnHumanMessages(snapshot.id, snapshot) } : {}),
    ...overrides,
  };
  return new WorkflowObservations(port, () => undefined);
}

function proofStore(dispatched: readonly string[]): FolioStore {
  const ids = new Set(dispatched);
  return {
    collaboration: {
      hasCommentTurnDispatch: (_run: unknown, messageId?: string) => messageId !== undefined && ids.has(messageId),
    },
  } as unknown as FolioStore;
}

const runB = { id: "run_B", paseo_endpoint_generation: 0 } as StageRunRow;

describe("parked chat turn proof through official paginated reads", () => {
  it.each(["segment cursor", "provider marker"])("keeps the current pure @ parked across a %s even if the old segment reused its turn ID", async (boundary) => {
    const opener = "comment:cmt_current:stg_1";
    const agent = rawAgent("reused_turn");
    const marker = { turnId: null, seqStart: 12, seqEnd: 12, item: { type: "provider_switch" } };
    const segment = boundary === "segment cursor" ? { activeSegmentStartSeq: 12 } : {};
    const { client } = pagedClient([
      page(agent, { ...segment, hasOlder: true, startCursor: { epoch: "e1", seq: 14 }, entries: [assistantEntry(14, "reused_turn")] }),
      page(agent, { ...segment, hasNewer: true, entries: [
        userEntry(10, "reused_turn", "folio-chat:run_B:comment:cmt_old_work"),
        ...(boundary === "provider marker" ? [marker] : []), userEntry(13, "reused_turn", opener),
      ] }),
    ]);
    const observations = observationsFor(new OfficialSession(client));
    try {
      const snapshot = normalizeAgent(agent as unknown as RawAgentSnapshot);
      expect(await verifyParkedChatTurn(proofStore([opener]), observations, runB, snapshot, "c1", () => true)).toBe("notice");
    } finally {
      observations.close();
    }
  });

  it.each(["next turn", "idle"])("rejects a stale opener when the Agent becomes %s between pages", async (change) => {
    const first = rawAgent("t_long");
    const later = change === "idle" ? { ...first, status: "idle", activeTurn: null } : rawAgent("other_turn");
    const { client, refetch } = pagedClient([
      page(first, { hasOlder: true, startCursor: { epoch: "e1", seq: 33 }, entries: [assistantEntry(33, "t_long")] }),
      page(later, { hasNewer: true, entries: [userEntry(32, "t_long", "folio-chat:run_B:comment:cmt_work")] }),
    ]);
    const observations = observationsFor(new OfficialSession(client));
    try {
      const snapshot = normalizeAgent(first as unknown as RawAgentSnapshot);
      expect(await verifyParkedChatTurn(proofStore([]), observations, runB, snapshot, "c1", () => true)).toBe("unconfirmed");
      expect(refetch).toHaveBeenCalledTimes(2);
    } finally {
      observations.close();
    }
  });

  it("wakes a genuine long mixed turn whose opener and work_turn span multiple pages", async () => {
    const openerId = "comment:cmt_open:stg_1";
    const workId = "folio-chat:run_B:comment:cmt_work";
    const agentRaw = rawAgent("t_long");
    const snapshot = normalizeAgent(agentRaw as unknown as RawAgentSnapshot);
    const tail = page(agentRaw, {
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 35 },
      entries: Array.from({ length: 6 }, (_, i) => assistantEntry(35 + i, "t_long")),
    });
    const middle = page(agentRaw, {
      hasNewer: true,
      hasOlder: true,
      startCursor: { epoch: "e1", seq: 20 },
      entries: [
        ...Array.from({ length: 4 }, (_, i) => assistantEntry(20 + i, "t_long")),
        userEntry(24, "t_long", workId),
        ...Array.from({ length: 10 }, (_, i) => assistantEntry(25 + i, "t_long")),
      ],
    });
    const oldest = page(agentRaw, {
      hasNewer: true,
      hasOlder: false,
      startCursor: { epoch: "e1", seq: 1 },
      entries: [userEntry(1, "t_long", openerId), ...Array.from({ length: 18 }, (_, i) => assistantEntry(2 + i, "t_long"))],
    });
    const { client, refetch } = pagedClient([tail, middle, oldest]);
    const session = new OfficialSession(client);
    const openingPrompt = vi.fn(async () => {
      throw new Error("openingPrompt must not gate the authoritative turn proof");
    });
    expect(await new OfficialSession(pagedClient([tail]).client).openingPrompt("agt_p", snapshot)).toBeNull();
    const observations = observationsFor(session, { openingPrompt });
    try {
      const verdict = await verifyParkedChatTurn(
        proofStore([openerId]), observations, runB, snapshot, "c1", () => true,
      );
      expect(verdict).toBe("work");
      expect(openingPrompt).not.toHaveBeenCalled();
      expect(refetch.mock.calls.map(([options]) => options)).toEqual([
        { direction: "tail", limit: 32, wholeTurns: true },
        { direction: "before", cursor: { epoch: "e1", seq: 35 }, limit: 32, wholeTurns: true },
        { direction: "before", cursor: { epoch: "e1", seq: 20 }, limit: 32, wholeTurns: true },
      ]);
    } finally {
      observations.close();
    }
  });

  it("keeps a pure @ opener parked even when the same long turn spans multiple pages", async () => {
    const openerId = "comment:cmt_open:stg_1";
    const agentRaw = rawAgent("t_long");
    const snapshot = normalizeAgent(agentRaw as unknown as RawAgentSnapshot);
    const { client } = pagedClient([
      page(agentRaw, {
        hasOlder: true,
        startCursor: { epoch: "e1", seq: 35 },
        entries: Array.from({ length: 6 }, (_, i) => assistantEntry(35 + i, "t_long")),
      }),
      page(agentRaw, {
        hasNewer: true,
        hasOlder: true,
        startCursor: { epoch: "e1", seq: 20 },
        entries: Array.from({ length: 15 }, (_, i) => assistantEntry(20 + i, "t_long")),
      }),
      page(agentRaw, {
        hasNewer: true,
        hasOlder: false,
        startCursor: { epoch: "e1", seq: 1 },
        entries: [userEntry(1, "t_long", openerId), ...Array.from({ length: 18 }, (_, i) => assistantEntry(2 + i, "t_long"))],
      }),
    ]);
    const observations = observationsFor(new OfficialSession(client));
    try {
      const verdict = await verifyParkedChatTurn(
        proofStore([openerId]), observations, runB, snapshot, "c1", () => true,
      );
      expect(verdict).toBe("notice");
    } finally {
      observations.close();
    }
  });

  it("never wakes a reused run when a tail page opens with a foreign mid-turn message and the proven opener is its @ dispatch", async () => {
    const openerId = "comment:cmt_b:stg_b";
    const midId = "comment:cmt_mid:stg_a";
    const foreignWorkId = "folio-chat:run_A:comment:cmt_a";
    const agentRaw = rawAgent("t_mix");
    const snapshot = normalizeAgent(agentRaw as unknown as RawAgentSnapshot);
    const { client, refetch } = pagedClient([
      page(agentRaw, {
        hasOlder: true,
        startCursor: { epoch: "e1", seq: 10 },
        entries: [userEntry(10, "t_mix", midId), userEntry(11, "t_mix", foreignWorkId)],
      }),
      page(agentRaw, {
        hasNewer: true,
        hasOlder: false,
        startCursor: { epoch: "e1", seq: 5 },
        entries: [userEntry(5, "t_mix", openerId), assistantEntry(6, "t_mix")],
      }),
    ]);
    const observations = observationsFor(new OfficialSession(client));
    try {
      // The single-page opener of this tail would have been the foreign mid-turn comment.
      expect(await new OfficialSession(pagedClient([
        page(agentRaw, {
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 10 },
          entries: [userEntry(10, "t_mix", midId), userEntry(11, "t_mix", foreignWorkId)],
        }),
      ]).client).openingPrompt("agt_p", snapshot)).toEqual({ messageId: midId });
      const verdict = await verifyParkedChatTurn(
        proofStore([openerId]), observations, runB, snapshot, "c1", () => true,
      );
      expect(verdict).toBe("notice");
      expect(refetch).toHaveBeenCalledTimes(2);
    } finally {
      observations.close();
    }
  });

  it("keeps the legacy single-page opener fallback when the port lacks the bounded multi-page read", async () => {
    const store = proofStore(["comment:cmt_prior"]);
    const agentRaw = rawAgent("t_legacy");
    const snapshot = normalizeAgent(agentRaw as unknown as RawAgentSnapshot);
    const openingPrompt = vi.fn<WorkflowObservationPaseoPort["openingPrompt"]>()
      .mockResolvedValueOnce({ messageId: "direct-from-paseo" })
      .mockResolvedValueOnce({ messageId: "comment:cmt_prior" });
    const port = {
      knownSecrets: () => [],
      onWorkflowConnectionState: () => () => undefined,
      onAgentsUpdate: () => () => undefined,
      workflowConnectionState: () => connectedState,
      sampleWorkflowConnection: () => connectedState,
      acceptWorkflowObservation: () => undefined,
      wait: async () => ({ status: "idle", error: null, lastMessage: null }),
      inspectLive: async () => null,
      listAgentsLive: async () => [],
      matchPromptTurn: async () => null,
      openingPrompt,
      inspectClosedTurn: async () => ({ kind: "finished", lastMessage: null }),
      verifySettledTurnUsage: async () => ({ kind: "inconclusive" }),
    } satisfies WorkflowObservationPaseoPort;
    const observations = new WorkflowObservations(port, () => undefined);
    try {
      expect(await verifyParkedChatTurn(store, observations, runB, snapshot, "c1", () => true)).toBe("work");
      expect(await verifyParkedChatTurn(store, observations, runB, snapshot, "c1", () => true)).toBe("notice");
      expect(openingPrompt).toHaveBeenCalledTimes(2);
    } finally {
      observations.close();
    }
  });
});

async function setupChat() {
  const desk = await boot();
  desks.push(desk);
  const { store, engine, session, bridge } = desk;
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  const request = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, authed(auth, {
    method,
    body: data === undefined ? undefined : JSON.stringify(data),
  }));
  session.holdWaits = true;
  (session as unknown as { supportsNonAgentMessageQueue: () => boolean }).supportsNonAgentMessageQueue = () => true;
  await bridge.watch(connectionId);
  await bridge.drain();
  const { project } = await (await request("POST", "/api/projects", {
    name: "AdmitProj",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json();
  const { template } = await (await request("POST", "/api/templates", {
    name: "Admit Flow",
    catalogConnectionId: connectionId,
    stages: [{ name: "Build", kind: "agent", provider: "codex/gpt-5", autoAdvance: true }],
  })).json();
  const { task } = await (await request("POST", "/api/tasks", {
    projectId: project.id,
    title: "Admit Task",
    templateId: template.id,
  })).json();
  const taskId = task.id as string;
  bindTaskSnapshot(store, taskId, template.id);
  await engine.startWorkflow(taskId, owner);
  await bridge.drain();
  const run = () => store.runs.getStageRun(store.tasks.getTask(taskId)!.current_run_id!)!;
  const comments = async (): Promise<CommentDto[]> =>
    ((await (await request("GET", `/api/tasks/${taskId}`)).json()) as { comments: CommentDto[] }).comments;
  const postDirect = (runId: string, text: string) =>
    request("POST", `/api/tasks/${taskId}/runs/${runId}/messages`, { text, clientMessageId: UUID_1 });
  const postWorkTurn = (runId: string, submissionId: string) =>
    request("POST", `/api/tasks/${taskId}/comments`, {
      body: "continue the work",
      submissionId,
      stageChat: { expectedRunId: runId, mode: "work_turn" },
    });
  return { desk, store, session, taskId, run, comments, postDirect, postWorkTurn };
}

function autoRejectPark(store: FolioStore, runId: string): void {
  const now = new Date().toISOString();
  store.auth.revokeRunTokens(runId, now);
  store.runs.updateStageRun(runId, { status: "waiting_human", auto_reject_parked: 1, updated_at: now });
}

describe("auto-reject parked run admission", () => {
  it("rejects direct send and checked work_turn comments before any await or host call", async () => {
    const f = await setupChat();
    const r = f.run();
    autoRejectPark(f.store, r.id);
    const inspect = vi.spyOn(f.session, "refreshAgent");

    const direct = await f.postDirect(r.id, "must not enqueue");
    expect(direct.status).toBe(409);
    expect(((await direct.json()) as { error: { code: string } }).error.code).toBe("stage_chat.run_changed");

    const comment = await f.postWorkTurn(r.id, "sub_parked_pre");
    expect(comment.status).toBe(409);
    expect(((await comment.json()) as { error: { code: string } }).error.code).toBe("stage_chat.run_changed");

    await f.desk.bridge.drain();
    expect(inspect).not.toHaveBeenCalled();
    expect(f.session.sends).toEqual([]);
    expect(await f.comments()).toEqual([]);
  });

  it.each(["direct", "checked comment"] as const)(
    "rejects a run parked while inspectLive is in flight (%s route)", async (route) => {
      const f = await setupChat();
      const r = f.run();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const refresh = f.session.refreshAgent.bind(f.session);
      let gated = true;
      vi.spyOn(f.session, "refreshAgent").mockImplementation(async (id) => {
        if (gated && id === r.paseo_agent_id) {
          gated = false;
          entered.resolve();
          await release.promise;
        }
        return refresh(id);
      });

      const pending = route === "direct" ? f.postDirect(r.id, "raced direct") : f.postWorkTurn(r.id, "sub_parked_race");
      await entered.promise;
      autoRejectPark(f.store, r.id);
      release.resolve();
      const response = await pending;

      if (route === "direct") {
        expect(response.status).toBe(409);
        expect(((await response.json()) as { error: { code: string } }).error.code).toBe("stage_chat.run_changed");
        expect(f.session.sends).toEqual([]);
      } else {
        expect(response.status).toBe(201);
        await f.desk.bridge.drain();
        const saved = (await f.comments()).find((comment) => comment.notifications?.[0]?.delivery?.messageId?.includes(":comment:"));
        expect(saved?.notifications?.[0]).toMatchObject({ status: "skipped", reason: "target_changed" });
        expect(f.session.sends).toEqual([]);
      }
      expect(f.session.refreshCalls).toBeGreaterThan(0);
    },
  );
});
