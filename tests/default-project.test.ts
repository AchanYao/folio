import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "../shared/default-project.js";
import { FOLIO_LANGUAGE_HEADER } from "../shared/dto/common.js";
import { FolioStore } from "../server/store/index.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FakeSession, authed, boot, catalogConnectionFor, login, withStoredRpcVersion, withStoredVersion } from "./helpers.js";

type Desk = OpenedFolio & { root: string; passphrase: string };
type Auth = { cookie: string; csrf: string };
type TaskBody = { task: { id: string; projectId: string; projectName: string; title: string; workflowState: string } };
type ErrorBody = { error: { code: string; message: string } };

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) await closers.pop()?.();
  while (roots.length) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

it("does not insert the default project until the desk opens", () => {
  const store = new FolioStore(":memory:");
  expect(store.tasks.listProjects()).toEqual([]);
  expect(store.tasks.getDefaultProject()).toBeNull();
  const created = store.tasks.ensureDefaultProject();
  expect(created).toMatchObject({
    id: DEFAULT_PROJECT_ID,
    name: DEFAULT_PROJECT_NAME,
    summary: "",
    default_template_id: null,
    default_connection_id: null,
    default_cwd: "",
    max_concurrency: 0,
    worktree_base: null,
    worktree_enabled: 1,
  });
  store.tasks.updateProject(created.id, { name: "收件箱", summary: created.summary, updated_at: "2020-01-01T00:00:00.000Z" });
  const again = store.tasks.ensureDefaultProject();
  expect(again.name).toBe("收件箱");
  expect(again.updated_at).toBe("2020-01-01T00:00:00.000Z");
  expect(store.tasks.listProjects().filter((project) => project.id === DEFAULT_PROJECT_ID)).toHaveLength(1);
  store.close();
});

it("keeps an existing same-named project and still adds one default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "folio-default-legacy-"));
  roots.push(root);
  const now = "2024-01-01T00:00:00.000Z";
  const legacy = new FolioStore(path.join(root, "desk", "desk.sqlite"));
  legacy.tasks.insertProject({
    id: "prj_hand",
    name: DEFAULT_PROJECT_NAME,
    summary: "原先就有",
    default_template_id: "tpl_kept",
    default_connection_id: "con_kept",
    default_cwd: "/kept",
    max_concurrency: 3,
    worktree_base: "main",
    worktree_enabled: 0,
    created_at: now,
    updated_at: now,
  });
  legacy.close();
  const desk = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
  closers.push(() => desk.close());
  expect(desk.store.tasks.getProject("prj_hand")).toMatchObject({
    name: DEFAULT_PROJECT_NAME,
    summary: "原先就有",
    default_template_id: "tpl_kept",
    default_connection_id: "con_kept",
    default_cwd: "/kept",
    max_concurrency: 3,
    worktree_base: "main",
    worktree_enabled: 0,
    updated_at: now,
  });
  expect(desk.store.tasks.listProjects().filter((project) => project.id === DEFAULT_PROJECT_ID)).toHaveLength(1);
  await desk.close();
  closers.pop();
  const again = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") });
  closers.push(() => again.close());
  expect(again.store.tasks.listProjects().filter((project) => project.id === DEFAULT_PROJECT_ID)).toHaveLength(1);
  expect(again.store.tasks.getProject("prj_hand")?.summary).toBe("原先就有");
});

