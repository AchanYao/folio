import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ProjectDto, TaskDto } from "@shared/dto/task.js";
import type { StageRunDto, WorkflowTemplateDto } from "@shared/dto/workflow.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { normalizeAgent } from "../server/paseo/normalize.js";
import { WorkspaceLabelSync } from "../server/domain/workspace-label-sync.js";
import { WorkspaceTitleSync } from "../server/domain/workspace-title-sync.js";
import {
  authed,
  bindRunToken,
  bindTaskSnapshot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  fixturePassphrase,
  login,
  sampleAgent,
  withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human" as const, name: "Owner" };

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await setImmediate();
}

async function setup(options?: {
  cwd?: string;
  maxConcurrency?: number;
  serverId?: string;
  sessionByConnection?: Map<string, FakeSession>;
}) {
  const sessionByConnection = options?.sessionByConnection ?? new Map<string, FakeSession>();
  const defaultSession = new FakeSession();
  defaultSession.holdWaits = true;
  defaultSession.serverId = options?.serverId ?? "srv_main";
  const root = await mkdtemp(path.join(tmpdir(), "folio-attach-stage-"));
  const opened = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") },
    {
      waitTimeoutMs: 30,
      opener: (config) => {
        const id = config.clientId.replace(/^folio-(?:watch|test|catalog|history)-/, "");
        const existing = sessionByConnection.get(id);
        if (existing) return existing;
        if (sessionByConnection.size === 0) {
          sessionByConnection.set(id, defaultSession);
          return defaultSession;
        }
        const created = new FakeSession();
        created.holdWaits = true;
        sessionByConnection.set(id, created);
        return created;
      },
    },
  );
  const passphrase = fixturePassphrase(opened.store);
  const desk = { ...opened, root, passphrase, session: defaultSession };
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);

  const req = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    desk.app.request(`http://localhost${path}`, authed(auth, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(withStoredVersion(desk.store, method, path, body)),
    }));

  const tokenRes = await req("POST", "/api/tokens", { name: "admin-cli", scope: "admin" });
  expect(tokenRes.status).toBe(201);
  const adminToken = (await tokenRes.json() as { secret: string }).secret;

  const agentReq = (method: string, path: string, body?: unknown, token = adminToken) =>
    desk.app.request(`http://localhost/api/agent/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  let rpcId = 0;
  const mcpCall = async (name: string, args: Record<string, unknown> = {}, token = adminToken) => {
    const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
    return { status: res.status, body, data: body.result?.content?.[0]?.text ? JSON.parse(body.result.content[0].text) : null };
  };

  const projectId = (await (await req("POST", "/api/projects", {
    name: "目标阶段关联",
    defaultConnectionId: connectionId,
    defaultCwd: options?.cwd ?? "/repo",
  })).json() as { project: ProjectDto }).project.id;
  if ((options?.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options!.maxConcurrency!);

  const template = async (stages: unknown[], extra: Record<string, unknown> = {}) => {
    const res = await req("POST", "/api/templates", {
      name: "模板",
      catalogConnectionId: connectionId,
      stages,
      ...extra,
    });
    expect(res.status).toBe(201);
    return (await res.json() as { template: WorkflowTemplateDto }).template;
  };

  return { ...desk, auth, req, agentReq, mcpCall, adminToken, connectionId, projectId, template, sessionByConnection };
}

function worktreeAgent(patch: Parameters<typeof sampleAgent>[0] = {}) {
  return sampleAgent({
    id: "ext-wt-1",
    title: "外部开发会话",
    cwd: "/repo/.paseo/worktrees/feat-1",
    workspaceId: "ws_ext_1",
    isWorktree: true,
    mainRepoRoot: "/repo",
    status: "idle",
    ...patch,
  });
}

describe("attach external Paseo session to target workflow stage", () => {
  it("AC-1: atomically creates task, skips prior stages, carries skipped owner workspace, and settles deliver mode", async () => {
    const f = await setup();
    const tpl = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
      { name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);

    f.session.agents = [worktreeAgent({ id: "ext-impl", workspaceId: "ws_impl_wt" })];
    const res = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tpl.id,
      title: "直接进入实现并交付",
      attachSession: {
        serverId: "srv_main",
        agentId: "ext-impl",
        workspaceId: "ws_impl_wt",
        templateStageId: tpl.stages[1]!.id,
        mode: "deliver",
        summary: "实现完成并通过测试",
        nextAction: "进入独立审查",
      },
    });
    expect(res.status).toBe(201);
    const body = await res.json() as {
      task: TaskDto;
      run: StageRunDto;
      started: boolean;
      skippedStageIds: string[];
      labelSync: { synced: boolean };
    };
    expect(body.started).toBe(true);
    expect(body.run.status).toBe("delivered");
    expect(body.run.externalSession).toBe(true);
    expect(body.labelSync).toEqual({ synced: true });
    await f.bridge.drain();
    await settle();

    const stages = f.store.workflow.listTaskStages(body.task.id);
    expect(stages.map((s) => [s.name, s.status])).toEqual([
      ["设计", "skipped"],
      ["实现", "delivered"],
      ["审查", "active"],
    ]);
    expect(body.skippedStageIds).toEqual([stages[0]!.id]);
    // Skipped owner records carried_workspace_run_id pointing to the delivered external run.
    expect(stages[0]!.carried_workspace_run_id).toBe(body.run.id);
    // Downstream follower (审查) spawned reusing ws_impl_wt.
    expect(f.session.creates).toHaveLength(1);
    expect(f.session.creates[0]!.options.workspaceId).toBe("ws_impl_wt");
    expect(f.session.updatedAgentLabels).toEqual([{ agentId: "ext-impl", labels: { "folio.task_id": body.task.id } }]);
  });

  it("AC-1: handles trailing autoAdvance true/false, non-trailing autoAdvance=false, delay, human_only, waiting_slot, and MCP create_task", async () => {
    const f = await setup();

    // 1) Trailing autoAdvance: true -> done / completed
    const tplDone = await f.template([
      { name: "前序", kind: "human_only" },
      { name: "收尾", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-done", cwd: "/repo", workspaceId: null, status: "idle" })];
    const doneRes = await f.mcpCall("create_task", {
      projectId: f.projectId,
      templateId: tplDone.id,
      title: "直达完成",
      attachSession: { agentId: "ext-done", templateStageId: tplDone.stages[1]!.id, mode: "deliver", summary: "已完工" },
    });
    expect(doneRes.body.result?.isError).toBeUndefined();
    expect(doneRes.data.started).toBe(true);
    expect(doneRes.data.task).toMatchObject({ status: "done", workflowState: "completed" });
    expect(doneRes.data.skippedStageIds).toHaveLength(1);

    // 2) Trailing autoAdvance: false -> awaiting_review / waiting_human
    const tplReview = await f.template([
      { name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: false },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-review", cwd: "/repo", workspaceId: null, status: "idle" })];
    const reviewRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplReview.id,
      title: "待人审",
      attachSession: { agentId: "ext-review", mode: "deliver", summary: "请验收" },
    });
    expect(reviewRes.status).toBe(201);
    expect((await reviewRes.json()).task).toMatchObject({ status: "awaiting_review", workflowState: "waiting_human" });

    // 3) Non-trailing autoAdvance: false -> waiting_human, next stage stays pending
    const tplGate = await f.template([
      { name: "一阶段", kind: "agent", provider: "codex/gpt", autoAdvance: false },
      { name: "二阶段", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-gate", cwd: "/repo", workspaceId: null, status: "idle" })];
    const gateRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplGate.id,
      title: "卡人工放行",
      attachSession: { agentId: "ext-gate", mode: "deliver", summary: "等放行" },
    });
    expect(gateRes.status).toBe(201);
    const gateTask = (await gateRes.json()).task as TaskDto;
    expect(gateTask.workflowState).toBe("waiting_human");
    expect(f.store.workflow.listTaskStages(gateTask.id).map((s) => s.status)).toEqual(["delivered", "pending"]);

    // 4) Next stage delay -> waiting_timer
    const tplDelay = await f.template([
      { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "冷静期", kind: "delay", delaySeconds: 600, autoAdvance: true },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-delay", cwd: "/repo", workspaceId: null, status: "idle" })];
    const delayRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplDelay.id,
      title: "进入定时",
      attachSession: { agentId: "ext-delay", mode: "deliver", summary: "已提交" },
    });
    expect(delayRes.status).toBe(201);
    expect((await delayRes.json()).task.workflowState).toBe("waiting_timer");

    // 5) Next stage human_only -> waiting_human with active human_only run
    const tplHuman = await f.template([
      { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "人工验收", kind: "human_only", autoAdvance: true },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-human", cwd: "/repo", workspaceId: null, status: "idle" })];
    const humanRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplHuman.id,
      title: "进入人工验收",
      attachSession: { agentId: "ext-human", mode: "deliver", summary: "待验" },
    });
    expect(humanRes.status).toBe(201);
    const humanBody = await humanRes.json() as { task: TaskDto };
    expect(humanBody.task.workflowState).toBe("waiting_human");
    expect(f.store.runs.getStageRun(humanBody.task.currentRunId!)?.kind).toBe("human_only");

    // 6) Next stage waiting_slot when project concurrency is full
    const limitedProjectId = (await (await f.req("POST", "/api/projects", {
      name: "限流项目",
      defaultConnectionId: f.connectionId,
      defaultCwd: "/repo",
  })).json() as { project: ProjectDto }).project.id;
    setProjectConcurrencyPool(f.store, limitedProjectId, 1);
    const tplSlot = await f.template([
      { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    // Occupy the only slot on limitedProjectId.
    const holder = (await (await f.req("POST", "/api/tasks", { projectId: limitedProjectId, templateId: tplSlot.id, title: "占槽" })).json()).task as TaskDto;
    await f.engine.startWorkflow(holder.id, human);
    await f.bridge.drain();
    f.session.agents.push(sampleAgent({ id: "ext-slot", cwd: "/repo", workspaceId: null, status: "idle" }));
    const slotRes = await f.agentReq("POST", "/tasks", {
      projectId: limitedProjectId,
      templateId: tplSlot.id,
      title: "交付后排队",
      attachSession: { agentId: "ext-slot", mode: "deliver", summary: "进入排队" },
    });
    expect(slotRes.status).toBe(201);
    expect((await slotRes.json()).task.workflowState).toBe("waiting_slot");
  });

  it("AC-2: adopts a running session immediately and tracks it until idle awaiting_delivery", async () => {
    const f = await setup();
    const tpl = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt" }]);
    f.session.agents = [sampleAgent({
      id: "ext-running",
      cwd: "/repo",
      workspaceId: null,
      status: "running",
      activeTurn: { turnId: "turn-live", startedAt: "2026-12-01T00:00:00.000Z" },
    })];
    const res = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tpl.id,
      title: "接管运行中会话",
      attachSession: { agentId: "ext-running", mode: "adopt" },
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { task: TaskDto; run: StageRunDto };
    expect(body.run.status).toBe("running");
    expect(body.task.workflowState).toBe("running");
    expect(f.session.creates).toEqual([]);
    expect(f.session.sends).toEqual([]);

    await vi.waitFor(() => expect(f.session.pendingWaitCount()).toBeGreaterThan(0));
    f.session.agents[0]!.status = "idle";
    f.session.agents[0]!.activeTurn = null;
    f.session.releaseWait({ status: "idle", error: null, lastMessage: "回合完成" });
    await f.bridge.drain();
    await settle();
    expect(f.store.runs.getStageRun(body.run.id)?.status).toBe("awaiting_delivery");
    expect(f.store.tasks.getTask(body.task.id)?.workflow_state).toBe("awaiting_delivery");
  });

  it("AC-3: resolves connections via connectionId, serverId (unique/tie-break/ambiguous), default, and handles waiting_slot/failed tasks", async () => {
    const f = await setup({ serverId: "srv_primary" });
    const secondId = (await (await f.req("POST", "/api/connections", { name: "副机", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
    const secondSession = new FakeSession();
    secondSession.holdWaits = true;
    secondSession.serverId = "srv_secondary";
    f.sessionByConnection.set(secondId, secondSession);
    await f.bridge.watch(secondId);

    const tpl = await f.template([
      { name: "准备", kind: "agent", provider: "codex/gpt" },
      { name: "实现", kind: "agent", provider: "codex/gpt" },
    ]);

    // 1) Unique serverId match on secondary host (no connectionId needed)
    const t1 = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tpl.id, title: "按 serverId" })).json()).task as TaskDto;
    secondSession.agents = [sampleAgent({ id: "ext-sec", cwd: "/repo", workspaceId: "ws_sec", status: "idle" })];
    const tplSec = await f.template([{ name: "实现", kind: "agent", provider: "codex/gpt", connectionId: secondId }]);
    const secRes = await f.mcpCall("attach_session", {
      taskId: t1.id,
      serverId: "srv_secondary",
      agentId: "ext-sec",
      workspaceId: "ws_sec",
      templateId: tplSec.id,
    });
    expect(secRes.body.result?.isError).toBeUndefined();
    expect(secRes.data.run.connectionId).toBe(secondId);

    // 2) Ambiguous serverId when two connections point to same serverId and neither is expectedConnectionId
    const aliasA = (await (await f.req("POST", "/api/connections", { name: "别名A", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
    const aliasB = (await (await f.req("POST", "/api/connections", { name: "别名B", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
    const sA = new FakeSession();
    sA.serverId = "srv_shared";
    const sB = new FakeSession();
    sB.serverId = "srv_shared";
    f.sessionByConnection.set(aliasA, sA);
    f.sessionByConnection.set(aliasB, sB);
    await f.bridge.watch(aliasA);
    await f.bridge.watch(aliasB);

    const tAmb = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tpl.id, title: "歧义" })).json()).task as TaskDto;
    const ambRes = await f.agentReq("POST", `/tasks/${tAmb.id}/attach-session`, { serverId: "srv_shared", agentId: "ext-shared" });
    expect(ambRes.status).toBe(409);
    expect((await ambRes.json()).error.code).toBe("ambiguous_connection");

    // 3) Tie-break by stage expectedConnectionId
    const tplTie = await f.template([{ name: "实现", kind: "agent", provider: "codex/gpt", connectionId: aliasB }]);
    sB.agents = [sampleAgent({ id: "ext-tie", cwd: "/repo", workspaceId: null, status: "idle" })];
    const tieRes = await f.agentReq("POST", `/tasks/${tAmb.id}/attach-session`, {
      serverId: "srv_shared",
      agentId: "ext-tie",
      templateId: tplTie.id,
    });
    expect(tieRes.status).toBe(201);
    expect((await tieRes.json()).run.connectionId).toBe(aliasB);

    // 4) waiting_slot placeholder canceled + intermediate stage skipped when targeting later stage
    const queued = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tpl.id, title: "排队跳阶段" })).json()).task as TaskDto;
    bindTaskSnapshot(f.store, queued.id, tpl.id);
    const qStages = f.store.workflow.listTaskStages(queued.id);
    const now = new Date().toISOString();
    f.store.runs.insertStageRun({
      id: "run_q_placeholder", task_id: queued.id, task_stage_id: qStages[0]!.id, attempt: 1, kind: "agent", status: "starting",
      connection_id: f.connectionId, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: null,
      provider: "codex/gpt", candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
      rejection_json: null, cwd: "/repo", wake_at: null, delivery_summary: null, delivered_by: null, last_message: null, error: null,
      started_at: now, finished_at: null, updated_at: now, auto_reject_parked: 0,
    });
    f.store.tasks.updateTask(queued.id, {
      workflow_state: "waiting_slot", current_stage_id: qStages[0]!.id, current_run_id: "run_q_placeholder", status: "in_progress", updated_at: now,
    });
    f.session.agents = [sampleAgent({ id: "ext-q-jump", cwd: "/repo", workspaceId: null, status: "idle" })];
    const jumpSlot = await f.agentReq("POST", `/tasks/${queued.id}/attach-session`, {
      agentId: "ext-q-jump",
      stageId: qStages[1]!.id,
    });
    expect(jumpSlot.status).toBe(201);
    const jumpBody = await jumpSlot.json() as { skippedStageIds: string[] };
    expect(jumpBody.skippedStageIds).toEqual([qStages[0]!.id]);
    expect(f.store.runs.getStageRun("run_q_placeholder")?.status).toBe("canceled");
    expect(f.store.workflow.listTaskStages(queued.id).map((s) => s.status)).toEqual(["skipped", "active"]);

    // 5) Explicit workspaceId mismatch rejected
    const tWs = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tpl.id, title: "工作区校验" })).json()).task as TaskDto;
    f.session.agents = [sampleAgent({ id: "ext-ws", cwd: "/repo", workspaceId: "ws_actual", status: "idle" })];
    const wsBad = await f.agentReq("POST", `/tasks/${tWs.id}/attach-session`, { agentId: "ext-ws", workspaceId: "ws_expected" });
    expect(wsBad.status).toBe(409);
    expect((await wsBad.json()).error.code).toBe("workspace_mismatch");
  });

  it("AC-4: enforces all safety rejections with zero orphan tasks, monorepo subdir support, cross-alias exclusivity, and English admin errors", async () => {
    const f = await setup({ cwd: "/repo/packages/app", serverId: "srv_iso" });
    const tplIso = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
      { name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    const beforeTasks = f.store.tasks.listTasks({}).length;

    // 1) Missing agent -> 404, zero orphan
    f.session.agents = [];
    const miss = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "孤儿检查1",
      attachSession: { agentId: "nope" },
    });
    expect(miss.status).toBe(404);
    const missJson = await miss.json() as { error: { code: string; message: string } };
    expect(missJson.error.code).toBe("agent_missing");
    expect(missJson.error.message).not.toMatch(/[\u4e00-\u9fff]/);

    // 2) connectionId + serverId mismatch -> 409 workspace_mismatch, zero orphan
    const mismatchSrv = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "孤儿检查2",
      attachSession: { connectionId: f.connectionId, serverId: "srv_wrong", agentId: "nope" },
    });
    expect(mismatchSrv.status).toBe(409);
    expect((await mismatchSrv.json()).error.code).toBe("workspace_mismatch");

    // 2b) connectionId + serverId when host has unknown serverId (stored=null & live=null) fails closed with 409 workspace_mismatch
    const unknownId = (await (await f.req("POST", "/api/connections", { name: "无标识主机", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
    const unknownSession = new FakeSession();
    unknownSession.serverId = null;
    unknownSession.agents = [worktreeAgent({ id: "ext-unknown-srv" })];
    f.sessionByConnection.set(unknownId, unknownSession);
    await f.bridge.watch(unknownId);
    const unverifiedSrv = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "孤儿检查2b",
      attachSession: { connectionId: unknownId, serverId: "srv_claimed", agentId: "ext-unknown-srv" },
    });
    expect(unverifiedSrv.status).toBe(409);
    expect((await unverifiedSrv.json()).error.code).toBe("workspace_mismatch");

    // 2c) idle task with already bound stages / worktree_frozen=1 rejects worktree override with 409 already_bound
    const prebound = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tplIso.id, title: "已绑防改" })).json()).task as TaskDto;
    bindTaskSnapshot(f.store, prebound.id, tplIso.id);
    f.store.tasks.updateTask(prebound.id, { worktree_enabled: 1, worktree_frozen: 1, updated_at: new Date().toISOString() });
    f.session.agents = [sampleAgent({ id: "ext-frozen-wt", cwd: "/repo/packages/app", workspaceId: null })];
    const overrideFrozen = await f.agentReq("POST", `/tasks/${prebound.id}/attach-session`, {
      agentId: "ext-frozen-wt",
      worktreeEnabled: false,
    });
    expect(overrideFrozen.status).toBe(409);
    expect((await overrideFrozen.json()).error.code).toBe("already_bound");
    expect(f.store.tasks.getTask(prebound.id)?.worktree_enabled).toBe(1);
    f.store.tasks.deleteTask(prebound.id);

    // 3) Empty non-worktree workspace (~/.paseo/workspaces/wks_1, isWorktree: false) -> 409 workspace_mismatch
    f.session.agents = [sampleAgent({
      id: "ext-empty-ws", cwd: "/Users/me/.paseo/workspaces/wks_1", workspaceId: "wks_1", isWorktree: false, status: "idle",
    })];
    const emptyWs = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "孤儿检查3",
      attachSession: { agentId: "ext-empty-ws" },
    });
    expect(emptyWs.status).toBe(409);
    expect((await emptyWs.json()).error.code).toBe("workspace_mismatch");

    // 4) Cross-repo worktree (mainRepoRoot differs) -> 409 workspace_mismatch
    f.session.agents = [worktreeAgent({
      id: "ext-other-repo", cwd: "/other/.paseo/worktrees/wt-1", workspaceId: "ws_other", isWorktree: true, mainRepoRoot: "/other",
    })];
    const otherRepo = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "孤儿检查4",
      attachSession: { agentId: "ext-other-repo" },
    });
    expect(otherRepo.status).toBe(409);
    expect((await otherRepo.json()).error.code).toBe("workspace_mismatch");

    // 5) Parameter conflicts -> 400, zero orphan
    for (const badBody of [
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突1", autoStart: false, attachSession: { agentId: "x" } },
      { projectId: f.projectId, title: "冲突2", stages: [{ name: "a", kind: "agent", provider: "codex/gpt" }], attachSession: { agentId: "x" } },
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突3", stagePatches: [], attachSession: { agentId: "x" } },
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突4", attachSession: { agentId: "x", stageId: "tstg_1" } },
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突5", attachSession: { agentId: "x", mode: "adopt", summary: "illegal" } },
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突6", attachSession: { agentId: "x", mode: "bogus" } },
      { projectId: f.projectId, templateId: tplIso.id, title: "冲突7", attachSession: { agentId: "x", sendPrompt: true } },
    ]) {
      const r = await f.agentReq("POST", "/tasks", badBody);
      expect(r.status, JSON.stringify(badBody)).toBe(400);
      const err = (await r.json()).error as { message: string };
      expect(err.message).not.toMatch(/[\u4e00-\u9fff]/);
    }

    // 6) Dispatch stage forbidden -> 400 invalid_stage_kind
    const tplDispatch = await f.template([{ name: "分发", kind: "agent", provider: "codex/gpt", allowAgentDispatch: true }]);
    const dispRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplDispatch.id, title: "孤儿检查5",
      attachSession: { agentId: "ext-other-repo" },
    });
    expect(dispRes.status).toBe(400);
    expect((await dispRes.json()).error.code).toBe("invalid_stage_kind");

    expect(f.store.tasks.listTasks({}).length).toBe(beforeTasks);

    // 7) Monorepo subdirectory expectedCwd (/repo/packages/app) inside mainRepoRoot (/repo) -> ACCEPTED
    f.session.agents = [worktreeAgent({
      id: "ext-mono", cwd: "/repo/.paseo/worktrees/mono-1/packages/app", workspaceId: "ws_mono", isWorktree: true, mainRepoRoot: "/repo",
    })];
    const monoRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "Monorepo 子目录",
      attachSession: { agentId: "ext-mono", mode: "deliver", summary: "ok" },
    });
    expect(monoRes.status).toBe(201);

    // 8) deliveredWorkspaceCandidate rejection on follower
    const candTask = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tplIso.id, title: "候选缺失" })).json()).task as TaskDto;
    bindTaskSnapshot(f.store, candTask.id, tplIso.id);
    const candStages = f.store.workflow.listTaskStages(candTask.id);
    const now = new Date().toISOString();
    f.store.runs.insertStageRun({
      id: "run_cand_missing_ws", task_id: candTask.id, task_stage_id: candStages[0]!.id, attempt: 1, kind: "agent", status: "delivered",
      connection_id: f.connectionId, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: 0,
      provider: "codex/gpt", candidate_index: 0, fallback_history_json: "[]", spawn_nonce: "nonce_unresolved", unreconciled_nonce: null, pending_switch_json: null,
      rejection_json: null, cwd: "/repo/packages/app", wake_at: null, delivery_summary: "done", delivered_by: "agent", last_message: null, error: null,
      started_at: now, finished_at: now, updated_at: now, auto_reject_parked: 0,
    });
    f.store.workflow.updateTaskStage(candStages[0]!.id, { status: "delivered", updated_at: now });
    f.store.tasks.updateTask(candTask.id, { workflow_state: "idle", current_stage_id: candStages[1]!.id, current_run_id: null, updated_at: now });
    f.session.agents = [worktreeAgent({ id: "ext-cand-follow", workspaceId: "ws_cand" })];
    const candRes = await f.agentReq("POST", `/tasks/${candTask.id}/attach-session`, { agentId: "ext-cand-follow", stageId: candStages[1]!.id });
    expect(candRes.status).toBe(409);
    expect((await candRes.json()).error.code).toBe("workspace_mismatch");

    // 9) Cross-alias connection persistent exclusivity (same server_id on another connectionId)
    const aliasId = (await (await f.req("POST", "/api/connections", { name: "同机别名", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
    const aliasSession = new FakeSession();
    aliasSession.serverId = "srv_iso";
    aliasSession.agents = [worktreeAgent({ id: "ext-mono", labels: {} })];
    f.sessionByConnection.set(aliasId, aliasSession);
    await f.bridge.watch(aliasId);
    const rebindAlias = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplIso.id, title: "跨别名重复绑定",
      attachSession: { connectionId: aliasId, agentId: "ext-mono" },
    });
    expect(rebindAlias.status).toBe(409);
    expect((await rebindAlias.json()).error.code).toBe("session_already_bound");
    expect(f.store.tasks.listTasks({ q: "跨别名重复绑定" })).toEqual([]);
  });

  it("AC-5: writes only folio.task_id label, preserves existing labels, and degrades cleanly with redacted error on failure", async () => {
    const f = await setup();
    const tpl = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt" }]);

    // 1) Success writes ONLY folio.task_id and preserves existing labels
    f.session.agents = [sampleAgent({
      id: "ext-lbl-ok", cwd: "/repo", workspaceId: null, status: "idle",
      labels: { "user.team": "core" },
    })];
    const okRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "标签成功",
      attachSession: { agentId: "ext-lbl-ok" },
    });
    expect(okRes.status).toBe(201);
    const okBody = await okRes.json() as { task: TaskDto; labelSync: { synced: boolean } };
    expect(okBody.labelSync).toEqual({ synced: true });
    expect(f.session.updatedAgentLabels).toEqual([{ agentId: "ext-lbl-ok", labels: { "folio.task_id": okBody.task.id } }]);
    expect(f.session.agents[0]!.labels).toEqual({ "user.team": "core", "folio.task_id": okBody.task.id });

    // 2) Failure degrades cleanly, redacts secrets/URLs, and logs session_label_sync_failed
    const fakeSecret = ["desk", "secret", "value", "1234567890"].join("_");
    f.secrets.set(f.connectionId, fakeSecret);
    f.session.failUpdateAgentLabels = new Error(`daemon rejected at ws://127.0.0.1:9999/ws?token=${fakeSecret}`);
    f.session.agents = [sampleAgent({ id: "ext-lbl-fail", cwd: "/repo", workspaceId: null, status: "idle" })];
    const failRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "标签降级",
      attachSession: { agentId: "ext-lbl-fail" },
    });
    expect(failRes.status).toBe(201);
    const failBody = await failRes.json() as { task: TaskDto; labelSync: { synced: boolean; error?: string } };
    expect(failBody.labelSync.synced).toBe(false);
    expect(failBody.labelSync.error).toBeTruthy();
    expect(failBody.labelSync.error).not.toContain(fakeSecret);
    expect(failBody.labelSync.error).not.toContain("ws://127.0.0.1:9999");
    const act = f.store.collaboration.listActivity(failBody.task.id).find((item) => item.kind === "session_label_sync_failed");
    expect(act).toBeTruthy();
    expect(act!.body).not.toContain(fakeSecret);
    expect(act!.body).not.toContain("ws://127.0.0.1:9999");

    // 3) Timeout (5s) degrades cleanly without rolling back core binding
    f.session.failUpdateAgentLabels = null;
    const gate = Promise.withResolvers<void>();
    f.session.updateAgentLabelsGate = gate.promise;
    f.session.agents = [sampleAgent({ id: "ext-lbl-timeout", cwd: "/repo", workspaceId: null, status: "idle" })];
    vi.useFakeTimers();
    const pendingTimeout = f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "标签超时",
      attachSession: { agentId: "ext-lbl-timeout" },
    });
    await vi.advanceTimersByTimeAsync(5_005);
    const timeoutRes = await pendingTimeout;
    vi.useRealTimers();
    gate.resolve();
    expect(timeoutRes.status).toBe(201);
    const timeoutBody = await timeoutRes.json() as { task: TaskDto; run: StageRunDto; labelSync: { synced: boolean; error?: string } };
    expect(timeoutBody.labelSync).toEqual({ synced: false, error: "Session label sync timed out." });
    expect(f.store.runs.getStageRun(timeoutBody.run.id)?.paseo_agent_id).toBe("ext-lbl-timeout");
    expect(f.store.collaboration.listActivity(timeoutBody.task.id).some((item) => item.kind === "session_label_sync_failed")).toBe(true);
  });

  it("AC-6: enforces all external_session=1 guardrails (archive, workspace labels, reuse, model switch, workflow-patch)", async () => {
    const f = await setup();

    // 1) workflow-archive: skips external agent, does NOT block Folio workspace archive when terminal stage is external,
    //    and does NOT exempt external agent tagged with folio.task_id from workspace sharing guard.
    const tplArch = await f.template([
      { name: "实现", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ], { archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true });
    const tArch = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tplArch.id, title: "归档保护" })).json()).task as TaskDto;
    f.session.createdWorkspaceId = "ws_folio_owned";
    await f.engine.startWorkflow(tArch.id, human);
    await f.bridge.drain();
    const run1 = f.store.runs.getStageRun(f.store.tasks.getTask(tArch.id)!.current_run_id!)!;
    await f.engine.deliverStage(tArch.id, run1.id, { kind: "agent", name: "Agent", stageRunId: run1.id, tokenId: f.store.auth.activeRunTokens(run1.id)[0]?.id }, { summary: "实现完" });
    await f.bridge.drain();
    // Move to stage 2 idle so we can attach an external agent living inside ws_folio_owned.
    const archStages = f.store.workflow.listTaskStages(tArch.id);
    const now = new Date().toISOString();
    f.store.tasks.updateTask(tArch.id, { workflow_state: "idle", current_stage_id: archStages[1]!.id, current_run_id: null, updated_at: now });
    f.session.agents.push(worktreeAgent({ id: "ext-in-folio-ws", workspaceId: "ws_folio_owned", cwd: "/repo/.paseo/worktrees/owned" }));
    const boundInOwned = await f.agentReq("POST", `/tasks/${tArch.id}/attach-session`, {
      agentId: "ext-in-folio-ws", stageId: archStages[1]!.id, mode: "deliver", summary: "审查通过",
    });
    expect(boundInOwned.status).toBe(201);
    await f.bridge.drain();
    await settle();
    // External agent MUST NOT be archived; Folio workspace MUST NOT be archived because unarchived external agent still lives inside it!
    expect(f.session.archivedAgents).not.toContain("ext-in-folio-ws");
    expect(f.session.archivedWorkspaces).not.toContain("ws_folio_owned");

    // Now test terminal external stage on a SEPARATE workspace does NOT block archiving an earlier Folio-owned workspace (different group).
    const tplSep = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, cwd: "/repo", autoAdvance: false },
      { name: "外部收尾", kind: "agent", provider: "codex/gpt", cwd: "/repo-b", autoAdvance: true },
    ], { archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true });
    const tSep = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tplSep.id, title: "不阻塞归档" })).json()).task as TaskDto;
    f.session.createdWorkspaceId = "ws_folio_clean";
    await f.engine.startWorkflow(tSep.id, human);
    await f.bridge.drain();
    const sepRun1 = f.store.runs.getStageRun(f.store.tasks.getTask(tSep.id)!.current_run_id!)!;
    await f.engine.deliverStage(tSep.id, sepRun1.id, { kind: "agent", name: "Agent", stageRunId: sepRun1.id, tokenId: f.store.auth.activeRunTokens(sepRun1.id)[0]?.id }, { summary: "设计完" });
    await f.bridge.drain();
    const sepStages = f.store.workflow.listTaskStages(tSep.id);
    f.store.tasks.updateTask(tSep.id, { workflow_state: "idle", current_stage_id: sepStages[1]!.id, current_run_id: null, updated_at: now });
    f.session.agents.push(sampleAgent({ id: "ext-sep", cwd: "/repo-b", workspaceId: "ws_other_sep", status: "idle" }));
    expect((await f.agentReq("POST", `/tasks/${tSep.id}/attach-session`, {
      agentId: "ext-sep", stageId: sepStages[1]!.id, mode: "deliver", summary: "收尾",
    })).status).toBe(201);
    await f.bridge.drain();
    await settle();
    expect(f.session.archivedAgents).not.toContain("ext-sep");
    expect(f.session.archivedWorkspaces).toContain("ws_folio_clean");

    // 1b) workspace-label-sync & workspace-title-sync:
    //     - Active Folio-created workspace hosting an unarchived external agent tagged with folio.task_id
    //       is treated as non-exclusive across open adopt, delivered external run, and task-delete cleanup.
    //     - Active external-only worktree (workspace_created_by_folio = 0) is never inspected or mutated.
    const tplActiveWs = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
      { name: "外部接管", kind: "agent", provider: "codex/gpt", autoAdvance: false },
    ]);
    const tOwnedActive = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tplActiveWs.id, title: "外部代理驻留不改标签与标题",
    })).json()).task as TaskDto;
    f.session.createdWorkspaceId = "ws_folio_active_ext";
    await f.engine.startWorkflow(tOwnedActive.id, human);
    await f.bridge.drain();
    const ownedActiveRun1 = f.store.runs.getStageRun(f.store.tasks.getTask(tOwnedActive.id)!.current_run_id!)!;
    await f.engine.deliverStage(
      tOwnedActive.id,
      ownedActiveRun1.id,
      { kind: "agent", name: "Agent", stageRunId: ownedActiveRun1.id, tokenId: f.store.auth.activeRunTokens(ownedActiveRun1.id)[0]?.id },
      { summary: "设计完" },
    );
    await f.bridge.drain();
    const ownedActiveStages = f.store.workflow.listTaskStages(tOwnedActive.id);
    f.store.tasks.updateTask(tOwnedActive.id, { workflow_state: "idle", current_stage_id: ownedActiveStages[1]!.id, current_run_id: null, updated_at: now });
    f.session.agents.push(worktreeAgent({
      id: "ext-in-active-folio-ws",
      workspaceId: "ws_folio_active_ext",
      cwd: "/repo/.paseo/worktrees/active-ext",
    }));
    const adoptedInOwned = await f.agentReq("POST", `/tasks/${tOwnedActive.id}/attach-session`, {
      agentId: "ext-in-active-folio-ws", stageId: ownedActiveStages[1]!.id, mode: "adopt",
    });
    expect(adoptedInOwned.status).toBe(201);
    const adoptedInOwnedRunId = (await adoptedInOwned.json() as { run: StageRunDto }).run.id;
    // Simulate Paseo reflecting the synced folio.task_id label onto the live external agent.
    const syncedExtAgent = f.session.agents.find((a) => a.id === "ext-in-active-folio-ws")!;
    syncedExtAgent.labels = { ...(syncedExtAgent.labels ?? {}), "folio.task_id": tOwnedActive.id };
    f.session.emitAgents();
    await f.bridge.drain();

    // Also create an active task bound exclusively to an external worktree (workspace_created_by_folio = 0).
    f.session.agents.push(worktreeAgent({ id: "ext-only-ws-agent", workspaceId: "ws_ext_only_sync", cwd: "/repo/.paseo/worktrees/ext-only" }));
    expect((await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplActiveWs.id,
      title: "外部工作区不改标签与标题",
      attachSession: { agentId: "ext-only-ws-agent", mode: "adopt" },
    })).status).toBe(201);
    f.session.emitAgents();
    await f.bridge.drain();

    // Force a title change after attach so WorkspaceTitleSync cannot short-circuit on cached applied_title.
    expect((await f.req("PATCH", `/api/tasks/${tOwnedActive.id}`, { title: "外部代理驻留-标题已变更1" })).status).toBe(200);
    f.session.workspaceLabelsSupported = true;
    f.session.workspaceLabelCalls = [];
    f.session.workspaceTitleCalls = [];
    const labelSync = new WorkspaceLabelSync(f.store, f.bridge, { debounceMs: 0 });
    const titleSync = new WorkspaceTitleSync(f.store, f.bridge, { debounceMs: 0 });
    labelSync.start();
    titleSync.start();
    await labelSync.flush();
    await titleSync.flush();
    expect(f.session.workspaceLabelCalls.filter((call) => call.workspaceId === "ws_folio_active_ext")).toEqual([]);
    expect(f.session.workspaceLabelCalls.filter((call) => call.workspaceId === "ws_ext_only_sync")).toEqual([]);
    expect(f.session.workspaceTitleCalls.filter((call) => call.workspaceId === "ws_folio_active_ext")).toEqual([]);
    expect(f.session.workspaceTitleCalls.filter((call) => call.workspaceId === "ws_ext_only_sync")).toEqual([]);

    // Deliver the external stage (autoAdvance=false keeps task active waiting_human) while external agent stays unarchived
    // with folio.task_id -> exercises the cachedAgents externalAgentIds guard (not the open-run fast path).
    expect((await f.agentReq("POST", `/tasks/${tOwnedActive.id}/deliver`, {
      stageRunId: adoptedInOwnedRunId, summary: "外部阶段交付",
    })).status).toBe(200);
    expect((await f.req("PATCH", `/api/tasks/${tOwnedActive.id}`, { title: "外部代理驻留-标题已变更2" })).status).toBe(200);
    f.session.workspaceLabelCalls = [];
    f.session.workspaceTitleCalls = [];
    labelSync.reconcileTask(tOwnedActive.id);
    titleSync.reconcileTask(tOwnedActive.id);
    await labelSync.flush();
    await titleSync.flush();
    expect(f.session.workspaceLabelCalls.filter((call) => call.workspaceId === "ws_folio_active_ext")).toEqual([]);
    expect(f.session.workspaceTitleCalls.filter((call) => call.workspaceId === "ws_folio_active_ext")).toEqual([]);

    // Seed a prior Folio-mounted label on ws_folio_active_ext and delete the task -> deleted-task cleanup MUST preserve
    // the external-agent guard even after stage_runs cascade-delete, so the remote workspace label is not touched.
    f.session.workspaceLabels.set("ws_folio_active_ext", ["Folio"]);
    f.store.workspaceLabelState.upsert({
      connection_id: f.connectionId,
      endpoint_generation: f.store.connections.getConnection(f.connectionId)!.endpoint_generation,
      workspace_id: "ws_folio_active_ext",
      slot: "source",
      task_id: tOwnedActive.id,
      label_name: "Folio",
      mounted_by_folio: 1,
      attention_cycle_key: null,
      suppressed_cycle_key: null,
      updated_at: now,
    });
    f.session.workspaceLabelCalls = [];
    expect((await f.req("DELETE", `/api/tasks/${tOwnedActive.id}`)).status).toBe(200);
    await labelSync.flush();
    expect(f.session.workspaceLabelCalls.filter((call) => call.workspaceId === "ws_folio_active_ext")).toEqual([]);
    expect(f.session.workspaceLabels.get("ws_folio_active_ext")).toEqual(["Folio"]);
    await labelSync.close();
    await titleSync.close();
  });

  it("AC-6: protects external_session=1 from agent reuse, auto model switch, and workflow-patch false positives", async () => {
    const f = await setup();
    const now = new Date().toISOString();

    // 1) agent-reuse: rejecting back to an external_session=1 stage MUST NOT reuse or interrupt it; spawns a fresh agent.
    const tplReuse = await f.template([
      { name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ], { reuseStageAgent: true });
    f.session.agents.push(sampleAgent({ id: "ext-no-reuse", cwd: "/repo", workspaceId: null, status: "idle" }));
    const reuseCreate = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplReuse.id, title: "不复用外部会话",
      attachSession: { agentId: "ext-no-reuse", mode: "deliver", summary: "一版完成" },
    });
    expect(reuseCreate.status).toBe(201);
    const reuseTask = (await reuseCreate.json()).task as TaskDto;
    await f.bridge.drain();
    const reuseStages = f.store.workflow.listTaskStages(reuseTask.id);
    const reviewRunId = f.store.tasks.getTask(reuseTask.id)!.current_run_id!;
    const createsBeforeReject = f.session.creates.length;
    const sendsBeforeReject = f.session.sends.length;
    const rejRes = await f.agentReq("POST", `/tasks/${reuseTask.id}/stages/${reuseStages[1]!.id}/reject`, {
      targetStageId: reuseStages[0]!.id, reason: "重做", expectedRunId: reviewRunId,
    });
    expect(rejRes.status).toBe(200);
    await f.bridge.drain();
    expect(f.session.sends.slice(sendsBeforeReject).filter((s) => s.id === "ext-no-reuse")).toEqual([]);
    expect(f.session.creates.length).toBe(createsBeforeReject + 1);

    // 2) model-switch-flow: adopted running external session hitting quota error skips auto model switch and parks error.
    const fSwitch = await setup();
    const cfg = (await (await fSwitch.agentReq("GET", "/model-switch/config")).json()).config as Record<string, unknown>;
    expect((await fSwitch.agentReq("PUT", "/model-switch/config", {
      ...cfg,
      enabled: true,
    })).status).toBe(200);
    const tplSwitch = await fSwitch.template([{
      name: "开发", kind: "agent",
      modelCandidates: [{ provider: "codex/gpt", modeId: null, thinkingOptionId: null }, { provider: "codex/gpt-mini", modeId: null, thinkingOptionId: null }],
    }]);
    fSwitch.session.agents = [sampleAgent({
      id: "ext-no-switch", cwd: "/repo", workspaceId: null, status: "running",
      provider: "codex", model: "gpt",
      activeTurn: { turnId: "turn-sw", startedAt: now },
    })];
    const swRes = await fSwitch.agentReq("POST", "/tasks", {
      projectId: fSwitch.projectId, templateId: tplSwitch.id, title: "外部会话不切模",
      attachSession: { agentId: "ext-no-switch", mode: "adopt" },
    });
    expect(swRes.status).toBe(201);
    const swBody = await swRes.json() as { task: TaskDto; run: StageRunDto };
    await vi.waitFor(() => expect(fSwitch.session.pendingWaitCount()).toBeGreaterThan(0));
    fSwitch.session.agents[0]!.status = "error";
    fSwitch.session.agents[0]!.activeTurn = null;
    fSwitch.session.agents[0]!.lastError = "429 rate limit exceeded";
    fSwitch.session.releaseWait({ status: "error", error: "429 rate limit exceeded", lastMessage: null });
    await fSwitch.bridge.drain();
    await settle();
    expect(fSwitch.session.switches).toEqual([]);
    expect(fSwitch.session.creates).toEqual([]);
    expect(fSwitch.store.runs.getStageRun(swBody.run.id)).toMatchObject({
      status: "awaiting_delivery",
      error: "429 rate limit exceeded",
    });
    expect(fSwitch.store.tasks.getTask(swBody.task.id)?.workflow_state).toBe("awaiting_delivery");

    // 4) workflow-patch: patching future stages on a task with skipped owner + carried external worktree succeeds without migration_workspace_broken
    const tplPatch = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
      { name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: false },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    f.session.agents = [worktreeAgent({ id: "ext-patch-wt", workspaceId: "ws_patch_wt" })];
    const patchTaskRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplPatch.id, title: "补丁兼容",
      attachSession: { agentId: "ext-patch-wt", templateStageId: tplPatch.stages[1]!.id, mode: "adopt" },
    });
    expect(patchTaskRes.status).toBe(201);
    const patchBody = await patchTaskRes.json() as { task: TaskDto; run: StageRunDto };
    const patchStages = f.store.workflow.listTaskStages(patchBody.task.id);
    const patched = await f.agentReq("POST", `/tasks/${patchBody.task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: patchStages[2]!.id, fields: { name: "深度审查" } }],
      reason: "调整后续审查阶段",
      expectedStageId: patchStages[1]!.id,
      expectedRunId: patchBody.run.id,
    });
    expect(patched.status).toBe(200);
    expect(f.store.workflow.listTaskStages(patchBody.task.id)[2]!.name).toBe("深度审查");

    // 4) template-migration: updating template and migrating an open task with carried external worktree succeeds cleanly.
    f.session.agents = [worktreeAgent({ id: "ext-mig-wt", workspaceId: "ws_mig_wt" })];
    const migTaskRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId, templateId: tplPatch.id, title: "模板迁移兼容",
      attachSession: { agentId: "ext-mig-wt", templateStageId: tplPatch.stages[1]!.id, mode: "adopt" },
    });
    expect(migTaskRes.status).toBe(201);
    const migTask = (await migTaskRes.json() as { task: TaskDto }).task;
    const updTplRes = await f.req("PATCH", `/api/templates/${tplPatch.id}`, {
      stages: [
        { id: tplPatch.stages[0]!.id, name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
        { id: tplPatch.stages[1]!.id, name: "实现", kind: "agent", provider: "codex/gpt", autoAdvance: false },
        { id: tplPatch.stages[2]!.id, name: "迁移后审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      ],
    });
    expect(updTplRes.status).toBe(200);
    const preview = await f.agentReq("GET", `/tasks/${migTask.id}/template-migration/preview`);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { canMigrate: boolean; planToken: string | null };
    expect(previewBody.canMigrate).toBe(true);
    expect(previewBody.planToken).toBeTruthy();
    const migrated = await f.agentReq("POST", `/tasks/${migTask.id}/template-migration`, { planToken: previewBody.planToken });
    expect(migrated.status).toBe(200);
    expect(f.store.workflow.listTaskStages(migTask.id)[2]!.name).toBe("迁移后审查");
  });

  it("AC-7: exposes pure-English MCP schemas without oneOf/anyOf/allOf/not and includes defaultTemplateStages on projects", async () => {
    const f = await setup();
    const tpl = await f.template([
      { name: "设计", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
      { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    expect((await f.req("PATCH", `/api/projects/${f.projectId}`, { defaultTemplateId: tpl.id })).status).toBe(200);

    const listRes = await f.agentReq("GET", "/projects");
    expect(listRes.status).toBe(200);
    const projects = (await listRes.json() as { projects: ProjectDto[] }).projects;
    const found = projects.find((p) => p.id === f.projectId);
    expect(found?.defaultTemplateStages).toEqual([
      { id: tpl.stages[0]!.id, position: 0, name: "设计", kind: "agent", isolateWorkspace: true, autoAdvance: false },
      { id: tpl.stages[1]!.id, position: 1, name: "开发", kind: "agent", isolateWorkspace: false, autoAdvance: true },
    ]);

    const toolsRes = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${f.adminToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    expect(toolsRes.status).toBe(200);
    const toolsJson = await toolsRes.json() as { result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> } };
    const attachTool = toolsJson.result.tools.find((t) => t.name === "attach_session");
    const createTool = toolsJson.result.tools.find((t) => t.name === "create_task");
    expect(attachTool).toBeTruthy();
    expect(createTool).toBeTruthy();
    const rawAttach = JSON.stringify(attachTool);
    const rawCreateAttach = JSON.stringify((createTool!.inputSchema as { properties: Record<string, unknown> }).properties.attachSession);
    for (const raw of [rawAttach, rawCreateAttach]) {
      expect(raw).not.toMatch(/[\u4e00-\u9fff]/);
      expect(raw).not.toContain('"oneOf"');
      expect(raw).not.toContain('"anyOf"');
      expect(raw).not.toContain('"allOf"');
      expect(raw).not.toContain('"not"');
    }

    // Stage run token MUST NOT see attach_session and gets 403 calling it directly.
    const started = (await (await f.req("POST", "/api/tasks", { projectId: f.projectId, templateId: tpl.id, title: "阶段令牌权限" })).json()).task as TaskDto;
    await f.engine.startWorkflow(started.id, human);
    await f.bridge.drain();
    const runToken = bindRunToken(f.store, f.store.tasks.getTask(started.id)!.current_run_id!);
    const runToolsRes = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/list", params: {} }),
    });
    expect(await runToolsRes.text()).not.toContain("attach_session");
    const runCall = await f.mcpCall("attach_session", { taskId: started.id, agentId: "ext-1" }, runToken);
    expect(runCall.body.result?.isError).toBe(true);
  });

  it("B1–B4 & archived-project regressions: non-git normalizeAgent, parent traversal, retargeted alias exclusivity, create_task strict validation, waiting_human, and archived project race", async () => {
    const f = await setup({ cwd: "/repo", serverId: "srv_reg" });
    const tplIso = await f.template([
      { name: "实现", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: true },
      { name: "审查", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    const tplPlain = await f.template([
      { name: "普通", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    const beforeTasks = f.store.tasks.listTasks({}).length;

    // B1a: normalizeAgent with explicit checkout.isGit=false and isPaseoOwnedWorktree=false must NOT become isWorktree=true
    const nonGit = normalizeAgent(
      {
        id: "ext-nongit-path",
        title: "非 Git 伪装目录",
        provider: "codex",
        model: "gpt",
        cwd: "/tmp/.paseo/worktrees/empty",
        workspaceId: "empty-ws",
        status: "idle",
      },
      {
        projectName: "Empty",
        checkout: {
          isGit: false,
          isPaseoOwnedWorktree: false,
          worktreeRoot: null,
          mainRepoRoot: null,
        },
      },
    );
    expect(nonGit.isWorktree).toBeUndefined();
    f.session.agents = [nonGit];
    const nonGitRes = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplIso.id,
      title: "B1a 非 Git 拒绝",
      attachSession: { agentId: "ext-nongit-path", mode: "deliver", summary: "should fail" },
    });
    expect(nonGitRes.status).toBe(409);
    expect((await nonGitRes.json()).error.code).toBe("workspace_mismatch");
    expect(f.session.creates).toEqual([]);
    expect(f.session.updatedAgentLabels).toEqual([]);

    // B1b: parent traversal cwd=/repo/../other vs mainRepoRoot=/repo MUST be rejected with 409 workspace_mismatch
    const traversalProjId = (await (await f.req("POST", "/api/projects", {
      name: "越界目录项目",
      defaultConnectionId: f.connectionId,
      defaultCwd: "/repo/../other",
    })).json() as { project: ProjectDto }).project.id;
    f.session.agents = [worktreeAgent({ id: "ext-trav", workspaceId: "ws_trav", mainRepoRoot: "/repo" })];
    const travRes = await f.agentReq("POST", "/tasks", {
      projectId: traversalProjId,
      templateId: tplIso.id,
      title: "B1b 路径越界拒绝",
      attachSession: { agentId: "ext-trav", mode: "deliver", summary: "should fail" },
    });
    expect(travRes.status).toBe(409);
    expect((await travRes.json()).error.code).toBe("workspace_mismatch");
    expect(f.session.creates).toEqual([]);

    // B3a: create_task attachSession.templateId forbidden (must NOT override top-level templateId) on both REST & MCP
    f.session.agents = [sampleAgent({ id: "ext-plain-b3", cwd: "/repo", workspaceId: null, status: "idle" })];
    const overrideRest = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplIso.id,
      title: "B3 禁止覆盖模板 REST",
      attachSession: { agentId: "ext-plain-b3", templateId: tplPlain.id },
    });
    expect(overrideRest.status).toBe(400);
    expect((await overrideRest.json()).error.code).toBe("bad_field");
    const overrideMcp = await f.mcpCall("create_task", {
      projectId: f.projectId,
      templateId: tplIso.id,
      title: "B3 禁止覆盖模板 MCP",
      attachSession: { agentId: "ext-plain-b3", templateId: tplPlain.id },
    });
    expect(overrideMcp.body.result?.isError).toBe(true);

    // B3b: explicit empty string mode/connectionId/serverId/workspaceId rejected with 400 bad_field on REST & MCP
    for (const badAttach of [
      { agentId: "ext-plain-b3", mode: "" },
      { agentId: "ext-plain-b3", connectionId: "" },
      { agentId: "ext-plain-b3", serverId: "" },
      { agentId: "ext-plain-b3", workspaceId: "" },
    ]) {
      const r = await f.agentReq("POST", "/tasks", {
        projectId: f.projectId,
        templateId: tplPlain.id,
        title: "B3 空值拒绝",
        attachSession: badAttach,
      });
      expect(r.status, JSON.stringify(badAttach)).toBe(400);
      expect((await r.json()).error.code).toBe("bad_field");
      const m = await f.mcpCall("create_task", {
        projectId: f.projectId,
        templateId: tplPlain.id,
        title: "B3 空值拒绝 MCP",
        attachSession: badAttach,
      });
      expect(m.body.result?.isError, JSON.stringify(badAttach)).toBe(true);
    }

    // Verify zero orphan tasks written across all B1/B3 rejections
    expect(f.store.tasks.listTasks({}).length).toBe(beforeTasks);

    // B4: waiting_human WITH an open human_only run MUST return 409 waiting_human
    const tplHuman = await f.template([
      { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "人工验收", kind: "human_only", autoAdvance: true },
      { name: "发布", kind: "agent", provider: "codex/gpt", autoAdvance: true },
    ]);
    f.session.agents = [sampleAgent({ id: "ext-b4-1", cwd: "/repo", workspaceId: null, status: "idle" })];
    const b4Created = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplHuman.id,
      title: "B4 人工门禁",
      attachSession: { agentId: "ext-b4-1", mode: "deliver", summary: "进入人工验收" },
    });
    expect(b4Created.status).toBe(201);
    const b4Task = (await b4Created.json()).task as TaskDto;
    expect(b4Task.workflowState).toBe("waiting_human");
    expect(f.store.runs.getStageRun(b4Task.currentRunId!)?.kind).toBe("human_only");
    f.session.agents.push(sampleAgent({ id: "ext-b4-2", cwd: "/repo", workspaceId: null, status: "idle" }));
    const b4Reattach = await f.agentReq("POST", `/tasks/${b4Task.id}/attach-session`, { agentId: "ext-b4-2" });
    expect(b4Reattach.status).toBe(409);
    expect((await b4Reattach.json()).error.code).toBe("waiting_human");

    // B2: alias connection URL change (endpoint_generation 0 -> 1) + label sync failure still enforces 409 session_already_bound
    const connA = (await (await f.req("POST", "/api/connections", { name: "同宿A", url: "ws://127.0.0.1:9001/ws" })).json()).connection.id as string;
    const connB = (await (await f.req("POST", "/api/connections", { name: "同宿B", url: "ws://127.0.0.1:9002/ws" })).json()).connection.id as string;
    const sessA = new FakeSession();
    sessA.serverId = "srv_b2_retarget";
    sessA.failUpdateAgentLabels = new Error("label write failed");
    const sessB = new FakeSession();
    sessB.serverId = "srv_b2_retarget";
    f.sessionByConnection.set(connA, sessA);
    f.sessionByConnection.set(connB, sessB);
    await f.bridge.watch(connA);
    await f.bridge.watch(connB);
    const tplA = await f.template([{ name: "执行A", kind: "agent", provider: "codex/gpt", connectionId: connA, autoAdvance: true }]);
    const tplB = await f.template([{ name: "执行B", kind: "agent", provider: "codex/gpt", connectionId: connB, autoAdvance: true }]);
    sessA.agents = [sampleAgent({ id: "ext-b2-shared", cwd: "/repo", workspaceId: null, status: "idle" })];
    sessB.agents = [sampleAgent({ id: "ext-b2-shared", cwd: "/repo", workspaceId: null, status: "idle" })];
    const b2First = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplA.id,
      title: "B2 首次交付",
      attachSession: { connectionId: connA, agentId: "ext-b2-shared", mode: "deliver", summary: "done" },
    });
    expect(b2First.status).toBe(201);
    const b2FirstBody = await b2First.json() as { task: TaskDto; labelSync: { synced: boolean } };
    expect(b2FirstBody.task.workflowState).toBe("completed");
    expect(b2FirstBody.labelSync.synced).toBe(false);

    // Change A's URL (endpoint_generation 0 -> 1) and re-watch the same host
    expect((await f.req("PATCH", `/api/connections/${connA}`, { url: "ws://127.0.0.1:9011/ws" })).status).toBe(200);
    expect(f.store.connections.getConnection(connA)?.endpoint_generation).toBe(1);
    await f.bridge.watch(connA);

    const tasksBeforeB2Second = f.store.tasks.listTasks({}).length;
    const b2Second = await f.agentReq("POST", "/tasks", {
      projectId: f.projectId,
      templateId: tplB.id,
      title: "B2 换址后禁重复交付",
      attachSession: { connectionId: connB, agentId: "ext-b2-shared", mode: "deliver", summary: "dup" },
    });
    expect(b2Second.status).toBe(409);
    expect((await b2Second.json()).error.code).toBe("session_already_bound");
    expect(f.store.tasks.listTasks({}).length).toBe(tasksBeforeB2Second);

    // Archived project guard: both pre-archived and archived during live inspect reject with 400 project_archived and zero orphan
    const archProjId = (await (await f.req("POST", "/api/projects", {
      name: "待归档项目",
      defaultConnectionId: f.connectionId,
      defaultCwd: "/repo",
    })).json() as { project: ProjectDto }).project.id;
    const archGate = Promise.withResolvers<void>();
    const origRefresh = f.session.refreshAgent.bind(f.session);
    let enteredRefresh = false;
    f.session.refreshAgent = async (id: string) => {
      if (id === "ext-arch-race") {
        enteredRefresh = true;
        await archGate.promise;
      }
      return origRefresh(id);
    };
    f.session.agents = [sampleAgent({ id: "ext-arch-race", cwd: "/repo", workspaceId: null, status: "idle" })];
    const tasksBeforeArch = f.store.tasks.listTasks({}).length;
    const pendingArchCreate = f.agentReq("POST", "/tasks", {
      projectId: archProjId,
      templateId: tplPlain.id,
      title: "归档竞态建单",
      attachSession: { agentId: "ext-arch-race" },
    });
    await vi.waitFor(() => expect(enteredRefresh).toBe(true));
    expect((await f.req("PATCH", `/api/projects/${archProjId}`, { archived: true })).status).toBe(200);
    archGate.resolve();
    const archRaceRes = await pendingArchCreate;
    expect(archRaceRes.status).toBe(400);
    expect((await archRaceRes.json()).error.code).toBe("project_archived");
    expect(f.store.tasks.listTasks({}).length).toBe(tasksBeforeArch);
  });

  it("review-brief compatibility: blocks attach while pending_review, blocks same-stage deliver on revision_requested, and supersedes skipped-stage briefs so later acceptance never deadlocks", async () => {
    const f = await setup({ cwd: "/repo" });
    const tpl = await f.template([
      { name: "方案", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      { name: "交付", kind: "agent", provider: "codex/gpt", autoAdvance: false },
    ]);
    const briefPayload = {
      kind: "decision",
      title: "方案决策简报",
      bottomLine: "请拍板方案路线。",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "概述", body: "方案对比与风险分析。" }],
      decisions: [{
        id: "d1",
        prompt: "选择实现路线",
        options: [
          { id: "a", label: "方案 A", recommended: true },
          { id: "b", label: "方案 B" },
        ],
      }],
    };

    // Case 1: Task fails while holding a pending_review brief -> attach_session (both adopt & deliver) MUST be rejected with 409 review_brief_pending without mutating run/brief.
    const tPending = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "待审简报拦截",
    })).json() as { task: TaskDto }).task;
    await f.engine.startWorkflow(tPending.id, human);
    await f.bridge.drain();
    const pendingRunId = f.store.tasks.getTask(tPending.id)!.current_run_id!;
    const pendingToken = bindRunToken(f.store, pendingRunId);
    const submitPending = await f.mcpCall("submit_review_brief", briefPayload, pendingToken);
    expect(submitPending.body.result?.isError).not.toBe(true);
    const pendingBriefId = (JSON.parse(submitPending.body.result!.content![0]!.text) as { brief: { id: string } }).brief.id;
    // Simulate run crash so task becomes workflow_state="failed" while brief remains pending_review.
    const failTs = new Date().toISOString();
    f.store.runs.updateStageRun(pendingRunId, { status: "error", error: "crashed", finished_at: failTs, updated_at: failTs });
    f.store.tasks.updateTask(tPending.id, { workflow_state: "failed", updated_at: failTs });

    f.session.agents = [sampleAgent({ id: "ext-rb-pending", cwd: "/repo", workspaceId: null, status: "idle" })];
    const pendingStages = f.store.workflow.listTaskStages(tPending.id);
    const adoptPending = await f.agentReq("POST", `/tasks/${tPending.id}/attach-session`, {
      agentId: "ext-rb-pending", stageId: pendingStages[0]!.id, mode: "adopt",
    });
    expect(adoptPending.status).toBe(409);
    expect((await adoptPending.json()).error.code).toBe("review_brief_pending");
    expect(f.store.tasks.getTask(tPending.id)?.current_run_id).toBe(pendingRunId);
    expect(f.store.reviewBriefs.getBrief(pendingBriefId)?.active_run_id).toBe(pendingRunId);

    const skipPending = await f.agentReq("POST", `/tasks/${tPending.id}/attach-session`, {
      agentId: "ext-rb-pending", stageId: pendingStages[1]!.id, mode: "deliver", summary: "skip",
    });
    expect(skipPending.status).toBe(409);
    expect((await skipPending.json()).error.code).toBe("review_brief_pending");

    // Case 2: Stage 0 has revision_requested brief and run failed:
    // - Same-stage mode="deliver" is blocked with 409 review_brief_revision_required (no dirty run left).
    // - Skipping Stage 0 to attach Stage 1 supersedes Stage 0's revision_requested brief, letting Stage 1 deliver and final accept succeed without deadlock.
    const tRev = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "跳过含打回简报阶段",
    })).json() as { task: TaskDto }).task;
    await f.engine.startWorkflow(tRev.id, human);
    await f.bridge.drain();
    const revRunId = f.store.tasks.getTask(tRev.id)!.current_run_id!;
    const revToken = bindRunToken(f.store, revRunId);
    const submitRev = await f.mcpCall("submit_review_brief", briefPayload, revToken);
    expect(submitRev.body.result?.isError).not.toBe(true);
    const revBriefId = (JSON.parse(submitRev.body.result!.content![0]!.text) as { brief: { id: string } }).brief.id;
    const revStages = f.store.workflow.listTaskStages(tRev.id);
    const revDecide = await f.req("POST", `/api/tasks/${tRev.id}/briefs/${revBriefId}/decide`, {
      action: "reject",
      expectedStageId: revStages[0]!.id,
      expectedRunId: revRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: "需要补充边界方案",
    });
    expect(revDecide.status).toBe(200);
    // Reject restarts Stage 0 with a new run; mark that current run failed so task is enterable for attach_session.
    const revCurrentRunId = f.store.tasks.getTask(tRev.id)!.current_run_id!;
    const revFailTs = new Date().toISOString();
    f.store.runs.updateStageRun(revCurrentRunId, { status: "error", error: "crashed", finished_at: revFailTs, updated_at: revFailTs });
    f.store.tasks.updateTask(tRev.id, { workflow_state: "failed", updated_at: revFailTs });

    const runsBeforeBypass = f.store.runs.listStageRuns(tRev.id).length;
    f.session.agents = [sampleAgent({ id: "ext-rb-rev", cwd: "/repo", workspaceId: null, status: "idle" })];
    const sameStageDeliver = await f.agentReq("POST", `/tasks/${tRev.id}/attach-session`, {
      agentId: "ext-rb-rev", stageId: revStages[0]!.id, mode: "deliver", summary: "try bypass",
    });
    expect(sameStageDeliver.status).toBe(409);
    expect((await sameStageDeliver.json()).error.code).toBe("review_brief_revision_required");
    expect(f.store.runs.listStageRuns(tRev.id)).toHaveLength(runsBeforeBypass);

    // Skipping Stage 0 to deliver Stage 1 supersedes Stage 0's brief and unblocks final acceptance!
    const skipStageDeliver = await f.agentReq("POST", `/tasks/${tRev.id}/attach-session`, {
      agentId: "ext-rb-rev", stageId: revStages[1]!.id, mode: "deliver", summary: "已完成交付",
    });
    expect(skipStageDeliver.status).toBe(201);
    expect(f.store.reviewBriefs.getBrief(revBriefId)?.status).toBe("superseded");
    expect(f.store.tasks.getTask(tRev.id)?.workflow_state).toBe("waiting_human");

    const stage1RunId = (await skipStageDeliver.json() as { run: StageRunDto }).run.id;
    const acceptRes = await f.req("POST", `/api/tasks/${tRev.id}/accept`, { expectedRunId: stage1RunId });
    expect(acceptRes.status).toBe(200);
    expect(f.store.tasks.getTask(tRev.id)?.status).toBe("done");

    // Case 3: Same-stage mode="adopt" on a revision_requested brief IS allowed so the external session can revise it.
    const tAdoptRev = (await (await f.req("POST", "/api/tasks", {
      projectId: f.projectId, templateId: tpl.id, title: "同阶段接管修订简报",
    })).json() as { task: TaskDto }).task;
    await f.engine.startWorkflow(tAdoptRev.id, human);
    await f.bridge.drain();
    const adoptRevRunId = f.store.tasks.getTask(tAdoptRev.id)!.current_run_id!;
    const adoptRevToken = bindRunToken(f.store, adoptRevRunId);
    const submitAdoptRev = await f.mcpCall("submit_review_brief", briefPayload, adoptRevToken);
    const adoptRevBriefId = (JSON.parse(submitAdoptRev.body.result!.content![0]!.text) as { brief: { id: string } }).brief.id;
    const adoptRevStages = f.store.workflow.listTaskStages(tAdoptRev.id);
    expect((await f.req("POST", `/api/tasks/${tAdoptRev.id}/briefs/${adoptRevBriefId}/decide`, {
      action: "reject",
      expectedStageId: adoptRevStages[0]!.id,
      expectedRunId: adoptRevRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: "请修订",
    })).status).toBe(200);
    const adoptCurRunId = f.store.tasks.getTask(tAdoptRev.id)!.current_run_id!;
    const adoptFailTs = new Date().toISOString();
    f.store.runs.updateStageRun(adoptCurRunId, { status: "error", error: "crashed", finished_at: adoptFailTs, updated_at: adoptFailTs });
    f.store.tasks.updateTask(tAdoptRev.id, { workflow_state: "failed", updated_at: adoptFailTs });

    f.session.agents = [sampleAgent({ id: "ext-rb-adopt-rev", cwd: "/repo", workspaceId: null, status: "idle" })];
    const adoptSame = await f.agentReq("POST", `/tasks/${tAdoptRev.id}/attach-session`, {
      agentId: "ext-rb-adopt-rev", stageId: adoptRevStages[0]!.id, mode: "adopt",
    });
    expect(adoptSame.status).toBe(201);
    expect(f.store.reviewBriefs.getBrief(adoptRevBriefId)?.status).toBe("revision_requested");
  });
});
