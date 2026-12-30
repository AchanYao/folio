import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, login, type FakeSession } from "./helpers.js";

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

async function setup(stages: unknown[]): Promise<Fixture> {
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
    name: "先交付", defaultConnectionId: connectionId, defaultCwd: "/repo",
  });
  expect(project.status).toBe(201);
  const { project: createdProject } = await project.json() as { project: { id: string } };
  const template = await request("POST", "/api/templates", {
    name: "先交付模板", catalogConnectionId: connectionId, stages,
  });
  expect(template.status).toBe(201);
  const { template: createdTemplate } = await template.json() as { template: { id: string } };
  const task = await request("POST", "/api/tasks", {
    title: "先交付后回执", projectId: createdProject.id, templateId: createdTemplate.id,
  });
  expect(task.status).toBe(201);
  const { task: createdTask } = await task.json() as { task: { id: string } };
  return { ...desk, auth, connectionId, request, taskId: createdTask.id };
}

function armFirstCreate(f: Fixture, options: { emit: boolean; gateAll?: boolean }) {
  const originalCreate = f.session.createAgent.bind(f.session);
  const originalEmit = f.session.emitAgents.bind(f.session);
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  let first = true;
  let createdId = "";
  f.session.createAgent = async (createOptions) => {
    if (!first && !options.gateAll) return originalCreate(createOptions);
    const gated = first || Boolean(options.gateAll);
    first = false;
    if (!options.emit) f.session.emitAgents = () => {};
    let created;
    try {
      created = await originalCreate(createOptions);
    } finally {
      if (!options.emit) f.session.emitAgents = originalEmit;
    }
    if (gated) {
      createdId = created.agentId;
      await gate;
    }
    return created;
  };
  return { release: () => resolve(), createdId: () => createdId };
}

async function deliverBeforeReceipt(f: Fixture, token: string, summary = "先交付") {
  return f.app.request(`http://localhost/api/agent/v1/tasks/${f.taskId}/deliver`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ summary }),
  });
}

async function startHeld(f: Fixture, held: ReturnType<typeof armFirstCreate>) {
  const starting = f.request("POST", `/api/tasks/${f.taskId}/start`, {});
  await until(() => f.session.creates.length === 1);
  const run = f.store.runs.getStageRun(f.store.tasks.getTask(f.taskId)!.current_run_id!)!;
  const token = f.session.creates[0]!.options.env!.FOLIO_TOKEN!;
  return { starting, run, token, createdId: held.createdId() };
}

