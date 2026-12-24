import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import { SHARE_HEADER } from "../shared/share-link.js";
import { STAGE_TIMEOUT_MAX_SECONDS, STAGE_TIMEOUT_MIN_SECONDS } from "../shared/stage-timeout.js";
import { BUILTIN_TIMEOUT_TRIAGE_PROMPT } from "../shared/timeout-triage-prompt.js";
import { buildInbox } from "../server/domain/inbox.js";
import { buildOutboundEventEnvelope } from "../server/domain/outbound-webhooks-payload.js";
import { MAX_CONCURRENT_TRIAGE, MAX_TRIAGE_PER_RUN } from "../server/domain/timeout-triage.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { projectTriageTimeline } from "../server/paseo/triage-snapshot.js";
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

async function setupEnv(options: { demo?: boolean; now?: () => Date; maxConcurrency?: number } = {}) {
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
    name: "Timeout Fallback Project",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
    defaultModelCandidates: [{ provider: "codex/gpt" }],
    maxConcurrency: options.maxConcurrency ?? 0,
  });
  expect(projectRes.status).toBe(201);
  const project = (await projectRes.json() as { project: { id: string } }).project;
  return { desk, session, auth, connectionId, projectId: project.id, human };
}

async function rpc(desk: Opened, token: string, method: string, params: unknown) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() as { result?: { isError?: boolean; tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }>; content?: Array<{ text?: string }> } } };
}

