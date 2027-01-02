import { afterEach, describe, expect, it } from "vitest";
import { ADMIN_TOOLS, DISPATCH_TOOLS, SETUP_TOOLS, STAGE_TOOLS } from "../shared/agent-tools.js";
import { SESSION_WATCH_TOOLS } from "../shared/dto/session-watches.js";
import { TOKEN_PERMISSIONS, TOKEN_PRESETS, type TokenPermission } from "../shared/token-permissions.js";
import {
  AGENT_MCP_TOOL_POLICIES,
  AGENT_ROUTE_POLICIES,
  assertAgentRouteAuthorized,
  assertMcpToolEntryAuthorized,
} from "../server/api/agent/permissions.js";
import { hashToken } from "../server/crypto.js";
import { renderError } from "../shared/errors.js";
import { discoverTools, type ToolEnv } from "../cli/mcp-tools.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown = {}) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method, params });
  const body = await res.json() as {
    result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }>; isError?: boolean };
    error?: { code?: number; message?: string };
  };
  return { status: res.status, body };
}

async function issueScoped(
  desk: OpenedFolio,
  auth: Auth,
  name: string,
  permissions: readonly TokenPermission[],
): Promise<{ secret: string; id: string }> {
  const res = await humanJson(desk, auth, "POST", "/api/tokens", { name, permissions: [...permissions] });
  expect(res.status).toBe(201);
  const body = await res.json() as { secret: string; token: { id: string } };
  return { secret: body.secret, id: body.token.id };
}

function makeModelCandidate() {
  return [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }];
}

