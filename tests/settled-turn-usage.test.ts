import { describe, expect, it } from "vitest";
import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { normalizeAgent, type RawAgentSnapshot } from "../server/paseo/normalize.js";
import { verifySettledTurnUsage } from "../server/paseo/settled-turn-usage.js";
import type { SettledTurnIdentity } from "../server/domain/ports/paseo.js";

const AGENT_ID = "agt_proof";
const UPDATED_AT = "2026-12-27T00:00:00.000Z";
const USAGE: AgentUsageDto = {
  inputTokens: 100,
  cachedInputTokens: 24,
  outputTokens: 8,
  totalCostUsd: 0.5,
  contextWindowUsedTokens: 16,
  contextWindowMaxTokens: 100,
};

type TestEntry = {
  provider: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges: Array<{ startSeq: number; endSeq: number }>;
  collapsed: Array<"identity">;
  turnId?: string;
  item: { type?: unknown; clientMessageId?: unknown; [key: string]: unknown };
};

type TestPage = {
  agentId: string;
  agent: RawAgentSnapshot | null;
  entries: ReadonlyArray<TestEntry>;
  hasOlder?: boolean;
  hasNewer?: boolean;
  gap?: boolean;
  staleCursor?: boolean;
  error?: string | null;
  retirements?: ReadonlyArray<{ seq: number; retireFromSeq: number }>;
  activeSegmentStartSeq?: number;
};

function rawAgent(patch: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    id: AGENT_ID,
    provider: "omp",
    cwd: "/repo",
    model: "test/model",
    updatedAt: UPDATED_AT,
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    lastError: null,
    persistence: { sessionId: "session-proof" },
    lastUsage: { ...USAGE },
    ...patch,
  };
}

function snapshot(patch: Partial<NormalizedAgent> = {}): NormalizedAgent {
  return { ...normalizeAgent(rawAgent()), ...patch };
}

function timelineEntry(
  type: string,
  seq: number,
  turnId?: string,
  itemPatch: Record<string, unknown> = {},
): TestEntry {
  return {
    provider: "omp",
    timestamp: UPDATED_AT,
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: ["identity"],
    ...(turnId === undefined ? {} : { turnId }),
    item: { type, ...itemPatch },
  };
}

function user(seq: number, turnId?: string, clientMessageId?: string): TestEntry {
  return timelineEntry(
    "user_message",
    seq,
    turnId,
    clientMessageId === undefined ? {} : { clientMessageId },
  );
}

function assistant(seq: number, turnId?: string): TestEntry {
  return timelineEntry("assistant_message", seq, turnId);
}

function rawPage(
  raw: RawAgentSnapshot | null,
  entries: ReadonlyArray<TestEntry>,
  patch: Partial<TestPage> = {},
): TestPage {
  return {
    agentId: AGENT_ID,
    agent: raw,
    entries,
    hasOlder: false,
    hasNewer: false,
    gap: false,
    staleCursor: false,
    error: null,
    ...patch,
  };
}

function timelineFor(page: TestPage) {
  const requests: unknown[] = [];
  const timeline = {
    refetch: async (request: { direction: "tail"; limit: number; wholeTurns: boolean }) => {
      requests.push(request);
      return page;
    },
  };
  return { timeline, requests };
}

const targetTail = () => [user(1, "turn-1", "msg-1"), assistant(2, "turn-1")];

