import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredRpcVersion, withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const MODEL = { provider: "omp/test-model", modeId: null, thinkingOptionId: null };

async function setup() {
  const session = new FakeSession();
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = (await (await human(desk, auth, "POST", "/api/connections", { name: "主宿主", url: "ws://127.0.0.1:9/ws" })).json() as { connection: { id: string } }).connection.id;
  const admin = (await (await human(desk, auth, "POST", "/api/tokens", { name: "管理令牌" })).json() as { secret: string }).secret;
  return { desk, auth, session, connectionId, admin };
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

async function mcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: withStoredRpcVersion(desk.store, "tools/call", { name, arguments: args }) }),
  });
  const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  return { isError: body.result?.isError === true, payload: JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown> };
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, opts: { name: string; connectionId?: string | null; cwd?: string; maxConcurrency?: number; defaultTemplateId?: string | null; worktreeEnabled?: boolean }) {
  const res = await human(desk, auth, "POST", "/api/projects", {
    name: opts.name,
    defaultConnectionId: opts.connectionId === undefined ? null : opts.connectionId,
    defaultCwd: opts.cwd ?? "/work/app",
    defaultTemplateId: opts.defaultTemplateId ?? null,
    ...(opts.worktreeEnabled === undefined ? {} : { worktreeEnabled: opts.worktreeEnabled }),
  });
  expect(res.status).toBe(201);
  const projectId = (await res.json() as { project: { id: string } }).project.id;
  const cap = opts.maxConcurrency ?? 4;
  if (cap > 0) setProjectConcurrencyPool(desk.store, projectId, cap);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, stages: Array<Record<string, unknown>>, catalogConnectionId?: string) {
  const res = await human(desk, auth, "POST", "/api/templates", {
    name,
    catalogConnectionId: catalogConnectionId ?? catalogConnectionFor(desk.store),
    stages,
  });
  expect(res.status).toBe(201);
  return (await res.json() as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId?: string | null) {
  const res = await human(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    ...(templateId === undefined ? {} : { templateId }),
  });
  expect(res.status).toBe(201);
  return (await res.json() as { task: { id: string } }).task.id;
}

function agentStage(position: number, name: string, extra: Record<string, unknown> = {}) {
  return { position, name, kind: "agent", autoAdvance: true, modelCandidates: [MODEL], ...extra };
}

function bareAgent(position: number, name: string, extra: Record<string, unknown> = {}) {
  return { position, name, kind: "agent", autoAdvance: true, ...extra };
}

async function enableDispatch(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string) {
  const current = await (await human(desk, auth, "GET", "/api/settings/dispatch")).json() as { version: number };
  const res = await human(desk, auth, "PATCH", "/api/settings/dispatch", {
    version: current.version,
    enabled: true,
    connectionId,
    cwd: "/work/dispatch",
    modelCandidates: [{ ...MODEL, connectionId }],
  });
  expect(res.status).toBe(200);
}

