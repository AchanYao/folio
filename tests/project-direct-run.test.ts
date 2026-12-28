import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login, withStoredMcpVersion, withStoredVersion } from "./helpers.js";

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
const MODEL_TWO = { provider: "omp/backup-model", modeId: "m", thinkingOptionId: "high" };

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: Auth };

describe("project direct run", () => {
  it("adds project direct-run columns idempotently with empty defaults", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-direct-migrate-"));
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
      `);
      raw.close();
      const store = new FolioStore(file);
      try {
        expect(store.tasks.getProject("prj_old")).toMatchObject({ default_model_candidates_json: "[]", default_prompt_template: "" });
      } finally {
        store.close();
      }
      const reopened = new FolioStore(file);
      try {
        expect(reopened.tasks.getProject("prj_old")).toMatchObject({ default_model_candidates_json: "[]", default_prompt_template: "" });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists and validates project default models and prompt through REST and MCP", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const created = await send(desk, auth, "POST", "/api/projects", {
      name: "直跑项目",
      defaultModelCandidates: [MODEL, MODEL_TWO],
      defaultPromptTemplate: "先看日志再改。",
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { project: { id: string; defaultModelCandidates: unknown; defaultPromptTemplate: string } };
    expect(body.project.defaultModelCandidates).toEqual([MODEL, MODEL_TWO]);
    expect(body.project.defaultPromptTemplate).toBe("先看日志再改。");

    const id = body.project.id;
    const preserved = await send(desk, auth, "PATCH", `/api/projects/${id}`, { summary: "只改简介" });
    expect(preserved.status).toBe(200);
    expect(await preserved.json()).toMatchObject({
      project: { defaultModelCandidates: [MODEL, MODEL_TWO], defaultPromptTemplate: "先看日志再改。" },
    });

    const cleared = await send(desk, auth, "PATCH", `/api/projects/${id}`, { defaultModelCandidates: [], defaultPromptTemplate: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ project: { defaultModelCandidates: [], defaultPromptTemplate: "" } });

    for (const invalid of [
      { defaultModelCandidates: "omp/test" },
      { defaultModelCandidates: [{ provider: "no-slash" }] },
      { defaultModelCandidates: [MODEL, MODEL] },
      { defaultModelCandidates: Array.from({ length: 17 }, (_, index) => ({ provider: `omp/m${index}` })) },
      { defaultPromptTemplate: 42 },
      { defaultPromptTemplate: "x".repeat(20001) },
    ]) {
      const bad = await send(desk, auth, "PATCH", `/api/projects/${id}`, invalid);
      expect(bad.status, JSON.stringify(invalid).slice(0, 80)).toBe(400);
      expect((await bad.json() as { error: { code: string } }).error.code).toBe("bad_field");
    }

    const admin = await adminToken(desk, auth);
    const viaMcp = await callMcp(desk, admin, "update_project", {
      projectId: id,
      defaultModelCandidates: [MODEL_TWO],
      defaultPromptTemplate: "MCP prompt",
    });
    expect(viaMcp.project).toMatchObject({
      defaultModelCandidates: [MODEL_TWO],
      defaultPromptTemplate: "MCP prompt",
    });
    const createdMcp = await callMcp(desk, admin, "create_project", {
      name: "MCP 直跑",
      defaultModelCandidates: [MODEL],
      defaultPromptTemplate: "hello",
    });
    expect(createdMcp.project).toMatchObject({ defaultModelCandidates: [MODEL], defaultPromptTemplate: "hello" });
  });

  it("starts a template-less task directly, freezes the environment, and completes on delivery", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "日常事项", {
      defaultConnectionId: host,
      defaultCwd: "  /work/daily  ",
      defaultModelCandidates: [MODEL, MODEL_TWO],
      defaultPromptTemplate: "按项目默认指令执行。",
      worktreeEnabled: false,
    });

    const created = await send(desk, auth, "POST", "/api/tasks", { projectId: project.id, title: "整理报告" });
    expect(created.status).toBe(201);
    const taskId = (await created.json() as { task: { id: string } }).task.id;
    const started = await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    expect(started.status).toBe(200);
    const task = desk.store.tasks.getTask(taskId)!;
    expect(task.template_id).toBeNull();
    expect(task.workflow_state).not.toBe("idle");
    const stages = desk.store.workflow.listTaskStages(taskId);
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({
      position: 0,
      name: "执行",
      kind: "agent",
      auto_advance: 1,
      connection_id: host,
      cwd: "/work/daily",
      provider: MODEL.provider,
      mode_id: null,
      thinking_option_id: null,
      prompt_template: "按项目默认指令执行。",
      isolate_workspace: 0,
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
      allow_agent_dispatch: 0,
    });
    expect(JSON.parse(stages[0]!.model_candidates_json)).toEqual([MODEL, MODEL_TWO]);

    const run = desk.store.runs.getStageRun(task.current_run_id!);
    const token = bindRunToken(desk.store, run!.id);
    const delivered = await callMcpRaw(desk, token, "deliver_stage", { summary: "整理完成" });
    expect(delivered.isError).toBeUndefined();
    const done = desk.store.tasks.getTask(taskId)!;
    expect(done.status).toBe("done");
    expect(done.workflow_state).toBe("completed");
    expect(done.template_id).toBeNull();
  });

  it("agent create_task autoStart uses the direct-run path and respects worktree isolation", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "调研", {
      defaultConnectionId: host,
      defaultCwd: "/work/research",
      defaultModelCandidates: [MODEL],
      worktreeEnabled: true,
    });
    const admin = await adminToken(desk, auth);
    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "调研问题",
      autoStart: true,
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { task: { id: string; templateId: string | null }; started: boolean };
    expect(body.started).toBe(true);
    expect(body.task.templateId).toBeNull();
    const stages = desk.store.workflow.listTaskStages(body.task.id);
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({ name: "执行", isolate_workspace: 1, prompt_template: "" });

    const off = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "不隔离",
      worktreeEnabled: false,
      autoStart: true,
    });
    expect(off.status).toBe(201);
    const offBody = await off.json() as { task: { id: string } };
    expect(desk.store.workflow.listTaskStages(offBody.task.id)[0]).toMatchObject({ isolate_workspace: 0 });
    expect(desk.store.tasks.getTask(offBody.task.id)).toMatchObject({ worktree_enabled: 0, worktree_frozen: 1 });
  });

  it("reports missing project environment as stage_env_missing and keeps no_template for unconfigured projects", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const missingCwd = await createProject(desk, auth, "缺目录", {
      defaultConnectionId: host,
      defaultCwd: "",
      defaultModelCandidates: [MODEL],
    });
    const cwdTask = await send(desk, auth, "POST", "/api/tasks", { projectId: missingCwd.id, title: "缺目录任务" });
    const cwdTaskId = (await cwdTask.json() as { task: { id: string } }).task.id;
    const cwdError = await send(desk, auth, "POST", `/api/tasks/${cwdTaskId}/start`, {});
    expect(cwdError.status).toBe(400);
    const cwdBody = await cwdError.json() as { error: { code: string; message: string; hint?: string } };
    expect(cwdBody.error.code).toBe("stage_env_missing");
    expect(cwdBody.error.hint ?? "").toContain("cwd");
    expect(cwdBody.error.message).toContain("缺工作目录");
    expect(cwdBody.error.message).not.toContain("没有可用流程模板");
    expect(desk.store.workflow.taskHasStages(cwdTaskId)).toBe(false);
    expect(desk.store.runs.listStageRuns(cwdTaskId)).toEqual([]);
    expect(desk.store.tasks.getTask(cwdTaskId)?.workflow_state).toBe("idle");
    const admin = await adminToken(desk, auth);
    const cwdAuto = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: missingCwd.id,
      title: "缺目录自动启动",
      autoStart: true,
    });
    expect(cwdAuto.status).toBe(201);
    const cwdAutoBody = await cwdAuto.json() as { task: { id: string; workflowState: string }; started: boolean; startError?: string };
    expect(cwdAutoBody.started).toBe(false);
    expect(cwdAutoBody.startError ?? "").toContain("cwd");
    expect(cwdAutoBody.startError ?? "").toMatch(/缺工作目录|Missing working directory/);
    expect(cwdAutoBody.task.workflowState).toBe("idle");
    expect(desk.store.workflow.taskHasStages(cwdAutoBody.task.id)).toBe(false);

    const missingConnection = await createProject(desk, auth, "缺连接", {
      defaultCwd: "/work/app",
      defaultModelCandidates: [MODEL],
    });
    const connTask = await send(desk, auth, "POST", "/api/tasks", { projectId: missingConnection.id, title: "缺连接任务" });
    const connTaskId = (await connTask.json() as { task: { id: string } }).task.id;
    const connError = await send(desk, auth, "POST", `/api/tasks/${connTaskId}/start`, {});
    expect(connError.status).toBe(400);
    expect(await connError.json()).toMatchObject({ error: { code: "stage_env_missing" } });

    const unconfigured = await createProject(desk, auth, "全空", {});
    const noneTask = await send(desk, auth, "POST", "/api/tasks", { projectId: unconfigured.id, title: "无模板" });
    const noneTaskId = (await noneTask.json() as { task: { id: string } }).task.id;
    const noneError = await send(desk, auth, "POST", `/api/tasks/${noneTaskId}/start`, {});
    expect(noneError.status).toBe(400);
    expect((await noneError.json() as { error: { code: string } }).error.code).toBe("no_template");

    const auto = await agent(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId: unconfigured.id,
      title: "无模板自动",
      autoStart: true,
    });
    expect(await auto.json()).toMatchObject({ started: false });
  });

  it("auto-resolves models from Paseo agentProfiles, then catalog default with highest thinking, and fails cleanly offline", async () => {
    const session = new FakeSession();
    const catalog = {
      providers: [{
        id: "omp", label: "Omp", enabled: true, status: "ok",
        modes: [{ id: "safe", label: "Safe", isUnattended: false }, { id: "yolo", label: "YOLO", isUnattended: true }],
        models: [
          { id: "backup", label: "Backup", thinkingOptions: [{ id: "low", label: "Low" }, { id: "max", label: "Max" }, { id: "high", label: "High" }] },
          { id: "primary", label: "Primary", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
        ],
      }],
      profiles: [
        { id: "p_daily", name: "日常", provider: "omp", model: "backup", modeId: null, thinkingOptionId: null },
        { id: "p_default", name: "Default", provider: "omp", model: "primary", modeId: "safe", thinkingOptionId: null },
      ],
      workspaces: [],
      projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
    };
    session.catalog = catalog;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth);
    const autoProject = await createProject(desk, auth, "自动选模", {
      defaultConnectionId: host,
      defaultCwd: "/work/auto",
      worktreeEnabled: false,
    });
    const created = await send(desk, auth, "POST", "/api/tasks", { projectId: autoProject.id, title: "自动模型" });
    const taskId = (await created.json() as { task: { id: string } }).task.id;
    const started = await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    expect(started.status).toBe(200);
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const expected = [
      { provider: "omp/primary", modeId: "safe", thinkingOptionId: "high" },
      { provider: "omp/backup", modeId: "yolo", thinkingOptionId: "max" },
    ];
    expect(stage).toMatchObject({ name: "执行", provider: "omp/primary", mode_id: "safe", thinking_option_id: "high", prompt_template: "" });
    expect(JSON.parse(stage.model_candidates_json)).toEqual(expected);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!);
    const delivered = await callMcpRaw(desk, bindRunToken(desk.store, run!.id), "deliver_stage", { summary: "完成" });
    expect(delivered.isError).toBeUndefined();
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({ status: "done", workflow_state: "completed" });

    // Offline host with no cached models: stage_env_missing model, no partial stage.
    const offlineSession = new FakeSession();
    offlineSession.catalog = { providers: [], workspaces: [], projects: [] };
    const offlineDesk = await boot({ session: offlineSession });
    opened.push(offlineDesk);
    const offlineAuth = await login(offlineDesk.app, offlineDesk.passphrase);
    const offlineHost = await watchHost(offlineDesk, offlineAuth);
    const offlineProject = await createProject(offlineDesk, offlineAuth, "离线直跑", {
      defaultConnectionId: offlineHost,
      defaultCwd: "/work/offline",
    });
    const offlineTask = await send(offlineDesk, offlineAuth, "POST", "/api/tasks", { projectId: offlineProject.id, title: "离线" });
    const offlineTaskId = (await offlineTask.json() as { task: { id: string } }).task.id;
    const failed = await send(offlineDesk, offlineAuth, "POST", `/api/tasks/${offlineTaskId}/start`, {});
    expect(failed.status).toBe(400);
    const failedBody = await failed.json() as { error: { code: string; hint?: string } };
    expect(failedBody.error.code).toBe("stage_env_missing");
    expect(failedBody.error.hint ?? "").toContain("model");
    expect(offlineDesk.store.workflow.taskHasStages(offlineTaskId)).toBe(false);
    expect(offlineDesk.store.runs.listStageRuns(offlineTaskId)).toEqual([]);

    // Catalog fallback without profiles picks the default model, unattended mode and highest thinking.
    offlineSession.catalog = {
      providers: [{
        id: "omp", label: "Omp", enabled: true, status: "ok",
        modes: [{ id: "agent", label: "Agent" }, { id: "unattended", label: "Unattended", isUnattended: true }],
        models: [
          { id: "first", label: "First", thinkingOptions: [{ id: "medium", label: "Medium" }, { id: "xhigh", label: "XHigh" }] },
          { id: "fallback-default", label: "Default", isDefault: true, thinkingOptions: [{ id: "minimal", label: "Minimal" }, { id: "persistent", label: "Persistent" }] },
        ],
      }],
      workspaces: [],
      projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
    };
    const retried = await send(offlineDesk, offlineAuth, "POST", `/api/tasks/${offlineTaskId}/start`, {});
    expect(retried.status).toBe(200);
    const fallbackStage = offlineDesk.store.workflow.listTaskStages(offlineTaskId)[0]!;
    expect(fallbackStage).toMatchObject({ provider: "omp/fallback-default", mode_id: "unattended", thinking_option_id: "persistent" });
    expect(JSON.parse(fallbackStage.model_candidates_json)).toEqual([
      { provider: "omp/fallback-default", modeId: "unattended", thinkingOptionId: "persistent" },
    ]);
  });

  it("keeps template precedence and never downgrades missing templates or stage patches to direct run", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const admin = await adminToken(desk, auth);
    const template = await createTemplate(desk, auth, host, "工程模板", [
      { position: 0, name: "实现", kind: "agent", modelCandidates: [MODEL] },
      { position: 1, name: "审查", kind: "human_only" },
    ]);
    const project = await createProject(desk, auth, "双配项目", {
      defaultConnectionId: host,
      defaultCwd: "/work/app",
      defaultModelCandidates: [MODEL],
      defaultTemplateId: template.id,
    });
    const auto = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { projectId: project.id, title: "走模板", autoStart: true });
    const autoBody = await auto.json() as { task: { id: string; templateId: string | null }; started: boolean };
    expect(autoBody.started).toBe(true);
    expect(autoBody.task.templateId).toBe(template.id);
    expect(desk.store.workflow.listTaskStages(autoBody.task.id).map((stage) => stage.name)).toEqual(["实现", "审查"]);

    const direct = await createProject(desk, auth, "无模板含环境", {
      defaultConnectionId: host,
      defaultCwd: "/work/app",
      defaultModelCandidates: [MODEL],
    });
    const created = await send(desk, auth, "POST", "/api/tasks", { projectId: direct.id, title: "显式模板" });
    const taskId = (await created.json() as { task: { id: string } }).task.id;
    const explicit = await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, { templateId: template.id });
    expect(explicit.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)?.template_id).toBe(template.id);
    expect(desk.store.workflow.listTaskStages(taskId).map((stage) => stage.name)).toEqual(["实现", "审查"]);

    const badPref = await send(desk, auth, "POST", "/api/tasks", { projectId: direct.id, title: "已删模板" });
    const badPrefId = (await badPref.json() as { task: { id: string } }).task.id;
    desk.store.tasks.updateTask(badPrefId, { template_id: "tpl_gone", updated_at: new Date().toISOString() });
    const badStart = await send(desk, auth, "POST", `/api/tasks/${badPrefId}/start`, {});
    expect(badStart.status).toBe(400);
    expect((await badStart.json() as { error: { code: string } }).error.code).toBe("bad_template");

    const patchTask = await send(desk, auth, "POST", "/api/tasks", { projectId: direct.id, title: "补丁无模板" });
    const patchTaskId = (await patchTask.json() as { task: { id: string } }).task.id;
    const patchStart = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${patchTaskId}/start`, {
      stagePatches: [{ op: "update_stage", stageId: "wst_1", fields: { name: "改名" } }],
    });
    expect(patchStart.status).toBe(400);
    expect((await patchStart.json() as { error: { code: string } }).error.code).toBe("no_template");

    const custom = await send(desk, auth, "POST", "/api/tasks", { projectId: direct.id, title: "自定义阶段" });
    const customId = (await custom.json() as { task: { id: string } }).task.id;
    const customStart = await agent(desk, admin, "POST", `/api/agent/v1/tasks/${customId}/start`, {
      stages: [{ name: "自定义", kind: "human_only", position: 0 }],
    });
    expect(customStart.status).toBe(200);
    expect(desk.store.workflow.listTaskStages(customId).map((stage) => stage.name)).toEqual(["自定义"]);
  });

  it("defaults to dispatch while enabled and direct-runs the default project once dispatch is off", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const host = await watchHost(desk, auth);
    const patched = await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: host,
      defaultCwd: "/work/default",
      defaultModelCandidates: [MODEL],
      worktreeEnabled: false,
    });
    expect(patched.status).toBe(200);
    const admin = await adminToken(desk, auth);
    const dispatched = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "分发优先", autoStart: true });
    expect(dispatched.status).toBe(201);
    const dispatchedBody = await dispatched.json() as { task: { id: string }; started: boolean };
    expect(dispatchedBody.started).toBe(true);
    const dispatchStages = desk.store.workflow.listTaskStages(dispatchedBody.task.id);
    expect(dispatchStages).toHaveLength(1);
    expect(dispatchStages[0]).toMatchObject({ name: "任务分发", allow_agent_dispatch: 1 });

    const disabled = await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: 0, enabled: false });
    expect(disabled.status).toBe(200);
    const direct = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "默认项目直跑", autoStart: true });
    expect(direct.status).toBe(201);
    const directBody = await direct.json() as { task: { id: string; templateId: string | null }; started: boolean };
    expect(directBody.started).toBe(true);
    expect(directBody.task.templateId).toBeNull();
    expect(desk.store.workflow.listTaskStages(directBody.task.id)).toEqual([
      expect.objectContaining({ name: "执行", allow_agent_dispatch: 0, cwd: "/work/default", isolate_workspace: 0 }),
    ]);
  });

  it("auto-starts external events for a direct-run project and predicts it in dry runs", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    session.holdWaits = true;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "事件直跑", {
      defaultConnectionId: host,
      defaultCwd: "/work/events",
      defaultModelCandidates: [MODEL],
    });
    const input = {
      sourceType: "generic",
      externalKey: "direct-event-1",
      eventType: "issue.opened",
      title: "外部直跑任务",
      projectId: project.id,
      autoStart: true,
    };
    const dry = await send(desk, auth, "POST", "/api/events/dry-run", input);
    expect(dry.status).toBe(200);
    const prediction = await dry.json() as { autoStart: string; summaryText: string };
    expect(prediction.autoStart).toBe("start");
    expect(prediction.summaryText).toContain("无模板直接执行");

    const ingested = await send(desk, auth, "POST", "/api/events/ingest", input);
    expect(ingested.status).toBe(200);
    const body = await ingested.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(body.event.startStatus).toBe("launching");
    await desk.bridge.drain();
    expect(desk.store.events.getExternalEvent(body.event.id)?.start_status).toBe("started");
    expect(desk.store.workflow.listTaskStages(body.task.id)).toEqual([
      expect.objectContaining({ name: "执行", position: 0 }),
    ]);
    expect(desk.store.tasks.getTask(body.task.id)?.workflow_state).not.toBe("idle");
  });

  it("exposes direct-run fields in dispatch context and lets run_direct inherit project defaults", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    session.holdWaits = true;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "分发直跑", {
      defaultConnectionId: host,
      defaultCwd: "/work/dispatch-target",
      defaultModelCandidates: [MODEL, MODEL_TWO],
      defaultPromptTemplate: "简短指令",
    });
    const admin = await adminToken(desk, auth);

    const parent = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "派发到项目", autoStart: true });
    const parentId = (await parent.json() as { task: { id: string } }).task.id;
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const context = await callMcp(desk, token, "get_dispatch_context", {});
    expect(context.projects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: project.id,
        defaultModelCandidates: [MODEL, MODEL_TWO],
        hasDefaultPrompt: true,
        hasDirectRunEnv: true,
      }),
      expect.objectContaining({ id: DEFAULT_PROJECT_ID, hasDirectRunEnv: false, hasDefaultPrompt: false }),
    ]));
    expect(JSON.stringify(context)).not.toContain("简短指令");

    const result = await callMcp(desk, token, "dispatch_task", {
      action: "run_direct",
      projectId: project.id,
      reason: "no template needed",
      stages: [{ name: "执行", kind: "agent" }],
    });
    expect(result).toMatchObject({ action: "run_direct", projectId: project.id });
    const stages = desk.store.workflow.listTaskStages(parentId);
    const directStage = stages.find((stage) => stage.name === "执行")!;
    expect(directStage).toMatchObject({ provider: MODEL.provider });
    expect(JSON.parse(directStage.model_candidates_json)).toEqual([MODEL, MODEL_TWO]);
  });

  it("splits children into a direct-run project and spawns direct-run child tasks", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    session.holdWaits = true;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "子任务直跑", {
      defaultConnectionId: host,
      defaultCwd: "/work/child",
      defaultModelCandidates: [MODEL],
      worktreeEnabled: false,
    });
    const admin = await adminToken(desk, auth);

    expect((await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "拆单父任务", autoStart: true })).status).toBe(201);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const split = await callMcp(desk, token, "dispatch_task", {
      action: "split",
      reason: "two direct children",
      tasks: [
        { title: "直接子任务", projectId: project.id },
        { title: "显式阶段子任务", projectId: project.id, stages: [{ name: "显式", kind: "human_only" }] },
      ],
    });
    expect(split).toMatchObject({ action: "split", closed: true });
    const children = split.tasks as Array<{ id: string; started: boolean }>;
    expect(children.every((item) => item.started)).toBe(true);
    const directChild = desk.store.tasks.getTask(children[0]!.id)!;
    expect(directChild.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(directChild.id)).toEqual([
      expect.objectContaining({ name: "执行", allow_agent_dispatch: 0, connection_id: host, cwd: "/work/child" }),
    ]);

    const spawnParent = await send(desk, auth, "POST", "/api/tasks", { projectId: project.id, title: "创建子任务父任务" });
    const spawnParentId = (await spawnParent.json() as { task: { id: string } }).task.id;
    expect((await agent(desk, admin, "POST", `/api/agent/v1/tasks/${spawnParentId}/start`, {
      stages: [{ name: "派发", kind: "agent", modelCandidates: [MODEL], allowAgentSpawnTasks: true }],
    })).status).toBe(200);
    const spawnToken = bindRunToken(desk.store, desk.store.tasks.getTask(spawnParentId)!.current_run_id!);
    const spawned = await callMcp(desk, spawnToken, "spawn_child_tasks", {
      autoStart: true,
      tasks: [{ title: "直跑子任务", waitForCompletion: false }],
    });
    const taskIds = spawned.taskIds as unknown as string[];
    expect(taskIds).toHaveLength(1);
    expect(desk.store.tasks.getTask(taskIds[0]!)?.template_id).toBeNull();
    expect(desk.store.workflow.listTaskStages(taskIds[0]!)).toEqual([
      expect.objectContaining({ name: "执行", connection_id: host, cwd: "/work/child" }),
    ]);
  });

  it("auto-resolves profiles for events, run_direct, split, and spawned direct children without project models", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.catalog = {
      providers: [{
        id: "omp", label: "Omp", enabled: true, status: "ok",
        modes: [{ id: "agent", label: "Agent" }, { id: "yolo", label: "YOLO", isUnattended: true }],
        models: [{ id: "auto-model", label: "Auto", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
      }],
      profiles: [{ id: "p1", name: "Default", provider: "omp", model: "auto-model", modeId: null, thinkingOptionId: null }],
      workspaces: [],
      projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
    };
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "无显式模型", {
      defaultConnectionId: host,
      defaultCwd: "/work/auto-model",
      worktreeEnabled: false,
    });
    const expectedModel = { provider: "omp/auto-model", modeId: "yolo", thinkingOptionId: "high" };

    const event = await send(desk, auth, "POST", "/api/events/ingest", {
      sourceType: "generic", externalKey: "auto-event-1", eventType: "issue.opened",
      title: "自动模型事件", projectId: project.id, autoStart: true,
    });
    expect(event.status).toBe(200);
    const eventBody = await event.json() as { event: { id: string; startStatus: string }; task: { id: string } };
    expect(eventBody.event.startStatus).toBe("pending");
    await desk.bridge.drain();
    expect(desk.store.events.getExternalEvent(eventBody.event.id)?.start_status).toBe("started");
    expect(desk.store.workflow.listTaskStages(eventBody.task.id)).toEqual([
      expect.objectContaining({ name: "执行", provider: expectedModel.provider, mode_id: "yolo", thinking_option_id: "high" }),
    ]);

    const admin = await adminToken(desk, auth);
    const parent = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "自动模型分发", autoStart: true });
    const parentId = (await parent.json() as { task: { id: string } }).task.id;
    await desk.bridge.drain();
    const token = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const direct = await callMcp(desk, token, "dispatch_task", {
      action: "run_direct", projectId: project.id, reason: "auto model",
      stages: [{ name: "执行", kind: "agent" }],
    });
    expect(direct).toMatchObject({ action: "run_direct", projectId: project.id });
    await desk.bridge.drain();
    const directStage = desk.store.workflow.listTaskStages(parentId).find((stage) => stage.name === "执行")!;
    expect(directStage).toMatchObject({ provider: expectedModel.provider, mode_id: "yolo", thinking_option_id: "high" });
    expect(JSON.parse(directStage.model_candidates_json)).toEqual([expectedModel]);

    const splitParent = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "自动模型拆单", autoStart: true });
    expect(splitParent.status).toBe(201);
    await desk.bridge.drain();
    const splitToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    const split = await callMcp(desk, splitToken, "dispatch_task", {
      action: "split", reason: "auto split children",
      tasks: [
        { title: "自动子任务一", projectId: project.id },
        { title: "自动子任务二", projectId: project.id },
      ],
    });
    const children = split.tasks as Array<{ id: string; started: boolean }>;
    expect(children.every((item) => item.started)).toBe(true);
    expect(desk.store.workflow.listTaskStages(children[0]!.id)).toEqual([
      expect.objectContaining({ name: "执行", provider: expectedModel.provider, mode_id: "yolo", thinking_option_id: "high" }),
    ]);

    const spawnParent = await send(desk, auth, "POST", "/api/tasks", { projectId: project.id, title: "自动模型子任务父" });
    const spawnParentId = (await spawnParent.json() as { task: { id: string } }).task.id;
    expect((await agent(desk, admin, "POST", `/api/agent/v1/tasks/${spawnParentId}/start`, {
      stages: [{ name: "派发", kind: "agent", modelCandidates: [MODEL], allowAgentSpawnTasks: true }],
    })).status).toBe(200);
    const spawnToken = bindRunToken(desk.store, desk.store.tasks.getTask(spawnParentId)!.current_run_id!);
    desk.store.connections.clearModelCatalog(host);
    const probes = session.catalogCalls;
    const spawned = await callMcp(desk, spawnToken, "spawn_child_tasks", {
      autoStart: true,
      tasks: ["一", "二", "三"].map((suffix) => ({ title: `自动模型子任务${suffix}`, waitForCompletion: false })),
    });
    const taskIds = spawned.taskIds as string[];
    expect(taskIds).toHaveLength(3);
    expect(session.catalogCalls - probes).toBe(1);
    for (const id of taskIds) {
      expect(desk.store.workflow.listTaskStages(id)).toEqual([
        expect.objectContaining({ name: "执行", provider: expectedModel.provider, mode_id: "yolo", thinking_option_id: "high" }),
      ]);
    }
  });

  it("caches a probed-empty profiles sidecar so repeated direct-run starts do not re-fetch the catalog", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const host = await watchHost(desk, auth);
    const project = await createProject(desk, auth, "无 profiles 宿主机", {
      defaultConnectionId: host,
      defaultCwd: "/work/no-profiles",
      worktreeEnabled: false,
    });
    expect(session.catalogCalls).toBe(0);
    for (const title of ["第一次直跑", "第二次直跑"]) {
      const created = await send(desk, auth, "POST", "/api/tasks", { projectId: project.id, title });
      const taskId = (await created.json() as { task: { id: string } }).task.id;
      expect((await send(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      expect(desk.store.workflow.listTaskStages(taskId)[0]).toMatchObject({ name: "执行", provider: "omp/test-model" });
    }
    expect(session.catalogCalls).toBe(1);
    expect(desk.store.connections.getModelCatalog(host)?.profiles).toEqual([]);
  });
});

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

async function watchHost(desk: OpenedFolio, auth: Auth): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function adminToken(desk: OpenedFolio, auth: Auth): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

async function createTemplate(
  desk: OpenedFolio,
  auth: Auth,
  host: string,
  name: string,
  stages: Array<Record<string, unknown>>,
): Promise<{ id: string }> {
  const response = await send(desk, auth, "POST", "/api/templates", { name, catalogConnectionId: host, stages });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template;
}

async function createProject(desk: OpenedFolio, auth: Auth, name: string, extra: Record<string, unknown>): Promise<{ id: string }> {
  const response = await send(desk, auth, "POST", "/api/projects", { name, ...extra });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project;
}

function send(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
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

async function callMcpRaw(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: withStoredMcpVersion(desk.store, name, args) } }),
  });
  const body = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return body.result;
}

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await callMcpRaw(desk, token, name, args);
  if (result.isError) throw new Error(`${name} failed: ${result.content[0]?.text}`);
  return JSON.parse(result.content[0]?.text ?? "null") as Record<string, unknown>;
}