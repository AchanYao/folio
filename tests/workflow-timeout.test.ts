import { afterEach, expect, it, vi } from "vitest";
import { buildInbox } from "../server/domain/inbox.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";
import { onFolioEvent } from "../server/events/bus.js";
import { authed, boot, catalogConnectionFor, cleanup, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Awaited<ReturnType<typeof boot>>[] = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

async function setup(options: { maxConcurrency?: number; nextStage?: boolean; now?: () => Date } = {}) {
  const desk = await boot({ now: options.now });
  opened.push(desk);
  const { app, store, session, bridge, engine } = desk;
  session.holdWaits = true;
  const auth = await login(app, desk.passphrase);
  const connectionId = catalogConnectionFor(store);
  await bridge.watch(connectionId);
  const request = (path: string, method: string, body?: unknown) => app.request(`http://localhost/api${path}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const { project } = await (await request("/projects", "POST", { name: "Timeout", defaultConnectionId: connectionId, defaultCwd: "/repo" })).json();
  if ((options.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(store, project.id, options.maxConcurrency!);
  const { template } = await (await request("/templates", "POST", { name: "Timeout", catalogConnectionId: connectionId,
    stages: [{ name: "Execution", kind: "agent", modelCandidates: [{ provider: "codex/gpt" }, { provider: "omp/gpt" }], timeoutSeconds: 60 },
      ...(options.nextStage ? [{ name: "Review", kind: "agent", provider: "codex/gpt", timeoutSeconds: 60 }] : [])] })).json();
  const { task } = await (await request("/tasks", "POST", { title: "Long run", projectId: project.id, templateId: template.id })).json();
  const taskId: string = task.id;
  const human = { kind: "human", name: "Owner" } as const;
  await engine.startWorkflow(taskId, human);
  const run = store.runs.getStageRun(store.tasks.getTask(taskId)!.current_run_id!)!;
  const deadline = new Date(Date.parse(run.started_at) + 60_000);
  const agentToken = session.creates[0]!.options.env!.FOLIO_TOKEN!;
  return { ...desk, request, taskId, run, deadline, agentToken, human, projectId: project.id as string, templateId: template.id as string };
}

it("raises once at the deadline, survives a new engine, and leaves the original bearer able to deliver", async () => {
  const { app, taskId, run, deadline, agentToken, store, engine, bridge, session } = await setup();
  const events: unknown[] = [];
  const off = onFolioEvent((event) => { if (event.type === "stage.timeout_escalated") events.push(event); });
  try {
    await engine.processDueTimers(new Date(deadline.getTime() - 1));
    expect(buildInbox(store)).toEqual([]);
    await engine.processDueTimers(deadline);
    expect(store.runs.getStageRun(run.id)).toMatchObject({ status: "running", timeout_escalated_at: deadline.toISOString(), timeout_escalation_count: 1 });
    expect(store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", current_run_id: run.id });
    expect(buildInbox(store)).toMatchObject([{ taskId, reason: "stage_timeout",
      waitingSince: deadline.toISOString(), waitingActor: { kind: "stage_agent", label: run.paseo_agent_title ?? "Execution" } }]);
    const restarted = new WorkflowEngine(store, bridge, "http://localhost");
    try { await restarted.processDueTimers(deadline); } finally { await restarted.close(); }
    expect(events).toHaveLength(1);
    expect(store.collaboration.listActivity(taskId).filter(({ kind }) => kind === "stage_timeout_escalated")).toHaveLength(1);
    expect(session.creates).toHaveLength(1);
    expect(session.sends).toEqual([]);
    expect(session.permissionCalls).toBe(0);
    const response = await app.request(`http://localhost/api/agent/v1/tasks/${taskId}/deliver`, {
      method: "POST", headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ summary: "Completed the work." }),
    });
    expect(response.status).toBe(200);
    expect(store.runs.getStageRun(run.id)).toMatchObject({ status: "delivered", timeout_escalated_at: null, timeout_escalation_count: 1 });
    expect(buildInbox(store)).toEqual([]);
  } finally { off(); }
});

it.each(["disconnect", "blocked", "permission"])("does not mislabel %s as running too long", async (blocker) => {
  const { engine, run, deadline, store, taskId, session } = await setup();
  if (blocker === "disconnect") store.runs.updateStageRun(run.id, { paseo_unreachable_at: run.started_at, updated_at: run.updated_at });
  else if (blocker === "blocked") store.tasks.updateTask(taskId, { workflow_state: "blocked", updated_at: run.updated_at });
  else {
    session.agents[0]!.pendingPermissions = [{ id: "approval", kind: "other", name: "approval", title: null, description: null }];
    session.emitAgents();
  }
  await engine.processDueTimers(deadline);
  expect(store.runs.getStageRun(run.id)).toMatchObject({ timeout_escalated_at: null, timeout_escalation_count: 0 });
  expect(buildInbox(store)).toMatchObject([{ taskId, reason: blocker === "disconnect" ? "paseo_unreachable" : "permission" }]);
});

