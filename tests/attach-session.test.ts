import { afterEach, expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import type { StageRunDto, WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { TaskDto } from "../shared/dto/task.js";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, login, sampleAgent, withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

const desks: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const desk of desks.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const human = { kind: "human" as const, name: "Owner" };
const prompt = "开发提示\n<keep>&\"quoted\"";

async function setup(options?: { cwd?: string; maxConcurrency?: number; archiveWorkspace?: boolean }) {
  const desk = await boot();
  desks.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  desk.session.holdWaits = true;
  await desk.bridge.watch(connectionId);
  const request = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => desk.app.request(`http://localhost${path}`, authed(auth, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(withStoredVersion(desk.store, method, path, body)),
  }));
  const projectId = (await (await request("POST", "/api/projects", {
    name: "游离关联", defaultConnectionId: connectionId, defaultCwd: options?.cwd ?? "/repo",
  })).json()).project.id as string;
  if ((options?.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options!.maxConcurrency!);
  async function template(stages: unknown[], extra: Record<string, unknown> = {}) {
    const response = await request("POST", "/api/templates", {
      name: "关联模板", catalogConnectionId: connectionId, stages,
      archiveWorkspaceOnWorkflowComplete: options?.archiveWorkspace ?? false,
      ...extra,
    });
    expect(response.status).toBeLessThan(300);
    return (await response.json()).template as WorkflowTemplateDto;
  }
  async function task(templateId: string | null, title = "游离任务") {
    const response = await request("POST", "/api/tasks", { projectId, title, templateId });
    expect(response.status).toBeLessThan(300);
    return (await response.json()).task as TaskDto;
  }
  const attach = (taskId: string, body: Record<string, unknown>) => request("POST", `/api/tasks/${taskId}/attach-session`, body);
  return { ...desk, auth, request, template, task, attach, connectionId, projectId };
}

function agent(patch: Parameters<typeof sampleAgent>[0] = {}) {
  return sampleAgent({ id: "free-1", title: "游离会话", cwd: "/repo", workspaceId: "ws_free", status: "idle", ...patch });
}

const threeStages = () => [
  { name: "立项", kind: "agent", provider: "codex/gpt", promptTemplate: "立项提示" },
  { name: "审批", kind: "human_only" },
  { name: "开发", kind: "agent", provider: "codex/gpt", promptTemplate: prompt, autoAdvance: true },
];

it("binds an idle session to the template's first agent stage without sending or skipping later stages", async () => {
  const f = await setup();
  const template = await f.template(threeStages());
  const created = await f.task(template.id);
  f.session.agents = [agent({ lastUsage: { inputTokens: 1000, cachedInputTokens: null, outputTokens: 200, totalCostUsd: null, contextWindowUsedTokens: null, contextWindowMaxTokens: null }, updatedAt: "2026-12-01T00:00:00.000Z" })];
  const response = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", templateId: template.id });
  expect(response.status).toBe(201);
  const body = await response.json() as { task: TaskDto; run: StageRunDto };
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);
  expect(f.session.permissionCalls).toBe(0);
  const stages = f.store.workflow.listTaskStages(created.id);
  expect(stages.map((stage) => [stage.name, stage.status])).toEqual([["立项", "active"], ["审批", "pending"], ["开发", "pending"]]);
  const run = f.store.runs.getStageRun(body.run.id)!;
  expect(run).toMatchObject({
    status: "awaiting_delivery", paseo_agent_id: "free-1", workspace_created_by_folio: 0, external_session: 1,
    paseo_runtime_collected: 0, agent_token_id: null, spawn_nonce: null,
  });
  expect(f.store.auth.listRunTokens(run.id)).toEqual([]);
  expect(f.store.tasks.getTask(created.id)).toMatchObject({ workflow_state: "awaiting_delivery", current_stage_id: stages[0]!.id, status: "in_progress" });
  const admin = (await (await f.request("POST", "/api/tokens", { name: "上下文" })).json()).secret as string;
  const context = await f.app.request(`http://localhost/api/agent/v1/tasks/${created.id}/context?mode=stage`, { headers: { authorization: `Bearer ${admin}` } });
  expect(context.status).toBe(200);
  const rules = ((await context.json()) as { rules: { folioMcpInjected: boolean; canEditTask: boolean } }).rules;
  expect(rules).toMatchObject({ folioMcpInjected: false, canEditTask: false });
  expect(f.store.collaboration.listActivity(created.id).some((row) => row.kind === "session_attached" && row.body.includes("立项"))).toBe(true);
  const jumped = await f.task(template.id, "可直跳目标阶段");
  const prompt = await f.attach(jumped.id, { connectionId: f.connectionId, agentId: "free-2", templateId: template.id, sendPrompt: true });
  expect(prompt.status).toBe(400);
  expect((await prompt.json()).error.code).toBe("send_prompt_unsupported");
  expect(f.store.workflow.taskHasStages(jumped.id)).toBe(false);
  expect(f.session.sends).toEqual([]);
  f.session.agents.push(agent({ id: "free-2" }));
  const jumpedRes = await f.attach(jumped.id, { connectionId: f.connectionId, agentId: "free-2", templateId: template.id, templateStageId: template.stages[2]!.id });
  expect(jumpedRes.status).toBe(201);
  const jumpedBody = await jumpedRes.json() as { skippedStageIds: string[]; labelSync: { synced: boolean } };
  const jumpedStages = f.store.workflow.listTaskStages(jumped.id);
  expect(jumpedStages.map((stage) => [stage.name, stage.status])).toEqual([["立项", "skipped"], ["审批", "skipped"], ["开发", "active"]]);
  expect(jumpedBody.skippedStageIds).toEqual([jumpedStages[0]!.id, jumpedStages[1]!.id]);
  expect(jumpedBody.labelSync).toEqual({ synced: true });
  f.session.emitAgents();
  const listed = await (await f.request("GET", "/api/connections")).json() as { connections: Array<{ agents: Array<{ id: string; activeStageBinding: { taskId: string; stageName: string } | null }> }> };
  expect(listed.connections[0]!.agents.find((item) => item.id === "free-1")?.activeStageBinding).toMatchObject({ taskId: created.id, stageName: "立项" });
});

it("notifies, tracks incremental usage, rejects back to a skipped stage, and does not archive the original workspace", async () => {
  const f = await setup({ archiveWorkspace: true });
  const template = await f.template(threeStages());
  const created = await f.task(template.id);
  f.session.agents = [agent({
    lastUsage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200, totalCostUsd: 1, contextWindowUsedTokens: null, contextWindowMaxTokens: null },
    updatedAt: "2026-12-01T00:00:00.000Z",
  })];
  expect((await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", templateId: template.id })).status).toBe(201);
  const stageId = f.store.workflow.listTaskStages(created.id)[0]!.id;
  const comment = await f.request("POST", `/api/tasks/${created.id}/comments`, { body: "请看一下", notifyStageIds: [stageId] });
  expect(comment.status).toBe(201);
  expect((await comment.json()).comment.notifications).toMatchObject([{ stageId, status: "pending", phase: "checking" }]);
  await f.bridge.drain();
  const detailAfterComment = await (await f.request("GET", `/api/tasks/${created.id}`)).json() as { comments: Array<{ notifications?: unknown[] }> };
  expect(detailAfterComment.comments.at(-1)?.notifications).toMatchObject([{ stageId, status: "sent" }]);
  expect(f.session.sends).toHaveLength(1);
  expect(f.session.creates).toEqual([]);

  const live = f.session.agents[0]!;
  live.status = "running";
  live.activeTurn = { turnId: "turn-2", startedAt: "2026-12-01T00:01:00.000Z" };
  live.updatedAt = "2026-12-01T00:01:00.000Z";
  live.lastUsage = { inputTokens: 1300, cachedInputTokens: 0, outputTokens: 260, totalCostUsd: 1.2, contextWindowUsedTokens: 10, contextWindowMaxTokens: 100 };
  f.session.submittedPrompts.push({ agentId: "free-1", clientMessageId: "human-continue", turnId: "turn-2" });
  f.session.emitAgents();
  await f.bridge.drain();
  await settle();
  const running = f.store.runs.getStageRun(f.store.tasks.getTask(created.id)!.current_run_id!)!;
  expect(running.status).toBe("running");
  const detail = await (await f.request("GET", `/api/tasks/${created.id}`)).json() as { runs: StageRunDto[] };
  expect(detail.runs.find((item) => item.id === running.id)?.usage).toMatchObject({ inputTokens: 300, outputTokens: 60 });
  f.session.agents[0]!.status = "idle";
  f.session.agents[0]!.activeTurn = null;
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await f.bridge.drain();
  await settle();
  expect(f.store.runs.getStageRun(running.id)?.status).toBe("awaiting_delivery");

  const archived = await f.template([{ name: "收尾", kind: "agent", provider: "codex/gpt", promptTemplate: "收尾", autoAdvance: true }], { archiveWorkspaceOnWorkflowComplete: true });
  const doneTask = await f.task(archived.id, "结单");
  f.session.agents = [agent({ id: "free-archive", workspaceId: "ws_user" })];
  expect((await f.attach(doneTask.id, { connectionId: f.connectionId, agentId: "free-archive", templateStageId: archived.stages[0]!.id })).status).toBe(201);
  const finalRun = f.store.runs.getStageRun(f.store.tasks.getTask(doneTask.id)!.current_run_id!)!;
  await f.engine.deliverStage(doneTask.id, finalRun.id, human, { summary: "完成" });
  await f.bridge.drain();
  expect(f.store.tasks.getTask(doneTask.id)).toMatchObject({ status: "done", workflow_state: "completed" });
  expect(f.session.archivedWorkspaces).toEqual([]);
  expect(f.store.collaboration.listActivity(doneTask.id).some((row) => row.body.includes("没有本任务创建此 Workspace 的记录"))).toBe(true);

  const closedTask = await f.task(archived.id, "关闭保护");
  f.session.agents = [agent({ id: "free-close-user", workspaceId: "ws_user_keep", status: "closed", resumable: true })];
  expect((await f.attach(closedTask.id, { connectionId: f.connectionId, agentId: "free-close-user", templateId: archived.id })).status).toBe(201);
  const closeRun = f.store.runs.getStageRun(f.store.tasks.getTask(closedTask.id)!.current_run_id!)!;
  expect(closeRun.paseo_runtime_collected).toBe(1);
  await f.engine.closeTask(closedTask.id, human, { reason: "不再需要", expectedRunId: closeRun.id });
  await f.bridge.drain();
  expect(f.session.archivedWorkspaces).toEqual([]);
});

it("refuses to send a stage prompt and still binds without occupying a new agent", async () => {
  const f = await setup();
  const template = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt", promptTemplate: prompt }]);
  const created = await f.task(template.id, "只绑定");
  f.session.agents = [agent()];
  const refused = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", templateId: template.id, sendPrompt: true });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error.code).toBe("send_prompt_unsupported");
  const badBool = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", templateId: template.id, sendPrompt: "yes" });
  expect(badBool.status).toBe(400);
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);
  expect(f.store.workflow.taskHasStages(created.id)).toBe(false);
  expect((await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", templateId: template.id })).status).toBe(201);
  expect(f.store.runs.getStageRun(f.store.tasks.getTask(created.id)!.current_run_id!)).toMatchObject({ status: "awaiting_delivery", external_session: 1, workspace_created_by_folio: 0 });
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);
});

it("rejects ineligible sessions and enforces persistent cross-task exclusivity", async () => {
  const f = await setup();
  const template = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt", promptTemplate: "开发" }]);
  const created = await f.task(template.id);
  const body = { connectionId: f.connectionId, agentId: "free-1", templateStageId: template.stages[0]!.id };
  const offline = await boot();
  desks.push(offline);
  const offlineAuth = await login(offline.app, offline.passphrase);
  const offlineConnection = catalogConnectionFor(offline.store);
  const offlineProject = (await (await offline.app.request("http://localhost/api/projects", authed(offlineAuth, { method: "POST", body: JSON.stringify({ name: "离线", defaultConnectionId: offlineConnection, defaultCwd: "/repo" }) }))).json()).project.id as string;
  const offlineTemplate = (await (await offline.app.request("http://localhost/api/templates", authed(offlineAuth, { method: "POST", body: JSON.stringify({ name: "离线模板", catalogConnectionId: offlineConnection, stages: [{ name: "开发", kind: "agent", provider: "codex/gpt" }] }) }))).json()).template as WorkflowTemplateDto;
  const offlineTask = (await (await offline.app.request("http://localhost/api/tasks", authed(offlineAuth, { method: "POST", body: JSON.stringify({ projectId: offlineProject, title: "离线任务", templateId: offlineTemplate.id }) }))).json()).task as TaskDto;
  offline.session.agents = [agent()];
  const stale = await offline.app.request(`http://localhost/api/tasks/${offlineTask.id}/attach-session`, authed(offlineAuth, { method: "POST", body: JSON.stringify({ connectionId: offlineConnection, agentId: "free-1", templateStageId: offlineTemplate.stages[0]!.id }) }));
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe("paseo_unreachable");
  expect(offline.store.workflow.taskHasStages(offlineTask.id)).toBe(false);

  const cases: Array<[Record<string, unknown>, number, string]> = [
    [{ archivedAt: "2026-12-01T00:00:00.000Z" }, 409, "session_not_eligible"],
    [{ status: "initializing" }, 409, "session_not_eligible"],
    [{ status: "error" }, 409, "session_not_eligible"],
    [{ status: "unknown" }, 409, "session_not_eligible"],
    [{ status: "closed", resumable: false }, 409, "session_not_eligible"],
    [{ pendingPermissions: [{ id: "perm", name: "bash", kind: "bash", title: "run", description: null }] }, 409, "session_has_permissions"],
    [{ labels: { "folio.task_id": "tsk_other" } }, 409, "session_owned_by_folio"],
    [{ labels: { "folio.task_id": created.id } }, 409, "session_owned_by_folio"],
  ];
  for (const [patch, status, code] of cases) {
    f.session.agents = [agent(patch)];
    const response = await f.attach(created.id, body);
    expect(response.status, JSON.stringify(patch)).toBe(status);
    expect((await response.json()).error.code).toBe(code);
    expect(f.store.workflow.taskHasStages(created.id)).toBe(false);
  }
  f.session.agents = [];
  const missing = await f.attach(created.id, body);
  expect(missing.status).toBe(404);
  expect((await missing.json()).error.code).toBe("agent_missing");
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);
  expect(f.session.permissionCalls).toBe(0);

  f.session.agents = [agent({ labels: { "folio.task_id": "  " } })];
  expect((await f.attach(created.id, body)).status).toBe(201);
  const left = await f.task(template.id, "竞争甲");
  const right = await f.task(template.id, "竞争乙");
  f.session.agents = [agent({ id: "free-race" })];
  const [first, second] = await Promise.all([
    f.attach(left.id, { ...body, agentId: "free-race" }),
    f.attach(right.id, { ...body, agentId: "free-race" }),
  ]);
  const statuses = [first.status, second.status].sort();
  expect(statuses).toEqual([201, 409]);
  const loser = first.status === 409 ? first : second;
  expect((await loser.json()).error.code).toBe("session_already_bound");

  const single = await f.template([{ name: "一次", kind: "agent", provider: "codex/gpt", autoAdvance: true }]);
  const finished = await f.task(single.id, "结束后再绑");
  f.session.agents = [agent({ id: "free-again" })];
  expect((await f.attach(finished.id, { connectionId: f.connectionId, agentId: "free-again", templateStageId: single.stages[0]!.id })).status).toBe(201);
  const run = f.store.runs.getStageRun(f.store.tasks.getTask(finished.id)!.current_run_id!)!;
  await f.engine.deliverStage(finished.id, run.id, human, { summary: "完成" });
  await f.bridge.drain();
  const again = await f.task(single.id, "不可跨任务复用");
  const rebound = await f.attach(again.id, { connectionId: f.connectionId, agentId: "free-again", templateStageId: single.stages[0]!.id });
  expect(rebound.status).toBe(409);
  expect((await rebound.json()).error.code).toBe("session_already_bound");
  // Even if the remote label is manually cleared, Folio's DB record still rejects cross-task re-binding.
  f.session.agents = [agent({ id: "free-again", labels: {} })];
  const reboundNoLabel = await f.attach(again.id, { connectionId: f.connectionId, agentId: "free-again", templateStageId: single.stages[0]!.id });
  expect(reboundNoLabel.status).toBe(409);
  expect((await reboundNoLabel.json()).error.code).toBe("session_already_bound");
});

it("refuses the wrong stage or task and still blocks legacy dispatch", async () => {
  const f = await setup();
  const template = await f.template([
    { name: "人工", kind: "human_only" },
    { name: "等待", kind: "delay", delaySeconds: 30 },
    { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: false },
  ]);
  const created = await f.task(template.id);
  bindTaskSnapshot(f.store, created.id, template.id);
  const stages = f.store.workflow.listTaskStages(created.id);
  f.session.agents = [agent()];
  for (const stage of stages.slice(0, 2)) {
    const response = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", stageId: stage.id });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("invalid_stage_kind");
  }
  const dev = f.store.workflow.listTaskStages(created.id).find((stage) => stage.name === "开发")!;
  f.store.workflow.updateTaskStage(dev.id, { status: "delivered", updated_at: new Date().toISOString() });
  const delivered = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", stageId: dev.id });
  expect(delivered.status).toBe(400);
  expect((await delivered.json()).error.code).toBe("bad_stage");

  const done = await f.task(template.id, "完成的");
  f.store.tasks.updateTask(done.id, { status: "done", workflow_state: "completed", updated_at: new Date().toISOString() });
  expect((await (await f.attach(done.id, { connectionId: f.connectionId, agentId: "free-1", templateStageId: template.stages[2]!.id })).json()).error.code).toBe("already_done");

  const closed = await f.task(null, "关闭的");
  await f.engine.closeTask(closed.id, human, { reason: "不需要了", expectedRunId: null });
  expect((await (await f.attach(closed.id, { connectionId: f.connectionId, agentId: "free-1", templateStageId: template.stages[2]!.id })).json()).error.code).toBe("task_closed");

  const blocked = await f.task(template.id, "被堵住");
  const upstream = await f.task(null, "上游");
  expect((await f.request("POST", `/api/tasks/${upstream.id}/links`, { targetTaskId: blocked.id, relation: "blocks" })).status).toBe(201);
  const waiting = await f.attach(blocked.id, { connectionId: f.connectionId, agentId: "free-1", templateStageId: template.stages[2]!.id });
  expect(waiting.status).toBe(409);
  expect((await waiting.json()).error.code).toBe("waiting_dependencies");
  expect(f.store.workflow.taskHasStages(blocked.id)).toBe(false);

  const busy = await f.task(template.id, "已有运行");
  bindTaskSnapshot(f.store, busy.id, template.id);
  await f.engine.startWorkflow(busy.id, human);
  const busyDev = f.store.workflow.listTaskStages(busy.id).find((stage) => stage.kind === "agent")!;
  const openHuman = await f.attach(busy.id, { connectionId: f.connectionId, agentId: "free-2", stageId: busyDev.id });
  expect(openHuman.status).toBe(409);
  expect((await openHuman.json()).error.code).toBe("waiting_human");

  const agentOnlyTpl = await f.template([{ name: "运行中阶段", kind: "agent", provider: "codex/gpt" }]);
  const busyAgent = await f.task(agentOnlyTpl.id, "已有代理运行");
  bindTaskSnapshot(f.store, busyAgent.id, agentOnlyTpl.id);
  await f.engine.startWorkflow(busyAgent.id, human);
  const openAgent = await f.attach(busyAgent.id, { connectionId: f.connectionId, agentId: "free-2" });
  expect(openAgent.status).toBe(409);
  expect((await openAgent.json()).error.code).toBe("stage_run_open");

  const gateTemplate = await f.template([{ name: "人审门", kind: "human_only" }, { name: "开发", kind: "agent", provider: "codex/gpt" }]);
  const gateTask = await f.task(gateTemplate.id, "门禁起头");
  expect((await f.attach(gateTask.id, { connectionId: f.connectionId, agentId: "free-1", templateId: gateTemplate.id })).status).toBe(400);
  expect(f.store.workflow.taskHasStages(gateTask.id)).toBe(false);

  const manualTemplate = await f.template([{ name: "初审", kind: "agent", provider: "codex/gpt", autoAdvance: false }, { name: "终审", kind: "agent", provider: "codex/gpt" }]);
  const manualTask = await f.task(manualTemplate.id, "等人工确认");
  bindTaskSnapshot(f.store, manualTask.id, manualTemplate.id);
  await f.engine.startWorkflow(manualTask.id, human);
  const manualRun = f.store.runs.getStageRun(f.store.tasks.getTask(manualTask.id)!.current_run_id!)!;
  await f.engine.deliverStage(manualTask.id, manualRun.id, { kind: "agent", name: "Agent", stageRunId: manualRun.id, tokenId: f.store.auth.activeRunTokens(manualRun.id)[0]?.id }, { summary: "等人工放行" });
  expect(f.store.tasks.getTask(manualTask.id)?.workflow_state).toBe("waiting_human");
  const held = await f.attach(manualTask.id, { connectionId: f.connectionId, agentId: "free-1" });
  expect(held.status).toBe(409);
  expect((await held.json()).error.code).toBe("waiting_human");

  const queued = await f.task(template.id, "排队占位");
  bindTaskSnapshot(f.store, queued.id, template.id);
  const queuedStage = f.store.workflow.listTaskStages(queued.id).find((stage) => stage.kind === "agent")!;
  const now = new Date().toISOString();
  const placeholderId = "run_placeholder_slot";
  f.store.runs.insertStageRun({
    id: placeholderId, task_id: queued.id, task_stage_id: queuedStage.id, attempt: 1, kind: "agent", status: "starting",
    connection_id: f.connectionId, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: null,
    provider: "codex/gpt", candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
    rejection_json: null, cwd: "/repo", wake_at: null, delivery_summary: null, delivered_by: null, last_message: null, error: null,
    started_at: now, finished_at: null, updated_at: now, auto_reject_parked: 0,
  });
  f.store.tasks.updateTask(queued.id, { workflow_state: "waiting_slot", current_stage_id: queuedStage.id, current_run_id: placeholderId, status: "in_progress", updated_at: now });
  for (const stage of f.store.workflow.listTaskStages(queued.id)) {
    if (stage.id !== queuedStage.id) f.store.workflow.updateTaskStage(stage.id, { status: "delivered", updated_at: now });
  }
  f.session.agents = [agent({ id: "free-slot" })];
  expect((await f.attach(queued.id, { connectionId: f.connectionId, agentId: "free-slot", stageId: queuedStage.id })).status).toBe(201);
  expect(f.store.runs.getStageRun(placeholderId)?.status).toBe("canceled");

  const managed = await f.attach(created.id, { connectionId: f.connectionId, agentId: "free-1", stageId: stages[0]!.id });
  expect(managed.status).toBeGreaterThanOrEqual(400);
  const dispatch = await f.request("POST", `/api/tasks/${queued.id}/dispatch`, { connectionId: f.connectionId, agentId: "free-slot", idempotencyKey: "attach-session-dispatch" });
  expect(dispatch.status).toBe(409);
  expect((await dispatch.json()).error.code).toBe("workflow_managed");
});

it("rejects a workspace that does not match and reuses a compliant owner workspace", async () => {
  const f = await setup();
  const isolated = await f.template([
    { name: "组长", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
    { name: "跟随", kind: "agent", provider: "codex/gpt", autoAdvance: true },
  ]);
  const skippedOwner = await f.task(isolated.id, "跳过组长");
  f.session.agents = [agent({ id: "free-follow-non-wt", workspaceId: "ws_A", cwd: "/work/wt", isWorktree: false })];
  const nonWtDenied = await f.attach(skippedOwner.id, { connectionId: f.connectionId, agentId: "free-follow-non-wt", templateId: isolated.id, templateStageId: isolated.stages[1]!.id });
  expect(nonWtDenied.status).toBe(409);
  expect((await nonWtDenied.json()).error.code).toBe("workspace_mismatch");
  expect(f.store.workflow.taskHasStages(skippedOwner.id)).toBe(false);
  f.session.agents = [agent({ id: "free-follow", workspaceId: "ws_A", cwd: "/work/wt", isWorktree: true, mainRepoRoot: "/repo" })];
  const followerBound = await f.attach(skippedOwner.id, { connectionId: f.connectionId, agentId: "free-follow", templateId: isolated.id, templateStageId: isolated.stages[1]!.id });
  expect(followerBound.status).toBe(201);
  const skippedOwnerStages = f.store.workflow.listTaskStages(skippedOwner.id);
  expect(skippedOwnerStages.map((s) => [s.name, s.status])).toEqual([["组长", "skipped"], ["跟随", "active"]]);
  expect(skippedOwnerStages[0]!.carried_workspace_run_id).toBe((await followerBound.json()).run.id);
  expect(f.session.creates).toEqual([]);

  const owned = await f.task(isolated.id, "已有组长");
  bindTaskSnapshot(f.store, owned.id, isolated.id);
  f.session.createdWorkspaceId = "ws_A";
  await f.engine.startWorkflow(owned.id, human);
  const ownerRun = f.store.runs.getStageRun(f.store.tasks.getTask(owned.id)!.current_run_id!)!;
  await f.engine.deliverStage(owned.id, ownerRun.id, { kind: "agent", name: "Agent", stageRunId: ownerRun.id, tokenId: f.store.auth.activeRunTokens(ownerRun.id)[0]?.id }, { summary: "组长完成" });
  await f.bridge.drain();
  expect(f.store.runs.listStageRuns(owned.id).some((run) => OPEN_RUN_STATUS_LIKE(run.status))).toBe(false);
  const follower = f.store.workflow.listTaskStages(owned.id)[1]!;
  const nowOwned = new Date().toISOString();
  f.store.workflow.updateTaskStage(f.store.workflow.listTaskStages(owned.id)[0]!.id, { status: "delivered", updated_at: nowOwned });
  f.store.workflow.updateTaskStage(follower.id, { status: "pending", updated_at: nowOwned });
  f.store.tasks.updateTask(owned.id, { workflow_state: "idle", status: "in_progress", current_stage_id: follower.id, current_run_id: null, updated_at: nowOwned });
  for (const patch of [{ workspaceId: "ws_B" }, { workspaceId: "" }, { workspaceId: null }]) {
    f.session.agents = [agent({ id: "free-bad", cwd: "/work/wt", ...patch, workspaceId: patch.workspaceId })];
    const response = await f.attach(owned.id, { connectionId: f.connectionId, agentId: "free-bad", stageId: follower.id });
    expect(response.status, JSON.stringify(patch)).toBe(409);
    expect((await response.json()).error.code).toBe("workspace_mismatch");
  }
  const other = catalogConnectionFor(f.store);
  // catalogConnectionFor returns the existing connection. Open a second host through the API.
  const second = (await (await f.request("POST", "/api/connections", { name: "另一台", url: "ws://127.0.0.1:9/ws" })).json()).connection.id as string;
  await f.bridge.watch(second);
  f.session.agents = [agent({ id: "free-other-host", workspaceId: "ws_A", cwd: "/work/wt" })];
  const wrongHost = await f.attach(owned.id, { connectionId: second, agentId: "free-other-host", stageId: follower.id });
  expect(wrongHost.status).toBe(409);
  expect((await wrongHost.json()).error.code).toBe("workspace_mismatch");
  f.session.agents = [agent({ id: "free-match", workspaceId: "ws_A", cwd: "/somewhere" })];
  expect((await f.attach(owned.id, { connectionId: f.connectionId, agentId: "free-match", stageId: follower.id })).status).toBe(201);

  const fresh = await f.task(isolated.id, "首次组长");
  f.session.agents = [agent({ id: "free-main", cwd: "/repo", workspaceId: "ws_main" })];
  expect((await (await f.attach(fresh.id, { connectionId: f.connectionId, agentId: "free-main", templateStageId: isolated.stages[0]!.id })).json()).error.code).toBe("workspace_mismatch");
  f.session.agents = [agent({ id: "free-empty", cwd: "/work/wt", workspaceId: "" })];
  expect((await (await f.attach(fresh.id, { connectionId: f.connectionId, agentId: "free-empty", templateStageId: isolated.stages[0]!.id })).json()).error.code).toBe("workspace_mismatch");
  expect(f.store.workflow.taskHasStages(fresh.id)).toBe(false);
  f.session.agents = [agent({ id: "free-owner", cwd: "/work/wt", workspaceId: "ws_W", isWorktree: true, mainRepoRoot: "/repo" })];
  expect((await f.attach(fresh.id, { connectionId: f.connectionId, agentId: "free-owner", templateStageId: isolated.stages[0]!.id })).status).toBe(201);
  const ownerBound = f.store.runs.getStageRun(f.store.tasks.getTask(fresh.id)!.current_run_id!)!;
  const createsBefore = f.session.creates.length;
  await f.engine.deliverStage(fresh.id, ownerBound.id, human, { summary: "进入跟随" });
  await f.bridge.drain();
  expect(f.session.creates.length).toBe(createsBefore + 1);
  expect(f.session.creates.at(-1)?.options.workspaceId).toBe("ws_W");

  const local = await f.template([{ name: "本地", kind: "agent", provider: "codex/gpt" }]);
  const localTask = await f.task(local.id, "本地目录");
  f.session.agents = [agent({ id: "free-dir", cwd: "/other", workspaceId: null })];
  expect((await (await f.attach(localTask.id, { connectionId: f.connectionId, agentId: "free-dir", templateStageId: local.stages[0]!.id })).json()).error.code).toBe("workspace_mismatch");
  f.session.agents = [agent({ id: "free-local", cwd: "/repo/", workspaceId: null })];
  expect((await f.attach(localTask.id, { connectionId: second, agentId: "free-local", templateStageId: local.stages[0]!.id })).status).toBe(409);
  expect((await f.attach(localTask.id, { connectionId: f.connectionId, agentId: "free-local", templateStageId: local.stages[0]!.id })).status).toBe(201);
  expect(f.session.creates.filter((item) => item.options.cwd === "/other")).toEqual([]);
  void other;
});

function OPEN_RUN_STATUS_LIKE(status: string): boolean {
  return status === "starting" || status === "running" || status === "waiting_human" || status === "waiting_timer" || status === "awaiting_delivery";
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await setImmediate();
}

it("allows only a signed-in human to attach a session", async () => {
  const f = await setup();
  const template = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt" }]);
  const created = await f.task(template.id);
  f.session.agents = [agent()];
  const path = `http://localhost/api/tasks/${created.id}/attach-session`;
  const payload = JSON.stringify({ connectionId: f.connectionId, agentId: "free-1", templateStageId: template.stages[0]!.id });
  const anonymous = await f.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: payload });
  expect(anonymous.status).toBe(401);
  const noCsrf = await f.app.request(path, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", cookie: f.auth.cookie }, body: payload });
  expect(noCsrf.status).toBe(403);
  const cross = await f.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://evil.example", cookie: f.auth.cookie, "x-desk-csrf": f.auth.csrf },
    body: payload,
  });
  expect(cross.status).toBe(403);
  const admin = (await (await f.request("POST", "/api/tokens", { name: "管理" })).json()).secret as string;
  const bearer = await f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: payload });
  expect(bearer.status).toBe(401);
  const started = await f.task(template.id, "令牌任务");
  bindTaskSnapshot(f.store, started.id, template.id);
  await f.engine.startWorkflow(started.id, human);
  const runToken = bindRunToken(f.store, f.store.tasks.getTask(started.id)!.current_run_id!);
  const stageBearer = await f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" }, body: payload });
  expect(stageBearer.status).toBe(401);
  const mcp = await f.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(mcp.status).toBe(200);
  expect(await mcp.text()).toContain("attach_session");
  const agentStageDenied = await f.app.request(`http://localhost/api/agent/v1/tasks/${created.id}/attach-session`, {
    method: "POST",
    headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
    body: payload,
  });
  expect(agentStageDenied.status).toBe(403);
  expect(f.store.workflow.taskHasStages(created.id)).toBe(false);
  expect(f.session.permissionCalls).toBe(0);
});