describe("settled turn usage proof", () => {
  it("verifies a normalized tail with the locked tail request and snapshot comparison", async () => {
    const raw = rawAgent({
      pendingPermissions: [{ id: "perm_1", name: "shell" }],
      lastUsage: {
        inputTokens: 100,
        cachedInputTokens: -4,
        outputTokens: 8,
        totalCostUsd: 0.5,
        contextWindowUsedTokens: 16,
        contextWindowMaxTokens: 100,
      },
      usageScopeKey: "  scope-a  ",
      lastUserMessageAt: UPDATED_AT,
      nextTurnPending: false,
    });
    const settled = normalizeAgent(raw);
    expect(settled.usageScopeKey).toBe("scope-a");
    expect(settled.pendingPermissions).toHaveLength(1);
    expect(settled.pendingPermissions[0]).toMatchObject({
      id: "perm_1",
      name: "shell",
      kind: "other",
      title: null,
      description: null,
      provider: "omp",
    });
    expect(settled.pendingPermissions[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(settled.lastUsage).toMatchObject({ inputTokens: 100, cachedInputTokens: null });
    const entries = [
      user(1, "turn-0", "msg-0"),
      assistant(2, "turn-0"),
      user(3, "turn-1", "msg-1"),
      assistant(4, "turn-1"),
    ];
    const { timeline, requests } = timelineFor(rawPage(raw, entries));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "verified" });
    expect(requests).toEqual([{ direction: "tail", limit: 32, wholeTurns: true }]);
  });

  it.each(["idle", "closed"] as const)("verifies a %s snapshot with no active turn", async (status) => {
    const raw = rawAgent({ status });
    const settled = normalizeAgent(raw);
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "verified" });
  });

  it("verifies a running snapshot only when the active turn is the exact target turn", async () => {
    const raw = rawAgent({
      status: "running",
      activeTurn: { turnId: "turn-1", startedAt: UPDATED_AT },
    });
    const settled = normalizeAgent(raw);
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "verified" });
  });

  it("verifies a reuse_message tail only when the contiguous opener carries the exact clientMessageId", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const entries = [
      user(1, "turn-prev", "previous-prompt"),
      assistant(2, "turn-prev"),
      user(3, "turn-reuse", "reuse:run_1:nonce"),
      assistant(4, "turn-reuse"),
    ];
    const { timeline } = timelineFor(rawPage(raw, entries));
    const identity: SettledTurnIdentity = {
      kind: "reuse_message",
      messageId: "reuse:run_1:nonce",
      previousTurnId: "turn-prev",
    };
    await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "verified" });

    const { timeline: nullPrevious } = timelineFor(rawPage(raw, entries));
    await expect(verifySettledTurnUsage(nullPrevious, AGENT_ID, settled, { ...identity, previousTurnId: null }))
      .resolves.toEqual({ kind: "verified" });
  });

  it("requires a locked turn ID to verify a running snapshot even with a matching opener", async () => {
    const raw = rawAgent({
      status: "running",
      activeTurn: { turnId: "turn-reuse", startedAt: UPDATED_AT },
    });
    const settled = normalizeAgent(raw);
    const entries = [
      user(1, "turn-reuse", "reuse:run_1:nonce"),
      assistant(2, "turn-reuse"),
    ];
    const { timeline } = timelineFor(rawPage(raw, entries));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, {
        kind: "reuse_message",
        messageId: "reuse:run_1:nonce",
        previousTurnId: null,
      }),
    ).resolves.toEqual({ kind: "inconclusive" });
  });

  it.each([undefined, 0])("verifies a single initial turn (segment start %s)", async (segmentStart) => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const entries = [user(1, "turn-only", "initial-prompt"), assistant(2, "turn-only")];
    const { timeline } = timelineFor(rawPage(raw, entries, {
      ...(segmentStart === undefined ? {} : { activeSegmentStartSeq: segmentStart }),
    }));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "single_initial_turn" }),
    ).resolves.toEqual({ kind: "verified" });
  });

  it("skips lastUserMessageAt comparison when the snapshot does not carry it", async () => {
    const raw = rawAgent({ lastUserMessageAt: UPDATED_AT });
    const settled = normalizeAgent(rawAgent());
    expect(Object.prototype.hasOwnProperty.call(settled, "lastUserMessageAt")).toBe(false);
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "verified" });
  });

  it("forwards optional lastUserMessageAt and nextTurnPending only when present", () => {
    const absent = normalizeAgent(rawAgent());
    expect(Object.prototype.hasOwnProperty.call(absent, "lastUserMessageAt")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(absent, "nextTurnPending")).toBe(false);

    const present = normalizeAgent(rawAgent({ lastUserMessageAt: null, nextTurnPending: false }));
    expect(Object.prototype.hasOwnProperty.call(present, "lastUserMessageAt")).toBe(true);
    expect(present.lastUserMessageAt).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(present, "nextTurnPending")).toBe(true);
    expect(present.nextTurnPending).toBe(false);
  });
});

