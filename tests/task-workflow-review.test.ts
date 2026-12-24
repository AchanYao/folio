import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const LEAK_PROMPT = "PROMPT_LEAK_77";
const LEAK_HOST = "conn_host_leak";
const LEAK_CWD = "/var/folio/secret-cwd";
const INSERT_PROMPT = "INSERT_PROMPT_LEAK";
const INSERT_HOST = "conn_insert_leak";
const INSERT_CWD = "/var/folio/insert-cwd";
const NEXT_MODEL = "omp/cheap/review-model";
const INSERTED_MODEL = "omp/cheap/inserted-model";

describe("task workflow review fixes", () => {
  it("applies an authorized stage patch through MCP, then starts the next stage on the new model", async () => {
    const { desk, auth, projectId, templateId } = await fixture({ triage: true });
    const admin = await issueToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "阶段令牌补丁", templateId, autoStart: true });
    const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const token = bindRunToken(desk.store, task.currentRunId);
    const develop = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "开发")!;
    const runsBefore = JSON.stringify(desk.store.runs.listStageRuns(task.id));
    const reason = "只要改后续模型，不要碰当前会话。".repeat(8);
    const now = new Date().toISOString();
    for (const [id, name] of [[LEAK_HOST, "泄露测试宿主"], [INSERT_HOST, "插入测试宿主"]] as const) {
      desk.store.connections.insertConnection({
        id, name, url: "ws://127.0.0.1:9/ws", transport: "direct", relay_security: null,
        watch_enabled: 0, inject_folio_mcp: 1, system_prompt: "", server_id: null,
        endpoint_generation: 0, created_at: now, updated_at: now,
      });
    }

    const patched = await mcp(desk, token, "tools/call", { name: "patch_task_workflow", arguments: {
      ops: [
        { op: "update_stage", stageId: develop.id, fields: {
          modelCandidates: [{ provider: NEXT_MODEL, modeId: "fast", thinkingOptionId: "low" }],
          promptTemplate: LEAK_PROMPT, connectionId: LEAK_HOST, cwd: LEAK_CWD,
        } },
        { op: "insert_stage", at: 2, stage: {
          name: "便宜插入", kind: "agent",
          modelCandidates: [{ provider: INSERTED_MODEL, modeId: null, thinkingOptionId: null }],
          promptTemplate: INSERT_PROMPT, connectionId: INSERT_HOST, cwd: INSERT_CWD,
        } },
      ],
      reason, expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    } });
    const patchedBody = toolJson(patched) as { task?: { id: string }; stages?: Array<{ name: string }> };
    expect(patchedBody.task?.id).toBe(task.id);
    expect(patchedBody.stages?.map((stage) => stage.name)).toEqual(["立项", "开发", "便宜插入", "审查", "验收"]);
    expect(desk.store.workflow.getTaskStage(develop.id)?.model_candidates_json).toContain(NEXT_MODEL);
    expect(desk.store.workflow.getTaskStage(develop.id)?.prompt_template).toBe(LEAK_PROMPT);
    expect(JSON.stringify(desk.store.runs.listStageRuns(task.id))).toBe(runsBefore);

    const comment = desk.store.collaboration.listComments(task.id).find((item) => item.body.includes(reason));
    expect(comment?.body).toContain(NEXT_MODEL);
    expect(comment?.body).toContain("fast");
    expect(comment?.body).toContain("low");
    expect(comment?.body).toContain(INSERTED_MODEL);
    expect(comment?.body).not.toContain(LEAK_PROMPT);
    expect(comment?.body).not.toContain(LEAK_HOST);
    expect(comment?.body).not.toContain(LEAK_CWD);
    expect(comment?.body).not.toContain(INSERT_PROMPT);
    expect(comment?.body).not.toContain(INSERT_HOST);
    expect(comment?.body).not.toContain(INSERT_CWD);
    const activity = desk.store.collaboration.listActivity(task.id).map((item) => item.body).join("\n");
    expect(activity).toContain(NEXT_MODEL);
    expect(activity).toContain(INSERTED_MODEL);
    expect(activity).not.toContain(LEAK_PROMPT);
    expect(activity).not.toContain(LEAK_CWD);

    const share = await json(desk, auth, "POST", `/api/tasks/${task.id}/shares`, { preset: "1d", includeComments: true, includeWorkflow: false });
    expect(share.status).toBe(201);
    const shareToken = (await share.json() as { token: string }).token;
    const view = await (await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } })).json() as { comments?: Array<{ body: string }> };
    const shared = JSON.stringify(view);
    expect(view.comments?.some((item) => item.body.includes(reason) && item.body.includes(NEXT_MODEL) && item.body.includes(INSERTED_MODEL))).toBe(true);
    expect(shared).not.toContain(LEAK_PROMPT);
    expect(shared).not.toContain(LEAK_HOST);
    expect(shared).not.toContain(LEAK_CWD);
    expect(shared).not.toContain(INSERT_PROMPT);
    expect(shared).not.toContain("promptTemplate");

    const stale = await mcp(desk, token, "tools/call", { name: "patch_task_workflow", arguments: {
      taskId: task.id, ops: [{ op: "update_stage", stageId: develop.id, fields: { name: "过期" } }],
      reason: "过期锁", expectedStageId: task.currentStageId, expectedRunId: "run_not_current",
    } });
    expect(toolJson(stale)).toMatchObject({ status: 409, code: "not_current" });
    expect(desk.store.workflow.getTaskStage(develop.id)?.name).toBe("开发");

    desk.store.db.prepare("UPDATE task_stages SET allow_agent_edit_future_stages = 0 WHERE id = ?").run(task.currentStageId);
    const hidden = await mcp(desk, token, "tools/list", {});
    expect(((hidden.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name)).not.toContain("patch_task_workflow");
    const denied = await mcp(desk, token, "tools/call", { name: "patch_task_workflow", arguments: {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { name: "关了" } }],
      reason: "权限已关", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    } });
    expect(toolJson(denied)).toMatchObject({ status: 403 });
    expect(desk.store.workflow.getTaskStage(develop.id)?.name).toBe("开发");

    const delivered = await mcp(desk, token, "tools/call", { name: "deliver_stage", arguments: { summary: "立项完成" } });
    expect(toolJson(delivered)).toMatchObject({ task: { id: task.id } });
    const next = desk.store.tasks.getTask(task.id)!;
    expect(next.current_stage_id).toBe(develop.id);
    const nextRun = desk.store.runs.getStageRun(next.current_run_id!);
    expect(nextRun?.provider).toBe(NEXT_MODEL);
    expect(nextRun?.task_stage_id).toBe(develop.id);
  });

  it("detaches a preferred template on custom start and on a no-op patch, and rejects mixed start input", async () => {
    const { desk, auth, projectId, templateId } = await fixture();
    const admin = await issueToken(desk, auth);
    const stages = [agentStage("实现", 0, "omp/cheap/model"), humanStage("验收", 1)];

    const restId = await makeTask(desk, auth, projectId, "偏好后自定义", templateId);
    expect(desk.store.tasks.getTask(restId)?.template_id).toBe(templateId);
    const rest = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${restId}/start`, { stages, reason: "不用原模板" });
    expect(rest.status).toBe(200);
    expect(desk.store.tasks.getTask(restId)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(restId).map((stage) => stage.name)).toEqual(["实现", "验收"]);

    const mcpId = await makeTask(desk, auth, projectId, "偏好后 MCP", templateId);
    const started = await mcp(desk, admin, "tools/call", { name: "start_workflow", arguments: { taskId: mcpId, stages } });
    expect(toolJson(started)).toMatchObject({ task: { id: mcpId, templateId: null } });
    expect(desk.store.workflow.taskHasStages(mcpId)).toBe(true);

    const running = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "同值补丁", templateId, autoStart: true });
    const task = (await running.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const develop = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "开发")!;
    const same = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { name: develop.name } }],
      reason: "值没变也要脱离", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(same.status).toBe(200);
    expect(desk.store.tasks.getTask(task.id)?.template_id).toBeNull();
    expect(desk.store.workflow.getTaskStage(develop.id)?.name).toBe("开发");
    expect(desk.store.collaboration.listActivity(task.id).some((item) => item.body.includes("脱离模板同步"))).toBe(true);

    const mcpRunning = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "同值 MCP", templateId, autoStart: true });
    const mcpTask = (await mcpRunning.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const mcpDevelop = desk.store.workflow.listTaskStages(mcpTask.id).find((stage) => stage.name === "开发")!;
    const mcpSame = await mcp(desk, admin, "tools/call", { name: "patch_task_workflow", arguments: {
      taskId: mcpTask.id, ops: [{ op: "update_stage", stageId: mcpDevelop.id, fields: { name: "开发" } }],
      reason: "MCP 同值", expectedStageId: mcpTask.currentStageId, expectedRunId: mcpTask.currentRunId,
    } });
    expect(toolJson(mcpSame)).toMatchObject({ task: { id: mcpTask.id, templateId: null } });

    const templateStages = desk.store.templates.listWorkflowStages(templateId);
    const migrated = await mcp(desk, admin, "tools/call", { name: "update_template", arguments: {
      id: templateId,
      stages: templateStages.map((stage) => ({
        id: stage.id, name: stage.name, position: stage.position, kind: stage.kind, promptTemplate: stage.prompt_template,
        autoAdvance: stage.auto_advance === 1,
        ...(stage.kind === "agent" ? { modelCandidates: [{ provider: "omp/migrated/model", modeId: null, thinkingOptionId: null }] } : {}),
      })),
    } });
    expect(toolJson(migrated)).toMatchObject({ template: { id: templateId } });
    const stillBound = new Set(desk.store.tasks.listTasksByTemplate(templateId).map((item) => item.id));
    expect(stillBound.has(restId)).toBe(false);
    expect(stillBound.has(mcpId)).toBe(false);
    expect(stillBound.has(task.id)).toBe(false);
    expect(stillBound.has(mcpTask.id)).toBe(false);
    expect(desk.store.workflow.listTaskStages(restId).some((stage) => stage.model_candidates_json.includes("omp/migrated/model"))).toBe(false);
    expect(desk.store.workflow.listTaskStages(task.id).some((stage) => stage.model_candidates_json.includes("omp/migrated/model"))).toBe(false);

    const mixed = await makeTask(desk, auth, projectId, "空补丁也互斥", templateId);
    const rejected = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${mixed}/start`, { stages, stagePatches: [] });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error.code).toBe("bad_field");
    expect(desk.store.workflow.taskHasStages(mixed)).toBe(false);
    expect(desk.store.tasks.getTask(mixed)?.template_id).toBe(templateId);
    const createdMixed = await mcp(desk, admin, "tools/call", { name: "create_task", arguments: {
      projectId, title: "创建时互斥", templateId, autoStart: true, stages, stagePatches: [],
    } });
    expect(toolJson(createdMixed)).toMatchObject({ status: 400, code: "bad_field" });
    expect(desk.store.tasks.listTasks({ projectId }).some((item) => item.title === "创建时互斥" && desk.store.workflow.taskHasStages(item.id))).toBe(false);

    const plain = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "空补丁仍绑定", templateId, autoStart: true, stagePatches: [] });
    expect(plain.status).toBe(201);
    const plainBody = await plain.json() as { task: { id: string; templateId: string | null } };
    expect(plainBody.task.templateId).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(plainBody.task.id)).toHaveLength(4);
  });

  it("migrates allowAgentEditFutureStages onto bound tasks, including inserted stages", async () => {
    const { desk, auth, projectId, templateId } = await fixture();
    const admin = await issueToken(desk, auth);
    const bound = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "仍绑定", templateId, autoStart: true });
    const boundTask = (await bound.json() as { task: { id: string; currentRunId: string } }).task;
    const detached = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "已脱离", templateId, autoStart: true });
    const detachedTask = (await detached.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const detachedDevelop = desk.store.workflow.listTaskStages(detachedTask.id).find((stage) => stage.name === "开发")!;
    const marked = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${detachedTask.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: detachedDevelop.id, fields: { name: "开发留存" } }],
      reason: "先脱离", expectedStageId: detachedTask.currentStageId, expectedRunId: detachedTask.currentRunId,
    });
    expect(marked.status).toBe(200);
    expect(desk.store.tasks.getTask(detachedTask.id)?.template_id).toBeNull();

    const rows = desk.store.templates.listWorkflowStages(templateId);
    const payloads: Array<Record<string, unknown>> = rows.map((stage) => ({
      id: stage.id, name: stage.name, position: stage.position, kind: stage.kind, promptTemplate: stage.prompt_template,
      autoAdvance: stage.auto_advance === 1,
      ...(stage.kind === "agent" ? {
        modelCandidates: JSON.parse(stage.model_candidates_json) as unknown[],
        allowAgentEditFutureStages: stage.name === "开发",
      } : {}),
    }));
    payloads.splice(2, 0, {
      name: "补位", position: 2, kind: "agent", autoAdvance: true, promptTemplate: "",
      modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      allowAgentEditFutureStages: true,
    });
    payloads.forEach((stage, index) => { stage.position = index; });
    const saved = await mcp(desk, admin, "tools/call", { name: "update_template", arguments: { id: templateId, stages: payloads } });
    expect(toolJson(saved)).toMatchObject({ template: { id: templateId } });

    const boundStages = desk.store.workflow.listTaskStages(boundTask.id);
    expect(boundStages.find((stage) => stage.name === "开发")?.allow_agent_edit_future_stages).toBe(1);
    expect(boundStages.find((stage) => stage.name === "补位")?.allow_agent_edit_future_stages).toBe(1);
    expect(desk.store.workflow.listTaskStages(detachedTask.id).map((stage) => stage.name)).toEqual(["立项", "开发留存", "审查", "验收"]);
    expect(desk.store.workflow.listTaskStages(detachedTask.id).every((stage) => stage.allow_agent_edit_future_stages === 0)).toBe(true);

    const opener = bindRunToken(desk.store, boundTask.currentRunId);
    const delivered = await mcp(desk, opener, "tools/call", { name: "deliver_stage", arguments: { summary: "进入开发" } });
    expect(toolJson(delivered)).toMatchObject({ task: { id: boundTask.id } });
    const current = desk.store.tasks.getTask(boundTask.id)!;
    expect(desk.store.workflow.getTaskStage(current.current_stage_id!)?.name).toBe("开发");
    const entered = bindRunToken(desk.store, current.current_run_id!);
    const listed = await mcp(desk, entered, "tools/list", {});
    expect(((listed.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name)).toContain("patch_task_workflow");
  });

  it("rejects an unschedulable delay after a patch and keeps a running wake time", async () => {
    const { desk, auth, projectId } = await fixture();
    const admin = await issueToken(desk, auth);
    const delayTemplate = await json(desk, auth, "POST", "/api/templates", {
      name: "含定时", catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        { name: "等待", position: 0, kind: "delay", delaySeconds: 3600 },
        agentStage("之后", 1),
      ],
    });
    expect(delayTemplate.status).toBe(201);
    const delayTemplateId = (await delayTemplate.json() as { template: { id: string } }).template.id;
    const delayStageId = desk.store.templates.listWorkflowStages(delayTemplateId).find((stage) => stage.name === "等待")!.id;

    const idle = await makeTask(desk, auth, projectId, "启动补丁坏定时", delayTemplateId);
    const badStart = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${idle}/start`, {
      stagePatches: [{ op: "update_stage", stageId: delayStageId, fields: { delaySeconds: null } }],
    });
    expect(badStart.status).toBe(409);
    expect((await badStart.json()).error.code).toBe("bad_field");
    expect(desk.store.workflow.taskHasStages(idle)).toBe(false);
    expect(desk.store.tasks.getTask(idle)?.template_id).toBe(delayTemplateId);

    const custom = await makeTask(desk, auth, projectId, "自定义坏定时", delayTemplateId);
    const badCustom = await mcp(desk, admin, "tools/call", { name: "start_workflow", arguments: {
      taskId: custom, stages: [{ name: "坏等待", position: 0, kind: "delay" }],
    } });
    expect(toolJson(badCustom)).toMatchObject({ status: 400, code: "bad_field" });
    expect(desk.store.workflow.taskHasStages(custom)).toBe(false);

    const running = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "定时运行中", templateId: delayTemplateId, autoStart: true });
    const task = (await running.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const waiting = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "等待")!;
    const wake = desk.store.runs.getStageRun(task.currentRunId)?.wake_at;
    expect(wake).toBeTruthy();
    const cleared = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: waiting.id, fields: { delaySeconds: null } }],
      reason: "清掉唯一等待", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(cleared.status).toBe(409);
    expect(desk.store.workflow.getTaskStage(waiting.id)?.delay_seconds).toBe(3600);
    expect(desk.store.runs.getStageRun(task.currentRunId)?.wake_at).toBe(wake);

    const both = await mcp(desk, admin, "tools/call", { name: "patch_task_workflow", arguments: {
      taskId: task.id,
      ops: [{ op: "update_stage", stageId: waiting.id, fields: { delaySeconds: 60, waitUntil: "2031-01-02T03:04:05.000Z" } }],
      reason: "两种等待", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    } });
    expect(toolJson(both)).toMatchObject({ status: 409, code: "bad_field" });
    expect(desk.store.workflow.getTaskStage(waiting.id)?.delay_seconds).toBe(3600);

    const switched = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: waiting.id, fields: { delaySeconds: null, waitUntil: "2031-01-02T03:04:05.000Z" } }],
      reason: "改成固定时刻", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(switched.status).toBe(200);
    expect(desk.store.workflow.getTaskStage(waiting.id)?.delay_seconds).toBeNull();
    expect(desk.store.workflow.getTaskStage(waiting.id)?.wait_until).toBe("2031-01-02T03:04:05.000Z");
    expect(desk.store.runs.getStageRun(task.currentRunId)?.wake_at).toBe(wake);

    const later = await json(desk, auth, "POST", "/api/templates", {
      name: "未来定时", catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("先做", 0), { name: "再等", position: 1, kind: "delay", delaySeconds: 120 }, agentStage("收尾", 2)],
    });
    expect(later.status).toBe(201);
    const laterId = (await later.json() as { template: { id: string } }).template.id;
    const future = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "未来定时", templateId: laterId, autoStart: true });
    const futureTask = (await future.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const again = desk.store.workflow.listTaskStages(futureTask.id).find((stage) => stage.name === "再等")!;
    const inserted = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${futureTask.id}/workflow/patch`, {
      ops: [{ op: "insert_stage", at: 2, stage: { name: "无法排期", kind: "delay" } }],
      reason: "插入空定时", expectedStageId: futureTask.currentStageId, expectedRunId: futureTask.currentRunId,
    });
    expect(inserted.status).toBe(409);
    expect(desk.store.workflow.listTaskStages(futureTask.id)).toHaveLength(3);
    const daily = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${futureTask.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: again.id, fields: { delaySeconds: null, waitUntilTime: "09:30", waitTimezone: "Asia/Shanghai" } }],
      reason: "改成每天", expectedStageId: futureTask.currentStageId, expectedRunId: futureTask.currentRunId,
    });
    expect(daily.status).toBe(200);
    expect(desk.store.workflow.getTaskStage(again.id)?.delay_seconds).toBeNull();
    expect(desk.store.workflow.getTaskStage(again.id)?.wait_until_time).toBe("09:30");
    expect(desk.store.workflow.getTaskStage(again.id)?.wait_timezone).toBe("Asia/Shanghai");
  });
});

