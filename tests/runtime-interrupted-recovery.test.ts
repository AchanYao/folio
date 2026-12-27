import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import type { ClosedTurnInspection } from "../server/domain/ports/paseo.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { buildInbox } from "../server/domain/inbox.js";
import { readStageStopReason } from "../server/domain/stage-stop.js";
import { parseRuntimeInterrupted } from "../server/domain/runtime-interrupted.js";
import { authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, sampleAgent, setProjectConcurrencyPool } from "./helpers.js";

type Auth = { cookie: string; csrf: string };
type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };

const opened: Desk[] = [];

afterEach(async () => {
  while (opened.length) {
    const desk = opened.pop();
    if (!desk) break;
    await desk.close();
    await cleanup(desk.root);
  }
});

async function bootWith(session: FakeSession, dataDir?: string): Promise<Desk> {
  const root = dataDir ? path.dirname(dataDir) : await mkdtemp(path.join(tmpdir(), "folio-runtime-interrupted-"));
  const dir = dataDir ?? path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const openedDesk: Desk = { ...desk, root, passphrase: fixturePassphrase(desk.store), session };
  opened.push(openedDesk);
  return openedDesk;
}

type Fixture = {
  desk: Desk;
  auth: Auth;
  connectionId: string;
  taskId: string;
  stageId: string;
  runId: string;
};

function stage(name: string, position: number) {
  return {
    name,
    kind: "agent",
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null as string | null, thinkingOptionId: null }],
    autoAdvance: true,
    isolateWorkspace: false,
    timeoutSeconds: 60,
    timeoutEscalation: "inbox",
  };
}

async function json(desk: Desk, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function until(ready: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  return vi.waitFor(async () => {
    if (!(await ready())) throw new Error("runtime interruption state is not ready");
  }, { timeout: timeoutMs, interval: 5 });
}

async function setupTask(options: { inject?: boolean } = {}): Promise<Fixture> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await bootWith(session);
  const auth = await login(desk.app, desk.passphrase);
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  if (options.inject === false) {
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { injectFolioMcp: false })).status).toBe(200);
  }
  const project = await json(desk, auth, "POST", "/api/projects", {
    name: "重启恢复", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  expect(project.status).toBe(201);
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  setProjectConcurrencyPool(desk.store, projectId, 1);
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "重启恢复模板",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [stage("开发", 0)],
  });
  expect(template.status).toBe(201);
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  const task = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title: "重启打断运行",
    description: "验证中断恢复",
    acceptanceCriteria: "恢复或告警",
    templateId,
  });
  expect(task.status).toBe(201);
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  const stageId = desk.store.workflow.listTaskStages(taskId)[0]?.id ?? "";
  expect(stageId).toBeTruthy();
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  await until(() => {
    const current = desk.store.tasks.getTask(taskId)?.current_run_id;
    return Boolean(current) && desk.store.runs.getStageRun(current!)?.status === "running" && session.pendingWaitCount() > 0;
  });
  const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
  return { desk, auth, connectionId, taskId, stageId, runId };
}

function agentOf(fixture: Fixture): NormalizedAgent {
  const agent = fixture.desk.session.agents[0];
  if (!agent) throw new Error("missing agent");
  return agent;
}

function runOf(fixture: Fixture) {
  return fixture.desk.store.runs.getStageRun(fixture.runId)!;
}

function activityKinds(fixture: Fixture): string[] {
  return fixture.desk.store.collaboration.listActivity(fixture.taskId).map((row) => row.kind);
}

function stopReasonOf(fixture: Fixture) {
  const { store } = fixture.desk;
  const task = store.tasks.getTask(fixture.taskId)!;
  const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  const stage = task.current_stage_id ? store.workflow.getTaskStage(task.current_stage_id) : null;
  return readStageStopReason(store, task, stage, run);
}

function inboxOf(fixture: Fixture, language?: "zh-CN" | "en") {
  return buildInbox(fixture.desk.store, language).find((item) => item.taskId === fixture.taskId);
}

