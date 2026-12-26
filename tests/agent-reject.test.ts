import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { FolioStore } from "../server/store/index.js";
import { seedStandardWorkflowTemplate, STANDARD_TEMPLATE_ID } from "../server/store/templates.js";
import { buildInbox } from "../server/domain/inbox.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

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
  it("validates the template-wide budget and snapshots it independently of later template edits", async () => {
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
    const template = (await created.json()) as { template: { id: string; maxRejects: number; rejectLimitPrompt: string; stages: PolicyStage[] } };
    expect(template.template.maxRejects).toBe(3);
    expect(template.template.rejectLimitPrompt).toBe("");
    expect(template.template.stages.map(policyOf)).toEqual([
      { defaultRejectPosition: null },
      { defaultRejectPosition: null },
    ]);
    expect(template.template.stages.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);
    const saved = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      maxRejects: 5,
      rejectLimitPrompt: "  先确认导出约束。\nKeep this line.  ",
      stages: [
        stage("开发", "agent", 0),
        { ...stage("审查", "agent", 1), allowAgentReject: false, maxRejects: "ignored", defaultRejectPosition: 0 },
      ],
    });
    expect(saved.status).toBe(200);
    const savedTemplate = ((await saved.json()) as typeof template).template;
    const next = savedTemplate.stages;
    expect(savedTemplate.maxRejects).toBe(5);
    expect(savedTemplate.rejectLimitPrompt).toBe("先确认导出约束。\nKeep this line.");
    expect(policyOf(next[1]!)).toEqual({ defaultRejectPosition: 0 });
    expect(next[1]).not.toHaveProperty("maxRejects");
    expect(next.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);
    const before = next.map((item) => item.id);
    for (const maxRejects of [0, -1, 21, 1.5, "2", null]) {
      const rejected = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
        maxRejects,
        stages: [
          stage("开发", "agent", 0),
          { ...stage("审查", "agent", 1), maxRejects, defaultRejectPosition: 0 },
        ],
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
    }
    const late = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, {
      stages: [
        stage("开发", "agent", 0),
        { ...stage("审查", "agent", 1), maxRejects: 5, defaultRejectPosition: 1 },
      ],
    });
    expect(late.status).toBe(400);
    const again = await (await desk.app.request(`http://localhost/api/templates/${template.template.id}`, authed(auth))).json() as typeof template;
    expect(again.template.maxRejects).toBe(5);
    for (const rejectLimitPrompt of [false, 13, [], "x".repeat(4001)]) {
      const rejected = await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, { maxRejects: 20, rejectLimitPrompt });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
      expect(desk.store.templates.getWorkflowTemplate(template.template.id)?.max_rejects).toBe(5);
    }
    expect(again.template.stages.map((item) => item.id)).toEqual(before);
    expect(policyOf(again.template.stages[1]!)).toEqual({ defaultRejectPosition: 0 });
    const project = await makeProject(desk, auth, "快照", catalogConnectionFor(desk.store));
    const existing = await makeTask(desk, auth, project, "已有快照", template.template.id);
    expect((await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, { maxRejects: 20 })).status).toBe(200);
    expect(await (await json(desk, auth, "GET", `/api/templates/${template.template.id}`)).json()).toMatchObject({ template: { rejectLimitPrompt: "先确认导出约束。\nKeep this line." } });
    expect((await json(desk, auth, "PATCH", `/api/templates/${template.template.id}`, { rejectLimitPrompt: null })).status).toBe(200);
    const fresh = await makeTask(desk, auth, project, "新快照", template.template.id);
    expect(await (await json(desk, auth, "GET", `/api/tasks/${existing}`)).json()).toMatchObject({
      task: { maxRejects: 5, autoRejectCount: 0, rejectLimitPrompt: "先确认导出约束。\nKeep this line." }, stages: [{ defaultRejectPosition: null }, { defaultRejectPosition: 0 }],
    });
    expect(desk.store.tasks.getTask(fresh)).toMatchObject({ max_rejects: 20, reject_limit_prompt: "" });
  });

  it("uses the custom snapshot after human send-backs on a host without Folio MCP", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
    const credentials = await json(desk, auth, "POST", "/api/tokens", { name: "首读管理令牌" });
    expect(credentials.status).toBe(201);
    const { secret: admin } = await credentials.json() as { secret: string };
    const project = await makeProject(desk, auth, "无 MCP", connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0)], 2);
    const custom = "对齐范围。\nKeep this wording,  including spaces.";
    expect((await json(desk, auth, "PATCH", `/api/templates/${templateId}`, { rejectLimitPrompt: custom })).status).toBe(200);
    const taskId = await makeTask(desk, auth, project, "自定义引导", templateId);
    expect((await json(desk, auth, "PATCH", `/api/templates/${templateId}`, { rejectLimitPrompt: "不应影响旧任务" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    for (const count of [1, 2]) {
      const task = desk.store.tasks.getTask(taskId)!;
      expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${task.current_stage_id}/reject`, { reason: "人工打回", expectedRunId: task.current_run_id })).status).toBe(200);
      expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(count);
    }
    const options = session.creates.at(-1)?.options;
    expect(options?.mcpServers).toBeUndefined();
    expect(options?.env?.FOLIO_TOKEN).toBeUndefined();
    expect(options?.prompt).not.toContain(custom);
    const rules = await stageRules(desk, taskId, admin);
    expect(rules).toMatchObject({ autoRejectCount: 2, maxRejects: 2, hardRejectLimit: 4 });
    expect(rules.rejectLimitGuidance?.split("\n").slice(2).join("\n")).toBe(custom);
  });

  it.each([true, false])("uses the current reject count after workspace lookup (reset during lookup: %s)", async (reset) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "复用工作区", connectionId);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("开发", "agent", 0), isolateWorkspace: true },
      stage("审查", "agent", 1),
    ], 1);
    const taskId = await makeTask(desk, auth, project, "启动期间重置", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const initial = desk.store.tasks.getTask(taskId)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${initial.current_stage_id}/reject`, {
      reason: "人工打回", expectedRunId: initial.current_run_id,
    })).status).toBe(200);
    const task = desk.store.tasks.getTask(taskId)!;
    expect(task.auto_reject_count).toBe(1);
    const devRun = desk.store.runs.getStageRun(task.current_run_id!)!;
    const workspaceId = devRun.paseo_workspace_id;
    expect(workspaceId).toBeTruthy();
    // Simulate an older run whose workspace binding is only available from Paseo.
    desk.store.runs.updateStageRun(devRun.id, { paseo_workspace_id: null, updated_at: devRun.updated_at });

    const gate = Promise.withResolvers<void>();
    session.refreshGate = gate.promise;
    const refreshCalls = session.refreshCalls;
    const creates = session.creates.length;
    const delivery = desk.engine.deliverStage(taskId, devRun.id, { kind: "agent", name: "开发", stageRunId: devRun.id }, { summary: "交给审查" });
    let reviewRunId: string | null;
    try {
      await untilMicrotask(() => session.refreshCalls > refreshCalls);
      reviewRunId = desk.store.tasks.getTask(taskId)!.current_run_id;
      expect(reviewRunId).not.toBe(devRun.id);
      expect(desk.store.runs.getStageRun(reviewRunId!)?.status).toBe("starting");
      expect(session.creates).toHaveLength(creates);
      if (reset) {
        const runIds = desk.store.runs.listStageRuns(taskId).map((run) => run.id);
        expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/reject-count/reset`, {})).status).toBe(200);
        expect(desk.store.tasks.getTask(taskId)).toMatchObject({ auto_reject_count: 0, current_run_id: reviewRunId });
        expect(desk.store.runs.getStageRun(reviewRunId!)?.status).toBe("starting");
        expect(desk.store.runs.listStageRuns(taskId).map((run) => run.id)).toEqual(runIds);
        expect(session.creates).toHaveLength(creates);
      }
    } finally {
      gate.resolve();
      await delivery;
    }
    await desk.bridge.drain();

    expect(session.creates).toHaveLength(creates + 1);
    const options = session.creates.at(-1)!.options;
    expect(options.labels?.["folio.run_id"]).toBe(reviewRunId);
    expect(options.workspaceId).toBe(workspaceId);
    const rules = await stageRules(desk, taskId, options.env!.FOLIO_TOKEN!);
    expect(rules).toMatchObject({ autoRejectCount: reset ? 0 : 1, maxRejects: 1, hardRejectLimit: 2 });
    if (reset) {
      expect(rules.rejectLimitGuidance).toBeNull();
    } else {
      expect(rules.rejectLimitGuidance).toContain("sent back 1 times (guidance threshold: 1; hard limit: 2)");
    }
  });

  it("sets and clears the guide through both admin template transports", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const credentials = await json(desk, auth, "POST", "/api/tokens", { name: "管理模板" });
    expect(credentials.status).toBe(201);
    const { secret: admin } = await credentials.json() as { secret: string };
    const stages = [{ name: "验收", kind: "human_only", position: 0 }];
    const url = "/api/agent/v1/templates";
    const created = await agent(desk, admin, "POST", url, { name: "REST 引导", stages, rejectLimitPrompt: null });
    expect(created.status).toBe(201);
    const { template } = await created.json() as { template: { id: string; rejectLimitPrompt: string } };
    expect(template.rejectLimitPrompt).toBe("");
    const callUpdate = (arguments_: Record<string, unknown>) => mcp(desk, admin, "tools/call", { name: "update_template", arguments: { id: template.id, ...arguments_ } });
    expect(toolStatus(await callUpdate({ rejectLimitPrompt: "  要核对的文字  " }))).toBe(200);
    expect(toolStatus(await callUpdate({ name: "不能保存", rejectLimitPrompt: "x".repeat(4001) }))).toBe(400);
    expect(await (await agent(desk, admin, "GET", `${url}/${template.id}`)).json()).toMatchObject({ template: { name: "REST 引导", rejectLimitPrompt: "要核对的文字" } });
    expect((await agent(desk, admin, "PATCH", `${url}/${template.id}`, { rejectLimitPrompt: "" })).status).toBe(200);
    expect(await (await agent(desk, admin, "GET", `${url}/${template.id}`)).json()).toMatchObject({ template: { rejectLimitPrompt: "" } });
    const boundary = "x".repeat(4000);
    const mcpTemplate = await mcp(desk, admin, "tools/call", {
      name: "create_template", arguments: { name: "MCP 引导", stages, rejectLimitPrompt: ` ${boundary} ` },
    });
    expect(toolStatus(mcpTemplate)).toBe(200);
    expect(desk.store.templates.listWorkflowTemplates().find((row) => row.name === "MCP 引导")?.reject_limit_prompt).toBe(boundary);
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
    const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    await desk.bridge.drain();
    const reviewToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const devStage = desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 0);
    const before = session.creates.length;
    const reason = "测试没覆盖打回边界";
    const called = await mcp(desk, reviewToken, "tools/call", {
      name: "reject_stage",
      arguments: { reason, targetStageId: devStage?.id },
    });
    expect(called.result?.isError).not.toBe(true);
    expect(session.creates).toHaveLength(before + 1);
    const task = desk.store.tasks.getTask(taskId);
    expect(task?.current_stage_id).toBe(devStage?.id);
    expect(task?.auto_reject_count).toBe(1);
    expect(task?.auto_reject_source_stage_id).toBeNull();
    const devRuns = desk.store.runs.listStageRuns(taskId).filter((item) => item.task_stage_id === devStage?.id);
    expect(devRuns.map((item) => item.attempt)).toContain(2);
    const comment = desk.store.collaboration.listComments(taskId).find((item) => item.body === reason);
    expect(comment?.actor_type).toBe("agent");
    expect(comment?.body).toBe(reason);
    const redone = await mcp(desk, session.creates.at(-1)!.options.env!.FOLIO_TOKEN!, "tools/call", { name: "get_task_context", arguments: { mode: "stage" } });
    expect(JSON.parse(redone.result?.content?.[0]?.text ?? "{}")).toMatchObject({ rejection: { reason, commentId: comment?.id } });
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
    expect(desk.store.tasks.getTask(omitted.taskId)?.current_stage_id).toBe(omitted.devId);
    expect(desk.store.collaboration.listComments(omitted.taskId).some((item) => item.body === "省略目标")).toBe(true);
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
      { ...stage("独立审查", "agent", 1), defaultRejectPosition: 0 },
    ], 1);
    const taskId = await makeTask(desk, auth, project, "触顶", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "交给审查" });
    await desk.bridge.drain();
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const review = desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 1);
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2 WHERE id = ?").run(taskId);
    const creates = session.creates.length;
    const stagesBefore = desk.store.workflow.listTaskStages(taskId).map((item) => `${item.id}:${item.status}`).join("|");
    const blocked = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "还是不行" },
    });
    expect(toolStatus(blocked)).toBe(409);
    expect(JSON.stringify(blocked.result)).toContain("auto_reject_limit");
    expect(session.creates).toHaveLength(creates);
    expect(desk.store.workflow.listTaskStages(taskId).map((item) => `${item.id}:${item.status}`).join("|")).toBe(stagesBefore);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_human");
    expect(desk.store.tasks.getTask(taskId)?.current_stage_id).toBe(review?.id);
    const parked = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)?.current_run_id ?? "");
    expect(parked?.auto_reject_parked).toBe(1);
    expect(parked?.status).toBe("waiting_human");
    const dead = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(dead.status).toBe(401);
    const inbox = buildInbox(desk.store).find((item) => item.taskId === taskId);
    expect(inbox?.detail).toContain("自动打回已达硬上限（2/2）");
    const resetPath = `/api/tasks/${taskId}/reject-count/reset`;
    expect((await json(desk, auth, "POST", resetPath, { reason: "已协调" })).status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ auto_reject_count: 0, current_run_id: parked?.id, workflow_state: "waiting_human" });
    expect(desk.store.runs.getStageRun(parked?.id ?? "")).toMatchObject({ status: "waiting_human", auto_reject_parked: 1 });
    expect(session.creates).toHaveLength(creates);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.detail).toBe("此前因自动打回达到上限而挂起，仍需人工通过或打回。");
    expect((await json(desk, auth, "POST", resetPath, {})).status).toBe(200);
    expect(desk.store.collaboration.listActivity(taskId).filter((item) => item.kind === "reject_count_reset")).toMatchObject([
      { actor_type: "human", body: expect.stringContaining("已协调") },
    ]);
    session.releaseWait({ status: "idle", error: null, lastMessage: "我停了" });
    await flushMicrotasks();
    expect(desk.store.runs.getStageRun(parked?.id ?? "")?.status).not.toBe("awaiting_delivery");
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_human");

    const human = new FakeSession();
    human.holdWaits = true;
    const humanDesk = await boot(human);
    const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
    const humanConnection = await connect(humanDesk, humanAuth);
    const humanProject = await makeProject(humanDesk, humanAuth, "人机上限", humanConnection);
    const humanTemplate = await makeTemplate(humanDesk, humanAuth, [
      stage("开发实现", "agent", 0),
      { ...stage("口径", "agent", 1), defaultRejectPosition: 0 },
    ], 1);
    const humanTask = await makeTask(humanDesk, humanAuth, humanProject, "挂起后人仍在跑", humanTemplate);
    expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const first = humanDesk.store.tasks.getTask(humanTask)?.current_run_id ?? "";
    await humanDesk.engine.deliverStage(humanTask, first, { kind: "agent", name: "开发实现 #1", stageRunId: first }, { summary: "过" });
    await humanDesk.bridge.drain();
    const humanToken = human.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    humanDesk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2 WHERE id = ?").run(humanTask);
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
    expect(humanDesk.store.tasks.getTask(humanTask)?.workflow_state).toBe("waiting_human");
    expect(humanDesk.store.runs.getStageRun(humanDesk.store.tasks.getTask(humanTask)?.current_run_id ?? "")?.status).toBe("waiting_human");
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
      { ...stage("独立审查", "agent", 1), defaultRejectPosition: 0 },
    ], 1);
    const taskId = await makeTask(desk, auth, project, "检查未回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "交给审查" });
    await desk.bridge.drain();
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2 WHERE id = ?").run(taskId);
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
    session.releaseWait({ status: "error", error: "审查进程崩了", lastMessage: "不应写入已交还给人的运行", turnId: "turn_review" });
    await untilMicrotask(() => session.refreshCalls === 1);
    const blocked = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "还是不行" },
    });
    expect(toolStatus(blocked)).toBe(409);
    expect(JSON.stringify(blocked.result)).toContain("auto_reject_limit");
    releaseInspect();
    await flushMicrotasks();

    const task = desk.store.tasks.getTask(taskId);
    const parked = desk.store.runs.getStageRun(task?.current_run_id ?? "");
    expect(parked?.status).toBe("waiting_human");
    expect(parked?.auto_reject_parked).toBe(1);
    expect(parked?.last_message).toBeNull();
    expect(task?.workflow_state).toBe("waiting_human");
    expect(task?.status).toBe("awaiting_review");
    expect(task?.auto_reject_count).toBe(2);
    expect(desk.store.collaboration.listActivity(taskId).some((item) => item.kind === "stage_failed")).toBe(false);
    expect(session.creates).toHaveLength(creates);
    const inbox = buildInbox(desk.store).find((item) => item.taskId === taskId);
    expect(inbox?.detail).toContain("自动打回已达硬上限（2/2）");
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
      stage("开发实现", "agent", 1),
      stage("独立审查", "agent", 2),
    ], 2);
    const taskId = await makeTask(desk, auth, project, "嵌套打回", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const stages = () => desk.store.workflow.listTaskStages(taskId);
    const designId = stages().find((item) => item.position === 0)?.id ?? "";
    const devId = stages().find((item) => item.position === 1)?.id ?? "";
    const reviewId = stages().find((item) => item.position === 2)?.id ?? "";
    const tokenFor = () => session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === taskId).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const rules = () => stageRules(desk, taskId, tokenFor());
    const deliverCurrent = async (name: string, summary: string) => {
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
      await desk.engine.deliverStage(taskId, runId, { kind: "agent", name, stageRunId: runId }, { summary });
      await desk.bridge.drain();
    };
    await deliverCurrent("方案设计 #1", "设计完了");
    await deliverCurrent("开发实现 #1", "开发完了");
    const first = await mcp(desk, tokenFor(), "tools/call", {
      name: "reject_stage",
      arguments: { reason: "审查打回开发", targetStageId: devId },
    });
    expect(first.result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    expect(await rules()).toMatchObject({ autoRejectCount: 1, rejectLimitGuidance: null });
    const inner = await mcp(desk, tokenFor(), "tools/call", {
      name: "reject_stage",
      arguments: { reason: "开发打回设计", targetStageId: designId },
    });
    expect(inner.result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    expect(await rules()).toMatchObject({ autoRejectCount: 2, maxRejects: 2, hardRejectLimit: 4,
      rejectLimitGuidance: expect.stringContaining("acceptance criteria") });
    await deliverCurrent("方案设计 #2", "设计再交");
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    await deliverCurrent("开发实现 #2", "开发再交");
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(2);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    expect((await rules()).rejectLimitGuidance).toContain("Prefer using reject_stage");
    for (const count of [3, 4]) {
      const sentBack = await mcp(desk, tokenFor(), "tools/call", {
        name: "reject_stage",
        arguments: { reason: `第 ${count} 次打回`, targetStageId: devId },
      });
      expect(toolStatus(sentBack)).toBe(200);
      expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(count);
      expect(await rules()).toMatchObject({ autoRejectCount: count, rejectLimitGuidance: expect.any(String) });
      await deliverCurrent("开发实现", "开发再交");
      expect(await rules()).toMatchObject({ autoRejectCount: count, rejectLimitGuidance: expect.any(String) });
    }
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
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(4);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_human");
    expect(desk.store.tasks.getTask(taskId)?.current_stage_id).toBe(reviewId);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)?.current_run_id ?? "");
    expect(run?.status).toBe("waiting_human");
    expect(run?.auto_reject_parked).toBe(1);
    expect(buildInbox(desk.store).find((item) => item.taskId === taskId)?.detail).toContain("自动打回已达硬上限（4/4）");
    expect(desk.store.collaboration.listComments(taskId).at(-1)?.body).toContain("4/4");
    expect(desk.store.collaboration.listActivity(taskId).find((item) => item.kind === "auto_reject_limited")?.body).toContain("4/4");
    const dead = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${againToken}` },
    });
    expect(dead.status).toBe(401);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/reject-count/reset`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(creates);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ auto_reject_count: 0, current_run_id: run?.id, workflow_state: "waiting_human" });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${reviewId}/reject`, { reason: "确认后重做", targetStageId: devId, expectedRunId: run?.id })).status).toBe(200);
    expect(session.creates).toHaveLength(creates + 1);
    expect(await rules()).toMatchObject({ autoRejectCount: 1, rejectLimitGuidance: null });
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
      stage("独立审查", "agent", 1),
      { name: "验收", kind: "human_only", position: 2 },
    ], 2);
    const taskId = await makeTask(desk, auth, project, "护栏任务", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const devId = desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 0)?.id ?? "";
    const reviewId = desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 1)?.id ?? "";
    const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    await desk.bridge.drain();
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const later = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "打回自己", targetStageId: reviewId },
    });
    expect(toolStatus(later)).toBe(400);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);
    const still = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(still.status).toBe(200);
    const missing = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "没目标" } });
    expect(toolStatus(missing)).toBe(400);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);

    const listed = await mcp(desk, token, "tools/list", {});
    expect((listed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const policyPath = `/api/tasks/${taskId}/stages/${reviewId}`;
    const original = desk.store.workflow.getTaskStage(reviewId);
    for (const patch of [{}, { allowAgentReject: false }, { maxRejects: 5, allowAgentEditTask: true }, { defaultRejectPosition: 0, allowAgentEditTask: true }, { rejectLimitPrompt: null, allowAgentEditTask: true }]) {
      const rejected = await json(desk, auth, "PATCH", policyPath, patch);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: "bad_field" } });
      expect(desk.store.workflow.getTaskStage(reviewId)).toEqual(original);
      expect(desk.store.tasks.getTask(taskId)).toMatchObject({ max_rejects: 2 });
    }
    const stillListed = await mcp(desk, token, "tools/list", {});
    expect((stillListed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const restKept = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "打回自己", targetStageId: reviewId });
    expect(restKept.status).toBe(400);
    const mcpKept = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "打回自己", targetStageId: reviewId } });
    expect(toolStatus(mcpKept)).toBe(400);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);
    expect((await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context`, {
      headers: { authorization: `Bearer ${token}` },
    })).status).toBe(200);

    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { name: "管家" })).json()) as { secret: string }).secret;
    expect((await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/reject`, { reason: "管家打回", targetStageId: devId })).status).toBe(403);
    expect((await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      reason: "走管理口",
      targetStageId: devId,
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    })).status).toBe(403);

    const edited = await json(desk, auth, "PATCH", policyPath, { allowAgentEditTask: true });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ stage: { allowAgentEditTask: true, defaultRejectPosition: null } });
    const resetPath = `/api/agent/v1/tasks/${taskId}/reject-count/reset`;
    for (const scoped of [token]) {
      expect((await mcp(desk, scoped, "tools/list", {})).result?.tools?.map((tool) => tool.name)).not.toContain("reset_reject_count");
      expect(toolStatus(await mcp(desk, scoped, "tools/call", { name: "reset_reject_count", arguments: { taskId } }))).toBe(403);
      expect((await agent(desk, scoped, "POST", resetPath, {})).status).toBe(403);
    }
    const policy = session.creates.at(-1)?.options.toolPolicy as { preapproved?: unknown[] } | undefined;
    const preapproved = policy?.preapproved;
    expect(preapproved).toContainEqual({ kind: "mcp", server: "folio", tool: "reject_stage" });
    expect(preapproved).not.toContainEqual({ kind: "mcp", server: "folio", tool: "reset_reject_count" });
    const accepted = await mcp(desk, token, "tools/call", { name: "reject_stage", arguments: { reason: "打回开发", targetStageId: devId } });
    expect(accepted.result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();
    const rewound = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, rewound, { kind: "agent", name: "开发实现 #2", stageRunId: rewound }, { summary: "开发再交" });
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
    const reviewAgain = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, reviewAgain, { kind: "agent", name: "独立审查 #2", stageRunId: reviewAgain }, { summary: "审查通过" });
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
    const final = desk.store.tasks.getTask(taskId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${final?.current_stage_id}/approve`, {
      expectedRunId: final?.current_run_id,
    })).status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed", auto_reject_count: 0 });
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_source_stage_id).toBeNull();

    const humanTask = await makeTask(desk, auth, project, "人工打回共享计数", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const humanDev = desk.store.tasks.getTask(humanTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(humanTask, humanDev, { kind: "agent", name: "开发实现 #1", stageRunId: humanDev }, { summary: "过" });
    await desk.bridge.drain();
    const humanReview = desk.store.workflow.listTaskStages(humanTask).find((item) => item.name === "独立审查")?.id ?? "";
    const humanDevId = desk.store.workflow.listTaskStages(humanTask)[0]?.id;
    const manual = () => json(desk, auth, "POST", `/api/tasks/${humanTask}/stages/${humanReview}/reject`, {
      reason: "人打回当前", expectedRunId: desk.store.tasks.getTask(humanTask)?.current_run_id,
    });
    const auto = () => mcp(desk, session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "", "tools/call", {
      name: "reject_stage", arguments: { reason: "自动打回开发", targetStageId: humanDevId },
    });
    for (const used of [1, 2, 3, 4]) {
      expect((await manual()).status).toBe(200);
      expect(desk.store.tasks.getTask(humanTask)).toMatchObject({ auto_reject_count: used, current_stage_id: humanReview });
    }
    expect(toolStatus(await auto())).toBe(409);
    const firstParkedRun = desk.store.tasks.getTask(humanTask)?.current_run_id ?? "";
    expect((await manual()).status).toBe(200);
    expect(desk.store.runs.getStageRun(firstParkedRun)).toMatchObject({ status: "rejected", auto_reject_parked: 0 });
    expect(desk.store.tasks.getTask(humanTask)).toMatchObject({ auto_reject_count: 5, workflow_state: "running" });
    expect(toolStatus(await auto())).toBe(409);
    const creates = session.creates.length;
    const runs = desk.store.runs.listStageRuns(humanTask);
    expect((await agent(desk, admin, "POST", `/api/agent/v1/tasks/${humanTask}/reject-count/reset`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(creates);
    expect(desk.store.runs.listStageRuns(humanTask)).toEqual(runs);
    expect(desk.store.tasks.getTask(humanTask)).toMatchObject({ auto_reject_count: 0, workflow_state: "waiting_human" });
    expect((await manual()).status).toBe(200);
    expect(desk.store.tasks.getTask(humanTask)?.auto_reject_count).toBe(1);
    expect((await auto()).result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(humanTask)).toMatchObject({ auto_reject_count: 2, current_stage_id: humanDevId });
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

    const store = new FolioStore(file);
    const stage = store.templates.listWorkflowStages("tpl_old")[0];
    const taskStage = store.workflow.getTaskStage("tstg_old");
    const task = store.tasks.getTask("tsk_old");
    const run = store.runs.getStageRun("run_old");
    expect(columnNames(store, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "task_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "workflow_stages")).not.toContain("max_rejects");
    expect(columnNames(store, "task_stages")).not.toContain("max_rejects");
    expect(store.templates.getWorkflowTemplate("tpl_old")).toMatchObject({ max_rejects: 3 });
    expect(stage?.default_reject_position).toBeNull();
    expect(task?.max_rejects).toBe(3);
    expect(taskStage?.default_reject_position).toBeNull();
    expect(task?.auto_reject_count).toBe(0);
    expect(task?.auto_reject_source_stage_id).toBeNull();
    expect(run?.auto_reject_parked).toBe(0);
    store.close();
    const again = new FolioStore(file);
    expect(again.tasks.getTask("tsk_old")?.auto_reject_count).toBe(0);
    expect(again.templates.getWorkflowTemplate("tpl_old")?.max_rejects).toBe(3);
    expect(columnNames(again, "workflow_stages")).not.toContain("allow_agent_reject");
    again.close();
    rmSync(root, { recursive: true, force: true });

    const fresh = new FolioStore(":memory:");
    expect(columnNames(fresh, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(fresh, "task_stages")).not.toContain("allow_agent_reject");
    expect(seedStandardWorkflowTemplate(fresh.templates).created).toBe(true);
    expect(fresh.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)?.max_rejects).toBe(3);
    const review = fresh.templates.listWorkflowStages(STANDARD_TEMPLATE_ID).find((item) => item.name === "独立审查");
    expect(review?.position).toBe(3);
    expect(review?.default_reject_position).toBe(2);
    fresh.db.prepare("UPDATE workflow_stages SET default_reject_position = NULL WHERE id = ?").run(review?.id);
    fresh.templates.updateWorkflowTemplate(STANDARD_TEMPLATE_ID, { max_rejects: 8, updated_at: "t1" });
    expect(seedStandardWorkflowTemplate(fresh.templates).created).toBe(false);
    expect(fresh.templates.getWorkflowTemplate(STANDARD_TEMPLATE_ID)?.max_rejects).toBe(8);
    expect(fresh.templates.listWorkflowStages(STANDARD_TEMPLATE_ID).find((item) => item.name === "独立审查")?.default_reject_position).toBeNull();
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
    raw.exec(`
      UPDATE task_stages SET max_rejects = 25, status = 'active' WHERE id = 'tstg_pair';
      ALTER TABLE tasks ADD COLUMN current_stage_id TEXT;
      ALTER TABLE tasks ADD COLUMN workflow_state TEXT NOT NULL DEFAULT 'idle';
      ${OLD_REJECT_SCHEMA.slice(OLD_REJECT_SCHEMA.indexOf("CREATE TABLE stage_runs"))}
      ALTER TABLE stage_runs ADD COLUMN auto_reject_parked INTEGER NOT NULL DEFAULT 0;
      INSERT INTO stage_runs(id, task_id, task_stage_id, attempt, kind, status, started_at, updated_at, auto_reject_parked)
        VALUES ('run_parked', 'tsk_old', 'tstg_pair', 1, 'agent_human', 'waiting_human', 't0', 't0', 1);
      UPDATE tasks SET workflow_state = 'waiting_human', status = 'awaiting_review', current_stage_id = 'tstg_pair' WHERE id = 'tsk_old';
      INSERT INTO workflow_templates(id, name, created_at, updated_at) VALUES ('tpl_human', '纯人工', 't0', 't0');
      UPDATE workflow_stages SET template_id = 'tpl_human' WHERE id = 'stg_human';
    `);
    raw.close();

    const store = new FolioStore(file);
    expect(columnNames(store, "workflow_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "task_stages")).not.toContain("allow_agent_reject");
    expect(columnNames(store, "workflow_stages")).not.toContain("max_rejects");
    expect(columnNames(store, "task_stages")).not.toContain("max_rejects");
    expect(store.templates.getWorkflowTemplate("tpl_old")?.max_rejects).toBe(7);
    expect(store.templates.getWorkflowTemplate("tpl_human")?.max_rejects).toBe(3);
    expect(store.templates.listWorkflowStages("tpl_old").map((item) => [item.kind, item.default_reject_position])).toEqual([
      ["agent", 0],
      ["agent", null],
      ["delay", 1],
    ]);
    expect(store.workflow.listTaskStages("tsk_old").map((item) => [item.kind, item.default_reject_position])).toEqual([
      ["agent", 0],
      ["agent", null],
      ["human_only", null],
      ["delay", 1],
    ]);
    const parked = { max_rejects: 20, reject_limit_prompt: "", auto_reject_count: 2, auto_reject_source_stage_id: null, workflow_state: "waiting_human", status: "awaiting_review", current_run_id: "run_parked" };
    expect(store.tasks.getTask("tsk_old")).toMatchObject(parked);
    expect(store.templates.getWorkflowTemplate("tpl_old")).toMatchObject({ reject_limit_prompt: "" });
    store.close();
    const again = new FolioStore(file);
    expect(again.tasks.getTask("tsk_old")).toMatchObject(parked);
    expect(buildInbox(again).find((item) => item.taskId === "tsk_old")?.detail).toBe("此前因自动打回达到上限而挂起，仍需人工通过或打回。");
    expect(again.runs.listStageRuns("tsk_old")).toMatchObject([{ id: "run_parked", status: "waiting_human", auto_reject_parked: 1 }]);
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
      { ...stage("独立审查", "agent", 1), defaultRejectPosition: 0 },
    ], 4);
    const humanTemplate = await makeTemplate(first, auth, [
      stage("开发实现", "agent", 0),
      { ...stage("协作确认", "agent", 1), defaultRejectPosition: 0 },
    ], 4);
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
    expect(desk.store.tasks.getTask(autoTask)?.max_rejects).toBe(4);
    expect(desk.store.workflow.listTaskStages(autoTask).find((item) => item.position === 1)?.default_reject_position).toBe(0);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);

    expect((await json(desk, auth, "POST", `/api/tasks/${autoTask}/start`, {})).status).toBe(200);
    const devRun = desk.store.tasks.getTask(autoTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(autoTask, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "开发完了" });
    await desk.bridge.drain();
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const listed = await mcp(desk, token, "tools/list", {});
    expect((listed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const devId = desk.store.workflow.listTaskStages(autoTask).find((item) => item.position === 0)?.id ?? "";
    const called = await mcp(desk, token, "tools/call", {
      name: "reject_stage",
      arguments: { reason: "历史关闭仍可打回" },
    });
    expect(called.result?.isError).not.toBe(true);
    expect(JSON.stringify(called)).not.toContain("agent_reject_disabled");
    expect(desk.store.tasks.getTask(autoTask)?.current_stage_id).toBe(devId);
    expect(desk.store.tasks.getTask(autoTask)?.auto_reject_count).toBe(1);

    expect((await json(desk, auth, "POST", `/api/tasks/${humanAgentTask}/start`, {})).status).toBe(200);
    const humanDevRun = desk.store.tasks.getTask(humanAgentTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(humanAgentTask, humanDevRun, { kind: "agent", name: "开发实现 #1", stageRunId: humanDevRun }, { summary: "交给协作" });
    await desk.bridge.drain();
    const humanToken = session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === humanAgentTask).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const humanListed = await mcp(desk, humanToken, "tools/list", {});
    expect((humanListed.result?.tools ?? []).map((tool) => tool.name)).toContain("reject_stage");
    const humanDevId = desk.store.workflow.listTaskStages(humanAgentTask).find((item) => item.position === 0)?.id ?? "";
    const rest = await agent(desk, humanToken, "POST", `/api/agent/v1/tasks/${humanAgentTask}/reject`, {
      reason: "协作阶段也能打回",
      targetStageId: humanDevId,
    });
    expect(rest.status).toBe(200);
    expect(desk.store.tasks.getTask(humanAgentTask)?.current_stage_id).toBe(humanDevId);

    const context = await agent(desk, humanToken, "GET", `/api/agent/v1/tasks/${humanAgentTask}/context`);
    expect(context.status).toBe(401);
    const detail = await json(desk, auth, "GET", `/api/tasks/${autoTask}`);
    const detailBody = await detail.json() as { stages: PolicyStage[] };
    expect(detail.status).toBe(200);
    expect(detailBody.stages.every((item) => !Object.hasOwn(item, "allowAgentReject"))).toBe(true);

    const admin = ((await (await json(desk, auth, "POST", "/api/tokens", { name: "管家" })).json()) as { secret: string }).secret;
    const adminTools = await mcp(desk, admin, "tools/list", {});
    const createTool = (adminTools.result?.tools ?? []).find((tool) => tool.name === "create_template");
    expect(JSON.stringify(createTool)).not.toContain("allowAgentReject");

    const gateTemplate = await makeTemplate(desk, auth, [
      { name: "等人", kind: "human_only", position: 0, promptTemplate: "" },
      { name: "等待", kind: "delay", position: 1, delaySeconds: 3600 },
    ]);
    const gateTask = await makeTask(desk, auth, project, "人工与定时", gateTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${gateTask}/start`, {})).status).toBe(200);
    desk.store.db.prepare("UPDATE tasks SET auto_reject_count = 2 WHERE id = ?").run(gateTask);
    const humanStage = desk.store.workflow.listTaskStages(gateTask).find((item) => item.kind === "human_only");
    const delayStage = desk.store.workflow.listTaskStages(gateTask).find((item) => item.kind === "delay");
    const manual = await json(desk, auth, "POST", `/api/tasks/${gateTask}/stages/${humanStage?.id}/reject`, {
      reason: "人打回人工阶段",
      targetStageId: humanStage?.id,
      expectedRunId: desk.store.tasks.getTask(gateTask)?.current_run_id,
    });
    expect(manual.status).toBe(200);
    expect(desk.store.tasks.getTask(gateTask)?.auto_reject_count).toBe(3);
    expect(desk.store.tasks.getTask(gateTask)?.current_stage_id).toBe(humanStage?.id);
    const approved = await json(desk, auth, "POST", `/api/tasks/${gateTask}/stages/${humanStage?.id}/approve`, {
      summary: "进人等待",
      expectedRunId: desk.store.tasks.getTask(gateTask)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    expect(desk.store.tasks.getTask(gateTask)?.auto_reject_count).toBe(3);
    expect(desk.store.tasks.getTask(gateTask)?.current_stage_id).toBe(delayStage?.id);
    const adminReject = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${gateTask}/stages/${delayStage?.id}/reject`, {
      reason: "管家打回等待",
      targetStageId: humanStage?.id,
      expectedRunId: desk.store.tasks.getTask(gateTask)?.current_run_id,
    });
    expect(adminReject.status).toBe(200);
    expect(desk.store.tasks.getTask(gateTask)?.auto_reject_count).toBe(4);
    expect(desk.store.tasks.getTask(gateTask)?.auto_reject_source_stage_id).toBeNull();
    expect(desk.store.tasks.getTask(gateTask)?.current_stage_id).toBe(humanStage?.id);
    const reset = await mcp(desk, admin, "tools/call", { name: "reset_reject_count", arguments: { taskId: gateTask, reason: "核查完毕" } });
    expect(reset.result?.isError).not.toBe(true);
    expect(desk.store.tasks.getTask(gateTask)?.auto_reject_count).toBe(0);
    expect(desk.store.collaboration.listActivity(gateTask)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "reject_count_reset" })]));
  });
});

async function stageRules(desk: OpenedFolio, taskId: string, token: string) {
  const response = await agent(desk, token, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`);
  expect(response.status).toBe(200);
  const { rules } = await response.json() as { rules: { rejectLimitGuidance: string | null } };
  return rules;
}

type PolicyStage = {
  id: string;
  defaultRejectPosition: number | null;
};

function policyOf(stage: PolicyStage) {
  return {
    defaultRejectPosition: stage.defaultRejectPosition,
  };
}

function columnNames(store: FolioStore, table: "workflow_stages" | "task_stages"): string[] {
  return (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

async function reopen(session: FakeSession, root: string, passphrase: string): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function freshReview(
  desk: OpenedFolio,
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
  const devRun = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
  await desk.engine.deliverStage(taskId, devRun, { kind: "agent", name: "开发实现 #1", stageRunId: devRun }, { summary: "过" });
  await desk.bridge.drain();
  return {
    taskId,
    token: session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "",
    devId: desk.store.workflow.listTaskStages(taskId).find((item) => item.position === 0)?.id ?? "",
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

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-reject-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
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

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[], maxRejects = 3): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${Math.random()}`, stages, maxRejects, reuseStageAgent: false, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  }));
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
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
