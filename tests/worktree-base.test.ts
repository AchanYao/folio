import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { OfficialSession } from "../server/paseo/official.js";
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

type BranchSuggestions = {
  branches: string[];
  branchDetails?: Array<{ name: string; committerDate: number; hasLocal?: boolean }>;
  error: string | null;
};

class BranchSession extends FakeSession {
  branchSuggestions: BranchSuggestions = { branches: [], error: null };
  branchCalls: Array<{ cwd: string; limit: number; query?: string; refMode?: string }> = [];

  async getBranchSuggestions(options: { cwd: string; limit: number; query?: string; refMode?: string }): Promise<BranchSuggestions> {
    this.branchCalls.push(options);
    return this.branchSuggestions;
  }
}

describe("project worktree base", () => {
  it("localizes the adapter capability error but preserves daemon branch errors verbatim", async () => {
    const session = new FakeSession();
    const officialWithoutDaemon = new OfficialSession({} as ConstructorParameters<typeof OfficialSession>[0]);
    const branchSuggestions = vi.spyOn(session, "getBranchSuggestions");
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const id = await connect(desk, auth);
    const zh = "这条连接不能读取分支。";
    const en = "This connection cannot read branches.";
    // Same string in both sources: it is ownership, not the message text, that decides translation.
    for (const external of [false, true]) {
      if (external) branchSuggestions.mockResolvedValue({ branches: [], error: zh });
      else branchSuggestions.mockImplementation((options) => officialWithoutDaemon.getBranchSuggestions(options));
      for (const language of ["en", "zh-CN", undefined]) {
        const response = await desk.app.request(`http://localhost/api/connections/${id}/branches?cwd=/work/tree`, authed(auth, {
          headers: language ? { "x-folio-language": language } : undefined,
        }));
        expect(response.status).toBe(502);
        expect(await response.json()).toEqual({ error: {
          code: external ? "paseo_error" : "paseo_unavailable", message: !external && language === "en" ? en : zh,
          ...(!external && language ? { translations: { "zh-CN": { message: zh }, en: { message: en } } } : {}),
        } });
      }
    }
  });

  it("adds a null column for a project row that predates worktree_base", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-worktree-base-old-"));
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      default_template_id TEXT,
      default_connection_id TEXT,
      default_cwd TEXT NOT NULL DEFAULT '',
      max_concurrency INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    raw.prepare(
      "INSERT INTO projects(id, name, summary, default_cwd, max_concurrency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("prj_old", "旧项目", "", "/work/app", 0, "t", "t");
    raw.close();

    const store = new FolioStore(file);
    const columns = store.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === "worktree_base")).toBe(true);
    expect(store.tasks.getProject("prj_old")?.worktree_base).toBeNull();
    store.close();
    const again = new FolioStore(file);
    expect(again.tasks.getProject("prj_old")?.worktree_base).toBeNull();
    again.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("stores a ref as given, clears with an empty string or null, and rejects a non-string", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/projects", { name: "基线" });
    expect(created.status).toBe(201);
    const projectId = (await readProject(created)).id;
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBeNull();

    const saved = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" });
    expect(saved.status).toBe(200);
    expect((await readProject(saved)).worktreeBase).toBe("origin/dev");
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBe("origin/dev");

    const spaced = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: " origin/dev" });
    expect(spaced.status).toBe(200);
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBe(" origin/dev");

    const exact = "b".repeat(200);
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: exact })).status).toBe(200);
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBe(exact);

    const tooLong = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "c".repeat(201) });
    expect(tooLong.status).toBe(400);
    expect((await errorOf(tooLong)).code).toBe("bad_field");
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBe(exact);

    const untouched = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { name: "改名" });
    expect(untouched.status).toBe(200);
    const renamed = await projectOf(desk, auth, projectId);
    expect(renamed.worktreeBase).toBe(exact);
    expect(renamed.name).toBe("改名");

    const cleared = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "" });
    expect(cleared.status).toBe(200);
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBeNull();

    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/main" })).status).toBe(200);
    const nulled = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: null });
    expect(nulled.status).toBe(200);
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBeNull();

    const number = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: 12 });
    expect(number.status).toBe(400);
    expect((await errorOf(number)).code).toBe("bad_field");
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBeNull();

    const offline = await json(desk, auth, "POST", "/api/connections", { name: "离线", url: "ws://127.0.0.1:6767/ws" });
    expect(offline.status).toBe(201);
    const withoutHost = await json(desk, auth, "PATCH", `/api/projects/${projectId}`, {
      defaultConnectionId: await idOf(offline, "connection"),
      worktreeBase: "origin/dev",
    });
    expect(withoutHost.status).toBe(200);
    expect((await projectOf(desk, auth, projectId)).worktreeBase).toBe("origin/dev");
  });

  it("accepts the same field on admin create and update, and publishes it as string or null", async () => {
    const desk = await boot(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const admin = await issueAdmin(desk, auth);
    const created = await agentJson(desk, admin, "POST", "/api/agent/v1/projects", { name: "管理端" });
    expect(created.status).toBe(201);
    const createdProject = await readProject(created);
    expect(createdProject.worktreeBase).toBeNull();

    const listed = await agentJson(desk, admin, "GET", "/api/agent/v1/projects");
    expect((await listedProject(listed, createdProject.id)).worktreeBase).toBeNull();

    const withBase = await agentJson(desk, admin, "POST", "/api/agent/v1/projects", { name: "带基线", worktreeBase: "origin/dev" });
    expect(withBase.status).toBe(201);
    const withBaseProject = await readProject(withBase);
    expect(withBaseProject.worktreeBase).toBe("origin/dev");

    const cleared = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${withBaseProject.id}`, { worktreeBase: "" });
    expect(cleared.status).toBe(200);
    expect((await readProject(cleared)).worktreeBase).toBeNull();

    const bad = await agentJson(desk, admin, "PATCH", `/api/agent/v1/projects/${withBaseProject.id}`, { worktreeBase: 7 });
    expect(bad.status).toBe(400);
    expect((await errorOf(bad)).code).toBe("bad_field");

    const viaTool = await rpc(desk, admin, "update_project", { id: withBaseProject.id, worktreeBase: "" });
    expect(toolCode(viaTool)).toBeNull();
    expect(toolProject(viaTool).worktreeBase).toBeNull();
    const viaNumber = await rpc(desk, admin, "update_project", { id: withBaseProject.id, worktreeBase: 7 });
    expect(toolCode(viaNumber)).toBe("bad_field");

    const tools = toolList(await rpc(desk, admin, "tools/list", {}));
    const update = tools.find((tool) => tool.name === "update_project");
    const field = update?.inputSchema.properties.worktreeBase;
    expect(fieldType(field)).toEqual(["string", "null"]);
    expect(JSON.stringify(field)).not.toMatch(/oneOf|anyOf|allOf/);
    expect(tools.find((tool) => tool.name === "create_project")?.inputSchema.properties.worktreeBase).toBeTruthy();
    expect(tools.some((tool) => tool.name.includes("branch"))).toBe(false);
  });

  it("omits base when the project baseline is null", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "空基线", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, projectId, "空基线", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree).toEqual({
      mode: "branch-off",
      newBranch: expect.stringMatching(/^folio\//),
    });
    expect(session.creates[0]?.options.worktree).not.toHaveProperty("base");
  });

  it("uses the project ref changed after the task was created", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "改后再开", connectionId, "/work/app");
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, projectId, "改后再开", templateId);
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree).toEqual({
      mode: "branch-off",
      newBranch: expect.stringMatching(/^folio\//),
      base: "origin/dev",
    });
  });

  it("does not attach a worktree when isolation is off", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "不开", connectionId, "/work/app");
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" })).status).toBe(200);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, false)]);
    const taskId = await makeTask(desk, auth, projectId, "不开", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree).toBeUndefined();
    expect(session.creates[0]?.options).not.toHaveProperty("base");
  });

  it("reuses the owner workspace without sending base again", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_owner";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "来源重试", connectionId, "/work/app");
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" })).status).toBe(200);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true)]);
    const taskId = await makeTask(desk, auth, projectId, "来源重试", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree?.base).toBe("origin/dev");
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const parked = desk.store.tasks.getTask(taskId)!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${parked.current_stage_id}/reject`, {
      reason: "沿用工作区重新交付", expectedRunId: parked.current_run_id,
    })).status).toBe(200);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_owner");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(JSON.stringify(session.creates[1]?.options)).not.toContain("origin/dev");
  });

  it("does not send base when a later stage reuses the owner workspace", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.createdWorkspaceId = "ws_dev";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "跟随", connectionId, "/work/app");
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" })).status).toBe(200);
    const templateId = await makeTemplate(desk, auth, [agent("开发", 0, true), agent("审查", 1, false)]);
    const taskId = await makeTask(desk, auth, projectId, "跟随", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates[0]?.options.worktree).toEqual({
      mode: "branch-off",
      newBranch: expect.stringMatching(/^folio\//),
      base: "origin/dev",
    });
    await deliverCurrent(desk, taskId);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_dev");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(JSON.stringify(session.creates[1]?.options)).not.toContain("origin/dev");
  });

  it("still sends the project ref when another directory branch-offs on its own", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, "别的目录", connectionId, "/work/app");
    expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { worktreeBase: "origin/dev" })).status).toBe(200);
    const templateId = await makeTemplate(desk, auth, [
      agent("开发", 0, true),
      agent("文档", 1, true, { cwd: "/work/docs" }),
    ]);
    const taskId = await makeTask(desk, auth, projectId, "别的目录", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await deliverCurrent(desk, taskId);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.cwd).toBe("/work/docs");
    expect(session.creates[1]?.options.worktree).toEqual({
      mode: "branch-off",
      newBranch: expect.stringMatching(/^folio\//),
      base: "origin/dev",
    });
  });

  it("returns branch suggestions unchanged, and fails closed when the host or Paseo does", async () => {
    const session = new BranchSession();
    session.branchSuggestions = {
      branches: ["origin/dev", "main", "origin/dev"],
      branchDetails: [{ name: "main", committerDate: 10, hasLocal: true }],
      error: null,
    };
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);

    const offline = await json(desk, auth, "POST", "/api/connections", { name: "离线", url: "ws://127.0.0.1:6767/ws" });
    const offlineId = await idOf(offline, "connection");
    const notLive = await desk.app.request(`http://localhost/api/connections/${offlineId}/branches?cwd=${encodeURIComponent("/work/app")}`, authed(auth));
    expect(notLive.status).toBe(409);
    expect((await errorOf(notLive)).code).toBe("not_live");

    const missingCwd = await desk.app.request(`http://localhost/api/connections/${connectionId}/branches`, authed(auth));
    expect(missingCwd.status).toBe(400);
    expect((await errorOf(missingCwd)).code).toBe("bad_field");
    const blankCwd = await desk.app.request(`http://localhost/api/connections/${connectionId}/branches?cwd=${encodeURIComponent("  ")}`, authed(auth));
    expect(blankCwd.status).toBe(400);
    expect((await errorOf(blankCwd)).code).toBe("bad_field");

    const missing = await desk.app.request("http://localhost/api/connections/con_missing/branches?cwd=/work/app", authed(auth));
    expect(missing.status).toBe(404);

    const ok = await desk.app.request(`http://localhost/api/connections/${connectionId}/branches?cwd=${encodeURIComponent("/work/app")}`, authed(auth));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      branches: ["origin/dev", "main", "origin/dev"],
      branchDetails: [{ name: "main", committerDate: 10, hasLocal: true }],
    });
    expect(session.branchCalls).toEqual([{ cwd: "/work/app", limit: 200 }]);
    expect(session.branchCalls[0]).not.toHaveProperty("query");
    expect(session.branchCalls[0]).not.toHaveProperty("refMode");

    session.branchSuggestions = { branches: ["secret-half"], error: "仓库不存在" };
    const failed = await desk.app.request(`http://localhost/api/connections/${connectionId}/branches?cwd=${encodeURIComponent("/missing")}`, authed(auth));
    expect(failed.status).toBe(502);
    const failedBody: unknown = await failed.json();
    expect(failedBody).not.toHaveProperty("branches");
    expect(JSON.stringify(failedBody)).not.toContain("secret-half");
    expect(errorMessage(failedBody)).toBe("仓库不存在");

    const admin = await issueAdmin(desk, auth);
    const hidden = await agentJson(desk, admin, "GET", `/api/agent/v1/connections/${connectionId}/branches?cwd=/work/app`);
    expect(hidden.status).toBe(404);
  });
});

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-worktree-base-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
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

