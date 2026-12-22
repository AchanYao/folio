import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, cleanup, FakeSession, login, withStoredVersion } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession; auth: Auth };

const MODEL_A = { provider: "omp/a-model", modeId: null, thinkingOptionId: null };
const MODEL_B = { provider: "omp/b-model", modeId: null, thinkingOptionId: null };

describe("dispatch host and path resolution", () => {
  it("validates candidate host bindings and auto-detects the first live pinned host with filtered candidates", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth } = desk;
    const liveHost = await watchHost(desk, auth, "在线机");
    const offlineHost = await createHost(desk, auth, "离线机");
    const admin = await adminToken(desk, auth);

    const mismatch = await send(desk, auth, "PATCH", "/api/settings/dispatch", {
      version: 0,
      connectionId: liveHost,
      modelCandidates: [{ ...MODEL_B, connectionId: offlineHost }],
    });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json() as { error: { code: string } }).error.code).toBe("bad_field");

    const missingHost = await send(desk, auth, "PATCH", "/api/settings/dispatch", {
      version: 0,
      modelCandidates: [{ ...MODEL_B, connectionId: "con_missing" }],
    });
    expect(missingHost.status).toBe(400);
    expect((await missingHost.json() as { error: { code: string } }).error.code).toBe("bad_field");

    const saved = await send(desk, auth, "PATCH", "/api/settings/dispatch", {
      version: 0,
      connectionId: null,
      modelCandidates: [
        { ...MODEL_B, connectionId: offlineHost },
        { ...MODEL_A, connectionId: liveHost },
        { provider: "omp/free-model" },
      ],
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      version: 1,
      connectionId: null,
      modelCandidates: [
        { ...MODEL_B, connectionId: offlineHost },
        { ...MODEL_A, connectionId: liveHost },
        { provider: "omp/free-model" },
      ],
    });

    const created = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "按候选宿主机分发", autoStart: true });
    expect(created.status).toBe(201);
    const body = await created.json() as { task: { id: string }; started: boolean };
    expect(body.started).toBe(true);
    const stage = desk.store.workflow.listTaskStages(body.task.id)[0]!;
    expect(stage).toMatchObject({ name: "任务分发", connection_id: liveHost, provider: MODEL_A.provider });
    expect(JSON.parse(stage.model_candidates_json)).toEqual([MODEL_A, { provider: "omp/free-model", modeId: null, thinkingOptionId: null }]);
  });

  it("falls back dispatch cwd from compatible default project cwd, then same-name host project, then first non-temp project", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const hostA = await watchHost(desk, auth, "甲");
    const hostB = await createHost(desk, auth, "乙");
    const admin = await adminToken(desk, auth);

    session.catalog = {
      providers: [{ id: "omp", label: "Omp", enabled: true, status: "ok", modes: [], models: [{ id: "a-model", label: "A" }] }],
      workspaces: [],
      projects: [
        { id: "p_other", name: "Other", rootPath: "/work/other", kind: "directory" },
        { id: "p_default", name: "folio-task", rootPath: "/work/folio-task-on-a", kind: "directory" },
      ],
    };
    expect((await send(desk, auth, "PATCH", "/api/settings/dispatch", {
      version: 0, enabled: true, connectionId: hostA, cwd: "", modelCandidates: [MODEL_A],
    })).status).toBe(200);

    // Cross-host default project cwd is ignored; the matching host project name wins.
    expect((await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: hostB, defaultCwd: "/work/for-b",
    })).status).toBe(200);
    const createdName = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "同名项目目录", autoStart: true });
    const nameBody = await createdName.json() as { task: { id: string }; started: boolean };
    expect(nameBody.started).toBe(true);
    expect(desk.store.workflow.listTaskStages(nameBody.task.id)[0]).toMatchObject({ cwd: "/work/folio-task-on-a", connection_id: hostA });

    // Compatible default project cwd wins over catalog projects.
    expect((await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: hostA, defaultCwd: "/work/default-a",
    })).status).toBe(200);
    const createdDefault = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "默认项目目录", autoStart: true });
    const defaultBody = await createdDefault.json() as { task: { id: string }; started: boolean };
    expect(defaultBody.started).toBe(true);
    expect(desk.store.workflow.listTaskStages(defaultBody.task.id)[0]).toMatchObject({ cwd: "/work/default-a", connection_id: hostA });

    // No compatible default cwd and no matching project name: first non-temp worktree project path.
    session.catalog = {
      ...session.catalog,
      projects: [
        { id: "p_temp", name: "folio-task", rootPath: "/tmp/worktrees/temp", kind: "directory" },
        { id: "p_first", name: "First", rootPath: "/work/first", kind: "directory" },
      ],
    };
    expect((await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, {
      defaultConnectionId: hostB, defaultCwd: "/work/for-b",
    })).status).toBe(200);
    const createdFirst = await agent(desk, admin, "POST", "/api/agent/v1/tasks", { title: "首个目录", autoStart: true });
    const firstBody = await createdFirst.json() as { task: { id: string }; started: boolean };
    expect(firstBody.started).toBe(true);
    expect(desk.store.workflow.listTaskStages(firstBody.task.id)[0]).toMatchObject({ cwd: "/work/first", connection_id: hostA });
  });
});

async function setupDesk(): Promise<Desk> {
  const session = new FakeSession();
  session.catalog = {
    providers: [{ id: "omp", label: "Omp", enabled: true, status: "ok", modes: [], models: [{ id: "a-model", label: "A" }] }],
    workspaces: [],
    projects: [{ id: "app", name: "App", rootPath: "/work/app", kind: "directory" }],
  };
  const desk = await boot({ session });
  const auth = await login(desk.app, desk.passphrase);
  return { ...desk, auth };
}

async function createHost(desk: OpenedFolio, auth: Auth, name: string): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name, url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  return ((await created.json()) as { connection: { id: string } }).connection.id;
}

async function watchHost(desk: OpenedFolio, auth: Auth, name: string): Promise<string> {
  const id = await createHost(desk, auth, name);
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function adminToken(desk: OpenedFolio, auth: Auth): Promise<string> {
  const minted = await send(desk, auth, "POST", "/api/tokens", { name: "管理" });
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { secret: string }).secret;
}

function send(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}

function agent(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}