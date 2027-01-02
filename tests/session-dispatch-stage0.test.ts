import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { registerDaemonAccess, type DaemonControlAccess, type DaemonWorkspaceEntry } from "../server/paseo/daemon-registry.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login } from "./helpers.js";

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

function makeLiveAgent(overrides: Partial<NormalizedAgent> = {}): NormalizedAgent {
  return {
    id: overrides.id ?? "agt_free_1",
    title: overrides.title ?? "Free chat session",
    provider: overrides.provider ?? "claude",
    model: overrides.model ?? "sonnet",
    cwd: overrides.cwd ?? "/Users/dev/paseo-scratch",
    status: overrides.status ?? "running",
    activeTurn: overrides.activeTurn ?? { turnId: "turn_1", startedAt: "2027-01-01T00:00:00.000Z" },
    pendingPermissions: overrides.pendingPermissions ?? [],
    attentionReason: null,
    requiresAttention: false,
    lastError: null,
    archivedAt: overrides.archivedAt ?? null,
    updatedAt: overrides.updatedAt ?? "2027-01-01T00:00:01.000Z",
    background: false,
    workspaceId: overrides.workspaceId ?? "ws_free_1",
    resumable: true,
    labels: overrides.labels ?? {},
    isWorktree: false,
  };
}

