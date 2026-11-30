import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID, DeskStore } from "../server/db.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("agent reject policy", () => {
  it("defaults new stages to max 3 and no target, ignores a leftover allowAgentReject, and rejects illegal patches without writing", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "默认打回",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        stage("开发", "agent", 0),
        stage("审查", "agent", 1),
      ],
    });
    expect(created.status).toBe(201);
    const template = (await created.json()) as { template: { id: string; stages: PolicyStage[] } };
    expect(template.template.stages.map(policyOf)).toEqual([
      { maxRejects: 3, defaultRejectPosition: null },
      { maxRejects: 3, defaultRejectPosition: null },
    ]);
    expect(template.template.stages.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);
    const saved = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      stages: [
        stage("开发", "agent", 0),
        { ...stage("审查", "agent", 1), allowAgentReject: false, maxRejects: 5, defaultRejectPosition: 0 },
      ],
    });
    expect(saved.status).toBe(200);
    const next = ((await saved.json()) as { template: { stages: PolicyStage[] } }).template.stages;
    expect(policyOf(next[1]!)).toEqual({ maxRejects: 5, defaultRejectPosition: 0 });
    expect(next.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);
    const before = next.map((item) => item.id);
    for (const maxRejects of [0, 21, 1.5]) {
      const rejected = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
        stages: [
          stage("开发", "agent", 0),
          { ...stage("审查", "agent", 1), maxRejects, defaultRejectPosition: 0 },
        ],
      });
      expect(rejected.status).toBe(400);
    }
    const late = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      stages: [
        stage("开发", "agent", 0),
        { ...stage("审查", "agent", 1), maxRejects: 5, defaultRejectPosition: 1 },
      ],
    });
    expect(late.status).toBe(400);
    const again = await (await desk.app.request(`http://localhost/api/templates/${template.template.id}`, authed(auth))).json() as { template: { stages: PolicyStage[] } };
    expect(again.template.stages.map((item) => item.id)).toEqual(before);
    expect(policyOf(again.template.stages[1]!)).toEqual({ maxRejects: 5, defaultRejectPosition: 0 });
  });

  it("lets a review run token reject to development and revokes the old bearer", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("独立审查", "agent", 1), defaultRejectPosition: 0 },
    ]);
    const taskId = await makeTask(desk, auth, project, "要打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    const reviewToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const reviewStage = desk.store.listTaskStages(taskId).find((item) => item.position === 1);
    const devStage = desk.store.listTaskStages(taskId).find((item) => item.position === 0);
    const before = session.creates.length;
    const reason = "测试没覆盖打回边界";
    const called = await mcp(desk, reviewToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason, targetStageId: devStage?.id },
    });
    expect(called.result?.isError).not.toBe(true);
    expect(session.creates).toHaveLength(before + 1);
    const task = desk.store.getTask(taskId);
    expect(task?.current_stage_id).toBe(devStage?.id);
    expect(task?.auto_reject_count).toBe(1);
    expect(task?.auto_reject_source_stage_id).toBe(reviewStage?.id);
    const devRuns = desk.store.listStageRuns(taskId).filter((item) => item.task_stage_id === devStage?.id);
    expect(devRuns.map((item) => item.attempt)).toContain(2);
    const comment = desk.store.listComments(taskId).find((item) => item.body === reason);
    expect(comment?.actor_type).toBe("agent");
    expect(comment?.body).toBe(reason);
    expect(session.creates.at(-1)?.options.prompt).toContain(reason);
    const stale = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${reviewToken}` },
    });
    expect(stale.status).toBe(401);

    const omitted = await freshReview(desk, session, auth, project);
    const omittedCall = await mcp(desk, omitted.token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "省略目标" },
    });
    expect(omittedCall.result?.isError).not.toBe(true);
    expect(desk.store.getTask(omitted.taskId)?.current_stage_id).toBe(omitted.devId);
    expect(desk.store.listComments(omitted.taskId).some((item) => item.body === "省略目标")).toBe(true);
  });

  it("parks at the limit, ignores a later idle, and does not resume a parked human stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "上限", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("独立审查", "agent", 1), maxRejects: 1, defaultRejectPosition: 0 },
    ]);
    const taskId = await makeTask(desk, auth, project, "触顶", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "交给审查" });
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const review = desk.store.listTaskStages(taskId).find((item) => item.position === 1);
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 1 WHERE id = ?").run(taskId);
    const creates = session.creates.length;
    const stagesBefore = desk.store.listTaskStages(taskId).map((item) => `${item.id}:${item.status}`).join("|");
    const blocked = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "还是不行" },
    });
    expect(toolStatus(blocked)).toBe(409);
    expect(JSON.stringify(blocked.result)).toContain("auto_reject_limit");
    expect(session.creates).toHaveLength(creates);
    expect(desk.store.listTaskStages(taskId).map((item) => `${item.id}:${item.status}`).join("|")).toBe(stagesBefore);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("waiting_human");
    expect(desk.store.getTask(taskId)?.current_stage_id).toBe(review?.id);
    const parked = desk.store.getStageRun(desk.store.getTask(taskId)?.current_run_id ?? "");
    expect(parked?.auto_reject_parked).toBe(1);
    expect(parked?.status).toBe("waiting_human");
    const dead = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(dead.status).toBe(401);
    const inbox = buildInbox(desk.store).find((item) => item.taskId === taskId);
    expect(inbox?.detail).toContain("自动打回已达上限");
    expect(inbox?.detail).toContain("1/1");
    session.releaseWait({ status: "idle", error: null, lastMessage: "我停了" });
    await flushMicrotasks();
    expect(desk.store.getStageRun(parked?.id ?? "")?.status).not.toBe("awaiting_delivery");
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("waiting_human");

    const human = new FakeSession();
    human.holdWaits = true;
    const humanDesk = await boot(human);
    const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
    const humanConnection = await connect(humanDesk, humanAuth);
    const humanProject = await makeProject(humanDesk, humanAuth, "人机上限", humanConnection);
    const humanTemplate = await makeTemplate(humanDesk, humanAuth, [
      stage("开发实现", "agent", 0),
      { ...stage("口径", "agent", 1), maxRejects: 1, defaultRejectPosition: 0 },
    ]);
    const humanTask = await makeTask(humanDesk, humanAuth, humanProject, "挂起后人仍在跑", humanTemplate);
    expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const first = humanDesk.store.getTask(humanTask)?.current_run_id ?? "";
    await humanDesk.engine.deliverStage(humanTask, first, { kind: "agent", name: "开发实现 #1", stageRunId: first }, { summary: "过" });
    const humanToken = human.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    humanDesk.store.db.prepare("UPDATE tasks SET auto_reject_count = 1 WHERE id = ?").run(humanTask);
    const humanCreates = human.creates.length;
    expect(toolStatus(await mcp(humanDesk, humanToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "口径不对" },
    }))).toBe(409);
    expect(human.creates).toHaveLength(humanCreates);
    const agent = human.agents.at(-1);
    if (!agent) throw new Error("missing agent");
    agent.status = "running";
    human.emitAgents();
    expect(humanDesk.store.getTask(humanTask)?.workflow_state).toBe("waiting_human");
    expect(humanDesk.store.getStageRun(humanDesk.store.getTask(humanTask)?.current_run_id ?? "")?.status).toBe("waiting_human");
  });

  it("keeps a limit park when the error inspect is still in flight", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "迟到错误", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("独立审查", "agent", 1), maxRejects: 1, defaultRejectPosition: 0 },
    ]);
    const taskId = await makeTask(desk, auth, project, "检查未回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "交给审查" });
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 1 WHERE id = ?").run(taskId);
    expect(session.pendingWaitCount()).toBe(2);
    session.releaseWait({ status: "idle", error: null, lastMessage: "开发已交付" });
    await flushMicrotasks();
    expect(session.refreshCalls).toBe(0);
    expect(session.pendingWaitCount()).toBe(1);

    let releaseInspect = (): void => {};
    session.refreshGate = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });
    const creates = session.creates.length;
    session.releaseWait({ status: "error", error: "审查进程崩了", lastMessage: null });
    await untilMicrotask(() => session.refreshCalls === 1);
    const blocked = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "还是不行" },
    });
    expect(toolStatus(blocked)).toBe(409);
    expect(JSON.stringify(blocked.result)).toContain("auto_reject_limit");
    releaseInspect();
    await flushMicrotasks();

    const task = desk.store.getTask(taskId);
    const parked = desk.store.getStageRun(task?.current_run_id ?? "");
    expect(parked?.status).toBe("waiting_human");
    expect(parked?.auto_reject_parked).toBe(1);
    expect(task?.workflow_state).toBe("waiting_human");
    expect(task?.status).toBe("awaiting_review");
    expect(task?.auto_reject_count).toBe(1);
    expect(desk.store.listActivity(taskId).some((item) => item.kind === "stage_failed")).toBe(false);
    expect(session.creates).toHaveLength(creates);
    const inbox = buildInbox(desk.store).find((item) => item.taskId === taskId);
    expect(inbox?.detail).toContain("自动打回已达上限");
    const dead = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(dead.status).toBe(401);
  });

  it("keeps the task reject count when an inner stage delivers and parks the unattended loop", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "嵌套", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("方案设计", "agent", 0),
      { ...stage("开发实现", "agent", 1), maxRejects: 2 },
      { ...stage("独立审查", "agent", 2), maxRejects: 2 },
    ]);
    const taskId = await makeTask(desk, auth, project, "嵌套打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const stages = () => desk.store.listTaskStages(taskId);
    const designId = stages().find((item) => item.position === 0)?.id ?? "";
    const devId = stages().find((item) => item.position === 1)?.id ?? "";
    const reviewId = stages().find((item) => item.position === 2)?.id ?? "";
    const tokenFor = () => session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === taskId).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const deliverCurrent = async (name: string, summary: string) => {
      const runId = desk.store.getTask(taskId)?.current_run_id ?? "";
      await desk.engine.deliverStage(taskId, runId, { kind: "agent", name, stageRunId: runId }, { summary });
    };
    await deliverCurrent("方案设计 #1", "设计完了");
    await deliverCurrent("开发实现 #1", "开发完了");
    const first = await mcp(desk, tokenFor(), "tools/call", {
      name: "reject_stage",
      arguments: { reason: "审查打回开发", targetStageId: devId },
    });
    expect(first.result?.isError).not.toBe(true);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    const inner = await mcp(desk, tokenFor(), "tools/call", {
      name: "reject_stage",
      arguments: { reason: "开发打回设计", targetStageId: designId },
    });
    expect(inner.result?.isError).not.toBe(true);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    await deliverCurrent("方案设计 #2", "设计再交");
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    await deliverCurrent("开发实现 #2", "开发再交");
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    const againToken = tokenFor();
    const creates = session.creates.length;
    const stageSnap = stages().map((item) => `${item.id}:${item.status}`).join("|");
    const parked = await mcp(desk, againToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "审查再次打回", targetStageId: devId },
    });
    expect(toolStatus(parked)).toBe(409);
    expect(session.creates).toHaveLength(creates);
    expect(stages().map((item) => `${item.id}:${item.status}`).join("|")).toBe(stageSnap);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    expect(desk.store.getTask(taskId)?.workflow_state).toBe("waiting_human");
    expect(desk.store.getTask(taskId)?.current_stage_id).toBe(reviewId);
    const run = desk.store.getStageRun(desk.store.getTask(taskId)?.current_run_id ?? "");
    expect(run?.status).toBe("waiting_human");
    expect(run?.auto_reject_parked).toBe(1);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.detail).toContain("自动打回已达上限");
    const dead = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${againToken}` },
    });
    expect(dead.status).toBe(401);
  });

  it("blocks illegal targets and foreign tokens, ignores a leftover switch, and clears only on the agreed events", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "护栏", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("独立审查", "agent", 1), maxRejects: 3 },
    ]);
    const taskId = await makeTask(desk, auth, project, "护栏任务", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devId = desk.store.listTaskStages(taskId).find((item) => item.position === 0)?.id ?? "";
    const reviewId = desk.store.listTaskStages(taskId).find((item) => item.position === 1)?.id ?? "";
    const devRun = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const later = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "打回自己", targetStageId: reviewId },
    });
    expect(toolStatus(later)).toBe(400);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(0);
    const still = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(still.status).toBe(200);
    const missing = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "没目标" } });
    expect(toolStatus(missing)).toBe(400);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(0);

    const listed = await mcp(desk, token, "tools/list", {});
    expect((listed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const onlySwitch = await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentReject: false });
    expect(onlySwitch.status).toBe(400);
    const onlyBody = await onlySwitch.json() as { error: { code: string; message: string } };
    expect(onlyBody.error).toMatchObject({
      code: "bad_field",
      message: "至少改一项打回策略。",
    });
    expect(desk.store.getTaskStage(reviewId)).toMatchObject({ max_rejects: 3, default_reject_position: null });
    const stillListed = await mcp(desk, token, "tools/list", {});
    expect((stillListed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const restKept = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "打回自己", targetStageId: reviewId });
    expect(restKept.status).toBe(400);
    const mcpKept = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "打回自己", targetStageId: reviewId } });
    expect(toolStatus(mcpKept)).toBe(400);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(0);
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    })).status).toBe(200);

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "工人" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const worker = ((await (await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "工人", scope: "task_worker" })).json()) as { secret: string }).secret;
    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "管家", scope: "admin" })).json()) as { secret: string }).secret;
    expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { ownerType: "agent", ownerAgentKey: agentKey })).status).toBe(200);
    expect((await agent(desk, worker, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "工人打回", targetStageId: devId })).status).toBe(403);
    expect((await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "管家打回", targetStageId: devId })).status).toBe(403);
    expect((await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      reason: "走管理口",
      targetStageId: devId,
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    })).status).toBe(403);

    const widened = await json(desk, auth, "PATCH", `/api/tasks/${taskId}/stages/${reviewId}`, { allowAgentReject: false, maxRejects: 5, defaultRejectPosition: 0 });
    expect(widened.status).toBe(200);
    expect(desk.store.getTaskStage(reviewId)?.max_rejects).toBe(5);
    const widenedBody = await widened.json() as { stage: PolicyStage };
    expect(widenedBody.stage).not.toHaveProperty("allowAgentReject");
    const accepted = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "打回开发" } });
    expect(accepted.result?.isError).not.toBe(true);
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBe(reviewId);
    const rewound = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, rewound, { kind: "agent", name: "开发实现 #2", stageRunId: rewound }, { summary: "开发再交" });
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(1);
    const reviewAgain = desk.store.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, reviewAgain, { kind: "agent", name: "独立审查 #2", stageRunId: reviewAgain }, { summary: "审查通过" });
    expect(desk.store.getTask(taskId)?.auto_reject_count).toBe(0);
    expect(desk.store.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();

    const humanTask = await makeTask(desk, auth, project, "人工清零", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const humanDev = desk.store.getTask(humanTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(humanTask, humanDev, { kind: "agent", name: "开发实现 #1", stageRunId: humanDev }, { summary: "过" });
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2, auto_reject_source_stage_id = ? WHERE id = ?").run(reviewId, humanTask);
    const current = desk.store.getTask(humanTask);
    const humanReview = desk.store.listTaskStages(humanTask).find((item) => item.name === "独立审查")?.id ?? "";
    const manual = await json(desk, auth, "POST", `/api/tasks/${humanTask}/stages/${humanReview}/reject`, {
      reason: "人打回当前",
      targetStageId: humanReview,
      expectedRunId: current?.current_run_id,
    });
    expect(manual.status).toBe(200);
    expect(desk.store.getTask(humanTask)?.auto_reject_count).toBe(0);
    expect(desk.store.getTask(humanTask)?.auto_reject_source_stage_id).toBeNull();

    const raised = await makeTask(desk, auth, project, "调高上限", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${raised}/start`, {})).status).toBe(200);
    const raisedDev = desk.store.getTask(raised)?.current_run_id ?? "";
    await desk.engine.deliverStage(raised, raisedDev, { kind: "agent", name: "开发实现 #1", stageRunId: raisedDev }, { summary: "过" });
    const raisedReview = desk.store.listTaskStages(raised).find((item) => item.position === 1)?.id ?? "";
    const raisedDevId = desk.store.listTaskStages(raised).find((item) => item.position === 0)?.id ?? "";
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 3 WHERE id = ?").run(raised);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${raised}/stages/${raisedReview}`, { maxRejects: 5 })).status).toBe(200);
    const raisedToken = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === raised).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const again = await mcp(desk, raisedToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "上限放宽后可以", targetStageId: raisedDevId },
    });
    expect(again.result?.isError).not.toBe(true);
    expect(desk.store.getTask(raised)?.auto_reject_count).toBe(4);

    const parkedTask = await makeTask(desk, auth, project, "挂起不续跑", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${parkedTask}/start`, {})).status).toBe(200);
    const parkedDev = desk.store.getTask(parkedTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(parkedTask, parkedDev, { kind: "agent", name: "开发实现 #1", stageRunId: parkedDev }, { summary: "过" });
    const parkedReview = desk.store.listTaskStages(parkedTask).find((item) => item.position === 1)?.id ?? "";
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 3 WHERE id = ?").run(parkedTask);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${parkedTask}/stages/${parkedReview}`, { maxRejects: 3, defaultRejectPosition: 0 })).status).toBe(200);
    const parkedToken = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === parkedTask).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    expect(toolStatus(await mcp(desk, parkedToken, "tools/call", { name: "reject_stage", arguments: { reason: "到顶" } }))).toBe(409);
    const creates = session.creates.length;
    const runs = desk.store.listStageRuns(parkedTask).length;
    expect((await json(desk, auth, "PATCH", `/api/tasks/${parkedTask}/stages/${parkedReview}`, { maxRejects: 8 })).status).toBe(200);
    expect(session.creates).toHaveLength(creates);
    expect(desk.store.listStageRuns(parkedTask)).toHaveLength(runs);
    expect(desk.store.getTask(parkedTask)?.workflow_state).toBe("waiting_human");
  });

  it("adds the columns to an existing database and only seeds the standard review target on insert", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-reject-migrate-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.pragma("foreign_keys = ON");
    raw.exec(OLD_REJECT_SCHEMA);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧', '', 't0', 't0')").run();
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO workflow_stages(
      id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, created_at, updated_at
    ) VALUES ('stg_old', 'tpl_old', 0, '开发', 'agent_auto', '', '[]', 0, 1, 't0', 't0')`).run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at
    ) VALUES ('tsk_old', 'prj_old', '旧任务', '', 'backlog', 'human', '负责人', '负责人', '', '', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO task_stages(
      id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, status, created_at, updated_at
    ) VALUES ('tstg_old', 'tsk_old', 'stg_old', 0, '开发', 'agent_auto', '', '[]', 0, 1, 'pending', 't0', 't0')`).run();
    raw.prepare(`INSERT INTO stage_runs(
      id, task_id, task_stage_id, attempt, kind, status, candidate_index, fallback_history_json, started_at, updated_at
    ) VALUES ('run_old', 'tsk_old', 'tstg_old', 1, 'agent_auto', 'delivered', 0, '[]', 't0', 't0')`).run();
    raw.close();

    const store = new DeskStore(file);
    const stage = store.listWorkflowStages("tpl_old")[0];
    const taskStage = store.getTaskStage("tstg_old");
    const task = store.getTask("tsk_old");
    const run = store.getStageRun("run_old");
    expect(columnNames(store, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "task_stages")).not.toContain("allow_agent_reject");
    expect(stage?.max_rejects).toBe(3);
    expect(stage?.default_reject_position).toBeNull();
    expect(taskStage?.max_rejects).toBe(3);
    expect(taskStage?.default_reject_position).toBeNull();
    expect(task?.auto_reject_count).toBe(0);
    expect(task?.auto_reject_source_stage_id).toBeNull();
    expect(run?.auto_reject_parked).toBe(0);
    store.close();
    const again = new DeskStore(file);
    expect(again.getTask("tsk_old")?.auto_reject_count).toBe(0);
    expect(again.listWorkflowStages("tpl_old")[0]?.max_rejects).toBe(3);
    expect(columnNames(again, "workflow_stages")).not.toContain("allow_agent_reject");
    again.close();
    rmSync(root, { recursive: true, force: true });

    const fresh = new DeskStore(":memory:");
    expect(columnNames(fresh, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(fresh, "task_stages")).not.toContain("allow_agent_reject");
    expect(seedStandardWorkflowTemplate(fresh).created).toBe(true);
    const review = fresh.listWorkflowStages(STANDARD_TEMPLATE_ID).find((item) => item.name === "独立审查");
    expect(review?.position).toBe(3);
    expect(review?.default_reject_position).toBe(2);
    fresh.db.prepare("UPDATE workflow_stages SET default_reject_position = NULL WHERE id = ?").run(review?.id);
    expect(seedStandardWorkflowTemplate(fresh).created).toBe(false);
    expect(fresh.listWorkflowStages(STANDARD_TEMPLATE_ID).find((item) => item.name === "独立审查")?.default_reject_position).toBeNull();
    fresh.close();
  });

  it("drops a historical allow_agent_reject = 0 column and keeps the other reject fields", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-reject-flag-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.pragma("foreign_keys = ON");
    raw.exec(OLD_FLAGGED_SCHEMA);
    raw.prepare("INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧', '', 't0', 't0')").run();
    raw.prepare("INSERT INTO workflow_templates(id, name, description, created_at, updated_at) VALUES ('tpl_old', '旧模板', '', 't0', 't0')").run();
    raw.prepare(`INSERT INTO tasks(
      id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria,
      auto_reject_count, auto_reject_source_stage_id, created_at, updated_at
    ) VALUES ('tsk_old', 'prj_old', '旧任务', '', 'backlog', 'human', '负责人', '负责人', '', '', 2, 'tstg_pair', 't0', 't0')`).run();
    const stages = [
      ["stg_dev", 0, "开发", "agent_auto", 4, 0],
      ["stg_pair", 1, "协作", "agent_human", 7, null],
      ["stg_human", 2, "验收", "human_only", 2, null],
      ["stg_wait", 3, "等待", "delay", 9, 1],
    ] as const;
    for (const [id, position, name, kind, maxRejects, target] of stages) {
      raw.prepare(`INSERT INTO workflow_stages(
        id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance,
        allow_agent_reject, max_rejects, default_reject_position, created_at, updated_at
      ) VALUES (?, 'tpl_old', ?, ?, ?, '', '[]', 0, 1, 0, ?, ?, 't0', 't0')`).run(id, position, name, kind, maxRejects, target);
      raw.prepare(`INSERT INTO task_stages(
        id, task_id, source_stage_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance,
        allow_agent_reject, max_rejects, default_reject_position, status, created_at, updated_at
      ) VALUES (?, 'tsk_old', ?, ?, ?, ?, '', '[]', 0, 1, 0, ?, ?, 'pending', 't0', 't0')`).run(`t${id}`, id, position, name, kind, maxRejects, target);
    }
    raw.close();

    const store = new DeskStore(file);
    expect(columnNames(store, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "task_stages")).not.toContain("allow_agent_reject");
    expect(store.listWorkflowStages("tpl_old").map((item) => [item.kind, item.max_rejects, item.default_reject_position])).toEqual([
      ["agent", 4, 0],
      ["agent", 7, null],
      ["human_only", 2, null],
      ["delay", 9, 1],
    ]);
    expect(store.listTaskStages("tsk_old").map((item) => [item.kind, item.max_rejects, item.default_reject_position])).toEqual([
      ["agent", 4, 0],
      ["agent", 7, null],
      ["human_only", 2, null],
      ["delay", 9, 1],
    ]);
    expect(store.getTask("tsk_old")).toMatchObject({ auto_reject_count: 2, auto_reject_source_stage_id: "tstg_pair" });
    store.close();
    const again = new DeskStore(file);
    expect(again.getTask("tsk_old")?.auto_reject_count).toBe(2);
    expect(columnNames(again, "task_stages")).not.toContain("allow_agent_reject");
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("still lets a historically closed stage reject, and keeps human reject on human and delay stages", async () => {
    const first = await boot(new FakeSession());
    const auth = await login(first.app, first.passphrase);
    const connectionId = await connect(first, auth);
    const project = await makeProject(first, auth, "旧开关", connectionId);
    const autoTemplate = await makeTemplate(first, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("独立审查", "agent", 1), maxRejects: 4, defaultRejectPosition: 0 },
    ]);
    const humanTemplate = await makeTemplate(first, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("协作确认", "agent", 1), maxRejects: 4, defaultRejectPosition: 0 },
    ]);
    const autoTask = await makeTask(first, auth, project, "历史自动", autoTemplate);
    const humanAgentTask = await makeTask(first, auth, project, "历史协作", humanTemplate);
    const root = first.root;
    const passphrase = first.passphrase;
    const index = opened.indexOf(first);
    if (index >= 0) opened.splice(index, 1);
    await first.close();

    const raw = new Database(path.join(root, "desk", "desk.sqlite"));
    const names = (raw.prepare("PRAGMA table_info(task_stages)").all() as Array<{ name: string }>).map((column) => column.name);
    if (names.includes("allow_agent_reject")) {
      raw.exec("UPDATE workflow_stages SET allow_agent_reject = 0");
      raw.exec("UPDATE task_stages SET allow_agent_reject = 0");
    } else {
      raw.exec("ALTER TABLE workflow_stages ADD COLUMN allow_agent_reject INTEGER NOT NULL DEFAULT 0");
      raw.exec("ALTER TABLE task_stages ADD COLUMN allow_agent_reject INTEGER NOT NULL DEFAULT 0");
    }
    const flagged = raw.prepare("SELECT allow_agent_reject FROM task_stages").all() as Array<{ allow_agent_reject: number }>;
    expect(flagged.length).toBeGreaterThan(0);
    expect(flagged.every((row) => row.allow_agent_reject === 0)).toBe(true);
    raw.close();

    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await reopen(session, root, passphrase);
    expect(columnNames(desk.store, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(desk.store, "task_stages")).not.toContain("allow_agent_reject");
    expect(desk.store.listTaskStages(autoTask).find((item) => item.position === 1)).toMatchObject({
      max_rejects: 4,
      default_reject_position: 0,
    });
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);

    expect((await json(desk, auth, "POST", `/api/tasks/${autoTask}/start`, {})).status).toBe(200);
    const devRun = desk.store.getTask(autoTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(autoTask, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const listed = await mcp(desk, token, "tools/list", {});
    expect((listed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const devId = desk.store.listTaskStages(autoTask).find((item) => item.position === 0)?.id ?? "";
    const called = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "历史关闭仍可打回" },
    });
    expect(called.result?.isError).not.toBe(true);
    expect(JSON.stringify(called)).not.toContain("agent_reject_disabled");
    expect(desk.store.getTask(autoTask)?.current_stage_id).toBe(devId);
    expect(desk.store.getTask(autoTask)?.auto_reject_count).toBe(1);

    expect((await json(desk, auth, "POST", `/api/tasks/${humanAgentTask}/start`, {})).status).toBe(200);
    const humanDevRun = desk.store.getTask(humanAgentTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(humanAgentTask, humanDevRun, { kind: "agent", name: "开发实现 #1", stageRunId: humanDevRun }, { summary: "交给协作" });
    const humanToken = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === humanAgentTask).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const humanListed = await mcp(desk, humanToken, "tools/list", {});
    expect((humanListed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const humanDevId = desk.store.listTaskStages(humanAgentTask).find((item) => item.position === 0)?.id ?? "";
    const rest = await agent(desk, humanToken, "POST", `/api/agent/v1/tasks/${humanAgentTask}/reject`, {
      reason: "协作阶段也能打回",
      targetStageId: humanDevId,
    });
    expect(rest.status).toBe(200);
    expect(desk.store.getTask(humanAgentTask)?.current_stage_id).toBe(humanDevId);

    const context = await agent(desk, humanToken, "GET", `/api/agent/v1/tasks/${humanAgentTask}/context`);
    expect(context.status).toBe(401);
    const detail = await json(desk, auth, "GET", `/api/tasks/${autoTask}`);
    const detailBody = await detail.json() as { stages: PolicyStage[] };
    expect(detail.status).toBe(200);
    expect(detailBody.stages.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);

    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "管家" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "管家", scope: "admin" })).json()) as { secret: string }).secret;
    const adminTools = await mcp(desk, admin, "tools/list", {});
    const createTool = (adminTools.result?.tools ?? []).find((tool) => tool.name === "create_template");
    expect(JSON.stringify(createTool)).not.toContain("allowAgentReject");

    const gateTemplate = await makeTemplate(desk, auth, [
      { name: "等人", kind: "human_only", position: 0, promptTemplate: "" },
      { name: "等待", kind: "delay", position: 1, delaySeconds: 3600 },
    ]);
    const gateTask = await makeTask(desk, auth, project, "人工与定时", gateTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${gateTask}/start`, {})).status).toBe(200);
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2, auto_reject_source_stage_id = ? WHERE id = ?").run(
      desk.store.listTaskStages(gateTask)[0]?.id,
      gateTask,
    );
    const humanStage = desk.store.listTaskStages(gateTask).find((item) => item.kind === "human_only");
    const delayStage = desk.store.listTaskStages(gateTask).find((item) => item.kind === "delay");
    const manual = await json(desk, auth, "POST", `/api/tasks/${gateTask}/stages/${humanStage?.id}/reject`, {
      reason: "人打回人工阶段",
      targetStageId: humanStage?.id,
      expectedRunId: desk.store.getTask(gateTask)?.current_run_id,
    });
    expect(manual.status).toBe(200);
    expect(desk.store.getTask(gateTask)?.auto_reject_count).toBe(0);
    expect(desk.store.getTask(gateTask)?.current_stage_id).toBe(humanStage?.id);
    const approved = await json(desk, auth, "POST", `/api/tasks/${gateTask}/stages/${humanStage?.id}/approve`, {
      summary: "进人等待",
      expectedRunId: desk.store.getTask(gateTask)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    expect(desk.store.getTask(gateTask)?.current_stage_id).toBe(delayStage?.id);
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2 WHERE id = ?").run(gateTask);
    const adminReject = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${gateTask}/stages/${delayStage?.id}/reject`, {
      reason: "管家打回等待",
      targetStageId: humanStage?.id,
      expectedRunId: desk.store.getTask(gateTask)?.current_run_id,
    });
    expect(adminReject.status).toBe(200);
    expect(desk.store.getTask(gateTask)?.auto_reject_count).toBe(0);
    expect(desk.store.getTask(gateTask)?.auto_reject_source_stage_id).toBeNull();
    expect(desk.store.getTask(gateTask)?.current_stage_id).toBe(humanStage?.id);
  });
});

