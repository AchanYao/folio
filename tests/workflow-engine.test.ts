import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { activeRunningTaskCount, fixturePassphrase, authed, bindTaskSnapshot, catalogConnectionFor, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("workflow engine", () => {
  it("holds the run, original token and slot when the wait loses its transport", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.waitForFinish = async () => { throw new Error("Transport closed (code 1006)"); };
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7"]);
    await until(() => desk.store.tasks.getTask(taskId)?.status === "blocked");
    const task = desk.store.tasks.getTask(taskId)!;
    const run = desk.store.runs.getStageRun(task.current_run_id!)!;
    const originalToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
    expect({
      task: [task.status, task.workflow_state],
      run: [run.status, run.error],
      slots: activeRunningTaskCount(desk.store, task.project_id),
      tokenRevokedAt: desk.store.auth.findRunTokenByHash(hashToken(originalToken))?.revoked_at,
      creates: session.creates.length,
      remote: session.agents[0]?.status,
    }).toEqual({ task: ["blocked", "blocked"], run: ["running", null], slots: 1, tokenRevokedAt: null, creates: 1, remote: "running" });
  });

  it("omits tool preapprovals for an unattended mode, which omp rejects", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "主项目", connectionId, 0);
    const yolo = { ...stage("开发实现", "agent", 0, []), modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: "full", thinkingOptionId: null }] };
    const templateId = await makeTemplate(desk, auth, [yolo, stage("人工验收", "human_only", 1, [])]);
    const taskId = await makeTask(desk, auth, project, "无人值守", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    expect(session.creates).toHaveLength(1);
    expect(session.creates[0]?.options.toolPolicy).toBeUndefined();
  });

  it("relays agent stages, carries history into the next agent, and lets a human finish", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "主项目", connectionId, 0);
    const docs = await makeProject(desk, auth, "文档", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("需求澄清", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("开发实现", "agent", 1, ["omp/viate/grok-4.7"]),
      stage("人工验收", "human_only", 2, []),
    ]);
    const linked = await makeTask(desk, auth, docs, "文档任务", null);
    const taskId = await makeTask(desk, auth, project, "做功能", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/comments`, { body: "请写清口径" })).status).toBe(201);
    expect((await upload(desk, auth, taskId)).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: linked, relation: "relates_to" })).status).toBe(201);

    const started = await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    expect(started.status).toBe(200);
    expect(session.creates).toHaveLength(1);
    const first = session.creates[0]?.options;
    expect(first?.prompt).not.toMatch(/请写清口径|notes\.txt|文档任务/);
    expect(first?.env).toMatchObject({
      FOLIO_BASE_URL: "http://folio.test",
      FOLIO_TASK_ID: taskId,
    });
    expect(first?.env?.FOLIO_TOKEN).toMatch(/^folio_run_/);
    expect(first?.env?.FOLIO_STAGE_RUN_ID).toBeTruthy();
    const folio = (first?.mcpServers as { folio?: { type?: string; url?: string; headers?: { Authorization?: string } } } | undefined)?.folio;
    expect(folio).toMatchObject({
      type: "http",
      url: "http://folio.test/api/agent/v1/mcp",
      headers: { Authorization: `Bearer ${first?.env?.FOLIO_TOKEN}` },
    });
    const tools = ((first?.toolPolicy as { preapproved?: Array<{ server?: string; tool?: string }> } | undefined)?.preapproved ?? []).map((item) => item.tool);
    expect(tools).toEqual([
      "get_task_context",
      "get_task_comments",
      "get_stage_runs",
      "get_linked_task",
      "add_comment",
      "update_comment_status",
      "add_artifact",
      "add_evidence",
      "submit_review_brief",
      "get_review_brief",
      "deliver_stage",
      "wait_for_task_events",
    ]);
    expect(first?.worktree).toBeUndefined();

    let detail = await load(desk, auth, taskId);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "需求澄清 #1", stageRunId: detail.runs[0]!.id }, { summary: "澄清完成" });
    await desk.bridge.drain();
    expect(session.creates).toHaveLength(2);
    const nextOptions = session.creates[1]!.options;
    expect(nextOptions.prompt).not.toMatch(/澄清完成|请写清口径|notes\.txt|文档任务/);
    const nextContext = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, { headers: { authorization: `Bearer ${nextOptions.env!.FOLIO_TOKEN}` } });
    expect(await nextContext.json()).toMatchObject({
      currentStage: { name: "开发实现" }, historySummary: { runsTotal: 2, commentsTotal: 1 },
      attachments: [{ filename: "notes.txt" }], links: [{ peer: { title: "文档任务" } }],
    });

    detail = await load(desk, auth, taskId);
    const dev = detail.runs.find((run) => run.status === "running");
    expect(dev).toBeTruthy();
    await desk.engine.deliverStage(taskId, dev!.id, { kind: "agent", name: "开发实现 #1", stageRunId: dev!.id }, { summary: "开发完成" });
    detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("waiting_human");
    expect(detail.stages.map((item) => item.status)).toEqual(["delivered", "delivered", "active"]);
    expect(session.creates).toHaveLength(2);

    const rejected = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${detail.stages[2]!.id}/reject`, {
      targetStageId: detail.stages[0]!.id,
      reason: "口径不对",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(rejected.status).toBe(200);
    expect(session.creates).toHaveLength(3);
    const redo = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, { headers: { authorization: `Bearer ${session.creates[2]!.options.env!.FOLIO_TOKEN}` } });
    expect(await redo.json()).toMatchObject({ rejection: { reason: "口径不对", actorType: "human" } });

    detail = await load(desk, auth, taskId);
    const rerun = detail.runs.find((run) => run.status === "running");
    await desk.engine.deliverStage(taskId, rerun!.id, { kind: "agent", name: "需求澄清 #2", stageRunId: rerun!.id }, { summary: "再次澄清" });
    await desk.bridge.drain();
    detail = await load(desk, auth, taskId);
    const devAgain = detail.runs.find((run) => run.status === "running");
    await desk.engine.deliverStage(taskId, devAgain!.id, { kind: "agent", name: "开发实现 #2", stageRunId: devAgain!.id }, { summary: "再次开发" });
    detail = await load(desk, auth, taskId);
    const human = detail.stages[2]!;
    const approved = await json(desk, auth, "POST", `/api/tasks/${taskId}/stages/${human.id}/approve`, {
      summary: "验收通过",
      expectedRunId: desk.store.tasks.getTask(taskId)?.current_run_id,
    });
    expect(approved.status).toBe(200);
    detail = await load(desk, auth, taskId);
    expect(detail.task.status).toBe("done");
    expect(detail.task.workflowState).toBe("completed");
  });

  it("parks an agent run that goes idle without deliver and does not open the next stage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "自动", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("审查", "agent", 1, ["omp/viate/grok-4.7"]),
    ]);
    const taskId = await makeTask(desk, auth, project, "停住", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "做完了但没交付" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const detail = await load(desk, auth, taskId);
    expect(detail.stages.map((item) => item.status)).toEqual(["active", "pending"]);
    expect(session.creates).toHaveLength(1);
    const inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: Array<{ taskId: string; reason: string; detail: string }> };
    expect(inbox.items.some((item) => item.taskId === taskId && item.reason === "awaiting_delivery" && item.detail === "代理已经停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回；不会自动进入下一阶段。")).toBe(true);
  });

  it("parks an agent run that goes idle without deliver", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "人机", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("澄清", "agent", 0, ["omp/viate/grok-4.7"])]);
    const taskId = await makeTask(desk, auth, project, "问人", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    session.releaseWait({ status: "idle", error: null, lastMessage: "请确认" });
    await until(async () => (await load(desk, auth, taskId)).task.workflowState === "awaiting_delivery");
    const detail = await load(desk, auth, taskId);
    expect(detail.task.workflowState).toBe("awaiting_delivery");
    expect(detail.task.status).toBe("in_progress");
    expect(detail.runs[0]?.status).toBe("awaiting_delivery");
    expect(session.creates).toHaveLength(1);
    const inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: Array<{ taskId: string; reason: string; detail: string }> };
    expect(inbox.items.some((item) => item.taskId === taskId && item.reason === "awaiting_delivery" && item.detail === "代理已经停下，但没有调用交付。可以在 Paseo 里继续对话，或在 Folio 里通过或打回；不会自动进入下一阶段。")).toBe(true);
  });

  it.each(["写到一半", "Authorization: passed; permission checks complete."])("switches in place after a same-provider 429 without rewriting %s", async (lastMessage) => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    session.releaseWait({ status: "error", error: "HTTP 429 rate limit 配额 Bearer desk_fixture_quota", lastMessage: `${lastMessage}\nfolio_run_fixture_output` });
    await until(() => session.switches.length === 1);
    expect(session.switches[0]?.options.provider).toBe("omp/cursor/grok-4.7");
    const text = session.sends[0]?.text;
    expect(text).toContain("quota or rate limits: HTTP 429 rate limit 配额 Bearer [REDACTED]");
    expect(text).toContain(`Output before the interruption:\n${lastMessage}\n[REDACTED]`);
    expect(text).toMatch(/Resume from where you left off.*complete this stage and call deliver_stage/);
    expect(text).not.toMatch(/fixture_quota|fixture_output/);
    expect(session.creates).toHaveLength(1);
    const detail = await load(desk, auth, taskId);
    expect(detail.runs[0]?.fallbackHistory[0]?.mode).toBe("in_place");
    expect(detail.runs[0]?.candidateIndex).toBe(1);
    await desk.engine.deliverStage(taskId, detail.runs[0]!.id, { kind: "agent", name: "开发 #1", stageRunId: detail.runs[0]!.id }, { summary: "切换后交付" });
    expect((await load(desk, auth, taskId)).runs[0]?.status).toBe("delivered");
  });

  it("respawns a new agent when the in-place model switch throws", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.failSwitch = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    session.releaseWait({ status: "error", error: "quota exceeded", lastMessage: "中断" });
    await until(() => session.creates.length === 2);
    expect(session.switches).toHaveLength(1);
    const detail = await load(desk, auth, taskId);
    expect(detail.runs[0]?.fallbackHistory[0]?.mode).toBe("respawn");
    expect(session.creates[1]?.options.idempotencyKey).toBe(`${detail.runs[0]?.id}:${session.creates[1]?.options.labels?.["folio.spawn_nonce"]}`);
    expect(session.creates[0]?.options.env?.FOLIO_TOKEN).not.toBe(session.creates[1]?.options.env?.FOLIO_TOKEN);
    const replacement = session.creates[1]!.options;
    expect(replacement.prompt).not.toMatch(/quota exceeded|中断/);
    const context = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/context?mode=stage`, { headers: { authorization: `Bearer ${replacement.env!.FOLIO_TOKEN}` } });
    expect(await context.json()).toMatchObject({ handoff: { fromProvider: "omp/viate/grok-4.7", toProvider: "omp/cursor/grok-4.7", reason: "quota exceeded", lastMessage: "中断" } });
  });

  it.each([false, true])("keeps session usage correctly through failover (respawn: %s)", async (respawn) => {
    const session = new FakeSession();
    session.holdWaits = true;
    session.failSwitch = respawn;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    const reported = (inputTokens: number, used: number, totalCostUsd: number | null) => ({
      inputTokens, cachedInputTokens: null, outputTokens: null, totalCostUsd, contextWindowUsedTokens: used, contextWindowMaxTokens: 100,
    });
    session.releaseWait({ status: "error", error: "quota exceeded", lastMessage: null, lastUsage: reported(50, 75, 0), usageUpdatedAt: "2026-12-01T10:00:00.000Z" });
    await until(async () => (await load(desk, auth, taskId)).runs[0]?.candidateIndex === 1);
    const currentAgentId = session.creates.at(-1)?.agentId;
    session.agents = session.agents.map((agent) => agent.id === currentAgentId ? { ...agent,
      updatedAt: "2026-12-01T11:00:00.000Z", lastUsage: reported(respawn ? 17 : 61, 20, respawn ? null : 0),
    } : agent);
    session.emitAgents();
    const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
    expect(await response.json()).toMatchObject({
      costSummary: { inputTokens: respawn ? 67 : 61, totalCostUsd: 0, outputTokens: null, contextWindow: { usedTokens: 20, ratio: 0.2 } },
      runs: [{ usage: { inputTokens: respawn ? 67 : 61, totalCostUsd: 0 }, candidateIndex: 1 }],
    });
  });

  it("respawns across providers, revokes the old run token, and does not switch in place", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);
    const firstToken = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    session.releaseWait({ status: "error", error: "429 insufficient_quota", lastMessage: "跨厂" });
    await until(() => session.creates.length === 2);
    expect(session.switches).toEqual([]);
    const detail = await load(desk, auth, taskId);
    expect(detail.runs[0]?.fallbackHistory[0]).toMatchObject({ mode: "respawn", toProvider: "codex/gpt-6.1-sol" });
    const tokens = desk.store.db.prepare("SELECT token_hash, revoked_at FROM run_tokens WHERE stage_run_id = ?").all(detail.runs[0]!.id) as Array<{ token_hash: string; revoked_at: string | null }>;
    expect(tokens).toHaveLength(2);
    expect(tokens.filter((row) => row.revoked_at)).toHaveLength(1);
    expect(tokens.some((row) => row.token_hash === hashToken(firstToken) && row.revoked_at)).toBe(true);
    expect(tokens.some((row) => row.token_hash === hashToken(session.creates[1]?.options.env?.FOLIO_TOKEN ?? "") && !row.revoked_at)).toBe(true);
  });

  it("parks an execution error when candidates are exhausted or the error is not a quota error", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const exhausted = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    session.releaseWait({ status: "error", error: "429", lastMessage: null });
    await until(() => session.switches.length === 1);
    session.releaseWait({ status: "error", error: "too many requests", lastMessage: null });
    await until(async () => (await load(desk, auth, exhausted)).task.workflowState !== "running");
    expect((await load(desk, auth, exhausted)).task.workflowState).toBe("awaiting_delivery");
    expect(session.switches).toHaveLength(1);
    expect((await load(desk, auth, exhausted)).runs[0]?.candidateIndex).toBe(1);
    let inbox = await (await desk.app.request("http://localhost/api/inbox", authed(auth))).json() as { items: Array<{ taskId: string; reason: string }> };
    expect(inbox.items.some((item) => item.taskId === exhausted && item.reason === "execution_error")).toBe(true);

    const plain = new FakeSession();
    plain.holdWaits = true;
    const other = await bootFlow(plain);
    const otherAuth = await login(other.app, other.passphrase);
    const plainId = await startSingle(other, otherAuth, plain, ["omp/viate/grok-4.7", "codex/gpt-6.1-sol"]);
    plain.releaseWait({ status: "error", error: "disk full", lastMessage: null });
    await until(async () => (await load(other, otherAuth, plainId)).task.workflowState !== "running");
    expect((await load(other, otherAuth, plainId)).task.workflowState).toBe("awaiting_delivery");
    expect(plain.switches).toEqual([]);
    expect(plain.creates).toHaveLength(1);
    inbox = await (await other.app.request("http://localhost/api/inbox", authed(otherAuth))).json() as { items: Array<{ taskId: string; reason: string }> };
    expect(inbox.items.some((item) => item.taskId === plainId && item.reason === "execution_error")).toBe(true);
  });

  it("switches only once when waitForFinish and an agent update report the same 429", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    let releaseGate = () => {};
    session.switchGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const taskId = await startSingle(desk, auth, session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
    session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "并发" });
    const agent = session.agents[0];
    if (!agent) throw new Error("missing agent");
    agent.status = "error";
    agent.lastError = "429 rate limit";
    session.emitAgents();
    await until(() => session.switches.length >= 1);
    expect(session.switches).toHaveLength(1);
    releaseGate();
    await until(async () => (await load(desk, auth, taskId)).runs[0]?.candidateIndex === 1);
    expect(session.switches).toHaveLength(1);
  });

  it("rejects a block cycle and an unlock stage that is not on the upstream task", async () => {
    const session = new FakeSession();
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "环", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [stage("一步", "human_only", 0, [])]);
    const a = await makeTask(desk, auth, project, "A", templateId);
    const b = await makeTask(desk, auth, project, "B", templateId);
    const c = await makeTask(desk, auth, project, "C", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${a}/links`, { targetTaskId: b, relation: "blocks" })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${b}/links`, { targetTaskId: c, relation: "blocks" })).status).toBe(201);
    const cycle = await json(desk, auth, "POST", `/api/tasks/${c}/links`, { targetTaskId: a, relation: "blocks" });
    expect(cycle.status).toBe(400);
    expect((await cycle.json()).error.code).toBe("link_cycle");
    const foreign = (await load(desk, auth, b)).stages[0]!.id;
    const wrong = await json(desk, auth, "POST", `/api/tasks/${a}/links`, {
      targetTaskId: c,
      relation: "blocks",
      unlockStageId: foreign,
    });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error.code).toBe("bad_unlock_stage");
  });

  it("starts a blocked task when the named upstream stage is delivered, before that task is done", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "解锁", connectionId, 0);
    const upstreamId = await makeTemplate(desk, auth, [
      stage("开发实现", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("独立审查", "agent", 1, ["omp/viate/grok-4.7"]),
      stage("上线内测", "human_only", 2, []),
    ]);
    const downstreamId = await makeTemplate(desk, auth, [stage("接着做", "agent", 0, ["omp/viate/grok-4.7"])]);
    const upstream = await makeTask(desk, auth, project, "上游A", upstreamId);
    const downstream = await makeTask(desk, auth, project, "下游B", downstreamId);
    const reviewId = (await load(desk, auth, upstream)).stages[1]!.id;
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/links`, {
      targetTaskId: downstream,
      relation: "blocks",
      unlockStageId: reviewId,
    })).status).toBe(201);
    expect((await json(desk, auth, "POST", `/api/tasks/${downstream}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    expect((await json(desk, auth, "POST", `/api/tasks/${upstream}/start`, {})).status).toBe(200);
    let detail = await load(desk, auth, upstream);
    await desk.engine.deliverStage(upstream, detail.runs[0]!.id, { kind: "agent", name: "开发", stageRunId: detail.runs[0]!.id }, { summary: "开发交了" });
    await desk.bridge.drain();
    expect((await load(desk, auth, downstream)).task.workflowState).toBe("waiting_dependencies");
    detail = await load(desk, auth, upstream);
    const review = detail.runs.find((run) => run.status === "running");
    await desk.engine.deliverStage(upstream, review!.id, { kind: "agent", name: "审查", stageRunId: review!.id }, { summary: "审查通过" });
    await until(() => session.creates.some((item) => item.options.env?.FOLIO_TASK_ID === downstream));
    expect((await load(desk, auth, upstream)).task.status).not.toBe("done");
    expect((await load(desk, auth, upstream)).task.workflowState).toBe("waiting_human");
    const options = session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === downstream)!.options;
    expect(options.prompt).not.toMatch(/审查通过|上游A/);
    const response = await desk.app.request(`http://localhost/api/agent/v1/tasks/${downstream}/linked/${upstream}`, {
      headers: { authorization: `Bearer ${options.env!.FOLIO_TOKEN}` },
    });
    expect(await response.json()).toMatchObject({ task: { title: "上游A" }, runs: expect.arrayContaining([expect.objectContaining({ deliverySummary: "审查通过" })]) });
  });

  it("creates incoming blocks with upstream validation and filters the actual unmet dependencies", async () => {
    const desk = await bootFlow(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    const project = await makeProject(desk, auth, "依赖项目", connection, 0);
    const other = await makeProject(desk, auth, "其他项目", connection, 0);
    const template = await makeTemplate(desk, auth, [stage("交付", "human_only", 0, []), stage("验收", "human_only", 1, [])]);
    const a = await makeTask(desk, auth, project, "验收依赖 A", template, "in_progress");
    const b = await makeTask(desk, auth, project, "前置 B", template);
    const c = await makeTask(desk, auth, other, "前置 C", template);
    const outside = await makeTask(desk, auth, other, "验收依赖 外部", template);
    const [delivery, review] = (await load(desk, auth, b)).stages;
    const ownStage = (await load(desk, auth, a)).stages[0]!.id;
    const incoming = { targetTaskId: b, relation: "blocks", direction: "incoming", unlockStageId: delivery!.id };
    async function add(id: string, body: unknown) {
      const response = await json(desk, auth, "POST", `/api/tasks/${id}/links`, body);
      return { status: response.status, ...(await response.json()) };
    }
    expect(await add(a, { ...incoming, unlockStageId: ownStage })).toMatchObject({ status: 400, error: { code: "bad_unlock_stage" } });
    expect(await add(a, { ...incoming, targetTaskId: a })).toMatchObject({ status: 400, error: { code: "self_link" } });
    const result = await add(a, incoming);
    expect(result).toMatchObject({ status: 201, link: { sourceTaskId: b, targetTaskId: a, peer: { id: b }, satisfied: false,
      unlockStageName: "交付", sourceStages: [{ id: delivery!.id, position: 0, name: "交付" }, { id: review!.id, position: 1, name: "验收" }] } });
    expect(desk.store.tasks.getTask(a)?.workflow_state).toBe("idle");
    expect(await add(a, incoming)).toMatchObject({ status: 409, error: { code: "duplicate_link" } });
    expect(await add(b, { ...incoming, targetTaskId: a, unlockStageId: ownStage })).toMatchObject({ status: 400, error: { code: "link_cycle" } });
    expect((await add(a, { targetTaskId: c, relation: "blocks", direction: "incoming" })).status).toBe(201);
    expect((await add(outside, { targetTaskId: c, relation: "blocks", direction: "incoming" })).status).toBe(201);
    for (const id of [a, b, outside]) expect((await json(desk, auth, "POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
    const upstream = desk.store.tasks.getTask(b)!;
    await desk.engine.approveStage(b, delivery!.id, { kind: "human", name: "测试" }, { summary: "已交付", expectedRunId: upstream.current_run_id });
    expect(desk.store.tasks.getTask(b)?.status).not.toBe("done");
    const list = await desk.app.request(`/api/tasks?workflowState=waiting_dependencies&projectId=${project}&status=in_progress&ownerType=human&q=${encodeURIComponent("验收依赖")}`, authed(auth));
    expect(list.status).toBe(200);
    const { tasks } = await list.json();
    expect(tasks.map((task: { id: string; waitingOn: unknown }) => [task.id, task.waitingOn])).toEqual([[a, [{ taskId: c, title: "前置 C", unlockStageName: null }]]]);
    const detail = await desk.app.request(`/api/tasks/${a}`, authed(auth));
    expect((await detail.json()).links).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceTaskId: b, satisfied: true }), expect.objectContaining({ sourceTaskId: c, satisfied: false }),
    ]));
    expect(desk.store.tasks.getTask(a)?.workflow_state).toBe("waiting_dependencies");
    expect((await desk.app.request(`/api/tasks/${b}/stages`)).status).toBe(401);
    const options = await desk.app.request(`/api/tasks/${b}/stages`, authed(auth));
    expect(await options.json()).toEqual({ stages: [{ id: delivery!.id, position: 0, name: "交付" }, { id: review!.id, position: 1, name: "验收" }] });
    const invalid = await desk.app.request("/api/tasks?workflowState=no-such-state", authed(auth));
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("bad_workflow_state");
  });

  it("reports only active stage options and re-evaluates an existing dependency edited from either end", async () => {
    const desk = await bootFlow(new FakeSession());
    const auth = await login(desk.app, desk.passphrase);
    const connection = await connect(desk, auth);
    const project = await makeProject(desk, auth, "调整解锁", connection, 0);
    const template = await makeTemplate(desk, auth, [stage("交付", "human_only", 0, []), stage("验收", "human_only", 1, []), stage("旧阶段", "human_only", 2, [])]);
    const a = await makeTask(desk, auth, project, "下游", template);
    const b = await makeTask(desk, auth, project, "上游", template);
    const [delivery, review, archived] = (await load(desk, auth, b)).stages;
    const created = await json(desk, auth, "POST", `/api/tasks/${b}/links`, { targetTaskId: a, relation: "blocks", unlockStageId: archived!.id });
    const { link } = await created.json();
    desk.store.db.prepare("UPDATE task_stages SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), archived!.id);
    const response = await desk.app.request(`/api/tasks/${b}`, authed(auth));
    expect((await response.json()).links).toMatchObject([{ unlockStageName: "旧阶段", satisfied: false, sourceStages: [{ id: delivery!.id }, { id: review!.id }] }]);
    for (const id of [a, b]) expect((await json(desk, auth, "POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
    await desk.engine.approveStage(b, delivery!.id, { kind: "human", name: "测试" }, { summary: "已交付", expectedRunId: desk.store.tasks.getTask(b)!.current_run_id });
    const reset = await json(desk, auth, "PATCH", `/api/tasks/${b}/links/${link.id}`, { unlockStageId: null });
    expect((await reset.json()).link).toMatchObject({ unlockStageId: null, satisfied: false });
    expect(desk.store.tasks.getTask(a)?.workflow_state).toBe("waiting_dependencies");
    const changed = await json(desk, auth, "PATCH", `/api/tasks/${a}/links/${link.id}`, { unlockStageId: delivery!.id });
    expect((await changed.json()).link).toMatchObject({ unlockStageId: delivery!.id, satisfied: true });
    expect(desk.store.tasks.getTask(a)?.workflow_state).toBe("waiting_human");
  });

  it("queues a second task until the running task leaves the concurrency slot", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "槽位", connectionId, 1);
    const templateId = await makeTemplate(desk, auth, [
      stage("开发", "agent", 0, ["omp/viate/grok-4.7"]),
      stage("验收", "human_only", 1, []),
    ]);
    const first = await makeTask(desk, auth, project, "X", templateId);
    const second = await makeTask(desk, auth, project, "Y", templateId);
    expect((await json(desk, auth, "POST", `/api/tasks/${first}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${second}/start`, {})).status).toBe(200);
    expect((await load(desk, auth, first)).task.workflowState).toBe("running");
    expect((await load(desk, auth, second)).task.workflowState).toBe("waiting_slot");
    const runId = (await load(desk, auth, first)).runs[0]!.id;
    await desk.engine.deliverStage(first, runId, { kind: "agent", name: "开发", stageRunId: runId }, { summary: "X 交付" });
    await until(async () => (await load(desk, auth, second)).task.workflowState === "running");
    expect(session.creates.map((item) => item.options.env?.FOLIO_TASK_ID)).toEqual([first, second]);
    expect((await load(desk, auth, first)).task.workflowState).toBe("waiting_human");
  });

  it("passes a branch-off worktree only when the stage asks for an isolated workspace", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await bootFlow(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth);
    const project = await makeProject(desk, auth, "隔离", connectionId, 0);
    const isolated = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"], true)]);
    const shared = await makeTemplate(desk, auth, [stage("开发", "agent", 0, ["omp/viate/grok-4.7"], false)]);
    const left = await makeTask(desk, auth, project, "隔离任务", isolated);
    const right = await makeTask(desk, auth, project, "共享任务", shared);
    expect((await json(desk, auth, "POST", `/api/tasks/${left}/start`, {})).status).toBe(200);
    expect((await json(desk, auth, "POST", `/api/tasks/${right}/start`, {})).status).toBe(200);
    const isolatedNonce = session.creates[0]?.options.labels?.["folio.spawn_nonce"] ?? "";
    expect(isolatedNonce.length).toBeGreaterThanOrEqual(6);
    const branch = session.creates[0]?.options.worktree?.newBranch ?? "";
    expect(session.creates[0]?.options.worktree?.mode).toBe("branch-off");
    expect(branch).toMatch(/^folio\/.+-s0-a1-n[A-Za-z0-9_-]{6}$/);
    expect(branch.endsWith(`-n${isolatedNonce.slice(-6)}`)).toBe(true);
    expect(session.creates[1]?.options.worktree).toBeUndefined();
    session.catalog = {
      providers: [{ id: "omp", label: "omp", enabled: true, status: "ready", modes: [{ id: "full", label: "Full" }], models: [] }],
      workspaces: [{ id: "ws_1", cwd: "/work/app", title: "主仓" }],
    };
    const catalog = await desk.app.request(`http://localhost/api/connections/${connectionId}/catalog`, authed(auth));
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toEqual({
      ...session.catalog,
      projects: [{ id: "ws_1", name: "主仓", rootPath: "/work/app" }],
    });
  });
});

