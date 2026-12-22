import { afterEach, describe, expect, it } from "vitest";
import { exportTemplateShare } from "../shared/template-share.js";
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

describe("single-task workflow customization", () => {
  it("starts from custom stages or a template patch, then rejects conflicting input", async () => {
    const { desk, auth, projectId, templateId, devId } = await fixture();
    const admin = await issueToken(desk, auth);
    const sibling = await makeTask(desk, auth, projectId, "对照", templateId);
    const custom = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId, title: "自定义", autoStart: true, maxRejects: 4, reason: "小改动",
      stages: [agentStage("实现", 0, "omp/cheap/model"), humanStage("验收", 1)],
    });
    expect(custom.status).toBe(201);
    const customBody = await custom.json() as { started: boolean; task: { id: string; templateId: string | null; maxRejects: number } };
    expect(customBody.started).toBe(true);
    expect(customBody.task.templateId).toBeNull();
    expect(customBody.task.maxRejects).toBe(4);
    expect(desk.store.workflow.listTaskStages(customBody.task.id).map((stage) => stage.name)).toEqual(["实现", "验收"]);
    expect(desk.store.workflow.listTaskStages(customBody.task.id)[0]?.model_candidates_json).toContain("omp/cheap/model");
    expect(desk.store.collaboration.listActivity(customBody.task.id).some((item) => item.kind === "workflow_customized" && item.body.includes("小改动"))).toBe(true);

    const patched = await mcp(desk, admin, "tools/call", { name: "create_task", arguments: {
      projectId, title: "补丁启动", templateId, autoStart: true,
      stagePatches: [
        { op: "remove_stage", stageId: devId },
        { op: "update_stage", stageId: (await templateStage(desk, templateId, "审查")).id, fields: { modelCandidates: [{ provider: "omp/cheap/model", modeId: null, thinkingOptionId: null }] } },
      ],
    }});
    const patchedBody = toolJson(patched) as { started: boolean; task: { id: string; templateId: string | null } };
    expect(patchedBody.started).toBe(true);
    expect(patchedBody.task.templateId).toBeNull();
    expect(desk.store.workflow.listTaskStages(patchedBody.task.id).map((stage) => stage.name)).toEqual(["立项", "审查", "验收"]);
    expect(desk.store.workflow.listTaskStages(patchedBody.task.id)[1]?.model_candidates_json).toContain("omp/cheap/model");
    expect(desk.store.templates.getWorkflowTemplate(templateId)?.id).toBe(templateId);
    expect(desk.store.templates.listWorkflowStages(templateId).map((stage) => stage.name)).toEqual(["立项", "开发", "审查", "验收"]);

    const both = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId, title: "冲突", autoStart: true, templateId, stages: [humanStage("只有", 0)],
    });
    expect(both.status).toBe(400);
    expect((await both.json()).error.code).toBe("bad_field");
    const mixed = await mcp(desk, admin, "tools/call", { name: "start_workflow", arguments: {
      taskId: sibling, stages: [humanStage("只有", 0)], stagePatches: [{ op: "remove_stage", stageId: devId }],
    }});
    expect(toolJson(mixed)).toMatchObject({ code: "bad_field" });
    expect(desk.store.workflow.taskHasStages(sibling)).toBe(false);

    const bound = await makeTask(desk, auth, projectId, "已绑定", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${bound}/start`)).status).toBe(200);
    const again = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${bound}/start`, { stages: [humanStage("再来", 0)] });
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("already_bound");
    expect(desk.store.workflow.listTaskStages(bound).map((stage) => stage.name)).toEqual(["立项", "开发", "审查", "验收"]);
    expect(desk.store.tasks.getTask(bound)?.template_id).toBe(templateId);

    const plain = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "常规", templateId, autoStart: true, stagePatches: [] });
    expect(plain.status).toBe(201);
    const plainBody = await plain.json() as { task: { id: string; templateId: string | null } };
    expect(plainBody.task.templateId).toBe(templateId);
    expect(desk.store.workflow.listTaskStages(plainBody.task.id)).toHaveLength(4);
  });

  it("patches a running task, detaches it, and keeps a stale lock from writing", async () => {
    const { desk, auth, projectId, templateId } = await fixture();
    const admin = await issueToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "运行中", templateId, autoStart: true });
    const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const review = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "审查")!;
    const develop = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "开发")!;
    const runsBefore = JSON.stringify(desk.store.runs.listStageRuns(task.id));
    const patched = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [
        { op: "update_stage", stageId: develop.id, fields: { modelCandidates: [{ provider: "omp/cheap/model", modeId: "fast", thinkingOptionId: null }] } },
        { op: "remove_stage", stageId: review.id },
      ],
      reason: "改动很小",
      expectedStageId: task.currentStageId,
      expectedRunId: task.currentRunId,
    });
    expect(patched.status).toBe(200);
    expect(desk.store.tasks.getTask(task.id)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(task.id).map((stage) => stage.name)).toEqual(["立项", "开发", "验收"]);
    expect(desk.store.workflow.listTaskStages(task.id)[1]?.model_candidates_json).toContain("omp/cheap/model");
    expect(desk.store.workflow.listTaskStages(task.id)[1]?.model_candidates_json).toContain("fast");
    expect(JSON.stringify(desk.store.runs.listStageRuns(task.id))).toBe(runsBefore);
    expect(desk.store.collaboration.listActivity(task.id).some((item) => item.body.includes("改动很小") && item.body.includes("脱离模板同步"))).toBe(true);

    const stale = await mcp(desk, admin, "tools/call", { name: "patch_task_workflow", arguments: {
      taskId: task.id, ops: [{ op: "remove_stage", stageId: develop.id }], reason: "过期",
      expectedStageId: "tstg_gone", expectedRunId: task.currentRunId,
    }});
    expect(toolJson(stale)).toMatchObject({ status: 409, code: "not_current" });
    expect(desk.store.workflow.listTaskStages(task.id)).toHaveLength(3);
    const missing = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "remove_stage", stageId: develop.id }], expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(missing.status).toBe(400);

    const other = await makeTask(desk, auth, projectId, "仍绑定", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${other}/start`)).status).toBe(200);
    const templateStages = desk.store.templates.listWorkflowStages(templateId);
    const migrated = await mcp(desk, admin, "tools/call", { name: "update_template", arguments: {
      id: templateId,
      stages: templateStages.map((stage) => ({
        id: stage.id, name: stage.name, position: stage.position, kind: stage.kind, promptTemplate: stage.prompt_template,
        autoAdvance: stage.auto_advance === 1,
        ...(stage.kind === "agent" ? { modelCandidates: [{ provider: stage.name === "开发" ? "omp/expensive/model" : "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] } : {}),
      })),
    }});
    expect(toolJson(migrated)).toMatchObject({ template: { id: templateId } });
    expect(desk.store.workflow.listTaskStages(task.id)[1]?.model_candidates_json).toContain("omp/cheap/model");
    expect(desk.store.tasks.getTask(task.id)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(other).some((stage) => stage.model_candidates_json.includes("omp/expensive/model"))).toBe(true);
  });

  it("lets an authorized stage token edit only the future zone", async () => {
    const { desk, auth, projectId, templateId } = await fixture({ triage: true });
    const admin = await issueToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "立项可改", templateId, autoStart: true });
    const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const token = bindRunToken(desk.store, task.currentRunId);
    const develop = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "开发")!;
    const review = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "审查")!;
    const accept = desk.store.workflow.listTaskStages(task.id).find((stage) => stage.name === "验收")!;
    const listed = await mcp(desk, token, "tools/list", {});
    const names = ((listed.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toContain("patch_task_workflow");
    const reason = "只要改开发，不要动人工闸门。".repeat(3);
    const ok = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [
        { op: "update_stage", stageId: develop.id, fields: { modelCandidates: [{ provider: "omp/cheap/model", modeId: null, thinkingOptionId: null }] } },
        { op: "remove_stage", stageId: review.id },
      ],
      reason, expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(ok.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(task.id).map((stage) => stage.name)).toEqual(["立项", "开发", "验收"]);
    expect(desk.store.collaboration.listComments(task.id).some((comment) => comment.body.includes(reason) && !comment.body.includes("…"))).toBe(true);

    const current = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: task.currentStageId, fields: { name: "不许" } }],
      reason: "改当前", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(current.status).toBe(403);
    const policy = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_policy", maxRejects: 8 }],
      reason: "改策略", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(policy.status).toBe(403);
    const gate = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "remove_stage", stageId: accept.id }],
      reason: "删人工", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(gate.status).toBe(403);
    desk.store.db.prepare("UPDATE task_stages SET auto_advance = 0 WHERE id = ?").run(develop.id);
    const advance = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { autoAdvance: true } }],
      reason: "打开推进", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(advance.status).toBe(403);
    expect(desk.store.workflow.getTaskStage(develop.id)?.auto_advance).toBe(0);
    const spread = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { allowAgentEditFutureStages: true } }],
      reason: "扩散权限", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(spread.status).toBe(403);
    expect(desk.store.workflow.getTaskStage(develop.id)?.allow_agent_edit_future_stages).toBe(0);

    desk.store.db.prepare("UPDATE task_stages SET allow_agent_edit_future_stages = 0 WHERE id = ?").run(task.currentStageId);
    const hidden = await mcp(desk, token, "tools/list", {});
    expect(((hidden.result?.tools ?? []) as Array<{ name: string }>).map((tool) => tool.name)).not.toContain("patch_task_workflow");
    const denied = await agent(desk, token, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "update_stage", stageId: develop.id, fields: { name: "仍不行" } }],
      reason: "关了", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(denied.status).toBe(403);
    expect(desk.store.workflow.getTaskStage(develop.id)?.name).toBe("开发");
  });

  it("rejects hard-constraint patches, worker scope, and non-agent permission flags", async () => {
    const { desk, auth, projectId, templateId } = await fixture();
    const admin = await issueToken(desk, auth);
    const worker = await json(desk, auth, "POST", "/api/tokens", { name: "工作者", scope: "task_worker" });
    expect(worker.status).toBe(400);
    expect((await worker.json()).error.code).toBe("bad_scope");
    const humanFlag = await json(desk, auth, "POST", "/api/templates", {
      name: "人工开关", catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [{ ...humanStage("验收", 0), allowAgentEditFutureStages: true }],
    });
    expect(humanFlag.status).toBe(400);
    expect((await humanFlag.json()).error.code).toBe("bad_field");

    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId, title: "硬约束", templateId, autoStart: true });
    const task = (await created.json() as { task: { id: string; currentStageId: string; currentRunId: string } }).task;
    const stages = desk.store.workflow.listTaskStages(task.id);
    const locked = await makeTask(desk, auth, projectId, "下游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${task.id}/links`, { targetTaskId: locked, relation: "blocks", unlockStageId: stages[2]!.id })).status).toBe(201);
    const blocked = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "remove_stage", stageId: stages[2]!.id }],
      reason: "删解锁阶段", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(blocked.status).toBe(409);
    expect(desk.store.workflow.listTaskStages(task.id)).toHaveLength(4);
    const current = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${task.id}/workflow/patch`, {
      ops: [{ op: "remove_stage", stageId: task.currentStageId }],
      reason: "删当前", expectedStageId: task.currentStageId, expectedRunId: task.currentRunId,
    });
    expect(current.status).toBe(409);
    const unbound = await makeTask(desk, auth, projectId, "未绑定", templateId);
    const early = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${unbound}/workflow/patch`, {
      ops: [{ op: "update_policy", maxRejects: 2 }], reason: "还没快照", expectedStageId: null, expectedRunId: null,
    });
    expect(early.status).toBe(409);

    const share = exportTemplateShare(await templateDto(desk, auth, templateId), "2035-01-02T03:04:05.000Z");
    expect(share.template.stages.every((stage) => stage.allowAgentEditFutureStages === false)).toBe(true);
    const legacy = { ...share, template: { ...share.template, stages: share.template.stages.map(({ allowAgentEditFutureStages: _flag, ...stage }) => stage) } };
    const preview = await json(desk, auth, "POST", "/api/templates/import/preview", legacy);
    expect(preview.status).toBe(200);
    expect((await preview.json()).template.stages[0].allowAgentEditFutureStages).toBeUndefined();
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
  const body = await template.json() as { template: { id: string; stages: Array<{ id: string; name: string }> } };
  return { desk, auth, projectId, templateId: body.template.id, devId: body.template.stages.find((stage) => stage.name === "开发")!.id };
}

function agentStage(name: string, position: number, provider = "omp/viate/grok-4.7") {
  return { name, position, kind: "agent", autoAdvance: true, modelCandidates: [{ provider, modeId: null, thinkingOptionId: null }] };
}

function humanStage(name: string, position: number) {
  return { name, position, kind: "human_only", autoAdvance: true };
}

async function templateStage(desk: OpenedFolio, templateId: string, name: string) {
  const stage = desk.store.templates.listWorkflowStages(templateId).find((item) => item.name === name);
  if (!stage) throw new Error(name);
  return stage;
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

async function templateDto(desk: OpenedFolio, auth: { cookie: string; csrf: string }, templateId: string) {
  const response = await json(desk, auth, "GET", `/api/templates/${templateId}`);
  expect(response.status).toBe(200);
  return (await response.json() as { template: Parameters<typeof exportTemplateShare>[0] }).template;
}
