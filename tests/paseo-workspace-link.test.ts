import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import type { OpenConfig } from "../server/paseo/official.js";
import { buildPaseoWorkspaceUrl } from "../server/paseo/web-url.js";
import { resolvePaseoWebBaseUrl } from "../server/url.js";
import { fixturePassphrase, authed, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

function decodeWorkspaceSegment(segment: string): string {
  const raw = decodeURIComponent(segment);
  if (!raw.startsWith("b64_")) return raw;
  return Buffer.from(raw.slice(4), "base64url").toString("utf8");
}

describe("paseo workspace url", () => {
  it("keeps a url-safe workspace id and encodes the server id", () => {
    expect(buildPaseoWorkspaceUrl({
      webBaseUrl: "https://app.paseo.sh",
      serverId: "srv_123",
      workspaceId: "ws_abc-123.foo",
    })).toBe("https://app.paseo.sh/h/srv_123/workspace/ws_abc-123.foo");
    expect(buildPaseoWorkspaceUrl({
      webBaseUrl: "https://app.paseo.sh",
      serverId: "srv/a b",
      workspaceId: "ws_ok",
    })).toBe(`https://app.paseo.sh/h/${encodeURIComponent("srv/a b")}/workspace/ws_ok`);
  });

  it("base64url-encodes workspace ids that are not a single safe path segment", () => {
    const workspaceId = "ws/项目 1";
    const url = buildPaseoWorkspaceUrl({
      webBaseUrl: "https://app.paseo.sh",
      serverId: "srv_123",
      workspaceId,
    });
    expect(url).toBeTruthy();
    const segment = new URL(url ?? "").pathname.split("/").at(-1) ?? "";
    expect(segment.startsWith("b64_")).toBe(true);
    expect(decodeWorkspaceSegment(segment)).toBe(workspaceId);
    expect(url).not.toContain("项目");
    expect(url).not.toContain("ws/");
    expect(url).not.toMatch(/paseo:\/\//);
    expect(url).not.toContain("/new");
    expect(url).not.toContain("open=");
    expect(url).not.toBe("https://app.paseo.sh");
    expect(url).not.toBe("https://app.paseo.sh/");
  });

  it("normalizes a custom base and refuses a blank id instead of the homepage", () => {
    expect(buildPaseoWorkspaceUrl({
      webBaseUrl: "https://paseo.example.com/app/",
      serverId: "srv",
      workspaceId: "ws",
    })).toBe("https://paseo.example.com/app/h/srv/workspace/ws");
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "  ", workspaceId: "ws" })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "srv", workspaceId: " " })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: null, workspaceId: "ws" })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "srv", workspaceId: null })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "srv_A", workspaceId: "." })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "srv_A", workspaceId: ".." })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: ".", workspaceId: "ws" })).toBeNull();
    expect(buildPaseoWorkspaceUrl({ webBaseUrl: "https://app.paseo.sh", serverId: "..", workspaceId: "ws" })).toBeNull();
  });

  it("accepts only an http(s) web root and strips a trailing slash", () => {
    expect(resolvePaseoWebBaseUrl({})).toBe("https://app.paseo.sh");
    expect(resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "  " })).toBe("https://app.paseo.sh");
    expect(resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app/" })).toBe("https://paseo.example.com/app");
    expect(() => resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "paseo://desk" })).toThrow(/http/);
    expect(() => resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "javascript:alert(1)" })).toThrow(/http/);
    expect(() => resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "https://app.paseo.sh/?x=1" })).toThrow(/query/);
    expect(() => resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "https://app.paseo.sh/#h" })).toThrow(/hash/);
    expect(() => resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "https://user:s3cret@app.paseo.sh/paseo" })).toThrow(/密码/);
    try {
      resolvePaseoWebBaseUrl({ FOLIO_PASEO_WEB_URL: "https://user:s3cret@app.paseo.sh/paseo" });
    } catch (error) {
      expect(String(error)).not.toContain("s3cret");
    }
  });

  it("refuses to open a desk when the web root is illegal", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-paseo-web-"));
    const dataDir = path.join(root, "desk");
    expect(() => openFolio({ FOLIO_PASEO_WEB_URL: "paseo://desk", DESK_DATA_DIR: dataDir })).toThrow(/http/);
    await expect(readFile(path.join(dataDir, "desk.sqlite"))).rejects.toThrow();
    await cleanup(root);
  });
});

type Detail = {
  currentWorkspace: {
    url: string;
    workspaceId: string;
    connectionId: string;
    connectionName: string;
    stageRunId: string;
  } | null;
  task: { id: string; status: string; workflowState: string; currentRunId: string | null };
  stages: Array<{ id: string; name: string; kind: string; status: string }>;
  runs: Array<{ id: string; kind: string; status: string; paseoAgentId: string | null; paseoWorkspaceId: string | null }>;
};

