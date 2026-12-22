import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import type { CreateAgentOptions, CreatedAgent } from "../server/paseo/official.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, withStoredMcpVersion, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

class RejectRefSession extends FakeSession {
  override async createAgent(options: CreateAgentOptions): Promise<CreatedAgent> {
    this.creates.push({ agentId: "rejected", options });
    throw new Error("git ref origin/missing not found");
  }
}

describe("worktree three-layer settings", () => {
  it("backfills started tasks and leaves unbound idle tasks following the project", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-worktree-enabled-old-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        default_template_id TEXT,
        default_connection_id TEXT,
        default_cwd TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 0,
        worktree_base TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        reviewer_name TEXT NOT NULL,
        next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        workflow_state TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE task_stages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    raw.prepare("INSERT INTO projects(id, name, summary, worktree_base, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run("prj_old", "旧", "", "origin/dev", "t", "t");
    raw.prepare("INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("tsk_run", "prj_old", "已启动", "in_progress", "human", "人", "人", "running", "t", "t");
    raw.prepare("INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("tsk_idle", "prj_old", "待办", "backlog", "human", "人", "人", "idle", "t", "t");
    raw.prepare("INSERT INTO tasks(id, project_id, title, status, owner_type, owner_name, reviewer_name, workflow_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("tsk_bound", "prj_old", "已绑定未启动", "backlog", "human", "人", "人", "idle", "t", "t");
    raw.prepare("INSERT INTO task_stages(id, task_id, position, name, kind, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("stg_bound", "tsk_bound", 0, "开发", "agent", null, "t", "t");
    raw.close();

    const store = new FolioStore(file);
    expect(store.tasks.getProject("prj_old")?.worktree_enabled).toBe(1);
    expect(store.tasks.getProject("prj_old")?.worktree_base).toBe("origin/dev");
    expect(store.tasks.getTask("tsk_run")?.worktree_enabled).toBe(1);
    expect(store.tasks.getTask("tsk_bound")?.worktree_enabled).toBe(1);
    expect(store.tasks.getTask("tsk_idle")?.worktree_enabled).toBeNull();
    expect(store.tasks.getTask("tsk_idle")?.worktree_base).toBeNull();
    expect(store.tasks.getTask("tsk_run")?.worktree_base).toBeNull();
    store.close();
    const again = new FolioStore(file);
    expect(again.tasks.getTask("tsk_idle")?.worktree_enabled).toBeNull();
    expect(again.tasks.getTask("tsk_run")?.worktree_enabled).toBe(1);
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("stores the project switch without clearing a saved baseline", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/projects", { name: "默认开" });
    expect(created.status).toBe(201);
    const project = await readProject(created);
    expect(project.worktreeEnabled).toBe(true);
    expect(project.worktreeBase).toBeNull();

    const off = await json(desk, auth, "POST", "/api/projects", { name: "显式关", worktreeEnabled: false, worktreeBase: "origin/dev" });
    expect(off.status).toBe(201);
    const offProject = await readProject(off);
    expect(offProject.worktreeEnabled).toBe(false);
    expect(offProject.worktreeBase).toBe("origin/dev");

    const kept = await json(desk, auth, "PATCH", `/api/projects/${offProject.id}`, { worktreeEnabled: false });
    expect(kept.status).toBe(200);
    expect(await readProject(kept)).toMatchObject({ worktreeEnabled: false, worktreeBase: "origin/dev" });

    const bad = await json(desk, auth, "PATCH", `/api/projects/${project.id}`, { worktreeEnabled: "yes" });
    expect(bad.status).toBe(400);
    expect((await errorOf(bad)).code).toBe("bad_field");
    expect((await projectOf(desk, auth, project.id)).worktreeEnabled).toBe(true);

    const admin = await issueAdmin(desk, auth);
    const viaAdmin = await agentJson(desk, admin, "POST", "/api/agent/v1/projects", { name: "管理端省略" });
    expect((await readProject(viaAdmin)).worktreeEnabled).toBe(true);
    const viaFalse = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${project.id}`, { worktreeEnabled: false });
    expect((await readProject(viaFalse)).worktreeEnabled).toBe(false);
    const viaNull = await rpc(desk, admin, "update_project", { id: project.id, worktreeEnabled: null });
    expect(toolCode(viaNull)).toBe("bad_field");
    const viaTool = await rpc(desk, admin, "update_project", { id: project.id, worktreeEnabled: true });
    expect(toolCode(viaTool)).toBeNull();
    expect(toolProject(viaTool).worktreeEnabled).toBe(true);
    const tools = toolList(await rpc(desk, admin, "tools/list", {}));
    expect(fieldType(tools.find((tool) => tool.name === "create_project")?.inputSchema.properties.worktreeEnabled)).toBe("boolean");
  });

  it("keeps a task preference until start freezes explicit, stored, or project default", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "项目开", true, "origin/dev", connectionId);
    const follow = await makeTask(desk, auth, projectId, "跟随", {});
    expect(await taskOf(desk, auth, follow)).toMatchObject({ worktreeEnabled: null, worktreeBase: null });

    const forced = await makeTask(desk, auth, projectId, "强制关", { worktreeEnabled: false, worktreeBase: "origin/release" });
    expect(await taskOf(desk, auth, forced)).toMatchObject({ worktreeEnabled: false, worktreeBase: "origin/release" });
    const edited = await json(desk, auth, "PATCH", `/api/tasks/${forced}`, { worktreeEnabled: true, worktreeBase: "" });
    expect(edited.status).toBe(200);
    expect(await taskOf(desk, auth, forced)).toMatchObject({ worktreeEnabled: true, worktreeBase: null });

    const tooLong = await json(desk, auth, "PATCH", `/api/tasks/${forced}`, { worktreeBase: "b".repeat(201) });
    expect(tooLong.status).toBe(400);
    expect((await errorOf(tooLong)).code).toBe("bad_field");
    expect((await taskOf(desk, auth, forced)).worktreeBase).toBeNull();

    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const started = await makeTask(desk, auth, projectId, "启动覆盖", { templateId, worktreeEnabled: false, worktreeBase: "origin/release" });
    expect((await json(desk, auth, "POST", `/api/tasks/${started}/start`, { worktreeEnabled: null, worktreeBase: null })).status).toBe(200);
    expect(await taskOf(desk, auth, started)).toMatchObject({ worktreeEnabled: true, worktreeBase: null });

    const omitted = await makeTask(desk, auth, projectId, "沿用偏好", { templateId, worktreeEnabled: false, worktreeBase: "origin/task" });
    expect((await json(desk, auth, "POST", `/api/tasks/${omitted}/start`, {})).status).toBe(200);
    expect(await taskOf(desk, auth, omitted)).toMatchObject({ worktreeEnabled: false, worktreeBase: "origin/task" });

    const admin = await issueAdmin(desk, auth);
    const noTemplate = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId, title: "没模板", worktreeEnabled: false, worktreeBase: "origin/keep", autoStart: true,
    });
    expect(noTemplate.status).toBe(201);
    const created = await readTask(noTemplate);
    expect(created).toMatchObject({ worktreeEnabled: false, worktreeBase: "origin/keep", workflowState: "idle" });
    const mcpStarted = await rpc(desk, admin, "start_workflow", { taskId: created.id, templateId, worktreeEnabled: true });
    expect(toolCode(mcpStarted)).toBeNull();
    expect(toolTask(mcpStarted)).toMatchObject({ worktreeEnabled: true, worktreeBase: "origin/keep" });
  });

  it("branch-offs from the task ref, the live project ref, or not at all", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "运行时", true, "origin/dev", connectionId);
    const isolated = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const plain = await makeTemplate(desk, auth, [agent("开发", 0, false)]);

    const taskRef = await makeTask(desk, auth, projectId, "任务基线", { templateId: isolated, worktreeBase: "origin/release" });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskRef}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toMatchObject({ mode: "branch-off", base: "origin/release" });

    const projectRef = await makeTask(desk, auth, projectId, "项目基线", { templateId: isolated });
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/next" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${projectRef}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toMatchObject({ mode: "branch-off", base: "origin/next" });
    expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();

    const disabled = await makeTask(desk, auth, projectId, "任务关", { templateId: isolated, worktreeEnabled: false });
    expect((await json(desk, auth, "POST", `/api/tasks/${disabled}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toBeUndefined();
    expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();

    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeEnabled: false })).status).toBe(200);
    const followOff = await makeTask(desk, auth, projectId, "跟随关", { templateId: isolated });
    expect((await json(desk, auth, "POST", `/api/tasks/${followOff}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toBeUndefined();
    const overrideOn = await makeTask(desk, auth, projectId, "覆盖开", { templateId: isolated, worktreeEnabled: true, worktreeBase: "origin/release" });
    expect((await json(desk, auth, "POST", `/api/tasks/${overrideOn}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toMatchObject({ mode: "branch-off", base: "origin/release" });

    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeEnabled: true, worktreeBase: null })).status).toBe(200);
    const noBase = await makeTask(desk, auth, projectId, "空基线", { templateId: isolated });
    expect((await json(desk, auth, "POST", `/api/tasks/${noBase}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toEqual({ mode: "branch-off", newBranch: expect.stringMatching(/^folio\//) });
    expect(session.creates.at(-1)?.options.worktree).not.toHaveProperty("base");

    const rule3a = await makeTask(desk, auth, projectId, "无起始阶段", { templateId: plain, worktreeEnabled: true });
    expect((await json(desk, auth, "POST", `/api/tasks/${rule3a}/start`, {})).status).toBe(200);
    expect(session.creates.at(-1)?.options.worktree).toBeUndefined();
    expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();
  });

  it("stops on a missing ref instead of dropping the base", async () => {
    const session = new RejectRefSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "缺失", true, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, projectId, "缺失 ref", { templateId, worktreeBase: "origin/missing" });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await until(async () => (await taskOf(desk, auth, taskId)).workflowState === "failed");
    expect(session.creates).toHaveLength(1);
    expect(session.creates[0]?.options.worktree).toMatchObject({ mode: "branch-off", base: "origin/missing" });
  });

  it("freezes the start choice, rolls back a failed start, and hides the fields from shares and stage tokens", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "固化", true, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true, true)]);
    const taskId = await makeTask(desk, auth, projectId, "已启动", { templateId });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await taskOf(desk, auth, taskId)).worktreeEnabled).toBe(true);
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeEnabled: false })).status).toBe(200);
    expect((await taskOf(desk, auth, taskId)).worktreeEnabled).toBe(true);
    expect(session.creates.at(-1)?.options.worktree).toMatchObject({ base: "origin/dev" });

    const locked = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { worktreeEnabled: false });
    expect(locked.status).toBe(409);
    expect((await errorOf(locked)).code).toBe("already_bound");
    const renamed = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { title: "改标题" });
    expect(renamed.status).toBe(200);
    expect(await taskOf(desk, auth, taskId)).toMatchObject({ title: "改标题", worktreeEnabled: true });

    const unbound = await makeTask(desk, auth, projectId, "失败启动", { worktreeEnabled: true, worktreeBase: "origin/keep" });
    const failed = await json(desk, auth, "POST", `/api/tasks/${unbound}/start`, { worktreeEnabled: false, worktreeBase: "origin/other" });
    expect(failed.status).toBe(400);
    expect((await errorOf(failed)).code).toBe("stage_env_missing");
    expect(await taskOf(desk, auth, unbound)).toMatchObject({ worktreeEnabled: true, worktreeBase: "origin/keep", workflowState: "idle" });

    const stageToken = session.creates[0]?.options.env?.FOLIO_TOKEN;
    expect(stageToken).toMatch(/^folio_run_/);
    const denied = await agentJson(desk, stageToken!, "PATCH", `/api/agent/v1/tasks/${taskId}`, { worktreeEnabled: false, reason: "不行" });
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).code).toBe("forbidden_field");
    const startDenied = await agentJson(desk, stageToken!, "POST", `/api/agent/v1/tasks/${taskId}/start`, { worktreeEnabled: false });
    expect(startDenied.status).toBe(403);

    const share = await json(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h" });
    expect(share.status).toBe(201);
    const shareBody = await share.json() as { token: string };
    const view = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareBody.token } });
    expect(view.status).toBe(200);
    const text = JSON.stringify(await view.json());
    expect(text).not.toContain("worktreeEnabled");
    expect(text).not.toContain("worktreeBase");
  });

  it("keeps closed tasks read-only and lets only open locked tasks change their title", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdmin(desk, auth);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "锁定", true, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const otherId = await makeTemplate(desk, auth, [agent("别的", 0, false)]);

    const closedId = await makeTask(desk, auth, projectId, "已关闭", { worktreeEnabled: false, worktreeBase: "origin/keep" });
    expect((await json(desk, auth, "POST", `/api/tasks/${closedId}/close`, { reason: "不再做" })).status).toBe(200);

    const boundId = await makeTask(desk, auth, projectId, "已绑定", { worktreeEnabled: true, worktreeBase: "origin/bound" });
    desk.store.workflow.bindTaskTemplate(boundId, templateId, new Date().toISOString());
    const switched = await json(desk, auth, "POST", `/api/tasks/${boundId}/start`, { templateId: otherId, worktreeEnabled: false, worktreeBase: "origin/other" });
    expect(switched.status).toBe(409);
    expect((await errorOf(switched)).code).toBe("already_bound");
    expect(snapshot(desk, boundId)).toMatchObject({ enabled: 1, base: "origin/bound", workflow: "idle" });

    const missing = await makeTask(desk, auth, projectId, "坏模板", { worktreeEnabled: true, worktreeBase: "origin/keep" });
    const badTemplate = await json(desk, auth, "POST", `/api/tasks/${missing}/start`, { templateId: "tpl_missing", worktreeEnabled: false, worktreeBase: "origin/other" });
    expect(badTemplate.status).toBe(400);
    expect((await errorOf(badTemplate)).code).toBe("bad_template");
    expect(snapshot(desk, missing)).toMatchObject({ enabled: 1, base: "origin/keep", workflow: "idle" });

    const startedId = await makeTask(desk, auth, projectId, "已启动", { templateId, worktreeEnabled: true, worktreeBase: "origin/live" });
    expect((await json(desk, auth, "POST", `/api/tasks/${startedId}/start`, {})).status).toBe(200);

    const doneId = await makeTask(desk, auth, projectId, "已完成", { templateId, worktreeEnabled: false, worktreeBase: "origin/done" });
    expect((await json(desk, auth, "POST", `/api/tasks/${doneId}/start`, {})).status).toBe(200);
    const doneRun = desk.store.tasks.getTask(doneId)?.current_run_id;
    await desk.engine.deliverStage(doneId, doneRun!, { kind: "agent", name: "阶段", stageRunId: doneRun! }, { summary: "交付" });
    expect(snapshot(desk, doneId).status).toBe("done");

    const cases = [
      { id: closedId, titleCode: "task_closed", titleChanges: false },
      { id: boundId, titleCode: null, titleChanges: true },
      { id: startedId, titleCode: null, titleChanges: true },
      { id: doneId, titleCode: null, titleChanges: true },
    ];
    for (const item of cases) {
      const before = snapshot(desk, item.id);
      for (const surface of ["human", "admin", "mcp"] as const) {
        const locked = await patchTask(desk, auth, admin, surface, item.id, { worktreeEnabled: true, worktreeBase: "origin/nope" });
        expect(locked.status).toBe(409);
        expect(locked.code).toBe("already_bound");
        expect(snapshot(desk, item.id)).toEqual(before);
        const titled = await patchTask(desk, auth, admin, surface, item.id, { title: `${before.title}-${surface}` });
        expect(titled.status).toBe(item.titleChanges ? 200 : 409);
        expect(titled.code).toBe(item.titleCode);
        const after = snapshot(desk, item.id);
        expect(after.enabled).toBe(before.enabled);
        expect(after.base).toBe(before.base);
        expect(after.title).toBe(item.titleChanges ? `${before.title}-${surface}` : before.title);
        before.title = after.title;
      }
    }
  });

  it("rejects stage-token worktree edits before and after task-body permission", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "令牌", true, null, connectionId);
    const closed = await makeTemplate(desk, auth, [agent("不能改", 0, false, false)]);
    const open = await makeTemplate(desk, auth, [agent("能改正文", 0, false, true)]);
    const deniedId = await makeTask(desk, auth, projectId, "无权", { templateId: closed, worktreeEnabled: false, worktreeBase: "origin/keep" });
    const allowedId = await makeTask(desk, auth, projectId, "有权", { templateId: open, worktreeEnabled: true, worktreeBase: "origin/live" });
    expect((await json(desk, auth, "POST", `/api/tasks/${deniedId}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${allowedId}/start`, {})).status).toBe(200);
    const deniedToken = tokenFor(session, deniedId);
    const allowedToken = tokenFor(session, allowedId);

    for (const token of [deniedToken, allowedToken]) {
      const taskId = token === deniedToken ? deniedId : allowedId;
      const before = snapshot(desk, taskId);
      const start = await agentJson(desk, token, "POST", `/api/agent/v1/tasks/${taskId}/start`, { worktreeEnabled: true });
      expect(start.status).toBe(403);
      expect((await errorOf(start)).code).toBe("forbidden");
      const mcpStart = await rpc(desk, token, "start_workflow", { taskId, worktreeBase: "origin/other" });
      expect(toolCode(mcpStart)).toBe("forbidden");
      expect(snapshot(desk, taskId)).toEqual(before);
    }

    const beforeDenied = snapshot(desk, deniedId);
    const restDenied = await agentJson(desk, deniedToken, "PATCH", `/api/agent/v1/tasks/${deniedId}`, { worktreeEnabled: true, worktreeBase: "origin/other" });
    expect(restDenied.status).toBe(403);
    expect((await errorOf(restDenied)).code).toBe("agent_edit_task_disabled");
    const mcpDenied = await rpc(desk, deniedToken, "update_task", { taskId: deniedId, title: "改标题", reason: "试试" });
    expect(toolCode(mcpDenied)).toBe("agent_edit_task_disabled");
    expect(snapshot(desk, deniedId)).toEqual(beforeDenied);

    const beforeAllowed = snapshot(desk, allowedId);
    const restAllowed = await agentJson(desk, allowedToken, "PATCH", `/api/agent/v1/tasks/${allowedId}`, { worktreeEnabled: false });
    expect(restAllowed.status).toBe(403);
    expect((await errorOf(restAllowed)).code).toBe("forbidden_field");
    const mcpAllowed = await rpc(desk, allowedToken, "update_task", { taskId: allowedId, worktreeBase: "origin/other", reason: "不行" });
    expect(toolCode(mcpAllowed)).toBe("forbidden_field");
    expect(snapshot(desk, allowedId)).toEqual(beforeAllowed);
  });

  it("keeps a frozen choice while a dependency wait outlives a project switch", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const onId = await makeProject(desk, auth, "默认开", true, "origin/dev", connectionId);
    const offId = await makeProject(desk, auth, "默认关", false, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const blockerOn = await makeTask(desk, auth, onId, "挡住开", {});
    const waiterOn = await makeTask(desk, auth, onId, "等待开", { templateId });
    expect((await json(desk, auth, "POST", `/api/tasks/${blockerOn}/links`, { targetTaskId: waiterOn, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterOn}/start`, {})).status).toBe(200);
    expect(snapshot(desk, waiterOn)).toMatchObject({ enabled: 1, workflow: "waiting_dependencies" });
    expect(session.creates).toHaveLength(0);
    expect((await json(desk, auth, "PATCH", `/api/projects/${onId}`, { worktreeEnabled: false })).status).toBe(200);
    await releaseBlock(desk, auth, blockerOn);
    await until(() => session.creates.length === 1);
    expect(session.creates[0]?.options.worktree).toMatchObject({ mode: "branch-off", base: "origin/dev" });
    expect(snapshot(desk, waiterOn).enabled).toBe(1);

    const blockerOff = await makeTask(desk, auth, offId, "挡住关", {});
    const waiterOff = await makeTask(desk, auth, offId, "等待关", { templateId });
    expect((await json(desk, auth, "POST", `/api/tasks/${blockerOff}/links`, { targetTaskId: waiterOff, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${waiterOff}/start`, {})).status).toBe(200);
    expect(snapshot(desk, waiterOff)).toMatchObject({ enabled: 0, workflow: "waiting_dependencies" });
    expect((await json(desk, auth, "PATCH", `/api/projects/${offId}`, { worktreeEnabled: true })).status).toBe(200);
    await releaseBlock(desk, auth, blockerOff);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(session.creates[1]?.options.workspaceId).toBeUndefined();
    expect(snapshot(desk, waiterOff).enabled).toBe(0);
  });

  it("archives an exclusive local workspace created for a disabled worktree on direct close and normal completion", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let minted = 0;
    const create = session.createAgent.bind(session);
    session.createAgent = async (options: CreateAgentOptions) => {
      if (!options.workspaceId) {
        minted += 1;
        session.createdWorkspaceId = `ws_local_${minted}`;
      }
      return create(options);
    };
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "本地目录", false, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    expect((await json(desk, auth, "PATCH", `/api/templates/${templateId}`, { archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true })).status).toBe(200);

    const closedTaskId = await makeTask(desk, auth, projectId, "关闭归档", { templateId, worktreeEnabled: false });
    expect((await json(desk, auth, "POST", `/api/tasks/${closedTaskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    await until(() => Boolean(desk.store.runs.getStageRun(desk.store.tasks.getTask(closedTaskId)?.current_run_id ?? "")?.paseo_workspace_id));
    const closedTask = desk.store.tasks.getTask(closedTaskId);
    const closedRun = desk.store.runs.getStageRun(closedTask!.current_run_id!);
    expect(closedRun).toMatchObject({ paseo_workspace_id: "ws_local_1", workspace_created_by_folio: 1 });
    expect(session.creates[0]?.options.worktree).toBeUndefined();
    expect((await json(desk, auth, "POST", `/api/tasks/${closedTaskId}/close`, { reason: "停掉", expectedRunId: closedTask!.current_run_id })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.archivedWorkspaces).toEqual(["ws_local_1"]);
    expect(desk.store.collaboration.listActivity(closedTaskId).some((row) => row.kind === "paseo_workspace_archived")).toBe(true);

    const doneTaskId = await makeTask(desk, auth, projectId, "完成归档", { templateId, worktreeEnabled: false });
    expect((await json(desk, auth, "POST", `/api/tasks/${doneTaskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    await until(() => Boolean(desk.store.runs.getStageRun(desk.store.tasks.getTask(doneTaskId)?.current_run_id ?? "")?.paseo_workspace_id));
    const doneRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(doneTaskId)!.current_run_id!);
    expect(doneRun).toMatchObject({ paseo_workspace_id: "ws_local_2", workspace_created_by_folio: 1 });
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    await desk.engine.deliverStage(doneTaskId, doneRun!.id, { kind: "agent", name: "阶段", stageRunId: doneRun!.id }, { summary: "交付" });
    await desk.bridge.drain();
    expect(session.archivedAgents).toContain(doneRun!.paseo_agent_id);
    expect(session.archivedWorkspaces).toEqual(["ws_local_1", "ws_local_2"]);
    expect(desk.store.collaboration.listActivity(doneTaskId).some((row) => row.kind === "paseo_workspace_archived")).toBe(true);
  });

  it("reads and starts the same task preference through admin and MCP", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdmin(desk, auth);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "对称", true, "origin/dev", connectionId);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const created = await agentJson(desk, admin, "POST", "/api/agent/v1/tasks", {
      projectId, title: "管理端", templateId, worktreeEnabled: false, worktreeBase: "origin/admin",
    });
    expect(created.status).toBe(201);
    const adminTask = await readTask(created);
    expect(adminTask).toMatchObject({ worktreeEnabled: false, worktreeBase: "origin/admin" });
    const edited = await agentJson(desk, admin, "PATCH", `/api/agent/v1/tasks/${adminTask.id}`, { worktreeEnabled: null, worktreeBase: "" });
    expect(edited.status).toBe(200);
    expect(await readTask(edited)).toMatchObject({ worktreeEnabled: null, worktreeBase: null });
    const started = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${adminTask.id}/start`, { worktreeEnabled: true, worktreeBase: "origin/release" });
    expect(started.status).toBe(200);
    expect(await readTask(started)).toMatchObject({ worktreeEnabled: true, worktreeBase: "origin/release" });

    const viaTool = await rpc(desk, admin, "create_task", {
      projectId, title: "工具", templateId, worktreeEnabled: true, worktreeBase: "origin/mcp", autoStart: false,
    });
    expect(toolCode(viaTool)).toBeNull();
    const mcpTask = toolTask(viaTool);
    expect(mcpTask).toMatchObject({ worktreeEnabled: true, worktreeBase: "origin/mcp" });
    const mcpEdit = await rpc(desk, admin, "update_task", { taskId: mcpTask.id, worktreeEnabled: false, worktreeBase: null });
    expect(toolCode(mcpEdit)).toBeNull();
    expect(toolTask(mcpEdit)).toMatchObject({ worktreeEnabled: false, worktreeBase: null });
    const mcpStart = await rpc(desk, admin, "start_workflow", { taskId: mcpTask.id, worktreeEnabled: null, worktreeBase: "origin/next" });
    expect(toolCode(mcpStart)).toBeNull();
    expect(toolTask(mcpStart)).toMatchObject({ worktreeEnabled: true, worktreeBase: "origin/next" });
  });

  it("does not treat a disabled worktree as a workspace that migration or archive must keep", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = null;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "不开归档", false, "origin/dev", connectionId);
    const created = await json(desk, auth, "POST", "/api/templates", {
      name: "三阶段",
      catalogConnectionId: catalogConnectionFor(desk.store),
      archiveAgentOnStageDeliver: true,
      archiveWorkspaceOnWorkflowComplete: true,
      stages: [{ ...agent("开发", 0, true), autoAdvance: false }, agent("审查", 1, false), agent("发布", 2, false)],
    });
    expect(created.status).toBe(201);
    const template = await readTemplate(created);
    const taskId = await makeTask(desk, auth, projectId, "禁用", { templateId: template.id });
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    expect(session.creates[0]?.options.worktree).toBeUndefined();
    expect(session.creates[0]?.options.workspaceId).toBeUndefined();
    const owner = desk.store.runs.listStageRuns(taskId)[0];
    expect(owner?.workspace_created_by_folio).toBe(0);
    expect(owner?.paseo_workspace_id).toBeNull();
    await desk.engine.deliverStage(taskId, owner!.id, { kind: "agent", name: "阶段", stageRunId: owner!.id }, { summary: "交付" });
    await desk.bridge.drain();
    expect(session.archivedAgents).toEqual([owner?.paseo_agent_id]);
    expect(session.archivedWorkspaces).toEqual([]);

    const stages = template.stages.map((stage, index) => ({
      id: stage.id,
      ...agent(String(stage.name), index, index === 0),
      autoAdvance: index !== 0,
      promptTemplate: index === 2 ? "发布改了" : `${String(stage.name)}角色`,
    }));
    const saved = await json(desk, auth, "PATCH", `/api/templates/${template.id}`, { stages });
    expect(saved.status, JSON.stringify(await saved.clone().json())).toBe(200);
    const scoped = await json(desk, auth, "POST", `/api/tasks/${taskId}/template-migration/preview`, { scope: "full" });
    expect(scoped.status).toBe(400);
    const preview = await json(desk, auth, "POST", `/api/tasks/${taskId}/template-migration/preview`, {});
    expect(preview.status).toBe(200);
    const body = await preview.json() as { canMigrate: boolean; blockingReasons: Array<{ code: string; message?: string }> };
    expect(body.blockingReasons.map((reason) => reason.code), JSON.stringify(body.blockingReasons)).not.toContain("migration_workspace_broken");
    expect(body.canMigrate, JSON.stringify(body.blockingReasons)).toBe(true);

    // Same check when the owner stage DID bind an owned plain workspace id.
    session.createdWorkspaceId = "ws_plain_owned";
    const boundTaskId = await makeTask(desk, auth, projectId, "禁用且绑定", { templateId: template.id });
    expect((await json(desk, auth, "POST", `/api/tasks/${boundTaskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    await until(() => Boolean(desk.store.runs.listStageRuns(boundTaskId)[0]?.paseo_workspace_id));
    const boundOwner = desk.store.runs.listStageRuns(boundTaskId)[0];
    expect(boundOwner).toMatchObject({ paseo_workspace_id: "ws_plain_owned", workspace_created_by_folio: 1 });
    await desk.engine.deliverStage(boundTaskId, boundOwner!.id, { kind: "agent", name: "阶段", stageRunId: boundOwner!.id }, { summary: "交付" });
    await desk.bridge.drain();
    expect(session.archivedAgents).toContain(boundOwner?.paseo_agent_id);
    const tailStages = template.stages.map((stage, index) => ({
      id: stage.id,
      ...agent(String(stage.name), index, index === 1),
      autoAdvance: index !== 0,
      promptTemplate: index === 2 ? "发布再改" : `${String(stage.name)}角色`,
    }));
    const savedTail = await json(desk, auth, "PATCH", `/api/templates/${template.id}`, { stages: tailStages });
    expect(savedTail.status, JSON.stringify(await savedTail.clone().json())).toBe(200);
    const boundPreview = await json(desk, auth, "POST", `/api/tasks/${boundTaskId}/template-migration/preview`, {});
    expect(boundPreview.status).toBe(200);
    const boundBody = await boundPreview.json() as { canMigrate: boolean; blockingReasons: Array<{ code: string; message?: string }> };
    expect(boundBody.blockingReasons.map((reason) => reason.code), JSON.stringify(boundBody.blockingReasons)).not.toContain("migration_workspace_broken");
    expect(boundBody.canMigrate, JSON.stringify(boundBody.blockingReasons)).toBe(true);
  });
});

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-worktree-layers-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })));
}

function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  const payload = withStoredVersion(desk.store, method, pathname, body);
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  }));
}

async function errorOf(response: Response): Promise<{ code?: string }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("error" in body) || !body.error || typeof body.error !== "object") return {};
  return { code: "code" in body.error && typeof body.error.code === "string" ? body.error.code : undefined };
}

function snapshot(desk: OpenedFolio, taskId: string): { title: string; enabled: number | null; base: string | null; workflow: string; status: string } {
  const task = desk.store.tasks.getTask(taskId);
  if (!task) throw new Error("missing task");
  return { title: task.title, enabled: task.worktree_enabled, base: task.worktree_base, workflow: task.workflow_state, status: task.status };
}

async function patchTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  admin: string,
  surface: "human" | "admin" | "mcp",
  taskId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; code: string | null }> {
  if (surface === "human") {
    const response = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, body);
    return { status: response.status, code: (await errorOf(response)).code ?? null };
  }
  if (surface === "admin") {
    const response = await agentJson(desk, admin, "PATCH", `/api/agent/v1/tasks/${taskId}`, body);
    return { status: response.status, code: response.status >= 400 ? (await errorOf(response)).code ?? null : null };
  }
  const code = toolCode(await rpc(desk, admin, "update_task", { taskId, ...body }));
  if (!code) return { status: 200, code: null };
  return { status: code === "task_closed" || code === "already_bound" ? 409 : 403, code };
}

function tokenFor(session: FakeSession, taskId: string): string {
  const token = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === taskId)?.options.env?.FOLIO_TOKEN;
  if (!token) throw new Error(`missing token for ${taskId}`);
  return token;
}

async function releaseBlock(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<void> {
  expect((await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" })).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, {})).status).toBe(200);
}

async function readProject(response: Response): Promise<{ id: string; worktreeEnabled: boolean; worktreeBase: string | null }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("project" in body)) throw new Error("missing project");
  return asProject(body.project);
}

async function projectOf(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string) {
  const response = await desk.app.request("http://localhost/api/projects", authed(auth));
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("projects" in body) || !Array.isArray(body.projects)) throw new Error("missing projects");
  return asProject(body.projects.find((item: unknown) => item && typeof item === "object" && "id" in item && item.id === projectId));
}

function asProject(value: unknown): { id: string; worktreeEnabled: boolean; worktreeBase: string | null } {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") throw new Error("missing project");
  if (!("worktreeEnabled" in value) || typeof value.worktreeEnabled !== "boolean") throw new Error("missing worktreeEnabled");
  if (!("worktreeBase" in value) || (value.worktreeBase !== null && typeof value.worktreeBase !== "string")) throw new Error("missing worktreeBase");
  return { id: value.id, worktreeEnabled: value.worktreeEnabled, worktreeBase: value.worktreeBase };
}

async function taskOf(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("task" in body)) throw new Error("missing task");
  return asTask(body.task);
}

async function readTask(response: Response) {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("task" in body)) throw new Error("missing task");
  return asTask(body.task);
}

function asTask(value: unknown): { id: string; title: string; worktreeEnabled: boolean | null; worktreeBase: string | null; workflowState: string; currentRunId: string | null } {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") throw new Error("missing task");
  if (!("worktreeEnabled" in value) || (value.worktreeEnabled !== null && typeof value.worktreeEnabled !== "boolean")) throw new Error("missing worktreeEnabled");
  if (!("worktreeBase" in value) || (value.worktreeBase !== null && typeof value.worktreeBase !== "string")) throw new Error("missing worktreeBase");
  return {
    id: value.id,
    title: "title" in value && typeof value.title === "string" ? value.title : "",
    worktreeEnabled: value.worktreeEnabled,
    worktreeBase: value.worktreeBase,
    workflowState: "workflowState" in value && typeof value.workflowState === "string" ? value.workflowState : "",
    currentRunId: "currentRunId" in value && typeof value.currentRunId === "string" ? value.currentRunId : null,
  };
}

async function readTemplate(response: Response): Promise<{ id: string; stages: Array<Record<string, unknown>> }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("template" in body) || !body.template || typeof body.template !== "object") throw new Error("missing template");
  const template = body.template;
  if (!("id" in template) || typeof template.id !== "string" || !("stages" in template) || !Array.isArray(template.stages)) throw new Error("missing stages");
  return { id: template.id, stages: template.stages.filter((stage): stage is Record<string, unknown> => Boolean(stage) && typeof stage === "object") };
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body: unknown = await created.json();
  if (!body || typeof body !== "object" || !("connection" in body) || !body.connection || typeof body.connection !== "object" || !("id" in body.connection) || typeof body.connection.id !== "string") {
    throw new Error("missing connection");
  }
  expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, worktreeEnabled: boolean, worktreeBase: string | null, connectionId?: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name, worktreeEnabled, worktreeBase, defaultConnectionId: connectionId ?? null, defaultCwd: connectionId ? "/work/app" : "",
  });
  expect(response.status).toBe(201);
  return (await readProject(response)).id;
}

function agent(name: string, position: number, isolate: boolean, allowAgentEditTask = false) {
  return {
    name, kind: "agent" as const, position, promptTemplate: `${name}角色`, isolateWorkspace: isolate, autoAdvance: true, allowAgentEditTask,
    connectionId: null, cwd: null, modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
  };
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${stages.length}`, stages, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("template" in body) || !body.template || typeof body.template !== "object" || !("id" in body.template) || typeof body.template.id !== "string") {
    throw new Error("missing template");
  }
  return body.template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, extra: Record<string, unknown>): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, ...extra });
  expect(response.status).toBe(201);
  return (await readTask(response)).id;
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage waits use the platform clock. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function issueAdmin(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const token = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(token.status).toBe(201);
  const body: unknown = await token.json();
  if (!body || typeof body !== "object" || !("secret" in body) || typeof body.secret !== "string") throw new Error("missing token");
  return body.secret;
}

async function rpc(desk: OpenedFolio, token: string, name: string, args: unknown): Promise<unknown> {
  const method = name === "tools/list" ? "tools/list" : "tools/call";
  const params = name === "tools/list" ? {} : { name, arguments: withStoredMcpVersion(desk.store, name, args) };
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return response.json();
}

function toolCode(body: unknown): string | null {
  const parsed = toolRecord(body);
  return typeof parsed.code === "string" ? parsed.code : null;
}

function toolProject(body: unknown): { worktreeEnabled: boolean } {
  const parsed = toolRecord(body);
  if (!parsed.project || typeof parsed.project !== "object" || !("worktreeEnabled" in parsed.project) || typeof parsed.project.worktreeEnabled !== "boolean") {
    throw new Error("missing worktreeEnabled");
  }
  return { worktreeEnabled: parsed.project.worktreeEnabled };
}

function toolTask(body: unknown): { id: string; worktreeEnabled: boolean | null; worktreeBase: string | null } {
  const parsed = toolRecord(body);
  if (!parsed.task || typeof parsed.task !== "object") throw new Error("missing task");
  return asTask(parsed.task);
}

function toolRecord(body: unknown): { code?: unknown; project?: unknown; task?: unknown } {
  if (!body || typeof body !== "object" || !("result" in body)) return {};
  const result = body.result;
  if (!result || typeof result !== "object") return {};
  if ("isError" in result && result.isError === true && "content" in result && Array.isArray(result.content)) {
    const text = result.content[0];
    if (text && typeof text === "object" && "text" in text && typeof text.text === "string") {
      const parsed: unknown = JSON.parse(text.text);
      if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error && typeof parsed.error === "object" && "code" in parsed.error) {
        return { code: parsed.error.code };
      }
    }
  }
  if (!("content" in result) || !Array.isArray(result.content)) return {};
  const text = result.content[0];
  if (!text || typeof text !== "object" || !("text" in text) || typeof text.text !== "string") return {};
  const parsed: unknown = JSON.parse(text.text);
  return parsed && typeof parsed === "object" ? parsed : {};
}

function toolList(body: unknown): Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> {
  if (!body || typeof body !== "object" || !("result" in body)) return [];
  const result = body.result;
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) return [];
  return result.tools.flatMap((tool) => {
    if (!tool || typeof tool !== "object" || !("name" in tool) || typeof tool.name !== "string") return [];
    if (!("inputSchema" in tool) || !tool.inputSchema || typeof tool.inputSchema !== "object" || !("properties" in tool.inputSchema)) return [];
    const properties = tool.inputSchema.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
    return [{ name: tool.name, inputSchema: { properties: properties as Record<string, unknown> } }];
  });
}

function fieldType(field: unknown): unknown {
  if (!field || typeof field !== "object" || !("type" in field)) return undefined;
  return field.type;
}
