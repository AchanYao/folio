import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ModelSwitchConfig } from "@shared/model-switch.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, expectedReusePrompt, FakeSession, login, withStoredMcpVersion, withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

const human = { kind: "human", name: "Owner" } as const;
const PROMPT = "先读定稿。\nKeep this wording.";

type Candidate = { provider: string; modeId?: string | null; thinkingOptionId?: string | null };
type RunningDesk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };

const opened: RunningDesk[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

interface Env {
  desk: RunningDesk;
  auth: { cookie: string; csrf: string };
  connectionId: string;
  projectId: string;
  request: (path: string, method: string, body?: unknown) => Promise<Response>;
  mcp: (name: string, args: object | undefined, bearer: string) => Promise<{ status: number; body: { result?: { isError?: boolean; content?: Array<{ text: string }> } } }>;
}

interface TaskDesk extends Env {
  id: string;
  template: { id: string; stages: Array<{ kind: string }> };
  current: () => StageRunRow;
  patchAgent: (agentId: string, patch: Partial<NormalizedAgent>) => void;
}

async function env(options: { inject?: boolean; maxConcurrency?: number } = {}): Promise<Env> {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (path: string, method: string, body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${path}`, body);
    return Promise.resolve(desk.app.request(`http://localhost/api${path}`,
      authed(auth, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) })));
  };
  if (options.inject === false) {
    expect((await request(`/connections/${connectionId}`, "PATCH", { injectFolioMcp: false })).status).toBe(200);
  }
  const created = await request("/projects", "POST", {
    name: "重进候选", defaultConnectionId: connectionId, defaultCwd: "/repo",
  });
  expect(created.status).toBe(201);
  const project = await created.json() as { project: { id: string } };
  if ((options.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, project.project.id, options.maxConcurrency!);
  const mcp = async (name: string, args: object | undefined, bearer: string) => {
    const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: withStoredMcpVersion(desk.store, name, args ?? {}) } }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { desk, auth, connectionId, projectId: project.project.id, request, mcp };
}

function agentStage(name: string, position: number, candidates: Candidate[], autoAdvance = false) {
  return { name, kind: "agent", position, promptTemplate: PROMPT, autoAdvance, modelCandidates: candidates };
}

function humanStage(name: string, position: number) {
  return { name, kind: "human_only", position };
}

async function startTask(e: Env, options: {
  stages?: ReturnType<typeof agentStage | typeof humanStage>[];
  candidates?: Candidate[];
  reuse?: boolean;
  archiveAgent?: boolean;
  title?: string;
} = {}): Promise<TaskDesk> {
  const candidates = options.candidates ?? [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }];
  const stages = options.stages ?? [agentStage("执行", 0, candidates), humanStage("检查", 1)];
  const templateResponse = await e.request("/templates", "POST", {
    name: `重进模板-${Math.random()}`, catalogConnectionId: e.connectionId,
    reuseStageAgent: options.reuse !== false,
    ...(options.archiveAgent ? { archiveAgentOnStageDeliver: true } : {}),
    stages,
  });
  expect(templateResponse.status).toBe(201);
  const template = await templateResponse.json() as { template: { id: string; stages: Array<{ kind: string }> } };
  const taskResponse = await e.request("/tasks", "POST", { title: options.title ?? "重进任务", projectId: e.projectId, templateId: template.template.id });
  expect(taskResponse.status).toBe(201);
  const task = await taskResponse.json() as { task: { id: string } };
  await e.desk.engine.startWorkflow(task.task.id, human);
  const current = () => e.desk.store.runs.getStageRun(e.desk.store.tasks.getTask(task.task.id)!.current_run_id!)!;
  const patchAgent = (agentId: string, patch: Partial<NormalizedAgent>) => {
    e.desk.session.agents = e.desk.session.agents.map((agent) => agent.id === agentId ? { ...agent, ...patch } : agent);
  };
  return { ...e, id: task.task.id, template: template.template, current, patchAgent };
}

async function addTask(f: TaskDesk, title: string): Promise<string> {
  const response = await f.request("/tasks", "POST", { title, projectId: f.projectId, templateId: f.template.id });
  expect(response.status).toBe(201);
  return (await response.json() as { task: { id: string } }).task.id;
}

