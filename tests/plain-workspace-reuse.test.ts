import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import type { CreateAgentOptions } from "../server/paseo/official.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent, withStoredVersion } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type RejectMode = "gone" | "generic" | "unknown" | "not_sent";

function trackCreates(session: FakeSession): { attempts: Array<string | undefined>; reject: { id: string | null; mode: RejectMode | null } } {
  const create = session.createAgent.bind(session);
  const attempts: Array<string | undefined> = [];
  const reject: { id: string | null; mode: RejectMode | null } = { id: null, mode: null };
  let minted = 0;
  session.createAgent = async (options: CreateAgentOptions) => {
    attempts.push(options.workspaceId);
    if (reject.mode && options.workspaceId === reject.id) {
      if (reject.mode === "not_sent") {
        reject.mode = null;
        throw Object.assign(new Error("Transport not connected"), { code: "not_live" });
      }
      if (reject.mode === "gone") throw new Error(`Workspace not found: ${options.workspaceId}`);
      if (reject.mode === "unknown") throw Object.assign(new Error("Transport closed"), { code: "unknown" });
      throw new Error("provider said no");
    }
    if (!options.workspaceId) {
      minted += 1;
      session.createdWorkspaceId = `ws_mint_${minted}`;
    }
    return create(options);
  };
  return { attempts, reject };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-plain-workspace-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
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

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url });
  expect(created.status).toBe(201);
  const body: unknown = await created.json();
  const id = body && typeof body === "object" && "connection" in body && body.connection && typeof body.connection === "object" && "id" in body.connection
    ? body.connection.id : null;
  if (typeof id !== "string") throw new Error("missing connection");
  expect((await json(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
  return id;
}

async function makeProject(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  connectionId: string,
  cwd: string,
  worktreeEnabled = false,
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "普通目录",
    defaultConnectionId: connectionId,
    defaultCwd: cwd,
    maxConcurrency: 0,
    worktreeEnabled,
  });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  const id = body && typeof body === "object" && "project" in body && body.project && typeof body.project === "object" && "id" in body.project
    ? body.project.id : null;
  if (typeof id !== "string") throw new Error("missing project");
  return id;
}

