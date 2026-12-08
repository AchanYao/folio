import { afterEach, describe, expect, it } from "vitest";
import { extendedTools } from "../cli/mcp-tools.js";
import { readStageRuns } from "../server/agent-ops.js";
import { migrateTemplateTasks, planTemplateTaskMigration } from "../server/domain/template-batch-migration.js";
import type { OpenedDesk } from "../server/open.js";
import { MIGRATION_SCOPES, type TaskTemplateMigrationPreview, type WorkflowStageDto } from "../shared/types.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, cleanup, login } from "./helpers.js";

const opened: (OpenedDesk & { root: string })[] = [];
const human = { kind: "human_only" as const, autoAdvance: false, promptTemplate: "" };

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function open(agent = false) {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const request = (path: string, method = "GET", body?: unknown) => desk.app.request(`http://localhost/api${path}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  let connectionId: string | undefined;
  if (agent) {
    desk.session.holdWaits = true;
    const created = await request("/connections", "POST", { name: "Fake Paseo", url: "ws://127.0.0.1:6767/ws" });
    expect(created.status).toBe(201);
    connectionId = (await created.json()).connection.id;
    expect((await request(`/connections/${connectionId}/watch`, "POST", {})).status).toBe(200);
  }
  const { project } = await (await request("/projects", "POST", {
    name: "尾巴项目", defaultConnectionId: connectionId, defaultCwd: agent ? "/repo" : undefined,
  })).json();
  return { ...desk, auth, request, connectionId, projectId: project.id as string };
}

function arrange(stages: object[]) {
  return stages.map((stage, position) => ({ ...stage, position }));
}

function agentStage(f: { connectionId?: string }, name: string, extra: Record<string, unknown> = {}) {
  return {
    kind: "agent" as const, name, autoAdvance: false, promptTemplate: "", connectionId: f.connectionId,
    cwd: "/repo", provider: "codex/gpt-6.1-sol", isolateWorkspace: false, ...extra,
  };
}

async function makeTemplate(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response; connectionId?: string }, stages: object[], extra: Record<string, unknown> = {}) {
  const response = await f.request("/templates", "POST", { name: "尾巴模板", catalogConnectionId: f.connectionId, stages: arrange(stages), ...extra });
  expect(response.status).toBe(201);
  return (await response.json()).template as { id: string; stages: WorkflowStageDto[] };
}

async function makeTask(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response; projectId: string; store: OpenedDesk["store"] }, templateId: string, title = "待迁移") {
  const response = await f.request("/tasks", "POST", { projectId: f.projectId, title, description: "保留正文", templateId });
  expect(response.status).toBe(201);
  const { task } = await response.json() as { task: { id: string } };
  bindTaskSnapshot(f.store, task.id, templateId);
  return task.id;
}

async function edit(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, templateId: string, stages: object[], extra: Record<string, unknown> = {}) {
  const response = await f.request(`/templates/${templateId}`, "PATCH", { stages: arrange(stages), ...extra });
  expect(response.status).toBe(200);
}

async function preview(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string, scope?: unknown) {
  const response = await f.request(`/tasks/${taskId}/template-migration/preview`, "POST", scope === undefined ? undefined : { scope });
  return { status: response.status, body: await response.json() as TaskTemplateMigrationPreview & { error?: { code: string; message: string } } };
}

async function confirm(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string, planToken: unknown, scope?: unknown) {
  const response = await f.request(`/tasks/${taskId}/template-migration`, "POST", { planToken, ...(scope === undefined ? {} : { scope }) });
  return { status: response.status, body: await response.json() as { error?: { code: string; message: string }; stages?: Array<{ name: string; promptTemplate: string }> } };
}

function capture(f: { store: OpenedDesk["store"] }, taskId: string) {
  return {
    task: f.store.getTask(taskId),
    stages: f.store.db.prepare("SELECT * FROM task_stages WHERE task_id = ? ORDER BY COALESCE(archived_at, ''), position, id").all(taskId),
    runs: f.store.listStageRuns(taskId),
    links: f.store.db.prepare("SELECT * FROM task_links WHERE source_task_id = ? OR target_task_id = ? ORDER BY id").all(taskId, taskId),
    activity: f.store.listActivity(taskId),
  };
}

async function approve(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string, stageId: string, expectedRunId: string | null) {
  const response = await f.request(`/tasks/${taskId}/stages/${stageId}/approve`, "POST", { expectedRunId });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function detail(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string) {
  const response = await f.request(`/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ acceptanceAction: { kind: string; expectedRunId: string | null } | null; archivedStages: Array<{ id: string; name: string }> }>;
}

