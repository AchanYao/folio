import { afterEach, describe, expect, it } from "vitest";
import { setImmediate } from "node:timers/promises";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { FREE_SESSION_SETTING_KEY, readFreeSessionSettings } from "../server/free-session-settings.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, login, sampleAgent } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function settle() {
  for (let i = 0; i < 6; i += 1) await setImmediate();
}

function tableCounts(store: OpenedFolio["store"]) {
  const db = (store as unknown as { db: { prepare(sql: string): { all(): unknown[]; get(): { n: number } } } }).db;
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() ?? { n: 0 }).n;
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  return {
    names,
    tasks: count("tasks"),
    stages: count("task_stages"),
    runs: count("stage_runs"),
  };
}

describe("free session settings", () => {
  it("defaults off on new and existing stores, persists the switch, and rejects invalid or stale writes", async () => {
    const desk = await boot();
    desks.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const request = (method: string, path: string, body?: unknown) => desk.app.request(`http://localhost${path}`, authed(auth, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
    }));

    const fresh = await request("GET", "/api/settings/free-sessions");
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual({ showOnBoard: false, version: 0, updatedAt: null });
    expect(readFreeSessionSettings(desk.store)).toEqual({ showOnBoard: false, version: 0, updatedAt: null });

    // A store with unrelated or malformed settings still reads as the documented default.
    desk.store.settings.setSetting("unrelated", "value");
    expect(readFreeSessionSettings(desk.store)).toEqual({ showOnBoard: false, version: 0, updatedAt: null });
    desk.store.settings.setSetting(FREE_SESSION_SETTING_KEY, "{broken");
    expect(readFreeSessionSettings(desk.store)).toEqual({ showOnBoard: false, version: 0, updatedAt: null });
    desk.store.settings.setSetting(FREE_SESSION_SETTING_KEY, JSON.stringify({ showOnBoard: "yes", version: 4 }));
    expect(readFreeSessionSettings(desk.store)).toEqual({ showOnBoard: false, version: 0, updatedAt: null });
    expect(await (await request("GET", "/api/settings/free-sessions")).json()).toEqual({ showOnBoard: false, version: 0, updatedAt: null });
    desk.store.settings.setSetting(FREE_SESSION_SETTING_KEY, JSON.stringify({ showOnBoard: false, version: 2, updatedAt: null }));

    for (const body of [
      { version: 2 },
      { showOnBoard: "yes", version: 2 },
      { showOnBoard: 1, version: 2 },
      { showOnBoard: true },
      { showOnBoard: true, version: -1 },
      { showOnBoard: true, version: 1.5 },
      { showOnBoard: true, version: "2" },
    ]) {
      const rejected = await request("PATCH", "/api/settings/free-sessions", body);
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      const payload = await rejected.json() as { error: { code: string } };
      expect(payload.error.code).toBe("bad_field");
    }

    const saved = await request("PATCH", "/api/settings/free-sessions", { showOnBoard: true, version: 2 });
    expect(saved.status).toBe(200);
    const savedBody = await saved.json() as { showOnBoard: boolean; version: number; updatedAt: string };
    expect(savedBody).toMatchObject({ showOnBoard: true, version: 3 });
    expect(savedBody.updatedAt).toEqual(expect.any(String));
    expect(await (await request("GET", "/api/settings/free-sessions")).json()).toMatchObject({ showOnBoard: true, version: 3 });

    const stale = await request("PATCH", "/api/settings/free-sessions", { showOnBoard: false, version: 2 });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("conflict");
    const off = await request("PATCH", "/api/settings/free-sessions", { showOnBoard: false, version: 3 });
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ showOnBoard: false, version: 4 });

    const onAgain = await request("PATCH", "/api/settings/free-sessions", { showOnBoard: true, version: 4 });
    expect(onAgain.status).toBe(200);
    // Reopening the same data directory keeps the saved setting (existing store upgrade path).
    const reopened = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: desk.dataDir }, { opener: () => desk.session });
    try {
      const reopenedAuth = await login(reopened.app, desk.passphrase);
      const persisted = await reopened.app.request("http://localhost/api/settings/free-sessions", authed(reopenedAuth));
      expect(await persisted.json()).toMatchObject({ showOnBoard: true, version: 5 });
    } finally {
      await reopened.close();
    }
  });

  it("allows only a signed-in human with same-origin CSRF and writes nothing but the settings row", async () => {
    const desk = await boot();
    desks.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    desk.session.holdWaits = true;
    await desk.bridge.watch(connectionId);
    const request = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => desk.app.request(`http://localhost${path}`, authed(auth, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const projectId = (await (await request("POST", "/api/projects", { name: "设置项目", defaultConnectionId: connectionId, defaultCwd: "/repo", worktreeEnabled: false })).json()).project.id as string;
    const template = (await (await request("POST", "/api/templates", {
      name: "设置模板", catalogConnectionId: connectionId,
      stages: [{ name: "开发", kind: "agent", provider: "codex/gpt", promptTemplate: "开发" }],
    })).json()).template as { id: string };
    const task = (await (await request("POST", "/api/tasks", { projectId, title: "令牌任务", templateId: template.id })).json()).task as { id: string };
    const started = await request("POST", `/api/tasks/${task.id}/start`, {});
    expect(started.status).toBe(200);
    await desk.bridge.drain();
    await settle();
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(task.id)!.current_run_id!)!;
    const stageToken = bindRunToken(desk.store, run.id);
    const admin = (await (await request("POST", "/api/tokens", { name: "管理" })).json()).secret as string;
    desk.session.agents = [sampleAgent({ id: "free-1", title: "游离会话", cwd: "/repo", status: "idle" })];
    desk.session.emitAgents();
    await desk.bridge.drain();
    await settle();

    const before = tableCounts(desk.store);
    expect(before.names).not.toContain("external_session_adoptions");

    expect((await desk.app.request("http://localhost/api/settings/free-sessions")).status).toBe(401);
    const noCsrf = await desk.app.request("http://localhost/api/settings/free-sessions", {
      method: "PATCH", headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ showOnBoard: true, version: 0 }),
    });
    expect(noCsrf.status).toBe(403);
    const crossOrigin = await desk.app.request("http://localhost/api/settings/free-sessions", {
      method: "PATCH",
      headers: { cookie: auth.cookie, origin: "http://evil.example", "x-desk-csrf": auth.csrf, "content-type": "application/json" },
      body: JSON.stringify({ showOnBoard: true, version: 0 }),
    });
    expect(crossOrigin.status).toBe(403);
    for (const token of [admin, stageToken]) {
      const bearerGet = await desk.app.request("http://localhost/api/settings/free-sessions", { headers: { authorization: `Bearer ${token}` } });
      expect(bearerGet.status).toBe(401);
      const bearerPatch = await desk.app.request("http://localhost/api/settings/free-sessions", {
        method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ showOnBoard: true, version: 0 }),
      });
      expect(bearerPatch.status).toBe(401);
    }
    expect(readFreeSessionSettings(desk.store)).toEqual({ showOnBoard: false, version: 0, updatedAt: null });

    const writesBefore = { creates: desk.session.creates.length, sends: desk.session.sends.length };
    const saved = await request("PATCH", "/api/settings/free-sessions", { showOnBoard: true, version: 0 });
    expect(saved.status).toBe(200);
    const listed = await request("GET", "/api/connections", undefined, { [FOLIO_LANGUAGE_HEADER]: "en" });
    expect(listed.status).toBe(200);
    const listedBody = await listed.json() as { connections: Array<{ agents: Array<{ id: string }> }> };
    expect(listedBody.connections[0]!.agents.some((agent) => agent.id === "free-1")).toBe(true);
    const taskList = await request("GET", `/api/tasks?projectId=${projectId}`);
    expect(taskList.status).toBe(200);

    const after = tableCounts(desk.store);
    expect(after.names).toEqual(before.names);
    expect(after.tasks).toBe(before.tasks);
    expect(after.stages).toBe(before.stages);
    expect(after.runs).toBe(before.runs);
    expect(desk.session.creates).toHaveLength(writesBefore.creates);
    expect(desk.session.sends).toHaveLength(writesBefore.sends);
    expect(desk.session.permissionCalls).toBe(0);
  });
});

