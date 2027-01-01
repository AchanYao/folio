import { createServer, type Server } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket as WsClient, WebSocketServer } from "ws";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { WorkspaceTerminalManagerOptions } from "../server/api/human/workspace-terminal-manager.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import {
  EMPTY_HOST_CONTROL_FEATURES,
  registerDaemonAccess,
  type DaemonControlAccess,
  type DaemonTerminalEntry,
  type DaemonTerminalInputMessage,
  type DaemonTerminalObservation,
  type DaemonTerminalRestoreOptions,
  type DaemonTerminalStreamEvent,
  type DaemonWorkspaceEntry,
} from "../server/paseo/daemon-registry.js";
import {
  MAX_WORKSPACE_TERMINALS,
  WORKSPACE_TERMINAL_CLOSE_CODES,
} from "../shared/dto/workspace-terminals.js";
import { catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const resources: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const res of resources.splice(0).reverse()) {
    await res.close();
  }
});

type MockObservationHandle = {
  terminalId: string;
  restore?: DaemonTerminalRestoreOptions;
  signal?: AbortSignal;
  receive: (event: DaemonTerminalStreamEvent) => void;
  emitExit: (error?: string) => void;
  resolveReady: (error?: string | null) => void;
  rejectReady: (err: Error) => void;
  releaseCount: number;
};

type MockTerminalHostState = {
  supported: boolean;
  workspace: DaemonWorkspaceEntry | null;
  terminals: DaemonTerminalEntry[];
  nextId: number;
  inputs: Array<{ terminalId: string; message: DaemonTerminalInputMessage }>;
  createdCalls: Array<{ cwd: string; options: unknown }>;
  killedIds: string[];
  observations: MockObservationHandle[];
  connectionListeners: Set<(status: { status: string }) => void>;
  autoResolveReady: boolean;
  readyError: string | null;
  onCreate?: () => Promise<void> | void;
};

function createMockHostState(overrides: Partial<MockTerminalHostState> = {}): MockTerminalHostState {
  return {
    supported: true,
    workspace: {
      id: "ws_term_1",
      name: "feat-b2-t7",
      workspaceKind: "worktree",
      workspaceDirectory: "/repo/.worktrees/wt-term",
      projectRootPath: "/repo",
      archivingAt: null,
    } as unknown as DaemonWorkspaceEntry,
    terminals: [
      {
        id: "term_ext_1",
        name: "zsh",
        cwd: "/repo/.worktrees/wt-term",
        workspaceId: "ws_term_1",
        title: "External Shell",
        createdAt: "2027-01-01T10:00:00.000Z",
        isScript: false,
      },
    ],
    nextId: 1,
    inputs: [],
    createdCalls: [],
    killedIds: [],
    observations: [],
    connectionListeners: new Set(),
    autoResolveReady: true,
    readyError: null,
    ...overrides,
  };
}

