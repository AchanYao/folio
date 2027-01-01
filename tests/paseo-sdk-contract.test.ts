import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  AgentConfigApplyRequestMessageSchema,
  AgentPermissionResponseMessageSchema,
  ArchiveAgentRequestMessageSchema,
  ArchiveWorkspaceRequestSchema,
  CreateAgentRequestMessageSchema,
  CreationSubscribeRequestSchema,
  DictationStreamCancelMessageSchema,
  DictationStreamChunkMessageSchema,
  DictationStreamFinishMessageSchema,
  DictationStreamStartMessageSchema,
  FetchAgentsRequestMessageSchema,
  FetchAgentTimelineRequestMessageSchema,
  AgentProviderSwitchRequestSchema,
  SendAgentMessageRequestSchema,
  SetAgentModelRequestMessageSchema,
  SetAgentThinkingRequestMessageSchema,
  WorkspaceTitleSetRequestSchema,
  UpdateAgentRequestMessageSchema,
} from "@getpaseo/protocol/messages";
import {
  ScheduleCreateRequestSchema,
  ScheduleDeleteRequestSchema,
  ScheduleInspectRequestSchema,
  ScheduleListRequestSchema,
  ScheduleLogsRequestSchema,
  SchedulePauseRequestSchema,
  ScheduleResumeRequestSchema,
  ScheduleRunOnceRequestSchema,
  ScheduleUpdateRequestSchema,
} from "@getpaseo/protocol/schedule/rpc-schemas";
import { getDaemonAccess, type DaemonControlAccess } from "../server/paseo/daemon-registry.js";
import { finishFromWait, openLiveSession, type DeskSession } from "../server/paseo/official.js";
import { readHumanPermissionResponder } from "../server/paseo/human-permission-transport.js";
import { mergePreservedAgentMetadata, normalizeAgent } from "../server/paseo/normalize.js";
import { SDK_PIN } from "@shared/dto/common.js";
import { truncateUtf16 } from "@shared/text.js";
type Host = { url: string; inbound: Array<Record<string, unknown>>; close: () => Promise<void> };
type TimelinePage = {
  agent: unknown;
  entries: unknown[];
  hasOlder?: boolean;
  hasNewer?: boolean;
  gap?: boolean;
  staleCursor?: boolean;
  startCursor?: { epoch: string; seq: number } | null;
  endCursor?: { epoch: string; seq: number } | null;
};

const sessions: DeskSession[] = [];

afterEach(async () => {
  while (sessions.length) {
    const session = sessions.shift();
    if (session) await session.close().catch(() => undefined);
  }
});

