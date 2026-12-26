import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FOLIO_SOURCE_SERVER_HEADER } from "@shared/dto/common.js";
import type { PaseoCatalog, SetupTaskPaseoPort } from "../server/domain/ports/paseo.js";
import { resolveTaskEnv } from "../server/domain/task-env.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { migration as sortOrderMigration } from "../server/store/migrations/20261226072125-connection-sort-order.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const opened: Array<{ root: string; desk: OpenedFolio }> = [];
const dbs: Database.Database[] = [];
const stores: FolioStore[] = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop()!;
    await item.desk.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
  while (stores.length) stores.pop()?.close();
  while (dbs.length) dbs.pop()?.close();
});

function catalogWith(providerId: string, modelId: string, projects: PaseoCatalog["projects"] = []): PaseoCatalog {
  return {
    providers: [{ id: providerId, label: providerId, enabled: true, status: "ready", modes: [], models: [{ id: modelId, label: modelId, isDefault: true }] }],
    profiles: [{ id: "prof_1", name: "Default", provider: providerId, model: modelId, modeId: null, thinkingOptionId: null }],
    projects,
    workspaces: [],
  };
}

function runtimeBearer(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`;
}

async function bootMulti(sessions: Record<string, FakeSession>, existingRoot?: string) {
  const root = existingRoot ?? await mkdtemp(path.join(tmpdir(), "folio-host-order-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    {
      waitTimeoutMs: 30,
      timerPollMs: 0,
      opener: (config) => sessions[config.url] ?? Object.values(sessions)[0]!,
    },
  );
  opened.push({ root, desk });
  const auth = await login(desk.app, fixturePassphrase(desk.store));
  return { root, desk, auth };
}

async function addConnection(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  options: { name: string; url: string; watch?: boolean; storedServerId?: string | null },
): Promise<string> {
  const res = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: options.name, url: options.url }),
  }));
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { connection: { id: string } }).connection.id;
  if (options.storedServerId !== undefined) {
    desk.store.connections.updateConnection(id, { server_id: options.storedServerId, updated_at: new Date().toISOString() });
  }
  if (options.watch !== false) {
    expect((await desk.app.request(`http://localhost/api/connections/${id}/watch`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
  }
  return id;
}