async function drainWaits(session: FakeSession) {
  while (session.pendingWaitCount() > 0) {
    session.releaseWait({ status: "idle", error: null, lastMessage: null });
    await setImmediate();
  }
}

function releaseQuota(session: FakeSession) {
  session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂输出" });
}

async function deliver(f: TaskDesk, taskId = f.id, drainWait = true) {
  const task = f.desk.store.tasks.getTask(taskId)!;
  const runId = task.current_run_id!;
  await f.desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "执行", stageRunId: runId }, { summary: "本轮交付" });
  if (drainWait) await drainWaits(f.desk.session);
}

async function reject(f: TaskDesk, options: { taskId?: string; targetStageId?: string; candidateIndex?: number; reason?: string } = {}) {
  const taskId = options.taskId ?? f.id;
  const task = f.desk.store.tasks.getTask(taskId)!;
  await f.desk.engine.rejectStage(taskId, options.targetStageId ?? task.current_stage_id!, human, {
    reason: options.reason ?? "请重做",
    expectedRunId: task.current_run_id,
    ...(options.candidateIndex === undefined ? {} : { candidateIndex: options.candidateIndex }),
  });
}

async function configure(f: TaskDesk, patch: (config: ModelSwitchConfig) => void) {
  const response = await f.request("/model-switch/config", "GET");
  expect(response.status).toBe(200);
  const { config } = await response.json() as { config: ModelSwitchConfig };
  patch(config);
  expect((await f.request("/model-switch/config", "PUT", config)).status).toBe(200);
}

async function migrateCandidates(f: TaskDesk, candidates: Candidate[]) {
  const stages = f.template.stages.map((stage) => stage.kind === "agent" ? { ...stage, modelCandidates: candidates } : stage);
  expect((await f.request(`/templates/${f.template.id}`, "PATCH", { stages })).status).toBe(200);
  const preview = await f.request(`/tasks/${f.id}/template-migration/preview`, "POST");
  expect(preview.status).toBe(200);
  const { planToken } = await preview.json() as { planToken: string };
  const migrated = await f.request(`/tasks/${f.id}/template-migration`, "POST", { planToken });
  expect(migrated.status).toBe(200);
}

function activity(f: TaskDesk) {
  return f.desk.store.collaboration.listActivity(f.id);
}

it.each([true, false])("keeps the continued candidate and resumes the same agent after an unspecified send-back (injection: %s)", async (inject) => {
  const base = await env({ inject });
  const f = await startTask(base, {
    stages: [agentStage("执行", 0, [
      { provider: "omp/viate/deepseek-v4.1-flash" },
      { provider: "antigravity-pro/gemini-4-hydrogen" },
    ])],
  });
  f.desk.session.providerSwitchSupported = true;
  const agentId = f.current().paseo_agent_id!;
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.providerSwitches.length).toBe(1);
  await expect.poll(() => f.current().provider).toBe("antigravity-pro/gemini-4-hydrogen");
  expect(f.current()).toMatchObject({ candidate_index: 1, paseo_agent_id: agentId, status: "running" });
  expect(f.desk.session.creates).toHaveLength(1);

  await deliver(f);
  await reject(f);
  await expect.poll(() => f.current().status).toBe("running");
  const resumed = f.current();
  expect(resumed).toMatchObject({
    attempt: 2, candidate_index: 1, provider: "antigravity-pro/gemini-4-hydrogen", paseo_agent_id: agentId, status: "running",
  });
  expect(f.desk.session.creates).toHaveLength(1);
  expect(f.desk.session.sends.at(-1)?.id).toBe(agentId);
  expect(f.desk.session.sends.at(-1)?.text).toBe(expectedReusePrompt("执行", 2, resumed.id, inject, ""));
  expect(activity(f).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(false);
  expect(activity(f).some((item) => item.kind === "stage_agent_reused" && item.body.includes(agentId))).toBe(true);
  if (inject) {
    const token = f.desk.session.creates[0]!.options.env!.FOLIO_TOKEN!;
    const context = JSON.parse((await f.mcp("get_task_context", { mode: "stage" }, token)).body.result!.content![0]!.text) as {
      currentRun: { id: string; provider: string; candidateIndex: number };
    };
    expect(context.currentRun).toMatchObject({ id: resumed.id, provider: "antigravity-pro/gemini-4-hydrogen", candidateIndex: 1 });
  }
});

