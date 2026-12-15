import { afterEach, expect, it } from "vitest";
import type { ModelSwitchConfig } from "../shared/model-switch.js";
import type { OpenedFolio } from "../server/open.js";
import { hashToken } from "../server/crypto.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

it("keeps 401, 403, and 409 apart for a stage token and rejects a worker scope", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  const project = await json(desk, auth, "POST", "/api/projects", { name: "案牍", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(project.status).toBe(201);
  const projectId = (await project.json() as { project: { id: string } }).project.id;
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "主流程", catalogConnectionId: connectionId,
    stages: [
      { ...agentStage("立项", 0), allowAgentEditFutureStages: true },
      agentStage("开发", 1),
      humanStage("验收", 2),
    ],
  });
  expect(template.status).toBe(201);
  const templateId = (await template.json() as { template: { id: string } }).template.id;
  const admin = await issueToken(desk, auth);

  const revoked = await runningTask(desk, admin, projectId, templateId, "吊销");
  const revokedRow = desk.store.auth.findRunTokenByHash(hashToken(revoked.token))!;
  desk.store.auth.revokeRunToken(revokedRow.id, "2026-12-13T00:00:00.000Z");
  const revokedBefore = fingerprint(desk, revoked.id);
  const revokedRest = await agent(desk, revoked.token, "POST", `/api/agent/v1/tasks/${revoked.id}/workflow/patch`, patchBody(revoked, "吊销后"));
  expect(revokedRest.status).toBe(401);
  expect((await revokedRest.json()).error.code).toBe("agent_auth");
  const revokedMcp = await mcp(desk, revoked.token, "tools/call", { name: "patch_task_workflow", arguments: { taskId: revoked.id, ...patchBody(revoked, "吊销后") } });
  expect(revokedMcp.status).toBe(401);
  expect(revokedMcp.body.error?.code).toBe("agent_auth");
  expect(fingerprint(desk, revoked.id)).toEqual(revokedBefore);

  const closed = await runningTask(desk, admin, projectId, templateId, "运行已结束");
  desk.store.db.prepare("UPDATE stage_runs SET status = 'error' WHERE id = ?").run(closed.runId);
  expect(desk.store.auth.findRunTokenByHash(hashToken(closed.token))?.revoked_at).toBeNull();
  expect(desk.store.tasks.getTask(closed.id)?.current_run_id).toBe(closed.runId);
  const closedBefore = fingerprint(desk, closed.id);
  const closedRest = await agent(desk, closed.token, "POST", `/api/agent/v1/tasks/${closed.id}/workflow/patch`, patchBody(closed, "运行已结束"));
  expect(closedRest.status).toBe(409);
  expect((await closedRest.json()).error.code).toBe("not_active");
  const closedMcp = await mcp(desk, closed.token, "tools/call", { name: "patch_task_workflow", arguments: { taskId: closed.id, ...patchBody(closed, "运行已结束") } });
  expect(closedMcp.status).toBe(409);
  expect(closedMcp.body.error?.code).toBe("not_active");
  expect(fingerprint(desk, closed.id)).toEqual(closedBefore);

  const moved = await runningTask(desk, admin, projectId, templateId, "不再是当前运行");
  desk.store.db.prepare("UPDATE tasks SET current_run_id = NULL WHERE id = ?").run(moved.id);
  expect(desk.store.auth.findRunTokenByHash(hashToken(moved.token))?.revoked_at).toBeNull();
  const movedBefore = fingerprint(desk, moved.id);
  const movedRest = await agent(desk, moved.token, "POST", `/api/agent/v1/tasks/${moved.id}/workflow/patch`, patchBody(moved, "运行已换"));
  expect(movedRest.status).toBe(401);
  expect((await movedRest.json()).error.code).toBe("agent_auth");
  expect(fingerprint(desk, moved.id)).toEqual(movedBefore);

  const stale = await runningTask(desk, admin, projectId, templateId, "过期锁");
  const staleBefore = fingerprint(desk, stale.id);
  const staleRest = await agent(desk, stale.token, "POST", `/api/agent/v1/tasks/${stale.id}/workflow/patch`, {
    ...patchBody(stale, "过期锁"), expectedRunId: "run_not_current",
  });
  expect(staleRest.status).toBe(409);
  expect((await staleRest.json()).error.code).toBe("not_current");
  const staleMcp = await mcp(desk, stale.token, "tools/call", { name: "patch_task_workflow", arguments: {
    taskId: stale.id, ...patchBody(stale, "过期锁"), expectedRunId: "run_not_current",
  } });
  expect(staleMcp.status).toBe(200);
  expect(toolJson(staleMcp.body)).toMatchObject({ status: 409, code: "not_current" });
  expect(fingerprint(desk, stale.id)).toEqual(staleBefore);

  const unbound = await json(desk, auth, "POST", "/api/tasks", { projectId, title: "未启动", templateId });
  expect(unbound.status).toBe(201);
  const unboundId = (await unbound.json() as { task: { id: string } }).task.id;
  const customStages = [agentStage("只要这一段", 0, "omp/cheap/model")];
  const restStart = await agent(desk, stale.token, "POST", `/api/agent/v1/tasks/${unboundId}/start`, { stages: customStages });
  expect(restStart.status).toBe(403);
  expect((await restStart.json()).error.code).toBe("forbidden");
  const mcpStart = await mcp(desk, stale.token, "tools/call", { name: "start_workflow", arguments: { taskId: unboundId, stages: customStages } });
  expect(mcpStart.status).toBe(200);
  expect(toolJson(mcpStart.body)).toMatchObject({ status: 403, code: "forbidden" });
  expect(desk.store.workflow.taskHasStages(unboundId)).toBe(false);
  expect(desk.store.tasks.getTask(unboundId)?.template_id).toBe(templateId);

  const worker = await json(desk, auth, "POST", "/api/tokens", { name: "工作者", scope: "task_worker" });
  expect(worker.status).toBe(400);
  expect((await worker.json()).error.code).toBe("bad_scope");
  const delay = await json(desk, auth, "POST", "/api/templates", {
    name: "定时开关", catalogConnectionId: connectionId,
    stages: [{ name: "等待", position: 0, kind: "delay", delaySeconds: 60, allowAgentEditFutureStages: true }],
  });
  expect(delay.status).toBe(400);
  expect((await delay.json()).error.code).toBe("bad_field");
});

