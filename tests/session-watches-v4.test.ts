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
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";
import { hashToken } from "../server/crypto.js";
import { runToolCli } from "../cli/agent-tool.js";
import { renderError } from "../shared/errors.js";
import { cleanup, FakeSession } from "./helpers.js";

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const opened: Array<{ root: string; close: () => Promise<void> | void }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  return root;
}

function makeInteractiveAgent(id: string, overrides: Partial<NormalizedAgent> = {}): NormalizedAgent {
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
  supportsQueue?: boolean;
  onSend?: (url: string, agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string }) => Promise<void>;
  inspectDelivery?: (url: string, agentId: string, options: unknown) => Promise<unknown>;
  inspectLiveOverride?: (url: string, agentId: string) => Promise<NormalizedAgent | null>;
  now?: () => Date;
}) {
  const root = await makeTempDir("folio-sw-v4-");
  const sends: Array<{ url: string; agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const serverIdByUrl = opts?.serverIdByUrl ?? {};
  const agentsByUrl = opts?.agentsByUrl ?? {};

  const opener = (config: { url: string }) => {
    const url = config.url;
    const session = new FakeSession();
    const sid = serverIdByUrl[url] ?? "srv_host_1";
    const list = () => agentsByUrl[url] ?? [];
    session.getServerId = () => sid;
    (session as unknown as { supportsNonAgentMessageQueue: () => boolean }).supportsNonAgentMessageQueue = () => opts?.supportsQueue ?? true;
    session.listAgents = async () => list();
    session.refreshAgent = async (agentId: string) => {
      if (opts?.inspectLiveOverride) return opts.inspectLiveOverride(url, agentId);
      return list().find((a) => a.id === agentId) ?? null;
    };
    session.send = async (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" | "queue" }) => {
      sends.push({ url, agentId, text, messageId: options.messageId, activeTurnBehavior: options.activeTurnBehavior });
      if (opts?.onSend) {
        await opts.onSend(url, agentId, text, options);
      }
    };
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
    {
      opener,
      sessionWatchRetryDelaysMs: [20, 40, 80],
      ...(opts?.now ? { now: opts.now } : {}),
    },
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

  async function issueToken(name: string, permissions: readonly string[], expiresPreset: string = "30d") {
    const res = await req("POST", "/api/tokens", { human: true, body: { name, permissions, expiresPreset } });
    expect(res.status).toBe(201);
    return (await res.json()) as { token: { id: string; permissions: string[] }; secret: string };
  }

  async function addConnection(name: string, url: string) {
    const res = await req("POST", "/api/connections", { human: true, body: { name, url } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { connection: { id: string; endpointGeneration: number } };
    await desk.bridge.watch(body.connection.id);
    return body.connection;
  }

  async function createProjectAndTask(title = "Task A") {
    const pRes = await req("POST", "/api/projects", { human: true, body: { name: "Proj", defaultCwd: root } });
    expect(pRes.status).toBe(201);
    const { project } = (await pRes.json()) as { project: { id: string } };
    const tRes = await req("POST", "/api/tasks", { human: true, body: { projectId: project.id, title } });
    expect(tRes.status).toBe(201);
    const { task } = (await tRes.json()) as { task: { id: string } };
    return { projectId: project.id, taskId: task.id };
  }

  async function mcpCall(token: string, method: string, params: Record<string, unknown>, headers?: Record<string, string>) {
    return req("POST", "/api/agent/v1/mcp", {
      token,
      headers,
      body: { jsonrpc: "2.0", id: 1, method, params },
    });
  }

  return { desk, root, auth, sends, req, issueToken, addConnection, createProjectAndTask, mcpCall };
}

function makeFakeLegacyTokenPrefix(kind: "watch" | "share"): string {
  return kind === "watch" ? `${"folio"}_${"watch"}_legacytest123` : `${"f"}sh_legacytest123`;
}

describe("Session watches unified permissions v4 contract", () => {
  it("AC1/INV-1: enforces single-track session_watches:write permission, retires legacy grants/prefix, and exposes consistent capabilities", async () => {
    const ctx = await createDesk({
      agentsByUrl: { "ws://127.0.0.1:19101/ws": [makeInteractiveAgent("agt_user_1")] },
    });
    const conn = await ctx.addConnection("host1", "ws://127.0.0.1:19101/ws");
    const { taskId } = await ctx.createProjectAndTask("Watch Target");

    const health = await json<{ siteId: string; capabilities: Record<string, unknown> }>(await ctx.req("GET", "/health"));
    const meta = await json<{ siteId: string; capabilities: Record<string, unknown> }>(await ctx.req("GET", "/api/meta"));
    expect(health.siteId).toBeTruthy();
    expect(meta.siteId).toBe(health.siteId);
    expect(health.capabilities.sessionWatches).toBe(1);
    expect(health.capabilities.sessionWatchHandoff).toBe(1);
    expect(meta.capabilities).toEqual(health.capabilities);

    // Retired human grants routes return 404.
    expect((await ctx.req("GET", "/api/session-watches/grants", { human: true })).status).toBe(404);
    expect((await ctx.req("POST", "/api/session-watches/grants", { human: true, body: {} })).status).toBe(404);

    // Retired folio_watch_ and fsh_ prefixes return 401.
    expect((await ctx.req("GET", "/api/agent/v1/session-watches", { token: makeFakeLegacyTokenPrefix("watch") })).status).toBe(401);
    expect((await ctx.req("GET", "/api/agent/v1/session-watches", { token: makeFakeLegacyTokenPrefix("share") })).status).toBe(401);

    // Read/write token without session_watches:write cannot discover or call watch tools.
    const rwToken = await ctx.issueToken("rw-only", ["tasks:read", "tasks:write"]);
    const rwList = await json<{ result: { tools: Array<{ name: string }> } }>(await ctx.mcpCall(rwToken.secret, "tools/list", {}));
    const rwNames = rwList.result.tools.map((t) => t.name);
    expect(rwNames).not.toContain("subscribe_task");
    expect(rwNames).not.toContain("list_task_subscriptions");
    expect(rwNames).not.toContain("unsubscribe_task");
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: rwToken.secret,
      body: { taskId, paseoAgentId: "agt_user_1", connectionId: conn.id },
    })).status).toBe(403);

    // Watch-only token sees ONLY the 3 watch tools, gets minimal progress, cannot call tasks:read routes.
    const watchOnly = await ctx.issueToken("watch-only", ["session_watches:write"]);
    const watchList = await json<{ result: { tools: Array<{ name: string }> } }>(await ctx.mcpCall(watchOnly.secret, "tools/list", {}));
    expect(watchList.result.tools.map((t) => t.name).sort()).toEqual([
      "list_task_subscriptions",
      "subscribe_task",
      "unsubscribe_task",
    ]);
    expect((await ctx.req("GET", `/api/agent/v1/tasks/${taskId}`, { token: watchOnly.secret })).status).toBe(403);
    expect((await ctx.req("GET", "/api/agent/v1/tasks", { token: watchOnly.secret })).status).toBe(403);

    const selfTok = await json<{ sessionWatchInvalidationGen: number; permissions: string[] }>(
      await ctx.req("GET", "/api/agent/v1/token", { token: watchOnly.secret }),
    );
    expect(selfTok.permissions).toEqual(["session_watches:write"]);
    expect(selfTok.sessionWatchInvalidationGen).toBe(0);

    const sub = await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: watchOnly.secret,
      body: { taskId, paseoAgentId: "agt_user_1", connectionId: conn.id },
    });
    expect(sub.status).toBe(201);
    const subBody = (await sub.json()) as { subscribed: boolean; progress: Record<string, unknown> };
    expect(subBody.subscribed).toBe(true);
    expect(subBody.progress.taskId).toBe(taskId);
    expect("comments" in subBody.progress).toBe(false);
    expect("evidences" in subBody.progress).toBe(false);
    expect("attachments" in subBody.progress).toBe(false);
  });

  it("AC1/INV-2: upgrades exact old 12-item tokens once, never expands old 8-item or newly issued 12-item tokens, and migrates legacy watches safely", async () => {
    const root = await makeTempDir("folio-sw-mig-");
    const dbPath = path.join(root, "desk.sqlite");
    opened.push({ root, close: () => undefined });

    // Create a DB at pre-unification state by running migrations manually and restoring old 12-item tokens + legacy tables.
    const raw = new Database(dbPath);
    raw.pragma("foreign_keys = ON");
    runMigrations(raw, { schedulingSettingKey: SCHEDULING_SETTING_KEY });
    // Now simulate pre-unification schema by dropping new tables and recreating old ones with test rows.
    raw.exec(`
      DROP TABLE IF EXISTS session_watch_deliveries;
      DROP TABLE IF EXISTS session_watch_sources;
      DROP TABLE IF EXISTS session_watch_heads;
      DROP TABLE IF EXISTS session_watch_handoffs;
      DROP TABLE IF EXISTS session_watch_guards;
      CREATE TABLE session_watch_grants (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL,
        parent_token_id TEXT REFERENCES agent_tokens(id) ON DELETE SET NULL,
        require_parent_token INTEGER NOT NULL DEFAULT 0 CHECK(require_parent_token IN (0, 1)),
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE TABLE session_task_watches (
        id TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL REFERENCES session_watch_grants(id) ON DELETE CASCADE,
        connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        endpoint_generation INTEGER NOT NULL CHECK(endpoint_generation >= 0),
        server_id TEXT NOT NULL CHECK(length(trim(server_id)) > 0),
        paseo_agent_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        watch_generation INTEGER NOT NULL DEFAULT 1,
        cursor_seq INTEGER NOT NULL DEFAULT 0,
        active_attention_key TEXT,
        active_attention_round INTEGER NOT NULL DEFAULT 0,
        last_notified_key TEXT,
        last_notified_seq INTEGER NOT NULL DEFAULT 0,
        pending_kind TEXT,
        pending_key TEXT,
        pending_reason TEXT,
        pending_round INTEGER NOT NULL DEFAULT 0,
        pending_event_seq INTEGER NOT NULL DEFAULT 0,
        pending_message_id TEXT,
        pending_message_text TEXT,
        pending_state TEXT NOT NULL DEFAULT 'idle',
        pending_attempts INTEGER NOT NULL DEFAULT 0,
        pending_next_attempt_at TEXT,
        pending_last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE(connection_id, endpoint_generation, server_id, paseo_agent_id, task_id)
      );
    `);

    const now = "2026-12-27T10:00:00.000Z";
    const future = "2027-12-27T10:00:00.000Z";
    const old12 = JSON.stringify(LEGACY_12_TOKEN_PERMISSIONS);
    const old8 = JSON.stringify(["tasks:read", "tasks:write", "workflow:write", "workflow:approve_human", "briefs:decide", "tasks:accept", "events:read", "config:read"]);

    const insTok = raw.prepare("INSERT INTO agent_tokens (id, name, token_hash, token_prefix, scope, can_approve_human_stages, permissions_json, expires_at, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insTok.run("tok_old12_ok", "old12-ok", hashToken("sec_1"), "desk_1", "admin", 1, old12, future, now, null);
    insTok.run("tok_old12_rev", "old12-rev", hashToken("sec_2"), "desk_2", "admin", 1, old12, future, now, now);
    insTok.run("tok_old8", "old8", hashToken("sec_3"), "desk_3", "scoped", 1, old8, future, now, null);
    insTok.run("tok_bad", "bad", hashToken("sec_4"), "desk_4", "scoped", 0, "{bad json", future, now, null);

    raw.prepare("INSERT INTO projects (id, name, summary, default_cwd, created_at, updated_at) VALUES ('prj_1', 'P', '', '', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO tasks (id, project_id, title, description, status, owner_type, owner_name, reviewer_name, created_at, updated_at) VALUES ('tsk_1', 'prj_1', 'T1', '', 'in_progress', 'human', 'h', 'h', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO connections (id, name, url, endpoint_generation, server_id, created_at, updated_at) VALUES ('con_a', 'A', 'ws://127.0.0.1:1/ws', 1, 'srv_1', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO connections (id, name, url, endpoint_generation, server_id, created_at, updated_at) VALUES ('con_b', 'B', 'ws://127.0.0.1:2/ws', 1, 'srv_1', ?, ?)").run(now, now);
    raw.prepare("INSERT INTO session_watch_grants VALUES ('swg_a', ?, 'fw_a', 'con_a', 1, 'srv_1', 'agt_1', 'tok_old12_ok', 1, ?, ?, NULL, NULL)").run(hashToken("legacy_a"), now, "2027-01-10T00:00:00.000Z");
    raw.prepare("INSERT INTO session_watch_grants VALUES ('swg_b', ?, 'fw_b', 'con_b', 1, 'srv_1', 'agt_1', NULL, 0, ?, ?, NULL, NULL)").run(hashToken("legacy_b"), now, future);
    raw.prepare("INSERT INTO session_task_watches VALUES ('sw_a', 'swg_a', 'con_a', 1, 'srv_1', 'agt_1', 'tsk_1', 'active', 2, 5, 'att1', 1, 'att1', 5, 'attention', 'att1', 'awaiting_review', 1, 5, 'msg_shared', 'hello', 'queued', 0, NULL, NULL, ?, ?, NULL)").run(now, now);
    raw.prepare("INSERT INTO session_task_watches VALUES ('sw_b', 'swg_b', 'con_b', 1, 'srv_1', 'agt_1', 'tsk_1', 'active', 1, 3, 'att1', 1, NULL, 0, 'attention', 'att1', 'awaiting_review', 1, 3, 'msg_shared', 'hello', 'queued', 0, NULL, NULL, ?, ?, NULL)").run(now, now);
    raw.close();

    // First reopen runs migration (hadNewSchema = false).
    const store1 = new FolioStore(dbPath);
    const tOk = store1.auth.getToken("tok_old12_ok")!;
    const tRev = store1.auth.getToken("tok_old12_rev")!;
    const t8 = store1.auth.getToken("tok_old8")!;
    const tBad = store1.auth.getToken("tok_bad")!;
    expect(JSON.parse(tOk.permissions_json!)).toEqual([...TOKEN_PERMISSIONS]);
    expect(JSON.parse(tRev.permissions_json!)).toEqual([...TOKEN_PERMISSIONS]);
    expect(tRev.revoked_at).toBe(now); // never revived
    expect(JSON.parse(t8.permissions_json!)).toEqual(JSON.parse(old8)); // not expanded
    expect(tBad.permissions_json).toBe("{bad json"); // untouched fail-closed

    // Check legacy tables dropped and FK clean.
    const tables = store1.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).not.toContain("session_task_watches");
    expect(tables.map((t) => t.name)).not.toContain("session_watch_grants");
    expect(store1.db.pragma("foreign_key_check")).toEqual([]);

    // Active parent with perms kept; orphan stopped with token_id=NULL.
    const srcA = store1.sessionWatches.getSource("sws_sw_a")!;
    const srcB = store1.sessionWatches.getSource("sws_sw_b")!;
    expect(srcA.status).toBe("active");
    expect(srcA.token_id).toBe("tok_old12_ok");
    expect(srcA.expires_at).toBe("2027-01-10T00:00:00.000Z"); // min(grant, parent)
    expect(srcB.status).toBe("revoked");
    expect(srcB.token_id).toBeNull();

    // Both alias legacy queued/attempts=0 rows became distinct readonly unconfirmed deliveries.
    const legDeliveries = store1.db.prepare("SELECT * FROM session_watch_deliveries WHERE is_legacy_readonly = 1").all() as Array<{ delivery_state: string; has_unknown_attempt: number; legacy_watch_id: string }>;
    expect(legDeliveries).toHaveLength(2);
    expect(legDeliveries.every((d) => d.delivery_state === "unconfirmed" && d.has_unknown_attempt === 1)).toBe(true);

    // Legacy last_notified_* did NOT mark host covered!
    const head = store1.sessionWatches.getHeadByKey("srv_1", "agt_1", "tsk_1")!;
    expect(head.last_covered_attention_key).toBeNull();

    // Now issue a NEW restricted 12-item token (explicitly excluding session_watches:write) and reopen DB.
    store1.auth.insertToken({
      id: "tok_new12",
      name: "new12-restricted",
      token_hash: hashToken("sec_new12"),
      token_prefix: "desk_n12",
      scope: "scoped",
      can_approve_human_stages: 1,
      permissions_json: old12,
      expires_at: future,
      created_at: now,
      revoked_at: null,
    });
    store1.close();

    const store2 = new FolioStore(dbPath);
    const tNew12 = store2.auth.getToken("tok_new12")!;
    expect(JSON.parse(tNew12.permissions_json!)).toEqual(JSON.parse(old12)); // MUST NOT expand on reopen!
    store2.close();
  });

  it("AC2/INV-3: supports explicit delegation, env header defaults, ambiguity/offline errors, and strict cross-token isolation", async () => {
    const ctx = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19201/ws": "srv_1",
        "ws://127.0.0.1:19202/ws": "srv_1", // alias for srv_1
      },
      agentsByUrl: {
        "ws://127.0.0.1:19201/ws": [makeInteractiveAgent("agt_1"), makeInteractiveAgent("agt_bg", { background: true })],
        "ws://127.0.0.1:19202/ws": [makeInteractiveAgent("agt_1")],
      },
    });
    const conn1 = await ctx.addConnection("alias1", "ws://127.0.0.1:19201/ws");
    await ctx.addConnection("alias2", "ws://127.0.0.1:19202/ws");
    const { taskId } = await ctx.createProjectAndTask("Delegated");

    const tokA = await ctx.issueToken("admin-a", TOKEN_PERMISSIONS);
    const tokB = await ctx.issueToken("admin-b", TOKEN_PERMISSIONS);

    // Partial explicit target -> 400.
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      body: { taskId, serverId: "srv_1" },
    })).status).toBe(400);

    // Ambiguous dual-alias without connectionId -> 409.
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      headers: { "x-folio-source-agent-id": "agt_1" },
      body: { taskId },
    })).status).toBe(409);

    // Explicit connectionId disambiguates; background session rejected 403.
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      body: { taskId, paseoAgentId: "agt_bg", connectionId: conn1.id },
    })).status).toBe(403);

    // Token A subscribes explicitly to agt_1 via conn1.
    const subA = await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      body: { taskId, paseoAgentId: "agt_1", connectionId: conn1.id },
    });
    expect(subA.status).toBe(201);

    // Token B (even full_admin!) sees 0 subscriptions on same target and cannot cancel A's.
    const listB = await json<{ subscriptions: unknown[] }>(await ctx.req("GET", `/api/agent/v1/session-watches?paseoAgentId=agt_1&connectionId=${conn1.id}`, { token: tokB.secret }));
    expect(listB.subscriptions).toHaveLength(0);
    const delB = await json<{ wasActive: boolean }>(await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}?paseoAgentId=agt_1&connectionId=${conn1.id}`, { token: tokB.secret }));
    expect(delB.wasActive).toBe(false);

    // Token A still sees its subscription.
    const listA = await json<{ subscriptions: unknown[] }>(await ctx.req("GET", `/api/agent/v1/session-watches?paseoAgentId=agt_1&connectionId=${conn1.id}`, { token: tokA.secret }));
    expect(listA.subscriptions).toHaveLength(1);

    // Stage context header does NOT supply taskId for subscribe_task/unsubscribe_task.
    const p = await ctx.mcpCall(tokA.secret, "tools/call", { name: "subscribe_task", arguments: { paseoAgentId: "agt_1", connectionId: conn1.id } }, {
      "x-folio-task-id": taskId,
      "x-folio-stage-run-id": "run_fake",
    });
    const pBody = (await p.json()) as { result: { isError: boolean } };
    expect(pBody.result.isError).toBe(true);
  });

  it("AC3/INV-4–6: creation proof, invalidate fence, dual-source merging, pre-E/post-E isolation, and stale queued supersede", async () => {
    const ctx = await createDesk({
      agentsByUrl: { "ws://127.0.0.1:19301/ws": [makeInteractiveAgent("agt_creator")] },
    });
    const conn = await ctx.addConnection("host1", "ws://127.0.0.1:19301/ws");
    const tok = await ctx.issueToken("creator", TOKEN_PERMISSIONS);
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));
    const pRes = await ctx.req("POST", "/api/projects", { human: true, body: { name: "P", defaultCwd: ctx.root } });
    const { project } = (await pRes.json()) as { project: { id: string } };

    // creationWatchIntent rejected on human POST /api/tasks and MCP create_task.
    expect((await ctx.req("POST", "/api/tasks", {
      human: true,
      body: { projectId: project.id, title: "X", creationWatchIntent: { handoffId: "h0", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", wakeEnabled: true } },
    })).status).toBe(400);
    const mcpCreate = await ctx.mcpCall(tok.secret, "tools/call", {
      name: "create_task",
      arguments: { projectId: project.id, title: "No MCP handoff", creationWatchIntent: { handoffId: "h_mcp", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", wakeEnabled: true } },
    }, { "x-folio-language": "en" });
    const { result } = await json<{ result: { isError?: boolean; content: [{ text: string }] } }>(mcpCreate);
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      status: 400, code: "bad_field", message: renderError("agent.session_watch_creation_intent_forbidden", "en"),
    });
    expect(ctx.desk.store.tasks.listTasks({ projectId: project.id })).not.toContainEqual(expect.objectContaining({ title: "No MCP handoff" }));

    // wakeEnabled: false requires no session_watches:write.
    const noWatchTok = await ctx.issueToken("no-watch", ["tasks:read", "tasks:write"]);
    expect((await ctx.req("POST", "/api/agent/v1/tasks", {
      token: noWatchTok.secret,
      body: {
        projectId: project.id,
        title: "No Wake",
        creationWatchIntent: { handoffId: "h_off", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", wakeEnabled: false },
      },
    })).status).toBe(201);

    // Create task with creationWatchIntent via Agent REST.
    const createRes = await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId: project.id,
        title: "With Wake",
        creationWatchIntent: { handoffId: "h_1", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", connectionId: conn.id, wakeEnabled: true },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { task: { id: string }; creationWatch: { handoffId: string } };
    expect(created.creationWatch.handoffId).toBe("h_1");

    // Replay same handoffId returns same task without creating a duplicate.
    const replayRes = await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId: project.id,
        title: "With Wake",
        creationWatchIntent: { handoffId: "h_1", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", connectionId: conn.id, wakeEnabled: true },
      },
    });
    expect(replayRes.status).toBe(201);
    const replayed = await json<typeof created>(replayRes);
    expect(replayed.task.id).toBe(created.task.id);
    expect(replayed.creationWatch).toEqual(created.creationWatch);

    // Activate creation source + add manual source on same task -> shares 1 head, sends 1 terminal message.
    expect((await ctx.req("POST", "/api/agent/v1/session-watch-handoff/watches", {
      token: tok.secret,
      body: { handoffId: "h_1" },
    })).status).toBe(201);
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tok.secret,
      body: { taskId: created.task.id, paseoAgentId: "agt_creator", connectionId: conn.id },
    })).status).toBe(201);

    // Cancel manual source only -> creation source STILL delivers completion once!
    await ctx.req("DELETE", `/api/agent/v1/session-watches/${created.task.id}?paseoAgentId=agt_creator&connectionId=${conn.id}`, { token: tok.secret });
    await ctx.req("PATCH", `/api/tasks/${created.task.id}`, { human: true, body: { status: "awaiting_review" } });
    const acceptDone = await ctx.req("POST", `/api/tasks/${created.task.id}/accept`, { human: true, body: {} });
    expect(acceptDone.status).toBe(200);
    await ctx.desk.sessionWatches.drainOnce();
    const completionSends = ctx.sends.filter((s) => s.text.includes("任务已完成"));
    expect(completionSends).toHaveLength(1);
    expect(completionSends[0]!.messageId.startsWith("folio-watch:v2:")).toBe(true);

    // Invalidate token creation blocks late proof activation.
    const createLate = await ctx.req("POST", "/api/agent/v1/tasks", {
      token: tok.secret,
      body: {
        projectId: project.id,
        title: "Late Proof",
        creationWatchIntent: { handoffId: "h_late", siteId, serverId: "srv_host_1", paseoAgentId: "agt_creator", connectionId: conn.id, wakeEnabled: true },
      },
    });
    expect(createLate.status).toBe(201);
    const inv = await ctx.req("POST", "/api/agent/v1/session-watch-handoff/invalidate", {
      token: tok.secret,
      body: { invalidateId: "inv_1", expectedInvalidationGen: 0 },
    });
    expect(inv.status).toBe(200);
    expect((await json<{ tokenInvalidationGen: number }>(inv)).tokenInvalidationGen).toBe(1);

    const lateAct = await json<{ result: string; reason: string }>(await ctx.req("POST", "/api/agent/v1/session-watch-handoff/watches", {
      token: tok.secret,
      body: { handoffId: "h_late" },
    }));
    expect(lateAct.result).toBe("ignored");
    expect(lateAct.reason).toBe("canceled_before_commit");
  });

  it("AC4/INV-7: enforces human cutover control plane, canonical formulas, preflight/final separation, and delivery_unverified auto-reconcile", async () => {
    const ctx = await createDesk({
      agentsByUrl: { "ws://127.0.0.1:19401/ws": [makeInteractiveAgent("agt_mig")] },
    });
    const conn = await ctx.addConnection("host1", "ws://127.0.0.1:19401/ws");
    const tok = await ctx.issueToken("migrator", TOKEN_PERMISSIONS);
    const otherTok = await ctx.issueToken("other", TOKEN_PERMISSIONS);
    const { siteId } = await json<{ siteId: string }>(await ctx.req("GET", "/api/meta"));
    const { taskId } = await ctx.createProjectAndTask("Legacy Watched");

    // Put task into awaiting_review with real inbox.entered edge BEFORE cutover.
    await ctx.req("PATCH", `/api/tasks/${taskId}`, { human: true, body: { status: "awaiting_review" } });

    const baseUrl = normalizeBusinessBaseUrl("http://127.0.0.1:47321/folio");
    const legacyCreatedAt = "2026-12-27T01:00:00.000Z";
    const expiresAt = "2027-01-15T00:00:00.000Z";
    const record = {
      version: 1,
      siteId,
      serverId: "srv_host_1",
      connectionId: conn.id,
      paseoAgentId: "agt_mig",
      taskId,
      legacyHostId: "host_old",
      legacyOrigin: { siteOrigin: "http://127.0.0.1:47321", siteUrl: baseUrl },
      legacyCreatedAt,
      status: "watching",
      expiresAt,
      terminalKind: null,
      activeAttentionKey: null,
      lastNotifiedAttentionKey: null,
      attentionEpisode: 0,
      pendingAttention: null,
    };
    const { normalized } = normalizeMigrationRecordV1(record);
    const recordKey = computeRecordKey({ siteId, serverId: "srv_host_1", paseoAgentId: "agt_mig", taskId, canonicalBusinessBaseUrl: baseUrl, legacyCreatedAt });
    const coreDigest = computeCoreDigest(normalized);

    // Bearer desk_ token cannot call human /cutovers -> 401.
    expect((await ctx.req("POST", "/api/session-watches/cutovers", { token: tok.secret, body: {} })).status).toBe(401);

    // Wrong businessBaseUrl -> 409 origin_mismatch.
    expect((await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: {
        tokenId: tok.token.id,
        connectionId: conn.id,
        businessBaseUrl: "http://127.0.0.1:47321/wrong",
        items: [{ taskId, paseoAgentId: "agt_mig", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest }],
      },
    })).status).toBe(409);

    // Preflight returns pending(cutover_not_drained) and does NOT occupy final key.
    const pre = await json<{ result: string; reason: string; recordKey: string }>(await ctx.req("POST", "/api/agent/v1/session-watch-handoff/migrations", {
      token: tok.secret,
      body: { handoffId: "mig_pre_1", mode: "preflight", record },
    }));
    expect(pre.result).toBe("pending");
    expect(pre.reason).toBe("cutover_not_drained");
    expect(pre.recordKey).toBe(recordKey);

    // Human creates cutover manifest.
    const cutRes = await ctx.req("POST", "/api/session-watches/cutovers", {
      human: true,
      body: {
        tokenId: tok.token.id,
        connectionId: conn.id,
        businessBaseUrl: baseUrl,
        items: [{ taskId, paseoAgentId: "agt_mig", legacyCreatedAt, expiresAt, legacyStatus: "watching", recordKey, coreDigest }],
      },
    });
    expect(cutRes.status).toBe(201);
    const { cutover } = (await cutRes.json()) as { cutover: { cutoverId: string } };

    // Reusing preflight handoffId for final -> 409.
    expect((await ctx.req("POST", "/api/agent/v1/session-watch-handoff/migrations", {
      token: tok.secret,
      body: { handoffId: "mig_pre_1", mode: "final", cutoverId: cutover.cutoverId, record },
    })).status).toBe(409);

    // Other token cannot use cutover -> 404.
    expect((await ctx.req("POST", "/api/agent/v1/session-watch-handoff/migrations", {
      token: otherTok.secret,
      body: { handoffId: "mig_other_1", mode: "final", cutoverId: cutover.cutoverId, record },
    })).status).toBe(404);

    // Final on pre-cutover uncovered awaiting_review -> pending(delivery_unverified) with 0 blind sends.
    const fin = await json<{ result: string; reason: string }>(await ctx.req("POST", "/api/agent/v1/session-watch-handoff/migrations", {
      token: tok.secret,
      body: { handoffId: "mig_fin_1", mode: "final", cutoverId: cutover.cutoverId, record },
    }));
    expect(fin.result).toBe("pending");
    expect(fin.reason).toBe("delivery_unverified");
    await ctx.desk.sessionWatches.drainOnce();
    expect(ctx.sends).toHaveLength(0);

    // When task transitions to real done (after cutover_seq), auto-reconciles to accepted and delivers terminal once!
    const acceptMig = await ctx.req("POST", `/api/tasks/${taskId}/accept`, { human: true, body: {} });
    expect(acceptMig.status).toBe(200);
    await ctx.desk.sessionWatches.drainOnce();
    const receipt = await json<{ result: string; reason: string }>(await ctx.req("GET", "/api/agent/v1/session-watch-handoff/receipts/mig_fin_1", { token: tok.secret }));
    expect(receipt.result).toBe("accepted");
    expect(ctx.sends).toHaveLength(1);

    // Cross-token receipt read -> 404.
    expect((await ctx.req("GET", "/api/agent/v1/session-watch-handoff/receipts/mig_fin_1", { token: otherTok.secret })).status).toBe(404);
  });

  it("AC5/INV-8–9: skips send when nonAgentMessageQueue is unsupported, latches unknown attempts on lost receipt, and stops across aliases on archive", async () => {
    // 1. Queue unsupported -> stays queued, 0 sends, has_unknown_attempt stays 0.
    const ctxNoQ = await createDesk({
      supportsQueue: false,
      agentsByUrl: { "ws://127.0.0.1:19501/ws": [makeInteractiveAgent("agt_noq")] },
    });
    const connNoQ = await ctxNoQ.addConnection("noq", "ws://127.0.0.1:19501/ws");
    const tokNoQ = await ctxNoQ.issueToken("t", TOKEN_PERMISSIONS);
    const { taskId: tNoQ } = await ctxNoQ.createProjectAndTask("NoQ");
    await ctxNoQ.req("POST", "/api/agent/v1/session-watches", {
      token: tokNoQ.secret,
      body: { taskId: tNoQ, paseoAgentId: "agt_noq", connectionId: connNoQ.id },
    });
    await ctxNoQ.req("PATCH", `/api/tasks/${tNoQ}`, { human: true, body: { status: "awaiting_review" } });
    const pNoQ = await ctxNoQ.req("POST", `/api/tasks/${tNoQ}/accept`, { human: true, body: {} });
    expect(pNoQ.status).toBe(200);
    await ctxNoQ.desk.sessionWatches.drainOnce();
    expect(ctxNoQ.sends).toHaveLength(0);
    const delRow = ctxNoQ.desk.store.db.prepare("SELECT delivery_state, has_unknown_attempt, last_error FROM session_watch_deliveries WHERE task_id = ? AND kind = 'completed'").get(tNoQ) as { delivery_state: string; has_unknown_attempt: number; last_error: string };
    expect(delRow.delivery_state).toBe("queued");
    expect(delRow.has_unknown_attempt).toBe(0);
    expect(delRow.last_error).toBe("queue_unsupported");

    // 2. Lost send receipt -> latches has_unknown_attempt=1, read-only inspect finds it, total sends per messageId = 1.
    const sendsByMsg = new Map<string, number>();
    const ctxLost = await createDesk({
      agentsByUrl: { "ws://127.0.0.1:19502/ws": [makeInteractiveAgent("agt_lost")] },
      onSend: async (_url, _agentId, _text, options) => {
        sendsByMsg.set(options.messageId, (sendsByMsg.get(options.messageId) ?? 0) + 1);
        throw new Error("socket closed before ack");
      },
      inspectDelivery: async (_url, _agentId, options) => {
        const opt = options as { messageId: string };
        return (sendsByMsg.get(opt.messageId) ?? 0) > 0 ? { status: "confirmed", matchedLegacy: false } : { status: "absent_in_window" };
      },
    });
    const connLost = await ctxLost.addConnection("lost", "ws://127.0.0.1:19502/ws");
    const tokLost = await ctxLost.issueToken("tl", TOKEN_PERMISSIONS);
    const { taskId: tLost } = await ctxLost.createProjectAndTask("LostAck");
    await ctxLost.req("POST", "/api/agent/v1/session-watches", {
      token: tokLost.secret,
      body: { taskId: tLost, paseoAgentId: "agt_lost", connectionId: connLost.id },
    });
    await ctxLost.req("PATCH", `/api/tasks/${tLost}`, { human: true, body: { status: "awaiting_review" } });
    expect((await ctxLost.req("POST", `/api/tasks/${tLost}/accept`, { human: true, body: {} })).status).toBe(200);
    await ctxLost.desk.sessionWatches.drainOnce();
    await new Promise((r) => setTimeout(r, 60));
    await ctxLost.desk.sessionWatches.drainOnce();
    for (const count of sendsByMsg.values()) expect(count).toBe(1);
    const confirmedRow = ctxLost.desk.store.db.prepare("SELECT delivery_state FROM session_watch_deliveries WHERE task_id = ? AND kind = 'completed'").get(tLost) as { delivery_state: string };
    expect(confirmedRow.delivery_state).toBe("confirmed");

    // 3. Cross-alias archive guard: alias A sees archivedAt -> bumps guard, alias B stale active never clears fence!
    const ctxArch = await createDesk({
      serverIdByUrl: {
        "ws://127.0.0.1:19503/ws": "srv_a",
        "ws://127.0.0.1:19504/ws": "srv_a",
      },
      agentsByUrl: {
        "ws://127.0.0.1:19503/ws": [makeInteractiveAgent("agt_arch")],
        "ws://127.0.0.1:19504/ws": [makeInteractiveAgent("agt_arch")],
      },
    });
    const cA = await ctxArch.addConnection("a", "ws://127.0.0.1:19503/ws");
    const cB = await ctxArch.addConnection("b", "ws://127.0.0.1:19504/ws");
    const tokArch = await ctxArch.issueToken("ta", TOKEN_PERMISSIONS);
    const { taskId: tArch } = await ctxArch.createProjectAndTask("Arch");
    await ctxArch.req("POST", "/api/agent/v1/session-watches", {
      token: tokArch.secret,
      body: { taskId: tArch, paseoAgentId: "agt_arch", connectionId: cA.id },
    });
    await ctxArch.req("POST", "/api/agent/v1/session-watches", {
      token: tokArch.secret,
      body: { taskId: tArch, paseoAgentId: "agt_arch", connectionId: cB.id },
    });
    ctxArch.desk.store.transaction(() => {
      ctxArch.desk.store.sessionWatches.archiveRecipientGuard("srv_a", "agt_arch", new Date().toISOString());
    });
    await ctxArch.req("PATCH", `/api/tasks/${tArch}`, { human: true, body: { status: "awaiting_review" } });
    expect((await ctxArch.req("POST", `/api/tasks/${tArch}/accept`, { human: true, body: {} })).status).toBe(200);
    await ctxArch.desk.sessionWatches.drainOnce();
    expect(ctxArch.sends).toHaveLength(0);
    expect(ctxArch.desk.store.sessionWatches.handoffs.getRecipientArchivedGen("srv_a", "agt_arch")).toBe(1);
  });

  it("AC3/INV-5–6: A pre-E / B post-E / cancel A skips E without dropping later round; offline DELETE interrupts async POST with 409", async () => {
    let releaseInspect!: () => void;
    let enteredInspect!: () => void;
    const inspectStarted = new Promise<void>((resolve) => { enteredInspect = resolve; });
    const inspectGate = new Promise<void>((resolve) => { releaseInspect = resolve; });
    let gateNext = false;

    const ctx = await createDesk({
      agentsByUrl: { "ws://127.0.0.1:19601/ws": [makeInteractiveAgent("agt_race")] },
      inspectLiveOverride: async (_url, agentId) => {
        if (gateNext && agentId === "agt_race") {
          gateNext = false;
          enteredInspect();
          await inspectGate;
        }
        return makeInteractiveAgent(agentId);
      },
    });
    const conn = await ctx.addConnection("host1", "ws://127.0.0.1:19601/ws");
    const tokA = await ctx.issueToken("tokA", TOKEN_PERMISSIONS);
    const tokB = await ctx.issueToken("tokB", TOKEN_PERMISSIONS);
    const { taskId } = await ctx.createProjectAndTask("RaceTask");

    // Token A subscribes BEFORE event E (awaiting_review).
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      body: { taskId, paseoAgentId: "agt_race", connectionId: conn.id },
    })).status).toBe(201);

    // Hold delivery's inspectLive in flight while E occurs, B registers post-E, and A cancels!
    gateNext = true;
    expect((await ctx.req("PATCH", `/api/tasks/${taskId}`, { human: true, body: { status: "awaiting_review" } })).status).toBe(200);
    await inspectStarted;

    // Token B subscribes AFTER E (activated_after_seq >= E).
    expect((await ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokB.secret,
      body: { taskId, paseoAgentId: "agt_race", connectionId: conn.id },
    })).status).toBe(201);

    // Cancel A BEFORE the held inspectLive resolves -> B MUST NOT deliver E!
    await ctx.req("DELETE", `/api/agent/v1/session-watches/${taskId}?paseoAgentId=agt_race&connectionId=${conn.id}`, { token: tokA.secret });
    releaseInspect();
    await ctx.desk.sessionWatches.drainOnce();
    expect(ctx.sends.filter((s) => s.text.includes("等待人工审阅"))).toHaveLength(0);

    // Later terminal round (after B's activation) MUST still deliver 1 via B!
    expect((await ctx.req("POST", `/api/tasks/${taskId}/accept`, { human: true, body: {} })).status).toBe(200);
    await ctx.desk.sessionWatches.drainOnce();
    expect(ctx.sends.filter((s) => s.text.includes("任务已完成"))).toHaveLength(1);

    // Offline DELETE interrupts an in-flight async POST -> POST fails 409 with zero write.
    let releasePostInspect!: () => void;
    let enteredPostInspect!: () => void;
    const postInspectStarted = new Promise<void>((resolve) => { enteredPostInspect = resolve; });
    const postInspectGate = new Promise<void>((resolve) => { releasePostInspect = resolve; });
    const origInspect = ctx.desk.bridge.inspectLive.bind(ctx.desk.bridge);
    ctx.desk.bridge.inspectLive = async (connectionId: string, agentId: string) => {
      enteredPostInspect();
      await postInspectGate;
      return origInspect(connectionId, agentId);
    };
    const { taskId: t2 } = await ctx.createProjectAndTask("RaceCancel");
    const postPromise = ctx.req("POST", "/api/agent/v1/session-watches", {
      token: tokA.secret,
      body: { taskId: t2, paseoAgentId: "agt_race", connectionId: conn.id },
    });
    await postInspectStarted;
    expect((await ctx.req("DELETE", `/api/agent/v1/session-watches/${t2}?paseoAgentId=agt_race&connectionId=${conn.id}`, { token: tokA.secret })).status).toBe(200);
    releasePostInspect();
    const postRes = await postPromise;
    expect(postRes.status).toBe(409);
    const activeSources = ctx.desk.store.sessionWatches.listLiveSourcesForToken({
      tokenId: tokA.token.id,
      sourceKind: "manual",
      taskId: t2,
      includeTerminalPending: true,
    });
    expect(activeSources).toHaveLength(0);
  });

  it("AC6/INV-10: CLI help no longer mentions retired folio_watch_ tokens", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runToolCli(["--help"], {
      env: {},
      cwd: process.cwd(),
      homedir: osSafeHome(),
      stdout: { write: (chunk: string) => { stdout += chunk; } },
      stderr: { write: (chunk: string) => { stderr += chunk; } },
    });
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).not.toContain("folio_watch_");
    expect(stdout).toContain("session_watches:write");
  });

  it("AC5/wire: locked v0.22.4 WebSocket verifies queue.list() without wall-clock truncation", async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const env = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        const send = (payload: Record<string, unknown>) => ws.send(JSON.stringify({ type: "session", message: payload }));
        if (env.type === "hello") {
          send({
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_skew",
              version: "0.22.4",
              protocolVersion: 1,
              features: { nonAgentMessageQueue: true, agentMessageQueue: true },
            },
          });
          return;
        }
        const msg = env.type === "session" && env.message ? env.message as Record<string, unknown> : null;
        if (!msg) return;
        if (msg.type === "agent.queue.sync.request") {
          send({
            type: "agent.queue.sync.response",
            payload: {
              requestId: msg.requestId,
              sync: { mode: "snapshot", epoch: "q1", headSeq: 1 },
              snapshot: {
                items: [{
                  seq: 1,
                  value: {
                    id: "folio-watch:v2:h1:completed:s9:abc1234567",
                    seq: 1,
                    // Skewed 1 hour in the past relative to Folio!
                    enqueuedAt: "2020-01-01T00:00:00.000Z",
                    text: "[Folio 任务提醒] 任务已完成",
                    sender: { kind: "user" },
                    held: false,
                    state: "queued",
                  },
                }],
                meta: { held: false },
              },
              error: null,
            },
          });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const session: DeskSession = openLiveSession({ url: `ws://127.0.0.1:${port}/ws`, clientId: "folio-sw-wire-v4" });
    try {
      await session.connect();
      const waitDeadline = Date.now() + 2000;
      while (session.getConnectionState().status !== "connected" && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(session.supportsNonAgentMessageQueue?.()).toBe(true);
      const check = await session.inspectMessageDelivery!("agt_skew", {
        messageId: "folio-watch:v2:h1:completed:s9:abc1234567",
      });
      expect(check.status).toBe("confirmed");
    } finally {
      await session.close().catch(() => undefined);
      wss.close();
      server.close();
      await once(server, "close").catch(() => undefined);
    }
  });
});

function osSafeHome(): string {
  return tmpdir();
}