it("retains a same-provider in-place candidate and continues the original agent after send-back", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [
      { provider: "omp/shared", modeId: "fast", thinkingOptionId: "low" },
      { provider: "omp/shared", modeId: "deep", thinkingOptionId: "high" },
    ])],
  });
  const agentId = f.current().paseo_agent_id!;
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.switches.length).toBe(1);
  await expect.poll(() => f.current().candidate_index).toBe(1);
  expect(f.current().fallback_history_json).toContain('"mode":"in_place"');
  f.patchAgent(agentId, { provider: "omp/shared", modeId: "deep", thinkingOptionId: "high" });
  const sendsBefore = f.desk.session.sends.length;

  await deliver(f);
  await reject(f);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({
    attempt: 2, candidate_index: 1, provider: "omp/shared", paseo_agent_id: agentId, status: "running",
  });
  expect(f.desk.session.creates).toHaveLength(1);
  expect(f.desk.session.sends).toHaveLength(sendsBefore + 1);
  expect(f.desk.session.sends.at(-1)?.id).toBe(agentId);
  expect(activity(f).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(false);
});

it("retains a respawn candidate after rejecting from a downstream stage", async () => {
  const f = await startTask(await env(), {
    stages: [
      agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }], true),
      humanStage("检查", 1),
    ],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;
  expect(f.current()).toMatchObject({ candidate_index: 1, provider: "codex/gpt-6.1-sol" });

  await deliver(f);
  expect(f.desk.store.tasks.getTask(f.id)?.workflow_state).toBe("waiting_human");
  const stageId = f.desk.store.workflow.listTaskStages(f.id).find((stage) => stage.name === "执行")!.id;
  await reject(f, { targetStageId: stageId });
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({
    attempt: 2, candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous, status: "running",
  });
  expect(f.desk.session.creates).toHaveLength(2);
  expect(f.desk.session.sends.at(-1)?.id).toBe(previous);
  expect(activity(f).some((item) => item.kind === "stage_agent_reuse_skipped")).toBe(false);
});

it("retains the last candidate when a queued re-entry waits for a slot", async () => {
  const base = await env({ maxConcurrency: 1 });
  const f = await startTask(base, {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;
  await deliver(f);

  const otherId = await addTask(f, "占槽任务");
  await f.desk.engine.startWorkflow(otherId, human);
  await expect.poll(() => f.desk.session.creates.length).toBe(3);
  await reject(f);
  expect(f.desk.store.tasks.getTask(f.id)).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null });
  expect(JSON.parse(f.desk.store.tasks.getTask(f.id)!.pending_stage_rejection_json ?? "{}")).not.toHaveProperty("candidateIndex");

  await deliver(f, otherId, false);
  await expect.poll(() => f.desk.store.tasks.getTask(f.id)?.workflow_state).toBe("running");
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({
    attempt: 2, candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous, status: "running",
  });
  expect(f.desk.session.creates).toHaveLength(3);
  expect(f.desk.session.sends.at(-1)?.id).toBe(previous);
});

it("retains the last candidate when a re-entry waits for a dependency", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;
  await deliver(f);

  const gateResponse = await f.request("/templates", "POST", {
    name: "上游模板", catalogConnectionId: f.connectionId, stages: [humanStage("确认", 0)],
  });
  const gateTemplate = await gateResponse.json() as { template: { id: string } };
  const upstreamResponse = await f.request("/tasks", "POST", { title: "上游", projectId: f.projectId, templateId: gateTemplate.template.id });
  const upstreamId = (await upstreamResponse.json() as { task: { id: string } }).task.id;
  await f.desk.engine.startWorkflow(upstreamId, human);
  const linked = await f.request(`/tasks/${upstreamId}/links`, "POST", { targetTaskId: f.id, relation: "blocks" });
  expect(linked.status).toBe(201);
  await reject(f);
  expect(f.desk.store.tasks.getTask(f.id)).toMatchObject({ workflow_state: "waiting_dependencies", current_run_id: null });
  expect(JSON.parse(f.desk.store.tasks.getTask(f.id)!.pending_stage_rejection_json ?? "{}")).not.toHaveProperty("candidateIndex");

  await f.desk.engine.deliverStage(upstreamId, f.desk.store.tasks.getTask(upstreamId)!.current_run_id!, human, { summary: "上游完成" });
  await expect.poll(() => f.desk.store.tasks.getTask(f.id)?.workflow_state).toBe("running");
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({
    attempt: 2, candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous, status: "running",
  });
  expect(f.desk.session.creates).toHaveLength(2);
  expect(f.desk.session.sends.at(-1)?.id).toBe(previous);
});