it("rechecks the workspace after live verification and leaves stage links untouched", async () => {
  const f = await setup({ cwd: "/before" });
  const local = await f.template([{ name: "本地", kind: "agent", provider: "codex/gpt" }]);
  const moved = await f.task(local.id, "目录变了");
  f.session.agents = [agent({ id: "free-late", cwd: "/before", workspaceId: null })];
  const release = holdRefresh(f.session, "free-late");
  const pending = f.attach(moved.id, { connectionId: f.connectionId, agentId: "free-late", templateStageId: local.stages[0]!.id });
  await vi.waitFor(() => expect(release.entered).toBe(true));
  expect((await f.request("PATCH", `/api/projects/${f.projectId}`, { defaultCwd: "/after" })).status).toBe(200);
  release.done();
  const response = await pending;
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("workspace_mismatch");
  expect(f.store.workflow.taskHasStages(moved.id)).toBe(false);
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);

  const pinned = await f.template([{ name: "指定目录", kind: "agent", provider: "codex/gpt", cwd: "/before" }]);
  const changedTemplate = await f.task(pinned.id, "模板变了");
  f.session.agents = [agent({ id: "free-template", cwd: "/before", workspaceId: null })];
  const releaseTemplate = holdRefresh(f.session, "free-template");
  const templatePending = f.attach(changedTemplate.id, { connectionId: f.connectionId, agentId: "free-template", templateStageId: pinned.stages[0]!.id });
  await vi.waitFor(() => expect(releaseTemplate.entered).toBe(true));
  expect((await f.request("PATCH", `/api/templates/${pinned.id}`, { stages: [{ id: pinned.stages[0]!.id, name: "指定目录", kind: "agent", provider: "codex/gpt", cwd: "/after" }] })).status).toBe(200);
  releaseTemplate.done();
  const templateResponse = await templatePending;
  expect(templateResponse.status).toBe(409);
  expect((await templateResponse.json()).error.code).toBe("workspace_mismatch");
  expect(f.store.workflow.taskHasStages(changedTemplate.id)).toBe(false);

  const sending = await f.template([{ name: "发送", kind: "agent", provider: "codex/gpt", promptTemplate: prompt }]);
  const reserved = await f.task(sending.id, "补偿");
  f.session.agents = [agent({ id: "free-send", cwd: "/after" })];
  expect((await f.attach(reserved.id, { connectionId: f.connectionId, agentId: "free-send", templateId: sending.id })).status).toBe(201);
  const stageId = f.store.workflow.listTaskStages(reserved.id)[0]!.id;
  const downstream = await f.task(null, "下游");
  const linked = await f.request("POST", `/api/tasks/${reserved.id}/links`, { targetTaskId: downstream.id, relation: "blocks", unlockStageId: stageId });
  expect(linked.status).toBe(201);
  expect(f.store.tasks.listTaskLinks(reserved.id)[0]?.unlock_stage_id).toBe(stageId);

  const upstream = await f.task(null, "上游");
  const blocked = await f.task(local.id, "被堵住");
  expect((await f.request("POST", `/api/tasks/${upstream.id}/links`, { targetTaskId: blocked.id, relation: "blocks" })).status).toBe(201);
  const listed = await (await f.request("GET", `/api/tasks?projectId=${f.projectId}`)).json() as { tasks: Array<{ id: string; waitingOn?: unknown; openStageRun?: boolean }> };
  expect(listed.tasks.find((task) => task.id === blocked.id)?.waitingOn).toBeUndefined();
  expect((await (await f.attach(blocked.id, { connectionId: f.connectionId, agentId: "free-blocked", templateId: local.id })).json()).error.code).toBe("waiting_dependencies");

  const failed = await f.task(local.id, "失败终态");
  bindTaskSnapshot(f.store, failed.id, local.id);
  const now = new Date().toISOString();
  const failedStageId = f.store.workflow.listTaskStages(failed.id)[0]!.id;
  f.store.runs.insertStageRun({
    id: "run_terminal_error", task_id: failed.id, task_stage_id: failedStageId, attempt: 1, kind: "agent", status: "error",
    connection_id: f.connectionId, paseo_agent_id: "old", paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: null,
    provider: "codex/gpt", candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null, pending_switch_json: null,
    rejection_json: null, cwd: "/after", wake_at: null, delivery_summary: null, delivered_by: null, last_message: null, error: "失败",
    started_at: now, finished_at: now, updated_at: now, auto_reject_parked: 0,
  });
  f.store.tasks.updateTask(failed.id, { status: "blocked", workflow_state: "failed", current_stage_id: failedStageId, current_run_id: "run_terminal_error", updated_at: now });
  const afterFailure = await (await f.request("GET", `/api/tasks?projectId=${f.projectId}`)).json() as { tasks: Array<{ id: string; openStageRun?: boolean }> };
  expect(afterFailure.tasks.find((task) => task.id === failed.id)?.openStageRun).toBeUndefined();
  f.session.agents = [agent({ id: "free-after-fail", cwd: "/after" })];
  expect((await f.attach(failed.id, { connectionId: f.connectionId, agentId: "free-after-fail", stageId: failedStageId })).status).toBe(201);

  const queuedNoRun = await f.task(local.id, "无运行占位");
  bindTaskSnapshot(f.store, queuedNoRun.id, local.id);
  f.store.tasks.updateTask(queuedNoRun.id, { workflow_state: "waiting_slot", status: "in_progress", updated_at: now });
  f.session.agents = [agent({ id: "free-queue-norun", cwd: "/after" })];
  expect((await f.attach(queuedNoRun.id, { connectionId: f.connectionId, agentId: "free-queue-norun" })).status).toBe(201);

  const english = await f.app.request(`http://localhost/api/tasks/${moved.id}/attach-session`, authed(f.auth, {
    method: "POST",
    headers: { [FOLIO_LANGUAGE_HEADER]: "en" },
    body: JSON.stringify({ connectionId: f.connectionId, agentId: "free-late", stageId: 1 }),
  }));
  expect(english.status).toBe(400);
  expect((await english.json()).error.message).toBe("Stage must be a string.");
});

