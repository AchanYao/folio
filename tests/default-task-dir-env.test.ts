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

const GIT_OCEAN = { id: "p_ocean", name: "ocean", rootPath: "d:\\code\\ocean", kind: "git" };
const SCRATCH = { id: "p_scratch", name: "paseo-scratch", rootPath: "D:\\paseo-scratch", kind: "directory" };
const SCHEDULED = { id: "p_scheduled", name: "paseo-scheduled-tasks", rootPath: "D:\\Code\\paseo-scheduled-tasks", kind: "directory" };
const TASKS_DIR = "C:\\Users\\u\\.folio\\tasks";

function catalog(model: string, projects: Array<{ id: string; name: string; rootPath: string; kind: string }>) {
  return {
    providers: [{
      id: "omp", label: "Omp", enabled: true, status: "ok", modes: [{ id: "agent", label: "Agent" }, { id: "unattended", label: "Unattended", isUnattended: true }],
      models: [{ id: model, label: model, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
    }],
    profiles: [],
    projects,
    workspaces: [],
  };
}

describe("zero-config default task directory resolution", () => {
  it("never falls into a Git repo, falls back to a non-Git scratch directory, then creates ~/.folio/tasks idempotently without writing the default project", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const hostA = await createWatch(desk, auth, "A", "2026-01-01T00:00:00.000Z");
    const hostB = await createWatch(desk, auth, "B", "2026-01-01T00:00:01.000Z");
    const first = await createAndStart(desk, auth, "零配置回退目录");
    session.catalogResults.push(catalog("model-a", [GIT_OCEAN]), catalog("model-b", [SCRATCH]));
    session.defaultTaskDirectoryResults.push(null, null);
    expect(first.created.status).toBe(201);
    expect((await first.start).status).toBe(200);
    const firstStage = desk.store.workflow.listTaskStages(first.taskId)[0]!;
    expect(firstStage).toMatchObject({ name: "任务分发", connection_id: hostB, cwd: "D:\\paseo-scratch" });
    expect(JSON.parse(firstStage.model_candidates_json)).toEqual([
      { provider: "omp/model-b", modeId: "unattended", thinkingOptionId: "high" },
    ]);
    expect(session.defaultTaskDirectoryCalls).toBe(2);
    expect(desk.store.tasks.getProject(DEFAULT_PROJECT_ID)).toMatchObject({ default_connection_id: null, default_cwd: "" });

    // Ensure creates ~/.folio/tasks when no host has a special directory; the second host wins after the first fails.
    session.catalogResults.push(catalog("model-a", [GIT_OCEAN]), catalog("model-b", [SCHEDULED]));
    session.defaultTaskDirectoryResults.push(null, TASKS_DIR);
    const created = await createAndStart(desk, auth, "自动创建 tasks");
    expect((await created.start).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(created.taskId)[0]).toMatchObject({ connection_id: hostB, cwd: TASKS_DIR });
    expect(session.defaultTaskDirectoryCalls).toBe(4);

    // Next start tries higher-ranked hostA first (one ensure attempt, returning null) before reusing hostB's existing ~/.folio/tasks.
    session.catalogResults.push(
      catalog("model-a", [GIT_OCEAN]),
      catalog("model-b", [{ id: "p_tasks", name: "folio-task", rootPath: TASKS_DIR, kind: "directory" }]),
    );
    const repeated = await createAndStart(desk, auth, "顺延复用已有 tasks");
    expect((await repeated.start).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(repeated.taskId)[0]).toMatchObject({ connection_id: hostB, cwd: TASKS_DIR });
    expect(session.defaultTaskDirectoryCalls).toBe(5);
    expect(desk.store.tasks.getProject(DEFAULT_PROJECT_ID)).toMatchObject({ default_connection_id: null, default_cwd: "" });

    // Once the higher-ranked host itself has ~/.folio/tasks, it is picked directly with no write RPC.
    session.catalogResults.push(
      catalog("model-a", [{ id: "p_tasks_a", name: "folio-task", rootPath: TASKS_DIR, kind: "directory" }]),
    );
    const directReuse = await createAndStart(desk, auth, "复用排前宿主机的已有 tasks");
    expect((await directReuse.start).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(directReuse.taskId)[0]).toMatchObject({ connection_id: hostA, cwd: TASKS_DIR });
    expect(session.defaultTaskDirectoryCalls).toBe(5);
    expect(hostA).not.toBe(hostB);
  });

  it("rejects Git-only hosts even with observed Cwds, while explicit default or dispatch paths still win", async () => {
    const desk = await setupDesk();
    opened.push(desk);
    const { auth, session } = desk;
    const hostA = await createWatch(desk, auth, "A", "2026-01-01T00:00:00.000Z");
    await createWatch(desk, auth, "B", "2026-01-01T00:00:01.000Z");
    desk.store.db.prepare("INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)")
      .run(hostA, "agt_business", JSON.stringify({ cwd: "d:\\code\\ocean" }), "2026-01-01T00:00:02.000Z");

    session.catalogResults.push(catalog("model-a", [GIT_OCEAN]), catalog("model-b", [{ ...GIT_OCEAN, id: "p_ocean2", rootPath: "D:\\code\\ocean2" }]));
    session.defaultTaskDirectoryResults.push(null, null);
    const blocked = await createAndStart(desk, auth, "全是 Git 仓");
    expect(blocked.created.status).toBe(201);
    const blockedResponse = await blocked.start;
    expect(blockedResponse.status).toBe(400);
    const blockedError = await blockedResponse.json() as { error: { code: string; message: string; hint?: string } };
    expect(blockedError.error.code).toBe("stage_env_missing");
    expect(blockedError.error.message).toContain("缺工作目录");
    expect(blockedError.error.hint ?? "").toContain("cwd");
    expect(blockedError.error.message).toContain("设置 → 任务分发");
    expect(desk.store.workflow.listTaskStages(blocked.taskId)).toHaveLength(0);
    expect(desk.store.runs.listStageRuns(blocked.taskId)).toHaveLength(0);
    expect(desk.store.tasks.getTask(blocked.taskId)?.workflow_state).toBe("idle");
    const ensureAfterBlocked = session.defaultTaskDirectoryCalls;

    // Compatible default project default_cwd is priority 1 and does not call ensure.
    expect((await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, { defaultCwd: "/work/preset" })).status).toBe(200);
    const preset = await createAndStart(desk, auth, "默认项目目录优先");
    expect((await preset.start).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(preset.taskId)[0]).toMatchObject({ connection_id: hostA, cwd: "/work/preset", provider: "omp/model-a" });
    expect(session.defaultTaskDirectoryCalls).toBe(ensureAfterBlocked);

    // Explicit dispatch config cwd is highest priority.
    expect((await send(desk, auth, "PATCH", `/api/projects/${DEFAULT_PROJECT_ID}`, { defaultCwd: "" })).status).toBe(200);
    const config = await (await send(desk, auth, "GET", "/api/settings/dispatch")).json() as { version: number };
    expect((await send(desk, auth, "PATCH", "/api/settings/dispatch", { version: config.version, enabled: true, cwd: "/work/explicit" })).status).toBe(200);
    const explicit = await createAndStart(desk, auth, "显式分发目录优先");
    expect((await explicit.start).status).toBe(200);
    expect(desk.store.workflow.listTaskStages(explicit.taskId)[0]).toMatchObject({ connection_id: hostA, cwd: "/work/explicit" });
    expect(session.defaultTaskDirectoryCalls).toBe(ensureAfterBlocked);
    expect(desk.store.tasks.getProject(DEFAULT_PROJECT_ID)).toMatchObject({ default_connection_id: null, default_cwd: "" });

    // Setup task shares the same safe resolver: Git-only hosts leave cwd missing.
    session.catalogResults.push(catalog("model-a", [GIT_OCEAN]), catalog("model-b", [{ ...GIT_OCEAN, id: "p_ocean2" }]));
    session.defaultTaskDirectoryResults.push(null, null);
    const setupResponse = await send(desk, auth, "POST", "/api/setup-task", {});
    expect(setupResponse.status).toBe(201);
    const setupBody = await setupResponse.json() as { task: { id: string }; missingConfig: string[] };
    expect(setupBody.missingConfig).toContain("cwd");
    expect(desk.store.workflow.listTaskStages(setupBody.task.id)[0]?.cwd).toBeFalsy();
  });
});

async function setupDesk(): Promise<Desk> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  const auth = await login(desk.app, desk.passphrase);
  return { ...desk, auth };
}

async function createWatch(desk: OpenedFolio, auth: Auth, name: string, createdAt: string): Promise<string> {
  const created = await send(desk, auth, "POST", "/api/connections", { name, url: `ws://127.0.0.1:${name === "A" ? 6767 : 6768}/ws` });
  expect(created.status).toBe(201);
  const id = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await send(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  desk.store.db.prepare("UPDATE connections SET created_at = ? WHERE id = ?").run(createdAt, id);
  return id;
}

async function createAndStart(desk: OpenedFolio, auth: Auth, title: string): Promise<{ created: Response; taskId: string; start: Promise<Response> }> {
  const created = await send(desk, auth, "POST", "/api/tasks", { title });
  const body = await created.json() as { task: { id: string } };
  return { created, taskId: body.task.id, start: send(desk, auth, "POST", `/api/tasks/${body.task.id}/start`, {}) };
}

function send(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(withStoredVersion(desk.store, method, pathname, body)) }),
  })));
}