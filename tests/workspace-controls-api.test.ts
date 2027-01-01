import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostControlFeaturesDto } from "../shared/dto/workspace-controls.js";
import type { OpenedFolio } from "../server/open.js";
import { registerDaemonAccess, type DaemonControlAccess, type DaemonWorkspaceEntry } from "../server/paseo/daemon-registry.js";
import { authed, boot, catalogConnectionFor, cleanup, login, sampleAgent, withStoredVersion } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

function fullFeatures(patch: Partial<HostControlFeaturesDto> = {}): HostControlFeaturesDto {
  return {
    unarchiveAgent: true,
    uploadedImageAttachments: true,
    agentConfigApply: true,
    providerSwitching: true,
    nonAgentMessageQueue: true,
    timelineRewindOperations: true,
    providerSubagents: true,
    workspaceArchiveWarnings: true,
    workspaceArchiveUndo: true,
    workspaceRecovery: true,
    agentForkContext: true,
    dictation: true,
    realtimeVoice: true,
    workspaceTerminals: false,
    ...patch,
  };
}

function sampleWorkspace(id = "ws_1", patch: Partial<DaemonWorkspaceEntry> = {}): DaemonWorkspaceEntry {
  return {
    id,
    name: `ws-${id}`,
    projectKey: "proj_1",
    projectName: "Repo",
    title: "Workspace One",
    workspaceDirectory: "/repo/ws1",
    checkout: {
      cwd: "/repo/ws1",
      isGit: true,
      currentBranch: "feat/demo",
      remoteUrl: null,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: "/repo",
    },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    archivedAt: null,
    ...patch,
  } as unknown as DaemonWorkspaceEntry;
}

function insertTestRun(
  store: OpenedFolio["store"],
  input: {
    id: string;
    taskId: string;
    taskStageId: string;
    attempt: number;
    status: "starting" | "running" | "delivered";
    connectionId: string;
    endpointGeneration: number;
    cwd: string;
    paseoAgentId: string | null;
    paseoWorkspaceId: string | null;
  },
) {
  const now = "2026-12-07T00:00:00.000Z";
  store.runs.insertStageRun({
    id: input.id,
    task_id: input.taskId,
    task_stage_id: input.taskStageId,
    attempt: input.attempt,
    kind: "agent",
    status: input.status,
    connection_id: input.connectionId,
    driver_type: "paseo",
    paseo_agent_id: input.paseoAgentId,
    paseo_agent_title: "Managed",
    paseo_workspace_id: input.paseoWorkspaceId,
    paseo_endpoint_generation: input.endpointGeneration,
    provider: "codex/gpt",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: null,
    cwd: input.cwd,
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    active_running_since: now,
    finished_at: input.status === "delivered" ? now : null,
    updated_at: now,
    auto_reject_parked: 0,
  });
}

