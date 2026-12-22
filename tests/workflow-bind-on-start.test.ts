import { afterEach, expect, it } from "vitest";
import { authed, boot, cleanup, login, withStoredVersion } from "./helpers.js";

const opened: { root: string; close: () => Promise<void> }[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup() {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  function request(path: string, method: string, body?: unknown) {
    const payload = withStoredVersion(desk.store, method, `/api${path}`, body);
    return desk.app.request(`http://localhost/api${path}`, authed(auth, { method, body: JSON.stringify(payload) }));
  }
  async function template(name: string, maxRejects = 5) {
    const response = await request("/templates", "POST", { name, maxRejects, stages: [{ kind: "human_only", name }] });
    expect(response.status).toBe(201);
    return (await response.json()).template.id as string;
  }
  async function project(name: string, defaultTemplateId?: string) {
    const response = await request("/projects", "POST", { name, defaultTemplateId });
    expect(response.status).toBe(201);
    return (await response.json()).project.id as string;
  }
  async function task(projectId: string, templateId?: string) {
    const response = await request("/tasks", "POST", { projectId, templateId, title: "待启动" });
    expect(response.status).toBe(201);
    return (await response.json()).task.id as string;
  }
  return { ...desk, request, template, project, task };
}

it("keeps creation unbound and snapshots the current project default at start, exactly once", async () => {
  const f = await setup();
  const a = await f.template("旧默认");
  const b = await f.template("新默认", 8);
  const projectId = await f.project("项目", a);
  const id = await f.task(projectId);
  expect(f.store.tasks.getTask(id)).toMatchObject({ template_id: null, max_rejects: 3 });
  expect(f.store.workflow.listTaskStages(id)).toEqual([]);
  expect((await f.request(`/projects/${projectId}`, "PATCH", { defaultTemplateId: b })).ok).toBe(true);
  const results = await Promise.all([f.request(`/tasks/${id}/start`, "POST"), f.request(`/tasks/${id}/start`, "POST", {})]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(await results.find((response) => response.status === 409)!.json()).toMatchObject({ error: { code: "workflow_busy" } });
  expect(f.store.tasks.getTask(id)).toMatchObject({ template_id: b, max_rejects: 8, workflow_state: "waiting_human" });
  expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["新默认"]);
  expect(f.store.runs.listStageRuns(id)).toHaveLength(1);
});

it("rejects deleted, missing and empty templates without writes, then accepts an explicit replacement", async () => {
  const f = await setup();
  const removed = await f.template("删掉");
  const replacement = await f.template("可用");
  const projectId = await f.project("有默认", replacement);
  const id = await f.task(projectId, removed);
  const noDefault = await f.task(await f.project("无默认"));
  const empty = await f.template("空");
  f.store.db.prepare("DELETE FROM workflow_stages WHERE template_id = ?").run(empty);
  f.store.templates.deleteWorkflowTemplate(removed, { actorType: "human", actorName: "负责人", actorTokenId: null, entry: "human_rest" });
  for (const [taskId, body, code] of [
    [id, {}, "bad_template"],
    [id, { templateId: "missing" }, "bad_template"],
    [id, { templateId: empty }, "empty_template"],
    [noDefault, {}, "no_template"],
  ] as const) {
    const before = f.store.tasks.getTask(taskId);
    const response = await f.request(`/tasks/${taskId}/start`, "POST", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(f.store.tasks.getTask(taskId)).toEqual(before);
    expect(f.store.workflow.listTaskStages(taskId)).toEqual([]);
    expect(f.store.runs.listStageRuns(taskId)).toEqual([]);
  }
  expect(f.store.tasks.getTask(id)?.template_id).toBe(removed);
  expect((await f.request(`/tasks/${id}/start`, "POST", { templateId: replacement })).status).toBe(200);
  for (const [suffix, method] of [["", "PATCH"], ["/start", "POST"]] as const) {
    const response = await f.request(`/tasks/${id}${suffix}`, method, { templateId: removed });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "already_bound" } });
  }
});