async function fixture(options: { triage?: boolean } = {}) {
  const desk = await boot({ session: new FakeSession() });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  const project = await json(desk, auth, "POST", "/api/projects", { name: "案牍", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  expect(project.status).toBe(201);
  const projectId = (await project.json() as { project: { id: string } }).project.id;
  const stages = [
    { ...agentStage("立项", 0), ...(options.triage ? { allowAgentEditFutureStages: true } : {}) },
    agentStage("开发", 1),
    agentStage("审查", 2),
    { ...humanStage("验收", 3), autoAdvance: false },
  ];
  const template = await json(desk, auth, "POST", "/api/templates", { name: "主流程", catalogConnectionId: connectionId, stages });
  expect(template.status).toBe(201);
  const templateId = (await template.json() as { template: { id: string } }).template.id;
  return { desk, auth, projectId, templateId };
}

function agentStage(name: string, position: number, provider = "omp/viate/grok-4.7") {
  return { name, position, kind: "agent", autoAdvance: true, modelCandidates: [{ provider, modeId: null, thinkingOptionId: null }] };
}

function humanStage(name: string, position: number) {
  return { name, position, kind: "human_only", autoAdvance: true };
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string) {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  return (await response.json() as { task: { id: string } }).task.id;
}

async function issueToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }) {
  const token = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(token.status).toBe(201);
  return (await token.json() as { secret: string }).secret;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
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

function mcp(desk: OpenedFolio, token: string, method: string, params: unknown) {
  return Promise.resolve(desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  })).then(async (response) => response.json() as Promise<{ result?: { isError?: boolean; tools?: unknown; content?: Array<{ text?: string }> } }>);
}

function toolJson(body: { result?: { content?: Array<{ text?: string }> } }) {
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}
