import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcceptanceAction } from "../shared/dto/task.js";
import { onFolioEvent } from "../server/events/bus.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { activeRunningTaskCount, fixturePassphrase, authed, bindRunToken, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow auto-completes when the last non-human stage finishes", () => {
  it("finishes 人工试用 → Agent 归档 after one human pass and the archive delivery", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "试用归档", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("人工试用", "human_only", 0),
      stage("Agent 归档", "agent_auto", 1),
    ]);
    const taskId = await makeTask(desk, auth, project, "归档任务", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const trial = await load(desk, auth, taskId);
    expect(trial.task.status).toBe("awaiting_review");
    expect(trial.task.workflowState).toBe("waiting_human");
    expect(trial.acceptanceAction).toBeNull();
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(true);

    const passed = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${trial.stages[0]!.id}/approve`, {
      summary: "试用通过",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(passed.status).toBe(200);
    await until(() => session.creates.some((item) => item.options.env?.FOLIO_TASK_ID === taskId));
    const running = desk.store.tasks.getTask(taskId);
    expect(running?.status).not.toBe("done");
    expect(running?.current_stage_id).toBe(trial.stages[1]!.id);
    const runId = running?.current_run_id ?? "";
    const token = bindRunToken(desk.store, runId, "归档代理");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "归档完成" });
    stop();
    expect(delivered.status).toBe(200);
    const body = (await delivered.json()) as { task: { status: string; workflowState: string; currentRunId: string | null } };
    expect(body.task).toMatchObject({ status: "done", workflowState: "completed", currentRunId: null });
    const done = desk.store.tasks.getTask(taskId);
    expect(done?.status).toBe("done");
    expect(done?.workflow_state).toBe("completed");
    expect(done?.completed_at).toBe(desk.store.runs.getStageRun(runId)?.finished_at);
    expect(body.task).toMatchObject({ completedAt: done?.completed_at });
    expect(done?.current_run_id).toBeNull();
    expect(done?.current_stage_id).toBe(trial.stages[1]!.id);
    expect(desk.store.workflow.getTaskStage(trial.stages[1]!.id)?.status).toBe("delivered");
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("delivered");
    expect(desk.store.runs.getStageRun(runId)?.delivery_summary).toBe("归档完成");
    const activity = desk.store.collaboration.listActivity(taskId);
    expect(activity.some((row) => row.kind === "stage_delivered" && row.body.includes("归档完成"))).toBe(true);
    const accepted = activity.find((row) => row.kind === "accepted");
    expect(accepted?.body).toContain("完成最后阶段，流程已完成。");
    expect(accepted?.body).not.toContain("验收通过");
    expect(events).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(events.indexOf("stage_delivered")).toBeLessThan(events.indexOf("workflow.completed"));
    expect(events.filter((type) => type === "workflow.completed")).toHaveLength(1);
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
    const again = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: null });
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe("already_done");
    const reused = await agent(desk, token, "GET", `/api/agent/v1/tasks/${taskId}/context`);
    expect(reused.status).toBe(401);

    const mcpTask = await makeTask(desk, auth, project, "MCP 归档", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${mcpTask}/start`, {})).status).toBe(200);
    const mcpTrial = await load(desk, auth, mcpTask);
    expect((await json(desk, auth, "POST", `/api/tasks/${mcpTask}/stages/${mcpTrial.stages[0]!.id}/approve`, {
      summary: "试用通过",
      expectedRunId: desk.store.tasks.getTask(mcpTask)?.current_run_id,
    })).status).toBe(200);
    await until(() => session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === mcpTask).length >= 1);
    const mcpRun = desk.store.tasks.getTask(mcpTask)?.current_run_id ?? "";
    const mcpToken = bindRunToken(desk.store, mcpRun, "归档代理");
    const mcpBody = await mcp(desk, mcpToken, "deliver_stage", { summary: "MCP 归档完成" });
    expect(mcpBody.task).toMatchObject({ id: mcpTask, status: "done", workflowState: "completed", currentRunId: null });
    expect(desk.store.runs.getStageRun(mcpRun)?.delivery_summary).toBe("MCP 归档完成");
    expect(await inboxHas(desk, auth, mcpTask, "awaiting_review")).toBe(false);
  });

  it("clears the completion timestamp when a completed workflow is sent back", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "重开", null, 0);
    const template = await makeTemplate(desk, auth, [stage("验收", "human_only", 0)]);
    const id = await makeTask(desk, auth, project, "退回已完成流程", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
    const current = desk.store.tasks.getTask(id)!;
    const stagePath = `/api/tasks/${id}/stages/${current.current_stage_id}`;
    expect((await json(desk, auth, "POST", `${stagePath}/approve`, { summary: "验收", expectedRunId: current.current_run_id })).status).toBe(200);
    expect(desk.store.tasks.getTask(id)).toMatchObject({ status: "done", completed_at: expect.any(String) });
    expect((await json(desk, auth, "POST", `${stagePath}/reject`, { reason: "需要重做", expectedRunId: null })).status).toBe(200);
    expect(desk.store.tasks.getTask(id)).toMatchObject({ status: "awaiting_review", completed_at: null });
  });

  it("completes agent-only flows, a trailing agent_human, and releases the next queued task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "全自动", connectionId, 1);
    const singleId = await makeTemplate(desk, auth, [stage("开发", "agent_auto", 0)]);
    const holder = await makeTask(desk, auth, project, "占槽", singleId);
    const queued = await makeTask(desk, auth, project, "排队", singleId);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, queued)).task.workflowState).toBe("waiting_slot");
    expect((await load(desk, auth, queued)).acceptanceAction).toBeNull();
    const holderRun = desk.store.tasks.getTask(holder)?.current_run_id ?? "";
    const holderToken = bindRunToken(desk.store, holderRun, "开发");
    expect((await agent(desk, holderToken, "POST", `/api/agent/v1/tasks/${holder}/deliver`, { summary: "单阶段做完" })).status).toBe(200);
    expect(desk.store.tasks.getTask(holder)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    await until(async () => (await load(desk, auth, queued)).task.workflowState === "running");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);

    const multiProject = await makeProject(desk, auth, "多阶段", connectionId, 0);
    const multiId = await makeTemplate(desk, auth, [
      stage("开发", "agent_auto", 0),
      stage("审查", "agent_auto", 1),
    ]);
    const multi = await makeTask(desk, auth, multiProject, "两段", multiId);
    expect((await json(desk, auth, "POST", `/api/tasks/${multi}/start`, {})).status).toBe(200);
    const firstRun = desk.store.tasks.getTask(multi)?.current_run_id ?? "";
    await desk.engine.deliverStage(multi, firstRun, { kind: "agent", name: "开发", stageRunId: firstRun }, { summary: "开发完" });
    expect(desk.store.tasks.getTask(multi)?.status).not.toBe("done");
    const secondRun = desk.store.tasks.getTask(multi)?.current_run_id ?? "";
    await desk.engine.deliverStage(multi, secondRun, { kind: "agent", name: "审查", stageRunId: secondRun }, { summary: "审查完" });
    expect(desk.store.tasks.getTask(multi)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.workflow.listTaskStages(multi).map((item) => item.status)).toEqual(["delivered", "delivered"]);

    const humanSession = new FakeSession();
    humanSession.holdWaits = true;
    const humanDesk = await boot(humanSession);
    const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
    const humanConnection = await connect(humanDesk, humanAuth);
    const humanProject = await makeProject(humanDesk, humanAuth, "人机", humanConnection, 0);
    const humanish = await makeTemplate(humanDesk, humanAuth, [stage("澄清", "agent_human", 0)]);
    const asked = await makeTask(humanDesk, humanAuth, humanProject, "人机末段", humanish);
    expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${asked}/start`, {})).status).toBe(200);
    humanSession.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(async () => (await load(humanDesk, humanAuth, asked)).task.workflowState === "awaiting_delivery");
    expect(humanDesk.store.tasks.getTask(asked)?.status).toBe("in_progress");
    expect(humanDesk.store.tasks.getTask(asked)?.status).not.toBe("done");
    const askedRun = humanDesk.store.tasks.getTask(asked)?.current_run_id ?? "";
    await humanDesk.engine.deliverStage(asked, askedRun, { kind: "agent", name: "澄清", stageRunId: askedRun }, { summary: "口径定了" });
    expect(humanDesk.store.tasks.getTask(asked)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(humanDesk.store.runs.getStageRun(askedRun)?.delivery_summary).toBe("口径定了");
  });

  it("completes a due trailing delay from the timer and from an already-past waitUntil", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await boot(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "定时末段", null, 0);
    const templateId = await makeTemplate(desk, auth, [stage("最后等", "delay", 0, { delaySeconds: 60 })]);
    const taskId = await makeTask(desk, auth, project, "到点完成", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, taskId)).task.workflowState).toBe("waiting_timer");
    clock = new Date("2026-06-01T00:01:00.000Z");
    await desk.engine.processDueTimers(clock);
    const detail = desk.store.tasks.getTask(taskId);
    expect(detail).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    const run = desk.store.runs.listStageRuns(taskId)[0];
    expect(run?.status).toBe("delivered");
    expect(run?.delivery_summary).toBe("定时等待已到期");
    const accepted = desk.store.collaboration.listActivity(taskId).find((row) => row.kind === "accepted");
    expect(accepted?.body).toBe("定时器 完成最后阶段，流程已完成。");
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
    expect(liveTokens(desk, taskId)).toBe(0);

    const pastId = await makeTemplate(desk, auth, [stage("已过点", "delay", 0, { waitUntil: "2020-01-01T00:00:00.000Z" })]);
    const past = await makeTask(desk, auth, project, "进门即到期", pastId);
    expect((await json(desk, auth, "POST", `/api/tasks/${past}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(past)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.listStageRuns(past)[0]?.delivery_summary).toBe("定时等待已到期");
    expect(await inboxHas(desk, auth, past, "awaiting_review")).toBe(false);
  });

  it("still completes when an earlier stage is skipped and the rest are delivered", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "跳过", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("可跳过", "agent_auto", 0),
      stage("中间", "agent_auto", 1),
      stage("收尾", "agent_auto", 2),
    ]);
    const taskId = await makeTask(desk, auth, project, "含跳过", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const stages = () => desk.store.workflow.listTaskStages(taskId);
    const first = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, first, { kind: "agent", name: "可跳过", stageRunId: first }, { summary: "先交" });
    const second = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, second, { kind: "agent", name: "中间", stageRunId: second }, { summary: "再交" });
    desk.store.workflow.updateTaskStage(stages()[0]!.id, { status: "skipped", updated_at: new Date().toISOString() });
    const last = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, last, { kind: "agent", name: "收尾", stageRunId: last }, { summary: "收尾完" });
    expect(desk.store.workflow.listTaskStages(taskId).map((item) => item.status)).toEqual(["skipped", "delivered", "delivered"]);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it("keeps explicit human gates and an autoAdvance=false final stage waiting", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "门禁", connectionId, 0);
    const middleId = await makeTemplate(desk, auth, [
      stage("开发", "agent_auto", 0),
      stage("人工试用", "human_only", 1),
      stage("归档", "agent_auto", 2),
    ]);
    const middle = await makeTask(desk, auth, project, "中间人工", middleId);
    expect((await json(desk, auth, "POST", `/api/tasks/${middle}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(middle)?.current_run_id ?? "";
    await desk.engine.deliverStage(middle, devRun, { kind: "agent", name: "开发", stageRunId: devRun }, { summary: "开发完" });
    const parked = desk.store.tasks.getTask(middle);
    expect(parked?.status).toBe("awaiting_review");
    expect(parked?.workflow_state).toBe("waiting_human");
    expect(parked?.status).not.toBe("done");
    const humanStage = desk.store.workflow.listTaskStages(middle)[1]!;
    const runToken = bindRunToken(desk.store, parked?.current_run_id ?? "", "越权");
    expect((await agent(desk, runToken, "POST", `/api/agent/v1/tasks/${middle}/deliver`, { summary: "代过" })).status).toBe(403);
    expect(desk.store.tasks.getTask(middle)?.status).not.toBe("done");

    const client = await adminToken(desk, auth, "可代审客户端");
    const expected = desk.store.tasks.getTask(middle)?.current_run_id;
    expect((await agent(desk, runToken, "POST", `/api/agent/v1/tasks/${middle}/stages/${humanStage.id}/approve`, {
      summary: "无权",
      expectedRunId: expected,
    })).status).toBe(403);
    expect(desk.store.tasks.getTask(middle)?.status).not.toBe("done");
    expect((await agent(desk, client, "POST", `/api/agent/v1/tasks/${middle}/stages/${humanStage.id}/approve`, {
      summary: "代过试用",
      expectedRunId: expected,
    })).status).toBe(200);
    expect(desk.store.tasks.getTask(middle)?.status).not.toBe("done");
    expect(desk.store.tasks.getTask(middle)?.workflow_state).toBe("running");

    const finalHuman = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0)]);
    const finalTask = await makeTask(desk, auth, project, "末段人工", finalHuman);
    expect((await load(desk, auth, finalTask)).acceptanceAction).toBeNull();
    expect((await json(desk, auth, "POST", `/api/tasks/${finalTask}/start`, {})).status).toBe(200);
    const final = await load(desk, auth, finalTask);
    const finalStageId = final.stages[0]!.id;
    const finalRun = final.task.currentRunId;
    expect(final.acceptanceAction).toEqual({ kind: "approve_final_stage", stageId: finalStageId, expectedRunId: finalRun });
    expect((await agent(desk, bindRunToken(desk.store, finalRun!), "POST", `/api/agent/v1/tasks/${finalTask}/stages/${finalStageId}/approve`, {
      summary: "无权结单",
      expectedRunId: finalRun,
    })).status).toBe(403);
    expect(desk.store.tasks.getTask(finalTask)?.status).not.toBe("done");
    expect((await json(desk, auth, "POST", `/api/tasks/${finalTask}/stages/${finalStageId}/reject`, {
      reason: "重做",
      expectedRunId: finalRun,
    })).status).toBe(200);
    const rerun = await load(desk, auth, finalTask);
    expect(rerun.task.currentRunId).not.toBe(finalRun);
    expect(rerun.acceptanceAction).toEqual({ kind: "approve_final_stage", stageId: finalStageId, expectedRunId: rerun.task.currentRunId });
    const approvePath = `/api/tasks/${finalTask}/stages/${finalStageId}/approve`;
    const stale = await json(desk, auth, "POST", approvePath, { expectedRunId: final.acceptanceAction?.expectedRunId });
    expect(stale.status).toBe(409);
    expect(await errorCode(stale)).toBe("stale_run");
    const approved = await json(desk, auth, "POST", approvePath, {
      summary: "人验收",
      expectedRunId: rerun.acceptanceAction?.expectedRunId,
    });
    expect(approved.status).toBe(200);
    expect((await load(desk, auth, finalTask)).acceptanceAction).toBeNull();
    expect(desk.store.tasks.getTask(finalTask)).toMatchObject({ status: "done", workflow_state: "completed" });
    expect(desk.store.collaboration.listActivity(finalTask).some((row) => row.kind === "accepted" && row.body.includes("验收通过"))).toBe(true);

    const gated = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0, { autoAdvance: false })]);
    const gatedTask = await makeTask(desk, auth, project, "末段不自动", gated);
    expect((await json(desk, auth, "POST", `/api/tasks/${gatedTask}/start`, {})).status).toBe(200);
    const gatedDetail = await load(desk, auth, gatedTask);
    const gatedRun = gatedDetail.task.currentRunId ?? "";
    const gatedStageId = gatedDetail.stages[0]!.id;
    expect(gatedDetail.acceptanceAction).toEqual({ kind: "approve_final_stage", stageId: gatedStageId, expectedRunId: gatedRun });
    expect(await inboxHas(desk, auth, gatedTask, "awaiting_review")).toBe(false);
    await desk.engine.deliverStage(gatedTask, gatedRun, { kind: "agent", name: "归档", stageRunId: gatedRun }, { summary: "先停下" });
    expect(desk.store.tasks.getTask(gatedTask)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
    expect(desk.store.workflow.getTaskStage(desk.store.workflow.listTaskStages(gatedTask)[0]!.id)?.status).toBe("delivered");
    const delivered = await load(desk, auth, gatedTask);
    expect(delivered.acceptanceAction).toEqual({ kind: "accept_task", stageId: gatedStageId, expectedRunId: gatedRun });
    expect(await inboxHas(desk, auth, gatedTask, "awaiting_review")).toBe(true);
    expect(desk.store.collaboration.listActivity(gatedTask).some((row) => row.body.includes("最后阶段已由代理交付，等人类确认完成。"))).toBe(true);
    const accepted = await json(desk, auth, "POST", `/api/tasks/${gatedTask}/accept`, {
      expectedRunId: delivered.acceptanceAction?.expectedRunId,
    });
    expect(accepted.status).toBe(200);
    expect(desk.store.tasks.getTask(gatedTask)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });

    const adminAuto = await makeTemplate(desk, auth, [stage("代理末段", "agent_auto", 0)]);
    const adminTask = await makeTask(desk, auth, project, "管理员交付", adminAuto);
    expect((await json(desk, auth, "POST", `/api/tasks/${adminTask}/start`, {})).status).toBe(200);
    const adminRun = desk.store.tasks.getTask(adminTask)?.current_run_id ?? "";
    const adminDeliver = await agent(desk, client, "POST", `/api/agent/v1/tasks/${adminTask}/deliver`, {
      stageRunId: adminRun,
      summary: "管理员交了",
    });
    expect(adminDeliver.status).toBe(200);
    expect(desk.store.tasks.getTask(adminTask)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  });

  it("does not complete a permission-blocked last stage until the wait clears", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "权限末段", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "权限挡住结单", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agentRow = session.agents[0];
    if (!agentRow) throw new Error("missing agent");
    agentRow.pendingPermissions = [{ id: "perm_last", name: "shell", kind: "exec", title: "需要读夹具", description: null }];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-28T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");

    const parked = desk.store.tasks.getTask(taskId);
    const runId = parked?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    expect(parked).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: runId });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    const tokensBefore = liveTokens(desk, taskId);
    expect(tokensBefore).toBeGreaterThan(0);
    const token = bindRunToken(desk.store, runId, "归档");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    const [racedA, racedB] = await Promise.all([
      agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "并发甲" }),
      agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "并发乙" }),
    ]);
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(racedA.status).toBe(409);
    expect(racedB.status).toBe(409);
    expect(await errorCode(racedA)).toBe("workflow_blocked");
    expect(await errorCode(racedB)).toBe("workflow_blocked");
    expect(agentRow.pendingPermissions).toHaveLength(1);
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "blocked",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore + 1);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "permission")).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted")).toBe(false);

    agentRow.pendingPermissions = [];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-28T00:00:02.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "running");
    expect(desk.store.tasks.getTask(taskId)?.status).toBe("in_progress");
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "权限解除后归档" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "权限解除后归档" });
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "permission")).toBe(false);

    const minted = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
    const secret = stringField(await minted.json(), "secret");
    expect(secret).not.toBe("");
    const late = await agent(desk, secret, "POST", `/api/agent/v1/tasks/${taskId}/progress`, { note: "太晚" });
    expect(late.status).toBe(409);
    const lateError = objectField(await late.json(), "error");
    expect(stringField(lateError, "code")).toBe("already_done");
    expect(stringField(lateError, "message")).toBe("The task is already done; an agent can no longer change it.");
  });

  it("does not complete a last stage when a published permission outlives the blocked flag", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "权限快照", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "权限未解除", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agentRow = session.agents[0];
    if (!agentRow) throw new Error("missing agent");
    agentRow.pendingPermissions = [{ id: "perm_live", name: "shell", kind: "exec", title: "需要读夹具", description: null }];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-28T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "归档");
    const tokensBefore = liveTokens(desk, taskId);
    session.releaseWait({ status: "idle", error: null, lastMessage: "回合结束但权限还在" });
    await until(() => {
      const kinds = desk.store.collaboration.listActivity(taskId).map((row) => row.kind);
      const task = desk.store.tasks.getTask(taskId);
      const run = desk.store.runs.getStageRun(runId);
      // 目录上权限还在时，idle 回执会被拒绝并重新跟踪，不会写成 awaiting_delivery。
      return kinds.includes("awaiting_delivery")
        || kinds.filter((kind) => kind === "permission").length >= 2
        || (task?.workflow_state === "blocked" && run?.status === "running" && session.pendingWaitCount() >= 1);
    });
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const [racedA, racedB] = await Promise.all([
      agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "并发甲" }),
      agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "并发乙" }),
    ]);
    stop();
    expect(agentRow.pendingPermissions).toHaveLength(1);
    expect(racedA.status).toBe(409);
    expect(racedB.status).toBe(409);
    expect(await errorCode(racedA)).toBe("workflow_blocked");
    expect(await errorCode(racedB)).toBe("workflow_blocked");
    expect(events).not.toContain("workflow.completed");
    expect(events).not.toContain("stage_delivered");
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted" || row.kind === "stage_delivered")).toBe(false);

    const now = new Date().toISOString();
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", updated_at: now });
    expect((await load(desk, auth, taskId)).acceptanceAction).toBeNull();
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/approve`, { expectedRunId: runId });
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    desk.store.tasks.updateTask(taskId, { status: "blocked", workflow_state: "running", updated_at: now });
    const statusHeld = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "状态仍受阻" });
    expect(statusHeld.status).toBe(409);
    expect(await errorCode(statusHeld)).toBe("workflow_blocked");
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");

    agentRow.pendingPermissions = [];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-28T00:00:03.000Z";
    session.emitAgents();
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "running", updated_at: new Date().toISOString() });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "权限解除后归档" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "权限解除后归档" });
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
  });

  it("does not finish an active last stage when the current run pointer is empty or stale", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "运行指针", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "空指针", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const now = new Date().toISOString();
    desk.store.tasks.updateTask(taskId, { current_run_id: null, updated_at: now });
    expect((await load(desk, auth, taskId)).acceptanceAction).toBeNull();
    await expect(desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "归档", stageRunId: runId }, { summary: "空指针" })).rejects.toMatchObject({
      status: 409,
      code: "stages_open",
    });
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", current_run_id: null });
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted" || row.kind === "stage_delivered")).toBe(false);

    desk.store.tasks.updateTask(taskId, { current_run_id: "run_other", updated_at: now });
    expect((await load(desk, auth, taskId)).acceptanceAction).toBeNull();
    await expect(desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "归档", stageRunId: runId }, { summary: "失配" })).rejects.toMatchObject({
      status: 409,
      code: "not_current",
    });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");

    let clock = new Date("2026-06-01T00:00:00.000Z");
    const timed = await boot(new FakeSession(), () => clock);
    const timedAuth = await login(timed.app, timed.passphrase);
    const timedProject = await makeProject(timed, timedAuth, "定时指针", null, 0);
    const delayId = await makeTemplate(timed, timedAuth, [stage("最后等", "delay", 0, { delaySeconds: 60 })]);
    const delayTask = await makeTask(timed, timedAuth, timedProject, "到点但指针空", delayId);
    expect((await json(timed, timedAuth, "POST", `/api/tasks/${delayTask}/start`, {})).status).toBe(200);
    const delayRun = timed.store.tasks.getTask(delayTask)?.current_run_id ?? "";
    expect(timed.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");
    timed.store.tasks.updateTask(delayTask, { current_run_id: null, updated_at: now });
    clock = new Date("2026-06-01T00:01:00.000Z");
    const timerErrors: string[] = [];
    const timerSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      timerErrors.push(args.map((item) => String(item)).join(" "));
    });
    try {
      await timed.engine.processDueTimers(clock);
    } finally {
      timerSpy.mockRestore();
    }
    expect(timerErrors.some((line) => line.includes("409") && line.includes("stages_open"))).toBe(true);
    expect(timed.store.tasks.getTask(delayTask)?.status).not.toBe("done");
    expect(timed.store.tasks.getTask(delayTask)?.workflow_state).toBe("waiting_timer");
    expect(timed.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");

    timed.store.tasks.updateTask(delayTask, { current_run_id: "run_other", updated_at: now });
    const staleErrors: string[] = [];
    const staleSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      staleErrors.push(args.map((item) => String(item)).join(" "));
    });
    try {
      await timed.engine.processDueTimers(clock);
    } finally {
      staleSpy.mockRestore();
    }
    expect(staleErrors.some((line) => line.includes("409") && line.includes("stages_open"))).toBe(true);
    expect(timed.store.tasks.getTask(delayTask)?.status).not.toBe("done");
    expect(timed.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");
    expect(timed.store.collaboration.listActivity(delayTask).some((row) => row.kind === "accepted")).toBe(false);

    const historicalAt = new Date().toISOString();
    desk.store.runs.updateStageRun(runId, {
      status: "delivered",
      delivery_summary: "历史交付",
      delivered_by: "归档",
      finished_at: historicalAt,
      updated_at: historicalAt,
    });
    desk.store.workflow.updateTaskStage(stageId, { status: "delivered", updated_at: historicalAt });
    desk.store.tasks.updateTask(taskId, {
      status: "awaiting_review",
      workflow_state: "waiting_human",
      current_stage_id: stageId,
      current_run_id: null,
      updated_at: historicalAt,
    });
    const accepted = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: null });
    expect(accepted.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  });

  it("does not complete a failed, undelivered, unfinished, or unauthorized task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "边界", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent_auto", 0)]);
    const idleId = await makeTask(desk, auth, project, "没交付", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${idleId}/start`, {})).status).toBe(200);
    const idleRun = desk.store.tasks.getTask(idleId)?.current_run_id ?? "";
    const idleToken = bindRunToken(desk.store, idleRun, "开发");
    const parkedAgent = session.agents[0];
    if (!parkedAgent) throw new Error("missing agent");
    parkedAgent.status = "idle";
    session.releaseWait({ status: "idle", error: null, lastMessage: "做完了但没交付" });
    await until(async () => (await load(desk, auth, idleId)).task.workflowState === "awaiting_delivery");
    expect(desk.store.tasks.getTask(idleId)?.status).not.toBe("done");
    expect(await inboxHas(desk, auth, idleId, "awaiting_delivery")).toBe(true);

    const failedId = await makeTask(desk, auth, project, "失败", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${failedId}/start`, {})).status).toBe(200);
    const failedRun = desk.store.tasks.getTask(failedId)?.current_run_id ?? "";
    endAgentForRun(session, desk, failedRun);
    await until(async () => (await load(desk, auth, failedId)).task.workflowState === "failed");
    expect(desk.store.runs.getStageRun(failedRun)).toMatchObject({ status: "error" });
    expect(desk.store.runs.getStageRun(failedRun)?.error ?? "").toContain("归档");
    expect(liveTokens(desk, failedId)).toBe(0);
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    expect(desk.store.tasks.getTask(failedId)?.workflow_state).toBe("failed");
    expect(desk.store.tasks.getTask(failedId)?.status).not.toBe("done");

    const openId = await makeTask(desk, auth, project, "前序未完", await makeTemplate(desk, auth, [
      stage("开发", "agent_auto", 0),
      stage("审查", "agent_auto", 1),
    ]));
    expect((await json(desk, auth, "POST", `/api/tasks/${openId}/start`, {})).status).toBe(200);
    const openFirst = desk.store.tasks.getTask(openId)?.current_run_id ?? "";
    await desk.engine.deliverStage(openId, openFirst, { kind: "agent", name: "开发", stageRunId: openFirst }, { summary: "开发完" });
    const openLast = desk.store.tasks.getTask(openId)?.current_run_id ?? "";
    desk.store.workflow.updateTaskStage(desk.store.workflow.listTaskStages(openId)[0]!.id, { status: "pending", updated_at: new Date().toISOString() });
    await expect(desk.engine.deliverStage(openId, openLast, { kind: "agent", name: "审查", stageRunId: openLast }, { summary: "不该完成" })).rejects.toMatchObject({
      status: 409,
      code: "stages_open",
    });
    expect(desk.store.tasks.getTask(openId)?.status).not.toBe("done");
    expect(desk.store.runs.getStageRun(openLast)?.status).not.toBe("delivered");

    const staleId = await makeTask(desk, auth, project, "旧运行", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${staleId}/start`, {})).status).toBe(200);
    const staleRun = desk.store.tasks.getTask(staleId)?.current_run_id ?? "";
    desk.store.tasks.updateTask(staleId, { current_run_id: "run_other", updated_at: new Date().toISOString() });
    await expect(desk.engine.deliverStage(staleId, staleRun, { kind: "agent", name: "开发", stageRunId: staleRun }, { summary: "过期" })).rejects.toMatchObject({
      status: 409,
      code: "not_current",
    });
    expect(desk.store.tasks.getTask(staleId)?.status).not.toBe("done");
    desk.store.tasks.updateTask(staleId, { current_run_id: staleRun, updated_at: new Date().toISOString() });

    const other = await makeTask(desk, auth, project, "另一张", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${other}/start`, {})).status).toBe(200);
    expect((await agent(desk, idleToken, "POST", `/api/agent/v1/tasks/${other}/deliver`, { summary: "串任务" })).status).toBe(403);
    expect(desk.store.tasks.getTask(other)?.status).not.toBe("done");
    for (const pathname of [`/api/agent/v1/tasks/${idleId}/done`, `/api/agent/v1/tasks/${idleId}/accept`]) {
      const denied = await agent(desk, idleToken, "POST", pathname, {});
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe("human_accept_required");
    }
    const patched = await agent(desk, idleToken, "POST", `/api/agent/v1/tasks/${idleId}/progress`, { status: "done" });
    expect(patched.status).toBe(403);
    expect(await errorCode(patched)).toBe("human_accept_required");
    const humanPatch = await json(desk, auth, "PATCH", `/api/tasks/${idleId}`, { status: "done" });
    expect(humanPatch.status).toBe(403);
    expect(await errorCode(humanPatch)).toBe("human_accept_required");
    const reviewPatch = await json(desk, auth, "PATCH", `/api/tasks/${idleId}`, { status: "awaiting_review" });
    expect(reviewPatch.status).toBe(409);
    expect(await errorCode(reviewPatch)).toBe("workflow_managed");
    expect(desk.store.tasks.getTask(idleId)?.status).not.toBe("done");
  });

  it("unlocks a whole-task blocks dependency when the upstream archive or trailing delay completes", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "依赖", connectionId, 0);
    const upstreamId = await makeTemplate(desk, auth, [
      stage("人工试用", "human_only", 0),
      stage("Agent 归档", "agent_auto", 1),
    ]);
    const downstreamId = await makeTemplate(desk, auth, [stage("下游", "agent_auto", 0)]);
    const upstream = await makeTask(desk, auth, project, "上游", upstreamId);
    const downstream = await makeTask(desk, auth, project, "下游", downstreamId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
    const trial = desk.store.workflow.listTaskStages(upstream)[0]!;
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/stages/${trial.id}/approve`, {
      summary: "试用通过",
      expectedRunId: desk.store.tasks.getTask(upstream)?.current_run_id,
    })).status).toBe(200);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    const archiveRun = desk.store.tasks.getTask(upstream)?.current_run_id ?? "";
    await desk.engine.deliverStage(upstream, archiveRun, { kind: "agent", name: "归档", stageRunId: archiveRun }, { summary: "归档完成" });
    expect(desk.store.tasks.getTask(upstream)?.status).toBe("done");
    await until(async () => (await load(desk, auth, downstream)).task.workflowState === "running");

    let clock = new Date("2026-06-01T00:00:00.000Z");
    const timedSession = new FakeSession();
    timedSession.holdWaits = true;
    const timed = await boot(timedSession, () => clock);
    const timedAuth = await login(timed.app, timed.passphrase);
    const timedConnection = await connect(timed, timedAuth);
    const timedProject = await makeProject(timed, timedAuth, "定时依赖", timedConnection, 0);
    const delayId = await makeTemplate(timed, timedAuth, [stage("上游等", "delay", 0, { delaySeconds: 60 })]);
    const afterId = await makeTemplate(timed, timedAuth, [stage("下游", "agent_auto", 0)]);
    const source = await makeTask(timed, timedAuth, timedProject, "定时上游", delayId);
    const target = await makeTask(timed, timedAuth, timedProject, "定时下游", afterId);
    expect((await json(timed, timedAuth, "POST", `/api/tasks/${source}/links`, {
      targetTaskId: target,
      relation: "blocks",
    })).status).toBe(201);
    expect((await json(timed, timedAuth, "POST", `/api/tasks/${target}/start`, {})).status).toBe(200);
    expect((await json(timed, timedAuth, "POST", `/api/tasks/${source}/start`, {})).status).toBe(200);
    clock = new Date("2026-06-01T00:01:00.000Z");
    await timed.engine.processDueTimers(clock);
    expect(timed.store.tasks.getTask(source)?.status).toBe("done");
    await until(async () => (await load(timed, timedAuth, target)).task.workflowState === "running");
  });

  it("keeps waking later dependents and draining slots when the first blocked dependent refuses a due final delay", async () => {
    await expectBlockedDependentDoesNotStopTheBatch("enter");
    await expectBlockedDependentDoesNotStopTheBatch("timer");
  });

  it("restarts after a committed completion and still wakes later dependents when the first blocked due delay refuses", async () => {
    await expectBlockedDependentDoesNotStopRecovery();
  });

  it("leaves plain tasks and historical awaiting_review workflows for a human accept", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "无流程", null, 0);
    const minted = await json(desk, auth, "POST", "/api/tokens", { name: "记录员" });
    const secret = ((await minted.json()) as { secret: string }).secret;
    const plain = await makeTask(desk, auth, project, "普通任务", null);
    expect((await load(desk, auth, plain)).acceptanceAction).toBeNull();
    const submitted = await agent(desk, secret, "POST", `/api/agent/v1/tasks/${plain}/submit`, { note: "请看" });
    expect(submitted.status).toBe(200);
    expect(desk.store.tasks.getTask(plain)?.status).toBe("awaiting_review");
    expect(desk.store.tasks.getTask(plain)?.status).not.toBe("done");
    expect((await load(desk, auth, plain)).acceptanceAction).toEqual({ kind: "accept_task", stageId: null, expectedRunId: null });
    expect((await json(desk, auth, "POST", `/api/tasks/${plain}/accept`, {})).status).toBe(200);
    const plainDone = desk.store.tasks.getTask(plain)!;
    expect(plainDone).toMatchObject({ status: "done", completed_at: plainDone.updated_at });
    const edit = await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { title: "更新标题", completedAt: "1900-01-01T00:00:00.000Z" });
    expect(edit.status).toBe(200);
    expect(await edit.json()).toMatchObject({ task: { title: "更新标题", completedAt: plainDone.updated_at } });
    const reopen = await json(desk, auth, "PATCH", `/api/tasks/${plain}`, { status: "backlog" });
    expect(reopen.status).toBe(200);
    expect(await reopen.json()).toMatchObject({ task: { status: "backlog", completedAt: null } });

    const connectionId = await connect(desk, auth);
    const flowProject = await makeProject(desk, auth, "历史", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const historical = await makeTask(desk, auth, flowProject, "残留待验收", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${historical}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(historical)?.current_run_id ?? "";
    const now = new Date().toISOString();
    desk.store.runs.updateStageRun(runId, { status: "delivered", delivery_summary: "历史交付", finished_at: now, updated_at: now });
    desk.store.workflow.updateTaskStage(desk.store.workflow.listTaskStages(historical)[0]!.id, { status: "delivered", updated_at: now });
    desk.store.tasks.updateTask(historical, {
      status: "awaiting_review",
      workflow_state: "waiting_human",
      current_run_id: runId,
      updated_at: now,
    });
    const file = desk.store.db.name;
    opened.pop();
    await desk.close();
    const reopened = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: path.dirname(file), FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => new FakeSession(), waitTimeoutMs: 30, timerPollMs: 0 },
    );
    opened.push({ root: path.dirname(path.dirname(file)), close: () => reopened.close() });
    expect(reopened.store.tasks.getTask(historical)).toMatchObject({
      status: "awaiting_review",
      workflow_state: "waiting_human",
      current_run_id: runId,
    });
    await reopened.start();
    expect(reopened.store.tasks.getTask(historical)).toMatchObject({
      status: "awaiting_review",
      workflow_state: "waiting_human",
    });
    const passphrase = fixturePassphrase(reopened.store);
    const nextAuth = await login(reopened.app, passphrase);
    const restored = await load(reopened, nextAuth, historical);
    expect(restored.acceptanceAction).toEqual({ kind: "accept_task", stageId: restored.stages[0]!.id, expectedRunId: runId });
    const accepted = await json(reopened, nextAuth, "POST", `/api/tasks/${historical}/accept`, { expectedRunId: runId });
    expect(accepted.status).toBe(200);
    expect(reopened.store.tasks.getTask(historical)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  });

  it("lets a human reject an auto-completed task back open", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "完成后打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "归档", stageRunId: runId }, { summary: "先完成" });
    expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const before = session.creates.length;
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/reject`, {
      targetStageId: stageId,
      reason: "重做归档",
      expectedRunId: null,
    });
    expect(rejected.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("completed");
    expect(session.creates.length).toBe(before + 1);
  });

  it("rejects delivery after a person marks the running last stage blocked, then completes once cleared", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "人工受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "看板受阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "归档");
    const tokensBefore = liveTokens(desk, taskId);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });

    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: runId });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后归档" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "解除后归档" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
  });

  it("keeps a human block on a trailing agent_human stage through idle, then completes after it is cleared", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "人机受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("澄清", "agent_human", 0)]);
    const taskId = await makeTask(desk, auth, project, "回合不能解阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "澄清");
    const tokensBefore = liveTokens(desk, taskId);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });

    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: runId });

    session.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "awaiting_delivery",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "awaiting_delivery", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "awaiting_delivery",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "awaiting_delivery", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "awaiting_delivery", current_run_id: runId });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后完成" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "解除后完成" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
    const accepted = desk.store.collaboration.listActivity(taskId).find((row) => row.kind === "accepted");
    expect(accepted?.body).toContain("完成最后阶段，流程已完成。");
  });

  it("keeps a human block through a running snapshot after idle until a person clears it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "快照不解阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("澄清", "agent_human", 0)]);
    const taskId = await makeTask(desk, auth, project, "running 不能解阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "澄清");
    const tokensBefore = liveTokens(desk, taskId);

    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "awaiting_delivery",
      current_run_id: runId,
    });

    const agentRow = session.agents[0];
    if (!agentRow) throw new Error("missing agent");
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-29T00:00:01.000Z";
    session.emitAgents();
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_resumed")).toBe(true);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "快照不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后完成" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "解除后完成" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("keeps a human block through a permission round-trip after idle and a running snapshot", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "权限不解阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("澄清", "agent_human", 0)]);
    const taskId = await makeTask(desk, auth, project, "权限往返不能解阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "澄清");
    const tokensBefore = liveTokens(desk, taskId);

    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(() => desk.store.runs.getStageRun(runId)?.status === "awaiting_delivery");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "awaiting_delivery",
      current_run_id: runId,
    });

    const agentRow = session.agents[0];
    if (!agentRow) throw new Error("missing agent");
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-29T00:00:01.000Z";
    session.emitAgents();
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });

    agentRow.pendingPermissions = [{ id: "perm_hold", name: "shell", kind: "exec", title: "需要读夹具", description: null }];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-29T00:00:02.000Z";
    session.emitAgents();
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "blocked");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "blocked",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "permission")).toBe(true);

    agentRow.pendingPermissions = [];
    agentRow.status = "running";
    agentRow.updatedAt = "2026-11-29T00:00:03.000Z";
    session.emitAgents();
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "permission")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "权限往返不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后完成" });
    stopAfter();
    expect(delivered.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "解除后完成" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "permission")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("rejects a blocked autoAdvance=false final delivery and a later accept until the block is cleared", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "门禁受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0, { autoAdvance: false })]);
    const taskId = await makeTask(desk, auth, project, "受阻不能停到待验收", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const token = bindRunToken(desk.store, runId, "归档");
    const tokensBefore = liveTokens(desk, taskId);
    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);

    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该交付" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");
    expect(liveTokens(desk, taskId)).toBe(tokensBefore);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_delivered" || row.kind === "accepted" || row.kind === "awaiting_review")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    const parked = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "停下等人" });
    expect(parked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "awaiting_review",
      workflow_state: "waiting_human",
      current_run_id: runId,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "停下等人" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");

    const reblocked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(reblocked.status).toBe(200);
    expect((await load(desk, auth, taskId)).acceptanceAction).toBeNull();
    const acceptDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    expect(acceptDenied.status).toBe(409);
    expect(await errorCode(acceptDenied)).toBe("workflow_blocked");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_human",
      current_run_id: runId,
    });
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(false);

    const released = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(released.status).toBe(200);
    expect((await load(desk, auth, taskId)).acceptanceAction).toEqual({ kind: "accept_task", stageId, expectedRunId: runId });
    const accepted = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    expect(accepted.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("keeps startup alive when one due timer is blocked and a later task still wakes", async () => {
    const session = new FakeSession();
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await boot(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const project = await makeProject(desk, auth, "启动隔离", null, 0);
    const badId = await makeTemplate(desk, auth, [stage("坏定时", "delay", 0, { delaySeconds: 60 })]);
    const healthyId = await makeTemplate(desk, auth, [stage("好定时", "delay", 0, { delaySeconds: 60 })]);
    const humanId = await makeTemplate(desk, auth, [stage("下游人工", "human_only", 0)]);
    const bad = await makeTask(desk, auth, project, "异常定时", badId);
    const healthy = await makeTask(desk, auth, project, "健康定时", healthyId);
    expect((await json(desk, auth, "POST", `/api/tasks/${bad}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${healthy}/start`, {})).status).toBe(200);
    const badRun = desk.store.tasks.getTask(bad)?.current_run_id ?? "";
    const healthyRun = desk.store.tasks.getTask(healthy)?.current_run_id ?? "";
    expect(desk.store.runs.getStageRun(badRun)?.status).toBe("waiting_timer");
    expect(desk.store.runs.getStageRun(healthyRun)?.status).toBe("waiting_timer");
    const stamped = new Date().toISOString();
    desk.store.tasks.updateTask(bad, { status: "blocked", workflow_state: "blocked", updated_at: stamped });

    const source = await makeTask(desk, auth, project, "已完成上游", null);
    const downstream = await makeTask(desk, auth, project, "等待唤醒", humanId);
    expect((await json(desk, auth, "POST", `/api/tasks/${source}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(downstream)?.workflow_state).toBe("waiting_dependencies");
    desk.store.tasks.updateTask(source, { status: "done", updated_at: stamped });
    expect(desk.store.tasks.getTask(downstream)?.workflow_state).toBe("waiting_dependencies");

    clock = new Date("2026-06-01T00:02:00.000Z");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    });
    try {
      await expect(desk.start()).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(errors.some((line) => line.includes("409") && line.includes("workflow_blocked"))).toBe(true);
    expect(desk.store.tasks.getTask(bad)).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: badRun });
    expect(desk.store.runs.getStageRun(badRun)?.status).toBe("waiting_timer");
    expect(desk.store.collaboration.listActivity(bad).some((row) => row.kind === "accepted" || row.kind === "stage_delivered")).toBe(false);
    expect(desk.store.tasks.getTask(healthy)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(healthyRun)).toMatchObject({ status: "delivered", delivery_summary: "定时等待已到期" });
    expect(desk.store.tasks.getTask(downstream)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
  });

  it("keeps a human block across a non-final delivery so an already-due final delay cannot finish", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "跨阶段定时", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("先做", "agent_auto", 0),
      stage("到点", "delay", 1, { waitUntil: "2020-01-01T00:00:00.000Z" }),
    ]);
    const taskId = await makeTask(desk, auth, project, "受阻后到期不能结单", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stages = desk.store.workflow.listTaskStages(taskId);
    const firstStage = stages[0]!;
    const delayStage = stages[1]!;
    const token = bindRunToken(desk.store, firstRun, "先做");
    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const delivered = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "先做完" });
    stop();
    expect(delivered.status).toBe(200);
    const delayRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(delayRun).not.toBe(firstRun);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_timer",
      current_run_id: delayRun,
      current_stage_id: delayStage.id,
    });
    expect(desk.store.workflow.getTaskStage(firstStage.id)?.status).toBe("delivered");
    expect(desk.store.runs.getStageRun(firstRun)).toMatchObject({ status: "delivered", delivery_summary: "先做完" });
    expect(desk.store.workflow.getTaskStage(delayStage.id)?.status).toBe("active");
    expect(desk.store.runs.getStageRun(delayRun)).toMatchObject({ status: "waiting_timer", delivery_summary: null });
    expect(desk.store.tasks.getTask(taskId)?.status).not.toBe("done");
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).not.toBe("completed");
    expect(events).toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted" || row.kind === "human_unblocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((item) => String(item)).join(" "));
    });
    try {
      await desk.engine.processDueTimers();
    } finally {
      spy.mockRestore();
    }
    expect(errors.some((line) => line.includes("409") && line.includes("workflow_blocked"))).toBe(true);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_timer",
      current_run_id: delayRun,
    });
    expect(desk.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    await desk.engine.processDueTimers();
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(delayRun)).toMatchObject({ status: "delivered", delivery_summary: "定时等待已到期" });
    expect(desk.store.workflow.getTaskStage(delayStage.id)?.status).toBe("delivered");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
  });

  it("keeps a human block on the next agent stage until a person clears it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "跨阶段代理", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("第一段", "agent_auto", 0),
      stage("归档", "agent_auto", 1),
    ]);
    const taskId = await makeTask(desk, auth, project, "受阻后下一段不能结单", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const firstRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stages = desk.store.workflow.listTaskStages(taskId);
    const firstStage = stages[0]!;
    const secondStage = stages[1]!;
    const firstToken = bindRunToken(desk.store, firstRun, "第一段");
    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);

    const advanced = await agent(desk, firstToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "第一段做完" });
    expect(advanced.status).toBe(200);
    const secondRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(secondRun).not.toBe(firstRun);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: secondRun,
      current_stage_id: secondStage.id,
    });
    expect(desk.store.workflow.getTaskStage(firstStage.id)?.status).toBe("delivered");
    expect(desk.store.runs.getStageRun(firstRun)).toMatchObject({ status: "delivered", delivery_summary: "第一段做完" });
    expect(desk.store.workflow.getTaskStage(secondStage.id)?.status).toBe("active");
    expect(desk.store.runs.getStageRun(secondRun)?.status).toBe("running");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked" || row.kind === "accepted")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);

    const secondToken = bindRunToken(desk.store, secondRun, "归档");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, secondToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: secondRun });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: secondRun,
    });
    expect(desk.store.runs.getStageRun(secondRun)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(secondStage.id)?.status).toBe("active");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(false);
    expect(liveTokens(desk, taskId)).toBeGreaterThan(0);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: secondRun });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const finished = await agent(desk, secondToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后归档" });
    stopAfter();
    expect(finished.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(secondRun)).toMatchObject({ status: "delivered", delivery_summary: "解除后归档" });
    expect(desk.store.workflow.getTaskStage(secondStage.id)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("keeps a human block through an auto-reject limit park until a person clears it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "触顶受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent_auto", 0),
      stage("审查", "agent_auto", 1, { defaultRejectPosition: 0 }),
    ], 1);
    const taskId = await makeTask(desk, auth, project, "打回上限不能解阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const devToken = bindRunToken(desk.store, devRun, "开发");
    expect((await agent(desk, devToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "交给审查" })).status).toBe(200);
    const reviewRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const stages = desk.store.workflow.listTaskStages(taskId);
    const reviewStage = stages[1]!;
    expect(desk.store.tasks.getTask(taskId)?.current_stage_id).toBe(reviewStage.id);

    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: reviewRun });

    const reviewToken = bindRunToken(desk.store, reviewRun, "审查");
    const sentBack = await agent(desk, reviewToken, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "先打回" });
    expect(sentBack.status).toBe(200);
    const reworkRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(reworkRun).not.toBe(reviewRun);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      current_stage_id: stages[0]!.id,
      auto_reject_count: 1,
    });
    const reworkToken = bindRunToken(desk.store, reworkRun, "开发再来");
    expect((await agent(desk, reworkToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "再交给审查" })).status).toBe(200);
    const secondReview = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const secondReviewToken = bindRunToken(desk.store, secondReview, "审查二次打回");
    expect((await agent(desk, secondReviewToken, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "第 2 次仍可打回" })).status).toBe(200);
    const secondRework = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    const secondReworkToken = bindRunToken(desk.store, secondRework, "开发第三轮");
    expect((await agent(desk, secondReworkToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "第三轮交付" })).status).toBe(200);
    const parkedRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_stage_id: reviewStage.id,
      current_run_id: parkedRun,
      auto_reject_count: 2,
    });

    const admin = await adminToken(desk, auth, "外部客户端");
    const again = bindRunToken(desk.store, parkedRun, "审查再打回");
    const blocked = await agent(desk, again, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "还是不行" });
    expect(blocked.status).toBe(409);
    expect(await errorCode(blocked)).toBe("auto_reject_limit");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_human",
      current_stage_id: reviewStage.id,
      current_run_id: parkedRun,
      auto_reject_count: 2,
    });
    expect(desk.store.runs.getStageRun(parkedRun)).toMatchObject({ status: "waiting_human", auto_reject_parked: 1 });
    expect(desk.store.workflow.getTaskStage(reviewStage.id)?.status).toBe("active");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked" || row.kind === "accepted")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const delivered = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, {
      stageRunId: parkedRun,
      summary: "受阻不该结单",
    });
    const approved = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewStage.id}/approve`, {
      summary: "受阻不该批准",
      expectedRunId: parkedRun,
    });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: parkedRun });
    stop();
    expect(delivered.status).toBe(409);
    expect(await errorCode(delivered)).toBe("workflow_blocked");
    expect(approved.status).toBe(409);
    expect(await errorCode(approved)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("stage_delivered");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_human",
      current_run_id: parkedRun,
    });
    expect(desk.store.runs.getStageRun(parkedRun)).toMatchObject({ status: "waiting_human", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(reviewStage.id)?.status).toBe("active");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "in_progress",
      workflow_state: "waiting_human",
      current_run_id: parkedRun,
    });
    const eventsAfter: string[] = [];
    const stopAfter = onFolioEvent((event) => {
      if (event.taskId === taskId) eventsAfter.push(event.type);
    });
    const finished = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewStage.id}/approve`, {
      summary: "解除后完成",
      expectedRunId: parkedRun,
    });
    stopAfter();
    expect(finished.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(parkedRun)).toMatchObject({ status: "delivered", delivery_summary: "解除后完成" });
    expect(desk.store.workflow.getTaskStage(reviewStage.id)?.status).toBe("delivered");
    expect(eventsAfter).toEqual(expect.arrayContaining(["stage_delivered", "workflow.completed"]));
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("blocks moving an active resource holder across projects and queues a legacy Done task to Backlog when the destination is full", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    const source = await makeProject(desk, auth, "来源", connection, 0);
    const full = await makeProject(desk, auth, "满槽", connection, 1);
    const template = await makeTemplate(desk, auth, [stage("开发", "agent_auto", 0)]);
    const holder = await makeTask(desk, auth, full, "占槽", template);
    const runningTask = await makeTask(desk, auth, source, "运行中不可迁", template);
    for (const id of [holder, runningTask]) expect((await json(desk, auth, "POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
    const blockedMove = await json(desk, auth, "PATCH", `/api/tasks/${runningTask}`, { projectId: full, keepBoundWorkflow: true });
    expect(blockedMove.status).toBe(409);
    expect(await errorCode(blockedMove)).toBe("resource_claim_active");
    expect(desk.store.tasks.getTask(runningTask)).toMatchObject({ project_id: source, workflow_state: "running" });

    const upstream = await makeTask(desk, auth, full, "前置", null);
    const queuedLegacy = await makeTask(desk, auth, full, "旧完成排队", template);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: queuedLegacy, relation: "blocks",
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${queuedLegacy}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(queuedLegacy)?.workflow_state).toBe("waiting_dependencies");
    desk.store.tasks.updateTask(queuedLegacy, { status: "done", updated_at: desk.store.tasks.getTask(queuedLegacy)!.updated_at });
    expect((await json(desk, auth, "PATCH", `/api/tasks/${upstream}`, { status: "awaiting_review" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(queuedLegacy)).toMatchObject({ status: "backlog", workflow_state: "waiting_slot", current_run_id: null });
    const holderToken = bindRunToken(desk.store, desk.store.tasks.getTask(holder)!.current_run_id!);
    expect((await agent(desk, holderToken, "POST", `/api/agent/v1/tasks/${holder}/deliver`, { summary: "让出槽位" })).status).toBe(200);
    expect(desk.store.tasks.getTask(queuedLegacy)).toMatchObject({ status: "in_progress", workflow_state: "running", project_id: full });
    expect(desk.store.runs.listStageRuns(queuedLegacy)).toMatchObject([{ attempt: 1, status: "running" }]);
  });

  it("keeps a human block when a full project queues the task until a person clears it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const sourceProject = await makeProject(desk, auth, "来源项目", connectionId, 1);
    const fullProject = await makeProject(desk, auth, "只留一个槽", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const sourceHolder = await makeTask(desk, auth, sourceProject, "来源占槽", templateId);
    const holder = await makeTask(desk, auth, fullProject, "占槽", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${sourceHolder}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    const holderRun = desk.store.tasks.getTask(holder)?.current_run_id ?? "";
    expect(desk.store.tasks.getTask(holder)?.workflow_state).toBe("running");

    const taskId = await makeTask(desk, auth, sourceProject, "换项目仍受阻", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_slot");
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "waiting_slot", current_run_id: null });

    const moved = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: fullProject, keepBoundWorkflow: true });
    expect(moved.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_slot",
      project_id: fullProject,
      current_run_id: null,
    });
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked" || row.kind === "accepted")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);

    const holderToken = bindRunToken(desk.store, holderRun, "占槽");
    expect((await agent(desk, holderToken, "POST", `/api/agent/v1/tasks/${holder}/deliver`, { summary: "让出槽位" })).status).toBe(200);
    expect(desk.store.tasks.getTask(holder)).toMatchObject({ status: "done", workflow_state: "completed" });
    const resumedRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(resumedRun).not.toBe("");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: resumedRun,
      current_stage_id: stageId,
    });
    expect(desk.store.runs.getStageRun(resumedRun)?.status).toBe("running");
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("active");

    const token = bindRunToken(desk.store, resumedRun, "归档");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: resumedRun });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: resumedRun });
    expect(desk.store.runs.getStageRun(resumedRun)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    const finished = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后归档" });
    expect(finished.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(resumedRun)).toMatchObject({ status: "delivered", delivery_summary: "解除后归档" });
    expect(desk.store.workflow.getTaskStage(stageId)?.status).toBe("delivered");
    expect(liveTokens(desk, taskId)).toBe(0);
    expect(await inboxHas(desk, auth, taskId, "blocked")).toBe(false);
    expect(await inboxHas(desk, auth, taskId, "awaiting_review")).toBe(false);
  });

  it("keeps a human block through a run failure and send-back, and refuses start on the failed run", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "失败仍受阻", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const admin = await adminToken(desk, auth, "外部客户端");

    async function blockThenFail(title: string): Promise<{ taskId: string; failedRun: string; stageId: string }> {
      const taskId = await makeTask(desk, auth, project, title, templateId);
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      const failedRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      expect(failedRun).not.toBe("");
      const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
      expect(marked.status).toBe(200);
      expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: failedRun });
      endAgentForRun(session, desk, failedRun);
      await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "failed");
      expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "failed", current_run_id: failedRun });
      expect(desk.store.runs.getStageRun(failedRun)?.status).toBe("error");
      expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);
      expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked" || row.kind === "accepted")).toBe(false);
      // 失败之后才到达的报错回执不能改写已经终结的运行。
      session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
      expect(desk.store.runs.getStageRun(failedRun)?.status).toBe("error");
      return { taskId, failedRun, stageId: desk.store.workflow.listTaskStages(taskId)[0]!.id };
    }

    const human = await blockThenFail("人打回");
    const adminTask = await blockThenFail("管理员打回");
    const restarted = await blockThenFail("失败后启动");
    const plainId = await makeTask(desk, auth, project, "纯失败", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${plainId}/start`, {})).status).toBe(200);
    const plainFailed = desk.store.tasks.getTask(plainId)?.current_run_id ?? "";
    endAgentForRun(session, desk, plainFailed);
    await until(() => desk.store.tasks.getTask(plainId)?.workflow_state === "failed");
    expect(desk.store.tasks.getTask(plainId)).toMatchObject({ status: "blocked", workflow_state: "failed", current_run_id: plainFailed });
    expect(desk.store.collaboration.humanBlockMarked(plainId)).toBe(false);
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    expect(session.pendingWaitCount()).toBe(0);

    const rejected = await json(desk, auth, "POST", `/api/tasks/${human.taskId}/stages/${human.stageId}/reject`, {
      reason: "远端已终止，需重做", expectedRunId: human.failedRun,
    });
    expect(rejected.status).toBe(200);
    const humanRun = desk.store.tasks.getTask(human.taskId)?.current_run_id ?? "";
    expect(humanRun).not.toBe("");
    expect(humanRun).not.toBe(human.failedRun);
    expect(desk.store.tasks.getTask(human.taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: humanRun,
    });
    expect(desk.store.runs.getStageRun(humanRun)?.status).toBe("running");
    const humanToken = bindRunToken(desk.store, humanRun, "归档");
    const denied = await agent(desk, humanToken, "POST", `/api/agent/v1/tasks/${human.taskId}/deliver`, { summary: "受阻不该结单" });
    const acceptDenied = await json(desk, auth, "POST", `/api/tasks/${human.taskId}/accept`, { expectedRunId: humanRun });
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(acceptDenied.status).toBe(409);
    expect(await errorCode(acceptDenied)).toBe("workflow_blocked");
    expect(desk.store.tasks.getTask(human.taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: humanRun });
    expect(desk.store.runs.getStageRun(humanRun)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.collaboration.listActivity(human.taskId).some((row) => row.kind === "accepted" || row.kind === "human_unblocked")).toBe(false);

    const adminRejected = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${adminTask.taskId}/stages/${adminTask.stageId}/reject`, {
      reason: "远端已终止，需重做", expectedRunId: adminTask.failedRun,
    });
    expect(adminRejected.status).toBe(200);
    const adminRun = desk.store.tasks.getTask(adminTask.taskId)?.current_run_id ?? "";
    expect(adminRun).not.toBe("");
    expect(adminRun).not.toBe(adminTask.failedRun);
    expect(desk.store.tasks.getTask(adminTask.taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "running",
      current_run_id: adminRun,
    });
    const approved = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${adminTask.taskId}/stages/${adminTask.stageId}/approve`, {
      summary: "受阻不该批准",
      expectedRunId: adminRun,
    });
    expect(approved.status).toBe(409);
    expect(await errorCode(approved)).toBe("workflow_blocked");
    expect(desk.store.tasks.getTask(adminTask.taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: adminRun });
    expect(desk.store.runs.getStageRun(adminRun)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.collaboration.listActivity(adminTask.taskId).some((row) => row.kind === "accepted")).toBe(false);

    const restart = await json(desk, auth, "POST", `/api/tasks/${restarted.taskId}/start`, {});
    expect(restart.status).toBe(409);
    expect(await errorCode(restart)).toBe("send_back_required");
    expect(desk.store.tasks.getTask(restarted.taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "failed",
      current_run_id: restarted.failedRun,
      auto_reject_count: 0,
    });
    expect(desk.store.runs.getStageRun(restarted.failedRun)?.status).toBe("error");
    expect(desk.store.runs.listStageRuns(restarted.taskId)).toHaveLength(1);
    expect(desk.store.collaboration.humanBlockMarked(restarted.taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(restarted.taskId).some((row) => row.kind === "accepted")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${human.taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.collaboration.humanBlockMarked(human.taskId)).toBe(false);
    const finished = await agent(desk, humanToken, "POST", `/api/agent/v1/tasks/${human.taskId}/deliver`, { summary: "解除后归档" });
    expect(finished.status).toBe(200);
    expect(desk.store.tasks.getTask(human.taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(humanRun)).toMatchObject({ status: "delivered", delivery_summary: "解除后归档" });
    expect(desk.store.workflow.getTaskStage(human.stageId)?.status).toBe("delivered");
    expect(liveTokens(desk, human.taskId)).toBe(0);
    expect(desk.store.collaboration.listActivity(human.taskId).some((row) => row.kind === "accepted")).toBe(true);
    expect(await inboxHas(desk, auth, human.taskId, "awaiting_review")).toBe(false);

    const plainReject = await json(desk, auth, "POST", `/api/tasks/${plainId}/stages/${desk.store.runs.getStageRun(plainFailed)!.task_stage_id}/reject`, {
      reason: "远端已终止，需重做", expectedRunId: plainFailed,
    });
    expect(plainReject.status).toBe(200);
    const plainRun = desk.store.tasks.getTask(plainId)?.current_run_id ?? "";
    expect(plainRun).not.toBe(plainFailed);
    expect(desk.store.tasks.getTask(plainId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: plainRun });
    const plainDone = await agent(desk, bindRunToken(desk.store, plainRun, "归档"), "POST", `/api/agent/v1/tasks/${plainId}/deliver`, { summary: "纯失败后完成" });
    expect(plainDone.status).toBe(200);
    expect(desk.store.tasks.getTask(plainId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  });

  it("does not treat a failed run's block as human-held when a full project queues the retry", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "失败后排队", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "纯失败后重做", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const failedRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(failedRun).not.toBe("");
    endAgentForRun(session, desk, failedRun);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "failed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "failed", current_run_id: failedRun });
    expect(desk.store.runs.getStageRun(failedRun)).toMatchObject({ status: "error" });
    expect(desk.store.runs.getStageRun(failedRun)?.error ?? "").toContain("已归档");
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "stage_failed")).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_blocked")).toBe(false);

    const holder = await makeTask(desk, auth, project, "占槽", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    await until(() => desk.store.tasks.getTask(holder)?.workflow_state === "running");
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/reject`, {
      reason: "远端已终止，需重做", expectedRunId: failedRun,
    });
    expect(rejected.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "in_progress",
      workflow_state: "waiting_slot",
      current_run_id: null,
    });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_blocked" || row.kind === "human_unblocked")).toBe(false);
    expect(desk.store.runs.getStageRun(failedRun)?.status).toBe("error");

    const holderRun = desk.store.tasks.getTask(holder)?.current_run_id ?? "";
    expect((await agent(desk, bindRunToken(desk.store, holderRun, "占槽"), "POST", `/api/agent/v1/tasks/${holder}/deliver`, { summary: "让出槽位" })).status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "running");
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(runId).not.toBe("");
    expect(runId).not.toBe(failedRun);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);

    await setPaseoLink(session, desk, connectionId, "disconnected");
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: runId });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_blocked")).toBe(false);

    await setPaseoLink(session, desk, connectionId, "connected");
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "running" && desk.store.runs.getStageRun(runId)?.paseo_unreachable_at == null);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "in_progress", workflow_state: "running", current_run_id: runId });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");

    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const delivered = await agent(desk, bindRunToken(desk.store, runId, "归档"), "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "重做后归档" });
    stop();
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toMatchObject({ task: { status: "done", workflowState: "completed", currentRunId: null } });
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "重做后归档" });
    expect(desk.store.runs.getStageRun(failedRun)?.status).toBe("error");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted")).toBe(true);
    expect(events).toContain("workflow.completed");
    expect(liveTokens(desk, taskId)).toBe(0);
  });

  it("keeps a human block through failure, a full-slot retry, and a short outage until a person clears it", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "人工受阻后排队", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("归档", "agent_auto", 0)]);
    const taskId = await makeTask(desk, auth, project, "人设受阻后重做", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const failedRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(failedRun).not.toBe("");
    const marked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "blocked" });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: failedRun });
    endAgentForRun(session, desk, failedRun);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "failed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "failed", current_run_id: failedRun });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked")).toBe(false);

    const holder = await makeTask(desk, auth, project, "占槽", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    await until(() => desk.store.tasks.getTask(holder)?.workflow_state === "running");
    const stageId = desk.store.workflow.listTaskStages(taskId)[0]!.id;
    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/reject`, {
      reason: "远端已终止，需重做", expectedRunId: failedRun,
    });
    expect(rejected.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_slot",
      current_run_id: null,
    });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked")).toBe(false);

    const holderRun = desk.store.tasks.getTask(holder)?.current_run_id ?? "";
    expect((await agent(desk, bindRunToken(desk.store, holderRun, "占槽"), "POST", `/api/agent/v1/tasks/${holder}/deliver`, { summary: "让出槽位" })).status).toBe(200);
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "running");
    const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    expect(runId).not.toBe("");
    expect(runId).not.toBe(failedRun);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: runId });
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);

    await setPaseoLink(session, desk, connectionId, "disconnected");
    await until(() => Boolean(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at));
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "blocked", current_run_id: runId });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked")).toBe(false);

    await setPaseoLink(session, desk, connectionId, "connected");
    await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "running" && desk.store.runs.getStageRun(runId)?.paseo_unreachable_at == null);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: runId });
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(true);
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("running");
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "human_unblocked")).toBe(false);

    const token = bindRunToken(desk.store, runId, "归档");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "受阻不该结单" });
    const humanDenied = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: runId });
    stop();
    expect(denied.status).toBe(409);
    expect(await errorCode(denied)).toBe("workflow_blocked");
    expect(humanDenied.status).toBe(409);
    expect(await errorCode(humanDenied)).toBe("workflow_blocked");
    expect(events).not.toContain("workflow.completed");
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "blocked", workflow_state: "running", current_run_id: runId });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "running", delivery_summary: null });
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "accepted" || row.kind === "human_unblocked")).toBe(false);

    const cleared = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "in_progress" });
    expect(cleared.status).toBe(200);
    expect(desk.store.collaboration.humanBlockMarked(taskId)).toBe(false);
    const finished = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "解除后归档" });
    expect(finished.status).toBe(200);
    expect(await finished.json()).toMatchObject({ task: { status: "done", workflowState: "completed", currentRunId: null } });
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({ status: "delivered", delivery_summary: "解除后归档" });
    expect(liveTokens(desk, taskId)).toBe(0);
  });
});