function attachMockTerminalAccess(session: object, state: MockTerminalHostState): void {
  const access: DaemonControlAccess = {
    getServerInfoFeatures: () => ({
      ...EMPTY_HOST_CONTROL_FEATURES,
      workspaceTerminals: state.supported,
    }),
    fetchWorkspaces: async () => ({ entries: state.workspace ? [state.workspace] : [], pageInfo: { hasMore: false, nextCursor: null } }),
    findWorkspace: async (id) => (state.workspace && state.workspace.id === id ? state.workspace : null),
    createWorkspace: async () => { throw new Error("unused"); },
    setWorkspaceTitle: async () => { throw new Error("unused"); },
    inspectWorkspaceArchive: async () => { throw new Error("unused"); },
    archiveWorkspace: async () => { throw new Error("unused"); },
    undoWorkspaceArchive: async () => { throw new Error("unused"); },
    inspectWorkspaceRecovery: async () => { throw new Error("unused"); },
    restoreWorkspace: async () => { throw new Error("unused"); },
    getDirectorySuggestions: async () => ({ directories: [], entries: [], error: null } as never),
    getBranchSuggestions: async () => ({ branches: [], error: null }),
    fetchAgent: async () => null,
    createAgent: async () => { throw new Error("unused"); },
    refreshAgent: async () => undefined,
    sendMessage: async () => ({ deliveryStatus: "queued" }),
    cancelAgent: async () => undefined,
    listAgentQueue: async () => ({ held: false, items: [] }),
    withdrawAgentQueueItem: async () => ({ withdrawn: false, reason: "not_found" }),
    promoteAgentQueueItem: async () => ({ promoted: false, reason: "not_found" }),
    applyAgentConfig: async () => undefined,
    setAgentModel: async () => undefined,
    setAgentMode: async () => undefined,
    setAgentThinkingOption: async () => undefined,
    switchAgentProvider: async () => ({ deliveryStatus: "queued" }),
    listCommands: async () => ({ commands: [], error: null } as never),
    uploadFile: async () => { throw new Error("unused"); },
    buildAgentForkContext: async () => { throw new Error("unused"); },
    rewindAgent: async () => { throw new Error("unused"); },
    listProviderSubagents: async () => ({ subagents: [] } as never),
    fetchProviderSubagentTimeline: async () => ({ entries: [], hasOlder: false } as never),
    fetchAgentTimeline: async () => ({ entries: [], hasOlder: false, epoch: "ep1" } as never),
    subscribeConnectionStatus: (listener) => {
      state.connectionListeners.add(listener);
      return () => { state.connectionListeners.delete(listener); };
    },
    listTerminals: async (cwd) => ({
      requestId: "req_list",
      ...(cwd ? { cwd } : {}),
      terminals: [...state.terminals],
    }),
    createTerminal: async (cwd, _name, _reqId, options) => {
      if (state.onCreate) await state.onCreate();
      state.createdCalls.push({ cwd, options });
      const id = `term_folio_${state.nextId++}`;
      const entry = {
        id,
        name: `shell-${id}`,
        cwd,
        workspaceId: options?.workspaceId,
        createdAt: "2027-01-01T10:05:00.000Z",
        isScript: false,
      };
      state.terminals.push(entry);
      return { requestId: "req_create", terminal: entry, error: null };
    },
    killTerminal: async (terminalId) => {
      state.killedIds.push(terminalId);
      const idx = state.terminals.findIndex((t) => t.id === terminalId);
      if (idx === -1) return { requestId: "req_kill", terminalId, success: false };
      state.terminals.splice(idx, 1);
      return { requestId: "req_kill", terminalId, success: true };
    },
    sendTerminalInput: (terminalId, message) => {
      state.inputs.push({ terminalId, message });
    },
    observeTerminal: (terminalId, receive, options): DaemonTerminalObservation => {
      let resolveReadyFn!: (val: { terminalId: string; slot: number; subscriptionId: string; error: null; requestId: string } | { terminalId: string; error: string; requestId: string }) => void;
      let rejectReadyFn!: (err: Error) => void;
      const ready = new Promise<{ terminalId: string; slot: number; subscriptionId: string; error: null; requestId: string } | { terminalId: string; error: string; requestId: string }>((res, rej) => {
        resolveReadyFn = res;
        rejectReadyFn = rej;
      });
      const observers = new Set<(msg: SessionOutboundMessage) => void>();
      const handle: MockObservationHandle = {
        terminalId,
        restore: options?.restore,
        signal: options?.signal,
        receive,
        releaseCount: 0,
        emitExit(error) {
          const msg = {
            type: "terminal_stream_exit",
            payload: {
              terminalId,
              ...(error ? { error } : {}),
            },
          } as unknown as SessionOutboundMessage;
          for (const cb of observers) cb(msg);
        },
        resolveReady(error = null) {
          if (error) {
            resolveReadyFn({ terminalId, error, requestId: "req_sub" });
          } else {
            resolveReadyFn({ terminalId, slot: 1, subscriptionId: `sub_${terminalId}`, error: null, requestId: "req_sub" });
          }
        },
        rejectReady(err) {
          rejectReadyFn(err);
        },
      };
      state.observations.push(handle);
      if (state.autoResolveReady) {
        queueMicrotask(() => handle.resolveReady(state.readyError));
      }
      return {
        subscriptionId: `sub_${terminalId}`,
        ready,
        subscribe(observer) {
          observers.add(observer.update);
          return () => { observers.delete(observer.update); };
        },
        async release() {
          handle.releaseCount += 1;
          observers.clear();
        },
      };
    },
  };
  registerDaemonAccess(session, access);
}