describe("connection sort_order migration and store", () => {
  it("backfills legacy connections once by (created_at ASC, id ASC) and never overwrites user order on re-run", () => {
    const db = new Database(":memory:");
    dbs.push(db);
    db.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        transport TEXT NOT NULL DEFAULT 'direct',
        relay_security TEXT,
        watch_enabled INTEGER NOT NULL DEFAULT 0,
        inject_folio_mcp INTEGER NOT NULL DEFAULT 1,
        system_prompt TEXT NOT NULL DEFAULT '',
        server_id TEXT,
        endpoint_generation INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO connections VALUES
        ('con_b', 'B', 'ws://127.0.0.1/b', 'direct', NULL, 0, 1, '', NULL, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('con_a', 'A', 'ws://127.0.0.1/a', 'direct', NULL, 0, 1, '', NULL, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('con_c', 'C', 'ws://127.0.0.1/c', 'direct', NULL, 0, 1, '', NULL, 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);

    sortOrderMigration.up(db);
    const readOrder = () => db.prepare("SELECT id, sort_order FROM connections ORDER BY sort_order ASC, created_at ASC, id ASC").all() as Array<{ id: string; sort_order: number }>;
    expect(readOrder()).toEqual([
      { id: "con_a", sort_order: 0 },
      { id: "con_b", sort_order: 1 },
      { id: "con_c", sort_order: 2 },
    ]);

    // Simulate user reordering to [C, A, B] and restarting / re-running migration.
    db.prepare("UPDATE connections SET sort_order = 0 WHERE id = 'con_c'").run();
    db.prepare("UPDATE connections SET sort_order = 1 WHERE id = 'con_a'").run();
    db.prepare("UPDATE connections SET sort_order = 2 WHERE id = 'con_b'").run();
    sortOrderMigration.up(db);
    expect(readOrder()).toEqual([
      { id: "con_c", sort_order: 0 },
      { id: "con_a", sort_order: 1 },
      { id: "con_b", sort_order: 2 },
    ]);
  });

  it("appends omitted sort_order, preserves relative order on delete, and validates reorderConnections atomically without touching generation/state", () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    const base = {
      url: "ws://127.0.0.1/x",
      transport: "direct",
      relay_security: null,
      watch_enabled: 1,
      inject_folio_mcp: 0,
      system_prompt: "prompt",
      server_id: "srv_x",
      endpoint_generation: 3,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    store.connections.insertConnection({ ...base, id: "con_1", name: "One", created_at: "2026-01-01T00:00:01.000Z" });
    store.connections.insertConnection({ ...base, id: "con_2", name: "Two", created_at: "2026-01-01T00:00:02.000Z" });
    store.connections.insertConnection({ ...base, id: "con_3", name: "Three", created_at: "2026-01-01T00:00:03.000Z" });
    expect(store.connections.listConnections().map((r) => [r.id, r.sort_order])).toEqual([
      ["con_1", 0],
      ["con_2", 1],
      ["con_3", 2],
    ]);

    store.connections.replaceObservations("con_1", [{ connection_id: "con_1", agent_id: "agt_1", payload_json: "{}", observed_at: base.created_at }]);
    const seq = store.connections.reserveModelCatalogFetch("con_1", 3)!;
    store.connections.saveModelCatalog({
      connectionId: "con_1",
      endpointGeneration: 3,
      seq,
      providers: [{ id: "codex", label: "codex", enabled: true, status: "ready", modes: [], models: [{ id: "m1", label: "m1" }] }],
      fetchedAt: base.created_at,
    });

    // Validation errors: invalid / duplicate / stale
    expect(() => store.connections.reorderConnections(["con_1", "con_1", "con_2"], "2026-01-02T00:00:00.000Z")).toThrowError(expect.objectContaining({ status: 400, code: "bad_field" }));
    expect(() => store.connections.reorderConnections(["con_1", " ", "con_2"], "2026-01-02T00:00:00.000Z")).toThrowError(expect.objectContaining({ status: 400, code: "bad_field" }));
    expect(() => store.connections.reorderConnections(["con_1", "con_2"], "2026-01-02T00:00:00.000Z")).toThrowError(expect.objectContaining({ status: 409, code: "conflict" }));
    expect(() => store.connections.reorderConnections(["con_1", "con_2", "con_extra"], "2026-01-02T00:00:00.000Z")).toThrowError(expect.objectContaining({ status: 409, code: "conflict" }));

    // Reorder [con_3, con_2, con_1]: only con_3 and con_1 change sort_order; con_2 stays untouched.
    const next = store.connections.reorderConnections(["con_3", "con_2", "con_1"], "2026-01-05T00:00:00.000Z");
    expect(next.map((r) => [r.id, r.sort_order])).toEqual([
      ["con_3", 0],
      ["con_2", 1],
      ["con_1", 2],
    ]);
    expect(store.connections.getConnection("con_2")?.updated_at).toBe("2026-01-01T00:00:00.000Z");
    expect(store.connections.getConnection("con_1")).toMatchObject({
      sort_order: 2,
      updated_at: "2026-01-05T00:00:00.000Z",
      endpoint_generation: 3,
      watch_enabled: 1,
      inject_folio_mcp: 0,
      system_prompt: "prompt",
      server_id: "srv_x",
      url: base.url,
    });
    expect(store.connections.listObservations("con_1")).toHaveLength(1);
    expect(store.connections.getModelCatalog("con_1")?.providers).toHaveLength(1);

    // Deleting middle keeps relative order of remaining hosts.
    store.connections.deleteConnection("con_2");
    expect(store.connections.listConnections().map((r) => r.id)).toEqual(["con_3", "con_1"]);
  });
});

describe("Human-only PUT /api/connections/order and read-surface consistency", () => {
  it("enforces human session + CSRF + Origin, rejects agent tokens, propagates order across all read APIs, and persists across restart", async () => {
    const urlA = "ws://127.0.0.1:19101/ws";
    const urlB = "ws://127.0.0.1:19102/ws";
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_a";
    sessionA.catalog = catalogWith("omp", "a-model", [{ id: "p_a", name: "tasks", rootPath: "/a/.folio/tasks", kind: "directory" }]);
    const sessionB = new FakeSession();
    sessionB.serverId = "srv_b";
    sessionB.catalog = catalogWith("omp", "b-model", [{ id: "p_b", name: "tasks", rootPath: "/b/.folio/tasks", kind: "directory" }]);

    const { root, desk, auth } = await bootMulti({ [urlA]: sessionA, [urlB]: sessionB });
    const hostA = await addConnection(desk, auth, { name: "HostA", url: urlA, storedServerId: "srv_a" });
    const hostB = await addConnection(desk, auth, { name: "HostB", url: urlB, storedServerId: "srv_b" });
    const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, { method: "POST", body: JSON.stringify({ name: "admin" }) }));
    const adminToken = ((await tokenRes.json()) as { secret: string }).secret;

    // Unauthenticated -> 401
    expect((await desk.app.request("http://localhost/api/connections/order", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionIds: [hostB, hostA] }),
    })).status).toBe(401);

    // Agent Bearer tokens -> 401 (strictly human-only)
    for (const bearer of [adminToken, runtimeBearer("folio_run_", "orderCheck")]) {
      const agentAttempt = await desk.app.request("http://localhost/api/connections/order", {
        method: "PUT",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ connectionIds: [hostB, hostA] }),
      });
      expect(agentAttempt.status).toBe(401);
    }

    // Wrong CSRF -> 403
    expect((await desk.app.request("http://localhost/api/connections/order", {
      method: "PUT",
      headers: { cookie: auth.cookie, "x-desk-csrf": "bad", "content-type": "application/json" },
      body: JSON.stringify({ connectionIds: [hostB, hostA] }),
    })).status).toBe(403);

    // Bad payload -> 400; stale payload -> 409 (with localized message)
    const badRes = await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify({ connectionIds: [hostA, hostA] }),
    }));
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: { code: string; message: string } }).error.code).toBe("bad_field");

    const staleRes = await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify({ connectionIds: [hostA] }),
    }));
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { error: { code: string } }).error.code).toBe("conflict");

    // Valid reorder does not disconnect live sessions and supports x-folio-language
    let closeCallsA = 0;
    let closeCallsB = 0;
    const origCloseA = sessionA.close.bind(sessionA);
    const origCloseB = sessionB.close.bind(sessionB);
    sessionA.close = async () => { closeCallsA += 1; return origCloseA(); };
    sessionB.close = async () => { closeCallsB += 1; return origCloseB(); };
    const okRes = await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      headers: { "x-folio-language": "en" },
      body: JSON.stringify({ connectionIds: [hostB, hostA] }),
    }));
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { connections: Array<{ id: string; placeText?: { en: string } }> };
    expect(okBody.connections.map((c) => c.id)).toEqual([hostB, hostA]);
    expect(okBody.connections[0]?.placeText?.en).toBeTruthy();
    expect(closeCallsA).toBe(0);
    expect(closeCallsB).toBe(0);
    expect(desk.bridge.isLive(hostA)).toBe(true);
    expect(desk.bridge.isLive(hostB)).toBe(true);

    // GET /api/connections, GET /api/agent/v1/connections, MCP list_connections, get_dispatch_context all match
    const humanList = ((await (await desk.app.request("http://localhost/api/connections", authed(auth))).json()) as { connections: Array<{ id: string }> }).connections;
    expect(humanList.map((c) => c.id)).toEqual([hostB, hostA]);

    const agentList = ((await (await desk.app.request("http://localhost/api/agent/v1/connections", {
      headers: { authorization: `Bearer ${adminToken}` },
    })).json()) as { connections: Array<{ id: string }> }).connections;
    expect(agentList.map((c) => c.id)).toEqual([hostB, hostA]);

    const mcpListRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_connections", arguments: {} } }),
    });
    const mcpList = JSON.parse(((await mcpListRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { connections: Array<{ id: string }> };
    expect(mcpList.connections.map((c) => c.id)).toEqual([hostB, hostA]);

    const taskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "检查分发上下文顺序" }),
    }));
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    const ctxRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_dispatch_context", arguments: { taskId } } }),
    });
    const ctx = JSON.parse(((await ctxRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { connections: Array<{ id: string }> };
    expect(ctx.connections.map((c) => c.id)).toEqual([hostB, hostA]);

    // Restart from same data dir -> order persists!
    await desk.close();
    opened.pop();
    const reopened = await bootMulti({ [urlA]: sessionA, [urlB]: sessionB }, root);
    expect(reopened.desk.store.connections.listConnections().map((c) => c.id)).toEqual([hostB, hostA]);
  });
});

