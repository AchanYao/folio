import { afterEach, describe, expect, it } from "vitest";
import type { AgentUsageDto } from "../shared/dto/connection.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, login, sampleAgent, type FakeSession } from "./helpers.js";

type Fixture = OpenedFolio & {
  root: string;
  passphrase: string;
  session: FakeSession;
  auth: { cookie: string; csrf: string };
  connectionId: string;
  request: (method: string, path: string, body?: unknown) => Promise<Response>;
  taskId: string;
};

const desks: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const agentStage = (overrides: Record<string, unknown> = {}) => ({
  name: "实现",
  kind: "agent",
  provider: "codex/gpt",
  ...overrides,
});

const usage = (inputTokens: number): AgentUsageDto => ({
  inputTokens,
  cachedInputTokens: 2,
  outputTokens: 3,
  totalCostUsd: 0.5,
  contextWindowUsedTokens: 100,
  contextWindowMaxTokens: 1000,
});

function lastUsageInput(run: { usage_json?: string | null } | null | undefined): number | null {
  const parsed = run?.usage_json ? JSON.parse(run.usage_json) as { usage_segments?: Array<{ latest?: AgentUsageDto | null }> } : null;
  return parsed?.usage_segments?.at(-1)?.latest?.inputTokens ?? null;
}

async function setup(stages: unknown[], options: { archiveWorkspace?: boolean } = {}): Promise<Fixture> {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (method: string, path: string, body?: unknown) =>
    Promise.resolve(desk.app.request(`http://localhost${path}`, authed(auth, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    })));
  const project = await request("POST", "/api/projects", {
    name: "先交付工作区", defaultConnectionId: connectionId, defaultCwd: "/repo",
  });
  expect(project.status).toBe(201);
  const { project: createdProject } = await project.json() as { project: { id: string } };
  const template = await request("POST", "/api/templates", {
    name: "先交付工作区模板",
    catalogConnectionId: connectionId,
    reuseStageAgent: false,
    stages,
    ...(options.archiveWorkspace ? { archiveWorkspaceOnWorkflowComplete: true } : {}),
  });
  expect(template.status).toBe(201);
  const { template: createdTemplate } = await template.json() as { template: { id: string } };
  const task = await request("POST", "/api/tasks", {
    title: "先交付工作区", projectId: createdProject.id, templateId: createdTemplate.id,
  });
  expect(task.status).toBe(201);
  const { task: createdTask } = await task.json() as { task: { id: string } };
  return { ...desk, auth, connectionId, request, taskId: createdTask.id };
}

function armFirstCreate(f: Fixture) {
  const originalCreate = f.session.createAgent.bind(f.session);
  const originalEmit = f.session.emitAgents.bind(f.session);
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  let first = true;
  let createdId = "";
  f.session.createAgent = async (createOptions) => {
    const gated = first;
    first = false;
    f.session.emitAgents = () => {};
    let created;
    try {
      created = await originalCreate(createOptions);
    } finally {
      f.session.emitAgents = originalEmit;
    }
    if (!gated) return created;
    createdId = created.agentId;
    await gate;
    return created;
  };
  return { release: () => resolve(), createdId: () => createdId };
}

async function deliver(f: Fixture, token: string, summary = "先交付") {
  return f.app.request(`http://localhost/api/agent/v1/tasks/${f.taskId}/deliver`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ summary }),
  });
}