it("leaves the running session alone when a patch detaches a task, then applies a later 429 with the site mapping", async () => {
  const session = new FakeSession();
  const { desk, auth, projectId, connectionId } = await observed(session);
  const admin = await issueToken(desk, auth);
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "两段", catalogConnectionId: connectionId,
    stages: [
      { ...agentStage("开发", 0, "omp/a"), modelCandidates: candidates("omp/a", "omp/c") },
      agentStage("审查", 1, "omp/old"),
    ],
  });
  expect(template.status).toBe(201);
  const templateId = (await template.json() as { template: { id: string } }).template.id;
  const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "先补丁后限流", templateId, autoStart: true });
  expect(created.status).toBe(201);
  const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
  expect(session.creates).toHaveLength(1);
  const review = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "审查")!;
  const configBefore = await readConfig(desk, auth);

  const patched = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
    ops: [{ op: "update_stage", stageId: review.id, fields: {
      modelCandidates: [{ provider: "omp/cheap/next", modeId: "fast", thinkingOptionId: "low" }],
    } }],
    reason: "只改下一阶段", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
  });
  expect(patched.status).toBe(200);
  expect(desk.store.tasks.getTask(task.id)?.template_id).toBeNull();
  expect(session.creates).toHaveLength(1);
  expect(session.creates[0]?.options.provider).toBe("omp/a");
  expect(session.switches).toEqual([]);
  expect(session.sends).toEqual([]);
  expect(desk.store.runs.getStageRun(task.currentRunId)).toMatchObject({ provider: "omp/a", candidate_index: 0 });
  expect(await readConfig(desk, auth)).toEqual(configBefore);

  await configure(desk, auth, (config) => {
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "omp/outside", modeId: null, thinkingOptionId: null }] }];
  });
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => desk.store.runs.getStageRun(task.currentRunId)?.provider === "omp/outside");
  const switched = desk.store.runs.getStageRun(task.currentRunId)!;
  expect(switched.candidate_index).toBe(0);
  expect(JSON.parse(switched.fallback_history_json)).toMatchObject([{ source: "mapping", toProvider: "omp/outside" }]);
  expect(session.creates).toHaveLength(1);
  expect(session.switches.map((item) => item.options.provider)).toEqual(["omp/outside"]);
  expect(desk.store.workflow.getTaskStage(review.id)?.model_candidates_json).toContain("omp/cheap/next");

  const delivered = await mcp(desk, admin, "tools/call", { name: "deliver_stage", arguments: { taskId: task.id, summary: "开发完成" } });
  expect(delivered.status).toBe(200);
  expect(toolJson(delivered.body)).toMatchObject({ task: { id: task.id } });
  await until(() => session.creates.length === 2);
  expect(session.creates[1]?.options).toMatchObject({ provider: "omp/cheap/next", modeId: "fast", thinkingOptionId: "low" });
  const next = desk.store.tasks.getTask(task.id)!;
  expect(next.current_stage_id).toBe(review.id);
  expect(desk.store.runs.getStageRun(next.current_run_id!)?.provider).toBe("omp/cheap/next");
});

