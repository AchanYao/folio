import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import {
  registerDaemonAccess,
  type DaemonCheckoutDiffPayload,
  type DaemonCheckoutStatusPayload,
  type DaemonControlAccess,
  type DaemonFileExplorerDirectoryPayload,
  type DaemonFileReadResult,
  type DaemonFileWriteResult,
  type DaemonWorkspaceEntry,
} from "../server/paseo/daemon-registry.js";
import { MAX_WORKSPACE_EDIT_BYTES, MAX_WORKSPACE_PREVIEW_BYTES } from "../shared/dto/workspace-tools.js";
import { authed, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

type MockFilesState = {
  workspace: DaemonWorkspaceEntry | null;
  listResult: DaemonFileExplorerDirectoryPayload;
  readResult: DaemonFileReadResult | Error;
  writeResult: DaemonFileWriteResult | Error;
  statusResult: DaemonCheckoutStatusPayload;
  diffResult: DaemonCheckoutDiffPayload;
  calls: Array<{ op: string; cwd: string; args: unknown[] }>;
};

function defaultMockState(): MockFilesState {
  return {
    workspace: {
      id: "ws_wt1",
      name: "feat-b2-t6",
      workspaceKind: "worktree",
      workspaceDirectory: "/repo/.worktrees/wt1",
      projectRootPath: "/repo",
      archivingAt: null,
    } as unknown as DaemonWorkspaceEntry,
    listResult: {
      path: ".",
      entries: [
        { name: ".git", path: ".git", kind: "file", size: 42, modifiedAt: "2026-12-31T00:00:00.000Z" },
        { name: ".GIT", path: ".GIT", kind: "directory", size: 0, modifiedAt: "2026-12-31T00:00:00.000Z" },
        { name: "node_modules", path: "node_modules", kind: "directory", size: 0, modifiedAt: "2026-12-31T00:00:00.000Z" },
        { name: "src", path: "src", kind: "directory", size: 0, modifiedAt: "2026-12-31T00:00:00.000Z" },
        { name: "README.md", path: "README.md", kind: "file", size: 12, modifiedAt: "2026-12-31T00:00:00.000Z" },
      ],
    },
    readResult: {
      bytes: new TextEncoder().encode("const ok = true;\n"),
      mime: "text/plain",
      size: 17,
      path: "src/app.ts",
      kind: "text",
      modifiedAt: "2026-12-31T10:00:00.000Z",
      revision: "rev_1",
    },
    writeResult: {
      status: "written",
      modifiedAt: "2026-12-31T10:01:00.000Z",
      size: 20,
      revision: "rev_2",
    },
    statusResult: {
      cwd: "/repo/.worktrees/wt1",
      error: null,
      requestId: "req_1",
      isGit: true,
      isPaseoOwnedWorktree: true,
      repoRoot: "/repo/.worktrees/wt1",
      mainRepoRoot: "/repo",
      currentBranch: "feat/b2-t6",
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 2, behind: 0 },
      aheadOfOrigin: 2,
      behindOfOrigin: 0,
      hasRemote: true,
      remoteUrl: null,
      worktreeRelativeCwd: "",
    } as unknown as DaemonCheckoutStatusPayload,
    diffResult: {
      cwd: "/repo/.worktrees/wt1",
      error: null,
      diffTooLarge: false,
      files: [
        {
          path: "src/app.ts",
          isNew: false,
          isDeleted: false,
          additions: 1,
          deletions: 1,
          status: "ok",
          hunks: [
            {
              oldStart: 1,
              oldCount: 1,
              newStart: 1,
              newCount: 1,
              lines: [
                { type: "remove", content: "const secret = 'tok_keep_content';", tokens: [{ content: "const", color: "#fff" }] },
                { type: "add", content: "const secret = 'tok_keep_content_2';", tokens: [{ content: "const", color: "#fff" }] },
              ],
            },
          ],
        },
      ],
    } as unknown as DaemonCheckoutDiffPayload,
    calls: [],
  };
}