describe("current paseo workspace", () => {
  it("points the open task at the current run workspace and not the homepage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_abc-123.foo";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const detail = await load(desk, auth, taskId);
    expect(detail.currentWorkspace).toMatchObject({
      url: "https://app.paseo.sh/h/srv_test/workspace/ws_abc-123.foo",
      workspaceId: "ws_abc-123.foo",
      connectionName: "本机",
      stageRunId: detail.task.currentRunId,
    });
    expect(detail.runs[0]?.paseoWorkspaceId).toBe("ws_abc-123.foo");
    expect(detail.currentWorkspace?.url).not.toContain("ws://");
    expect(detail.currentWorkspace?.url).not.toContain("daemon-secret-HIDE");

    const token = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
    expect(token.status).toBe(201);
    const secret = fieldFrom(await token.json(), "secret", "secret");
    const agentDetail = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(agentDetail.status).toBe(200);
    const agentBody = await agentDetail.json() as { runs?: Array<Record<string, unknown>> };
    expect(agentBody.runs?.[0]).toBeTruthy();
    expect(Object.hasOwn(agentBody.runs?.[0] ?? {}, "paseoWorkspaceId")).toBe(false);
    const agentRuns = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/runs`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(agentRuns.status).toBe(200);
    const runsBody = await agentRuns.json() as { runs?: Array<Record<string, unknown>> };
    expect(Object.hasOwn(runsBody.runs?.[0] ?? {}, "paseoWorkspaceId")).toBe(false);
  });

  it("uses a configured web root and encodes an unsafe workspace id", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws/项目 1";
    const desk = await boot(session, { FOLIO_PASEO_WEB_URL: "https://paseo.example.com/app/" });
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const detail = await load(desk, auth, taskId);
    const url = detail.currentWorkspace?.url ?? "";
    expect(url.startsWith("https://paseo.example.com/app/h/srv_test/workspace/b64_")).toBe(true);
    expect(decodeWorkspaceSegment(new URL(url).pathname.split("/").at(-1) ?? "")).toBe("ws/项目 1");
    expect(url).not.toContain("项目");
  });

  it("reads a missing column from the live snapshot, then from stored observations after restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_obs";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const runId = (await load(desk, auth, taskId)).task.currentRunId ?? "";
    desk.store.runs.updateStageRun(runId, { paseo_workspace_id: null, updated_at: new Date().toISOString() });
    const cached = await load(desk, auth, taskId);
    expect(cached.runs[0]?.paseoWorkspaceId).toBeNull();
    expect(cached.currentWorkspace?.workspaceId).toBe("ws_obs");

    const root = desk.root;
    const dataDir = desk.dataDir;
    const passphrase = desk.passphrase;
    await desk.close();
    opened.pop();
    const next = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => new FakeSession(), waitTimeoutMs: 30 },
    );
    opened.push({ root, close: next.close });
    const again = await load(next, await login(next.app, passphrase), taskId);
    expect(again.runs[0]?.paseoWorkspaceId).toBeNull();
    expect(again.currentWorkspace).toMatchObject({
      workspaceId: "ws_obs",
      url: "https://app.paseo.sh/h/srv_test/workspace/ws_obs",
      stageRunId: runId,
    });
  });

  it("backfills the current run when a later snapshot carries the workspace", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = null;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    expect((await load(desk, auth, taskId)).currentWorkspace).toBeNull();
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.workspaceId = "ws_late";
    agent.updatedAt = "2099-01-01T00:00:00.000Z";
    session.emitAgents();
    const detail = await load(desk, auth, taskId);
    expect(detail.runs[0]?.paseoWorkspaceId).toBe("ws_late");
    expect(detail.currentWorkspace?.workspaceId).toBe("ws_late");
    expect(detail.currentWorkspace?.stageRunId).toBe(detail.task.currentRunId);
  });

  it("follows the new stage and hides the link until that run has an agent", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const first = await load(desk, auth, taskId);
    const firstRun = first.task.currentRunId ?? "";
    expect(first.currentWorkspace?.workspaceId).toBe("ws_1");
    const release = holdCreate(session);
    session.createdWorkspaceId = "ws_2";
    const delivering = desk.engine.deliverStage(taskId, firstRun, { kind: "agent", name: "开发 #1", stageRunId: firstRun }, { summary: "交给审查" });
    await until(async () => {
      const detail = await load(desk, auth, taskId);
      const run = detail.runs.find((item) => item.id === detail.task.currentRunId);
      return Boolean(run && run.id !== firstRun && run.status === "starting" && !run.paseoAgentId);
    });
    const mid = await load(desk, auth, taskId);
    expect(mid.currentWorkspace).toBeNull();
    expect(mid.runs.find((item) => item.id === mid.task.currentRunId)?.paseoWorkspaceId).toBeNull();
    release();
    await delivering;
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_1");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(after.currentWorkspace).toMatchObject({ workspaceId: "ws_1", stageRunId: after.task.currentRunId });
    expect(after.currentWorkspace?.stageRunId).not.toBe(firstRun);
  });

  it("points a reused worktree at the follower run, not the owner run", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_shared";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"], true),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const firstRun = (await load(desk, auth, taskId)).task.currentRunId ?? "";
    session.createdWorkspaceId = "ws_other";
    await desk.engine.deliverStage(taskId, firstRun, { kind: "agent", name: "开发 #1", stageRunId: firstRun }, { summary: "交给审查" });
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_shared");
    expect(after.currentWorkspace).toMatchObject({ workspaceId: "ws_shared", stageRunId: after.task.currentRunId });
    expect(after.currentWorkspace?.stageRunId).not.toBe(firstRun);
  });

  it("drops the link across a provider rebuild, then reopens the same workspace", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
    ]);
    const runId = (await load(desk, auth, taskId)).task.currentRunId;
    const release = holdCreate(session);
    session.createdWorkspaceId = "ws_new";
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(async () => {
      const detail = await load(desk, auth, taskId);
      const run = detail.runs.find((item) => item.id === runId);
      return run?.status === "starting" && !run.paseoAgentId;
    });
    const mid = await load(desk, auth, taskId);
    expect(mid.currentWorkspace).toBeNull();
    expect(mid.runs.find((item) => item.id === runId)?.paseoWorkspaceId).toBe("ws_1");
    release();
    await until(() => session.creates.length === 2);
    const after = await load(desk, auth, taskId);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_1");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(after.currentWorkspace).toMatchObject({ workspaceId: "ws_1", stageRunId: runId });
  });

  it("points a same-stage reject at the new run and not the parked run", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const parkedRun = (await load(desk, auth, taskId)).task.currentRunId ?? "";
    const parkedTokens = desk.store.auth.activeRunTokens(parkedRun).map((row) => row.id);
    expect(parkedTokens).toHaveLength(1);
    session.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    expect(desk.store.runs.getStageRun(parkedRun)).toMatchObject({ status: "awaiting_delivery", error: "disk full" });
    expect(desk.store.auth.activeRunTokens(parkedRun).map((row) => row.id)).toEqual(parkedTokens);
    expect((await load(desk, auth, taskId)).currentWorkspace?.workspaceId).toBe("ws_1");
    const release = holdCreate(session);
    session.createdWorkspaceId = "ws_retry";
    const stageId = desk.store.runs.getStageRun(parkedRun)!.task_stage_id;
    const rejecting = json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stageId}/reject`, {
      reason: "交付需要重做", expectedRunId: parkedRun,
    });
    await until(async () => {
      const detail = await load(desk, auth, taskId);
      const run = detail.runs.find((item) => item.id === detail.task.currentRunId);
      return Boolean(run && run.id !== parkedRun && run.status === "starting" && !run.paseoAgentId);
    });
    expect((await load(desk, auth, taskId)).currentWorkspace).toBeNull();
    release();
    expect((await rejecting).status).toBe(200);
    await desk.bridge.drain();
    const after = await load(desk, auth, taskId);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_1");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    expect(after.currentWorkspace).toMatchObject({ workspaceId: "ws_1", stageRunId: after.task.currentRunId });
    expect(after.currentWorkspace?.stageRunId).not.toBe(parkedRun);
  });

  it("hides the link when the current execution has no workspace to open", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_1";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = desk.store.connections.listConnections().find((item) => item.server_id === "srv_test")?.id
      ?? await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);

    const idleTemplate = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const idle = await makeTask(desk, auth, project, "还没开始", idleTemplate);
    expect((await load(desk, auth, idle)).currentWorkspace).toBeNull();

    const humanTemplate = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("验收", "human_only", 1, []),
    ]);
    const humanTask = await makeTask(desk, auth, project, "转到人", humanTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const humanRun = (await load(desk, auth, humanTask)).task.currentRunId ?? "";
    await desk.engine.deliverStage(humanTask, humanRun, { kind: "agent", name: "开发 #1", stageRunId: humanRun }, { summary: "给人" });
    const humanDetail = await load(desk, auth, humanTask);
    expect(humanDetail.runs.some((item) => item.paseoWorkspaceId === "ws_1")).toBe(true);
    expect(humanDetail.runs.find((item) => item.id === humanDetail.task.currentRunId)?.kind).toBe("human_only");
    expect(humanDetail.currentWorkspace).toBeNull();

    const delayTemplate = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      delayStage("冷却", 1, 86400),
    ]);
    const delayTask = await makeTask(desk, auth, project, "转到等待", delayTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${delayTask}/start`, {})).status).toBe(200);
    const delayRun = (await load(desk, auth, delayTask)).task.currentRunId ?? "";
    await desk.engine.deliverStage(delayTask, delayRun, { kind: "agent", name: "开发 #1", stageRunId: delayRun }, { summary: "去等" });
    const delayDetail = await load(desk, auth, delayTask);
    expect(delayDetail.runs.find((item) => item.id === delayDetail.task.currentRunId)?.kind).toBe("delay");
    expect(delayDetail.currentWorkspace).toBeNull();

    const live = await makeTask(desk, auth, project, "还能打开", idleTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${live}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, live)).currentWorkspace?.workspaceId).toBe("ws_1");
    const now = new Date().toISOString();
    desk.store.tasks.updateTask(live, { workflow_state: "waiting_slot", updated_at: now });
    expect((await load(desk, auth, live)).currentWorkspace).toBeNull();
    desk.store.tasks.updateTask(live, { workflow_state: "waiting_dependencies", updated_at: now });
    expect((await load(desk, auth, live)).currentWorkspace).toBeNull();
    desk.store.tasks.updateTask(live, { workflow_state: "running", updated_at: now });
    expect((await load(desk, auth, live)).currentWorkspace?.workspaceId).toBe("ws_1");

    const blind = new FakeSession();
    blind.holdWaits = true;
    blind.createdWorkspaceId = "ws_blind";
    const blindDesk = await boot(blind);
    const blindAuth = await login(blindDesk.app, blindDesk.passphrase);
    const blindTask = await startTask(blindDesk, blindAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const blindDetail = await load(blindDesk, blindAuth, blindTask);
    expect(blindDetail.runs[0]?.paseoWorkspaceId).toBe("ws_blind");
    expect(blindDetail.currentWorkspace).toBeNull();

    session.createdWorkspaceId = null;
    const empty = await makeTask(desk, auth, project, "没有目录", idleTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${empty}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, empty)).currentWorkspace).toBeNull();

    const gone = await makeTask(desk, auth, project, "连接没了", idleTemplate);
    session.createdWorkspaceId = "ws_gone";
    expect((await json(desk, auth, "POST", `/api/tasks/${gone}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, gone)).currentWorkspace?.workspaceId).toBe("ws_gone");
    expect((await json(desk, auth, "DELETE", `/api/connections/${connectionId}`, {})).status).toBe(200);
    expect((await load(desk, auth, gone)).currentWorkspace).toBeNull();
  });

  it("keeps the link for a failed, parked, blocked, or delivered run, then hides it after acceptance", async () => {
    const parked = new FakeSession();
    parked.serverId = "srv_test";
    parked.createdWorkspaceId = "ws_parked";
    const parkedDesk = await boot(parked);
    const parkedAuth = await login(parkedDesk.app, parkedDesk.passphrase);
    const parkedTask = await startTask(parkedDesk, parkedAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    await until(async () => (await load(parkedDesk, parkedAuth, parkedTask)).runs[0]?.status === "awaiting_delivery");
    expect((await load(parkedDesk, parkedAuth, parkedTask)).currentWorkspace?.workspaceId).toBe("ws_parked");

    const human = new FakeSession();
    human.serverId = "srv_test";
    human.createdWorkspaceId = "ws_human";
    const humanDesk = await boot(human);
    const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
    const humanTask = await startTask(humanDesk, humanAuth, [stage("澄清", "agent", 0, ["omp/viate/grok-4.7"])]);
    await until(async () => (await load(humanDesk, humanAuth, humanTask)).runs[0]?.status === "awaiting_delivery");
    expect((await load(humanDesk, humanAuth, humanTask)).currentWorkspace?.workspaceId).toBe("ws_human");

    const blocked = new FakeSession();
    blocked.holdWaits = true;
    blocked.serverId = "srv_test";
    blocked.createdWorkspaceId = "ws_blocked";
    const blockedDesk = await boot(blocked);
    const blockedAuth = await login(blockedDesk.app, blockedDesk.passphrase);
    const blockedTask = await startTask(blockedDesk, blockedAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const blockedAgent = blocked.agents[0];
    if (!blockedAgent) throw new Error("missing agent");
    blockedAgent.pendingPermissions = [{ id: "perm_blocked", name: "shell", kind: "exec", title: "等钥匙", description: null }];
    blockedAgent.status = "running";
    blockedAgent.updatedAt = "2026-11-28T00:00:01.000Z";
    blocked.emitAgents();
    await until(async () => (await load(blockedDesk, blockedAuth, blockedTask)).task.status === "blocked");
    const blockedDetail = await load(blockedDesk, blockedAuth, blockedTask);
    expect(blockedDetail.task.status).toBe("blocked");
    expect(blockedDetail.task.workflowState).toBe("blocked");
    expect(blockedDetail.currentWorkspace?.workspaceId).toBe("ws_blocked");

    const review = new FakeSession();
    review.holdWaits = true;
    review.serverId = "srv_test";
    review.createdWorkspaceId = "ws_review";
    const reviewDesk = await boot(review);
    const reviewAuth = await login(reviewDesk.app, reviewDesk.passphrase);
    const reviewTask = await startTask(reviewDesk, reviewAuth, [{
      ...stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      autoAdvance: false,
    }]);
    const reviewRun = (await load(reviewDesk, reviewAuth, reviewTask)).task.currentRunId ?? "";
    await reviewDesk.engine.deliverStage(reviewTask, reviewRun, { kind: "agent", name: "开发 #1", stageRunId: reviewRun }, { summary: "等验收" });
    const delivered = await load(reviewDesk, reviewAuth, reviewTask);
    expect(delivered.task.status).toBe("awaiting_review");
    expect(delivered.runs[0]?.status).toBe("delivered");
    expect(delivered.currentWorkspace?.workspaceId).toBe("ws_review");
    expect((await json(reviewDesk, reviewAuth, "POST", `/api/tasks/${reviewTask}/accept`, { expectedRunId: reviewRun })).status).toBe(200);
    const done = await load(reviewDesk, reviewAuth, reviewTask);
    expect(done.task.status).toBe("done");
    expect(done.task.workflowState).toBe("completed");
    expect(done.currentWorkspace).toBeNull();
  });

  it("does not bind a create that finishes after the connection moves to another host", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = "ws_created_on_A";
    const release = holdCreate(session);
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, connectionId);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "创建换端点", templateId);
    const pending = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    await until(() => {
      const runId = desk.store.tasks.getTask(taskId)?.current_run_id;
      const run = runId ? desk.store.runs.getStageRun(runId) : null;
      return Boolean(run && run.status === "starting" && run.spawn_nonce);
    });
    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
    release();
    expect((await pending).status).toBe(200);
    const detail = await load(desk, auth, taskId);
    expect(detail.currentWorkspace).toBeNull();
    expect(detail.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_created_on_A");
    const run = desk.store.runs.getStageRun(detail.task.currentRunId ?? "");
    expect(run?.paseo_agent_id ?? null).toBeNull();
    expect(run?.paseo_workspace_id ?? null).toBeNull();
  });

  it("does not bind a 429 replacement that finishes after the connection moves", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = "ws_anchor";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]),
    ]);
    const before = await load(desk, auth, taskId);
    const connectionId = before.currentWorkspace?.connectionId ?? "";
    const release = holdCreate(session);
    session.createdWorkspaceId = "ws_created_on_A";
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(() => {
      const run = desk.store.runs.getStageRun(before.task.currentRunId ?? "");
      return run?.status === "starting" && !run.paseo_agent_id && run.paseo_workspace_id === "ws_anchor";
    });
    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
    release();
    await until(() => session.creates.length >= 2);
    const detail = await load(desk, auth, taskId);
    expect(detail.currentWorkspace).toBeNull();
    expect(detail.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_created_on_A");
    const run = desk.store.runs.getStageRun(before.task.currentRunId ?? "");
    expect(run?.paseo_agent_id ?? null).toBeNull();
    expect(run?.paseo_workspace_id).toBe("ws_anchor");
  });

  it("hides the reuse anchor when a 429 replacement fails", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_test";
    session.createdWorkspaceId = "ws_anchor";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"], true),
    ]);
    const runId = (await load(desk, auth, taskId)).task.currentRunId ?? "";
    session.failCreate = new Error("replacement failed");
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "failed");
    const failed = await load(desk, auth, taskId);
    expect(failed.currentWorkspace).toBeNull();
    expect(desk.store.runs.getStageRun(runId)?.paseo_agent_id ?? null).toBeNull();
    expect(desk.store.runs.getStageRun(runId)?.paseo_workspace_id).toBe("ws_anchor");
    session.failCreate = null;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${desk.store.runs.getStageRun(runId)!.task_stage_id}/reject`, {
      reason: "恢复执行环境后重做", expectedRunId: runId,
    })).status).toBe(200);
    await until(() => session.creates.length === 2);
    expect(session.creates[1]?.options.workspaceId).toBe("ws_anchor");
    expect(session.creates[1]?.options.worktree).toBeUndefined();
  });

  it("does not treat a cached workspace from the previous endpoint as the current host", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = "ws_from_A";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const before = await load(desk, auth, taskId);
    const runId = before.task.currentRunId ?? "";
    desk.store.runs.updateStageRun(runId, {
      paseo_workspace_id: null,
      paseo_endpoint_generation: null,
      updated_at: new Date().toISOString(),
    });
    expect((await load(desk, auth, taskId)).currentWorkspace?.workspaceId).toBe("ws_from_A");
    const connectionId = before.currentWorkspace?.connectionId ?? "";
    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
    const after = await load(desk, auth, taskId);
    expect(after.currentWorkspace).toBeNull();
    expect(after.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_from_A");
  });

  it("does not backfill a workspace inspected after the endpoint moved", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = null;
    session.revealWorkspaceId = "ws_from_A";
    let releaseInspect: () => void = () => {};
    session.refreshGate = new Promise((resolve) => {
      releaseInspect = resolve;
    });
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"], true),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const first = await load(desk, auth, taskId);
    const firstRun = first.task.currentRunId ?? "";
    const connectionId = desk.store.runs.getStageRun(firstRun)?.connection_id ?? "";
    const delivering = desk.engine.deliverStage(taskId, firstRun, { kind: "agent", name: "开发 #1", stageRunId: firstRun }, { summary: "交给审查" });
    await until(() => session.refreshCalls >= 1);
    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    releaseInspect();
    await delivering;
    const after = await load(desk, auth, taskId);
    expect(after.currentWorkspace).toBeNull();
    expect(after.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_from_A");
    expect(desk.store.runs.getStageRun(firstRun)?.paseo_workspace_id ?? null).not.toBe("ws_from_A");
  });
});

describe("paseo server id", () => {
  it("stores a relay server id, falls back to the url, and replaces it when the endpoint changes", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const first = relayLink("srv_laptop_01");
    const created = await json(desk, auth, "POST", "/api/connections", { name: "书桌", url: first, password: "daemon-secret-HIDE" });
    expect(created.status).toBe(201);
    const createdBody: unknown = await created.json();
    expect(JSON.stringify(createdBody)).not.toContain("daemon-secret-HIDE");
    const connectionId = idFrom(createdBody, "connection");
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_laptop_01");

    desk.store.connections.updateConnection(connectionId, { server_id: null, updated_at: new Date().toISOString() });
    session.serverId = null;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBeNull();
    const project = await makeProject(desk, auth, connectionId);
    session.createdWorkspaceId = "ws_relay";
    session.holdWaits = true;
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "中继", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, taskId)).currentWorkspace?.url).toBe("https://app.paseo.sh/h/srv_laptop_01/workspace/ws_relay");

    const next = relayLink("srv_phone");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: next })).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_phone");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBeNull();
  });

  it("remembers a direct server id from watch, test, and catalog, and keeps it after disconnect", async () => {
    const session = new FakeSession();
    session.serverId = "srv_watch";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const watched = await connect(desk, auth);
    expect(desk.store.connections.getConnection(watched)?.server_id).toBe("srv_watch");
    expect((await json(desk, auth, "POST", `/api/connections/${watched}/unwatch`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(watched)?.server_id).toBe("srv_watch");

    session.serverId = "srv_test_call";
    const tested = await json(desk, auth, "POST", "/api/connections", { name: "探测", url: "ws://127.0.0.1:6767/ws" });
    const testedId = idFrom(await tested.json(), "connection");
    expect((await json(desk, auth, "POST", `/api/connections/${testedId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(testedId)?.server_id).toBe("srv_test_call");

    session.serverId = "srv_catalog";
    const catalog = await json(desk, auth, "POST", "/api/connections", { name: "目录", url: "ws://127.0.0.1:6767/ws" });
    const catalogId = idFrom(await catalog.json(), "connection");
    expect((await json(desk, auth, "GET", `/api/connections/${catalogId}/catalog`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(catalogId)?.server_id).toBe("srv_catalog");
  });

  it("does not attach an existing workspace to a host the connection was switched onto", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.serverId = "srv_A";
    session.createdWorkspaceId = "ws_from_A";
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startTask(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const before = await load(desk, auth, taskId);
    expect(before.currentWorkspace?.url).toBe("https://app.paseo.sh/h/srv_A/workspace/ws_from_A");
    const connectionId = before.currentWorkspace?.connectionId ?? "";
    session.serverId = "srv_B";
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
    const after = await load(desk, auth, taskId);
    expect(after.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_from_A");
    expect(after.currentWorkspace).toBeNull();
  });

  it("drops a server id learned by a test that started before the endpoint changed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-paseo-gen-"));
    const dataDir = path.join(root, "desk");
    const held = new FakeSession();
    held.serverId = "srv_A";
    let releaseConnect: () => void = () => {};
    held.connectGate = new Promise((resolve) => {
      releaseConnect = resolve;
    });
    const later = new FakeSession();
    later.serverId = "srv_B";
    const sessions = [held, later];
    let openedCount = 0;
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => sessions[Math.min(openedCount++, sessions.length - 1)] ?? later, waitTimeoutMs: 30 },
    );
    const passphrase = fixturePassphrase(desk.store);
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", { name: "搬家", url: "ws://127.0.0.1:6767/ws" });
    const connectionId = idFrom(await created.json(), "connection");
    const first = json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {});
    await until(() => openedCount >= 1);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
    releaseConnect();
    expect((await first).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_B");
  });

  it("advances the endpoint generation for each overlapping retarget", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const gate = holdClose(session);
    const first = json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" });
    await gate.entered;
    const second = json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6769/ws" });
    gate.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const row = desk.store.connections.getConnection(connectionId);
    expect(row?.endpoint_generation).toBe(2);
    expect(["ws://127.0.0.1:6768/ws", "ws://127.0.0.1:6769/ws"]).toContain(row?.url);
  });

  it("keeps a successful endpoint probe from relabeling another watch session", async () => {
    const initial = new FakeSession();
    const oldWatch = new FakeSession();
    oldWatch.agents = [sampleAgent({ id: "agt_old" })];
    const probe = new FakeSession();
    probe.serverId = "srv_next";
    const newWatch = new FakeSession();
    newWatch.serverId = "srv_next";
    newWatch.agents = [sampleAgent({ id: "agt_next" })];
    let oldOpens = 0;
    const desk = await boot(({ url, clientId }) => {
      if (url === "ws://127.0.0.1:6767/ws") return oldOpens++ === 0 ? initial : oldWatch;
      return clientId.startsWith("folio-test-") ? probe : newWatch;
    });
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const closing = holdClose(initial);
    const retargeting = json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" });
    await closing.entered;
    try {
      expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
      expect(desk.bridge.cachedAgent(connectionId, "agt_old")?.id).toBe("agt_old");
    } finally {
      closing.release();
      expect((await retargeting).status).toBe(200);
    }

    expect(desk.bridge.cachedAgent(connectionId, "agt_old")).toBeNull();
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_next");
    expect(desk.bridge.cachedAgent(connectionId, "agt_old")).toBeNull();
    expect(await desk.bridge.inspect(connectionId, "agt_old")).toBeNull();
    expect(oldWatch.refreshCalls).toBe(0);

    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.bridge.cachedAgent(connectionId, "agt_next")?.id).toBe("agt_next");
    expect((await desk.bridge.inspect(connectionId, "agt_next"))?.id).toBe("agt_next");
    expect(newWatch.refreshCalls).toBe(1);
  });

  it("drops a server id learned at an intermediate endpoint generation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-paseo-mid-"));
    const dataDir = path.join(root, "desk");
    const probe = new FakeSession();
    probe.serverId = "srv_MID";
    let releaseConnect: () => void = () => {};
    probe.connectGate = new Promise((resolve) => {
      releaseConnect = resolve;
    });
    const finalSession = new FakeSession();
    finalSession.serverId = "srv_FINAL";
    const sessions = [probe, finalSession];
    let openedCount = 0;
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => sessions[Math.min(openedCount++, sessions.length - 1)] ?? finalSession, waitTimeoutMs: 30 },
    );
    const passphrase = fixturePassphrase(desk.store);
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", { name: "搬家", url: "ws://127.0.0.1:6767/ws" });
    const connectionId = idFrom(await created.json(), "connection");
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.endpoint_generation).toBe(1);
    const first = json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {});
    await until(() => openedCount >= 1);
    expect((await json(desk, auth, "PATCH", `/api/connections/${connectionId}`, { url: "ws://127.0.0.1:6769/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_FINAL");
    expect(desk.store.connections.getConnection(connectionId)?.endpoint_generation).toBe(2);
    releaseConnect();
    expect((await first).status).toBe(200);
    expect(desk.store.connections.getConnection(connectionId)?.server_id).toBe("srv_FINAL");
  });

  it("does not claim a directory agent published by the previous endpoint", async () => {
    const prepared = await abandonedStart("认领换端点");
    const previous = new FakeSession();
    previous.serverId = "srv_A";
    previous.agents = [sampleAgent({
      id: "agt_claimed",
      workspaceId: "ws_created_on_A",
      status: "running",
      labels: { "folio.spawn_nonce": prepared.nonce, "folio.run_id": prepared.runId },
    })];
    let releaseAgents: () => void = () => {};
    previous.agentGate = new Promise((resolve) => {
      releaseAgents = resolve;
    });
    const next = new FakeSession();
    next.serverId = "srv_B";
    const desk = reopen(prepared, [previous, next]);
    const auth = await login(desk.app, prepared.passphrase);
    const starting = desk.start();
    await until(() => previous.subscribeCalls >= 1);
    expect((await json(desk, auth, "PATCH", `/api/connections/${prepared.connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${prepared.connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(prepared.connectionId)?.server_id).toBe("srv_B");
    releaseAgents();
    await starting;
    const detail = await load(desk, auth, prepared.taskId);
    expect(detail.currentWorkspace).toBeNull();
    expect(detail.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_created_on_A");
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(prepared.taskId)?.current_run_id ?? "")?.paseo_agent_id ?? null).not.toBe("agt_claimed");
  });

  it("does not claim an agent listed after the endpoint moved", async () => {
    const prepared = await abandonedStart("目录换端点");
    const previous = new FakeSession();
    previous.serverId = "srv_A";
    let releaseList: () => void = () => {};
    previous.listGate = new Promise((resolve) => {
      releaseList = resolve;
    });
    const next = new FakeSession();
    next.serverId = "srv_B";
    const desk = reopen(prepared, [previous, next]);
    const auth = await login(desk.app, prepared.passphrase);
    const starting = desk.start();
    await until(() => previous.listCalls >= 1);
    expect((await json(desk, auth, "PATCH", `/api/connections/${prepared.connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/connections/${prepared.connectionId}/test`, {})).status).toBe(200);
    expect(desk.store.connections.getConnection(prepared.connectionId)?.server_id).toBe("srv_B");
    previous.agents = [sampleAgent({
      id: "agt_listed",
      workspaceId: "ws_created_on_A",
      status: "running",
      labels: { "folio.spawn_nonce": prepared.nonce, "folio.run_id": prepared.runId },
    })];
    releaseList();
    await starting;
    const detail = await load(desk, auth, prepared.taskId);
    expect(detail.currentWorkspace).toBeNull();
    expect(detail.currentWorkspace?.url ?? "").not.toBe("https://app.paseo.sh/h/srv_B/workspace/ws_created_on_A");
    expect(desk.store.runs.getStageRun(desk.store.tasks.getTask(prepared.taskId)?.current_run_id ?? "")?.paseo_agent_id ?? null).not.toBe("agt_listed");
  });
});

function relayLink(serverId: string): string {
  const offer = {
    v: 2,
    serverId,
    daemonPublicKeyB64: "relay-public-key-DO-NOT-LEAK",
    relay: { endpoint: "relay.paseo.sh:443", useTls: true },
    minimumSecurityMode: "protected",
  };
  return `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
}

function holdCreate(session: FakeSession): () => void {
  let release: () => void = () => {};
  session.createGate = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}

function holdClose(session: FakeSession): { entered: Promise<void>; release: () => void } {
  const original = session.close.bind(session);
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  session.close = () => {
    entered();
    return gate.then(() => original());
  };
  return { entered: ready, release };
}

async function abandonedStart(title: string): Promise<{
  root: string;
  dataDir: string;
  passphrase: string;
  connectionId: string;
  taskId: string;
  runId: string;
  nonce: string;
}> {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_A";
  session.createdWorkspaceId = "ws_created_on_A";
  const release = holdCreate(session);
  const first = await boot(session);
  const auth = await login(first.app, first.passphrase);
  const connectionId = await connect(first, auth);
  const project = await makeProject(first, auth, connectionId);
  const templateId = await makeTemplate(first, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
  const taskId = await makeTask(first, auth, project, title, templateId);
  const pending = json(first, auth, "POST", `/api/tasks/${taskId}/start`, {});
  await until(() => {
    const runId = first.store.tasks.getTask(taskId)?.current_run_id;
    const run = runId ? first.store.runs.getStageRun(runId) : null;
    return Boolean(run?.status === "starting" && run.spawn_nonce);
  });
  const runId = first.store.tasks.getTask(taskId)?.current_run_id ?? "";
  const nonce = first.store.runs.getStageRun(runId)?.spawn_nonce ?? "";
  const saved = { root: first.root, dataDir: first.dataDir, passphrase: first.passphrase, connectionId, taskId, runId, nonce };
  await first.close();
  opened.pop();
  release();
  await pending.catch(() => undefined);
  return saved;
}

function reopen(prepared: { root: string; dataDir: string }, sessions: FakeSession[]): OpenedFolio {
  let openedCount = 0;
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: prepared.dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => sessions[Math.min(openedCount++, sessions.length - 1)] ?? sessions[0], waitTimeoutMs: 30 },
  );
  opened.push({ root: prepared.root, close: desk.close });
  return desk;
}

async function boot(session: FakeSession | ((config: OpenConfig) => FakeSession), env: Record<string, string> = {}): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-paseo-ws-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test", ...env },
    { opener: typeof session === "function" ? session : () => session, waitTimeoutMs: 30 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", {
    name: "本机",
    url: "ws://127.0.0.1:6767/ws",
    password: "daemon-secret-HIDE",
  });
  expect(created.status).toBe(201);
  const connectionId = idFrom(await created.json(), "connection");
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  return connectionId;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, connectionId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name: "主项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency: 0,
  });
  expect(response.status).toBe(201);
  return idFrom(await response.json(), "project");
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((item) => {
    if (!item || typeof item !== "object" || !("kind" in item)) return false;
    return item.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: "模板",
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    reuseStageAgent: false,
    stages,
  });
  expect(response.status).toBe(201);
  return idFrom(await response.json(), "template");
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[], isolate = false) {
  return {
    name,
    kind,
    position,
    promptTemplate: kind === "human_only" ? "" : `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null as string | null, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: isolate,
  };
}

function delayStage(name: string, position: number, delaySeconds: number) {
  return {
    name,
    kind: "delay" as const,
    position,
    promptTemplate: "",
    delaySeconds,
  };
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "把功能做完",
    acceptanceCriteria: "人能验收",
    templateId,
  });
  expect(response.status).toBe(201);
  return idFrom(await response.json(), "task");
}

async function startTask(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: unknown[],
): Promise<string> {
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, connectionId);
  const templateId = await makeTemplate(desk, auth, stages);
  const taskId = await makeTask(desk, auth, project, "打开 workspace", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  return taskId;
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Detail> {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<Detail>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Workflow waits run on the platform clock. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workspace link");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function idFrom(body: unknown, key: "connection" | "project" | "template" | "task"): string {
  return fieldFrom(body, key, "id");
}

function fieldFrom(body: unknown, key: string, field: string): string {
  if (!body || typeof body !== "object" || !(key in body)) throw new Error(`missing ${key}`);
  const record = Reflect.get(body, key);
  if (field === key && typeof record === "string" && record.length > 0) return record;
  if (!record || typeof record !== "object" || !(field in record)) throw new Error(`missing ${key} ${field}`);
  const id = Reflect.get(record, field);
  if (typeof id !== "string" || id.length === 0) throw new Error(`missing ${key} id`);
  return id;
}