it("uses the site resolution order, global fallback, disabled switch, and timeout on a custom start", async () => {
  const stageFirst = new FakeSession();
  const first = await customPair(stageFirst, "阶段优先");
  await configure(first.desk, first.auth, (config) => {
    config.targetResolutionOrder = "stage_first";
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "codex/mapped", modeId: null, thinkingOptionId: null }] }];
  });
  stageFirst.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => first.desk.store.runs.getStageRun(first.runId)?.candidate_index === 1);
  expect(first.desk.store.runs.getStageRun(first.runId)).toMatchObject({ provider: "omp/b", candidate_index: 1 });
  expect(JSON.parse(first.desk.store.runs.getStageRun(first.runId)!.fallback_history_json)).toMatchObject([{ source: "stage_candidate", toProvider: "omp/b" }]);
  expect(stageFirst.creates).toHaveLength(1);

  const fallback = new FakeSession();
  const second = await customSingle(fallback, "全局兜底");
  await configure(second.desk, second.auth, (config) => {
    config.globalFallbackChain = [{ provider: "codex/global", modeId: null, thinkingOptionId: null }];
  });
  fallback.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => fallback.creates.length === 2);
  await until(() => second.desk.store.runs.getStageRun(second.runId)?.provider === "codex/global");
  expect(second.desk.store.runs.getStageRun(second.runId)?.candidate_index).toBe(0);
  expect(JSON.parse(second.desk.store.runs.getStageRun(second.runId)!.fallback_history_json)).toMatchObject([{ source: "global_fallback", toProvider: "codex/global" }]);

  const disabled = new FakeSession();
  const third = await customPair(disabled, "总开关关闭");
  await configure(third.desk, third.auth, (config) => { config.enabled = false; });
  disabled.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => third.desk.store.tasks.getTask(third.taskId)?.workflow_state !== "running");
  expect(disabled.switches).toEqual([]);
  expect(disabled.creates).toHaveLength(1);
  expect(third.desk.store.runs.getStageRun(third.runId)?.error ?? "").toContain("自动切模型已关闭");

  const timeout = new FakeSession();
  const fourth = await customPair(timeout, "只超时");
  timeout.releaseWait({ status: "timeout", error: "429 rate limit", lastMessage: null });
  await until(() => fourth.desk.store.collaboration.listActivity(fourth.taskId).some((item) => item.kind === "stage_timeout"));
  expect(timeout.switches).toEqual([]);
  expect(timeout.creates).toHaveLength(1);
  expect(fourth.desk.store.runs.getStageRun(fourth.runId)?.provider).toBe("omp/a");
});

