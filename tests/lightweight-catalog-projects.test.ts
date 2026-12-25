import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FOLIO_SOURCE_SERVER_HEADER } from "@shared/dto/common.js";
import { buildCatalogProviders } from "../server/paseo/catalog-profiles.js";
import { OfficialSession } from "../server/paseo/official.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { PaseoCatalog } from "../server/domain/ports/paseo.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login } from "./helpers.js";

const opened: Array<{ root: string; desk: OpenedFolio }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop()!;
    await item.desk.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
});

function warmCatalog(projects: PaseoCatalog["projects"], providerId = "codex", modelId = "gpt-5"): PaseoCatalog {
  return {
    providers: [{ id: providerId, label: providerId, enabled: true, status: "ready", modes: [], models: [{ id: modelId, label: modelId, isDefault: true }] }],
    profiles: [{ id: "prof_1", name: "Default", provider: providerId, model: modelId, modeId: null, thinkingOptionId: null }],
    projects,
    workspaces: [],
  };
}

async function bootMulti(sessions: Record<string, FakeSession>) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-light-catalog-"));
  const opener = (config: { url: string }) => {
    const match = Object.entries(sessions).find(([url]) => url === config.url);
    return match ? match[1]! : Object.values(sessions)[0]!;
  };
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener, waitTimeoutMs: 50, timerPollMs: 0 },
  );
  opened.push({ root, desk });
  const auth = await login(desk.app, fixturePassphrase(desk.store));
  const ids: Record<string, string> = {};
  for (const [url, session] of Object.entries(sessions)) {
    const res = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: session.serverId ?? url, url }),
    }));
    const id = ((await res.json()) as { connection: { id: string } }).connection.id;
    await desk.app.request(`http://localhost/api/connections/${id}/watch`, authed(auth, { method: "POST", body: "{}" }));
    ids[url] = id;
  }
  const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "admin" }),
  }));
  expect(tokenRes.status).toBe(201);
  const adminToken = ((await tokenRes.json()) as { secret: string }).secret;
  return { desk, auth, ids, adminToken };
}

function seedWarmCatalog(desk: OpenedFolio, connectionId: string, providerId = "codex", modelId = "gpt-5") {
  const generation = desk.store.connections.getConnection(connectionId)!.endpoint_generation;
  const seq = desk.store.connections.reserveModelCatalogFetch(connectionId, generation)!;
  desk.store.connections.saveModelCatalog({
    connectionId,
    endpointGeneration: generation,
    seq,
    providers: [{ id: providerId, label: providerId, enabled: true, status: "ready", modes: [], models: [{ id: modelId, label: modelId, isDefault: true }] }],
    profiles: [],
    fetchedAt: new Date().toISOString(),
  });
}

