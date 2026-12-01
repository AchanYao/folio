import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { authed, cleanup, FakeSession, login } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type RpcBody = {
  result?: {
    protocolVersion?: string;
    capabilities?: { tools?: unknown };
    serverInfo?: { name?: string; version?: string };
    tools?: Array<{ name?: string }>;
    content?: Array<{ text?: string }>;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const LEGACY_TOKEN_NAME = "本机 mcp-cli";

async function humanJson(desk: OpenedDesk, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return await desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function issueIdentity(desk: OpenedDesk, auth: Auth, name: string): Promise<string> {
  const response = await humanJson(desk, auth, "POST", "/api/identities", { displayName: name });
  expect(response.status).toBe(201);
  return (await response.json() as { identity: { agentKey: string } }).identity.agentKey;
}

async function issueToken(
  desk: OpenedDesk,
  auth: Auth,
  agentKey: string,
  name: string,
  scope: "task_worker" | "admin",
  canApproveHumanStages: boolean,
): Promise<string> {
  const response = await humanJson(desk, auth, "POST", "/api/tokens", { agentKey, name, scope, canApproveHumanStages });
  expect(response.status).toBe(201);
  const body = await response.json() as { secret: string; token: { name: string; scope: string; canApproveHumanStages: boolean } };
  expect(body.token).toMatchObject({ name, scope, canApproveHumanStages });
  return body.secret;
}

async function rpc(desk: OpenedDesk, token: string, id: number, method: string, params: unknown): Promise<{ status: number; body: RpcBody }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: response.status, body: await response.json() as RpcBody };
}

function toolPayload(body: RpcBody): { status?: number; projects?: unknown[]; task?: { status?: string } } {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as { status?: number; projects?: unknown[]; task?: { status?: string } };
}

function toolNames(body: RpcBody): string[] {
  return (body.result?.tools ?? []).flatMap((tool) => (tool.name ? [tool.name] : []));
}

describe("hosts account acceptance", () => {
  it("starts empty and keeps existing identities and tokens across reopen while MCP keeps working", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-hosts-accept-"));
    const dataDir = path.join(root, "desk");
    const firstSession = new FakeSession();
    const first = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => firstSession, waitTimeoutMs: 30 });
    opened.push({ root, close: first.close });
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    const auth = await login(first.app, passphrase);

    expect(await (await first.app.request("http://localhost/api/meta")).json()).toMatchObject({ demo: false });
    for (const [pathname, key] of [["/api/identities", "identities"], ["/api/tokens", "tokens"], ["/api/connections", "connections"], ["/api/projects", "projects"], ["/api/templates", "templates"]] as const) {
      const response = await first.app.request(`http://localhost${pathname}`, authed(auth));
      expect(response.status).toBe(200);
      expect((await response.json() as Record<string, unknown[]>)[key]).toEqual([]);
    }

    // Pre-existing account, seeded only through the same public API the hosts view uses.
    const agentKey = await issueIdentity(first, auth, LEGACY_TOKEN_NAME);
    const workerToken = await issueToken(first, auth, agentKey, LEGACY_TOKEN_NAME, "task_worker", false);
    const limitedToken = await issueToken(first, auth, agentKey, LEGACY_TOKEN_NAME, "admin", false);
    const allowedToken = await issueToken(first, auth, agentKey, LEGACY_TOKEN_NAME, "admin", true);
    const beforeClose = await (await humanJson(first, auth, "GET", "/api/tokens")).json() as { tokens: Array<{ name: string; scope: string; canApproveHumanStages: boolean }> };
    expect(beforeClose.tokens.map((token) => `${token.name}/${token.scope}/${token.canApproveHumanStages}`).sort()).toEqual([
      `${LEGACY_TOKEN_NAME}/admin/false`,
      `${LEGACY_TOKEN_NAME}/admin/true`,
      `${LEGACY_TOKEN_NAME}/task_worker/false`,
    ]);

    opened.pop();
    await first.close();
    const session = new FakeSession();
    session.holdWaits = true;
    const second = openDesk({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => session, waitTimeoutMs: 30 });
    opened.push({ root, close: second.close });
    const reopenedAuth = await login(second.app, passphrase);

    const identities = await (await humanJson(second, reopenedAuth, "GET", "/api/identities")).json() as { identities: Array<{ agentKey: string; displayName: string }> };
    expect(identities.identities).toEqual([expect.objectContaining({ agentKey, displayName: LEGACY_TOKEN_NAME })]);
    const tokens = await (await humanJson(second, reopenedAuth, "GET", "/api/tokens")).json() as { tokens: Array<{ name: string; agentKey: string; scope: string; canApproveHumanStages: boolean; revokedAt: string | null }> };
    expect(tokens.tokens.map((token) => `${token.name}/${token.agentKey}/${token.scope}/${token.canApproveHumanStages}/${token.revokedAt}`).sort()).toEqual([
      `${LEGACY_TOKEN_NAME}/${agentKey}/admin/false/null`,
      `${LEGACY_TOKEN_NAME}/${agentKey}/admin/true/null`,
      `${LEGACY_TOKEN_NAME}/${agentKey}/task_worker/false/null`,
    ]);

    // A new custom-name admin is issued exactly like the UI does it.
    const customName = "我的 MCP 客户端";
    const customToken = await issueToken(second, reopenedAuth, agentKey, customName, "admin", false);
    const listed = await (await humanJson(second, reopenedAuth, "GET", "/api/tokens")).json() as { tokens: Array<{ name: string }> };
    expect(listed.tokens.map((token) => token.name)).toContain(customName);

    // Standard direct MCP handshake, tool discovery, and tool call.
    const initialize = await rpc(second, customToken, 1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "hosts-acceptance", version: "1.0.0" },
    });
    expect(initialize.status).toBe(200);
    expect(initialize.body.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "folio", version: "0.1.0" },
    });
    const notified = await second.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${customToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notified.status).toBe(202);
    const listedTools = await rpc(second, customToken, 2, "tools/list", {});
    expect(toolNames(listedTools.body)).toEqual(expect.arrayContaining(["list_projects", "get_task_context", "deliver_stage"]));
    const projects = await rpc(second, customToken, 3, "tools/call", { name: "list_projects", arguments: {} });
    expect(projects.body.result?.isError).toBeUndefined();
    expect(toolPayload(projects.body)).toEqual({ projects: [] });

    // The old worker token still authenticates and still cannot reach admin tools.
    const workerTasks = await second.app.request("http://localhost/api/agent/v1/tasks", { headers: { authorization: `Bearer ${workerToken}` } });
    expect(workerTasks.status).toBe(200);
    expect(await workerTasks.json()).toEqual({ tasks: [] });
    expect((await second.app.request("http://localhost/api/agent/v1/inbox", { headers: { authorization: `Bearer ${workerToken}` } })).status).toBe(403);
    const workerTools = await rpc(second, workerToken, 4, "tools/list", {});
    expect(toolNames(workerTools.body)).toEqual(expect.arrayContaining(["get_task_context", "deliver_stage"]));
    expect(toolNames(workerTools.body)).not.toContain("list_projects");
    const denied = await rpc(second, workerToken, 5, "tools/call", { name: "list_projects", arguments: {} });
    expect(denied.body.result?.isError).toBe(true);
    expect(toolPayload(denied.body)).toMatchObject({ status: 403 });

    // A limited admin can manage Folio but cannot approve a human-only stage; an explicit admin can.
    const connection = await humanJson(second, reopenedAuth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
    expect(connection.status).toBe(201);
    const connectionId = (await connection.json() as { connection: { id: string } }).connection.id;
    expect((await humanJson(second, reopenedAuth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = await humanJson(second, reopenedAuth, "POST", "/api/projects", { name: "人工审批", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
    expect(project.status).toBe(201);
    const projectId = (await project.json() as { project: { id: string } }).project.id;
    const template = await humanJson(second, reopenedAuth, "POST", "/api/templates", {
      name: "人工阶段",
      stages: [{ name: "人工验收", kind: "human_only", position: 0 }],
    });
    expect(template.status).toBe(201);
    const templateId = (await template.json() as { template: { id: string } }).template.id;
    const task = await humanJson(second, reopenedAuth, "POST", "/api/tasks", { projectId, title: "等人点通过", description: "只由人验收", templateId });
    expect(task.status).toBe(201);
    const taskId = (await task.json() as { task: { id: string } }).task.id;
    expect((await humanJson(second, reopenedAuth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const detail = async () => await (await humanJson(second, reopenedAuth, "GET", `/api/tasks/${taskId}`)).json() as {
      task: { status: string; currentStageId: string; currentRunId: string };
    };
    const current = (await detail()).task;
    expect(current.currentRunId).toBeTruthy();
    const approve = (token: string) => rpc(second, token, 6, "tools/call", {
      name: "approve_stage",
      arguments: { taskId, stageId: current.currentStageId, expectedRunId: current.currentRunId, summary: "代点通过" },
    });

    for (const token of [limitedToken, customToken]) {
      const blocked = await approve(token);
      expect(blocked.body.result?.isError).toBe(true);
      expect(toolPayload(blocked.body)).toMatchObject({ status: 403 });
    }
    expect((await detail()).task.status).not.toBe("done");
    const approved = await approve(allowedToken);
    expect(approved.body.result?.isError).toBeUndefined();
    expect(toolPayload(approved.body)).toMatchObject({ task: { status: "done" } });
  }, 30_000);
});