async function setupTaskWithTerminalHost(options?: {
  demo?: boolean;
  hostState?: MockTerminalHostState;
  terminalOptions?: WorkspaceTerminalManagerOptions;
  workspaceId?: string | null;
  isolateWorkspace?: boolean;
}) {
  const hostState = options?.hostState ?? createMockHostState();
  const root = await mkdtemp(path.join(tmpdir(), options?.demo ? "folio-term-demo-" : "folio-term-desk-"));
  const dataDir = path.join(root, options?.demo ? "demo" : "desk");
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = openFolio(
    { DESK_DEMO: options?.demo ? "1" : "0", DESK_DATA_DIR: dataDir },
    {
      opener: () => session,
      waitTimeoutMs: 30,
      terminalOptions: options?.terminalOptions,
    },
  );
  resources.push({
    close: async () => {
      await desk.close();
      await cleanup(root);
    },
  });

  const connId = catalogConnectionFor(desk.store);
  const conn = desk.store.connections.getConnection(connId)!;
  await desk.bridge.watch(conn.id);
  attachMockTerminalAccess(session, hostState);

  const projectId = desk.store.tasks.ensureDefaultProject().id;
  const now = new Date().toISOString();
  const runId = "run_term_1";
  const workspaceId = options?.workspaceId === undefined ? "ws_term_1" : options.workspaceId;

  const setupAuth = options?.demo
    ? await login(desk.app, "demo-owner")
    : await (async () => {
        const res = await desk.app.request("http://localhost/api/auth/me");
        const setCookie = res.headers.get("set-cookie") ?? "";
        const m = /folio_session=([^;]+)/.exec(setCookie);
        const body = (await res.json()) as { csrf: string };
        return { cookie: `folio_session=${m![1]}`, csrf: body.csrf };
      })();
  const setupHeaders = {
    cookie: setupAuth.cookie,
    "x-desk-csrf": setupAuth.csrf,
    origin: "http://localhost",
    "content-type": "application/json",
  };

  const tplRes = await desk.app.request("http://localhost/api/templates", {
    method: "POST",
    headers: setupHeaders,
    body: JSON.stringify({
      name: `TermTpl-${Math.random().toString(36).slice(2, 8)}`,
      catalogConnectionId: conn.id,
      stages: [
        {
          name: "Dev",
          kind: "agent",
          connectionId: conn.id,
          cwd: "/repo/.worktrees/wt-term",
          provider: "codex/gpt-5",
          isolateWorkspace: options?.isolateWorkspace !== false,
          promptTemplate: "go",
          autoAdvance: true,
        },
      ],
    }),
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;

  const taskRes = await desk.app.request("http://localhost/api/tasks", {
    method: "POST",
    headers: setupHeaders,
    body: JSON.stringify({
      projectId,
      title: "Terminal test task",
      description: "",
      priority: "none",
      templateId,
    }),
  });
  expect(taskRes.status).toBe(201);
  const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
  desk.store.workflow.bindTaskTemplate(taskId, templateId, now);
  const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
  const stageId = stage.id;

  desk.store.runs.insertStageRun({
    id: runId,
    task_id: taskId,
    task_stage_id: stageId,
    attempt: 1,
    kind: "agent",
    status: "running",
    driver_type: "paseo",
    connection_id: conn.id,
    paseo_agent_id: "ag_term_1",
    paseo_agent_title: "Coder",
    paseo_workspace_id: workspaceId,
    paseo_endpoint_generation: conn.endpoint_generation,
    provider: "codex/gpt-5",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: null,
    cwd: "/repo/.worktrees/wt-term",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    active_running_since: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
  });
  desk.store.tasks.updateTask(taskId, {
    status: "in_progress",
    workflow_state: "running",
    current_stage_id: stageId,
    current_run_id: runId,
    updated_at: now,
  });
  desk.store.workflow.updateTaskStage(stageId, { status: "active", updated_at: now });

  return { desk, hostState, conn, taskId, stageId, runId };
}

async function startHttpServerForDesk(
  desk: OpenedFolio,
  options?: { allowUnhandledUpgrade?: boolean; isReady?: () => boolean },
): Promise<{ server: Server; port: number; baseUrl: string; wsBaseUrl: string }> {
  const server = createServer(getRequestListener(desk.app.fetch));
  server.on("upgrade", (req, socket, head) => {
    void desk.handleUpgrade(req, socket, head, options);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  resources.push({
    close: async () => {
      await desk.closeUpgrades();
      server.close();
      server.closeAllConnections?.();
    },
  });
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
  };
}

async function bootstrapPassphraseFreeSession(baseUrl: string): Promise<{ cookie: string; csrf: string; sessionId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/me`);
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /folio_session=([^;]+)/.exec(setCookie);
  if (!match) throw new Error("Expected folio_session cookie from /api/auth/me");
  const body = (await res.json()) as { csrf: string };
  return { cookie: `folio_session=${match[1]}`, csrf: body.csrf, sessionId: match[1] };
}

function connectWs(url: string, headers: Record<string, string>): Promise<
  | { ok: true; ws: WsClient; frames: Array<{ isBinary: boolean; payload: string | Buffer }> }
  | { ok: false; status: number }
> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(url, { headers });
    const frames: Array<{ isBinary: boolean; payload: string | Buffer }> = [];
    ws.on("message", (data, isBinary) => {
      frames.push({
        isBinary,
        payload: isBinary ? Buffer.from(data as Buffer) : data.toString("utf8"),
      });
    });
    const onOpen = () => {
      ws.off("unexpected-response", onUnexpected);
      ws.off("error", onError);
      resolve({ ok: true, ws, frames });
    };
    const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
      ws.off("open", onOpen);
      ws.off("error", onError);
      resolve({ ok: false, status: res.statusCode ?? 0 });
    };
    const onError = (err: Error) => {
      ws.off("open", onOpen);
      ws.off("unexpected-response", onUnexpected);
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("unexpected-response", onUnexpected);
    ws.once("error", onError);
  });
}

describe("workspace terminals HTTP + WS API (v1.1 contract)", () => {
  it("enforces Demo 403, Webhook 400, host unsupported 200/409, and zero agent/MCP reachability", async () => {
    // 1. Demo mode hard block across all HTTP + WS routes
    const demoSetup = await setupTaskWithTerminalHost({ demo: true });
    const demoSrv = await startHttpServerForDesk(demoSetup.desk);
    const demoSession = await login(demoSetup.desk.app, "demo-owner");
    const demoHeaders = {
      cookie: demoSession.cookie,
      "x-desk-csrf": demoSession.csrf,
      origin: "http://localhost",
      "content-type": "application/json",
    };

    const demoGet = await demoSetup.desk.app.request(`/api/tasks/${demoSetup.taskId}/workspace/terminals`, {
      headers: { cookie: demoSession.cookie },
    });
    expect(demoGet.status).toBe(403);
    expect(((await demoGet.json()) as { error: { code: string } }).error.code).toBe("demo_readonly");

    const demoPost = await demoSetup.desk.app.request(`/api/tasks/${demoSetup.taskId}/workspace/terminals`, {
      method: "POST",
      headers: demoHeaders,
      body: JSON.stringify({ expectedRunId: demoSetup.runId }),
    });
    expect(demoPost.status).toBe(403);

    const demoTicket = await demoSetup.desk.app.request(`/api/tasks/${demoSetup.taskId}/workspace/terminals/term_ext_1/ticket`, {
      method: "POST",
      headers: demoHeaders,
      body: JSON.stringify({ expectedRunId: demoSetup.runId }),
    });
    expect(demoTicket.status).toBe(403);

    const demoDel = await demoSetup.desk.app.request(
      `/api/tasks/${demoSetup.taskId}/workspace/terminals/term_ext_1?expectedRunId=${demoSetup.runId}`,
      { method: "DELETE", headers: demoHeaders },
    );
    expect(demoDel.status).toBe(403);

    const demoWs = await connectWs(
      `${demoSrv.wsBaseUrl}/api/tasks/${demoSetup.taskId}/workspace/terminals/term_ext_1/ws?ticket=fake`,
      { origin: demoSrv.baseUrl, cookie: demoSession.cookie },
    );
    expect(demoWs).toEqual({ ok: false, status: 403 });

    // 2. Host unsupported returns 200 supported=false on GET and 409 terminal_unsupported on POST/ticket/DELETE
    const unsupState = createMockHostState({ supported: false });
    const unsup = await setupTaskWithTerminalHost({ hostState: unsupState });
    const unsupSrv = await startHttpServerForDesk(unsup.desk);
    const auth = await bootstrapPassphraseFreeSession(unsupSrv.baseUrl);
    const unsupList = await fetch(`${unsupSrv.baseUrl}/api/tasks/${unsup.taskId}/workspace/terminals`, {
      headers: { cookie: auth.cookie },
    });
    expect(unsupList.status).toBe(200);
    expect(await unsupList.json()).toMatchObject({
      supported: false,
      unsupportedReason: "host_unsupported",
      maxTerminals: MAX_WORKSPACE_TERMINALS,
      terminals: [],
    });

    const unsupCreate = await fetch(`${unsupSrv.baseUrl}/api/tasks/${unsup.taskId}/workspace/terminals`, {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: unsupSrv.baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ expectedRunId: unsup.runId }),
    });
    expect(unsupCreate.status).toBe(409);
    expect(((await unsupCreate.json()) as { error: { code: string } }).error.code).toBe("terminal_unsupported");

    // 3. Webhook driver returns 400 unsupported_driver_capability
    const whConnRes = await fetch(`${unsupSrv.baseUrl}/api/connections`, {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: unsupSrv.baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ name: "HookHost", driverType: "webhook", url: "https://hooks.example.test/run" }),
    });
    expect(whConnRes.status).toBe(201);
    const whConnId = ((await whConnRes.json()) as { connection: { id: string } }).connection.id;
    const whRunId = "run_webhook_1";
    const nowIso = new Date().toISOString();
    unsup.desk.store.runs.insertStageRun({
      id: whRunId,
      task_id: unsup.taskId,
      task_stage_id: unsup.stageId,
      attempt: 2,
      kind: "agent",
      status: "running",
      driver_type: "webhook",
      connection_id: whConnId,
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      provider: null,
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      pending_switch_json: null,
      rejection_json: null,
      cwd: null,
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: nowIso,
      active_running_since: nowIso,
      finished_at: null,
      updated_at: nowIso,
      auto_reject_parked: 0,
    });
    unsup.desk.store.tasks.updateTask(unsup.taskId, { current_run_id: whRunId, updated_at: nowIso });
    const webhookRes = await fetch(`${unsupSrv.baseUrl}/api/tasks/${unsup.taskId}/workspace/terminals`, {
      headers: { cookie: auth.cookie },
    });
    expect(webhookRes.status).toBe(400);
    expect(((await webhookRes.json()) as { error: { code: string } }).error.code).toBe("unsupported_driver_capability");

    // 4. Zero agent API / MCP / share reachability
    expect(unsup.desk.app.routes.some((r) => r.path.startsWith("/api/agent/") && r.path.includes("terminal"))).toBe(false);
    expect(unsup.desk.app.routes.some((r) => r.path.startsWith("/api/share") && r.path.includes("terminal"))).toBe(false);
    const agentRes = await unsup.desk.app.request(`/api/agent/v1/tasks/${unsup.taskId}/workspace/terminals`);
    expect([401, 404]).toContain(agentRes.status);
    const shareRes = await unsup.desk.app.request(`/api/share/nonexistent/workspace/terminals`);
    expect(shareRes.status).toBe(404);
  });

  it("enforces strict human auth, passphrase-free daily mode, workspace cap (6), authoritative cwd, and cross-workspace IDOR 404", async () => {
    const hostState = createMockHostState({
      terminals: [
        {
          id: "term_ext_1",
          name: "zsh",
          cwd: "/repo/.worktrees/wt-term",
          workspaceId: "ws_term_1",
          title: "Local",
          isScript: false,
        },
        {
          id: "term_script_1",
          name: "dev-server",
          cwd: "/repo/.worktrees/wt-term",
          workspaceId: "ws_term_1",
          isScript: true,
        },
        {
          // Belongs to ANOTHER workspace — must be filtered out and rejected with 404 on ticket/delete/WS!
          id: "term_other_ws",
          name: "secret-shell",
          cwd: "/repo/.worktrees/wt-other",
          workspaceId: "ws_other_999",
          isScript: false,
        },
      ],
    });
    const { desk, taskId, runId } = await setupTaskWithTerminalHost({ hostState });
    const srv = await startHttpServerForDesk(desk);

    // Daily passphrase-free instance works via /api/auth/me self-bootstrapped session.
    const sess = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const strictHeaders = {
      cookie: sess.cookie,
      "x-desk-csrf": sess.csrf,
      origin: srv.baseUrl,
      "content-type": "application/json",
    };

    // Missing Origin on POST rejected with 403
    const noOrigin = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals`, {
      method: "POST",
      headers: { cookie: sess.cookie, "x-desk-csrf": sess.csrf, "content-type": "application/json" },
      body: JSON.stringify({ expectedRunId: runId }),
    });
    expect(noOrigin.status).toBe(403);

    // GET filters out other workspace's terminal and marks external + script as origin="external"
    const listRes = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals?runId=${runId}`, {
      headers: { cookie: sess.cookie },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { supported: boolean; terminals: Array<{ id: string; origin: string; isScript: boolean }> };
    expect(listBody.supported).toBe(true);
    expect(listBody.terminals.map((t) => t.id)).toEqual(["term_ext_1", "term_script_1"]);
    expect(listBody.terminals.every((t) => t.origin === "external")).toBe(true);

    // IDOR: requesting ticket or DELETE for term_other_ws returns 404 without calling killTerminal
    const idorTicket = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals/term_other_ws/ticket`, {
      method: "POST",
      headers: strictHeaders,
      body: JSON.stringify({ expectedRunId: runId }),
    });
    expect(idorTicket.status).toBe(404);
    const idorDel = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals/term_other_ws?expectedRunId=${runId}`, {
      method: "DELETE",
      headers: strictHeaders,
    });
    expect(idorDel.status).toBe(404);
    expect(hostState.killedIds).toEqual([]);

    // POST ignores client-supplied cwd/workspaceId/command/args and enforces authoritative root & workspaceId
    const createRes = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals`, {
      method: "POST",
      headers: strictHeaders,
      body: JSON.stringify({
        expectedRunId: runId,
        cols: 120,
        rows: 36,
        cwd: "/etc",
        workspaceId: "ws_other_999",
        command: "rm",
        args: ["-rf", "/"],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { terminal: { id: string; origin: string } };
    expect(created.terminal.origin).toBe("folio");
    expect(hostState.createdCalls[0]).toEqual({
      cwd: "/repo/.worktrees/wt-term",
      options: { workspaceId: "ws_term_1", size: { rows: 36, cols: 120 } },
    });

    // Create 3 more to hit max 6 (2 existing + 1 created + 3 = 6), then 7th fails with 409 terminal_limit_reached
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals`, {
        method: "POST",
        headers: strictHeaders,
        body: JSON.stringify({ expectedRunId: runId }),
      });
      expect(r.status).toBe(201);
    }
    const seventh = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals`, {
      method: "POST",
      headers: strictHeaders,
      body: JSON.stringify({ expectedRunId: runId }),
    });
    expect(seventh.status).toBe(409);
    expect(((await seventh.json()) as { error: { code: string } }).error.code).toBe("terminal_limit_reached");

    // DELETE owned terminal succeeds
    const delRes = await fetch(
      `${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals/${created.terminal.id}?expectedRunId=${runId}`,
      { method: "DELETE", headers: strictHeaders },
    );
    expect(delRes.status).toBe(200);
    expect(hostState.killedIds).toContain(created.terminal.id);
  });

  it("enforces strict path boundary containment when workspaceId is null (prevents /repo matching /repo-2)", async () => {
    const hostState = createMockHostState({
      workspace: null,
      terminals: [
        { id: "term_inside", name: "in", cwd: "/repo/.worktrees/wt-term/sub" },
        { id: "term_sibling", name: "sib", cwd: "/repo/.worktrees/wt-term-2" },
      ],
    });
    const { desk, taskId, runId } = await setupTaskWithTerminalHost({
      hostState,
      workspaceId: null,
      isolateWorkspace: false,
    });
    const srv = await startHttpServerForDesk(desk);
    const auth = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const res = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals?runId=${runId}`, {
      headers: { cookie: auth.cookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { terminals: Array<{ id: string }> };
    expect(body.terminals.map((t) => t.id)).toEqual(["term_inside"]);
  });

  it("validates WS upgrade gates (C1 HMR isolation, C2 concurrent replay/cross-session/expiry, Origin/Host) and full binary+JSON protocol (v1.1 #4 replay before ready)", async () => {
    let nowMs = 1_700_000_000_000;
    const hostState = createMockHostState({ autoResolveReady: false });
    const { desk, taskId, runId } = await setupTaskWithTerminalHost({
      hostState,
      terminalOptions: { ticketTtlMs: 30_000, now: () => nowMs },
    });
    const srv = await startHttpServerForDesk(desk, { allowUnhandledUpgrade: false });
    const sessA = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const sessB = await bootstrapPassphraseFreeSession(srv.baseUrl);

    const issueTicket = async (sess: { cookie: string; csrf: string }) => {
      const r = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ticket`, {
        method: "POST",
        headers: { cookie: sess.cookie, "x-desk-csrf": sess.csrf, origin: srv.baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ expectedRunId: runId, cols: 100, rows: 30 }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { ticket: string }).ticket;
    };

    // C1: unknown upgrade path in prod mode returns 404
    const unknownRes = await connectWs(`${srv.wsBaseUrl}/not-a-terminal-ws`, { origin: srv.baseUrl, cookie: sessA.cookie });
    expect(unknownRes).toEqual({ ok: false, status: 404 });

    // Origin mismatch -> 403
    const t0 = await issueTicket(sessA);
    const badOrigin = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(t0)}`,
      { origin: "http://evil.example", cookie: sessA.cookie },
    );
    expect(badOrigin).toEqual({ ok: false, status: 403 });

    // Cross-session ticket -> 401 (and consumes ticket)
    const tCross = await issueTicket(sessA);
    const crossRes = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tCross)}`,
      { origin: srv.baseUrl, cookie: sessB.cookie },
    );
    expect(crossRes).toEqual({ ok: false, status: 401 });

    // Expired ticket -> 401
    const tExp = await issueTicket(sessA);
    nowMs += 31_000;
    const expRes = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tExp)}`,
      { origin: srv.baseUrl, cookie: sessA.cookie },
    );
    expect(expRes).toEqual({ ok: false, status: 401 });

    // C2: Concurrent double handshake on the exact same Ticket -> strictly 1 succeeds, 1 gets 401
    const tRace = await issueTicket(sessA);
    const wsUrl = `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tRace)}`;
    const [r1, r2] = await Promise.all([
      connectWs(wsUrl, { origin: srv.baseUrl, cookie: sessA.cookie }),
      connectWs(wsUrl, { origin: srv.baseUrl, cookie: sessA.cookie }),
    ]);
    const winners = [r1, r2].filter((r): r is Extract<typeof r1, { ok: true }> => r.ok);
    const losers = [r1, r2].filter((r): r is { ok: false; status: number } => !r.ok);
    expect(winners.length).toBe(1);
    expect(losers).toEqual([{ ok: false, status: 401 }]);

    const ws = winners[0]!.ws;
    const received = winners[0]!.frames;

    // Wait briefly for observeTerminal to attach
    await vi.waitFor(() => expect(hostState.observations.length).toBe(1));
    const obs = hostState.observations[0]!;
    expect(obs.restore).toEqual({ mode: "full-snapshot", size: { rows: 30, cols: 100 } });

    // v1.1 #4: Replay frames arrive BEFORE observation.ready resolves — forwarded in exact order!
    obs.receive({ terminalId: "term_ext_1", subscriptionId: "sub_1", type: "replay", replay: { type: "begin", rows: 30, cols: 100 } });
    obs.receive({ terminalId: "term_ext_1", subscriptionId: "sub_1", type: "replay", replay: { type: "data", data: new TextEncoder().encode("历史输出\r\n") } });
    obs.receive({ terminalId: "term_ext_1", subscriptionId: "sub_1", type: "replay", replay: { type: "end" } });
    obs.resolveReady(null);

    await vi.waitFor(() => expect(received.length).toBe(4));
    expect(JSON.parse(received[0]!.payload as string)).toMatchObject({ type: "replay_begin", rows: 30, cols: 100 });
    expect(received[1]!.isBinary).toBe(true);
    expect((received[1]!.payload as Buffer).toString("utf8")).toBe("历史输出\r\n");
    expect(JSON.parse(received[2]!.payload as string)).toEqual({ type: "replay_end" });
    expect(JSON.parse(received[3]!.payload as string)).toEqual({ type: "ready", terminalId: "term_ext_1", stageRunId: runId });

    // C->S input + resize + ping
    ws.send(JSON.stringify({ type: "input", data: "echo 你好\n" }));
    ws.send(JSON.stringify({ type: "resize", cols: 132, rows: 40, intent: "claim" }));
    ws.send(JSON.stringify({ type: "ping" }));
    await vi.waitFor(() => expect(hostState.inputs.length).toBe(2));
    expect(hostState.inputs[0]).toEqual({ terminalId: "term_ext_1", message: { type: "input", data: "echo 你好\n" } });
    expect(hostState.inputs[1]).toEqual({ terminalId: "term_ext_1", message: { type: "resize", cols: 132, rows: 40, intent: "claim" } });
    await vi.waitFor(() => expect(received.some((m) => !m.isBinary && m.payload === JSON.stringify({ type: "pong" }))).toBe(true));

    // Normal close releases observation without killing PTY
    const closed = once(ws, "close");
    ws.close(WORKSPACE_TERMINAL_CLOSE_CODES.NORMAL);
    await closed;
    await vi.waitFor(() => expect(obs.releaseCount).toBe(1));
    expect(hostState.killedIds).toEqual([]);

    // C->S Binary frame rejected with 1003
    const tBin = await issueTicket(sessA);
    const binConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tBin)}`,
      { origin: srv.baseUrl, cookie: sessA.cookie },
    );
    expect(binConn.ok).toBe(true);
    if (binConn.ok) {
      const binClose = once(binConn.ws, "close");
      binConn.ws.send(Buffer.from([1, 2, 3]), { binary: true });
      const [code] = await binClose;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.UNSUPPORTED_DATA);
    }

    // C->S Oversized input (>32 KiB) rejected with 1008
    const tBig = await issueTicket(sessA);
    const bigConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tBig)}`,
      { origin: srv.baseUrl, cookie: sessA.cookie },
    );
    expect(bigConn.ok).toBe(true);
    if (bigConn.ok) {
      const bigClose = once(bigConn.ws, "close");
      bigConn.ws.send(JSON.stringify({ type: "input", data: "a".repeat(33 * 1024) }));
      const [code] = await bigClose;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.POLICY_VIOLATION);
    }
  });

  it("handles C4 post-await logout/run-drift race, v1.1 #5b slot exhaustion, #5 heartbeat session expiry, logout, exit, and #3 shutdown closeUpgrades", async () => {
    let hookAction: (() => void) | null = null;
    const hostState = createMockHostState();
    const { desk, taskId, runId } = await setupTaskWithTerminalHost({
      hostState,
      terminalOptions: {
        heartbeatIntervalMs: 80,
        beforeUpgradeRecheck: () => {
          hookAction?.();
          hookAction = null;
        },
      },
    });
    const srv = await startHttpServerForDesk(desk);
    const sess = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const issue = async (s = sess) => {
      const r = await fetch(`${srv.baseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ticket`, {
        method: "POST",
        headers: { cookie: s.cookie, "x-desk-csrf": s.csrf, origin: srv.baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ expectedRunId: runId }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { ticket: string }).ticket;
    };

    // C4: Session deleted during await -> 401 before handleUpgrade, observeTerminal NOT called
    const sessLogout = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const tLogoutRace = await issue(sessLogout);
    hookAction = () => { desk.store.auth.deleteSession(sessLogout.sessionId); };
    const logoutRaceRes = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tLogoutRace)}`,
      { origin: srv.baseUrl, cookie: sessLogout.cookie },
    );
    expect(logoutRaceRes).toEqual({ ok: false, status: 401 });
    expect(hostState.observations.length).toBe(0);

    // v1.1 #5b: daemon stream slot exhaustion -> error{code:"terminal_busy"} + close 4409
    hostState.readyError = "No terminal stream slots available";
    const tBusy = await issue();
    const busyConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tBusy)}`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(busyConn.ok).toBe(true);
    if (busyConn.ok) {
      const [code] = await once(busyConn.ws, "close");
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT);
      expect(
        busyConn.frames.some((f) => !f.isBinary && JSON.parse(f.payload as string).code === "terminal_busy"),
      ).toBe(true);
    }
    hostState.readyError = null;

    // UI logout (POST /api/auth/logout) immediately closes active WS with 4401 and releases
    const sessUiLogout = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const tUiLogout = await issue(sessUiLogout);
    const uiLogoutConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tUiLogout)}`,
      { origin: srv.baseUrl, cookie: sessUiLogout.cookie },
    );
    expect(uiLogoutConn.ok).toBe(true);
    if (uiLogoutConn.ok) {
      const obs = hostState.observations.at(-1)!;
      const closed = once(uiLogoutConn.ws, "close");
      const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { cookie: sessUiLogout.cookie, "x-desk-csrf": sessUiLogout.csrf, origin: srv.baseUrl },
      });
      expect(logoutRes.status).toBe(200);
      const [code] = await closed;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.UNAUTHORIZED);
      await vi.waitFor(() => expect(obs.releaseCount).toBe(1));
    }

    // Connection disconnect immediately closes active WS with 4409 and releases
    const tDisc = await issue();
    const discConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tDisc)}`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(discConn.ok).toBe(true);
    if (discConn.ok) {
      const obs = hostState.observations.at(-1)!;
      const closed = once(discConn.ws, "close");
      for (const listener of hostState.connectionListeners) listener({ status: "disconnected" });
      const [code] = await closed;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.CONFLICT);
      await vi.waitFor(() => expect(obs.releaseCount).toBe(1));
    }

    // C4: Task current_run_id drift during await rejects with 409 before handleUpgrade
    const tRunDrift = await issue();
    const beforeObsCount = hostState.observations.length;
    hookAction = () => {
      desk.store.tasks.updateTask(taskId, { current_run_id: "run_newer_2", updated_at: new Date().toISOString() });
    };
    const driftRes = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tRunDrift)}`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(driftRes).toEqual({ ok: false, status: 409 });
    expect(hostState.observations.length).toBe(beforeObsCount);
    // Restore current_run_id for remaining sub-checks
    desk.store.tasks.updateTask(taskId, { current_run_id: runId, updated_at: new Date().toISOString() });

    // v1.1 #5: CLI/DB session expiry detected by heartbeat -> closes 4401 and releases
    const sessHb = await bootstrapPassphraseFreeSession(srv.baseUrl);
    const tHb = await issue(sessHb);
    const hbConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tHb)}`,
      { origin: srv.baseUrl, cookie: sessHb.cookie },
    );
    expect(hbConn.ok).toBe(true);
    if (hbConn.ok) {
      const hbObs = hostState.observations.at(-1)!;
      const hbClosed = once(hbConn.ws, "close");
      // Simulate cross-process CLI session wipe (does not trigger onSessionDeleted)
      desk.store.auth.deleteSession(sessHb.sessionId);
      const [code] = await hbClosed;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.UNAUTHORIZED);
      await vi.waitFor(() => expect(hbObs.releaseCount).toBe(1));
    }

    // Remote terminal_stream_exit -> sends exit frame, closes 4410, releases
    const tExit = await issue();
    const exitConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tExit)}`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(exitConn.ok).toBe(true);
    if (exitConn.ok) {
      const exitObs = hostState.observations.at(-1)!;
      const closed = once(exitConn.ws, "close");
      exitObs.emitExit();
      const [code] = await closed;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.TERMINAL_EXITED);
      expect(exitConn.frames.some((f) => !f.isBinary && JSON.parse(f.payload as string).type === "exit")).toBe(true);
      await vi.waitFor(() => expect(exitObs.releaseCount).toBe(1));
    }

    // v1.1 #3: closeUpgrades() sends 1001 to active WS, releases observation, and rejects subsequent upgrades with 503
    const tShut = await issue();
    const shutConn = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=${encodeURIComponent(tShut)}`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(shutConn.ok).toBe(true);
    if (shutConn.ok) {
      const shutObs = hostState.observations.at(-1)!;
      const closed = once(shutConn.ws, "close");
      await desk.closeUpgrades();
      const [code] = await closed;
      expect(code).toBe(WORKSPACE_TERMINAL_CLOSE_CODES.GOING_AWAY);
      await vi.waitFor(() => expect(shutObs.releaseCount).toBe(1));
    }

    // C1 dev mode: allowUnhandledUpgrade=true leaves non-terminal WS upgrade untouched for Vite HMR
    const hmrWss = new WebSocketServer({ noServer: true });
    const hmrServer = createServer(getRequestListener(desk.app.fetch));
    hmrServer.on("upgrade", (req, socket, head) => {
      void desk.handleUpgrade(req, socket, head, { allowUnhandledUpgrade: true });
      if (req.url === "/__vite_hmr") {
        hmrWss.handleUpgrade(req, socket, head, (ws) => {
          ws.send("hmr-ok");
        });
      }
    });
    hmrServer.listen(0, "127.0.0.1");
    await once(hmrServer, "listening");
    const hmrPort = (hmrServer.address() as AddressInfo).port;
    resources.push({
      close: async () => {
        hmrWss.close();
        hmrServer.close();
        hmrServer.closeAllConnections?.();
      },
    });
    const hmrConn = await connectWs(`ws://127.0.0.1:${hmrPort}/__vite_hmr`, {});
    expect(hmrConn.ok).toBe(true);
    if (hmrConn.ok) {
      await vi.waitFor(() => expect(hmrConn.frames.some((f) => f.payload === "hmr-ok")).toBe(true));
      hmrConn.ws.close();
    }

    const afterClose = await connectWs(
      `${srv.wsBaseUrl}/api/tasks/${taskId}/workspace/terminals/term_ext_1/ws?ticket=anything`,
      { origin: srv.baseUrl, cookie: sess.cookie },
    );
    expect(afterClose).toEqual({ ok: false, status: 503 });
  });
});