describe("lightweight real-time project catalog and parallel cold probing", () => {
  it("uses only listCatalogProjects on hot model cache (blocked, non-blocked, locked, unlocked, preferred host) and sees live project updates", async () => {
    const urlA = "ws://127.0.0.1:18101/ws";
    const urlB = "ws://127.0.0.1:18102/ws";
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_a";
    sessionA.catalog = warmCatalog([{ id: "p_a", name: "folio-task", rootPath: "/a/.folio/tasks", kind: "non_git" }]);
    const sessionB = new FakeSession();
    sessionB.serverId = "srv_b";
    sessionB.catalog = warmCatalog([{ id: "p_b", name: "folio-task", rootPath: "/b/.folio/tasks", kind: "non_git" }], "omp", "m-b");

    const fx = await bootMulti({ [urlA]: sessionA, [urlB]: sessionB });
    const hostA = fx.ids[urlA]!;
    const hostB = fx.ids[urlB]!;
    seedWarmCatalog(fx.desk, hostA, "codex", "gpt-5");
    seedWarmCatalog(fx.desk, hostB, "omp", "m-b");

    // 1. Unlocked zero-config start with unmet blocker: still snapshots stages and only calls listCatalogProjects.
    const blockerRes = await fx.desk.app.request("http://localhost/api/tasks", authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "前置阻塞" }),
    }));
    const blockerId = ((await blockerRes.json()) as { task: { id: string } }).task.id;
    const blockedRes = await fx.desk.app.request("http://localhost/api/tasks", authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "零配置阻塞启动" }),
    }));
    const blockedId = ((await blockedRes.json()) as { task: { id: string } }).task.id;
    await fx.desk.app.request(`http://localhost/api/tasks/${blockerId}/links`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ targetTaskId: blockedId, relation: "blocks" }),
    }));
    sessionA.catalogCalls = 0;
    sessionA.catalogProjectCalls = 0;
    const startBlocked = await fx.desk.app.request(`http://localhost/api/tasks/${blockedId}/start`, authed(fx.auth, { method: "POST", body: "{}" }));
    expect(startBlocked.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(blockedId)?.workflow_state).toBe("waiting_dependencies");
    expect(fx.desk.store.workflow.listTaskStages(blockedId)).toHaveLength(1);
    expect(sessionA.catalogCalls).toBe(0);
    expect(sessionA.catalogProjectCalls).toBe(1);

    // 2. Source-affinity preferred host with hot cache only calls listCatalogProjects on hostB.
    sessionA.catalogCalls = 0;
    sessionA.catalogProjectCalls = 0;
    sessionB.catalogCalls = 0;
    sessionB.catalogProjectCalls = 0;
    const prefRes = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: {
        authorization: `Bearer ${fx.adminToken}`,
        "content-type": "application/json",
        [FOLIO_SOURCE_SERVER_HEADER]: "srv_b",
      },
      body: JSON.stringify({ title: "偏好宿主机B", autoStart: true }),
    });
    expect(prefRes.status).toBe(201);
    const prefId = ((await prefRes.json()) as { task: { id: string } }).task.id;
    expect(fx.desk.store.workflow.listTaskStages(prefId)[0]).toMatchObject({ connection_id: hostB, cwd: "/b/.folio/tasks" });
    expect(sessionB.catalogCalls).toBe(0);
    expect(sessionB.catalogProjectCalls).toBe(1);
    expect(sessionA.catalogCalls).toBe(0);
    expect(sessionA.catalogProjectCalls).toBe(0);

    // 3. Locked host with dynamic directory change reflects live project list immediately (no stale cache).
    await fx.desk.app.request("http://localhost/api/settings/dispatch", authed(fx.auth, {
      method: "PATCH",
      body: JSON.stringify({ version: 0, enabled: true, connectionId: hostA, cwd: "", modelCandidates: [] }),
    }));
    sessionA.catalog = warmCatalog([{ id: "p_a2", name: "folio-task", rootPath: "/a/new-tasks", kind: "non_git" }]);
    sessionA.catalogCalls = 0;
    sessionA.catalogProjectCalls = 0;
    const lockedRes = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${fx.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "动态目录", autoStart: true }),
    });
    expect(lockedRes.status).toBe(201);
    const lockedId = ((await lockedRes.json()) as { task: { id: string } }).task.id;
    expect(fx.desk.store.workflow.listTaskStages(lockedId)[0]).toMatchObject({ connection_id: hostA, cwd: "/a/new-tasks" });
    expect(sessionA.catalogCalls).toBe(0);
    expect(sessionA.catalogProjectCalls).toBe(1);

    // 4. Git-only directory still fails with 400 stage_env_missing and zero residual stages.
    sessionA.catalog = warmCatalog([{ id: "p_git", name: "repo", rootPath: "/a/repo", kind: "git" }]);
    const gitOnly = await fx.desk.app.request("http://localhost/api/tasks", authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "仅代码仓失败" }),
    }));
    const gitOnlyId = ((await gitOnly.json()) as { task: { id: string } }).task.id;
    const gitStart = await fx.desk.app.request(`http://localhost/api/tasks/${gitOnlyId}/start`, authed(fx.auth, { method: "POST", body: "{}" }));
    expect(gitStart.status).toBe(400);
    expect(((await gitStart.json()) as { error: { code: string } }).error.code).toBe("stage_env_missing");
    expect(fx.desk.store.workflow.listTaskStages(gitOnlyId)).toHaveLength(0);
  });

  it("falls back to full listCatalog on cold cache and skips model enumeration when explicit models are configured", async () => {
    const url = "ws://127.0.0.1:18103/ws";
    const session = new FakeSession();
    session.serverId = "srv_cold";
    session.catalog = warmCatalog([{ id: "p_c", name: "folio-task", rootPath: "/c/.folio/tasks", kind: "non_git" }]);
    const fx = await bootMulti({ [url]: session });
    const hostId = fx.ids[url]!;

    // Cold cache with auto model resolution -> must call full listCatalog.
    session.catalogCalls = 0;
    session.catalogProjectCalls = 0;
    const coldRes = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${fx.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "冷缓存", autoStart: true }),
    });
    expect(coldRes.status).toBe(201);
    expect(session.catalogCalls).toBe(1);
    expect(session.catalogProjectCalls).toBe(0);

    // Clear SQLite catalog, configure explicit models with empty cwd -> only listCatalogProjects.
    fx.desk.store.db.prepare("DELETE FROM connection_model_catalogs WHERE connection_id = ?").run(hostId);
    await fx.desk.app.request("http://localhost/api/settings/dispatch", authed(fx.auth, {
      method: "PATCH",
      body: JSON.stringify({
        version: 0,
        enabled: true,
        connectionId: hostId,
        cwd: "",
        modelCandidates: [{ provider: "codex/gpt-5", modeId: "auto", thinkingOptionId: null }],
      }),
    }));
    session.catalogCalls = 0;
    session.catalogProjectCalls = 0;
    const expRes = await fx.desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${fx.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "显式模型缺目录", autoStart: true }),
    });
    expect(expRes.status).toBe(201);
    expect(session.catalogCalls).toBe(0);
    expect(session.catalogProjectCalls).toBe(1);
  });

  it("runs buildCatalogProviders with bounded concurrency <= 4 preserving order and per-provider error fallback", async () => {
    const names = ["p0", "p1", "p2", "p3", "p4", "p5", "p6"];
    let active = 0;
    let peak = 0;
    const fakeClient = {
      providers: {
        listAvailable: vi.fn(async () => ({
          providers: names.map((provider) => ({ provider, available: true })),
        })),
        listModels: vi.fn(async (provider: string) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, provider === "p0" ? 25 : 5));
          active -= 1;
          if (provider === "p2") throw new Error("models boom");
          return { models: [{ id: `m-${provider}`, label: `M-${provider}`, isDefault: true }] };
        }),
        listModes: vi.fn(async (provider: string) => {
          if (provider === "p4") throw new Error("modes boom");
          return { modes: [{ id: `mode-${provider}`, label: `Mode-${provider}` }] };
        }),
      },
      config: { get: vi.fn(async () => ({ config: { agentProfiles: [] } })) },
    };

    const result = await buildCatalogProviders(fakeClient as never);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(result.providers.map((p) => p.id)).toEqual(names);
    expect(result.providers[2]?.models).toEqual([]);
    expect(result.providers[2]?.modes).toHaveLength(1);
    expect(result.providers[4]?.modes).toEqual([]);
    expect(result.providers[4]?.models).toHaveLength(1);
  });

  it("runs provider enumeration and projects.list concurrently in OfficialSession.listCatalog, while listCatalogProjects skips providers", async () => {
    let providersEntered = false;
    let projectsEntered = false;
    const providersGate = Promise.withResolvers<void>();
    const projectsGate = Promise.withResolvers<void>();
    const fakeClient = {
      providers: {
        listAvailable: vi.fn(async () => {
          providersEntered = true;
          await providersGate.promise;
          return { providers: [{ provider: "codex", available: true }] };
        }),
        listModels: vi.fn(async () => ({ models: [] })),
        listModes: vi.fn(async () => ({ modes: [] })),
      },
      projects: {
        list: vi.fn(async () => {
          projectsEntered = true;
          await projectsGate.promise;
          return { projects: [{ projectId: "pj1", projectDisplayName: "folio-task", projectRootPath: "/work/.folio/tasks", projectKind: "directory" }] };
        }),
      },
      workspaces: { list: vi.fn(async () => ({ entries: [] })) },
      config: { get: vi.fn(async () => ({ config: { agentProfiles: [] } })) },
    };

    const session = Object.create(OfficialSession.prototype) as OfficialSession;
    (session as unknown as { client: unknown }).client = fakeClient;
    const pending = session.listCatalog();
    await expect.poll(() => providersEntered && projectsEntered).toBe(true);
    providersGate.resolve();
    projectsGate.resolve();
    const cat = await pending;
    expect(cat.projects?.[0]?.rootPath).toBe("/work/.folio/tasks");

    fakeClient.providers.listAvailable.mockClear();
    fakeClient.config.get.mockClear();
    fakeClient.projects.list.mockClear();
    const projectsOnly = await session.listCatalogProjects();
    expect(projectsOnly[0]?.rootPath).toBe("/work/.folio/tasks");
    expect(fakeClient.providers.listAvailable).not.toHaveBeenCalled();
    expect(fakeClient.config.get).not.toHaveBeenCalled();
  });

  it("redacts project names consistently on both lightweight and fallback paths at the same generation, keeping rootPath verbatim", async () => {
    const url = "ws://127.0.0.1:18104/ws";
    const secret = ["sk", "proj", "redact", "999"].join("-");
    const session = new FakeSession();
    session.serverId = "srv_br";
    const rawRoot = `/s/${secret}/.folio/tasks`;
    session.catalog = warmCatalog([{ id: "p_sec", name: `Task ${secret}`, rootPath: rawRoot, kind: "non_git" }]);
    const fx = await bootMulti({ [url]: session });
    const hostId = fx.ids[url]!;
    const rawBridge = fx.desk.bridge as unknown as { secrets: { set(id: string, value: string): void } };
    rawBridge.secrets.set(hostId, secret);

    // Lightweight path redacts project name and preserves rootPath.
    const light = await fx.desk.bridge.listCatalogProjects(hostId);
    expect(light[0]?.name).not.toContain(secret);
    expect(light[0]?.rootPath).toBe(rawRoot);

    // Same-generation fallback when session omits listCatalogProjects also redacts project name and preserves rootPath.
    const orig = session.listCatalogProjects.bind(session);
    (session as unknown as { listCatalogProjects?: unknown }).listCatalogProjects = undefined;
    session.catalogCalls = 0;
    const fb = await fx.desk.bridge.listCatalogProjects(hostId);
    expect(fb[0]?.name).not.toContain(secret);
    expect(fb[0]?.rootPath).toBe(rawRoot);
    expect(session.catalogCalls).toBe(1);
    session.listCatalogProjects = orig;
  });

  it("rejects stale-generation sessions before probing, caching, or creating directories, and rejects mid-flight endpoint changes", async () => {
    const url = "ws://127.0.0.1:18105/ws";
    const oldSession = new FakeSession();
    oldSession.serverId = "srv_old";
    oldSession.catalog = warmCatalog([{ id: "p_old", name: "folio-task", rootPath: "/old/.folio/tasks", kind: "non_git" }], "omp", "old-model");
    const fx = await bootMulti({ [url]: oldSession });
    const hostId = fx.ids[url]!;

    // 1. Mid-flight endpoint generation bump rejects with endpoint_changed.
    const gate = Promise.withResolvers<void>();
    oldSession.catalogGates.push(gate.promise);
    const inFlight = fx.desk.bridge.listCatalogProjects(hostId);
    await new Promise((resolve) => setTimeout(resolve, 1));
    fx.desk.store.connections.updateConnection(hostId, {
      endpoint_generation: fx.desk.store.connections.getConnection(hostId)!.endpoint_generation + 1,
      updated_at: new Date().toISOString(),
    });
    gate.resolve();
    await expect(inFlight).rejects.toMatchObject({ code: "endpoint_changed" });

    // 2. Reproduce PATCH-url pausing on close + watch race leaving runtime gen 0 while SQLite is gen 1.
    const url2 = "ws://127.0.0.1:18106/ws";
    const staleSession = new FakeSession();
    staleSession.serverId = "srv_stale";
    staleSession.catalog = warmCatalog([{ id: "p_stale", name: "folio-task", rootPath: "/stale/.folio/tasks", kind: "non_git" }], "omp", "stale-model");
    const fx2 = await bootMulti({ [url2]: staleSession });
    const host2 = fx2.ids[url2]!;

    const closePause = Promise.withResolvers<void>();
    const origClose = staleSession.close.bind(staleSession);
    staleSession.close = async () => { await closePause.promise; return origClose(); };
    const patchPromise = fx2.desk.app.request(`http://localhost/api/connections/${host2}`, authed(fx2.auth, {
      method: "PATCH",
      body: JSON.stringify({ url: "ws://127.0.0.1:18199/ws" }),
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Re-watch while PATCH is paused on old close -> runtime holds stale session at gen 0.
    await fx2.desk.app.request(`http://localhost/api/connections/${host2}/watch`, authed(fx2.auth, { method: "POST", body: "{}" }));
    closePause.resolve();
    expect((await patchPromise).status).toBe(200);
    staleSession.close = origClose;

    const newGen = fx2.desk.store.connections.getConnection(host2)!.endpoint_generation;
    expect(newGen).toBeGreaterThan(0);

    // Seed gen-1 model cache; ensure neither listCatalogProjects nor start adopts stale /stale/.folio/tasks or calls ensureDefaultTaskDirectory.
    seedWarmCatalog(fx2.desk, host2, "codex", "new-model");
    staleSession.catalogCalls = 0;
    staleSession.catalogProjectCalls = 0;
    staleSession.defaultTaskDirectoryCalls = 0;

    await expect(fx2.desk.bridge.listCatalogProjects(host2)).rejects.toMatchObject({ code: "endpoint_changed" });
    expect(staleSession.catalogProjectCalls).toBe(0);
    expect(staleSession.catalogCalls).toBe(0);

    const taskRes = await fx2.desk.app.request("http://localhost/api/tasks", authed(fx2.auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "错代防串" }),
    }));
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    const startRes = await fx2.desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(fx2.auth, { method: "POST", body: "{}" }));
    expect(startRes.status).toBe(400);
    expect(fx2.desk.store.workflow.listTaskStages(taskId)).toHaveLength(0);
    expect(staleSession.defaultTaskDirectoryCalls).toBe(0);

    // Disabling lightweight method also rejects stale session without overwriting gen-1 model cache.
    const origLight = staleSession.listCatalogProjects.bind(staleSession);
    (staleSession as unknown as { listCatalogProjects?: unknown }).listCatalogProjects = undefined;
    await expect(fx2.desk.bridge.listCatalogProjects(host2)).rejects.toMatchObject({ code: "endpoint_changed" });
    expect(staleSession.catalogCalls).toBe(0);
    expect(fx2.desk.store.connections.getModelCatalog(host2)?.providers[0]?.id).toBe("codex");
    staleSession.listCatalogProjects = origLight;
  });

  it("discards stale directories when a host endpoint changes while waiting on another host or ensureDefaultTaskDirectory", async () => {
    // 1. Two-host unlocked auto-detect: A probed with /old/scratch, paused on B, A switches endpoint (now Git-only).
    const urlA = "ws://127.0.0.1:18107/ws";
    const urlANew = "ws://127.0.0.1:18108/ws";
    const urlB = "ws://127.0.0.1:18109/ws";
    const sessionAOld = new FakeSession();
    sessionAOld.serverId = "srv_a_old";
    sessionAOld.catalog = warmCatalog([{ id: "p_old_scratch", name: "scratch", rootPath: "/old/scratch", kind: "non_git" }]);
    const sessionANew = new FakeSession();
    sessionANew.serverId = "srv_a_new";
    sessionANew.catalog = warmCatalog([{ id: "p_new_git", name: "scratch", rootPath: "/old/scratch", kind: "git" }]);
    const sessionB = new FakeSession();
    sessionB.serverId = "srv_b_git";
    sessionB.catalog = warmCatalog([{ id: "p_b_git", name: "repo", rootPath: "/b/repo", kind: "git" }]);

    const root = await mkdtemp(path.join(tmpdir(), "folio-cross-host-"));
    let useNewA = false;
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
      {
        opener: (cfg) => {
          if (cfg.url === urlANew) return sessionANew;
          if (cfg.url === urlB) return sessionB;
          return useNewA ? sessionANew : sessionAOld;
        },
        waitTimeoutMs: 50,
        timerPollMs: 0,
      },
    );
    opened.push({ root, desk });
    const auth = await login(desk.app, fixturePassphrase(desk.store));
    const addConn = async (name: string, url: string) => {
      const r = await desk.app.request("http://localhost/api/connections", authed(auth, { method: "POST", body: JSON.stringify({ name, url }) }));
      const id = ((await r.json()) as { connection: { id: string } }).connection.id;
      await desk.app.request(`http://localhost/api/connections/${id}/watch`, authed(auth, { method: "POST", body: "{}" }));
      return id;
    };
    const hostA = await addConn("HostA", urlA);
    const hostB = await addConn("HostB", urlB);
    seedWarmCatalog(desk, hostA, "codex", "gpt-5");
    seedWarmCatalog(desk, hostB, "codex", "gpt-5");
    await desk.app.request("http://localhost/api/settings/dispatch", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({
        version: 0,
        enabled: true,
        connectionId: null,
        cwd: "",
        modelCandidates: [{ provider: "codex/gpt-5", modeId: null, thinkingOptionId: null }],
      }),
    }));

    const taskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "跨机换代防错仓" }),
    }));
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;

    const gateB = Promise.withResolvers<void>();
    sessionB.catalogGates.push(gateB.promise);
    sessionAOld.catalogProjectCalls = 0;
    sessionANew.catalogProjectCalls = 0;
    sessionANew.defaultTaskDirectoryCalls = 0;

    const startPromise = desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }));
    await expect.poll(() => sessionAOld.catalogProjectCalls).toBe(1);
    useNewA = true;
    const patchRes = await desk.app.request(`http://localhost/api/connections/${hostA}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ url: urlANew }),
    }));
    expect(patchRes.status).toBe(200);
    await desk.app.request(`http://localhost/api/connections/${hostA}/watch`, authed(auth, { method: "POST", body: "{}" }));
    gateB.resolve();
    const startRes = await startPromise;
    expect(startRes.status).toBe(400);
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(0);
    expect(sessionANew.defaultTaskDirectoryCalls).toBe(0);
    expect(sessionAOld.creates).toHaveLength(0);
    expect(sessionANew.creates).toHaveLength(0);

    // 2. Locked single-host hot cache: ensureDefaultTaskDirectory paused while endpoint changes (both oldPath and null returns).
    for (const ensuredReturn of ["/old/.folio/tasks", null] as const) {
      const sOld = new FakeSession();
      sOld.serverId = "srv_l_old";
      sOld.catalog = warmCatalog([{ id: "p_s", name: "scratch", rootPath: "/old/scratch", kind: "non_git" }]);
      const sNew = new FakeSession();
      sNew.serverId = "srv_l_new";
      sNew.catalog = warmCatalog([{ id: "p_g", name: "scratch", rootPath: "/old/scratch", kind: "git" }]);
      const uOld = `ws://127.0.0.1:${ensuredReturn ? 18111 : 18113}/ws`;
      const uNew = `ws://127.0.0.1:${ensuredReturn ? 18112 : 18114}/ws`;
      const r2 = await mkdtemp(path.join(tmpdir(), "folio-locked-ensure-"));
      const d2 = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: path.join(r2, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: (cfg) => (cfg.url === uNew ? sNew : sOld), waitTimeoutMs: 50, timerPollMs: 0 },
      );
      opened.push({ root: r2, desk: d2 });
      const a2 = await login(d2.app, fixturePassphrase(d2.store));
      const c2 = await d2.app.request("http://localhost/api/connections", authed(a2, { method: "POST", body: JSON.stringify({ name: "L", url: uOld }) }));
      const h2 = ((await c2.json()) as { connection: { id: string } }).connection.id;
      await d2.app.request(`http://localhost/api/connections/${h2}/watch`, authed(a2, { method: "POST", body: "{}" }));
      seedWarmCatalog(d2, h2, "codex", "gpt-5");
      await d2.app.request("http://localhost/api/settings/dispatch", authed(a2, {
        method: "PATCH",
        body: JSON.stringify({ version: 0, enabled: true, connectionId: h2, cwd: "", modelCandidates: [] }),
      }));

      const ensureEntered = Promise.withResolvers<void>();
      const ensureGate = Promise.withResolvers<void>();
      sOld.ensureDefaultTaskDirectory = async () => {
        ensureEntered.resolve();
        await ensureGate.promise;
        return ensuredReturn;
      };
      const t2Res = await d2.app.request("http://localhost/api/tasks", authed(a2, {
        method: "POST",
        body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "单机建目录换代" }),
      }));
      const t2Id = ((await t2Res.json()) as { task: { id: string } }).task.id;
      const st2 = d2.app.request(`http://localhost/api/tasks/${t2Id}/start`, authed(a2, { method: "POST", body: "{}" }));
      await ensureEntered.promise;
      expect((await d2.app.request(`http://localhost/api/connections/${h2}`, authed(a2, { method: "PATCH", body: JSON.stringify({ url: uNew }) }))).status).toBe(200);
      await d2.app.request(`http://localhost/api/connections/${h2}/watch`, authed(a2, { method: "POST", body: "{}" }));
      ensureGate.resolve();
      const res2 = await st2;
      expect([400, 409]).toContain(res2.status);
      expect(d2.store.workflow.listTaskStages(t2Id)).toHaveLength(0);
      expect(sOld.creates).toHaveLength(0);
      expect(sNew.creates).toHaveLength(0);
    }
  });

  it("blocks first dispatch of a zero-config task after endpoint change during dependency or slot wait while allowing same-generation wakes", async () => {
    const setupPair = async (portBase: number, maxConcurrency = 0) => {
      const sOld = new FakeSession();
      sOld.holdWaits = true;
      sOld.serverId = "srv_w_old";
      sOld.catalog = warmCatalog([{ id: "p_old", name: "scratch", rootPath: "/old/scratch", kind: "non_git" }]);
      const sNew = new FakeSession();
      sNew.holdWaits = true;
      sNew.serverId = "srv_w_new";
      sNew.catalog = warmCatalog([{ id: "p_new", name: "scratch", rootPath: "/old/scratch", kind: "git" }]);
      const uOld = `ws://127.0.0.1:${portBase}/ws`;
      const uNew = `ws://127.0.0.1:${portBase + 1}/ws`;
      const root = await mkdtemp(path.join(tmpdir(), "folio-wait-gen-"));
      const desk = openFolio(
        { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
        { opener: (cfg) => (cfg.url === uNew ? sNew : sOld), waitTimeoutMs: 50, timerPollMs: 0 },
      );
      opened.push({ root, desk });
      const auth = await login(desk.app, fixturePassphrase(desk.store));
      const cRes = await desk.app.request("http://localhost/api/connections", authed(auth, { method: "POST", body: JSON.stringify({ name: "W", url: uOld }) }));
      const hostId = ((await cRes.json()) as { connection: { id: string } }).connection.id;
      await desk.app.request(`http://localhost/api/connections/${hostId}/watch`, authed(auth, { method: "POST", body: "{}" }));
      seedWarmCatalog(desk, hostId, "codex", "gpt-5");
      if (maxConcurrency > 0) {
        const version = desk.store.tasks.getProject(DEFAULT_PROJECT_ID)!.version;
        const projRes = await desk.app.request(`http://localhost/api/projects/${DEFAULT_PROJECT_ID}`, authed(auth, {
          method: "PATCH",
          body: JSON.stringify({ version, maxConcurrency }),
        }));
        expect(projRes.status).toBe(200);
      }
      return { desk, auth, hostId, sOld, sNew, uNew };
    };

    // 1. Dependency wait: same-generation wake creates normally; endpoint-changed wake stops without creating on the new Git host.
    const same = await setupPair(18121);
    const upSame = ((await (await same.desk.app.request("http://localhost/api/tasks", authed(same.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "同代上游" }),
    }))).json()) as { task: { id: string } }).task.id;
    const downSame = ((await (await same.desk.app.request("http://localhost/api/tasks", authed(same.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "同代零配置下游" }),
    }))).json()) as { task: { id: string } }).task.id;
    const sameLink = ((await (await same.desk.app.request(`http://localhost/api/tasks/${upSame}/links`, authed(same.auth, {
      method: "POST", body: JSON.stringify({ targetTaskId: downSame, relation: "blocks" }),
    }))).json()) as { link: { id: string } }).link.id;
    expect((await same.desk.app.request(`http://localhost/api/tasks/${downSame}/start`, authed(same.auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect(same.desk.store.tasks.getTask(downSame)?.workflow_state).toBe("waiting_dependencies");
    expect((await same.desk.app.request(`http://localhost/api/tasks/${upSame}/links/${sameLink}`, authed(same.auth, { method: "DELETE" }))).status).toBe(200);
    await same.desk.bridge.drain();
    expect(same.desk.store.tasks.getTask(downSame)?.workflow_state).toBe("running");
    expect(same.sOld.creates).toHaveLength(1);
    expect(same.sOld.creates[0]?.options.cwd).toBe("/old/scratch");

    const dep = await setupPair(18123);
    const upDep = ((await (await dep.desk.app.request("http://localhost/api/tasks", authed(dep.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "换代上游" }),
    }))).json()) as { task: { id: string } }).task.id;
    const downDep = ((await (await dep.desk.app.request("http://localhost/api/tasks", authed(dep.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "换代零配置下游" }),
    }))).json()) as { task: { id: string } }).task.id;
    const depLink = ((await (await dep.desk.app.request(`http://localhost/api/tasks/${upDep}/links`, authed(dep.auth, {
      method: "POST", body: JSON.stringify({ targetTaskId: downDep, relation: "blocks" }),
    }))).json()) as { link: { id: string } }).link.id;
    expect((await dep.desk.app.request(`http://localhost/api/tasks/${downDep}/start`, authed(dep.auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect(dep.desk.store.workflow.listTaskStages(downDep)[0]?.cwd).toBe("/old/scratch");
    expect((await dep.desk.app.request(`http://localhost/api/connections/${dep.hostId}`, authed(dep.auth, {
      method: "PATCH", body: JSON.stringify({ url: dep.uNew }),
    }))).status).toBe(200);
    await dep.desk.app.request(`http://localhost/api/connections/${dep.hostId}/watch`, authed(dep.auth, { method: "POST", body: "{}" }));
    dep.sNew.catalogProjectCalls = 0;
    expect((await dep.desk.app.request(`http://localhost/api/tasks/${upDep}/links/${depLink}`, authed(dep.auth, { method: "DELETE" }))).status).toBe(200);
    await dep.desk.bridge.drain();
    expect(dep.sNew.creates).toHaveLength(0);
    expect(dep.sNew.catalogProjectCalls).toBe(0);
    expect(dep.desk.store.tasks.getTask(downDep)?.workflow_state).toBe("failed");
    expect(dep.desk.store.collaboration.listActivity(downDep).filter((row) => row.kind === "stage_failed")).toHaveLength(1);

    // 2. Slot wait: queued zero-config task dequeued after endpoint change also refuses to create on the new Git host.
    const slot = await setupPair(18125, 1);
    const holder = ((await (await slot.desk.app.request("http://localhost/api/tasks", authed(slot.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "占槽任务" }),
    }))).json()) as { task: { id: string } }).task.id;
    const queued = ((await (await slot.desk.app.request("http://localhost/api/tasks", authed(slot.auth, {
      method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "排队零配置任务" }),
    }))).json()) as { task: { id: string } }).task.id;
    expect((await slot.desk.app.request(`http://localhost/api/tasks/${holder}/start`, authed(slot.auth, { method: "POST", body: "{}" }))).status).toBe(200);
    expect((await slot.desk.app.request(`http://localhost/api/tasks/${queued}/start`, authed(slot.auth, { method: "POST", body: "{}" }))).status).toBe(200);
    await slot.desk.bridge.drain();
    expect(slot.desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
    expect((await slot.desk.app.request(`http://localhost/api/connections/${slot.hostId}`, authed(slot.auth, {
      method: "PATCH", body: JSON.stringify({ url: slot.uNew }),
    }))).status).toBe(200);
    await slot.desk.app.request(`http://localhost/api/connections/${slot.hostId}/watch`, authed(slot.auth, { method: "POST", body: "{}" }));
    expect((await slot.desk.app.request(`http://localhost/api/tasks/${holder}`, authed(slot.auth, { method: "DELETE" }))).status).toBe(200);
    await slot.desk.bridge.drain();
    expect(slot.sNew.creates).toHaveLength(0);
    expect(slot.desk.store.tasks.getTask(queued)?.workflow_state).toBe("failed");
    expect(slot.desk.store.collaboration.listActivity(queued).filter((row) => row.kind === "stage_failed")).toHaveLength(1);

    // 3. Internal dispatch binding stays hidden from human and agent task activity APIs, and failure hint matches 409 send_back_required.
    const adminTokRes = await slot.desk.app.request("http://localhost/api/tokens", authed(slot.auth, {
      method: "POST", body: JSON.stringify({ name: "activity-check" }),
    }));
    expect(adminTokRes.status).toBe(201);
    const adminToken = ((await adminTokRes.json()) as { secret: string }).secret;
    const humanDetail = (await (await slot.desk.app.request(`http://localhost/api/tasks/${queued}`, authed(slot.auth))).json()) as {
      activity: Array<{ kind: string; body: string }>;
    };
    const agentDetail = (await (await slot.desk.app.request(`http://localhost/api/agent/v1/tasks/${queued}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })).json()) as { activity: Array<{ kind: string; body: string }> };
    for (const detail of [humanDetail, agentDetail]) {
      expect(detail.activity.some((row) => row.kind === "dispatch_auto_env")).toBe(false);
      expect(detail.activity.some((row) => row.body.includes("endpointGeneration") || row.body.includes("\"connectionId\""))).toBe(false);
    }
    const failActivity = humanDetail.activity.find((row) => row.kind === "stage_failed")?.body ?? "";
    expect(failActivity).not.toContain("重新启动");
    expect(failActivity).toContain("重建任务");
    const restartRes = await slot.desk.app.request(`http://localhost/api/tasks/${queued}/start`, authed(slot.auth, { method: "POST", body: "{}" }));
    expect(restartRes.status).toBe(409);
    expect(((await restartRes.json()) as { error: { code: string } }).error.code).toBe("send_back_required");
  });

  it("tracks and isolates slot-release drains when endpoint-change failure meets a candidate write fault", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const setupQueue = async (portBase: number) => {
        const sOld = new FakeSession();
        sOld.holdWaits = true;
        sOld.serverId = "srv_q_old";
        sOld.catalog = warmCatalog([{ id: "p_old", name: "scratch", rootPath: "/old/scratch", kind: "non_git" }]);
        const sNew = new FakeSession();
        sNew.holdWaits = true;
        sNew.serverId = "srv_q_new";
        sNew.catalog = warmCatalog([{ id: "p_new", name: "scratch", rootPath: "/old/scratch", kind: "git" }]);
        const uOld = `ws://127.0.0.1:${portBase}/ws`;
        const uNew = `ws://127.0.0.1:${portBase + 1}/ws`;
        const root = await mkdtemp(path.join(tmpdir(), "folio-slot-fail-drain-"));
        const desk = openFolio(
          { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
          { opener: (cfg) => (cfg.url === uNew ? sNew : sOld), waitTimeoutMs: 50, timerPollMs: 0 },
        );
        opened.push({ root, desk });
        const auth = await login(desk.app, fixturePassphrase(desk.store));
        const hostId = ((await (await desk.app.request("http://localhost/api/connections", authed(auth, {
          method: "POST", body: JSON.stringify({ name: "Q", url: uOld }),
        }))).json()) as { connection: { id: string } }).connection.id;
        await desk.app.request(`http://localhost/api/connections/${hostId}/watch`, authed(auth, { method: "POST", body: "{}" }));
        seedWarmCatalog(desk, hostId, "codex", "gpt-5");
        const version = desk.store.tasks.getProject(DEFAULT_PROJECT_ID)!.version;
        expect((await desk.app.request(`http://localhost/api/projects/${DEFAULT_PROJECT_ID}`, authed(auth, {
          method: "PATCH", body: JSON.stringify({ version, maxConcurrency: 1 }),
        }))).status).toBe(200);
        const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
          method: "POST",
          body: JSON.stringify({
            name: "显式模板",
            catalogConnectionId: hostId,
            stages: [{
              name: "执行",
              kind: "agent",
              connectionId: hostId,
              cwd: "/explicit/repo",
              modelCandidates: [{ provider: "codex/gpt-5", modeId: null, thinkingOptionId: null }],
              promptTemplate: "do work",
              autoAdvance: true,
            }],
          }),
        }));
        expect(tplRes.status).toBe(201);
        const tplId = ((await tplRes.json()) as { template: { id: string } }).template.id;
        const addTask = async (title: string, templateId?: string, createdAt?: string) => {
          const id = ((await (await desk.app.request("http://localhost/api/tasks", authed(auth, {
            method: "POST", body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title, ...(templateId ? { templateId } : {}) }),
          }))).json()) as { task: { id: string } }).task.id;
          if (createdAt) desk.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(createdAt, createdAt, id);
          return id;
        };
        return { desk, auth, hostId, sOld, sNew, uNew, tplId, addTask };
      };

      // Case 1: B fails on endpoint change; C fails insertRunToken persistently; D is healthy and takes the slot without unhandledRejection.
      const fx1 = await setupQueue(18131);
      const tA = await fx1.addTask("A", undefined, "2020-01-01T00:00:00.000Z");
      const tB = await fx1.addTask("B", undefined, "2020-01-02T00:00:00.000Z");
      const tC = await fx1.addTask("C", fx1.tplId, "2020-01-03T00:00:00.000Z");
      const tD = await fx1.addTask("D", fx1.tplId, "2020-01-04T00:00:00.000Z");
      for (const tid of [tA, tB, tC, tD]) {
        expect((await fx1.desk.app.request(`http://localhost/api/tasks/${tid}/start`, authed(fx1.auth, { method: "POST", body: "{}" }))).status).toBe(200);
      }
      await fx1.desk.bridge.drain();
      expect(fx1.desk.store.tasks.getTask(tA)?.workflow_state).toBe("running");
      expect(fx1.desk.store.tasks.listTasksByWorkflow(DEFAULT_PROJECT_ID, "waiting_slot").map((t) => t.id)).toEqual([tB, tC, tD]);
      expect((await fx1.desk.app.request(`http://localhost/api/connections/${fx1.hostId}`, authed(fx1.auth, {
        method: "PATCH", body: JSON.stringify({ url: fx1.uNew }),
      }))).status).toBe(200);
      await fx1.desk.app.request(`http://localhost/api/connections/${fx1.hostId}/watch`, authed(fx1.auth, { method: "POST", body: "{}" }));

      const origInsert1 = fx1.desk.store.auth.insertRunToken.bind(fx1.desk.store.auth);
      let cFailedCount = 0;
      fx1.desk.store.auth.insertRunToken = ((row) => {
        if (row.task_id === tC) { cFailedCount += 1; throw new Error("token-boom"); }
        return origInsert1(row);
      }) as typeof fx1.desk.store.auth.insertRunToken;
      expect((await fx1.desk.app.request(`http://localhost/api/tasks/${tA}`, authed(fx1.auth, { method: "DELETE" }))).status).toBe(200);
      await fx1.desk.bridge.drain();
      await new Promise((resolve) => setImmediate(resolve));
      await fx1.desk.bridge.drain();
      fx1.desk.store.auth.insertRunToken = origInsert1;
      expect(unhandled).toHaveLength(0);
      expect(cFailedCount).toBeGreaterThanOrEqual(1);
      expect(fx1.desk.store.tasks.getTask(tB)?.workflow_state).toBe("failed");
      expect(fx1.desk.store.collaboration.listActivity(tB).filter((r) => r.kind === "stage_failed")).toHaveLength(1);
      expect(fx1.desk.store.tasks.getTask(tC)?.workflow_state).toBe("waiting_slot");
      expect(fx1.desk.store.tasks.getTask(tD)?.workflow_state).toBe("running");
      expect(fx1.sNew.creates).toHaveLength(1);
      expect(fx1.sNew.creates[0]?.options.cwd).toBe("/explicit/repo");
      expect(errSpy).toHaveBeenCalledWith("[folio] slot", "Error");

      // Case 2: B fails on endpoint change; C fails insertRunToken once with no D; C recovers on follow-up drain without unhandledRejection.
      const fx2 = await setupQueue(18133);
      const a2 = await fx2.addTask("A2", undefined, "2020-01-01T00:00:00.000Z");
      const b2 = await fx2.addTask("B2", undefined, "2020-01-02T00:00:00.000Z");
      const c2 = await fx2.addTask("C2", fx2.tplId, "2020-01-03T00:00:00.000Z");
      for (const tid of [a2, b2, c2]) {
        expect((await fx2.desk.app.request(`http://localhost/api/tasks/${tid}/start`, authed(fx2.auth, { method: "POST", body: "{}" }))).status).toBe(200);
      }
      await fx2.desk.bridge.drain();
      expect(fx2.desk.store.tasks.getTask(a2)?.workflow_state).toBe("running");
      expect(fx2.desk.store.tasks.listTasksByWorkflow(DEFAULT_PROJECT_ID, "waiting_slot").map((t) => t.id)).toEqual([b2, c2]);
      expect((await fx2.desk.app.request(`http://localhost/api/connections/${fx2.hostId}`, authed(fx2.auth, {
        method: "PATCH", body: JSON.stringify({ url: fx2.uNew }),
      }))).status).toBe(200);
      await fx2.desk.app.request(`http://localhost/api/connections/${fx2.hostId}/watch`, authed(fx2.auth, { method: "POST", body: "{}" }));
      const origInsert2 = fx2.desk.store.auth.insertRunToken.bind(fx2.desk.store.auth);
      let c2FailedOnce = false;
      fx2.desk.store.auth.insertRunToken = ((row) => {
        if (!c2FailedOnce && row.task_id === c2) { c2FailedOnce = true; throw new Error("token-once-2"); }
        return origInsert2(row);
      }) as typeof fx2.desk.store.auth.insertRunToken;
      expect((await fx2.desk.app.request(`http://localhost/api/tasks/${a2}`, authed(fx2.auth, { method: "DELETE" }))).status).toBe(200);
      await fx2.desk.bridge.drain();
      await new Promise((resolve) => setImmediate(resolve));
      await fx2.desk.bridge.drain();
      fx2.desk.store.auth.insertRunToken = origInsert2;
      expect(unhandled).toHaveLength(0);
      expect(c2FailedOnce).toBe(true);
      expect(fx2.desk.store.tasks.getTask(b2)?.workflow_state).toBe("failed");
      expect(fx2.desk.store.collaboration.listActivity(b2).filter((r) => r.kind === "stage_failed")).toHaveLength(1);
      expect(fx2.desk.store.tasks.getTask(c2)?.workflow_state).toBe("running");
      expect(fx2.sNew.creates).toHaveLength(1);
      expect(fx2.desk.store.runs.listStageRuns(c2).filter((r) => r.paseo_agent_id)).toHaveLength(1);

      // Case 3: Shutdown immediately after a slot-releasing failRun does not reject or touch closed store.
      const fx3 = await setupQueue(18135);
      const a3 = await fx3.addTask("A3", undefined, "2020-01-01T00:00:00.000Z");
      const b3 = await fx3.addTask("B3", undefined, "2020-01-02T00:00:00.000Z");
      const c3 = await fx3.addTask("C3", fx3.tplId, "2020-01-03T00:00:00.000Z");
      for (const tid of [a3, b3, c3]) {
        expect((await fx3.desk.app.request(`http://localhost/api/tasks/${tid}/start`, authed(fx3.auth, { method: "POST", body: "{}" }))).status).toBe(200);
      }
      await fx3.desk.bridge.drain();
      expect(fx3.desk.store.tasks.getTask(a3)?.workflow_state).toBe("running");
      expect(fx3.desk.store.tasks.listTasksByWorkflow(DEFAULT_PROJECT_ID, "waiting_slot").map((t) => t.id)).toEqual([b3, c3]);
      expect((await fx3.desk.app.request(`http://localhost/api/connections/${fx3.hostId}`, authed(fx3.auth, {
        method: "PATCH", body: JSON.stringify({ url: fx3.uNew }),
      }))).status).toBe(200);
      await fx3.desk.app.request(`http://localhost/api/connections/${fx3.hostId}/watch`, authed(fx3.auth, { method: "POST", body: "{}" }));
      expect((await fx3.desk.app.request(`http://localhost/api/tasks/${a3}`, authed(fx3.auth, { method: "DELETE" }))).status).toBe(200);
      expect(fx3.desk.store.tasks.getTask(b3)?.workflow_state).toBe("failed");
      expect(fx3.desk.store.collaboration.listActivity(b3).filter((r) => r.kind === "stage_failed")).toHaveLength(1);
      await fx3.desk.engine.close();
      await fx3.desk.bridge.shutdown();
      fx3.desk.store.close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      errSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