it("returns a clear conflict when the target stage disappears during verification", async () => {
  const f = await setup();
  const template = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt" }]);
  const existing = await f.task(template.id, "阶段消失");
  bindTaskSnapshot(f.store, existing.id, template.id);
  const target = f.store.workflow.listTaskStages(existing.id)[0]!;
  f.session.agents = [agent({ id: "free-gone" })];
  const release = holdRefresh(f.session, "free-gone");
  const gone = f.attach(existing.id, { connectionId: f.connectionId, agentId: "free-gone", stageId: target.id });
  await vi.waitFor(() => expect(release.entered).toBe(true));
  f.store.db.prepare("DELETE FROM task_stages WHERE task_id = ?").run(existing.id);
  release.done();
  const missing = await gone;
  expect(missing.status).toBe(409);
  expect((await missing.json()).error.code).toBe("workflow_busy");
  expect(f.session.sends).toEqual([]);
  expect(f.session.creates).toEqual([]);
});

it("keeps a newer template preference when the request omitted a template", async () => {
  const f = await setup();
  const older = await f.template([{ name: "旧首阶段", kind: "agent", provider: "codex/gpt" }]);
  const newer = await f.template([{ name: "新首阶段", kind: "agent", provider: "codex/gpt" }]);
  const created = await f.task(older.id, "偏好会变");
  f.session.agents = [agent({ id: "free-pref" })];
  const release = holdRefresh(f.session, "free-pref");
  const pending = f.attach(created.id, { connectionId: f.connectionId, agentId: "free-pref" });
  await vi.waitFor(() => expect(release.entered).toBe(true));
  expect((await f.request("PATCH", `/api/tasks/${created.id}`, { templateId: newer.id })).status).toBe(200);
  release.done();
  const response = await pending;
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("workflow_busy");
  expect(f.store.tasks.getTask(created.id)?.template_id).toBe(newer.id);
  expect(f.store.workflow.taskHasStages(created.id)).toBe(false);
  expect(f.session.sends).toEqual([]);
  expect(f.session.creates).toEqual([]);

  const projectTask = await f.task(null, "跟项目默认");
  expect((await f.request("PATCH", `/api/projects/${f.projectId}`, { defaultTemplateId: older.id })).status).toBe(200);
  f.session.agents = [agent({ id: "free-default" })];
  const releaseDefault = holdRefresh(f.session, "free-default");
  const defaultPending = f.attach(projectTask.id, { connectionId: f.connectionId, agentId: "free-default" });
  await vi.waitFor(() => expect(releaseDefault.entered).toBe(true));
  expect((await f.request("PATCH", `/api/projects/${f.projectId}`, { defaultTemplateId: newer.id })).status).toBe(200);
  releaseDefault.done();
  const defaultResponse = await defaultPending;
  expect(defaultResponse.status).toBe(409);
  expect(f.store.tasks.getTask(projectTask.id)?.template_id).toBeNull();
  expect(f.store.workflow.taskHasStages(projectTask.id)).toBe(false);

  f.session.agents = [agent({ id: "free-explicit" })];
  const releaseExplicit = holdRefresh(f.session, "free-explicit");
  const explicit = f.attach(created.id, { connectionId: f.connectionId, agentId: "free-explicit", templateId: older.id });
  await vi.waitFor(() => expect(releaseExplicit.entered).toBe(true));
  expect((await f.request("PATCH", `/api/tasks/${created.id}`, { templateId: newer.id })).status).toBe(200);
  releaseExplicit.done();
  expect((await explicit).status).toBe(201);
  expect(f.store.workflow.listTaskStages(created.id).map((stage) => stage.name)).toEqual(["旧首阶段"]);

  const reordered = await f.template([{ name: "原首阶段", kind: "agent", provider: "codex/gpt" }, { name: "后阶段", kind: "agent", provider: "codex/gpt" }]);
  const reorderTask = await f.task(reordered.id, "重排测试");
  f.session.agents = [agent({ id: "free-reorder" })];
  const releaseReorder = holdRefresh(f.session, "free-reorder");
  const reorderPending = f.attach(reorderTask.id, { connectionId: f.connectionId, agentId: "free-reorder", templateId: reordered.id, templateStageId: reordered.stages[0]!.id });
  await vi.waitFor(() => expect(releaseReorder.entered).toBe(true));
  expect((await f.request("PATCH", `/api/templates/${reordered.id}`, {
    stages: [
      { id: reordered.stages[1]!.id, name: "后阶段", kind: "agent", provider: "codex/gpt" },
      { id: reordered.stages[0]!.id, name: "原首阶段", kind: "agent", provider: "codex/gpt" },
    ],
  })).status).toBe(200);
  releaseReorder.done();
  const reorderResponse = await reorderPending;
  expect(reorderResponse.status).toBe(409);
  expect((await reorderResponse.json()).error.code).toBe("workflow_busy");
  expect(f.store.workflow.taskHasStages(reorderTask.id)).toBe(false);
});