it("retains the last candidate after a send-back to an earlier stage flows back", async () => {
  const f = await startTask(await env(), {
    stages: [
      humanStage("前置", 0),
      agentStage("执行", 1, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }], true),
      humanStage("检查", 2),
    ],
  });
  const preStage = f.desk.store.workflow.listTaskStages(f.id).find((stage) => stage.name === "前置")!;
  await f.desk.engine.deliverStage(f.id, f.desk.store.tasks.getTask(f.id)!.current_run_id!, human, { summary: "前置完成" });
  await expect.poll(() => f.desk.session.creates.length).toBe(1);
  await expect.poll(() => f.current().status).toBe("running");
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;
  await deliver(f);
  expect(f.desk.store.tasks.getTask(f.id)?.current_stage_id).not.toBe(preStage.id);

  await reject(f, { targetStageId: preStage.id });
  await expect.poll(() => f.desk.store.tasks.getTask(f.id)?.current_stage_id).toBe(preStage.id);
  const preRun = f.desk.store.tasks.getTask(f.id)!.current_run_id!;
  await f.desk.engine.deliverStage(f.id, preRun, human, { summary: "前置再次完成" });
  await expect.poll(() => f.current().status).toBe("running");
  await expect.poll(() => f.current().provider).toBe("codex/gpt-6.1-sol");
  expect(f.current()).toMatchObject({ candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous, status: "running" });
  expect(f.desk.session.creates).toHaveLength(2);
  expect(f.desk.session.sends.at(-1)?.id).toBe(previous);
});

it("honors an explicit candidate on send-back, then still reuses the prior agent on a later fallback", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;

  await deliver(f);
  await reject(f, { candidateIndex: 0 });
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const explicit = f.current();
  expect(explicit).toMatchObject({ candidate_index: 0, provider: "omp/viate/grok-4.7", status: "running" });
  expect(explicit.paseo_agent_id).not.toBe(previous);
  expect(f.desk.session.creates).toHaveLength(3);
  expect(f.desk.session.sends).toHaveLength(0);

  releaseQuota(f.desk.session);
  await expect.poll(() => f.current().paseo_agent_id).toBe(previous);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ id: explicit.id, candidate_index: 1, provider: "codex/gpt-6.1-sol", paseo_agent_id: previous });
  expect(f.desk.session.creates).toHaveLength(3);
  expect(f.desk.session.sends).toHaveLength(1);
  expect(f.desk.session.sends[0]?.id).toBe(previous);
  expect(f.current().fallback_history_json).toContain('"mode":"respawn"');
});

it("keeps the last candidate but creates a fresh agent when reuse is off", async () => {
  const f = await startTask(await env(), {
    reuse: false,
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;

  await deliver(f);
  await reject(f);
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 1, provider: "codex/gpt-6.1-sol", status: "running" });
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.desk.session.creates).toHaveLength(3);
  expect(f.desk.session.creates[2]!.options.provider).toBe("codex/gpt-6.1-sol");
  expect(f.desk.session.sends).toHaveLength(0);
  expect(activity(f).some((item) => item.kind === "stage_agent_reused")).toBe(false);
});

it("matches a reordered migrated candidate by its full model configuration", async () => {
  const fast = { provider: "omp/shared", modeId: "fast", thinkingOptionId: "low" };
  const deep = { provider: "omp/shared", modeId: "deep", thinkingOptionId: "high" };
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [fast, deep, { provider: "codex/gpt-6.1-sol" }])],
  });
  const agentId = f.current().paseo_agent_id!;
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.switches.length).toBe(1);
  await expect.poll(() => f.current().candidate_index).toBe(1);
  f.patchAgent(agentId, { provider: "omp/shared", modeId: "deep", thinkingOptionId: "high" });

  await deliver(f);
  await migrateCandidates(f, [{ provider: "codex/gpt-6.1-sol" }, fast, deep]);
  const stageId = f.desk.store.tasks.getTask(f.id)!.current_stage_id!;
  await reject(f, { targetStageId: stageId });
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 2, provider: "omp/shared", paseo_agent_id: agentId, status: "running" });
  expect(f.desk.session.creates).toHaveLength(1);
  expect(f.desk.session.sends.at(-1)?.id).toBe(agentId);
});

