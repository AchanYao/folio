import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { parseStages } from "../server/domain/templates/stages.js";
import { authed, boot, cleanup, FakeSession, login, withStoredMcpVersion, withStoredVersion, setProjectConcurrencyPool } from "./helpers.js";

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

describe("task dispatch", () => {
  it("migrates dispatch columns and backfills worktree_frozen for existing started or bound tasks", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-dispatch-migrate-"));
    try {
      const file = path.join(root, "desk.sqlite");
      const raw = new Database(file);
      raw.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
          owner_type TEXT NOT NULL, owner_name TEXT NOT NULL, owner_agent_key TEXT,
          reviewer_name TEXT NOT NULL, next_action TEXT NOT NULL DEFAULT '',
          acceptance_criteria TEXT NOT NULL DEFAULT '', workflow_state TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE workflow_templates (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE workflow_stages (
          id TEXT PRIMARY KEY, template_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
          kind TEXT NOT NULL, prompt_template TEXT NOT NULL DEFAULT '', auto_advance INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE task_stages (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, source_stage_id TEXT, position INTEGER NOT NULL,
          name TEXT NOT NULL, kind TEXT NOT NULL, prompt_template TEXT NOT NULL DEFAULT '',
          auto_advance INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE stage_runs (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_stage_id TEXT NOT NULL, attempt INTEGER NOT NULL,
          kind TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO projects(id, name, summary, created_at, updated_at) VALUES ('prj_old', '旧项目', '', 't0', 't0');
        INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at)
          VALUES ('tsk_idle', 'prj_old', '未启动', 'backlog', 'human', '甲', '甲', 'idle', 't0', 't0');
        INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at)
          VALUES ('tsk_bound', 'prj_old', '已绑定', 'backlog', 'human', '甲', '甲', 'idle', 't0', 't0');
        INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at)
          VALUES ('tsk_running', 'prj_old', '运行中', 'in_progress', 'human', '甲', '甲', 'running', 't0', 't0');
        INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
          VALUES ('tstg_bound', 'tsk_bound', 0, '阶段', 'agent', 't0', 't0');
      `);
      raw.close();
      const store = new FolioStore(file);
      try {
        const columns = (table: string) => (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
        expect(columns("workflow_stages")).toContain("allow_agent_dispatch");
        expect(columns("task_stages")).toContain("allow_agent_dispatch");
        expect(columns("tasks")).toContain("worktree_frozen");
        expect(store.db.prepare("SELECT worktree_frozen FROM tasks WHERE id = 'tsk_idle'").get()).toEqual({ worktree_frozen: 0 });
        expect(store.db.prepare("SELECT worktree_frozen FROM tasks WHERE id = 'tsk_bound'").get()).toEqual({ worktree_frozen: 1 });
        expect(store.db.prepare("SELECT worktree_frozen FROM tasks WHERE id = 'tsk_running'").get()).toEqual({ worktree_frozen: 1 });
      } finally {
        store.close();
      }
      const reopened = new FolioStore(file);
      try {
        expect(reopened.db.prepare("SELECT worktree_frozen FROM tasks WHERE id = 'tsk_bound'").get()).toEqual({ worktree_frozen: 1 });
        expect(reopened.db.prepare("SELECT worktree_frozen FROM tasks WHERE id = 'tsk_idle'").get()).toEqual({ worktree_frozen: 0 });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads, updates, validates, and version-checks dispatch config", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const initial = await send(desk, auth, "GET", "/api/settings/dispatch");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({ enabled: true, connectionId: null, cwd: "", modelCandidates: [], promptTemplate: "", version: 0 });

    const updated = await send(desk, auth, "PATCH", "/api/settings/dispatch", {
      version: 0,
      enabled: true,
      connectionId: host,
      cwd: "/work/dispatch",
      modelCandidates: [MODEL],
      promptTemplate: "Route carefully.",
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ enabled: true, connectionId: host, cwd: "/work/dispatch", modelCandidates: [MODEL], promptTemplate: "Route carefully.", version: 1 });

    const stale = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 0, enabled: false });
    expect(stale.status).toBe(409);
    expect((await stale.json() as { error: { code: string } }).error.code).toBe("conflict");

    const badConnection = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 1, connectionId: "con_missing" });
    expect(badConnection.status).toBe(400);
    expect((await badConnection.json() as { error: { code: string } }).error.code).toBe("bad_connection");

    const duplicate = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 1, modelCandidates: [MODEL, MODEL] });
    expect(duplicate.status).toBe(400);
    const badModel = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 1, modelCandidates: [{ provider: "no-slash" }] });
    expect(badModel.status).toBe(400);

    const admin = await adminToken(desk, auth);
    const adminRead = await agent(desk, admin, "GET", "/api/agent/v1/settings/dispatch");
    expect(adminRead.status).toBe(200);
    expect(await adminRead.json()).toMatchObject({ version: 1, cwd: "/work/dispatch" });
    const viaMcp = await callMcp(desk, admin, "get_dispatch_config", {});
    expect(viaMcp).toMatchObject({ version: 1, connectionId: host, promptTemplate: "Route carefully." });
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "自定义分发提示", autoStart: true });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { task: { id: string }; started: boolean };
    expect(createdBody.started).toBe(true);
    const dispatchStage = desk.store.workflow.listTaskStages(createdBody.task.id)[0]!;
    expect(dispatchStage).toMatchObject({ prompt_template: "Route carefully.", cwd: "/work/dispatch", connection_id: host });
    const adminUpdate = await agent(desk, admin, "PATCH", "/api/agent/v1/settings/dispatch", { version: 1, enabled: false });
    expect(adminUpdate.status).toBe(200);
    expect(await adminUpdate.json()).toMatchObject({ enabled: false, version: 2 });
    const mcpUpdate = await callMcp(desk, admin, "update_dispatch_config", { version: 2, enabled: true });
    expect(mcpUpdate).toMatchObject({ enabled: true, version: 3 });
  });

  it("auto-creates a dispatch stage, exposes only dispatch tools and zero-secret context, and blocks direct delivery", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);

    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      title: "帮我看看这个需求",
      description: "不确定属于哪个项目",
      autoStart: true,
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { task: { id: string; projectId: string }; started: boolean };
    expect(body.started).toBe(true);
    expect(body.task.projectId).toBe(DEFAULT_PROJECT_ID);
    const taskId = body.task.id;
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({
      position: 0, name: "任务分发", kind: "agent", allow_agent_dispatch: 1,
      isolate_workspace: 0, auto_advance: 1, connection_id: host, cwd: "/work/app",
    });
    expect(stages[0]?.model_candidates_json).toContain("omp/test-model");
    expect(stages[0]?.prompt_template).toContain("get_dispatch_context");
    expect(desk.store.tasks.getTask(taskId)?.worktree_frozen).toBe(0);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!);
    expect(["starting", "running", "awaiting_delivery"]).toContain(run?.status);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(token).toMatch(/^folio_run_/);
    expect(session.creates[0]?.options.labels?.["folio.mcp"]).toBe("1");

    const listed = await listTools(desk, token);
    const names = listed.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["get_dispatch_context", "dispatch_task"]));
    expect(names).not.toContain("create_task");
    expect(names).not.toContain("approve_stage");
    for (const tool of listed) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema).not.toHaveProperty("oneOf");
      expect(tool.inputSchema).not.toHaveProperty("anyOf");
    }

    const contextTool = await callMcp(desk, token, "get_task_context", { mode: "stage" });
    expect(contextTool.currentStage).toMatchObject({ allowAgentDispatch: true });
    expect(contextTool.rules).toMatchObject({ canDispatch: true });
    expect(contextTool.rules?.dispatchGuidance).toContain("get_dispatch_context");
    expect(contextTool.rules?.availableActions?.map((action) => action.tool)).toEqual(["get_dispatch_context", "dispatch_task"]);

    const dispatchContext = await callMcp(desk, token, "get_dispatch_context", {});
    expect(dispatchContext.projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: DEFAULT_PROJECT_ID, isDefault: true })]));
    expect(dispatchContext.connections).toEqual([expect.objectContaining({ id: host, label: "本机", status: "online", availableProviders: [expect.objectContaining({ id: "omp" })] })]);
    expect(dispatchContext.templates).toEqual([]);
    const serialized = JSON.stringify(dispatchContext);
    expect(serialized).not.toContain("ws://");
    expect(serialized).not.toContain("password");
    expect(serialized).not.toContain("token");
    const restContext = await agent(desk, token, "GET", `/api/agent/v1/tasks/${taskId}/dispatch/context`);
    expect(restContext.status).toBe(200);
    expect(JSON.stringify(await restContext.json())).not.toContain("ws://");

    const deliver = await callMcpRaw(desk, token, "deliver_stage", { summary: "done" });
    expect(deliver.isError).toBe(true);
    expect(JSON.parse(deliver.content[0].text)).toMatchObject({ status: 409, code: "dispatch_required" });

    const restDeliver = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "done" });
    expect(restDeliver.status).toBe(409);
    const restError = await restDeliver.json() as { error: { code: string; hint?: string } };
    expect(restError.error.code).toBe("dispatch_required");
    expect(restError.error.hint ?? "").toContain("dispatch_task");
  });

  it("reports missing environment without leaving partial stages and falls back to no_template when disabled", async () => {
    const desk = await boot();
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await adminToken(desk, auth);
    const missing = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "缺环境", autoStart: true });
    expect(missing.status).toBe(201);
    const missingBody = await missing.json() as { task: { id: string; workflowState: string }; started: boolean; startError?: string };
    expect(missingBody.started).toBe(false);
    expect(missingBody.startError ?? "").toMatch(/connectionId|Missing host connection/);
    expect(missingBody.task.workflowState).toBe("idle");
    expect(desk.store.workflow.listTaskStages(missingBody.task.id)).toHaveLength(0);
    expect(desk.store.runs.listStageRuns(missingBody.task.id)).toHaveLength(0);

    const patched = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 0, enabled: false });
    expect(patched.status).toBe(200);
    const disabled = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "关闭分发", autoStart: true });
    expect(disabled.status).toBe(201);
    const disabledBody = await disabled.json() as { task: { id: string; workflowState: string }; started: boolean; startError?: string };
    expect(disabledBody.started).toBe(false);
    expect(disabledBody.startError).toBeUndefined();
    expect(disabledBody.task.workflowState).toBe("idle");
    expect(desk.store.workflow.listTaskStages(disabledBody.task.id)).toHaveLength(0);
  });

  it("routes into a project template with frozen worktree, shifted reject target, guardrails, and revoked token", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "工程流程", [
      { position: 0, name: "实现", kind: "agent", modelCandidates: [MODEL] },
      { position: 1, name: "审查", kind: "agent", modelCandidates: [MODEL], defaultRejectPosition: 0 },
    ]);
    const project = await createProject(desk, auth, "工程项目", {
      defaultConnectionId: host, defaultCwd: "/work/app", defaultTemplateId: template.id, worktreeEnabled: false, worktreeBase: "release",
    });
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "路由任务", description: "归入工程项目", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const dispatchStage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const defaultTarget = await callMcpRaw(desk, token, "dispatch_task", {
      action: "route_project_template", projectId: DEFAULT_PROJECT_ID, reason: "must not target default",
    });
    expect(defaultTarget.isError).toBe(true);
    expect(JSON.parse(defaultTarget.content[0].text)).toMatchObject({ status: 400, code: "bad_field" });
    const beforeRoute = await callMcp(desk, token, "get_dispatch_context", {});
    expect(beforeRoute.templates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: template.id, name: "工程流程", stages: [{ name: "实现", kind: "agent" }, { name: "审查", kind: "agent" }] }),
    ]));

    const result = await callMcp(desk, token, "dispatch_task", {
      action: "route_project_template",
      projectId: project.id,
      reason: "belongs to engineering",
    });
    expect(result).toMatchObject({ action: "route_project_template", projectId: project.id, templateId: template.id });
    await desk.bridge.drain();

    const task = desk.store.tasks.getTask(taskId)!;
    expect(task.project_id).toBe(project.id);
    expect(task.template_id).toBe(template.id);
    expect(task.worktree_frozen).toBe(1);
    expect(task.worktree_enabled).toBe(0);
    expect(task.worktree_base).toBe("release");
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages.map((stage) => stage.position)).toEqual([0, 1, 2]);
    expect(stages[0]).toMatchObject({ status: "delivered", allow_agent_dispatch: 1 });
    expect(stages[1]).toMatchObject({ name: "实现", status: "active", allow_agent_dispatch: 0, source_stage_id: template.stages[0]!.id });
    expect(stages[2]).toMatchObject({ name: "审查", status: "pending", allow_agent_dispatch: 0, source_stage_id: template.stages[1]!.id, default_reject_position: 1 });
    expect(task.current_stage_id).toBe(stages[1]!.id);
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)).toMatchObject({ task_stage_id: stages[1]!.id });
    expect(session.creates).toHaveLength(2);
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!.delivery_summary).toBeNull();
    const oldRun = desk.store.runs.listStageRuns(taskId).find((row) => row.task_stage_id === dispatchStage.id)!;
    expect(oldRun.status).toBe("delivered");
    expect(desk.store.collaboration.listComments(taskId).some((row) => row.body.includes("归入项目「工程项目」"))).toBe(true);
    expect(desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "task_dispatched")).toBe(true);
    const routeEvents = desk.store.workflow.listTaskEvents({ taskId, afterSeq: 0, limit: 200 }).events;
    const deliveredEvent = routeEvents.find((event) => event.type === "stage.delivered" && event.payload.stageName === "任务分发")!;
    const enteredEvent = routeEvents.find((event) => event.type === "stage.entered" && event.payload.stageName === "实现")!;
    expect(deliveredEvent.seq).toBeLessThan(enteredEvent.seq);
    expect(deliveredEvent.projectId).toBe(DEFAULT_PROJECT_ID);
    const routeActivity = (desk.store.db.prepare("SELECT kind FROM activity WHERE task_id = ? ORDER BY rowid ASC").all(taskId) as Array<{ kind: string }>).map((row) => row.kind);
    expect(routeActivity.indexOf("task_dispatched")).toBeLessThan(routeActivity.lastIndexOf("stage_entered"));

    const late = await agent(desk, token, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`);
    expect(late.status).toBe(401);

    const currentRun = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const rejectBack = await send(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stages[1]!.id}/reject`, {
      reason: "回到分发", targetStageId: dispatchStage.id, expectedRunId: currentRun,
    });
    expect(rejectBack.status).toBe(400);
    expect((await rejectBack.json() as { error: { code: string } }).error.code).toBe("bad_stage");
    const nextToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    const rejectByRun = await callMcpRaw(desk, nextToken, "reject_stage", { reason: "回到分发", targetStageId: dispatchStage.id });
    expect(rejectByRun.isError).toBe(true);
    expect(JSON.parse(rejectByRun.content[0].text)).toMatchObject({ status: 400, code: "bad_stage" });
  });

  it("runs lightweight direct stages to completion and rejects dangerous flags", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "轻量任务", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";

    for (const flag of [
      { allowAgentDispatch: true },
      { allowAgentSubmitSetupProposal: true },
      { allowAgentEditFutureStages: true },
      { allowAgentSpawnTasks: true },
      { allowAgentEditTask: true },
    ]) {
      const forbidden = await callMcpRaw(desk, token, "dispatch_task", {
        action: "run_direct", reason: "bad flag",
        stages: [{ name: "执行", ...flag }],
      });
      expect(forbidden.isError).toBe(true);
      expect(JSON.parse(forbidden.content[0].text)).toMatchObject({ status: 403, code: "future_permission_spread" });
    }
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery");
    expect(desk.store.workflow.listTaskStages(taskId)).toHaveLength(1);

    const result = await callMcp(desk, token, "dispatch_task", {
      action: "run_direct",
      reason: "simple one-stage work",
      stages: [{ name: "执行", promptTemplate: "do it", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] }],
    });
    expect(result).toMatchObject({ action: "run_direct", projectId: DEFAULT_PROJECT_ID });
    await desk.bridge.drain();
    const task = desk.store.tasks.getTask(taskId)!;
    expect(task.template_id).toBeNull();
    expect(task.worktree_frozen).toBe(1);
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages.map((stage) => stage.name)).toEqual(["任务分发", "执行"]);
    expect(stages[1]).toMatchObject({ kind: "agent", auto_advance: 1, isolate_workspace: 0, allow_agent_dispatch: 0, status: "active" });
    const directEvents = desk.store.workflow.listTaskEvents({ taskId, afterSeq: 0, limit: 200 }).events;
    const directDelivered = directEvents.find((event) => event.type === "stage.delivered" && event.payload.stageName === "任务分发")!;
    const directEntered = directEvents.find((event) => event.type === "stage.entered" && event.payload.stageName === "执行")!;
    expect(directDelivered.seq).toBeLessThan(directEntered.seq);
    expect(directDelivered.projectId).toBe(DEFAULT_PROJECT_ID);
    const directActivity = (desk.store.db.prepare("SELECT kind FROM activity WHERE task_id = ? ORDER BY rowid ASC").all(taskId) as Array<{ kind: string }>).map((row) => row.kind);
    expect(directActivity.indexOf("task_dispatched")).toBeLessThan(directActivity.lastIndexOf("stage_entered"));
    expect(session.creates).toHaveLength(2);
    const nextToken = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    const nextRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const delivered = await agent(desk, nextToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "完成了", stageRunId: nextRunId });
    expect(delivered.status).toBe(200);
    const done = desk.store.tasks.getTask(taskId)!;
    expect(done.status).toBe("done");
    expect(done.workflow_state).toBe("completed");
  });

  it("completes simple requests directly and respects close blockers", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "查一下", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    desk.store.tasks.updateTask(taskId, { status: "blocked", updated_at: new Date().toISOString() });
    const blocked = await callMcpRaw(desk, token, "dispatch_task", { action: "complete", reason: "answer", summary: "答案" });
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text)).toMatchObject({ status: 409, code: "workflow_blocked" });
    desk.store.tasks.updateTask(taskId, { status: "in_progress", updated_at: new Date().toISOString() });

    const result = await callMcp(desk, token, "dispatch_task", {
      action: "complete",
      reason: "simple lookup",
      summary: "当前版本是 1.2.3。",
    });
    expect(result).toMatchObject({ action: "complete" });
    const task = desk.store.tasks.getTask(taskId)!;
    expect(task.status).toBe("done");
    expect(task.workflow_state).toBe("completed");
    expect(task.current_run_id).toBeNull();
    expect(desk.store.collaboration.listComments(taskId).some((row) => row.body.includes("当前版本是 1.2.3。"))).toBe(true);
    expect(desk.store.runs.listStageRuns(taskId)[0]?.status).toBe("delivered");
    const late = await agent(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/dispatch`, { action: "complete", reason: "again", summary: "again" });
    expect(late.status).toBe(401);
  });

  it("splits into cross-project children, closes or parks the parent, and forbids recursive dispatch", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "子流程", [{ position: 0, name: "开发", kind: "agent", modelCandidates: [MODEL] }]);
    const projectA = await createProject(desk, auth, "项目甲", { defaultConnectionId: host, defaultCwd: "/work/app", worktreeEnabled: false, worktreeBase: "split-base" });
    const projectB = await createProject(desk, auth, "项目乙", { defaultConnectionId: host, defaultCwd: "/work/app", defaultTemplateId: template.id });
    const admin = await adminToken(desk, auth);

    const parentOne = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "多诉求一", autoStart: true });
    const parentOneId = ((await parentOne.json()) as { task: { id: string } }).task.id;
    const tokenOne = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const tooFew = await callMcpRaw(desk, tokenOne, "dispatch_task", {
      action: "split", reason: "one child only",
      tasks: [{ title: "唯一子任务", projectId: projectB.id, templateId: template.id, autoStart: false }],
    });
    expect(tooFew.isError).toBe(true);
    expect(JSON.parse(tooFew.content[0].text)).toMatchObject({ status: 400, code: "bad_field" });
    expect(desk.store.tasks.listTaskLinks(parentOneId)).toHaveLength(0);
    const splitSpread = await callMcpRaw(desk, tokenOne, "dispatch_task", {
      action: "split", reason: "spread",
      tasks: [
        { title: "越权甲", projectId: projectA.id, stages: [{ name: "执行", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL], allowAgentEditFutureStages: true }] },
        { title: "越权乙", projectId: projectA.id, stages: [{ name: "执行", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL], allowAgentSpawnTasks: true }] },
      ],
    });
    expect(splitSpread.isError).toBe(true);
    expect(JSON.parse(splitSpread.content[0].text)).toMatchObject({ status: 403, code: "future_permission_spread" });
    expect(desk.store.tasks.listTaskLinks(parentOneId).filter((link) => link.relation === "parent_of")).toHaveLength(0);
    const recursive = await callMcpRaw(desk, tokenOne, "dispatch_task", {
      action: "split", reason: "split",
      tasks: [
        { title: "留在默认项目", autoStart: false },
        { title: "进项目甲", projectId: projectA.id, stages: [{ name: "执行", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] }] },
      ],
    });
    expect(recursive.isError).toBe(true);
    expect(JSON.parse(recursive.content[0].text)).toMatchObject({ status: 400, code: "dispatch_recursive" });
    expect(desk.store.tasks.listTaskLinks(parentOneId).filter((link) => link.relation === "parent_of")).toHaveLength(0);

    const split = await callMcp(desk, tokenOne, "dispatch_task", {
      action: "split", reason: "two independent outcomes",
      tasks: [
        { title: "项目甲子任务", projectId: projectA.id, stages: [{ name: "执行", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] }] },
        { title: "项目乙子任务", projectId: projectB.id, templateId: template.id },
      ],
    });
    expect(split).toMatchObject({ action: "split", closed: true });
    await desk.bridge.drain();
    const childResults = split.tasks as Array<{ id: string; projectId: string; started: boolean; startError?: string }>;
    expect(childResults).toHaveLength(2);
    expect(childResults.every((item) => item.started)).toBe(true);
    const parent = desk.store.tasks.getTask(parentOneId)!;
    expect(parent.status).toBe("closed");
    expect(parent.workflow_state).toBe("closed");
    expect(parent.close_reason).toContain(childResults[0]!.id);
    expect(parent.close_reason).toContain(childResults[1]!.id);
    const childA = desk.store.tasks.getTask(childResults[0]!.id)!;
    const childB = desk.store.tasks.getTask(childResults[1]!.id)!;
    expect(childA).toMatchObject({ project_id: projectA.id, template_id: null, worktree_frozen: 1, worktree_enabled: 0, worktree_base: "split-base" });
    expect(childB).toMatchObject({ project_id: projectB.id, template_id: template.id, worktree_frozen: 1, worktree_enabled: 1, worktree_base: null });
    const changed = await send(desk, auth, "PATCH", `/api/projects/${projectA.id}`, { worktreeEnabled: true, worktreeBase: "changed-base" });
    expect(changed.status).toBe(200);
    expect(desk.store.tasks.getTask(childA.id)).toMatchObject({ worktree_enabled: 0, worktree_base: "split-base", worktree_frozen: 1 });
    for (const id of [childA.id, childB.id]) {
      expect(desk.store.workflow.listTaskStages(id).every((stage) => stage.allow_agent_dispatch === 0)).toBe(true);
      expect(desk.store.tasks.listTaskLinks(parentOneId).some((link) => link.source_task_id === parentOneId && link.target_task_id === id && link.relation === "parent_of")).toBe(true);
    }
    const parentRunId = desk.store.runs.listStageRuns(parentOneId)[0]!.id;
    expect(desk.store.runs.countRunChildren(parentRunId)).toBe(2);
    const linkCount = desk.store.collaboration.listComments(parentOneId).filter((row) => row.body.includes("拆分为 2 个子任务")).length;
    expect(linkCount).toBe(1);

    const parentTwo = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "多诉求二", autoStart: true });
    const parentTwoId = ((await parentTwo.json()) as { task: { id: string } }).task.id;
    await desk.bridge.drain();
    const tokenTwo = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const parkedSplit = await callMcp(desk, tokenTwo, "dispatch_task", {
      action: "split", reason: "leave parent for review", closeParent: false,
      tasks: [
        { title: "甲二号", projectId: projectA.id, stages: [{ name: "执行", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] }] },
        { title: "乙二号", projectId: projectB.id, templateId: template.id },
      ],
    });
    expect(parkedSplit).toMatchObject({ action: "split", closed: false });
    const parked = desk.store.tasks.getTask(parentTwoId)!;
    expect(parked.status).toBe("awaiting_review");
    expect(parked.workflow_state).toBe("waiting_human");
    expect(parked.current_run_id).toBeNull();
    expect(parked.status).not.toBe("done");
  });

  it("routes external events through default dispatch, keeps identity across project moves, and reports conflicts", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "事件流程", [{ position: 0, name: "处理", kind: "agent", modelCandidates: [MODEL] }]);
    const project = await createProject(desk, auth, "事件项目", { defaultConnectionId: host, defaultCwd: "/work/app" });
    const admin = await adminToken(desk, auth);
    const input = { sourceType: "github", externalKey: "issue-42", eventType: "opened", title: "外部事件任务", body: "来自 issue", autoStart: true };

    const dry = await agent(desk, admin, "POST", "/api/agent/v1/events/dry-run", input);
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({ projectId: DEFAULT_PROJECT_ID, autoStart: "start" });

    const ingested = await agent(desk, admin, "POST", "/api/agent/v1/events/ingest", input);
    expect(ingested.status).toBe(200);
    const ingestBody = await ingested.json() as { task: { id: string; projectId: string } };
    expect(ingestBody.task.projectId).toBe(DEFAULT_PROJECT_ID);
    const taskId = ingestBody.task.id;
    await desk.bridge.drain();
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages).toHaveLength(1);
    expect(stages[0]?.allow_agent_dispatch).toBe(1);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";

    const original = desk.store.tasks.getTask(taskId)!;
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_conflict",
      project_id: project.id,
      title: "占位冲突",
      owner_name: original.owner_name,
      reviewer_name: original.reviewer_name,
      external_namespace: original.external_namespace,
      external_ref: original.external_ref,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }));
    const conflict = await callMcpRaw(desk, token, "dispatch_task", {
      action: "route_project_template", projectId: project.id, templateId: template.id, reason: "conflict",
    });
    expect(conflict.isError).toBe(true);
    expect(JSON.parse(conflict.content[0].text)).toMatchObject({ status: 409, code: "external_identity_conflict" });

    desk.store.tasks.deleteTask("tsk_conflict");
    const routed = await callMcp(desk, token, "dispatch_task", {
      action: "route_project_template", projectId: project.id, templateId: template.id, reason: "belongs to event project",
    });
    expect(routed).toMatchObject({ action: "route_project_template" });
    expect(desk.store.tasks.getTask(taskId)?.project_id).toBe(project.id);

    const second = await agent(desk, admin, "POST", "/api/agent/v1/events/ingest", { ...input, body: "补充说明" });
    expect(second.status).toBe(200);
    const secondBody = await second.json() as { task: { id: string } };
    expect(secondBody.task.id).toBe(taskId);
    expect(desk.store.collaboration.listComments(taskId).some((row) => row.body.includes("补充说明"))).toBe(true);

    const disabled = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 0, enabled: false });
    expect(disabled.status).toBe(200);
    const noProjectDry = await agent(desk, admin, "POST", "/api/agent/v1/events/dry-run", { ...input, externalKey: "issue-43" });
    expect(noProjectDry.status).toBe(200);
    expect(await noProjectDry.json()).toMatchObject({ outcome: "error", projectId: null });
  });

  it("queues a routed stage in a full target project and resumes it when a slot frees", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "单槽流程", [{ position: 0, name: "实现", kind: "agent", modelCandidates: [MODEL] }]);
    const target = await createProject(desk, auth, "单槽项目", {
      defaultConnectionId: host, defaultCwd: "/work/app", defaultTemplateId: template.id,
    });
    setProjectConcurrencyPool(desk.store, target.id, 1);
    desk.session.holdWaits = true;
    const admin = await adminToken(desk, auth);
    const blocker = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "占槽任务", projectId: target.id, templateId: template.id, autoStart: true });
    const blockerBody = await blocker.json() as { task: { id: string }; started: boolean };
    expect(blockerBody.started).toBe(true);
    const blockerId = blockerBody.task.id;

    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "排队任务", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    await callMcp(desk, token, "dispatch_task", { action: "route_project_template", projectId: target.id, reason: "queue behind blocker" });
    const queued = desk.store.tasks.getTask(taskId)!;
    expect(queued.project_id).toBe(target.id);
    expect(queued.workflow_state).toBe("waiting_slot");
    expect(queued.current_stage_id).toBe(desk.store.workflow.listTaskStages(taskId)[1]!.id);
    expect(session.creates).toHaveLength(2);

    const blockerTask = desk.store.tasks.getTask(blockerId)!;
    const closed = await send(desk, auth, "POST", `/api/tasks/${blockerId}/close`, {
      reason: "释放槽位", expectedRunId: blockerTask.current_run_id,
    });
    expect(closed.status).toBe(200);
    await expect.poll(() => desk.store.tasks.getTask(taskId)?.workflow_state, { timeout: 2000 }).toBe("running");
    expect(session.creates).toHaveLength(3);
  });

  it("keeps the delivered dispatch stage read-only when the routed template migrates later", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "迁移流程", [
      { position: 0, name: "实现", kind: "agent", modelCandidates: [MODEL] },
      { position: 1, name: "审查", kind: "agent", modelCandidates: [MODEL], defaultRejectPosition: 0 },
    ]);
    const project = await createProject(desk, auth, "迁移项目", { defaultConnectionId: host, defaultCwd: "/work/app", defaultTemplateId: template.id });
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "迁移任务", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    await callMcp(desk, token, "dispatch_task", { action: "route_project_template", projectId: project.id, reason: "route before migration" });

    const updated = await send(desk, auth, "PATCH", `/api/templates/${template.id}`, {
      name: "迁移流程 v2",
      stages: [
        { id: template.stages[0]!.id, position: 0, name: "实现 v2", kind: "agent", modelCandidates: [MODEL] },
        { id: template.stages[1]!.id, position: 1, name: "审查", kind: "agent", modelCandidates: [MODEL], defaultRejectPosition: 0 },
        { position: 2, name: "任务分发", kind: "agent", allowAgentDispatch: true, modelCandidates: [MODEL] },
        { position: 3, name: "额外分发", kind: "agent", allowAgentDispatch: true, modelCandidates: [MODEL] },
        { position: 4, name: "收尾", kind: "agent", modelCandidates: [MODEL] },
      ],
    });
    expect(updated.status).toBe(200);
    const preview = await agent(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/template-migration/preview`);
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { canMigrate: boolean; planToken: string | null };
    expect(previewBody.canMigrate).toBe(true);
    expect(previewBody.planToken).toBeTruthy();
    const migrated = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/template-migration`, { planToken: previewBody.planToken });
    expect(migrated.status).toBe(200);
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages.map((stage) => stage.name)).toEqual(["任务分发", "实现 v2", "审查", "收尾"]);
    expect(stages.map((stage) => stage.position)).toEqual([0, 1, 2, 3]);
    expect(stages[0]).toMatchObject({ name: "任务分发", status: "delivered", allow_agent_dispatch: 1 });
    expect(stages[1]!.name).toBe("实现 v2");
    expect(stages[1]!.source_stage_id).toBe(template.stages[0]!.id);
    expect(stages[2]).toMatchObject({ name: "审查", default_reject_position: 1, allow_agent_dispatch: 0 });
    expect(stages[3]).toMatchObject({ name: "收尾", allow_agent_dispatch: 0 });
    expect(stages.every((stage) => stage.position === 0 || stage.allow_agent_dispatch === 0)).toBe(true);
  });

  it("rejects dispatch tools outside dispatch stages and allows admin expectedRunId path", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "普通流程", [{ position: 0, name: "实现", kind: "agent", modelCandidates: [MODEL] }]);
    const admin = await adminToken(desk, auth);
    const plainProject = await createProject(desk, auth, "普通项目", { defaultConnectionId: host, defaultCwd: "/work/app" });
    const plain = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "普通任务", projectId: plainProject.id, templateId: template.id, autoStart: true });
    expect(plain.status).toBe(201);
    const plainBody = await plain.json() as { task: { id: string }; started: boolean };
    expect(plainBody.started).toBe(true);
    const plainId = plainBody.task.id;
    const plainToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const plainTools = (await listTools(desk, plainToken)).map((tool) => tool.name);
    expect(plainTools).not.toContain("dispatch_task");
    const runSettings = await agent(desk, plainToken, "GET", "/api/agent/v1/settings/dispatch");
    expect(runSettings.status).toBe(403);
    const runConfigTool = await callMcpRaw(desk, plainToken, "get_dispatch_config", {});
    expect(runConfigTool.isError).toBe(true);
    expect(JSON.parse(runConfigTool.content[0].text)).toMatchObject({ status: 403, code: "forbidden" });
    const denied = await callMcpRaw(desk, plainToken, "dispatch_task", { action: "complete", reason: "x", summary: "y" });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content[0].text)).toMatchObject({ status: 403, code: "dispatch_disabled" });
    const adminDenied = await callMcpRaw(desk, admin, "get_dispatch_context", { taskId: plainId });
    expect(adminDenied.isError).toBe(true);
    expect(JSON.parse(adminDenied.content[0].text)).toMatchObject({ status: 403, code: "dispatch_disabled" });
    const restDenied = await agent(desk, plainToken, "GET", `/api/agent/v1/tasks/${plainId}/dispatch/context`);
    expect(restDenied.status).toBe(403);
    expect((await restDenied.json() as { error: { code: string } }).error.code).toBe("dispatch_disabled");

    desk.store.db.prepare("UPDATE connections SET inject_folio_mcp = 0 WHERE id = ?").run(host);
    const dispatchTask = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "管理分发", autoStart: true });
    const dispatchId = ((await dispatchTask.json()) as { task: { id: string } }).task.id;
    const runId = desk.store.tasks.getTask(dispatchId)!.current_run_id!;
    if (plainToken) {
      const crossTask = await callMcpRaw(desk, plainToken, "get_task_context", { taskId: dispatchId });
      expect(crossTask.isError).toBe(true);
      expect(JSON.parse(crossTask.content[0].text)).toMatchObject({ status: 403, code: "forbidden" });
    }
    const adminContext = await callMcp(desk, admin, "get_task_context", { taskId: dispatchId, mode: "stage" });
    expect(adminContext.currentStage).toMatchObject({ allowAgentDispatch: true });
    const dispatchAction = adminContext.rules?.availableActions?.find((action) => action.tool === "dispatch_task");
    expect(dispatchAction?.required).toMatchObject({ taskId: dispatchId, expectedRunId: runId });
    const adminDeliver = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${dispatchId}/deliver`, { summary: "bypass" });
    expect(adminDeliver.status).toBe(409);
    expect((await adminDeliver.json() as { error: { code: string } }).error.code).toBe("dispatch_required");
    const missingExpected = await callMcpRaw(desk, admin, "dispatch_task", { taskId: dispatchId, action: "complete", reason: "x", summary: "y" });
    expect(missingExpected.isError).toBe(true);
    expect(JSON.parse(missingExpected.content[0].text)).toMatchObject({ status: 400, code: "expected_run_required" });
    const stale = await callMcpRaw(desk, admin, "dispatch_task", { taskId: dispatchId, expectedRunId: "run_stale", action: "complete", reason: "x", summary: "y" });
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content[0].text)).toMatchObject({ status: 409, code: "stale_run" });
    const adminDispatchContext = await callMcp(desk, admin, "get_dispatch_context", { taskId: dispatchId });
    expect(adminDispatchContext.projects).toBeTruthy();
    const completed = await callMcp(desk, admin, "dispatch_task", {
      taskId: dispatchId, expectedRunId: runId, action: "complete", reason: "admin path", summary: "管理令牌完成的答复",
    });
    expect(completed).toMatchObject({ action: "complete" });
    expect(desk.store.tasks.getTask(dispatchId)?.status).toBe("done");
  });
  it("freezes worktree_frozen when keepBoundWorkflow moves a bound dispatch task without env backfill", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const dispatchTemplate = await createTemplate(desk, auth, host, "目标流程", [{ position: 0, name: "实现", kind: "agent", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] }]);
    const target = await createProject(desk, auth, "无默认项目", {});
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      title: "冻结迁移", autoStart: true, worktreeEnabled: false,
    });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const before = desk.store.tasks.getTask(taskId)!;
    expect(before.worktree_enabled).toBe(0);
    expect(before.worktree_frozen).toBe(0);
    expect(before.worktree_base).toBeNull();
    const moved = await agent(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}`, {
      projectId: target.id, keepBoundWorkflow: true,
    });
    expect(moved.status).toBe(200);
    const afterMove = desk.store.tasks.getTask(taskId)!;
    expect(afterMove.project_id).toBe(target.id);
    expect(afterMove.worktree_frozen).toBe(1);
    expect(afterMove.worktree_enabled).toBe(0);
    const projectUpdate = await send(desk, auth, "PATCH", `/api/projects/${target.id}`, { worktreeBase: "later-base" });
    expect(projectUpdate.status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const routed = await callMcp(desk, token, "dispatch_task", {
      action: "route_project_template", projectId: target.id, templateId: dispatchTemplate.id, reason: "same project route",
    });
    expect(routed).toMatchObject({ action: "route_project_template" });
    const afterRoute = desk.store.tasks.getTask(taskId)!;
    expect(afterRoute.worktree_frozen).toBe(1);
    expect(afterRoute.worktree_base).toBeNull();
    expect(afterRoute.worktree_enabled).toBe(0);
  });

  it("rejects permission flags on non-agent dispatch stages and setup-proposal templates", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const badTemplate = await send(desk, auth, "POST", "/api/templates", {
      name: "非法分发", catalogConnectionId: host,
      stages: [{ name: "人工", kind: "human_only", position: 0, allowAgentDispatch: true }],
    });
    expect(badTemplate.status).toBe(400);
    expect((await badTemplate.json() as { error: { code: string } }).error.code).toBe("bad_field");
    let setupError: unknown;
    try {
      parseStages([{ name: "分发", kind: "agent", position: 0, allowAgentDispatch: true }], { forbidSetupSubmitKey: "setup.workflow_submit_forbidden" });
    } catch (error) {
      setupError = error;
    }
    expect(setupError).toMatchObject({ status: 400, code: "bad_field", errorKey: "setup.workflow_dispatch_forbidden" });
  });

  it("shifts reject targets across multi-stage run_direct and keeps each stage lightweight", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "多阶段直跑", autoStart: true });
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const result = await callMcp(desk, token, "dispatch_task", {
      action: "run_direct", reason: "two light stages",
      stages: [
        { name: "第一步", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL] },
        { name: "第二步", connectionId: host, cwd: "/work/app", modelCandidates: [MODEL], defaultRejectPosition: 0 },
      ],
    });
    expect(result).toMatchObject({ action: "run_direct", projectId: DEFAULT_PROJECT_ID });
    await desk.bridge.drain();
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages.map((stage) => stage.position)).toEqual([0, 1, 2]);
    expect(stages[2]).toMatchObject({ name: "第二步", default_reject_position: 1, allow_agent_dispatch: 0, status: "pending" });
    expect(stages[1]).toMatchObject({ name: "第一步", status: "active", allow_agent_dispatch: 0 });
  });

  it("keeps explicit template starts and default-project default templates on the existing path, and blocks dispatch permission spread", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const template = await createTemplate(desk, auth, host, "默认模板流程", [
      { position: 0, name: "模板阶段", kind: "agent", allowAgentEditFutureStages: true, modelCandidates: [MODEL] },
      { position: 1, name: "后续阶段", kind: "agent", modelCandidates: [MODEL] },
    ]);
    const patchedProject = await send(desk, auth, "PATCH", "/api/projects/prj_folio_task", {
      defaultConnectionId: host, defaultCwd: "/work/app", defaultTemplateId: template.id,
    });
    expect(patchedProject.status).toBe(200);
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "默认模板优先", autoStart: true });
    expect(created.status).toBe(201);
    const body = await created.json() as { task: { id: string; projectId: string }; started: boolean };
    expect(body.started).toBe(true);
    expect(body.task.projectId).toBe(DEFAULT_PROJECT_ID);
    const task = desk.store.tasks.getTask(body.task.id)!;
    expect(task.worktree_frozen).toBe(1);
    expect(task.template_id).toBe(template.id);
    const stages = desk.store.workflow.listTaskStages(body.task.id);
    expect(stages.map((stage) => stage.name)).toEqual(["模板阶段", "后续阶段"]);
    expect(stages[0]?.allow_agent_dispatch).toBe(0);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const currentRunId = task.current_run_id!;

    const insertSpread = await callMcpRaw(desk, token, "patch_task_workflow", {
      ops: [{ op: "insert_stage", at: 1, stage: { name: "越权分发", kind: "agent", allowAgentDispatch: true } }],
      reason: "spread", expectedStageId: stages[0]!.id, expectedRunId: currentRunId,
    });
    expect(insertSpread.isError).toBe(true);
    expect(JSON.parse(insertSpread.content[0].text)).toMatchObject({ status: 403, code: "future_permission_spread" });
    const updateSpread = await callMcpRaw(desk, token, "patch_task_workflow", {
      ops: [{ op: "update_stage", stageId: stages[1]!.id, fields: { allowAgentDispatch: true } }],
      reason: "spread", expectedStageId: stages[0]!.id, expectedRunId: currentRunId,
    });
    expect(updateSpread.isError).toBe(true);
    expect(JSON.parse(updateSpread.content[0].text)).toMatchObject({ status: 403, code: "future_permission_spread" });
    expect(desk.store.workflow.listTaskStages(body.task.id).every((stage) => stage.allow_agent_dispatch === 0)).toBe(true);
  });
});