describe("global default timeout fallback & automatic timeout triage", () => {
  it("AC-1: applies site default 3600s to unconfigured template, direct-run, and dispatch stages while preserving explicit overrides and disable/snooze", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, human, connectionId, projectId } = await setupEnv({ now: () => now });
    const actor = { kind: "human", name: "Owner" } as const;

    // 1. Template with one unconfigured stage and one explicit 14400s stage
    const tplRes = await human("POST", "/api/templates", {
      name: "Mixed timeout template",
      catalogConnectionId: connectionId,
      stages: [
        { name: "Unconfigured", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }] },
        { name: "Long GPU", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }], timeoutSeconds: 14400 },
      ],
    });
    expect(tplRes.status).toBe(201);
    const tplId = (await tplRes.json() as { template: { id: string } }).template.id;

    // Task A: unconfigured template stage
    const taskA = (await (await human("POST", "/api/tasks", { title: "Template fallback", projectId, templateId: tplId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskA, actor);
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    // Task B: template-less direct run
    const taskB = (await (await human("POST", "/api/tasks", { title: "Direct run fallback", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskB, actor);
    const runB = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)!;

    // Task C: default-project dispatch stage
    const taskC = (await (await human("POST", "/api/tasks", { title: "Dispatch fallback", projectId: DEFAULT_PROJECT_ID })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskC, actor);
    const runC = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskC)!.current_run_id!)!;

    // Task D: explicit 14400s stage
    const explicitTplRes = await human("POST", "/api/templates", {
      name: "Explicit 4h",
      catalogConnectionId: connectionId,
      stages: [{ name: "Colab", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }], timeoutSeconds: 14400 }],
    });
    const explicitTplId = (await explicitTplRes.json() as { template: { id: string } }).template.id;
    const taskD = (await (await human("POST", "/api/tasks", { title: "Explicit override", projectId, templateId: explicitTplId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskD, actor);
    const runD = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskD)!.current_run_id!)!;

    // At 3599s, none escalate
    now = new Date("2026-12-25T00:59:59.000Z");
    await desk.engine.processDueTimers(now);
    expect(desk.store.runs.getStageRun(runA.id)?.timeout_escalated_at).toBeNull();
    expect(desk.store.runs.getStageRun(runB.id)?.timeout_escalated_at).toBeNull();
    expect(desk.store.runs.getStageRun(runC.id)?.timeout_escalated_at).toBeNull();
    expect(desk.store.runs.getStageRun(runD.id)?.timeout_escalated_at).toBeNull();

    // At 3600s, A, B, C escalate via site_default; D does not!
    now = new Date("2026-12-25T01:00:00.000Z");
    await desk.engine.processDueTimers(now);
    for (const runId of [runA.id, runB.id, runC.id]) {
      expect(desk.store.runs.getStageRun(runId)).toMatchObject({
        timeout_escalated_at: now.toISOString(),
        timeout_source: "site_default",
        timeout_effective_seconds: 3600,
        timeout_escalation_count: 1,
      });
    }
    expect(desk.store.runs.getStageRun(runD.id)?.timeout_escalated_at).toBeNull();

    // Snooze works on site_default run, defaults to effective 3600s, and cancels its pending triage intent
    expect(desk.store.timeoutTriage.getBySourceRunEscalation(runA.id, 1)?.status).toBe("pending");
    const snoozeRes = await human("POST", `/api/tasks/${taskA}/stages/${runA.task_stage_id}/timeout/snooze`, {
      expectedRunId: runA.id,
    });
    expect(snoozeRes.status).toBe(200);
    expect(desk.store.runs.getStageRun(runA.id)).toMatchObject({
      timeout_escalated_at: null,
      timeout_snoozed_until: "2026-12-25T02:00:00.000Z",
    });
    expect(desk.store.timeoutTriage.getBySourceRunEscalation(runA.id, 1)?.status).toBe("canceled");

    // Explicit 14400s stage escalates at 4h with timeout_source = "stage"
    now = new Date("2026-12-25T04:00:00.000Z");
    await desk.engine.processDueTimers(now);
    expect(desk.store.runs.getStageRun(runD.id)).toMatchObject({
      timeout_escalated_at: now.toISOString(),
      timeout_source: "stage",
      timeout_effective_seconds: 14400,
    });

    // Disabling global fallback prevents unconfigured stages from escalating
    const disableRes = await human("PATCH", "/api/settings/timeout", { defaultTimeoutSeconds: null, version: 0 });
    expect(disableRes.status).toBe(200);
    const taskE = (await (await human("POST", "/api/tasks", { title: "No fallback when disabled", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskE, actor);
    const runE = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskE)!.current_run_id!)!;
    now = new Date("2026-12-25T08:00:00.000Z");
    await desk.engine.processDueTimers(now);
    expect(desk.store.runs.getStageRun(runE.id)?.timeout_escalated_at).toBeNull();
  });

  it("AC-2: implements dual-track inbox suppression and Fail-Safe fallback across delivery, disable, demo, launch failure, close, and higher-priority blockers", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, session, human, connectionId, projectId } = await setupEnv({ now: () => now });
    const actor = { kind: "human", name: "Owner" } as const;

    // Task 1: site_default timeout -> suppressed while triage pending/running/delivered; triage enters inbox on deliver
    const srcTask = (await (await human("POST", "/api/tasks", { title: "Fallback task", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(srcTask, actor);
    const srcRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(srcTask)!.current_run_id!)!;

    // Task 2: explicit stage timeout -> enters inbox IMMEDIATELY even while triage runs
    const explicitTpl = (await (await human("POST", "/api/templates", {
      name: "Explicit 120s",
      catalogConnectionId: connectionId,
      stages: [{ name: "Build", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }], timeoutSeconds: 120 }],
    })).json() as { template: { id: string } }).template.id;
    const explicitTask = (await (await human("POST", "/api/tasks", { title: "Explicit task", projectId, templateId: explicitTpl })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(explicitTask, actor);
    const explicitRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(explicitTask)!.current_run_id!)!;

    now = new Date("2026-12-25T01:00:00.000Z");
    await desk.engine.processDueTimers(now);

    // Immediately after sweep: explicitTask IS in inbox; srcTask (site_default + pending triage) is suppressed!
    const inboxAfterSweep = buildInbox(desk.store);
    expect(inboxAfterSweep.some((item) => item.taskId === explicitTask && item.reason === "stage_timeout")).toBe(true);
    expect(inboxAfterSweep.some((item) => item.taskId === srcTask)).toBe(false);

    // Check persisted stage.timeout_escalated event payload + outbound webhook whitelist
    const events = desk.store.workflow.listTaskEvents({ taskId: srcTask, afterSeq: 0, limit: 50 }).events;
    const timeoutEvent = events.find((e) => e.type === "stage.timeout_escalated");
    expect(timeoutEvent?.payload).toMatchObject({ timeoutSource: "site_default", suppressedFromInbox: true });
    const fakeSub = {
      id: "wh_1", name: "Relay", url: "https://relay.example/hook", url_origin: "https://relay.example",
      has_url_path_or_query: 1, event_types_json: '["stage.timeout_escalated"]', project_id: null,
      version: 1, dropped_count: 0, activated_after_seq: 0, config_generation: 1,
      created_at: now.toISOString(), updated_at: now.toISOString(),
    };
    const envelope = buildOutboundEventEnvelope(desk.store, "del_1", fakeSub, timeoutEvent!, "stage.timeout_escalated", []);
    expect(Object.keys(envelope.data).sort()).toEqual(["escalationCount", "mode", "stageName", "timeoutSeconds"]);

    // Dispatch pending triage intents
    await desk.timeoutTriage.processPending();
    const triageRow = desk.store.timeoutTriage.getBySourceRunEscalation(srcRun.id, 1)!;
    expect(triageRow.status).toBe("running");
    expect(triageRow.triage_task_id).toBeTruthy();
    const triageTaskId = triageRow.triage_task_id!;

    // While triage is running, srcTask stays suppressed
    expect(buildInbox(desk.store).some((item) => item.taskId === srcTask)).toBe(false);

    // When triage delivers, triageTask enters inbox (awaiting_review) and srcTask stays suppressed
    const triageRunId = desk.store.tasks.getTask(triageTaskId)!.current_run_id!;
    const triageToken = bindRunToken(desk.store, triageRunId);
    const deliverRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${triageTaskId}/deliver`, {
      method: "POST",
      headers: { authorization: `Bearer ${triageToken}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "Original agent is running a long cargo build; suggest waiting." }),
    });
    expect(deliverRes.status).toBe(200);
    expect(desk.store.timeoutTriage.getById(triageRow.id)?.status).toBe("delivered");
    const inboxAfterDeliver = buildInbox(desk.store);
    expect(inboxAfterDeliver.some((item) => item.taskId === triageTaskId && item.reason === "awaiting_review")).toBe(true);
    expect(inboxAfterDeliver.some((item) => item.taskId === srcTask)).toBe(false);

    // Fail-Safe: closing the triage task makes srcTask IMMEDIATELY fall back to inbox!
    const closeRes = await human("POST", `/api/tasks/${triageTaskId}/close`, {
      reason: "Closing triage manually",
      expectedRunId: desk.store.tasks.getTask(triageTaskId)!.current_run_id,
    });
    expect(closeRes.status).toBe(200);
    expect(buildInbox(desk.store).some((item) => item.taskId === srcTask && item.reason === "stage_timeout")).toBe(true);

    // Higher-priority blocker penetrates inbox unconditionally even while site_default triage is running
    const blockedTask = (await (await human("POST", "/api/tasks", { title: "Higher priority", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(blockedTask, actor);
    const blockedRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(blockedTask)!.current_run_id!)!;
    now = new Date("2026-12-25T02:00:00.000Z");
    await desk.engine.processDueTimers(now);
    expect(buildInbox(desk.store).some((item) => item.taskId === blockedTask)).toBe(false);
    // Now simulate Paseo unreachable on blockedRun -> must immediately appear with paseo_unreachable!
    desk.store.runs.updateStageRun(blockedRun.id, { paseo_unreachable_at: now.toISOString(), updated_at: now.toISOString() });
    expect(buildInbox(desk.store).find((item) => item.taskId === blockedTask)?.reason).toBe("paseo_unreachable");

    // Fail-Safe: triageEnabled = false -> immediate fallback to inbox
    const offRes = await human("PATCH", "/api/settings/timeout", { triageEnabled: false, version: 0 });
    expect(offRes.status).toBe(200);
    const noTriageTask = (await (await human("POST", "/api/tasks", { title: "Triage off", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(noTriageTask, actor);
    now = new Date("2026-12-25T03:00:00.000Z");
    await desk.engine.processDueTimers(now);
    expect(buildInbox(desk.store).some((item) => item.taskId === noTriageTask && item.reason === "stage_timeout")).toBe(true);
    expect(desk.store.timeoutTriage.getLatestBySourceRun(desk.store.tasks.getTask(noTriageTask)!.current_run_id!)).toBeNull();

    // Verify explicitRun also got its triage dispatched without disturbing explicit inbox visibility
    expect(desk.store.timeoutTriage.getBySourceRunEscalation(explicitRun.id, 1)?.status).toBe("running");

    // Fail-Safe: triage launch failure -> source task falls back to inbox
    await human("PATCH", "/api/settings/timeout", { triageEnabled: true, version: 1 });
    // Close existing running triage so global concurrency limit (2) has a free slot
    const explicitTriageId = desk.store.timeoutTriage.getBySourceRunEscalation(explicitRun.id, 1)!.triage_task_id!;
    await human("POST", `/api/tasks/${explicitTriageId}/close`, {
      reason: "free triage slot",
      expectedRunId: desk.store.tasks.getTask(explicitTriageId)!.current_run_id,
    });
    const failTask = (await (await human("POST", "/api/tasks", { title: "Launch fail fallback", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(failTask, actor);
    const failRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(failTask)!.current_run_id!)!;
    now = new Date("2026-12-25T04:00:00.000Z");
    await desk.engine.processDueTimers(now);
    expect(buildInbox(desk.store).some((item) => item.taskId === failTask)).toBe(false);
    session.failCreate = new Error("remote daemon rejected triage create");
    await desk.timeoutTriage.processPending();
    await vi.waitFor(() => {
      expect(desk.store.timeoutTriage.getBySourceRunEscalation(failRun.id, 1)?.status).toBe("failed");
    });
    expect(buildInbox(desk.store).some((item) => item.taskId === failTask && item.reason === "stage_timeout")).toBe(true);
  });

  it("AC-2 (demo): never dispatches triage in DESK_DEMO=1 and falls back source task to inbox", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, human, projectId } = await setupEnv({ demo: true, now: () => now });
    const taskId = (await (await human("POST", "/api/tasks", { title: "Demo timeout", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskId, { kind: "human", name: "Owner" });
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    now = new Date("2026-12-25T01:00:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    expect(desk.store.timeoutTriage.getLatestBySourceRun(runId)).toBeNull();
    expect(buildInbox(desk.store).some((item) => item.taskId === taskId && item.reason === "stage_timeout")).toBe(true);
  });

  it("AC-3: reconciles stale runs before timers on restart, cancels triage if inspectLive sees idle/permission, and bounds/redacts tool timeline projection", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, session, human, projectId } = await setupEnv({ now: () => now });
    const actor = { kind: "human", name: "Owner" } as const;

    // 1. Restart ordering: run appears running in DB past deadline, but remote agent already finished (idle)
    const staleTask = (await (await human("POST", "/api/tasks", { title: "Stale before restart", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(staleTask, actor);
    const staleRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(staleTask)!.current_run_id!)!;
    const staleAgent = session.agents.find((a) => a.id === staleRun.paseo_agent_id)!;
    staleAgent.status = "idle";
    staleAgent.activeTurn = null;
    now = new Date("2026-12-25T02:00:00.000Z");
    // Simulate a real process restart with a fresh WorkflowEngine (run is not tracked in memory)
    const restarted = new WorkflowEngine(desk.store, desk.bridge, "http://localhost", 30, { now: () => now, timerPollMs: 0 });
    try {
      await restarted.reconcileAfterConnect();
    } finally {
      await restarted.close();
    }
    expect(desk.store.runs.getStageRun(staleRun.id)?.timeout_escalated_at).toBeNull();
    expect(desk.store.runs.getStageRun(staleRun.id)?.status).toBe("awaiting_delivery");
    expect(desk.store.timeoutTriage.getLatestBySourceRun(staleRun.id)).toBeNull();

    // 2. inspectLive sees permission -> cancels triage instead of spawning
    const permTask = (await (await human("POST", "/api/tasks", { title: "Remote turned permission", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(permTask, actor);
    const permRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(permTask)!.current_run_id!)!;
    now = new Date("2026-12-25T03:00:00.000Z");
    await desk.engine.processDueTimers(now);
    const permAgent = session.agents.find((a) => a.id === permRun.paseo_agent_id)!;
    permAgent.pendingPermissions = [{ id: "p1", name: "shell", kind: "other", title: "Approve rm", description: null }];
    await desk.timeoutTriage.processPending();
    expect(desk.store.timeoutTriage.getBySourceRunEscalation(permRun.id, 1)).toMatchObject({
      status: "canceled",
      skip_reason: "remote_not_running",
      triage_task_id: null,
    });

    // 3. Tool timeline projection redacts runtime-built secrets, caps to 8 tools & 2 assistant snippets, excludes user messages & raw stdout
    const syntheticSecret = ["desk", "live", "syntheticSecretValue12345"].join("_");
    const longCmd = `npm test -- --token=${syntheticSecret} ` + "x".repeat(400);
    const rawEntries = [
      { item: { type: "user_message", text: "PRIVATE_USER_PROMPT_MUST_NOT_APPEAR" }, timestamp: "2026-12-25T00:01:00.000Z" },
      ...Array.from({ length: 10 }, (_, idx) => ({
        item: {
          type: "tool_call",
          name: "run_shell",
          status: idx === 9 ? "running" : "completed",
          detail: { type: "shell", command: idx === 9 ? longCmd : `step-${idx}`, stdout: "HUGE_RAW_STDOUT_MUST_NOT_APPEAR" },
        },
        timestamp: `2026-12-25T00:${String(10 + idx).padStart(2, "0")}:00.000Z`,
      })),
      { item: { type: "assistant_message", text: "first old progress" }, timestamp: "2026-12-25T00:20:00.000Z" },
      { item: { type: "assistant_message", text: `second progress with ${syntheticSecret}` }, timestamp: "2026-12-25T00:21:00.000Z" },
      { item: { type: "assistant_message", text: "third progress " + "y".repeat(300) }, timestamp: "2026-12-25T00:22:00.000Z" },
    ];
    const projected = projectTriageTimeline(rawEntries, [syntheticSecret]);
    expect(projected.toolCalls).toHaveLength(8);
    expect(projected.toolCalls[0]?.summary).toBe("step-2");
    expect(projected.toolCalls[7]?.status).toBe("running");
    expect(projected.toolCalls[7]?.summary.length).toBeLessThanOrEqual(240);
    expect(projected.toolCalls[7]?.summary).not.toContain(syntheticSecret);
    expect(JSON.stringify(projected)).not.toContain("PRIVATE_USER_PROMPT_MUST_NOT_APPEAR");
    expect(JSON.stringify(projected)).not.toContain("HUGE_RAW_STDOUT_MUST_NOT_APPEAR");
    expect(projected.assistantSnippets).toHaveLength(2);
    expect(projected.assistantSnippets[0]?.text).not.toContain(syntheticSecret);
    expect(projected.assistantSnippets[1]?.text.length).toBeLessThanOrEqual(240);

    // Verify human readAgentActivityPreview still works unchanged
    const liveTask = (await (await human("POST", "/api/tasks", { title: "Live preview check", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(liveTask, actor);
    const liveRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(liveTask)!.current_run_id!)!;
    session.timelineItems.set(liveRun.paseo_agent_id!, [
      { type: "user_message", text: "Hello agent", timestamp: "2026-12-25T00:01:00.000Z" },
      { type: "tool_call", name: "shell", status: "running", detail: { type: "shell", command: "cargo build" }, timestamp: "2026-12-25T00:02:00.000Z" },
      { type: "assistant_message", text: "Building now", timestamp: "2026-12-25T00:03:00.000Z" },
    ]);
    const humanPreview = await desk.bridge.readAgentActivityPreview(liveRun.connection_id!, liveRun.paseo_agent_id!, 8);
    expect(humanPreview.entries.map((e) => e.role)).toEqual(["user", "assistant"]);
  });

  it("AC-4: enforces no relates_to isolation, zero-deadlock on maxConcurrency=1, no recursion on 900s self-timeout, global/per-run caps, and no share leak", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, session, human, projectId } = await setupEnv({ now: () => now, maxConcurrency: 1 });
    const actor = { kind: "human", name: "Owner" } as const;

    // Also set prj_folio_task max_concurrency = 1 and occupy it with an unrelated running task!
    const defaultProject = desk.store.tasks.getDefaultProject()!;
    await human("PATCH", `/api/projects/${defaultProject.id}`, {
      maxConcurrency: 1,
      version: defaultProject.version,
    });
    const busyDefaultTask = (await (await human("POST", "/api/tasks", { title: "Occupies default slot", projectId: DEFAULT_PROJECT_ID })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(busyDefaultTask, actor);
    expect(desk.store.runs.countRunningTasks(DEFAULT_PROJECT_ID)).toBe(1);

    // Start source task in maxConcurrency=1 project (occupies its only slot!) and upload an attachment
    const srcTask = (await (await human("POST", "/api/tasks", { title: "Stuck single-slot task", projectId })).json() as { task: { id: string } }).task.id;
    const form = new FormData();
    form.set("file", new File(["secret attachment content"], "secret.txt", { type: "text/plain" }));
    const uploadRes = await desk.app.request(`http://localhost/api/tasks/${srcTask}/attachments`, authed(
      await login(desk.app, desk.passphrase),
      { method: "POST", body: form },
    ));
    expect(uploadRes.status).toBe(201);
    const attId = (await uploadRes.json() as { attachment: { id: string } }).attachment.id;

    await desk.engine.startWorkflow(srcTask, actor);
    const srcRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(srcTask)!.current_run_id!)!;
    expect(desk.store.runs.countRunningTasks(projectId)).toBe(1);

    // Escalate source task at 3600s and dispatch triage
    now = new Date("2026-12-25T01:00:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();

    const triageRow = desk.store.timeoutTriage.getBySourceRunEscalation(srcRun.id, 1)!;
    expect(triageRow.status).toBe("running");
    const triageTaskId = triageRow.triage_task_id!;
    const triageTask = desk.store.tasks.getTask(triageTaskId)!;
    const triageStage = desk.store.workflow.listTaskStages(triageTaskId)[0]!;
    const triageRunId = triageTask.current_run_id!;

    // Zero deadlock: triage task runs immediately despite BOTH source project and prj_folio_task having maxConcurrency=1!
    expect(triageTask.workflow_state).toBe("running");
    expect(desk.store.runs.countRunningTasks(DEFAULT_PROJECT_ID)).toBe(1); // triage did NOT consume a slot!
    expect(desk.store.runs.countRunningTasks(projectId)).toBe(1);

    // Stage permissions locked down + 900s self-timeout + auto_advance=0 + isolate_workspace=0
    expect(triageStage).toMatchObject({
      auto_advance: 0,
      isolate_workspace: 0,
      timeout_seconds: 900,
      timeout_escalation: "inbox",
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
      allow_agent_dispatch: 0,
    });

    // Zero task_links (no relates_to!): triage folio_run_ cannot call get_linked_task or read source attachments!
    expect(desk.store.tasks.listTaskLinks(triageTaskId)).toEqual([]);
    const triageToken = bindRunToken(desk.store, triageRunId);
    const linkedAttempt = await desk.app.request(`http://localhost/api/agent/v1/tasks/${triageTaskId}/linked/${srcTask}`, {
      headers: { authorization: `Bearer ${triageToken}` },
    });
    expect(linkedAttempt.status).toBe(403);
    const linkedAttAttempt = await desk.app.request(`http://localhost/api/agent/v1/tasks/${triageTaskId}/linked/${srcTask}/attachments/${attId}`, {
      headers: { authorization: `Bearer ${triageToken}` },
    });
    expect(linkedAttAttempt.status).toBe(403);
    const directAttAttempt = await desk.app.request(`http://localhost/api/agent/v1/tasks/${srcTask}/attachments/${attId}`, {
      headers: { authorization: `Bearer ${triageToken}` },
    });
    expect(directAttAttempt.status).toBe(403);

    // Human detail has timeoutTriage pointer both ways; share link NEVER exposes timeoutTriage!
    const srcDetail = await (await human("GET", `/api/tasks/${srcTask}`)).json() as { timeoutTriage: { role: string; triageTaskId: string } };
    expect(srcDetail.timeoutTriage).toMatchObject({ role: "source", triageTaskId });
    const triageDetail = await (await human("GET", `/api/tasks/${triageTaskId}`)).json() as { timeoutTriage: { role: string; sourceTaskId: string } };
    expect(triageDetail.timeoutTriage).toMatchObject({ role: "triage", sourceTaskId: srcTask });
    const shareRes = await human("POST", `/api/tasks/${srcTask}/shares`, {
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      includeWorkflow: true,
    });
    expect(shareRes.status).toBe(201);
    const shareToken = (await shareRes.json() as { token: string }).token;
    const shareView = await (await desk.app.request("http://localhost/api/share", {
      headers: { [SHARE_HEADER]: shareToken },
    })).json() as Record<string, unknown>;
    expect(shareView).not.toHaveProperty("timeoutTriage");

    // Triage self-timeout at 900s enters inbox directly and NEVER spawns a secondary triage!
    now = new Date("2026-12-25T01:15:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    expect(desk.store.runs.getStageRun(triageRunId)).toMatchObject({
      timeout_escalated_at: now.toISOString(),
      timeout_source: "stage",
      timeout_effective_seconds: 900,
    });
    expect(buildInbox(desk.store).some((item) => item.taskId === triageTaskId && item.reason === "stage_timeout")).toBe(true);
    expect(desk.store.timeoutTriage.getLatestBySourceRun(triageRunId)).toBeNull();

    // Per-run cap (MAX_TRIAGE_PER_RUN = 2): snooze & re-escalate twice -> 2nd triage runs, 3rd is skipped and falls back!
    // Close first triage so it doesn't hold global/run active slot
    await human("POST", `/api/tasks/${triageTaskId}/close`, { reason: "done 1", expectedRunId: triageRunId });
    // Snooze srcRun -> escalate #2 -> 2nd triage succeeds
    await human("POST", `/api/tasks/${srcTask}/stages/${srcRun.task_stage_id}/timeout/snooze`, { expectedRunId: srcRun.id, extendSeconds: 60 });
    now = new Date("2026-12-25T01:16:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    const triage2 = desk.store.timeoutTriage.getBySourceRunEscalation(srcRun.id, 2)!;
    expect(triage2.status).toBe("running");
    expect(desk.store.timeoutTriage.countDispatchedForRun(srcRun.id)).toBe(MAX_TRIAGE_PER_RUN);
    await human("POST", `/api/tasks/${triage2.triage_task_id}/close`, { reason: "done 2", expectedRunId: desk.store.tasks.getTask(triage2.triage_task_id!)!.current_run_id });

    // Snooze srcRun -> escalate #3 -> exceeds MAX_TRIAGE_PER_RUN -> skipped & falls back to inbox!
    await human("POST", `/api/tasks/${srcTask}/stages/${srcRun.task_stage_id}/timeout/snooze`, { expectedRunId: srcRun.id, extendSeconds: 60 });
    now = new Date("2026-12-25T01:17:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    expect(desk.store.timeoutTriage.getBySourceRunEscalation(srcRun.id, 3)).toMatchObject({
      status: "skipped",
      skip_reason: "run_triage_limit",
    });
    expect(buildInbox(desk.store).some((item) => item.taskId === srcTask && item.reason === "stage_timeout")).toBe(true);

    // Global concurrent cap (MAX_CONCURRENT_TRIAGE = 2): close any leftover running triage first
    for (const active of desk.store.timeoutTriage.listByStatus(["running", "launching"])) {
      if (active.triage_task_id) {
        const activeTask = desk.store.tasks.getTask(active.triage_task_id);
        if (activeTask && activeTask.status !== "closed") {
          await human("POST", `/api/tasks/${active.triage_task_id}/close`, { reason: "clear triage slot", expectedRunId: activeTask.current_run_id });
        }
      }
    }
    expect(MAX_CONCURRENT_TRIAGE).toBe(2);
    const p2 = (await (await human("POST", "/api/projects", {
      name: "Parallel stuck", defaultConnectionId: desk.store.connections.listConnections()[0]!.id, defaultCwd: "/repo", defaultModelCandidates: [{ provider: "codex/gpt" }],
    })).json() as { project: { id: string } }).project.id;
    const tIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = (await (await human("POST", "/api/tasks", { title: `Cap task ${i}`, projectId: p2 })).json() as { task: { id: string } }).task.id;
      await desk.engine.startWorkflow(id, actor);
      tIds.push(id);
    }
    now = new Date("2026-12-25T02:20:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    const statuses = tIds.map((id) => desk.store.timeoutTriage.getLatestBySourceRun(desk.store.tasks.getTask(id)!.current_run_id!)?.status);
    expect(statuses.filter((s) => s === "running")).toHaveLength(2);
    expect(statuses.filter((s) => s === "skipped")).toHaveLength(1);
    const skippedTaskId = tIds[statuses.indexOf("skipped")]!;
    expect(buildInbox(desk.store).some((item) => item.taskId === skippedTaskId && item.reason === "stage_timeout")).toBe(true);
    expect(session.agents.length).toBeGreaterThan(0);
  });

  it("AC-5: validates timeout settings across human REST, admin REST, MCP, optimistic lock 409, fine-grained permissions, and custom prompt fallback", async () => {
    let now = new Date("2026-12-25T00:00:00.000Z");
    const { desk, session, human, projectId } = await setupEnv({ now: () => now });

    // Defaults
    const initial = await (await human("GET", "/api/settings/timeout")).json();
    expect(initial).toEqual({
      defaultTimeoutSeconds: 3600,
      triageEnabled: true,
      triagePromptTemplate: "",
      version: 0,
      updatedAt: null,
    });

    // Validation 400
    for (const bad of [
      { version: -1 },
      { defaultTimeoutSeconds: STAGE_TIMEOUT_MIN_SECONDS - 1, version: 0 },
      { defaultTimeoutSeconds: STAGE_TIMEOUT_MAX_SECONDS + 1, version: 0 },
      { defaultTimeoutSeconds: 60.5, version: 0 },
      { defaultTimeoutSeconds: "60", version: 0 },
      { triageEnabled: "yes", version: 0 },
      { triagePromptTemplate: 123, version: 0 },
      { triagePromptTemplate: "a".repeat(20_001), version: 0 },
    ]) {
      const res = await human("PATCH", "/api/settings/timeout", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }

    // Human save + 409 conflict
    const saved1 = await human("PATCH", "/api/settings/timeout", {
      defaultTimeoutSeconds: 1800,
      triageEnabled: true,
      triagePromptTemplate: "Custom triage instructions only.",
      version: 0,
    });
    expect(saved1.status).toBe(200);
    expect(await saved1.json()).toMatchObject({
      defaultTimeoutSeconds: 1800,
      triageEnabled: true,
      triagePromptTemplate: "Custom triage instructions only.",
      version: 1,
    });
    expect((await human("PATCH", "/api/settings/timeout", { triageEnabled: false, version: 0 })).status).toBe(409);

    // Fine-grained client tokens: config:read vs config:write
    const readOnlyToken = (await (await human("POST", "/api/tokens", { name: "Reader", permissions: ["config:read"] })).json() as { secret: string }).secret;
    const writerToken = (await (await human("POST", "/api/tokens", { name: "Writer", permissions: ["config:read", "config:write"] })).json() as { secret: string }).secret;

    const roGet = await desk.app.request("http://localhost/api/agent/v1/settings/timeout", { headers: { authorization: `Bearer ${readOnlyToken}` } });
    expect(roGet.status).toBe(200);
    const roPatch = await desk.app.request("http://localhost/api/agent/v1/settings/timeout", {
      method: "PATCH",
      headers: { authorization: `Bearer ${readOnlyToken}`, "content-type": "application/json" },
      body: JSON.stringify({ triageEnabled: false, version: 1 }),
    });
    expect(roPatch.status).toBe(403);

    const wPatch = await desk.app.request("http://localhost/api/agent/v1/settings/timeout", {
      method: "PATCH",
      headers: { authorization: `Bearer ${writerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ defaultTimeoutSeconds: 2400, version: 1 }),
    });
    expect(wPatch.status).toBe(200);
    expect(await wPatch.json()).toMatchObject({ defaultTimeoutSeconds: 2400, version: 2 });

    // MCP schema & calls
    const toolsRes = await rpc(desk, writerToken, "tools/list", {});
    const updateTool = toolsRes.body.result?.tools?.find((tool) => tool.name === "update_timeout_settings");
    expect(updateTool).toBeTruthy();
    expect(JSON.stringify(updateTool?.inputSchema)).not.toMatch(/anyOf|oneOf/);
    expect(/[\u3400-\u9fff]/.test(JSON.stringify(updateTool))).toBe(false);

    const mcpRead = await rpc(desk, writerToken, "tools/call", { name: "get_timeout_settings", arguments: {} });
    expect(JSON.parse(mcpRead.body.result!.content![0]!.text!)).toMatchObject({ defaultTimeoutSeconds: 2400, version: 2 });

    // Stage token forbidden (403 REST + hidden/forbidden MCP)
    const taskId = (await (await human("POST", "/api/tasks", { title: "Prompt test", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(taskId, { kind: "human", name: "Owner" });
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, runId);
    expect((await desk.app.request("http://localhost/api/agent/v1/settings/timeout", { headers: { authorization: `Bearer ${runToken}` } })).status).toBe(403);
    const runTools = await rpc(desk, runToken, "tools/list", {});
    expect(runTools.body.result?.tools?.map((t) => t.name)).not.toContain("get_timeout_settings");
    expect(runTools.body.result?.tools?.map((t) => t.name)).not.toContain("update_timeout_settings");

    // Custom prompt used when set; clearing reverts to BUILTIN_TIMEOUT_TRIAGE_PROMPT
    now = new Date("2026-12-25T00:40:00.000Z"); // 2400s
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    const customCreate = session.creates.at(-1)!;
    expect(customCreate.options.prompt).toContain("Custom triage instructions only.");
    expect(customCreate.options.prompt).toContain("<untrusted-diagnostic-snapshot>");

    // Clear prompt via MCP and verify fallback to BUILTIN_TIMEOUT_TRIAGE_PROMPT
    const clearRes = await rpc(desk, writerToken, "tools/call", {
      name: "update_timeout_settings",
      arguments: { triagePromptTemplate: "", version: 2 },
    });
    expect(clearRes.body.result?.isError).not.toBe(true);
    const task2 = (await (await human("POST", "/api/tasks", { title: "Builtin prompt test", projectId })).json() as { task: { id: string } }).task.id;
    await desk.engine.startWorkflow(task2, { kind: "human", name: "Owner" });
    now = new Date("2026-12-25T01:25:00.000Z");
    await desk.engine.processDueTimers(now);
    await desk.timeoutTriage.processPending();
    const builtinCreate = session.creates.at(-1)!;
    expect(builtinCreate.options.prompt).toContain(BUILTIN_TIMEOUT_TRIAGE_PROMPT);
  });
});
