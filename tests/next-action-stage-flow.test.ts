import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { authed, bindRunToken, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Opened = OpenedFolio & { root: string; passphrase: string; session: FakeSession };

const opened: Opened[] = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function boot(options?: { now?: () => Date }): Promise<{ desk: Opened; auth: Auth }> {
  const session = new FakeSession();
  session.holdWaits = true;
  const root = await mkdtemp(path.join(tmpdir(), "folio-next-action-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, now: options?.now, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk: Opened = { ...desk, root, passphrase, session };
  opened.push(openedDesk);
  const auth = await login(openedDesk.app, passphrase);
  const connection = await json(openedDesk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(connection.status).toBe(201);
  const connectionId = childId(await connection.json(), "connection");
  expect((await json(openedDesk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  return { desk: openedDesk, auth };
}

describe("stage flow nextAction lifecycle", () => {
  it("clears or refreshes nextAction on delivery, stops invalid input without changes, and keeps start guidance", async () => {
    const { desk, auth } = await boot();
    const project = await makeProject(desk, auth, "流转", 0);
    const template = await makeTemplate(desk, auth, [
      stage("开发", 0, { autoAdvance: true }),
      stage("审查", 1, { autoAdvance: false }),
      stage("收尾", 2, { autoAdvance: true }),
    ]);
    const taskId = await makeTask(desk, auth, project, template, "旧的首阶段指引");
    expect(desk.store.tasks.getTask(taskId)?.next_action).toBe("旧的首阶段指引");
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.next_action).toBe("旧的首阶段指引");

    const devRun = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const devToken = bindRunToken(desk.store, devRun);
    const delivered = await agent(desk, devToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "开发完" });
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      workflow_state: "running",
      next_action: "",
      current_stage_id: stageId(desk, taskId, "审查"),
    });

    const reviewRun = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const reviewToken = bindRunToken(desk.store, reviewRun);
    for (const bad of [null, 42, { text: "x" }, "x".repeat(501)]) {
      const rejected = await agent(desk, reviewToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "不合法", nextAction: bad });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
      expect(desk.store.tasks.getTask(taskId)).toMatchObject({ next_action: "", current_run_id: reviewRun });
      expect(desk.store.runs.getStageRun(reviewRun)?.status).not.toBe("delivered");
    }
    const parked = await agent(desk, reviewToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      summary: "交给人工", nextAction: "  等人工确认后进入收尾  ",
    });
    expect(parked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      workflow_state: "waiting_human",
      status: "awaiting_review",
      next_action: "等人工确认后进入收尾",
    });

    const staleApprove = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId(desk, taskId, "审查")}/approve`, {
      summary: "通过", expectedRunId: "run_stale",
    });
    expect(staleApprove.status).toBe(409);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      workflow_state: "waiting_human",
      next_action: "等人工确认后进入收尾",
    });

    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId(desk, taskId, "审查")}/approve`, {
      summary: "通过", expectedRunId: reviewRun,
    });
    expect(approved.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      workflow_state: "running",
      next_action: "",
      current_stage_id: stageId(desk, taskId, "收尾"),
    });
    const detail = await (await json(desk, auth, "GET", `/api/tasks/${taskId}`)).json() as { task: { nextAction: string } };
    expect(detail.task.nextAction).toBe("");
  });

  it("updates on approve into a waiting slot or dependency wait, then leaves wake-ups untouched", async () => {
    const { desk, auth } = await boot();
    const project = await makeProject(desk, auth, "排队与依赖", 1);
    const template = await makeTemplate(desk, auth, [
      stage("开发", 0, { autoAdvance: false }),
      stage("收尾", 1, { autoAdvance: false }),
    ]);
    const fillerTemplate = await makeTemplate(desk, auth, [stage("占槽", 0, { autoAdvance: false })]);
    const task = await makeTask(desk, auth, project, template, "初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${task}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(task)!.current_run_id!;
    await desk.engine.deliverStage(task, devRun, { kind: "agent", name: "开发", stageRunId: devRun }, { summary: "交付" });
    expect(desk.store.tasks.getTask(task)).toMatchObject({ workflow_state: "waiting_human", next_action: "" });

    const filler = await makeTask(desk, auth, project, fillerTemplate, "");
    expect((await json(desk, auth, "POST", `/api/tasks/${filler}/start`, {})).status).toBe(200);
    const devStage = stageId(desk, task, "开发");
    const queued = await json(desk, auth, "POST", `/api/tasks/${task}/stages/${devStage}/approve`, {
      summary: "放行", expectedRunId: devRun, nextAction: "  排队时下一步  ",
    });
    expect(queued.status).toBe(200);
    expect(desk.store.tasks.getTask(task)).toMatchObject({
      workflow_state: "waiting_slot",
      current_stage_id: stageId(desk, task, "收尾"),
      next_action: "排队时下一步",
    });

    const depProject = await makeProject(desk, auth, "依赖", 0);
    const dependent = await makeTask(desk, auth, depProject, await makeTemplate(desk, auth, [
      stage("准备", 0, { autoAdvance: false }),
      stage("下一步", 1, { autoAdvance: false }),
    ]), "依赖初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${dependent}/start`, {})).status).toBe(200);
    const depRun = desk.store.tasks.getTask(dependent)!.current_run_id!;
    await desk.engine.deliverStage(dependent, depRun, { kind: "agent", name: "准备", stageRunId: depRun }, { summary: "完成" });
    const upstream = await makeTask(desk, auth, depProject, await makeTemplate(desk, auth, [
      stage("上游", 0, { autoAdvance: false }),
    ]), "");
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: dependent,
      relation: "blocks",
    })).status).toBe(201);
    const waited = await json(desk, auth, "POST", `/api/tasks/${dependent}/stages/${stageId(desk, dependent, "准备")}/approve`, {
      summary: "放行", expectedRunId: depRun, nextAction: "  等上游完成  ",
    });
    expect(waited.status).toBe(200);
    expect(desk.store.tasks.getTask(dependent)).toMatchObject({
      workflow_state: "waiting_dependencies",
      current_stage_id: stageId(desk, dependent, "下一步"),
      next_action: "等上游完成",
    });
    expect(desk.store.tasks.getTask(dependent)?.next_action).toBe("等上游完成");
  });

  it("updates or clears nextAction on reject across human, admin, and run-token paths; parks clear stale guidance", async () => {
    const { desk, auth } = await boot();
    const adminToken = await adminSecret(desk, auth);
    const project = await makeProject(desk, auth, "打回", 0);
    const template = await makeTemplate(desk, auth, [
      stage("开发", 0, { autoAdvance: true }),
      stage("审查", 1, { autoAdvance: false }, { defaultRejectPosition: 0 }),
    ]);
    const task = await makeTask(desk, auth, project, template, "开发初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${task}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(task)!.current_run_id!;
    await desk.engine.deliverStage(task, devRun, { kind: "agent", name: "开发", stageRunId: devRun }, { summary: "交付" });
    const review = desk.store.tasks.getTask(task)!;
    const reviewStage = review.current_stage_id!;
    expect((await json(desk, auth, "POST", `/api/tasks/${task}/stages/${reviewStage}/reject`, {
      reason: "改一下", targetStageId: stageId(desk, task, "开发"), expectedRunId: review.current_run_id, nextAction: "  回到开发补测试  ",
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(task)).toMatchObject({
      current_stage_id: stageId(desk, task, "开发"),
      next_action: "回到开发补测试",
    });

    const badReject = await json(desk, auth, "POST", `/api/tasks/${task}/stages/${stageId(desk, task, "开发")}/reject`, {
      reason: "无效", targetStageId: stageId(desk, task, "开发"), expectedRunId: desk.store.tasks.getTask(task)!.current_run_id, nextAction: "x".repeat(501),
    });
    expect(badReject.status).toBe(400);
    expect(desk.store.tasks.getTask(task)?.next_action).toBe("回到开发补测试");

    const devSecond = desk.store.tasks.getTask(task)!.current_run_id!;
    await desk.engine.deliverStage(task, devSecond, { kind: "agent", name: "开发", stageRunId: devSecond }, { summary: "再交" });
    const reviewSecond = desk.store.tasks.getTask(task)!;
    const devToken = bindRunToken(desk.store, reviewSecond.current_run_id!);
    const rejected = await mcp(desk, devToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "代理自动打回", nextAction: "  代理交接  ", targetStageId: stageId(desk, task, "开发") },
    });
    expect(rejected.result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(task)?.next_action).toBe("代理交接");

    const devThird = desk.store.tasks.getTask(task)!.current_run_id!;
    await desk.engine.deliverStage(task, devThird, { kind: "agent", name: "开发", stageRunId: devThird }, { summary: "三交" });
    const reviewThird = desk.store.tasks.getTask(task)!;
    expect((await agent(desk, adminToken, "POST", `/api/agent/v1/tasks/${task}/stages/${reviewThird.current_stage_id}/reject`, {
      reason: "管理打回", expectedRunId: reviewThird.current_run_id,
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(task)?.next_action).toBe("");

    // Reopen a completed task via reject and update guidance.
    const doneTemplate = await makeTemplate(desk, auth, [stage("唯一", 0, { autoAdvance: true })]);
    const doneTask = await makeTask(desk, auth, project, doneTemplate, "旧");
    expect((await json(desk, auth, "POST", `/api/tasks/${doneTask}/start`, {})).status).toBe(200);
    const doneRun = desk.store.tasks.getTask(doneTask)!.current_run_id!;
    await desk.engine.deliverStage(doneTask, doneRun, { kind: "agent", name: "唯一", stageRunId: doneRun }, { summary: "完成", nextAction: "不应保留" });
    expect(desk.store.tasks.getTask(doneTask)).toMatchObject({ status: "done", workflow_state: "completed", next_action: "" });
    expect((await agent(desk, adminToken, "POST", `/api/agent/v1/tasks/${doneTask}/stages/${stageId(desk, doneTask, "唯一")}/reject`, {
      reason: "重开", expectedRunId: null, nextAction: "重开后的下一步",
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(doneTask)).toMatchObject({ status: "in_progress", next_action: "重开后的下一步" });

    // Hard limit park: a fresh agent run with one allowed reject left clears old guidance and ignores the rejected nextAction.
    const limitTemplate = await makeTemplate(desk, auth, [
      stage("起点", 0, { autoAdvance: true }),
      stage("循环", 1, { autoAdvance: false }, { defaultRejectPosition: 0 }),
    ], { maxRejects: 1 });
    const limited = await makeTask(desk, auth, project, limitTemplate, "旧的循环下一步");
    expect((await json(desk, auth, "POST", `/api/tasks/${limited}/start`, {})).status).toBe(200);
    const startRun = desk.store.tasks.getTask(limited)!.current_run_id!;
    await desk.engine.deliverStage(limited, startRun, { kind: "agent", name: "起点", stageRunId: startRun }, { summary: "进入循环", nextAction: "旧循环指引" });
    expect(desk.store.tasks.getTask(limited)).toMatchObject({ next_action: "旧循环指引" });
    desk.store.tasks.updateTask(limited, { auto_reject_count: 2, updated_at: new Date().toISOString() });
    const limitRun = desk.store.tasks.getTask(limited)!.current_run_id!;
    const limitToken = bindRunToken(desk.store, limitRun);
    const parked = await mcp(desk, limitToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "再次打回", nextAction: "不该写入" },
    });
    expect(toolStatus(parked)).toBe(409);
    expect(desk.store.runs.getStageRun(limitRun)).toMatchObject({ auto_reject_parked: 1 });
    expect(desk.store.tasks.getTask(limited)).toMatchObject({ workflow_state: "waiting_human", next_action: "" });
  });

  it("clears nextAction on delay expiry, terminal completion, human acceptance, and close; leaves unstaged tasks unchanged", async () => {
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const { desk, auth } = await boot({ now: () => clock });
    const adminToken = await adminSecret(desk, auth);
    const project = await makeProject(desk, auth, "结束", 0);

    const delayTemplate = await makeTemplate(desk, auth, [
      stage("开发", 0, { autoAdvance: true }),
      { name: "观察窗", position: 1, kind: "delay", autoAdvance: true, delaySeconds: 60 },
      stage("收尾", 2, { autoAdvance: true }),
    ]);
    const timerTask = await makeTask(desk, auth, project, delayTemplate, "开发步骤");
    expect((await json(desk, auth, "POST", `/api/tasks/${timerTask}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(timerTask)!.current_run_id!;
    await desk.engine.deliverStage(timerTask, devRun, { kind: "agent", name: "开发", stageRunId: devRun }, { summary: "进入观察", nextAction: "观察窗内提示" });
    expect(desk.store.tasks.getTask(timerTask)).toMatchObject({ workflow_state: "waiting_timer", next_action: "观察窗内提示" });
    clock = new Date("2026-06-01T00:01:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect(desk.store.tasks.getTask(timerTask)).toMatchObject({
      workflow_state: "running",
      current_stage_id: stageId(desk, timerTask, "收尾"),
      next_action: "",
    });
    const finishRun = desk.store.tasks.getTask(timerTask)!.current_run_id!;
    await desk.engine.deliverStage(timerTask, finishRun, { kind: "agent", name: "收尾", stageRunId: finishRun }, { summary: "完成", nextAction: "末段提示" });
    expect(desk.store.tasks.getTask(timerTask)).toMatchObject({ status: "done", workflow_state: "completed", next_action: "" });

    const trailingDelay = await makeTemplate(desk, auth, [
      { name: "末段等待", position: 0, kind: "delay", autoAdvance: true, delaySeconds: 30 },
    ]);
    const trailing = await makeTask(desk, auth, project, trailingDelay, "等待前提示");
    expect((await json(desk, auth, "POST", `/api/tasks/${trailing}/start`, {})).status).toBe(200);
    clock = new Date("2026-06-01T00:02:00.000Z");
    await desk.engine.processDueTimers(clock);
    expect(desk.store.tasks.getTask(trailing)).toMatchObject({ status: "done", workflow_state: "completed", next_action: "" });

    const manualTemplate = await makeTemplate(desk, auth, [stage("人工确认", 0, { autoAdvance: false })]);
    const accepted = await makeTask(desk, auth, project, manualTemplate, "初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${accepted}/start`, {})).status).toBe(200);
    const acceptRun = desk.store.tasks.getTask(accepted)!.current_run_id!;
    await desk.engine.deliverStage(accepted, acceptRun, { kind: "agent", name: "人工确认", stageRunId: acceptRun }, { summary: "等验收", nextAction: "请人工确认" });
    expect(desk.store.tasks.getTask(accepted)?.next_action).toBe("请人工确认");
    expect((await json(desk, auth, "POST", `/api/tasks/${accepted}/accept`, { expectedRunId: acceptRun })).status).toBe(200);
    expect(desk.store.tasks.getTask(accepted)).toMatchObject({ status: "done", workflow_state: "completed", next_action: "" });

    const closing = await makeTask(desk, auth, project, delayTemplate, "关闭前提示");
    expect((await json(desk, auth, "POST", `/api/tasks/${closing}/start`, {})).status).toBe(200);
    expect((await agent(desk, adminToken, "POST", `/api/agent/v1/tasks/${closing}/close`, {
      reason: "不做了", expectedRunId: desk.store.tasks.getTask(closing)!.current_run_id,
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(closing)).toMatchObject({ status: "closed", workflow_state: "closed", next_action: "" });
    const backlog = await makeTask(desk, auth, project, delayTemplate, "待办提示");
    expect((await agent(desk, adminToken, "POST", `/api/agent/v1/tasks/${backlog}/close`, { reason: "待办不做", expectedRunId: null })).status).toBe(200);
    expect(desk.store.tasks.getTask(backlog)).toMatchObject({ status: "closed", next_action: "" });

    // Unstaged task keep existing manual nextAction behavior on edit and acceptance.
    const created = await json(desk, auth, "POST", "/api/tasks", { projectId: project, title: "无流程", nextAction: "手工提示" });
    expect(created.status).toBe(201);
    const unstaged = childId(await created.json(), "task");
    expect((await json(desk, auth, "PATCH", `/api/tasks/${unstaged}`, { nextAction: "改过的提示", status: "awaiting_review" })).status).toBe(200);
    expect(desk.store.tasks.getTask(unstaged)?.next_action).toBe("改过的提示");
    expect((await json(desk, auth, "POST", `/api/tasks/${unstaged}/accept`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(unstaged)).toMatchObject({ status: "done", next_action: "改过的提示" });
  });

  it("clears or updates nextAction when approving an active human_only stage and reflects it in list/detail/context", async () => {
    const { desk, auth } = await boot();
    const adminToken = await adminSecret(desk, auth);
    const project = await makeProject(desk, auth, "通过", 0);
    const template = await makeTemplate(desk, auth, [
      { name: "人工放行", position: 0, kind: "human_only", autoAdvance: true, promptTemplate: "确认" },
      stage("收尾", 1, { autoAdvance: false }),
    ]);
    const cleared = await makeTask(desk, auth, project, template, "放行前提示");
    expect((await json(desk, auth, "POST", `/api/tasks/${cleared}/start`, {})).status).toBe(200);
    const clearedTask = desk.store.tasks.getTask(cleared)!;
    expect((await agent(desk, adminToken, "POST", `/api/agent/v1/tasks/${cleared}/stages/${clearedTask.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: clearedTask.current_run_id,
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(cleared)).toMatchObject({
      current_stage_id: stageId(desk, cleared, "收尾"),
      next_action: "",
    });

    const updated = await makeTask(desk, auth, project, template, "初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${updated}/start`, {})).status).toBe(200);
    const updatedTask = desk.store.tasks.getTask(updated)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${updated}/stages/${updatedTask.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: updatedTask.current_run_id, nextAction: "  进入收尾  ",
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(updated)?.next_action).toBe("进入收尾");

    const list = await (await json(desk, auth, "GET", `/api/tasks?projectId=${project}`)).json();
    expect(nextActionInList(list, updated)).toBe("进入收尾");
    const detail = await (await json(desk, auth, "GET", `/api/tasks/${updated}`)).json();
    expect(nextActionOfTask(detail)).toBe("进入收尾");
    const context = await agent(desk, adminToken, "GET", `/api/agent/v1/tasks/${updated}/context`);
    expect(context.status).toBe(200);
    expect(await context.json()).toMatchObject({ task: { nextAction: "进入收尾" } });

    // 500 trimmed characters are accepted; invalid approve input keeps the task unchanged.
    const boundary = "  " + "x".repeat(500) + "  ";
    const longTask = await makeTask(desk, auth, project, template, "初始");
    expect((await json(desk, auth, "POST", `/api/tasks/${longTask}/start`, {})).status).toBe(200);
    const longRun = desk.store.tasks.getTask(longTask)!;
    const rejectedApprove = await json(desk, auth, "POST", `/api/tasks/${longTask}/stages/${longRun.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: longRun.current_run_id, nextAction: 42,
    });
    expect(rejectedApprove.status).toBe(400);
    expect(desk.store.tasks.getTask(longTask)).toMatchObject({ current_stage_id: longRun.current_stage_id, next_action: "初始" });
    const acceptedApprove = await json(desk, auth, "POST", `/api/tasks/${longTask}/stages/${longRun.current_stage_id}/approve`, {
      summary: "通过", expectedRunId: longRun.current_run_id, nextAction: boundary,
    });
    expect(acceptedApprove.status).toBe(200);
    expect(desk.store.tasks.getTask(longTask)?.next_action).toBe("x".repeat(500));
  });
});

function childId(value: unknown, key: "connection" | "project" | "template" | "task"): string {
  if (typeof value !== "object" || value === null || !(key in value)) throw new Error(`missing ${key}`);
  const child: unknown = value[key as keyof typeof value];
  if (typeof child !== "object" || child === null || !("id" in child) || typeof child.id !== "string") {
    throw new Error(`missing ${key} id`);
  }
  return child.id;
}

function nextActionOfTask(value: unknown): string {
  if (typeof value !== "object" || value === null || !("task" in value)) throw new Error("missing task");
  if (typeof value.task !== "object" || value.task === null || !("nextAction" in value.task) || typeof value.task.nextAction !== "string") {
    throw new Error("missing nextAction");
  }
  return value.task.nextAction;
}

function nextActionInList(value: unknown, taskId: string): string | undefined {
  if (typeof value !== "object" || value === null || !("tasks" in value) || !Array.isArray(value.tasks)) throw new Error("missing tasks");
  for (const item of value.tasks as unknown[]) {
    if (typeof item === "object" && item !== null && "id" in item && item.id === taskId && "nextAction" in item && typeof item.nextAction === "string") {
      return item.nextAction;
    }
  }
  return undefined;
}

function stageId(desk: OpenedFolio, taskId: string, name: string): string {
  const stage = desk.store.workflow.listTaskStages(taskId).find((item) => item.name === name);
  if (!stage) throw new Error(`missing stage ${name}`);
  return stage.id;
}

function stage(name: string, position: number, options: { autoAdvance: boolean }, extra: Record<string, unknown> = {}) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: options.autoAdvance,
    isolateWorkspace: false,
    ...extra,
  };
}

async function makeProject(desk: OpenedFolio, auth: Auth, name: string, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: catalogConnectionFor(desk.store),
    defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  const projectId = childId(await response.json(), "project");
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: Auth, stages: unknown[], extra: Record<string, unknown> = {}): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: "下一步流程",
    catalogConnectionId: catalogConnectionFor(desk.store),
    reuseStageAgent: false,
    stages,
    ...extra,
  });
  expect(response.status).toBe(201);
  return childId(await response.json(), "template");
}

async function makeTask(desk: OpenedFolio, auth: Auth, projectId: string, templateId: string, nextAction: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title: `任务-${nextAction || "空"}`,
    description: "说明",
    acceptanceCriteria: "验收",
    nextAction,
    templateId,
  });
  expect(response.status).toBe(201);
  const taskId = childId(await response.json(), "task");
  bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function adminSecret(desk: OpenedFolio, auth: Auth): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("secret" in body) || typeof body.secret !== "string") throw new Error("missing secret");
  return body.secret;
}

function json(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json() as Promise<{
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  }>;
}

function toolStatus(body: { result?: { isError?: boolean; content?: Array<{ text?: string }> } }): number {
  if (!body.result?.isError) return 200;
  const text = body.result.content?.[0]?.text ?? "";
  const parsed = JSON.parse(text) as { status?: number };
  return parsed.status ?? 500;
}