function createMockAccess(overrides: Partial<DaemonControlAccess> = {}): {
  access: DaemonControlAccess;
  calls: Record<string, unknown[][]>;
  features: HostControlFeaturesDto;
  workspaces: Map<string, DaemonWorkspaceEntry>;
  agents: Map<string, Record<string, unknown>>;
} {
  const features = fullFeatures();
  const workspaces = new Map<string, DaemonWorkspaceEntry>([["ws_1", sampleWorkspace("ws_1")]]);
  const agents = new Map<string, Record<string, unknown>>([
    ["agt_free", {
      id: "agt_free",
      provider: "codex",
      model: "gpt-5",
      cwd: "/repo/ws1",
      workspaceId: "ws_1",
      title: "Free Agent",
      status: "idle",
      archivedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      labels: {},
      capabilities: { supportsRewindConversation: true, supportsRewindFiles: true, supportsRewindBoth: true },
    }],
  ]);
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string, args: unknown[]) => {
    calls[name] = calls[name] ?? [];
    calls[name]!.push(args);
  };

  const base: DaemonControlAccess = {
    getServerInfoFeatures: () => ({ ...features }),
    fetchWorkspaces: async () => ({
      entries: [...workspaces.values()],
      pageInfo: { hasMore: false, nextCursor: null },
    }),
    findWorkspace: async (workspaceId) => workspaces.get(workspaceId) ?? null,
    createWorkspace: async (input) => {
      record("createWorkspace", [input]);
      const ws = sampleWorkspace("ws_created", { title: input.title ?? "Created" });
      workspaces.set(ws.id, ws);
      return {
        workspace: ws,
        agent: input.agent ? { id: "agt_ws_new", provider: input.agent.provider ?? "codex", cwd: "/repo/ws_created", workspaceId: ws.id, status: "idle" } : null,
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["createWorkspace"]>>;
    },
    setWorkspaceTitle: async (workspaceId, title) => {
      record("setWorkspaceTitle", [workspaceId, title]);
      const existing = workspaces.get(workspaceId);
      if (existing) workspaces.set(workspaceId, { ...existing, title } as DaemonWorkspaceEntry);
      return { title };
    },
    inspectWorkspaceArchive: async (ids) => {
      record("inspectWorkspaceArchive", [ids]);
      return {
        results: ids.map((workspaceId) => ({
          workspaceId,
          warnings: [],
          hasRunningAgents: false,
          hasUncommittedChanges: false,
          hasUnpushedCommits: false,
          error: null,
        })),
      } as unknown as Awaited<ReturnType<DaemonControlAccess["inspectWorkspaceArchive"]>>;
    },
    archiveWorkspace: async (workspaceId) => {
      record("archiveWorkspace", [workspaceId]);
      return {
        workspaceId,
        archivedAt: "2026-12-07T01:00:00.000Z",
        canceled: false,
        warnings: [],
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["archiveWorkspace"]>>;
    },
    undoWorkspaceArchive: async (workspaceId) => {
      record("undoWorkspaceArchive", [workspaceId]);
    },
    inspectWorkspaceRecovery: async (workspaceId) => {
      record("inspectWorkspaceRecovery", [workspaceId]);
      return {
        kind: "recoverable",
        workspaceId,
        workspaceName: "Workspace One",
        action: "recreate_worktree",
        branch: "feat/demo",
      } as unknown as Awaited<ReturnType<DaemonControlAccess["inspectWorkspaceRecovery"]>>;
    },
    restoreWorkspace: async (workspaceId) => {
      record("restoreWorkspace", [workspaceId]);
    },
    getDirectorySuggestions: async (options) => {
      record("getDirectorySuggestions", [options]);
      return {
        entries: [
          { path: "src/index.ts", kind: "file" },
          { path: "src/components", kind: "directory" },
        ],
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["getDirectorySuggestions"]>>;
    },
    getBranchSuggestions: async (options) => {
      record("getBranchSuggestions", [options]);
      return { branches: ["main", "feat/demo"], error: null };
    },
    fetchAgent: async (agentId) => {
      const ag = agents.get(agentId);
      return ag ? { agent: ag as never, project: null } : null;
    },
    createAgent: async (options) => {
      record("createAgent", [options]);
      const created = {
        id: `agt_created_${(calls.createAgent?.length ?? 1)}`,
        provider: options.provider,
        model: options.model ?? "gpt-5",
        cwd: options.cwd,
        workspaceId: options.workspaceId ?? "ws_1",
        title: options.title ?? "New Agent",
        status: "idle",
        archivedAt: null,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        labels: {},
      };
      agents.set(created.id, created);
      return created as never;
    },
    unarchiveAgent: async (agentId) => {
      record("unarchiveAgent", [agentId]);
      const ag = agents.get(agentId);
      if (ag) ag.archivedAt = null;
    },
    refreshAgent: async (agentId) => {
      record("refreshAgent", [agentId]);
      return agents.get(agentId) ?? null;
    },
    sendMessage: async (agentId, text, options) => {
      record("sendMessage", [agentId, text, options]);
      return { deliveryStatus: "queued", activeTurnBehavior: options.activeTurnBehavior, messageId: options.messageId };
    },
    cancelAgent: async (agentId) => {
      record("cancelAgent", [agentId]);
    },
    listAgentQueue: async (agentId) => {
      record("listAgentQueue", [agentId]);
      return { held: false, items: [] };
    },
    withdrawAgentQueueItem: async (agentId, messageId) => {
      record("withdrawAgentQueueItem", [agentId, messageId]);
      return { withdrawn: true, item: { messageId, text: "queued", queuedAt: "2026-12-07T00:00:00.000Z" } as never };
    },
    promoteAgentQueueItem: async (agentId, messageId, activeTurnBehavior) => {
      record("promoteAgentQueueItem", [agentId, messageId, activeTurnBehavior]);
      return { promoted: true, dispatchedIds: [messageId] };
    },
    applyAgentConfig: async (agentId, config, options) => {
      record("applyAgentConfig", [agentId, config, options]);
      return agents.get(agentId) ?? {};
    },
    setAgentModel: async (agentId, modelId) => {
      record("setAgentModel", [agentId, modelId]);
    },
    setAgentMode: async (agentId, modeId) => {
      record("setAgentMode", [agentId, modeId]);
      return {};
    },
    setAgentThinkingOption: async (agentId, thinkingOptionId) => {
      record("setAgentThinkingOption", [agentId, thinkingOptionId]);
      return {};
    },
    switchAgentProvider: async (agentId, options) => {
      record("switchAgentProvider", [agentId, options]);
      return { deliveryStatus: "queued", agent: agents.get(agentId) as never };
    },
    listCommands: async (agentId) => {
      record("listCommands", [agentId]);
      return {
        commands: [{ name: "plan", description: "Make a plan", kind: "command" }],
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["listCommands"]>>;
    },
    uploadFile: async (input) => {
      record("uploadFile", [input]);
      return {
        file: {
          path: "/tmp/paseo-secret-daemon-path/upload-1.png",
          fileName: input.fileName,
          mimeType: input.mimeType,
          size: input.bytes.byteLength,
        },
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["uploadFile"]>>;
    },
    buildAgentForkContext: async (agentId, options) => {
      record("buildAgentForkContext", [agentId, options]);
      return {
        attachment: {
          path: "/tmp/paseo-fork/context.md",
          fileName: "fork-context.md",
          mimeType: "text/markdown",
          size: 128,
        },
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["buildAgentForkContext"]>>;
    },
    rewindAgent: async (agentId, messageId, mode) => {
      record("rewindAgent", [agentId, messageId, mode]);
      return { ok: true, error: null } as unknown as Awaited<ReturnType<DaemonControlAccess["rewindAgent"]>>;
    },
    listProviderSubagents: async (parentAgentId) => {
      record("listProviderSubagents", [parentAgentId]);
      return {
        subagents: [{ id: "psub_1", title: "Provider Child", status: "idle", updatedAt: "2026-12-07T00:00:00.000Z" }],
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["listProviderSubagents"]>>;
    },
    fetchProviderSubagentTimeline: async (parentAgentId, subagentId) => {
      record("fetchProviderSubagentTimeline", [parentAgentId, subagentId]);
      return {
        rows: [{
          provider: "codex",
          timestamp: "2026-12-07T00:00:00.000Z",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
          collapsed: ["identity"],
          item: { type: "assistant_message", text: "Subagent reply" },
        }],
        hasOlder: false,
        error: null,
      } as unknown as Awaited<ReturnType<DaemonControlAccess["fetchProviderSubagentTimeline"]>>;
    },
    fetchAgentTimeline: async (agentId) => {
      record("fetchAgentTimeline", [agentId]);
      const ag = agents.get(agentId) ?? { id: agentId, status: "idle", archivedAt: null };
      return {
        agentId,
        epoch: "ep_1",
        agent: ag as never,
        entries: [{
          provider: "codex",
          timestamp: "2026-12-07T00:00:00.000Z",
          seqStart: 1,
          seqEnd: 1,
          sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
          collapsed: ["identity"],
          item: { type: "user_message", text: "Hello", messageId: "msg_1" },
        }],
        hasOlder: false,
        hasNewer: false,
      } as never;
    },
  };

  const access: DaemonControlAccess = { ...base, ...overrides };
  return { access, calls, features, workspaces, agents };
}

async function setup(overrides: Partial<DaemonControlAccess> = {}) {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const mock = createMockAccess(overrides);
  registerDaemonAccess(desk.session, mock.access);
  (desk.session as unknown as { supportsNonAgentMessageQueue: () => boolean }).supportsNonAgentMessageQueue = () => mock.features.nonAgentMessageQueue;
  desk.session.agents = [
    sampleAgent({ id: "agt_free", title: "Free Agent", cwd: "/repo/ws1", workspaceId: "ws_1", status: "idle" }),
  ];

  const req = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    desk.app.request(`http://localhost${path}`, authed(auth, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(withStoredVersion(desk.store, method, path, body)),
    }));

  const projectId = (await (await req("POST", "/api/projects", {
    name: "Workspace Project",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  })).json()).project.id as string;

  return { ...desk, auth, connectionId, projectId, mock, req };
}

describe("workspace & daily control bar API contract (A1–A6, INV-2b/3/4/5/6/8)", () => {
  it("enforces human session auth, CSRF on writes, and rejects Webhook connections", async () => {
    const f = await setup();
    // Unauthenticated rejected
    const unauth = await f.app.request(`http://localhost/api/connections/${f.connectionId}/workspaces`);
    expect(unauth.status).toBe(401);

    // Missing CSRF on POST rejected
    const noCsrf = await f.app.request(`http://localhost/api/connections/${f.connectionId}/workspaces/ws_1/archive`, {
      method: "POST",
      headers: { cookie: f.auth.cookie, origin: "http://localhost" },
    });
    expect(noCsrf.status).toBe(403);

    // Webhook connection rejected with 400 unsupported_driver_capability
    const webhookRes = await f.req("POST", "/api/connections", {
      name: "My Webhook",
      driverType: "webhook",
      url: "https://hooks.example.test/dispatch",
    });
    expect(webhookRes.status).toBe(201);
    const webhookId = ((await webhookRes.json()) as { connection: { id: string } }).connection.id;
    const whWs = await f.req("GET", `/api/connections/${webhookId}/workspaces`);
    expect(whWs.status).toBe(400);
    expect(((await whWs.json()) as { error?: { code?: string } }).error?.code).toBe("unsupported_driver_capability");
  });

  it("enforces A1 fail-closed workspace archive inspect, warnings, response mapping, and managed task lock", async () => {
    const f = await setup();

    // 1. Missing workspaceArchiveWarnings feature -> fail closed 409, never calls archiveWorkspace
    f.mock.features.workspaceArchiveWarnings = false;
    const unsupported = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(unsupported.status).toBe(409);
    expect(f.mock.calls.archiveWorkspace).toBeUndefined();

    // 2. Warnings from inspect -> 409 with warnings list, never calls archiveWorkspace
    f.mock.features.workspaceArchiveWarnings = true;
    f.mock.access.inspectWorkspaceArchive = async () => ({
      results: [{
        workspaceId: "ws_1",
        warnings: [{ code: "dirty_worktree", message: "Uncommitted changes" }],
        hasRunningAgents: false,
        hasUncommittedChanges: true,
        hasUnpushedCommits: false,
        error: null,
      }],
    } as never);
    const blockedWarn = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(blockedWarn.status).toBe(409);
    const warnBody = await blockedWarn.json() as { error?: { details?: { warnings?: Array<{ code: string }> } } };
    expect(warnBody.error?.details?.warnings?.[0]?.code).toBe("dirty_worktree");
    expect(f.mock.calls.archiveWorkspace).toBeUndefined();

    // 3. Clean inspect -> archiveWorkspace response mapping: canceled -> 409, not found -> 404, archivedAt null -> 409, clean -> 200
    f.mock.access.inspectWorkspaceArchive = async () => ({
      results: [{ workspaceId: "ws_1", warnings: [], hasRunningAgents: false, hasUncommittedChanges: false, hasUnpushedCommits: false, error: null }],
    } as never);

    f.mock.access.archiveWorkspace = async () => ({ workspaceId: "ws_1", archivedAt: null, canceled: true, warnings: [], error: null } as never);
    expect((await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`)).status).toBe(409);

    f.mock.access.archiveWorkspace = async () => ({ workspaceId: "ws_1", archivedAt: null, canceled: false, warnings: [], error: "Workspace not found" } as never);
    expect((await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`)).status).toBe(404);

    f.mock.access.archiveWorkspace = async () => ({ workspaceId: "ws_1", archivedAt: null, canceled: false, warnings: [], error: null } as never);
    expect((await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`)).status).toBe(409);

    f.mock.access.archiveWorkspace = async () => ({ workspaceId: "ws_1", archivedAt: "2026-12-07T02:00:00.000Z", canceled: false, warnings: [], error: null } as never);
    const ok = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(ok.status).toBe(200);
    expect((await ok.json()) as { archivedAt: string }).toMatchObject({ archivedAt: "2026-12-07T02:00:00.000Z" });

    // 4. Active task referencing paseo_workspace_id blocks archive (INV-3)
    const tplRes = await f.req("POST", "/api/templates", {
      name: "T1",
      catalogConnectionId: f.connectionId,
      stages: [{ name: "Dev", kind: "agent", provider: "codex/gpt", promptTemplate: "go" }],
    });
    const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
    const taskRes = await f.req("POST", "/api/tasks", { projectId: f.projectId, title: "Active Task", templateId });
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    f.store.workflow.bindTaskTemplate(taskId, templateId, "2026-12-07T00:00:00.000Z");
    const stageId = f.store.workflow.listTaskStages(taskId)[0]!.id;
    const connGen = f.store.connections.getConnection(f.connectionId)!.endpoint_generation;
    insertTestRun(f.store, {
      id: "run_active_ws1",
      taskId,
      taskStageId: stageId,
      attempt: 1,
      status: "running",
      connectionId: f.connectionId,
      endpointGeneration: connGen,
      cwd: "/repo/ws1",
      paseoAgentId: "agt_task",
      paseoWorkspaceId: "ws_1",
    });
    f.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", current_stage_id: stageId, current_run_id: "run_active_ws1", updated_at: "2026-12-07T00:00:00.000Z" });

    const blockedByTask = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(blockedByTask.status).toBe(409);

    // 5. Unbound starting run matching normalized cwd also blocks archive (A1.3)
    f.mock.workspaces.set("ws_cwd", sampleWorkspace("ws_cwd", {
      workspaceDirectory: "/repo/starting-dir/",
      checkout: { cwd: "/repo/starting-dir/", isGit: true, currentBranch: "main", remoteUrl: null, isPaseoOwnedWorktree: false, mainRepoRoot: "/repo" },
    } as never));
    const task2 = ((await (await f.req("POST", "/api/tasks", { projectId: f.projectId, title: "Starting Task", templateId })).json()) as { task: { id: string } }).task;
    f.store.workflow.bindTaskTemplate(task2.id, templateId, "2026-12-07T00:00:00.000Z");
    const stg2 = f.store.workflow.listTaskStages(task2.id)[0]!.id;
    insertTestRun(f.store, {
      id: "run_starting_cwd",
      taskId: task2.id,
      taskStageId: stg2,
      attempt: 1,
      status: "starting",
      connectionId: f.connectionId,
      endpointGeneration: connGen,
      cwd: "/repo/starting-dir",
      paseoAgentId: null,
      paseoWorkspaceId: null,
    });
    f.store.tasks.updateTask(task2.id, { status: "in_progress", workflow_state: "running", current_stage_id: stg2, current_run_id: "run_starting_cwd", updated_at: "2026-12-07T00:00:00.000Z" });
    const blockedByCwd = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_cwd/archive`);
    expect(blockedByCwd.status).toBe(409);
  });

  it("enforces A2 free-vs-task write fence and task run cancel despite pending permissions", async () => {
    const f = await setup();
    const tplId = ((await (await f.req("POST", "/api/templates", {
      name: "Fence Tpl",
      catalogConnectionId: f.connectionId,
      stages: [{ name: "Dev", kind: "agent", provider: "codex/gpt", promptTemplate: "work" }],
    })).json()) as { template: { id: string } }).template.id;
    const taskId = ((await (await f.req("POST", "/api/tasks", { projectId: f.projectId, title: "Managed Task", templateId: tplId })).json()) as { task: { id: string } }).task.id;
    f.store.workflow.bindTaskTemplate(taskId, tplId, "2026-12-07T00:00:00.000Z");
    const stageId = f.store.workflow.listTaskStages(taskId)[0]!.id;
    const connGen = f.store.connections.getConnection(f.connectionId)!.endpoint_generation;
    const run = { id: "run_managed_1" };
    insertTestRun(f.store, {
      id: run.id,
      taskId,
      taskStageId: stageId,
      attempt: 1,
      status: "running",
      connectionId: f.connectionId,
      endpointGeneration: connGen,
      cwd: "/repo/ws1",
      paseoAgentId: "agt_managed",
      paseoWorkspaceId: "ws_1",
    });
    f.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", current_stage_id: stageId, current_run_id: run.id, updated_at: "2026-12-07T00:00:00.000Z" });

    const managedAgentRaw = {
      id: "agt_managed",
      provider: "codex",
      model: "gpt-5",
      cwd: "/repo/ws1",
      workspaceId: "ws_1",
      title: "Managed",
      status: "running",
      archivedAt: null,
      pendingPermissions: [{ id: "perm_1", name: "bash", title: "Run bash", description: "run", kind: "tool" }],
      labels: { "folio.task_id": taskId, "folio.run_id": run.id },
      capabilities: { supportsRewindConversation: true },
    };
    f.mock.agents.set("agt_managed", managedAgentRaw);
    f.session.agents = [
      ...f.session.agents,
      sampleAgent({
        id: "agt_managed",
        title: "Managed",
        cwd: "/repo/ws1",
        workspaceId: "ws_1",
        status: "running",
        pendingPermissions: [{ id: "perm_1", name: "bash", title: "Run bash", description: "run", kind: "tool" }] as never,
        labels: { "folio.task_id": taskId, "folio.run_id": run.id },
      }),
    ];

    // Free write routes blocked with 409 agent_owned_by_task
    const freeSend = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/messages`, {
      text: "hijack",
      clientMessageId: "11111111-1111-4111-8111-111111111111",
      activeTurnBehavior: "queue",
    });
    expect(freeSend.status).toBe(409);

    const freeCancel = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/cancel`);
    expect(freeCancel.status).toBe(409);

    const freeConfig = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/config`, {
      modelId: "gpt-5.1",
    });
    expect(freeConfig.status).toBe(409);

    // Remaining free write fence routes on managed agent: queue DELETE, promote, rewind, restore
    const freeWithdraw = await f.req("DELETE", `/api/connections/${f.connectionId}/agents/agt_managed/queue/msg_q1`);
    expect(freeWithdraw.status).toBe(409);

    const freePromote = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/queue/msg_q1/promote`);
    expect(freePromote.status).toBe(409);

    const freeRewind = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/rewind`, {
      messageId: "msg_1",
      mode: "conversation",
    });
    expect(freeRewind.status).toBe(409);

    const freeRestore = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/restore`);
    expect(freeRestore.status).toBe(409);

    // Free read routes + fork ALLOWED on managed agent; fork creates unlabeled free agent
    const freeTimeline = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_managed/timeline`);
    expect(freeTimeline.status).toBe(200);

    const freeFork = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_managed/fork`, {
      clientRequestId: "fork_req_1",
      boundaryMessageId: "msg_1",
    });
    expect(freeFork.status).toBe(200);
    const createdArgs = f.mock.calls.createAgent?.at(-1)?.[0] as Record<string, unknown>;
    expect(createdArgs.idempotencyKey).toBe("folio-fork:fork_req_1");
    expect("labels" in createdArgs).toBe(false);
    expect("systemPrompt" in createdArgs).toBe(false);
    expect("mcpServers" in createdArgs).toBe(false);

    // Task run cancel succeeds EVEN WITH pendingPermissions non-empty (A2.3), while rewind is blocked by pending permissions
    const taskRewindBlocked = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/rewind`, {
      messageId: "msg_1",
      mode: "conversation",
    });
    expect(taskRewindBlocked.status).toBe(409);

    const taskCancel = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/cancel`);
    const taskCancelBody = await taskCancel.json();
    expect(taskCancel.status, JSON.stringify(taskCancelBody)).toBe(200);
    expect(f.mock.calls.cancelAgent?.at(-1)).toEqual(["agt_managed"]);

    // Non-current run rejected on task run controls
    insertTestRun(f.store, {
      id: "run_managed_stale",
      taskId,
      taskStageId: stageId,
      attempt: 2,
      status: "delivered",
      connectionId: f.connectionId,
      endpointGeneration: connGen,
      cwd: "/repo/ws1",
      paseoAgentId: "agt_managed",
      paseoWorkspaceId: "ws_1",
    });
    const staleCancel = await f.req("POST", `/api/tasks/${taskId}/runs/run_managed_stale/cancel`);
    expect(staleCancel.status).toBe(409);

    // B2: cross-task uploadIds does NOT bypass run admission (returns 409 run_changed, not 400 receipt error)
    const otherTaskId = ((await (await f.req("POST", "/api/tasks", { projectId: f.projectId, title: "Other Task", templateId: tplId })).json()) as { task: { id: string } }).task.id;
    const crossTaskUpload = await f.req("POST", `/api/tasks/${otherTaskId}/runs/${run.id}/messages`, {
      text: "cross task",
      clientMessageId: "99999999-9999-4999-8999-999999999999",
      uploadIds: ["upl_invalid_cross"],
    });
    expect(crossTaskUpload.status).toBe(409);

    // B2/S3: task messages rejects providerSwitch with 400
    const taskProviderSwitch = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/messages`, {
      text: "no switch in task",
      clientMessageId: "88888888-8888-4888-8888-888888888888",
      providerSwitch: { provider: "claude", model: "claude-sonnet" },
    });
    expect(taskProviderSwitch.status).toBe(400);

    // B2: task fork enforces inspectAdmittedAgent (label mismatch -> 409)
    f.mock.agents.get("agt_managed")!.labels = { "folio.task_id": "tsk_wrong", "folio.run_id": run.id };
    f.session.agents = f.session.agents.map((a) => (
      a.id === "agt_managed"
        ? { ...a, labels: { "folio.task_id": "tsk_wrong", "folio.run_id": run.id } }
        : a
    ));
    const mismatchedFork = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/fork`, {
      clientRequestId: "fork_mismatch_1",
      boundaryMessageId: "msg_1",
    });
    expect(mismatchedFork.status).toBe(409);

    // B6: empty-body task promote succeeds when pendingPermissions cleared & labels match
    f.mock.agents.get("agt_managed")!.labels = { "folio.task_id": taskId, "folio.run_id": run.id };
    f.mock.agents.get("agt_managed")!.pendingPermissions = [];
    f.session.agents = f.session.agents.map((a) => (
      a.id === "agt_managed"
        ? { ...a, pendingPermissions: [], labels: { "folio.task_id": taskId, "folio.run_id": run.id } }
        : a
    ));
    const taskPromoteEmpty = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/queue/msg_q2/promote`);
    expect(taskPromoteEmpty.status).toBe(200);

    // B2: task messages with valid uploadIds + steer forwards daemon attachment path & steer
    const taskForm = new FormData();
    taskForm.append("file", new Blob(["task png"], { type: "image/png" }), "task.png");
    const taskUp = await f.app.request(`http://localhost/api/connections/${f.connectionId}/uploads`, {
      method: "POST",
      headers: { cookie: f.auth.cookie, origin: "http://localhost", "x-desk-csrf": f.auth.csrf },
      body: taskForm,
    });
    expect(taskUp.status).toBe(201);
    const taskUploadId = ((await taskUp.json()) as { uploadId: string }).uploadId;
    const taskSteerMsg = await f.req("POST", `/api/tasks/${taskId}/runs/${run.id}/messages`, {
      text: "steer with attachment",
      clientMessageId: "77777777-7777-4777-8777-777777777777",
      activeTurnBehavior: "steer",
      uploadIds: [taskUploadId],
    });
    expect(taskSteerMsg.status).toBe(200);
    const taskSentOpts = f.mock.calls.sendMessage?.at(-1)?.[2] as { activeTurnBehavior?: string; attachments?: Array<{ path: string; role?: string }> };
    expect(taskSentOpts.activeTurnBehavior).toBe("steer");
    expect(taskSentOpts.attachments?.[0]?.path).toBe("/tmp/paseo-secret-daemon-path/upload-1.png");
    expect(taskSentOpts.attachments?.[0]?.role).toBe("image");
  });

  it("enforces A3 archived agent read-only timeline and honest restore verification", async () => {
    const f = await setup();

    // 1. Active agent -> 200 { alreadyActive: true } without calling unarchiveAgent or refreshAgent
    const already = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/restore`);
    expect(already.status).toBe(200);
    expect(await already.json()).toMatchObject({ ok: true, alreadyActive: true });
    expect(f.mock.calls.unarchiveAgent).toBeUndefined();
    expect(f.mock.calls.refreshAgent).toBeUndefined();

    // 2. Archived agent timeline is readable
    f.mock.agents.set("agt_arch", {
      id: "agt_arch",
      provider: "codex",
      model: "gpt-5",
      cwd: "/repo/ws1",
      workspaceId: "ws_1",
      title: "Archived Agent",
      status: "idle",
      archivedAt: "2026-12-06T00:00:00.000Z",
      labels: {},
    });
    const timeline = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_arch/timeline`);
    expect(timeline.status).toBe(200);
    expect(await timeline.json()).toMatchObject({ archived: true });

    // 3. Native unarchiveAgent succeeds and clears archivedAt
    const restored = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_arch/restore`);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ ok: true, alreadyActive: false });
    expect(f.mock.calls.unarchiveAgent).toEqual([["agt_arch"]]);

    // 4. Legacy host (features.unarchiveAgent = false): falls back to refreshAgent; if still archived -> 409
    f.mock.features.unarchiveAgent = false;
    f.mock.agents.get("agt_arch")!.archivedAt = "2026-12-06T00:00:00.000Z";
    const legacyFail = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_arch/restore`);
    expect(legacyFail.status).toBe(409);
    expect(f.mock.calls.refreshAgent).toEqual([["agt_arch"]]);
  });

  it("enforces A4 attachment upload receipts without daemon path, concurrency cap, and cross-connection rejection", async () => {
    const f = await setup();

    // 1. Upload returns receipt WITHOUT path
    const form = new FormData();
    form.append("file", new Blob(["hello png"], { type: "image/png" }), "shot.png");
    const upRes = await f.app.request(`http://localhost/api/connections/${f.connectionId}/uploads`, {
      method: "POST",
      headers: { cookie: f.auth.cookie, origin: "http://localhost", "x-desk-csrf": f.auth.csrf },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const upJson = await upRes.json() as Record<string, unknown>;
    expect(upJson.uploadId).toBeTypeOf("string");
    expect(upJson.fileName).toBe("shot.png");
    expect("path" in upJson).toBe(false);
    expect(JSON.stringify(upJson)).not.toContain("paseo-secret-daemon-path");

    // 2. Sending message with valid uploadId forwards daemon attachment path & image role internally
    const sendOk = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "see attached",
      clientMessageId: "22222222-2222-4222-8222-222222222222",
      activeTurnBehavior: "queue",
      uploadIds: [upJson.uploadId],
    });
    expect(sendOk.status).toBe(200);
    const sentOpts = f.mock.calls.sendMessage?.at(-1)?.[2] as { attachments?: Array<{ path: string; role?: string }> };
    expect(sentOpts.attachments?.[0]?.path).toBe("/tmp/paseo-secret-daemon-path/upload-1.png");
    expect(sentOpts.attachments?.[0]?.role).toBe("image");

    // B12: real 2nd connection rejects receipt issued on connection 1 (400)
    const con2Res = await f.req("POST", "/api/connections", {
      name: "Second Host",
      driverType: "paseo",
      url: "ws://127.0.0.1:16768/ws",
      watchEnabled: false,
    });
    expect(con2Res.status).toBe(201);
    const con2Id = ((await con2Res.json()) as { connection: { id: string } }).connection.id;
    await f.bridge.watch(con2Id);
    const crossConnSend = await f.req("POST", `/api/connections/${con2Id}/agents/agt_free/messages`, {
      text: "wrong host receipt",
      clientMessageId: "23232323-2323-4232-8232-232323232323",
      activeTurnBehavior: "queue",
      uploadIds: [upJson.uploadId],
    });
    expect(crossConnSend.status).toBe(400);

    // B12: endpoint_generation bump invalidates old uploadId on the SAME connection (400)
    const curConn = f.store.connections.getConnection(f.connectionId)!;
    f.store.connections.updateConnection(f.connectionId, {
      endpoint_generation: curConn.endpoint_generation + 1,
      updated_at: "2026-12-07T03:00:00.000Z",
    });
    await f.bridge.watch(f.connectionId);
    const staleGenSend = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "stale generation receipt",
      clientMessageId: "24242424-2424-4242-8242-242424242424",
      activeTurnBehavior: "queue",
      uploadIds: [upJson.uploadId],
    });
    expect(staleGenSend.status).toBe(400);
    f.store.connections.updateConnection(f.connectionId, {
      endpoint_generation: curConn.endpoint_generation,
      updated_at: "2026-12-07T03:00:01.000Z",
    });
    await f.bridge.watch(f.connectionId);

    // 3. Unknown / cross-connection receipt rejected with 400
    const badReceipt = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "bad receipt",
      clientMessageId: "33333333-3333-4333-8333-333333333333",
      activeTurnBehavior: "queue",
      uploadIds: ["upl_nonexistent"],
    });
    expect(badReceipt.status).toBe(400);

    // 4. Concurrency cap 2 -> 3rd upload returns 429 upload_busy
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.mock.access.uploadFile = async (input) => {
      await gate;
      return { file: { path: "/tmp/p", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.byteLength }, error: null } as never;
    };
    const makeUpload = () => {
      const fd = new FormData();
      fd.append("file", new Blob(["x"], { type: "image/png" }), "a.png");
      return f.app.request(`http://localhost/api/connections/${f.connectionId}/uploads`, {
        method: "POST",
        headers: { cookie: f.auth.cookie, origin: "http://localhost", "x-desk-csrf": f.auth.csrf },
        body: fd,
      });
    };
    const p1 = makeUpload();
    const p2 = makeUpload();
    await new Promise((r) => setTimeout(r, 25));
    const p3 = await makeUpload();
    expect(p3.status).toBe(429);
    release();
    expect((await p1).status).toBe(201);
    expect((await p2).status).toBe(201);

    // 5. Unsupported host returns 409
    f.mock.features.uploadedImageAttachments = false;
    const noCap = await makeUpload();
    expect(noCap.status).toBe(409);
  });

  it("enforces A5/A6/INV-6/INV-8 for queue/steer, cross-provider config, rewind guards, directory scoping, and subagents", async () => {
    const f = await setup();

    // Cross-provider on /config rejected with 400
    const badCfg = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/config`, {
      provider: "claude",
      modelId: "claude-sonnet",
    });
    expect(badCfg.status).toBe(400);

    // steer + providerSwitch rejected with 400 (A5)
    const badSwitch = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "switch now",
      clientMessageId: "44444444-4444-4444-8444-444444444444",
      activeTurnBehavior: "steer",
      providerSwitch: { provider: "claude", model: "claude-sonnet" },
    });
    expect(badSwitch.status).toBe(400);

    // queue + providerSwitch succeeds
    const okSwitch = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "switch queued",
      clientMessageId: "55555555-5555-4555-8555-555555555555",
      activeTurnBehavior: "queue",
      providerSwitch: { provider: "claude", model: "claude-sonnet" },
    });
    expect(okSwitch.status).toBe(200);
    expect(f.mock.calls.switchAgentProvider).toHaveLength(1);

    // Queue promote always uses "steer" (never "interrupt") and accepts empty body (B6)
    const promoted = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/queue/msg_q1/promote`);
    expect(promoted.status).toBe(200);
    expect(f.mock.calls.promoteAgentQueueItem?.at(-1)).toEqual(["agt_free", "msg_q1", "steer"]);

    // B6: nonAgentMessageQueue=false on free messages returns 409 (not 202)
    f.mock.features.nonAgentMessageQueue = false;
    const noQueueSend = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/messages`, {
      text: "should fail 409",
      clientMessageId: "66666666-6666-4666-8666-666666666666",
      activeTurnBehavior: "queue",
    });
    expect(noQueueSend.status).toBe(409);
    f.mock.features.nonAgentMessageQueue = true;

    // B4: rewindAgent & buildAgentForkContext throwing -> 409 redacted (not 500)
    const origRewind = f.mock.access.rewindAgent;
    f.mock.access.rewindAgent = async () => { throw new Error("provider rewind rejected"); };
    const rwThrow = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/rewind`, {
      messageId: "msg_1",
      mode: "conversation",
    });
    expect(rwThrow.status).toBe(409);
    f.mock.access.rewindAgent = origRewind;

    const origFork = f.mock.access.buildAgentForkContext;
    f.mock.access.buildAgentForkContext = async () => { throw new Error("fork context failed"); };
    const forkThrow = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/fork`, {
      clientRequestId: "fork_throw_1",
      boundaryMessageId: "msg_1",
    });
    expect(forkThrow.status).toBe(409);
    f.mock.access.buildAgentForkContext = origFork;

    // Rewind: files without confirmFiles -> 400; with confirmFiles -> 200; running -> 409
    const rwNoConfirm = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/rewind`, {
      messageId: "msg_1",
      mode: "files",
      confirmFiles: false,
    });
    expect(rwNoConfirm.status).toBe(400);

    const rwOk = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/rewind`, {
      messageId: "msg_1",
      mode: "files",
      confirmFiles: true,
    });
    expect(rwOk.status).toBe(200);

    f.mock.agents.get("agt_free")!.status = "running";
    const rwBusy = await f.req("POST", `/api/connections/${f.connectionId}/agents/agt_free/rewind`, {
      messageId: "msg_1",
      mode: "conversation",
    });
    expect(rwBusy.status).toBe(409);
    f.mock.agents.get("agt_free")!.status = "idle";

    // B1: Directory suggestions with workspaceId blocks traversal variants & filters unsafe output
    for (const badQuery of ["../etc", "~/.ssh", " /etc", "C:\\Windows", "\\Windows", "foo/.."]) {
      const dirEscape = await f.req(
        "GET",
        `/api/connections/${f.connectionId}/directories?workspaceId=ws_1&query=${encodeURIComponent(badQuery)}`,
      );
      expect(dirEscape.status, `query=${badQuery}`).toBe(400);
    }

    const origDirs = f.mock.access.getDirectorySuggestions;
    f.mock.access.getDirectorySuggestions = async () => ({
      entries: [
        { path: "src/index.ts", kind: "file" },
        { path: "~/.ssh/id_rsa", kind: "file" },
        { path: "/etc/passwd", kind: "file" },
        { path: "foo/..", kind: "directory" },
        { path: "src/components", kind: "directory" },
      ],
      error: null,
    } as never);
    const dirOk = await f.req("GET", `/api/connections/${f.connectionId}/directories?workspaceId=ws_1&query=src&includeFiles=1`);
    expect(dirOk.status).toBe(200);
    expect(await dirOk.json()).toMatchObject({
      entries: [{ path: "src/index.ts", kind: "file" }, { path: "src/components", kind: "directory" }],
    });
    f.mock.access.getDirectorySuggestions = origDirs;

    // B3: Subagents aggregates provider subagents + timeline read (SDK rows shape + error check)
    const subs = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_free/subagents`);
    expect(subs.status).toBe(200);
    expect(((await subs.json()) as { subagents: Array<{ id: string }> }).subagents.map((s) => s.id)).toContain("psub_1");

    const subTl = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_free/subagents/psub_1/timeline`);
    expect(subTl.status).toBe(200);
    expect(((await subTl.json()) as { entries: Array<{ text: string }> }).entries[0]?.text).toBe("Subagent reply");

    const origSubTl = f.mock.access.fetchProviderSubagentTimeline;
    f.mock.access.fetchProviderSubagentTimeline = async () => ({ rows: [], hasOlder: false, error: "subagent failed" } as never);
    const subTlErr = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_free/subagents/psub_1/timeline`);
    expect(subTlErr.status).toBe(200);
    expect(((await subTlErr.json()) as { entries: unknown[] }).entries).toEqual([]);
    f.mock.access.fetchProviderSubagentTimeline = origSubTl;

    // B12: WorkspaceRecoveryState discriminated union
    const rec = await f.req("GET", `/api/connections/${f.connectionId}/workspaces/ws_1/recovery`);
    expect(rec.status).toBe(200);
    expect(await rec.json()).toMatchObject({ kind: "recoverable", workspaceId: "ws_1", branch: "feat/demo" });

    // B5: archive inspect failure -> 503; archiveWorkspace transport failure -> 202 unknown
    f.mock.access.inspectWorkspaceArchive = async () => { throw new Error("inspect timeout"); };
    const inspErr = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(inspErr.status).toBe(503);
    f.mock.access.inspectWorkspaceArchive = async () => ({
      results: [{ workspaceId: "ws_1", warnings: [], hasRunningAgents: false, hasUncommittedChanges: false, hasUnpushedCommits: false, error: null }],
    } as never);
    f.mock.access.archiveWorkspace = async () => { throw new Error("socket closed mid-archive"); };
    const archUnknown = await f.req("POST", `/api/connections/${f.connectionId}/workspaces/ws_1/archive`);
    expect(archUnknown.status).toBe(202);
    expect(await archUnknown.json()).toMatchObject({ status: "unknown", reason: "unconfirmed" });

    // B6: projectSafeImages excludes non-image uploaded_file and redacts fileName
    const origTl = f.mock.access.fetchAgentTimeline;
    f.mock.access.fetchAgentTimeline = async (agentId) => ({
      agentId,
      epoch: "ep_1",
      agent: f.mock.agents.get(agentId) as never,
      entries: [{
        provider: "codex",
        timestamp: "2026-12-07T00:00:00.000Z",
        seqStart: 1,
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
        collapsed: ["identity"],
        item: {
          type: "user_message",
          text: "with files",
          messageId: "msg_files",
          attachments: [
            { type: "uploaded_file", id: "att_img_1", path: "/secret/a.png", fileName: "shot.png", mimeType: "image/png", size: 1234 },
            { type: "uploaded_file", id: "att_pdf_1", path: "/secret/b.pdf", fileName: "doc.pdf", mimeType: "application/pdf", size: 5678 },
          ],
        },
      }],
      hasOlder: false,
      hasNewer: false,
    } as never);
    const tlFiles = await f.req("GET", `/api/connections/${f.connectionId}/agents/agt_free/timeline`);
    expect(tlFiles.status).toBe(200);
    const tlFilesJson = await tlFiles.json() as { entries: Array<{ images?: Array<{ id?: string; mimeType?: string; fileName?: string; path?: string }> }> };
    expect(tlFilesJson.entries[0]?.images).toHaveLength(1);
    expect(tlFilesJson.entries[0]?.images?.[0]?.id).toBe("att_img_1");
    expect(tlFilesJson.entries[0]?.images?.[0]?.mimeType).toBe("image/png");
    expect(tlFilesJson.entries[0]?.images?.[0]?.path).toBeUndefined();
    f.mock.access.fetchAgentTimeline = origTl;

    // B12: Recent workspaces degrades cleanly with a real 2nd offline connection in degradedConnections
    const offlineRes = await f.req("POST", "/api/connections", {
      name: "Offline Host",
      driverType: "paseo",
      url: "ws://127.0.0.1:16769/ws",
      watchEnabled: false,
    });
    expect(offlineRes.status).toBe(201);
    const offlineId = ((await offlineRes.json()) as { connection: { id: string } }).connection.id;
    const recent = await f.req("GET", "/api/workspaces/recent?limit=4");
    expect(recent.status).toBe(200);
    const recentJson = await recent.json() as { workspaces: Array<{ id: string }>; degradedConnections: string[] };
    expect(recentJson.workspaces[0]?.id).toBe("ws_1");
    expect(recentJson.degradedConnections).toContain(offlineId);
  });
});
