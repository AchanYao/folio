import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { SendAgentMessageRequestSchema } from "@getpaseo/protocol/messages";
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";

type MockDaemonOptions = {
  nonAgentMessageQueue: boolean;
  agentMessageQueue?: boolean;
  queueItems?: Array<{ id: string; seq: number; enqueuedAt: string; text: string }>;
  timelineEntries?: Array<Record<string, unknown>>;
  timelinePages?: Array<{
    entries: Array<Record<string, unknown>>;
    hasOlder: boolean;
    startCursor: { epoch: string; seq: number } | null;
  }>;
  timelineGap?: boolean;
};

type MockDaemon = {
  url: string;
  inbound: Array<Record<string, unknown>>;
  close: () => Promise<void>;
};

const sessions: DeskSession[] = [];

afterEach(async () => {
  while (sessions.length) {
    const session = sessions.shift();
    if (session) await session.close().catch(() => undefined);
  }
});

async function startMockDaemon(options: MockDaemonOptions): Promise<MockDaemon> {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const inbound: Array<Record<string, unknown>> = [];

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const envelope = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const sendSession = (payload: Record<string, unknown>) => {
        ws.send(JSON.stringify({ type: "session", message: payload }));
      };

      if (envelope.type === "hello") {
        sendSession({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_wire_test",
            version: "0.22.4",
            protocolVersion: 1,
            features: {
              nonAgentMessageQueue: options.nonAgentMessageQueue,
              agentMessageQueue: options.agentMessageQueue ?? options.nonAgentMessageQueue,
            },
          },
        });
        return;
      }

      if (envelope.type === "ping") {
        const payload = envelope.payload && typeof envelope.payload === "object" ? envelope.payload as { requestId?: string } : {};
        ws.send(JSON.stringify({
          type: "pong",
          payload: { requestId: payload.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() },
        }));
        return;
      }

      const msg = envelope.type === "session" && envelope.message && typeof envelope.message === "object"
        ? envelope.message as Record<string, unknown>
        : null;
      if (!msg || typeof msg.type !== "string") return;
      inbound.push(msg);

      if (msg.type === "send_agent_message_request") {
        sendSession({
          type: "send_agent_message_response",
          payload: {
            requestId: msg.requestId,
            agentId: msg.agentId,
            accepted: true,
            deliveryStatus: msg.activeTurnBehavior === "queue" ? "queued" : undefined,
            messageId: msg.messageId,
            activeTurnBehavior: msg.activeTurnBehavior,
            error: null,
          },
        });
        return;
      }

      if (msg.type === "agent.queue.sync.request") {
        const items = options.queueItems ?? [];
        sendSession({
          type: "agent.queue.sync.response",
          payload: {
            requestId: msg.requestId,
            sync: { mode: "snapshot", epoch: "q_ep_1", headSeq: items.length },
            snapshot: {
              items: items.map((item, idx) => ({
                seq: idx + 1,
                value: {
                  id: item.id,
                  seq: item.seq,
                  enqueuedAt: item.enqueuedAt,
                  text: item.text,
                  sender: { kind: "user" },
                  held: false,
                  state: "queued",
                },
              })),
              meta: { held: false },
            },
            error: null,
          },
        });
        return;
      }

      if (msg.type === "fetch_agent_timeline_request") {
        const agentId = String(msg.agentId);
        const pages = options.timelinePages;
        const pageIndex = pages
          ? (msg.direction === "before" && msg.cursor && typeof msg.cursor === "object"
            ? Math.min(pages.length - 1, Math.max(0, pages.findIndex((p) => p.startCursor?.seq === (msg.cursor as { seq?: number }).seq) + 1))
            : 0)
          : -1;
        const pageData = pageIndex >= 0 ? pages![pageIndex]! : null;
        const entries = pageData ? pageData.entries : (options.timelineEntries ?? []);
        sendSession({
          type: "fetch_agent_timeline_response",
          payload: {
            requestId: msg.requestId,
            agentId,
            epoch: "ep_1",
            direction: msg.direction ?? "tail",
            projection: "projected",
            window: { minSeq: 1, maxSeq: Math.max(1, entries.length), nextSeq: Math.max(2, entries.length + 1) },
            entries,
            hasOlder: pageData ? pageData.hasOlder : false,
            hasNewer: false,
            reset: false,
            gap: options.timelineGap === true,
            staleCursor: false,
            startCursor: pageData ? pageData.startCursor : null,
            endCursor: null,
            agent: {
              id: agentId,
              provider: "codex",
              cwd: "/work/app",
              model: "gpt-5",
              status: "idle",
              createdAt: "2026-12-27T10:00:00.000Z",
              updatedAt: "2026-12-27T10:00:00.000Z",
              lastUserMessageAt: null,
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
              title: "Ordinary Chat",
            },
            error: null,
          },
        });
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function open(url: string): DeskSession {
  const session = openLiveSession({ url, clientId: "folio-wire-test", reconnect: false, connectTimeoutMs: 3_000 });
  sessions.push(session);
  return session;
}

describe("session watch locked Paseo SDK wire contract", () => {
  it("sends activeTurnBehavior=queue with deterministic messageId when host supports nonAgentMessageQueue", async () => {
    const daemon = await startMockDaemon({ nonAgentMessageQueue: true });
    const session = open(daemon.url);
    try {
      await session.connect();
      await session.send("agt_ordinary", "Folio task reminder", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s12:abcdef0123",
        activeTurnBehavior: "queue",
      });
      const raw = daemon.inbound.find((item) => item.type === "send_agent_message_request");
      expect(raw).toBeTruthy();
      const parsed = SendAgentMessageRequestSchema.parse(raw);
      expect(parsed).toMatchObject({
        agentId: "agt_ordinary",
        text: "Folio task reminder",
        messageId: "folio-watch:sw_1:g1:completed:r1:s12:abcdef0123",
        activeTurnBehavior: "queue",
      });
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("refuses to send activeTurnBehavior=queue when host lacks nonAgentMessageQueue instead of interrupting", async () => {
    const daemon = await startMockDaemon({ nonAgentMessageQueue: false });
    const session = open(daemon.url);
    try {
      await session.connect();
      await expect(session.send("agt_ordinary", "Folio task reminder", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s12:abcdef0123",
        activeTurnBehavior: "queue",
      })).rejects.toThrow(/queue/i);
      expect(daemon.inbound.filter((item) => item.type === "send_agent_message_request")).toEqual([]);
    } finally {
      await session.close();
      await daemon.close();
    }
  });

  it("verifies queued, timeline-admitted, legacy-wake, absent, and gap delivery states via public SDK", async () => {
    const queuedDaemon = await startMockDaemon({
      nonAgentMessageQueue: true,
      queueItems: [
        {
          id: "folio-watch:sw_1:g1:attention:r1:s5:1234567890",
          seq: 1,
          enqueuedAt: "2026-12-27T10:05:00.000Z",
          text: "queued reminder",
        },
      ],
    });
    const s1 = open(queuedDaemon.url);
    try {
      await s1.connect();
      const res = await s1.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_1:g1:attention:r1:s5:1234567890",
      });
      expect(res).toEqual({ status: "confirmed", matchedLegacy: false });
    } finally {
      await s1.close();
      await queuedDaemon.close();
    }

    const legacyDaemon = await startMockDaemon({
      nonAgentMessageQueue: true,
      timelineEntries: [
        {
          provider: "codex",
          seq: 10,
          seqStart: 10,
          seqEnd: 10,
          sourceSeqRanges: [{ startSeq: 10, endSeq: 10 }],
          collapsed: [],
          turnId: "turn_1",
          timestamp: "2026-12-27T10:06:00.000Z",
          item: {
            type: "user_message",
            text: "legacy wake",
            clientMessageId: "folio-wake:tsk_abc:agt_1",
          },
        },
      ],
    });
    const s2 = open(legacyDaemon.url);
    try {
      await s2.connect();
      const hit = await s2.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s10:abcdef0123",
        legacyExactIds: ["folio-wake:tsk_abc:agt_1"],
      });
      expect(hit).toEqual({ status: "confirmed", matchedLegacy: true });

      const miss = await s2.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_other:g1:completed:r1:s10:abcdef0123",
        legacyExactIds: ["folio-wake:tsk_other:agt_1"],
      });
      expect(miss).toEqual({ status: "not_found" });
    } finally {
      await s2.close();
      await legacyDaemon.close();
    }

    const gapDaemon = await startMockDaemon({
      nonAgentMessageQueue: true,
      timelineGap: true,
    });
    const s3 = open(gapDaemon.url);
    try {
      await s3.connect();
      const unknown = await s3.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s10:abcdef0123",
      });
      expect(unknown).toEqual({ status: "unknown" });
    } finally {
      await s3.close();
      await gapDaemon.close();
    }

    // B4: hasOlder=true without scanning past sentNotBeforeIso MUST return unknown (never not_found)!
    const truncatedDaemon = await startMockDaemon({
      nonAgentMessageQueue: true,
      timelinePages: [
        {
          entries: [{
            provider: "codex",
            seq: 50,
            seqStart: 50,
            seqEnd: 50,
            sourceSeqRanges: [{ startSeq: 50, endSeq: 50 }],
            collapsed: [],
            turnId: "turn_50",
            timestamp: "2026-12-27T10:10:00.000Z",
            item: { type: "user_message", text: "newer msg", clientMessageId: "other_msg" },
          }],
          hasOlder: true,
          startCursor: null,
        },
      ],
    });
    const s4 = open(truncatedDaemon.url);
    try {
      await s4.connect();
      const truncated = await s4.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s10:abcdef0123",
        sentNotBeforeIso: "2026-12-27T10:05:00.000Z",
      });
      expect(truncated).toEqual({ status: "unknown" });
    } finally {
      await s4.close();
      await truncatedDaemon.close();
    }

    // B4 + B3: multi-page direction="before" scans page 2 to prove absence or detect semantic conflict!
    const pagedDaemon = await startMockDaemon({
      nonAgentMessageQueue: true,
      timelinePages: [
        {
          entries: [{
            provider: "codex",
            seq: 50,
            seqStart: 50,
            seqEnd: 50,
            sourceSeqRanges: [{ startSeq: 50, endSeq: 50 }],
            collapsed: [],
            turnId: "turn_50",
            timestamp: "2026-12-27T10:10:00.000Z",
            item: { type: "user_message", text: "chat turn", clientMessageId: "msg_50" },
          }],
          hasOlder: true,
          startCursor: { epoch: "ep_1", seq: 50 },
        },
        {
          entries: [{
            provider: "codex",
            seq: 20,
            seqStart: 20,
            seqEnd: 20,
            sourceSeqRanges: [{ startSeq: 20, endSeq: 20 }],
            collapsed: [],
            turnId: "turn_20",
            timestamp: "2026-12-27T10:04:00.000Z",
            item: { type: "user_message", text: "[Folio 任务已阻塞] Blocked (tsk_abc)", clientMessageId: "folio-wake:tsk_abc:agt_1" },
          }],
          hasOlder: true,
          startCursor: { epoch: "ep_1", seq: 20 },
        },
      ],
    });
    const s5 = open(pagedDaemon.url);
    try {
      await s5.connect();
      // Scanned past sentNotBeforeIso (10:05 > 10:04) -> proven not_found for unique watch ID
      const provenAbsent = await s5.inspectMessageDelivery!("agt_1", {
        messageId: "folio-watch:sw_1:g1:completed:r1:s10:abcdef0123",
        sentNotBeforeIso: "2026-12-27T10:05:00.000Z",
      });
      expect(provenAbsent).toEqual({ status: "not_found" });

      // Coordinated folio-wake occupied by [Folio 任务已阻塞] when checking completed -> conflict!
      const conflict = await s5.inspectMessageDelivery!("agt_1", {
        messageId: "folio-wake:tsk_abc:agt_1",
        coordinatedMessageId: true,
        expectedTextPrefixes: ["[Folio 任务提醒] 任务已完成", "[Folio 任务已完成]"],
        legacySinceIso: "2026-12-27T10:05:00.000Z",
        sentNotBeforeIso: "2026-12-27T10:05:00.000Z",
      });
      expect(conflict).toEqual({ status: "conflict" });
    } finally {
      await s5.close();
      await pagedDaemon.close();
    }
  });
});