describe("stage environment preflight validation", () => {
  it("blocks start_workflow across delay, human_only, unmet blocks, concurrency queue, trailing gaps, and multi-stage aggregation", async () => {
    const { desk, auth, connectionId, admin } = await setup();
    const projectId = await makeProject(desk, auth, { name: "主项目", connectionId, cwd: "/work/app", maxConcurrency: 1 });

    // 1. Leading delay followed by model-less agent stage
    const delayTpl = await makeTemplate(desk, auth, "延迟后缺模型", [
      { position: 0, name: "等待24小时", kind: "delay", delaySeconds: 86400 },
      bareAgent(1, "只读复核"),
    ], connectionId);
    const delayTask = await makeTask(desk, auth, projectId, "延迟单", delayTpl);
    const delayStart = await human(desk, auth, "POST", `/api/tasks/${delayTask}/start`, {});
    expect(delayStart.status).toBe(400);
    const delayErr = (await delayStart.json() as { error: { code: string; message: string; hint?: string } }).error;
    expect(delayErr.code).toBe("stage_env_missing");
    expect(delayErr.message).toContain("第 2 阶段「只读复核」");
    expect(delayErr.message).toContain("缺模型");
    expect(delayErr.hint).toContain("modelCandidates");
    expect(desk.store.workflow.taskHasStages(delayTask)).toBe(false);
    expect(desk.store.tasks.getTask(delayTask)?.worktree_frozen).toBe(0);

    // 2. Leading human_only followed by model-less agent stage
    const humanTpl = await makeTemplate(desk, auth, "人工后缺模型", [
      { position: 0, name: "人工立项", kind: "human_only" },
      bareAgent(1, "执行开发"),
    ], connectionId);
    const humanTask = await makeTask(desk, auth, projectId, "人工单", humanTpl);
    const humanStart = await human(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {});
    expect(humanStart.status).toBe(400);
    expect((await humanStart.json() as { error: { code: string; message: string } }).error).toMatchObject({
      code: "stage_env_missing",
    });
    expect(desk.store.workflow.taskHasStages(humanTask)).toBe(false);

    // 3. Unmet blocks must not bypass validation or bind snapshot
    const upstream = await makeTask(desk, auth, projectId, "上游");
    const blockedTask = await makeTask(desk, auth, projectId, "依赖阻塞单", delayTpl);
    expect((await human(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: blockedTask, relation: "blocks" })).status).toBe(201);
    const blockedStart = await human(desk, auth, "POST", `/api/tasks/${blockedTask}/start`, {});
    expect(blockedStart.status).toBe(400);
    expect(desk.store.tasks.getTask(blockedTask)?.workflow_state).toBe("idle");
    expect(desk.store.workflow.taskHasStages(blockedTask)).toBe(false);

    // 4. Full concurrency slot must not queue a task whose trailing stage lacks env
    const okTpl = await makeTemplate(desk, auth, "正常单段", [agentStage(0, "执行")], connectionId);
    const holder = await makeTask(desk, auth, projectId, "占槽单", okTpl);
    expect((await human(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    const tailBadTpl = await makeTemplate(desk, auth, "尾段缺环境", [
      agentStage(0, "首段正常"),
      bareAgent(1, "尾段复核"),
    ], connectionId);
    const queuedTask = await makeTask(desk, auth, projectId, "排队单", tailBadTpl);
    const queuedStart = await human(desk, auth, "POST", `/api/tasks/${queuedTask}/start`, {});
    expect(queuedStart.status).toBe(400);
    expect((await queuedStart.json() as { error: { message: string } }).error.message).toContain("尾段复核");
    expect(desk.store.tasks.getTask(queuedTask)?.workflow_state).toBe("idle");
    expect(desk.store.workflow.taskHasStages(queuedTask)).toBe(false);

    // 5. Multiple missing stages aggregated in position order with deduplicated fields
    const emptyProj = await makeProject(desk, auth, { name: "空环境项目", connectionId: null, cwd: "" });
    const multiBadTpl = await makeTemplate(desk, auth, "多段缺项", [
      { position: 0, name: "等待", kind: "delay", delaySeconds: 60 },
      bareAgent(1, "段二"),
      agentStage(2, "段三"),
    ], connectionId);
    const multiTask = await makeTask(desk, auth, emptyProj, "聚合单", multiBadTpl);
    const multiZhRes = await human(desk, auth, "POST", `/api/tasks/${multiTask}/start`, {});
    expect(multiZhRes.status).toBe(400);
    const multiZhMsg = (await multiZhRes.json() as { error: { message: string } }).error.message;
    expect(multiZhMsg.indexOf("第 2 阶段「段二」")).toBeGreaterThan(-1);
    expect(multiZhMsg.indexOf("第 3 阶段「段三」")).toBeGreaterThan(multiZhMsg.indexOf("第 2 阶段「段二」"));
    const multiRes = await mcp(desk, admin, "start_workflow", { taskId: multiTask });
    expect(multiRes.isError).toBe(true);
    expect(multiRes.payload.code).toBe("stage_env_missing");
    const multiMsg = String(multiRes.payload.message ?? "");
    expect(multiMsg.indexOf('Stage 2 "段二"')).toBeGreaterThan(-1);
    expect(multiMsg.indexOf('Stage 3 "段三"')).toBeGreaterThan(multiMsg.indexOf('Stage 2 "段二"'));
    expect(String(multiRes.payload.hint ?? "")).toContain("connectionId, cwd, modelCandidates");

    // 6. Custom stages on create_task(autoStart: true) roll back and delete the task
    const customCreate = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId,
      title: "自定义失败删单",
      autoStart: true,
      stages: [{ position: 0, name: "先等", kind: "delay", delaySeconds: 60 }, bareAgent(1, "后跑")],
    });
    expect(customCreate.status).toBe(400);
    expect(desk.store.tasks.listTasks({ projectId }).some((t) => t.title === "自定义失败删单")).toBe(false);

    // 7. stagePatches fixing vs breaking template
    const stageToFix = desk.store.templates.listWorkflowStages(delayTpl).find((s) => s.name === "只读复核")!;
    const fixedTask = await makeTask(desk, auth, projectId, "补丁修复单", delayTpl);
    const fixedStart = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${fixedTask}/start`, {
      stagePatches: [{ op: "update_stage", stageId: stageToFix.id, fields: { modelCandidates: [MODEL] } }],
    });
    expect(fixedStart.status).toBe(200);
    expect(desk.store.tasks.getTask(fixedTask)?.workflow_state).toBe("waiting_timer");

    const goodTwoStage = await makeTemplate(desk, auth, "双段正常", [agentStage(0, "一"), agentStage(1, "二")], connectionId);
    const stageTwoId = desk.store.templates.listWorkflowStages(goodTwoStage)[1]!.id;
    const brokenTask = await makeTask(desk, auth, projectId, "补丁破坏单", goodTwoStage);
    const brokenStart = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${brokenTask}/start`, {
      stagePatches: [{ op: "update_stage", stageId: stageTwoId, fields: { modelCandidates: [] } }],
    });
    expect(brokenStart.status).toBe(400);
    expect(desk.store.workflow.taskHasStages(brokenTask)).toBe(false);

    // 8. Deleted project default connection caught as stage_env_missing
    const tempConn = (await (await human(desk, auth, "POST", "/api/connections", { name: "临时宿主", url: "ws://127.0.0.1:9/ws" })).json() as { connection: { id: string } }).connection.id;
    const deletedConnProj = await makeProject(desk, auth, { name: "删连接项目", connectionId: tempConn, cwd: "/work/app" });
    desk.store.connections.deleteConnection(tempConn);
    const deletedConnTask = await makeTask(desk, auth, deletedConnProj, "删连接单", okTpl);
    const deletedConnRes = await human(desk, auth, "POST", `/api/tasks/${deletedConnTask}/start`, {});
    expect(deletedConnRes.status).toBe(400);
    expect((await deletedConnRes.json() as { error: { code: string; hint?: string } }).error).toMatchObject({
      code: "stage_env_missing",
    });

    // 9. External event auto-start fails synchronously when trailing stage lacks model
    const eventProj = await makeProject(desk, auth, { name: "事件项目", connectionId, cwd: "/work/app", defaultTemplateId: delayTpl });
    const eventRes = await human(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic",
      externalKey: "evt-preflight-1",
      deliveryId: "evt-preflight-1",
      eventType: "issue.opened",
      title: "事件延迟缺模型",
      projectId: eventProj,
      autoStart: true,
    });
    expect(eventRes.status).toBe(200);
    const eventBody = await eventRes.json() as { event: { startStatus: string; error: string | null }; task: { id: string } };
    expect(eventBody.event.startStatus).toBe("failed");
    expect(eventBody.event.error ?? "").toContain("只读复核");
    expect(desk.store.workflow.taskHasStages(eventBody.task.id)).toBe(false);
  });

  it("enforces diff-based validation on patch_task_workflow, template migration, and workspace reuse", async () => {
    const { desk, auth, connectionId, admin } = await setup();
    const projectId = await makeProject(desk, auth, { name: "补丁项目", connectionId, cwd: "/work/app", worktreeEnabled: true });

    const tpl = await makeTemplate(desk, auth, "补丁模板", [
      agentStage(0, "立项", { allowAgentEditFutureStages: true }),
      agentStage(1, "开发"),
      agentStage(2, "审查"),
    ], connectionId);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "补丁任务", templateId: tpl, autoStart: true });
    expect(created.status).toBe(201);
    const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const develop = desk.store.workflow.listTaskStages(task.id).find((s) => s.name === "开发")!;
    const review = desk.store.workflow.listTaskStages(task.id).find((s) => s.name === "审查")!;
    const stageToken = bindRunToken(desk.store, task.currentRunId);

    // insert_stage missing model blocked for both admin and stage token
    const badInsert = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "insert_stage", at: 2, stage: { name: "裸插入", kind: "agent" } }],
      reason: "缺模型插入", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(badInsert.status).toBe(400);
    expect((await badInsert.json() as { error: { code: string; message: string } }).error).toMatchObject({ code: "stage_env_missing" });

    const stageBadInsert = await mcp(desk, stageToken, "patch_task_workflow", {
      ops: [{ op: "insert_stage", at: 2, stage: { name: "令牌裸插入", kind: "agent" } }],
      reason: "令牌缺模型插入", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(stageBadInsert.isError).toBe(true);
    expect(stageBadInsert.payload.code).toBe("stage_env_missing");
    expect(desk.store.workflow.listTaskStages(task.id)).toHaveLength(3);

    // update_stage clearing model blocked
    const clearModel = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { modelCandidates: [] } }],
      reason: "清空模型", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(clearModel.status).toBe(400);
    expect(desk.store.workflow.getTaskStage(develop.id)?.provider).toBe(MODEL.provider);

    // Incremental repair on a pre-existing broken task must succeed
    desk.store.db.prepare("UPDATE task_stages SET provider = NULL, model_candidates_json = '[]' WHERE id IN (?, ?)").run(develop.id, review.id);
    const repairOne = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { modelCandidates: [MODEL] } }],
      reason: "增量修开发", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(repairOne.status).toBe(200);
    expect(desk.store.workflow.getTaskStage(develop.id)?.provider).toBe(MODEL.provider);

    // Template migration preview catches newly introduced missing model as canMigrate: false
    const migrateTpl = await makeTemplate(desk, auth, "迁移测试", [
      agentStage(0, "开发", { isolateWorkspace: true }),
      agentStage(1, "审查"),
    ], connectionId);
    const migTaskRes = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "迁移单", templateId: migrateTpl, autoStart: true });
    expect(migTaskRes.status).toBe(201);
    const migTask = (await migTaskRes.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    // Simulate existing owner workspace and clear project defaultCwd
    desk.store.runs.updateStageRun(migTask.currentRunId, { paseo_workspace_id: "ws_owner_1", workspace_created_by_folio: 1, updated_at: new Date().toISOString() });
    desk.store.workflow.updateTaskStage(migTask.currentStageId, { status: "delivered", updated_at: new Date().toISOString() });
    desk.store.db.prepare("UPDATE task_stages SET carried_workspace_run_id = ? WHERE id = ?").run(migTask.currentRunId, migTask.currentStageId);
    expect((await human(desk, auth, "PATCH", `/api/projects/${projectId}`, { defaultCwd: "" })).status).toBe(200);

    // Follower with model still passes even with empty project defaultCwd (workspace reuse exempts connection/cwd)
    const migFollower = desk.store.workflow.listTaskStages(migTask.id)[1]!;
    const okReusePatch = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${migTask.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: migFollower.id, fields: { name: "审查改名", modelCandidates: [MODEL] } }],
      reason: "复用放行", expectedStageId: migTask.currentStageId, expectedRunId: migTask.currentRunId,
    });
    expect(okReusePatch.status).toBe(200);

    // Follower missing model MUST still be rejected even when reusing owner's workspace
    const noModelReuse = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${migTask.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: migFollower.id, fields: { modelCandidates: [] } }],
      reason: "复用仍须模型", expectedStageId: migTask.currentStageId, expectedRunId: migTask.currentRunId,
    });
    expect(noModelReuse.status).toBe(400);
    const noModelErr = (await noModelReuse.json() as { error: { code: string; hint?: string } }).error;
    expect(noModelErr.code).toBe("stage_env_missing");
    expect(noModelErr.hint).toContain("modelCandidates");
    expect(noModelErr.hint).not.toContain("cwd");

    // Re-bind template and edit template to drop model -> preview becomes canMigrate: false (stage_env_missing)
    const tplStages = desk.store.templates.listWorkflowStages(migrateTpl);
    desk.store.tasks.updateTask(migTask.id, { template_id: migrateTpl, updated_at: new Date().toISOString() });
    expect((await human(desk, auth, "PATCH", `/api/templates/${migrateTpl}`, {
      stages: tplStages.map((s, idx) => idx === 1
        ? { id: s.id, name: s.name, position: idx, kind: "agent", autoAdvance: true, modelCandidates: [] }
        : { id: s.id, name: s.name, position: idx, kind: "agent", autoAdvance: true, isolateWorkspace: true, modelCandidates: [MODEL] }),
    })).status).toBe(200);
    const preview = await human(desk, auth, "POST", `/api/tasks/${migTask.id}/template-migration/preview`, {});
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { canMigrate: boolean; blockingReasons: Array<{ code: string }> };
    expect(previewBody.canMigrate).toBe(false);
    expect(previewBody.blockingReasons.some((r) => r.code === "stage_env_missing")).toBe(true);

    // Moving follower out of owner's isolation group when defaultCwd is empty triggers stage_env_missing
    const otherConn = (await (await human(desk, auth, "POST", "/api/connections", { name: "另一宿主", url: "ws://127.0.0.1:9/ws" })).json() as { connection: { id: string } }).connection.id;
    const breakReuse = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${migTask.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: migFollower.id, fields: { connectionId: otherConn } }],
      reason: "破坏复用", expectedStageId: migTask.currentStageId, expectedRunId: migTask.currentRunId,
    });
    expect(breakReuse.status).toBe(400);
    expect((await breakReuse.json() as { error: { code: string; hint?: string } }).error.hint).toContain("cwd");
  });

  it("validates all pending stages across dispatch_task (route, run_direct, split) and spawn_child_tasks atomically", async () => {
    const { desk, auth, connectionId, admin } = await setup();
    await enableDispatch(desk, auth, connectionId);
    const projectId = await makeProject(desk, auth, { name: "工程项目", connectionId, cwd: "/work/eng" });
    const badTpl = await makeTemplate(desk, auth, "二段缺模型", [
      { position: 0, name: "等待", kind: "delay", delaySeconds: 60 },
      bareAgent(1, "延迟后执行"),
    ], connectionId);
    const deletedConnTpl = await makeTemplate(desk, auth, "二段连接已删", [
      agentStage(0, "首段"),
      agentStage(1, "坏连接段", { connectionId: "con_gone_missing" }),
    ], connectionId);

    const openDispatchTask = async (title: string) => {
      const res = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId: DEFAULT_PROJECT_ID, title, autoStart: true });
      expect(res.status).toBe(201);
      const task = (await res.json() as { task: { id: string; currentRunId: string } }).task;
      return { id: task.id, runId: task.currentRunId, token: bindRunToken(desk.store, task.currentRunId) };
    };

    // 1. route_project_template with unmet block still catches stage 2 missing model
    const routeTask = await openDispatchTask("路由阻断单");
    const upstream = await makeTask(desk, auth, projectId, "前置上游");
    expect((await human(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: routeTask.id, relation: "blocks" })).status).toBe(201);
    const badRoute = await mcp(desk, routeTask.token, "dispatch_task", {
      action: "route_project_template",
      projectId,
      templateId: badTpl,
      reason: "测试路由",
    });
    expect(badRoute.isError).toBe(true);
    expect(badRoute.payload.code).toBe("stage_env_missing");
    expect(String(badRoute.payload.message)).toContain("延迟后执行");
    expect(desk.store.tasks.getTask(routeTask.id)?.project_id).toBe(DEFAULT_PROJECT_ID);

    // 2. route_project_template with explicit deleted connection on stage 2 returns bad_connection
    const badConnRoute = await mcp(desk, routeTask.token, "dispatch_task", {
      action: "route_project_template",
      projectId,
      templateId: deletedConnTpl,
      reason: "测试坏连接",
    });
    expect(badConnRoute.isError).toBe(true);
    expect(badConnRoute.payload.code).toBe("bad_connection");

    // 3. run_direct with deleted project default connection returns stage_env_missing
    const tempConn = (await (await human(desk, auth, "POST", "/api/connections", { name: "临时", url: "ws://127.0.0.1:9/ws" })).json() as { connection: { id: string } }).connection.id;
    const brokenProj = await makeProject(desk, auth, { name: "断连项目", connectionId: tempConn, cwd: "/work/broken" });
    desk.store.connections.deleteConnection(tempConn);
    const directRes = await mcp(desk, routeTask.token, "dispatch_task", {
      action: "run_direct",
      projectId: brokenProj,
      stages: [{ name: "直跑阶段", kind: "agent", modelCandidates: [MODEL] }],
      reason: "测试直跑断连",
    });
    expect(directRes.isError).toBe(true);
    expect(directRes.payload.code).toBe("stage_env_missing");
    expect(String(directRes.payload.message)).toContain("直跑阶段");

    // 4. split atomically rolls back all children and leaves parent open when child 2 has missing trailing model
    const countBefore = desk.store.tasks.listTasks({ projectId }).length;
    const badSplit = await mcp(desk, routeTask.token, "dispatch_task", {
      action: "split",
      reason: "测试拆分回滚",
      tasks: [
        { title: "合法子项", projectId, stages: [{ name: "做", kind: "agent", modelCandidates: [MODEL] }] },
        { title: "坏模板子项", projectId, templateId: badTpl },
      ],
    });
    expect(badSplit.isError).toBe(true);
    expect(badSplit.payload.code).toBe("stage_env_missing");
    expect(String(badSplit.payload.message)).toContain("坏模板子项");
    expect(String(badSplit.payload.message)).toContain("延迟后执行");
    expect(desk.store.tasks.listTasks({ projectId })).toHaveLength(countBefore);
    expect(desk.store.tasks.getTask(routeTask.id)?.status).not.toBe("closed");

    // 5. split with autoStart: false allows templates missing env
    const deferredSplit = await mcp(desk, routeTask.token, "dispatch_task", {
      action: "split",
      reason: "暂不启动",
      tasks: [
        { title: "待补环境A", projectId, templateId: badTpl, autoStart: false },
        { title: "待补环境B", projectId, templateId: badTpl, autoStart: false },
      ],
    });
    expect(deferredSplit.isError).toBe(false);
    expect(desk.store.tasks.listTasks({ projectId })).toHaveLength(countBefore + 2);

    // 6. spawn_child_tasks(autoStart: true) rolls back atomically; autoStart: false is allowed
    const spawnTpl = await makeTemplate(desk, auth, "父流程", [
      agentStage(0, "分发子任务", { allowAgentSpawnTasks: true }),
      { position: 1, name: "汇总", kind: "human_only" },
    ], connectionId);
    const parentRes = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "父单", templateId: spawnTpl, autoStart: true });
    expect(parentRes.status).toBe(201);
    const parent = (await parentRes.json() as { task: { id: string; currentRunId: string } }).task;
    const parentToken = bindRunToken(desk.store, parent.currentRunId);
    const goodTpl = await makeTemplate(desk, auth, "好子模板", [agentStage(0, "执行")], connectionId);
    const beforeSpawn = desk.store.tasks.listTasks({ projectId }).length;
    const badSpawn = await mcp(desk, parentToken, "spawn_child_tasks", {
      autoStart: true,
      tasks: [
        { title: "好子单", templateId: goodTpl },
        { title: "另一张好子单", templateId: goodTpl },
        { title: "坏子单", templateId: badTpl },
      ],
    });
    expect(badSpawn.isError).toBe(true);
    expect(badSpawn.payload.code).toBe("stage_env_missing");
    expect(String(badSpawn.payload.message)).toContain("坏子单");
    expect(String(badSpawn.payload.message)).toContain("延迟后执行");
    expect(desk.store.tasks.listTasks({ projectId })).toHaveLength(beforeSpawn);
    expect(desk.store.tasks.listTaskLinks(parent.id)).toHaveLength(0);

    const deferredSpawn = await mcp(desk, parentToken, "spawn_child_tasks", {
      autoStart: false,
      tasks: [{ title: "稍后启动子单", templateId: badTpl }],
    });
    expect(deferredSpawn.isError).toBe(false);
    expect(desk.store.tasks.listTasks({ projectId })).toHaveLength(beforeSpawn + 1);
  });
});
