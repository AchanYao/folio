import { afterEach, describe, expect, it, vi } from "vitest";
import { SHARE_HEADER } from "../shared/share-link.js";
import { buildInbox } from "../server/domain/inbox.js";
import { buildOutboundEventEnvelope } from "../server/domain/outbound-webhooks-payload.js";
import { MAX_CONCURRENT_TRIAGE, TimeoutTriageDispatcher } from "../server/domain/timeout-triage.js";
import { hashShareToken, newShareId, newShareToken } from "../server/share.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

type Opened = Awaited<ReturnType<typeof boot>>;

const opened: Opened[] = [];
afterEach(async () => {
  while (opened.length) {
    const desk = opened.pop();
    if (!desk) break;
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setupEnv(options: { demo?: boolean; now?: () => Date } = {}) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.catalog = {
    providers: [{
      id: "codex",
      label: "Codex",
      enabled: true,
      status: "ready",
      modes: [{ id: "full", label: "Full", isUnattended: true }],
      models: [{ id: "gpt", label: "GPT", isDefault: true }],
    }],
    workspaces: [{ id: "ws_1", cwd: "/repo", title: "repo" }],
    projects: [{ id: "p_1", name: "repo", rootPath: "/repo" }],
  };
  session.defaultTaskDirectoryPath = "/tmp/folio-tasks";
  const desk = await boot({ demo: options.demo, session, now: options.now });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const human = (method: string, pathname: string, body?: unknown) =>
    desk.app.request(`http://localhost${pathname}`, authed(auth, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  const projectRes = await human("POST", "/api/projects", {
    name: "Triage Recovery & Privacy Project",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
    defaultModelCandidates: [{ provider: "codex/gpt" }],
    maxConcurrency: 0,
  });
  expect(projectRes.status).toBe(201);
  const project = (await projectRes.json() as { project: { id: string } }).project;
  return { desk, session, auth, connectionId, projectId: project.id, human };
}

async function createAndStartTimedOutTask(
  env: Awaited<ReturnType<typeof setupEnv>>,
  title: string,
  setNow: (next: Date) => void,
  startAt: Date,
) {
  setNow(startAt);
  const created = await env.human("POST", "/api/tasks", {
    title,
    projectId: env.projectId,
    autoStart: false,
  });
  expect(created.status).toBe(201);
  const taskId = (await created.json() as { task: { id: string } }).task.id;
  const startRes = await env.human("POST", `/api/tasks/${taskId}/start`, {
    stages: [{
      name: "Implement",
      kind: "agent",
      connectionId: env.connectionId,
      cwd: "/repo",
      modelCandidates: [{ provider: "codex/gpt" }],
    }],
  });
  expect(startRes.status).toBe(200);
  const runId = env.desk.store.tasks.getTask(taskId)!.current_run_id!;
  return { taskId, runId };
}

describe("timeout triage recovery, privacy boundaries, slot convergence, and edge cases", () => {
  it("B1: rolls back launching on graceful stop and recovers stuck launching rows (triage_task_id=null and idle) on restart", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const env = await setupEnv({ now: () => now });
    const { desk } = env;

    // Part 1: Graceful stop during pending inspectLive rolls launching back to pending without leaking slots
    const first = await createAndStartTimedOutTask(env, "Graceful stop case", (d) => { now = d; }, now);
    now = new Date("2026-12-25T01:05:00.000Z");
    await desk.engine.processDueTimers();

    const row1Before = desk.store.timeoutTriage.getBySourceRunEscalation(first.runId, 1)!;
    expect(row1Before.status).toBe("pending");

    let releaseInspect!: () => void;
    const inspectHold = new Promise<void>((resolve) => { releaseInspect = resolve; });
    const inspectSpy = vi.spyOn(desk.bridge, "inspectLive").mockImplementationOnce(async () => {
      await inspectHold;
      return null;
    });

    const stoppable = new TimeoutTriageDispatcher({
      store: desk.store,
      bridge: desk.bridge,
      startWorkflow: (taskId, actor, opts) => desk.engine.startWorkflow(taskId, actor, opts),
      demo: false,
      now: () => now,
    });
    const runPromise = stoppable.processPending();
    await vi.waitFor(() => {
      expect(desk.store.timeoutTriage.getById(row1Before.id)?.status).toBe("launching");
    });
    const closePromise = stoppable.close();
    releaseInspect();
    await Promise.all([runPromise, closePromise]);
    inspectSpy.mockRestore();

    const row1AfterClose = desk.store.timeoutTriage.getById(row1Before.id)!;
    expect(row1AfterClose.status).toBe("pending");
    expect(row1AfterClose.triage_task_id).toBeNull();
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(0);

    // Part 2: Crash recovery for persisted launching row with triage_task_id = null -> recovers & dispatches cleanly
    desk.store.timeoutTriage.updateRow(row1Before.id, { status: "launching", updatedAt: now.toISOString() });
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(1);

    const restarted1 = new TimeoutTriageDispatcher({
      store: desk.store,
      bridge: desk.bridge,
      startWorkflow: (taskId, actor, opts) => desk.engine.startWorkflow(taskId, actor, opts),
      demo: false,
      now: () => now,
    });
    await restarted1.processPending();
    const row1Recovered = desk.store.timeoutTriage.getById(row1Before.id)!;
    expect(row1Recovered.status).toBe("running");
    expect(row1Recovered.triage_task_id).toBeTruthy();
    await restarted1.close();

    // Part 3: Crash recovery for launching row where triage_task_id exists in backlog/idle (crashed before startWorkflow)
    const second = await createAndStartTimedOutTask(env, "Crash before startWorkflow case", (d) => { now = d; }, now);
    now = new Date("2026-12-25T02:10:00.000Z");
    await desk.engine.processDueTimers();
    const row2 = desk.store.timeoutTriage.getBySourceRunEscalation(second.runId, 1)!;

    // Simulate a crash right after creating the triage task (before startWorkflow runs)
    const crashBeforeStart = new TimeoutTriageDispatcher({
      store: desk.store,
      bridge: desk.bridge,
      startWorkflow: async () => {
        // Simulate abrupt process crash: never resolves into normal finalize, leave row in launching + task idle
        throw new Error("simulated_ignored");
      },
      demo: false,
      now: () => now,
    });
    await crashBeforeStart.processPending();
    await crashBeforeStart.close();

    // Reset row2 + its created triage task to the exact crash state (status='launching', task='idle')
    const row2Created = desk.store.timeoutTriage.getById(row2.id)!;
    expect(row2Created.triage_task_id).toBeTruthy();
    desk.store.tasks.updateTask(row2Created.triage_task_id!, {
      status: "backlog",
      workflow_state: "idle",
      current_run_id: null,
      updated_at: now.toISOString(),
    });
    desk.store.timeoutTriage.updateRow(row2.id, {
      status: "launching",
      skipReason: null,
      updatedAt: now.toISOString(),
    });

    // Disable triage before restart -> recovery must settle row2, close orphan idle triage task,
    // free MAX_CONCURRENT_TRIAGE slot, and immediately fall back source task into inbox!
    const currentPolicy = (await (await env.human("GET", "/api/settings/timeout")).json()) as { version: number };
    expect((await env.human("PATCH", "/api/settings/timeout", {
      triageEnabled: false,
      version: currentPolicy.version,
    })).status).toBe(200);

    const restarted2 = new TimeoutTriageDispatcher({
      store: desk.store,
      bridge: desk.bridge,
      startWorkflow: (taskId, actor, opts) => desk.engine.startWorkflow(taskId, actor, opts),
      demo: false,
      now: () => now,
    });
    await restarted2.processPending();
    await restarted2.close();

    const row2Recovered = desk.store.timeoutTriage.getById(row2.id)!;
    expect(row2Recovered.status).toBe("skipped");
    expect(row2Recovered.skip_reason).toBe("triage_disabled");
    expect(desk.store.tasks.getTask(row2Created.triage_task_id!)?.status).toBe("closed");

    // Source task #2 immediately fell back into inbox (not swallowed!)
    const inboxIds = buildInbox(desk.store).map((entry) => entry.taskId);
    expect(inboxIds).toContain(second.taskId);
    // Only first triage task remains active (row2 leaked 0 slots)
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(1);

    // Part 4: Crash recovery for launching + idle when triage IS enabled -> actually launches the triage task
    const p2 = (await (await env.human("GET", "/api/settings/timeout")).json()) as { version: number };
    expect((await env.human("PATCH", "/api/settings/timeout", {
      triageEnabled: true,
      version: p2.version,
    })).status).toBe(200);
    // Reset row2's unstarted triage task (which has 0 stage_runs) back to idle + launching,
    // mirroring a hard crash right between INSERT task and startWorkflow!
    const row2TaskId = row2Created.triage_task_id!;
    desk.store.tasks.updateTask(row2TaskId, {
      status: "backlog",
      workflow_state: "idle",
      current_stage_id: null,
      current_run_id: null,
      closed_at: null,
      closed_by: null,
      close_reason: null,
      updated_at: now.toISOString(),
    });
    desk.store.timeoutTriage.updateRow(row2.id, {
      status: "launching",
      skipReason: null,
      updatedAt: now.toISOString(),
    });
    const restarted3 = new TimeoutTriageDispatcher({
      store: desk.store,
      bridge: desk.bridge,
      startWorkflow: (taskId, actor, opts) => desk.engine.startWorkflow(taskId, actor, opts),
      demo: false,
      now: () => now,
    });
    await restarted3.processPending();
    await restarted3.close();
    expect(desk.store.timeoutTriage.getById(row2.id)?.status).toBe("running");
    expect(desk.store.tasks.getTask(row2TaskId)?.workflow_state).toBe("running");
  });

  it("B2: blocks public share creation and /api/share access for triage tasks, and strips triage report text from outbound webhooks", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const env = await setupEnv({ now: () => now });
    const { desk, human } = env;

    const src = await createAndStartTimedOutTask(env, "Confidential prod issue", (d) => { now = d; }, now);
    now = new Date("2026-12-25T01:05:00.000Z");
    await desk.engine.processDueTimers();
    await desk.timeoutTriage.processPending();

    const triageRow = desk.store.timeoutTriage.getBySourceRunEscalation(src.runId, 1)!;
    const triageTaskId = triageRow.triage_task_id!;
    expect(triageTaskId).toBeTruthy();

    // 1. POST /api/tasks/:triageTaskId/shares is rejected with 403
    const createShare = await human("POST", `/api/tasks/${triageTaskId}/shares`, {
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      includeComments: true,
      includeWorkflow: true,
    });
    expect(createShare.status).toBe(403);
    const createShareBody = await createShare.json() as { error?: { code?: string } };
    expect(createShareBody.error?.code).toBe("triage_share_forbidden");

    // 2. Defense-in-depth: even if a share link row exists in DB for a triage task, GET /api/share returns 404
    const rawToken = newShareToken();
    desk.store.shares.insertTaskShareLink({
      id: newShareId(),
      task_id: triageTaskId,
      token_hash: hashShareToken(rawToken),
      include_comments: 1,
      include_workflow: 1,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      revoked_at: null,
      created_at: now.toISOString(),
    });
    const shareRes = await desk.app.request("http://localhost/api/share", {
      headers: { [SHARE_HEADER]: rawToken },
    });
    expect(shareRes.status).toBe(404);
    const shareText = await shareRes.text();
    expect(shareText).not.toContain("untrusted-diagnostic-snapshot");

    // 3. Deliver the triage stage with a sensitive diagnostic summary and check outbound webhook envelopes
    const triageTask = desk.store.tasks.getTask(triageTaskId)!;
    const triageRunId = triageTask.current_run_id!;
    const triageToken = bindRunToken(desk.store, triageRunId);
    const sensitiveReport = "DIAGNOSTIC_FINDING_INTERNAL_ONLY: stalled in kubectl exec on prod-cluster-9";
    const deliverRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${triageTaskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${triageToken}`, "content-type": "application/json" },
      body: JSON.stringify({ stageRunId: triageRunId, summary: sensitiveReport }),
    });
    expect(deliverRes.status).toBe(200);

    const { events } = desk.store.workflow.listTaskEvents({ taskId: triageTaskId, afterSeq: 0, limit: 50 });
    const deliveredEvent = events.find((e) => e.type === "stage.delivered");
    expect(deliveredEvent).toBeDefined();

    const fakeSub = {
      id: "owh_test",
      name: "Site Hook",
      url_origin: "https://hooks.example.com",
      has_url_path_or_query: 1,
      event_types_json: JSON.stringify(["stage.delivered", "stage.rejected", "task.closed", "inbox.entered"]),
      project_id: null,
      activated_after_seq: 0,
      config_generation: 1,
      version: 1,
      dropped_count: 0,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const deliveredEnvelope = buildOutboundEventEnvelope(
      desk.store,
      "owd_1",
      fakeSub,
      deliveredEvent!,
      "stage.delivered",
      [],
    );
    expect(deliveredEnvelope.data.summary).toBeNull();
    expect(JSON.stringify(deliveredEnvelope)).not.toContain("DIAGNOSTIC_FINDING_INTERNAL_ONLY");

    // Also verify stage.rejected, task.closed, and inbox.entered strip free text for triage tasks
    const rejectedEnvelope = buildOutboundEventEnvelope(
      desk.store,
      "owd_2",
      fakeSub,
      { ...deliveredEvent!, type: "stage.rejected", payload: { stageName: "超时排查", reason: "SECRET_TRIAGE_REASON" } },
      "stage.rejected",
      [],
    );
    expect(rejectedEnvelope.data.reason).toBeNull();

    const closedEnvelope = buildOutboundEventEnvelope(
      desk.store,
      "owd_3",
      fakeSub,
      { ...deliveredEvent!, type: "task.closed", payload: { closeReason: "SECRET_CLOSE_NOTE" } },
      "task.closed",
      [],
    );
    expect(closedEnvelope.data.closeReason).toBeNull();

    const inboxEnvelope = buildOutboundEventEnvelope(
      desk.store,
      "owd_4",
      fakeSub,
      { ...deliveredEvent!, type: "inbox.entered", payload: { reason: "waiting_human", detail: "SECRET_INBOX_DETAIL" } },
      "inbox.entered",
      [],
    );
    expect(inboxEnvelope.data.detail).toBeUndefined();
    expect(JSON.stringify(inboxEnvelope)).not.toContain("SECRET_INBOX_DETAIL");

    // Non-triage normal task stage.delivered STILL includes summary (no regression)
    const normalEvent = {
      ...deliveredEvent!,
      taskId: src.taskId,
      projectId: env.projectId,
      payload: { stageName: "Implement", summary: "Normal stage summary OK" },
    };
    const normalEnvelope = buildOutboundEventEnvelope(desk.store, "owd_5", fakeSub, normalEvent, "stage.delivered", []);
    expect(normalEnvelope.data.summary).toBe("Normal stage summary OK");
  });

  it("B3: frees MAX_CONCURRENT_TRIAGE slots and converges triage status on submit_review_brief and awaiting_delivery/execution_error", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const env = await setupEnv({ now: () => now });
    const { desk, human } = env;

    // Create 2 timed-out source tasks to fill MAX_CONCURRENT_TRIAGE (= 2)
    const src1 = await createAndStartTimedOutTask(env, "Stuck build 1", (d) => { now = d; }, now);
    const src2 = await createAndStartTimedOutTask(env, "Stuck build 2", (d) => { now = d; }, now);
    now = new Date("2026-12-25T01:05:00.000Z");
    await desk.engine.processDueTimers();
    await desk.timeoutTriage.processPending();

    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(MAX_CONCURRENT_TRIAGE);

    const row1 = desk.store.timeoutTriage.getBySourceRunEscalation(src1.runId, 1)!;
    const row2 = desk.store.timeoutTriage.getBySourceRunEscalation(src2.runId, 1)!;
    const triageTask1 = desk.store.tasks.getTask(row1.triage_task_id!)!;
    const triageTask2 = desk.store.tasks.getTask(row2.triage_task_id!)!;

    // 1. Triage task #1 submits a complete_stage review brief -> slot freed, status becomes delivered,
    //    source #1 stays suppressed while triage #1 is in inbox, and subsequent parkIdle keeps status=delivered!
    const token1 = bindRunToken(desk.store, triageTask1.current_run_id!);
    const briefRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${triageTask1.id}/briefs`, {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "review",
        title: "Timeout triage findings",
        bottomLine: "Source agent is waiting on an interactive prompt; recommend snooze or send back.",
        approvalEffect: "complete_stage",
        sections: [{ heading: "Diagnosis", body: "Recent tool call stalled on yarn test." }],
      }),
    });
    expect(briefRes.status).toBe(201);

    expect(desk.store.timeoutTriage.getById(row1.id)?.status).toBe("delivered");
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(1);

    // Source #1 detail banner accurately shows delivered (not stuck on running)
    const detail1 = await (await human("GET", `/api/tasks/${src1.taskId}`)).json() as {
      timeoutTriage?: { role: string; status: string } | null;
    };
    expect(detail1.timeoutTriage?.role).toBe("source");
    expect(detail1.timeoutTriage?.status).toBe("delivered");

    // Source #1 stays suppressed in inbox because triage #1 is now in inbox with review_brief_pending
    const inboxAfterBrief = buildInbox(desk.store).map((i) => i.taskId);
    expect(inboxAfterBrief).toContain(triageTask1.id);
    expect(inboxAfterBrief).not.toContain(src1.taskId);

    // When triage agent #1's turn stops idle right after submitting the brief, status MUST remain delivered!
    const triageRun1 = desk.store.runs.getStageRun(triageTask1.current_run_id!)!;
    const triageRun2 = desk.store.runs.getStageRun(triageTask2.current_run_id!)!;
    const agent1 = env.session.agents.find((a) => a.id === triageRun1.paseo_agent_id);
    const agent2 = env.session.agents.find((a) => a.id === triageRun2.paseo_agent_id);
    expect(agent1).toBeDefined();
    expect(agent2).toBeDefined();
    const waiters = (env.session as unknown as { waiters: Array<(r: { status: string; error: string | null; lastMessage: string | null }) => void> }).waiters;
    // Waiters order: [src1, src2, triage1, triage2]
    expect(waiters.length).toBeGreaterThanOrEqual(4);
    agent1!.status = "idle";
    waiters[2]!({ status: "idle", error: null, lastMessage: "Brief submitted" });
    await vi.waitFor(() => {
      expect(desk.store.runs.getStageRun(triageRun1.id)?.status).toBe("awaiting_delivery");
    });
    expect(desk.store.timeoutTriage.getById(row1.id)?.status).toBe("delivered");

    // 2. Triage task #2 encounters an LLM execution_error (parks in awaiting_delivery without brief/delivery) ->
    //    slot freed, status becomes failed, and source #2 immediately falls back to inbox!
    agent2!.status = "error";
    agent2!.lastError = "Upstream model returned 503";
    waiters[3]!({ status: "error", error: "Upstream model returned 503", lastMessage: null });
    await vi.waitFor(() => {
      expect(desk.store.runs.getStageRun(triageRun2.id)?.status).toBe("awaiting_delivery");
    });

    expect(desk.store.timeoutTriage.getById(row2.id)?.status).toBe("failed");
    expect(desk.store.timeoutTriage.getById(row2.id)?.skip_reason).toBe("triage_execution_error");
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(0);

    const inboxAfterErr = buildInbox(desk.store).map((i) => i.taskId);
    expect(inboxAfterErr).toContain(src2.taskId);

    // 3. A 3rd timed-out source task can now dispatch triage immediately (not starved by global_concurrency_limit!)
    const src3 = await createAndStartTimedOutTask(env, "Stuck build 3", (d) => { now = d; }, now);
    now = new Date("2026-12-25T02:10:00.000Z");
    await desk.engine.processDueTimers();
    await desk.timeoutTriage.processPending();

    const row3 = desk.store.timeoutTriage.getBySourceRunEscalation(src3.runId, 1)!;
    expect(row3.status).toBe("running");
    expect(row3.triage_task_id).toBeTruthy();
    expect(desk.store.timeoutTriage.countActiveGlobal()).toBe(1);
  });

  it("I1 & I2: does not show stale escalation #1 triage on escalation #2 after snooze+disable, and blocks dispatch if endpoint generation changes mid-launch", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const env = await setupEnv({ now: () => now });
    const { desk, human } = env;

    // I1: Escalation #1 dispatches triage -> snooze -> disable triage -> Escalation #2 fires
    const src1 = await createAndStartTimedOutTask(env, "Multi-escalation task", (d) => { now = d; }, now);
    now = new Date("2026-12-25T01:05:00.000Z");
    await desk.engine.processDueTimers();
    await desk.timeoutTriage.processPending();

    const detailEsc1 = await (await human("GET", `/api/tasks/${src1.taskId}`)).json() as {
      timeoutTriage?: { role: string; escalationCount: number; status: string } | null;
    };
    expect(detailEsc1.timeoutTriage?.escalationCount).toBe(1);

    const stageId = desk.store.tasks.getTask(src1.taskId)!.current_stage_id!;
    expect((await human("POST", `/api/tasks/${src1.taskId}/stages/${stageId}/timeout/snooze`, {
      expectedRunId: src1.runId,
      extendSeconds: 1800,
    })).status).toBe(200);

    // Disable automatic triage before escalation #2
    const policy = (await (await human("GET", "/api/settings/timeout")).json()) as { version: number };
    expect((await human("PATCH", "/api/settings/timeout", {
      triageEnabled: false,
      version: policy.version,
    })).status).toBe(200);

    now = new Date("2026-12-25T01:40:00.000Z");
    await desk.engine.processDueTimers();

    // Escalation #2 has no triage row; detail must return null rather than stale escalation #1
    const detailEsc2 = await (await human("GET", `/api/tasks/${src1.taskId}`)).json() as {
      timeoutTriage?: unknown;
    };
    expect(detailEsc2.timeoutTriage).toBeNull();

    // Re-enable triage for I2
    const policy2 = (await (await human("GET", "/api/settings/timeout")).json()) as { version: number };
    expect((await human("PATCH", "/api/settings/timeout", {
      triageEnabled: true,
      version: policy2.version,
    })).status).toBe(200);

    // I2: Endpoint generation bumps between inspectLive and commit tx -> sourceEligibleInTx cancels launch
    const src2 = await createAndStartTimedOutTask(env, "Endpoint gen change task", (d) => { now = d; }, now);
    now = new Date("2026-12-25T02:50:00.000Z");
    await desk.engine.processDueTimers();
    const row2 = desk.store.timeoutTriage.getBySourceRunEscalation(src2.runId, 1)!;

    const snapSpy = vi.spyOn(desk.bridge, "readTriageDiagnosticSnapshot").mockImplementationOnce(async () => {
      // Simulate endpoint generation change while snapshot/dispatch resolution runs
      const conn = desk.store.connections.getConnection(env.connectionId)!;
      desk.store.connections.updateConnection(env.connectionId, {
        endpoint_generation: (conn.endpoint_generation ?? 0) + 1,
        updated_at: now.toISOString(),
      });
      return null;
    });

    await desk.timeoutTriage.processPending();
    snapSpy.mockRestore();

    const row2After = desk.store.timeoutTriage.getById(row2.id)!;
    expect(row2After.status).toBe("canceled");
    expect(row2After.skip_reason).toBe("source_changed_during_launch");
    expect(row2After.triage_task_id).toBeNull();
  });
});
