import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import type { OpenedFolio } from "../server/open.js";
import { effectiveWorktreeBase } from "../server/project-fields.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
type StageDraft = Record<string, unknown>;

const opened: Array<{ close(): Promise<void>; root: string }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function setup() {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectA = await makeProject(desk, auth, "项目甲", connectionId);
  const projectB = await makeProject(desk, auth, "项目乙", connectionId);
  const projectC = await makeProject(desk, auth, "项目丙", null);
  return { desk, auth, session, connectionId, projectA, projectB, projectC };
}

async function connect(desk: Desk, auth: Auth): Promise<string> {
  const created = await human(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws", password: "desk-connection" });
  expect(created.status).toBe(201);
  const id = stringField(await jsonObject(created), "connection", "id");
  expect((await human(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: Desk, auth: Auth, name: string, connectionId: string | null): Promise<string> {
  const body: Record<string, unknown> = { name };
  if (connectionId) {
    body.defaultConnectionId = connectionId;
    body.defaultCwd = "/work/app";
  }
  const response = await human(desk, auth, "POST", "/api/projects", body);
  expect(response.status).toBe(201);
  return stringField(await jsonObject(response), "project", "id");
}

async function makeTemplate(desk: Desk, auth: Auth, connectionId: string, stages: StageDraft[]): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/templates", {
    name: `模板-${Math.random()}`,
    catalogConnectionId: connectionId,
    stages,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return stringField(await jsonObject(response), "template", "id");
}

async function makeTask(desk: Desk, auth: Auth, projectId: string, title: string, templateId?: string): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tasks", { projectId, title, ...(templateId ? { templateId } : {}) });
  expect(response.status).toBe(201);
  return stringField(await jsonObject(response), "task", "id");
}

function agentStage(name: string, position: number, extra: StageDraft = {}): StageDraft {
  return {
    name,
    kind: "agent",
    position,
    promptTemplate: `${name}提示`,
    autoAdvance: true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

async function issueAdmin(desk: Desk, auth: Auth): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/tokens", { name: "guardrails" });
  expect(response.status).toBe(201);
  return stringField(await jsonObject(response), "secret");
}

function human(desk: Desk, auth: Auth, method: string, path: string, body?: unknown, language?: string): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${path}`, authed(auth, {
    method,
    ...(language ? { headers: { [FOLIO_LANGUAGE_HEADER]: language } } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function agentRest(desk: Desk, token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: Desk, token: string, name: string, args: Record<string, unknown>) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await jsonObject(response);
  const payload = await toolPayload(body);
  return { payload, isError: payload.isError === true };
}

async function toolPayload(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = body.result;
  if (!result || typeof result !== "object") throw new Error("missing MCP result");
  const resultObject = result as Record<string, unknown>;
  const content = resultObject.content;
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== "object") throw new Error("missing MCP content");
  const text = (content[0] as Record<string, unknown>).text;
  if (typeof text !== "string") throw new Error("missing MCP text");
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") throw new Error("expected payload object");
  const payload = { ...(parsed as Record<string, unknown>) };
  if (resultObject.isError === true) payload.isError = true;
  return payload;
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new Error("expected JSON object");
  return body as Record<string, unknown>;
}

function stringField(value: unknown, ...path: string[]): string {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== "object") throw new Error(`missing ${key}`);
    current = (current as Record<string, unknown>)[key];
  }
  if (typeof current !== "string") throw new Error(`expected string at ${path.join(".")}`);
  return current;
}

function objectField(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error(`missing object ${key}`);
  const field = (value as Record<string, unknown>)[key];
  if (!field || typeof field !== "object") throw new Error(`expected object ${key}`);
  return field as Record<string, unknown>;
}

function errorField(body: Record<string, unknown>): { code: string; message: string; hint?: string; translations?: Record<string, { message: string; hint?: string }> } {
  const error = objectField(body, "error");
  const code = error.code;
  const message = error.message;
  if (typeof code !== "string" || typeof message !== "string") throw new Error("expected error code and message");
  const translations = error.translations && typeof error.translations === "object"
    ? error.translations as Record<string, { message: string; hint?: string }>
    : undefined;
  return { code, message, ...(typeof error.hint === "string" ? { hint: error.hint } : {}), ...(translations ? { translations } : {}) };
}

async function expectHumanError(response: Response, status: number, code: string, language: "zh-CN" | "en", zhFragment: string, enFragment: string) {
  expect(response.status).toBe(status);
  const error = errorField(await jsonObject(response));
  expect(error.code).toBe(code);
  expect(error.translations?.["zh-CN"].hint).toContain(zhFragment);
  expect(error.translations?.en.hint).toContain(enFragment);
  if (language === "zh-CN") {
    expect(error.message).toContain("。");
    expect(error.hint).toContain(zhFragment);
  } else {
    expect(error.hint).toContain(enFragment);
  }
}

async function expectAgentError(response: Response, status: number, code: string, enFragment: string) {
  expect(response.status).toBe(status);
  const error = errorField(await jsonObject(response));
  expect(error.code).toBe(code);
  expect(error.hint).toContain(enFragment);
  expect(error.translations).toBeUndefined();
}

function expectMcpError(call: { payload: Record<string, unknown>; isError: boolean }, status: number, code: string, enFragment: string) {
  expect(call.isError).toBe(true);
  expect(call.payload.status).toBe(status);
  expect(call.payload.code).toBe(code);
  expect(String(call.payload.hint)).toContain(enFragment);
}

function actionTools(payload: Record<string, unknown>): string[] {
  const rules = objectField(payload, "rules");
  const actions = rules.availableActions;
  if (!Array.isArray(actions)) throw new Error("missing availableActions");
  return actions.map((action) => stringField(action, "tool"));
}

function action(payload: Record<string, unknown>, tool: string): Record<string, unknown> {
  const rules = objectField(payload, "rules");
  const actions = rules.availableActions;
  if (!Array.isArray(actions)) throw new Error("missing availableActions");
  const found = actions.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).tool === tool);
  if (!found || typeof found !== "object") throw new Error(`missing action ${tool}`);
  return found as Record<string, unknown>;
}

describe("workflow project rebind guard", () => {
  it("blocks silent cross-project moves, allows explicit keepBoundWorkflow, and keeps unbound moves unchanged", async () => {
    const { desk, auth, session, projectA, projectB, connectionId } = await setup();
    const humanTemplate = await makeTemplate(desk, auth, connectionId, [{ name: "人审", kind: "human_only", position: 0, promptTemplate: "看" }]);
    const taskId = await makeTask(desk, auth, projectA, "已绑定任务", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const stagesBefore = desk.store.workflow.listTaskStages(taskId).map(({ id }) => id);

    const zhLocked = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: projectB }, "zh-CN");
    await expectHumanError(zhLocked, 409, "workflow_project_locked", "zh-CN", "keepBoundWorkflow: true", "keepBoundWorkflow: true");
    const enLocked = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: projectB }, "en");
    await expectHumanError(enLocked, 409, "workflow_project_locked", "en", "不会更换已绑定的阶段", "does not replace the bound stages");
    expect(desk.store.tasks.getTask(taskId)?.project_id).toBe(projectA);

    const badFlag = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: projectB, keepBoundWorkflow: "yes" });
    expect(badFlag.status).toBe(400);
    expect(errorField(await jsonObject(badFlag)).code).toBe("bad_field");

    const moved = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: projectB, keepBoundWorkflow: true });
    expect(moved.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.project_id).toBe(projectB);
    expect(desk.store.workflow.listTaskStages(taskId).map(({ id }) => id)).toEqual(stagesBefore);
    const moveActivity = desk.store.collaboration.listActivity(taskId).find((row) => row.kind === "project_moved");
    expect(moveActivity?.body).toContain("仅将所属项目调整为「项目乙」");
    expect(moveActivity?.body).toContain("已绑定的阶段与执行环境未变更");

    const sameProject = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: projectB, title: "只改标题" });
    expect(sameProject.status).toBe(200);

    const unbound = await makeTask(desk, auth, projectA, "未绑定任务");
    const unboundMove = await human(desk, auth, "PATCH", `/api/tasks/${unbound}`, { projectId: projectB });
    expect(unboundMove.status).toBe(200);
    expect(desk.store.tasks.getTask(unbound)?.project_id).toBe(projectB);

    const admin = await issueAdmin(desk, auth);
    const agentBound = await makeTask(desk, auth, projectA, "管理接口绑定任务", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${agentBound}/start`, {})).status).toBe(200);
    await expectAgentError(await agentRest(desk, admin, "PATCH", `/api/agent/v1/tasks/${agentBound}`, { projectId: projectB }), 409, "workflow_project_locked", "does not replace the bound stages");
    const mcpBlocked = await mcpCall(desk, admin, "update_task", { taskId: agentBound, projectId: projectB });
    expectMcpError(mcpBlocked, 409, "workflow_project_locked", "keepBoundWorkflow: true");
    const mcpMoved = await mcpCall(desk, admin, "update_task", { taskId: agentBound, projectId: projectB, keepBoundWorkflow: true });
    expect(mcpMoved.isError).toBe(false);
    expect(stringField(mcpMoved.payload, "task", "projectId")).toBe(projectB);
    const movedActivities = desk.store.collaboration.listActivity(agentBound);
    expect(movedActivities.filter((row) => row.kind === "project_moved")).toHaveLength(1);
    expect(movedActivities.some((row) => row.kind === "updated")).toBe(false);

    const agentTemplate = await makeTemplate(desk, auth, connectionId, [agentStage("实现", 0, { allowAgentEditTask: true })]);
    const runTask = await makeTask(desk, auth, projectA, "阶段令牌任务", agentTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${runTask}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(runTask)?.current_run_id ?? "";
    const runToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? bindRunToken(desk.store, runId);
    const runMove = await mcpCall(desk, runToken, "update_task", { title: "越权改项目", reason: "尝试", projectId: projectB });
    expectMcpError(runMove, 403, "forbidden_field", "");
    const runKeep = await mcpCall(desk, runToken, "update_task", { title: "越权保留", reason: "尝试", keepBoundWorkflow: true });
    expectMcpError(runKeep, 403, "forbidden_field", "");
    expect(desk.store.tasks.getTask(runTask)?.project_id).toBe(projectA);
  });

  it("freezes inherited connection, directory, and worktree defaults across an explicit bound move", async () => {
    const { desk, auth, connectionId } = await setup();
    const secondConnectionResponse = await human(desk, auth, "POST", "/api/connections", { name: "乙机", url: "ws://127.0.0.1:6768/ws" });
    expect(secondConnectionResponse.status).toBe(201);
    const secondConnection = stringField(await jsonObject(secondConnectionResponse), "connection", "id");
    const source = await makeProjectWithDefaults(desk, auth, "环境甲", connectionId, "/repo/a", "main", true);
    const destination = await makeProjectWithDefaults(desk, auth, "环境乙", secondConnection, "/repo/b", "dev", false);
    const template = await makeTemplate(desk, auth, connectionId, [agentStage("实现", 0), agentStage("复核", 1)]);
    const taskId = await makeTask(desk, auth, source, "环境保持任务", template);
    expect((await human(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const moved = await human(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: destination, keepBoundWorkflow: true });
    expect(moved.status).toBe(200);
    for (const stage of desk.store.workflow.listTaskStages(taskId)) {
      expect(stage.connection_id).toBe(connectionId);
      expect(stage.cwd).toBe("/repo/a");
    }
    const movedTask = desk.store.tasks.getTask(taskId);
    expect(movedTask).toMatchObject({ worktree_enabled: 1, worktree_base: "main" });
    if (!movedTask) throw new Error("missing moved task");
    expect(effectiveWorktreeBase(movedTask, desk.store.tasks.getProject(destination))).toBe("main");
    const firstRun = movedTask?.current_run_id ?? "";
    await desk.engine.deliverStage(taskId, firstRun, { kind: "human", name: "验收人" }, { summary: "进入下一阶段" });
    const latestRun = desk.store.runs.listStageRuns(taskId).at(-1);
    expect(latestRun).toMatchObject({ connection_id: connectionId, cwd: "/repo/a" });

    const sourceMissing = await human(desk, auth, "POST", "/api/projects", { name: "缺环境项目", defaultConnectionId: connectionId });
    expect(sourceMissing.status).toBe(201);
    const sourceMissingId = stringField(await jsonObject(sourceMissing), "project", "id");
    const missingTemplate = await makeTemplate(desk, auth, connectionId, [agentStage("缺环境实现", 0)]);
    const missingTask = await makeTask(desk, auth, sourceMissingId, "缺环境任务", missingTemplate);
    bindTaskSnapshot(desk.store, missingTask, missingTemplate);
    const unpreservable = await human(desk, auth, "PATCH", `/api/tasks/${missingTask}`, { projectId: destination, keepBoundWorkflow: true }, "zh-CN");
    expect(unpreservable.status).toBe(409);
    const error = errorField(await jsonObject(unpreservable));
    expect(error.code).toBe("workflow_project_env_unpreservable");
    expect(error.hint).toContain("cwd");
    expect(error.hint).toContain("worktreeBase");
    expect(error.translations?.en.hint).toContain("clear those destination defaults");
    expect(desk.store.tasks.getTask(missingTask)?.project_id).toBe(sourceMissingId);
  });
});