function agent(
  name: string,
  position: number,
  extra: { cwd?: string | null; connectionId?: string | null; isolate?: boolean; autoAdvance?: boolean; providers?: string[] } = {},
) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    isolateWorkspace: extra.isolate ?? false,
    autoAdvance: extra.autoAdvance ?? true,
    connectionId: extra.connectionId ?? null,
    cwd: extra.cwd ?? null,
    modelCandidates: (extra.providers ?? ["omp/viate/grok-4.7"]).map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
  };
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[], archive = false): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages.length}`,
    stages,
    catalogConnectionId: catalogConnectionFor(desk.store),
    reuseStageAgent: false,
    ...(archive ? { archiveAgentOnStageDeliver: true, archiveWorkspaceOnWorkflowComplete: true } : {}),
  });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  const id = body && typeof body === "object" && "template" in body && body.template && typeof body.template === "object" && "id" in body.template
    ? body.template.id : null;
  if (typeof id !== "string") throw new Error("missing template");
  return id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, templateId: string, title = "同目录"): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const body: unknown = await response.json();
  const id = body && typeof body === "object" && "task" in body && body.task && typeof body.task === "object" && "id" in body.task
    ? body.task.id : null;
  if (typeof id !== "string") throw new Error("missing task");
  return id;
}

async function deliver(desk: OpenedFolio, taskId: string): Promise<void> {
  const runId = desk.store.tasks.getTask(taskId)?.current_run_id;
  if (!runId) throw new Error("missing run");
  await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "阶段", stageRunId: runId }, { summary: "交付" });
  await desk.bridge.drain();
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage launches and Paseo retries use the platform clock. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 15);
    await promise;
  }
}

async function start(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<void> {
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
}

it("reuses one ordinary workspace for later stages and keeps each stage's agent", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  const { attempts } = trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [agent("开发", 0), agent("审查", 1, { cwd: "/work/app/" })]);
  const taskId = await makeTask(desk, auth, projectId, templateId);
  await start(desk, auth, taskId);
  await until(() => session.creates.length === 1);
  expect(session.creates[0]?.options.workspaceId).toBeUndefined();
  expect(session.creates[0]?.options.worktree).toBeUndefined();
  const first = desk.store.runs.listStageRuns(taskId)[0];
  expect(first).toMatchObject({ paseo_workspace_id: "ws_mint_1", workspace_created_by_folio: 1 });

  await deliver(desk, taskId);
  await until(() => session.creates.length === 2);
  expect(session.creates[1]?.options.workspaceId).toBe("ws_mint_1");
  expect(session.creates[1]?.options.worktree).toBeUndefined();
  expect(session.creates[1]?.options.cwd).toBe("/work/app/");
  expect(session.creates[1]?.agentId).not.toBe(session.creates[0]?.agentId);
  const second = desk.store.runs.listStageRuns(taskId).at(-1);
  expect(second).toMatchObject({ paseo_workspace_id: "ws_mint_1", workspace_created_by_folio: 0 });
  expect(attempts.filter((id) => id === undefined)).toEqual([undefined]);
});

it("returns to the same ordinary workspace after a human stage, a delay, a reject, and a model rebuild", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [
    agent("开发", 0),
    { name: "验收", kind: "human_only", position: 1, promptTemplate: "看" },
    { name: "等待", kind: "delay", position: 2, delaySeconds: 60 },
    agent("审查", 3, { providers: ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"] }),
  ]);
  const taskId = await makeTask(desk, auth, projectId, templateId);
  await start(desk, auth, taskId);
  await deliver(desk, taskId);
  const human = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "验收");
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${human?.id}/approve`, {
    summary: "人过",
    expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
  })).status).toBe(200);
  const waiting = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "等待");
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${waiting?.id}/approve`, {
    summary: "不等",
    expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
  })).status).toBe(200);
  await until(() => session.creates.length === 2);
  expect(session.creates[1]?.options.workspaceId).toBe("ws_mint_1");
  expect(session.creates[1]?.options.worktree).toBeUndefined();
  expect(session.creates[1]?.agentId).not.toBe(session.creates[0]?.agentId);

  session.releaseWait({ status: "idle", error: null, lastMessage: "开发回合" });
  session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
  await until(() => session.creates.length === 3);
  expect(session.creates[2]?.options.workspaceId).toBe("ws_mint_1");
  expect(session.creates[2]?.options.worktree).toBeUndefined();
  expect(session.creates[2]?.agentId).not.toBe(session.creates[1]?.agentId);

  const parked = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
  session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
  await until(() => desk.store.tasks.getTask(taskId)?.workflow_state === "awaiting_delivery");
  const review = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "审查");
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${review?.id}/reject`, {
    reason: "重做审查",
    expectedRunId: parked,
  })).status).toBe(200);
  await until(() => session.creates.length === 4);
  expect(session.creates[3]?.options.workspaceId).toBe("ws_mint_1");
  expect(session.creates[3]?.options.worktree).toBeUndefined();
  expect(new Set(session.creates.map((create) => create.agentId)).size).toBe(4);
});

