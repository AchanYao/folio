import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import type { PaseoCatalog } from "../server/domain/ports/paseo.js";
import type { ModelCatalogSnapshot } from "../shared/dto/connection.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("connection model catalog snapshots", () => {
  it("shares one successful fetch across both pages and a restart, without a second host call", async () => {
    const session = new FakeSession();
    session.catalog = catalogOf("grok");
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const id = await createHost(desk, auth, "甲");

    expect((await connections(desk, auth)).find((item) => item.id === id)?.modelCatalog).toBeNull();
    expect(session.catalogCalls).toBe(0);

    const live = await human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    expect(live.status).toBe(200);
    const liveBody = await readCatalog(live);
    expect(liveBody.projects?.[0]?.rootPath).toBe("/work/grok");
    expect(session.catalogCalls).toBe(1);

    const listed = (await connections(desk, auth)).find((item) => item.id === id);
    expect(listed?.freshness).toBe("none");
    expect(listed?.modelCatalog?.providers[0]?.models[0]?.id).toBe("grok");
    expect(listed?.modelCatalog?.providers[0]?.modes[0]?.id).toBe("agent");
    expect(listed?.modelCatalog?.providers[0]?.models[0]?.thinkingOptions?.[0]?.id).toBe("high");
    expect(listed?.modelCatalog?.fetchedAt).toEqual(expect.any(String));
    expect(JSON.stringify(listed?.modelCatalog)).not.toContain("/work/grok");
    expect(session.catalogCalls).toBe(1);

    const again = await connections(desk, auth);
    expect(again.find((item) => item.id === id)?.modelCatalog?.providers[0]?.models[0]?.id).toBe("grok");
    expect(session.catalogCalls).toBe(1);

    const dataDir = desk.dataDir;
    const passphrase = desk.passphrase;
    const root = desk.root;
    opened.splice(opened.indexOf(desk), 1);
    await desk.close();
    const restartedSession = new FakeSession();
    restartedSession.catalog = catalogOf("should-not-be-read");
    const restarted = openFolio({ DESK_DATA_DIR: dataDir }, { opener: () => restartedSession, waitTimeoutMs: 30 });
    opened.push({ root, close: () => restarted.close() });
    const restartedAuth = await login(restarted.app, passphrase);
    const restored = (await connections(restarted, restartedAuth)).find((item) => item.id === id);
    expect(restored?.modelCatalog?.providers[0]?.models[0]?.id).toBe("grok");
    expect(restartedSession.catalogCalls).toBe(0);
  });

  it("keeps hosts apart, drops a snapshot when the endpoint changes or the host is deleted, and keeps it for a rename or MCP toggle", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const first = await createHost(desk, auth, "甲", "ws://127.0.0.1:6767/ws");
    const second = await createHost(desk, auth, "乙", "ws://127.0.0.1:6768/ws");

    session.catalogResults.push(catalogOf("alpha"), catalogOf("beta"));
    expect((await human(desk, auth, "GET", `/api/connections/${first}/catalog`)).status).toBe(200);
    expect((await human(desk, auth, "GET", `/api/connections/${second}/catalog`)).status).toBe(200);
    expect(modelId(await connections(desk, auth), first)).toBe("alpha");
    expect(modelId(await connections(desk, auth), second)).toBe("beta");

    expect((await human(desk, auth, "PATCH", `/api/connections/${first}`, { name: "甲改名" })).status).toBe(200);
    expect((await human(desk, auth, "PATCH", `/api/connections/${first}`, { injectFolioMcp: false })).status).toBe(200);
    expect(modelId(await connections(desk, auth), first)).toBe("alpha");
    expect(desk.store.connections.getConnection(first)?.endpoint_generation).toBe(0);

    expect((await human(desk, auth, "PATCH", `/api/connections/${second}`, { url: "ws://127.0.0.1:6770/ws" })).status).toBe(200);
    expect(desk.store.connections.getConnection(second)?.endpoint_generation).toBe(1);
    expect(modelId(await connections(desk, auth), second)).toBeNull();
    expect(snapshotRow(desk, second)).toBeUndefined();

    expect((await human(desk, auth, "DELETE", `/api/connections/${first}`)).status).toBe(200);
    expect(snapshotRow(desk, first)).toBeUndefined();
  });

  it("discards an in-flight fetch after the endpoint changes and does not let an older success overwrite a newer one", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const id = await createHost(desk, auth, "甲");
    const stale = deferred();
    const older = deferred();
    const newer = deferred();
    session.catalogGates.push(stale.promise, older.promise, newer.promise);
    session.catalogResults.push(catalogOf("stale"), catalogOf("older"), catalogOf("newer"));

    const inFlight = human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    await expect.poll(() => session.catalogCalls).toBe(1);
    expect((await human(desk, auth, "PATCH", `/api/connections/${id}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    stale.resolve();
    const discarded = await inFlight;
    expect(discarded.status).toBe(502);
    expect(await errorCode(discarded)).toBe("endpoint_changed");
    expect(modelId(await connections(desk, auth), id)).toBeNull();
    expect(snapshotRow(desk, id)).toBeUndefined();

    const first = human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    const second = human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    await expect.poll(() => session.catalogCalls).toBe(3);
    newer.resolve();
    expect((await second).status).toBe(200);
    older.resolve();
    expect((await first).status).toBe(200);
    expect(modelId(await connections(desk, auth), id)).toBe("newer");
  });

  it("keeps the last success when a later fetch fails, and a failed later fetch does not block an earlier success", async () => {
    const session = new FakeSession();
    session.catalog = catalogOf("kept");
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const id = await createHost(desk, auth, "甲");
    expect((await human(desk, auth, "GET", `/api/connections/${id}/catalog`)).status).toBe(200);

    session.failCatalog = new Error("offline");
    const failed = await human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    expect(failed.status).toBe(502);
    expect(modelId(await connections(desk, auth), id)).toBe("kept");

    session.failCatalog = null;
    const early = deferred();
    const late = deferred();
    session.catalogGates.push(early.promise, late.promise);
    session.catalogResults.push(catalogOf("early"), new Error("late-offline"));
    const first = human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    const second = human(desk, auth, "GET", `/api/connections/${id}/catalog`);
    await expect.poll(() => session.catalogCalls).toBe(4);
    late.resolve();
    expect((await second).status).toBe(502);
    early.resolve();
    expect((await first).status).toBe(200);
    expect(modelId(await connections(desk, auth), id)).toBe("early");
  });

  it("distinguishes never fetched from a successful empty list, and stores neither projects nor secrets", async () => {
    const session = new FakeSession();
    const desk = await start(session);
    const auth = await login(desk.app, desk.passphrase);
    const never = await createHost(desk, auth, "从未");
    const empty = await createHost(desk, auth, "空");
    const failed = await createHost(desk, auth, "失败");
    expect(modelId(await connections(desk, auth), never)).toBeNull();

    session.failCatalog = new Error("offline");
    expect((await human(desk, auth, "GET", `/api/connections/${failed}/catalog`)).status).toBe(502);
    expect(modelId(await connections(desk, auth), failed)).toBeNull();
    expect(snapshotRow(desk, failed)?.providers_json ?? null).toBeNull();

    session.failCatalog = null;
    session.catalog = {
      providers: [],
      projects: [{ id: "prj", name: "Secret Project", rootPath: "/secret/project" }],
      workspaces: [{ id: "ws", cwd: "/secret/project", title: "secret-ws" }],
    };
    expect((await human(desk, auth, "GET", `/api/connections/${empty}/catalog`)).status).toBe(200);
    const emptySnapshot = (await connections(desk, auth)).find((item) => item.id === empty)?.modelCatalog;
    expect(emptySnapshot).toMatchObject({ providers: [], fetchedAt: expect.any(String) });
    expect(emptySnapshot).not.toBeNull();

    desk.secrets.set(never, "super-secret-daemon");
    session.catalog = {
      providers: [{
        id: "paseo",
        label: "Paseo",
        enabled: true,
        status: "ok",
        error: "boom super-secret-daemon",
        message: "password=super-secret-daemon",
        modes: [{ id: "agent", label: "Agent" }],
        models: [{ id: "grok", label: "Grok", thinkingOptions: [{ id: "high", label: "High" }] }],
      }],
      projects: [{ id: "prj", name: "Secret Project", rootPath: "/secret/project" }],
      workspaces: [{ id: "ws", cwd: "/secret/project", title: "secret-ws" }],
    };
    const live = await human(desk, auth, "GET", `/api/connections/${never}/catalog`);
    expect(live.status).toBe(200);
    const liveBody = await readCatalog(live);
    expect(liveBody.projects?.[0]?.rootPath).toBe("/secret/project");
    expect(JSON.stringify(liveBody.providers)).not.toContain("super-secret-daemon");
    const row = snapshotRow(desk, never);
    expect(row?.providers_json).not.toContain("super-secret-daemon");
    expect(row?.providers_json).not.toContain("/secret/project");
    expect(row?.providers_json).not.toContain("secret-ws");
    expect(row?.providers_json).not.toContain("projects");
    expect(JSON.parse(row?.providers_json ?? "{}")).toEqual([expect.objectContaining({
      error: "boom [REDACTED]",
      models: [expect.objectContaining({ id: "grok", thinkingOptions: [{ id: "high", label: "High" }] })],
    })]);

    const token = await issueToken(desk, auth);
    session.catalogCalls = 0;
    session.catalog = catalogOf("from-agent");
    const agentLive = await agent(desk, token, "GET", `/api/agent/v1/connections/${empty}/catalog`);
    expect(agentLive.status).toBe(200);
    const agentCatalog = await readCatalog(agentLive);
    expect(agentCatalog.projects?.[0]?.rootPath).toBe("/work/from-agent");
    expect(modelId(await connections(desk, auth), empty)).toBe("from-agent");
    expect(snapshotRow(desk, empty)?.providers_json).not.toContain("/work/from-agent");
    const agentList = await agent(desk, token, "GET", "/api/agent/v1/connections");
    expect(JSON.stringify(await agentList.json())).not.toContain("from-agent");
  });

  it("adds the snapshot table to an old database without inventing a fetch", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-model-catalog-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    raw.prepare("INSERT INTO connections(id, name, url, created_at, updated_at) VALUES ('con_old', '旧', 'ws://127.0.0.1:9/ws', 't0', 't0')").run();
    raw.close();
    const store = new FolioStore(file);
    expect(store.connections.getModelCatalog("con_old")).toBeNull();
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'connection_model_catalogs'").get()).toBeTruthy();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
});

function catalogOf(modelId: string): PaseoCatalog {
  return {
    providers: [{
      id: "paseo",
      label: "Paseo",
      enabled: true,
      status: "ok",
      modes: [{ id: "agent", label: "Agent" }],
      models: [{ id: modelId, label: modelId, thinkingOptions: [{ id: "high", label: "High" }] }],
    }],
    projects: [{ id: `prj_${modelId}`, name: modelId, rootPath: `/work/${modelId}` }],
    workspaces: [{ id: `ws_${modelId}`, cwd: `/work/${modelId}`, title: modelId }],
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, resolve };
}

async function start(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string; session: FakeSession }> {
  const desk = await boot({ session });
  opened.push(desk);
  return desk;
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  }));
}

async function createHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/connections", { name, url });
  expect(response.status).toBe(201);
  const body = await readConnection(response);
  expect(body.connection.modelCatalog).toBeNull();
  expect(body.connection.freshness).toBe("none");
  return body.connection.id;
}

async function connections(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<Array<{ id: string; freshness: string; modelCatalog: ModelCatalogSnapshot | null }>> {
  const response = await human(desk, auth, "GET", "/api/connections");
  expect(response.status).toBe(200);
  return (await readConnectionList(response)).connections;
}

function modelId(listed: Array<{ id: string; modelCatalog: ModelCatalogSnapshot | null }>, id: string): string | null {
  const snapshot = listed.find((item) => item.id === id)?.modelCatalog;
  if (!snapshot) return null;
  return snapshot.providers[0]?.models[0]?.id ?? "";
}

function snapshotRow(desk: OpenedFolio, id: string): { providers_json: string } | undefined {
  return desk.store.db.prepare("SELECT providers_json FROM connection_model_catalogs WHERE connection_id = ?").get(id) as { providers_json: string } | undefined;
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "目录" });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("secret" in body) || typeof body.secret !== "string") throw new Error("missing token");
  return body.secret;
}

async function errorCode(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("error" in body) || !body.error || typeof body.error !== "object" || !("code" in body.error) || typeof body.error.code !== "string") {
    throw new Error("missing error code");
  }
  return body.error.code;
}

async function readCatalog(response: Response): Promise<PaseoCatalog> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("providers" in body) || !Array.isArray(body.providers)) throw new Error("missing catalog");
  return body as PaseoCatalog;
}

async function readConnection(response: Response): Promise<{ connection: { id: string; modelCatalog: ModelCatalogSnapshot | null; freshness: string } }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("connection" in body) || !body.connection || typeof body.connection !== "object") throw new Error("missing connection");
  return { connection: connectionFields(body.connection) };
}

async function readConnectionList(response: Response): Promise<{ connections: Array<{ id: string; freshness: string; modelCatalog: ModelCatalogSnapshot | null }> }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("connections" in body) || !Array.isArray(body.connections)) throw new Error("missing connections");
  return { connections: body.connections.map((item) => connectionFields(item)) };
}

function connectionFields(value: unknown): { id: string; freshness: string; modelCatalog: ModelCatalogSnapshot | null } {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" || !("freshness" in value) || typeof value.freshness !== "string" || !("modelCatalog" in value)) {
    throw new Error("missing connection fields");
  }
  return { id: value.id, freshness: value.freshness, modelCatalog: snapshotFields(value.modelCatalog) };
}

function snapshotFields(value: unknown): ModelCatalogSnapshot | null {
  if (value == null) return null;
  if (typeof value !== "object" || !("providers" in value) || !Array.isArray(value.providers) || !("fetchedAt" in value) || typeof value.fetchedAt !== "string") {
    throw new Error("missing model snapshot");
  }
  return value as ModelCatalogSnapshot;
}
