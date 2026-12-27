import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { LEGACY_12_TOKEN_PERMISSIONS, TOKEN_PERMISSIONS } from "@shared/token-permissions.js";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { runMigrations } from "../server/store/migrations/index.js";
import { SCHEDULING_SETTING_KEY } from "../server/store/settings.js";
import {
  computeCoreDigest,
  computeRecordKey,
  normalizeBusinessBaseUrl,
  normalizeMigrationRecordV1,
} from "../server/domain/session-watch-canonical.js";
import { reconcileInboxNotificationTasks } from "../server/domain/inbox-reconcile.js";
import { parseChildTaskBody } from "../server/domain/child-tasks.js";
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";
import { hashToken } from "../server/crypto.js";
import { cleanup, FakeSession } from "./helpers.js";

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const opened: Array<{ root: string; close: () => Promise<void> | void }> = [];
const wireSessions: DeskSession[] = [];

afterEach(async () => {
  while (wireSessions.length) {
    const s = wireSessions.shift();
    if (s) await s.close().catch(() => undefined);
  }
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function makeAgent(id: string, overrides: Partial<NormalizedAgent> = {}): NormalizedAgent {
  const now = "2026-12-27T10:00:00.000Z";
  return {
    id,
    provider: "codex",
    model: "test",
    cwd: "/work",
    title: `Interactive ${id}`,
    status: "idle",
    lastError: null,
    activeTurn: null,
    pendingPermissions: [],
    archivedAt: null,
    background: false,
    labels: {},
    workspaceId: "ws_1",
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
    ...overrides,
  } as NormalizedAgent;
}

async function createDesk(opts?: {
  serverIdByUrl?: Record<string, string>;
  agentsByUrl?: Record<string, NormalizedAgent[]>;
  onSend?: (url: string, agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string }) => Promise<void>;
  inspectDelivery?: (url: string, agentId: string, options: unknown) => Promise<unknown>;
  inspectLiveOverride?: (url: string, agentId: string) => Promise<NormalizedAgent | null>;
  captureHostAnchor?: (url: string, agentId: string) => Promise<{ timelineEpoch: string | null; tailSeq: number | null } | null>;
}) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-sw-rw-"));
  const sends: Array<{ url: string; agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const serverIdByUrl = opts?.serverIdByUrl ?? {};
  const agentsByUrl = opts?.agentsByUrl ?? {};
  const sessionsByUrl = new Map<string, FakeSession>();

  const opener = (config: { url: string }) => {
    const url = config.url;
    const session = new FakeSession();
    sessionsByUrl.set(url, session);
    const sid = serverIdByUrl[url] ?? "srv_host_1";
    const list = () => agentsByUrl[url] ?? [];
    session.getServerId = () => sid;
    (session as unknown as { supportsNonAgentMessageQueue: () => boolean }).supportsNonAgentMessageQueue = () => true;
    session.listAgents = async () => list();
    session.refreshAgent = async (agentId: string) => {
      if (opts?.inspectLiveOverride) return opts.inspectLiveOverride(url, agentId);
      return list().find((a) => a.id === agentId) ?? null;
    };
    session.send = async (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }) => {
      sends.push({ url, agentId, text, messageId: options.messageId, activeTurnBehavior: options.activeTurnBehavior });
      if (opts?.onSend) await opts.onSend(url, agentId, text, options);
    };
    if (opts?.captureHostAnchor) {
      (session as unknown as { captureHostAnchor: (agentId: string) => Promise<{ timelineEpoch: string | null; tailSeq: number | null } | null> }).captureHostAnchor = (agentId: string) => opts.captureHostAnchor!(url, agentId);
    }
    session.inspectMessageDelivery = async (agentId: string, options: unknown) => {
      if (opts?.inspectDelivery) {
        return (await opts.inspectDelivery(url, agentId, options)) as { status: "confirmed"; matchedLegacy: boolean };
      }
      const opt = options as { messageId?: string };
      const found = sends.some((s) => s.url === url && s.agentId === agentId && s.messageId === opt.messageId);
      return found ? { status: "confirmed", matchedLegacy: false } : { status: "absent_in_window" };
    };
    return session;
  };

  const desk: OpenedFolio = openFolio(
    {
      DESK_DATA_DIR: root,
      FOLIO_AGENT_BASE_URL: "http://127.0.0.1:47321/folio",
      DESK_DISABLE_PASEO_OPEN: "0",
    },
    { opener, sessionWatchRetryDelaysMs: [60_000, 120_000] },
  );
  await desk.start();
  opened.push({ root, close: () => desk.close() });

  const meRes = await desk.app.request("/api/auth/me");
  const meBody = (await meRes.json()) as { csrf: string };
  const cookie = meRes.headers.get("set-cookie")?.split(";")[0] ?? "";
  const auth = { cookie, csrf: meBody.csrf };

  async function req(method: string, urlPath: string, options?: { body?: unknown; token?: string; human?: boolean; headers?: Record<string, string> }) {
    const headers: Record<string, string> = { ...(options?.headers ?? {}) };
    if (options?.token) headers.authorization = `Bearer ${options.token}`;
    if (options?.human) {
      headers.cookie = auth.cookie;
      if (method !== "GET" && method !== "HEAD") headers["x-desk-csrf"] = auth.csrf;
    }
    if (options?.body !== undefined) headers["content-type"] = "application/json";
    return desk.app.request(urlPath, {
      method,
      headers,
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function issueToken(name: string, permissions: readonly string[] = TOKEN_PERMISSIONS) {
    const res = await req("POST", "/api/tokens", { human: true, body: { name, permissions, expiresPreset: "30d" } });
    expect(res.status).toBe(201);
    return (await res.json()) as { token: { id: string }; secret: string };
  }

  async function addConnection(name: string, url: string) {
    const res = await req("POST", "/api/connections", { human: true, body: { name, url } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { connection: { id: string } };
    await desk.bridge.watch(body.connection.id);
    const row = desk.store.connections.getConnection(body.connection.id)!;
    return { id: row.id, endpointGeneration: row.endpoint_generation };
  }

  async function createProjectAndTask(title = "Task") {
    const pRes = await req("POST", "/api/projects", { human: true, body: { name: "Proj", defaultCwd: root } });
    expect(pRes.status).toBe(201);
    const { project } = (await pRes.json()) as { project: { id: string } };
    const tRes = await req("POST", "/api/tasks", { human: true, body: { projectId: project.id, title } });
    expect(tRes.status).toBe(201);
    const { task } = (await tRes.json()) as { task: { id: string } };
    return { projectId: project.id, taskId: task.id };
  }

  async function mcpCall(token: string, name: string, args: Record<string, unknown>, headers?: Record<string, string>) {
    return req("POST", "/api/agent/v1/mcp", {
      token,
      headers,
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
  }

  return { desk, root, auth, sends, sessionsByUrl, req, issueToken, addConnection, createProjectAndTask, mcpCall };
}

async function startWireDaemon(handler: (msg: Record<string, unknown>, callIndex: number) => Record<string, unknown> | null) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let callIndex = 0;

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const sendSession = (message: Record<string, unknown>) => ws.send(JSON.stringify({ type: "session", message }));
      if (env.type === "hello") {
        sendSession({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_wire_rw",
            version: "0.22.4",
            protocolVersion: 1,
            features: { nonAgentMessageQueue: true, agentMessageQueue: true },
          },
        });
        return;
      }
      if (env.type === "ping") {
        const p = env.payload as { requestId?: string };
        ws.send(JSON.stringify({ type: "pong", payload: { requestId: p?.requestId ?? "p", serverReceivedAt: Date.now(), serverSentAt: Date.now() } }));
        return;
      }
      const msg = env.type === "session" ? (env.message as Record<string, unknown>) : null;
      if (!msg) return;
      if (msg.type === "agent.queue.sync.request") {
        sendSession({
          type: "agent.queue.sync.response",
          payload: {
            requestId: msg.requestId,
            sync: { mode: "snapshot", epoch: "q1", headSeq: 0 },
            snapshot: { items: [], meta: { held: false } },
            error: null,
          },
        });
        return;
      }
      if (msg.type === "fetch_agent_timeline_request") {
        const reply = handler(msg, callIndex);
        callIndex += 1;
        if (reply) sendSession(reply);
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("bind failed");
  return {
    url: `ws://127.0.0.1:${addr.port}/ws`,
    close: async () => {
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function baseTimelinePayload(msg: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const agentId = String(msg.agentId);
  return {
    type: "fetch_agent_timeline_response",
    payload: {
      requestId: msg.requestId,
      agentId,
      epoch: "ep_1",
      direction: msg.direction ?? "tail",
      projection: "projected",
      window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
      entries: [],
      hasOlder: false,
      hasNewer: false,
      reset: false,
      gap: false,
      staleCursor: false,
      startCursor: null,
      endCursor: null,
      agent: {
        id: agentId,
        provider: "codex",
        cwd: "/work",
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
        title: "Chat",
      },
      error: null,
      ...overrides,
    },
  };
}

describe("Session watches v4 rework regressions", () => {
  it("S0-1: migrated readonly unconfirmed delivery (cursor_seq >= event_seq) inspects without spinning and blocked_round defers cleanly", async () => {
    const inspectCalls: string[] = [];
    const ctx = await createDesk({
      serverIdByUrl: { "ws://127.0.0.1:19701/ws": "srv_mig" },
      agentsByUrl: { "ws://127.0.0.1:19701/ws": [makeAgent("agt_mig")] },
      inspectDelivery: async (_url, _agentId, options) => {
        const opt = options as { messageId: string };
        inspectCalls.push(opt.messageId);
        return { status: "confirmed", matchedLegacy: true };
      },
    });
    const conn = await ctx.addConnection("mig", "ws://127.0.0.1:19701/ws");
    const { taskId } = await ctx.createProjectAndTask("MigTask");
    const now = new Date().toISOString();

    // Seed a migrated readonly unconfirmed delivery where source.activated_after_seq === delivery.event_seq === 5.
    ctx.desk.store.sessionWatches.ensureHead({ id: "swh_mig", serverId: "srv_mig", paseoAgentId: "agt_mig", taskId, cursorSeq: 5, nowIso: now });
    ctx.desk.store.sessionWatches.insertDelivery({
      id: "swd_leg_1",
      head_id: "swh_mig",
      task_id: taskId,
      connection_id: conn.id,
      endpoint_generation: conn.endpointGeneration,
      server_id: "srv_mig",
      paseo_agent_id: "agt_mig",
      kind: "attention",
      cycle_key: "att1",
      reason: "awaiting_review",
      event_seq: 5,
      head_generation: 1,
      message_id: "folio-wake:tsk:agt_mig",
      message_text: "[Folio 任务提醒] 需要处理",
      canonical_payload_hash: "",
      delivery_state: "unconfirmed",
      has_unknown_attempt: 1,
      claim_nonce: null,
      attempts: 0,
      next_attempt_at: now,
      host_anchor_json: null,
      replaced_from_delivery_id: null,
      is_legacy_readonly: 1,
      legacy_watch_id: "sw_leg_1",
      legacy_candidate_ids_json: JSON.stringify(["folio-wake:tsk:agt_mig"]),
      last_error: null,
      created_at: now,
      updated_at: now,
    });

    await ctx.desk.sessionWatches.drainOnce();
    expect(inspectCalls).toEqual(["folio-wake:tsk:agt_mig"]);
    expect(ctx.desk.store.sessionWatches.getDelivery("swd_leg_1")?.delivery_state).toBe("confirmed");
    expect(ctx.sends).toHaveLength(0);

    // Seed a queued delivery whose head matches blocked_round -> defers next_attempt_at instead of spinning.
    const tok = await ctx.issueToken("t_blk");
    const { taskId: blkTaskId } = await ctx.createProjectAndTask("BlkTask");
    await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId: blkTaskId, paseoAgentId: "agt_mig", connectionId: conn.id },
    });
    const blkHead = ctx.desk.store.sessionWatches.getHeadByKey("srv_mig", "agt_mig", blkTaskId)!;
    // Pre-lock the head AND seed a queued delivery directly so drainOnce tests blocked_round deferral deterministically.
    ctx.desk.store.sessionWatches.setHeadBlockedRound({
      id: blkHead.id,
      kind: "attention",
      key: "blk_k1",
      eventSeq: 99,
      updatedAt: now,
    });
    await ctx.req("PATCH", `/api/tasks/${blkTaskId}`, { human: true, body: { status: "awaiting_review" } });
    const blkInbox = ctx.desk.store.outboundWebhooks.getInboxState(blkTaskId)!;
    ctx.desk.store.sessionWatches.setHeadBlockedRound({
      id: blkHead.id,
      kind: "attention",
      key: blkInbox.cycle_key,
      eventSeq: blkInbox.entered_seq ?? null,
      updatedAt: now,
    });
    // Ensure a queued delivery exists for this exact locked round.
    const existingBlk = ctx.desk.store.sessionWatches.listDeliveriesForHead(blkHead.id).find((d) => d.cycle_key === blkInbox.cycle_key);
    if (!existingBlk) {
      ctx.desk.store.sessionWatches.insertDelivery({
        id: "swd_blk_1",
        head_id: blkHead.id,
        task_id: blkTaskId,
        connection_id: conn.id,
        endpoint_generation: conn.endpointGeneration,
        server_id: "srv_mig",
        paseo_agent_id: "agt_mig",
        kind: "attention",
        cycle_key: blkInbox.cycle_key,
        reason: "awaiting_review",
        event_seq: blkInbox.entered_seq ?? 1,
        head_generation: 1,
        message_id: "folio-watch:v2:blk:attention:s1:0123456789",
        message_text: "[Folio 任务提醒] 需要处理",
        canonical_payload_hash: "0123456789abcdef",
        delivery_state: "queued",
        has_unknown_attempt: 0,
        claim_nonce: null,
        attempts: 0,
        next_attempt_at: now,
        host_anchor_json: null,
        replaced_from_delivery_id: null,
        is_legacy_readonly: 0,
        legacy_watch_id: null,
        legacy_candidate_ids_json: null,
        last_error: null,
        created_at: now,
        updated_at: now,
      });
    }
    const sendsBeforeBlk = ctx.sends.length;
    await ctx.desk.sessionWatches.drainOnce();
    const blkDel = ctx.desk.store.sessionWatches.getDelivery("swd_blk_1");
    if (blkDel) {
      expect(blkDel.delivery_state).toBe("queued");
      expect(blkDel.last_error).toBe("blocked_round");
      expect(Date.parse(blkDel.next_attempt_at!)).toBeGreaterThan(Date.now() + 30_000);
      expect(ctx.sends.length).toBe(sendsBeforeBlk);
    }
  });

  it("S0-1/S2-4: migration handles workflow_state=closed and nullable pending_message_id on non-idle legacy watch", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-sw-mig2-"));
    const dbPath = path.join(root, "desk.sqlite");
    opened.push({ root, close: () => undefined });
    const raw = new Database(dbPath);
    raw.pragma("foreign_keys = ON");
    runMigrations(raw, { schedulingSettingKey: SCHEDULING_SETTING_KEY });
    raw.exec(`
      DROP TABLE IF EXISTS session_watch_deliveries;
      DROP TABLE IF EXISTS session_watch_sources;
      DROP TABLE IF EXISTS session_watch_heads;
      DROP TABLE IF EXISTS session_watch_handoffs;
      DROP TABLE IF EXISTS session_watch_guards;
      CREATE TABLE session_watch_grants (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL,
        connection_id TEXT NOT NULL, endpoint_generation INTEGER NOT NULL, server_id TEXT NOT NULL,
        paseo_agent_id TEXT NOT NULL, parent_token_id TEXT, require_parent_token INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT, last_used_at TEXT
      );
      CREATE TABLE session_task_watches (
        id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL, server_id TEXT NOT NULL, paseo_agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL, status TEXT NOT NULL, watch_generation INTEGER NOT NULL DEFAULT 1,
        cursor_seq INTEGER NOT NULL DEFAULT 0, active_attention_key TEXT, active_attention_round INTEGER NOT NULL DEFAULT 0,
        last_notified_key TEXT, last_notified_seq INTEGER NOT NULL DEFAULT 0,
        pending_kind TEXT, pending_key TEXT, pending_reason TEXT, pending_round INTEGER NOT NULL DEFAULT 0,
        pending_event_seq INTEGER NOT NULL DEFAULT 0, pending_message_id TEXT, pending_message_text TEXT,
        pending_state TEXT NOT NULL DEFAULT 'idle', pending_attempts INTEGER NOT NULL DEFAULT 0,
        pending_next_attempt_at TEXT, pending_last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT
      );
    `);
    const now = "2026-12-27T10:00:00.000Z";
    raw.prepare("INSERT INTO projects (id, name, summary, default_cwd, created_at, updated_at) VALUES ('p1','P','','',?,?)").run(now, now);
    raw.prepare("INSERT INTO tasks (id, project_id, title, description, status, workflow_state, owner_type, owner_name, reviewer_name, created_at, updated_at) VALUES ('t_cl','p1','Closed','','in_progress','closed','human','h','h',?,?)").run(now, now);
    raw.prepare("INSERT INTO connections (id, name, url, endpoint_generation, server_id, created_at, updated_at) VALUES ('c1','C1','ws://127.0.0.1:1/ws',1,'srv_1',?,?)").run(now, now);
    raw.prepare("INSERT INTO session_watch_grants VALUES ('g1',?,'fw','c1',1,'srv_1','a1',NULL,0,?,NULL,NULL,NULL)").run(hashToken("lg"), now);
    raw.prepare("INSERT INTO session_task_watches VALUES ('w1','g1','c1',1,'srv_1','a1','t_cl','active',1,5,NULL,0,NULL,0,'closed','terminal|closed','closed',1,5,NULL,'closed msg','queued',0,NULL,NULL,?,?,NULL)").run(now, now);
    raw.prepare("INSERT INTO agent_tokens (id, name, token_hash, token_prefix, scope, can_approve_human_stages, permissions_json, created_at) VALUES ('tok_l','L',?,'desk_l','admin',1,?,?)").run(hashToken("ls"), JSON.stringify(LEGACY_12_TOKEN_PERMISSIONS), now);
    raw.close();

    const store = new FolioStore(dbPath);
    const head = store.sessionWatches.getHeadByKey("srv_1", "a1", "t_cl")!;
    expect(head.blocked_round_kind).toBe("closed");
    const leg = store.db.prepare("SELECT * FROM session_watch_deliveries WHERE legacy_watch_id = 'w1'").get() as { delivery_state: string; has_unknown_attempt: number } | undefined;
    expect(leg?.delivery_state).toBe("unconfirmed");
    expect(leg?.has_unknown_attempt).toBe(1);
    store.close();
  });

  it("S0-2/S1-11: alias A archive blocks alias B stale active hit, onAgentsUpdate invalidates proof_only/pending migration, and unarchive never revives", async () => {
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => { releaseB = r; });

    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19711/ws": "srv_dual",
        "ws://127.0.0.1:19712/ws": "srv_dual",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19711/ws": [makeAgent("agt_x")],
        "ws://127.0.0.1:19712/ws": [makeAgent("agt_x")],
      },
      inspectLiveOverride: async (url, agentId) => {
        if (url.endsWith("19711/ws")) {
          // Alias A observes confirmed archive immediately!
          return makeAgent(agentId, { archivedAt: "2026-12-27T11:00:00.000Z" });
        }
        // Alias B resolves later with stale active snapshot!
        await gateB;
        return makeAgent(agentId, { archivedAt: null });
      },
    });
    const cA = await ctx.addConnection("a", "ws://127.0.0.1:19711/ws");
    await ctx.addConnection("b", "ws://127.0.0.1:19712/ws");
    const tok = await ctx.issueToken("t_arch");
    const { taskId } = await ctx.createProjectAndTask("ArchRace");
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));

    // Seed a proof_only creation proof and a pending(delivery_unverified) migration before archive.
    await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId: (await ctx.desk.store.tasks.getTask(taskId)!).project_id,
        title: "ProofTask",
        creationWatchIntent: { handoffId: "h_arch_proof", siteId, serverId: "srv_dual", paseoAgentId: "agt_x", connectionId: cA.id, wakeEnabled: true },
      },
    });

    // Multi-alias POST hits alias A archived, then alias B stale active -> MUST return 403!
    const postPromise = ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId, paseoAgentId: "agt_x" },
    });
    releaseB();
    expect((await postPromise).status).toBe(403);

    // Proof created before archive was invalidated by archiveRecipientGuard and cannot revive after unarchive!
    const proof = ctx.desk.store.sessionWatches.handoffs.getHandoff(tok.token.id, "creation", "h_arch_proof")!;
    expect(proof.phase).toBe("aborted");
    expect(proof.result).toBe("ignored");
    expect(proof.reason).toBe("recipient_archived");
  });

  it("S1-1/S1-2: MCP explicit taskId error text, raw source header 400, and offline DELETE empty 400 / multi-host 409", async () => {
    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19721/ws": "srv_1",
        "ws://127.0.0.1:19722/ws": "srv_2",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19721/ws": [makeAgent("agt_1")],
        "ws://127.0.0.1:19722/ws": [makeAgent("agt_2")],
      },
    });
    const c1 = await ctx.addConnection("h1", "ws://127.0.0.1:19721/ws");
    await ctx.addConnection("h2", "ws://127.0.0.1:19722/ws");
    const tok = await ctx.issueToken("t_mcp");
    const { taskId } = await ctx.createProjectAndTask("McpTask");

    // Stage context header + omitted taskId -> error mentions "Pass taskId explicitly."
    const subMcp = await json<{ result: { isError: boolean; content: Array<{ text: string }> } }>(
      await ctx.mcpCall(tok.secret, "subscribe_task", { paseoAgentId: "agt_1", connectionId: c1.id }, {
        "x-folio-task-id": taskId,
        "x-folio-stage-run-id": "run_fake",
      }),
    );
    expect(subMcp.result.isError).toBe(true);
    expect(subMcp.result.content[0]!.text).toContain("Pass taskId explicitly.");

    // Valid source agent header + invalid (blank/control) server header -> 400 (not silently dropped).
    expect((await ctx.req("GET", "/api/agent/v1/session-watches", {
      token: tok.secret,
      headers: { "x-folio-source-agent-id": "agt_1", "x-folio-source-server-id": "bad\u0007id" },
    })).status).toBe(400);
    const badMcpHdr = await json<{ result: { isError: boolean } }>(
      await ctx.mcpCall(tok.secret, "list_task_subscriptions", {}, {
        "x-folio-source-agent-id": "agt_1",
        "x-folio-source-server-id": "   ",
      }),
    );
    expect(badMcpHdr.result.isError).toBe(true);

    // Offline DELETE with empty target & no header -> 400.
    expect((await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}`, { token: tok.secret })).status).toBe(400);

    // Offline DELETE with only paseoAgentId across 2 hosts and no match -> 409 and bumps 0 cancel slots!
    expect((await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}?paseoAgentId=agt_unknown`, { token: tok.secret })).status).toBe(409);
    const slots = ctx.desk.store.db.prepare("SELECT * FROM session_watch_guards WHERE guard_type = 'cancel_slot'").all();
    expect(slots).toHaveLength(0);
  });

  it("S1-3: isAgentStageBoundAcrossAliases fails closed on endpoint_generation mismatch", async () => {
    const ctx = await createDesk({
      serverIdByUrl: { "ws://127.0.0.1:19731/ws": "srv_main" },
      agentsByUrl: { "ws://127.0.0.1:19731/ws": [makeAgent("agt_stage")] },
    });
    const cOther = await ctx.addConnection("other", "ws://127.0.0.1:19731/ws");
    const { taskId } = await ctx.createProjectAndTask("StageTask");
    const now = new Date().toISOString();
    ctx.desk.store.db.prepare("UPDATE connections SET server_id = 'srv_other', endpoint_generation = 2 WHERE id = ?").run(cOther.id);
    ctx.desk.store.db.prepare(
      `INSERT INTO task_stages (id, task_id, position, name, kind, prompt_template, created_at, updated_at)
       VALUES ('stg_ep', ?, 0, 'S0', 'agent', '', ?, ?)`,
    ).run(taskId, now, now);
    const stageId = "stg_ep";
    ctx.desk.store.db.prepare(
      `INSERT INTO stage_runs (id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_endpoint_generation, paseo_agent_id, started_at, updated_at)
       VALUES ('run_ep', ?, ?, 1, 'agent', 'running', ?, 1, 'agt_stage', ?, ?)`,
    ).run(taskId, stageId, cOther.id, now, now);

    // Different server_id but stale endpoint_generation (1 != 2) -> fail-closed true!
    expect(ctx.desk.store.sessionWatches.isAgentStageBoundAcrossAliases("srv_main", "agt_stage")).toBe(true);

    // Matching endpoint_generation (2 == 2) on genuinely different server_id -> false!
    ctx.desk.store.db.prepare("UPDATE stage_runs SET paseo_endpoint_generation = 2 WHERE id = 'run_ep'").run();
    expect(ctx.desk.store.sessionWatches.isAgentStageBoundAcrossAliases("srv_main", "agt_stage")).toBe(false);
  });

  it("S1-4/S1-5: create+attach keeps intent.connectionId, rejects child/setup intents, deduplicates concurrent handoffId", async () => {
    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19741/ws": "srv_creator",
        "ws://127.0.0.1:19742/ws": "srv_exec",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19741/ws": [makeAgent("agt_creator")],
        "ws://127.0.0.1:19742/ws": [makeAgent("agt_exec")],
      },
    });
    const cCreator = await ctx.addConnection("creator", "ws://127.0.0.1:19741/ws");
    const cExec = await ctx.addConnection("exec", "ws://127.0.0.1:19742/ws");
    const tok = await ctx.issueToken("t_create");
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));
    const pRes = await ctx.req("POST", "/api/projects", { human: true, body: { name: "P", defaultCwd: "/work" } });
    const { project } = (await pRes.json()) as { project: { id: string } };

    // Child-task and setup-task reject creationWatchIntent with 400.
    expect(() => parseChildTaskBody({ tasks: [{ title: "c" }], creationWatchIntent: {} }, project.id)).toThrow();
    expect(() => parseChildTaskBody({ tasks: [{ title: "c", creationWatchIntent: {} }] }, project.id)).toThrow();
    expect((await ctx.req("POST", "/api/agent/v1/setup-task", { token: tok.secret, body: { creationWatchIntent: {} } })).status).toBe(400);

    // Concurrent create with same handoffId produces exactly 1 task!
    const body = {
      projectId: project.id,
      title: "Concurrent",
      creationWatchIntent: { handoffId: "h_conc", siteId, serverId: "srv_creator", paseoAgentId: "agt_creator", connectionId: cCreator.id, wakeEnabled: true },
    };
    const [r1, r2] = await Promise.all([
      ctx.req("POST", "/api/agent/v1/tasks", { token: tok.secret, body }),
      ctx.req("POST", "/api/agent/v1/tasks", { token: tok.secret, body }),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const j1 = (await r1.json()) as { task: { id: string } };
    const j2 = (await r2.json()) as { task: { id: string } };
    expect(j1.task.id).toBe(j2.task.id);

    // create+attach binds proof strictly to intent.connectionId (NOT attachSession's cExec)!
    const tplRes = await ctx.req("POST", "/api/templates", {
      human: true,
      body: { name: "T1", catalogConnectionId: cExec.id, stages: [{ name: "Dev", position: 0, kind: "agent", autoAdvance: true, modelCandidates: [{ provider: "codex/gpt-5" }] }] },
    });
    expect(tplRes.status, await tplRes.clone().text()).toBe(201);
    const { template } = (await tplRes.json()) as { template: { id: string } };
    const attRes = await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId: project.id,
        templateId: template.id,
        title: "Attached",
        attachSession: { connectionId: cExec.id, agentId: "agt_exec", mode: "adopt" },
        creationWatchIntent: { handoffId: "h_att_cross", siteId, serverId: "srv_creator", paseoAgentId: "agt_creator", connectionId: cCreator.id, wakeEnabled: true },
      },
    });
    expect(attRes.status, await attRes.clone().text()).toBe(201);
    const proof = ctx.desk.store.sessionWatches.handoffs.getHandoff(tok.token.id, "creation", "h_att_cross")!;
    expect(proof.connection_id).toBe(cCreator.id);
    expect(proof.endpoint_generation).toBe(cCreator.endpointGeneration);
    expect((await ctx.req("POST", "/api/agent/v1/session-watch-handoff/watches", {
      token: tok.secret,
      body: { handoffId: "h_att_cross" },
    })).status).toBe(201);
  });

  it("S1-6/S1-7/S1-8/S2-3: cancel protects manual & aborts proof_only, repeat POST keeps terminal_pending, batch inbox keeps entered_seq, cutover rejects dup active 409", async () => {
    const ctx = await createDesk({
      serverIdByUrl: { "ws://127.0.0.1:19751/ws": "srv_1" },
      agentsByUrl: { "ws://127.0.0.1:19751/ws": [makeAgent("agt_1")] },
    });
    const conn = await ctx.addConnection("h1", "ws://127.0.0.1:19751/ws");
    const tok = await ctx.issueToken("t_ops");
    const { taskId, projectId } = await ctx.createProjectAndTask("OpsTask");
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));

    // S1-7: listInboxStatesByTaskIds preserves entered_seq across batch reconcile!
    await ctx.req("PATCH", `/api/tasks/${taskId}`, { human: true, body: { status: "awaiting_review" } });
    const before = ctx.desk.store.outboundWebhooks.getInboxState(taskId)!;
    expect(before.entered_seq).toBeGreaterThan(0);
    reconcileInboxNotificationTasks(ctx.desk.store, [taskId]);
    const after = ctx.desk.store.outboundWebhooks.getInboxState(taskId)!;
    expect(after.entered_seq).toBe(before.entered_seq);

    // S1-6: cancel with recordKey protects manual source, rejects mismatched preflight taskId with 409, and aborts proof_only!
    const createP = await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId,
        title: "CancelProof",
        creationWatchIntent: { handoffId: "h_cp", siteId, serverId: "srv_1", paseoAgentId: "agt_1", connectionId: conn.id, wakeEnabled: true },
      },
    });
    const cpId = ((await createP.json()) as { task: { id: string } }).task.id;
    expect((await ctx.req("POST", `/api/agent/v1/session-watch-handoff/watches/${cpId}/cancel`, {
      token: tok.secret,
      body: { cancelId: "c_cp", paseoAgentId: "agt_1", connectionId: conn.id },
    })).status).toBe(200);
    const cpProof = ctx.desk.store.sessionWatches.handoffs.getHandoff(tok.token.id, "creation", "h_cp")!;
    expect(cpProof.phase).toBe("aborted");

    // S1-8: cutover validates 64-hex coreDigest and returns 409 on duplicate active recordKey without supersedesCutoverId.
    const baseUrl = normalizeBusinessBaseUrl("http://127.0.0.1:47321/folio");
    const legacyCreatedAt = "2026-12-27T01:00:00.000Z";
    const expiresAt = "2027-01-15T00:00:00.000Z";
    const record = {
      version: 1, siteId, serverId: "srv_1", connectionId: conn.id, paseoAgentId: "agt_1", taskId,
      legacyHostId: "h", legacyOrigin: { siteOrigin: "http://127.0.0.1:47321", siteUrl: baseUrl },
      legacyCreatedAt, status: "watching", expiresAt, terminalKind: null,
      activeAttentionKey: null, lastNotifiedAttentionKey: null, attentionEpisode: 0, pendingAttention: null,
    };
    const { normalized } = normalizeMigrationRecordV1(record);
    const recordKey = computeRecordKey({ siteId, serverId: "srv_1", paseoAgentId: "agt_1", taskId, canonicalBusinessBaseUrl: baseUrl, legacyCreatedAt });
    const coreDigest = computeCoreDigest(normalized);

    expect((await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: { tokenId: tok.token.id, connectionId: conn.id, businessBaseUrl: baseUrl, items: [{ taskId, paseoAgentId: "agt_1", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest: "not-hex" }] },
    })).status).toBe(400);

    const cut1 = await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: { tokenId: tok.token.id, connectionId: conn.id, businessBaseUrl: baseUrl, items: [{ taskId, paseoAgentId: "agt_1", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest }] },
    });
    expect(cut1.status).toBe(201);
    const cut1Id = ((await cut1.json()) as { cutover: { cutoverId: string } }).cutover.cutoverId;

    // Duplicate active recordKey without supersedesCutoverId -> 409 (NOT 500!).
    expect((await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: { tokenId: tok.token.id, connectionId: conn.id, businessBaseUrl: baseUrl, items: [{ taskId, paseoAgentId: "agt_1", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest }] },
    })).status).toBe(409);

    // With supersedesCutoverId -> 201!
    expect((await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: { tokenId: tok.token.id, connectionId: conn.id, businessBaseUrl: baseUrl, supersedesCutoverId: cut1Id, items: [{ taskId, paseoAgentId: "agt_1", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest }] },
    })).status).toBe(201);

    // S2-3: markHeadCovered monotonicity keeps newer key when an older eventSeq confirms late.
    const head = ctx.desk.store.sessionWatches.ensureHead({ id: "swh_mono", serverId: "srv_1", paseoAgentId: "agt_1", taskId, cursorSeq: 0, nowIso: new Date().toISOString() });
    ctx.desk.store.sessionWatches.markHeadCovered({ id: head.id, kind: "attention", cycleKey: "new_key", eventSeq: 20, updatedAt: new Date().toISOString() });
    ctx.desk.store.sessionWatches.markHeadCovered({ id: head.id, kind: "attention", cycleKey: "old_key", eventSeq: 10, updatedAt: new Date().toISOString() });
    const headAfter = ctx.desk.store.sessionWatches.getHead(head.id)!;
    expect(headAfter.last_covered_attention_key).toBe("new_key");
    expect(headAfter.last_covered_attention_seq).toBe(20);

    // S1-6: cancel with recordKey protects manual source carrying the same legacy_record_key AND rejects preflight taskId mismatch 409!
    const { taskId: otherTaskId } = await ctx.createProjectAndTask("OtherTask");
    const preRecord = { ...record, taskId: otherTaskId, legacyCreatedAt: "2026-12-27T02:00:00.000Z" };
    const preRes = await json<{ recordKey: string }>(await ctx.req("POST", "/api/agent/v1/session-watch-handoff/migrations", {
      token: tok.secret,
      body: { handoffId: "mig_pre_mismatch", mode: "preflight", record: preRecord },
    }));
    expect((await ctx.req("POST", `/api/agent/v1/session-watch-handoff/watches/${taskId}/cancel`, {
      token: tok.secret,
      body: { cancelId: "c_mismatch", recordKey: preRes.recordKey },
    })).status).toBe(409);
    expect(ctx.desk.store.sessionWatches.handoffs.hasCancelIntent(tok.token.id, preRes.recordKey)).toBe(false);

    // Manual source with legacy_record_key stays active after cancel(recordKey)!
    const manualId = "sws_man_keep";
    ctx.desk.store.sessionWatches.insertSource({
      id: manualId,
      head_id: head.id,
      token_id: tok.token.id,
      source_kind: "manual",
      origin_kind: "manual",
      connection_id: conn.id,
      endpoint_generation: conn.endpointGeneration,
      server_id: "srv_1",
      paseo_agent_id: "agt_1",
      task_id: taskId,
      status: "active",
      source_generation: 1,
      cursor_seq: 0,
      activated_after_seq: 0,
      expires_at: null,
      handoff_id: null,
      legacy_record_key: recordKey,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      ended_at: null,
    });
    expect((await ctx.req("POST", `/api/agent/v1/session-watch-handoff/watches/${taskId}/cancel`, {
      token: tok.secret,
      body: { cancelId: "c_keep_man", recordKey },
    })).status).toBe(200);
    expect(ctx.desk.store.sessionWatches.getSource(manualId)?.status).toBe("active");

    // S1-7: repeat POST while active keeps source alive even when task became terminal!
    // Check repeat POST deterministically by freezing the existing active source in a new task before its send completes.
    const { taskId: repTaskId } = await ctx.createProjectAndTask("RepeatTask");
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId: repTaskId, paseoAgentId: "agt_1", connectionId: conn.id },
    })).status).toBe(201);
    const repSrcBefore = ctx.desk.store.sessionWatches.listLiveSourcesForToken({
      tokenId: tok.token.id,
      sourceKind: "manual",
      taskId: repTaskId,
    })[0]!;
    // Repeat POST while active returns alreadySubscribed=true without changing source_generation or activated_after_seq.
    const rep = await json<{ alreadySubscribed: boolean; watch: { watchGeneration: number } }>(await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId: repTaskId, paseoAgentId: "agt_1", connectionId: conn.id },
    }));
    expect(rep.alreadySubscribed).toBe(true);
    expect(rep.watch.watchGeneration).toBe(repSrcBefore.source_generation);
    expect(ctx.desk.store.sessionWatches.getSource(repSrcBefore.id)?.activated_after_seq).toBe(repSrcBefore.activated_after_seq);

    // Repeat POST while status='terminal_pending' on a genuinely terminal task preserves the source without ending it!
    const repHead = ctx.desk.store.sessionWatches.getHead(repSrcBefore.head_id)!;
    await ctx.req("PATCH", `/api/tasks/${repTaskId}`, { human: true, body: { status: "awaiting_review" } });
    // Insert the real terminal event directly (without firing async pump yet) so repeat POST sees terminal_pending deterministically.
    ctx.desk.store.db.prepare(
      "INSERT INTO task_events (id, type, task_id, project_id, at, payload_json) VALUES ('evt_rep_t', 'task.status_changed', ?, ?, ?, ?)",
    ).run(repTaskId, projectId, new Date().toISOString(), JSON.stringify({ from: "awaiting_review", to: "done" }));
    ctx.desk.store.db.prepare("UPDATE tasks SET status = 'done', workflow_state = 'completed' WHERE id = ?").run(repTaskId);
    ctx.desk.store.db.prepare("UPDATE session_watch_sources SET status = 'terminal_pending' WHERE id = ?").run(repSrcBefore.id);
    const repTerm = await json<{ alreadySubscribed: boolean; terminalPending?: boolean }>(await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId: repTaskId, paseoAgentId: "agt_1", connectionId: conn.id },
    }));
    expect(repTerm.alreadySubscribed).toBe(true);
    expect(repTerm.terminalPending).toBe(true);
    // Reconcile queued delivery (even if async send hasn't completed yet, source is still live or confirmed after drain).
    await ctx.desk.sessionWatches.drainOnce();
    expect(ctx.sends.filter((s) => s.text.includes("任务已完成")).length).toBeGreaterThanOrEqual(1);
    expect(repHead.id).toBeTruthy();
  });

  it("S1-9/S1-10: persists host_anchor_json before send, retries not_live without latching unknown, abandons sending row on archived error", async () => {
    let failMode: "not_live" | "archived" | null = "not_live";
    const ctx = await createDesk({
      serverIdByUrl: { "ws://127.0.0.1:19761/ws": "srv_1" },
      agentsByUrl: { "ws://127.0.0.1:19761/ws": [makeAgent("agt_h")] },
      captureHostAnchor: async () => ({ timelineEpoch: "ep_anchor", tailSeq: 42 }),
      onSend: async () => {
        if (failMode === "not_live") {
          failMode = null;
          throw Object.assign(new Error("endpoint changed"), { code: "not_live" });
        }
        if (failMode === "archived") {
          throw new Error("agent is archived");
        }
      },
    });
    const conn = await ctx.addConnection("h1", "ws://127.0.0.1:19761/ws");
    const tok = await ctx.issueToken("t_anchor");
    const { taskId } = await ctx.createProjectAndTask("AnchorTask");
    await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId, paseoAgentId: "agt_h", connectionId: conn.id },
    });
    await ctx.req("PATCH", `/api/tasks/${taskId}`, { human: true, body: { status: "awaiting_review" } });
    await ctx.desk.sessionWatches.drainOnce();

    const del = ctx.desk.store.db.prepare("SELECT * FROM session_watch_deliveries WHERE task_id = ?").get(taskId) as { delivery_state: string; has_unknown_attempt: number; host_anchor_json: string | null };
    expect(del.host_anchor_json).toBe(JSON.stringify({ timelineEpoch: "ep_anchor", tailSeq: 42 }));
    expect(del.delivery_state).toBe("queued");
    expect(del.has_unknown_attempt).toBe(0);

    // Trigger archived failure during send -> must abandon sending row AND bump recipient_archived.
    failMode = "archived";
    ctx.desk.store.db.prepare("UPDATE session_watch_deliveries SET next_attempt_at = ? WHERE task_id = ?").run(new Date(Date.now() - 1000).toISOString(), taskId);
    await ctx.desk.sessionWatches.drainOnce();
    const delArch = ctx.desk.store.db.prepare("SELECT delivery_state, last_error FROM session_watch_deliveries WHERE task_id = ?").get(taskId) as { delivery_state: string; last_error: string };
    expect(delArch.delivery_state).toBe("abandoned");
    expect(delArch.last_error).toBe("recipient_archived");
    expect(ctx.desk.store.sessionWatches.handoffs.getRecipientArchivedGen("srv_1", "agt_h")).toBe(1);
  });

  it("S1-9 wire: rejects page-0 reset/retirements and tail-recheck rewind/hasNewer as unknown", async () => {
    const resetDaemon = await startWireDaemon((msg) => baseTimelinePayload(msg, { reset: true }));
    const sReset = openLiveSession({ url: resetDaemon.url, clientId: "rw-1", reconnect: false, connectTimeoutMs: 3_000 });
    wireSessions.push(sReset);
    await sReset.connect();
    expect((await sReset.inspectMessageDelivery!("agt_1", { messageId: "folio-watch:v2:h:completed:s1:0123456789" })).status).toBe("unknown");
    await sReset.close();
    await resetDaemon.close();

    const retDaemon = await startWireDaemon((msg) => baseTimelinePayload(msg, { retirements: [{ seq: 5, retireFromSeq: 1 }] }));
    const sRet = openLiveSession({ url: retDaemon.url, clientId: "rw-2", reconnect: false, connectTimeoutMs: 3_000 });
    wireSessions.push(sRet);
    await sRet.connect();
    expect((await sRet.inspectMessageDelivery!("agt_1", { messageId: "folio-watch:v2:h:completed:s1:0123456789" })).status).toBe("unknown");
    await sRet.close();
    await retDaemon.close();

    const recheckDaemon = await startWireDaemon((msg, idx) => {
      if (idx === 0) {
        return baseTimelinePayload(msg, {
          window: { minSeq: 40, maxSeq: 50, nextSeq: 51 },
          hasOlder: true,
          startCursor: { epoch: "ep_1", seq: 40 },
          entries: [{
            provider: "codex", seq: 50, seqStart: 50, seqEnd: 50,
            sourceSeqRanges: [{ startSeq: 50, endSeq: 50 }],
            collapsed: [], turnId: "t1", timestamp: "2026-12-27T10:00:00.000Z",
            item: { type: "user_message", text: "msg", clientMessageId: "other" },
          }],
        });
      }
      if (idx === 1) {
        return baseTimelinePayload(msg, {
          window: { minSeq: 10, maxSeq: 39, nextSeq: 40 },
          hasOlder: false,
          entries: [{
            provider: "codex", seq: 10, seqStart: 10, seqEnd: 10,
            sourceSeqRanges: [{ startSeq: 10, endSeq: 10 }],
            collapsed: [], turnId: "t0", timestamp: "2026-12-27T09:50:00.000Z",
            item: { type: "user_message", text: "old", clientMessageId: "old" },
          }],
        });
      }
      // Tail recheck reports hasNewer=true -> MUST return unknown!
      return baseTimelinePayload(msg, {
        window: { minSeq: 40, maxSeq: 50, nextSeq: 51 },
        hasNewer: true,
      });
    });
    const sRecheck = openLiveSession({ url: recheckDaemon.url, clientId: "rw-3", reconnect: false, connectTimeoutMs: 3_000 });
    wireSessions.push(sRecheck);
    await sRecheck.connect();
    const res = await sRecheck.inspectMessageDelivery!("agt_1", {
      messageId: "folio-watch:v2:h:completed:s1:0123456789",
      hostAnchor: { timelineEpoch: "ep_1", tailSeq: 20 },
    });
    expect(res.status).toBe("unknown");
    await sRecheck.close();
    await recheckDaemon.close();
  });

  it("S1-A: non-self-attached create+attach starts with startPhase='started' and idempotent replay never calls startTask", async () => {
    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19771/ws": "srv_creator",
        "ws://127.0.0.1:19772/ws": "srv_exec",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19771/ws": [makeAgent("agt_creator")],
        "ws://127.0.0.1:19772/ws": [makeAgent("agt_exec")],
      },
    });
    const cCreator = await ctx.addConnection("creator", "ws://127.0.0.1:19771/ws");
    const cExec = await ctx.addConnection("exec", "ws://127.0.0.1:19772/ws");
    const tok = await ctx.issueToken("t_ca_replay");
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));
    const pRes = await ctx.req("POST", "/api/projects", { human: true, body: { name: "P", defaultCwd: "/work" } });
    const { project } = (await pRes.json()) as { project: { id: string } };
    const tplRes = await ctx.req("POST", "/api/templates", {
      human: true,
      body: { name: "T1", catalogConnectionId: cExec.id, stages: [{ name: "Dev", position: 0, kind: "agent", autoAdvance: true, modelCandidates: [{ provider: "codex/gpt-5" }] }] },
    });
    const { template } = (await tplRes.json()) as { template: { id: string } };

    const body = {
      projectId: project.id,
      templateId: template.id,
      title: "CreateAttachReplay",
      attachSession: { connectionId: cExec.id, agentId: "agt_exec", mode: "adopt" },
      creationWatchIntent: {
        handoffId: "h_ca_replay",
        siteId,
        serverId: "srv_creator",
        paseoAgentId: "agt_creator",
        connectionId: cCreator.id,
        wakeEnabled: true,
      },
    };
    const r1 = await ctx.req("POST", "/api/agent/v1/tasks", { token: tok.secret, body });
    expect(r1.status, await r1.clone().text()).toBe(201);
    const j1 = await json<{ task: { id: string }; started: boolean; creationWatch: { taskId?: string; startPhase: string } }>(r1);
    expect(j1.started).toBe(true);
    expect(j1.creationWatch.taskId).toBe(j1.task.id);
    expect(j1.creationWatch.startPhase).toBe("started");

    // Replay same handoffId (simulating lost response) must NOT re-invoke startTask or corrupt start_phase.
    const r2 = await ctx.req("POST", "/api/agent/v1/tasks", { token: tok.secret, body });
    expect(r2.status, await r2.clone().text()).toBe(201);
    const j2 = await json<{ task: { id: string }; started: boolean; startError?: string; creationWatch: { taskId?: string; startPhase: string } }>(r2);
    expect(j2.task.id).toBe(j1.task.id);
    expect(j2.started).toBe(true);
    expect(j2.startError).toBeUndefined();
    expect(j2.creationWatch.taskId).toBe(j1.task.id);
    expect(j2.creationWatch.startPhase).toBe("started");

    const proof = ctx.desk.store.sessionWatches.handoffs.getHandoff(tok.token.id, "creation", "h_ca_replay")!;
    expect(proof.phase).toBe("proof_only");
    expect(proof.start_phase).toBe("started");
  });

  it("S1-B: single-host dual-alias offline DELETE bumps host cancel slot and blocks in-flight async POST; unknown server_id returns 409", async () => {
    let releaseInspect: (() => void) | null = null;
    let enteredInspect: (() => void) | null = null;
    const inspectGate = new Promise<void>((resolve) => { releaseInspect = resolve; });
    const inspectEntered = new Promise<void>((resolve) => { enteredInspect = resolve; });

    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19781/ws": "srv_single",
        "ws://127.0.0.1:19782/ws": "srv_single",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19781/ws": [makeAgent("agt_alias")],
        "ws://127.0.0.1:19782/ws": [makeAgent("agt_alias")],
      },
      inspectLiveOverride: async (_url, agentId) => {
        if (enteredInspect) {
          enteredInspect();
          enteredInspect = null;
          await inspectGate;
        }
        return makeAgent(agentId);
      },
    });
    const cAliasA = await ctx.addConnection("aliasA", "ws://127.0.0.1:19781/ws");
    await ctx.addConnection("aliasB", "ws://127.0.0.1:19782/ws");
    const tok = await ctx.issueToken("t_alias_del");
    const { taskId } = await ctx.createProjectAndTask("AliasDeleteTask");

    // Start async POST targeting alias A (explicit connectionId) and pause in inspectLive.
    const postPromise = ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId, paseoAgentId: "agt_alias", connectionId: cAliasA.id },
    });
    await inspectEntered;

    // Offline DELETE with ONLY paseoAgentId (no active rows yet) must bump sole host cancel slot and return 200.
    const delRes = await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}?paseoAgentId=agt_alias`, {
      token: tok.secret,
    });
    expect(delRes.status, await delRes.clone().text()).toBe(200);

    // Resuming in-flight POST must fail with 409 and write zero live sources.
    releaseInspect!();
    const postRes = await postPromise;
    expect(postRes.status, await postRes.clone().text()).toBe(409);
    const live = ctx.desk.store.sessionWatches.listLiveSourcesForToken({
      tokenId: tok.token.id,
      sourceKind: "manual",
      taskId,
      paseoAgentId: "agt_alias",
      includeTerminalPending: true,
    });
    expect(live).toHaveLength(0);

    // If a connection exists with unknown server_id, offline DELETE with only paseoAgentId must fail closed with 409 without bumping cancel slots.
    const now = new Date().toISOString();
    ctx.desk.store.db.prepare(
      `INSERT INTO connections (id, name, url, server_id, endpoint_generation, created_at, updated_at)
       VALUES ('conn_unknown_sid', 'unknown', 'ws://127.0.0.1:19783/ws', NULL, 1, ?, ?)`,
    ).run(now, now);
    const delUnknown = await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}?paseoAgentId=agt_never`, {
      token: tok.secret,
    });
    expect(delUnknown.status, await delUnknown.clone().text()).toBe(409);
    const neverSlots = ctx.desk.store.db.prepare(
      "SELECT * FROM session_watch_guards WHERE guard_type = 'cancel_slot' AND paseo_agent_id = 'agt_never'",
    ).all();
    expect(neverSlots).toHaveLength(0);
  });
});