async function issueToken(desk: BootedDesk, auth: { cookie: string; csrf: string }, name: string, permissions?: string[]): Promise<string> {
  const res = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify(permissions ? { name, permissions } : { name }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

async function mcpCall(
  desk: BootedDesk,
  token: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ isError: boolean; parsed: Record<string, unknown> }> {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return {
    isError: body.result.isError === true,
    parsed: JSON.parse(body.result.content[0]!.text) as Record<string, unknown>,
  };
}

async function setupEnv(options?: { failLabelSync?: boolean; archiveOnDeliver?: boolean }) {
  const session = new FakeSession();
  session.serverId = "srv_stage0_test";
  session.catalog = {
    providers: [{ id: "claude", label: "Claude", enabled: true, status: "ready", modes: [], models: [{ id: "sonnet", label: "Sonnet", isDefault: true }] }],
    workspaces: [],
  };
  const labelUpdates: Array<{ agentId: string; labels: Record<string, string> }> = [];
  const origUpdateLabels = session.updateAgentLabels.bind(session);
  session.updateAgentLabels = async (agentId, labels) => {
    labelUpdates.push({ agentId, labels });
    if (options?.failLabelSync) throw new Error("label sync failed");
    return origUpdateLabels(agentId, labels);
  };
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  session.archiveAgent = async (agentId) => {
    archivedAgents.push(agentId);
    return { archivedAt: new Date().toISOString() };
  };
  session.archiveWorkspace = async (workspaceId) => {
    archivedWorkspaces.push(workspaceId);
    return { workspaceId, archivedAt: new Date().toISOString(), error: null };
  };

  const access = {
    getServerInfoFeatures: () => ({
      unarchiveAgent: false, uploadedImageAttachments: false, agentConfigApply: false, providerSwitching: false,
      nonAgentMessageQueue: false, timelineRewindOperations: false, providerSubagents: false, workspaceArchiveWarnings: false,
      workspaceArchiveUndo: false, workspaceRecovery: false, agentForkContext: false, dictation: false, realtimeVoice: false,
      workspaceTerminals: false,
    }),
    findWorkspace: async (workspaceId: string) => ({
      id: workspaceId,
      name: "Scratch",
      title: "Scratch",
      workspaceDirectory: "/Users/dev/paseo-scratch",
      workspaceKind: "directory",
      status: "done",
    }) as unknown as DaemonWorkspaceEntry,
    fetchAgent: async (agentId: string) => {
      const found = session.agents.find((a) => a.id === agentId);
      if (!found) return null;
      return {
        agent: {
          id: found.id,
          provider: found.provider,
          cwd: found.cwd,
          workspaceId: found.workspaceId ?? undefined,
          model: found.model,
          createdAt: found.updatedAt,
          updatedAt: found.updatedAt,
          lastUserMessageAt: null,
          status: found.status,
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
          title: found.title,
          labels: found.labels,
          archivedAt: found.archivedAt,
        },
        project: null,
      };
    },
    fetchAgentTimeline: async () => ({
      entries: [{ seq: 1, kind: "user", text: "Need feature X", timestamp: "2027-01-01T00:00:00.000Z" }],
      hasOlder: false,
      hasNewer: false,
      startCursor: { epoch: "e1", seq: 1 },
      endCursor: { epoch: "e1", seq: 1 },
    }),
    sendMessage: async () => ({ deliveryStatus: "queued" as const }),
  } as unknown as DaemonControlAccess;
  registerDaemonAccess(session, access);

  const desk = await boot({ session, demo: false });
  opened.push({ close: async () => { await desk.close(); await cleanup(desk.root); } });
  const auth = await login(desk.app, desk.passphrase);
  const connRes = await post(desk.app, auth, "/api/connections", { name: "Mac", url: "ws://127.0.0.1:6767/ws" });
  const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
  await post(desk.app, auth, `/api/connections/${connectionId}/watch`, {});
  const seq = desk.store.connections.reserveModelCatalogFetch(connectionId, 0)!;
  desk.store.connections.saveModelCatalog({
    connectionId,
    endpointGeneration: 0,
    seq,
    providers: [{ id: "claude", label: "Claude", enabled: true, status: "ready", modes: [], models: [{ id: "sonnet", label: "Sonnet", isDefault: true }] }],
    fetchedAt: new Date().toISOString(),
  });

  const tplRes = await post(desk.app, auth, "/api/templates", {
    name: "Engineering Flow",
    catalogConnectionId: connectionId,
    archiveAgentOnStageDeliver: options?.archiveOnDeliver ?? true,
    archiveWorkspaceOnWorkflowComplete: options?.archiveOnDeliver ?? true,
    stages: [
      {
        name: "Implement",
        position: 0,
        kind: "agent",
        connectionId,
        cwd: "/Users/dev/folio",
        isolateWorkspace: true,
        autoAdvance: true,
        promptTemplate: "Build it",
        modelCandidates: [{ provider: "claude/sonnet", modeId: null, thinkingOptionId: null }],
      },
    ],
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;

  const projRes = await post(desk.app, auth, "/api/projects", {
    name: "Folio App",
    defaultConnectionId: connectionId,
    defaultCwd: "/Users/dev/folio",
    defaultTemplateId: templateId,
    worktreeEnabled: true,
  });
  expect(projRes.status).toBe(201);
  const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;

  const directProjRes = await post(desk.app, auth, "/api/projects", {
    name: "Direct Ops",
    defaultConnectionId: connectionId,
    defaultCwd: "/Users/dev/ops",
    worktreeEnabled: false,
  });
  expect(directProjRes.status).toBe(201);
  const directProjectId = ((await directProjRes.json()) as { project: { id: string } }).project.id;

  const adminToken = await issueToken(desk, auth, "Admin");
  return { desk, auth, session, connectionId, templateId, projectId, directProjectId, adminToken, labelUpdates, archivedAgents, archivedWorkspaces };
}

describe("global get_dispatch_context and atomic dispatch_from_session (Stage 0)", () => {
  it("supports global get_dispatch_context with config:read only while keeping explicit taskId strict", async () => {
    const env = await setupEnv();
    const configReadOnly = await issueToken(env.desk, env.auth, "ConfigOnly", ["config:read"]);

    // REST global route succeeds with config:read only
    const restGlobal = await env.desk.app.request("http://localhost/api/agent/v1/dispatch/context", {
      headers: { authorization: `Bearer ${configReadOnly}` },
    });
    expect(restGlobal.status).toBe(200);
    const restBody = (await restGlobal.json()) as { projects: Array<{ id: string }>; connections: Array<{ id: string }> };
    expect(restBody.projects.some((p) => p.id === env.projectId)).toBe(true);
    expect(restBody.connections.some((c) => c.id === env.connectionId)).toBe(true);

    // MCP global call (omitted taskId, no stage headers) succeeds with config:read only
    const mcpGlobal = await mcpCall(env.desk, configReadOnly, "get_dispatch_context", {});
    expect(mcpGlobal.isError).toBe(false);
    expect(Array.isArray(mcpGlobal.parsed.projects)).toBe(true);

    // Explicit empty/null taskId is rejected 400 (never falls back to global mode)
    const emptyArg = await mcpCall(env.desk, configReadOnly, "get_dispatch_context", { taskId: "" });
    expect(emptyArg.isError).toBe(true);
    expect(emptyArg.parsed.status).toBe(400);

    // Explicit taskId with config:read only (missing tasks:read) is rejected 403
    const explicitDenied = await mcpCall(env.desk, configReadOnly, "get_dispatch_context", { taskId: "tsk_any" });
    expect(explicitDenied.isError).toBe(true);
    expect(explicitDenied.parsed.status).toBe(403);
  });

  it("mounts running free session as Stage 0 (delivered), routes with frozen worktree, blocks human writes (A5), and never archives Stage 0", async () => {
    const env = await setupEnv({ archiveOnDeliver: true });
    const liveAgent = makeLiveAgent({ id: "agt_run_0", workspaceId: "ws_free_0", status: "running" });
    env.session.agents = [liveAgent];
    env.session.emitAgents();

    // Pre-existing blocker task
    const blockerRes = await post(env.desk.app, env.auth, "/api/tasks", { projectId: env.directProjectId, title: "Prereq task" });
    const blockerId = ((await blockerRes.json()) as { task: { id: string } }).task.id;

    // Call dispatch_from_session with running session + blockedByTaskIds
    const res = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_run_0",
      connectionId: env.connectionId,
      workspaceId: "ws_free_0",
      title: "Build Feature X",
      description: "Clarified in free chat.",
      acceptanceCriteria: "Feature X passes end-to-end tests.",
      blockedByTaskIds: [blockerId],
      action: "route_project_template",
      projectId: env.projectId,
      reason: "Belongs in Folio App with engineering template.",
    });
    expect(res.isError, JSON.stringify(res.parsed)).toBe(false);
    const task = res.parsed.task as { id: string; projectId: string; status: string; workflowState: string; worktreeEnabled: boolean };
    expect(task.projectId).toBe(env.projectId);
    expect(task.workflowState).toBe("waiting_dependencies");
    expect(task.worktreeEnabled).toBe(true);
    expect(res.parsed.replayed).toBe(false);
    expect(res.parsed.labelSync).toEqual({ synced: true });
    expect(env.labelUpdates.some((u) => u.agentId === "agt_run_0" && u.labels["folio.task_id"] === task.id)).toBe(true);

    // Stage 0 is delivered, external_session = 1, workspace_created_by_folio = 0, and NEVER archived
    const stages = env.desk.store.workflow.listTaskStages(task.id);
    expect(stages).toHaveLength(2);
    expect(stages[0]!.position).toBe(0);
    expect(stages[0]!.name).toBe("任务分发");
    expect(stages[0]!.status).toBe("delivered");
    expect(stages[0]!.allow_agent_dispatch).toBe(1);
    expect(stages[1]!.position).toBe(1);
    expect(stages[1]!.isolate_workspace).toBe(1);
    const runs = env.desk.store.runs.listStageRuns(task.id);
    expect(runs[0]!.status).toBe("delivered");
    expect(runs[0]!.external_session).toBe(1);
    expect(runs[0]!.workspace_created_by_folio).toBe(0);
    expect(env.archivedAgents).not.toContain("agt_run_0");
    expect(env.archivedWorkspaces).not.toContain("ws_free_0");

    // A5: Human attempting to send message to the free session gets 409 owned-by-task, while timeline stays readable
    const sendRes = await post(env.desk.app, env.auth, `/api/connections/${env.connectionId}/agents/agt_run_0/messages`, {
      text: "follow up",
      clientMessageId: "11111111-1111-4111-8111-111111111111",
      activeTurnBehavior: "queue",
    });
    expect(sendRes.status).toBe(409);
    const timelineRes = await env.desk.app.request(
      `http://localhost/api/connections/${env.connectionId}/agents/agt_run_0/timeline?direction=tail`,
      authed(env.auth, { method: "GET" }),
    );
    expect(timelineRes.status).toBe(200);

    // Stage 0 cannot be sent back to by reject_stage
    const rejectRes = await mcpCall(env.desk, env.adminToken, "reject_stage", {
      taskId: task.id,
      stageId: stages[0]!.id,
      reason: "try reject to stage 0",
    });
    expect(rejectRes.isError).toBe(true);
  });

  it("A2: rolls back completely with zero residue when dispatch fails mid-transaction", async () => {
    const env = await setupEnv();
    env.session.agents = [makeLiveAgent({ id: "agt_fail_tx" })];
    env.session.emitAgents();

    // Target project without template -> prepareRoute throws 400 no_template mid-tx
    const beforeTasks = env.desk.store.tasks.listTasks({}).length;
    const res = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_fail_tx",
      connectionId: env.connectionId,
      idempotencyKey: "key-fail-tx",
      title: "Should rollback",
      action: "route_project_template",
      projectId: env.directProjectId,
      reason: "Missing template should roll back everything",
    });
    expect(res.isError).toBe(true);
    expect(res.parsed.status).toBe(400);
    expect(env.desk.store.tasks.listTasks({})).toHaveLength(beforeTasks);
    expect(env.desk.store.sessionDispatchOps.getOp("any", "key-fail-tx")).toBeNull();
    const bound = env.desk.store.sessionDispatchOps.findBoundTaskIdForAgent("agt_fail_tx", [{ connectionId: env.connectionId, endpointGeneration: null }]);
    expect(bound).toBeNull();
  });

  it("A3 & A6: split supports blockedBySiblings ordering, rejects self/forward sibling index, skips label sync on closed parent, and exposes boundTask", async () => {
    const env = await setupEnv();
    env.session.agents = [makeLiveAgent({ id: "agt_split_1", workspaceId: "ws_split_1", status: "running" })];
    env.session.emitAgents();

    // Invalid self-reference or forward reference in blockedBySiblings -> 400
    const badSibling = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_split_1",
      connectionId: env.connectionId,
      title: "Split invalid",
      action: "split",
      reason: "Test invalid sibling",
      tasks: [
        { title: "Child A", projectId: env.directProjectId, blockedBySiblings: [0] },
        { title: "Child B", projectId: env.directProjectId },
      ],
    });
    expect(badSibling.isError).toBe(true);
    expect(badSibling.parsed.status).toBe(400);

    // Valid split where Child B depends on Child A (blockedBySiblings: [0])
    const splitRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_split_1",
      connectionId: env.connectionId,
      title: "Parent split",
      action: "split",
      reason: "Two dependent tasks",
      tasks: [
        { title: "Child A", projectId: env.directProjectId },
        { title: "Child B", projectId: env.directProjectId, blockedBySiblings: [0] },
      ],
    });
    expect(splitRes.isError, JSON.stringify(splitRes.parsed)).toBe(false);
    const parentTask = splitRes.parsed.task as { id: string; status: string };
    expect(parentTask.status).toBe("closed");
    const childIds = splitRes.parsed.childTaskIds as string[];
    expect(childIds).toHaveLength(2);
    const childA = env.desk.store.tasks.getTask(childIds[0]!)!;
    const childB = env.desk.store.tasks.getTask(childIds[1]!)!;
    expect(childA.workflow_state).not.toBe("waiting_dependencies");
    expect(childB.workflow_state).toBe("waiting_dependencies");

    // A6: Parent closed -> skipped folio.task_id label write
    expect(splitRes.parsed.labelSync).toEqual({ synced: false, error: "parent_closed" });
    expect(env.labelUpdates.some((u) => u.agentId === "agt_split_1")).toBe(false);

    // Workspace detail exposes boundTask pointing to closed parent while managedTask is null
    const wsDetailRes = await env.desk.app.request(
      `http://localhost/api/connections/${env.connectionId}/workspaces/ws_split_1`,
      authed(env.auth, { method: "GET" }),
    );
    expect(wsDetailRes.status).toBe(200);
    const wsDetail = (await wsDetailRes.json()) as {
      agents: Array<{ id: string; managedTask: unknown; boundTask?: { taskId: string; status: string } | null }>;
    };
    const item = wsDetail.agents.find((a) => a.id === "agt_split_1")!;
    expect(item.managedTask).toBeNull();
    expect(item.boundTask?.taskId).toBe(parentTask.id);
    expect(item.boundTask?.status).toBe("closed");

    // Completing Child A unlocks Child B
    const childARun = env.desk.store.runs.listStageRuns(childA.id)[0]!;
    await env.desk.engine.deliverStage(childA.id, childARun.id, { kind: "human", name: "Tester" }, { summary: "Done A" });
    await new Promise((r) => setTimeout(r, 40));
    const childBAfter = env.desk.store.tasks.getTask(childB.id)!;
    expect(childBAfter.workflow_state).not.toBe("waiting_dependencies");
  });

  it("A4 & A8: enforces single-write idempotency replay, 409 conflict, no-key 409 with details.taskId, and header/permission guards", async () => {
    const env = await setupEnv({ failLabelSync: true });
    env.session.agents = [makeLiveAgent({ id: "agt_idem_1", workspaceId: "ws_idem_1", status: "running" })];
    env.session.emitAgents();

    // First call with idempotencyKey via REST & labelSync failure (commit still succeeds!)
    const first = await env.desk.app.request("http://localhost/api/agent/v1/tasks/dispatch-from-session", {
      method: "POST",
      headers: { authorization: `Bearer ${env.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agt_idem_1",
        connectionId: env.connectionId,
        idempotencyKey: "idem-key-1",
        title: "Idempotent task",
        action: "run_direct",
        projectId: env.directProjectId,
        reason: "Direct lightweight run",
        stages: [{ name: "Execute", promptTemplate: "Do it" }],
      }),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { task: { id: string }; labelSync: { synced: boolean }; replayed: boolean };
    expect(firstBody.replayed).toBe(false);
    expect(firstBody.labelSync.synced).toBe(false);

    // Inspect raw session_dispatch_ops row: response_json must NOT contain labelSync or tasks startup results (A4)
    const opsRow = env.desk.store.db
      .prepare("SELECT * FROM session_dispatch_ops WHERE idempotency_key = ?")
      .get("idem-key-1") as { response_json: string };
    const storedSnapshot = JSON.parse(opsRow.response_json) as Record<string, unknown>;
    expect(storedSnapshot).not.toHaveProperty("labelSync");
    expect(storedSnapshot).not.toHaveProperty("tasks");
    expect(storedSnapshot.taskId).toBe(firstBody.task.id);

    // Replay with same key returns 200 + replayed: true and fresh task
    const replay = await env.desk.app.request("http://localhost/api/agent/v1/tasks/dispatch-from-session", {
      method: "POST",
      headers: { authorization: `Bearer ${env.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agt_idem_1",
        connectionId: env.connectionId,
        idempotencyKey: "idem-key-1",
        title: "Idempotent task",
        action: "run_direct",
        projectId: env.directProjectId,
        reason: "Direct lightweight run",
        stages: [{ name: "Execute", promptTemplate: "Do it" }],
      }),
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { task: { id: string }; replayed: boolean };
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.task.id).toBe(firstBody.task.id);

    // Same key with different payload returns 409 idempotency_conflict
    const conflict = await env.desk.app.request("http://localhost/api/agent/v1/tasks/dispatch-from-session", {
      method: "POST",
      headers: { authorization: `Bearer ${env.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agt_idem_1",
        connectionId: env.connectionId,
        idempotencyKey: "idem-key-1",
        title: "Different title",
        action: "run_direct",
        projectId: env.directProjectId,
        reason: "Different",
        stages: [{ name: "Execute", promptTemplate: "Do it" }],
      }),
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe("idempotency_conflict");

    // Retry WITHOUT idempotencyKey returns 409 session_already_bound with details.taskId when caller has tasks:read (A4)
    const noKeyRetry = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_idem_1",
      connectionId: env.connectionId,
      title: "Duplicate without key",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "Retry",
      stages: [{ name: "Execute", promptTemplate: "Do it" }],
    });
    expect(noKeyRetry.isError).toBe(true);
    expect(noKeyRetry.parsed.status).toBe(409);
    expect(noKeyRetry.parsed.code).toBe("session_already_bound");
    expect((noKeyRetry.parsed.details as { taskId?: string })?.taskId).toBe(firstBody.task.id);

    // Retry WITHOUT tasks:read omits details.taskId
    const writeOnlyToken = await issueToken(env.desk, env.auth, "WriteOnly", ["tasks:write", "workflow:write"]);
    const noReadRetry = await mcpCall(env.desk, writeOnlyToken, "dispatch_from_session", {
      agentId: "agt_idem_1",
      connectionId: env.connectionId,
      title: "Duplicate without read",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "Retry",
      stages: [{ name: "Execute", promptTemplate: "Do it" }],
    });
    expect(noReadRetry.isError).toBe(true);
    expect(noReadRetry.parsed.status).toBe(409);
    expect((noReadRetry.parsed.details as { taskId?: string } | undefined)?.taskId).toBeUndefined();

    // action: complete is rejected 400; allowAgent* is rejected 403; header conflict is rejected 400
    env.session.agents = [
      makeLiveAgent({ id: "agt_idem_1", workspaceId: "ws_idem_1" }),
      makeLiveAgent({ id: "agt_guard_2", workspaceId: "ws_guard_2" }),
    ];
    env.session.emitAgents();
    const completeRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_guard_2",
      connectionId: env.connectionId,
      title: "No complete",
      action: "complete",
      summary: "nope",
      reason: "nope",
    });
    expect(completeRes.isError).toBe(true);
    expect(completeRes.parsed.status).toBe(400);

    const spreadRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_guard_2",
      connectionId: env.connectionId,
      title: "No spread",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "nope",
      stages: [{ name: "Execute", promptTemplate: "Do it", allowAgentDispatch: true }],
    });
    expect(spreadRes.isError).toBe(true);
    expect(spreadRes.parsed.status).toBe(403);

    const headerConflict = await mcpCall(
      env.desk,
      env.adminToken,
      "dispatch_from_session",
      {
        agentId: "agt_guard_2",
        connectionId: env.connectionId,
        title: "Header mismatch",
        action: "run_direct",
        projectId: env.directProjectId,
        reason: "mismatch",
        stages: [{ name: "Execute", promptTemplate: "Do it" }],
      },
      { "x-folio-source-agent-id": "agt_different" },
    );
    expect(headerConflict.isError).toBe(true);
    expect(headerConflict.parsed.status).toBe(400);

    // A8: Omitting connectionId/serverId resolves live host via verifyAndResolveLiveTarget + header agentId
    const headerResolved = await mcpCall(
      env.desk,
      env.adminToken,
      "dispatch_from_session",
      {
        title: "Auto resolved host",
        action: "run_direct",
        projectId: env.directProjectId,
        reason: "Resolved via source header",
        stages: [{ name: "Execute", promptTemplate: "Do it" }],
      },
      { "x-folio-source-agent-id": "agt_guard_2" },
    );
    expect(headerResolved.isError, JSON.stringify(headerResolved.parsed)).toBe(false);

    // folio_run_ cannot call dispatch_from_session (403 on both MCP and REST)
    const stage1Run = env.desk.store.runs.listStageRuns(firstBody.task.id).find((r) => r.status !== "delivered")!;
    if (stage1Run.status !== "running" && stage1Run.status !== "awaiting_delivery") {
      env.desk.store.runs.updateStageRun(stage1Run.id, { status: "running", updated_at: new Date().toISOString() });
    }
    const runToken = bindRunToken(env.desk.store, stage1Run.id);
    const runDeniedMcp = await mcpCall(env.desk, runToken, "dispatch_from_session", {
      agentId: "agt_guard_2",
      title: "Forbidden",
      action: "run_direct",
      reason: "no",
      stages: [{ name: "X", promptTemplate: "X" }],
    });
    expect(runDeniedMcp.isError).toBe(true);
    expect(runDeniedMcp.parsed.status).toBe(403);
    const runDeniedRest = await env.desk.app.request("http://localhost/api/agent/v1/tasks/dispatch-from-session", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agt_guard_2",
        title: "Forbidden",
        action: "run_direct",
        reason: "no",
        stages: [{ name: "X", promptTemplate: "X" }],
      }),
    });
    expect(runDeniedRest.status).toBe(403);
  });

  it("enforces live eligibility guards (pendingPermissions, folio label, workspaceId mismatch, offline host)", async () => {
    const env = await setupEnv();
    env.session.agents = [
      makeLiveAgent({
        id: "agt_perm",
        workspaceId: "ws_perm",
        pendingPermissions: [{ id: "perm_1", name: "Bash", kind: "tool", title: "Run shell", description: null }],
      }),
      makeLiveAgent({
        id: "agt_labeled",
        workspaceId: "ws_labeled",
        labels: { "folio.task_id": "tsk_existing" },
      }),
      makeLiveAgent({
        id: "agt_mismatch",
        workspaceId: "ws_real",
      }),
    ];
    env.session.emitAgents();

    const permRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_perm",
      connectionId: env.connectionId,
      title: "Has permission",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "blocked by permission",
      stages: [{ name: "Run", promptTemplate: "Do it" }],
    });
    expect(permRes.isError).toBe(true);
    expect(permRes.parsed.status).toBe(409);
    expect(permRes.parsed.code).toBe("session_has_permissions");

    const labelRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_labeled",
      connectionId: env.connectionId,
      title: "Already labeled",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "owned by folio",
      stages: [{ name: "Run", promptTemplate: "Do it" }],
    });
    expect(labelRes.isError).toBe(true);
    expect(labelRes.parsed.status).toBe(409);
    expect(labelRes.parsed.code).toBe("session_owned_by_folio");

    const mismatchRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_mismatch",
      connectionId: env.connectionId,
      workspaceId: "ws_wrong",
      title: "Wrong workspace",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "mismatch",
      stages: [{ name: "Run", promptTemplate: "Do it" }],
    });
    expect(mismatchRes.isError).toBe(true);
    expect(mismatchRes.parsed.status).toBe(409);
    expect(mismatchRes.parsed.code).toBe("workspace_mismatch");

    // Host disconnected -> 409 paseo_unreachable
    env.session.state = { status: "disconnected" };
    const offlineRes = await mcpCall(env.desk, env.adminToken, "dispatch_from_session", {
      agentId: "agt_mismatch",
      connectionId: env.connectionId,
      title: "Offline host",
      action: "run_direct",
      projectId: env.directProjectId,
      reason: "offline",
      stages: [{ name: "Run", promptTemplate: "Do it" }],
    });
    expect(offlineRes.isError).toBe(true);
    expect(offlineRes.parsed.status).toBe(409);
    expect(offlineRes.parsed.code).toBe("paseo_unreachable");
  });
});