const safeTurn: ClosedTurnInspection = {
  kind: "interrupted",
  runningTools: [{ name: "bash", detailType: "shell", command: "npm run typecheck > /tmp/check.log 2>&1" }],
  loadingCompaction: false,
};

async function closeAgent(
  fixture: Fixture,
  turn: ClosedTurnInspection,
  updatedAt: string,
  patch: Partial<NormalizedAgent> = {},
): Promise<void> {
  fixture.desk.session.closedTurns.push(turn);
  Object.assign(agentOf(fixture), {
    status: "closed",
    resumable: true,
    updatedAt,
    activeTurn: null,
    pendingPermissions: [],
    archivedAt: null,
    lastError: null,
    ...patch,
  });
  fixture.desk.session.emitAgents();
  await flush();
}

async function reopenAgent(fixture: Fixture, updatedAt: string): Promise<void> {
  Object.assign(agentOf(fixture), {
    status: "running",
    resumable: true,
    updatedAt,
    activeTurn: { turnId: `turn-${updatedAt}`, startedAt: updatedAt },
    pendingPermissions: [],
    archivedAt: null,
  });
  fixture.desk.session.emitAgents();
  await flush();
}

describe("runtime interruption recovery", () => {
  it("auto-resumes a safe interrupted turn once and restores running plus timeout scanning", async () => {
    const fixture = await setupTask({ inject: false });
    const updatedAt = "2026-12-17T07:15:23.892Z";
    await closeAgent(fixture, safeTurn, updatedAt);
    await until(() => fixture.desk.session.sends.length === 1 && runOf(fixture).status === "running");
    await flush();

    const agentId = runOf(fixture).paseo_agent_id!;
    expect(fixture.desk.session.sends).toEqual([{
      id: agentId,
      text: expect.stringContaining('get_task_context(mode: "stage")'),
      messageId: `runtime-interrupted-resume:${fixture.runId}:1:${updatedAt}`,
      behavior: "steer",
    }]);
    const prompt = fixture.desk.session.sends[0]!.text;
    expect(prompt).not.toMatch(/folio_run_|MCP\s*folio|desk_/i);
    expect(prompt).toContain("不要盲目重复");
    expect(runOf(fixture)).toMatchObject({
      status: "running",
      paseo_runtime_collected: 0,
      runtime_interrupted_json: null,
      interrupted_resume_count: 1,
      interrupted_resume_snapshot_at: updatedAt,
      paseo_unreachable_at: null,
    });
    expect(fixture.desk.store.tasks.getTask(fixture.taskId)).toMatchObject({ workflow_state: "running", status: "in_progress" });
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted_resumed")).toHaveLength(1);
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted")).toHaveLength(0);
    expect(inboxOf(fixture)?.reason).not.toBe("runtime_interrupted");
    expect(fixture.desk.store.runs.listStageTimeoutCandidates("2099-01-01T00:00:00.000Z").map((run) => run.id))
      .toContain(fixture.runId);
  });

  it("bounds automatic resumes at two, then parks with an explicit interruption alert", async () => {
    const fixture = await setupTask();
    const first = "2026-12-17T07:15:23.000Z";
    await closeAgent(fixture, safeTurn, first);
    await until(() => fixture.desk.session.sends.length === 1 && runOf(fixture).status === "running");
    await reopenAgent(fixture, "2026-12-17T07:16:00.000Z");
    const second = "2026-12-17T07:17:00.000Z";
    await closeAgent(fixture, safeTurn, second);
    await until(() => fixture.desk.session.sends.length === 2 && runOf(fixture).interrupted_resume_count === 2);
    expect(runOf(fixture).interrupted_resume_snapshot_at).toBe(second);
    await reopenAgent(fixture, "2026-12-17T07:18:00.000Z");
    const third = "2026-12-17T07:19:00.000Z";
    await closeAgent(fixture, safeTurn, third);
    await until(() => runOf(fixture).status === "awaiting_delivery" && runOf(fixture).runtime_interrupted_json != null);
    await flush();

    expect(fixture.desk.session.sends).toHaveLength(2);
    const info = parseRuntimeInterrupted(runOf(fixture).runtime_interrupted_json);
    expect(info).toMatchObject({ cause: "resume_limit", attempts: 2, maxAttempts: 2 });
    expect(runOf(fixture)).toMatchObject({ status: "awaiting_delivery", paseo_runtime_collected: 1 });
    expect(fixture.desk.store.tasks.getTask(fixture.taskId)).toMatchObject({ workflow_state: "awaiting_delivery" });
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted")).toHaveLength(1);
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted_resumed")).toHaveLength(2);
    expect(inboxOf(fixture)).toMatchObject({ reason: "runtime_interrupted" });
    expect(inboxOf(fixture)?.detail).toContain("自动续跑已达上限（2/2）");
    expect(inboxOf(fixture, "en")?.detail).toContain("Automatic resume reached its limit (2/2)");
    const stop = stopReasonOf(fixture);
    expect(stop).toMatchObject({
      kind: "runtime_interrupted",
      interruption: { cause: "resume_limit", attempts: 2, maxAttempts: 2 },
    });
    expect(fixture.desk.store.runs.listStageTimeoutCandidates("2099-01-01T00:00:00.000Z").map((run) => run.id))
      .not.toContain(fixture.runId);
  });

  it("never resends the same interruption snapshot, including after a service restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootWith(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
    const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = (await (await json(desk, auth, "POST", "/api/projects", {
      name: "重启恢复", defaultConnectionId: connectionId, defaultCwd: "/work/app",
    })).json()) as { project: { id: string } };
    setProjectConcurrencyPool(desk.store, project.project.id, 1);
    const template = (await (await json(desk, auth, "POST", "/api/templates", {
      name: "重启恢复模板", catalogConnectionId: catalogConnectionFor(desk.store), stages: [stage("开发", 0)],
    })).json()) as { template: { id: string } };
    const task = (await (await json(desk, auth, "POST", "/api/tasks", {
      projectId: project.project.id, title: "重启打断", description: "", acceptanceCriteria: "", templateId: template.template.id,
    })).json()) as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.task.id, template.template.id);
    expect((await json(desk, auth, "POST", `/api/tasks/${task.task.id}/start`, {})).status).toBe(200);
    await until(() => Boolean(desk.store.tasks.getTask(task.task.id)?.current_run_id) && session.pendingWaitCount() > 0);
    const fixture: Fixture = {
      desk,
      auth,
      connectionId,
      taskId: task.task.id,
      stageId: desk.store.workflow.listTaskStages(task.task.id)[0]!.id,
      runId: desk.store.tasks.getTask(task.task.id)!.current_run_id!,
    };
    const updatedAt = "2026-12-17T07:15:23.892Z";
    await closeAgent(fixture, safeTurn, updatedAt);
    await until(() => session.sends.length === 1 && runOf(fixture).status === "running");
    const dataDir = path.join(desk.root, "desk");
    const index = opened.indexOf(desk);
    if (index >= 0) opened.splice(index, 1);
    await desk.close();

    const restartedSession = new FakeSession();
    restartedSession.holdWaits = true;
    restartedSession.closedTurn = safeTurn;
    restartedSession.agents = [sampleAgent({
      id: agentOf(fixture).id,
      status: "closed",
      resumable: true,
      updatedAt,
      activeTurn: null,
    })];
    const second = await bootWith(restartedSession, dataDir);
    await second.engine.start();
    await second.bridge.watch(connectionId);
    restartedSession.emitAgents();
    const secondFixture: Fixture = { ...fixture, desk: second };
    await until(() => runOf(secondFixture).status === "awaiting_delivery" && runOf(secondFixture).runtime_interrupted_json != null);
    await flush();

    expect(restartedSession.sends).toHaveLength(0);
    expect(runOf(secondFixture).interrupted_resume_count).toBe(1);
    expect(parseRuntimeInterrupted(runOf(secondFixture).runtime_interrupted_json)).toMatchObject({
      cause: "resume_unconfirmed", attempts: 1, maxAttempts: 2,
    });
    expect(inboxOf(secondFixture)).toMatchObject({ reason: "runtime_interrupted" });
    expect(inboxOf(secondFixture)?.detail).toContain("同一中断快照");
  });

  it("parks unsafe interruption points with a redacted tool summary and bilingual alert", async () => {
    const fixture = await setupTask();
    const unsafe: ClosedTurnInspection = {
      kind: "interrupted",
      runningTools: [{
        name: "bash",
        detailType: "shell",
        command: "git push https://alice:supersecret@example.com/repo.git main",
      }],
      loadingCompaction: false,
    };
    await closeAgent(fixture, unsafe, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(fixture).status === "awaiting_delivery" && runOf(fixture).runtime_interrupted_json != null);
    await flush();

    expect(fixture.desk.session.sends).toHaveLength(0);
    const info = parseRuntimeInterrupted(runOf(fixture).runtime_interrupted_json);
    expect(info).toMatchObject({ cause: "unsafe_tool", toolName: "bash", attempts: 0, maxAttempts: 2 });
    expect(info?.detail).toContain("bash:");
    expect(info?.detail).toContain("git push");
    expect(info?.detail).not.toContain("supersecret");
    expect(runOf(fixture)).toMatchObject({ paseo_runtime_collected: 1, status: "awaiting_delivery" });
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted")).toHaveLength(1);
    expect(inboxOf(fixture)).toMatchObject({ reason: "runtime_interrupted" });
    expect(inboxOf(fixture)?.detail).toContain("未列入只读/本地校验白名单");
    expect(inboxOf(fixture)?.detail).toContain("git push");
    expect(inboxOf(fixture, "en")?.detail).toContain("outside the read-only/local-check allowlist");
    expect(inboxOf(fixture, "en")?.detail).not.toContain("supersecret");
    const stop = stopReasonOf(fixture);
    expect(stop).toMatchObject({ kind: "runtime_interrupted", interruption: { cause: "unsafe_tool", toolName: "bash" } });
    expect(stop?.text).toContain("git push");
    expect(stop?.text).not.toContain("supersecret");
    expect(stop?.interruption?.detail).not.toContain("supersecret");
  });

  it("parks unverified timelines without resuming and keeps the unreachable mark on inspection transport failure", async () => {
    const fixture = await setupTask();
    await closeAgent(fixture, { kind: "unverified", reason: "gap" }, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(fixture).status === "awaiting_delivery" && runOf(fixture).runtime_interrupted_json != null);
    await flush();
    expect(fixture.desk.session.sends).toHaveLength(0);
    expect(parseRuntimeInterrupted(runOf(fixture).runtime_interrupted_json)).toMatchObject({ cause: "unverified_timeline" });
    expect(inboxOf(fixture)).toMatchObject({ reason: "runtime_interrupted" });
    expect(inboxOf(fixture)?.detail).toContain("无法核实最后回合");
    expect(stopReasonOf(fixture)).toMatchObject({ kind: "runtime_interrupted", interruption: { cause: "unverified_timeline" } });

    const second = await setupTask();
    const transport = Object.assign(new Error("Transport closed (code 1006)"), { code: "transport_closed" });
    second.desk.session.closedTurns.push(transport, safeTurn);
    Object.assign(agentOf(second), {
      status: "closed", resumable: true, updatedAt: "2026-12-17T07:15:23.892Z", activeTurn: null, pendingPermissions: [],
    });
    second.desk.session.emitAgents();
    await until(() => Boolean(runOf(second).paseo_unreachable_at));
    expect(runOf(second).status).toBe("running");
    expect(second.desk.session.sends).toHaveLength(0);
    await until(() => second.desk.session.sends.length === 1 && runOf(second).status === "running", 5000);
    expect(runOf(second).paseo_unreachable_at ?? null).toBeNull();
  });

  it("records a send failure once without retrying and surfaces the failure reason", async () => {
    const fixture = await setupTask();
    fixture.desk.session.failSend = new Error("send failed: bearer test-secret");
    const send = vi.spyOn(fixture.desk.session, "send");
    await closeAgent(fixture, safeTurn, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(fixture).status === "awaiting_delivery" && runOf(fixture).runtime_interrupted_json != null);
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    expect(runOf(fixture).interrupted_resume_count).toBe(1);
    const info = parseRuntimeInterrupted(runOf(fixture).runtime_interrupted_json);
    expect(info).toMatchObject({ cause: "resume_failed", attempts: 1, maxAttempts: 2 });
    expect(info?.detail).toContain("send failed");
    expect(info?.detail).not.toContain("test-secret");
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted_resume_failed")).toHaveLength(1);
    expect(inboxOf(fixture)).toMatchObject({ reason: "runtime_interrupted" });
    expect(inboxOf(fixture)?.detail).toContain("自动续跑指令发送失败");
    expect(stopReasonOf(fixture)).toMatchObject({ kind: "runtime_interrupted", interruption: { cause: "resume_failed" } });
  });

  it("does not treat a finished idle turn or an execution error as a restart interruption", async () => {
    const idle = await setupTask();
    idle.desk.session.releaseWait({ status: "idle", error: null, lastMessage: "已完成分析" });
    await until(() => runOf(idle).status === "awaiting_delivery" && runOf(idle).last_message === "已完成分析");
    expect(idle.desk.session.sends).toHaveLength(0);
    await closeAgent(idle, { kind: "finished", lastMessage: "已完成分析" }, "2026-12-17T07:20:00.000Z");
    await until(() => runOf(idle).paseo_runtime_collected === 1);
    await flush();
    expect(idle.desk.session.sends).toHaveLength(0);
    expect(runOf(idle).runtime_interrupted_json ?? null).toBeNull();
    expect(activityKinds(idle)).not.toContain("runtime_interrupted");
    expect(inboxOf(idle)?.reason).toBe("awaiting_delivery");
    expect(stopReasonOf(idle)?.kind).toBe("runtime_collected");

    const errored = await setupTask();
    errored.desk.session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(() => runOf(errored).status === "awaiting_delivery" && runOf(errored).error === "disk full");
    await closeAgent(errored, { kind: "finished", lastMessage: null }, "2026-12-17T07:20:00.000Z");
    await until(() => runOf(errored).paseo_runtime_collected === 1);
    await flush();
    expect(errored.desk.session.sends).toHaveLength(0);
    expect(runOf(errored)).toMatchObject({ error: "disk full", runtime_interrupted_json: null, paseo_runtime_collected: 1 });
    expect(activityKinds(errored)).toContain("execution_error");
    expect(activityKinds(errored)).not.toContain("runtime_interrupted");
    expect(inboxOf(errored)?.reason).toBe("execution_error");
    expect(stopReasonOf(errored)?.kind).toBe("execution_error");
  });

  it("keeps pending permissions, human blocks, external sessions and unrecoverable sessions on their existing paths", async () => {
    const permission = await setupTask();
    await closeAgent(permission, safeTurn, "2026-12-17T07:15:23.892Z", {
      pendingPermissions: [{ id: "perm_1", name: "shell", kind: "exec", title: "需要读密钥", description: null }],
    });
    await until(() => activityKinds(permission).includes("permission"));
    expect(permission.desk.session.sends).toHaveLength(0);
    expect(runOf(permission).runtime_interrupted_json ?? null).toBeNull();
    expect(inboxOf(permission)?.reason).toBe("permission");

    const blocked = await setupTask();
    expect((await json(blocked.desk, blocked.auth, "PATCH", `/api/tasks/${blocked.taskId}`, { status: "blocked" })).status).toBe(200);
    await closeAgent(blocked, safeTurn, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(blocked).status === "awaiting_delivery" && runOf(blocked).runtime_interrupted_json != null);
    await flush();
    expect(blocked.desk.session.sends).toHaveLength(0);
    expect(parseRuntimeInterrupted(runOf(blocked).runtime_interrupted_json)).toMatchObject({
      cause: "blocked_state", detail: "human_blocked",
    });
    expect(blocked.desk.store.tasks.getTask(blocked.taskId)?.status).toBe("blocked");

    const external = await setupTask();
    external.desk.store.runs.markExternalSession(external.runId);
    await closeAgent(external, safeTurn, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(external).status === "awaiting_delivery" && runOf(external).runtime_interrupted_json != null);
    await flush();
    expect(external.desk.session.sends).toHaveLength(0);
    expect(parseRuntimeInterrupted(runOf(external).runtime_interrupted_json)).toMatchObject({
      cause: "blocked_state", detail: "external_session",
    });

    const unrecoverable = await setupTask();
    await closeAgent(unrecoverable, { kind: "finished", lastMessage: null }, "2026-12-17T07:15:23.892Z", { resumable: false });
    await until(() => runOf(unrecoverable).status === "error");
    expect(unrecoverable.desk.session.sends).toHaveLength(0);
    expect(runOf(unrecoverable)).toMatchObject({ status: "error", paseo_session_failure: "not_resumable" });
    expect(runOf(unrecoverable).runtime_interrupted_json ?? null).toBeNull();
    expect(activityKinds(unrecoverable)).toContain("stage_failed");
  });

  it("clears a stale interruption alert when the human resumes in Paseo and resets counters on agent rebind", async () => {
    const fixture = await setupTask();
    const unsafe: ClosedTurnInspection = {
      kind: "interrupted",
      runningTools: [{ name: "edit_file", detailType: "edit", target: "/work/app/src.ts" }],
      loadingCompaction: false,
    };
    await closeAgent(fixture, unsafe, "2026-12-17T07:15:23.892Z");
    await until(() => runOf(fixture).status === "awaiting_delivery" && runOf(fixture).runtime_interrupted_json != null);
    expect(inboxOf(fixture)?.reason).toBe("runtime_interrupted");
    await reopenAgent(fixture, "2026-12-17T07:16:00.000Z");
    await until(() => runOf(fixture).status === "running");
    expect(runOf(fixture).runtime_interrupted_json ?? null).toBeNull();
    expect(inboxOf(fixture)?.reason).not.toBe("runtime_interrupted");
    expect(stopReasonOf(fixture)).toBeNull();

    const at = new Date().toISOString();
    fixture.desk.store.runs.updateStageRun(fixture.runId, {
      runtime_interrupted_json: JSON.stringify({ cause: "resume_limit", toolName: null, detail: null, attempts: 2, maxAttempts: 2, at }),
      interrupted_resume_count: 2,
      interrupted_resume_snapshot_at: at,
      updated_at: at,
    });
    fixture.desk.store.runs.updateStageRun(fixture.runId, { paseo_agent_id: "agt_next", updated_at: at });
    expect(runOf(fixture)).toMatchObject({
      paseo_agent_id: "agt_next",
      runtime_interrupted_json: null,
      interrupted_resume_count: 0,
      interrupted_resume_snapshot_at: null,
    });
  });

  it("retries a torn snapshot before classifying the turn", async () => {
    const fixture = await setupTask();
    fixture.desk.session.closedTurns.push({ kind: "retry" }, safeTurn);
    Object.assign(agentOf(fixture), {
      status: "closed", resumable: true, updatedAt: "2026-12-17T07:15:23.892Z", activeTurn: null, pendingPermissions: [],
    });
    fixture.desk.session.emitAgents();
    await until(() => fixture.desk.session.sends.length === 1 && runOf(fixture).status === "running", 5000);
    expect(runOf(fixture).runtime_interrupted_json ?? null).toBeNull();
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted")).toHaveLength(0);
    expect(activityKinds(fixture).filter((kind) => kind === "runtime_interrupted_resumed")).toHaveLength(1);
  });
});