it("freezes an idle worktree choice and rejects an override after the workflow starts", async () => {
  const f = await setup();
  const isolated = await f.template([{ name: "开发", kind: "agent", provider: "codex/gpt", isolateWorkspace: true }]);
  const created = await f.task(isolated.id, "关 worktree");
  f.session.agents = [agent({ id: "free-local", cwd: "/repo", workspaceId: null })];
  const off = await f.attach(created.id, {
    connectionId: f.connectionId, agentId: "free-local", templateId: isolated.id,
    worktreeEnabled: false, worktreeBase: "feature",
  });
  expect(off.status).toBe(201);
  expect(f.store.tasks.getTask(created.id)).toMatchObject({ worktree_enabled: 0, worktree_base: "feature" });
  expect((await f.request("PATCH", `/api/projects/${f.projectId}`, { worktreeEnabled: true })).status).toBe(200);
  expect(f.store.tasks.getTask(created.id)?.worktree_enabled).toBe(0);

  const missed = await f.task(isolated.id, "目录不符");
  f.session.agents = [agent({ id: "free-miss", cwd: "/other", workspaceId: null })];
  const mismatch = await f.attach(missed.id, {
    connectionId: f.connectionId, agentId: "free-miss", templateId: isolated.id, worktreeEnabled: false,
  });
  expect(mismatch.status).toBe(409);
  expect((await mismatch.json()).error.code).toBe("workspace_mismatch");
  expect(f.store.workflow.taskHasStages(missed.id)).toBe(false);
  expect(f.store.tasks.getTask(missed.id)?.worktree_enabled).toBeNull();

  const started = await f.task(isolated.id, "已启动");
  f.store.tasks.updateTask(started.id, { workflow_state: "waiting_slot", updated_at: new Date().toISOString() });
  f.session.agents = [agent({ id: "free-locked" })];
  const locked = await f.attach(started.id, {
    connectionId: f.connectionId, agentId: "free-locked", templateId: isolated.id, worktreeEnabled: true,
  });
  expect(locked.status).toBe(409);
  expect((await locked.json()).error.code).toBe("already_bound");
  expect(f.store.workflow.taskHasStages(started.id)).toBe(false);
  expect(f.store.tasks.getTask(started.id)?.worktree_enabled).toBeNull();
  expect(f.session.creates).toEqual([]);
  expect(f.session.sends).toEqual([]);
});

function holdRefresh(session: { refreshAgent: (id: string) => Promise<unknown> }, agentId: string): { entered: boolean; done: () => void } {
  const state = { entered: false, done: () => undefined as void };
  const { promise, resolve } = Promise.withResolvers<void>();
  const refresh = session.refreshAgent.bind(session);
  session.refreshAgent = async (id: string) => {
    if (id === agentId) {
      state.entered = true;
      await promise;
    }
    return refresh(id);
  };
  state.done = resolve;
  return state;
}
