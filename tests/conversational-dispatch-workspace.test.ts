import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT } from "@shared/conversational-dispatch-prompt.js";
import { registerDaemonAccess, type DaemonControlAccess, type DaemonWorkspaceEntry } from "../server/paseo/daemon-registry.js";
import { openLiveSession } from "../server/paseo/official.js";
import { createHostWorkspace } from "../server/paseo/workspace-ops.js";
import { authed, boot, cleanup, FakeSession, login } from "./helpers.js";

type BootedDesk = Awaited<ReturnType<typeof boot>>;

function post(app: BootedDesk["app"], auth: { cookie: string; csrf: string }, pathname: string, body: unknown) {
  return app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
}

const opened: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (item) await item.close();
  }
});

async function issueAdminToken(desk: BootedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const res = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "Test Admin" }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

describe("connections.default_chat_cwd, conversational dispatch prompt config, and workspace injection", () => {
  it("supports defaultChatCwd CRUD, validates strictly, rejects Webhook, and preserves endpoint_generation & proxy opt-in", async () => {
    const session = new FakeSession();
    const desk = await boot({ session, demo: false });
    opened.push({ close: async () => { await desk.close(); await cleanup(desk.root); } });
    const auth = await login(desk.app, desk.passphrase);
    const adminToken = await issueAdminToken(desk, auth);

    // Create Paseo connection with initial defaultChatCwd
    const createdRes = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Mac Host",
        url: "ws://127.0.0.1:6767/ws",
        defaultChatCwd: "  /Users/dev/paseo-scratch  ",
      }),
    }));
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { connection: { id: string; defaultChatCwd: string } };
    expect(created.connection.defaultChatCwd).toBe("/Users/dev/paseo-scratch");
    const connId = created.connection.id;

    // Seed proxy opt-in, observation, and model catalog to prove editing defaultChatCwd is non-retarget
    desk.store.connections.updateConnection(connId, { allow_human_permission_proxy: 1, updated_at: new Date().toISOString() });
    const seq = desk.store.connections.reserveModelCatalogFetch(connId, 0)!;
    desk.store.connections.saveModelCatalog({
      connectionId: connId,
      endpointGeneration: 0,
      seq,
      providers: [{ id: "claude", label: "Claude", enabled: true, status: "ready", modes: [], models: [{ id: "sonnet", label: "Sonnet" }] }],
      fetchedAt: new Date().toISOString(),
    });
    const beforeRow = desk.store.connections.getConnection(connId)!;
    expect(beforeRow.endpoint_generation).toBe(0);
    expect(beforeRow.allow_human_permission_proxy).toBe(1);

    // Update defaultChatCwd
    const patchRes = await desk.app.request(`http://localhost/api/connections/${connId}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ defaultChatCwd: "/Users/dev/scratch-2" }),
    }));
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { connection: { defaultChatCwd: string } }).connection.defaultChatCwd).toBe("/Users/dev/scratch-2");
    const afterRow = desk.store.connections.getConnection(connId)!;
    expect(afterRow.endpoint_generation).toBe(0);
    expect(afterRow.allow_human_permission_proxy).toBe(1);
    expect(desk.store.connections.getModelCatalog(connId)).not.toBeNull();

    // Verify human REST, agent REST (full + summary), and MCP list_connections all agree
    const agentSummaryRes = await desk.app.request("http://localhost/api/agent/v1/connections?summary=true", {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(agentSummaryRes.status).toBe(200);
    const agentSummary = (await agentSummaryRes.json()) as { connections: Array<{ id: string; defaultChatCwd: string }> };
    expect(agentSummary.connections.find((item) => item.id === connId)?.defaultChatCwd).toBe("/Users/dev/scratch-2");

    const mcpRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_connections", arguments: { summary: true } },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
    const mcpParsed = JSON.parse(mcpBody.result.content[0]!.text) as { connections: Array<{ id: string; defaultChatCwd: string }> };
    expect(mcpParsed.connections.find((item) => item.id === connId)?.defaultChatCwd).toBe("/Users/dev/scratch-2");

    // Reject control chars, over-2000 chars, and non-string
    for (const bad of ["bad\npath", "x".repeat(2001), 123]) {
      const badRes = await desk.app.request(`http://localhost/api/connections/${connId}`, authed(auth, {
        method: "PATCH",
        body: JSON.stringify({ defaultChatCwd: bad }),
      }));
      expect(badRes.status).toBe(400);
    }

    // Clear with null
    const clearRes = await desk.app.request(`http://localhost/api/connections/${connId}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ defaultChatCwd: null }),
    }));
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { connection: { defaultChatCwd: string } }).connection.defaultChatCwd).toBe("");

    // Webhook rejects defaultChatCwd on POST and PATCH, and always returns ""
    const whBadPost = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        driverType: "webhook",
        name: "Hook",
        url: "https://example.com/hook",
        defaultChatCwd: "/tmp",
      }),
    }));
    expect(whBadPost.status).toBe(400);
    expect(((await whBadPost.json()) as { error: { code: string } }).error.code).toBe("unsupported_driver_capability");

    const whCreate = await desk.app.request("http://localhost/api/connections", authed(auth, {
      method: "POST",
      body: JSON.stringify({ driverType: "webhook", name: "Hook", url: "https://example.com/hook" }),
    }));
    expect(whCreate.status).toBe(201);
    const whCreated = (await whCreate.json()) as { connection: { id: string; defaultChatCwd: string } };
    expect(whCreated.connection.defaultChatCwd).toBe("");

    const whBadPatch = await desk.app.request(`http://localhost/api/connections/${whCreated.connection.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ configGeneration: 1, defaultChatCwd: "/tmp" }),
    }));
    expect(whBadPatch.status).toBe(400);
    expect(((await whBadPatch.json()) as { error: { code: string } }).error.code).toBe("unsupported_driver_capability");
  });

  it("controls conversational systemPrompt injection, rejects client prompt fields, resolves fallback provider, and reports A7 outcome", async () => {
    const session = new FakeSession();
    session.serverId = "srv_mac_1";
    const createCalls: Array<Parameters<DaemonControlAccess["createWorkspace"]>[0]> = [];
    const access = {
      getServerInfoFeatures: () => ({
        unarchiveAgent: false, uploadedImageAttachments: false, agentConfigApply: false, providerSwitching: false,
        nonAgentMessageQueue: false, timelineRewindOperations: false, providerSubagents: false, workspaceArchiveWarnings: false,
        workspaceArchiveUndo: false, workspaceRecovery: false, agentForkContext: false, dictation: false, realtimeVoice: false,
        workspaceTerminals: false,
      }),
      createWorkspace: async (input: Parameters<DaemonControlAccess["createWorkspace"]>[0]) => {
        createCalls.push(input);
        const ws: DaemonWorkspaceEntry = {
          id: `ws_${createCalls.length}`,
          name: "Scratch",
          title: "Scratch",
          workspaceDirectory: input.source.kind === "directory"
            ? input.source.path
            : input.source.kind === "worktree"
              ? input.source.cwd
              : "/tmp",
          workspaceKind: input.source.kind,
          status: "done",
        } as unknown as DaemonWorkspaceEntry;
        return {
          workspace: ws,
          agent: { id: `agt_${createCalls.length}`, provider: input.agent?.provider ?? "claude", cwd: input.agent?.cwd ?? "/tmp", workspaceId: ws.id, status: "running" },
          error: null,
        } as unknown as Awaited<ReturnType<DaemonControlAccess["createWorkspace"]>>;
      },
    } as unknown as DaemonControlAccess;
    registerDaemonAccess(session, access);

    const desk = await boot({ session, demo: false });
    opened.push({ close: async () => { await desk.close(); await cleanup(desk.root); } });
    const auth = await login(desk.app, desk.passphrase);
    const secretPassword = ["paseo", "secret", "998877"].join("-");
    const connRes = await post(desk.app, auth, "/api/connections", {
      name: "Mac",
      url: "ws://127.0.0.1:6767/ws",
      password: secretPassword,
      systemPrompt: "Host baseline instructions.",
      defaultChatCwd: "/Users/dev/paseo-scratch",
    });
    expect(connRes.status).toBe(201);
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    await post(desk.app, auth, `/api/connections/${connId}/watch`, {});

    // 1. Reject client-supplied systemPrompt / appendSystemPrompt / agent.config and invalid intakeMode
    for (const payload of [
      { clientRequestId: "r1", mode: "directory", cwd: "/Users/dev/paseo-scratch", systemPrompt: "evil" },
      { clientRequestId: "r2", mode: "directory", cwd: "/Users/dev/paseo-scratch", appendSystemPrompt: "evil" },
      { clientRequestId: "r3", mode: "directory", cwd: "/Users/dev/paseo-scratch", agent: { provider: "claude", systemPrompt: "evil" } },
      { clientRequestId: "r4", mode: "directory", cwd: "/Users/dev/paseo-scratch", agent: { provider: "claude", appendSystemPrompt: "evil" } },
      { clientRequestId: "r5", mode: "directory", cwd: "/Users/dev/paseo-scratch", agent: { provider: "claude", config: { systemPrompt: "evil" } } },
      { clientRequestId: "r6", mode: "directory", cwd: "/Users/dev/paseo-scratch", intakeMode: "" },
      { clientRequestId: "r7", mode: "directory", cwd: "/Users/dev/paseo-scratch", intakeMode: "custom" },
    ]) {
      const res = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
    }

    // 2. Omitting agent.provider with empty catalog returns explicit 400 (never 202 unknown)
    const noCatRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "no-cat",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: { initialPrompt: "hello world" },
    });
    expect(noCatRes.status).toBe(400);

    // Seed catalog with non-native provider first and native provider second -> A7 prefers native provider
    const seq = desk.store.connections.reserveModelCatalogFetch(connId, 0)!;
    desk.store.connections.saveModelCatalog({
      connectionId: connId,
      endpointGeneration: 0,
      seq,
      providers: [
        { id: "legacy_acp", label: "Legacy", enabled: true, status: "ready", modes: [], models: [{ id: "legacy-1", label: "Legacy 1", isDefault: true }] },
        { id: "claude", label: "Claude", enabled: true, status: "ready", modes: [{ id: "bypass", label: "Bypass", isUnattended: true }], models: [{ id: "sonnet", label: "Sonnet", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
      ],
      fetchedAt: new Date().toISOString(),
    });

    // 3. intakeMode = conversational_dispatch + enabled = true + omitted provider -> prefers native claude, injects systemPrompt, leaves initialPrompt untouched, zero secrets
    const rawUserPrompt = "How does SQLite WAL checkpointing work?";
    const convRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "conv-1",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: { initialPrompt: rawUserPrompt },
    });
    expect(convRes.status).toBe(200);
    const convBody = (await convRes.json()) as { status: string; conversationalPrompt?: string };
    expect(convBody.status).toBe("created");
    expect(convBody.conversationalPrompt).toBe("applied");
    const call1 = createCalls.at(-1)!;
    expect(call1.agent?.provider).toBe("claude");
    expect(call1.agent?.cwd).toBe("/Users/dev/paseo-scratch");
    expect(call1.agent?.initialPrompt).toBe(rawUserPrompt);
    expect(call1.agent?.systemPrompt).toContain("Host baseline instructions.");
    expect(call1.agent?.systemPrompt).toContain(BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT);
    expect(call1.agent?.systemPrompt).toContain(`connectionId: ${connId}`);
    expect(call1.agent?.systemPrompt).toContain("serverId: srv_mac_1");
    expect(call1.agent?.systemPrompt).not.toContain(secretPassword);
    expect(call1.agent?.systemPrompt).not.toContain("ws://127.0.0.1:6767");

    // 4. Custom conversationalPromptTemplate saved via PATCH /api/settings/dispatch overrides built-in template
    const getCfg = await desk.app.request("http://localhost/api/settings/dispatch", authed(auth, { method: "GET" }));
    const cfg = (await getCfg.json()) as { version: number; conversationalPromptTemplate: string };
    expect(cfg.conversationalPromptTemplate).toBe("");
    const patchCfg = await desk.app.request("http://localhost/api/settings/dispatch", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: cfg.version, conversationalPromptTemplate: "Custom conversational rule." }),
    }));
    expect(patchCfg.status).toBe(200);

    const convCustomRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "conv-custom",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: rawUserPrompt },
    });
    expect(convCustomRes.status).toBe(200);
    expect(createCalls.at(-1)?.agent?.systemPrompt).toContain("Custom conversational rule.");
    expect(createCalls.at(-1)?.agent?.systemPrompt).not.toContain(BUILTIN_CONVERSATIONAL_DISPATCH_PROMPT);

    // 5. Non-native provider skips systemPrompt injection without rewriting initialPrompt and returns unsupported_provider (A7)
    const nonNativeRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "conv-non-native",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: { provider: "legacy_acp", initialPrompt: rawUserPrompt },
    });
    expect(nonNativeRes.status).toBe(200);
    expect(((await nonNativeRes.json()) as { conversationalPrompt?: string }).conversationalPrompt).toBe("unsupported_provider");
    expect(createCalls.at(-1)?.agent?.systemPrompt).toBeUndefined();
    expect(createCalls.at(-1)?.agent?.initialPrompt).toBe(rawUserPrompt);

    // 6. intakeMode = plain omits conversational prompt
    const plainRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "plain-1",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "plain",
      agent: { provider: "claude", initialPrompt: rawUserPrompt },
    });
    expect(plainRes.status).toBe(200);
    expect(((await plainRes.json()) as { conversationalPrompt?: string }).conversationalPrompt).toBeUndefined();
    expect(createCalls.at(-1)?.agent?.systemPrompt).toBeUndefined();

    // 7. dispatch.config.enabled = false omits conversational prompt and reports disabled
    const disableCfg = await desk.app.request("http://localhost/api/settings/dispatch", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: cfg.version + 1, enabled: false }),
    }));
    expect(disableCfg.status).toBe(200);
    const disabledRes = await post(desk.app, auth, `/api/connections/${connId}/workspaces`, {
      clientRequestId: "conv-disabled",
      mode: "directory",
      cwd: "/Users/dev/paseo-scratch",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: rawUserPrompt },
    });
    expect(disabledRes.status).toBe(200);
    expect(((await disabledRes.json()) as { conversationalPrompt?: string }).conversationalPrompt).toBe("disabled");
    expect(createCalls.at(-1)?.agent?.systemPrompt).toBeUndefined();
  });

  it("resolves empty cwd and ~/.folio/tasks (~\\.folio\\tasks) via ensureDefaultTaskDirectory while preferring custom defaultChatCwd", async () => {
    const session = new FakeSession();
    session.serverId = "srv_zero_cfg";
    session.defaultTaskDirectoryPath = "/Users/dev/.folio/tasks";
    const createCalls: Array<Parameters<DaemonControlAccess["createWorkspace"]>[0]> = [];
    const access = {
      getServerInfoFeatures: () => ({
        unarchiveAgent: false, uploadedImageAttachments: false, agentConfigApply: false, providerSwitching: false,
        nonAgentMessageQueue: false, timelineRewindOperations: false, providerSubagents: false, workspaceArchiveWarnings: false,
        workspaceArchiveUndo: false, workspaceRecovery: false, agentForkContext: false, dictation: false, realtimeVoice: false,
        workspaceTerminals: false,
      }),
      createWorkspace: async (input: Parameters<DaemonControlAccess["createWorkspace"]>[0]) => {
        createCalls.push(input);
        const dir = input.source.kind === "directory"
          ? input.source.path
          : input.source.kind === "worktree"
            ? input.source.cwd
            : "/tmp";
        const ws: DaemonWorkspaceEntry = {
          id: `ws_zc_${createCalls.length}`,
          name: "Tasks",
          title: "Tasks",
          workspaceDirectory: dir,
          workspaceKind: input.source.kind,
          status: "done",
        } as unknown as DaemonWorkspaceEntry;
        return {
          workspace: ws,
          agent: { id: `agt_zc_${createCalls.length}`, provider: input.agent?.provider ?? "claude", cwd: input.agent?.cwd ?? dir, workspaceId: ws.id, status: "running" },
          error: null,
        } as unknown as Awaited<ReturnType<DaemonControlAccess["createWorkspace"]>>;
      },
    } as unknown as DaemonControlAccess;
    registerDaemonAccess(session, access);

    const desk = await boot({ session, demo: false });
    opened.push({ close: async () => { await desk.close(); await cleanup(desk.root); } });
    const auth = await login(desk.app, desk.passphrase);
    const connRes = await post(desk.app, auth, "/api/connections", { name: "ZeroCfg", url: "ws://127.0.0.1:6767/ws" });
    const connId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
    await post(desk.app, auth, `/api/connections/${connId}/watch`, {});

    const createWs = (body: Record<string, unknown>) =>
      post(desk.app, auth, `/api/connections/${connId}/workspaces`, body);

    // 1. POSIX alias ~/.folio/tasks resolves through ensureDefaultTaskDirectory
    const macRes = await createWs({
      clientRequestId: "zc-1",
      mode: "directory",
      cwd: "~/.folio/tasks",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: "Hello Mac" },
    });
    expect(macRes.status).toBe(200);
    expect(session.defaultTaskDirectoryCalls).toBe(1);
    expect(createCalls.at(-1)?.source).toEqual({ kind: "directory", path: "/Users/dev/.folio/tasks" });
    expect(createCalls.at(-1)?.agent?.cwd).toBe("/Users/dev/.folio/tasks");

    // 2. Windows alias ~\.folio\tasks resolves to Windows host path
    session.defaultTaskDirectoryPath = "C:\\Users\\dev\\.folio\\tasks";
    const winRes = await createWs({
      clientRequestId: "zc-2",
      mode: "directory",
      cwd: "~\\.folio\\tasks",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: "Hello Win" },
    });
    expect(winRes.status).toBe(200);
    expect(session.defaultTaskDirectoryCalls).toBe(2);
    expect(createCalls.at(-1)?.source).toEqual({ kind: "directory", path: "C:\\Users\\dev\\.folio\\tasks" });
    expect(createCalls.at(-1)?.agent?.cwd).toBe("C:\\Users\\dev\\.folio\\tasks");

    // 3. Omitted/empty cwd when defaultChatCwd is unset resolves via ensureDefaultTaskDirectory
    const emptyRes = await createWs({
      clientRequestId: "zc-3",
      mode: "directory",
      cwd: "",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: "Empty cwd" },
    });
    expect(emptyRes.status).toBe(200);
    expect(session.defaultTaskDirectoryCalls).toBe(3);
    expect(createCalls.at(-1)?.agent?.cwd).toBe("C:\\Users\\dev\\.folio\\tasks");

    // 4. Explicit host defaultChatCwd takes precedence when request cwd is empty
    const patchRes = await desk.app.request(`http://localhost/api/connections/${connId}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ defaultChatCwd: "/Users/dev/custom-chat" }),
    }));
    expect(patchRes.status).toBe(200);
    const customRes = await createWs({
      clientRequestId: "zc-4",
      mode: "directory",
      cwd: "",
      intakeMode: "conversational_dispatch",
      agent: { provider: "claude", initialPrompt: "Use host custom" },
    });
    expect(customRes.status).toBe(200);
    expect(session.defaultTaskDirectoryCalls).toBe(3);
    expect(createCalls.at(-1)?.source).toEqual({ kind: "directory", path: "/Users/dev/custom-chat" });
    expect(createCalls.at(-1)?.agent?.cwd).toBe("/Users/dev/custom-chat");

    // 5. Worktree mode with empty cwd is still rejected 400
    const badWt = await createWs({
      clientRequestId: "zc-5",
      mode: "worktree",
      cwd: "",
      agent: { provider: "claude", initialPrompt: "Needs repo" },
    });
    expect(badWt.status).toBe(400);

    // 6. When ensureDefaultTaskDirectory returns null on live host, fail closed 409 workspace_create_failed
    session.defaultTaskDirectoryPath = null;
    const nullRes = await createWs({
      clientRequestId: "zc-6",
      mode: "directory",
      cwd: "~/.folio/tasks",
      agent: { provider: "claude", initialPrompt: "Fail closed" },
    });
    expect(nullRes.status).toBe(409);
    expect(((await nullRes.json()) as { error: { code: string } }).error.code).toBe("workspace_create_failed");
  });

  it("A1: passes provider, cwd, and systemPrompt through real Paseo SDK DaemonClientCore.createWorkspace for directory and worktree", async () => {
    const inbound: Array<Record<string, unknown>> = [];
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (socket) => {
      socket.on("message", (data) => {
        const envelope = JSON.parse(String(data)) as Record<string, unknown>;
        if (envelope.type === "hello") {
          socket.send(JSON.stringify({
            type: "session",
            message: {
              type: "status",
              payload: {
                status: "server_info",
                protocolVersion: 1,
                serverId: "srv_real_sdk",
                features: { creationLifecycle: true },
              },
            },
          }));
          return;
        }
        if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
        const inner = envelope.message as Record<string, unknown>;
        inbound.push(inner);
        const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
        if (inner.type === "fetch_agents_request") {
          socket.send(JSON.stringify({
            type: "session",
            message: { type: "fetch_agents_response", payload: { requestId, entries: [], pageInfo: { hasMore: false, nextCursor: null } } },
          }));
          return;
        }
        if (inner.type === "workspace.create.request") {
          const payload = inner as { source?: { kind?: string; path?: string; cwd?: string }; idempotencyKey?: string };
          const dir = payload.source?.kind === "worktree" ? payload.source.cwd : payload.source?.path;
          const now = new Date().toISOString();
          socket.send(JSON.stringify({
            type: "session",
            message: {
              type: "workspace.create.response",
              payload: {
                requestId,
                setupTerminalId: null,
                workspace: {
                  id: `ws_sdk_${inbound.length}`,
                  projectId: null,
                  projectDisplayName: null,
                  projectRootPath: dir ?? "/tmp/sdk",
                  workspaceDirectory: dir ?? "/tmp/sdk",
                  projectKind: "directory",
                  workspaceKind: payload.source?.kind === "worktree" ? "worktree" : "directory",
                  name: "SDK Workspace",
                  title: "SDK Workspace",
                  status: "done",
                  activityAt: null,
                  gitRuntime: null,
                  githubRuntime: null,
                },
                agent: {
                  id: `agt_sdk_${inbound.length}`,
                  provider: "claude",
                  cwd: dir ?? "/tmp/sdk",
                  workspaceId: `ws_sdk_${inbound.length}`,
                  model: "sonnet",
                  status: "running",
                  createdAt: now,
                  updatedAt: now,
                  lastUserMessageAt: null,
                  capabilities: {
                    supportsStreaming: true,
                    supportsSessionPersistence: true,
                    supportsDynamicModes: false,
                    supportsMcpServers: true,
                    supportsReasoningStream: false,
                    supportsToolInvocations: true,
                  },
                  currentModeId: null,
                  availableModes: [],
                  pendingPermissions: [],
                  persistence: null,
                  title: "SDK Agent",
                },
                error: null,
              },
            },
          }));
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const live = openLiveSession({ url: `ws://127.0.0.1:${port}/ws`, clientId: "folio-sdk-test" });
    await live.connect();
    opened.push({
      close: async () => {
        await live.close().catch(() => {});
        wss.close();
        server.close();
      },
    });

    const fakeBridge = {
      captureChatSession: () => ({ session: live, isValid: () => true }),
      knownSecrets: () => [],
    } as unknown as Parameters<typeof createHostWorkspace>[0]["bridge"];

    // Directory source through real SDK
    const dirRes = await createHostWorkspace({
      bridge: fakeBridge,
      connectionId: "con_sdk",
      endpointGeneration: 0,
      clientRequestId: "sdk-dir-1",
      source: { kind: "directory", path: "/Users/dev/paseo-scratch" },
      agent: {
        provider: "claude/sonnet",
        initialPrompt: "Explain WAL mode",
        systemPrompt: "Conversational dispatch system prompt",
      },
      conversationalPrompt: "applied",
    });
    expect(dirRes.status).toBe(200);
    expect(dirRes.body.status).toBe("created");

    // Worktree source through real SDK
    const wtRes = await createHostWorkspace({
      bridge: fakeBridge,
      connectionId: "con_sdk",
      endpointGeneration: 0,
      clientRequestId: "sdk-wt-1",
      source: { kind: "worktree", cwd: "/Users/dev/folio", baseBranch: "main" },
      agent: {
        provider: "claude",
        model: "sonnet",
        initialPrompt: "Fix bug",
        systemPrompt: "Worktree conversational prompt",
      },
      conversationalPrompt: "applied",
    });
    expect(wtRes.status).toBe(200);
    expect(wtRes.body.status).toBe("created");

    const wsCreateMsgs = inbound.filter((msg) => msg.type === "workspace.create.request");
    expect(wsCreateMsgs).toHaveLength(2);
    const firstAgent = (wsCreateMsgs[0] as { agent?: { config?: Record<string, unknown> } }).agent?.config;
    expect(firstAgent).toMatchObject({
      provider: "claude",
      model: "sonnet",
      cwd: "/Users/dev/paseo-scratch",
      systemPrompt: "Conversational dispatch system prompt",
    });
    const secondAgent = (wsCreateMsgs[1] as { agent?: { config?: Record<string, unknown> } }).agent?.config;
    expect(secondAgent).toMatchObject({
      provider: "claude",
      model: "sonnet",
      cwd: "/Users/dev/folio",
      systemPrompt: "Worktree conversational prompt",
    });
  });
});