it("puts omitted projects on the default project and refuses a missing explicit id", async () => {
  const desk = await boot();
  roots.push(desk.root);
  closers.push(() => desk.close());
  const auth = await login(desk.app, desk.passphrase);
  const saved = await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "第一件事" }));
  expect(saved.task).toMatchObject({
    title: "第一件事", projectId: DEFAULT_PROJECT_ID, projectName: DEFAULT_PROJECT_NAME, workflowState: "idle",
  });
  for (const projectId of ["", "   ", null]) {
    const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title: "空白归属" });
    expect(response.status).toBe(201);
    expect((await readJson<TaskBody>(response)).task.projectId).toBe(DEFAULT_PROJECT_ID);
  }
  expect(await readJson<ErrorBody>(await json(desk, auth, "POST", "/api/tasks", { projectId: "prj_missing", title: "不存在" }))).toMatchObject({ error: { code: "bad_project" } });
  expect(await readJson<ErrorBody>(await json(desk, auth, "POST", "/api/tasks", { projectId: 4, title: "类型不对" }))).toMatchObject({ error: { code: "bad_project" } });

  const otherId = (await readJson<{ project: { id: string } }>(await json(desk, auth, "POST", "/api/projects", { name: "别的" }))).project.id;
  const moving = await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "要搬走" }));
  const moved = await json(desk, auth, "PATCH", `/api/tasks/${moving.task.id}`, { projectId: otherId });
  expect(moved.status).toBe(200);
  expect((await readJson<TaskBody>(moved)).task.projectId).toBe(otherId);
  expect((await json(desk, auth, "POST", `/api/tasks/${moving.task.id}/comments`, { body: "还能评论" })).status).toBe(201);

  const token = await issue(desk, auth);
  const agentTask = await readJson<TaskBody>(await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "代理省略" }));
  expect(agentTask.task).toMatchObject({ projectId: DEFAULT_PROJECT_ID, projectName: DEFAULT_PROJECT_NAME });
  expect((await agent(desk, token, "POST", "/api/agent/v1/tasks", { projectId: "prj_nope", title: "代理显式" })).status).toBe(400);

  await rpc(desk, token, "initialize", { protocolVersion: "2025-03-26" });
  const mcp = await rpc(desk, token, "tools/call", { name: "create_task", arguments: { title: "MCP 省略" } });
  expect(mcp.result?.isError).toBeUndefined();
  const parsed = JSON.parse(mcp.result?.content?.[0]?.text ?? "{}") as { task?: { projectId?: string; projectName?: string } };
  expect(parsed.task).toMatchObject({ projectId: DEFAULT_PROJECT_ID, projectName: DEFAULT_PROJECT_NAME });

  const denied = await json(desk, auth, "DELETE", `/api/projects/${DEFAULT_PROJECT_ID}`);
  expect(denied.status).toBe(409);
  expect(await readJson<ErrorBody>(denied)).toMatchObject({ error: { code: "default_project_protected" } });
  const agentDelete = await agent(desk, token, "DELETE", `/api/agent/v1/projects/${DEFAULT_PROJECT_ID}`);
  expect(agentDelete.status).toBe(409);
  expect(await readJson<ErrorBody>(agentDelete)).toMatchObject({ error: { code: "default_project_protected" } });
  expect((await json(desk, auth, "DELETE", `/api/projects/${otherId}`)).status).toBe(200);

  const renamed = await readJson<{ project: { id: string; name: string; isDefault: boolean } }>(
    await json(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, { name: "收件箱", summary: "改过的默认项目" }),
  );
  expect(renamed.project).toMatchObject({ id: DEFAULT_PROJECT_ID, name: "收件箱", isDefault: true });
  await desk.close();
  closers.pop();
  const again = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(desk.root, "desk") });
  closers.push(() => again.close());
  expect(again.store.tasks.getProject(DEFAULT_PROJECT_ID)).toMatchObject({ name: "收件箱", summary: "改过的默认项目" });
  expect(again.store.tasks.listProjects().filter((project) => project.id === DEFAULT_PROJECT_ID)).toHaveLength(1);
});