async function observed(session: FakeSession) {
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(connection.status).toBe(201);
  const connectionId = (await connection.json() as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const project = await json(desk, auth, "POST", "/api/projects", {
    name: "切换", defaultConnectionId: connectionId, defaultCwd: "/work/app", maxConcurrency: 0,
  });
  expect(project.status).toBe(201);
  const projectId = (await project.json() as { project: { id: string } }).project.id;
  return { desk, auth, projectId, connectionId };
}

async function customPair(session: FakeSession, title: string) {
  const ready = await observed(session);
  const admin = await issueToken(ready.desk, ready.auth);
  const created = await agent(ready.desk, admin, "POST", "/api/agent/v1/tasks", {
    projectId: ready.projectId, title, autoStart: true,
    stages: [{ ...agentStage("开发", 0, "omp/a"), modelCandidates: candidates("omp/a", "omp/b") }],
  });
  expect(created.status).toBe(201);
  const task = (await created.json() as { task: { id: string; templateId: string | null; currentRunId: string } }).task;
  expect(task.templateId).toBeNull();
  expect(session.creates).toHaveLength(1);
  return { ...ready, taskId: task.id, runId: task.currentRunId };
}

async function customSingle(session: FakeSession, title: string) {
  const ready = await observed(session);
  const admin = await issueToken(ready.desk, ready.auth);
  const created = await agent(ready.desk, admin, "POST", "/api/agent/v1/tasks", {
    projectId: ready.projectId, title, autoStart: true,
    stages: [agentStage("开发", 0, "omp/a")],
  });
  expect(created.status).toBe(201);
  const task = (await created.json() as { task: { id: string; templateId: string | null; currentRunId: string } }).task;
  expect(task.templateId).toBeNull();
  expect(session.creates).toHaveLength(1);
  return { ...ready, taskId: task.id, runId: task.currentRunId };
}

async function runningTask(desk: OpenedFolio, admin: string, projectId: string, templateId: string, title: string) {
  const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title, templateId, autoStart: true });
  expect(created.status).toBe(201);
  const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
  const develop = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "开发")!;
  return { id: task.id, stageId: task.currentStageId, runId: task.currentRunId, token: bindRunToken(desk.store, task.currentRunId), developId: develop.id };
}

function patchBody(task: { stageId: string; runId: string; developId: string }, reason: string) {
  return {
    ops: [{ op: "update_stage", stageId: task.developId, fields: { name: "被改" } }],
    reason, expectedStageId: task.stageId, expectedRunId: task.runId,
  };
}

function fingerprint(desk: OpenedFolio, taskId: string) {
  return {
    templateId: desk.store.tasks.getTask(taskId)?.template_id ?? null,
    stages: desk.store.workflow.listTaskStages(taskId).map((stage) => ({
      name: stage.name,
      kind: stage.kind,
      model: stage.model_candidates_json,
      auto: stage.auto_advance,
    })),
  };
}

function agentStage(name: string, position: number, provider = "omp/viate/grok-4.7") {
  return { name, position, kind: "agent", autoAdvance: true, modelCandidates: [{ provider, modeId: null, thinkingOptionId: null }] };
}

function candidates(...providers: string[]) {
  return providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null }));
}

function humanStage(name: string, position: number) {
  return { name, position, kind: "human_only", autoAdvance: false };
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const token = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(token.status).toBe(201);
  return (await token.json() as { secret: string }).secret;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() as { error?: { code: string }; result?: { content?: Array<{ text?: string }> } } };
}

function toolJson(body: { result?: { content?: Array<{ text?: string }> } }) {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

async function readConfig(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const response = await json(desk, auth, "GET", "/api/model-switch/config");
  expect(response.status).toBe(200);
  return (await response.json() as { config: ModelSwitchConfig }).config;
}

async function configure(desk: OpenedFolio, auth: { cookie: string; csrf: string }, patch: (config: ModelSwitchConfig) => void) {
  const config = await readConfig(desk, auth);
  patch(config);
  const saved = await json(desk, auth, "PUT", "/api/model-switch/config", config);
  expect(saved.status).toBe(200);
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // The workflow engine settles on its own clock; this poll matches tests/model-switch-workflow.test.ts.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