type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: { cookie: string; csrf: string } };

async function setupDesk(): Promise<Desk> {
  const session = new FakeSession();
  session.catalog = {
    providers: [{ id: "omp", label: "Omp", enabled: true, status: "ok", modes: [], models: [{ id: "test-model", label: "Test" }] }],
    workspaces: [],
    projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
  };
  const desk = await boot({ session });
  const auth = await login(desk.app, desk.passphrase);
  return { ...desk, auth };
}

async function watchHost(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

async function createTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  host: string,
  name: string,
  stages: Array<Record<string, unknown>>,
): Promise<{ id: string; stages: Array<{ id: string }> }> {
  const response = await send(desk, auth, "POST", "/api/templates", { name, catalogConnectionId: host, stages });
  expect(response.status).toBe(201);
  const body = await response.json() as { template: { id: string; stages: Array<{ id: string }> } };
  return body.template;
}

async function createProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
  extra: Record<string, unknown>,
): Promise<{ id: string }> {
  const response = await send(desk, auth, "POST", "/api/projects", { name, ...extra });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project;
}

function send(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

type ListedTool = { name: string; inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[]; oneOf?: unknown; anyOf?: unknown } };

async function listTools(desk: OpenedFolio, token: string): Promise<ListedTool[]> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const body = await response.json() as { result?: { tools?: ListedTool[] } };
  return body.result?.tools ?? [];
}

type McpResult = {
  version?: number;
  enabled?: boolean;
  currentStage?: Record<string, unknown>;
  rules?: { canDispatch?: boolean; dispatchGuidance?: string; availableActions?: Array<{ tool: string; required?: Record<string, unknown> }> };
  projects?: unknown;
  connections?: unknown;
  templates?: unknown;
  action?: string;
  closed?: boolean;
  tasks?: Array<{ id: string; projectId: string; started: boolean; startError?: string }>;
};

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<McpResult> {
  const result = await callMcpRaw(desk, token, name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
  return JSON.parse(result.content[0]?.text ?? "null") as McpResult;
}

async function callMcpRaw(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: withStoredMcpVersion(desk.store, name, args) } }),
  });
  const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return body.result;
}