describe("locked Paseo SDK wire contract", () => {
  it("submits a comment with the stable message ID and non-interrupting steer on the wire", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      await session.send("agt_contract", "Comment from Folio", { messageId: "comment:cmt_contract", activeTurnBehavior: "steer" });
      const request = SendAgentMessageRequestSchema.parse(message(daemon.inbound, "send_agent_message_request"));
      expect(request).toMatchObject({ agentId: "agt_contract", text: "Comment from Folio", messageId: "comment:cmt_contract", activeTurnBehavior: "steer" });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("updates agent labels via update_agent_request with only the requested keys", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      expect(session.updateAgentLabels).toBeTypeOf("function");
      await session.updateAgentLabels!("agt_contract", { "folio.task_id": "tsk_contract_labels" });
      const request = UpdateAgentRequestMessageSchema.parse(message(daemon.inbound, "update_agent_request"));
      expect(request).toMatchObject({
        agentId: "agt_contract",
        labels: { "folio.task_id": "tsk_contract_labels" },
      });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("sends one provider switch with the continuation and does not send a second message", async () => {
    const daemon = await host(true, undefined, undefined, undefined, undefined, true);
    const session = open(daemon.url);
    try {
      expect(session.providerSwitching()).toBeNull();
      await session.connect();
      expect(session.providerSwitching()).toBe(true);
      await session.switchAgentProvider("agt_contract", {
        provider: "codex/gpt-5",
        text: "Resume from where you left off and complete this stage.",
        messageId: "msg_switch_once",
      });
      const request = AgentProviderSwitchRequestSchema.parse(message(daemon.inbound, "agent.provider.switch.request"));
      expect(request).toMatchObject({
        agentId: "agt_contract", provider: "codex", model: "gpt-5",
        text: "Resume from where you left off and complete this stage.", messageId: "msg_switch_once",
      });
      expect(daemon.inbound.filter((item) => item.type === "agent.provider.switch.request")).toHaveLength(1);
      expect(daemon.inbound.filter((item) => item.type === "send_agent_message_request")).toEqual([]);
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("treats a connected host without provider switching as unsupported and does not send the request", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      expect(session.providerSwitching()).toBe(false);
      await expect(session.switchAgentProvider("agt_contract", {
        provider: "codex/gpt-5", text: "Resume.", messageId: "msg_old_host",
      })).rejects.toMatchObject({ code: "not_live" });
      expect(daemon.inbound.some((item) => item.type === "agent.provider.switch.request")).toBe(false);
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("keeps valid zero and partial usage in both snapshots and finish receipts", () => {
    const final = { id: "agt_contract", lastUsage: { inputTokens: 42, cachedInputTokens: -1,
      outputTokens: Number.POSITIVE_INFINITY, totalCostUsd: 0, contextWindowUsedTokens: 9 } };
    const usage = { inputTokens: 42, cachedInputTokens: null, outputTokens: null,
      totalCostUsd: 0, contextWindowUsedTokens: 9, contextWindowMaxTokens: null };
    expect(normalizeAgent(final)).toMatchObject({ lastUsage: usage });
    expect(finishFromWait({ final, status: "idle", error: null, lastMessage: null })).toMatchObject({ lastUsage: usage });
    expect(normalizeAgent({ id: final.id }).lastUsage).toBeUndefined();
  });

  it("receives the usage counters from the pinned SDK over the live snapshot channel", async () => {
    const daemon = await host(true, undefined, (id) => ({
      agent: { ...agentSnapshot(), id, lastUsage: { inputTokens: 73, cachedInputTokens: 0, contextWindowUsedTokens: 12, contextWindowMaxTokens: 200 } },
      project: null, error: null,
    }));
    const session = open(daemon.url);
    try {
      await session.connect();
      await expect(session.refreshAgent("agt_contract")).resolves.toMatchObject({
        lastUsage: { inputTokens: 73, cachedInputTokens: 0, outputTokens: null, totalCostUsd: null,
          contextWindowUsedTokens: 12, contextWindowMaxTokens: 200 },
      });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("decodes waitingOn on the 0.22.4 wire protocol, preserves explicit 0, and falls back to legacy backgroundWork", async () => {
    expect(SDK_PIN).toBe("0.22.4");
    const daemon = await host(true, undefined, (id) => {
      if (id === "agt_waiting") {
        return { agent: { ...agentSnapshot(), id, status: "idle", waitingOn: 2, backgroundWork: { count: 0, runningCount: 0 } }, project: null, error: null };
      }
      if (id === "agt_explicit_zero") {
        return { agent: { ...agentSnapshot(), id, status: "idle", waitingOn: 0, backgroundWork: { count: 3, runningCount: 2 } }, project: null, error: null };
      }
      if (id === "agt_legacy_running_count") {
        return { agent: { ...agentSnapshot(), id, status: "idle", backgroundWork: { count: 4, runningCount: 2 } }, project: null, error: null };
      }
      if (id === "agt_legacy_count_only") {
        return { agent: { ...agentSnapshot(), id, status: "idle", backgroundWork: { count: 3 } }, project: null, error: null };
      }
      return { agent: { ...agentSnapshot(), id, status: "idle" }, project: null, error: null };
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      await expect(session.refreshAgent("agt_waiting")).resolves.toMatchObject({ status: "idle", waitingOn: 2 });
      await expect(session.refreshAgent("agt_explicit_zero")).resolves.toMatchObject({ status: "idle", waitingOn: 0 });
      await expect(session.refreshAgent("agt_legacy_running_count")).resolves.toMatchObject({ status: "idle", waitingOn: 2 });
      await expect(session.refreshAgent("agt_legacy_count_only")).resolves.toMatchObject({ status: "idle", waitingOn: 3 });
      await expect(session.refreshAgent("agt_plain")).resolves.toMatchObject({ status: "idle", waitingOn: 0 });
    } finally {
      await session.close();
      await daemon.close();
    }

    const previous = normalizeAgent({ id: "agt_meta", cwd: "/repo", workspaceId: "ws_1", waitingOn: 2, branch: "feat/x" });
    const next = normalizeAgent({ id: "agt_meta", cwd: "/repo", workspaceId: "ws_1", waitingOn: 0 });
    expect(mergePreservedAgentMetadata(previous, next)).toMatchObject({ waitingOn: 0, branch: "feat/x" });

    const idleWait = finishFromWait({
      status: "idle",
      error: null,
      lastMessage: "delegated",
      final: { id: "agt_wait", status: "idle", waitingOn: 2 },
    });
    expect(idleWait.waitingOn).toBe(2);
    expect(idleWait.finalActivity).toBeUndefined();

    const errorWait = finishFromWait({
      status: "error",
      error: "boom",
      lastMessage: null,
      final: { id: "agt_err", status: "error", lastError: "boom", waitingOn: 2 },
    });
    expect(errorWait.status).toBe("error");
    expect(errorWait.waitingOn).toBe(2);
    expect(errorWait.finalActivity).toBeUndefined();
  });

  it.each(["comment opener", "comment steered into manual turn", "no active turn yet", "terminal comment error", "stale snapshot"] as const)(
    "reads the admitted turn's opening prompt only (%s)", async (scenario) => {
      const timestamp = "2026-11-25T00:00:00.000Z";
      const turnId = "actual-turn";
      const messageId = "comment:cmt_contract";
      const terminal = scenario === "terminal comment error";
      const agent = { ...agentSnapshot(), id: "agt_contract", status: terminal ? "error" : "running", activeTurn: terminal || scenario === "no active turn yet"
        ? null : { turnId, startedAt: timestamp }, updatedAt: timestamp } as const;
      const entry = (seq: number, entryTurnId: string, clientMessageId: string) => ({
        provider: "omp", timestamp, seqStart: seq, seqEnd: seq, sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: ["identity"], turnId: entryTurnId, item: { type: "user_message", text: "test prompt", clientMessageId },
      });
      const manual = scenario === "comment steered into manual turn";
      const entries = [entry(1, "previous-turn", "previous"), ...(manual ? [entry(2, turnId, "direct-from-paseo")] : []), entry(3, turnId, messageId)];
      const daemon = await host(true, undefined, undefined, { agent, entries });
      const session = open(daemon.url);
      try {
        await session.connect();
        const snapshot = normalizeAgent(scenario === "stale snapshot" ? { ...agent, updatedAt: "2026-11-24T00:00:00.000Z" } : agent);
        const expected = scenario === "stale snapshot" || scenario === "no active turn yet" ? null : { messageId: manual ? "direct-from-paseo" : messageId };
        await expect(session.openingPrompt("agt_contract", snapshot)).resolves.toEqual(expected);
      } finally {
        await session.close();
        await daemon.close();
      }
    },
  );

  it("reads the latest opener of a finished idle turn and ignores a gapped tail", async () => {
    const timestamp = "2026-11-25T00:00:00.000Z";
    const agent = { ...agentSnapshot(), id: "agt_contract", status: "idle", activeTurn: null, updatedAt: timestamp } as const;
    const entry = (clientMessageId: string) => ({
      provider: "omp", timestamp, seqStart: 1, seqEnd: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
      collapsed: ["identity"], turnId: "finished-turn",
      item: { type: "user_message", text: "test prompt", clientMessageId },
    });
    const visible = await host(true, undefined, undefined, { agent, entries: [entry("msg_finished")] });
    const first = open(visible.url);
    try {
      await first.connect();
      await expect(first.openingPrompt("agt_contract", normalizeAgent(agent))).resolves.toEqual({ messageId: "msg_finished" });
    } finally {
      await first.close();
      await visible.close();
    }
    const gapped = await host(true, undefined, undefined, { agent, entries: [entry("msg_finished")], gap: true });
    const second = open(gapped.url);
    try {
      await second.connect();
      await expect(second.openingPrompt("agt_contract", normalizeAgent(agent))).resolves.toBeNull();
    } finally {
      await second.close();
      await gapped.close();
    }
  });

  it.each(["same turn", "new turn", "drift"] as const)("checks late counters through the locked timeline wire (%s)", async (kind) => {
    const id = "agt_contract";
    const timestamp = "2026-11-25T00:00:00.000Z";
    const usage = { inputTokens: 100, cachedInputTokens: 20, outputTokens: 6, totalCostUsd: 0, contextWindowUsedTokens: 70 };
    const agent = { ...agentSnapshot(), id, status: "idle", activeTurn: null, lastUserMessageAt: timestamp,
      updatedAt: timestamp, nextTurnPending: false, usageScopeKey: "scope", lastUsage: usage } as const;
    const daemon = await host(true, undefined, () => ({ agent, project: null, error: null }), {
      agent: kind === "drift" ? { ...agent, lastUsage: { ...usage, cachedInputTokens: 21 } } : agent,
      entries: [{ provider: "omp", timestamp, seqStart: 1, seqEnd: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
        collapsed: ["identity"], turnId: kind === "new turn" ? "next" : "original", item: { type: "user_message", text: "test" } }],
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      const snapshot = await session.refreshAgent(id);
      expect(snapshot).toMatchObject({ lastUserMessageAt: timestamp, nextTurnPending: false, usageScopeKey: "scope", lastUsage: usage });
      await expect(session.verifySettledTurnUsage(id, snapshot!, { kind: "turn", turnId: "original" })).resolves.toEqual({
        kind: kind === "same turn" ? "verified" : kind === "new turn" ? "invalidated" : "inconclusive",
      });
      expect(FetchAgentTimelineRequestMessageSchema.parse(message(daemon.inbound, "fetch_agent_timeline_request")))
        .toMatchObject({ agentId: id, direction: "tail", limit: 32, wholeTurns: true });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it.each(["matched", "unrelated", "rejected-start", "changed-turn", "archived"] as const)("correlates a submitted prompt with the live turn (%s)", async (kind) => {
    const messageId = "reuse:run_contract:nonce";
    const timestamp = "2026-11-25T00:00:00.000Z";
    const daemon = await host(true, undefined, undefined, {
      agent: { ...agentSnapshot(), status: "running", activeTurn: { turnId: kind === "changed-turn" ? "next" : "new", startedAt: timestamp },
        ...(kind === "archived" ? { archivedAt: timestamp } : {}) },
      entries: [{ provider: "omp", timestamp, seqStart: 1, seqEnd: 1, sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }], collapsed: ["identity"],
        ...(kind === "rejected-start" ? {} : { turnId: "new" }),
        item: { type: "user_message", text: "test prompt", messageId, clientMessageId: kind === "unrelated" ? "other" : messageId } }],
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      await expect(session.matchPromptTurn("agt_contract", messageId, { kind: "active", turnId: "new" })).resolves.toBe(kind === "matched" ? "new" : null);
      expect(FetchAgentTimelineRequestMessageSchema.parse(message(daemon.inbound, "fetch_agent_timeline_request")))
        .toMatchObject({ agentId: "agt_contract", direction: "tail", wholeTurns: true });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it.each(["matched", "idle", "later-prompt", "later-rejected-prompt", "later-turn-event", "rejected-start", "changed-snapshot", "changed-error", "previous-turn"] as const)("attributes a terminal snapshot to the latest admitted turn after the dispatch (%s)", async (kind) => {
    const messageId = "reuse:run_contract:nonce";
    const timestamp = "2026-11-25T00:00:00.000Z";
    const prompt = (seq: number, clientMessageId: string, turnId?: string) => ({
      provider: "omp", timestamp, seqStart: seq, seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: ["identity"], turnId,
      item: { type: "user_message", text: "test prompt", clientMessageId },
    });
    const snapshot = { ...agentSnapshot(), id: "agt_contract", status: kind === "idle" ? "idle" : "error", activeTurn: null, updatedAt: timestamp,
      ...(kind === "idle" ? {} : { lastError: "429 quota" }) } as const;
    const daemon = await host(true, undefined, undefined, {
      agent: snapshot,
      entries: [prompt(1, messageId, kind === "rejected-start" ? undefined : kind === "previous-turn" ? "old" : "new"),
        ...(kind === "later-prompt" || kind === "later-rejected-prompt" ? [prompt(2, "unrelated", kind === "later-prompt" ? "later" : undefined)] : []),
        ...(kind === "later-turn-event" ? [{ ...prompt(2, "unrelated", "later"), item: { type: "error", message: "429 on other turn" } }] : [])],
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      const observed = normalizeAgent({ ...snapshot,
        ...(kind === "changed-snapshot" ? { updatedAt: "2026-11-24T00:00:00.000Z" } : {}),
        ...(kind === "changed-error" ? { lastError: "a different failure at the same timestamp" } : {}),
      });
      const admittedLater = kind === "later-prompt" || kind === "later-turn-event" ? "later"
        : kind === "matched" || kind === "idle" || kind === "later-rejected-prompt" ? "new" : null;
      await expect(session.matchPromptTurn("agt_contract", messageId, { kind: "observed", previousTurnId: "old", snapshot: observed }))
        .resolves.toBe(admittedLater);
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("pages backward to an admitted dispatch and stops on the previous turn, a gap, or the page bound", async () => {
    const messageId = "reuse:run_contract:nonce";
    const timestamp = "2026-11-25T00:00:00.000Z";
    const prompt = (seq: number, clientMessageId: string, turnId?: string) => ({
      provider: "omp", timestamp, seqStart: seq, seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: ["identity"], turnId,
      item: { type: "user_message", text: "test prompt", clientMessageId },
    });
    const snapshot = { ...agentSnapshot(), id: "agt_contract", status: "closed", activeTurn: null, updatedAt: timestamp };
    const tail = Array.from({ length: 32 }, (_, index) => prompt(200 - index, `later-${index}`, `later-${index}`)).reverse();
    const older = [prompt(1, "previous", "old"), prompt(2, messageId, "folio-turn")];
    const daemon = await host(true, undefined, undefined, (request) => {
      if (request.direction === "before") {
        return { agent: snapshot, entries: older, hasOlder: true, hasNewer: true, startCursor: { epoch: "epoch", seq: 2 } };
      }
      return { agent: snapshot, entries: tail, hasOlder: true, hasNewer: false, startCursor: { epoch: "epoch", seq: 100 } };
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      const observed = normalizeAgent(snapshot);
      await expect(session.matchPromptTurn("agt_contract", messageId, { kind: "observed", previousTurnId: "old", snapshot: observed }))
        .resolves.toBe("later-0");
      const requests = daemon.inbound.filter((item) => item.type === "fetch_agent_timeline_request");
      expect(requests.map((item) => item.direction)).toEqual(["tail", "before"]);
      expect(requests[1]).toMatchObject({ cursor: { epoch: "epoch", seq: 100 }, wholeTurns: true });

      const gapped = await host(true, undefined, undefined, (request) => request.direction === "before"
        ? { agent: snapshot, entries: older, hasOlder: true, gap: true, startCursor: { epoch: "epoch", seq: 2 } }
        : { agent: snapshot, entries: tail, hasOlder: true, startCursor: { epoch: "epoch", seq: 100 } });
      const gapSession = open(gapped.url);
      try {
        await gapSession.connect();
        await expect(gapSession.matchPromptTurn("agt_contract", messageId, { kind: "observed", previousTurnId: "old", snapshot: observed })).resolves.toBeNull();
      } finally {
        await gapSession.close();
        await gapped.close();
      }
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("keeps only resumability from live closed snapshots, even when project is null", async () => {
    const daemon = await host(true, undefined, (id) => ({
      agent: id === "missing" ? null : {
        ...agentSnapshot(), id, status: "closed", workspaceId: "ws_contract",
        persistence: id === "no-persistence" ? null : { provider: "omp", sessionId: "private-session-handle" },
        providerUnavailable: id === "provider-unavailable",
      },
      project: null,
      error: id === "rejected" ? "Agent metadata lookup timed out in daemon storage" : null,
    }));
    const session = open(daemon.url);
    try {
      await session.connect();
      const live = await session.refreshAgent("resumable");
      expect(live).toMatchObject({ status: "closed", workspaceId: "ws_contract", resumable: true });
      expect(JSON.stringify(live)).not.toContain("private-session-handle");
      await expect(session.refreshAgent("no-persistence")).resolves.toMatchObject({ resumable: false });
      await expect(session.refreshAgent("provider-unavailable")).resolves.toMatchObject({ resumable: false });
      await expect(session.refreshAgent("missing")).resolves.toBeNull();
      await expect(session.refreshAgent("rejected")).rejects.toThrow("timed out in daemon storage");
      expect(session.getConnectionState().status).toBe("connected");
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it.each(["complete", "more pages", "unexpected next cursor", "unexpected previous cursor", "oversized reply"] as const)("checks a single directory reply for Workspace archival (%s)", async (shape) => {
    const project = { projectKey: "project", projectName: "Contract", checkout: {
      cwd: "/work/app", isGit: false, currentBranch: null, remoteUrl: null, isPaseoOwnedWorktree: false, mainRepoRoot: null,
    } };
    const firstPage = Array.from({ length: shape === "oversized reply" ? 201 : 200 }, (_, i) => ({
      agent: { ...agentSnapshot(), id: `agt_${i}`, workspaceId: "other", labels: { "folio.task_id": "tsk_contract" } }, project,
    }));
    // If a cursor is requested, the existing 201st (unlabelled) Agent has moved
    // ahead of it after an updatedAt change. Page two falsely appears empty.
    const directory = (hasCursor: boolean) => ({
      entries: hasCursor ? [] : firstPage,
      pageInfo: {
        nextCursor: !hasCursor && (shape === "more pages" || shape === "unexpected next cursor") ? "cursor" : null,
        prevCursor: hasCursor || shape === "unexpected previous cursor" ? "prev" : null,
        hasMore: shape === "more pages" && !hasCursor,
      },
    });
    const daemon = await host(true, directory);
    const session = open(daemon.url);
    try {
      await session.connect();
      const check = session.listAgents({ includeBackground: true });
      if (shape !== "complete") await expect(check).rejects.toThrow();
      else await expect(check).resolves.toMatchObject(firstPage.map(({ agent }) => ({ id: agent.id, workspaceId: "other", labels: agent.labels })));
      const requests = daemon.inbound.filter((item) => item.type === "fetch_agents_request").map((item) => FetchAgentsRequestMessageSchema.parse(item));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.filter).toEqual({ includeArchived: false, includeBackground: true });
      expect(requests[0]?.page).toEqual({ limit: 200 });
      if (shape === "more pages") {
        await expect(session.listAgents()).resolves.toHaveLength(200);
        expect(daemon.inbound.filter((item) => item.type === "fetch_agents_request").at(-1)?.page).toEqual({ limit: 200, cursor: "cursor" });
      }
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("pages history agents with project roots and keeps only conversation text", async () => {
    const project = { projectKey: "project", projectName: "Contract", checkout: {
      cwd: "/work/app", isGit: true, currentBranch: null, remoteUrl: null, isPaseoOwnedWorktree: false, mainRepoRoot: "/work/app",
    } };
    const directory = (hasCursor: boolean) => ({
      entries: [{ agent: { ...agentSnapshot(), id: hasCursor ? "agt_old" : "agt_new" }, project }],
      pageInfo: { nextCursor: hasCursor ? null : "cursor-2", prevCursor: null, hasMore: !hasCursor },
    });
    const entry = (type: string, text: string, seq: number) => ({
      provider: "omp", timestamp: "2026-11-25T00:00:00.000Z", seqStart: seq, seqEnd: seq,
      sourceSeqRanges: [{ startSeq: seq, endSeq: seq }], collapsed: ["identity"], turnId: "turn",
      item: { type, text },
    });
    const daemon = await host(true, directory, undefined, (request) => {
      const older = Boolean(request.cursor);
      return {
        agent: { ...agentSnapshot(), id: "agt_new" },
        entries: older
          ? [entry("user_message", "older question", 1)]
          : [
            entry("user_message", "latest question", 3),
            entry("assistant_message", "latest answer", 4),
            entry("tool_call", "tool output hidden", 5),
            entry("reasoning", "reasoning hidden", 6),
          ],
        hasOlder: !older,
        hasNewer: false,
        startCursor: { epoch: "epoch", seq: older ? 1 : 3 },
        endCursor: { epoch: "epoch", seq: older ? 1 : 6 },
      };
    });
    const session = open(daemon.url);
    try {
      await session.connect();
      const listed = await session.listHistoryAgents({ includeArchived: true, includeBackground: true, maxPages: 5 });
      expect(listed.truncated).toBe(false);
      expect(listed.agents.map((item) => item.agent.id)).toEqual(["agt_new", "agt_old"]);
      expect(listed.agents[0]?.project).toEqual({ projectName: "Contract", rootPath: "/work/app" });
      const requests = daemon.inbound.filter((item) => item.type === "fetch_agents_request");
      expect(requests).toHaveLength(2);
      expect(requests[1]?.page).toMatchObject({ cursor: "cursor-2" });
      const excerpt = await session.readAgentTimelineExcerpt("agt_new");
      expect(excerpt.entries.map((item) => item.role)).toEqual(["user", "user", "assistant"]);
      expect(excerpt.entries.map((item) => item.text)).toEqual(["older question", "latest question", "latest answer"]);
      expect(JSON.stringify(excerpt)).not.toContain("tool output hidden");
      expect(JSON.stringify(excerpt)).not.toContain("reasoning hidden");
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("sends archive RPCs and preserves a Workspace rejection for the caller", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      await expect(session.archiveAgent("agt_contract")).resolves.toEqual({ archivedAt: "2026-11-30T00:00:00.000Z" });
      const agent = ArchiveAgentRequestMessageSchema.parse(message(daemon.inbound, "archive_agent_request"));
      expect(agent.agentId).toBe("agt_contract");
      await expect(session.archiveWorkspace("ws_contract")).resolves.toMatchObject({ workspaceId: "ws_contract", archivedAt: "2026-11-30T00:00:00.000Z", error: null });
      const workspace = ArchiveWorkspaceRequestSchema.parse(message(daemon.inbound, "archive_workspace_request"));
      expect(workspace.workspaceId).toBe("ws_contract");
      await expect(session.archiveWorkspace("ws_missing")).resolves.toMatchObject({ workspaceId: "ws_missing", archivedAt: null, error: "Workspace not found" });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("surfaces the locked SDK Agent write deadline as an unconfirmed request", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const write = session.archiveAgent("agt_no_confirmation");
      const result = expect(write).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
      await vi.advanceTimersByTimeAsync(60_000);
      await result;
      expect(daemon.inbound.filter((item) => item.type === "archive_agent_request").map((item) => item.agentId))
        .toEqual(["agt_no_confirmation"]);
    } finally {
      vi.useRealTimers();
      await session.close();
      await daemon.close();
    }
  });

  it("sends a schema-valid create and keeps null mode fields off the apply and fallback model calls", async () => {
    const modern = await host(true);
    const legacy = await host(false);
    const modernSession = open(modern.url);
    await modernSession.connect();
    const title = truncateUtf16(`[tsk_contract] 阶段 ${"标题🚀".repeat(40)}`, 180);
    const created = await modernSession.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title,
      prompt: "请交付",
      modeId: null,
      thinkingOptionId: null,
      idempotencyKey: "run_contract",
      labels: { "folio.run_id": "run_contract", "folio.task_id": "tsk_contract" },
      env: { FOLIO_TOKEN: "folio_run_contract", FOLIO_TASK_ID: "tsk_contract" },
      mcpServers: { folio: { type: "http", url: "http://folio.test/api/agent/v1/mcp", headers: { Authorization: "Bearer folio_run_contract" } } },
      toolPolicy: { preapproved: [{ kind: "mcp", server: "folio", tool: "deliver_stage" }] },
      worktree: { mode: "branch-off", newBranch: "folio/contract-s1-a1" },
    });
    expect(created.agentId).toBe("agt_contract");
    const create = message(modern.inbound, "create_agent_request");
    const parsed = CreateAgentRequestMessageSchema.safeParse(create);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.config.title).toBe(title);
    expect(parsed.data.config.title?.length ?? 999).toBeLessThanOrEqual(180);
    expect(parsed.data.labels?.["folio.run_id"]).toBe("run_contract");
    expect(parsed.data.env?.FOLIO_TASK_ID).toBe("tsk_contract");
    expect(parsed.data.config.mcpServers?.folio).toMatchObject({ type: "http" });
    expect(parsed.data.config.toolPolicy).toMatchObject({ preapproved: [{ tool: "deliver_stage" }] });
    expect(parsed.data.config.systemPrompt).toBeUndefined();
    expect(parsed.data.worktree).toEqual({ mode: "branch-off", newBranch: "folio/contract-s1-a1" });

    const withSystemPrompt = await modernSession.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/repo",
      title: "system prompt contract",
      prompt: "start",
      modeId: null,
      thinkingOptionId: null,
      systemPrompt: "Always answer concisely.",
      idempotencyKey: "run_contract_sp",
      labels: { "folio.run_id": "run_contract_sp", "folio.task_id": "tsk_contract" },
      env: { FOLIO_TASK_ID: "tsk_contract", FOLIO_STAGE_RUN_ID: "run_contract_sp" },
    });
    expect(withSystemPrompt.agentId).toBe("agt_contract");
    const createWithSp = [...modern.inbound].reverse().find((item) => item.type === "create_agent_request");
    const parsedSp = CreateAgentRequestMessageSchema.safeParse(createWithSp);
    expect(parsedSp.success).toBe(true);
    if (!parsedSp.success) return;
    expect(parsedSp.data.config.systemPrompt).toBe("Always answer concisely.");

    await modernSession.switchAgentModel("agt_contract", {
      provider: "omp/viate/grok-4.7",
      modeId: null,
      thinkingOptionId: null,
    });
    const applied = message(modern.inbound, "agent.config.apply.request");
    const applyParsed = AgentConfigApplyRequestMessageSchema.safeParse(applied);
    expect(applyParsed.success).toBe(true);
    if (!applyParsed.success) return;
    expect(applyParsed.data.config).toEqual({ modelId: "viate/grok-4.7" });
    expect(modern.inbound.some((item) => item.type === "set_agent_thinking_request")).toBe(false);

    const fallback = open(legacy.url);
    await fallback.connect();
    await fallback.switchAgentModel("agt_contract", {
      provider: "omp/cursor/grok-4.7",
      modeId: null,
      thinkingOptionId: null,
    });
    const modelCall = message(legacy.inbound, "set_agent_model_request");
    expect(SetAgentModelRequestMessageSchema.safeParse(modelCall).success).toBe(true);
    expect(modelCall.modelId).toBe("cursor/grok-4.7");
    expect(legacy.inbound.some((item) => item.type === "set_agent_thinking_request" || item.type === "set_agent_mode_request")).toBe(false);
    expect(SetAgentThinkingRequestMessageSchema.safeParse({
      type: "set_agent_thinking_request",
      agentId: "agt_contract",
      thinkingOptionId: null,
      requestId: "req_null_kept",
    }).success).toBe(true);
    await modernSession.close();
    await fallback.close();
    await modern.close();
    await legacy.close();
  });

  it("sends Fast on the first prompt and never degrades a rejected Fast patch to model-only setters", async () => {
    const modern = await host(true, undefined, undefined, undefined, undefined, true, true);
    const legacy = await host(false, undefined, undefined, undefined, undefined, false, true);
    const session = open(modern.url);
    const fallback = open(legacy.url);
    try {
      await session.connect();
      await fallback.connect();
      await session.createAgent({ provider: "omp/viate/sol", cwd: "/work/app", title: "Candidate Fast", prompt: "first turn" }, { fast_mode: false });
      const created = CreateAgentRequestMessageSchema.parse(message(modern.inbound, "create_agent_request"));
      expect(created).toMatchObject({ initialPrompt: "first turn", config: { providerOptions: { fast_mode: false } } });

      await session.switchAgentModel("agt_contract", { provider: "omp/viate/backup" }, { fast_mode: null });
      expect(message(modern.inbound, "agent.config.apply.request")).toMatchObject({ config: { options: { fast_mode: null } } });
      await session.switchAgentProvider("agt_contract", { provider: "codex/sol", text: "continue", messageId: "msg_fast" }, { service_tier: "priority" });
      expect(message(modern.inbound, "agent.provider.switch.request")).toMatchObject({ provider: "codex", providerOptions: { service_tier: "priority" }, text: "continue" });

      await expect(fallback.switchAgentModel("agt_contract", { provider: "omp/viate/backup" }, { fast_mode: false })).rejects.toThrow("apply unavailable");
      expect(legacy.inbound.some((item) => item.type === "set_agent_model_request")).toBe(false);
    } finally {
      await session.close();
      await fallback.close();
      await modern.close();
      await legacy.close();
    }
  });

  it("places a create on an existing workspace and rejects workspaceId together with a new worktree", async () => {
    const modern = await host(true);
    const session = open(modern.url);
    await session.connect();
    await expect(session.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title: "冲突",
      prompt: "不要",
      workspaceId: "ws_contract",
      worktree: { mode: "branch-off", newBranch: "folio/nope" },
    })).rejects.toThrow(/workspaceId/);
    expect(modern.inbound.some((item) => item.type === "create_agent_request" || item.type === "fetch_workspaces_request")).toBe(false);

    const created = await session.createAgent({
      provider: "omp/viate/grok-4.7",
      cwd: "/work/app",
      title: "复用",
      prompt: "请交付",
      workspaceId: "ws_contract",
    });
    expect(created.workspaceId).toBe("ws_contract");
    expect(created.cwd).toBe("/work/app/.paseo/worktrees/folio");
    const fetched = modern.inbound.findIndex((item) => item.type === "fetch_workspaces_request");
    const createdAt = modern.inbound.findIndex((item) => item.type === "create_agent_request");
    expect(fetched).toBeGreaterThanOrEqual(0);
    expect(createdAt).toBeGreaterThan(fetched);
    const message = modern.inbound[createdAt];
    expect(message?.workspaceId).toBe("ws_contract");
    expect(message?.worktree).toBeUndefined();
    const config = message?.config;
    expect(config && typeof config === "object" && "cwd" in config && config.cwd).toBe("/work/app/.paseo/worktrees/folio");
    await session.close();
    await modern.close();
  });

  it("sends schema-valid schedule rpc and reports an old daemon as unsupported", async () => {
    const modern = await scheduleHost(false);
    const session = open(modern.url);
    await session.connect();
    await expect(session.createSchedule({
      prompt: "不要注入",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "omp/viate/grok-4.7", cwd: "/work/app", mcpServers: { folio: { url: "http://folio" } } } },
    })).rejects.toThrow(/mcpServers/);
    expect(modern.inbound.some((item) => item.type === "schedule/create")).toBe(false);

    const created = await session.createSchedule({
      name: "早报",
      prompt: "汇总",
      cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
      target: {
        type: "new-agent",
        config: {
          provider: "omp/viate/grok-4.7",
          cwd: "/work/app",
          modeId: "full",
          thinkingOptionId: "high",
          isolation: "worktree",
          archiveOnFinish: true,
        },
      },
      maxRuns: 2,
      expiresAt: "2026-12-01T01:00:00.000Z",
      runOnCreate: false,
    });
    expect(created.id).toBe("sch_contract");
    const create = message(modern.inbound, "schedule/create");
    expect(ScheduleCreateRequestSchema.safeParse(create).success).toBe(true);
    expect(create.target).toMatchObject({
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", modeId: "full" },
    });
    expect(JSON.stringify(create)).not.toContain("mcpServers");

    expect((await session.listSchedules()).map((item) => item.id)).toEqual(["sch_contract"]);
    expect((await session.inspectSchedule("sch_contract")).prompt).toBe("汇总");
    expect(await session.scheduleLogs("sch_contract")).toEqual([]);
    expect((await session.pauseSchedule("sch_contract")).status).toBe("paused");
    expect((await session.resumeSchedule("sch_contract")).status).toBe("active");
    const updated = await session.updateSchedule("sch_contract", {
      prompt: "改过",
      cadence: { type: "cron", expression: "15 8 * * *", timezone: "UTC" },
      newAgentConfig: { provider: "omp/cursor/grok-4.7", cwd: "/work/other", modeId: null },
    });
    expect(updated.target).toMatchObject({ type: "new-agent", config: { provider: "omp", model: "cursor/grok-4.7" } });
    const once = await session.runScheduleOnce("sch_contract");
    expect(once.triggered).toBe(true);
    expect(once.run?.status).toBe("succeeded");
    expect(once.schedule.id).toBe("sch_contract");
    await session.deleteSchedule("sch_contract");
    expect(await session.listSchedules()).toEqual([]);

    const agentId = "11111111-1111-4111-8111-111111111111";
    const agentCreated = await session.createSchedule({
      prompt: "发给原会话",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "agent", agentId },
    });
    expect(agentCreated.target).toEqual({ type: "agent", agentId });
    const agentCreate = [...modern.inbound].reverse().find((item) => item.type === "schedule/create");
    expect(ScheduleCreateRequestSchema.safeParse(agentCreate).success).toBe(true);
    expect(agentCreate?.target).toEqual({ type: "agent", agentId });
    expect(JSON.stringify(agentCreate)).not.toContain("mcpServers");
    expect(JSON.stringify(agentCreate)).not.toContain("config");

    for (const [type, schema] of [
      ["schedule/list", ScheduleListRequestSchema],
      ["schedule/inspect", ScheduleInspectRequestSchema],
      ["schedule/logs", ScheduleLogsRequestSchema],
      ["schedule/pause", SchedulePauseRequestSchema],
      ["schedule/resume", ScheduleResumeRequestSchema],
      ["schedule/update", ScheduleUpdateRequestSchema],
      ["schedule/run-once", ScheduleRunOnceRequestSchema],
      ["schedule/delete", ScheduleDeleteRequestSchema],
    ] as const) {
      expect(schema.safeParse(message(modern.inbound, type)).success, type).toBe(true);
    }

    const legacy = await scheduleHost(true);
    const old = open(legacy.url);
    await old.connect();
    await expect(old.listSchedules()).rejects.toThrow(/该宿主机版本暂不支持定时任务或该字段/);
    const broken = await scheduleHost("invalid");
    const mismatch = open(broken.url);
    await mismatch.connect();
    await expect(mismatch.listSchedules()).rejects.toThrow(/该宿主机版本暂不支持定时任务或返回了不兼容的协议格式/);
    await session.close();
    await old.close();
    await mismatch.close();
    await modern.close();
    await legacy.close();
    await broken.close();
  });

  it("reads a one-shot creation ledger only from a live matching host", async () => {
    const key = "run_contract:nonce";
    const offlineHost = await host(true, undefined, undefined, undefined, { lifecycle: true });
    const offline = open(offlineHost.url);
    await expect(offline.inspectCreationLive(key, "srv_folio_contract")).rejects.toMatchObject({ code: "not_live" });

    const unsupported = await host(true);
    const legacy = open(unsupported.url);
    await legacy.connect();
    await expect(legacy.inspectCreationLive(key, "srv_folio_contract")).resolves.toEqual({ supported: false });
    expect(unsupported.inbound.some((item) => item.type === "creation.subscribe.request")).toBe(false);

    const empty = await host(true, undefined, undefined, undefined, { lifecycle: true, snapshot: null, error: null });
    const session = open(empty.url);
    await session.connect();
    await expect(session.inspectCreationLive(key, "srv_other")).rejects.toMatchObject({ code: "not_live" });
    expect(empty.inbound.some((item) => item.type === "creation.subscribe.request")).toBe(false);
    await expect(session.inspectCreationLive(key, "srv_folio_contract")).resolves.toEqual({
      supported: true, snapshot: null, error: null,
    });
    const request = message(empty.inbound, "creation.subscribe.request");
    const parsed = CreationSubscribeRequestSchema.safeParse(request);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({ kind: "agent", idempotencyKey: key, subscribe: false });

    const completed = await host(true, undefined, undefined, undefined, {
      lifecycle: true,
      snapshot: {
        kind: "agent",
        idempotencyKey: key,
        revision: 2,
        phase: "completed",
        workspaceId: null,
        agentId: "agt_done",
        error: null,
      },
    });
    const done = open(completed.url);
    await done.connect();
    await expect(done.inspectCreationLive(key, "srv_folio_contract")).resolves.toMatchObject({
      supported: true,
      error: null,
      snapshot: { phase: "completed", agentId: "agt_done", outcomeUnknown: false },
    });

    const invalid = await host(true, undefined, undefined, undefined, { lifecycle: true, invalid: true });
    const broken = open(invalid.url);
    await broken.connect();
    await expect(broken.inspectCreationLive(key, "srv_folio_contract")).rejects.toMatchObject({ code: "unknown" });

    const hung = await host(true, undefined, undefined, undefined, { lifecycle: true, hang: true });
    const waiting = open(hung.url);
    await waiting.connect();
    const pending = waiting.inspectCreationLive(key, "srv_folio_contract").then(
      () => ({ settled: "value" as const }),
      (error: unknown) => ({ settled: "error" as const, error }),
    );
    const deadline = Date.now() + 3000;
    while (!hung.inbound.some((item) => item.type === "creation.subscribe.request")) {
      if (Date.now() > deadline) throw new Error("creation subscribe was not sent");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await waiting.close();
    const dropped = await pending;
    expect(dropped.settled).toBe("error");
    if (dropped.settled === "error") expect(dropped.error).toMatchObject({ code: "unknown" });
    await hung.close();

    await offline.close();
    await offlineHost.close();
    await legacy.close();
    await unsupported.close();
    await session.close();
    await empty.close();
    await done.close();
    await completed.close();
    await broken.close();
    await invalid.close();
    await waiting.close();
  }, 20_000);

  it("emits schema-valid agent_permission_response over the isolated WeakMap human transport", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await session.connect();
      const responder = readHumanPermissionResponder(session);
      expect(responder).toBeTypeOf("function");
      await responder!("agt_contract", { requestId: "req_wire_1", response: { behavior: "allow" } });
      await responder!("agt_contract", {
        requestId: "req_wire_2",
        response: { behavior: "deny", selectedActionId: "reject", message: "Not approved", interrupt: false },
      });
      const deadline = Date.now() + 2000;
      while (daemon.inbound.filter((item) => item.type === "agent_permission_response").length < 2) {
        if (Date.now() > deadline) throw new Error("agent_permission_response messages not observed");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const frames = daemon.inbound
        .filter((item) => item.type === "agent_permission_response")
        .map((item) => AgentPermissionResponseMessageSchema.parse(item));
      expect(frames[0]).toMatchObject({
        type: "agent_permission_response",
        agentId: "agt_contract",
        requestId: "req_wire_1",
        response: { behavior: "allow" },
      });
      expect(frames[1]).toMatchObject({
        type: "agent_permission_response",
        agentId: "agt_contract",
        requestId: "req_wire_2",
        response: { behavior: "deny", selectedActionId: "reject", message: "Not approved", interrupt: false },
      });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("inspects and sets workspace titles over the wire using WorkspaceTitleSetRequestSchema", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      await expect(session.inspectWorkspaceTitle("ws_contract")).rejects.toMatchObject({ code: "not_live" });
      await expect(session.setWorkspaceTitle("ws_contract", "Synced Title")).rejects.toMatchObject({ code: "not_live" });

      await session.connect();
      await expect(session.inspectWorkspaceTitle("ws_contract")).resolves.toEqual({ found: true, title: "Existing Title" });
      await expect(session.inspectWorkspaceTitle("ws_missing")).resolves.toEqual({ found: false, title: null });

      await expect(session.setWorkspaceTitle("ws_contract", "Synced Task Title")).resolves.toEqual({ found: true, title: "Synced Task Title" });
      const request = WorkspaceTitleSetRequestSchema.parse(message(daemon.inbound, "workspace.title.set.request"));
      expect(request).toMatchObject({ workspaceId: "ws_contract", title: "Synced Task Title" });

      await expect(session.setWorkspaceTitle("ws_missing", "Ghost Title")).resolves.toEqual({ found: false, title: null });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("registers a complete DaemonControlAccess implementation on OfficialSession (A7)", async () => {
    const daemon = await host(true);
    const session = open(daemon.url);
    try {
      const access = getDaemonAccess(session);
      expect(access).not.toBeNull();
      const expectedMethods: Array<keyof DaemonControlAccess> = [
        "getServerInfoFeatures",
        "fetchWorkspaces",
        "findWorkspace",
        "createWorkspace",
        "setWorkspaceTitle",
        "inspectWorkspaceArchive",
        "archiveWorkspace",
        "undoWorkspaceArchive",
        "inspectWorkspaceRecovery",
        "restoreWorkspace",
        "getDirectorySuggestions",
        "getBranchSuggestions",
        "fetchAgent",
        "createAgent",
        "unarchiveAgent",
        "refreshAgent",
        "sendMessage",
        "cancelAgent",
        "listAgentQueue",
        "withdrawAgentQueueItem",
        "promoteAgentQueueItem",
        "applyAgentConfig",
        "setAgentModel",
        "setAgentMode",
        "setAgentThinkingOption",
        "switchAgentProvider",
        "listCommands",
        "uploadFile",
        "buildAgentForkContext",
        "rewindAgent",
        "listProviderSubagents",
        "fetchProviderSubagentTimeline",
        "fetchAgentTimeline",
        "subscribeConnectionStatus",
        "subscribeDictationEvents",
        "startDictationStream",
        "sendDictationStreamChunk",
        "finishDictationStream",
        "cancelDictationStream",
      ];
      for (const method of expectedMethods) {
        expect(typeof access?.[method], `DaemonControlAccess.${method}`).toBe("function");
      }
      await session.connect();
      const features = access!.getServerInfoFeatures();
      expect(features).toMatchObject({
        agentConfigApply: true,
        providerSwitching: false,
        dictation: false,
        realtimeVoice: false,
      });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("decodes capabilities.voice and exchanges dictation_stream_* frames on the 0.22.4 wire protocol", async () => {
    const voiceHost = await dictationHost({
      dictation: { enabled: true, reason: "Ready" },
      voice: { enabled: true, reason: "Realtime enabled" },
    });
    const session = open(voiceHost.url);
    try {
      await session.connect();
      const access = getDaemonAccess(session)!;
      expect(access.getServerInfoFeatures()).toMatchObject({
        dictation: true,
        dictationReason: "Ready",
        realtimeVoice: true,
        realtimeVoiceReason: "Realtime enabled",
      });

      const acks: number[] = [];
      const unsub = access.subscribeDictationEvents!((ev) => {
        if (ev.type === "dictation_stream_ack") acks.push(ev.payload.ackSeq);
      });
      await access.startDictationStream!("dct_wire_1", "audio/pcm;rate=16000;bits=16");
      const startFrame = DictationStreamStartMessageSchema.parse(message(voiceHost.inbound, "dictation_stream_start"));
      expect(startFrame).toMatchObject({ dictationId: "dct_wire_1", format: "audio/pcm;rate=16000;bits=16" });

      const sampleAudio = Buffer.from([1, 0, 2, 0]).toString("base64");
      access.sendDictationStreamChunk!("dct_wire_1", 0, sampleAudio, "audio/pcm;rate=16000;bits=16");
      await new Promise((r) => setTimeout(r, 40));
      const chunkFrame = DictationStreamChunkMessageSchema.parse(message(voiceHost.inbound, "dictation_stream_chunk"));
      expect(chunkFrame).toMatchObject({ dictationId: "dct_wire_1", seq: 0, audio: sampleAudio, format: "audio/pcm;rate=16000;bits=16" });
      expect(acks).toContain(0);

      const finished = await access.finishDictationStream!("dct_wire_1", 0);
      expect(finished).toMatchObject({ dictationId: "dct_wire_1", text: "wire transcript ok" });
      const finishFrame = DictationStreamFinishMessageSchema.parse(message(voiceHost.inbound, "dictation_stream_finish"));
      expect(finishFrame).toMatchObject({ dictationId: "dct_wire_1", finalSeq: 0 });

      access.cancelDictationStream!("dct_wire_cancel");
      await new Promise((r) => setTimeout(r, 30));
      const cancelFrame = DictationStreamCancelMessageSchema.parse(message(voiceHost.inbound, "dictation_stream_cancel"));
      expect(cancelFrame).toMatchObject({ dictationId: "dct_wire_cancel" });
      unsub();
    } finally {
      await session.close();
      await voiceHost.close();
    }
  });
});

async function dictationHost(voice: {
  dictation: { enabled: boolean; reason: string };
  voice: { enabled: boolean; reason: string };
}): Promise<Host> {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "srv_voice_contract",
              features: { agentConfigApply: true },
              capabilities: { voice },
            },
          },
        }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      if (inner.type === "dictation_stream_start") {
        setTimeout(() => socket.send(JSON.stringify({
          type: "session",
          message: { type: "dictation_stream_ack", payload: { dictationId: inner.dictationId, ackSeq: -1 } },
        })), 10);
        return;
      }
      if (inner.type === "dictation_stream_chunk") {
        setTimeout(() => socket.send(JSON.stringify({
          type: "session",
          message: { type: "dictation_stream_ack", payload: { dictationId: inner.dictationId, ackSeq: inner.seq } },
        })), 10);
        return;
      }
      if (inner.type === "dictation_stream_finish") {
        setTimeout(() => {
          socket.send(JSON.stringify({
            type: "session",
            message: { type: "dictation_stream_finish_accepted", payload: { dictationId: inner.dictationId, timeoutMs: 5000 } },
          }));
          socket.send(JSON.stringify({
            type: "session",
            message: { type: "dictation_stream_final", payload: { dictationId: inner.dictationId, text: "wire transcript ok" } },
          }));
        }, 10);
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      http.close();
      await once(http, "close");
    },
  };
}

function open(url: string): DeskSession {
  const session = openLiveSession({ url, clientId: "folio-contract", connectTimeoutMs: 3000, reconnect: false });
  sessions.push(session);
  return session;
}

function message(inbound: Array<Record<string, unknown>>, type: string): Record<string, unknown> {
  const found = inbound.find((item) => item.type === type);
  if (!found) throw new Error(`missing ${type}`);
  return found;
}

async function host(allowApply: boolean, directory?: (hasCursor: boolean) => {
  entries: unknown[];
  pageInfo: { nextCursor: string | null; prevCursor: string | null; hasMore: boolean };
}, fetchOne?: (agentId: string) => { agent: unknown; project: null; error: string | null }, timeline?: TimelinePage | ((request: { direction?: string; cursor?: { epoch?: string; seq?: number } }) => TimelinePage), ledger?: {
  lifecycle?: boolean;
  hang?: boolean;
  snapshot?: Record<string, unknown> | null;
  error?: string | null;
  invalid?: boolean;
}, switching = false, providerOptionControls = false): Promise<Host> {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "srv_folio_contract",
              features: { agentConfigApply: allowApply, creationLifecycle: ledger?.lifecycle === true, workspaceMultiplicity: true, backgroundWorkspaces: true, wholeTurnTimeline: true, ...(switching ? { providerSwitching: true } : {}), ...(providerOptionControls ? { providerOptionControls: true } : {}) },
            },
          },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        socket.send(JSON.stringify({
          type: "pong",
          payload: {
            requestId: payload.requestId ?? "ping",
            serverReceivedAt: Date.now(),
            serverSentAt: Date.now(),
          },
        }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const reply = (body: unknown) => {
        // Reply on a later turn. The waiter is registered before the write; this mock still
        // keeps the response off the inbound handler stack.
        setTimeout(() => socket.send(JSON.stringify(body)), 15);
      };
      if (inner.type === "archive_agent_request" || inner.type === "archive_workspace_request") {
        if (inner.type === "archive_agent_request" && inner.agentId === "agt_no_confirmation") return;
        const archivedAt = "2026-11-30T00:00:00.000Z";
        const result = inner.type === "archive_agent_request"
          ? { type: "agent_archived", payload: { requestId, agentId: inner.agentId, archivedAt } }
          : { type: "archive_workspace_response", payload: { requestId, workspaceId: inner.workspaceId, archivedAt: inner.workspaceId === "ws_missing" ? null : archivedAt, error: inner.workspaceId === "ws_missing" ? "Workspace not found" : null } };
        reply({ type: "session", message: result });
        return;
      }
      if (inner.type === "send_agent_message_request") {
        reply({ type: "session", message: { type: "send_agent_message_response", payload: { requestId, agentId: inner.agentId, messageId: inner.messageId, accepted: true, deliveryStatus: "queued", error: null } } });
        return;
      }
      if (inner.type === "agent.provider.switch.request") {
        reply({ type: "session", message: { type: "agent.provider.switch.response", payload: { requestId, agentId: inner.agentId, accepted: true, error: null } } });
        return;
      }
      if (inner.type === "fetch_agents_request" && directory) {
        const request = FetchAgentsRequestMessageSchema.parse(inner);
        reply({ type: "session", message: { type: "fetch_agents_response", payload: { requestId, ...directory(Boolean(request.page?.cursor)) } } });
        return;
      }
      if (inner.type === "fetch_agent_request" && fetchOne) {
        reply({ type: "session", message: { type: "fetch_agent_response", payload: { requestId, ...fetchOne(String(inner.agentId)) } } });
        return;
      }
      if (inner.type === "fetch_agent_timeline_request" && timeline) {
        const request = FetchAgentTimelineRequestMessageSchema.parse(inner);
        const page = typeof timeline === "function" ? timeline(request) : timeline;
        const cursor = page.startCursor ?? { epoch: "epoch", seq: 1 };
        reply({ type: "session", message: { type: "fetch_agent_timeline_response", payload: {
          requestId, agentId: inner.agentId, direction: request.direction ?? "tail", projection: "projected", epoch: cursor.epoch,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 }, startCursor: cursor, endCursor: page.endCursor ?? cursor,
          reset: false, staleCursor: false, gap: false, hasOlder: false, hasNewer: false, error: null, ...page,
        } } });
        return;
      }
      if (inner.type === "creation.subscribe.request") {
        if (!ledger || ledger.hang) return;
        const payload = ledger.invalid
          ? { requestId, snapshot: { phase: "nope" }, error: null }
          : {
            requestId,
            snapshot: ledger.snapshot === undefined ? null : ledger.snapshot,
            error: ledger.error ?? null,
          };
        reply({ type: "session", message: { type: "creation.subscribe.response", payload } });
        return;
      }
      if (inner.type === "create_agent_request") {
        const agent = agentSnapshot();
        if (typeof inner.workspaceId === "string") {
          agent.workspaceId = inner.workspaceId;
          agent.cwd = "/work/app/.paseo/worktrees/folio";
        }
        reply({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "agent_created",
              requestId,
              agentId: "agt_contract",
              agent,
            },
          },
        });
        return;
      }
      if (inner.type === "fetch_workspaces_request") {
        const active = {
          id: "ws_contract",
          projectId: "prj_contract",
          projectDisplayName: "合同",
          projectRootPath: "/work/app",
          workspaceDirectory: "/work/app/.paseo/worktrees/folio",
          projectKind: "git",
          workspaceKind: "worktree",
          name: "folio",
          title: "Existing Title",
          status: "running",
          activityAt: null,
          archivingAt: null,
          scripts: [],
        };
        reply({
          type: "session",
          message: {
            type: "fetch_workspaces_response",
            payload: {
              requestId,
              entries: [active],
              pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
            },
          },
        });
        return;
      }
      if (inner.type === "workspace.title.set.request") {
        const missing = inner.workspaceId === "ws_missing";
        reply({
          type: "session",
          message: {
            type: "workspace.title.set.response",
            payload: {
              requestId,
              workspaceId: String(inner.workspaceId ?? ""),
              accepted: !missing,
              title: missing ? null : (typeof inner.title === "string" ? inner.title : null),
              error: missing ? "workspace_not_found" : null,
            },
          },
        });
        return;
      }
      if (inner.type === "agent.config.apply.request") {
        reply({
          type: "session",
          message: {
            type: "agent.config.apply.response",
            payload: {
              requestId,
              agentId: inner.agentId,
              accepted: allowApply,
              error: allowApply ? null : "apply unavailable",
            },
          },
        });
        return;
      }
      if (inner.type === "set_agent_model_request" || inner.type === "set_agent_thinking_request" || inner.type === "set_agent_mode_request") {
        const responseType = String(inner.type).replace("_request", "_response");
        reply({
          type: "session",
          message: {
            type: responseType,
            payload: { requestId, agentId: inner.agentId, accepted: true, error: null },
          },
        });
        return;
      }
      if (inner.type === "update_agent_request") {
        reply({
          type: "session",
          message: {
            type: "update_agent_response",
            payload: {
              requestId,
              agentId: inner.agentId,
              accepted: true,
              error: null,
            },
          },
        });
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function agentSnapshot(): Record<string, unknown> {
  const now = "2026-11-25T00:00:00.000Z";
  return {
    id: "agt_contract",
    provider: "omp",
    cwd: "/work/app",
    model: "viate/grok-4.7",
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    status: "idle",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "contract",
  };
}

async function scheduleHost(failList: boolean | "invalid" = false): Promise<Host> {
  const inbound: Array<Record<string, unknown>> = [];
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  let alive = false;
  const schedule = {
    id: "sch_contract",
    name: "早报",
    prompt: "汇总",
    cadence: { type: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    target: {
      type: "new-agent",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", modeId: "full" },
    },
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    nextRunAt: "2026-11-27T01:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: "2026-12-01T01:00:00.000Z",
    maxRuns: 2,
    runs: [] as Array<Record<string, unknown>>,
  };
  sockets.on("connection", (socket) => {
    socket.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") return;
      const envelope = parsed as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: { type: "status", payload: { status: "server_info", protocolVersion: 1, serverId: "srv_sched", features: {} } },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        socket.send(JSON.stringify({ type: "pong", payload: { requestId: payload.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() } }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const reply = (type: string, payload: Record<string, unknown>) => {
        // Reply on a later turn. The waiter is registered before the write; this mock still
        // keeps the response off the inbound handler stack.
        setTimeout(() => socket.send(JSON.stringify({ type: "session", message: { type, payload } })), 15);
      };
      if (inner.type === "schedule/list") {
        if (failList === "invalid") {
          reply("schedule/list/response", { requestId, error: null });
          return;
        }
        reply("schedule/list/response", {
          requestId,
          schedules: failList || !alive ? [] : [summaryOf(schedule)],
          error: failList ? "unknown message type: schedule/list" : null,
        });
        return;
      }
      if (inner.type === "schedule/create") {
        alive = true;
        schedule.prompt = String(inner.prompt);
        schedule.target = inner.target as typeof schedule.target;
        reply("schedule/create/response", { requestId, schedule: summaryOf(schedule), error: null });
        return;
      }
      if (inner.type === "schedule/inspect" || inner.type === "schedule/update") {
        if (inner.type === "schedule/update" && inner.newAgentConfig && typeof inner.newAgentConfig === "object") {
          const patch = inner.newAgentConfig as Record<string, unknown>;
          const config: Record<string, unknown> = { ...schedule.target.config };
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete config[key];
            else config[key] = value;
          }
          schedule.target = { type: "new-agent", config: config as typeof schedule.target.config };
        }
        if (typeof inner.prompt === "string") schedule.prompt = inner.prompt;
        if (inner.cadence && typeof inner.cadence === "object") schedule.cadence = inner.cadence as typeof schedule.cadence;
        reply(inner.type === "schedule/inspect" ? "schedule/inspect/response" : "schedule/update/response", {
          requestId,
          schedule,
          error: null,
        });
        return;
      }
      if (inner.type === "schedule/logs") {
        reply("schedule/logs/response", { requestId, runs: schedule.runs, error: null });
        return;
      }
      if (inner.type === "schedule/pause" || inner.type === "schedule/resume") {
        schedule.status = inner.type === "schedule/pause" ? "paused" : "active";
        reply(inner.type === "schedule/pause" ? "schedule/pause/response" : "schedule/resume/response", {
          requestId,
          schedule: summaryOf(schedule),
          error: null,
        });
        return;
      }
      if (inner.type === "schedule/run-once") {
        schedule.runs.push({
          id: "srun_contract",
          scheduledFor: "2026-11-26T01:00:00.000Z",
          startedAt: "2026-11-26T01:00:00.000Z",
          endedAt: "2026-11-26T01:00:01.000Z",
          status: "succeeded",
          agentId: null,
          workspaceId: null,
          output: "ok",
          error: null,
        });
        reply("schedule/run-once/response", { requestId, schedule, error: null });
        return;
      }
      if (inner.type === "schedule/delete") {
        alive = false;
        reply("schedule/delete/response", { requestId, scheduleId: String(inner.scheduleId), error: null });
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function summaryOf(schedule: { runs: unknown }): Record<string, unknown> {
  const { runs: _runs, ...summary } = schedule as { runs: unknown } & Record<string, unknown>;
  return summary;
}