describe("paseo session links on connection views", () => {
  it("builds safe agent links from the connection server id and never fabricates missing ones", async () => {
    const desk = await boot();
    desks.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    desk.session.holdWaits = true;
    await desk.bridge.watch(connectionId);
    const request = (method: string, path: string, headers?: Record<string, string>) => desk.app.request(`http://localhost${path}`, authed(auth, { method, headers }));
    const fetchAgents = async (headerLanguage?: string) => {
      const response = await request("GET", "/api/connections", headerLanguage ? { [FOLIO_LANGUAGE_HEADER]: headerLanguage } : undefined);
      expect(response.status).toBe(200);
      const body = await response.json() as { connections: Array<{ id: string; agents: Array<{ id: string; paseoUrl?: string | null }> }> };
      const connection = body.connections.find((item) => item.id === connectionId)!;
      return { raw: JSON.stringify(body), agents: connection.agents };
    };
    desk.session.agents = [sampleAgent({ id: "free-1", title: "游离会话", cwd: "/repo" })];
    desk.session.emitAgents();
    await desk.bridge.drain();
    await settle();
    const before = await fetchAgents();
    expect(before.agents.find((agent) => agent.id === "free-1")?.paseoUrl).toBeNull();

    desk.store.connections.updateConnection(connectionId, { server_id: "srv_abc", updated_at: "2026-12-07T00:00:00.000Z" });
    desk.secrets.set(connectionId, "super-secret-password");
    const linked = await fetchAgents();
    expect(linked.agents.find((agent) => agent.id === "free-1")?.paseoUrl).toBe("https://app.paseo.sh/h/srv_abc/agent/free-1");
    expect(linked.agents.every((agent) => agent.paseoUrl === "https://app.paseo.sh/h/srv_abc/agent/free-1")).toBe(true);
    expect(linked.raw).not.toContain("super-secret-password");
    const localized = await fetchAgents("en");
    expect(localized.agents.find((agent) => agent.id === "free-1")?.paseoUrl).toBe("https://app.paseo.sh/h/srv_abc/agent/free-1");

    desk.store.connections.updateConnection(connectionId, { server_id: "..", updated_at: "2026-12-07T00:00:00.000Z" });
    expect((await fetchAgents()).agents.find((agent) => agent.id === "free-1")?.paseoUrl).toBeNull();
    desk.store.connections.updateConnection(connectionId, { server_id: null, updated_at: "2026-12-07T00:00:00.000Z" });

    const relayId = "con_relay_free";
    desk.store.connections.insertConnection({
      id: relayId, name: "中继宿主机", url: "wss://relay.paseo.sh:443/ws?serverId=srv_relay&role=client&v=2",
      transport: "relay", relay_security: "protected", watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "",
      server_id: null, endpoint_generation: 0, created_at: "2026-12-07T00:00:00.000Z", updated_at: "2026-12-07T00:00:00.000Z",
    });
    desk.secrets.setDaemonKey(relayId, "test-daemon-key");
    await desk.bridge.watch(relayId);
    desk.session.agents = [sampleAgent({ id: "free-2", title: "中继会话", cwd: "/repo" })];
    desk.session.emitAgents();
    await desk.bridge.drain();
    await settle();
    const both = await (await request("GET", "/api/connections")).json() as { connections: Array<{ id: string; agents: Array<{ id: string; paseoUrl?: string | null }> }> };
    const relay = both.connections.find((item) => item.id === relayId)!;
    expect(relay.agents.find((agent) => agent.id === "free-2")?.paseoUrl).toBe("https://app.paseo.sh/h/srv_relay/agent/free-2");
  });
});