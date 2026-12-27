import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login, sampleAgent, setProjectConcurrencyPool, upsertResourcePool } from "./helpers.js";

const opened: Array<{ root: string; desk: OpenedFolio }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) {
    const item = opened.pop()!;
    await item.desk.close().catch(() => undefined);
    await cleanup(item.root).catch(() => undefined);
  }
});

const MODEL = { provider: "codex/gpt-5", modeId: "auto", thinkingOptionId: null };

async function boot(policy: "continue_current" | "earlier_first" = "continue_current") {
  const root = await mkdtemp(path.join(tmpdir(), "folio-defer-wake-"));
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_defer";
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 50, timerPollMs: 0 },
  );
  opened.push({ root, desk });
  const auth = await login(desk.app, fixturePassphrase(desk.store));

  const connRes = await desk.app.request("http://localhost/api/connections", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "主宿主机", url: "ws://127.0.0.1:18001/ws" }),
  }));
  const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
  await desk.app.request(`http://localhost/api/connections/${connectionId}/watch`, authed(auth, { method: "POST", body: "{}" }));
  session.agents = [sampleAgent({ id: "agt_seed", status: "idle" })];

  const schedRes = await desk.app.request("http://localhost/api/settings/scheduling", authed(auth, {
    method: "PATCH",
    body: JSON.stringify({ version: 0, schedulingPolicy: policy }),
  }));
  expect(schedRes.status).toBe(200);

  const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "admin" }),
  }));
  expect(tokenRes.status).toBe(201);
  const adminToken = ((await tokenRes.json()) as { secret: string }).secret;

  return { desk, auth, session, connectionId, adminToken };
}

function adminReq(desk: OpenedFolio, token: string, method: string, urlPath: string, body?: unknown) {
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function createProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, name: string, maxConcurrency = 0) {
  const res = await desk.app.request("http://localhost/api/projects", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name, defaultConnectionId: connectionId, defaultCwd: "/work/repo" }),
  }));
  expect(res.status).toBe(201);
  const projectId = ((await res.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function createTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, name: string, stages: Array<Record<string, unknown>>) {
  const res = await desk.app.request("http://localhost/api/templates", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name, catalogConnectionId: connectionId, stages }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { template: { id: string } }).template.id;
}

async function createTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string,
  createdAt?: string,
) {
  const res = await desk.app.request("http://localhost/api/tasks", authed(auth, {
    method: "POST",
    body: JSON.stringify({ projectId, title, templateId }),
  }));
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { task: { id: string } }).task.id;
  if (createdAt) desk.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(createdAt, createdAt, id);
  return id;
}

async function startTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const res = await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }));
  expect(res.status).toBe(200);
}