async function detailMentionStages(f: Fixture): Promise<string[]> {
  const response = await f.request("GET", `/api/tasks/${f.taskId}`);
  expect(response.status).toBe(200);
  return (await response.json() as { commentStageIds: string[] }).commentStageIds;
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("stage delivery before the create receipt", () => {
  it("backfills agent and workspace binding from a late receipt and restores comment mentions", async () => {
    const f = await setup([agentStage({ autoAdvance: false })]);
    const held = armFirstCreate(f, { emit: false });
    const { starting, run, token, createdId } = await startHeld(f, held);
    const stageId = run.task_stage_id;

    const delivered = await deliverBeforeReceipt(f, token);
    expect(delivered.status).toBe(200);
    const afterDelivery = f.store.runs.getStageRun(run.id)!;
    expect(afterDelivery).toMatchObject({
      status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
      delivery_summary: "先交付",
    });
    expect(f.store.tasks.getTask(f.taskId)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
    expect(await detailMentionStages(f)).toEqual([]);
    expect(f.session.pendingWaitCount()).toBe(0);

    held.release();
    await until(() => f.store.runs.getStageRun(run.id)?.paseo_agent_id === createdId);
    const afterBackfill = f.store.runs.getStageRun(run.id)!;
    expect(afterBackfill).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_agent_title: f.session.creates[0]?.options.title,
      paseo_workspace_id: "workspace_1",
      paseo_endpoint_generation: 0,
      delivery_summary: "先交付",
    });
    expect(afterBackfill.finished_at).toBe(afterDelivery.finished_at);
    expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
      status: "awaiting_review", workflow_state: "waiting_human",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect(f.session.pendingWaitCount()).toBe(0);
    expect(afterBackfill.pending_stage_prompt ?? null).toBeNull();
    const runTokens = f.store.auth.listRunTokens(run.id);
    expect(runTokens).toHaveLength(1);
    expect(afterBackfill.agent_token_id).toBe(runTokens[0]!.id);
    expect(await detailMentionStages(f)).toEqual([stageId]);
    expect((await starting).status).toBe(200);
  });

  it("binds only the real replacement credential on early delivery, late ACK, and subsequent reuse", async () => {
    const f = await setup([agentStage({
      autoAdvance: false,
      promptTemplate: "固定检查表",
      modelCandidates: [{ provider: "codex/gpt" }, { provider: "claude/sonnet" }],
    })]);
    expect((await f.request("POST", `/api/tasks/${f.taskId}/start`, {})).status).toBe(200);
    const run = f.store.runs.listStageRuns(f.taskId)[0]!;
    const original = f.store.auth.listRunTokens(run.id)[0]!;
    f.store.tasks.updateTask(f.taskId, { reuse_stage_agent: 1, updated_at: run.updated_at });

    const held = armFirstCreate(f, { emit: false });
    try {
      f.session.releaseAgentError({ error: "429 rate limit", lastMessage: null }, run.paseo_agent_id!);
      await until(() => f.session.creates.length === 2);
      const created = f.session.creates[1]!;
      const token = created.options.env!.FOLIO_TOKEN!;
      const tokens = f.store.auth.listRunTokens(run.id);
      expect(tokens).toHaveLength(2);
      const replacement = tokens.find(({ id }) => id !== original.id)!;
      const revokedAt = f.store.auth.getRunToken(original.id)?.revoked_at;
      expect(revokedAt).toBeTruthy();
      expect((await deliverBeforeReceipt(f, token)).status).toBe(200);
      f.session.emitAgents();
      await until(() => f.store.runs.getStageRun(run.id)?.paseo_agent_id === created.agentId);
      const binding = {
        status: "delivered", paseo_agent_id: created.agentId, paseo_workspace_id: "workspace_1",
        provider: "claude/sonnet", candidate_index: 1, agent_token_id: replacement.id, pending_switch_json: null,
      };
      expect(f.store.runs.getStageRun(run.id)).toMatchObject(binding);
      expect(f.store.auth.getRunToken(replacement.id)?.revoked_at).toBeTruthy();
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.runs.getStageRun(run.id)).toMatchObject(binding);
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
      const confirmations = f.store.db.prepare("SELECT agent_id, prompt, stage_prompt_delivery FROM stage_prompt_confirmations WHERE stage_run_id = ? ORDER BY id").all(run.id);
      expect(confirmations).toEqual([run.paseo_agent_id, created.agentId].map((agentId) => ({ agent_id: agentId, prompt: "固定检查表", stage_prompt_delivery: "native" })));

      await f.engine.rejectStage(f.taskId, run.task_stage_id, { kind: "human", name: "Owner" }, { reason: "重做", expectedRunId: run.id });
      await f.bridge.drain();
      const retriedId = f.store.tasks.getTask(f.taskId)?.current_run_id;
      expect(retriedId).not.toBe(run.id);
      expect(f.store.runs.getStageRun(retriedId!)).toMatchObject({ status: "running", paseo_agent_id: created.agentId, agent_token_id: replacement.id });
      expect(f.session.sends.at(-1)?.id).toBe(created.agentId);
      expect(f.session.creates).toHaveLength(2);
      expect(f.store.auth.getRunToken(replacement.id)).toMatchObject({ stage_run_id: retriedId, revoked_at: null });
      expect(f.store.auth.getRunToken(original.id)).toMatchObject({ stage_run_id: run.id, revoked_at: revokedAt });
    } finally {
      held.release();
    }
  });

  it("claims a delivered stage when the directory push arrives before the create receipt", async () => {
    const f = await setup([agentStage({ autoAdvance: false })]);
    const held = armFirstCreate(f, { emit: false });
    const { starting, run, token, createdId } = await startHeld(f, held);

    expect((await deliverBeforeReceipt(f, token)).status).toBe(200);
    expect(f.store.runs.getStageRun(run.id)?.paseo_agent_id).toBeNull();
    expect(f.engine.isRunLaunching(run.id)).toBe(true);

    f.session.emitAgents();
    await until(() => f.store.runs.getStageRun(run.id)?.paseo_agent_id === createdId);
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: createdId, paseo_workspace_id: "workspace_1",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect(f.session.pendingWaitCount()).toBe(0);

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: createdId, paseo_workspace_id: "workspace_1",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);
  });

  it("reuses the earlier isolated workspace for the follower materialized before the receipt", async () => {
    const f = await setup([
      agentStage({ isolateWorkspace: true }),
      agentStage({ name: "审查" }),
    ]);
    f.session.createdWorkspaceId = "ws_isolated";
    const held = armFirstCreate(f, { emit: true });
    const { starting, run, token, createdId } = await startHeld(f, held);
    const firstStageId = run.task_stage_id;
    const secondStageId = f.store.workflow.listTaskStages(f.taskId).find((stage) => stage.position === 1)!.id;
    f.session.createdWorkspaceId = "ws_unused";

    expect((await deliverBeforeReceipt(f, token)).status).toBe(200);
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered",
      paseo_agent_id: createdId,
      paseo_workspace_id: "ws_isolated",
    });
    expect(f.session.creates).toHaveLength(2);
    expect(f.session.creates[1]?.options).toMatchObject({ workspaceId: "ws_isolated" });
    expect(f.session.creates[1]?.options.worktree).toBeUndefined();
    const runs = f.store.runs.listStageRuns(f.taskId);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ status: "running", paseo_agent_id: f.session.creates[1]?.agentId, paseo_workspace_id: "ws_isolated" });
    const activity = f.store.collaboration.listActivity(f.taskId);
    expect(activity.some((row) => row.kind === "stage_failed")).toBe(false);
    expect(await detailMentionStages(f)).toEqual([firstStageId, secondStageId]);

    held.release();
    await until(() => !f.engine.isRunLaunching(run.id));
    expect(f.store.runs.getStageRun(run.id)).toMatchObject({
      status: "delivered", paseo_agent_id: createdId, paseo_workspace_id: "ws_isolated",
    });
    expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(false);
    expect((await starting).status).toBe(200);
  });

  describe("late receipt guards after a normal delivery", () => {
    async function deliveredWithoutDirectory() {
      const f = await setup([agentStage({ autoAdvance: false })]);
      const held = armFirstCreate(f, { emit: false });
      const { starting, run, token, createdId } = await startHeld(f, held);
      expect((await deliverBeforeReceipt(f, token)).status).toBe(200);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
      });
      return { f, held, starting, run, createdId };
    }

    it.each([
      ["canceled", "canceled"],
      ["rejected", "rejected"],
      ["error", "error"],
    ] as const)("keeps a %s delivered run as an orphan without writing binding", async (_label, status) => {
      const { f, held, starting, run, createdId } = await deliveredWithoutDirectory();
      const taskBefore = f.store.tasks.getTask(f.taskId)!;
      f.store.db.prepare("UPDATE stage_runs SET status = ? WHERE id = ?").run(status, run.id);
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status, paseo_agent_id: null, paseo_workspace_id: null,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
        status: taskBefore.status, workflow_state: taskBefore.workflow_state, current_run_id: taskBefore.current_run_id,
      });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect((await starting).status).toBe(200);
      expect(createdId).toBeTruthy();
    });

    it("rejects a late receipt once the task is closed", async () => {
      const { f, held, starting, run } = await deliveredWithoutDirectory();
      await f.engine.closeTask(f.taskId, { kind: "human", name: "Owner" }, {
        reason: "不再处理", expectedRunId: run.id,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({ status: "closed", workflow_state: "closed" });
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({ status: "closed", workflow_state: "closed", current_run_id: null });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect(await detailMentionStages(f)).toEqual([]);
      expect((await starting).status).toBe(200);
    });

    it("rejects a late receipt after the connection endpoint changed", async () => {
      const { f, held, starting, run } = await deliveredWithoutDirectory();
      const taskBefore = f.store.tasks.getTask(f.taskId)!;
      const connection = f.store.connections.getConnection(f.connectionId)!;
      f.store.connections.updateConnection(f.connectionId, {
        endpoint_generation: connection.endpoint_generation + 1,
        updated_at: new Date().toISOString(),
      });
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
        status: taskBefore.status, workflow_state: taskBefore.workflow_state, current_run_id: taskBefore.current_run_id,
      });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect((await starting).status).toBe(200);
    });

    it("rejects a late receipt whose spawn nonce no longer matches", async () => {
      const { f, held, starting, run } = await deliveredWithoutDirectory();
      const taskBefore = f.store.tasks.getTask(f.taskId)!;
      f.store.runs.updateStageRun(run.id, { spawn_nonce: "replaced_nonce", updated_at: new Date().toISOString() });
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null, spawn_nonce: "replaced_nonce",
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
        status: taskBefore.status, workflow_state: taskBefore.workflow_state, current_run_id: taskBefore.current_run_id,
      });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect((await starting).status).toBe(200);
    });

    it("never overwrites a different bound agent on a late receipt", async () => {
      const { f, held, starting, run } = await deliveredWithoutDirectory();
      const taskBefore = f.store.tasks.getTask(f.taskId)!;
      f.store.runs.updateStageRun(run.id, { paseo_agent_id: "agt_other", updated_at: new Date().toISOString() });
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: "agt_other", paseo_workspace_id: null,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
        status: taskBefore.status, workflow_state: taskBefore.workflow_state, current_run_id: taskBefore.current_run_id,
      });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect((await starting).status).toBe(200);
    });

    it("rejects a late receipt for a replaced candidate", async () => {
      const { f, held, starting, run } = await deliveredWithoutDirectory();
      const taskBefore = f.store.tasks.getTask(f.taskId)!;
      f.store.runs.updateStageRun(run.id, { candidate_index: 1, updated_at: new Date().toISOString() });
      held.release();
      await until(() => !f.engine.isRunLaunching(run.id));
      expect(f.store.collaboration.listActivity(f.taskId).some((row) => row.kind === "orphan_agent")).toBe(true);
      expect(f.store.runs.getStageRun(run.id)).toMatchObject({
        status: "delivered", paseo_agent_id: null, paseo_workspace_id: null, candidate_index: 1,
      });
      expect(f.store.tasks.getTask(f.taskId)).toMatchObject({
        status: taskBefore.status, workflow_state: taskBefore.workflow_state, current_run_id: taskBefore.current_run_id,
      });
      expect(f.session.pendingWaitCount()).toBe(0);
      expect((await starting).status).toBe(200);
    });
  });
});