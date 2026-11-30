import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import { onFolioEvent } from "../server/events/bus.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { runtimeAgentConfig } from "../server/paseo/official.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow M2 review batch 1", () => {
  it("accepts only through the engine and keeps admin final-done on human_only", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "验收", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("人工验收", "human_only", 1, []),
    ]);
    const taskId = await makeTask(desk, auth, project, "要走阶段", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const early = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.getTask(taskId)?.current_run_id });
    expect(early.status).toBe(409);
    expect((await load(desk, auth, taskId)).task.status).not.toBe("done");
    const patched = await json(desk, auth, "PATCH", `/api/tasks/${taskId}`, { status: "awaiting_review" });
    expect(patched.status).toBe(409);

    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "开发完" });
    detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("waiting_human");
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === taskId) events.push(event.type);
    });
    const accepted = await json(desk, auth, "POST", `/api/tasks/${taskId}/accept`, { expectedRunId: desk.store.getTask(taskId)?.current_run_id });
    stop();
    expect(accepted.status).toBe(200);
    detail = await load(desk, auth, taskId);
    expect(detail.task.status).toBe("done");
    expect(detail.task.workflowState).toBe("completed");
    expect(events).toContain("workflow.completed");
    const live = desk.store.db.prepare("SELECT COUNT(*) AS n FROM run_tokens WHERE task_id = ? AND revoked_at IS NULL").get(taskId) as { n: number };
    expect(live.n).toBe(0);

    const agentTemplate = await makeTemplate(desk, auth, [stage("只交给代理", "agent", 0, ["omp/viate/grok-4.7"])]);
    const agentTask = await makeTask(desk, auth, project, "代理末段", agentTemplate);
    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "代管" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const token = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "代管", scope: "admin", canApproveHumanStages: true });
    const secret = ((await token.json()) as { secret: string }).secret;
    expect((await json(desk, auth, "POST", `/api/tasks/${agentTask}/start`, {})).status).toBe(200);
    const agentDetail = await load(desk, auth, agentTask);
    const adminDeliver = await desk.app.request(`http://localhost/api/agent/v1/tasks/${agentTask}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ stageRunId: agentDetail.runs[0]!.id, summary: "代理交了" }),
    });
    expect(adminDeliver.status).toBe(200);
    const afterAdmin = await load(desk, auth, agentTask);
    expect(afterAdmin.task.status).toBe("done");
    expect(afterAdmin.task.workflowState).toBe("completed");

    const humanTemplate = await makeTemplate(desk, auth, [stage("人工末段", "human_only", 0, [])]);
    const humanTask = await makeTask(desk, auth, project, "人工末段", humanTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const humanDetail = await load(desk, auth, humanTask);
    const adminApprove = await desk.app.request(`http://localhost/api/agent/v1/tasks/${humanTask}/stages/${humanDetail.stages[0]!.id}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "代过人工", expectedRunId: desk.store.getTask(humanTask)?.current_run_id }),
    });
    expect(adminApprove.status).toBe(200);
    expect((await load(desk, auth, humanTask)).task.status).toBe("done");
  });

  it("clears done when a rejected upstream has to wait, so a new downstream stays blocked", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "打回", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("人工验收", "human_only", 1, []),
    ]);
    const upstream = await makeTask(desk, auth, project, "上游", templateId);
    const holder = await makeTask(desk, auth, project, "占槽", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
    let detail = await load(desk, auth, upstream);
    await desk.engine.deliverStage(upstream, detail.runs[0]!.id, { kind: "agent", name: "开发", stageRunId: detail.runs[0]!.id }, { summary: "完" });
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/accept`, { expectedRunId: desk.store.getTask(upstream)?.current_run_id })).status).toBe(200);
    expect((await load(desk, auth, upstream)).task.status).toBe("done");
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    detail = await load(desk, auth, upstream);
    const rejected = await json(desk, auth, "POST", `/api/tasks/${upstream}/stages/${detail.stages[1]!.id}/reject`, {
      targetStageId: detail.stages[0]!.id,
      reason: "重做",
      expectedRunId: desk.store.getTask(upstream)?.current_run_id,
    });
    expect(rejected.status).toBe(200);
    const after = await load(desk, auth, upstream);
    expect(after.task.status).not.toBe("done");
    expect(after.task.workflowState).toBe("waiting_slot");
    const downstream = await makeTask(desk, auth, project, "下游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
  });

  it("revokes the previous run on same-stage reject and refuses its token", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "重试", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "重试", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const detail = await load(desk, auth, taskId);
    session.releaseWait({ status: "idle", error: null, lastMessage: "停了" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const reason = "交付需要重做";
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/reject`, {
      reason, expectedRunId: detail.runs[0]!.id,
    })).status).toBe(200);
    const after = await load(desk, auth, taskId);
    expect(after.runs[0]?.status).toBe("rejected");
    expect(after.runs.filter((run) => run.status === "running" || run.status === "starting")).toHaveLength(1);
    const rows = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").all(hashToken(token)) as Array<{ revoked_at: string | null }>;
    expect(rows[0]?.revoked_at).toBeTruthy();
    const stale = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/comments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "旧令牌评论" }),
    });
    expect(stale.status).toBe(401);
    expect(desk.store.listComments(taskId).map((comment) => comment.body)).toEqual([reason]);
    const current = after.runs.find((run) => run.status === "running" || run.status === "starting");
    expect(desk.store.getTask(taskId)?.current_run_id).toBe(current?.id);
    expect(detail.runs[0]!.id).not.toBe(current?.id);
  });

  it("does not let a late createAgent or switchAgentModel undo deliver", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let releaseCreate = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "竞态", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "窗口", templateId);
    const starting = json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    await until(async () => (await load(desk, auth, taskId)).runs.length === 1);
    const first = (await load(desk, auth, taskId)).runs[0]!;
    const delivered = desk.engine.deliverStage(taskId, first.id, { kind: "human", name: "人" }, { summary: "先交付" });
    await until(async () => (await load(desk, auth, taskId)).runs.length === 2);
    releaseCreate();
    await delivered;
    expect((await starting).status).toBe(200);
    await until(() => session.creates.length >= 2);
    const detail = await load(desk, auth, taskId);
    expect(detail.runs[0]?.status).toBe("delivered");
    expect(detail.runs[0]?.status).not.toBe("running");
    expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "active"]);
    expect(detail.task.workflowState).toBe("running");

    const switched = new FakeSession();
    switched.holdWaits = true;
    let releaseSwitch = () => {};
    switched.switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const other = await boot(switched);
    const otherAuth = await login(other.app, other.passphrase);
    const otherConnection = await connect(other, otherAuth);
    const otherProject = await makeProject(other, otherAuth, "切换", otherConnection, 0);
    const otherTemplate = await makeTemplate(other, otherAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"])]);
    const otherTask = await makeTask(other, otherAuth, otherProject, "切换中交付", otherTemplate);
    expect((await json(other, otherAuth, "POST", `/api/tasks/${otherTask}/start`, {})).status).toBe(200);
    switched.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "半截" });
    await until(() => switched.switches.length === 1);
    const run = (await load(other, otherAuth, otherTask)).runs[0]!;
    await other.engine.deliverStage(otherTask, run.id, { kind: "human", name: "人" }, { summary: "切换前交付" });
    releaseSwitch();
    await until(async () => (await load(other, otherAuth, otherTask)).runs[0]?.status === "delivered");
    expect((await load(other, otherAuth, otherTask)).runs[0]?.candidateIndex).toBe(0);
    expect((await load(other, otherAuth, otherTask)).runs[0]?.status).toBe("delivered");
  });

  it("keeps a live running stage after restart once watches are restored", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const root = await mkdtemp(path.join(tmpdir(), "folio-restart-"));
    const dataDir = path.join(root, "desk");
    const first = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
    );
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    const auth = await login(first.app, passphrase);
    const connectionId = await connect(first, auth);
    const project = await makeProject(first, auth, "重启", connectionId, 0);
    const templateId = await makeTemplate(first, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(first, auth, project, "还在跑", templateId);
    expect((await json(first, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect((await load(first, auth, taskId)).task.workflowState).toBe("running");
    await first.close();

    const second = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
    );
    opened.push({ root, close: second.close });
    expect(second.store.getStageRun(second.store.listStageRuns(taskId)[0]!.id)?.status).toBe("running");
    await second.start();
    const detail = await load(second, auth, taskId);
    expect(detail.task.workflowState).toBe("running");
    expect(detail.runs[0]?.status).toBe("running");
    await second.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "重启后交付" });
    expect((await load(second, auth, taskId)).runs[0]?.status).toBe("delivered");
  });

  it("advances a delivered autoAdvance=false stage on approve and rejects delay autoAdvance false", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "推进", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      { ...stage("开发", "agent", 0, ["omp/viate/grok-4.7"]), autoAdvance: false },
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "等推进", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "先停" });
    detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("waiting_human");
    expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "pending"]);
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/approve`, {
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    detail = await load(desk, auth, taskId);
    expect(detail.stages.map((stage) => stage.status)).toEqual(["delivered", "active"]);
    expect(detail.task.workflowState).toBe("running");
    const again = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[0]!.id}/approve`, {
      expectedRunId: desk.store.getTask(taskId)?.current_run_id,
    });
    expect(again.status).toBe(200);
    expect((await load(desk, auth, taskId)).runs.filter((run) => run.status === "running" || run.status === "starting")).toHaveLength(1);
    const badDelay = await json(desk, auth, "POST", "/api/templates", {
      name: "坏定时",
      stages: [{ name: "等", kind: "delay", position: 0, delaySeconds: 60, autoAdvance: false }],
    });
    expect(badDelay.status).toBe(400);
  });

  it("drains waiting slots in created_at order and releases the slot when an agent parks idle", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "队列", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const first = await makeTask(desk, auth, project, "先建", templateId);
    const second = await makeTask(desk, auth, project, "后建", templateId);
    const holder = await makeTask(desk, auth, project, "占着", templateId);
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", first);
    desk.store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-02T00:00:00.000Z", second);
    expect((await json(desk, auth, "POST", `/api/tasks/${holder}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "PATCH", `/api/tasks/${second}`, { description: "把后建的 updated_at 抬高" })).status).toBe(200);
    const held = (await load(desk, auth, holder)).runs[0]!;
    await desk.engine.deliverStage(holder, held.id, { kind: "agent", name: "占着 #1", stageRunId: held.id }, { summary: "让位" });
    await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");

    const humanSession = new FakeSession();
    humanSession.holdWaits = true;
    const humanDesk = await boot(humanSession);
    const humanAuth = await login(humanDesk.app, humanDesk.passphrase);
    const humanConnection = await connect(humanDesk, humanAuth);
    const humanProject = await makeProject(humanDesk, humanAuth, "续跑", humanConnection, 1);
    const humanTemplate = await makeTemplate(humanDesk, humanAuth, [stage("澄清", "agent", 0, ["omp/viate/grok-4.7"])]);
    const humanTask = await makeTask(humanDesk, humanAuth, humanProject, "等人", humanTemplate);
    expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${humanTask}/start`, {})).status).toBe(200);
    const queued = await makeTask(humanDesk, humanAuth, humanProject, "不该插队", humanTemplate);
    expect((await json(humanDesk, humanAuth, "POST", `/api/tasks/${queued}/start`, {})).status).toBe(200);
    expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("waiting_slot");
    const agent = humanSession.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.status = "idle";
    humanSession.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(async () => (await load(humanDesk, humanAuth, humanTask)).task.workflowState === "awaiting_delivery");
    expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("running");
    expect(humanSession.creates).toHaveLength(2);
    agent.status = "running";
    agent.updatedAt = "2026-11-23T00:00:00.000Z";
    humanSession.emitAgents();
    await until(async () => (await load(humanDesk, humanAuth, humanTask)).task.workflowState === "running");
    expect((await load(humanDesk, humanAuth, humanTask)).runs[0]?.status).toBe("running");
    expect((await load(humanDesk, humanAuth, queued)).task.workflowState).toBe("running");
  });

  it("walks three candidates, ignores a stale snapshot, and fails over on a snapshot-only 429", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "omp/codex/gpt-6.1-sol"]);
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "一" });
    await until(() => session.switches.length === 1);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.status = "error";
    agent.lastError = "429 rate limit";
    session.emitAgents();
    expect(session.switches).toHaveLength(1);
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "二" });
    await until(() => session.switches.length === 2);
    session.emitAgents();
    expect(session.switches).toHaveLength(2);
    expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(2);

    const snap = new FakeSession();
    snap.holdWaits = true;
    const other = await boot(snap);
    const otherAuth = await login(other.app, other.passphrase);
    const snapTask = await startSingle(other, otherAuth, snap, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);
    const snapAgent = snap.agents[0];
    if (!snapAgent) throw new Error("missing agent");
    snapAgent.lastError = "HTTP 429 too many requests";
    snap.releaseWait({ status: "error", error: "agent stopped", lastMessage: null });
    await until(() => snap.creates.length === 2);
    expect((await load(other, otherAuth, snapTask)).runs[0]?.fallbackHistory[0]?.mode).toBe("respawn");
  });

  it("rejects a stale stage id after a timer moves on, and does not block the next due timer on createAgent", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let releaseCreate = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let clock = new Date("2026-06-01T00:00:00.000Z");
    const desk = await boot(session, () => clock);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "定时", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      delayStage("等待", 0),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const left = await makeTask(desk, auth, project, "左", templateId);
    const right = await makeTask(desk, auth, project, "右", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${left}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${right}/start`, {})).status).toBe(200);
    const delayId = (await load(desk, auth, left)).stages[0]!.id;
    clock = new Date("2026-06-01T00:02:00.000Z");
    const pending = desk.engine.processDueTimers(clock);
    await until(async () => {
      const a = await load(desk, auth, left);
      const b = await load(desk, auth, right);
      return a.runs.some((run) => run.kind === "agent") && b.runs.some((run) => run.kind === "agent");
    });
    expect((await load(desk, auth, left)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    expect((await load(desk, auth, right)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    const stale = await json(desk, auth, "POST", `/api/tasks/${left}/stages/${delayId}/reject`, {
      reason: "太晚",
      expectedRunId: desk.store.getTask(left)?.current_run_id,
    });
    expect(stale.status).toBe(409);
    releaseCreate();
    await pending;
    expect((await load(desk, auth, left)).task.workflowState).toBe("running");
  });

  it("truncates the Paseo title onto the installed create schema and rejects a bare provider", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "标题", connectionId, 0);
    const stageName = "阶段名".repeat(20);
    const templateId = await makeTemplate(desk, auth, [stage(stageName, "agent", 0, ["omp/viate/grok-4.7"])]);
    const title = `标题${"🚀".repeat(70)}`;
    const taskId = await makeTask(desk, auth, project, title, templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const options = session.creates[0]?.options;
    expect(options?.title.length ?? 999).toBeLessThanOrEqual(180);
    expect(options?.title).not.toMatch(/[\uD800-\uDBFF]$/);
    const slash = (options?.provider ?? "").indexOf("/");
    const parsed = CreateAgentRequestMessageSchema.safeParse({
      type: "create_agent_request",
      requestId: "req_folio_contract",
      idempotencyKey: options?.idempotencyKey,
      initialPrompt: options?.prompt,
      env: options?.env,
      config: {
        provider: options?.provider.slice(0, slash),
        model: options?.provider.slice(slash + 1),
        cwd: options?.cwd,
        title: options?.title,
        mcpServers: options?.mcpServers,
        toolPolicy: options?.toolPolicy,
      },
    });
    expect(parsed.success).toBe(true);
    const tooBig = CreateAgentRequestMessageSchema.safeParse({
      type: "create_agent_request",
      requestId: "req_folio_too_big",
      config: { provider: "omp", model: "viate/grok-4.7", cwd: "/work/app", title: "x".repeat(258) },
    });
    expect(tooBig.success).toBe(false);
    expect(runtimeAgentConfig({ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null })).toEqual({ modelId: "viate/grok-4.7" });
    const bare = await json(desk, auth, "POST", "/api/templates", {
      name: "坏模型",
      stages: [stage("开发", "agent", 0, ["grok"])],
    });
    expect(bare.status).toBe(400);
    const dup = await json(desk, auth, "POST", "/api/templates", {
      name: "重复模型",
      stages: [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "omp/viate/grok-4.7"])],
    });
    expect(dup.status).toBe(400);
  });
});

async function boot(session: FakeSession, now?: () => Date): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-m2fix-"));
  const dataDir = path.join(root, "desk");
  const desk = openDesk(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, ...(now ? { now } : {}) },
  );
  const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
  const openedDesk = { ...desk, root, passphrase };
  opened.push(openedDesk);
  return openedDesk;
}

async function connect(desk: OpenedDesk, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body = (await created.json()) as { connection: { id: string } };
  expect((await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {})).status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedDesk, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
    maxConcurrency,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { project: { id: string } }).project.id;
}

async function makeTemplate(desk: OpenedDesk, auth: { cookie: string; csrf: string }, stages: unknown[]): Promise<string> {
  const needsCatalog = stages.some((stage) => {
    if (!stage || typeof stage !== "object" || !("kind" in stage)) return false;
    return stage.kind === "agent";
  });
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages.length}`,
    ...(needsCatalog ? { catalogConnectionId: catalogConnectionFor(desk.store) } : {}),
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[]) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    autoAdvance: true,
  };
}

function delayStage(name: string, position: number) {
  return { name, kind: "delay", position, delaySeconds: 60, autoAdvance: true };
}

async function makeTask(desk: OpenedDesk, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    description: "说明",
    acceptanceCriteria: "人能验收",
    templateId,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { task: { id: string } }).task.id;
}

async function startSingle(desk: OpenedDesk, auth: { cookie: string; csrf: string }, session: FakeSession, providers: string[]): Promise<string> {
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
  const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, providers)]);
  const taskId = await makeTask(desk, auth, project, "切换", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  expect(session.creates.length).toBeGreaterThan(0);
  return taskId;
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { status: string; workflowState: string };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ id: string; status: string; kind?: string; candidateIndex: number; fallbackHistory: Array<{ mode: string }> }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Stage waits use the platform clock. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