describe("auto-detect dispatch selection follows host sort_order", () => {
  it("picks higher-ranked host even without ~/.folio/tasks ahead of lower-ranked host that already has ~/.folio/tasks, without probing lower host", async () => {
    const urlWin = "ws://127.0.0.1:19111/ws";
    const urlMac = "ws://127.0.0.1:19112/ws";
    const win = new FakeSession();
    win.serverId = "srv_win";
    win.catalog = catalogWith("omp", "win-m", [{ id: "p_w", name: "tasks", rootPath: "C:\\Users\\demo\\.folio\\tasks", kind: "directory" }]);
    const mac = new FakeSession();
    mac.serverId = "srv_mac";
    mac.defaultTaskDirectoryPath = "/Users/demo/.folio/tasks";
    mac.catalog = catalogWith("omp", "mac-m", [{ id: "p_m_repo", name: "repo", rootPath: "/Users/demo/code/repo", kind: "git" }]);

    const { desk, auth } = await bootMulti({ [urlWin]: win, [urlMac]: mac });
    const hostWin = await addConnection(desk, auth, { name: "Win", url: urlWin, storedServerId: "srv_win" });
    const hostMac = await addConnection(desk, auth, { name: "Mac", url: urlMac, storedServerId: "srv_mac" });

    // Reorder so Mac is first, Win is second.
    expect((await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      body: JSON.stringify({ connectionIds: [hostMac, hostWin] }),
    }))).status).toBe(200);

    win.catalogCalls = 0;
    win.catalogProjectCalls = 0;
    mac.defaultTaskDirectoryCalls = 0;

    const create = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "网页建单落 Mac" }),
    }));
    const taskId = ((await create.json()) as { task: { id: string } }).task.id;
    expect((await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(taskId)[0]).toMatchObject({
      connection_id: hostMac,
      cwd: "/Users/demo/.folio/tasks",
      provider: "omp/mac-m",
    });
    expect(mac.defaultTaskDirectoryCalls).toBe(1);
    expect(win.catalogCalls).toBe(0);
    expect(win.catalogProjectCalls).toBe(0);
  });

  it("falls through when top-ranked host is offline, has no models, or is Git-only; prefers complete hosts by tier then sort_order; keeps higher priority rules intact", async () => {
    const urlA = "ws://127.0.0.1:19121/ws";
    const urlB = "ws://127.0.0.1:19122/ws";
    const urlC = "ws://127.0.0.1:19123/ws";
    const urlD = "ws://127.0.0.1:19124/ws";
    const urlMac = "ws://127.0.0.1:19125/ws";

    const off = new FakeSession();
    off.serverId = "srv_off";
    const noModel = new FakeSession();
    noModel.serverId = "srv_nm";
    noModel.catalog = { providers: [], workspaces: [], projects: [{ id: "p_nm", name: "tasks", rootPath: "/nm/.folio/tasks", kind: "directory" }] };
    const safeNoModel = new FakeSession();
    safeNoModel.serverId = "srv_snm";
    safeNoModel.catalog = { providers: [], workspaces: [], projects: [{ id: "p_snm", name: "scratch", rootPath: "/snm/scratch", kind: "directory" }] };
    const safeComplete = new FakeSession();
    safeComplete.serverId = "srv_sc";
    safeComplete.catalog = catalogWith("omp", "sc-m", [{ id: "p_sc", name: "notes", rootPath: "/sc/notes", kind: "directory" }]);
    const mac = new FakeSession();
    mac.serverId = "srv_mac";
    mac.catalog = catalogWith("omp", "mac-m", [{ id: "p_mac", name: "tasks", rootPath: "/mac/.folio/tasks", kind: "directory" }]);

    const { desk, auth } = await bootMulti({ [urlA]: off, [urlB]: noModel, [urlC]: safeNoModel, [urlD]: safeComplete, [urlMac]: mac });
    const hostOff = await addConnection(desk, auth, { name: "Off", url: urlA, watch: false, storedServerId: "srv_off" });
    const hostNoModel = await addConnection(desk, auth, { name: "NoModel", url: urlB, storedServerId: "srv_nm" });
    const hostSafeNoModel = await addConnection(desk, auth, { name: "SafeNoModel", url: urlC, storedServerId: "srv_snm" });
    const hostComplete = await addConnection(desk, auth, { name: "Complete", url: urlD, storedServerId: "srv_sc" });

    // Order: Off -> NoModel (has ~/.folio/tasks, 0 models) -> SafeNoModel (tier 1 scratch, 0 models) -> Complete (tier 2 notes, has model).
    expect((await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      body: JSON.stringify({ connectionIds: [hostOff, hostNoModel, hostSafeNoModel, hostComplete] }),
    }))).status).toBe(200);

    const t1 = ((await (await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "顺延到完整安全目录" }),
    }))).json()) as { task: { id: string } }).task.id;
    expect((await desk.app.request(`http://localhost/api/tasks/${t1}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(t1)[0]).toMatchObject({
      connection_id: hostComplete,
      cwd: "/sc/notes",
      provider: "omp/sc-m",
    });

    // Source affinity still beats sort_order when header targets a live valid host.
    desk.store.connections.deleteConnection(hostOff);
    const hostMac = await addConnection(desk, auth, { name: "Mac", url: urlMac, storedServerId: "srv_mac" });
    expect((await desk.app.request("http://localhost/api/connections/order", authed(auth, {
      method: "PUT",
      body: JSON.stringify({ connectionIds: [hostComplete, hostNoModel, hostSafeNoModel, hostMac] }),
    }))).status).toBe(200);
    const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, { method: "POST", body: JSON.stringify({ name: "adm" }) }));
    const adminToken = ((await tokenRes.json()) as { secret: string }).secret;
    const t2Res = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        [FOLIO_SOURCE_SERVER_HEADER]: "srv_mac",
      },
      body: JSON.stringify({ title: "来源头优先于排序", autoStart: true }),
    });
    expect(t2Res.status).toBe(201);
    const t2Id = ((await t2Res.json()) as { task: { id: string } }).task.id;
    expect(desk.store.workflow.listTaskStages(t2Id)[0]?.connection_id).toBe(hostMac);

    // Explicit dispatch.config.connectionId still beats sort_order.
    expect((await desk.app.request("http://localhost/api/settings/dispatch", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: 0, enabled: true, connectionId: hostNoModel, cwd: "/forced", modelCandidates: [{ provider: "omp/forced", modeId: null, thinkingOptionId: null }] }),
    }))).status).toBe(200);
    const t3 = ((await (await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "显式锁定优先" }),
    }))).json()) as { task: { id: string } }).task.id;
    expect((await desk.app.request(`http://localhost/api/tasks/${t3}/start`, authed(auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(t3)[0]).toMatchObject({ connection_id: hostNoModel, cwd: "/forced" });
  });
});

