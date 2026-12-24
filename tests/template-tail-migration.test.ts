import { afterEach, describe, expect, it } from "vitest";
import { TOKEN_PERMISSIONS } from "@shared/token-permissions.js";
import { readStageRuns } from "../server/api/agent/ops.js";
import { migrateTemplateTasks, planTemplateTaskMigration } from "../server/domain/template-batch-migration.js";
import type { OpenedFolio } from "../server/open.js";
import type { TaskTemplateMigrationPreview, WorkflowStageDto } from "../shared/dto/workflow.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, cleanup, login, withStoredVersion } from "./helpers.js";

const opened: (OpenedFolio & { root: string })[] = [];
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
  const request = (path: string, method = "GET", body?: unknown) => {
    const payload = withStoredVersion(desk.store, method, `/api${path}`, body);
    return desk.app.request(`http://localhost/api${path}`, authed(auth, {
      method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }));
  };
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

async function makeTask(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response; projectId: string; store: OpenedFolio["store"] }, templateId: string, title = "待迁移") {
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

async function preview(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string) {
  const response = await f.request(`/tasks/${taskId}/template-migration/preview`, "POST", {});
  return { status: response.status, body: await response.json() as TaskTemplateMigrationPreview & { error?: { code: string; message: string } } };
}

async function confirm(f: { request: (path: string, method?: string, body?: unknown) => Promise<Response> | Response }, taskId: string, planToken: unknown) {
  const response = await f.request(`/tasks/${taskId}/template-migration`, "POST", { planToken });
  return { status: response.status, body: await response.json() as { error?: { code: string; message: string }; stages?: Array<{ name: string; promptTemplate: string }> } };
}

function capture(f: { store: OpenedFolio["store"] }, taskId: string) {
  return {
    task: f.store.tasks.getTask(taskId),
    stages: f.store.db.prepare("SELECT * FROM task_stages WHERE task_id = ? ORDER BY COALESCE(archived_at, ''), position, id").all(taskId),
    runs: f.store.runs.listStageRuns(taskId),
    links: f.store.db.prepare("SELECT * FROM task_links WHERE source_task_id = ? OR target_task_id = ? ORDER BY id").all(taskId, taskId),
    activity: f.store.collaboration.listActivity(taskId),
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
  it("inserts a stage after the current one without interrupting the open acceptance", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const first = f.store.tasks.getTask(id)!;
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, first.current_run_id);
    const before = f.store.tasks.getTask(id)!;
    const runId = before.current_run_id!;
    const retainedA = f.store.workflow.listTaskStages(id)[0]!.id;
    expect(f.store.runs.getStageRun(runId)).toMatchObject({ status: "waiting_human", task_stage_id: f.store.workflow.listTaskStages(id)[1]!.id });
    await edit(f, template.id, [a!, h!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id);
    expect(plan.body).toMatchObject({ canMigrate: true, taskCategory: "in_progress", nextStage: { name: "H" } });
    expect(plan.body.blockingReasons).toEqual([]);
    expect(plan.body.stageDiff.filter((row) => row.previous?.status !== "delivered").map((row) => [row.action, row.next?.name])).toEqual([
      ["unchanged", "H"], ["reordered", "Y"], ["added", "X"],
    ]);
    expect(plan.body.warnings.join("\n")).toMatch(/不中断或热改|不会被中断或热改/);
    const creates = f.session.creates.length;
    const sends = f.session.sends.length;
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    const after = f.store.tasks.getTask(id)!;
    expect(after.current_stage_id).toBe(before.current_stage_id);
    expect(after.current_run_id).toBe(runId);
    expect(f.store.runs.getStageRun(runId)?.status).toBe("waiting_human");
    expect(f.store.workflow.listTaskStages(id).map((stage) => [stage.name, stage.status, stage.id === before.current_stage_id])).toEqual([
      ["A", "delivered", false], ["H", "active", true], ["X", "pending", false], ["Y", "pending", false],
    ]);
    expect(f.store.workflow.listTaskStages(id)[0]!.id).toBe(retainedA);
    expect(f.session.creates).toHaveLength(creates);
    expect(f.session.sends).toHaveLength(sends);
    await approve(f, id, after.current_stage_id!, runId);
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(id)!.current_stage_id!)?.name).toBe("X");
    expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["A", "H", "X", "Y"]);
  });

  it("stops treating a final human stage as final after a stage is appended", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }]);
    const [h] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const runId = f.store.tasks.getTask(id)!.current_run_id!;
    expect((await detail(f, id)).acceptanceAction).toMatchObject({ kind: "approve_final_stage", expectedRunId: runId });
    await edit(f, template.id, [h!, { ...human, name: "X" }]);
    const plan = await preview(f, id);
    expect(plan.body).toMatchObject({ canMigrate: true, nextStage: { name: "H" } });
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect((await detail(f, id)).acceptanceAction?.kind).not.toBe("approve_final_stage");
    await approve(f, id, f.store.tasks.getTask(id)!.current_stage_id!, runId);
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: expect.not.stringMatching(/^done$/), workflow_state: "waiting_human" });
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(id)!.current_stage_id!)?.name).toBe("X");
  });

  it.each([
    ["delete current", "migration_current_stage_removed", false],
    ["change current kind", "migration_current_kind_changed", true],
    ["delivered current, empty tail", "migration_no_remaining_stage", false],
  ] as const)("skips the conflicting %s and applies the rest whether possible (%s)", async (change, code, migratable) => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    const stages = () => f.store.workflow.listTaskStages(id);
    if (change === "delivered current, empty tail") {
      f.store.workflow.updateTaskStage(stages()[1]!.id, { status: "delivered", updated_at: "delivered" });
      f.store.tasks.updateTask(id, { current_run_id: null, workflow_state: "waiting_human", updated_at: "delivered" });
    }
    const next: Record<string, object[]> = {
      "delete current": [a!, y!],
      "change current kind": [a!, { id: h!.id, name: "H", kind: "delay", delaySeconds: 60 }, y!],
      "delivered current, empty tail": [a!, h!],
    };
    await edit(f, template.id, next[change]!);
    const before = capture(f, id);
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(migratable);
    if (migratable) {
      expect(plan.body.skippedItems.map((reason) => reason.code)).toContain(code);
      expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
      expect(f.store.workflow.getTaskStage(stages()[1]!.id)?.kind).toBe("human_only");
      expect(capture(f, id)).not.toEqual(before);
    } else {
      expect(plan.body.blockingReasons.map((reason) => reason.code)).toContain(code);
      const denied = await confirm(f, id, "not-a-plan");
      expect(denied.status).toBe(409);
      expect(denied.body.error?.code).toBe("migration_stale_plan");
      expect(capture(f, id)).toEqual(before);
    }
  });

  it.each([
    ["delete delivered", "remove"],
    ["swap delivered", "swap"],
    ["change delivered kind", "kind"],
    ["insert before current", "insert"],
  ] as const)("treats %s as a warning or no-op instead of editing the delivered prefix", async (change, _label) => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    const next: Record<string, object[]> = {
      "delete delivered": [h!, y!],
      "swap delivered": [h!, a!, y!],
      "change delivered kind": [{ id: a!.id, name: "A", kind: "delay", delaySeconds: 60 }, h!, y!],
      "insert before current": [a!, { ...human, name: "X" }, h!, y!],
    };
    await edit(f, template.id, next[change]!);
    const before = capture(f, id);
    const plan = await preview(f, id);
    expect(plan.body).toMatchObject({ canMigrate: false, hasChanges: false, planToken: null });
    expect(plan.body.blockingReasons).toEqual([{ code: "migration_no_changes", message: expect.any(String) }]);
    if (change !== "insert before current") expect(plan.body.warnings.join("\n")).toMatch(/已交付阶段/);
    const denied = await confirm(f, id, "not-a-plan");
    expect(denied.status).toBe(409);
    expect(denied.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, id)).toEqual(before);
  });

  it.each(["started", "open run"] as const)("applies a started tail stage's prompt in place (%s)", async (variant) => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    const tail = f.store.workflow.listTaskStages(id)[2]!;
    if (variant === "started") f.store.workflow.updateTaskStage(tail.id, { status: "active", updated_at: "started" });
    else {
      const sample = f.store.runs.listStageRuns(id)[0]!;
      f.store.runs.insertStageRun({ ...sample, id: "run_tail_open", task_stage_id: tail.id, status: "running", started_at: "tail", updated_at: "tail" });
    }
    await edit(f, template.id, [a!, h!, { ...y!, promptTemplate: "changed" }]);
    const current = f.store.tasks.getTask(id)!.current_stage_id;
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.stageDiff.find((row) => row.previous?.id === tail.id)?.promptDiff).toEqual({ before: "", after: "changed" });
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.tasks.getTask(id)?.current_stage_id).toBe(current);
    expect(f.store.workflow.getTaskStage(tail.id)?.prompt_template).toBe("changed");
  });

  it("rejects an ambiguous retained stage without writing", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, , y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    f.store.db.prepare("UPDATE task_stages SET source_stage_id = NULL WHERE id = ?").run(f.store.workflow.listTaskStages(id)[1]!.id);
    await edit(f, template.id, [a!, { ...human, name: "H" }, { ...human, name: "H" }, y!]);
    const before = capture(f, id);
    const plan = await preview(f, id);
    expect(plan.body.blockingReasons.map((reason) => reason.code)).toContain("migration_ambiguous_mapping");
    expect((await confirm(f, id, "not-a-plan")).body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, id)).toEqual(before);
  });

  it("rewrites a running agent's stored prompt without interrupting the session", async () => {
    const f = await open(true);
    const template = await makeTemplate(f, [agentStage(f, "Current", { promptTemplate: "OLD" }), { ...human, name: "Later" }]);
    const [current, later] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const run = f.store.runs.listStageRuns(id)[0]!;
    expect(run.status).toBe("running");
    await edit(f, template.id, [{ ...current!, promptTemplate: "NEW" }, later!]);
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.warnings.join("\n")).toMatch(/不中断或热改|不会被中断或热改/);
    const creates = f.session.creates.length;
    const sends = f.session.sends.length;
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.workflow.listTaskStages(id)[0]).toMatchObject({ id: f.store.tasks.getTask(id)!.current_stage_id, prompt_template: "NEW" });
    expect(f.store.tasks.getTask(id)?.current_run_id).toBe(run.id);
    expect(f.store.runs.getStageRun(run.id)?.status).toBe("running");
    const token = bindRunToken(f.store, run.id);
    const context = await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/context?mode=stage`, { headers: { authorization: `Bearer ${token}` } });
    expect(context.status).toBe(200);
    expect(await context.json()).toMatchObject({ currentStage: { promptTemplate: "NEW" } });
    expect(f.session.creates).toHaveLength(creates);
    expect(f.session.sends).toHaveLength(sends);
  });

  it("updates a human current prompt in place and inserts a stage after it", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H", promptTemplate: "旧人工" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    const runId = f.store.tasks.getTask(id)!.current_run_id!;
    const stageId = f.store.tasks.getTask(id)!.current_stage_id!;
    await edit(f, template.id, [{ ...h!, promptTemplate: "再改" }, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id);
    expect(plan.body.stageDiff.find((row) => row.previous?.id === stageId)?.promptDiff).toEqual({ before: "旧人工", after: "再改" });
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.tasks.getTask(id)).toMatchObject({ current_stage_id: stageId, current_run_id: runId });
    expect(f.store.workflow.getTaskStage(stageId)?.prompt_template).toBe("再改");
    expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["H", "X", "Y"]);
  });

  it("leaves closed, completed, and unbound tasks unchanged and migrates in-flight tasks in batch", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const closed = await makeTask(f, template.id, "关闭");
    expect((await f.request(`/tasks/${closed}/close`, "POST", { expectedRunId: null, reason: "不再做" })).status).toBe(200);
    const done = await makeTask(f, template.id, "完成");
    f.store.tasks.updateTask(done, { status: "done", workflow_state: "completed", updated_at: "done" });
    const { task: unbound } = await (await f.request("/tasks", "POST", { projectId: f.projectId, title: "未绑定", templateId: template.id })).json() as { task: { id: string } };
    const live = await makeTask(f, template.id, "在途");
    expect((await f.request(`/tasks/${live}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    for (const [taskId, code] of [[closed, "migration_task_closed"], [done, "migration_task_completed"], [unbound.id, "migration_not_bound"]] as const) {
      const before = capture(f, taskId);
      const plan = await preview(f, taskId);
      expect(plan.body.blockingReasons[0]?.code).toBe(code);
      expect((await confirm(f, taskId, "not-a-plan")).body.error?.code).toBe(code);
      expect(capture(f, taskId)).toEqual(before);
    }
    const batchBefore = capture(f, live);
    const entries = await f.request(`/templates/${template.id}/task-migration`, "POST", {
      entries: [{ taskId: live, scope: "tail", planToken: `tm1_tail_${"ab".repeat(32)}` }],
    });
    expect(entries.status).toBe(400);
    expect((await entries.json()).error.code).toBe("bad_field");
    expect(capture(f, live)).toEqual(batchBefore);
    const planned = planTemplateTaskMigration(f.store, template.id);
    expect(planned.results.map((item) => [item.taskId, item.outcome])).toEqual([[live, "migrated"]]);
    expect(planned.results.every((item) => !Object.hasOwn(item, "scope"))).toBe(true);
    const report = migrateTemplateTasks(f.store, template.id, { kind: "human", name: "负责人" });
    expect(report.results.find((item) => item.taskId === live)).toMatchObject({ outcome: "migrated" });
    expect(report.results.every((item) => !Object.hasOwn(item, "scope"))).toBe(true);
    expect(f.store.workflow.listTaskStages(live).map((stage) => stage.name)).toEqual(["H", "X", "Y"]);
  });

  it("rejects an explicit scope on every migration entry and exposes no scope in tool schemas", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const humanPlan = await preview(f, id);
    expect(humanPlan.body.canMigrate, JSON.stringify(humanPlan.body.blockingReasons ?? humanPlan.body)).toBe(true);
    for (const scope of ["tail", "full", "prompts_only", "sideways"]) {
      const bad = await f.request(`/tasks/${id}/template-migration/preview`, "POST", { scope });
      expect(bad.status).toBe(400);
      const body = await bad.json() as { error?: { code: string; message: string } };
      expect(body.error?.code).toBe("bad_field");
      expect(body.error?.message).toContain("统一 Patch");
    }
    const before = capture(f, id);
    for (const scope of ["tail", "full", "prompts_only"]) {
      const response = await f.request(`/tasks/${id}/template-migration`, "POST", { planToken: humanPlan.body.planToken, scope });
      expect(response.status).toBe(400);
      expect((await response.json() as { error?: { code: string } }).error?.code).toBe("bad_field");
    }
    const foreign = await confirm(f, id, `wp1_${"cd".repeat(32)}`);
    expect(foreign.status).toBe(409);
    expect(foreign.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, id)).toEqual(before);

    const issued = await f.request("/tokens", "POST", { name: "管家" });
    expect(issued.status).toBe(201);
    const { secret } = await issued.json() as { secret: string };
    const agentPlan = await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/template-migration/preview`, { headers: { authorization: `Bearer ${secret}` } });
    expect(agentPlan.status).toBe(200);
    expect(await agentPlan.json()).toMatchObject({ canMigrate: true });
    expect((await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/template-migration/preview?scope=tail`, { headers: { authorization: `Bearer ${secret}` } })).status).toBe(400);
    const listed = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const tools = (await listed.json()).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    for (const name of ["preview_task_template_migration", "migrate_task_template"]) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema.properties).not.toHaveProperty("scope");
    }
    const mcpPreview = await f.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "preview_task_template_migration", arguments: { taskId: id, scope: "tail" } } }),
    });
    const mcpBody = await mcpPreview.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(mcpBody.result?.isError).toBe(true);
    expect(JSON.parse(mcpBody.result?.content?.[0]?.text ?? "{}").code).toBe("bad_field");
    const worker = await f.request("/tokens", "POST", { name: "工作者", scope: "task_worker" });
    expect(worker.status).toBe(400);
    expect((await worker.json()).error.code).toBe("bad_scope");
    const runToken = bindRunToken(f.store, f.store.tasks.getTask(id)!.current_run_id!);
    expect((await f.app.request(`http://localhost/api/agent/v1/tasks/${id}/template-migration/preview`, { headers: { authorization: `Bearer ${runToken}` } })).status).toBe(403);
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
    const run = f.store.runs.listStageRuns(id)[0]!;
    f.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", last_message: "heartbeat", usage_json: "{\"total\":1}", timeout_escalated_at: "later", updated_at: "heartbeat" });
    f.store.tasks.updateTask(id, { updated_at: "heartbeat" });
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["Current", "X", "Y"]);

    const fresh = await preview(f, again);
    const runId = f.store.tasks.getTask(again)!.current_run_id;
    await approve(f, again, f.store.tasks.getTask(again)!.current_stage_id!, runId);
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(again)!.current_stage_id!)?.name).toBe("Y");
    const moved = capture(f, again);
    const stale = await confirm(f, again, fresh.body.planToken);
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, again)).toEqual(moved);

    const older = await preview(f, third);
    await edit(f, template.id, [current!, { ...human, name: "Z" }, y!]);
    const templateBefore = capture(f, third);
    expect((await confirm(f, third, older.body.planToken)).body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, third)).toEqual(templateBefore);

    await edit(f, template.id, [current!, { ...human, name: "X" }, y!]);
    const linkPlan = await preview(f, linked);
    const peer = await makeTask(f, template.id, "下游");
    expect((await f.request(`/tasks/${linked}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: f.store.workflow.listTaskStages(linked)[1]!.id })).status).toBe(201);
    const linkBefore = capture(f, linked);
    expect((await confirm(f, linked, linkPlan.body.planToken)).body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, linked)).toEqual(linkBefore);

    const ready = await preview(f, linked);
    expect((await confirm(f, linked, ready.body.planToken)).status).toBe(200);
    const entered = f.store.tasks.getTask(linked)!;
    await approve(f, linked, entered.current_stage_id!, entered.current_run_id);
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(linked)!.current_stage_id!)?.name).toBe("X");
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
    await f.engine.deliverStage(id, f.store.runs.listStageRuns(id)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.runs.listStageRuns(id)[0]!.id }, { summary: "A 交付" });
    expect(f.store.workflow.getTaskStage(f.store.tasks.getTask(id)!.current_stage_id!)?.name).toBe("H");
    const tailStage = f.store.workflow.listTaskStages(id)[2]!;
    const retained = f.store.workflow.listTaskStages(id)[0]!;
    expect((await f.request(`/tasks/${id}/links`, "POST", { targetTaskId: peer, relation: "blocks", unlockStageId: tailStage.id })).status).toBe(201);
    expect((await f.request(`/tasks/${id}/links`, "POST", { targetTaskId: keptPeer, relation: "blocks", unlockStageId: retained.id })).status).toBe(201);
    expect((await f.request(`/tasks/${peer}/start`, "POST")).status).toBe(200);
    expect(f.store.tasks.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    await edit(f, template.id, [a!, h!, { ...y!, promptTemplate: "新尾巴" }]);
    const keptLink = f.store.tasks.listTaskLinks(id).find((link) => link.unlock_stage_id === retained.id)!;
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.affectedUnlockLinks.map((link) => link.previousStageName)).toEqual(["Y", "A"]);
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    const remapped = f.store.workflow.listTaskStages(id).find((stage) => stage.name === "Y")!;
    expect(f.store.tasks.getTaskLink(f.store.tasks.listTaskLinks(id).find((link) => link.id !== keptLink.id)!.id)?.unlock_stage_id).toBe(remapped.id);
    expect(f.store.tasks.getTaskLink(keptLink.id)?.unlock_stage_id).toBe(retained.id);
    expect(f.store.tasks.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    const current = f.store.tasks.getTask(id)!;
    await approve(f, id, current.current_stage_id!, current.current_run_id);
    expect(f.store.tasks.getTask(peer)?.workflow_state).toBe("waiting_dependencies");
    const onY = f.store.tasks.getTask(id)!;
    await approve(f, id, onY.current_stage_id!, onY.current_run_id);
    expect(f.store.workflow.getTaskStage(remapped.id)?.status).toBe("delivered");
    expect(f.store.tasks.getTask(peer)?.workflow_state).not.toBe("waiting_dependencies");

    const broken = await makeTask(f, template.id, "断解锁");
    expect((await f.request(`/tasks/${broken}/start`, "POST")).status).toBe(200);
    await f.engine.deliverStage(broken, f.store.runs.listStageRuns(broken)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.runs.listStageRuns(broken)[0]!.id }, { summary: "交付" });
    const oldY = f.store.workflow.listTaskStages(broken).find((stage) => stage.name === "Y")!;
    const other = await makeTask(f, template.id, "另一下游");
    expect((await f.request(`/tasks/${broken}/links`, "POST", { targetTaskId: other, relation: "blocks", unlockStageId: oldY.id })).status).toBe(201);
    await edit(f, template.id, [a!, h!]);
    const intact = capture(f, broken);
    const refused = await preview(f, broken);
    expect(refused.body.blockingReasons.map((reason) => reason.code)).toContain("migration_unlock_stage_broken");
    expect((await confirm(f, broken, "not-a-plan")).body.error?.code).toBe("migration_stale_plan");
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
    await f.engine.deliverStage(id, f.store.runs.listStageRuns(id)[0]!.id, { kind: "agent", name: "开发", stageRunId: f.store.runs.listStageRuns(id)[0]!.id }, { summary: "交付" });
    const follower = agentStage(f, "B");
    await edit(f, template.id, [a!, h!, follower]);
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    const creates = f.session.creates.length;
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    const current = f.store.tasks.getTask(id)!;
    await approve(f, id, current.current_stage_id!, current.current_run_id);
    expect(f.session.creates).toHaveLength(creates + 1);
    expect(f.session.creates.at(-1)?.options.workspaceId).toBe("ws_original");
    expect(f.session.creates.at(-1)?.options.worktree).toBeUndefined();

    const bare = await open(true);
    const bareTemplate = await makeTemplate(bare, [agentStage(bare, "A", { autoAdvance: true }), { ...human, name: "H" }]);
    const bareId = await makeTask(bare, bareTemplate.id);
    expect((await bare.request(`/tasks/${bareId}/start`, "POST")).status).toBe(200);
    await bare.engine.deliverStage(bareId, bare.store.runs.listStageRuns(bareId)[0]!.id, { kind: "agent", name: "开发", stageRunId: bare.store.runs.listStageRuns(bareId)[0]!.id }, { summary: "交付" });
    const [bareA, bareH] = bareTemplate.stages;
    await edit(bare, bareTemplate.id, [{ ...bareA!, isolateWorkspace: true }, bareH!, agentStage(bare, "B")]);
    const mismatch = await preview(bare, bareId);
    expect(mismatch.body.canMigrate).toBe(true);
    expect((await confirm(bare, bareId, mismatch.body.planToken)).status).toBe(200);
    expect(bare.store.workflow.listTaskStages(bareId).map((stage) => stage.name)).toEqual(["A", "H", "B"]);

    const missing = await open(true);
    missing.session.createdWorkspaceId = null;
    const missingTemplate = await makeTemplate(missing, [
      agentStage(missing, "A", { isolateWorkspace: true, autoAdvance: true }),
      { ...human, name: "H" },
    ]);
    const missingId = await makeTask(missing, missingTemplate.id);
    expect((await missing.request(`/tasks/${missingId}/start`, "POST")).status).toBe(200);
    await missing.engine.deliverStage(missingId, missing.store.runs.listStageRuns(missingId)[0]!.id, { kind: "agent", name: "开发", stageRunId: missing.store.runs.listStageRuns(missingId)[0]!.id }, { summary: "交付" });
    const [missingA, missingH] = missingTemplate.stages;
    await edit(missing, missingTemplate.id, [missingA!, missingH!, agentStage(missing, "B")]);
    expect((await preview(missing, missingId)).body.blockingReasons.map((reason) => reason.code)).toContain("migration_workspace_broken");

    const running = await open(true);
    const runningTemplate = await makeTemplate(running, [agentStage(running, "Current", { isolateWorkspace: true })]);
    const [runningStage] = runningTemplate.stages;
    const runningId = await makeTask(running, runningTemplate.id);
    expect((await running.request(`/tasks/${runningId}/start`, "POST")).status).toBe(200);
    await edit(running, runningTemplate.id, [runningStage!, agentStage(running, "Next")]);
    expect((await preview(running, runningId)).body.canMigrate).toBe(true);
  });

  it("syncs template policy while leaving delivered prompts untouched", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "A", promptTemplate: "旧" }, { ...human, name: "H" }, { ...human, name: "Y" }]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    f.store.tasks.updateTask(id, { auto_reject_count: 2, updated_at: "counted" });
    await edit(f, template.id, [a!, h!, y!], { maxRejects: 9, archiveAgentOnStageDeliver: true });
    const policyOnly = await preview(f, id);
    expect(policyOnly.body).toMatchObject({ canMigrate: true, policyDiff: {
      maxRejects: { before: 3, after: 9 }, archiveAgentOnStageDeliver: { before: false, after: true },
      autoRejectCount: { before: 2, after: 2 },
    } });
    expect((await confirm(f, id, policyOnly.body.planToken)).status).toBe(200);
    expect(f.store.tasks.getTask(id)).toMatchObject({ max_rejects: 9, auto_reject_count: 2, archive_agent_on_stage_deliver: 1 });
    await edit(f, template.id, [{ ...a!, promptTemplate: "新交付" }, h!, { ...human, name: "X" }, y!], { maxRejects: 9 });
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    expect(plan.body.policyDiff.maxRejects).toEqual({ before: 9, after: 9 });
    expect(plan.body.warnings.join("\n")).toMatch(/已交付阶段.*A/);
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.tasks.getTask(id)).toMatchObject({ max_rejects: 9, auto_reject_count: 2, archive_agent_on_stage_deliver: 1 });
    expect(f.store.workflow.listTaskStages(id)[0]?.prompt_template).toBe("旧");
    expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["A", "H", "X", "Y"]);
  });

  it("keeps a previously run stage and its history when its prompt changes", async () => {
    const f = await open(true);
    const template = await makeTemplate(f, [{ ...human, name: "H" }, agentStage(f, "T", { promptTemplate: "SECRET-PROMPT" })]);
    const [h, t] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.tasks.getTask(id)!.current_stage_id!, f.store.tasks.getTask(id)!.current_run_id);
    const agentRun = f.store.runs.listStageRuns(id).at(-1)!;
    expect(f.store.workflow.getTaskStage(agentRun.task_stage_id)?.name).toBe("T");
    const rejected = await f.request(`/tasks/${id}/stages/${f.store.tasks.getTask(id)!.current_stage_id}/reject`, "POST", {
      expectedRunId: agentRun.id, targetStageId: f.store.workflow.listTaskStages(id)[0]!.id, reason: "退回当前",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    expect(f.store.workflow.listTaskStages(id).map((stage) => [stage.name, stage.status])).toEqual([["H", "active"], ["T", "pending"]]);
    await edit(f, template.id, [h!, { ...t!, promptTemplate: "SECRET-PROMPT-NEXT" }]);
    const plan = await preview(f, id);
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    const active = f.store.workflow.listTaskStages(id);
    expect(active.find((stage) => stage.name === "T")?.id).toBe(agentRun.task_stage_id);
    expect(f.store.workflow.getTaskStage(agentRun.task_stage_id)).toMatchObject({ prompt_template: "SECRET-PROMPT-NEXT", archived_at: null });
    const history = readStageRuns(f.store, {
      kind: "agent", name: "审查员", scope: "admin", tokenId: "fixture", tokenPrefix: "desk_fixture",
      permissions: TOKEN_PERMISSIONS, permissionSet: new Set(TOKEN_PERMISSIONS), canApproveHumanStages: true,
      createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null,
    }, id, { runId: agentRun.id });
    expect(history.run?.stageName).toBe("T");
    expect((await detail(f, id)).archivedStages).toEqual([]);
    const body = f.store.collaboration.listActivity(id).find((row) => row.kind === "workflow_migrated")?.body ?? "";
    expect(body).toContain("Patch 迁移");
    expect(body).toContain("更新 1 个阶段");
    expect(body).not.toContain("SECRET-PROMPT");
  });

  it("completes under the existing final-stage rule when the current stage is not delivered and the new tail is empty", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!]);
    const plan = await preview(f, id);
    expect(plan.body).toMatchObject({ canMigrate: true, nextStage: { name: "H" } });
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.workflow.listTaskStages(id).map((stage) => stage.name)).toEqual(["H"]);
    const task = f.store.tasks.getTask(id)!;
    await approve(f, id, task.current_stage_id!, task.current_run_id);
    expect(f.store.tasks.getTask(id)).toMatchObject({ status: "done", workflow_state: "completed" });
  });

  it("invalidates a tail plan when the same stage is reopened before confirm", async () => {
    const f = await open();
    const template = await makeTemplate(f, [{ ...human, name: "H" }, { ...human, name: "Y" }]);
    const [h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    const stageId = f.store.tasks.getTask(id)!.current_stage_id!;
    const runId = f.store.tasks.getTask(id)!.current_run_id!;
    const rejected = await f.request(`/tasks/${id}/stages/${stageId}/reject`, "POST", {
      expectedRunId: runId, targetStageId: stageId, reason: "同阶段重开",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    const reopened = f.store.tasks.getTask(id)!;
    expect(reopened.current_stage_id).toBe(stageId);
    expect(reopened.current_run_id).not.toBe(runId);
    expect(f.store.runs.getStageRun(reopened.current_run_id!)).toMatchObject({ status: "waiting_human", task_stage_id: stageId });
    const before = capture(f, id);
    const stale = await confirm(f, id, plan.body.planToken);
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, id)).toEqual(before);
  });

  it("keeps delivered names and applies a rename to the current stage in place", async () => {
    const f = await open();
    const template = await makeTemplate(f, [
      { ...human, name: "已交付", promptTemplate: "旧前缀" },
      { ...human, name: "人工试用验收", promptTemplate: "旧人工" },
      { ...human, name: "Y" },
    ]);
    const [a, h, y] = template.stages;
    const id = await makeTask(f, template.id);
    expect((await f.request(`/tasks/${id}/start`, "POST")).status).toBe(200);
    await approve(f, id, f.store.workflow.listTaskStages(id)[0]!.id, f.store.tasks.getTask(id)!.current_run_id);
    await edit(f, template.id, [
      { ...a!, name: "已交付新名", promptTemplate: "新前缀" },
      { ...h!, name: "新版验收名称", promptTemplate: "新人工" },
      { ...human, name: "X" },
      y!,
    ]);
    const plan = await preview(f, id);
    expect(plan.body.canMigrate).toBe(true);
    const rows = plan.body.stageDiff;
    expect(rows.find((row) => row.previous?.name === "已交付")).toMatchObject({ action: "unchanged", next: { name: "已交付" } });
    expect(rows.find((row) => row.previous?.name === "人工试用验收")).toMatchObject({
      action: "updated", next: { name: "新版验收名称" }, promptDiff: { before: "旧人工", after: "新人工" },
    });
    const warnings = plan.body.warnings.join("\n");
    expect(warnings).toContain("已交付阶段");
    expect(plan.body.stageDiff.map((row) => row.next?.name).join("\n")).not.toContain("已交付新名");
    expect((await confirm(f, id, plan.body.planToken)).status).toBe(200);
    expect(f.store.workflow.listTaskStages(id).map((stage) => [stage.name, stage.prompt_template])).toEqual([
      ["已交付", "旧前缀"],
      ["新版验收名称", "新人工"],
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
    expect(f.store.tasks.getTask(holder)?.workflow_state).toBe("running");
    expect((await f.request(`/tasks/${queued}/start`, "POST")).status).toBe(200);
    const queuedTask = f.store.tasks.getTask(queued)!;
    const stageId = queuedTask.current_stage_id!;
    expect(queuedTask).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, current_stage_id: stageId });
    expect(f.store.workflow.getTaskStage(stageId)).toMatchObject({ name: "H", status: "pending" });
    await edit(f, template.id, [h!, { ...human, name: "X" }, y!]);
    const plan = await preview(f, queued);
    expect(plan.body.canMigrate).toBe(true);
    const rejected = await f.request(`/tasks/${queued}/stages/${stageId}/reject`, "POST", {
      expectedRunId: null, targetStageId: stageId, reason: "排队重做",
    });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    const afterReject = f.store.tasks.getTask(queued)!;
    expect(afterReject).toMatchObject({ workflow_state: "waiting_slot", current_run_id: null, current_stage_id: stageId });
    expect(f.store.workflow.getTaskStage(stageId)?.status).toBe("pending");
    const before = capture(f, queued);
    const stale = await confirm(f, queued, plan.body.planToken);
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("migration_stale_plan");
    expect(capture(f, queued)).toEqual(before);
    const fresh = await preview(f, queued);
    expect(fresh.body.canMigrate).toBe(true);
    expect(fresh.body.planToken).not.toBe(plan.body.planToken);
  });
});