describe("settled turn usage invalidation", () => {
  it("invalidates when the proven tail belongs to a later turn", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const entries = [
      user(1, "turn-1", "msg-1"),
      assistant(2, "turn-1"),
      user(3, "turn-2", "msg-2"),
      assistant(4, "turn-2"),
    ];
    const { timeline } = timelineFor(rawPage(raw, entries));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "invalidated" });
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, {
        kind: "reuse_message",
        messageId: "msg-1",
        previousTurnId: null,
      }),
    ).resolves.toEqual({ kind: "invalidated" });
  });

  it("invalidates an archived raw agent", async () => {
    const raw = rawAgent({ archivedAt: "2026-12-27T00:01:00.000Z" });
    const settled = normalizeAgent(raw);
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "turn", turnId: "turn-1" }),
    ).resolves.toEqual({ kind: "invalidated" });
  });

  it("immediately invalidates wrong active turns and pending next turns", async () => {
    const { timeline, requests } = timelineFor(rawPage(rawAgent(), targetTail()));
    const identity: SettledTurnIdentity = { kind: "turn", turnId: "turn-1" };

    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, snapshot({
        activeTurn: { turnId: "turn-1", startedAt: null },
      }), identity),
    ).resolves.toEqual({ kind: "invalidated" });
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, snapshot({
        status: "running",
        activeTurn: { turnId: "turn-2", startedAt: null },
      }), identity),
    ).resolves.toEqual({ kind: "invalidated" });
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, snapshot({ nextTurnPending: true }), identity),
    ).resolves.toEqual({ kind: "invalidated" });
    expect(requests).toHaveLength(0);
  });

  it("invalidates reuse_message when the target turn is the previous turn", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const entries = [user(1, "turn-prev", "reuse:run_1:nonce"), assistant(2, "turn-prev")];
    const { timeline } = timelineFor(rawPage(raw, entries));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, {
        kind: "reuse_message",
        messageId: "reuse:run_1:nonce",
        previousTurnId: "turn-prev",
      }),
    ).resolves.toEqual({ kind: "invalidated" });
  });

  it("invalidates reuse_message when a contiguous tail opener proves a different prompt", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const entries = [
      user(1, "turn-prev", "previous-prompt"),
      assistant(2, "turn-prev"),
      user(3, "turn-other", "other-prompt"),
      assistant(4, "turn-other"),
    ];
    const { timeline } = timelineFor(rawPage(raw, entries));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, {
        kind: "reuse_message",
        messageId: "reuse:run_1:nonce",
        previousTurnId: "turn-prev",
      }),
    ).resolves.toEqual({ kind: "invalidated" });
  });

  it("invalidates a single initial turn when the tail proves later turns exist", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const { timeline } = timelineFor(rawPage(raw, [
      user(1, "turn-a", "first"),
      assistant(2, "turn-a"),
      user(3, "turn-b", "second"),
      assistant(4, "turn-b"),
    ]));
    await expect(
      verifySettledTurnUsage(timeline, AGENT_ID, settled, { kind: "single_initial_turn" }),
    ).resolves.toEqual({ kind: "invalidated" });

    const { timeline: movedTail } = timelineFor(rawPage(raw, [
      user(1, "turn-only", "initial"),
      assistant(2, "turn-other"),
    ]));
    await expect(
      verifySettledTurnUsage(movedTail, AGENT_ID, settled, { kind: "single_initial_turn" }),
    ).resolves.toEqual({ kind: "invalidated" });
  });
});