it("does not reuse across tasks, directories, connections, or a retargeted endpoint", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const left = await connect(desk, auth);
  const right = await connect(desk, auth, "ws://127.0.0.1:6768/ws");
  const projectId = await makeProject(desk, auth, left, "/work/app");
  const same = await makeTemplate(desk, auth, [agent("开发", 0, { autoAdvance: false }), agent("审查", 1)]);
  const otherDir = await makeTemplate(desk, auth, [agent("开发", 0), agent("文档", 1, { cwd: "/work/docs" })]);
  const otherHost = await makeTemplate(desk, auth, [agent("开发", 0), agent("远端", 1, { connectionId: right })]);

  const docsTask = await makeTask(desk, auth, projectId, otherDir, "别的目录");
  await start(desk, auth, docsTask);
  await deliver(desk, docsTask);
  await until(() => session.creates.length === 2);
  expect(session.creates[1]?.options.workspaceId).toBeUndefined();
  expect(session.creates[1]?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(docsTask).at(-1)?.paseo_workspace_id).toBe("ws_mint_2");

  const beforeHost = session.creates.length;
  const hostTask = await makeTask(desk, auth, projectId, otherHost, "别的宿主机");
  await start(desk, auth, hostTask);
  await deliver(desk, hostTask);
  await until(() => session.creates.length === beforeHost + 2);
  expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();
  expect(desk.store.runs.listStageRuns(hostTask).at(-1)?.paseo_workspace_id).toBe("ws_mint_4");

  const otherTask = await makeTask(desk, auth, projectId, same, "另一张任务");
  await start(desk, auth, otherTask);
  await until(() => session.creates.length === beforeHost + 3);
  expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();
  expect(desk.store.runs.listStageRuns(otherTask)[0]?.paseo_workspace_id).toBe("ws_mint_5");
  await deliver(desk, otherTask);
  expect((await json(desk, auth, "PATCH", `/api/connections/${left}`, { url: "ws://127.0.0.1:6770/ws" })).status).toBe(200);
  expect((await json(desk, auth, "POST", `/api/connections/${left}/watch`, {})).status).toBe(200);
  const paused = desk.store.workflow.listTaskStages(otherTask).find((stage) => stage.name === "开发");
  expect((await json(desk, auth, "POST", `/api/tasks/${otherTask}/stages/${paused?.id}/approve`, {
    summary: "继续",
    expectedRunId: desk.store.tasks.getTask(otherTask)?.current_run_id,
  })).status).toBe(200);
  await until(() => session.creates.length === beforeHost + 4);
  expect(session.creates.at(-1)?.options.workspaceId).toBeUndefined();
  expect(session.creates.at(-1)?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(otherTask).at(-1)?.paseo_workspace_id).toBe("ws_mint_6");
});

it("does not adopt a manually linked workspace, and archives only the exclusive ordinary workspace created by Folio", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  await desk.bridge.watch(connectionId);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [agent("开发", 0), agent("审查", 1)], true);
  session.agents = [sampleAgent({ id: "free-1", cwd: "/work/app", workspaceId: "ws_private", status: "idle" })];
  const taskId = await makeTask(desk, auth, projectId, templateId, "手工挂入");
  const attached = await json(desk, auth, "POST", `/api/tasks/${taskId}/attach-session`, {
    connectionId, agentId: "free-1", templateId,
  });
  expect(attached.status).toBe(201);
  expect(desk.store.runs.listStageRuns(taskId)[0]).toMatchObject({ external_session: 1, paseo_workspace_id: "ws_private", workspace_created_by_folio: 0 });
  await deliver(desk, taskId);
  await until(() => session.creates.length === 1);
  expect(session.creates[0]?.options.workspaceId).toBeUndefined();
  expect(session.creates[0]?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(taskId).at(-1)).toMatchObject({ paseo_workspace_id: "ws_mint_1", workspace_created_by_folio: 1 });
  await deliver(desk, taskId);
  await desk.bridge.drain();
  expect(session.archivedWorkspaces).not.toContain("ws_private");
  expect(session.archivedWorkspaces).toEqual(["ws_mint_1"]);
});

