import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { PaseoCatalog } from "../server/domain/ports/paseo.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { runToolCli, type ToolCliDeps } from "../cli/agent-tool.js";
import { runCli as runAttachmentCli } from "../cli/folioctl.js";
import { callTool as callStdioTool, toolEnvFromProcess } from "../cli/mcp-tools.js";
import {
  authed,
  cleanup,
  FakeSession,
  fixturePassphrase,
  login,
  sampleAgent,
  withStoredMcpVersion,
  withStoredVersion,
} from "./helpers.js";
import {
  resolveDispatchSourceConnectionId,
  extractDispatchSourceHeaders,
} from "../server/domain/dispatch-env.js";
import {
  FOLIO_CONTEXT_RUN_HEADER,
  FOLIO_CONTEXT_TASK_HEADER,
  FOLIO_SOURCE_AGENT_HEADER,
  FOLIO_SOURCE_SERVER_HEADER,
} from "../shared/dto/common.js";

const exec = promisify(execFile);
const rootDir = path.resolve(import.meta.dirname, "..");
const thinBundlePath = path.join(rootDir, "cli", "dist", "folio-thin.mjs");

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type Auth = { cookie: string; csrf: string };
type MultiDesk = OpenedFolio & {
  root: string;
  auth: Auth;
  sessions: Map<string, FakeSession>;
};

const MODEL_A = { provider: "omp/a-model", modeId: null, thinkingOptionId: null };
const MODEL_B = { provider: "omp/b-model", modeId: null, thinkingOptionId: null };

function catalogWithModel(providerId: string, modelId: string, projects: PaseoCatalog["projects"] = []): PaseoCatalog {
  return {
    providers: [{ id: providerId, label: providerId, enabled: true, status: "ok", modes: [], models: [{ id: modelId, label: modelId }] }],
    workspaces: [],
    projects,
  };
}

async function setupMultiHostDesk(): Promise<MultiDesk> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-dispatch-src-")));
  const dataDir = path.join(root, "desk");
  const sessions = new Map<string, FakeSession>();
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    {
      waitTimeoutMs: 30,
      opener: (config) => {
        const existing = sessions.get(config.url);
        if (existing) return existing;
        const created = new FakeSession();
        sessions.set(config.url, created);
        return created;
      },
    },
  );
  const passphrase = fixturePassphrase(desk.store);
  const auth = await login(desk.app, passphrase);
  const result = { ...desk, root, auth, sessions };
  opened.push(result);
  return result;
}