it.each([false, true])("keeps the snooze until its deadline (same-run quota respawn: %s)", async (respawn) => {
  const { taskId, run, deadline, store, bridge, engine, session, human } = await setup();
  await engine.processDueTimers(deadline);
  const snoozedAt = new Date(deadline.getTime() + 10_000);
  const clocked = new WorkflowEngine(store, bridge, "http://localhost", undefined, { now: () => snoozedAt });
  try {
    await clocked.snoozeTimeout(taskId, run.task_stage_id, human, { expectedRunId: run.id });
    const until = new Date(snoozedAt.getTime() + 60_000);
    expect(store.runs.getStageRun(run.id)).toMatchObject({ status: "running", timeout_escalated_at: null, timeout_snoozed_until: until.toISOString() });
    expect(store.collaboration.listActivity(taskId).map(({ kind }) => kind)).toContain("stage_timeout_snoozed");
    expect(session.creates).toHaveLength(1);
    if (respawn) {
      session.releaseWait({ status: "error", error: "429 quota exceeded", lastMessage: null });
      await vi.waitFor(() => expect(store.runs.getStageRun(run.id)).toMatchObject({ status: "running", candidate_index: 1 }));
      expect(store.tasks.getTask(taskId)?.current_run_id).toBe(run.id);
      expect(store.runs.getStageRun(run.id)?.timeout_snoozed_until).toBe(until.toISOString());
    }
    await clocked.processDueTimers(new Date(until.getTime() - 1));
    expect(buildInbox(store)).toEqual([]);
    await clocked.processDueTimers(until);
    expect(buildInbox(store)).toMatchObject([{ taskId, reason: "stage_timeout", timeout: { runId: run.id, escalatedAt: until.toISOString() } }]);
    expect(store.runs.getStageRun(run.id)).toMatchObject({ timeout_escalation_count: 2, timeout_snoozed_until: null });
    expect(session.creates).toHaveLength(respawn ? 2 : 1);
  } finally { await clocked.close(); }
});

it("defers to a later outage without removing the persisted reminder", async () => {
  const { taskId, run, deadline, store, engine } = await setup();
  await engine.processDueTimers(deadline);
  store.runs.updateStageRun(run.id, { paseo_unreachable_at: deadline.toISOString(), updated_at: deadline.toISOString() });
  expect(buildInbox(store)).toMatchObject([{ taskId, reason: "paseo_unreachable" }]);
  expect(store.runs.getStageRun(run.id)?.timeout_escalated_at).toBe(deadline.toISOString());
});

it("does not charge time spent queuing the next stage against its runtime limit", async () => {
  const { taskId, run, store, engine, session, human, request, projectId, templateId } = await setup({ maxConcurrency: 1, nextStage: true });
  session.releaseWait({ status: "idle", error: null, lastMessage: null });
  await vi.waitFor(() => expect(store.tasks.getTask(taskId)?.workflow_state).toBe("awaiting_delivery"));
  const { task: occupying } = await (await request("/tasks", "POST", { projectId, templateId, title: "Slot occupant" })).json();
  await engine.startWorkflow(occupying.id, human);
  const occupyingRunId = store.tasks.getTask(occupying.id)!.current_run_id!;
  await engine.deliverStage(taskId, run.id, { kind: "agent", name: "Execution", stageRunId: run.id }, { summary: "ready for review" });
  expect(store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_slot");
  const nextId = store.tasks.getTask(taskId)!.current_run_id!;
  const queueEnteredAt = new Date(Date.now() - 120_000).toISOString();
  store.db.prepare("UPDATE stage_runs SET started_at = ? WHERE id = ?").run(queueEnteredAt, nextId);
  await engine.closeTask(occupying.id, human, { reason: "free the fixture slot", expectedRunId: occupyingRunId });
  await vi.waitFor(() => expect(store.runs.getStageRun(nextId)?.status).toBe("running"));
  const started = store.runs.getStageRun(nextId)!;
  await engine.processDueTimers();
  expect(store.runs.getStageRun(nextId)?.timeout_escalated_at).toBeNull();
  await engine.processDueTimers(new Date(Date.parse(started.started_at) + 60_000));
  expect(store.runs.getStageRun(nextId)?.timeout_escalated_at).toBeTruthy();
});

it("starts the timeout clock only when the first create is confirmed", async () => {
  let now = new Date("2026-12-01T08:00:00Z");
  const f = await setup({ now: () => now });
  const { task } = await (await f.request("/tasks", "POST", { projectId: f.projectId, templateId: f.templateId, title: "Slow create" })).json();
  const create = Promise.withResolvers<void>();
  f.session.createGate = create.promise;
  const start = f.engine.startWorkflow(task.id, f.human);
  try {
    await expect.poll(() => f.store.tasks.getTask(task.id)?.current_run_id).toBeTruthy();
    const runId = f.store.tasks.getTask(task.id)!.current_run_id!;
    now = new Date("2026-12-01T08:01:01Z");
    await f.engine.processDueTimers();
    expect(f.store.runs.getStageRun(runId)).toMatchObject({ status: "starting", timeout_escalated_at: null });
    create.resolve();
    await start;
    await f.engine.processDueTimers();
    expect(f.store.runs.getStageRun(runId)).toMatchObject({ status: "running", timeout_escalated_at: null });
    await f.engine.processDueTimers(new Date("2026-12-01T08:02:00.999Z"));
    expect(f.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeNull();
    await f.engine.processDueTimers(new Date("2026-12-01T08:02:01Z"));
    expect(f.store.runs.getStageRun(runId)?.timeout_escalated_at).toBe("2026-12-01T08:02:01.000Z");
  } finally { create.resolve(); await start; }
});
