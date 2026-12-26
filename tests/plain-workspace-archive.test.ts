import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IncompleteArchiveDirectory } from "../server/domain/ports/paseo.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import type { CreateAgentOptions } from "../server/paseo/official.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const opened: Array<OpenedFolio & { root: string }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function mintPlainWorkspaces(session: FakeSession): {
  attempts: Array<string | undefined>;
  gone: Set<string>;
} {
  const create = session.createAgent.bind(session);
  const attempts: Array<string | undefined> = [];
  const gone = new Set<string>();
  let minted = 0;
  session.createAgent = async (options: CreateAgentOptions) => {
    attempts.push(options.workspaceId);
    if (options.workspaceId && gone.has(options.workspaceId)) {
      throw new Error(`Workspace not found: ${options.workspaceId}`);
    }
    if (!options.workspaceId) {
      minted += 1;
      session.createdWorkspaceId = `ws_plain_${minted}`;
    }
    return create(options);
  };
  return { attempts, gone };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-plain-archive-"));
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
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, url = "ws://127.0.0.1:6767/ws"): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string, cwd = "/work/plain"): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "普通目录项目",
    defaultConnectionId: connectionId,
    defaultCwd: cwd,
    maxConcurrency: 0,
    worktreeEnabled: false,
  });
  expect(response.status).toBe(201);
  const body = await response.json() as { project: { id: string } };
  return body.project.id;
}