function attachMockAccess(session: object, state: MockFilesState): void {
  const access = {
    getServerInfoFeatures: () => ({
      unarchiveAgent: false,
      uploadedImageAttachments: false,
      agentConfigApply: false,
      providerSwitching: false,
      nonAgentMessageQueue: false,
      timelineRewindOperations: false,
      providerSubagents: false,
      workspaceArchiveWarnings: false,
      workspaceArchiveUndo: false,
      workspaceRecovery: false,
      agentForkContext: false,
    }),
    findWorkspace: async () => state.workspace,
    listDirectory: async (cwd: string, p: string) => {
      state.calls.push({ op: "listDirectory", cwd, args: [p] });
      return state.listResult;
    },
    readFile: async (cwd: string, p: string, reqId?: string, maxBytes?: number, timeout?: number) => {
      state.calls.push({ op: "readFile", cwd, args: [p, reqId, maxBytes, timeout] });
      if (state.readResult instanceof Error) throw state.readResult;
      return state.readResult;
    },
    writeFile: async (input: { cwd: string; path: string; content: string; expectedModifiedAt: string; expectedRevision?: string }) => {
      state.calls.push({ op: "writeFile", cwd: input.cwd, args: [input] });
      if (state.writeResult instanceof Error) throw state.writeResult;
      return state.writeResult;
    },
    getCheckoutStatus: async (cwd: string) => {
      state.calls.push({ op: "getCheckoutStatus", cwd, args: [] });
      return state.statusResult;
    },
    getCheckoutDiff: async (cwd: string, compare: unknown) => {
      state.calls.push({ op: "getCheckoutDiff", cwd, args: [compare] });
      return state.diffResult;
    },
  } as unknown as DaemonControlAccess;
  registerDaemonAccess(session, access);
}