async function bootFlow(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-flow-"));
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

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const created = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(created.status).toBe(201);
  const body = await created.json() as { connection: { id: string } };
  const watched = await json(desk, auth, "POST", `/api/connections/${body.connection.id}/watch`, {});
  expect(watched.status).toBe(200);
  return body.connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app"
  });
  expect(response.status).toBe(201);
  const projectId = ((await response.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  stages: Array<ReturnType<typeof stage>>,
): Promise<string> {
  const catalogConnectionId = stages.some((stage) => stage.kind === "agent") ? catalogConnectionFor(desk.store) : undefined;
  const response = await json(desk, auth, "POST", "/api/templates", {
    name: `模板-${stages[0]?.name}`,
    ...(catalogConnectionId ? { catalogConnectionId } : {}),
    reuseStageAgent: false,
    stages,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { template: { id: string } }).template.id;
}

function stage(name: string, kind: "agent" | "human_only", position: number, providers: string[], isolate = false) {
  return {
    name,
    kind,
    position,
    promptTemplate: `${name}角色`,
    modelCandidates: providers.map((provider) => ({ provider, modeId: null as string | null, thinkingOptionId: null })),
    autoAdvance: true,
    isolateWorkspace: isolate,
  };
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string | null, status?: "in_progress"): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tasks", {
    projectId,
    title,
    status,
    description: "把功能做完",
    acceptanceCriteria: "人能验收",
    ...(templateId ? { templateId } : {}),
  });
  expect(response.status).toBe(201);
  const taskId = ((await response.json()) as { task: { id: string } }).task.id;
  if (templateId) bindTaskSnapshot(desk.store, taskId, templateId);
  return taskId;
}