describe("tail template migration", () => {
  it("keeps the open human acceptance and inserts the new stage after it", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const first = f.store.getTask(id)!;
    await approve(f, id, f.store.listTaskStages(id)[0]!.id, first.current_run_id);
    const before = f.store.getTask(id)!;
    const runId = before.current_run_id!;
    const retainedA = f.store.listTaskStages(id)[0]!.id;
    expect(f.store.getStageRun(runId)).toMatchObject({ status: "waiting_human", task_stage_id: f.store.listTaskStages(id)[1]!.id });
    await edit(f, template.id, [a!, h!, { ...human, name: "X" }, y!]);
    expect((await preview(f, id)).body.blockingReasons.map((reason) => reason.code)).toContain("migration_unsafe_state");
    const plan = await preview(f, id, "tail");
    expect(plan.body).toMatchObject({ scope: "tail", canMigrate: true, taskCategory: "in_progress", nextStage: { name: "X" } });
    expect(plan.body.stageDiff.filter((row) => row.kept).map((row) => row.previous?.name)).toEqual(["A", "H"]);
    expect(plan.body.warnings.join("\n")).toMatch(/不中断、不热改当前运行/);
    const creates = f.session.creates.length;
    const sends = f.session.sends.length;
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    const after = f.store.getTask(id)!;
    expect(after.current_stage_id).toBe(before.current_stage_id);
    expect(after.current_run_id).toBe(runId);
    expect(f.store.getStageRun(runId)?.status).toBe("waiting_human");
    expect(f.store.listTaskStages(id).map((stage) => [stage.name, stage.status, stage.id === before.current_stage_id])).toEqual([
      ["A", "delivered", false], ["H", "active", true], ["X", "pending", false], ["Y", "pending", false],
    ]);
    expect(f.store.listTaskStages(id)[0]!.id).toBe(retainedA);
    expect(f.session.creates).toHaveLength(creates);
    expect(f.session.sends).toHaveLength(sends);
    await approve(f, id, after.current_stage_id!, runId);
    expect(f.store.getTaskStage(f.store.getTask(id)!.current_stage_id!)?.name).toBe("X");
    expect(f.store.listTaskStages(id).map((stage) => stage.name)).toEqual(["A", "H", "X", "Y"]);
  });

  it("stops treating a final human stage as final after a stage is appended", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }]);
    const [h] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const runId = f.store.getTask(id)!.current_run_id!;
    expect((await detail(f, id)).acceptanceAction).toMatchObject({ kind: "approve_final_stage", expectedRunId: runId });
    await edit(f, template.id, [h!, { ...human, name: "X" }]);
    const plan = await preview(f, id, "tail");
    expect(plan.body).toMatchObject({ canMigrate: true, nextStage: { name: "X" } });
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect((await detail(f, id)).acceptanceAction?.kind).not.toBe("approve_final_stage");
    await approve(f, id, f.store.getTask(id)!.current_stage_id!, runId);
    expect(f.store.getTask(id)).toMatchObject({ status: expect.not.stringMatching(/^done$/), workflow_state: "waiting_human" });
    expect(f.store.getTaskStage(f.store.getTask(id)!.current_stage_id!)?.name).toBe("X");
  });

  it.each([
    ["delete current", "migration_current_stage_changed"],
    ["change current kind", "migration_current_stage_changed"],
    ["insert before current", "migration_current_stage_changed"],
    ["delete delivered", "migration_delivered_stage_removed"],
    ["swap delivered", "migration_delivered_prefix_changed"],
    ["change delivered kind", "migration_delivered_stage_changed"],
    ["tail started", "migration_tail_started"],
    ["tail open run", "migration_tail_started"],
    ["no current", "migration_tail_no_current_stage"],
    ["delivered current, empty tail", "migration_no_remaining_stage"],
  ] as const)("rejects %s with %s and writes nothing", async (change, code) => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    if (change !== "no current") {
      expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
      await approve(f, id, f.store.listTaskStages(id)[0]!.id, f.store.getTask(id)!.current_run_id);
    }
    const stages = () => f.store.listTaskStages(id);
    if (change === "tail started") f.store.updateTaskStage(stages()[2]!.id, { status: "active", updated_at: "started" });
    if (change === "tail open run") {
      const sample = f.store.listStageRuns(id)[0]!;
      f.store.insertStageRun({ ...sample, id: "run_tail_open", task_stage_id: stages()[2]!.id, status: "running", started_at: "tail", updated_at: "tail" });
    }
    if (change === "delivered current, empty tail") {
      f.store.updateTaskStage(stages()[1]!.id, { status: "delivered", updated_at: "delivered" });
      f.store.updateTask(id, { current_run_id: null, workflow_state: "waiting_human", updated_at: "delivered" });
    }
    const next: Record<string, object[]> = {
      "delete current": [a!, y!],
      "change current kind": [a!, { id: h!.id, name: "H", kind: "delay", delaySeconds: 60 }, y!],
      "insert before current": [a!, { ...human, name: "X" }, h!, y!],
      "delete delivered": [h!, y!],
      "swap delivered": [h!, a!, y!],
      "change delivered kind": [{ id: a!.id, name: "A", kind: "delay", delaySeconds: 60 }, h!, y!],
      "tail started": [a!, h!, { ...y!, promptTemplate: "changed" }],
      "tail open run": [a!, h!, { ...y!, promptTemplate: "changed" }],
      "no current": [a!, h!, { ...human, name: "X" }, y!],
      "delivered current, empty tail": [a!, h!],
    };
    await edit(f, template.id, next[change]!);
    const before = capture(f, id);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(false);
    expect(plan.body.blockingReasons.map((reason) => reason.code)).toContain(code);
    const denied = await confirm(f, id, "not-a-plan", "tail");
    expect(denied.status).toBe(409);
    expect(denied.body.error?.code).toBe(code);
    expect(capture(f, id)).toEqual(before);
  });

  it("rejects an ambiguous retained stage without writing", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, , y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.listTaskStages(id)[0]!.id, f.store.getTask(id)!.current_run_id);
    f.store.db.prepare("UPDATE task_stages SET source_stage_id = NULL WHERE id = ?").run(f.store.listTaskStages(id)[1]!.id);
    await edit(f, template.id, [a!, { ...human, name: "H" }, { ...human, name: "H" }, y!]);
    const before = capture(f, id);
    const plan = await preview(f, id, "tail");
    expect(plan.body.blockingReasons.map((reason) => reason.code)).toContain("migration_ambiguous_mapping");
    expect((await confirm(f, id, "not-a-plan", "tail")).body.error?.code).toBe("migration_ambiguous_mapping");
    expect(capture(f, id)).toEqual(before);
  });

  it("does not rewrite a running agent prompt, and prompts_only still updates the stored prompt", async () => {
    const f = await open(true);
    const template = await makeTemplate(f, [agentStage(f, "Current", { promptTemplate: "OLD" }), { ...human, name: "Later" }]);
    const [current, later] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const run = f.store.listStageRuns(id)[0]!;
    expect(run.status).toBe("running");
    await edit(f, template.id, [{ ...current!, promptTemplate: "NEW" }, later!]);
    const unchanged = await preview(f, id, "tail");
    expect(unchanged.body).toMatchObject({ canMigrate: false, blockingReasons: [{ code: "migration_no_changes" }] });
    expect(unchanged.body.blockingReasons[0]?.message).toContain("当前阶段之后已与新版一致");
    const beforePrompt = capture(f, id);
    expect((await confirm(f, id, "not-a-plan", "tail")).body.error?.code).toBe("migration_no_changes");
    expect(capture(f, id)).toEqual(beforePrompt);

    await edit(f, template.id, [{ ...current!, promptTemplate: "NEW" }, { ...human, name: "X" }, later!]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.warnings.join("\n")).toContain("当前阶段提示词本次不应用");
    const creates = f.session.creates.length;
    const sends = f.session.sends.length;
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.listTaskStages(id)[0]).toMatchObject({ id: f.store.getTask(id)!.current_stage_id, prompt_template: "OLD" });
    const token = bindRunToken(f.store, run.id);
    const context = await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/context?mode=stage`, { headers: { authorization: `Bearer ${token}` } });
    expect(context.status).toBe(200);
    expect(await context.json()).toMatchObject({ currentStage: { promptTemplate: "OLD" } });
    expect(f.session.creates).toHaveLength(creates);
    expect(f.session.sends).toHaveLength(sends);

    const prompts = await preview(f, id, "prompts_only");
    expect(prompts.body.canMigrate).toBe(true);
    expect((await confirm(f, id, prompts.body.planToken, "prompts_only")).status).toBe(200);
    expect(f.store.getTaskStage(f.store.getTask(id)!.current_stage_id!)?.prompt_template).toBe("NEW");
    expect(f.session.sends).toHaveLength(sends);
  });

  it("updates a human current prompt in place for prompts_only and for tail", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H", promptTemplate: "旧人工" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const runId = f.store.getTask(id)!.current_run_id!;
    const stageId = f.store.getTask(id)!.current_stage_id!;
    await edit(f, template.id, [{ ...h!, promptTemplate: "新人工" }, y!]);
    const prompts = await preview(f, id, "prompts_only");
    expect((await confirm(f, id, prompts.body.planToken, "prompts_only")).status).toBe(200);
    expect(f.store.getTask(id)).toMatchObject({ current_stage_id: stageId, current_run_id: runId });
    expect(f.store.getTaskStage(stageId)?.prompt_template).toBe("新人工");

    await edit(f, template.id, [{ ...h!, promptTemplate: "再改" }, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.stageDiff.find((row) => row.previous?.id === stageId)?.promptDiff).toEqual({ before: "新人工", after: "再改" });
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.getTask(id)).toMatchObject({ current_stage_id: stageId, current_run_id: runId });
    expect(f.store.getTaskStage(stageId)?.prompt_template).toBe("再改");
    expect(f.store.listTaskStages(id).map((stage) => stage.name)).toEqual(["H", "X", "Y"]);
  });

  it("leaves closed, completed, and unbound tasks unchanged and keeps tail out of batch migration", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const closed = await makeTask(f, template.id, "关闭");
    expect((await f.request(`/tasks/${closed}/close`, "POST", { expectedRunId: null, reason: "不再做" })).status).toBe(200);
    const done = await makeTask(f, template.id, "完成");
    f.store.updateTask(done, { status: "done", workflow_state: "completed", updated_at: "done" });
    const { task: unbound } = await (await f.request("/tasks", "POST", { projectId: f.projectId, title: "未绑定", templateId: template.id })).json() as { task: { id: string } };
    const live = await makeTask(f, template.id, "在途");
    expect((await f.request(`/tasks/${live}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    for (const [taskId, code] of [[closed, "migration_task_closed"], [done, "migration_task_completed"], [unbound.id, "migration_not_bound"]] as const) {
      const before = capture(f, taskId);
      const plan = await preview(f, taskId, "tail");
      expect(plan.body.blockingReasons[0]?.code).toBe(code);
      expect((await confirm(f, taskId, "not-a-plan", "tail")).body.error?.code).toBe(code);
      expect(capture(f, taskId)).toEqual(before);
    }
    const batchBefore = capture(f, live);
    const planned = planTemplateTaskMigration(f.store, template.id);
    expect(planned.results.some((item) => item.scope === "tail")).toBe(false);
    const report = migrateTemplateTasks(f.store, template.id, { kind: "human", name: "负责人" });
    expect(report.results.some((item) => item.scope === "tail")).toBe(false);
    expect(report.results.find((item) => item.taskId === live)).toMatchObject({ outcome: "skipped", scope: null });
    expect(capture(f, live)).toEqual(batchBefore);
    const entries = await f.request(`/templates/${template.id}/task-migration`, "POST", {
      entries: [{ taskId: live, scope: "tail", planToken: `tm1_tail_${"ab".repeat(32)}` }],
    });
    expect(entries.status).toBe(400);
    expect((await entries.json()).error.code).toBe("bad_field");
    expect(capture(f, live)).toEqual(batchBefore);
  });

  it("exposes tail on the three migration entries and rejects the other scopes' tokens", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const humanPlan = await preview(f, id, "tail");
    expect(humanPlan.body.canMigrate, JSON.stringify(humanPlan.body.blockingReasons ?? humanPlan.body)).toBe(true);
    expect(humanPlan.body.scope).toBe("tail");
    const bad = await preview(f, id, "sideways");
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).toContain("full");
    expect(bad.body.error?.message).toContain("prompts_only");
    expect(bad.body.error?.message).toContain("tail");
    const full = await preview(f, id);
    expect(full.body.scope).toBe("full");
    const before = capture(f, id);
    const foreignFull = `tm1_${"cd".repeat(32)}`;
    const foreignPrompts = `tm1_prompts_only_${"cd".repeat(32)}`;
    for (const [token, scope] of [[humanPlan.body.planToken, "full"], [humanPlan.body.planToken, "prompts_only"], [foreignFull, "tail"], [foreignPrompts, "tail"]] as const) {
      const response = await confirm(f, id, token, scope);
      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe("migration_stale_plan");
    }
    expect(capture(f, id)).toEqual(before);

    const issued = await f.request("/tokens", "POST", { name: "管家" });
    expect(issued.status).toBe(201);
    const { secret } = await issued.json() as { secret: string };
    const agentPlan = await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/template-migration/preview?scope=tail`, { headers: { authorization: `Bearer ${secret}` } });
    expect(agentPlan.status).toBe(200);
    expect(await agentPlan.json()).toMatchObject({ scope: "tail", canMigrate: true });
    const listed = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const tools = (await listed.json()).result.tools as Array<{ name: string; inputSchema: { properties: { scope?: { enum?: string[] } } } }>;
    expect(tools.find((tool) => tool.name === "preview_task_template_migration")?.inputSchema.properties.scope?.enum).toEqual([...MIGRATION_SCOPES]);
    expect(tools.find((tool) => tool.name === "migrate_task_template")?.inputSchema.properties.scope?.enum).toEqual([...MIGRATION_SCOPES]);
    expect(extendedTools.find((tool) => tool.name === "preview_task_template_migration")?.inputSchema.properties.scope.enum).toEqual([...MIGRATION_SCOPES]);
    const mcpPreview = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "preview_task_template_migration", arguments: { taskId: id, scope: "tail" } } }),
    });
    const mcpBody = await mcpPreview.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(mcpBody.result?.isError).not.toBe(true);
    expect(JSON.parse(mcpBody.result?.content?.[0]?.text ?? "{}")).toMatchObject({ scope: "tail", canMigrate: true });
    const worker = await f.request("/tokens", "POST", { name: "工作者", scope: "task_worker" });
    expect(worker.status).toBe(400);
    expect((await worker.json()).error.code).toBe("bad_scope");
    const runToken = bindRunToken(f.store, f.store.getTask(id)!.current_run_id!);
    expect((await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/template-migration/preview?scope=tail`, { headers: { authorization: `Bearer ${runToken}` } })).status).toBe(403);
    const stageList = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const names = ((await stageList.json()).result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).not.toContain("preview_task_template_migration");
    expect(names).not.toContain("migrate_task_template");
  });

  it("accepts a refreshed open run and rejects a stale tail plan after the task moves", async () => {
    const f = await open(true);
    const template = await makeTemplate(f, [agentStage(f, "Current"), { ...human, name: "Y" }]);
    const [current, y] = template.stages;
    const id = await makeTask(f, template.id);
    const again = await makeTask(f, template.id, "并发");
    const third = await makeTask(f, template.id, "改模板");
    const linked = await makeTask(f, template.id, "解锁变了");
    for (const taskId of [id, again, third, linked]) expect((await f.request(`/tasks/${taskId}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [current!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    const run = f.store.listStageRuns(id)[0]!;
    f.store.updateStageRun(run.id, { status: "awaiting_delivery", last_message: "heartbeat", usage_json: "{\"total\":1}", timeout_escalated_at: "later", updated_at: "heartbeat" });
    f.store.updateTask(id, { updated_at: "heartbeat" });
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.listTaskStages(id).map((stage) => stage.name)).toEqual(["Current", "X", "Y"]);

    const fresh = await preview(f, again, "tail");
    const runId = f.store.getTask(again)!.current_run_id;
    await approve(f, again, f.store.getTask(again)!.current_stage_id!, runId);
    expect(f.store.getTaskStage(f.store.getTask(again)!.current_stage_id!)?.name).toBe("Y");
    const moved = capture(f, again);
    const stale = await confirm(f, again, fresh.body.planToken, "tail");
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, again)).toEqual(moved);

    const older = await preview(f, third, "tail");
    await edit(f, template.id, [current!, { ...human, name: "Z" }, y!]);
    const templateBefore = capture(f, third);
    expect((await confirm(f, third, older.body.planToken, "tail")).body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, third)).toEqual(templateBefore);

    await edit(f, template.id, [current!, { ...human, name: "X" }, y!]);
    const linkPlan = await preview(f, linked, "tail");
    const peer = await makeTask(f, template.id, "下游");
    expect((await f.request(`/tasks/${linked}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: f.store.listTaskStages(linked)[1]!.id })).status).toBe(201);
    const linkBefore = capture(f, linked);
    expect((await confirm(f, linked, linkPlan.body.planToken, "tail")).body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, linked)).toEqual(linkBefore);

    const ready = await preview(f, linked, "tail");
    expect((await confirm(f, linked, ready.body.planToken, "tail")).status).toBe(200);
    const entered = f.store.getTask(linked)!;
    await approve(f, linked, entered.current_stage_id!, entered.current_run_id);
    expect(f.store.getTaskStage(f.store.getTask(linked)!.current_stage_id!)?.name).toBe("X");
  });

  it("remaps a tail unlock, leaves a retained unlock, and reuses a delivered worktree", async () => {
    const f = await open(true);
    f.session.createdWorkspaceId = "ws_original";
    const template = await makeTemplate(f, [
      agentStage(f, "A", { isolateWorkspace: true, autoAdvance: true }),
      { ...human, name: "H" },
      { ...human, name: "Y" },
    ]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    const peer = await makeTask(f, template.id, "下游");
    const keptPeer = await makeTask(f, template.id, "保留解锁");
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await f.engine.deliverStage(id, f.store.listStageRuns(id)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.listStageRuns(id)[0]!.id }, { summary: "A 交付" });
    expect(f.store.getTaskStage(f.store.getTask(id)!.current_stage_id!)?.name).toBe("H");
    const tailStage = f.store.listTaskStages(id)[2]!;
    const retained = f.store.listTaskStages(id)[0]!;
    expect((await f.request(`/tasks/${id}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: tailStage.id })).status).toBe(201);
    expect((await f.request(`/tasks/${id}/links`, "POST", { targetTaskId: keptPeer, relation: "blocks", unlockStageId: retained.id })).status).toBe(201);
    expect((await f.request(`/tasks/${peer}/start`, "POST")).status).toBe(200);
    expect(f.store.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    await edit(f, template.id, [a!, h!, { ...y!, promptTemplate: "新尾巴" }]);
    const keptLink = f.store.listTaskLinks(id).find((link) => link.unlock_stage_id === retained.id)!;
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.affectedUnlockLinks.map((link) => link.previousStageName)).toEqual(["Y"]);
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    const remapped = f.store.listTaskStages(id).find((stage) => stage.name === "Y")!;
    expect(f.store.getTaskLink(f.store.listTaskLinks(id).find((link) => link.id !== keptLink.id)!.id)?.unlock_stage_id).toBe(remapped.id);
    expect(f.store.getTaskLink(keptLink.id)?.unlock_stage_id).toBe(retained.id);
    expect(f.store.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    const current = f.store.getTask(id)!;
    await approve(f, id, current.current_stage_id!, current.current_run_id);
    expect(f.store.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    const onY = f.store.getTask(id)!;
    await approve(f, id, onY.current_stage_id!, onY.current_run_id);
    expect(f.store.getTaskStage(remapped.id)?.status).toBe("delivered");
    expect(f.store.getTask(peer)?.workflow_state).not.toBe("waiting_dependencies");

    const broken = await makeTask(f, template.id, "断解锁");
    expect((await f.request(`/tasks/${broken}/start`, "POST")).status).toBe(200);
    await f.engine.deliverStage(broken, f.store.listStageRuns(broken)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.listStageRuns(broken)[0]!.id }, { summary: "交付" });
    const oldY = f.store.listTaskStages(broken).find((stage) => stage.name === "Y")!;
    const other = await makeTask(f, template.id, "另一下游");
    expect((await f.request(`/tasks/${broken}/links`, "POST", { targetTaskId: other, relation: "blocks", unlockStageId: oldY.id })).status).toBe(201);
    await edit(f, template.id, [a!, h!]);
    const intact = capture(f, broken);
    const refused = await preview(f, broken, "tail");
    expect(refused.body.blockingReasons.map((reason) => reason.code)).toContain("migration_unlock_stage_broken");
    expect((await confirm(f, broken, "not-a-plan", "tail")).body.error?.code).toBe("migration_unlock_stage_broken");
    expect(capture(f, broken)).toEqual(intact);
  });

  it("reuses a delivered owner's worktree and refuses a tail whose isolation no longer matches", async () => {
    const f = await open(true);
    f.session.createdWorkspaceId = "ws_original";
    const template = await makeTemplate(f, [
      agentStage(f, "A", { isolateWorkspace: true, autoAdvance: true }),
      { ...human, name: "H" },
    ]);
    const [a, h] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await f.engine.deliverStage(id, f.store.listStageRuns(id)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.listStageRuns(id)[0]!.id }, { summary: "交付" });
    const follower = agentStage(f, "B");
    await edit(f, template.id, [a!, h!, follower]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    const creates = f.session.creates.length;
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    const current = f.store.getTask(id)!;
    await approve(f, id, current.current_stage_id!, current.current_run_id);
    expect(f.session.creates).toHaveLength(creates + 1);
    expect(f.session.creates.at(-1)?.options.workspaceId).toBe("ws_original");
    expect(f.session.creates.at(-1)?.options.worktree).toBeUndefined();

    const bare = await open(true);
    const bareTemplate = await makeTemplate(bare, [agentStage(bare, "A", { autoAdvance: true }), { ...human, name: "H" }]);
    const bareId = await makeTask(bare, bareTemplate.id);
    expect((await bare.request(`/tasks/${bareId}/start`, "POST")).status).toBe(200);
    await bare.engine.deliverStage(bareId, bare.store.listStageRuns(bareId)[0]!.id, { kind: "agent", name: "开发", stageRunId: bare.store.listStageRuns(bareId)[0]!.id }, { summary: "交付" });
    const [bareA, bareH] = bareTemplate.stages;
    await edit(bare, bareTemplate.id, [{ ...bareA!, isolateWorkspace: true }, bareH!, agentStage(bare, "B")]);
    const mismatch = await preview(bare, bareId, "tail");
    expect(mismatch.body.blockingReasons.map((reason) => reason.code)).toContain("migration_workspace_broken");
    const mismatchBefore = capture(bare, bareId);
    expect((await confirm(bare, bareId, "not-a-plan", "tail")).body.error?.code).toBe("migration_workspace_broken");
    expect(capture(bare, bareId)).toEqual(mismatchBefore);

    const missing = await open(true);
    missing.session.createdWorkspaceId = null;
    const missingTemplate = await makeTemplate(missing, [
      agentStage(missing, "A", { isolateWorkspace: true, autoAdvance: true }),
      { ...human, name: "H" },
    ]);
    const missingId = await makeTask(missing, missingTemplate.id);
    expect((await missing.request(`/tasks/${missingId}/start`, "POST")).status).toBe(200);
    await missing.engine.deliverStage(missingId, missing.store.listStageRuns(missingId)[0]!.id, { kind: "agent", name: "开发", stageRunId: missing.store.listStageRuns(missingId)[0]!.id }, { summary: "交付" });
    const [missingA, missingH] = missingTemplate.stages;
    await edit(missing, missingTemplate.id, [missingA!, missingH!, agentStage(missing, "B")]);
    expect((await preview(missing, missingId, "tail")).body.blockingReasons.map((reason) => reason.code)).toContain("migration_workspace_broken");

    const running = await open(true);
    const runningTemplate = await makeTemplate(running, [agentStage(running, "Current", { isolateWorkspace: true })]);
    const [runningStage] = runningTemplate.stages;
    const runningId = await makeTask(running, runningTemplate.id);
    expect((await running.request(`/tasks/${runningId}/start`, "POST")).status).toBe(200);
    await edit(running, runningTemplate.id, [runningStage!, agentStage(running, "Next")]);
    expect((await preview(running, runningId, "tail")).body.canMigrate).toBe(true);
  });

  it("does not sync template policy or kept-stage settings", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A", promptTemplate: "旧" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.listTaskStages(id)[0]!.id, f.store.getTask(id)!.current_run_id);
    f.store.updateTask(id, { auto_reject_count: 2, updated_at: "counted" });
    await edit(f, template.id, [a!, h!, y!], { maxRejects: 9, archiveAgentOnStageDeliver: true });
    const policyOnly = await preview(f, id, "tail");
    expect(policyOnly.body.blockingReasons[0]?.code).toBe("migration_no_changes");
    expect(policyOnly.body.policyDiff.maxRejects).toEqual({ before: 3, after: 3 });
    await edit(f, template.id, [{ ...a!, promptTemplate: "新交付" }, h!, { ...human, name: "X" }, y!], { maxRejects: 9 });
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.policyDiff.maxRejects).toEqual({ before: 3, after: 3 });
    expect(plan.body.warnings.join("\n")).toMatch(/打回提示阈值 3 → 9/);
    expect(plan.body.warnings.join("\n")).toContain("保留阶段「A」");
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.getTask(id)).toMatchObject({ max_rejects: 3, auto_reject_count: 2, archive_agent_on_stage_deliver: 0 });
    expect(f.store.listTaskStages(id)[0]?.prompt_template).toBe("旧");
  });

  it("archives a previously run tail stage and records the migration", async () => {
    const f = await open(true);
    const template = await makeTemplate(f, [{ ...human, name: "H" }, agentStage(f, "T", { promptTemplate: "SECRET-PROMPT" })]);
    const [h, t] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.getTask(id)!.current_stage_id!, f.store.getTask(id)!.current_run_id);
    const agentRun = f.store.listStageRuns(id).at(-1)!;
    expect(f.store.getTaskStage(agentRun.task_stage_id)?.name).toBe("T");
    const rejected = await f.request(`/tasks/${id}/stages/${f.store.getTask(id)!.current_stage_id}/reject`, "POST", {
      expectedRunId: agentRun.id, targetStageId: f.store.listTaskStages(id)[0]!.id, reason: "退回当前",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    expect(f.store.listTaskStages(id).map((stage) => [stage.name, stage.status])).toEqual([["H", "active"], ["T", "pending"]]);
    await edit(f, template.id, [h!, { ...t!, promptTemplate: "SECRET-PROMPT-NEXT" }]);
    const plan = await preview(f, id, "tail");
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    const active = f.store.listTaskStages(id);
    expect(active.find((stage) => stage.name === "T")?.previous_agent_stage_id).toBe(agentRun.task_stage_id);
    expect(f.store.getTaskStage(agentRun.task_stage_id)?.archived_at).toBeTruthy();
    const history = readStageRuns(f.store, { kind: "agent", name: "审查员", scope: "admin", tokenId: "fixture", canApproveHumanStages: true }, id, { runId: agentRun.id });
    expect(history.run?.stageName).toBe("T");
    expect((await detail(f, id)).archivedStages).toEqual(expect.arrayContaining([expect.objectContaining({ id: agentRun.task_stage_id, name: "T" })]));
    const body = f.store.listActivity(id).find((row) => row.kind === "workflow_migrated")?.body ?? "";
    expect(body).toContain("增量尾巴迁移");
    expect(body).toContain("当前阶段「H」");
    expect(body).toContain("尾巴 1 → 1");
    expect(body).toContain("人工当前阶段提示词未更新");
    expect(body).toContain("模板级策略与保留阶段配置未同步");
    expect(body).not.toContain("SECRET-PROMPT");
  });

  it("completes under the existing final-stage rule when the current stage is not delivered and the new tail is empty", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!]);
    const plan = await preview(f, id, "tail");
    expect(plan.body).toMatchObject({ canMigrate: true, nextStage: null });
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.listTaskStages(id).map((stage) => stage.name)).toEqual(["H"]);
    const task = f.store.getTask(id)!;
    await approve(f, id, task.current_stage_id!, task.current_run_id);
    expect(f.store.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it("invalidates a tail plan when the same stage is reopened before confirm", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    const stageId = f.store.getTask(id)!.current_stage_id!;
    const runId = f.store.getTask(id)!.current_run_id!;
    const rejected = await f.request(`/tasks/${id}/stages/${stageId}/reject`, "POST", {
      expectedRunId: runId, targetStageId: stageId, reason: "同阶段重开",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    const reopened = f.store.getTask(id)!;
    expect(reopened.current_stage_id).toBe(stageId);
    expect(reopened.current_run_id).not.toBe(runId);
    expect(f.store.getStageRun(reopened.current_run_id!)).toMatchObject({ status: "waiting_human", task_stage_id: stageId });
    const before = capture(f, id);
    const stale = await confirm(f, id, plan.body.planToken, "tail");
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, id)).toEqual(before);
  });

  it("shows the kept stage name in the result column when a template rename is not applied", async () => {
    const f = await open();
    const template = await makeTemplate(f, [
      { ...human, name: "已交付", promptTemplate: "旧前缀" },
      { ...human, name: "人工试用验收", promptTemplate: "旧人工" },
      { ...human, name: "Y" },
    ]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.listTaskStages(id)[0]!.id, f.store.getTask(id)!.current_run_id);
    await edit(f, template.id, [
      { ...a!, name: "已交付新名", promptTemplate: "新前缀" },
      { ...h!, name: "新版验收名称", promptTemplate: "新人工" },
      { ...human, name: "X" },
      y!,
    ]);
    const plan = await preview(f, id, "tail");
    expect(plan.body.canMigrate).toBe(true);
    const kept = plan.body.stageDiff.filter((row) => row.kept);
    expect(kept.map((row) => [row.previous?.name, row.next?.name])).toEqual([
      ["已交付", "已交付"],
      ["人工试用验收", "人工试用验收"],
    ]);
    expect(kept[1]).toMatchObject({ action: "updated", promptDiff: { before: "旧人工", after: "新人工" } });
    const warnings = plan.body.warnings.join("\n");
    expect(warnings).toContain("已交付新名");
    expect(warnings).toContain("新版验收名称");
    expect(plan.body.stageDiff.map((row) => row.next?.name).join("\n")).not.toContain("新版验收名称");
    expect((await confirm(f, id, plan.body.planToken, "tail")).status).toBe(200);
    expect(f.store.listTaskStages(id).map((stage) => [stage.name, stage.prompt_template])).toEqual([
      ["已交付", "旧前缀"],
      ["人工试用验收", "新人工"],
      ["X", ""],
      ["Y", ""],
    ]);
  });

  it("invalidates a tail plan when a queued stage with no run is sent back", async () => {
    const f = await open(true);
    expect((await f.request(`/projects/${f.projectId}`, "PATCH", { maxConcurrency: 1 })).status).toBe(200);
    const template = await makeTemplate(f, [agentStage(f, "H"), { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const holder = await makeTask(f, template.id, "占槽");
    const queued = await makeTask(f, template.id, "排队");
    expect((await f.request(`/tasks/${holder}/start`, "POST")).status).toBe(200);
    expect(f.store.getTask(holder)?.workflow_state).toBe("running");
    expect((await f.request(`/tasks/${queued}/start`, "POST")).status).toBe(200);
    const queuedTask = f.store.getTask(queued)!;
    const stageId = queuedTask.current_stage_id!;
    expect(queuedTask).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, current_stage_id: stageId });
    expect(f.store.getTaskStage(stageId)).toMatchObject({ name: "H", status: "pending" });
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, queued, "tail");
    expect(plan.body.canMigrate).toBe(true);
    const rejected = await f.request(`/tasks/${queued}/stages/${stageId}/reject`, "POST", {
      expectedRunId: null, targetStageId: stageId, reason: "排队重做",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    const afterReject = f.store.getTask(queued)!;
    expect(afterReject).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, current_stage_id: stageId });
    expect(f.store.getTaskStage(stageId)?.status).toBe("pending");
    const before = capture(f, queued);
    const stale = await confirm(f, queued, plan.body.planToken, "tail");
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, queued)).toEqual(before);
    const fresh = await preview(f, queued, "tail");
    expect(fresh.body.canMigrate).toBe(true);
    expect(fresh.body.planToken).not.toBe(plan.body.planToken);
  });
});