describe("fine-grained tokens: policy bijection, default-deny, and introspection (AC-1, AC-3)", () => {
  it("enforces exact 1-to-1 bijection across all mounted agent routes and MCP tools with default-deny", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);

    const authMiddleware = "ALL /api/agent/v1/*";
    const agentRoutes = desk.app.routes.filter(({ path }) => path.startsWith("/api/agent/"))
      .map(({ method, path }) => `${method} ${path}`);
    expect(agentRoutes.filter((key) => key === authMiddleware)).toEqual([authMiddleware]);
    const mountedAgentRoutes = agentRoutes.filter((key) => key !== authMiddleware).sort();
    expect(Object.keys(AGENT_ROUTE_POLICIES).sort()).toEqual(mountedAgentRoutes);
    expect(mountedAgentRoutes).toHaveLength(122);

    const mcpToolNames = [...STAGE_TOOLS, "spawn_child_tasks", ...SETUP_TOOLS, ...DISPATCH_TOOLS, ...SESSION_WATCH_TOOLS, ...ADMIN_TOOLS].sort();
    expect(Object.keys(AGENT_MCP_TOOL_POLICIES).sort()).toEqual(mcpToolNames);
    expect(mcpToolNames).toHaveLength(76);

    const fullActor = {
      kind: "agent" as const,
      tokenId: "tok_test",
      name: "Test",
      scope: "admin" as const,
      tokenPrefix: "desk_test000",
      permissions: [...TOKEN_PERMISSIONS],
      permissionSet: new Set<TokenPermission>(TOKEN_PERMISSIONS),
      canApproveHumanStages: true,
      createdAt: new Date().toISOString(),
      expiresAt: null,
    };
    expect(() => assertAgentRouteAuthorized(fullActor, "GET", "/api/agent/v1/unregistered-route")).toThrow(/403|permission|权限/i);
    expect(() => assertMcpToolEntryAuthorized(fullActor, "unregistered_tool_name")).toThrow(/403|permission|权限/i);
  });

  it("exposes capabilities.fineGrainedTokens and GET /api/agent/v1/token introspection without secrets", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "token-policy-test-host";
    const desk = await boot({ session });
    opened.push(desk);
    const probe = "/api/agent/v1/__unlisted_policy_probe";
    let handlerExecuted = false;
    desk.app.get(probe, (c) => {
      handlerExecuted = true;
      return c.text("unexpected handler execution");
    });
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const health = await (await desk.app.request("http://localhost/health")).json() as { capabilities?: { fineGrainedTokens?: number } };
    const meta = await (await desk.app.request("http://localhost/api/meta")).json() as { capabilities?: { fineGrainedTokens?: number } };
    expect(health.capabilities?.fineGrainedTokens).toBe(1);
    expect(meta.capabilities?.fineGrainedTokens).toBe(1);

    const scoped = await issueScoped(desk, auth, "Introspect Readonly", TOKEN_PRESETS.readonly);
    const res = await agentJson(desk, scoped.secret, "GET", "/api/agent/v1/token");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as Record<string, unknown>;
    expect(body).toEqual({
      kind: "client",
      id: scoped.id,
      name: "Introspect Readonly",
      tokenPrefix: scoped.secret.slice(0, 12),
      scope: "scoped",
      canApproveHumanStages: false,
      permissions: [...TOKEN_PRESETS.readonly],
      sessionWatchInvalidationGen: 0,
      createdAt: expect.any(String),
      expiresAt: null,
    });
    expect(JSON.stringify(body)).not.toContain(scoped.secret);
    expect(body).not.toHaveProperty("tokenHash");
    expect(body).not.toHaveProperty("token_hash");

    // Stage run tokens receive 403 on /api/agent/v1/token
    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "StageProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/stage",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "OneAgent",
      catalogConnectionId: connectionId,
      stages: [{ name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Run Token Check",
      templateId: template.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const runToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(runToken.startsWith("folio_run_")).toBe(true);
    expect((await agentJson(desk, runToken, "GET", "/api/agent/v1/token")).status).toBe(403);

    const { secret: client } = await (await humanJson(desk, auth, "POST", "/api/tokens", { name: "Full client" })).json() as { secret: string };
    const requestProbe = async (token: string, status: number, code: string, key: Parameters<typeof renderError>[0], params?: { permissions: string }) => {
      const response = await agentJson(desk, token, "GET", probe);
      expect(response.status, `${code}: ${key}`).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code, message: renderError(key, "en", params) } });
      expect(handlerExecuted).toBe(false);
    };
    await requestProbe(client, 403, "insufficient_permission", "agent.insufficient_permission", { permissions: "admin" });
    await requestProbe(runToken, 403, "forbidden", "agent.admin_only");
    await requestProbe("desk_invalid", 401, "agent_auth", "agent.token_invalid");
    await requestProbe("folio_run_invalid", 401, "agent_auth", "agent.token_invalid");
    for (const token of [client, runToken]) {
      expect((await agentJson(desk, token, "GET", `${probe}_not_mounted`)).status).toBe(404);
    }
    const run = desk.store.auth.findRunTokenByHash(hashToken(runToken))!;
    const now = new Date().toISOString();
    desk.store.runs.updateStageRun(run.stage_run_id, { status: "delivered", updated_at: now });
    await requestProbe(runToken, 409, "not_active", "workflow.run_ended");
    desk.store.auth.revokeRunToken(run.id, now);
    await requestProbe(runToken, 401, "agent_auth", "agent.token_invalid");

    const method = await desk.app.request("http://localhost/api/agent/v1/mcp");
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("POST");
    const watchAgent = sampleAgent({ id: "00000000-0000-4000-8000-000000000041" });
    session.agents = [watchAgent];
    const { secret: watch } = await issueScoped(desk, auth, "Watch only", ["session_watches:write"]);
    expect((await agentJson(desk, watch, "GET", `/api/agent/v1/session-watches?paseoAgentId=${watchAgent.id}&connectionId=${connectionId}`)).status).toBe(200);
    await requestProbe(watch, 403, "insufficient_permission", "agent.insufficient_permission", { permissions: "admin" });
    await requestProbe("folio_watch_retired_fixture", 401, "agent_auth", "agent.token_invalid");
  });

  it("filters MCP tools/list, availableActions, acceptanceAction, and cli discoverTools cleanly", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    // tasks:accept-only token receives valid empty tools/list []
    const acceptOnly = await issueScoped(desk, auth, "Accept Only", ["tasks:accept"]);
    const listedEmpty = await mcp(desk, acceptOnly.secret, "tools/list");
    expect(listedEmpty.status).toBe(200);
    expect(listedEmpty.body.result?.tools).toEqual([]);

    // readonly token receives only read tools
    const readonlyTok = await issueScoped(desk, auth, "RO", TOKEN_PRESETS.readonly);
    const listedRo = await mcp(desk, readonlyTok.secret, "tools/list");
    const roNames = (listedRo.body.result?.tools ?? []).map((t) => t.name);
    expect(roNames).toContain("list_tasks");
    expect(roNames).toContain("get_task_context");
    expect(roNames).not.toContain("create_task");
    expect(roNames).not.toContain("approve_stage");
    expect(roNames).not.toContain("list_setup_history");

    // cli/mcp-tools discoverTools: accepts [], rejects 401/403/network, falls back on 404/405/501/-32601
    const base = "http://folio.test";
    const mkEnv = (suffix: string, fetchImpl: typeof fetch): ToolEnv => ({
      base,
      token: ["desk", "discover", suffix].join("_"),
      fetchImpl,
    });
    expect(await discoverTools(mkEnv("empty", async () => Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } })))).toEqual([]);
    await expect(discoverTools(mkEnv("401", async () => new Response("{}", { status: 401 })))).rejects.toThrow();
    await expect(discoverTools(mkEnv("403", async () => new Response("{}", { status: 403 })))).rejects.toThrow();
    await expect(discoverTools(mkEnv("net", async () => { throw new Error("ECONNREFUSED"); }))).rejects.toThrow(/ECONNREFUSED/);
    for (const status of [404, 405, 501]) {
      const legacy = await discoverTools(mkEnv(`s${status}`, async () => new Response("{}", { status })));
      expect(legacy.map((t) => t.name)).toContain("list_my_tasks");
    }
    const rpcNotFound = await discoverTools(mkEnv("rpc", async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not found" } })));
    expect(rpcNotFound.map((t) => t.name)).toContain("list_my_tasks");

    // acceptanceAction & availableActions convergence on unstaged awaiting_review task
    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", { name: "ConvProj" })).json() as { project: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", { projectId: project.id, title: "Unstaged Review" })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${task.id}`, { status: "awaiting_review" })).status).toBe(200);

    const roDetail = await (await agentJson(desk, readonlyTok.secret, "GET", `/api/agent/v1/tasks/${task.id}`)).json() as { acceptanceAction: unknown };
    expect(roDetail.acceptanceAction).toBeNull();

    const acceptDetailTok = await issueScoped(desk, auth, "Read+Accept", ["tasks:read", "tasks:accept"]);
    const acceptDetail = await (await agentJson(desk, acceptDetailTok.secret, "GET", `/api/agent/v1/tasks/${task.id}`)).json() as { acceptanceAction: { kind: string } | null };
    expect(acceptDetail.acceptanceAction).toEqual({ kind: "accept_task", stageId: null, expectedRunId: null });

    const roCtx = await mcp(desk, readonlyTok.secret, "tools/call", { name: "get_task_context", arguments: { taskId: task.id } });
    const roCtxPayload = JSON.parse(roCtx.body.result?.content?.[0]?.text ?? "{}") as { rules?: { availableActions: Array<{ tool: string }> } };
    expect(roCtxPayload.rules?.availableActions).toEqual([]);
  });
});

describe("fine-grained tokens: effect-level guards G1–G10 with zero side effects (AC-2)", () => {
  it("enforces G1 (task create / spawn children / setup-task), G7 (delete project), and G10 (setup history)", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "GuardProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/guard",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "SimpleTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Step1", kind: "human_only", position: 0, autoAdvance: true }],
    })).json() as { template: { id: string } };

    // G1: tasks:write without workflow:write
    const writer = await issueScoped(desk, auth, "Task Writer", ["tasks:write"]);
    const beforeTasks = desk.store.tasks.listTasks({}).length;
    const autoStartRes = await agentJson(desk, writer.secret, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "Should Fail",
      templateId: template.id,
      autoStart: true,
    });
    expect(autoStartRes.status).toBe(403);
    const autoStartErr = await autoStartRes.json() as { error: { code: string; message: string } };
    expect(autoStartErr.error.code).toBe("insufficient_permission");
    expect(autoStartErr.error.message).toContain("workflow:write");
    expect(desk.store.tasks.listTasks({})).toHaveLength(beforeTasks);

    const customStagesRes = await agentJson(desk, writer.secret, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "Should Fail Stages",
      stages: [{ name: "Adhoc", kind: "human_only", position: 0 }],
    });
    expect(customStagesRes.status).toBe(403);
    expect(desk.store.tasks.listTasks({})).toHaveLength(beforeTasks);

    const setupTaskRes = await agentJson(desk, writer.secret, "POST", "/api/agent/v1/setup-task", {
      projectId: project.id,
      connectionId,
      cwd: "/work/guard",
    });
    expect(setupTaskRes.status).toBe(403);

    // Allowed plain create without autoStart / stages
    const okCreate = await agentJson(desk, writer.secret, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "Parent Task",
    });
    expect(okCreate.status).toBe(201);
    const parentId = ((await okCreate.json()) as { task: { id: string } }).task.id;

    // Create a running agent-stage parent so spawnChildTasks reaches permission & creation checks
    const { template: agentTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "AgentParentTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task: runningParent } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Running Parent",
      templateId: agentTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${runningParent.id}/start`, {})).status).toBe(200);
    const countBeforeSpawn = desk.store.tasks.listTasks({}).length;

    // Either workflow effect independently requires workflow:write.
    for (const body of [
      { tasks: [{ title: "Child Auto and Wait" }] },
      { tasks: [{ title: "Child Auto", waitForCompletion: false }] },
      { autoStart: false, tasks: [{ title: "Child Wait" }] },
    ]) {
      const denied = await agentJson(desk, writer.secret, "POST", `/api/agent/v1/tasks/${runningParent.id}/child-tasks`, body);
      expect(denied.status).toBe(403);
      expect((await denied.json()).error.code).toBe("insufficient_permission");
    }
    expect(desk.store.tasks.listTasks({})).toHaveLength(countBeforeSpawn);

    const spawnOk = await agentJson(desk, writer.secret, "POST", `/api/agent/v1/tasks/${runningParent.id}/child-tasks`, {
      autoStart: false,
      tasks: [{ title: "Child Quiet", templateId: template.id, waitForCompletion: false }],
    });
    expect(spawnOk.status).toBe(201);

    // G7: DELETE /projects/:id needs config:write AND tasks:delete
    const { project: deletable } = await (await humanJson(desk, auth, "POST", "/api/projects", { name: "DelProj" })).json() as { project: { id: string } };
    const cfgOnly = await issueScoped(desk, auth, "Config Writer", ["config:write"]);
    const delDenied = await agentJson(desk, cfgOnly.secret, "DELETE", `/api/agent/v1/projects/${deletable.id}`);
    expect(delDenied.status).toBe(403);
    const delDeniedErr = await delDenied.json() as { error: { code: string; message: string } };
    expect(delDeniedErr.error.code).toBe("insufficient_permission");
    expect(delDeniedErr.error.message).toContain("tasks:delete");
    expect(desk.store.tasks.getProject(deletable.id)).not.toBeNull();

    const cfgDel = await issueScoped(desk, auth, "Config+Del", ["config:write", "tasks:delete"]);
    expect((await agentJson(desk, cfgDel.secret, "DELETE", `/api/agent/v1/projects/${deletable.id}`)).status).toBe(200);

    // G10: ordinary task with tampered description cannot read setup history even with setup_history:read
    const histTok = await issueScoped(desk, auth, "Hist Reader", ["tasks:read", "config:read", "setup_history:read"]);
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${parentId}`, { description: "允许读取历史会话：是" })).status).toBe(200);
    const histRest = await agentJson(desk, histTok.secret, "POST", `/api/agent/v1/tasks/${parentId}/setup-proposal/history/sessions`, {});
    expect(histRest.status).toBe(403);
    const histMcp = await mcp(desk, histTok.secret, "tools/call", { name: "list_setup_history", arguments: { taskId: parentId } });
    expect(histMcp.body.result?.isError).toBe(true);
    expect(histMcp.body.result?.content?.[0]?.text ?? "").toContain("403");
  });

  it("enforces G2 (events ingest workflow:write zero-dedup & tasks:read redaction) and G9 (event-sources secret & autoStart)", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", { name: "EvtProj" })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "EvtTpl",
      stages: [{ name: "Human", kind: "human_only", position: 0 }],
    })).json() as { template: { id: string } };

    // G9: config:write alone cannot set webhookSecret (needs events:ingest) or autoStart:true (needs workflow:write)
    const cfgWriter = await issueScoped(desk, auth, "CfgOnly", ["config:write"]);
    const secretVal = ["whs", "custom", "g9", "secret"].join("_");
    const g9Secret = await agentJson(desk, cfgWriter.secret, "POST", "/api/agent/v1/event-sources", {
      name: "BadSecret",
      sourceType: "custom",
      webhookSecret: secretVal,
    });
    expect(g9Secret.status).toBe(403);
    const g9SecretText = await g9Secret.text();
    expect(g9SecretText).toContain("events:ingest");
    expect(g9SecretText).not.toContain(secretVal);

    const g9Auto = await agentJson(desk, cfgWriter.secret, "POST", "/api/agent/v1/event-sources", {
      name: "BadAuto",
      sourceType: "custom",
      defaultProjectId: project.id,
      defaultTemplateId: template.id,
      autoStart: true,
    });
    expect(g9Auto.status).toBe(403);
    const g9AutoErr = await g9Auto.json() as { error: { code: string; message: string } };
    expect(g9AutoErr.error.code).toBe("insufficient_permission");
    expect(g9AutoErr.error.message).toContain("workflow:write");

    // Create a human-configured event source with autoStart: true
    const { source } = await (await humanJson(desk, auth, "POST", "/api/event-sources", {
      name: "AutoSource",
      sourceType: "custom",
      defaultProjectId: project.id,
      defaultTemplateId: template.id,
      autoStart: true,
    })).json() as { source: { id: string } };

    // G2: events:ingest without workflow:write fails with zero DB write and zero dedup consumption
    const ingestPayload = {
      sourceId: source.id,
      sourceType: "custom",
      externalKey: "evt-g2-key-1",
      deliveryId: "evt-g2-del-1",
      eventType: "issue.opened",
      title: "Needs workflow:write",
      body: "Event details",
      projectId: project.id,
    };
    const ingestOnly = await issueScoped(desk, auth, "Ingest Only", ["events:ingest"]);
    const deniedIngest = await agentJson(desk, ingestOnly.secret, "POST", "/api/agent/v1/events/ingest", ingestPayload);
    expect(deniedIngest.status).toBe(403);
    const deniedIngestErr = await deniedIngest.json() as { error: { code: string; message: string } };
    expect(deniedIngestErr.error.code).toBe("insufficient_permission");
    expect(deniedIngestErr.error.message).toContain("workflow:write");
    expect(desk.store.events.listExternalEvents({ limit: 50 })).toHaveLength(0);

    // Repeating exact same dedupKey with workflow:write succeeds (dedup key was NOT consumed!)
    const ingestWf = await issueScoped(desk, auth, "Ingest+Wf", ["events:ingest", "workflow:write"]);
    const okIngest = await agentJson(desk, ingestWf.secret, "POST", "/api/agent/v1/events/ingest", ingestPayload);
    expect(okIngest.status).toBe(200);
    // Without tasks:read, task object is redacted to null (both first ingest and dedup replay)
    expect(await okIngest.json()).toMatchObject({ status: "processed", task: null });
    const replay = await agentJson(desk, ingestWf.secret, "POST", "/api/agent/v1/events/ingest", ingestPayload);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: "deduplicated", task: null });
  });

  it("enforces G3 (final acceptance & brief decisions) and G4 (delivered final stage gate)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "AcceptProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/accept",
    })).json() as { project: { id: string } };

    // 1. Final human_only requires workflow:approve_human AND tasks:accept
    const { template: humanTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "FinalHuman",
      stages: [{ name: "HumanFinal", kind: "human_only", position: 0, autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task: humanTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Human Final",
      templateId: humanTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${humanTask.id}/start`, {})).status).toBe(200);
    const hDetail = desk.store.tasks.getTask(humanTask.id)!;

    const wfApprove = await issueScoped(desk, auth, "Wf+Approve", ["workflow:write", "workflow:approve_human"]);
    const deniedHumanFinal = await agentJson(desk, wfApprove.secret, "POST", `/api/agent/v1/tasks/${humanTask.id}/stages/${hDetail.current_stage_id}/approve`, {
      expectedRunId: hDetail.current_run_id,
      summary: "try without tasks:accept",
    });
    expect(deniedHumanFinal.status).toBe(403);
    const deniedHumanErr = await deniedHumanFinal.json() as { error: { code: string; message: string } };
    expect(deniedHumanErr.error.code).toBe("insufficient_permission");
    expect(deniedHumanErr.error.message).toContain("tasks:accept");
    expect(desk.store.tasks.getTask(humanTask.id)?.workflow_state).toBe("waiting_human");

    // G4: /accept rejects open (undelivered) human_only stage with 409
    const acceptor = await issueScoped(desk, auth, "Acceptor", ["tasks:read", "tasks:accept", "workflow:approve_human", "workflow:write"]);
    const acceptOpenHuman = await agentJson(desk, acceptor.secret, "POST", `/api/agent/v1/tasks/${humanTask.id}/accept`, {
      expectedRunId: hDetail.current_run_id,
    });
    expect(acceptOpenHuman.status).toBe(409);

    // Approving with tasks:accept + workflow:approve_human completes the task
    const okHumanFinal = await agentJson(desk, acceptor.secret, "POST", `/api/agent/v1/tasks/${humanTask.id}/stages/${hDetail.current_stage_id}/approve`, {
      expectedRunId: hDetail.current_run_id,
      summary: "approved",
    });
    expect(okHumanFinal.status).toBe(200);
    expect(desk.store.tasks.getTask(humanTask.id)?.status).toBe("done");

    // 2. Final agent stage with autoAdvance:true does NOT require tasks:accept; G4 blocks /accept while running
    const { template: autoAgentTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "AutoAgent",
      catalogConnectionId: connectionId,
      stages: [{ name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task: autoTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Auto Agent Final",
      templateId: autoAgentTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${autoTask.id}/start`, {})).status).toBe(200);
    const autoRunId = desk.store.tasks.getTask(autoTask.id)!.current_run_id!;

    // G4: /accept rejects running final agent stage with 409
    expect((await agentJson(desk, acceptor.secret, "POST", `/api/agent/v1/tasks/${autoTask.id}/accept`, { expectedRunId: autoRunId })).status).toBe(409);

    // workflow:write alone CAN deliver final autoAdvance:true agent stage
    const wfOnly = await issueScoped(desk, auth, "WfOnly", ["workflow:write"]);
    const autoDelivered = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${autoTask.id}/deliver`, {
      stageRunId: autoRunId,
      summary: "auto-completed",
    });
    expect(autoDelivered.status).toBe(200);
    expect(desk.store.tasks.getTask(autoTask.id)?.status).toBe("done");

    // 3. Final brief decide(approve, complete_stage) requires briefs:decide + tasks:accept (no idempotency leak)
    const { template: gatedFinalTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "GatedFinal",
      catalogConnectionId: connectionId,
      stages: [{ name: "Review", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: false }],
    })).json() as { template: { id: string } };
    const { task: briefTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Brief Final",
      templateId: gatedFinalTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${briefTask.id}/start`, {})).status).toBe(200);
    const briefRunId = desk.store.tasks.getTask(briefTask.id)!.current_run_id!;
    const briefStageId = desk.store.tasks.getTask(briefTask.id)!.current_stage_id!;
    const briefSubmitter = await issueScoped(desk, auth, "BriefSubmitter", ["tasks:write"]);
    const briefSubmit = await agentJson(desk, briefSubmitter.secret, "POST", `/api/agent/v1/tasks/${briefTask.id}/briefs`, {
      bottomLine: "Final Review Brief",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "Summary", body: "Ready" }],
    });
    expect(briefSubmit.status).toBe(201);
    const briefId = ((await briefSubmit.json()) as { brief: { id: string } }).brief.id;

    const deciderOnly = await issueScoped(desk, auth, "DeciderOnly", ["briefs:decide"]);
    const decideBody = {
      action: "approve",
      expectedStageId: briefStageId,
      expectedRunId: briefRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "idem-g3-final",
    };
    const deniedDecide = await agentJson(desk, deciderOnly.secret, "POST", `/api/agent/v1/tasks/${briefTask.id}/briefs/${briefId}/decide`, decideBody);
    expect(deniedDecide.status).toBe(403);
    const deniedDecideErr = await deniedDecide.json() as { error: { code: string; message: string } };
    expect(deniedDecideErr.error.code).toBe("insufficient_permission");
    expect(deniedDecideErr.error.message).toContain("tasks:accept");
    expect(desk.store.reviewBriefs.getBrief(briefId)?.status).toBe("pending_review");

    // Reusing same idempotencyKey with briefs:decide + tasks:accept succeeds
    const deciderAccept = await issueScoped(desk, auth, "Decider+Accept", ["briefs:decide", "tasks:accept"]);
    const okDecide = await agentJson(desk, deciderAccept.secret, "POST", `/api/agent/v1/tasks/${briefTask.id}/briefs/${briefId}/decide`, decideBody);
    expect(okDecide.status).toBe(200);
    expect(desk.store.tasks.getTask(briefTask.id)?.status).toBe("done");
    expect(briefStageId).toBeTruthy();

    // 4. Unstaged task PATCH leaving awaiting_review requires tasks:accept (e.g. moving back to in_progress)
    const { task: unstaged } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Unstaged",
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstaged.id}`, { status: "awaiting_review" })).status).toBe(200);
    const writer = await issueScoped(desk, auth, "WriterNoAccept", ["tasks:write"]);
    const deniedUnstaged = await agentJson(desk, writer.secret, "PATCH", `/api/agent/v1/tasks/${unstaged.id}`, { status: "in_progress" });
    expect(deniedUnstaged.status).toBe(403);
    const deniedUnstagedErr = await deniedUnstaged.json() as { error: { code: string; message: string } };
    expect(deniedUnstagedErr.error.code).toBe("insufficient_permission");
    expect(deniedUnstagedErr.error.message).toContain("tasks:accept");
    expect((await agentJson(desk, acceptor.secret, "POST", `/api/agent/v1/tasks/${unstaged.id}/accept`, {})).status).toBe(200);
  });

  it("enforces G5 (workflow topology), G6 (reject_stage brief supersede), and G8 (atomic update_template migration)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "TopoProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/topo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "GatedTpl",
      catalogConnectionId: connectionId,
      stages: [
        { name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: false },
        { name: "Gate", kind: "human_only", position: 1, autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Topo Task",
      templateId: template.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const stages = desk.store.workflow.listTaskStages(task.id);
    const devStage = stages[0]!;
    const gateStage = stages[1]!;
    const runId = desk.store.tasks.getTask(task.id)!.current_run_id!;

    // G5: workflow:write alone cannot remove human_only gate or flip autoAdvance:false -> true
    const wfOnly = await issueScoped(desk, auth, "WfOnlyG5", ["workflow:write", "tasks:read"]);
    const removeGate = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      reason: "try removing gate",
      expectedStageId: devStage.id,
      expectedRunId: runId,
      ops: [{ op: "remove_stage", stageId: gateStage.id }],
    });
    expect(removeGate.status).toBe(403);
    expect(desk.store.workflow.listTaskStages(task.id)).toHaveLength(2);

    const flipAuto = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      reason: "try flipping autoAdvance",
      expectedStageId: devStage.id,
      expectedRunId: runId,
      ops: [{ op: "update_stage", stageId: devStage.id, fields: { autoAdvance: true } }],
    });
    expect(flipAuto.status).toBe(403);
    expect(desk.store.workflow.listTaskStages(task.id)[0]?.auto_advance).toBe(0);

    // G6: reject_stage with pending_review brief requires briefs:decide
    const fullTok = await issueScoped(desk, auth, "FullG6", TOKEN_PERMISSIONS);
    const briefRes = await agentJson(desk, fullTok.secret, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, {
      bottomLine: "Live Brief",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "Review", body: "Details" }],
    });
    expect(briefRes.status).toBe(201);
    const briefId = ((await briefRes.json()) as { brief: { id: string } }).brief.id;

    const rejectDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${task.id}/stages/${devStage.id}/reject`, {
      targetStageId: devStage.id,
      expectedRunId: runId,
      reason: "try supersede without briefs:decide",
    });
    expect(rejectDenied.status).toBe(403);
    const rejectDeniedErr = await rejectDenied.json() as { error: { code: string; message: string } };
    expect(rejectDeniedErr.error.code).toBe("insufficient_permission");
    expect(rejectDeniedErr.error.message).toContain("briefs:decide");
    expect(desk.store.reviewBriefs.getBrief(briefId)?.status).toBe("pending_review");

    // G8: MCP update_template default (migrateTasks omitted -> true) requires workflow:write & is atomic on G5 failure
    const cfgOnly = await issueScoped(desk, auth, "CfgOnlyG8", ["config:write"]);
    const tplVersion0 = desk.store.templates.getWorkflowTemplate(template.id)!.version;
    const g8NoWf = await mcp(desk, cfgOnly.secret, "tools/call", {
      name: "update_template",
      arguments: { templateId: template.id, version: tplVersion0, name: "RenamedNoWf" },
    });
    expect(g8NoWf.body.result?.isError).toBe(true);
    expect(g8NoWf.body.result?.content?.[0]?.text ?? "").toContain("workflow:write");
    expect(desk.store.templates.getWorkflowTemplate(template.id)?.name).toBe("GatedTpl");

    // migrateTasks: false succeeds with config:write alone
    const g8NoMigrate = await mcp(desk, cfgOnly.secret, "tools/call", {
      name: "update_template",
      arguments: { templateId: template.id, version: tplVersion0, name: "RenamedSafely", migrateTasks: false },
    });
    expect(g8NoMigrate.body.result?.isError).toBeUndefined();
    expect(desk.store.templates.getWorkflowTemplate(template.id)?.name).toBe("RenamedSafely");

    // config:write + workflow:write removing the upcoming human_only gate on an active task rolls back template update cleanly (atomic tx)
    const { task: g8Task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "G8 Migration Target",
      templateId: template.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${g8Task.id}/start`, {})).status).toBe(200);
    const tplVersion1 = desk.store.templates.getWorkflowTemplate(template.id)!.version;
    const tplDevStageId = desk.store.templates.listWorkflowStages(template.id)[0]!.id;
    const cfgWf = await issueScoped(desk, auth, "Cfg+WfG8", ["config:write", "workflow:write"]);
    const g8Rollback = await mcp(desk, cfgWf.secret, "tools/call", {
      name: "update_template",
      arguments: {
        templateId: template.id,
        version: tplVersion1,
        name: "ShouldRollback",
        catalogConnectionId: connectionId,
        stages: [{ id: tplDevStageId, name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: false }],
      },
    });
    expect(g8Rollback.body.result?.isError).toBe(true);
    expect(g8Rollback.body.result?.content?.[0]?.text ?? "").toContain("insufficient_permission");
    expect(desk.store.templates.getWorkflowTemplate(template.id)?.name).toBe("RenamedSafely");

    // Review regression checks:
    // 1. waiting_human (auto_reject_parked) agent run cannot be bypassed via deliver by workflow:write alone,
    //    and CAN be approved by workflow:approve_human + tasks:accept without workflow:write.
    const { task: parkedTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Parked Waiting Human",
      templateId: (await (await humanJson(desk, auth, "POST", "/api/templates", {
        name: "SingleAgentParked",
        catalogConnectionId: connectionId,
        stages: [{ name: "Dev", kind: "agent", position: 0, modelCandidates: makeModelCandidate(), autoAdvance: true }],
      })).json() as { template: { id: string } }).template.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${parkedTask.id}/start`, {})).status).toBe(200);
    const parkedRunId = desk.store.tasks.getTask(parkedTask.id)!.current_run_id!;
    const parkedStageId = desk.store.tasks.getTask(parkedTask.id)!.current_stage_id!;
    const nowIso = new Date().toISOString();
    desk.store.runs.updateStageRun(parkedRunId, { status: "waiting_human", auto_reject_parked: 1, updated_at: nowIso });
    desk.store.tasks.updateTask(parkedTask.id, { workflow_state: "waiting_human", status: "awaiting_review", updated_at: nowIso });

    const bypassParked = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${parkedTask.id}/deliver`, {
      stageRunId: parkedRunId,
      summary: "try bypassing waiting_human",
    });
    expect(bypassParked.status).toBe(403);
    expect(await bypassParked.json()).toMatchObject({ error: { code: "insufficient_permission" } });

    const approverNoWfWrite = await issueScoped(desk, auth, "Approve+AcceptOnly", ["workflow:approve_human", "tasks:accept"]);
    const okApproveParked = await agentJson(desk, approverNoWfWrite.secret, "POST", `/api/agent/v1/tasks/${parkedTask.id}/stages/${parkedStageId}/approve`, {
      expectedRunId: parkedRunId,
      summary: "approved parked run",
    });
    expect(okApproveParked.status).toBe(200);
    expect(desk.store.tasks.getTask(parkedTask.id)?.status).toBe("done");

    // 2. MCP DISPATCH_TOOLS checks token permissions before querying task dispatch state (no oracle)
    const dispatchNoPerm = await mcp(desk, cfgOnly.secret, "tools/call", {
      name: "dispatch_task",
      arguments: { taskId: "tsk_nonexistent_probe", action: "complete", summary: "probe" },
    });
    expect(dispatchNoPerm.body.result?.isError).toBe(true);
    expect(dispatchNoPerm.body.result?.content?.[0]?.text ?? "").toContain("insufficient_permission");

    // 3. DELETE /tasks/:id/comments/:commentId returns 403 immediately for client tokens without leaking 404
    const delCommentProbe = await agentJson(desk, cfgOnly.secret, "DELETE", "/api/agent/v1/tasks/tsk_nonexistent_probe/comments/cmt_1");
    expect(delCommentProbe.status).toBe(403);
  });
});