it("does not retarget an older dispatch when the project directory changes", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [agent("开发", 0, { autoAdvance: false }), agent("审查", 1)]);
  const taskId = await makeTask(desk, auth, projectId, templateId, "目录改了");
  await start(desk, auth, taskId);
  await deliver(desk, taskId);
  expect((await json(desk, auth, "PATCH", `/api/projects/${projectId}`, { defaultCwd: "/work/other" })).status).toBe(200);
  const paused = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "开发");
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${paused?.id}/approve`, {
    summary: "继续",
    expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
  })).status).toBe(200);
  await until(() => session.creates.length === 2);
  expect(session.creates[1]?.options.workspaceId).toBeUndefined();
  expect(session.creates[1]?.options.cwd).toBe("/work/other");
  expect(desk.store.runs.listStageRuns(taskId).at(-1)?.paseo_workspace_id).toBe("ws_mint_2");
});

it("starts in the directory when the ordinary workspace is gone, and does not do that for an unknown or unrelated rejection", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  const tracked = trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [agent("开发", 0), agent("审查", 1)]);
  const gone = await makeTask(desk, auth, projectId, templateId, "工作区没了");
  await start(desk, auth, gone);
  await until(() => session.creates.length === 1);
  tracked.reject.id = "ws_mint_1";
  tracked.reject.mode = "gone";
  await deliver(desk, gone);
  await until(() => session.creates.length === 2);
  expect(tracked.attempts).toEqual([undefined, "ws_mint_1", undefined]);
  expect(session.creates[1]?.options.workspaceId).toBeUndefined();
  expect(session.creates[1]?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(gone).at(-1)).toMatchObject({ paseo_workspace_id: "ws_mint_2", workspace_created_by_folio: 1, paseo_agent_id: session.creates[1]?.agentId });
  expect(desk.store.collaboration.listActivity(gone).some((row) => row.kind === "plain_workspace_unavailable" && row.body.includes("ws_mint_1"))).toBe(true);

  tracked.reject.mode = "generic";
  const generic = await makeTask(desk, auth, projectId, templateId, "普通拒绝");
  const beforeGeneric = tracked.attempts.length;
  await start(desk, auth, generic);
  await until(() => session.creates.length === 3);
  tracked.reject.id = desk.store.runs.listStageRuns(generic)[0]?.paseo_workspace_id ?? null;
  await deliver(desk, generic);
  await until(() => desk.store.tasks.getTask(generic)?.workflow_state === "failed");
  expect(tracked.attempts.slice(beforeGeneric)).toEqual([undefined, tracked.reject.id]);
  expect(desk.store.runs.listStageRuns(generic).at(-1)?.paseo_agent_id).toBeNull();

  tracked.reject.mode = "unknown";
  const unknown = await makeTask(desk, auth, projectId, templateId, "结果未知");
  const beforeUnknown = tracked.attempts.length;
  await start(desk, auth, unknown);
  await until(() => session.creates.length === 4);
  const unknownWorkspace = desk.store.runs.listStageRuns(unknown)[0]?.paseo_workspace_id ?? null;
  tracked.reject.id = unknownWorkspace;
  await deliver(desk, unknown);
  const unknownRun = desk.store.runs.listStageRuns(unknown).at(-1);
  await until(() => tracked.attempts.length >= beforeUnknown + 2 && Boolean(desk.store.runs.getStageRun(unknownRun?.id ?? "")?.paseo_unreachable_at));
  const unknownAttempts = tracked.attempts.slice(beforeUnknown);
  expect(unknownAttempts[0]).toBeUndefined();
  expect(unknownAttempts.slice(1).every((id) => id === unknownWorkspace)).toBe(true);
  expect(desk.store.tasks.getTask(unknown)?.workflow_state).not.toBe("failed");
});

it("keeps a worktree group isolated from the earlier ordinary workspace, and does not replace a lost worktree", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  const tracked = trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app", true);
  const templateId = await makeTemplate(desk, auth, [
    agent("需求", 0),
    agent("开发", 1, { isolate: true }),
    agent("审查", 2),
  ]);
  const taskId = await makeTask(desk, auth, projectId, templateId, "中途隔离");
  await start(desk, auth, taskId);
  await deliver(desk, taskId);
  await until(() => session.creates.length === 2);
  expect(session.creates[0]?.options.workspaceId).toBeUndefined();
  expect(session.creates[0]?.options.worktree).toBeUndefined();
  expect(session.creates[1]?.options.workspaceId).toBeUndefined();
  expect(session.creates[1]?.options.worktree?.mode).toBe("branch-off");
  expect(desk.store.runs.listStageRuns(taskId)[0]?.paseo_workspace_id).toBe("ws_mint_1");
  expect(desk.store.runs.listStageRuns(taskId)[1]?.paseo_workspace_id).toBe("ws_mint_2");

  await deliver(desk, taskId);
  await until(() => session.creates.length === 3);
  expect(session.creates[2]?.options.workspaceId).toBe("ws_mint_2");
  expect(session.creates[2]?.options.worktree).toBeUndefined();

  const review = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "审查");
  const clarify = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "需求");
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${review?.id}/reject`, {
    targetStageId: clarify?.id,
    reason: "退回需求",
    expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
  })).status).toBe(200);
  await until(() => session.creates.length === 4);
  expect(session.creates[3]?.options.workspaceId).toBe("ws_mint_1");
  expect(session.creates[3]?.options.worktree).toBeUndefined();

  const lost = await makeTask(desk, auth, projectId, templateId, "工作树丢了");
  await start(desk, auth, lost);
  await deliver(desk, lost);
  await until(() => session.creates.filter((create) => create.options.labels?.["folio.task_id"] === lost).length === 2);
  const treeAgent = session.creates.find((create) => create.options.labels?.["folio.task_id"] === lost && create.options.worktree)?.agentId;
  tracked.reject.id = desk.store.runs.listStageRuns(lost).find((run) => run.paseo_agent_id === treeAgent)?.paseo_workspace_id ?? null;
  tracked.reject.mode = "gone";
  const before = tracked.attempts.length;
  await deliver(desk, lost);
  await until(() => desk.store.tasks.getTask(lost)?.workflow_state === "failed");
  expect(tracked.attempts.slice(before)).toEqual([tracked.reject.id]);
  expect(desk.store.runs.listStageRuns(lost).at(-1)?.error ?? "").toMatch(/Workspace not found|工作区/);
  expect(session.creates.filter((create) => create.options.labels?.["folio.task_id"] === lost && !create.options.workspaceId && !create.options.worktree)).toHaveLength(1);
});