async function addHost(
  desk: MultiDesk,
  options: { name: string; url: string; session: FakeSession; watch?: boolean; storedServerId?: string | null },
): Promise<string> {
  desk.sessions.set(options.url, options.session);
  const created = await human(desk, "POST", "/api/connections", { name: options.name, url: options.url });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  if (options.storedServerId !== undefined) {
    desk.store.connections.updateConnection(id, {
      server_id: options.storedServerId,
      updated_at: new Date().toISOString(),
    });
  }
  if (options.watch !== false) {
    expect((await human(desk, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  }
  return id;
}

async function mintAdminToken(desk: MultiDesk, name = "管理"): Promise<string> {
  const minted = await human(desk, "POST", "/api/tokens", { name });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

function human(desk: MultiDesk, method: string, pathname: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(desk.auth, {
    method,
    headers: extraHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}

function agent(desk: MultiDesk, token: string, method: string, pathname: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function mcpCall(
  desk: MultiDesk,
  token: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await agent(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: withStoredMcpVersion(desk.store, name, args) },
  }, extraHeaders);
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
  expect(rpc.error).toBeUndefined();
  expect(rpc.result?.isError).not.toBe(true);
  return JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

function bufferSink() {
  let text = "";
  return {
    sink: { write: (chunk: string | Uint8Array) => { text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"); return true; } },
    text: () => text,
  };
}

function runtimeSecret(prefix: string, suffix: string): string {
  return `${prefix}${suffix}`;
}

function makeTemp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

describe("dispatch source host soft affinity", () => {
  it("normalizes and sanitizes optional source headers without rejecting invalid inputs", () => {
    const map = (record: Record<string, string>) => (name: string) => record[name];
    expect(extractDispatchSourceHeaders(map({
      [FOLIO_SOURCE_SERVER_HEADER]: "  srv_a  ",
      [FOLIO_SOURCE_AGENT_HEADER]: "  agt_1  ",
    }))).toEqual({ serverId: "srv_a", agentId: "agt_1" });

    expect(extractDispatchSourceHeaders(map({
      [FOLIO_SOURCE_SERVER_HEADER]: "   ",
      [FOLIO_SOURCE_AGENT_HEADER]: "a".repeat(201),
    }))).toBeUndefined();

    expect(extractDispatchSourceHeaders(map({
      [FOLIO_SOURCE_SERVER_HEADER]: "srv\u0000bad",
      [FOLIO_SOURCE_AGENT_HEADER]: "agt\nbad",
    }))).toBeUndefined();

    expect(extractDispatchSourceHeaders(map({
      [FOLIO_SOURCE_AGENT_HEADER]: "agt\u007fbad",
    }))).toBeUndefined();

    expect(extractDispatchSourceHeaders(map({
      [FOLIO_SOURCE_AGENT_HEADER]: "x".repeat(200),
    }))).toEqual({ agentId: "x".repeat(200) });
  });

  it("prefers triggering host across dual online hosts for serverId and agentId on all create/start entries, even when the other host already has ~/.folio/tasks", async () => {
    const desk = await setupMultiHostDesk();
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_win";
    sessionA.agents = [sampleAgent({ id: "agt_win_live", workspaceId: "ws_win" })];
    sessionA.catalog = catalogWithModel("omp", "a-model", [
      { id: "p_win_tasks", name: "tasks", rootPath: "C:\\Users\\demo\\.folio\\tasks", kind: "directory" },
    ]);

    const sessionB = new FakeSession();
    sessionB.serverId = "srv_mac";
    sessionB.agents = [sampleAgent({ id: "agt_mac_live", workspaceId: "ws_mac" })];
    sessionB.defaultTaskDirectoryPath = "/Users/demo/.folio/tasks";
    sessionB.catalog = catalogWithModel("omp", "b-model", [
      { id: "p_mac_repo", name: "repo", rootPath: "/Users/demo/code/repo", kind: "git" },
    ]);

    const hostA = await addHost(desk, { name: "Win", url: "ws://127.0.0.1:17001/ws", session: sessionA, storedServerId: "srv_win" });
    const hostB = await addHost(desk, { name: "Mac", url: "ws://127.0.0.1:17002/ws", session: sessionB, storedServerId: "srv_mac" });
    const token = await mintAdminToken(desk);

    // Seed an observation-only agent on hostB (not in live cache) to verify DB fallback.
    desk.store.connections.syncObservations(hostB, {
      upserts: [{
        connection_id: hostB,
        agent_id: "agt_mac_observed",
        payload_json: JSON.stringify(sampleAgent({ id: "agt_mac_observed", workspaceId: "ws_mac" })),
        observed_at: new Date().toISOString(),
      }],
      deleteAgentIds: [],
    });

    // 1. POST /api/agent/v1/tasks with serverId = srv_mac creates ~/.folio/tasks on hostB without probing hostA!
    sessionA.catalogCalls = 0;
    const res1 = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "从 Mac 触发", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_mac",
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as { task: { id: string }; started: boolean };
    expect(body1.started).toBe(true);
    expect(desk.store.workflow.listTaskStages(body1.task.id)[0]).toMatchObject({
      name: "任务分发",
      connection_id: hostB,
      cwd: "/Users/demo/.folio/tasks",
      provider: MODEL_B.provider,
    });
    expect(sessionB.defaultTaskDirectoryCalls).toBe(1);
    expect(sessionA.catalogCalls).toBe(0);

    // 2. POST /api/agent/v1/tasks/:id/start with serverId = srv_win lands on hostA.
    const idleRes = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "先建后启 Win", autoStart: false });
    expect(idleRes.status).toBe(201);
    const idleId = ((await idleRes.json()) as { task: { id: string } }).task.id;
    const startRes = await agent(desk, token, "POST", `/api/agent/v1/tasks/${idleId}/start`, {}, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_win",
    });
    expect(startRes.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(idleId)[0]).toMatchObject({
      connection_id: hostA,
      cwd: "C:\\Users\\demo\\.folio\\tasks",
      provider: MODEL_A.provider,
    });

    // 3. MCP create_task with live cached agentId = agt_mac_live lands on hostB.
    const mcpCreated = await mcpCall(desk, token, "create_task", { title: "MCP 缓存会话", autoStart: true }, {
      [FOLIO_SOURCE_AGENT_HEADER]: "agt_mac_live",
    });
    expect(mcpCreated.started).toBe(true);
    expect(desk.store.workflow.listTaskStages((mcpCreated.task as { id: string }).id)[0]).toMatchObject({
      connection_id: hostB,
      cwd: "/Users/demo/.folio/tasks",
    });

    // 4. MCP start_workflow with observation-only agentId = agt_mac_observed lands on hostB.
    const mcpIdle = await mcpCall(desk, token, "create_task", { title: "MCP 观测会话", autoStart: false });
    const mcpIdleId = (mcpIdle.task as { id: string }).id;
    await mcpCall(desk, token, "start_workflow", { taskId: mcpIdleId }, {
      [FOLIO_SOURCE_AGENT_HEADER]: "agt_mac_observed",
    });
    expect(desk.store.workflow.listTaskStages(mcpIdleId)[0]).toMatchObject({
      connection_id: hostB,
      cwd: "/Users/demo/.folio/tasks",
    });
  });

  it("matches liveServerId even when stored server_id is null, and respects serverId conflict/offline without falling through to agentId", async () => {
    const desk = await setupMultiHostDesk();
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_live_a";
    sessionA.agents = [sampleAgent({ id: "agt_on_a" })];
    sessionA.catalog = catalogWithModel("omp", "a-model", [
      { id: "p_a", name: "tasks", rootPath: "/a/.folio/tasks", kind: "directory" },
    ]);

    const sessionB = new FakeSession();
    sessionB.serverId = "srv_live_b";
    sessionB.agents = [sampleAgent({ id: "agt_on_b" })];
    sessionB.catalog = catalogWithModel("omp", "b-model", [
      { id: "p_b", name: "tasks", rootPath: "/b/.folio/tasks", kind: "directory" },
    ]);

    const sessionOff = new FakeSession();
    sessionOff.serverId = "srv_off";

    const hostA = await addHost(desk, { name: "A", url: "ws://127.0.0.1:17011/ws", session: sessionA, storedServerId: null });
    const hostB = await addHost(desk, { name: "B", url: "ws://127.0.0.1:17012/ws", session: sessionB, storedServerId: null });
    await addHost(desk, { name: "Off", url: "ws://127.0.0.1:17013/ws", session: sessionOff, watch: false, storedServerId: "srv_off" });

    // Live serverId match succeeds when stored server_id is null
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { serverId: "srv_live_b" })).toBe(hostB);

    // Offline known serverId returns null immediately (does NOT fall through to agentId)
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { serverId: "srv_off", agentId: "agt_on_b" })).toBeNull();

    // Unknown serverId falls through to live agentId
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { serverId: "srv_unknown", agentId: "agt_on_b" })).toBe(hostB);

    // Ambiguous serverId (2 online connections match) returns null without falling through to agentId
    desk.store.connections.updateConnection(hostA, { server_id: "srv_dup", updated_at: new Date().toISOString() });
    desk.store.connections.updateConnection(hostB, { server_id: "srv_dup", updated_at: new Date().toISOString() });
    sessionA.serverId = "srv_dup";
    sessionB.serverId = "srv_dup";
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { serverId: "srv_dup", agentId: "agt_on_b" })).toBeNull();

    // Ambiguous cached agentId returns null
    sessionA.serverId = "srv_live_a";
    sessionB.serverId = "srv_live_b";
    desk.store.connections.updateConnection(hostA, { server_id: null, updated_at: new Date().toISOString() });
    desk.store.connections.updateConnection(hostB, { server_id: null, updated_at: new Date().toISOString() });
    sessionA.agents = [sampleAgent({ id: "agt_dup" })];
    sessionB.agents = [sampleAgent({ id: "agt_dup" })];
    sessionA.emitAgents();
    sessionB.emitAgents();
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { agentId: "agt_dup" })).toBeNull();

    // Ambiguous observation agentId returns null
    desk.store.connections.syncObservations(hostA, {
      upserts: [{ connection_id: hostA, agent_id: "agt_obs_dup", payload_json: "{}", observed_at: new Date().toISOString() }],
      deleteAgentIds: [],
    });
    desk.store.connections.syncObservations(hostB, {
      upserts: [{ connection_id: hostB, agent_id: "agt_obs_dup", payload_json: "{}", observed_at: new Date().toISOString() }],
      deleteAgentIds: [],
    });
    expect(resolveDispatchSourceConnectionId(desk.store, desk.bridge, { agentId: "agt_obs_dup" })).toBeNull();
  });

  it("smoothly falls back when preferred host is offline, git-only without safe cwd, has zero models, or has invalid headers", async () => {
    const desk = await setupMultiHostDesk();
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_a";
    sessionA.catalog = catalogWithModel("omp", "a-model", [
      { id: "p_a", name: "tasks", rootPath: "/a/.folio/tasks", kind: "directory" },
    ]);

    const sessionGitOnly = new FakeSession();
    sessionGitOnly.serverId = "srv_git";
    sessionGitOnly.defaultTaskDirectoryPath = null;
    sessionGitOnly.catalog = catalogWithModel("omp", "g-model", [
      { id: "p_git", name: "repo", rootPath: "/git/repo", kind: "git" },
    ]);

    const sessionNoModel = new FakeSession();
    sessionNoModel.serverId = "srv_nomodel";
    sessionNoModel.catalog = {
      providers: [],
      workspaces: [],
      projects: [{ id: "p_nm", name: "tasks", rootPath: "/nm/.folio/tasks", kind: "directory" }],
    };

    const sessionOffline = new FakeSession();
    sessionOffline.serverId = "srv_offline";

    const hostA = await addHost(desk, { name: "A", url: "ws://127.0.0.1:17021/ws", session: sessionA, storedServerId: "srv_a" });
    await addHost(desk, { name: "GitOnly", url: "ws://127.0.0.1:17022/ws", session: sessionGitOnly, storedServerId: "srv_git" });
    await addHost(desk, { name: "NoModel", url: "ws://127.0.0.1:17023/ws", session: sessionNoModel, storedServerId: "srv_nomodel" });
    await addHost(desk, { name: "Offline", url: "ws://127.0.0.1:17024/ws", session: sessionOffline, watch: false, storedServerId: "srv_offline" });
    const token = await mintAdminToken(desk);

    const cases: Array<{ title: string; headers: Record<string, string> }> = [
      { title: "git-only 回退", headers: { [FOLIO_SOURCE_SERVER_HEADER]: "srv_git" } },
      { title: "zero-model 回退", headers: { [FOLIO_SOURCE_SERVER_HEADER]: "srv_nomodel" } },
      { title: "offline 回退", headers: { [FOLIO_SOURCE_SERVER_HEADER]: "srv_offline" } },
      { title: "unknown server 回退", headers: { [FOLIO_SOURCE_SERVER_HEADER]: "srv_missing" } },
      { title: "unknown agent 回退", headers: { [FOLIO_SOURCE_AGENT_HEADER]: "agt_missing" } },
      { title: "oversized 回退", headers: { [FOLIO_SOURCE_SERVER_HEADER]: "x".repeat(250) } },
      { title: "control char 回退", headers: { [FOLIO_SOURCE_AGENT_HEADER]: "agt\u0007bad" } },
    ];
    for (const item of cases) {
      const res = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: item.title, autoStart: true }, item.headers);
      expect(res.status, item.title).toBe(201);
      const body = (await res.json()) as { task: { id: string }; started: boolean };
      expect(body.started, item.title).toBe(true);
      expect(desk.store.workflow.listTaskStages(body.task.id)[0], item.title).toMatchObject({
        connection_id: hostA,
        cwd: "/a/.folio/tasks",
        provider: MODEL_A.provider,
      });
    }

    // Human Web API ignores source headers and keeps default host ordering (hostA)
    const webCreate = await human(desk, "POST", "/api/tasks", { title: "网页端建单" }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_git",
    });
    expect(webCreate.status).toBe(201);
    const webId = ((await webCreate.json()) as { task: { id: string } }).task.id;
    const webStart = await human(desk, "POST", `/api/tasks/${webId}/start`, {}, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_git",
    });
    expect(webStart.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(webId)[0]?.connection_id).toBe(hostA);
  });

  it("strictly respects explicit dispatch host, pinned modelCandidates, and default project host while honoring soft affinity for unbound candidates/cwd", async () => {
    const desk = await setupMultiHostDesk();
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_a";
    sessionA.catalog = catalogWithModel("omp", "a-model", [
      { id: "p_a", name: "tasks", rootPath: "/a/.folio/tasks", kind: "directory" },
    ]);
    const sessionB = new FakeSession();
    sessionB.serverId = "srv_b";
    sessionB.catalog = catalogWithModel("omp", "b-model", [
      { id: "p_b", name: "tasks", rootPath: "/b/.folio/tasks", kind: "directory" },
    ]);

    const hostA = await addHost(desk, { name: "A", url: "ws://127.0.0.1:17031/ws", session: sessionA, storedServerId: "srv_a" });
    const hostB = await addHost(desk, { name: "B", url: "ws://127.0.0.1:17032/ws", session: sessionB, storedServerId: "srv_b" });
    const token = await mintAdminToken(desk);

    // 1. Explicit dispatch.config.connectionId = hostA wins over srv_b
    expect((await human(desk, "PATCH", "/api/settings/dispatch", {
      version: 0, enabled: true, connectionId: hostA, cwd: "", modelCandidates: [],
    })).status).toBe(200);
    const explicitHostRes = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "锁定宿主机", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_b",
    });
    expect(desk.store.workflow.listTaskStages(((await explicitHostRes.json()) as { task: { id: string } }).task.id)[0]?.connection_id).toBe(hostA);

    // 2. Pinned modelCandidates on hostA wins over srv_b
    expect((await human(desk, "PATCH", "/api/settings/dispatch", {
      version: 1, enabled: true, connectionId: null, cwd: "", modelCandidates: [{ ...MODEL_A, connectionId: hostA }],
    })).status).toBe(200);
    const pinnedModelRes = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "绑定模型宿主机", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_b",
    });
    expect(desk.store.workflow.listTaskStages(((await pinnedModelRes.json()) as { task: { id: string } }).task.id)[0]?.connection_id).toBe(hostA);

    // 3. Default project defaultConnectionId = hostA wins over srv_b
    expect((await human(desk, "PATCH", "/api/settings/dispatch", {
      version: 2, enabled: true, connectionId: null, cwd: "", modelCandidates: [],
    })).status).toBe(200);
    expect((await human(desk, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: hostA, defaultCwd: "/a/default",
    })).status).toBe(200);
    const projectLockedRes = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "默认项目锁定", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_b",
    });
    expect(desk.store.workflow.listTaskStages(((await projectLockedRes.json()) as { task: { id: string } }).task.id)[0]).toMatchObject({
      connection_id: hostA,
      cwd: "/a/default",
    });

    // 4. Unlocked dispatch with unbound modelCandidates and explicit cwd honors soft affinity (hostB)
    expect((await human(desk, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: null, defaultCwd: "",
    })).status).toBe(200);
    expect((await human(desk, "PATCH", "/api/settings/dispatch", {
      version: 3, enabled: true, connectionId: null, cwd: "/shared/tasks", modelCandidates: [MODEL_B],
    })).status).toBe(200);
    const softCwdRes = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "未锁定显式目录", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_b",
    });
    expect(desk.store.workflow.listTaskStages(((await softCwdRes.json()) as { task: { id: string } }).task.id)[0]).toMatchObject({
      connection_id: hostB,
      cwd: "/shared/tasks",
      provider: MODEL_B.provider,
    });
  });

  it("does not restrict subsequent routed business stages to the triggering host", async () => {
    const desk = await setupMultiHostDesk();
    const sessionA = new FakeSession();
    sessionA.serverId = "srv_win";
    sessionA.catalog = catalogWithModel("omp", "a-model", [
      { id: "p_a", name: "tasks", rootPath: "/win/.folio/tasks", kind: "directory" },
    ]);
    const sessionB = new FakeSession();
    sessionB.serverId = "srv_mac";
    sessionB.catalog = catalogWithModel("omp", "b-model", [
      { id: "p_b", name: "tasks", rootPath: "/mac/.folio/tasks", kind: "directory" },
    ]);

    const hostA = await addHost(desk, { name: "Win", url: "ws://127.0.0.1:17041/ws", session: sessionA, storedServerId: "srv_win" });
    const hostB = await addHost(desk, { name: "Mac", url: "ws://127.0.0.1:17042/ws", session: sessionB, storedServerId: "srv_mac" });
    const token = await mintAdminToken(desk);

    const projectRes = await human(desk, "POST", "/api/projects", {
      name: "MacProject",
      defaultConnectionId: hostB,
      defaultCwd: "/mac/repo",
      defaultModelCandidates: [MODEL_B],
    });
    expect(projectRes.status).toBe(201);
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;

    // Trigger from Windows hostA: stage 0 lands on hostA
    const created = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "跨机路由", autoStart: true }, {
      [FOLIO_SOURCE_SERVER_HEADER]: "srv_win",
    });
    expect(created.status).toBe(201);
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    expect(desk.store.workflow.listTaskStages(taskId)[0]?.connection_id).toBe(hostA);

    // Dispatch stage routes business execution to MacProject on hostB
    const currentRunId = desk.store.tasks.getTask(taskId)!.current_run_id;
    const dispatched = await mcpCall(desk, token, "dispatch_task", {
      taskId,
      expectedRunId: currentRunId,
      action: "run_direct",
      projectId,
      reason: "Execute on Mac project",
      stages: [{ name: "执行", kind: "agent", promptTemplate: "Do work on Mac." }],
    });
    expect(dispatched.action).toBe("run_direct");
    expect(desk.store.tasks.getTask(taskId)?.project_id).toBe(projectId);
    const businessStage = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.allow_agent_dispatch === 0)!;
    expect(businessStage).toMatchObject({ provider: MODEL_B.provider });
    const businessRun = desk.store.runs.listStageRuns(taskId).find((run) => run.task_stage_id === businessStage.id);
    expect(businessRun).toMatchObject({ connection_id: hostB, cwd: "/mac/repo", provider: MODEL_B.provider });
  });
});