it("keeps a template preference across project moves and copies its latest stages and policies only at start", async () => {
  const f = await setup();
  const preferred = await f.template("预选模板");
  const fallback = await f.template("新项目默认");
  const source = await f.project("原项目");
  const target = await f.project("新项目", fallback);
  const selected = await f.task(source, preferred);
  const inherited = await f.task(source);
  for (const id of [selected, inherited]) {
    expect((await f.request(`/tasks/${id}`, "PATCH", { projectId: target })).ok).toBe(true);
    expect(f.store.workflow.listTaskStages(id)).toEqual([]);
  }
  expect(f.store.tasks.getTask(selected)).toMatchObject({ template_id: preferred, max_rejects: 3 });
  const stageId = f.store.templates.listWorkflowStages(preferred)[0]!.id;
  expect((await f.request(`/templates/${preferred}`, "PATCH", {
    stages: [{ id: stageId, kind: "human_only", name: "新阶段", promptTemplate: "新版提示" }],
    maxRejects: 9, rejectLimitPrompt: "新版指导", archiveAgentOnStageDeliver: true,
    archiveWorkspaceOnWorkflowComplete: true, reuseStageAgent: true,
  })).ok).toBe(true);
  expect((await f.request(`/tasks/${selected}/start`, "POST")).ok).toBe(true);
  expect(f.store.tasks.getTask(selected)).toMatchObject({ template_id: preferred, max_rejects: 9, reject_limit_prompt: "新版指导",
    archive_agent_on_stage_deliver: 1, archive_workspace_on_workflow_complete: 1, reuse_stage_agent: 1 });
  expect(f.store.workflow.listTaskStages(selected)[0]).toMatchObject({ source_stage_id: stageId, name: "新阶段", prompt_template: "新版提示" });
  expect((await f.request(`/tasks/${inherited}/start`, "POST")).ok).toBe(true);
  expect(f.store.tasks.getTask(inherited)?.template_id).toBe(fallback);
});

it("binds before waiting on a whole-task dependency and wakes from the snapshot after template deletion", async () => {
  const f = await setup();
  const template = await f.template("下游快照");
  const projectId = await f.project("依赖项目");
  const upstream = await f.task(projectId);
  const downstream = await f.task(projectId, template);
  const linkPath = `/tasks/${upstream}/links`;
  const invalid = await f.request(linkPath, "POST", { targetTaskId: downstream, relation: "blocks", unlockStageId: f.store.templates.listWorkflowStages(template)[0]!.id });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ error: { code: "bad_unlock_stage" } });
  expect((await f.request(linkPath, "POST", { targetTaskId: downstream, relation: "blocks", unlockStageId: null })).status).toBe(201);
  expect((await f.request(`/tasks/${downstream}/start`, "POST")).status).toBe(200);
  expect(f.store.tasks.getTask(downstream)?.workflow_state).toBe("waiting_dependencies");
  const snapshot = f.store.workflow.listTaskStages(downstream)[0]!;
  expect(snapshot.name).toBe("下游快照");
  expect(f.store.runs.listStageRuns(downstream)).toEqual([]);
  expect((await f.request(`/templates/${template}`, "DELETE")).ok).toBe(true);
  expect((await f.request(`/tasks/${upstream}`, "PATCH", { status: "awaiting_review" })).ok).toBe(true);
  expect((await f.request(`/tasks/${upstream}/accept`, "POST")).ok).toBe(true);
  expect(f.store.tasks.getTask(downstream)).toMatchObject({ workflow_state: "waiting_human", current_stage_id: snapshot.id });
  expect(f.store.runs.listStageRuns(downstream)).toHaveLength(1);
});

it("treats a preference as unbound for migration, manual review and closing", async () => {
  const f = await setup();
  const template = await f.template("预选");
  const project = await f.project("手工");
  const id = await f.task(project, template);
  const preview = await f.request(`/tasks/${id}/template-migration/preview`, "POST");
  expect(await preview.json()).toMatchObject({ blockingReasons: [expect.objectContaining({ code: "migration_not_bound" })] });
  expect((await f.request(`/tasks/${id}`, "PATCH", { status: "awaiting_review", templateId: null })).ok).toBe(true);
  expect(f.store.tasks.getTask(id)?.template_id).toBeNull();
  expect((await f.request(`/tasks/${id}/reject`, "POST", { note: "重做" })).ok).toBe(true);
  expect((await f.request(`/tasks/${id}`, "PATCH", { status: "awaiting_review", templateId: template })).ok).toBe(true);
  expect((await f.request(`/tasks/${id}/accept`, "POST")).ok).toBe(true);
  const done = await f.request(`/tasks/${id}/start`, "POST");
  expect(done.status).toBe(409);
  expect(await done.json()).toMatchObject({ error: { code: "already_done" } });
  const closedId = await f.task(project, template);
  expect((await f.request(`/tasks/${closedId}/close`, "POST", { reason: "不再做" })).ok).toBe(true);
  const closed = await f.request(`/tasks/${closedId}/start`, "POST");
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ error: { code: "task_closed" } });
});