async function projectOf(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string): Promise<{ name: string; worktreeBase: string | null }> {
  const response = await desk.app.request("http://localhost/api/projects", authed(auth));
  expect(response.status).toBe(200);
  return listedProject(response, projectId);
}

async function listedProject(response: Response, projectId: string): Promise<{ name: string; worktreeBase: string | null }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("projects" in body) || !Array.isArray(body.projects)) throw new Error("missing projects");
  const project = body.projects.find((item: unknown) => item && typeof item === "object" && "id" in item && item.id === projectId);
  return asProject(project);
}

async function readProject(response: Response): Promise<{ id: string; name: string; worktreeBase: string | null }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("project" in body)) throw new Error("missing project");
  return asProject(body.project);
}

function asProject(value: unknown): { id: string; name: string; worktreeBase: string | null } {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") throw new Error("missing project");
  if (!("worktreeBase" in value)) throw new Error("missing worktreeBase");
  if (value.worktreeBase !== null && typeof value.worktreeBase !== "string") throw new Error("bad worktreeBase");
  const name = "name" in value && typeof value.name === "string" ? value.name : "";
  return { id: value.id, name, worktreeBase: value.worktreeBase };
}

async function errorOf(response: Response): Promise<{ code?: string; message?: string }> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("error" in body)) return {};
  const error = body.error;
  if (!error || typeof error !== "object") return {};
  return {
    code: "code" in error && typeof error.code === "string" ? error.code : undefined,
    message: "message" in error && typeof error.message === "string" ? error.message : undefined,
  };
}