async function setupWorkspaceTask(options?: {
  demo?: boolean;
  driverType?: "paseo" | "webhook";
  workspaceId?: string | null;
  isolateWorkspace?: number;
  workspaceCreatedByFolio?: number;
  runKind?: "agent" | "human_only";
  taskStatus?: "in_progress" | "done" | "closed";
  workflowState?: "running" | "waiting_slot" | "completed" | "closed";
}) {
  const desk = await boot({ demo: options?.demo ?? false });
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const state = defaultMockState();
  const isWebhook = options?.driverType === "webhook";
  const connection = isWebhook
    ? await (async () => {
        const res = await desk.app.request("http://localhost/api/connections", authed(auth, {
          method: "POST",
          body: JSON.stringify({
            name: "Hook",
            driverType: "webhook",
            url: "https://hooks.example.test/run",
          }),
        }));
        expect(res.status).toBe(201);
        const id = ((await res.json()) as { connection: { id: string } }).connection.id;
        return desk.store.connections.getConnection(id)!;
      })()
    : (() => {
        const id = catalogConnectionFor(desk.store);
        return desk.store.connections.getConnection(id)!;
      })();

  if (!isWebhook) {
    desk.session.holdWaits = true;
    await desk.bridge.watch(connection.id);
    attachMockAccess(desk.session, state);
  }

  const project = desk.store.tasks.ensureDefaultProject();
  const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      name: `Tpl-${Math.random().toString(36).slice(2, 8)}`,
      catalogConnectionId: isWebhook ? undefined : connection.id,
      stages: [
        {
          name: "Impl",
          kind: options?.runKind ?? "agent",
          ...(options?.runKind === "human_only" ? {} : {
            connectionId: connection.id,
            cwd: isWebhook ? undefined : "/repo/main-fallback",
            provider: isWebhook ? undefined : "codex/gpt-5",
            isolateWorkspace: options?.isolateWorkspace === 1,
            promptTemplate: "go",
          }),
          autoAdvance: true,
        },
      ],
    }),
  }));
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
  const createdTaskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
    method: "POST",
    body: JSON.stringify({
      projectId: project.id,
      title: "Workspace Tools Test",
      description: "",
      priority: "none",
      templateId,
    }),
  }));
  expect(createdTaskRes.status).toBe(201);
  const createdTaskId = ((await createdTaskRes.json()) as { task: { id: string } }).task.id;
  desk.store.workflow.bindTaskTemplate(createdTaskId, templateId, "2026-12-31T10:00:00.000Z");
  const task = desk.store.tasks.getTask(createdTaskId)!;
  const stage = desk.store.workflow.listTaskStages(task.id)[0]!;
  const now = "2026-12-31T10:00:00.000Z";
  desk.store.runs.insertStageRun({
    id: "run_active_1",
    task_id: task.id,
    task_stage_id: stage.id,
    attempt: 1,
    kind: options?.runKind ?? "agent",
    status: "running",
    connection_id: connection.id,
    driver_type: options?.driverType ?? "paseo",
    paseo_agent_id: isWebhook ? null : "agt_1",
    paseo_agent_title: "Coder",
    paseo_workspace_id: options && "workspaceId" in options ? (options.workspaceId ?? null) : "ws_wt1",
    paseo_endpoint_generation: connection.endpoint_generation,
    provider: isWebhook ? null : "codex/gpt-5",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: null,
    cwd: "/repo/main-fallback",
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
  const run = desk.store.runs.getStageRun("run_active_1")!;
  desk.store.tasks.updateTask(task.id, {
    current_stage_id: stage.id,
    current_run_id: run.id,
    status: options?.taskStatus ?? "in_progress",
    workflow_state: options?.workflowState ?? "running",
    updated_at: now,
  });
  const req = (method: string, urlPath: string, body?: unknown) =>
    desk.app.request(`http://localhost${urlPath}`, authed(auth, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  return { desk, auth, task, stage, run, connection, state, req };
}

describe("human workspace tools API (v1.1 contract)", () => {
  it("enforces human-only auth, CSRF on PUT, demo readonly, webhook 400, and no commit route", async () => {
    const { desk, auth, task, state, req } = await setupWorkspaceTask();

    // Unauthenticated -> 401
    expect((await desk.app.request(`http://localhost/api/tasks/${task.id}/workspace/status`)).status).toBe(401);

    // Bearer agent/client token without human cookie -> 401
    const agentRes = await desk.app.request(`http://localhost/api/tasks/${task.id}/workspace/status`, {
      headers: { Authorization: "Bearer folio_run_fake" },
    });
    expect(agentRes.status).toBe(401);

    // PUT without CSRF -> 403
    const noCsrf = await desk.app.request(`http://localhost/api/tasks/${task.id}/workspace/file`, {
      method: "PUT",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({
        path: "src/app.ts",
        content: "x",
        expectedModifiedAt: "2026-12-31T10:00:00.000Z",
        expectedRevision: "rev_1",
        expectedRunId: "run_active_1",
      }),
    });
    expect(noCsrf.status).toBe(403);

    // D1=o2: Commit route does not exist -> 404
    const commitRes = await req("POST", `/api/tasks/${task.id}/workspace/git/commit`, { message: "nope" });
    expect(commitRes.status).toBe(404);

    // Never forwards client-supplied cwd (query or body)
    const statusRes = await req("GET", `/api/tasks/${task.id}/workspace/status?cwd=/etc`);
    expect(statusRes.status).toBe(200);
    expect(state.calls.at(-1)?.cwd).toBe("/repo/.worktrees/wt1");

    const putRes = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      cwd: "/etc",
      path: "src/app.ts",
      content: "updated\n",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_active_1",
    });
    expect(putRes.status).toBe(200);
    expect(state.calls.at(-1)?.cwd).toBe("/repo/.worktrees/wt1");

    // Webhook driver -> 400 unsupported_driver_capability across all 5 routes
    const hook = await setupWorkspaceTask({ driverType: "webhook" });
    for (const call of [
      () => hook.req("GET", `/api/tasks/${hook.task.id}/workspace/status`),
      () => hook.req("GET", `/api/tasks/${hook.task.id}/workspace/tree`),
      () => hook.req("GET", `/api/tasks/${hook.task.id}/workspace/file?path=README.md`),
      () => hook.req("GET", `/api/tasks/${hook.task.id}/workspace/git/diff`),
      () => hook.req("PUT", `/api/tasks/${hook.task.id}/workspace/file`, {
        path: "README.md",
        content: "x",
        expectedModifiedAt: "2026-12-31T10:00:00.000Z",
        expectedRevision: "rev_1",
        expectedRunId: hook.run.id,
      }),
    ]) {
      const res = await call();
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("unsupported_driver_capability");
    }

    // Demo mode -> PUT 403 demo_readonly, GET file returns editable: false
    const demoCtx = await setupWorkspaceTask({ demo: true });
    const demoRead = await demoCtx.req("GET", `/api/tasks/${demoCtx.task.id}/workspace/file?path=src/app.ts`);
    expect(demoRead.status).toBe(200);
    expect(await demoRead.json()).toMatchObject({ kind: "text", editable: false, nonEditableReason: "demo_readonly" });

    const demoPut = await demoCtx.req("PUT", `/api/tasks/${demoCtx.task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "x",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: demoCtx.run.id,
    });
    expect(demoPut.status).toBe(403);
    expect((await demoPut.json()).error.code).toBe("demo_readonly");
  });

  it("enforces A1 authoritative worktree root fail-closed checks", async () => {
    const { task, state, req } = await setupWorkspaceTask();

    // findWorkspace returns null -> 404 (never falls back to run.cwd)
    state.workspace = null;
    expect((await req("GET", `/api/tasks/${task.id}/workspace/status`)).status).toBe(404);

    // archivingAt set -> 409 workspace_archived
    state.workspace = {
      id: "ws_wt1",
      workspaceKind: "worktree",
      workspaceDirectory: "/repo/.worktrees/wt1",
      projectRootPath: "/repo",
      archivingAt: "2026-12-31T10:00:00.000Z",
    } as unknown as DaemonWorkspaceEntry;
    const archRes = await req("GET", `/api/tasks/${task.id}/workspace/status`);
    expect(archRes.status).toBe(409);
    expect((await archRes.json()).error.code).toBe("workspace_archived");

    // Empty workspaceDirectory -> 409 workspace_unavailable
    state.workspace = {
      id: "ws_wt1",
      workspaceKind: "worktree",
      workspaceDirectory: "   ",
      projectRootPath: "/repo",
      archivingAt: null,
    } as unknown as DaemonWorkspaceEntry;
    const emptyRes = await req("GET", `/api/tasks/${task.id}/workspace/status`);
    expect(emptyRes.status).toBe(409);
    expect((await emptyRes.json()).error.code).toBe("workspace_unavailable");

    // Worktree whose workspaceDirectory === projectRootPath -> 409 workspace_unavailable
    state.workspace = {
      id: "ws_wt1",
      workspaceKind: "worktree",
      workspaceDirectory: "/repo",
      projectRootPath: "/repo",
      archivingAt: null,
    } as unknown as DaemonWorkspaceEntry;
    const sameRootRes = await req("GET", `/api/tasks/${task.id}/workspace/status`);
    expect(sameRootRes.status).toBe(409);
    expect((await sameRootRes.json()).error.code).toBe("workspace_unavailable");

    // Isolated stage without workspaceId -> fail-closed 409
    const iso = await setupWorkspaceTask({ workspaceId: null, isolateWorkspace: 1 });
    expect((await iso.req("GET", `/api/tasks/${iso.task.id}/workspace/status`)).status).toBe(409);

    // B3: Missing stage without workspaceId -> fail-closed 409 workspace_unavailable
    const missingStageCtx = await setupWorkspaceTask({ workspaceId: null, isolateWorkspace: 0 });
    vi.spyOn(missingStageCtx.desk.store.workflow, "getTaskStage").mockReturnValue(null);
    const missingStageRes = await missingStageCtx.req("GET", `/api/tasks/${missingStageCtx.task.id}/workspace/status`);
    expect(missingStageRes.status).toBe(409);
    expect((await missingStageRes.json()).error.code).toBe("workspace_unavailable");

    // B3: Non-isolated run without workspaceId prefers bridge.cachedAgent()?.cwd?.trim(), then observed cwd, then run.cwd
    const nonIso = await setupWorkspaceTask({ workspaceId: null, isolateWorkspace: 0 });
    nonIso.desk.store.connections.syncObservations(nonIso.connection.id, {
      upserts: [
        {
          connection_id: nonIso.connection.id,
          agent_id: "agt_1",
          payload_json: JSON.stringify({ cwd: "/observed/cwd" }),
          observed_at: "2026-12-31T10:00:00.000Z",
        },
      ],
      deleteAgentIds: [],
    });
    const cachedSpy = vi.spyOn(nonIso.desk.bridge, "cachedAgent").mockReturnValue({
      id: "agt_1",
      cwd: "  /live/agent/cwd  ",
    } as never);
    expect((await nonIso.req("GET", `/api/tasks/${nonIso.task.id}/workspace/status`)).status).toBe(200);
    expect(nonIso.state.calls.at(-1)?.cwd).toBe("/live/agent/cwd");

    cachedSpy.mockReturnValue(null);
    expect((await nonIso.req("GET", `/api/tasks/${nonIso.task.id}/workspace/status`)).status).toBe(200);
    expect(nonIso.state.calls.at(-1)?.cwd).toBe("/observed/cwd");

    nonIso.desk.store.connections.clearObservations(nonIso.connection.id);
    expect((await nonIso.req("GET", `/api/tasks/${nonIso.task.id}/workspace/status`)).status).toBe(200);
    expect(nonIso.state.calls.at(-1)?.cwd).toBe("/repo/main-fallback");
  });

  it("rejects normalized ./~ and ./drive bypass paths with 400 bad_path before RPC (B1/A7)", async () => {
    const { task, state, req } = await setupWorkspaceTask();
    const badPaths = ["./~", "./~/secret", "././C:/Windows/win.ini", "./D:file.txt"];
    for (const p of badPaths) {
      const fileRes = await req("GET", `/api/tasks/${task.id}/workspace/file?path=${encodeURIComponent(p)}`);
      expect(fileRes.status).toBe(400);
      expect((await fileRes.json()).error.code).toBe("bad_path");

      const treeRes = await req("GET", `/api/tasks/${task.id}/workspace/tree?path=${encodeURIComponent(p)}`);
      expect(treeRes.status).toBe(400);
      expect((await treeRes.json()).error.code).toBe("bad_path");

      const putRes = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
        path: p,
        content: "x",
        expectedModifiedAt: "2026-12-31T10:00:00.000Z",
        expectedRevision: "rev_1",
        expectedRunId: "run_active_1",
      });
      expect(putRes.status).toBe(400);
      expect((await putRes.json()).error.code).toBe("bad_path");
    }
    expect(state.calls).toEqual([]);
  });

  it("enforces A2 single eligibility gate for done, human_only, waiting_slot, and pending archive", async () => {
    for (const cfg of [
      { taskStatus: "done" as const, workflowState: "completed" as const },
      { runKind: "human_only" as const },
      { workflowState: "waiting_slot" as const },
    ]) {
      const ctx = await setupWorkspaceTask(cfg);
      for (const call of [
        () => ctx.req("GET", `/api/tasks/${ctx.task.id}/workspace/status`),
        () => ctx.req("GET", `/api/tasks/${ctx.task.id}/workspace/tree`),
        () => ctx.req("GET", `/api/tasks/${ctx.task.id}/workspace/file?path=README.md`),
        () => ctx.req("GET", `/api/tasks/${ctx.task.id}/workspace/git/diff`),
        () => ctx.req("PUT", `/api/tasks/${ctx.task.id}/workspace/file`, {
          path: "README.md",
          content: "x",
          expectedModifiedAt: "2026-12-31T10:00:00.000Z",
          expectedRevision: "rev_1",
          expectedRunId: ctx.run.id,
        }),
      ]) {
        const res = await call();
        expect(res.status).toBe(409);
        expect((await res.json()).error.code).toBe("workspace_unavailable");
      }
    }

    // Pending agent archive -> 409 workspace_unavailable
    const ctx = await setupWorkspaceTask();
    vi.spyOn(ctx.desk.engine, "hasPendingAgentArchive").mockReturnValue(true);
    const res = await ctx.req("GET", `/api/tasks/${ctx.task.id}/workspace/status`);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("workspace_unavailable");
  });

  it("enforces A3/A8/A9/A10 write contract, conflict cwd stripping, redaction, and unknown outcome", async () => {
    const { task, state, req } = await setupWorkspaceTask();

    // Missing expectedRunId -> 400 expected_run_required
    const missingRun = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "x",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
    });
    expect(missingRun.status).toBe(400);
    expect((await missingRun.json()).error.code).toBe("expected_run_required");

    // Stale runId on GET and PUT -> 409 stale_run
    const staleGet = await req("GET", `/api/tasks/${task.id}/workspace/status?runId=run_old`);
    expect(staleGet.status).toBe(409);
    expect((await staleGet.json()).error.code).toBe("stale_run");

    const stalePut = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "x",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_old",
    });
    expect(stalePut.status).toBe(409);
    expect((await stalePut.json()).error.code).toBe("stale_run");

    // Missing expectedRevision -> 400
    const missingRev = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "x",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRunId: "run_active_1",
    });
    expect(missingRev.status).toBe(400);

    // Over 512 KiB -> 413 too_large
    const tooLargePut = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "a".repeat(MAX_WORKSPACE_EDIT_BYTES + 1),
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_active_1",
    });
    expect(tooLargePut.status).toBe(413);

    // Conflict ready -> 409 file_conflict with cwd stripped (A8)
    state.writeResult = {
      status: "conflict",
      version: {
        status: "ready",
        cwd: "/secret/host/path",
        path: "src/app.ts",
        size: 30,
        modifiedAt: "2026-12-31T10:05:00.000Z",
        revision: "rev_2",
      },
    };
    const conflictRes = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "draft",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_active_1",
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = await conflictRes.json();
    expect(conflictBody.error.code).toBe("file_conflict");
    expect(conflictBody.error.details.version).not.toHaveProperty("cwd");
    expect(conflictBody.error.details.version.revision).toBe("rev_2");

    // Conflict missing -> 409 file_missing (A9)
    state.writeResult = {
      status: "conflict",
      version: { status: "missing", cwd: "/secret/host/path", path: "src/app.ts" },
    };
    const missingRes = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "draft",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_active_1",
    });
    expect(missingRes.status).toBe(409);
    expect((await missingRes.json()).error.code).toBe("file_missing");

    // Unknown write failure -> 504 write_outcome_unknown (A10)
    state.writeResult = Object.assign(new Error("rpc timeout"), { code: "TIMEOUT" });
    const unknownRes = await req("PUT", `/api/tasks/${task.id}/workspace/file`, {
      path: "src/app.ts",
      content: "draft",
      expectedModifiedAt: "2026-12-31T10:00:00.000Z",
      expectedRevision: "rev_1",
      expectedRunId: "run_active_1",
    });
    expect(unknownRes.status).toBe(504);
    expect((await unknownRes.json()).error.code).toBe("write_outcome_unknown");
  });

  it("handles tree .git stripping, A4 CRLF/BOM/too_large, A5 rootPath omission, and A8 diff token stripping", async () => {
    const { desk, task, state, req } = await setupWorkspaceTask();

    // Tree strips .git (file & dir, case-insensitive) even when showIgnored=1
    const treeDefault = await (await req("GET", `/api/tasks/${task.id}/workspace/tree`)).json();
    expect(treeDefault.entries.map((e: { name: string }) => e.name)).toEqual(["src", "README.md"]);
    expect(treeDefault.ignoredHiddenCount).toBe(1);

    const treeIgnored = await (await req("GET", `/api/tasks/${task.id}/workspace/tree?showIgnored=1`)).json();
    expect(treeIgnored.entries.map((e: { name: string }) => e.name)).toEqual(["node_modules", "src", "README.md"]);

    // A4: CRLF + BOM preserved and maxBytes = 512 KiB passed
    const bomCrlf = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a\r\nb\r\n")]);
    state.readResult = {
      bytes: bomCrlf,
      mime: "text/plain",
      size: bomCrlf.byteLength,
      path: "src/crlf.ts",
      kind: "text",
      modifiedAt: "2026-12-31T10:00:00.000Z",
      revision: "rev_crlf",
    };
    const fileRes = await (await req("GET", `/api/tasks/${task.id}/workspace/file?path=src/crlf.ts`)).json();
    expect(fileRes).toMatchObject({
      stageRunId: "run_active_1",
      kind: "text",
      editable: true,
      lineEnding: "crlf",
    });
    expect(fileRes.content.charCodeAt(0)).toBe(0xfeff);
    expect(state.calls.find((c) => c.op === "readFile")?.args[2]).toBe(MAX_WORKSPACE_PREVIEW_BYTES);

    // A4: Mixed line endings -> read-only
    state.readResult = {
      bytes: new TextEncoder().encode("a\r\nb\nc"),
      mime: "text/plain",
      size: 7,
      path: "src/mixed.ts",
      kind: "text",
      modifiedAt: "2026-12-31T10:00:00.000Z",
      revision: "rev_mix",
    };
    const mixedRes = await (await req("GET", `/api/tasks/${task.id}/workspace/file?path=src/mixed.ts`)).json();
    expect(mixedRes).toMatchObject({ kind: "text", editable: false, nonEditableReason: "mixed_line_endings", lineEnding: "mixed" });

    // A9: "File is too large to display" -> 200 structured too_large
    state.readResult = new Error("File is too large to display");
    const bigRes = await req("GET", `/api/tasks/${task.id}/workspace/file?path=big.log`);
    expect(bigRes.status).toBe(200);
    expect(await bigRes.json()).toMatchObject({ kind: "too_large", editable: false, content: null });

    // A8: Diff strips DiffLine.tokens & cwd, keeps diff content unredacted, redacts error messages
    const secretVal = ["sec", "ret_token_abc123456"].join("");
    vi.spyOn(desk.bridge, "knownSecrets").mockReturnValue([secretVal]);
    state.diffResult = {
      cwd: "/repo/.worktrees/wt1",
      error: { code: "GIT_ERROR", message: `failed with ${secretVal}` },
      diffTooLarge: false,
      files: [
        {
          path: "src/app.ts",
          isNew: false,
          isDeleted: false,
          additions: 1,
          deletions: 0,
          status: "ok",
          hunks: [
            {
              oldStart: 1,
              oldCount: 0,
              newStart: 1,
              newCount: 1,
              lines: [{ type: "add", content: `const k = "${secretVal}";`, tokens: [{ content: "const", color: "#fff" }] }],
            },
          ],
        },
      ],
    } as unknown as DaemonCheckoutDiffPayload;
    const diffRes = await (await req("GET", `/api/tasks/${task.id}/workspace/git/diff`)).json();
    expect(diffRes.errorMessage).not.toContain(secretVal);
    expect(diffRes.files[0].hunks[0].lines[0]).toEqual({ type: "add", content: `const k = "${secretVal}";` });
    expect(diffRes).not.toHaveProperty("cwd");

    // A5: rootPath omitted when redaction alters root
    state.workspace = {
      id: "ws_wt1",
      workspaceKind: "worktree",
      workspaceDirectory: `/tmp/${secretVal}/wt1`,
      projectRootPath: "/repo",
      archivingAt: null,
    } as unknown as DaemonWorkspaceEntry;
    const redactedStatus = await (await req("GET", `/api/tasks/${task.id}/workspace/status`)).json();
    expect(redactedStatus).not.toHaveProperty("rootPath");
  });
});
