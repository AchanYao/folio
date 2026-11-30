import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, newId } from "../server/crypto.js";
import { DeskStore } from "../server/db.js";
import type { StageRunRow } from "../server/db.js";
import { onFolioEvent } from "../server/events/bus.js";
import type { OpenedDesk } from "../server/open.js";
import { openDesk } from "../server/open.js";
import { PaseoBridge } from "../server/paseo/bridge.js";
import { finishFromWait } from "../server/paseo/official.js";
import { createAttachmentStorage, type AttachmentStorage } from "../server/storage/attachments.js";
import { WorkflowEngine } from "../server/domain/workflow.js";
import { buildInbox } from "../server/domain/inbox.js";
import { authed, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow M2 close A", () => {
  it("keeps one completion gate and refuses compat writes over a finished workflow", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "终审", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("人工验收", "human_only", 0, [])]);
    const blockedId = await makeTask(desk, auth, project, "有阻塞", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${blockedId}/start`, {})).status).toBe(200);
    const dispatch = await json(desk, auth, "POST", `/api/tasks/${blockedId}/dispatch`, {
      connectionId,
      agentId: "agent_missing",
      idempotencyKey: "workflow-dispatch-1",
    });
    expect(dispatch.status).toBe(409);
    expect((await dispatch.json()).error.message).toContain("不支持手工旧派发");

    const doneId = await makeTask(desk, auth, project, "验收两次", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${doneId}/start`, {})).status).toBe(200);
    const events: string[] = [];
    const stop = onFolioEvent((event) => {
      if (event.taskId === doneId && event.type === "workflow.completed") events.push(event.type);
    });
    const seenRun = desk.store.getTask(doneId)?.current_run_id;
    expect((await json(desk, auth, "POST", `/api/tasks/${doneId}/accept`, { expectedRunId: seenRun })).status).toBe(200);
    const again = await json(desk, auth, "POST", `/api/tasks/${doneId}/accept`, { expectedRunId: seenRun });
    stop();
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("already_done");
    expect(events).toEqual(["workflow.completed"]);
    expect(desk.store.listActivity(doneId).filter((row) => row.kind === "accepted")).toHaveLength(1);

    const patched = await json(desk, auth, "PATCH", `/api/tasks/${doneId}`, { status: "in_progress" });
    expect(patched.status).toBe(409);
    expect((await load(desk, auth, doneId)).task.status).toBe("done");
    const identity = await json(desk, auth, "POST", "/api/identities", { displayName: "看板" });
    const agentKey = ((await identity.json()) as { identity: { agentKey: string } }).identity.agentKey;
    const token = await json(desk, auth, "POST", "/api/tokens", { agentKey, name: "看板", scope: "admin" });
    const secret = ((await token.json()) as { secret: string }).secret;
    const adminPatch = await desk.app.request(`http://localhost/api/agent/v1/tasks/${doneId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "ready" }),
    });
    expect(adminPatch.status).toBe(409);
    expect((await load(desk, auth, doneId)).task.workflowState).toBe("completed");
  });

  it("rejects in-flight writes with a rotated token and revokes the current token when reject hits a new dependency", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-token-"));
    const dataDir = path.join(root, "desk");
    const storage = new GatedStorage(createAttachmentStorage({}, dataDir));
    const desk = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0, storage },
    );
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    opened.push({ root, close: desk.close });
    const auth = await login(desk.app, passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "令牌", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"])]);
    const taskId = await makeTask(desk, auth, project, "轮换", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const token = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const held: Array<Promise<Response>> = [];
    const hold = (pathname: string, payload: unknown) => {
      const gate: { release?: () => void } = {};
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: heldBody(JSON.stringify(payload), gate),
        duplex: "half",
      };
      const pending = Promise.resolve(desk.app.request(new Request(`http://localhost${pathname}`, init)));
      held.push(pending);
      return gate;
    };
    const comment = hold(`/api/agent/v1/tasks/${taskId}/comments`, { body: "旧评论" });
    const progress = hold(`/api/agent/v1/tasks/${taskId}/progress`, { note: "旧进度" });
    const artifact = hold(`/api/agent/v1/tasks/${taskId}/artifacts`, { label: "旧产物", href: "https://example.test/old" });
    const deliver = hold(`/api/agent/v1/tasks/${taskId}/deliver`, { summary: "旧交付" });
    let releasePut = () => {};
    storage.gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const rotating = new FormData();
    rotating.set("file", new File([new TextEncoder().encode("旧附件")], "note.txt", { type: "text/plain" }));
    const attachment = desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: rotating,
    });
    await until(() => storage.puts >= 1);
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "半截" });
    await until(() => session.creates.length === 2);
    const revoked = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(token)) as { revoked_at: string | null };
    expect(revoked.revoked_at).toBeTruthy();
    comment.release?.();
    progress.release?.();
    artifact.release?.();
    deliver.release?.();
    releasePut();
    const responses = await Promise.all([...held, attachment]);
    for (const response of responses) expect(response.status).toBe(401);
    expect(desk.store.listComments(taskId)).toHaveLength(0);
    expect(desk.store.listArtifacts(taskId)).toHaveLength(0);
    expect(desk.store.listAttachments(taskId)).toHaveLength(0);
    expect(storage.deleted.length).toBeGreaterThan(0);
    expect((await load(desk, auth, taskId)).runs[0]?.status).not.toBe("delivered");

    const upstream = await makeTask(desk, auth, project, "上游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: upstream, relation: "blocks" })).status).toBe(201);
    // The link above blocks upstream on this task. Reopening needs a new unmet block pointing at this task.
    const blocker = await makeTask(desk, auth, project, "新上游", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${blocker}/links`, { targetTaskId: taskId, relation: "blocks" })).status).toBe(201);
    session.releaseWait({ status: "idle", error: null, lastMessage: "停" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery" || (await load(desk, auth, taskId)).task.workflowState === "failed");
    const before = await load(desk, auth, taskId);
    const live = before.runs.find((run) => run.status === "running" || run.status === "awaiting_delivery" || run.status === "error");
    const liveToken = session.creates.at(-1)?.options.env?.FOLIO_TOKEN ?? "";
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${before.stages[0]!.id}/reject`, {
      reason: "打回后等前置", expectedRunId: live?.id,
    })).status).toBe(200);
    const after = await load(desk, auth, taskId);
    expect(after.task.workflowState).toBe("waiting_dependencies");
    expect(after.runs.find((run) => run.id === live?.id)?.status).toBe("rejected");
    const tokenRow = desk.store.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(liveToken)) as { revoked_at: string | null };
    expect(tokenRow.revoked_at).toBeTruthy();
  });

  it("does not audit a deleted task, keeps a rejected stage, and resumes the next stage after restart", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let releaseCreate = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "回执", connectionId, 0);
    const single = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const deletedId = await makeTask(desk, auth, project, "删掉", single);
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => {
      unhandled.push(error);
    };
    process.on("unhandledRejection", onUnhandled);
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map((item) => String(item)).join(" "));
    };
    try {
      const starting = json(desk, auth, "POST", `/api/tasks/${deletedId}/start`, {});
      await until(async () => (await load(desk, auth, deletedId)).runs.length === 1);
      expect((await json(desk, auth, "DELETE", `/api/tasks/${deletedId}`, {})).status).toBe(200);
      releaseCreate();
      const started = await starting;
      expect(await started.text()).not.toMatch(/FOREIGN KEY|SQLITE_CONSTRAINT/);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(warns.some((line) => line.includes("已删除"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      process.off("unhandledRejection", onUnhandled);
    }

    let releaseReject = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseReject = resolve;
    });
    const rejectedId = await makeTask(desk, auth, project, "打回", single);
    const rejectStart = json(desk, auth, "POST", `/api/tasks/${rejectedId}/start`, {});
    await until(async () => (await load(desk, auth, rejectedId)).runs.length === 1);
    const startingDetail = await load(desk, auth, rejectedId);
    const stageId = startingDetail.stages[0]!.id;
    const rejectBody = {
      reason: "重来",
      expectedRunId: startingDetail.runs[0]!.id,
    };
    const rejectPath = `/api/tasks/${rejectedId}/stages/${stageId}/reject`;
    const refused = await json(desk, auth, "POST", rejectPath, rejectBody);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "already_starting" } });
    expect((await load(desk, auth, rejectedId)).runs).toHaveLength(1);
    releaseReject();
    expect((await rejectStart).status).toBe(200);
    expect((await json(desk, auth, "POST", rejectPath, rejectBody)).status).toBe(200);
    await until(async () => (await load(desk, auth, rejectedId)).task.workflowState === "running");
    const rejected = await load(desk, auth, rejectedId);
    expect(rejected.runs[0]?.status).toBe("rejected");
    expect(rejected.runs[1]?.status).toBe("running");
    expect(desk.store.getTask(rejectedId)?.current_run_id).toBe(rejected.runs[1]?.id);

    const pair = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "重启下一阶段", pair);
    session.createGate = null;
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    let releaseNext = () => {};
    session.createGate = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const first = (await load(desk, auth, taskId)).runs[0]!;
    const delivering = desk.engine.deliverStage(taskId, first.id, { kind: "human", name: "人" }, { summary: "先交" });
    await until(async () => (await load(desk, auth, taskId)).runs.some((run) => run.kind === "agent" && run.status === "starting" && run.id !== first.id));
    await desk.engine.close();
    const session2 = new FakeSession();
    session2.holdWaits = true;
    const bridge2 = new PaseoBridge(desk.store, desk.secrets, () => session2);
    await bridge2.watch(connectionId);
    const engine2 = new WorkflowEngine(desk.store, bridge2, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine2.start();
      await until(() => buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "needs_check"));
      expect(session2.creates).toHaveLength(0);
      const pending = desk.store.getStageRun(desk.store.getTask(taskId)!.current_run_id!)!;
      await engine2.rejectStage(taskId, pending.task_stage_id, { kind: "human", name: "人" }, {
        reason: "确认远端未启动，打回第二阶段",
        expectedRunId: pending.id,
      });
      await until(() => session2.creates.length === 1);
      const detail = await load(desk, auth, taskId);
      const revived = detail.runs.find((run) => run.status === "running" || run.status === "starting");
      expect(detail.runs.find((run) => run.id === pending.id)?.status).toBe("rejected");
      expect(revived?.id).not.toBe(first.id);
      expect(session2.creates[0]?.options.idempotencyKey).toBe(`${revived?.id}:${session2.creates[0]?.options.labels?.["folio.spawn_nonce"]}`);
      expect(detail.task.workflowState).toBe("running");
    } finally {
      releaseNext();
      await delivering.catch(() => undefined);
      await engine2.close();
      await bridge2.shutdown();
    }
  });

  it("waits out a slow restore and allows reject or adoption of an unreconciled run", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "恢复", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "慢连接", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = (await load(desk, auth, taskId)).runs[0]!.id;
    await desk.engine.close();
    await desk.bridge.shutdown();
    let releaseConnect = () => {};
    session.connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    const restoringBridge = new PaseoBridge(desk.store, desk.secrets, () => session);
    const restore = restoringBridge.restoreWatches();
    const engine2 = new WorkflowEngine(desk.store, restoringBridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await engine2.start();
      expect((await load(desk, auth, taskId)).runs[0]).toMatchObject({ status: "running", paseoUnreachableAt: expect.any(String) });
      expect((await load(desk, auth, taskId)).task.workflowState).toBe("blocked");
      releaseConnect();
      await restore;
      await until(() => desk.store.getStageRun(runId)?.paseo_unreachable_at == null);
      await engine2.deliverStage(taskId, runId, { kind: "agent", name: "开发 #1", stageRunId: runId }, { summary: "慢连接后交付" });
      expect((await load(desk, auth, taskId)).runs[0]?.status).toBe("delivered");
    } finally {
      releaseConnect();
      await restore.catch(() => undefined);
      await engine2.close();
      await restoringBridge.shutdown();
    }

    const missing = new FakeSession();
    missing.holdWaits = true;
    const missingDesk = await boot(missing);
    const missingAuth = await login(missingDesk.app, missingDesk.passphrase);
    const missingConnection = await connect(missingDesk, missingAuth);
    const missingProject = await makeProject(missingDesk, missingAuth, "新建", missingConnection, 0);
    const missingTemplate = await makeTemplate(missingDesk, missingAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const missingTask = await makeTask(missingDesk, missingAuth, missingProject, "没有远端", missingTemplate);
    expect((await json(missingDesk, missingAuth, "POST", `/api/tasks/${missingTask}/start`, {})).status).toBe(200);
    const missingRun = missingDesk.store.listStageRuns(missingTask)[0]!;
    const missingToken = missing.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    await missingDesk.engine.close();
    missingDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(missingRun.id);
    const blank = new FakeSession();
    blank.holdWaits = true;
    const blankBridge = new PaseoBridge(missingDesk.store, missingDesk.secrets, () => blank);
    await blankBridge.watch(missingConnection);
    const blankEngine = new WorkflowEngine(missingDesk.store, blankBridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await blankEngine.start();
      await until(() => buildInbox(missingDesk.store).some((item) => item.taskId === missingTask && item.reason === "needs_check"));
      expect(blank.creates).toHaveLength(0);
      expect(missingDesk.store.getStageRun(missingRun.id)?.status).toBe("starting");
      expect(missingDesk.store.findRunTokenByHash(hashToken(missingToken))?.revoked_at ?? null).toBeNull();
      await blankEngine.rejectStage(missingTask, missingRun.task_stage_id, { kind: "human", name: "人" }, {
        reason: "确认远端未启动，打回当前阶段",
        expectedRunId: missingRun.id,
      });
      await until(() => blank.creates.length === 1);
      const detail = await load(missingDesk, missingAuth, missingTask);
      expect(detail.runs.find((run) => run.id === missingRun.id)?.status).toBe("rejected");
      const revived = detail.runs.find((run) => run.status === "running");
      expect(revived?.id).not.toBe(missingRun.id);
      expect(blank.creates[0]?.options.idempotencyKey).toBe(`${revived?.id}:${blank.creates[0]?.options.labels?.["folio.spawn_nonce"]}`);
      const stale = await missingDesk.app.request(`http://localhost/api/agent/v1/tasks/${missingTask}/comments`, {
        method: "POST",
        headers: { authorization: `Bearer ${missingToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "旧令牌" }),
      });
      expect(stale.status).toBe(401);
    } finally {
      await blankEngine.close();
      await blankBridge.shutdown();
    }

    const adopt = new FakeSession();
    adopt.holdWaits = true;
    const adoptDesk = await boot(adopt);
    const adoptAuth = await login(adoptDesk.app, adoptDesk.passphrase);
    const adoptConnection = await connect(adoptDesk, adoptAuth);
    const adoptProject = await makeProject(adoptDesk, adoptAuth, "认领", adoptConnection, 0);
    const adoptTemplate = await makeTemplate(adoptDesk, adoptAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const adoptTask = await makeTask(adoptDesk, adoptAuth, adoptProject, "远端还在", adoptTemplate);
    expect((await json(adoptDesk, adoptAuth, "POST", `/api/tasks/${adoptTask}/start`, {})).status).toBe(200);
    const adoptRun = (await load(adoptDesk, adoptAuth, adoptTask)).runs[0]!;
    const adoptToken = adopt.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    const remote = adopt.agents[0];
    if (!remote) throw new Error("missing agent");
    await adoptDesk.engine.close();
    adoptDesk.store.db.prepare("UPDATE stage_runs SET status = 'starting', paseo_agent_id = NULL WHERE id = ?").run(adoptRun.id);
    const adoptNonce = adoptDesk.store.getStageRun(adoptRun.id)?.spawn_nonce ?? "";
    const adoptSession = new FakeSession();
    adoptSession.holdWaits = true;
    adoptSession.agents = [sampleAgent({ ...remote, labels: { "folio.run_id": adoptRun.id, "folio.spawn_nonce": adoptNonce }, status: "running" })];
    const adoptBridge = new PaseoBridge(adoptDesk.store, adoptDesk.secrets, () => adoptSession);
    await adoptBridge.watch(adoptConnection);
    const adoptEngine = new WorkflowEngine(adoptDesk.store, adoptBridge, "http://folio.test", 30, { timerPollMs: 0 });
    try {
      await adoptEngine.start();
      const detail = await load(adoptDesk, adoptAuth, adoptTask);
      expect(detail.runs[0]?.status).toBe("running");
      expect(detail.runs).toHaveLength(1);
      const comment = await adoptDesk.app.request(`http://localhost/api/agent/v1/tasks/${adoptTask}/comments`, {
        method: "POST",
        headers: { authorization: `Bearer ${adoptToken}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "原令牌还在" }),
      });
      expect(comment.status).toBe(201);
    } finally {
      await adoptEngine.close();
      await adoptBridge.shutdown();
    }
  });

  it("keeps the concurrency slot while a Paseo permission is pending", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "槽位", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const first = await makeTask(desk, auth, project, "甲", templateId);
    const second = await makeTask(desk, auth, project, "乙", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.pendingPermissions = [{ id: "perm_1", name: "shell", kind: "exec", title: "跑命令", description: null }];
    agent.status = "running";
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, first)).task.workflowState === "blocked");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    expect(desk.store.countRunningTasks(project)).toBe(1);
    agent.pendingPermissions = [];
    agent.status = "running";
    agent.updatedAt = "2026-11-23T00:00:02.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, first)).task.workflowState === "running");
    expect(desk.store.countRunningTasks(project)).toBe(1);
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    const run = (await load(desk, auth, first)).runs[0]!;
    await desk.engine.deliverStage(first, run.id, { kind: "agent", name: "开发 #1", stageRunId: run.id }, { summary: "做完" });
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect(desk.store.countRunningTasks(project)).toBe(1);
  });

  it("does not fail over on a stale turn and does on the next turn", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7", "omp/codex/gpt-6.1-sol"]);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.status = "error";
    agent.lastError = "429 rate limit";
    agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    agent.updatedAt = "2026-11-23T00:00:01.000Z";
    session.emitAgents();
    await until(() => session.switches.length === 1);
    agent.updatedAt = "2026-11-23T00:00:05.000Z";
    agent.lastError = "429 rate limit";
    agent.activeTurn = { turnId: "turn-1", startedAt: "2026-11-23T00:00:00.000Z" };
    session.emitAgents();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(session.switches).toHaveLength(1);
    expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(1);
    agent.activeTurn = { turnId: "turn-2", startedAt: "2026-11-23T00:00:06.000Z" };
    agent.updatedAt = "2026-11-23T00:00:07.000Z";
    agent.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => session.switches.length === 2);
    expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(2);
    expect(finishFromWait({
      status: "idle",
      error: null,
      lastMessage: null,
      final: { id: "agt", status: "error", lastError: "429 rate limit", updatedAt: "2026-11-23T00:00:08.000Z" },
    })).toEqual({ status: "error", error: "429 rate limit", lastMessage: null });
  });

  it("does not let one hung agent create block the next timer, and checks expectedRunId", async () => {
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
      delayStage("等待", 0, 60),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const slowTemplate = await makeTemplate(desk, auth, [
      delayStage("久等", 0, 180),
      stage("开发", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const left = await makeTask(desk, auth, project, "甲", templateId);
    const right = await makeTask(desk, auth, project, "乙", slowTemplate);
    expect((await json(desk, auth, "POST", `/api/tasks/${left}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${right}/start`, {})).status).toBe(200);
    clock = new Date("2026-06-01T00:01:05.000Z");
    const first = desk.engine.processDueTimers(clock);
    await until(async () => (await load(desk, auth, left)).runs.some((run) => run.kind === "agent"));
    await Promise.race([
      first,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("timer sweep waited on createAgent")), 500)),
    ]);
    clock = new Date("2026-06-01T00:03:05.000Z");
    const second = desk.engine.processDueTimers(clock);
    await Promise.race([
      second,
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("second timer sweep waited on createAgent")), 500)),
    ]);
    expect((await load(desk, auth, right)).runs.find((run) => run.kind === "delay")?.status).toBe("delivered");
    expect((await load(desk, auth, right)).runs.some((run) => run.kind === "agent")).toBe(true);
    releaseCreate();

    const versionSession = new FakeSession();
    versionSession.holdWaits = true;
    const versionDesk = await boot(versionSession);
    const versionAuth = await login(versionDesk.app, versionDesk.passphrase);
    const versionConnection = await connect(versionDesk, versionAuth);
    const versionProject = await makeProject(versionDesk, versionAuth, "版本", versionConnection, 0);
    const runTemplate = await makeTemplate(versionDesk, versionAuth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const runTask = await makeTask(versionDesk, versionAuth, versionProject, "版本", runTemplate);
    expect((await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/start`, {})).status).toBe(200);
    const firstRun = (await load(versionDesk, versionAuth, runTask)).runs[0]!.id;
    versionSession.releaseWait({ status: "error", error: "boom", lastMessage: null });
    await until(async () => (await load(versionDesk, versionAuth, runTask)).task.workflowState === "awaiting_delivery");
    expect((await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/stages/${versionDesk.store.getStageRun(firstRun)!.task_stage_id}/reject`, {
      reason: "原尝试失败，重新交付", expectedRunId: firstRun,
    })).status).toBe(200);
    const current = versionDesk.store.getTask(runTask)?.current_run_id ?? "";
    expect(current).not.toBe(firstRun);
    const stale = await json(versionDesk, versionAuth, "POST", `/api/tasks/${runTask}/stages/${(await load(versionDesk, versionAuth, runTask)).stages[0]!.id}/reject`, {
      reason: "旧尝试",
      expectedRunId: firstRun,
    });
    expect(stale.status).toBe(409);
    expect(versionDesk.store.getTask(runTask)?.current_run_id).toBe(current);
  });

  it("rejects a bare provider supplied through the compatibility field", async () => {
    const session = new FakeSession();
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const bare = await json(desk, auth, "POST", "/api/templates", {
      name: "裸模型",
      stages: [{ name: "开发", kind: "agent", position: 0, provider: "grok" }],
    });
    expect(bare.status).toBe(400);
    expect((await bare.json()).error.message).toContain("provider/model");
  });

  it("collapses legacy duplicate open runs to the newest one", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-migrate-"));
    const dataDir = path.join(root, "desk");
    const desk = openDesk(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
    );
    const passphrase = (await readFile(path.join(dataDir, "owner-passphrase.txt"), "utf8")).trim();
    const auth = await login(desk.app, passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "迁移", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "多开", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const older = desk.store.getStageRun(desk.store.getTask(taskId)?.current_run_id ?? "");
    if (!older) throw new Error("missing run");
    const newerId = newId("run");
    const newer: StageRunRow = { ...older, id: newerId, attempt: older.attempt + 1, started_at: "2099-01-01T00:00:00.000Z", paseo_agent_id: null };
    desk.store.insertStageRun(newer);
    const newerToken = newId("rtok");
    desk.store.insertRunToken({
      id: newerToken,
      stage_run_id: newerId,
      task_id: taskId,
      token_hash: hashToken("folio_run_newer"),
      actor_name: "newer",
      created_at: newer.started_at,
      revoked_at: null,
    });
    const olderToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    await desk.close();
    const reopened = new DeskStore(path.join(dataDir, "desk.sqlite"));
    try {
      expect(reopened.getTask(taskId)?.current_run_id).toBe(newerId);
      expect(reopened.getStageRun(older.id)?.status).toBe("canceled");
      expect(reopened.getStageRun(newerId)?.status).toBe("running");
      const oldRow = reopened.db.prepare("SELECT revoked_at FROM run_tokens WHERE token_hash = ?").get(hashToken(olderToken)) as { revoked_at: string | null };
      const newRow = reopened.db.prepare("SELECT revoked_at FROM run_tokens WHERE id = ?").get(newerToken) as { revoked_at: string | null };
      expect(oldRow.revoked_at).toBeTruthy();
      expect(newRow.revoked_at).toBeNull();
    } finally {
      reopened.close();
      await cleanup(root);
    }
  });

  it("redacts a plain connection password from snapshots, activity, and run errors", async () => {
    const secret = "my-plain-secret-9981";
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const created = await json(desk, auth, "POST", "/api/connections", {
      name: "本机",
      url: "ws://127.0.0.1:6767/ws",
      password: secret,
    });
    expect(created.status).toBe(201);
    const connectionId = ((await created.json()) as { connection: { id: string } }).connection.id;
    expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
    const project = await makeProject(desk, auth, "脱敏", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "不要泄密", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.lastError = `upstream failed ${secret}`;
    agent.pendingPermissions = [{ id: "perm_secret", name: "shell", kind: "exec", title: `allow ${secret} now`, description: `because ${secret}` }];
    agent.status = "running";
    agent.updatedAt = "2026-11-25T00:00:01.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "blocked");
    agent.pendingPermissions = [];
    agent.status = "error";
    agent.lastError = `still ${secret}`;
    agent.updatedAt = "2026-11-25T00:00:02.000Z";
    session.emitAgents();
    await until(async () => (await load(desk, auth, taskId)).runs[0]?.status === "awaiting_delivery");
    const listed = await desk.app.request("http://localhost/api/connections", authed(auth));
    expect(listed.status).toBe(200);
    const observations = desk.store.db.prepare("SELECT payload_json FROM agent_observations").all();
    const activity = desk.store.db.prepare("SELECT body FROM activity").all();
    const runs = desk.store.db.prepare("SELECT error FROM stage_runs").all() as Array<{ error: string | null }>;
    const packed = JSON.stringify({ connections: await listed.json(), observations, activity, runs });
    expect(packed).not.toContain(secret);
    expect(packed).toContain("[REDACTED]");
    const runError = runs.find((row) => row.error);
    expect(runError?.error).toContain("[REDACTED]");
  });
});

class GatedStorage implements AttachmentStorage {
  readonly backend = "local" as const;
  puts = 0;
  deleted: string[] = [];
  gate: Promise<void> | null = null;

  constructor(private inner: AttachmentStorage) {}

  objectKey(taskId: string, attId: string): string {
    return this.inner.objectKey(taskId, attId);
  }

  async put(key: string, tempFilePath: string, size: number, mimeType: string) {
    this.puts += 1;
    if (this.gate) await this.gate;
    return this.inner.put(key, tempFilePath, size, mimeType);
  }

  get(key: string) {
    return this.inner.get(key);
  }

  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    await this.inner.delete(key);
  }
}

function heldBody(payload: string, gate: { release?: () => void }): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      gate.release = () => {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      };
    },
  });
}

async function boot(session: FakeSession, now?: () => Date): Promise<OpenedDesk & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-m2a-"));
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
    name: `模板-${stages.length}-${Math.random()}`,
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

function delayStage(name: string, position: number, delaySeconds: number) {
  return { name, kind: "delay", position, delaySeconds, autoAdvance: true };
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

async function startSingle(desk: OpenedDesk, auth: { cookie: string; csrf: string }, providers: string[]): Promise<string> {
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
  const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, providers)]);
  const taskId = await makeTask(desk, auth, project, "切换", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  return taskId;
}

async function load(desk: OpenedDesk, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { status: string; workflowState: string };
    stages: Array<{ id: string; status: string }>;
    runs: Array<{ id: string; status: string; kind?: string; candidateIndex: number }>;
  }>;
}

function json(desk: OpenedDesk, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