describe("CLI and stdio MCP source agent header forwarding", () => {
  it("attaches sanitized x-folio-source-agent-id on folio tool call for non-run tokens only", async () => {
    const deskToken = runtimeSecret("desk_", "sourceHeaderCli");
    const runToken = runtimeSecret("folio_run_", "sourceHeaderRun");
    const seen: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl: NonNullable<ToolCliDeps["fetchImpl"]> = async (_url, init) => {
      seen.push({
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { tools: [{ name: "create_task", description: "Create task" }], content: [{ type: "text", text: '{"ok":true}' }] },
      });
    };

    const run = async (argv: string[], env: NodeJS.ProcessEnv) => {
      const stdout = bufferSink();
      const stderr = bufferSink();
      const code = await runToolCli(argv, {
        env,
        cwd: process.cwd(),
        homedir: "/nonexistent-home",
        stdout: stdout.sink,
        stderr: stderr.sink,
        stdin: { isTTY: true, readAll: async () => "" },
        fetchImpl,
      });
      expect(code, stderr.text()).toBe(0);
    };

    // Valid PASEO_AGENT_ID forwarded & trimmed without mutating args
    await run(["call", "create_task", '{"title":"demo"}'], {
      FOLIO_BASE_URL: "http://folio.test",
      FOLIO_TOKEN: deskToken,
      PASEO_AGENT_ID: "  agt_mac_42  ",
    });
    expect(seen.at(-1)?.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_mac_42");
    expect((seen.at(-1)?.body.params as { arguments: Record<string, unknown> }).arguments).toEqual({ title: "demo" });

    // Invalid PASEO_AGENT_ID omitted (blank, oversized, control chars)
    for (const bad of ["   ", "x".repeat(201), "agt\nbad", "agt\u0000bad", "agt\u007fbad"]) {
      await run(["call", "create_task", "{}"], {
        FOLIO_BASE_URL: "http://folio.test",
        FOLIO_TOKEN: deskToken,
        PASEO_AGENT_ID: bad,
      });
      expect(seen.at(-1)?.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();
    }

    // folio_run_ token skips x-folio-source-agent-id (and context headers)
    await run(["call", "get_task_context", "{}"], {
      FOLIO_BASE_URL: "http://folio.test",
      FOLIO_TOKEN: runToken,
      FOLIO_TASK_ID: "tsk_1",
      FOLIO_STAGE_RUN_ID: "run_1",
      PASEO_AGENT_ID: "agt_mac_42",
    });
    expect(seen.at(-1)?.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();
    expect(seen.at(-1)?.headers.get(FOLIO_CONTEXT_TASK_HEADER)).toBeNull();
    expect(seen.at(-1)?.headers.get(FOLIO_CONTEXT_RUN_HEADER)).toBeNull();

    // list and info do not attach x-folio-source-agent-id
    await run(["list"], { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: deskToken, PASEO_AGENT_ID: "agt_mac_42" });
    expect(seen.at(-1)?.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();
    await run(["info", "create_task"], { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: deskToken, PASEO_AGENT_ID: "agt_mac_42" });
    expect(seen.at(-1)?.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();

    // folio attachment does not attach x-folio-source-agent-id
    const attachDir = makeTemp("folio-attach-src-");
    const sampleFile = path.join(attachDir, "note.txt");
    writeFileSync(sampleFile, "hi");
    const attachHeaders: Headers[] = [];
    const out = bufferSink();
    const err = bufferSink();
    const attachCode = await runAttachmentCli(["upload", "tsk_1", sampleFile], {
      env: { FOLIO_BASE_URL: "http://folio.test", FOLIO_TOKEN: deskToken, PASEO_AGENT_ID: "agt_mac_42" },
      cwd: attachDir,
      homedir: "/nonexistent-home",
      stdout: out.sink,
      stderr: err.sink,
      fetchImpl: async (_url, init) => {
        attachHeaders.push(new Headers(init.headers));
        return Response.json({ attachment: { id: "att_1", filename: "note.txt", sizeBytes: 2, sha256: "abc" } }, { status: 201 });
      },
    });
    expect(attachCode, err.text()).toBe(0);
    expect(attachHeaders[0]?.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();
  });

  it("reads PASEO_AGENT_ID in stdio MCP toolEnvFromProcess and forwards sanitized header for non-run tokens", async () => {
    const deskToken = runtimeSecret("desk_", "stdioSourceAgent");
    const runToken = runtimeSecret("folio_run_", "stdioSourceRun");
    const seen: Headers[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen.push(new Headers(init?.headers));
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"ok":true}' }] } });
    };

    const env = toolEnvFromProcess({
      FOLIO_BASE_URL: "http://folio.test",
      FOLIO_TOKEN: deskToken,
      PASEO_AGENT_ID: "  agt_stdio_1  ",
    });
    expect(env.sourceAgentId).toBe("agt_stdio_1");
    await callStdioTool("create_task", { title: "hi" }, { ...env, fetchImpl });
    expect(seen.at(-1)?.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_stdio_1");

    // Invalid value sanitized out in both toolEnvFromProcess and api()
    const badEnv = toolEnvFromProcess({
      FOLIO_BASE_URL: "http://folio.test",
      FOLIO_TOKEN: deskToken,
      PASEO_AGENT_ID: "bad\r\nid",
    });
    expect(badEnv.sourceAgentId).toBeUndefined();
    await callStdioTool("create_task", { title: "hi" }, { ...env, sourceAgentId: "bad\u0000id", fetchImpl });
    expect(seen.at(-1)?.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();

    // folio_run_ token never sends x-folio-source-agent-id
    await callStdioTool("get_task_context", {}, { ...env, token: runToken, fetchImpl });
    expect(seen.at(-1)?.get(FOLIO_SOURCE_AGENT_HEADER)).toBeNull();
  });

  it("forwards x-folio-source-agent-id from the bundled thin CLI cli/dist/folio-thin.mjs", async () => {
    const release = makeTemp("folio-thin-src-");
    const home = makeTemp("folio-thin-src-home-");
    mkdirSync(path.join(release, "cli"), { recursive: true });
    writeFileSync(path.join(release, "package.json"), JSON.stringify({ name: "folio", version: "0.0.0" }));
    const installedEntry = path.join(release, "cli", "folio.mjs");
    cpSync(thinBundlePath, installedEntry);

    const token = runtimeSecret("desk_", "thinSourceAgent");
    let capturedSourceAgent: string | null = null;
    const server = http.createServer((req, res) => {
      capturedSourceAgent = (req.headers[FOLIO_SOURCE_AGENT_HEADER] as string | undefined) ?? null;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"ok":true}' }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await exec(process.execPath, [installedEntry, "tool", "call", "create_task", '{"title":"thin"}'], {
        cwd: home,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          USERPROFILE: home,
          FOLIO_BASE_URL: `http://127.0.0.1:${port}`,
          FOLIO_TOKEN: token,
          PASEO_AGENT_ID: "agt_thin_99",
        },
        timeout: 20_000,
      });
      expect(res.stderr).toBe("");
      expect(capturedSourceAgent).toBe("agt_thin_99");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