it("keeps a provider rebuild on the ordinary workspace, and switches provider if that workspace is gone", async () => {
  const session = new FakeSession();
  session.holdWaits = true;
  const tracked = trackCreates(session);
  const desk = await boot(session);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = await connect(desk, auth);
  const projectId = await makeProject(desk, auth, connectionId, "/work/app");
  const templateId = await makeTemplate(desk, auth, [
    agent("开发", 0, { providers: ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"] }),
  ]);
  const kept = await makeTask(desk, auth, projectId, templateId, "断线后仍复用");
  await start(desk, auth, kept);
  await until(() => session.creates.length === 1);
  tracked.reject.id = "ws_mint_1";
  tracked.reject.mode = "not_sent";
  session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
  await until(() => session.creates.length === 2);
  expect(tracked.attempts).toEqual([undefined, "ws_mint_1", "ws_mint_1"]);
  expect(session.creates[1]?.options).toMatchObject({ workspaceId: "ws_mint_1", provider: "codex/gpt-6.1-sol" });
  expect(session.creates[1]?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(kept).at(-1)).toMatchObject({
    status: "running",
    provider: "codex/gpt-6.1-sol",
    paseo_workspace_id: "ws_mint_1",
    paseo_agent_id: session.creates[1]?.agentId,
  });

  const gone = await makeTask(desk, auth, projectId, templateId, "切换时工作区没了");
  await start(desk, auth, gone);
  await until(() => session.creates.length === 3);
  const before = tracked.attempts.length;
  tracked.reject.id = desk.store.runs.listStageRuns(gone)[0]?.paseo_workspace_id ?? null;
  tracked.reject.mode = "gone";
  session.releaseWait({ status: "idle", error: null, lastMessage: "先完成" });
  session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
  await until(() => session.creates.length === 4);
  expect(tracked.attempts.slice(before)).toEqual([tracked.reject.id, undefined]);
  expect(session.creates[3]?.options).toMatchObject({ provider: "codex/gpt-6.1-sol" });
  expect(session.creates[3]?.options.workspaceId).toBeUndefined();
  expect(session.creates[3]?.options.worktree).toBeUndefined();
  expect(desk.store.runs.listStageRuns(gone).at(-1)).toMatchObject({
    status: "running",
    provider: "codex/gpt-6.1-sol",
    paseo_agent_id: session.creates[3]?.agentId,
  });
  expect(desk.store.runs.listStageRuns(gone).at(-1)?.paseo_workspace_id).not.toBe(tracked.reject.id);
});