describe("review #C4 regressions: Git safety, live checks, fallback tie-break, and phase merge", () => {
  function seedHost(store: FolioStore, id: string, sortOrder: number, gen = 0) {
    store.connections.insertConnection({
      id,
      name: id,
      url: `ws://127.0.0.1/${id}`,
      transport: "direct",
      relay_security: null,
      watch_enabled: 1,
      inject_folio_mcp: 1,
      system_prompt: "",
      server_id: `srv_${id}`,
      endpoint_generation: gen,
      sort_order: sortOrder,
      created_at: `2026-01-0${sortOrder + 1}T00:00:00.000Z`,
      updated_at: `2026-01-0${sortOrder + 1}T00:00:00.000Z`,
    });
  }

  it("rejects an ensured directory classified as git and selects the next safe online host", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_git", 0);
    seedHost(store, "con_safe", 1);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => (id === "con_git"
        ? catalogWith("omp", "git-m", [{ id: "p_g", name: "tasks", rootPath: "/git/.folio/tasks", kind: "git" }])
        : catalogWith("omp", "safe-m", [{ id: "p_s", name: "folio-task", rootPath: "/safe/.folio/tasks", kind: "directory" }])),
      ensureDefaultTaskDirectory: async (id) => (id === "con_git" ? "/git/.folio/tasks" : null),
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved).toMatchObject({ connectionId: "con_safe", cwd: "/safe/.folio/tasks" });
  });

  it("skips a host that goes offline while another host is being probed", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0);
    seedHost(store, "con_b", 1);
    seedHost(store, "con_c", 2);
    const live = new Set(["con_a", "con_b", "con_c"]);
    const port: SetupTaskPaseoPort = {
      isLive: (id) => live.has(id),
      listCatalog: async (id) => {
        if (id === "con_a") {
          live.delete("con_b");
          return catalogWith("omp", "a-m", [{ id: "pa", name: "repo", rootPath: "/a/repo", kind: "git" }]);
        }
        if (id === "con_b") {
          return catalogWith("omp", "b-m", [{ id: "pb", name: "folio-task", rootPath: "/b/.folio/tasks", kind: "directory" }]);
        }
        return catalogWith("omp", "c-m", [{ id: "pc", name: "folio-task", rootPath: "/c/.folio/tasks", kind: "directory" }]);
      },
      ensureDefaultTaskDirectory: async () => null,
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved).toMatchObject({ connectionId: "con_c", cwd: "/c/.folio/tasks" });
  });

  it("breaks equal-gap incomplete ties by sort_order rather than favoring dedicated-cwd missing-model hosts", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0);
    seedHost(store, "con_b", 1);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => (id === "con_a"
        ? catalogWith("omp", "a-m", [{ id: "pa", name: "repo", rootPath: "/a/repo", kind: "git" }])
        : { providers: [], profiles: [], workspaces: [], projects: [{ id: "pb", name: "folio-task", rootPath: "/b/.folio/tasks", kind: "directory" }] }),
      ensureDefaultTaskDirectory: async () => null,
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved.connectionId).toBe("con_a");
    expect(resolved.cwd).toBeNull();
    expect(resolved.candidates).toHaveLength(1);
  });

  it("drops preferredFallback when preferred host changes endpoint generation during remaining probe", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_pref", 0, 0);
    seedHost(store, "con_other", 1, 0);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => {
        if (id === "con_pref") {
          return catalogWith("omp", "p-m", [{ id: "pp", name: "repo", rootPath: "/pref/repo", kind: "git" }]);
        }
        store.connections.updateConnection("con_pref", { endpoint_generation: 1, updated_at: "2026-01-09T00:00:00.000Z" });
        return catalogWith("omp", "o-m", [{ id: "po", name: "repo", rootPath: "/other/repo", kind: "git" }]);
      },
      ensureDefaultTaskDirectory: async () => null,
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), { preferredConnectionId: "con_pref" });
    expect(resolved).toMatchObject({ connectionId: "con_other", cwd: null, endpointGeneration: 0 });
  });

  it("merges an ensured dedicated directory from phase 1 with models refreshed before phase 2", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0, 0);
    seedHost(store, "con_b", 1, 0);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => {
        if (id === "con_a") {
          return { providers: [], profiles: [], workspaces: [], projects: [{ id: "pa", name: "repo", rootPath: "/a/repo", kind: "git" }] };
        }
        const seq = store.connections.reserveModelCatalogFetch("con_a", 0)!;
        store.connections.saveModelCatalog({
          connectionId: "con_a",
          endpointGeneration: 0,
          seq,
          providers: [{ id: "omp", label: "omp", enabled: true, status: "ready", modes: [], models: [{ id: "fresh-a", label: "fresh-a", isDefault: true }] }],
          profiles: [],
          fetchedAt: "2026-01-09T00:00:00.000Z",
        });
        return catalogWith("omp", "b-m", [{ id: "pb", name: "scratch", rootPath: "/b/scratch", kind: "directory" }]);
      },
      ensureDefaultTaskDirectory: async (id) => (id === "con_a" ? "/a/.folio/tasks" : null),
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved).toMatchObject({
      connectionId: "con_a",
      cwd: "/a/.folio/tasks",
      candidates: [expect.objectContaining({ provider: "omp/fresh-a" })],
    });
  });

  it("keeps Linux path case distinct when checking ensured directory against Git projects", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0, 0);
    seedHost(store, "con_b", 1, 0);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => (id === "con_a"
        ? catalogWith("omp", "a-m", [{ id: "pa_git", name: "Tasks", rootPath: "/home/u/.folio/Tasks", kind: "git" }])
        : catalogWith("omp", "b-m", [{ id: "pb", name: "folio-task", rootPath: "/b/.folio/tasks", kind: "directory" }])),
      ensureDefaultTaskDirectory: async (id) => (id === "con_a" ? "/home/u/.folio/tasks" : null),
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved).toMatchObject({
      connectionId: "con_a",
      cwd: "/home/u/.folio/tasks",
      candidates: [expect.objectContaining({ provider: "omp/a-m" })],
    });
  });

  it("preserves explicit model candidates when every in-flight host probe goes offline", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0, 0);
    let alive = true;
    const explicit = [{ provider: "omp/explicit", modeId: null, thinkingOptionId: null }];
    const port: SetupTaskPaseoPort = {
      isLive: () => alive,
      listCatalogProjects: async () => {
        alive = false;
        return [{ id: "pa", name: "folio-task", rootPath: "/a/.folio/tasks", kind: "directory" }];
      },
      listCatalog: async () => {
        alive = false;
        return catalogWith("omp", "a-m", [{ id: "pa", name: "folio-task", rootPath: "/a/.folio/tasks", kind: "directory" }]);
      },
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), { modelCandidates: explicit });
    expect(resolved).toEqual({
      connectionId: null,
      cwd: null,
      candidates: explicit,
      endpointGeneration: null,
      cwdSource: "auto",
    });
  });

  it("re-checks higher-ranked dedicated hosts in phase 1 when their models arrive before a lower-ranked dedicated host returns", async () => {
    const store = new FolioStore(":memory:");
    stores.push(store);
    seedHost(store, "con_a", 0, 0);
    seedHost(store, "con_b", 1, 0);
    const port: SetupTaskPaseoPort = {
      isLive: () => true,
      listCatalog: async (id) => {
        if (id === "con_a") {
          return { providers: [], profiles: [], workspaces: [], projects: [{ id: "pa", name: "repo", rootPath: "/a/repo", kind: "git" }] };
        }
        const seq = store.connections.reserveModelCatalogFetch("con_a", 0)!;
        store.connections.saveModelCatalog({
          connectionId: "con_a",
          endpointGeneration: 0,
          seq,
          providers: [{ id: "omp", label: "omp", enabled: true, status: "ready", modes: [], models: [{ id: "fresh-a", label: "fresh-a", isDefault: true }] }],
          profiles: [],
          fetchedAt: "2026-01-09T00:00:00.000Z",
        });
        return catalogWith("omp", "b-m", [{ id: "pb", name: "folio-task", rootPath: "/b/.folio/tasks", kind: "directory" }]);
      },
      ensureDefaultTaskDirectory: async (id) => (id === "con_a" ? "/a/.folio/tasks" : null),
    };
    const resolved = await resolveTaskEnv(store, port, store.tasks.getDefaultProject(), {});
    expect(resolved).toMatchObject({
      connectionId: "con_a",
      cwd: "/a/.folio/tasks",
      candidates: [expect.objectContaining({ provider: "omp/fresh-a" })],
    });
  });
});
