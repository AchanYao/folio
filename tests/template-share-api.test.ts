import { afterEach, expect, it } from "vitest";
import { MAX_JSON_BYTES } from "../shared/dto/common.js";
import type { WorkflowTemplateDto } from "../shared/dto/workflow.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, login } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];
const previewPath = "/templates/import/preview";
const baseStage = { position: 0, name: "人工验收", kind: "human_only", promptTemplate: "检查工作结果", defaultRejectPosition: null, allowAgentEditTask: false, allowAgentEditFutureStages: false };
const portable = { name: "共享模板", description: "流程说明", maxRejects: 5, rejectLimitPrompt: "检查打回原因", archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true, reuseStageAgent: true };
const envelope = { format: "folio.workflow-template", schemaVersion: 1, template: { ...portable, stages: [baseStage] } };

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function instance() {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const send = (path: string, init?: RequestInit) => desk.app.request(`http://localhost/api${path}`, init);
  const post = (path: string, body?: unknown) => send(path, authed(auth, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }));
  const get = (path: string) => send(path, authed(auth));
  return { ...desk, auth, send, post, get };
}

async function result<T = Record<string, unknown>>(response: Response, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  return JSON.parse(body) as T;
}

it("exports only the committed portable definition and imports it into a second instance without changing existing tasks", async () => {
  const source = await instance();
  const target = await instance();
  const url = "ws://localhost:6213/private-source/ws";
  const host = (await result<{ connection: { id: string } }>(await source.post("/connections", { name: "源端宿主机名称", url, password: "fixture-relay-password" }), 201)).connection;
  source.store.connections.updateConnection(host.id, { server_id: "source-daemon-identity", updated_at: new Date().toISOString() });
  const localHost = (await result<{ connection: { id: string } }>(await target.post("/connections", { name: "目标宿主机", url: "ws://localhost:6214/ws" }), 201)).connection;
  const { token } = await result<{ token: string }>(await source.post("/tokens", { name: "测试令牌" }), 201);
  const stages = [
    { ...baseStage, name: "开发", kind: "agent", promptTemplate: "开发提示词原文", allowAgentEditTask: true, autoAdvance: false, isolateWorkspace: true, modelCandidates: [
      { provider: "codex/model-a", modeId: "plan", thinkingOptionId: "high" },
      { provider: "omp/viate/model-b", modeId: "edit", thinkingOptionId: "low" },
    ], connectionId: host.id, cwd: "/source-private/repo", timeoutSeconds: 127, timeoutEscalation: "inbox_and_notify" },
    { ...baseStage, name: "相对等候", kind: "delay", position: 1, delaySeconds: 127 },
    { ...baseStage, name: "绝对等候", kind: "delay", position: 2, waitUntil: "2035-01-02T03:04:05.000Z" },
    { ...baseStage, name: "每天等候", kind: "delay", position: 3, waitUntilTime: "09:30", waitTimezone: "America/New_York" },
    { ...baseStage, name: "审查代理", kind: "agent", position: 4, autoAdvance: true, isolateWorkspace: false, defaultRejectPosition: 0, modelCandidates: [] },
    { ...baseStage, position: 5, defaultRejectPosition: 4 },
  ] as const;
  const { template: original } = await result<{ template: WorkflowTemplateDto }>(await source.post("/templates", { ...portable, catalogConnectionId: host.id, stages }), 201);
  const { project: srcProject } = await result<{ project: { id: string } }>(await source.post("/projects", { name: "源端项目名称", defaultCwd: "/source-project/private" }), 201);
  const { template: legacy } = await result<{ template: WorkflowTemplateDto }>(await source.post("/templates", { ...portable, stages: [baseStage] }), 201);
  const { task: historical } = await result<{ task: { id: string } }>(await source.post("/tasks", { title: "源端私密历史任务", projectId: srcProject.id, templateId: legacy.id }), 201);
  await result(await source.post(`/tasks/${historical.id}/start`), 200);
  const sourceRun = source.store.runs.listStageRuns(historical.id)[0]!;
  const runToken = bindRunToken(source.store, sourceRun.id);
  await result(await source.post(`/tasks/${historical.id}/comments`, { body: "源端私密评论" }), 201);

  const exported = await result<typeof envelope & { exportedAt: string }>(await source.post(`/templates/${original.id}/export`), 200);
  const { connectionId: _connectionId, cwd: _cwd, ...portableAgent } = stages[0]!;
  const sharedStage = <T extends { kind: string }>(stage: T) => stage.kind === "agent"
    ? { ...stage, allowAgentSpawnTasks: false, maxConcurrency: null, concurrencyKey: null }
    : stage;
  const exportedAgent = sharedStage(portableAgent);
  const sharedRest = stages.slice(1).map((stage) => sharedStage(stage));
  const expected = { ...portable, stages: [{ ...exportedAgent, rebindHints: { hadConnectionOverride: true, hadCwdOverride: true } }, ...sharedRest] };
  expect(exported).toEqual({ format: envelope.format, schemaVersion: 1, exportedAt: expect.any(String), template: expected });
  for (const secret of [original.id, ...original.stages.map((s) => s.id), host.id, url, "fixture-relay-password", "source-daemon-identity", token, runToken, srcProject.id, historical.id, sourceRun.id,
    "源端宿主机名称", "/source-private/repo", "/source-project/private", "源端私密历史任务", "源端私密评论"]) {
    expect(JSON.stringify(exported)).not.toContain(secret);
  }
  await result(await source.post("/templates/tpl_missing/export"), 404);

  const { template: sameName } = await result<{ template: WorkflowTemplateDto }>(await target.post("/templates", { ...portable, description: "本地原模板", stages: [baseStage] }), 201);
  const { project } = await result<{ project: { id: string; version: number } }>(await target.post("/projects", { name: "目标项目" }), 201);
  const { task: existing } = await result<{ task: { id: string } }>(await target.post("/tasks", { projectId: project.id, title: "本地原任务", templateId: sameName.id }), 201);
  await result(await target.post(`/tasks/${existing.id}/start`), 200);
  const priorStages = target.store.workflow.listTaskStages(existing.id);
  const priorRuns = target.store.runs.listStageRuns(existing.id);
  const before = target.store.templates.listWorkflowTemplates();
  const preview = await result<{ template: typeof envelope.template; isolationReducedPositions: number[] }>(await target.post(previewPath, exported), 200);
  const { summary, mode, ...portablePreview } = preview as typeof preview & { mode?: string; summary?: { stageCount?: number } };
  expect(portablePreview).toEqual({ template: expected, isolationReducedPositions: [], roleMatches: [] });
  expect(mode).toBe("create");
  expect(summary?.stageCount).toBe(expected.stages.length);
  expect(target.store.templates.listWorkflowTemplates()).toEqual(before);
  await result(await target.post("/templates", preview.template), 400);
  const { template: imported } = await result<{ template: WorkflowTemplateDto }>(await target.post("/templates", { ...preview.template, catalogConnectionId: localHost.id }), 201);
  expect(imported.id).not.toBe(original.id);
  expect(imported.id).not.toBe(sameName.id);
  expect(imported.catalogConnectionId).toBe(localHost.id);
  expect(imported.stages.every((stage) => stage.connectionId === null && stage.cwd === null && !original.stages.some(({ id }) => id === stage.id))).toBe(true);
  const reExport = await result<typeof envelope>(await target.post(`/templates/${imported.id}/export`), 200);
  expect(reExport.template).toEqual({ ...expected, stages: [exportedAgent, ...sharedRest] });
  expect((await result<{ template: WorkflowTemplateDto }>(await target.get(`/templates/${sameName.id}`), 200)).template).toEqual(sameName);
  expect(target.store.workflow.listTaskStages(existing.id)).toEqual(priorStages);
  expect(target.store.runs.listStageRuns(existing.id)).toEqual(priorRuns);
  expect(target.session.creates).toEqual([]);
  const { tasks } = await result<{ tasks: Array<{ id: string }> }>(await target.get("/tasks"), 200);
  expect(tasks.map((task) => task.id)).toEqual([existing.id]);

  const { task } = await result<{ task: { id: string } }>(await target.post("/tasks", { projectId: project.id, title: "使用导入模板", templateId: imported.id }), 201);
  expect(target.store.workflow.listTaskStages(task.id)).toEqual([]);
  await result(await target.post(`/tasks/${existing.id}/links`, { targetTaskId: task.id, relation: "blocks" }), 201);
  const blockedMissing = await result<{ error: { code: string } }>(await target.post(`/tasks/${task.id}/start`), 400);
  expect(blockedMissing.error.code).toBe("stage_env_missing");
  expect(target.store.workflow.listTaskStages(task.id)).toEqual([]);
  expect(target.store.tasks.getTask(task.id)?.workflow_state).toBe("idle");
  await result(await target.send(`/projects/${project.id}`, authed(target.auth, {
    method: "PATCH",
    body: JSON.stringify({ version: project.version, defaultConnectionId: localHost.id, defaultCwd: "/work/target" }),
  })), 200);
  const configuredStages = imported.stages.map((stage, index) => index === 4
    ? { ...stage, modelCandidates: [{ provider: "codex/model-b", modeId: null, thinkingOptionId: null }] }
    : stage);
  const { template: ready } = await result<{ template: WorkflowTemplateDto }>(await target.send(`/templates/${imported.id}`, authed(target.auth, {
    method: "PATCH",
    body: JSON.stringify({
      version: imported.version,
      name: imported.name,
      description: imported.description,
      maxRejects: imported.maxRejects,
      rejectLimitPrompt: imported.rejectLimitPrompt,
      archiveAgentOnStageDeliver: imported.archiveAgentOnStageDeliver,
      archiveWorkspaceOnWorkflowComplete: imported.archiveWorkspaceOnWorkflowComplete,
      reuseStageAgent: imported.reuseStageAgent,
      catalogConnectionId: imported.catalogConnectionId,
      stages: configuredStages,
    }),
  })), 200);
  await result(await target.post(`/tasks/${task.id}/start`), 200);
  expect(target.store.tasks.getTask(task.id)?.workflow_state).toBe("waiting_dependencies");
  const detail = await result<{ stages: Array<Record<string, unknown>> }>(await target.get(`/tasks/${task.id}`), 200);
  expect(detail.stages).toHaveLength(stages.length);
  for (const [index, stage] of ready.stages.entries()) {
    const { id, templateId: _templateId, createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = stage;
    expect(detail.stages[index]).toMatchObject({ ...fields, sourceStageId: id });
  }
  expect(target.store.tasks.getTask(task.id)).toMatchObject({ max_rejects: 5, reject_limit_prompt: portable.rejectLimitPrompt, archive_agent_on_stage_deliver: 1, archive_workspace_on_workflow_complete: 1, reuse_stage_agent: 1 });
  expect(target.store.runs.listStageRuns(task.id)).toEqual([]);
  expect(target.session.creates).toEqual([]);
});

it("imports a full 1 MiB export even when the reviewed template draft is larger", async () => {
  const source = await instance();
  const target = await instance();
  const sourceHost = (await result<{ connection: { id: string } }>(await source.post("/connections", { name: "源目录宿主机", url: "ws://localhost:6213/ws" }), 201)).connection;
  const targetHost = (await result<{ connection: { id: string } }>(await target.post("/connections", { name: "目标目录宿主机", url: "ws://localhost:6214/ws" }), 201)).connection;
  const stages = Array.from({ length: 18 }, (_, position) => ({
    ...baseStage, position, name: `阶段 ${position + 1}`, kind: "agent", promptTemplate: "", autoAdvance: true,
    isolateWorkspace: position === 0, allowAgentSpawnTasks: false, maxConcurrency: null, concurrencyKey: null,
    modelCandidates: [{ provider: "codex/model-a", modeId: "edit", thinkingOptionId: "high" }],
  }));
  const definition = { ...portable, stages };
  const header = { format: "folio.workflow-template", schemaVersion: 1, exportedAt: "2035-01-02T03:04:05.000Z" };
  let room = MAX_JSON_BYTES - Buffer.byteLength(JSON.stringify({ ...header, template: definition }));
  for (const stage of stages) {
    const chars = Math.min(20_000, Math.floor(room / 3));
    stage.promptTemplate = "中".repeat(chars);
    room -= chars * 3;
  }
  stages.at(-1)!.promptTemplate += "x".repeat(room);
  const { template: saved } = await result<{ template: WorkflowTemplateDto }>(await source.post("/templates", { ...definition, catalogConnectionId: sourceHost.id }), 201);
  const response = await source.post(`/templates/${saved.id}/export`);
  expect(response.status).toBe(200);
  const exchange = await response.text();
  expect(Buffer.byteLength(exchange)).toBe(MAX_JSON_BYTES);

  const preview = (body: string) => target.send(previewPath, authed(target.auth, { method: "POST", body }));
  await result(await preview(`${exchange} `), 413);
  const checked = await result<{ template: typeof definition }>(await preview(exchange), 200);
  expect(checked.template).toEqual(definition);
  expect(target.store.templates.listWorkflowTemplates()).toEqual([]);

  // Match the editor's draft shape, including explicit nulls for unset stage overrides.
  const draft = { ...checked.template, stages: checked.template.stages.map((stage) => ({ ...stage, connectionId: null, cwd: null })) };
  const confirm = { ...draft, catalogConnectionId: targetHost.id };
  expect(Buffer.byteLength(JSON.stringify(confirm))).toBeGreaterThan(MAX_JSON_BYTES);
  const noHost = await result<{ error: { code: string } }>(await target.post("/templates", draft), 400);
  expect(noHost.error.code).toBe("catalog_connection_required");
  const badStages = confirm.stages.map((stage, index) => index === 1 ? { ...stage, isolateWorkspace: true } : stage);
  const badIsolation = await result<{ error: { code: string } }>(await target.post("/templates", { ...confirm, stages: badStages }), 400);
  expect(badIsolation.error.code).toBe("bad_isolation");
  expect(target.store.templates.listWorkflowTemplates()).toEqual([]);

  const { template: imported } = await result<{ template: WorkflowTemplateDto }>(await target.post("/templates", confirm), 201);
  expect(imported.id).not.toBe(saved.id);
  expect(imported.catalogConnectionId).toBe(targetHost.id);
  expect(imported.stages.map(({ promptTemplate }) => promptTemplate)).toEqual(stages.map(({ promptTemplate }) => promptTemplate));

  const edit = { ...confirm, version: imported.version, stages: confirm.stages.map((stage, index) => ({ ...stage, id: imported.stages[index]!.id })) };
  const editPath = `/templates/${imported.id}`;
  const patch = (body: string) => target.send(editPath, authed(target.auth, { method: "PATCH", body }));
  const updated = await result<{ template: WorkflowTemplateDto }>(await patch(JSON.stringify(edit)), 200);
  expect(updated.template.stages.map(({ id }) => id)).toEqual(imported.stages.map(({ id }) => id));
  const oversizedDraft = `${JSON.stringify(edit)}${" ".repeat(MAX_JSON_BYTES)}`;
  await result(await patch(oversizedDraft), 413);
  await result(await target.send("/templates", authed(target.auth, { method: "POST", body: oversizedDraft })), 413);
  expect(target.store.templates.listWorkflowTemplates().map(({ id }) => id)).toEqual([imported.id]);

  const { project } = await result<{ project: { id: string } }>(await target.post("/projects", { name: "目标项目", defaultConnectionId: targetHost.id, defaultCwd: "/work/target" }), 201);
  const { tasks } = await result<{ tasks: unknown[] }>(await target.get("/tasks"), 200);
  expect(tasks).toEqual([]);
  const { task: upstream } = await result<{ task: { id: string } }>(await target.post("/tasks", { title: "上游任务", projectId: project.id }), 201);
  const { task } = await result<{ task: { id: string; workflowState: string } }>(await target.post("/tasks", { title: "使用边界模板", projectId: project.id, templateId: imported.id }), 201);
  expect(task.workflowState).toBe("idle");
  expect(target.store.workflow.listTaskStages(task.id)).toEqual([]);
  await result(await target.post(`/tasks/${upstream.id}/links`, { targetTaskId: task.id, relation: "blocks" }), 201);
  await result(await target.post(`/tasks/${task.id}/start`), 200);
  expect(target.store.tasks.getTask(task.id)?.workflow_state).toBe("waiting_dependencies");
  expect(target.store.workflow.listTaskStages(task.id).map(({ source_stage_id, prompt_template }) => [source_stage_id, prompt_template]))
    .toEqual(imported.stages.map(({ id, promptTemplate }) => [id, promptTemplate]));
  expect(target.store.runs.listStageRuns(task.id)).toEqual([]);
  expect(target.session.creates).toEqual([]);
});

it("rejects malformed, oversized, unauthorized or source-bound packages without writing templates", async () => {
  const target = await instance();
  const before = target.store.templates.listWorkflowTemplates();
  const stageWith = (fields: object) => ({ ...envelope, template: { ...envelope.template, stages: [{ ...baseStage, ...fields }] } });
  const set = (fields: object) => ({ ...envelope, template: { ...envelope.template, ...fields } });
  const agent = { kind: "agent", autoAdvance: true, isolateWorkspace: false, modelCandidates: [{ provider: "codex/model", modeId: null, thinkingOptionId: null }] };
  for (const body of [
    { ...envelope, format: undefined }, { ...envelope, format: "wrong" }, { ...envelope, schemaVersion: 0 }, { ...envelope, schemaVersion: 2 },
    { ...envelope, exportedAt: "yesterday" }, { ...envelope, unknown: true }, set({ id: "tpl_source" }), set({ catalogConnectionId: "con_source" }), set({ stages: [] }),
    set({ archiveAgentOnStageDeliver: "true" }), set({ reuseStageAgent: undefined }), set({ description: "a".repeat(2001) }), set({ description: " ".repeat(2001) }), set({ rejectLimitPrompt: "a".repeat(4001) }),
    stageWith({ position: 1 }), stageWith({ defaultRejectPosition: 0 }), stageWith({ kind: "future" }), stageWith({ promptTemplate: "a".repeat(20001) }),
    stageWith({ kind: "delay" }), stageWith({ kind: "delay", delaySeconds: 60, waitUntilTime: "12:30" }), stageWith({ kind: "delay", delaySeconds: 0 }),
    stageWith({ kind: "delay", waitUntil: "2035-02-31T12:30:00Z" }), stageWith({ kind: "delay", waitUntilTime: "25:30" }), stageWith({ kind: "delay", waitUntilTime: "12:30", waitTimezone: "Bad/Zone" }),
    stageWith({ kind: "delay", delaySeconds: 1, modelCandidates: [] }), stageWith({ kind: "delay", delaySeconds: 1, autoAdvance: false }), stageWith({ isolateWorkspace: true }),
    stageWith({ ...agent, connectionId: "con_source" }), stageWith({ ...agent, cwd: "/source" }), stageWith({ ...agent, id: "stg_source" }),
    stageWith({ ...agent, modelCandidates: [{ ...agent.modelCandidates[0], secret: "private" }] }),
    stageWith({ ...agent, modelCandidates: [{ provider: "broken", modeId: null, thinkingOptionId: null }] }),
    stageWith({ ...agent, modelCandidates: [...agent.modelCandidates, ...agent.modelCandidates] }),
    stageWith({ ...agent, rebindHints: { hadCwdOverride: "/source" } }), stageWith({ ...agent, rebindHints: { connectionId: "con_source" } }),
  ]) {
    const data = await result<{ error: { message: string } }>(await target.post(previewPath, body), 400);
    expect(data.error.message).toMatch(/\S/);
  }
  for (const [body, status] of [["{", 400], ["[]", 400], [`${JSON.stringify(envelope)}${" ".repeat(MAX_JSON_BYTES)}`, 413]] as const) {
    await result(await target.send(previewPath, authed(target.auth, { method: "POST", body })), status);
  }
  expect(target.store.templates.listWorkflowTemplates()).toEqual(before);

  const { template } = await result<{ template: WorkflowTemplateDto }>(await target.post("/templates", envelope.template), 201);
  for (const path of [previewPath, `/templates/${template.id}/export`]) {
    await result(await target.send(path, { method: "POST" }), 401);
    await result(await target.send(path, { method: "POST", headers: { cookie: target.auth.cookie } }), 403);
    await result(await target.send(path, { method: "POST", headers: { authorization: "Bearer folio_run_fixture" } }), 403);
    await result(await target.send(path, authed(target.auth, { method: "POST", headers: { authorization: "Bearer folio_run_fixture" } })), 403);
    const request = authed(target.auth, { method: "POST" });
    (request.headers as Headers).set("origin", "https://different.example");
    await result(await target.send(path, request), 403);
  }
});

it("reports collapsed isolation, keeps original order and rejects over-limit exports", async () => {
  const target = await instance();
  const agent = { ...baseStage, kind: "agent", autoAdvance: true, isolateWorkspace: true, modelCandidates: [] };
  const preview = await result<{ template: { stages: Array<{ isolateWorkspace: boolean }> }; isolationReducedPositions: number[] }>(await target.post(previewPath, {
    ...envelope, template: { ...portable, stages: [agent, { ...agent, position: 1, rebindHints: { hadCwdOverride: true } }] },
  }), 200);
  expect(preview.isolationReducedPositions).toEqual([1]);
  expect(preview.template.stages.map((stage) => stage.isolateWorkspace)).toEqual([true, false]);

  // Populate a legitimate template larger than the HTTP body budget using the store path.
  const { template } = await result<{ template: WorkflowTemplateDto }>(await target.post("/templates", envelope.template), 201);
  const storedStage = target.store.templates.listWorkflowStages(template.id)[0]!;
  target.store.db.prepare("UPDATE workflow_stages SET prompt_template = ? WHERE id = ?").run("中".repeat(MAX_JSON_BYTES / 2), storedStage.id);
  const oversized = await result<{ error: { code: string } }>(await target.post(`/templates/${template.id}/export`), 413);
  expect(oversized.error.code).toBe("too_large");
});