async function startSingle(desk: OpenedFolio, auth: { cookie: string; csrf: string }, session: FakeSession, providers: string[]): Promise<string> {
  const connectionId = await connect(desk, auth);
  const project = await makeProject(desk, auth, "单阶段", connectionId, 0);
  const templateId = await makeTemplate(desk, auth, [stage("开发", "agent", 0, providers)]);
  const taskId = await makeTask(desk, auth, project, "切换", templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  expect(session.creates).toHaveLength(1);
  return taskId;
}

async function upload(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string): Promise<Response> {
  const form = new FormData();
  form.set("file", new File([new TextEncoder().encode("notes")], "notes.txt", { type: "text/plain" }));
  const headers = new Headers();
  headers.set("cookie", auth.cookie);
  headers.set("origin", "http://localhost");
  headers.set("x-desk-csrf", auth.csrf);
  return desk.app.request(`http://localhost/api/tasks/${taskId}/attachments`, { method: "POST", headers, body: form });
}

async function load(desk: OpenedFolio, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await desk.app.request(`http://localhost/api/tasks/${taskId}`, authed(auth));
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { id: string; status: string; workflowState: string };
    stages: Array<{ id: string; name: string; status: string }>;
    runs: Array<{
      id: string;
      status: string;
      candidateIndex: number;
      provider: string | null;
      fallbackHistory: Array<{ mode: string; toProvider: string }>;
    }>;
  }>;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body: unknown): Promise<Response> {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, { method, body: JSON.stringify(body) })));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  // Platform clock: stage waits and the delete-drain backoff are real timers. Fake timers would skip them.
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