async function expectBlockedDependentDoesNotStopTheBatch(mode: "enter" | "timer"): Promise<void> {
  const session = new FakeSession();
  session.holdWaits = true;
  let clock = new Date("2026-06-01T00:00:00.000Z");
  const desk = await boot(session, () => clock);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, `双下游-${mode}`, connectionId, 1);
  const agentId = await makeTemplate(desk, auth, [stage("占槽", "agent_auto", 0)]);
  const holder = await makeTask(desk, auth, project, "占槽", agentId);
  const queued = await makeTask(desk, auth, project, "排队", agentId);
  expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
  // 占槽任务已结束，但没有走过引擎的槽位清理。上游结单必须自己把这条队列拉起来。
  desk.store.tasks.updateTask(holder, {
    status: "done",
    workflow_state: "completed",
    current_run_id: null,
    updated_at: clock.toISOString(),
  });
  expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
  expect(activeRunningTaskCount(desk.store, project)).toBe(0);

  const blockedId = await makeTemplate(desk, auth, [stage("受阻到期", "delay", 0, { waitUntil: "2020-01-01T00:00:00.000Z" })]);
  const healthyId = await makeTemplate(desk, auth, [stage("健康人工", "human_only", 0)]);
  const upstreamId = await makeTemplate(desk, auth, [
    stage("上游到期", "delay", 0, mode === "enter" ? { waitUntil: "2020-01-01T00:00:00.000Z" } : { delaySeconds: 60 }),
  ]);
  const upstream = await makeTask(desk, auth, project, "上游", upstreamId);
  const blocked = await makeTask(desk, auth, project, "受阻下游", blockedId);
  const healthy = await makeTask(desk, auth, project, "健康下游", healthyId);
  expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: blocked, relation: "blocks" })).status).toBe(201);
  expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: healthy, relation: "blocks" })).status).toBe(201);
  desk.store.db.prepare("UPDATE task_links SET created_at = ? WHERE target_task_id = ?").run("2020-01-01T00:00:00.000Z", blocked);
  desk.store.db.prepare("UPDATE task_links SET created_at = ? WHERE target_task_id = ?").run("2020-01-02T00:00:00.000Z", healthy);
  expect(desk.engine.dependentTaskIds(upstream)).toEqual([blocked, healthy]);
  expect((await json(desk, auth, "POST", `/api/tasks/${blocked}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${healthy}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(blocked)?.workflow_state).toBe("waiting_dependencies");
  expect(desk.store.tasks.getTask(healthy)?.workflow_state).toBe("waiting_dependencies");
  expect((await json(desk, auth, "PATCH", `/api/tasks/${blocked}`, { status: "blocked" })).status).toBe(200);
  expect(desk.store.tasks.getTask(blocked)).toMatchObject({ status: "blocked", workflow_state: "waiting_dependencies" });

  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map((item) => String(item)).join(" "));
  });
  try {
    if (mode === "enter") {
      const started = await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {});
      expect(started.status).toBe(200);
      const body = (await started.json()) as { task: { status: string; workflowState: string; currentRunId: string | null } };
      expect(body.task).toMatchObject({ status: "done", workflowState: "completed", currentRunId: null });
    } else {
      expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
      expect(desk.store.tasks.getTask(upstream)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_timer" });
      expect(desk.store.tasks.getTask(healthy)?.workflow_state).toBe("waiting_dependencies");
      clock = new Date("2026-06-01T00:02:00.000Z");
      await desk.engine.processDueTimers(clock);
    }
    expect(desk.store.tasks.getTask(upstream)).toMatchObject({
      status: "done",
      workflow_state: "completed",
      current_run_id: null,
    });
    const upstreamRun = desk.store.runs.listStageRuns(upstream)[0];
    expect(upstreamRun).toMatchObject({ status: "delivered", delivery_summary: "定时等待已到期" });
    expect(desk.store.workflow.getTaskStage(desk.store.workflow.listTaskStages(upstream)[0]!.id)?.status).toBe("delivered");
    expect(desk.store.collaboration.listActivity(upstream).some((row) => row.kind === "stage_delivered")).toBe(true);
    expect(desk.store.collaboration.listActivity(upstream).some((row) => row.kind === "accepted" && row.body.includes("完成最后阶段，流程已完成。"))).toBe(true);
    expect(await inboxHas(desk, auth, upstream, "awaiting_review")).toBe(false);

    await until(async () => desk.store.tasks.getTask(healthy)?.workflow_state === "waiting_human");
    await until(async () => desk.store.tasks.getTask(queued)?.workflow_state === "running");
    expect(desk.store.tasks.getTask(healthy)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
    expect(desk.store.tasks.getTask(healthy)?.workflow_state).not.toBe("waiting_dependencies");
    expect(activeRunningTaskCount(desk.store, project)).toBe(1);
    expect(errors.some((line) => line.includes("409") && line.includes("workflow_blocked"))).toBe(true);

    const delayRun = desk.store.tasks.getTask(blocked)?.current_run_id ?? "";
    expect(delayRun).not.toBe("");
    expect(desk.store.tasks.getTask(blocked)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_timer",
      current_run_id: delayRun,
    });
    expect(desk.store.tasks.getTask(blocked)?.status).not.toBe("done");
    expect(desk.store.tasks.getTask(blocked)?.workflow_state).not.toBe("completed");
    expect(desk.store.runs.getStageRun(delayRun)).toMatchObject({ status: "waiting_timer", delivery_summary: null });
    expect(desk.store.workflow.getTaskStage(desk.store.workflow.listTaskStages(blocked)[0]!.id)?.status).toBe("active");
    expect(desk.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted" || row.kind === "stage_delivered")).toBe(false);
    expect(await inboxHas(desk, auth, blocked, "blocked")).toBe(true);
    expect(await inboxHas(desk, auth, blocked, "awaiting_review")).toBe(false);

    await desk.engine.processDueTimers(new Date("2026-06-01T00:03:00.000Z"));
    expect(desk.store.tasks.getTask(blocked)).toMatchObject({ status: "blocked", workflow_state: "waiting_timer", current_run_id: delayRun });
    expect(desk.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");
    expect(desk.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted")).toBe(false);

    expect((await json(desk, auth, "PATCH", `/api/tasks/${blocked}`, { status: "in_progress" })).status).toBe(200);
    await desk.engine.processDueTimers(new Date("2026-06-01T00:04:00.000Z"));
    expect(desk.store.tasks.getTask(blocked)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(desk.store.runs.getStageRun(delayRun)).toMatchObject({ status: "delivered", delivery_summary: "定时等待已到期" });
    expect(desk.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted")).toBe(true);
    expect(desk.store.tasks.getTask(healthy)?.workflow_state).toBe("waiting_human");
    expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("running");
  } finally {
    spy.mockRestore();
  }
}

async function expectBlockedDependentDoesNotStopRecovery(): Promise<void> {
  const session = new FakeSession();
  session.holdWaits = true;
  const clock = new Date("2026-06-01T00:00:00.000Z");
  const desk = await boot(session, () => clock);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, "重启双下游", connectionId, 1);
  const agentId = await makeTemplate(desk, auth, [stage("占槽", "agent_auto", 0)]);
  const holder = await makeTask(desk, auth, project, "占槽", agentId);
  const queued = await makeTask(desk, auth, project, "排队", agentId);
  expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
  const now = clock.toISOString();
  const holderRun = desk.store.tasks.getTask(holder)?.current_run_id;
  if (holderRun) desk.store.runs.updateStageRun(holderRun, { status: "canceled", finished_at: now, updated_at: now });
  // 占槽任务已结束，但没有走过引擎的槽位清理。重启恢复必须自己把这条队列拉起来。
  desk.store.tasks.updateTask(holder, {
    status: "done",
    workflow_state: "completed",
    current_run_id: null,
    updated_at: now,
  });
  expect(desk.store.tasks.getTask(queued)?.workflow_state).toBe("waiting_slot");
  expect(activeRunningTaskCount(desk.store, project)).toBe(0);

  const blockedId = await makeTemplate(desk, auth, [stage("受阻到期", "delay", 0, { waitUntil: "2020-01-01T00:00:00.000Z" })]);
  const healthyId = await makeTemplate(desk, auth, [stage("健康人工", "human_only", 0)]);
  const upstreamId = await makeTemplate(desk, auth, [stage("上游到期", "delay", 0, { delaySeconds: 3600 })]);
  const upstream = await makeTask(desk, auth, project, "上游", upstreamId);
  const blocked = await makeTask(desk, auth, project, "受阻下游", blockedId);
  const healthy = await makeTask(desk, auth, project, "健康下游", healthyId);
  expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: blocked, relation: "blocks" })).status).toBe(201);
  expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: healthy, relation: "blocks" })).status).toBe(201);
  expect((await json(desk, auth, "POST", `/api/tasks/${blocked}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${healthy}/start`, {})).status).toBe(200);
  expect((await json(desk, auth, "PATCH", `/api/tasks/${blocked}`, { status: "blocked" })).status).toBe(200);
  // 结单事务已经提交，进程在唤醒下游之前退出。重启看到的就是这份库。
  desk.store.tasks.updateTask(upstream, {
    status: "done",
    workflow_state: "completed",
    current_run_id: null,
    updated_at: now,
  });
  desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", blocked);
  desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2020-01-02T00:00:00.000Z", healthy);
  expect(desk.store.tasks.getTask(upstream)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  expect(desk.store.tasks.getTask(blocked)).toMatchObject({ status: "blocked", workflow_state: "waiting_dependencies" });
  expect(desk.store.tasks.getTask(healthy)?.workflow_state).toBe("waiting_dependencies");
  expect(desk.store.tasks.listTasksByWorkflowState("waiting_dependencies").map((task) => task.id)).toEqual([blocked, healthy]);

  const root = desk.root;
  const dataDir = desk.dataDir;
  const passphrase = desk.passphrase;
  await desk.close();
  const nextSession = new FakeSession();
  nextSession.holdWaits = true;
  const reopened = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => nextSession, waitTimeoutMs: 30, timerPollMs: 0, now: () => clock },
  );
  const slot = opened.findIndex((item) => item.root === root);
  const wrapped = { root, close: () => reopened.close() };
  if (slot >= 0) opened[slot] = wrapped;
  else opened.push(wrapped);

  const errors: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map((item) => String(item)).join(" "));
  });
  try {
    await expect(reopened.start()).resolves.toBeUndefined();
    const nextAuth = await login(reopened.app, passphrase);
    expect(reopened.store.tasks.getTask(upstream)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(reopened.store.tasks.getTask(healthy)).toMatchObject({ status: "awaiting_review", workflow_state: "waiting_human" });
    expect(reopened.store.tasks.getTask(healthy)?.workflow_state).not.toBe("waiting_dependencies");
    expect(reopened.store.tasks.getTask(queued)?.workflow_state).toBe("running");
    expect(reopened.store.tasks.getTask(queued)?.workflow_state).not.toBe("waiting_slot");
    expect(activeRunningTaskCount(reopened.store, project)).toBe(1);
    expect(errors.some((line) => line.includes("409") && line.includes("workflow_blocked"))).toBe(true);

    const delayRun = reopened.store.tasks.getTask(blocked)?.current_run_id ?? "";
    expect(delayRun).not.toBe("");
    expect(reopened.store.tasks.getTask(blocked)).toMatchObject({
      status: "blocked",
      workflow_state: "waiting_timer",
      current_run_id: delayRun,
    });
    expect(reopened.store.tasks.getTask(blocked)?.status).not.toBe("done");
    expect(reopened.store.tasks.getTask(blocked)?.workflow_state).not.toBe("completed");
    expect(reopened.store.runs.getStageRun(delayRun)).toMatchObject({ status: "waiting_timer", delivery_summary: null });
    expect(reopened.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted" || row.kind === "stage_delivered")).toBe(false);
    expect(await inboxHas(reopened, nextAuth, blocked, "blocked")).toBe(true);
    expect(await inboxHas(reopened, nextAuth, blocked, "awaiting_review")).toBe(false);

    await reopened.engine.processDueTimers(new Date("2026-06-01T00:03:00.000Z"));
    expect(reopened.store.tasks.getTask(blocked)).toMatchObject({ status: "blocked", workflow_state: "waiting_timer", current_run_id: delayRun });
    expect(reopened.store.runs.getStageRun(delayRun)?.status).toBe("waiting_timer");
    expect(reopened.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted")).toBe(false);

    expect((await json(reopened, nextAuth, "PATCH", `/api/tasks/${blocked}`, { status: "in_progress" })).status).toBe(200);
    await reopened.engine.processDueTimers(new Date("2026-06-01T00:04:00.000Z"));
    expect(reopened.store.tasks.getTask(blocked)).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
    expect(reopened.store.runs.getStageRun(delayRun)).toMatchObject({ status: "delivered", delivery_summary: "定时等待已到期" });
    expect(reopened.store.collaboration.listActivity(blocked).some((row) => row.kind === "accepted")).toBe(true);
    expect(reopened.store.tasks.getTask(healthy)?.workflow_state).toBe("waiting_human");
    expect(reopened.store.tasks.getTask(queued)?.workflow_state).toBe("running");
  } finally {
    spy.mockRestore();
  }
}

async function boot(session: FakeSession, now?: () => Date): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-auto-complete-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
  connectionId: string | null,
  maxConcurrency: number,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    ...(connectionId ? { defaultConnectionId: connectionId, defaultCwd: "/work/app" } : {})
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[], maxRejects = 3): Promise<string> {
  const needsCatalog = stages.some((item) => {
    if (!item || typeof item !== "object" || !("kind" in item)) return false;
    return item.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `自动完成-${stages.length}-${Math.random().toString(36).slice(2, 8)}`,
    maxRejects,
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    reuseStageAgent: false,
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function stage(
  name: string,
  kind: "agent_auto" | "agent_human" | "human_only" | "delay",
  position: number,
  extra: Record<string, unknown> = {},
) {
  const storedKind = kind === "human_only" || kind === "delay" ? kind : "agent";
  if (kind === "delay") {
    const hasAbsoluteWait = Object.prototype.hasOwnProperty.call(extra, "waitUntil") || Object.prototype.hasOwnProperty.call(extra, "waitUntilTime");
    return {
      name,
      kind: storedKind,
      position,
      autoAdvance: true,
      ...(hasAbsoluteWait ? {} : { delaySeconds: 60 }),
      ...extra,
    };
  }
  const auto = kind === "human_only" ? false : true;
  return {
    name,
    kind: storedKind,
    position,
    promptTemplate: `${name}角色`,
    ...(kind === "human_only" ? {} : { modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] }),
    autoAdvance: auto,
    ...extra,
  };
}

async function makeTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  projectId: string,
  title: string,
  templateId: string | null,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "说明",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    acceptanceAction: AcceptanceAction | null;
    task: { status: string; workflowState: string; currentRunId: string | null };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ id: string; status: string; deliverySummary: string | null }>;
  }>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string): Promise<string> {
  const minted = await json(desk, auth, "POST", "/api/tokens", {
    name,
  });
  expect(minted.status).toBe(201);
  const secret = stringField(await minted.json(), "secret");
  expect(secret).not.toBe("");
  return secret;
}

async function mcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<{ task?: { id?: string; status?: string; workflowState?: string; currentRunId?: string | null } }> {
  const response = await agent(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(payload.result?.isError ?? false).toBe(false);
  return JSON.parse(payload.result?.content?.[0]?.text ?? "{}") as { task?: { id?: string; status?: string; workflowState?: string; currentRunId?: string | null } };
}

async function inboxHas(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string, reason: string): Promise<boolean> {
  const body = (await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json()) as { items: Array<{ taskId: string; reason: string }> };
  return body.items.some((item) => item.taskId === taskId && item.reason === reason);
}

async function errorCode(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code ?? "";
}

function objectField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  for (const [name, field] of Object.entries(value)) {
    if (name === key) return field;
  }
  return undefined;
}

function stringField(value: unknown, key: string): string {
  const field = objectField(value, key);
  return typeof field === "string" ? field : "";
}

function liveTokens(desk: OpenedFolio, taskId: string): number {
  const row = desk.store.db.prepare("SELECT COUNT(*) AS n FROM run_tokens WHERE task_id = ? AND revoked_at IS NULL").get(taskId) as { n: number };
  return row.n;
}

/** 真正的远端终结：目录里的代理已归档，运行必须写成失败，而不是待交付。 */
function endAgentForRun(session: FakeSession, desk: OpenedFolio, runId: string): void {
  const agentId = desk.store.runs.getStageRun(runId)?.paseo_agent_id ?? "";
  const agent = session.agents.find((item) => item.id === agentId);
  if (!agent) throw new Error(`missing remote agent for ${runId}`);
  agent.archivedAt = "2026-11-23T06:00:00.000Z";
  agent.updatedAt = "2026-11-23T06:00:00.000Z";
  session.emitAgents();
}

async function setPaseoLink(
  session: FakeSession,
  desk: OpenedFolio,
  connectionId: string,
  status: "connected" | "disconnected",
): Promise<void> {
  session.state = status === "disconnected"
    ? { status, reason: "Transport closed (code 1006)" }
    : { status: "connected" };
  await desk.bridge.pollOnce(connectionId);
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage transitions arrive from the engine's real async path. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