function agent(name: string, position: number, extra: { isolate?: boolean; autoAdvance?: boolean; providers?: string[] } = {}) {
  return {
    name,
    kind: "agent" as const,
    position,
    promptTemplate: `${name}角色`,
    isolateWorkspace: extra.isolate ?? false,
    autoAdvance: extra.autoAdvance ?? true,
    connectionId: null,
    cwd: null,
    modelCandidates: (extra.providers ?? ["omp/viate/grok-4.7"]).map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
  };
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: unknown[],
  archive: { agent?: boolean; workspace?: boolean } = {},
): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages.length}`,
    stages,
    catalogConnectionId: catalogConnectionFor(desk.store),
    archiveAgentOnStageDeliver: archive.agent ?? false,
    archiveWorkspaceOnWorkflowComplete: archive.workspace ?? false,
    reuseStageAgent: false,
  });
  expect(response.status).toBe(201);
  const body = await response.json() as { template: { id: string } };
  return body.template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, templateId: string, title: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(response.status).toBe(201);
  const body = await response.json() as { task: { id: string } };
  return body.task.id;
}

async function start(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<void> {
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  await desk.bridge.drain();
}

async function deliver(desk: OpenedFolio, taskId: string): Promise<void> {
  const runId = desk.store.tasks.getTask(taskId)?.current_run_id;
  if (!runId) throw new Error("missing run");
  await desk.engine.deliverStage(taskId, runId, { kind: "agent", name: "阶段", stageRunId: runId }, { summary: "交付" });
  await desk.bridge.drain();
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 15);
    await promise;
  }
}

describe("plain workspace auto-archive with worktree disabled", () => {
  it("deduplicates multi-stage plain workspace reuse, respects switch-off, and gates normal completion on agent archive", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    mintPlainWorkspaces(session);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);

    // 1. Multi-stage plain reuse with workspace archive on, agent archive off -> archived once.
    const reuseTpl = await makeTemplate(desk, auth, [agent("开发", 0), agent("审查", 1)], { agent: false, workspace: true });
    const reuseTask = await makeTask(desk, auth, projectId, reuseTpl, "多阶段复用");
    await start(desk, auth, reuseTask);
    await until(() => session.creates.length === 1);
    await deliver(desk, reuseTask);
    await until(() => session.creates.length === 2);
    const runs = desk.store.runs.listStageRuns(reuseTask);
    expect(runs[0]).toMatchObject({ paseo_workspace_id: "ws_plain_1", workspace_created_by_folio: 1 });
    expect(runs[1]).toMatchObject({ paseo_workspace_id: "ws_plain_1", workspace_created_by_folio: 0 });
    await deliver(desk, reuseTask);
    expect(session.archivedAgents).toEqual([]);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1"]);
    expect(desk.store.collaboration.listActivity(reuseTask).filter((row) => row.kind === "paseo_workspace_archived")).toHaveLength(1);

    // 2. Archive workspace switch OFF -> never archives even though ownership is recorded.
    const offTpl = await makeTemplate(desk, auth, [agent("开发", 0)], { agent: false, workspace: false });
    const offTask = await makeTask(desk, auth, projectId, offTpl, "开关关闭");
    await start(desk, auth, offTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(offTask)[0]?.paseo_workspace_id));
    expect(desk.store.runs.listStageRuns(offTask)[0]).toMatchObject({ paseo_workspace_id: "ws_plain_2", workspace_created_by_folio: 1 });
    await deliver(desk, offTask);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1"]);

    // 3. Both switches ON, terminal Agent archive unconfirmed -> skips Workspace on normal completion.
    const bothTpl = await makeTemplate(desk, auth, [agent("开发", 0)], { agent: true, workspace: true });
    const unconfirmedTask = await makeTask(desk, auth, projectId, bothTpl, "末段代理未确认");
    await start(desk, auth, unconfirmedTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(unconfirmedTask)[0]?.paseo_workspace_id));
    const origArchiveAgent = session.archiveAgent.bind(session);
    session.archiveAgent = async () => ({ archivedAt: "" });
    await deliver(desk, unconfirmedTask);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1"]);
    expect(desk.store.collaboration.listActivity(unconfirmedTask).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("末段 Agent 归档未确认"))).toBe(true);

    // 4. Both switches ON, direct close -> does NOT wait for or trigger un-delivered Agent archive, still archives Workspace.
    const closeTask = await makeTask(desk, auth, projectId, bothTpl, "双开直接关闭");
    await start(desk, auth, closeTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(closeTask)[0]?.paseo_workspace_id));
    const closeRunId = desk.store.tasks.getTask(closeTask)!.current_run_id!;
    session.archiveAgent = origArchiveAgent;
    expect((await json(desk, auth, "POST", `/api/tasks/${closeTask}/close`, { reason: "停止", expectedRunId: closeRunId })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.archivedAgents).toEqual([]);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1", "ws_plain_4"]);
  });

  it("preserves ownership across cross-provider respawn, records ownership on continuePendingSwitch fallback, and skips legacy runs", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const tracked = mintPlainWorkspaces(session);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const tpl = await makeTemplate(desk, auth, [
      agent("开发", 0, { providers: ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"] }),
    ], { workspace: true });

    // Cross-provider respawn on same plain workspace keeps ownership and archives on completion.
    const taskId = await makeTask(desk, auth, projectId, tpl, "跨提供方重建");
    await start(desk, auth, taskId);
    await until(() => Boolean(desk.store.runs.listStageRuns(taskId)[0]?.paseo_workspace_id));
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "切模型" });
    await until(() => {
      const run = desk.store.runs.listStageRuns(taskId).at(-1);
      return run?.provider === "codex/gpt-6.1-sol" && run.status === "running" && Boolean(run.paseo_workspace_id);
    });
    const respawned = desk.store.runs.listStageRuns(taskId).at(-1)!;
    expect(respawned).toMatchObject({
      provider: "codex/gpt-6.1-sol",
      paseo_workspace_id: "ws_plain_1",
      workspace_created_by_folio: 1,
      workspace_creation_cwd: "/work/plain",
    });
    await deliver(desk, taskId);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1"]);

    // Cross-provider switch where old plain workspace is gone -> continuePendingSwitch falls back to local and records ownership.
    const fallbackTask = await makeTask(desk, auth, projectId, tpl, "跨提供方回退新建");
    await start(desk, auth, fallbackTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(fallbackTask)[0]?.paseo_workspace_id));
    const oldWs = desk.store.runs.listStageRuns(fallbackTask)[0]!.paseo_workspace_id!;
    tracked.gone.add(oldWs);
    // Drain the prior delivered task's pending wait before failing fallbackTask's active wait.
    session.releaseWait({ status: "idle", error: null, lastMessage: "前任务结束" });
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "原工作区已失效" });
    await until(() => {
      const run = desk.store.runs.listStageRuns(fallbackTask).at(-1);
      return run?.provider === "codex/gpt-6.1-sol" && run.status === "running" && Boolean(run.paseo_workspace_id) && run.paseo_workspace_id !== oldWs;
    });
    const fallbackRun = desk.store.runs.listStageRuns(fallbackTask).at(-1)!;
    expect(fallbackRun).toMatchObject({
      provider: "codex/gpt-6.1-sol",
      workspace_created_by_folio: 1,
      workspace_creation_cwd: "/work/plain",
    });
    expect(fallbackRun.paseo_workspace_id).not.toBe(oldWs);
    await deliver(desk, fallbackTask);
    expect(session.archivedWorkspaces).toEqual(["ws_plain_1", fallbackRun.paseo_workspace_id]);

    // Non-owning respawn keeps workspace_created_by_folio = 0 and workspace_creation_cwd = null.
    const nonOwnedTask = await makeTask(desk, auth, projectId, tpl, "非自建工作区重建");
    await start(desk, auth, nonOwnedTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(nonOwnedTask)[0]?.paseo_workspace_id));
    const nonOwnedRun = desk.store.runs.listStageRuns(nonOwnedTask)[0]!;
    desk.store.db.prepare("UPDATE stage_runs SET workspace_created_by_folio = 0, workspace_creation_nonce = NULL, workspace_creation_cwd = NULL WHERE id = ?").run(nonOwnedRun.id);
    session.releaseWait({ status: "idle", error: null, lastMessage: "前任务结束" });
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "切模型" });
    await until(() => {
      const run = desk.store.runs.listStageRuns(nonOwnedTask).at(-1);
      return run?.provider === "codex/gpt-6.1-sol" && run.status === "running" && Boolean(run.paseo_workspace_id);
    });
    expect(desk.store.runs.listStageRuns(nonOwnedTask).at(-1)).toMatchObject({
      provider: "codex/gpt-6.1-sol",
      paseo_workspace_id: nonOwnedRun.paseo_workspace_id,
      workspace_created_by_folio: 0,
      workspace_creation_cwd: null,
    });
    await deliver(desk, nonOwnedTask);
    expect(session.archivedWorkspaces).not.toContain(nonOwnedRun.paseo_workspace_id);

    // Legacy run without workspace_created_by_folio record is never archived.
    const legacyTask = await makeTask(desk, auth, projectId, tpl, "历史旧运行");
    await start(desk, auth, legacyTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(legacyTask)[0]?.paseo_workspace_id));
    const legacyRun = desk.store.runs.listStageRuns(legacyTask)[0]!;
    desk.store.db.prepare("UPDATE stage_runs SET workspace_created_by_folio = 0, workspace_creation_nonce = NULL WHERE id = ?").run(legacyRun.id);
    await deliver(desk, legacyTask);
    expect(session.archivedWorkspaces).not.toContain(legacyRun.paseo_workspace_id);
    expect(desk.store.collaboration.listActivity(legacyTask).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("没有本任务创建此 Workspace 的记录"))).toBe(true);
  });

  it("falls back to a fresh plain workspace on reject after the previous plain workspace is gone without suggesting restore", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const tracked = mintPlainWorkspaces(session);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const tpl = await makeTemplate(desk, auth, [agent("开发", 0), agent("审查", 1)], { workspace: true });
    const taskId = await makeTask(desk, auth, projectId, tpl, "归档后打回");
    await start(desk, auth, taskId);
    await until(() => session.creates.length === 1);
    await deliver(desk, taskId);
    await until(() => session.creates.length === 2);
    // Simulate ws_plain_1 having been archived externally / gone before reject re-runs stage 0.
    tracked.gone.add("ws_plain_1");
    const reviewStage = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "审查")!;
    const devStage = desk.store.workflow.listTaskStages(taskId).find((stage) => stage.name === "开发")!;
    const currentRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${reviewStage.id}/reject`, {
      targetStageId: devStage.id,
      reason: "退回重做",
      expectedRunId: currentRunId,
    })).status).toBe(200);
    await desk.bridge.drain();
    await until(() => session.creates.length === 3);
    const retryRun = desk.store.runs.listStageRuns(taskId).at(-1)!;
    expect(retryRun).toMatchObject({
      paseo_workspace_id: "ws_plain_2",
      workspace_created_by_folio: 1,
      workspace_creation_cwd: "/work/plain",
      workspace_restore_suggested: 0,
    });
    expect(session.creates[2]?.options.workspaceId).toBeUndefined();
    expect(session.creates[2]?.options.worktree).toBeUndefined();
    await deliver(desk, taskId);
    await until(() => Boolean(desk.store.tasks.getTask(taskId)?.current_run_id && desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)?.paseo_workspace_id));
    await deliver(desk, taskId);
    expect(session.archivedWorkspaces).toContain("ws_plain_2");
  });

  it("skips archiving and logs sanitized reasons on sharing, directory failure, incomplete directory, endpoint change, and offline host", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    mintPlainWorkspaces(session);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const projectId = await makeProject(desk, auth, connectionId);
    const tpl = await makeTemplate(desk, auth, [agent("开发", 0)], { workspace: true });

    const launch = async (title: string) => {
      const id = await makeTask(desk, auth, projectId, tpl, title);
      await start(desk, auth, id);
      await until(() => Boolean(desk.store.runs.listStageRuns(id)[0]?.paseo_workspace_id));
      const run = desk.store.runs.listStageRuns(id)[0]!;
      return { id, run, ws: run.paseo_workspace_id! };
    };

    // 1. Local cross-task reference.
    const sharedLocal = await launch("本地共享");
    const otherTask = await makeTask(desk, auth, projectId, tpl, "关联方");
    await start(desk, auth, otherTask);
    await until(() => Boolean(desk.store.runs.listStageRuns(otherTask)[0]?.paseo_workspace_id));
    const otherRun = desk.store.runs.listStageRuns(otherTask)[0]!;
    desk.store.db.prepare("UPDATE stage_runs SET paseo_workspace_id = ? WHERE id = ?").run(sharedLocal.ws, otherRun.id);
    await deliver(desk, sharedLocal.id);
    expect(session.archivedWorkspaces).not.toContain(sharedLocal.ws);
    expect(desk.store.collaboration.listActivity(sharedLocal.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("其他任务关联"))).toBe(true);

    // 2. Remote directory has non-task unarchived agent in the same workspace (unlabeled and other task).
    const sharedRemote = await launch("远端共享-无标签");
    session.agents = [sampleAgent({ id: "foreign-1", cwd: "/work/plain", workspaceId: sharedRemote.ws, status: "idle", labels: {} })];
    await deliver(desk, sharedRemote.id);
    expect(session.archivedWorkspaces).not.toContain(sharedRemote.ws);
    expect(desk.store.collaboration.listActivity(sharedRemote.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("非本任务的未归档 Agent"))).toBe(true);

    const sharedOtherTask = await launch("远端共享-他任务");
    session.agents = [sampleAgent({ id: "foreign-2", cwd: "/work/plain", workspaceId: sharedOtherTask.ws, status: "idle", labels: { "folio.task_id": "tsk_other" } })];
    await deliver(desk, sharedOtherTask.id);
    expect(session.archivedWorkspaces).not.toContain(sharedOtherTask.ws);
    expect(desk.store.collaboration.listActivity(sharedOtherTask.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("非本任务的未归档 Agent"))).toBe(true);

    // 3. Remote directory has unarchived background agent missing workspaceId.
    const missingWs = await launch("缺失workspaceId");
    session.agents = [sampleAgent({ id: "bg-1", cwd: "/work/plain", workspaceId: undefined, background: true, status: "idle", labels: {} })];
    await deliver(desk, missingWs.id);
    expect(session.archivedWorkspaces).not.toContain(missingWs.ws);
    expect(desk.store.collaboration.listActivity(missingWs.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("缺少 Workspace 关联"))).toBe(true);

    // 4. Remote directory query throws an error containing a runtime-assembled secret-like value.
    const dirFail = await launch("目录失败");
    session.agents = [];
    const runtimeSecret = ["folio_run_", "secretValue987654"].join("");
    const origList = session.listAgents.bind(session);
    session.listAgents = async () => {
      throw new Error(`directory boom ${runtimeSecret}`);
    };
    await deliver(desk, dirFail.id);
    session.listAgents = origList;
    const failSkip = desk.store.collaboration.listActivity(dirFail.id).find((row) => row.kind === "paseo_archive_skipped")?.body ?? "";
    expect(failSkip).toContain("无法确认 Paseo 当前的 Agent 目录");
    expect(failSkip).not.toContain(runtimeSecret);
    expect(session.archivedWorkspaces).not.toContain(dirFail.ws);

    // 5. Remote directory incomplete.
    const incomplete = await launch("目录不完整");
    const incompleteError = new IncompleteArchiveDirectory();
    session.failList = incompleteError;
    await deliver(desk, incomplete.id);
    session.failList = null;
    expect(session.archivedWorkspaces).not.toContain(incomplete.ws);
    expect(desk.store.collaboration.listActivity(incomplete.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes(incompleteError.message))).toBe(true);

    // 6. Connection offline (direct close exercises archiveWorkspaces without outage delivery guard).
    const offline = await launch("连接离线");
    desk.bridge.unwatch(connectionId);
    expect((await json(desk, auth, "POST", `/api/tasks/${offline.id}/close`, { reason: "离线关闭", expectedRunId: offline.run.id })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.archivedWorkspaces).not.toContain(offline.ws);
    expect(desk.store.collaboration.listActivity(offline.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("未在线"))).toBe(true);

    // 7. Endpoint changed (direct close skips with sanitized endpoint-changed reason).
    await desk.bridge.watch(connectionId);
    const retargeted = await launch("端点变更");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6777/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${retargeted.id}/close`, { reason: "变更后关闭", expectedRunId: retargeted.run.id })).status).toBe(200);
    await desk.bridge.drain();
    expect(session.archivedWorkspaces).not.toContain(retargeted.ws);
    expect(desk.store.collaboration.listActivity(retargeted.id).some((row) =>
      row.kind === "paseo_archive_skipped" && row.body.includes("端点已变更"))).toBe(true);
  });
});