async function linkTasks(desk: OpenedFolio, auth: { cookie: string; csrf: string }, sourceId: string, targetId: string, unlockStageId?: string | null) {
  const res = await desk.app.request(`http://localhost/api/tasks/${sourceId}/links`, authed(auth, {
    method: "POST",
    body: JSON.stringify({ targetTaskId: targetId, relation: "blocks", ...(unlockStageId !== undefined ? { unlockStageId } : {}) }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { link: { id: string } }).link.id;
}

async function drainMicrotasks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

function agentStage(name: string, extra?: Record<string, unknown>) {
  return { name, kind: "agent", autoAdvance: true, modelCandidates: [MODEL], ...extra };
}

describe("deferred remote wakeups on links, delete, and close", () => {
  it("returns 200 immediately with launching lock held on human and admin link DELETE/PATCH while createGate is held", async () => {
    const fx = await boot();
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "LinkProj");
    const twoStageTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "两段", [
      { name: "人工确认", kind: "human_only", autoAdvance: true },
      agentStage("实现"),
    ]);
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("实现")]);

    const up = await createTask(fx.desk, fx.auth, projectId, "上游", twoStageTpl);
    await startTask(fx.desk, fx.auth, up);
    const upStage0 = fx.desk.store.workflow.listTaskStages(up)[0]!;
    const upRun0 = fx.desk.store.tasks.getTask(up)!.current_run_id!;
    const approveRes = await fx.desk.app.request(`http://localhost/api/tasks/${up}/stages/${upStage0.id}/approve`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: upRun0, summary: "stage 0 done" }),
    }));
    expect(approveRes.status).toBe(200);

    // 1. Human DELETE link
    const d1 = await createTask(fx.desk, fx.auth, projectId, "下游1", singleTpl);
    const l1 = await linkTasks(fx.desk, fx.auth, up, d1);
    await startTask(fx.desk, fx.auth, d1);
    expect(fx.desk.store.tasks.getTask(d1)?.workflow_state).toBe("waiting_dependencies");

    const gate1 = Promise.withResolvers<void>();
    fx.session.createGate = gate1.promise;
    const delHuman = await fx.desk.app.request(`http://localhost/api/tasks/${up}/links/${l1}`, authed(fx.auth, { method: "DELETE" }));
    expect(delHuman.status).toBe(200);
    const d1After = fx.desk.store.tasks.getTask(d1)!;
    expect(d1After.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(d1After.current_run_id!)).toBe(true);
    const rej1 = await fx.desk.app.request(`http://localhost/api/tasks/${d1}/stages/${d1After.current_stage_id}/reject`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: d1After.current_run_id, reason: "并发打回" }),
    }));
    expect(rej1.status).toBe(409);
    expect(((await rej1.json()) as { error: { code: string } }).error.code).toBe("already_starting");
    gate1.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(d1After.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // 2. Human PATCH link (change unlockStageId to delivered stage 0)
    const d2 = await createTask(fx.desk, fx.auth, projectId, "下游2", singleTpl);
    const l2 = await linkTasks(fx.desk, fx.auth, up, d2);
    await startTask(fx.desk, fx.auth, d2);
    const gate2 = Promise.withResolvers<void>();
    fx.session.createGate = gate2.promise;
    const patchHuman = await fx.desk.app.request(`http://localhost/api/tasks/${up}/links/${l2}`, authed(fx.auth, {
      method: "PATCH",
      body: JSON.stringify({ unlockStageId: upStage0.id }),
    }));
    expect(patchHuman.status).toBe(200);
    const d2After = fx.desk.store.tasks.getTask(d2)!;
    expect(d2After.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(d2After.current_run_id!)).toBe(true);
    gate2.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(d2After.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // 3. Admin DELETE & PATCH link
    const d3 = await createTask(fx.desk, fx.auth, projectId, "下游3", singleTpl);
    const l3 = await linkTasks(fx.desk, fx.auth, up, d3);
    await startTask(fx.desk, fx.auth, d3);
    const gate3 = Promise.withResolvers<void>();
    fx.session.createGate = gate3.promise;
    const delAdmin = await adminReq(fx.desk, fx.adminToken, "DELETE", `/api/agent/v1/tasks/${up}/links/${l3}`);
    expect(delAdmin.status).toBe(200);
    const d3After = fx.desk.store.tasks.getTask(d3)!;
    expect(d3After.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(d3After.current_run_id!)).toBe(true);
    gate3.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(d3After.current_run_id!)?.paseo_agent_id).toBeTruthy();

    const d4 = await createTask(fx.desk, fx.auth, projectId, "下游4", singleTpl);
    const l4 = await linkTasks(fx.desk, fx.auth, up, d4);
    await startTask(fx.desk, fx.auth, d4);
    const gate4 = Promise.withResolvers<void>();
    fx.session.createGate = gate4.promise;
    const patchAdmin = await adminReq(fx.desk, fx.adminToken, "PATCH", `/api/agent/v1/tasks/${up}/links/${l4}`, {
      relation: "blocks",
      unlockStageId: upStage0.id,
    });
    expect(patchAdmin.status).toBe(200);
    const d4After = fx.desk.store.tasks.getTask(d4)!;
    expect(d4After.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(d4After.current_run_id!)).toBe(true);
    gate4.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(d4After.current_run_id!)?.paseo_agent_id).toBeTruthy();
  });

  it("returns 200 immediately on deleteTask, deleteProject, and closeTask (stage wait wake) while createGate is held", async () => {
    const fx = await boot();
    const srcProj = await createProject(fx.desk, fx.auth, fx.connectionId, "SrcProj", 1);
    const dstProj = await createProject(fx.desk, fx.auth, fx.connectionId, "DstProj", 0);
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("实现")]);

    // deleteTask wakes dependent AND drains waiting_slot
    const blocker = await createTask(fx.desk, fx.auth, srcProj, "占用并阻塞", singleTpl);
    const queued = await createTask(fx.desk, fx.auth, srcProj, "排队", singleTpl);
    const dep = await createTask(fx.desk, fx.auth, dstProj, "跨项下游", singleTpl);
    await linkTasks(fx.desk, fx.auth, blocker, dep);
    await startTask(fx.desk, fx.auth, blocker);
    await startTask(fx.desk, fx.auth, queued);
    await startTask(fx.desk, fx.auth, dep);
    expect(fx.desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(dep)?.workflow_state).toBe("waiting_dependencies");

    const gate1 = Promise.withResolvers<void>();
    fx.session.createGate = gate1.promise;
    const delTaskRes = await fx.desk.app.request(`http://localhost/api/tasks/${blocker}`, authed(fx.auth, { method: "DELETE" }));
    expect(delTaskRes.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(dep)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(queued)?.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(dep)!.current_run_id!)).toBe(true);
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(queued)!.current_run_id!)).toBe(true);
    gate1.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(dep)!.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // deleteProject wakes cross-project dependent immediately
    const doomedProj = await createProject(fx.desk, fx.auth, fx.connectionId, "Doomed");
    const upInDoomed = await createTask(fx.desk, fx.auth, doomedProj, "将被删项目任务", singleTpl);
    const depFromDoomed = await createTask(fx.desk, fx.auth, dstProj, "下游等待删项目", singleTpl);
    await linkTasks(fx.desk, fx.auth, upInDoomed, depFromDoomed);
    await startTask(fx.desk, fx.auth, depFromDoomed);
    const gate2 = Promise.withResolvers<void>();
    fx.session.createGate = gate2.promise;
    const delProjRes = await fx.desk.app.request(`http://localhost/api/projects/${doomedProj}`, authed(fx.auth, { method: "DELETE" }));
    expect(delProjRes.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(depFromDoomed)?.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(depFromDoomed)!.current_run_id!)).toBe(true);
    gate2.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(depFromDoomed)!.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // deleteProject (Admin) wakes cross-project dependent immediately
    const doomedAdminProj = await createProject(fx.desk, fx.auth, fx.connectionId, "DoomedAdmin");
    const upInDoomedAdmin = await createTask(fx.desk, fx.auth, doomedAdminProj, "Admin删项目任务", singleTpl);
    const depFromDoomedAdmin = await createTask(fx.desk, fx.auth, dstProj, "下游等待Admin删项目", singleTpl);
    await linkTasks(fx.desk, fx.auth, upInDoomedAdmin, depFromDoomedAdmin);
    await startTask(fx.desk, fx.auth, depFromDoomedAdmin);
    const gate2b = Promise.withResolvers<void>();
    fx.session.createGate = gate2b.promise;
    const delProjAdmin = await adminReq(fx.desk, fx.adminToken, "DELETE", `/api/agent/v1/projects/${doomedAdminProj}`);
    expect(delProjAdmin.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(depFromDoomedAdmin)?.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(depFromDoomedAdmin)!.current_run_id!)).toBe(true);
    gate2b.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(depFromDoomedAdmin)!.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // deleteTask (Admin) wakes dependent immediately
    const blockerAdmin = await createTask(fx.desk, fx.auth, dstProj, "Admin删任务", singleTpl);
    const depAdmin = await createTask(fx.desk, fx.auth, dstProj, "Admin删任务下游", singleTpl);
    await linkTasks(fx.desk, fx.auth, blockerAdmin, depAdmin);
    await startTask(fx.desk, fx.auth, depAdmin);
    const gate2c = Promise.withResolvers<void>();
    fx.session.createGate = gate2c.promise;
    const delTaskAdmin = await adminReq(fx.desk, fx.adminToken, "DELETE", `/api/agent/v1/tasks/${blockerAdmin}`);
    expect(delTaskAdmin.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(depAdmin)?.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(depAdmin)!.current_run_id!)).toBe(true);
    gate2c.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(depAdmin)!.current_run_id!)?.paseo_agent_id).toBeTruthy();

    // closeTask triggers task.closed stage wait wake immediately
    const target = await createTask(fx.desk, fx.auth, dstProj, "将被关任务", singleTpl);
    const waiter = await createTask(fx.desk, fx.auth, dstProj, "等待关闭事件", singleTpl);
    await startTask(fx.desk, fx.auth, target);
    await startTask(fx.desk, fx.auth, waiter);
    const waiterRun = fx.desk.store.tasks.getTask(waiter)!.current_run_id!;
    await fx.desk.engine.declareStageWait(waiter, { kind: "agent", name: "admin", allowWorkflowAdmin: true }, {
      expectedRunId: waiterRun,
      reason: "等待目标任务关闭",
      conditions: [{ eventType: "task.closed", targetTaskId: target }],
    });
    expect(fx.desk.store.tasks.getTask(waiter)?.workflow_state).toBe("waiting_dependencies");

    const gate3 = Promise.withResolvers<void>();
    fx.session.createGate = gate3.promise;
    const closeRes = await fx.desk.app.request(`http://localhost/api/tasks/${target}/close`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: fx.desk.store.tasks.getTask(target)!.current_run_id, reason: "取消任务" }),
    }));
    expect(closeRes.status).toBe(200);
    const waiterAfter = fx.desk.store.tasks.getTask(waiter)!;
    expect(waiterAfter.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(waiterAfter.current_run_id!)).toBe(true);
    gate3.resolve();
    fx.session.createGate = null;
    await expect.poll(() => fx.desk.store.runs.getStageRun(waiterAfter.current_run_id!)?.paseo_agent_id).toBeTruthy();
  });

  it("synchronously marks paseo_unreachable and retains deferredToken when waking on an offline host", async () => {
    const fx = await boot();
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "OfflineProj");
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("实现")]);
    const up = await createTask(fx.desk, fx.auth, projectId, "上游", singleTpl);
    const down = await createTask(fx.desk, fx.auth, projectId, "下游", singleTpl);
    const linkId = await linkTasks(fx.desk, fx.auth, up, down);
    await startTask(fx.desk, fx.auth, down);

    await fx.desk.app.request(`http://localhost/api/connections/${fx.connectionId}/unwatch`, authed(fx.auth, { method: "POST", body: "{}" }));
    expect(fx.desk.bridge.isLive(fx.connectionId)).toBe(false);

    const res = await fx.desk.app.request(`http://localhost/api/tasks/${up}/links/${linkId}`, authed(fx.auth, { method: "DELETE" }));
    expect(res.status).toBe(200);
    const task = fx.desk.store.tasks.getTask(down)!;
    const run = fx.desk.store.runs.getStageRun(task.current_run_id!)!;
    expect(task.workflow_state).toBe("blocked");
    expect(run.paseo_unreachable_at).toBeTruthy();
    expect((fx.desk.engine as unknown as { deferredTokens: Map<string, string> }).deferredTokens.has(run.id)).toBe(true);
  });

  it("preserves earlier_first order when an older sibling enters an immediate delay before agent stage", async () => {
    const fx = await boot("earlier_first");
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "DelayOrder", 1);
    const delayAgentTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "即时延迟转代理", [
      { name: "即时等待", kind: "delay", delaySeconds: 1, autoAdvance: true },
      agentStage("执行"),
    ]);
    const directTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "直进代理", [agentStage("执行")]);

    const up = await createTask(fx.desk, fx.auth, projectId, "上游", directTpl);
    const older = await createTask(fx.desk, fx.auth, projectId, "更早延迟单", delayAgentTpl, "2020-01-01T00:00:00.000Z");
    const younger = await createTask(fx.desk, fx.auth, projectId, "较晚直进单", directTpl, "2020-01-02T00:00:00.000Z");
    // Deliberately link younger first.
    await linkTasks(fx.desk, fx.auth, up, younger);
    await linkTasks(fx.desk, fx.auth, up, older);
    await startTask(fx.desk, fx.auth, older);
    await startTask(fx.desk, fx.auth, younger);
    // Shift delay stage to be already due via wait_until in the past.
    const delayStage = fx.desk.store.workflow.listTaskStages(older)[0]!;
    fx.desk.store.db.prepare("UPDATE task_stages SET delay_seconds = NULL, wait_until = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(delayStage.id);

    const res = await fx.desk.app.request(`http://localhost/api/tasks/${up}`, authed(fx.auth, { method: "DELETE" }));
    expect(res.status).toBe(200);
    await expect.poll(() => fx.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");
    await drainMicrotasks();
    expect(fx.desk.store.tasks.getTask(younger)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(older)!.current_run_id!)?.kind).toBe("agent");
  });

  it("preserves earlier_first order for an immediate delay -> agent sibling on a shared stage resource pool", async () => {
    const fx = await boot("earlier_first");
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "BucketDelay", 0);
    const gpuPool = upsertResourcePool(fx.desk.store, { name: "gpu", scope: "per_project", capacity: 1, release: "stage" });
    const delayBucketTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "延迟共享桶", [
      { name: "即时等待", kind: "delay", delaySeconds: 1, autoAdvance: true },
      agentStage("执行", { resourceClaims: [{ poolId: gpuPool.id, cost: 1 }] }),
    ]);
    const directBucketTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "直进共享桶", [
      agentStage("执行", { resourceClaims: [{ poolId: gpuPool.id, cost: 1 }] }),
    ]);

    const up = await createTask(fx.desk, fx.auth, projectId, "上游", directBucketTpl);
    const older = await createTask(fx.desk, fx.auth, projectId, "更早桶延迟单", delayBucketTpl, "2020-01-01T00:00:00.000Z");
    const younger = await createTask(fx.desk, fx.auth, projectId, "较晚桶直进单", directBucketTpl, "2020-01-02T00:00:00.000Z");
    await linkTasks(fx.desk, fx.auth, up, younger);
    await linkTasks(fx.desk, fx.auth, up, older);
    await startTask(fx.desk, fx.auth, older);
    await startTask(fx.desk, fx.auth, younger);
    const delayStage = fx.desk.store.workflow.listTaskStages(older)[0]!;
    fx.desk.store.db.prepare("UPDATE task_stages SET delay_seconds = NULL, wait_until = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(delayStage.id);

    const res = await fx.desk.app.request(`http://localhost/api/tasks/${up}`, authed(fx.auth, { method: "DELETE" }));
    expect(res.status).toBe(200);
    await expect.poll(() => fx.desk.store.tasks.getTask(older)?.workflow_state).toBe("running");
    await drainMicrotasks();
    expect(fx.desk.store.tasks.getTask(younger)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(older)!.current_run_id!)?.kind).toBe("agent");
  });

  it("consumes newly ready stage.entered waits at the end of a deferred wake batch", async () => {
    const fx = await boot();
    const projA = await createProject(fx.desk, fx.auth, fx.connectionId, "ChainA");
    const projC = await createProject(fx.desk, fx.auth, fx.connectionId, "ChainC");
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("实现")]);

    const taskA = await createTask(fx.desk, fx.auth, projA, "A", singleTpl);
    const taskB = await createTask(fx.desk, fx.auth, projA, "B", singleTpl);
    const taskC = await createTask(fx.desk, fx.auth, projC, "C", singleTpl);
    const linkAB = await linkTasks(fx.desk, fx.auth, taskA, taskB);
    await startTask(fx.desk, fx.auth, taskB);
    const stageB0 = fx.desk.store.workflow.listTaskStages(taskB)[0]!;
    await startTask(fx.desk, fx.auth, taskC);
    const runC0 = fx.desk.store.tasks.getTask(taskC)!.current_run_id!;
    await fx.desk.engine.declareStageWait(taskC, { kind: "agent", name: "admin", allowWorkflowAdmin: true }, {
      expectedRunId: runC0,
      reason: "等待 B 首阶段进入",
      conditions: [{ eventType: "stage.entered", targetTaskId: taskB, targetStageId: stageB0.id }],
    });
    await fx.desk.bridge.drain();
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_dependencies");
    expect(fx.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_dependencies");

    const gate = Promise.withResolvers<void>();
    fx.session.createGate = gate.promise;
    const delRes = await fx.desk.app.request(`http://localhost/api/tasks/${taskA}/links/${linkAB}`, authed(fx.auth, { method: "DELETE" }));
    expect(delRes.status).toBe(200);
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("running");
    gate.resolve();
    fx.session.createGate = null;
    await fx.desk.bridge.drain();
    const runsCAfter = fx.desk.store.runs.listStageRuns(taskC).filter((run) => run.id !== runC0 && run.paseo_agent_id);
    expect(runsCAfter).toHaveLength(1);
    expect(fx.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("running");
  });

  it("isolates pre-sort and head-of-queue single-task faults so sibling tasks still run", async () => {
    const fx = await boot("earlier_first");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "FaultProj", 1);
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("执行")]);

    // 1. Head-of-queue insertRunToken failure on B must not keep C stuck in waiting_slot.
    const taskA = await createTask(fx.desk, fx.auth, projectId, "A", singleTpl, "2020-01-01T00:00:00.000Z");
    const taskB = await createTask(fx.desk, fx.auth, projectId, "B", singleTpl, "2020-01-02T00:00:00.000Z");
    const taskC = await createTask(fx.desk, fx.auth, projectId, "C", singleTpl, "2020-01-03T00:00:00.000Z");
    await startTask(fx.desk, fx.auth, taskA);
    await startTask(fx.desk, fx.auth, taskB);
    await startTask(fx.desk, fx.auth, taskC);
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("waiting_slot");

    const origInsertToken = fx.desk.store.auth.insertRunToken.bind(fx.desk.store.auth);
    let failedB = false;
    fx.desk.store.auth.insertRunToken = ((row) => {
      if (!failedB && row.task_id === taskB) { failedB = true; throw new Error("token-boom"); }
      return origInsertToken(row);
    }) as typeof fx.desk.store.auth.insertRunToken;
    const delA = await fx.desk.app.request(`http://localhost/api/tasks/${taskA}`, authed(fx.auth, { method: "DELETE" }));
    expect(delA.status).toBe(200);
    await fx.desk.bridge.drain();
    fx.desk.store.auth.insertRunToken = origInsertToken;
    expect(failedB).toBe(true);
    expect(fx.desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(taskC)?.workflow_state).toBe("running");
    expect(fx.desk.store.runs.listStageRuns(taskC).filter((run) => run.paseo_agent_id)).toHaveLength(1);
    expect(errSpy).toHaveBeenCalledWith("[folio] slot", "Error");

    // 2. Pre-sort listTaskStages failure on older dependent D must not abort waking sibling E.
    const proj2 = await createProject(fx.desk, fx.auth, fx.connectionId, "PreSortProj", 1);
    const up = await createTask(fx.desk, fx.auth, proj2, "Up", singleTpl);
    const taskD = await createTask(fx.desk, fx.auth, proj2, "D", singleTpl, "2020-01-01T00:00:00.000Z");
    const taskE = await createTask(fx.desk, fx.auth, proj2, "E", singleTpl, "2020-01-02T00:00:00.000Z");
    await linkTasks(fx.desk, fx.auth, up, taskD);
    await linkTasks(fx.desk, fx.auth, up, taskE);
    await startTask(fx.desk, fx.auth, taskD);
    await startTask(fx.desk, fx.auth, taskE);
    const origListStages = fx.desk.store.workflow.listTaskStages.bind(fx.desk.store.workflow);
    let failedD = false;
    fx.desk.store.workflow.listTaskStages = ((tid) => {
      if (!failedD && tid === taskD) { failedD = true; throw new Error("stages-boom"); }
      return origListStages(tid);
    }) as typeof fx.desk.store.workflow.listTaskStages;
    const delUp = await fx.desk.app.request(`http://localhost/api/tasks/${up}`, authed(fx.auth, { method: "DELETE" }));
    expect(delUp.status).toBe(200);
    await fx.desk.bridge.drain();
    fx.desk.store.workflow.listTaskStages = origListStages;
    expect(failedD).toBe(true);
    expect(fx.desk.store.tasks.getTask(taskD)?.workflow_state).toBe("waiting_dependencies");
    expect(fx.desk.store.tasks.getTask(taskE)?.workflow_state).toBe("running");
    expect(fx.desk.store.runs.listStageRuns(taskE).filter((run) => run.paseo_agent_id)).toHaveLength(1);

    // 3. Candidate-filtering getTaskStage failure on older queued task F must not keep G stuck in waiting_slot.
    const proj3 = await createProject(fx.desk, fx.auth, fx.connectionId, "FilterFaultProj", 1);
    const taskHold = await createTask(fx.desk, fx.auth, proj3, "Hold", singleTpl, "2020-01-01T00:00:00.000Z");
    const taskF = await createTask(fx.desk, fx.auth, proj3, "F", singleTpl, "2020-01-02T00:00:00.000Z");
    const taskG = await createTask(fx.desk, fx.auth, proj3, "G", singleTpl, "2020-01-03T00:00:00.000Z");
    await startTask(fx.desk, fx.auth, taskHold);
    await startTask(fx.desk, fx.auth, taskF);
    await startTask(fx.desk, fx.auth, taskG);
    const stageFId = fx.desk.store.tasks.getTask(taskF)!.current_stage_id!;
    const origGetStage = fx.desk.store.workflow.getTaskStage.bind(fx.desk.store.workflow);
    let failedF = false;
    fx.desk.store.workflow.getTaskStage = ((sid) => {
      if (!failedF && sid === stageFId) { failedF = true; throw new Error("filter-stage-boom"); }
      return origGetStage(sid);
    }) as typeof fx.desk.store.workflow.getTaskStage;
    const delHold = await fx.desk.app.request(`http://localhost/api/tasks/${taskHold}`, authed(fx.auth, { method: "DELETE" }));
    expect(delHold.status).toBe(200);
    await fx.desk.bridge.drain();
    fx.desk.store.workflow.getTaskStage = origGetStage;
    expect(failedF).toBe(true);
    expect(fx.desk.store.tasks.getTask(taskF)?.workflow_state).toBe("waiting_slot");
    expect(fx.desk.store.tasks.getTask(taskG)?.workflow_state).toBe("running");
    expect(fx.desk.store.runs.listStageRuns(taskG).filter((run) => run.paseo_agent_id)).toHaveLength(1);
    expect(errSpy).toHaveBeenCalledWith("[folio] slot", "Error");
  });

  it("does not block closing task Y's stage-wait wake V behind unrelated project X/W remote creation", async () => {
    const fx = await boot();
    const p1 = await createProject(fx.desk, fx.auth, fx.connectionId, "ProjXW", 0);
    const p2 = await createProject(fx.desk, fx.auth, fx.connectionId, "ProjYV", 0);
    const humanTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "人工末段", [
      { name: "人工终审", kind: "human_only", autoAdvance: true },
    ]);
    const agentTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "代理段", [agentStage("执行")]);

    const taskX = await createTask(fx.desk, fx.auth, p1, "X", humanTpl);
    const taskW = await createTask(fx.desk, fx.auth, p1, "W", agentTpl);
    const taskY = await createTask(fx.desk, fx.auth, p2, "Y", humanTpl);
    const taskV = await createTask(fx.desk, fx.auth, p2, "V", agentTpl);
    await startTask(fx.desk, fx.auth, taskX);
    await startTask(fx.desk, fx.auth, taskW);
    await startTask(fx.desk, fx.auth, taskY);
    await startTask(fx.desk, fx.auth, taskV);
    const runW0 = fx.desk.store.tasks.getTask(taskW)!.current_run_id!;
    const runV0 = fx.desk.store.tasks.getTask(taskV)!.current_run_id!;
    await fx.desk.engine.declareStageWait(taskW, { kind: "agent", name: "admin", allowWorkflowAdmin: true }, {
      expectedRunId: runW0,
      reason: "等待 X 完成",
      conditions: [{ eventType: "task.done", targetTaskId: taskX }],
    });
    await fx.desk.engine.declareStageWait(taskV, { kind: "agent", name: "admin", allowWorkflowAdmin: true }, {
      expectedRunId: runV0,
      reason: "等待 Y 关闭",
      conditions: [{ eventType: "task.closed", targetTaskId: taskY }],
    });
    await fx.desk.bridge.drain();
    expect(fx.desk.store.tasks.getTask(taskW)?.workflow_state).toBe("waiting_dependencies");
    expect(fx.desk.store.tasks.getTask(taskV)?.workflow_state).toBe("waiting_dependencies");

    const gate = Promise.withResolvers<void>();
    fx.session.createGate = gate.promise;
    const stageX = fx.desk.store.workflow.listTaskStages(taskX)[0]!;
    const runX = fx.desk.store.tasks.getTask(taskX)!.current_run_id!;
    const approveX = await fx.desk.app.request(`http://localhost/api/tasks/${taskX}/stages/${stageX.id}/approve`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: runX, summary: "X 完成" }),
    }));
    expect(approveX.status).toBe(200);
    await expect.poll(() => fx.desk.store.tasks.getTask(taskW)?.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(fx.desk.store.tasks.getTask(taskW)!.current_run_id!)).toBe(true);

    // Close Y while W is still blocked in remote createAgent -> V must immediately advance and hold its launching lock.
    const runY = fx.desk.store.tasks.getTask(taskY)!.current_run_id!;
    const closeY = await fx.desk.app.request(`http://localhost/api/tasks/${taskY}/close`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: runY, reason: "关闭 Y" }),
    }));
    expect(closeY.status).toBe(200);
    const vAfter = fx.desk.store.tasks.getTask(taskV)!;
    expect(vAfter.workflow_state).toBe("running");
    expect(fx.desk.engine.isRunLaunching(vAfter.current_run_id!)).toBe(true);

    gate.resolve();
    fx.session.createGate = null;
    await fx.desk.bridge.drain();
    expect(fx.desk.store.runs.listStageRuns(taskV).filter((run) => run.id !== runV0 && run.paseo_agent_id)).toHaveLength(1);
    expect(fx.desk.store.runs.listStageRuns(taskW).filter((run) => run.id !== runW0 && run.paseo_agent_id)).toHaveLength(1);
  });

  it("holds batch collection across real overlapping wakeTasks batches so the younger task never steals the slot", async () => {
    const fx = await boot("earlier_first");
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "Overlap", 1);
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("执行")]);
    const oldest = await createTask(fx.desk, fx.auth, projectId, "最老", singleTpl, "2020-01-01T00:00:00.000Z");
    const sibFail = await createTask(fx.desk, fx.auth, projectId, "故障兄弟", singleTpl, "2020-01-01T00:01:00.000Z");
    const youngest = await createTask(fx.desk, fx.auth, projectId, "最晚", singleTpl, "2020-01-03T00:00:00.000Z");
    const up1 = await createTask(fx.desk, fx.auth, projectId, "上游1", singleTpl);
    const upY = await createTask(fx.desk, fx.auth, projectId, "上游Y", singleTpl);
    await linkTasks(fx.desk, fx.auth, up1, oldest);
    await linkTasks(fx.desk, fx.auth, up1, sibFail);
    await linkTasks(fx.desk, fx.auth, upY, youngest);
    await startTask(fx.desk, fx.auth, oldest);
    await startTask(fx.desk, fx.auth, sibFail);
    await startTask(fx.desk, fx.auth, youngest);
    expect(fx.desk.store.tasks.getTask(youngest)?.workflow_state).toBe("waiting_dependencies");

    const scheduling = (fx.desk.engine as unknown as {
      flows: {
        scheduling: {
          batchHoldDepth: number;
          wake: (id: string, opts?: { deferRemote?: boolean; allocateBatchSeq?: () => number }) => Promise<void>;
        };
      };
    }).flows.scheduling;
    const origWake = scheduling.wake.bind(scheduling);
    const gateBatch1 = Promise.withResolvers<void>();
    const gateBatch2 = Promise.withResolvers<void>();
    let batch1Entered = false;
    let batch2Entered = false;
    const origSpy = vi.spyOn(scheduling, "wake").mockImplementation(async (id, opts) => {
      if (id === sibFail) throw new Error("sibling-boom");
      if (id === oldest && !batch1Entered) { batch1Entered = true; await gateBatch1.promise; }
      else if (id === oldest && !batch2Entered) { batch2Entered = true; await gateBatch2.promise; }
      return origWake(id, opts);
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Remove the blocker link directly so both `oldest` and `sibFail` are ready for ranking in overlapping wakeTasks batches.
    fx.desk.store.db.prepare("DELETE FROM task_links WHERE source_task_id = ?").run(up1);

    // Start two overlapping batches sharing `oldest` (batch 1 also contains failing `sibFail`).
    const p1 = fx.desk.engine.wakeTasks([oldest, sibFail], { deferRemote: true });
    await expect.poll(() => batch1Entered).toBe(true);
    const p2 = fx.desk.engine.wakeTasks([oldest], { deferRemote: true });
    await expect.poll(() => batch2Entered).toBe(true);
    expect(scheduling.batchHoldDepth).toBe(2);

    // Batch 1 finishes (with sibFail throwing) while batch 2 still holds the batch collection window.
    gateBatch1.resolve();
    await p1;
    expect(scheduling.batchHoldDepth).toBe(1);
    expect(errSpy).toHaveBeenCalledWith("[folio] wake", "Error");

    // Batch 3 tries to wake `youngest` (from waiting_dependencies!) while batch 2 still holds `oldest` -> `youngest` must yield!
    fx.desk.store.db.prepare("DELETE FROM task_links WHERE source_task_id = ?").run(upY);
    await fx.desk.engine.wakeTasks([youngest], { deferRemote: true });
    expect(fx.desk.store.tasks.getTask(youngest)?.workflow_state).toBe("waiting_slot");

    // Now release batch 2 so `oldest` runs while `youngest` stays queued.
    gateBatch2.resolve();
    await p2;
    await fx.desk.bridge.drain();
    origSpy.mockRestore();

    expect(scheduling.batchHoldDepth).toBe(0);
    expect(fx.desk.store.tasks.getTask(oldest)?.workflow_state).toBe("running");
    expect(fx.desk.store.tasks.getTask(youngest)?.workflow_state).toBe("waiting_slot");
  });

  it("isolates post-commit wake/flush/drain failures without returning 500 or blocking sibling drains", async () => {
    const fx = await boot();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "IsoProj", 1);
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("执行")]);
    const victim = await createTask(fx.desk, fx.auth, projectId, "将被删", singleTpl);
    const queued = await createTask(fx.desk, fx.auth, projectId, "排队中", singleTpl);
    await startTask(fx.desk, fx.auth, victim);
    await startTask(fx.desk, fx.auth, queued);
    expect(fx.desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");

    const origWake = fx.desk.engine.wakeTasks.bind(fx.desk.engine);
    vi.spyOn(fx.desk.engine, "wakeTasks").mockRejectedValueOnce(new Error("boom-wake"));
    const delRes = await fx.desk.app.request(`http://localhost/api/tasks/${victim}`, authed(fx.auth, { method: "DELETE" }));
    expect(delRes.status).toBe(200);
    await expect.poll(() => fx.desk.store.tasks.getTask(queued)?.workflow_state).toBe("running");
    expect(errSpy).toHaveBeenCalledWith("[folio] wake", "Error");
    vi.spyOn(fx.desk.engine, "wakeTasks").mockImplementation(origWake);

    // closeTask still runs drainWaitingSlots even if flushReadyWaits throws.
    const victim2 = await createTask(fx.desk, fx.auth, projectId, "将关闭", singleTpl);
    const queued2 = await createTask(fx.desk, fx.auth, projectId, "关后补位", singleTpl);
    const victim1After = fx.desk.store.tasks.getTask(queued)!;
    await fx.desk.app.request(`http://localhost/api/tasks/${queued}/close`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: victim1After.current_run_id, reason: "释放槽位" }),
    }));
    await startTask(fx.desk, fx.auth, victim2);
    await startTask(fx.desk, fx.auth, queued2);
    expect(fx.desk.store.tasks.getTask(queued2)?.workflow_state).toBe("waiting_slot");
    const closureHost = (fx.desk.engine as unknown as { flows: { closure: { deps: { host: { flushReadyWaits: (opts?: { deferRemote?: boolean }) => Promise<void> } } } } }).flows.closure.deps.host;
    const origFlush = closureHost.flushReadyWaits;
    closureHost.flushReadyWaits = async () => { throw new Error("boom-flush"); };
    const closeRes = await fx.desk.app.request(`http://localhost/api/tasks/${victim2}/close`, authed(fx.auth, {
      method: "POST",
      body: JSON.stringify({ expectedRunId: fx.desk.store.tasks.getTask(victim2)!.current_run_id, reason: "测试隔离" }),
    }));
    expect(closeRes.status).toBe(200);
    await expect.poll(() => fx.desk.store.tasks.getTask(queued2)?.workflow_state).toBe("running");
    expect(errSpy).toHaveBeenCalledWith("[folio] wait", "Error");
    closureHost.flushReadyWaits = origFlush;
  });

  it("does not throw closed-DB errors when desk.close() runs while a deferred wake createGate is still pending", async () => {
    const fx = await boot();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const projectId = await createProject(fx.desk, fx.auth, fx.connectionId, "CloseProj");
    const singleTpl = await createTemplate(fx.desk, fx.auth, fx.connectionId, "单段", [agentStage("执行")]);
    const up = await createTask(fx.desk, fx.auth, projectId, "上游", singleTpl);
    const down = await createTask(fx.desk, fx.auth, projectId, "下游", singleTpl);
    const linkId = await linkTasks(fx.desk, fx.auth, up, down);
    await startTask(fx.desk, fx.auth, down);

    const gate = Promise.withResolvers<void>();
    fx.session.createGate = gate.promise;
    const res = await fx.desk.app.request(`http://localhost/api/tasks/${up}/links/${linkId}`, authed(fx.auth, { method: "DELETE" }));
    expect(res.status).toBe(200);

    const item = opened.pop()!;
    await item.desk.close();
    gate.resolve();
    await drainMicrotasks(50);
    await cleanup(item.root);

    const leaked = errSpy.mock.calls.flat().map(String).join(" ");
    expect(leaked).not.toMatch(/database.*closed|not open/i);
  });
});