it("falls back to the first candidate when migration removes the last model", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  await deliver(f);
  await migrateCandidates(f, [{ provider: "omp/viate/grok-4.7" }]);
  const stageId = f.desk.store.tasks.getTask(f.id)!.current_stage_id!;
  await reject(f, { targetStageId: stageId });
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 0, provider: "omp/viate/grok-4.7", status: "running" });
  expect(f.desk.session.creates).toHaveLength(3);
  expect(activity(f).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("模型提供方已变更");
});

it("keeps the migrated provider candidate but skips an agent whose removed explicit mode cannot be cleared", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [
      { provider: "omp/viate/grok-4.7" },
      { provider: "codex/gpt-6.1-sol", modeId: "unattended" },
    ])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const previous = f.current().paseo_agent_id!;
  f.patchAgent(previous, { modeId: "unattended" });
  await deliver(f);
  await migrateCandidates(f, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }]);
  const stageId = f.desk.store.tasks.getTask(f.id)!.current_stage_id!;
  await reject(f, { targetStageId: stageId });
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 1, provider: "codex/gpt-6.1-sol", status: "running" });
  expect(f.current().paseo_agent_id).not.toBe(previous);
  expect(f.desk.session.creates).toHaveLength(3);
  expect(activity(f).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("无法确认原代理已恢复模型默认设置");
});

it.each([
  ["mapping", "mapping", [{ provider: "omp/a" }, { provider: "codex/b" }], (config: ModelSwitchConfig) => {
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "gemini/outside", modeId: null, thinkingOptionId: null }] }];
  }],
  ["global fallback", "global_fallback", [{ provider: "omp/a" }], (config: ModelSwitchConfig) => {
    config.globalFallbackChain = [{ provider: "gemini/outside", modeId: null, thinkingOptionId: null }];
  }],
] as const)("falls back to the first candidate after an external %s switch outside the candidate list", async (_name, source, candidates, patch) => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [...candidates])],
  });
  await configure(f, patch);
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().provider).toBe("gemini/outside");
  expect(f.current().candidate_index).toBe(0);
  expect(f.current().fallback_history_json).toContain(`"source":"${source}"`);

  await deliver(f);
  await reject(f);
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 0, provider: "omp/a", status: "running" });
  expect(f.desk.session.creates).toHaveLength(3);
  expect(activity(f).filter((item) => item.kind === "stage_agent_reuse_skipped")[0]?.body).toContain("模型提供方已变更");
});

it("falls back to the first candidate when the previous run failed before binding an agent", async () => {
  const base = await env();
  base.desk.session.failCreate = new Error("fixture create failed");
  const f = await startTask(base, {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  await expect.poll(() => f.desk.store.tasks.getTask(f.id)?.workflow_state).toBe("failed");
  expect(f.current().paseo_agent_id).toBeNull();
  base.desk.session.failCreate = null;

  await reject(f);
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 0, provider: "omp/viate/grok-4.7", status: "running" });
  expect(f.current().paseo_agent_id).toBeTruthy();
  expect(f.desk.session.creates).toHaveLength(1);
  expect(f.desk.session.creates[0]!.options.provider).toBe("omp/viate/grok-4.7");
});

it("falls back to the first candidate when the previous provider is absent", async () => {
  const f = await startTask(await env(), {
    stages: [agentStage("执行", 0, [{ provider: "omp/viate/grok-4.7" }, { provider: "codex/gpt-6.1-sol" }])],
  });
  releaseQuota(f.desk.session);
  await expect.poll(() => f.desk.session.creates.length).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  const run = f.current();
  f.desk.store.runs.updateStageRun(run.id, { provider: null, updated_at: new Date().toISOString() });
  await deliver(f);
  await reject(f);
  await expect.poll(() => f.current().attempt).toBe(2);
  await expect.poll(() => f.current().status).toBe("running");
  expect(f.current()).toMatchObject({ candidate_index: 0, provider: "omp/viate/grok-4.7", status: "running" });
  expect(f.desk.session.creates).toHaveLength(3);
});