type PolicyStage = {
  id: string;
  maxRejects: number;
  defaultRejectPosition: number | null;
};

function policyOf(stage: PolicyStage) {
  return {
    maxRejects: stage.maxRejects,
    defaultRejectPosition: stage.defaultRejectPosition,
  };
}

function columnNames(store: DeskStore, table: "workflow_stages" | "task_stages"): string[] {
  return (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

async function reopen(session: FakeSession, root: string, passphrase: string): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function freshReview(
  desk: OpenedDesk,
  session: FakeSession,
  auth: { cookie: string; csrf: string },
  project: string,
): Promise<{ taskId: string; token: string; devId: string }> {
  const templateId = await makeTemplate(desk, auth, [
    stage("开发实现", "agent", 0),
    { ...stage("独立审查", "agent", 1), defaultRejectPosition: 0 },
  ]);
  const taskId = await makeTask(desk, auth, project, "省略目标", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const devRun = desk.store.getTask(taskId)?.current_run_id ?? "";
  await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "过" });
  return {
    taskId,
    token: session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "",
    devId: desk.store.listTaskStages(taskId).find((item) => item.position === 0)?.id ?? "",
  };
}

function stage(name: string, kind: "agent", position: number) {
  return {
    name,
    kind,
    position,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
  };
}

async function boot(session: FakeSession): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-reject-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${Math.random()}`, stages, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

function agent(desk: OpenedDesk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function mcp(desk: OpenedDesk, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json() as Promise<{
    result?: { isError?: boolean; tools?: Array<{ name: string }>; content?: Array<{ text?: string }> };
  }>;
}

function toolStatus(body: { result?: { isError?: boolean; content?: Array<{ text?: string }> } }): number {
  if (!body.result?.isError) return 200;
  const text = body.result.content?.[0]?.text ?? "";
  const parsed = JSON.parse(text) as { status?: number };
  return parsed.status ?? 500;
}

async function flushMicrotasks(): Promise<void> {
  for (let step = 0; step < 20; step += 1) await Promise.resolve();
}

async function untilMicrotask(ready: () => boolean): Promise<void> {
  for (let step = 0; step < 30; step += 1) {
    if (ready()) return;
    await Promise.resolve();
  }
  throw new Error("inspect did not start");
}

const OLD_REJECT_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_stages (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  delay_seconds INTEGER,
  wait_until TEXT,
  wait_until_time TEXT,
  wait_timezone TEXT,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  owner_agent_key TEXT,
  reviewer_name TEXT NOT NULL,
  next_action TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  template_id TEXT,
  current_stage_id TEXT,
  workflow_state TEXT NOT NULL DEFAULT 'idle',
  external_ref TEXT,
  external_url TEXT NOT NULL DEFAULT '',
  external_source_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_stage_id TEXT,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  connection_id TEXT,
  cwd TEXT,
  provider TEXT,
  mode_id TEXT,
  thinking_option_id TEXT,
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  delay_seconds INTEGER,
  wait_until TEXT,
  wait_until_time TEXT,
  wait_timezone TEXT,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'active', 'delivered', 'rejected', 'skipped')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE stage_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'waiting_human', 'waiting_timer', 'awaiting_delivery', 'delivered', 'rejected', 'error', 'canceled')),
  connection_id TEXT,
  paseo_agent_id TEXT,
  paseo_agent_title TEXT,
  provider TEXT,
  candidate_index INTEGER NOT NULL DEFAULT 0,
  fallback_history_json TEXT NOT NULL DEFAULT '[]',
  spawn_nonce TEXT,
  unreconciled_nonce TEXT,
  pending_switch_json TEXT,
  cwd TEXT,
  wake_at TEXT,
  delivery_summary TEXT,
  delivered_by TEXT,
  last_message TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
`;

const OLD_FLAGGED_SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE workflow_stages (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  default_reject_position INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  owner_agent_key TEXT,
  reviewer_name TEXT NOT NULL,
  next_action TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  auto_reject_count INTEGER NOT NULL DEFAULT 0,
  auto_reject_source_stage_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_stages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  source_stage_id TEXT,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only', 'delay')),
  prompt_template TEXT NOT NULL DEFAULT '',
  model_candidates_json TEXT NOT NULL DEFAULT '[]',
  isolate_workspace INTEGER NOT NULL DEFAULT 0,
  auto_advance INTEGER NOT NULL DEFAULT 1,
  allow_agent_reject INTEGER NOT NULL DEFAULT 1,
  max_rejects INTEGER NOT NULL DEFAULT 3,
  default_reject_position INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;