async function idOf(response: Response, key: "connection" | "project"): Promise<string> {
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new Error(`missing ${key}`);
  const row = key === "connection"
    ? ("connection" in body ? body.connection : null)
    : ("project" in body ? body.project : null);
  if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string") throw new Error(`missing ${key}`);
  return row.id;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const id = await idOf(created, "connection");
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, cwd: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: cwd,
  });
  expect(response.status).toBe(201);
  return idOf(response, "project");
}

function agent(name: string, position: number, isolate: boolean, extra: { cwd?: string | null } = {}) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    isolateWorkspace: isolate,
    autoAdvance: true,
    connectionId: null,
    cwd: extra.cwd ?? null,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
  };
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", { name: `模板-${stages.length}`, stages, reuseStageAgent: false, catalogConnectionId: catalogConnectionFor(desk.store) });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("template" in body)) throw new Error("missing template");
  const template = body.template;
  if (!template || typeof template !== "object" || !("id" in template) || typeof template.id !== "string") throw new Error("missing template");
  return template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("task" in body)) throw new Error("missing task");
  const task = body.task;
  if (!task || typeof task !== "object" || !("id" in task) || typeof task.id !== "string") throw new Error("missing task");
  return task.id;
}

async function deliverCurrent(desk: OpenedFolio, taskId: string): Promise<void> {
  const task = desk.store.tasks.getTask(taskId);
  const runId = task?.current_run_id;
  if (!runId) throw new Error("missing run");
  await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "阶段", stageRunId: runId }, { summary: "交付" });
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<{ task: { workflowState: string } }> {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("task" in body) || !body.task || typeof body.task !== "object" || !("workflowState" in body.task) || typeof body.task.workflowState !== "string") {
    throw new Error("bad task");
  }
  return { task: { workflowState: body.task.workflowState } };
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
  const tokenBody: unknown = await token.json();
  if (!tokenBody || typeof tokenBody !== "object" || !("secret" in tokenBody) || typeof tokenBody.secret !== "string") throw new Error("missing token");
  return tokenBody.secret;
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

function toolProject(body: unknown): { worktreeBase: string | null } {
  const parsed = toolRecord(body);
  if (!parsed.project || typeof parsed.project !== "object" || !("worktreeBase" in parsed.project)) throw new Error("missing worktreeBase");
  if (parsed.project.worktreeBase !== null && typeof parsed.project.worktreeBase !== "string") throw new Error("bad worktreeBase");
  return { worktreeBase: parsed.project.worktreeBase };
}

function toolRecord(body: unknown): { code?: unknown; project?: unknown } {
  if (!body || typeof body !== "object" || !("result" in body)) return {};
  const result = body.result;
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return {};
  const text = result.content[0];
  if (!text || typeof text !== "object" || !("text" in text) || typeof text.text !== "string") return {};
  const parsed: unknown = JSON.parse(text.text);
  if (!parsed || typeof parsed !== "object") return {};
  return parsed;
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

function errorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || !("error" in body)) return undefined;
  const error = body.error;
  if (!error || typeof error !== "object" || !("message" in error) || typeof error.message !== "string") return undefined;
  return error.message;
}