async function makeProjectWithDefaults(desk: Desk, auth: Auth, name: string, connectionId: string, cwd: string, worktreeBase: string | null, worktreeEnabled: boolean): Promise<string> {
  const response = await human(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: cwd,
    worktreeBase,
    worktreeEnabled,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return stringField(await jsonObject(response), "project", "id");
}

describe("workflow error hints", () => {
  it("returns actionable bilingual hints for start_failed, bound, template preference, missing template, and missing environment", async () => {
    const { desk, auth, connectionId, projectA, projectB, projectC } = await setup();
    const admin = await issueAdmin(desk, auth);
    const humanTemplate = await makeTemplate(desk, auth, connectionId, [{ name: "人审", kind: "human_only", position: 0, promptTemplate: "看" }]);
    const bareTemplate = await makeTemplate(desk, auth, connectionId, [{ name: "做", kind: "agent", position: 0 }]);

    const failedTask = await makeTask(desk, auth, projectA, "启动失败", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${failedTask}/start`, {})).status).toBe(200);
    desk.store.tasks.updateTask(failedTask, { workflow_state: "failed", updated_at: new Date().toISOString() });
    const failZh = "不会更换项目或模板";
    const failEn = "does not change the project or template";
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${failedTask}/start`, {}, "zh-CN"), 409, "send_back_required", "zh-CN", failZh, failEn);
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${failedTask}/start`, {}, "en"), 409, "send_back_required", "en", failZh, failEn);
    await expectAgentError(await agentRest(desk, admin, "POST", `/api/agent/v1/tasks/${failedTask}/start`, {}), 409, "send_back_required", failEn);
    expectMcpError(await mcpCall(desk, admin, "start_workflow", { taskId: failedTask }), 409, "send_back_required", failEn);

    const boundTask = await makeTask(desk, auth, projectA, "已固化任务", humanTemplate);
    bindTaskSnapshot(desk.store, boundTask, humanTemplate);
    const customBody = { stages: [{ name: "定制", kind: "human_only", position: 0, promptTemplate: "看" }] };
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${boundTask}/start`, customBody, "zh-CN"), 409, "already_bound", "zh-CN", "调整尚未开始的后续阶段请用 patch_task_workflow", "Use patch_task_workflow to change later unstarted stages");
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${boundTask}/start`, customBody, "en"), 409, "already_bound", "en", "调整尚未开始的后续阶段请用 patch_task_workflow", "Use patch_task_workflow to change later unstarted stages");
    await expectAgentError(await agentRest(desk, admin, "POST", `/api/agent/v1/tasks/${boundTask}/start`, customBody), 409, "already_bound", "patch_task_workflow");
    expectMcpError(await mcpCall(desk, admin, "start_workflow", { taskId: boundTask, ...customBody }), 409, "already_bound", "patch_task_workflow");

    const secondTemplate = await makeTemplate(desk, auth, connectionId, [{ name: "另一人审", kind: "human_only", position: 0, promptTemplate: "看" }]);
    const switchZh = "不能通过 start_workflow 更换已有阶段任务的模板";
    const switchEn = "cannot switch the template of a task with bound stages";
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${boundTask}/start`, { templateId: secondTemplate }, "zh-CN"), 409, "already_bound", "zh-CN", switchZh, switchEn);
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${boundTask}/start`, { templateId: secondTemplate }, "en"), 409, "already_bound", "en", switchZh, switchEn);
    await expectAgentError(await agentRest(desk, admin, "POST", `/api/agent/v1/tasks/${boundTask}/start`, { templateId: secondTemplate }), 409, "already_bound", switchEn);
    expectMcpError(await mcpCall(desk, admin, "start_workflow", { taskId: boundTask, templateId: secondTemplate }), 409, "already_bound", switchEn);

    const prefZh = "调整尚未开始的后续阶段请用 patch_task_workflow";
    const prefEn = "Use patch_task_workflow to change later unstarted stages";
    await expectHumanError(await human(desk, auth, "PATCH", `/api/tasks/${boundTask}`, { templateId: secondTemplate }, "zh-CN"), 409, "already_bound", "zh-CN", prefZh, prefEn);
    await expectHumanError(await human(desk, auth, "PATCH", `/api/tasks/${boundTask}`, { templateId: secondTemplate }, "en"), 409, "already_bound", "en", prefZh, prefEn);
    await expectAgentError(await agentRest(desk, admin, "PATCH", `/api/agent/v1/tasks/${boundTask}`, { templateId: secondTemplate }), 409, "already_bound", prefEn);
    expectMcpError(await mcpCall(desk, admin, "update_task", { taskId: boundTask, templateId: secondTemplate }), 409, "already_bound", prefEn);

    const noTemplateTask = await makeTask(desk, auth, projectC, "无模板任务");
    const noneZh = "可在 start_workflow 传 templateId 或自定义 stages";
    const noneEn = "Pass templateId or custom stages to start_workflow";
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${noTemplateTask}/start`, {}, "zh-CN"), 400, "no_template", "zh-CN", noneZh, noneEn);
    await expectHumanError(await human(desk, auth, "POST", `/api/tasks/${noTemplateTask}/start`, {}, "en"), 400, "no_template", "en", noneZh, noneEn);
    await expectAgentError(await agentRest(desk, admin, "POST", `/api/agent/v1/tasks/${noTemplateTask}/start`, {}), 400, "no_template", noneEn);
    expectMcpError(await mcpCall(desk, admin, "start_workflow", { taskId: noTemplateTask }), 400, "no_template", noneEn);

    const defaultProjectId = desk.store.tasks.getDefaultProject()?.id ?? "";
    const envTask = await makeTask(desk, auth, defaultProjectId, "缺环境任务", bareTemplate);
    const envZh = "connectionId, cwd, modelCandidates";
    const envEn = "Missing: connectionId, cwd, modelCandidates";
    const envHumanZh = await human(desk, auth, "POST", `/api/tasks/${envTask}/start`, {}, "zh-CN");
    expect(envHumanZh.status).toBe(400);
    const envZhError = errorField(await jsonObject(envHumanZh));
    expect(envZhError.code).toBe("stage_env_missing");
    expect(envZhError.message).toContain("缺宿主机连接");
    expect(envZhError.hint).toContain(envZh);
    expect(envZhError.hint).toContain("update_project");
    expect(envZhError.translations?.en.hint).toContain(envEn);
    const envHumanEn = await human(desk, auth, "POST", `/api/tasks/${envTask}/start`, {}, "en");
    await expectHumanError(envHumanEn, 400, "stage_env_missing", "en", envZh, envEn);
    await expectAgentError(await agentRest(desk, admin, "POST", `/api/agent/v1/tasks/${envTask}/start`, {}), 400, "stage_env_missing", envEn);
    expectMcpError(await mcpCall(desk, admin, "start_workflow", { taskId: envTask }), 400, "stage_env_missing", envEn);
    expect(desk.store.tasks.getTask(noTemplateTask)?.project_id).toBe(projectC);
    expect(desk.store.tasks.getTask(boundTask)?.project_id).toBe(projectA);
    expect(projectB).not.toBe(projectA);
  });
});

