import type { OpenedDesk } from "../server/open.js";
import { authed, catalogConnectionFor, sampleAgent } from "./helpers.js";

export async function seedTaskDetail(desk: OpenedDesk, auth: { cookie: string; csrf: string }) {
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
  async function task(title: string, templateId?: string, status?: "awaiting_review") {
    const { task: { id } } = await create<{ task: { id: string } }>("/api/tasks", { title, projectId: project.id, templateId, status });
    return { id, title };
  }
  async function template(name: string, stages: object[]) {
    const { template: { id } } = await create<{ template: { id: string } }>("/api/templates", {
      name, catalogConnectionId: connectionId, stages: stages.map((stage, position) => ({ ...stage, position })),
    });
    return id;
  }
  async function start(title: string, templateId: string) {
    const item = await task(title, templateId);
    await create(`/api/tasks/${item.id}/start`, {});
    const row = desk.store.getTask(item.id);
    if (!row?.current_run_id || !row.current_stage_id) throw new Error(`Missing active stage: ${title}`);
    return { ...item, runId: row.current_run_id, stageId: row.current_stage_id };
  }
  async function deliver(title: string, templateId: string) {
    const item = await start(title, templateId);
    await desk.engine.deliverStage(item.id, item.runId, { kind: "agent", name: "归档代理", stageRunId: item.runId }, { summary: "归档已交付" });
    return item;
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
  const human = await start("末段人工待完成", manual);
  const agent = await deliver("末段代理待验收", gated);
  const historical = await deliver("末段代理待验收（进行中）", gated);
  desk.store.updateTask(historical.id, { status: "in_progress", updated_at: new Date().toISOString() });
  const blocked = await deliver("末段代理已受阻", gated);
  desk.store.updateTask(blocked.id, { status: "blocked", updated_at: new Date().toISOString() });
  const failed = await start("末段代理已失败", gated);
  const failedAt = new Date().toISOString();
  desk.store.updateStageRun(failed.runId, { status: "error", error: "启动失败", finished_at: failedAt, updated_at: failedAt });
  desk.store.updateTask(failed.id, { workflow_state: "failed", status: "blocked", updated_at: failedAt });
  const idle = await task("流程未启动", manual);
  const middle = await start("中间人工阶段", multi);
  const auto = await deliver("末段代理自动结单", automatic);
  const delay = await start("末段定时自动结单", timer);
  await desk.engine.processDueTimers(new Date(Date.now() + 120_000));
  const waitingDependencies = await task("等待前置任务", manual);
  const waitingSlot = await task("等待运行槽位", automatic);
  const permission = await start("末段代理权限待批", automatic);
  const observedAt = new Date().toISOString();
  desk.store.updateTask(waitingDependencies.id, { workflow_state: "waiting_dependencies", updated_at: observedAt });
  desk.store.updateTask(waitingSlot.id, { workflow_state: "waiting_slot", updated_at: observedAt });
  const agentId = desk.store.getStageRun(permission.runId)?.paseo_agent_id;
  if (!agentId) throw new Error("Missing agent for the permission fixture");
  const observation = sampleAgent({
    id: agentId, status: "running",
    pendingPermissions: [{ id: "perm_detail", name: "shell", kind: "exec", title: "需要读夹具", description: null }],
  });
  desk.store.replaceObservations(connectionId, [{
    connection_id: connectionId, agent_id: agentId, payload_json: JSON.stringify(observation), observed_at: observedAt,
  }]);

  // Preview the seeded states without connecting to a real Paseo when production starts.
  desk.store.updateConnection(connectionId, { watch_enabled: 0, updated_at: observedAt });
  return { plain, plainBacklog, human, agent, historical, blocked, failed, idle, middle, auto, delay, waitingDependencies, waitingSlot, permission };
}