it("names every missing launch setting, blocks dependency waits with missing env, and allows saves, human-only, and delay-only templates", async () => {
  const desk = await boot({ session: new FakeSession() });
  roots.push(desk.root);
  closers.push(() => desk.close());
  const auth = await login(desk.app, desk.passphrase);
  const catalog = catalogConnectionFor(desk.store);
  const bare = await template(desk, auth, "缺环境", [{ name: "做", kind: "agent", position: 0 }], catalog);
  const created = await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "先保存", templateId: bare }));
  const taskId = created.task.id;
  const started = await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status).toBe(400);
  const failure = await readJson<ErrorBody>(started);
  expect(failure.error.code).toBe("stage_env_missing");
  expect(failure.error.message).toContain("缺宿主机连接");
  expect(failure.error.message).toContain("缺工作目录");
  expect(failure.error.message).toContain("缺模型");
  expect(failure.error.message).toContain("总览 → 编辑项目");
  expect(failure.error.message).toContain("流程模板");
  expect(failure.error.message).toContain("移到已配好环境的其他项目");
  expect(desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "idle" });
  expect(desk.store.runs.listStageRuns(taskId)).toEqual([]);
  expect(desk.store.workflow.taskHasStages(taskId)).toBe(false);

  const english = await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, {
    method: "POST",
    headers: { [FOLIO_LANGUAGE_HEADER]: "en" },
    body: "{}",
  }));
  expect(english.status).toBe(400);
  expect((await readJson<ErrorBody>(english)).error.message).toContain("Missing host connection");

  const humanOnly = await template(desk, auth, "人工", [{ name: "看", kind: "human_only", position: 0 }]);
  const humanTask = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "人工", templateId: humanOnly }))).task.id;
  expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(humanTask)?.workflow_state).toBe("waiting_human");

  const delay = await template(desk, auth, "定时", [{ name: "等", kind: "delay", position: 0, delaySeconds: 60 }]);
  const delayTask = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "定时", templateId: delay }))).task.id;
  expect((await json(desk, auth, "POST", `/api/tasks/${delayTask}/start`, {})).status).toBe(200);
  expect(desk.store.tasks.getTask(delayTask)?.workflow_state).toBe("waiting_timer");

  const upstream = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "上游" }))).task.id;
  const blocked = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "下游", templateId: bare }))).task.id;
  expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, { targetTaskId: blocked, relation: "blocks" })).status).toBe(201);
  const blockedStart = await json(desk, auth, "POST", `/api/tasks/${blocked}/start`, {});
  expect(blockedStart.status).toBe(400);
  expect((await readJson<ErrorBody>(blockedStart)).error.code).toBe("stage_env_missing");
  expect(desk.store.tasks.getTask(blocked)?.workflow_state).toBe("idle");
  expect(desk.store.workflow.taskHasStages(blocked)).toBe(false);
  expect(desk.store.runs.listStageRuns(blocked)).toEqual([]);

  const connectionId = (await readJson<{ connection: { id: string } }>(await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:9/ws" }))).connection.id;
  expect((await json(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, { defaultConnectionId: connectionId })).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const partial = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "只有连接", templateId: bare }))).task.id;
  const partialStart = await json(desk, auth, "POST", `/api/tasks/${partial}/start`, {});
  expect(partialStart.status).toBe(400);
  const partialMessage = (await readJson<ErrorBody>(partialStart)).error.message;
  expect(partialMessage).not.toContain("缺宿主机连接");
  expect(partialMessage).toContain("缺工作目录");
  expect(partialMessage).toContain("缺模型");

  const token = await issue(desk, auth);
  const autoResponse = await agent(desk, token, "POST", "/api/agent/v1/tasks", { title: "自动启动", templateId: bare, autoStart: true });
  expect(autoResponse.status).toBe(201);
  const autoBody = await readJson<{ started: boolean; startError?: string; task: { id: string; workflowState: string } }>(autoResponse);
  expect(autoBody.started).toBe(false);
  expect(autoBody.startError).toContain("Missing working directory");
  expect(autoBody.task.workflowState).toBe("idle");
  expect(desk.store.tasks.getTask(autoBody.task.id)).toBeTruthy();

  const follow = await template(desk, auth, "后段缺模型", [
    { name: "看", kind: "human_only", position: 0 },
    { name: "做", kind: "agent", position: 1 },
  ], catalog);
  const followTask = (await readJson<TaskBody>(await json(desk, auth, "POST", "/api/tasks", { title: "后段", templateId: follow }))).task.id;
  const followStart = await json(desk, auth, "POST", `/api/tasks/${followTask}/start`, {});
  expect(followStart.status).toBe(400);
  const followFailure = await readJson<ErrorBody>(followStart);
  expect(followFailure.error.code).toBe("stage_env_missing");
  expect(followFailure.error.message).toContain("第 2 阶段「做」");
  expect(followFailure.error.message).toContain("缺工作目录");
  expect(followFailure.error.message).toContain("缺模型");
  expect(followFailure.error.message).not.toContain("缺宿主机连接");
  expect(desk.store.tasks.getTask(followTask)?.workflow_state).toBe("idle");
  expect(desk.store.workflow.taskHasStages(followTask)).toBe(false);
  expect(desk.store.runs.listStageRuns(followTask)).toEqual([]);
});

async function template(desk: Desk, auth: Auth, name: string, stages: unknown[], catalogConnectionId?: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name, stages, ...(catalogConnectionId ? { catalogConnectionId } : {}),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const body = await readJson<{ template: { id: string } }>(response);
  return body.template.id;
}

async function issue(desk: Desk, auth: Auth): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(response.status).toBe(201);
  return (await readJson<{ secret: string }>(response)).secret;
}

function json(desk: Desk, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}

function agent(desk: Desk, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  }));
}

async function rpc(desk: Desk, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: withStoredRpcVersion(desk.store, method, params) }),
  });
  return response.json() as Promise<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>;
}

async function readJson<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}