async function startHeld(f: Fixture, held: { release: () => void; createdId: () => string }) {
  const starting = f.request("POST", `/api/tasks/${f.taskId}/start`, {});
  await until(() => f.session.creates.length === 1);
  const run = f.store.runs.getStageRun(f.store.tasks.getTask(f.taskId)!.current_run_id!)!;
  const token = f.session.creates[0]!.options.env!.FOLIO_TOKEN!;
  return { starting, run, token, createdId: held.createdId() };
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("delivered stage workspace backfill", () => {
  it("backfills an unbound delivered isolated owner from the directory, reuses it, records usage, and archives after completion", async () => {
    const f = await setup([
      agentStage({ isolateWorkspace: true }),
      agentStage({ name: "审查" }),
    ], { archiveWorkspace: true });
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    const followerStage = f.store.workflow.listTaskStages(f.taskId).find((stage) => stage.position === 1)!;
    const ownerAgent = f.session.agents.find((agent) => agent.id === createdId)!;
    ownerAgent.lastUsage = usage(12);
    ownerAgent.updatedAt = "2026-12-16T00:00:00.000Z";

    const gate = Promise.withResolvers<void>();
    const baselineListCalls = f.session.listCalls;
    f.session.listGate = gate.promise;
    const delivering = deliver(f, token);
    try {
      await until(() => f.session.listCalls > baselineListCalls);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null, delivery_summary: "先交付",
      });
    } finally {
      gate.resolve();
      f.session.listGate = null;
    }
    expect((await delivering).status).toBe(200);
    const delivered = f.store.runs.getStageRun(run.id)!;

    await until(() => f.store.runs.listStageRuns(f.taskId).length === 2 && f.session.creates.length === 2);
    const owner = f.store.runs.getStageRun(run.id)!;
    expect(owner).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_agent_title: f.session.creates[0]?.options.title,
      paseo_workspace_id: "ws_isolated",
      workspace_created_by_folio: 1,
      workspace_creation_cwd: "/repo",
      delivery_summary: "先交付",
    });
    expect(owner.finished_at).toBe(delivered.finished_at);
    expect(lastUsageInput(owner)).toBe(12);
    expect(owner.pending_stage_prompt ?? null).toBeNull();
    expect(f.session.creates[1]?.options.workspaceId).toBe("ws_isolated");
    expect(f.session.creates[1]?.options.worktree).toBeUndefined();
    const follower = f.store.runs.listStageRuns(f.taskId).find((row) => row.task_stage_id === followerStage.id)!;
    await until(() => Boolean(f.store.runs.getStageRun(follower.id)?.paseo_agent_id));
    expect(f.store.runs.getStageRun(follower.id)).toMatchObject({
      status: "running", paseo_workspace_id: "ws_isolated", connection_id: f.connectionId,
    });

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "ws_isolated",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);

    const followerToken = f.session.creates[1]!.options.env!.FOLIO_TOKEN!;
    expect((await deliver(f, followerToken, "审查完成")).status).toBe(200);
    await until(() => f.store.tasks.getTask(f.taskId)?.status === "done");
    await f.bridge.drain();
    await until(() => f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "paseo_workspace_archived"));
    expect(f.session.archivedWorkspaces).toContain("ws_isolated");
    expect(f.store.collaboration.listActivity(f.taskId).find((row) => row.kind === "paseo_workspace_archived")?.body)
      .toContain("ws_isolated");
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "stage_failed")).toBe(false);
  });

  it("holds for recovery when the directory is unreachable and reuses the workspace after it returns", async () => {
    const f = await setup([
      agentStage({ isolateWorkspace: true }),
      agentStage({ name: "审查" }),
    ]);
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    const followerStage = f.store.workflow.listTaskStages(f.taskId).find((stage) => stage.position === 1)!;
    f.session.failList = Object.assign(new Error("Transport closed"), { code: "unknown" });

    expect((await deliver(f, token)).status).toBe(200);
    await until(() => f.store.runs.listStageRuns(f.taskId).some((row) => row.task_stage_id === followerStage.id));
    const followerId = f.store.runs.listStageRuns(f.taskId).find((row) => row.task_stage_id === followerStage.id)!.id;
    await until(() => Boolean(f.store.runs.getStageRun(followerId)?.paseo_unreachable_at));
    expect(f.store.runs.getStageRun(followerId)).toMatchObject({ status: "starting", error: null, paseo_session_failure: null });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "stage_failed")).toBe(false);
    expect(f.session.creates).toHaveLength(1);

    f.session.failList = null;
    await until(() => f.session.creates.length === 2
      && f.store.runs.getStageRun(followerId)?.paseo_agent_id === f.session.creates[1]?.agentId);
    expect(f.session.creates[1]?.options.workspaceId).toBe("ws_isolated");
    expect(f.session.creates[1]?.options.worktree).toBeUndefined();
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: createdId, paseo_workspace_id: "ws_isolated",
    });
    await until(() => f.store.runs.getStageRun(followerId)?.status === "running"
      && f.store.runs.getStageRun(followerId)?.paseo_unreachable_at == null);
    expect(f.store.runs.getStageRun(followerId)).toMatchObject({ paseo_workspace_id: "ws_isolated" });

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);
  });

  it("reconciles a replacement switch identity on workspace backfill and keeps the late receipt idempotent", async () => {
    const f = await setup([
      agentStage({
        isolateWorkspace: true,
        modelCandidates: [{ provider: "codex/gpt" }, { provider: "claude/sonnet" }],
      }),
      agentStage({ name: "审查" }),
    ]);
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    const tokenRow = f.store.auth.listRunTokens(run.id)[0]!;
    expect(tokenRow).toBeTruthy();
    const originalTokenId = "fixture-revoked-original";
    const revokedAt = "2026-01-01T00:01:00.000Z";
    f.store.auth.insertRunToken({ id: originalTokenId, stage_run_id: run.id, task_id: f.taskId,
      actor_name: "Previous Agent", token_hash: "c".repeat(64), created_at: "2026-01-01T00:00:00.000Z", revoked_at: revokedAt });
    f.store.runs.updateStageRun(run.id, {
      agent_token_id: originalTokenId,
      pending_switch_json: JSON.stringify({
        nonce: run.spawn_nonce,
        targetCandidateIndex: 1,
        targetProvider: "claude/sonnet",
        targetModeId: null,
        targetThinkingOptionId: null,
        newTokenId: tokenRow.id,
        newTokenHash: tokenRow.token_hash,
        reason: "429 rate limit",
        lastMessage: null,
        oldAgentId: null,
        transport: "respawn",
        source: "stage_candidate",
        ruleId: null,
        ruleName: null,
        fromModeId: null,
        fromThinkingOptionId: null,
        toModeId: null,
        toThinkingOptionId: null,
      }),
      updated_at: new Date().toISOString(),
    });

    expect((await deliver(f, token)).status).toBe(200);
    expect(f.store.auth.getRunToken(tokenRow.id)?.revoked_at).not.toBeNull();
    await until(() => f.session.creates.length === 2 && f.store.runs.getStageRun(run.id)?.paseo_agent_id === createdId);
    const owner = f.store.runs.getStageRun(run.id)!;
    expect(owner).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "ws_isolated",
      provider: "claude/sonnet",
      candidate_index: 1,
      agent_token_id: tokenRow.id,
      pending_switch_json: null,
    });
    expect(owner.pending_stage_prompt ?? null).toBeNull();
    expect(owner.pending_stage_prompt_delivery ?? null).toBeNull();
    expect(f.store.auth.getRunToken(tokenRow.id)?.revoked_at).not.toBeNull();
    expect(f.store.auth.getRunToken(originalTokenId)).toMatchObject({ stage_run_id: run.id, revoked_at: revokedAt });
    expect(f.store.runs.latestConfirmedRunSessionState({
      stageRunId: run.id,
      connectionId: f.connectionId,
      endpointGeneration: owner.paseo_endpoint_generation ?? 0,
      agentId: createdId,
    })).toMatchObject({ prompt: "", stagePromptDelivery: "native" });

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect((await starting).status).toBe(200);
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "ws_isolated",
      provider: "claude/sonnet",
      candidate_index: 1,
      agent_token_id: tokenRow.id,
      pending_switch_json: null,
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((f.store.db.prepare("SELECT COUNT(*) AS n FROM stage_prompt_confirmations WHERE stage_run_id = ?").get(run.id) as { n: number }).n).toBe(1);
    expect(f.store.auth.getRunToken(tokenRow.id)?.revoked_at).not.toBeNull();
  });


  it.each([
    ["a retargeted owner endpoint", "retargeted", "连接端点已变更，无法复用阶段『实现』的 worktree。"],
    ["a missing directory spawn", "missing", "找不到前序 worktree：阶段『实现』的远端目录中没有对应的代理"],
    ["a directory agent without a workspace", "noWorkspace", "找不到前序 worktree：阶段『实现』的代理"],
  ] as const)("fails explicitly without a second worktree for %s", async (_label, mode, expectedError) => {
    const f = await setup([
      agentStage({ isolateWorkspace: true }),
      agentStage({ name: "审查" }),
    ]);
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    const followerStage = f.store.workflow.listTaskStages(f.taskId).find((stage) => stage.position === 1)!;
    if (mode === "retargeted") {
      f.store.runs.updateStageRun(run.id, { paseo_endpoint_generation: 7, updated_at: new Date().toISOString() });
    } else if (mode === "missing") {
      f.session.agents = [];
    } else {
      f.session.agents.find((agent) => agent.id === createdId)!.workspaceId = null;
    }

    expect((await deliver(f, token)).status).toBe(200);
    await until(() => f.store.runs.listStageRuns(f.taskId).some((row) => row.task_stage_id === followerStage.id
      && row.status === "error"));
    const follower = f.store.runs.listStageRuns(f.taskId).find((row) => row.task_stage_id === followerStage.id)!;
    expect(follower).toMatchObject({
      status: "error", paseo_session_failure: "invalid_workspace", paseo_agent_id: null, paseo_workspace_id: null,
    });
    expect(follower.error).toContain(expectedError);
    expect(f.session.creates).toHaveLength(1);
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "stage_failed")).toBe(true);
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
    });

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect((await starting).status).toBe(200);
  });

  it("reuses a binding written by a late receipt while the directory read is in flight", async () => {
    const f = await setup([
      agentStage({ isolateWorkspace: true }),
      agentStage({ name: "审查" }),
    ]);
    f.session.createdWorkspaceId = "ws_receipt";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    const gate = Promise.withResolvers<void>();
    const baselineListCalls = f.session.listCalls;
    f.session.listGate = gate.promise;
    try {
      const delivering = deliver(f, token);
      await until(() => f.session.listCalls > baselineListCalls);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
      });

      held.release();
      await until(() => f.store.runs.getStageRun(run.id)?.paseo_workspace_id === "ws_receipt");
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: createdId, paseo_agent_title: f.session.creates[0]?.options.title,
      });
      f.session.agents.find((agent) => agent.id === createdId)!.title = "目录标题";
      f.session.agents.find((agent) => agent.id === createdId)!.workspaceId = "ws_directory";
      gate.resolve();
      expect((await delivering).status).toBe(200);

      await until(() => f.session.creates.length === 2);
      expect(f.session.creates[1]?.options.workspaceId).toBe("ws_receipt");
      expect(f.session.creates[1]?.options.worktree).toBeUndefined();
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered",
        paseo_agent_id: createdId,
        paseo_agent_title: f.session.creates[0]?.options.title,
        paseo_workspace_id: "ws_receipt",
      });
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "stage_failed")).toBe(false);
    } finally {
      gate.resolve();
      f.session.listGate = null;
    }
    await until(() => !f.engine.isRunLaunching(run.id));
    expect((await starting).status).toBe(200);
  });

  it("reuses the delivered owner's workspace when the same owner stage runs again", async () => {
    const f = await setup([agentStage({ isolateWorkspace: true, autoAdvance: false })]);
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    expect((await deliver(f, token)).status).toBe(200);
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
    });

    await f.engine.rejectStage(f.taskId, run.task_stage_id, { kind: "human", name: "Owner" }, {
      reason: "重做", expectedRunId: run.id,
    });
    await until(() => f.session.creates.length === 2);
    expect(f.session.creates[1]?.options.workspaceId).toBe("ws_isolated");
    expect(f.session.creates[1]?.options.worktree).toBeUndefined();
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: createdId, paseo_workspace_id: "ws_isolated",
    });
    const rerun = f.store.runs.listStageRuns(f.taskId).find((row) => row.id !== run.id)!;
    await until(() => Boolean(f.store.runs.getStageRun(rerun.id)?.paseo_agent_id));
    expect(f.store.runs.getStageRun(rerun.id)).toMatchObject({
      status: "running", paseo_workspace_id: "ws_isolated",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "stage_failed")).toBe(false);

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);
  });

  it("records usage when a late create receipt backfills a delivered stage", async () => {
    const f = await setup([agentStage({ autoAdvance: false })]);
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    expect((await deliver(f, token)).status).toBe(200);
    const delivered = f.store.runs.getStageRun(run.id)!;
    expect(delivered).toMatchObject({ status: "delivered", paseo_agent_id: null, paseo_workspace_id: null });

    f.bridge.acceptWorkflowObservation(f.connectionId, sampleAgent({
      id: createdId,
      workspaceId: "workspace_1",
      updatedAt: "2026-12-16T00:00:00.000Z",
      lastUsage: usage(21),
      labels: { "folio.task_id": f.taskId },
    }));
    expect(f.bridge.cachedAgent(f.connectionId, createdId)?.lastUsage?.inputTokens).toBe(21);

    held.release();
    await until(() => f.store.runs.getStageRun(run.id)?.paseo_agent_id === createdId);
    const backfilled = f.store.runs.getStageRun(run.id)!;
    expect(backfilled).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "workspace_1",
      delivery_summary: "先交付",
    });
    expect(backfilled.finished_at).toBe(delivered.finished_at);
    expect(lastUsageInput(backfilled)).toBe(21);
    expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
      status: "awaiting_review", workflow_state: "waiting_human",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect(f.session.pendingWaitCount()).toBe(0);
    await until(() => !f.engine.isRunLaunching(run.id));
    expect((await starting).status).toBe(200);
  });

  it("records usage when the directory push backfills a delivered stage", async () => {
    const f = await setup([agentStage({ autoAdvance: false })]);
    const held = armFirstCreate(f);
    const { starting, run, token, createdId } = await startHeld(f, held);
    expect((await deliver(f, token)).status).toBe(200);
    const delivered = f.store.runs.getStageRun(run.id)!;

    f.session.agents.find((agent) => agent.id === createdId)!.lastUsage = usage(34);
    f.session.agents.find((agent) => agent.id === createdId)!.updatedAt = "2026-12-16T00:00:00.000Z";
    f.session.emitAgents();
    await until(() => f.store.runs.getStageRun(run.id)?.paseo_agent_id === createdId);
    const backfilled = f.store.runs.getStageRun(run.id)!;
    expect(backfilled).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "workspace_1",
      delivery_summary: "先交付",
    });
    expect(backfilled.finished_at).toBe(delivered.finished_at);
    expect(lastUsageInput(backfilled)).toBe(34);

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(lastUsageInput(f.store.runs.getStageRun(run.id))).toBe(34);
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);
  });
});