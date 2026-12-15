import type { OpenedFolio } from "../server/open.js";
import { newId } from "../server/crypto.js";
import { authed, catalogConnectionFor, sampleAgent } from "./helpers.js";

export type TaskDetailFixture = { id: string; title: string };
export type StartedTaskDetailFixture = TaskDetailFixture & { runId: string; stageId: string };

export async function seedFinalAgentHandoff(desk: OpenedFolio, auth: { cookie: string; csrf: string }, injectFolioMcp = true) {
  async function post<T>(pathname: string, body: object): Promise<T> {
    const response = await desk.app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
    if (!response.ok) throw new Error(`Fixture ${pathname}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  }
  const connectionId = catalogConnectionFor(desk.store);
  desk.store.connections.updateConnection(connectionId, { inject_folio_mcp: injectFolioMcp ? 1 : 0, updated_at: new Date().toISOString() });
  await post(`/api/connections/${connectionId}/watch`, {});
  const { project } = await post<{ project: { id: string } }>("/api/projects", {
    name: "末段接手验证", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  const { template } = await post<{ template: { id: string } }>("/api/templates", {
    name: "人工验收后自动收尾", catalogConnectionId: connectionId,
    stages: [
      { position: 0, kind: "human_only", name: "人工试用验收", autoAdvance: false },
      { position: 1, kind: "agent", name: "内容归档与复盘", autoAdvance: true,
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] },
    ],
  });
  const { task } = await post<{ task: TaskDetailFixture }>("/api/tasks", {
    title: "人工试用后归档", projectId: project.id, templateId: template.id,
  });
  await post(`/api/tasks/${task.id}/start`, {});
  const row = desk.store.tasks.getTask(task.id);
  const finalStageId = desk.store.workflow.listTaskStages(task.id)[1]?.id;
  if (!row?.current_run_id || !row.current_stage_id || !finalStageId) throw new Error("Missing handoff stages");
  return { ...task, stageId: row.current_stage_id, runId: row.current_run_id, finalStageId, connectionId };
}

export async function seedNonFinalAwaitingDelivery(desk: OpenedFolio, auth: { cookie: string; csrf: string }, injectFolioMcp: boolean) {
  async function post<T>(pathname: string, body: object): Promise<T> {
    const response = await desk.app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
    if (!response.ok) throw new Error(`Fixture ${pathname}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  }
  const connectionId = catalogConnectionFor(desk.store);
  desk.store.connections.updateConnection(connectionId, { inject_folio_mcp: injectFolioMcp ? 1 : 0, updated_at: new Date().toISOString() });
  await post(`/api/connections/${connectionId}/watch`, {});
  const { project } = await post<{ project: { id: string } }>("/api/projects", {
    name: "非末段待补交付", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  const { template } = await post<{ template: { id: string } }>("/api/templates", {
    name: "开发后仍有人工验收", catalogConnectionId: connectionId,
    stages: [
      { position: 0, kind: "agent", name: "开发实现", autoAdvance: true,
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] },
      { position: 1, kind: "human_only", name: "人工试用验收", autoAdvance: false },
    ],
  });
  const { task } = await post<{ task: TaskDetailFixture }>("/api/tasks", {
    title: injectFolioMcp ? "注入开着的非末段" : "注入关着的非末段", projectId: project.id, templateId: template.id,
  });
  await post(`/api/tasks/${task.id}/start`, {});
  await desk.bridge.unwatch(connectionId);
  const row = desk.store.tasks.getTask(task.id);
  if (!row?.current_run_id || !row.current_stage_id) throw new Error("Missing non-final stage");
  const stateAt = new Date().toISOString();
  desk.store.runs.updateStageRun(row.current_run_id, { status: "awaiting_delivery", error: null, finished_at: null, updated_at: stateAt });
  desk.store.tasks.updateTask(task.id, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: stateAt });
  return { ...task, stageId: row.current_stage_id, runId: row.current_run_id, connectionId };
}

export async function seedFinalManualAwaitingDelivery(desk: OpenedFolio, auth: { cookie: string; csrf: string }, injectFolioMcp: boolean) {
  async function post<T>(pathname: string, body: object): Promise<T> {
    const response = await desk.app.request(`http://localhost${pathname}`, authed(auth, { method: "POST", body: JSON.stringify(body) }));
    if (!response.ok) throw new Error(`Fixture ${pathname}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  }
  const connectionId = catalogConnectionFor(desk.store);
  desk.store.connections.updateConnection(connectionId, { inject_folio_mcp: injectFolioMcp ? 1 : 0, updated_at: new Date().toISOString() });
  await post(`/api/connections/${connectionId}/watch`, {});
  const { project } = await post<{ project: { id: string } }>("/api/projects", {
    name: "末段人工验收", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  const { template } = await post<{ template: { id: string } }>("/api/templates", {
    name: "人工前置后手动收尾", catalogConnectionId: connectionId,
    stages: [
      { position: 0, kind: "human_only", name: "人工试用验收", autoAdvance: false },
      { position: 1, kind: "agent", name: "内容归档与复盘", autoAdvance: false,
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] },
    ],
  });
  const { task } = await post<{ task: TaskDetailFixture }>("/api/tasks", {
    title: injectFolioMcp ? "注入开着的手动末段" : "注入关着的手动末段", projectId: project.id, templateId: template.id,
  });
  await post(`/api/tasks/${task.id}/start`, {});
  const opened = desk.store.tasks.getTask(task.id);
  if (!opened?.current_run_id || !opened.current_stage_id) throw new Error("Missing opening stage");
  await post(`/api/tasks/${task.id}/stages/${opened.current_stage_id}/approve`, { expectedRunId: opened.current_run_id, summary: "" });
  await desk.bridge.unwatch(connectionId);
  const row = desk.store.tasks.getTask(task.id);
  if (!row?.current_run_id || !row.current_stage_id || row.current_stage_id === opened.current_stage_id) throw new Error("Missing final manual stage");
  const stateAt = new Date().toISOString();
  desk.store.runs.updateStageRun(row.current_run_id, { status: "awaiting_delivery", error: null, finished_at: null, updated_at: stateAt });
  desk.store.tasks.updateTask(task.id, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: stateAt });
  return { ...task, stageId: row.current_stage_id, runId: row.current_run_id, connectionId };
}

export type TaskDetailFixtures = {
  plain: TaskDetailFixture;
  plainBacklog: TaskDetailFixture;
  human: StartedTaskDetailFixture;
  agent: StartedTaskDetailFixture;
  historical: StartedTaskDetailFixture;
  blocked: StartedTaskDetailFixture;
  failed: StartedTaskDetailFixture;
  idle: TaskDetailFixture;
  middle: StartedTaskDetailFixture;
  auto: StartedTaskDetailFixture;
  delay: StartedTaskDetailFixture;
  waitingDependencies: TaskDetailFixture;
  waitingSlot: TaskDetailFixture;
  permission: StartedTaskDetailFixture;
  mixed: TaskDetailFixture;
  unreachable: StartedTaskDetailFixture;
  unreconciled: StartedTaskDetailFixture;
  timedWait: StartedTaskDetailFixture;
  awaitingDelivery: StartedTaskDetailFixture;
  executionError: StartedTaskDetailFixture;
  parked: StartedTaskDetailFixture;
};

export async function seedTaskDetail(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<TaskDetailFixtures> {
  async function create<T>(pathname: string, body: object): Promise<T> {
    const response = await desk.app.request(`http://localhost${pathname}`, authed(auth, {
      method: "POST", body: JSON.stringify(body),
    }));
    if (!response.ok) throw new Error(`Fixture ${pathname}: ${response.status} ${await response.text()}`);
    return await response.json() as T;
  }

  const connectionId = catalogConnectionFor(desk.store);
  await create(`/api/connections/${connectionId}/watch`, {});
  const { project } = await create<{ project: { id: string } }>("/api/projects", {
    name: "详情回归", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  async function task(title: string, templateId?: string, status?: "awaiting_review", extra: Record<string, unknown> = {}): Promise<TaskDetailFixture> {
    const { task: { id } } = await create<{ task: { id: string } }>("/api/tasks", { title, projectId: project.id, templateId, status, ...extra });
    return { id, title };
  }
  async function template(name: string, stages: object[]) {
    const { template: { id } } = await create<{ template: { id: string } }>("/api/templates", {
      name, catalogConnectionId: connectionId, stages: stages.map((stage, position) => ({ ...stage, position })),
    });
    return id;
  }
  async function start(title: string, templateId: string, extra?: Record<string, unknown>): Promise<StartedTaskDetailFixture> {
    const item = await task(title, templateId, undefined, extra);
    await create(`/api/tasks/${item.id}/start`, {});
    const row = desk.store.tasks.getTask(item.id);
    if (!row?.current_run_id || !row.current_stage_id) throw new Error(`Missing active stage: ${title}`);
    return { ...item, runId: row.current_run_id, stageId: row.current_stage_id };
  }
  async function deliver(title: string, templateId: string): Promise<StartedTaskDetailFixture> {
    const item = await start(title, templateId);
    await desk.engine.deliverStage(item.id, item.runId, { kind: "agent", name: "归档代理", stageRunId: item.runId }, { summary: "归档已交付" });
    return item;
  }
  async function comment(taskId: string, body: string) {
    await create(`/api/tasks/${taskId}/comments`, { body });
  }

  const humanStage = { kind: "human_only", name: "人工验收", autoAdvance: false };
  const agentStage = {
    kind: "agent", name: "归档", promptTemplate: "归档",
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
  };
  const manual = await template("人工末段", [humanStage]);
  const gated = await template("代理末段待验收", [{ ...agentStage, autoAdvance: false }]);
  const automatic = await template("代理末段自动结单", [{ ...agentStage, autoAdvance: true }]);
  const multi = await template("非末段人工通过", [humanStage, { ...humanStage, name: "收尾" }]);
  const timer = await template("末段定时结单", [{ kind: "delay", name: "等待", autoAdvance: true, delaySeconds: 60 }]);

  const plain = await task("无流程待验收", undefined, "awaiting_review");
  const plainBacklog = await task("无流程待办");
  const mixed = await start("混合语言 Mixed-language タイトル", gated, {
    description: "说明 Description：切换前后逐字一致。原文のまま。",
    nextAction: "下一步 Next step: 打开属性并对比。確認する。",
    acceptanceCriteria: "验收 Acceptance：草稿不丢失。下書き。",
    ownerName: "负责人 Owner 担当",
  });
  await desk.engine.deliverStage(mixed.id, mixed.runId, { kind: "agent", name: "归档 Agent", stageRunId: mixed.runId }, { summary: "交付 Delivery：検証済み" });
  await create(`/api/tasks/${mixed.id}/stages/${mixed.stageId}/reject`, { expectedRunId: mixed.runId, reason: "打回 Send back：再確認" });
  const human = await start("末段人工待完成", manual);
  const agent = await deliver("末段代理待验收", gated);
  const historical = await deliver("末段代理待验收（进行中）", gated);
  desk.store.tasks.updateTask(historical.id, { status: "in_progress", updated_at: new Date().toISOString() });
  const blocked = await deliver("末段代理已受阻", gated);
  desk.store.tasks.updateTask(blocked.id, { status: "blocked", updated_at: new Date().toISOString() });
  const failed = await start("末段代理已失败", gated);
  const failedAt = new Date().toISOString();
  desk.store.runs.updateStageRun(failed.runId, { status: "error", error: "启动失败", finished_at: failedAt, updated_at: failedAt });
  desk.store.tasks.updateTask(failed.id, { workflow_state: "failed", status: "blocked", updated_at: failedAt });
  const idle = await task("流程未启动", manual);
  const middle = await start("中间人工阶段", multi);
  const auto = await deliver("末段代理自动结单", automatic);
  const delay = await start("末段定时自动结单", timer);
  await desk.engine.processDueTimers(new Date(Date.now() + 120_000));
  const waitingDependencies = await task("等待前置任务", manual);
  const waitingSlot = await task("等待运行槽位", automatic);
  const permission = await start("末段代理权限待批", automatic);
  const agentId = desk.store.runs.getStageRun(permission.runId)?.paseo_agent_id;
  if (!agentId) throw new Error("Missing agent for the permission fixture");
  const observation = sampleAgent({
    id: agentId, status: "running",
    pendingPermissions: [{ id: "perm_detail", name: "shell", kind: "exec", title: "需要读夹具", description: null }],
  });

  const unreachable = await start("通信中断待恢复", gated);
  const unreconciled = await start("启动结果待对账", gated);
  const timedWait = await start("定时等待中", timer);
  const awaitingDelivery = await start("代理停下待补交付", gated);
  const executionError = await start("执行报错 Execution error 待处理", gated, { description: "说明 Description：切换前后逐字一致。" });
  const parked = await start("自动打回触顶挂起", gated);

  // Quiesce the fake directory before shaping the snapshots. In-flight observations
  // would otherwise overwrite the awaiting-delivery and startup fixtures.
  await desk.bridge.unwatch(connectionId);
  const stateAt = new Date().toISOString();
  desk.store.tasks.updateTask(waitingDependencies.id, { workflow_state: "waiting_dependencies", updated_at: stateAt });
  desk.store.tasks.updateTask(waitingSlot.id, { workflow_state: "waiting_slot", updated_at: stateAt });
  desk.store.runs.updateStageRun(permission.runId, { paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: stateAt });
  desk.store.tasks.updateTask(permission.id, { status: "in_progress", workflow_state: "running", updated_at: stateAt });
  desk.store.connections.replaceObservations(connectionId, [{
    connection_id: connectionId, agent_id: agentId, payload_json: JSON.stringify(observation), observed_at: stateAt,
  }]);
  desk.store.runs.updateStageRun(unreachable.runId, {
    status: "running", paseo_unreachable_at: stateAt, paseo_unreachable_reason: "transport closed (code 1006)", updated_at: stateAt,
  });
  desk.store.tasks.updateTask(unreachable.id, { status: "in_progress", workflow_state: "running", updated_at: stateAt });

  const unreconciledRun = desk.store.runs.getStageRun(unreconciled.runId);
  if (!unreconciledRun) throw new Error("Missing run for the unreconciled fixture");
  const spawnNonce = unreconciledRun.spawn_nonce ?? newId("spawn");
  desk.store.runs.updateStageRun(unreconciled.runId, {
    status: "starting", spawn_nonce: spawnNonce, unreconciled_nonce: spawnNonce, finished_at: null,
    paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: stateAt,
  });
  desk.store.tasks.updateTask(unreconciled.id, { status: "in_progress", workflow_state: "running", updated_at: stateAt });

  desk.store.db.prepare("UPDATE stage_runs SET wake_at = ? WHERE id = ?")
    .run(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), timedWait.runId);

  desk.store.runs.updateStageRun(awaitingDelivery.runId, {
    status: "awaiting_delivery", error: null, finished_at: null, updated_at: stateAt,
  });
  desk.store.tasks.updateTask(awaitingDelivery.id, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: stateAt });

  desk.store.runs.updateStageRun(executionError.runId, {
    status: "awaiting_delivery", error: "Paseo 返回 502：upstream exploded", updated_at: stateAt,
  });
  desk.store.tasks.updateTask(executionError.id, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: stateAt });

  desk.store.runs.updateStageRun(parked.runId, { status: "waiting_human", auto_reject_parked: 1, updated_at: stateAt });
  desk.store.db.prepare("UPDATE tasks SET auto_reject_count = max_rejects WHERE id = ?").run(parked.id);
  desk.store.tasks.updateTask(parked.id, { status: "awaiting_review", workflow_state: "waiting_human", updated_at: stateAt });

  await comment(mixed.id, "**评论 Comment**：切换语言后逐字不变。コメント ✅");
  await comment(executionError.id, "打回原因 Reject reason：保留原文 100%");

  return {
    plain, plainBacklog, human, agent, historical, blocked, failed, idle, middle, auto, delay, waitingDependencies, waitingSlot, permission,
    mixed, unreachable, unreconciled, timedWait, awaitingDelivery, executionError, parked,
  };
}