describe("settled turn usage drift", () => {
  const baseRaw = rawAgent();
  const baseSnapshot = normalizeAgent(baseRaw);
  const identity: SettledTurnIdentity = { kind: "turn", turnId: "turn-1" };

  it.each([
    ["status", {}, { status: "closed" as const }],
    ["updatedAt", { updatedAt: "2026-12-27T00:00:01.000Z" }, {}],
    ["activeTurn", { activeTurn: { turnId: "turn-other", startedAt: null } }, {}],
    ["scope", { usageScopeKey: "scope-b" }, {}],
    ["lastUserMessageAt", { lastUserMessageAt: UPDATED_AT }, { lastUserMessageAt: "2026-12-26T00:00:00.000Z" }],
    ["nextTurnPending", { nextTurnPending: true }, {}],
    ["lastError", { lastError: "provider failed" }, {}],
  ] as const)("is inconclusive when normalized %s drifts from the snapshot", async (_label, rawPatch, snapshotPatch) => {
    const raw = rawAgent(rawPatch);
    const settled = { ...baseSnapshot, ...snapshotPatch };
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it.each([
    ["id", { id: "perm_2", name: "shell", kind: "tool", title: "Run", description: "desc" }, { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "desc" }],
    ["name", { id: "perm_1", name: "bash", kind: "tool", title: "Run", description: "desc" }, { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "desc" }],
    ["kind", { id: "perm_1", name: "shell", kind: "other", title: "Run", description: "desc" }, { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "desc" }],
    ["title", { id: "perm_1", name: "shell", kind: "tool", title: "Other", description: "desc" }, { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "desc" }],
    ["description", { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "other" }, { id: "perm_1", name: "shell", kind: "tool", title: "Run", description: "desc" }],
  ] as const)("is inconclusive when normalized pendingPermissions %s drifts", async (_label, rawPermission, expectedPermission) => {
    const raw = rawAgent({ pendingPermissions: [rawPermission] });
    const settled = snapshot({ pendingPermissions: [expectedPermission] });
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it.each([
    ["inputTokens", { ...USAGE, inputTokens: 101 }],
    ["cachedInputTokens", { ...USAGE, cachedInputTokens: 25 }],
    ["outputTokens", { ...USAGE, outputTokens: 9 }],
    ["totalCostUsd", { ...USAGE, totalCostUsd: 0.6 }],
    ["contextWindowUsedTokens", { ...USAGE, contextWindowUsedTokens: 17 }],
    ["contextWindowMaxTokens", { ...USAGE, contextWindowMaxTokens: 200 }],
  ] as const)("is inconclusive when usage %s drifts", async (_label, rawUsage) => {
    const raw = rawAgent({ lastUsage: rawUsage });
    const { timeline } = timelineFor(rawPage(raw, targetTail()));
    await expect(verifySettledTurnUsage(timeline, AGENT_ID, baseSnapshot, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });
});

describe("settled turn usage exclusions", () => {
  const identity: SettledTurnIdentity = { kind: "turn", turnId: "turn-1" };

  it("is inconclusive when either agent id or the agent snapshot is missing", async () => {
    const settled = snapshot();
    const wrongPageId = timelineFor(rawPage(rawAgent(), targetTail(), { agentId: "agt_other" }));
    await expect(verifySettledTurnUsage(wrongPageId.timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });

    const wrongAgentId = timelineFor(rawPage(rawAgent({ id: "agt_other" }), targetTail()));
    await expect(verifySettledTurnUsage(wrongAgentId.timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });

    const missingAgent = timelineFor(rawPage(null, targetTail()));
    await expect(verifySettledTurnUsage(missingAgent.timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it.each([
    ["gap", { gap: true }],
    ["hasNewer", { hasNewer: true }],
    ["staleCursor", { staleCursor: true }],
    ["error", { error: "timeline failed" }],
  ] as const)("is inconclusive on %s", async (_label, patch) => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const { timeline } = timelineFor(rawPage(raw, targetTail(), patch));
    await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it.each(["error", "initializing", "unknown-status"] as const)(
    "is inconclusive for a %s snapshot",
    async (status) => {
      const raw = rawAgent({ status });
      const settled = normalizeAgent(raw);
      const { timeline, requests } = timelineFor(rawPage(raw, targetTail()));
      await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
        .resolves.toEqual({ kind: "inconclusive" });
      expect(requests).toHaveLength(0);
    },
  );

  it("is inconclusive for empty tails, retired last entries, and stale segment starts", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const cases = [
      rawPage(raw, []),
      rawPage(raw, targetTail(), { retirements: [{ seq: 3, retireFromSeq: 2 }] }),
      rawPage(raw, targetTail(), { activeSegmentStartSeq: 3 }),
    ];
    for (const page of cases) {
      const { timeline } = timelineFor(page);
      await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, identity))
        .resolves.toEqual({ kind: "inconclusive" });
    }
  });

  it("is inconclusive for non-contiguous or unlabeled target turns", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const nonContiguous = timelineFor(rawPage(raw, [
      user(1, "turn-1", "msg-1"),
      assistant(2, "turn-1"),
      assistant(3, "turn-other"),
      assistant(4, "turn-1"),
    ]));
    await expect(verifySettledTurnUsage(nonContiguous.timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });

    const unlabeledTail = timelineFor(rawPage(raw, [assistant(1), assistant(2)]));
    await expect(verifySettledTurnUsage(unlabeledTail.timeline, AGENT_ID, settled, identity))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it("is inconclusive for truncated or unlabeled reuse openers", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const reuse: SettledTurnIdentity = {
      kind: "reuse_message",
      messageId: "reuse:run_1:nonce",
      previousTurnId: null,
    };

    const truncated = timelineFor(rawPage(raw, [assistant(1, "turn-reuse")]));
    await expect(verifySettledTurnUsage(truncated.timeline, AGENT_ID, settled, reuse))
      .resolves.toEqual({ kind: "inconclusive" });

    const unlabeledOpener = timelineFor(rawPage(raw, [user(1, "turn-reuse"), assistant(2, "turn-reuse")]));
    await expect(verifySettledTurnUsage(unlabeledOpener.timeline, AGENT_ID, settled, reuse))
      .resolves.toEqual({ kind: "inconclusive" });

    const noTurnId = timelineFor(rawPage(raw, [user(1, undefined, "reuse:run_1:nonce")]));
    await expect(verifySettledTurnUsage(noTurnId.timeline, AGENT_ID, settled, reuse))
      .resolves.toEqual({ kind: "inconclusive" });
  });

  it("is inconclusive for single initial turns with older history, retirements, segments, or ambiguous user messages", async () => {
    const raw = rawAgent();
    const settled = normalizeAgent(raw);
    const initial: SettledTurnIdentity = { kind: "single_initial_turn" };
    const entries = [user(1, "turn-only", "initial"), assistant(2, "turn-only")];
    const cases = [
      rawPage(raw, entries, { hasOlder: true }),
      rawPage(raw, entries, { retirements: [{ seq: 1, retireFromSeq: 0 }] }),
      rawPage(raw, entries, { activeSegmentStartSeq: 1 }),
      rawPage(raw, [assistant(1, "turn-only"), assistant(2, "turn-only")]),
      rawPage(raw, [
        user(1, "turn-only", "first"),
        user(2, "turn-only", "second"),
        assistant(3, "turn-only"),
      ]),
    ];
    for (const page of cases) {
      const { timeline } = timelineFor(page);
      await expect(verifySettledTurnUsage(timeline, AGENT_ID, settled, initial))
        .resolves.toEqual({ kind: "inconclusive" });
    }
  });
});