describe("available actions in task context", () => {
  it("lists only lawful actions for idle, running, awaiting delivery, failed, waiting human, completed, and closed states", async () => {
    const { desk, auth, connectionId, projectA } = await setup();
    const admin = await issueAdmin(desk, auth);

    const unbound = await makeTask(desk, auth, projectA, "未启动任务");
    for (const mode of [undefined, "full"] as const) {
      const idle = await mcpCall(desk, admin, "get_task_context", { taskId: unbound, ...(mode ? { mode } : {}) });
      expect(actionTools(idle.payload)).toEqual(["start_workflow", "update_task", "close_task"]);
      expect(objectField(action(idle.payload, "start_workflow"), "required")).toEqual({ taskId: unbound });
      expect(objectField(action(idle.payload, "close_task"), "required").expectedRunId).toBeNull();
    }

    const bindingTemplate = await makeTemplate(desk, auth, connectionId, [agentStage("固化", 0)]);
    const boundIdle = await makeTask(desk, auth, projectA, "已绑定未启动", bindingTemplate);
    bindTaskSnapshot(desk.store, boundIdle, bindingTemplate);
    const boundIdleContext = await mcpCall(desk, admin, "get_task_context", { taskId: boundIdle });
    expect(actionTools(boundIdleContext.payload)).toEqual(["start_workflow", "close_task"]);
    expect(String(action(boundIdleContext.payload, "start_workflow").note)).toContain("does not change the project or template");

    const twoStage = await makeTemplate(desk, auth, connectionId, [
      agentStage("实现", 0, {
        allowAgentEditTask: true,
        allowAgentEditFutureStages: true,
        allowAgentSubmitSetupProposal: true,
      }),
      agentStage("复查", 1, { defaultRejectPosition: 0 }),
    ]);
    const runTask = await makeTask(desk, auth, projectA, "运行任务", twoStage);
    expect((await human(desk, auth, "POST", `/api/tasks/${runTask}/start`, {})).status).toBe(200);
    const firstRunId = desk.store.tasks.getTask(runTask)?.current_run_id ?? "";
    const firstStageId = desk.store.tasks.getTask(runTask)?.current_stage_id ?? "";

    const adminRunning = await mcpCall(desk, admin, "get_task_context", { taskId: runTask });
    expect(actionTools(adminRunning.payload)).toEqual(["deliver_stage", "patch_task_workflow", "close_task"]);
    expect(objectField(action(adminRunning.payload, "deliver_stage"), "required")).toEqual({ taskId: runTask, stageRunId: firstRunId });
    expect(objectField(action(adminRunning.payload, "patch_task_workflow"), "required")).toMatchObject({
      taskId: runTask, expectedStageId: firstStageId, expectedRunId: firstRunId,
    });

    const runToken = bindRunToken(desk.store, firstRunId);
    for (const mode of ["stage", undefined, "full"] as const) {
      const runContext = await mcpCall(desk, runToken, "get_task_context", mode ? { mode } : {});
      expect(actionTools(runContext.payload)).toEqual(["deliver_stage", "patch_task_workflow", "submit_setup_proposal", "update_task"]);
      expect(objectField(action(runContext.payload, "deliver_stage"), "required")).toEqual({ stageRunId: firstRunId });
      expect(objectField(action(runContext.payload, "patch_task_workflow"), "required")).toMatchObject({
        expectedStageId: firstStageId, expectedRunId: firstRunId,
      });
      expect(actionTools(runContext.payload)).not.toContain("close_task");
      expect(actionTools(runContext.payload)).not.toContain("start_workflow");
    }

    await desk.engine.deliverStage(runTask, firstRunId, { kind: "human", name: "验收人" }, { summary: "进入复查" });
    await desk.bridge.drain();
    const secondRunId = desk.store.tasks.getTask(runTask)?.current_run_id ?? "";
    const secondStageId = desk.store.tasks.getTask(runTask)?.current_stage_id ?? "";
    expect(secondStageId).not.toBe(firstStageId);
    const secondRunToken = bindRunToken(desk.store, secondRunId);
    const runSecond = await mcpCall(desk, secondRunToken, "get_task_context", { mode: "stage" });
    expect(actionTools(runSecond.payload)).toEqual(["deliver_stage", "reject_stage"]);
    const runReject = action(runSecond.payload, "reject_stage");
    expect(objectField(runReject, "required")).toEqual({ reason: null });
    expect(String(runReject.note)).toContain("default earlier stage");
    expect(String(runReject.note)).toContain("does not change the project or template");
    desk.store.tasks.updateTask(runTask, { auto_reject_count: 6, updated_at: new Date().toISOString() });
    const atHardLimit = await mcpCall(desk, secondRunToken, "get_task_context", { mode: "stage" });
    expect(actionTools(atHardLimit.payload)).toEqual(["deliver_stage"]);
    desk.store.tasks.updateTask(runTask, { auto_reject_count: 0, updated_at: new Date().toISOString() });

    const adminSecond = await mcpCall(desk, admin, "get_task_context", { taskId: runTask });
    expect(actionTools(adminSecond.payload)).toEqual(["deliver_stage", "reject_stage", "patch_task_workflow", "close_task"]);
    expect(objectField(action(adminSecond.payload, "reject_stage"), "required")).toMatchObject({
      taskId: runTask, stageId: secondStageId, targetStageId: firstStageId, expectedRunId: secondRunId,
    });
    expect(String(action(adminSecond.payload, "reject_stage").note)).toContain("does not change the project or template");
    expect(String(action(adminSecond.payload, "reject_stage").note)).toContain("targetStageId");

    desk.store.tasks.updateTask(runTask, { workflow_state: "failed", updated_at: new Date().toISOString() });
    const adminFailed = await mcpCall(desk, admin, "get_task_context", { taskId: runTask });
    expect(actionTools(adminFailed.payload)).toEqual(["reject_stage", "patch_task_workflow", "close_task"]);
    expect(actionTools(adminFailed.payload)).not.toContain("start_workflow");
    expect(String(action(adminFailed.payload, "reject_stage").note)).toContain("never changes the project or template");
    expect(String(action(adminFailed.payload, "reject_stage").note)).toContain("do not send back");

    const humanTemplate = await makeTemplate(desk, auth, connectionId, [
      agentStage("先做", 0),
      { name: "人审", kind: "human_only", position: 1, promptTemplate: "看" },
    ]);
    const humanTask = await makeTask(desk, auth, projectA, "等待人工", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const humanFirstRun = desk.store.tasks.getTask(humanTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(humanTask, humanFirstRun, { kind: "human", name: "验收人" }, { summary: "交由人工" });
    expect(desk.store.tasks.getTask(humanTask)?.workflow_state).toBe("waiting_human");
    const humanWaiting = await mcpCall(desk, admin, "get_task_context", { taskId: humanTask });
    expect(actionTools(humanWaiting.payload)).toEqual(["approve_stage", "reject_stage", "patch_task_workflow", "close_task"]);
    expect(String(action(humanWaiting.payload, "approve_stage").note)).toContain("human-only stage");
    expect(objectField(action(humanWaiting.payload, "approve_stage"), "required")).toMatchObject({
      taskId: humanTask, stageId: desk.store.tasks.getTask(humanTask)?.current_stage_id, expectedRunId: desk.store.tasks.getTask(humanTask)?.current_run_id,
    });
    desk.store.tasks.updateTask(humanTask, { status: "blocked", updated_at: new Date().toISOString() });
    const blockedApproval = await mcpCall(desk, admin, "get_task_context", { taskId: humanTask });
    expect(actionTools(blockedApproval.payload)).not.toContain("approve_stage");
    expect(actionTools(blockedApproval.payload)).toEqual(["reject_stage", "patch_task_workflow", "close_task"]);
    desk.store.tasks.updateTask(humanTask, { status: "awaiting_review", updated_at: new Date().toISOString() });

    const timerTemplate = await makeTemplate(desk, auth, connectionId, [
      agentStage("先做", 0),
      { name: "等待", kind: "delay", position: 1, delaySeconds: 60 },
    ]);
    const timerTask = await makeTask(desk, auth, projectA, "等待定时", timerTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${timerTask}/start`, {})).status).toBe(200);
    const timerFirstRun = desk.store.tasks.getTask(timerTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(timerTask, timerFirstRun, { kind: "human", name: "验收人" }, { summary: "进入等待" });
    expect(desk.store.tasks.getTask(timerTask)?.workflow_state).toBe("waiting_timer");
    const adminTimer = await mcpCall(desk, admin, "get_task_context", { taskId: timerTask });
    expect(actionTools(adminTimer.payload)).toEqual(["approve_stage", "reject_stage", "patch_task_workflow", "close_task"]);
    expect(String(action(adminTimer.payload, "approve_stage").when)).toContain("Skip the timer");

    const completedTask = await makeTask(desk, auth, projectA, "已完成任务", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${completedTask}/start`, {})).status).toBe(200);
    desk.store.tasks.updateTask(completedTask, { status: "done", workflow_state: "completed", completed_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    const adminCompleted = await mcpCall(desk, admin, "get_task_context", { taskId: completedTask });
    expect(actionTools(adminCompleted.payload)).toEqual(["reject_stage"]);
    expect(String(action(adminCompleted.payload, "reject_stage").note)).toContain("does not change the project or template");

    const closedTask = await makeTask(desk, auth, projectA, "已关闭任务", humanTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${closedTask}/start`, {})).status).toBe(200);
    desk.store.tasks.updateTask(closedTask, { status: "closed", workflow_state: "closed", closed_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    const adminClosed = await mcpCall(desk, admin, "get_task_context", { taskId: closedTask });
    expect(actionTools(adminClosed.payload)).toEqual([]);

    const linkedSource = await makeTask(desk, auth, projectA, "关联源");
    const linkedPeer = await makeTask(desk, auth, projectA, "关联目标");
    expect((await human(desk, auth, "POST", `/api/tasks/${linkedSource}/links`, { targetTaskId: linkedPeer, relation: "blocks" })).status).toBe(201);
    const linked = await mcpCall(desk, admin, "get_linked_task", { taskId: linkedSource, linkedTaskId: linkedPeer });
    expect(linked.payload).not.toHaveProperty("rules");
  });

  it("withholds unavailable approval and delivery actions for delivered final, blocked, and unreachable runs", async () => {
    const { desk, auth, connectionId, projectA } = await setup();
    const admin = await issueAdmin(desk, auth);
    const finalTemplate = await makeTemplate(desk, auth, connectionId, [agentStage("末段", 0, { autoAdvance: false })]);
    const finalTask = await makeTask(desk, auth, projectA, "末段待验收", finalTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${finalTask}/start`, {})).status).toBe(200);
    const finalRunId = desk.store.tasks.getTask(finalTask)?.current_run_id ?? "";
    await desk.engine.deliverStage(finalTask, finalRunId, { kind: "agent", name: "末段", stageRunId: finalRunId }, { summary: "交付末段" });
    expect(desk.store.tasks.getTask(finalTask)?.workflow_state).toBe("waiting_human");
    const finalContext = await mcpCall(desk, admin, "get_task_context", { taskId: finalTask });
    expect(actionTools(finalContext.payload)).toEqual(["accept_task", "patch_task_workflow", "close_task"]);
    expect(actionTools(finalContext.payload)).not.toContain("approve_stage");
    expect(objectField(action(finalContext.payload, "accept_task"), "required")).toEqual({ taskId: finalTask, expectedRunId: finalRunId });
    expect(String(action(finalContext.payload, "accept_task").note)).toContain("human");
    desk.store.tasks.updateTask(finalTask, { status: "blocked", updated_at: new Date().toISOString() });
    const blockedAcceptance = await mcpCall(desk, admin, "get_task_context", { taskId: finalTask });
    expect(actionTools(blockedAcceptance.payload)).not.toContain("accept_task");
    expect(actionTools(blockedAcceptance.payload)).toEqual(["patch_task_workflow", "close_task"]);
    desk.store.tasks.updateTask(finalTask, { status: "awaiting_review", updated_at: new Date().toISOString() });

    const blockedTemplate = await makeTemplate(desk, auth, connectionId, [agentStage("阻塞末段", 0)]);
    const blockedTask = await makeTask(desk, auth, projectA, "阻塞末段任务", blockedTemplate);
    expect((await human(desk, auth, "POST", `/api/tasks/${blockedTask}/start`, {})).status).toBe(200);
    const blockedRunId = desk.store.tasks.getTask(blockedTask)?.current_run_id ?? "";
    desk.store.tasks.updateTask(blockedTask, { status: "blocked", workflow_state: "blocked", updated_at: new Date().toISOString() });
    const blockedAdmin = await mcpCall(desk, admin, "get_task_context", { taskId: blockedTask });
    expect(actionTools(blockedAdmin.payload)).toEqual(["patch_task_workflow", "close_task"]);
    const blockedRunToken = bindRunToken(desk.store, blockedRunId);
    const blockedRun = await mcpCall(desk, blockedRunToken, "get_task_context", { mode: "stage" });
    expect(actionTools(blockedRun.payload)).not.toContain("deliver_stage");

    desk.store.tasks.updateTask(blockedTask, { status: "in_progress", workflow_state: "running", updated_at: new Date().toISOString() });
    desk.store.runs.updateStageRun(blockedRunId, { paseo_unreachable_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    const unreachableAdmin = await mcpCall(desk, admin, "get_task_context", { taskId: blockedTask });
    expect(actionTools(unreachableAdmin.payload)).not.toContain("deliver_stage");
    const unreachableRun = await mcpCall(desk, blockedRunToken, "get_task_context", { mode: "stage" });
    expect(actionTools(unreachableRun.payload)).toEqual(["deliver_stage"]);

    desk.store.runs.updateStageRun(blockedRunId, { paseo_unreachable_at: null, updated_at: new Date().toISOString() });
    desk.store.tasks.updateTask(blockedTask, { workflow_state: "waiting_slot", updated_at: new Date().toISOString() });
    const queuedFinal = await mcpCall(desk, admin, "get_task_context", { taskId: blockedTask });
    expect(actionTools(queuedFinal.payload)).not.toContain("deliver_stage");
    const queuedRun = await mcpCall(desk, blockedRunToken, "get_task_context", { mode: "stage" });
    expect(actionTools(queuedRun.payload)).not.toContain("deliver_stage");
  });
});