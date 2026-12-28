import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { getRequestListener } from "@hono/node-server";
import { afterEach, expect, it, vi } from "vitest";
import { CreationWorkspace } from "../server/domain/workflow/creation-workspace.js";
import type { Scheduling } from "../server/domain/workflow/scheduling.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, catalogConnectionFor, cleanup, FakeSession, fixturePassphrase, login, setProjectConcurrencyPool } from "./helpers.js";

const opened: Array<{ root: string; desk: OpenedFolio }> = [];
const model = { provider: "omp/test", modeId: null, thinkingOptionId: null };
const agentStage = { name: "Work", kind: "agent", modelCandidates: [model], isolateWorkspace: false };
const connectionPassword = `test-host-${"not-for-output"}`;
type ParentFixture = { desk: OpenedFolio; parentId: string; token: string };
type Transport = "mcp" | "rest";

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { root, desk } of opened.splice(0)) {
    try { await desk.close(); } finally { await cleanup(root); }
  }
});

function reopen(root: string, session: FakeSession, opener = () => session) {
  session.holdWaits = true;
  session.serverId = "srv_children";
  return openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk"), FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener, waitTimeoutMs: 30, timerPollMs: 0 },
  );
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "folio-spawn-children-"));
  const session = new FakeSession();
  const desk = reopen(root, session);
  const fixture = { root, desk };
  opened.push(fixture);
  const auth = await login(desk.app, fixturePassphrase(desk.store));
  const human = (method: string, url: string, body?: unknown) => desk.app.request(`http://localhost${url}`, authed(auth, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const connection = await human("POST", "/api/connections", { name: "Host", url: "ws://127.0.0.1:6767/ws", password: connectionPassword });
  expect(connection.status).toBe(201);
  const { connection: { id: connectionId } } = await connection.json();
  expect((await human("POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const template = async (name: string, stages: Record<string, unknown>[]) => {
    const res = await human("POST", "/api/templates", { name, catalogConnectionId: catalogConnectionFor(desk.store), reuseStageAgent: false, stages });
    expect(res.status).toBe(201);
    return (await res.json()).template.id as string;
  };
  const childTemplate = await template("Child workflow", [agentStage]);
  const parentTemplate = await template("Parent workflow", [
    { ...agentStage, name: "Delegate", allowAgentSpawnTasks: true },
    { name: "Merge", kind: "human_only" },
  ]);
  const project = await human("POST", "/api/projects", {
    name: "Project", defaultConnectionId: connectionId, defaultCwd: "/work/app", defaultTemplateId: childTemplate,
  });
  expect(project.status).toBe(201);
  const projectId = (await project.json()).project.id as string;
  const task = async (title: string, templateId = childTemplate) => {
    const res = await human("POST", "/api/tasks", { projectId, title, templateId });
    expect(res.status).toBe(201);
    return (await res.json()).task.id as string;
  };
  const parentId = await task("Parent", parentTemplate);
  expect((await human("POST", `/api/tasks/${parentId}/start`, {})).status).toBe(200);
  await desk.bridge.drain();
  const parentRun = desk.store.tasks.getTask(parentId)!.current_run_id!;
  const token = bindRunToken(desk.store, parentRun);
  return { fixture, desk, root, session, human, task, template, childTemplate, connectionId, projectId, parentId, parentRun, token };
}

function agentPost(desk: OpenedFolio, token: string, url: string, body: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost/api/agent/v1${url}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

function request(fx: ParentFixture, body: unknown, transport: Transport) {
  return transport === "mcp" ? agentPost(fx.desk, fx.token, "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spawn_child_tasks", arguments: body },
  }) : agentPost(fx.desk, fx.token, `/tasks/${fx.parentId}/child-tasks`, body);
}

async function readIds(res: Response, transport: Transport) {
  expect(res.status).toBe(transport === "mcp" ? 200 : 201);
  const body = await res.json();
  const receipt = transport === "mcp" ? JSON.parse(body.result.content[0].text) : body;
  expect(receipt).toEqual({ taskIds: expect.any(Array) });
  return receipt.taskIds as string[];
}

function children(count: number) {
  return Array.from({ length: count }, (_, index) => ({ title: `Child ${index + 1}`, waitForCompletion: false }));
}

it.each([["mcp", 1], ["mcp", 5], ["mcp", 20], ["rest", 4]] as const)("returns a %s receipt for %i children while createAgent is gated", async (transport, count) => {
  const fx = await setup();
  const gate = Promise.withResolvers<void>();
  fx.session.createGate = gate.promise;
  const tasks = children(count);
  const pending = request(fx, { tasks }, transport);
  let ids: string[];
  try {
    const receipt = await Promise.race([pending, setImmediate("waiting for remote")]);
    expect(receipt).toBeInstanceOf(Response);
    ids = await readIds(receipt as Response, transport);
    expect(ids.map((id) => fx.desk.store.tasks.getTask(id)?.title)).toEqual(tasks.map(({ title }) => title));
    for (const id of ids) {
      const child = fx.desk.store.tasks.getTask(id)!;
      const run = fx.desk.store.runs.getStageRun(child.current_run_id!)!;
      expect(child).toMatchObject({ worktree_frozen: 1, workflow_state: "running" });
      expect(run).toMatchObject({ status: "starting", paseo_agent_id: null });
      expect(fx.desk.engine.isRunLaunching(run.id)).toBe(true);
      expect(fx.desk.store.auth.activeRunTokens(run.id)).toHaveLength(1);
    }
    const first = fx.desk.store.tasks.getTask(ids[0]!)!;
    const reject = await fx.human("POST", `/api/tasks/${first.id}/stages/${first.current_stage_id}/reject`, {
      reason: "Already being started", expectedRunId: first.current_run_id,
    });
    expect(reject.status).toBe(409);
    expect((await reject.json()).error.code).toBe("already_starting");
    if (count === 1) {
      const wait = await fx.human("POST", `/api/tasks/${first.id}/stage-wait`, {
        expectedRunId: first.current_run_id,
        conditions: [{ targetTaskId: fx.parentId, eventType: "task.done" }],
      });
      expect(wait.status).toBe(409);
      expect((await wait.json()).error.code).toBe("already_starting");
    }
    expect(fx.session.creates).toHaveLength(1);
    if (count === 20) {
      const excess = await request(fx, { autoStart: false, tasks: children(1) }, "rest");
      expect(excess.status).toBe(400);
      expect((await excess.json()).error.code).toBe("child_task_limit");
      expect(fx.desk.store.runs.countRunChildren(fx.parentRun)).toBe(20);
    }
  } finally {
    gate.resolve();
    await pending;
  }
  await fx.desk.bridge.drain();
  expect(fx.session.creates.map(({ options }) => options.env?.FOLIO_TASK_ID)).toEqual([fx.parentId, ...ids]);
});

function effects(fx: ParentFixture & { projectId: string; parentRun: string; session: FakeSession }) {
  return {
    tasks: fx.desk.store.tasks.listTasks({ projectId: fx.projectId }),
    links: fx.desk.store.tasks.listTaskLinks(fx.parentId),
    children: fx.desk.store.runs.countRunChildren(fx.parentRun),
    comments: fx.desk.store.collaboration.listComments(fx.parentId),
    activity: fx.desk.store.collaboration.listActivity(fx.parentId),
    events: fx.desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 200 }).events,
    runs: fx.desk.store.runs.listStageRunsByStatus(["starting", "running", "waiting_human", "waiting_timer"]),
    tokens: fx.desk.store.db.prepare("SELECT COUNT(*) AS count FROM run_tokens").get(),
    creates: fx.session.creates.map(({ agentId }) => agentId),
  };
}

it("isolates refused, offline and unknown creates while allowing a healthy queued sibling to advance", async () => {
  const fx = await setup();
  setProjectConcurrencyPool(fx.desk.store, fx.projectId, 4);
  const offline = await fx.human("POST", "/api/connections", { name: "Offline", url: "ws://127.0.0.1:6768/ws" });
  expect(offline.status).toBe(201);
  const { connection: { id: offlineConnection } } = await offline.json();
  const offlineTemplate = await fx.template("Offline workflow", [{ ...agentStage, connectionId: offlineConnection }]);
  const gate = Promise.withResolvers<void>();
  const original = fx.session.createAgent.bind(fx.session);
  const attempts: string[] = [];
  let refusedId: string;
  let offlineId: string;
  let unknownId: string;
  let healthyId: string;
  vi.spyOn(fx.session, "createAgent").mockImplementation(async (options) => {
    const id = options.env!.FOLIO_TASK_ID!;
    attempts.push(id);
    await gate.promise;
    if (id === refusedId) throw Object.assign(new Error(`Refused ${connectionPassword}`), { name: "DaemonRpcError" });
    if (id === unknownId) throw Object.assign(new Error(`Connection lost ${connectionPassword}`), { outcome: "unknown" });
    return original(options);
  });
  const tasks = children(4).map((child, index) => index === 1 ? { ...child, templateId: offlineTemplate } : child);
  const pending = request(fx, { tasks }, "rest");
  const run = (id: string) => fx.desk.store.runs.getStageRun(fx.desk.store.tasks.getTask(id)!.current_run_id!)!;
  try {
    const receipt = await Promise.race([pending, setImmediate("waiting for remote")]);
    expect(receipt).toBeInstanceOf(Response);
    const ids = await readIds(receipt as Response, "rest");
    [refusedId, offlineId, unknownId, healthyId] = [ids[0]!, ids[1]!, ids[2]!, ids[3]!];
    expect(fx.desk.store.tasks.getTask(healthyId)?.workflow_state).toBe("waiting_slot");
    expect(run(offlineId)).toMatchObject({ status: "starting", spawn_nonce: null, paseo_unreachable_at: expect.any(String) });
    expect(fx.desk.store.auth.activeRunTokens(run(offlineId).id)).toHaveLength(1);
  } finally {
    gate.resolve();
    await pending;
  }
  await fx.desk.bridge.drain();
  expect(fx.desk.store.tasks.getTask(refusedId)?.workflow_state).toBe("failed");
  expect(run(refusedId)).toMatchObject({ status: "error", error: expect.stringContaining("Refused [REDACTED]"), paseo_unreachable_at: null });
  expect(run(unknownId)).toMatchObject({ status: "starting", spawn_nonce: expect.any(String), paseo_unreachable_at: expect.any(String) });
  expect(run(unknownId).paseo_unreachable_reason).toContain("[REDACTED]");
  expect(fx.desk.store.auth.activeRunTokens(run(unknownId).id)).toHaveLength(1);
  expect(run(healthyId)).toMatchObject({ status: "running", paseo_agent_id: expect.any(String) });
  expect(attempts).toEqual([refusedId, unknownId, healthyId]);

  const activity = fx.desk.store.collaboration.listActivity(refusedId);
  expect(activity).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "stage_failed", body: expect.stringContaining("[REDACTED]") })]));
  const { items } = await (await fx.human("GET", "/api/inbox")).json();
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ taskId: refusedId, reason: "workflow_failed" }),
    expect.objectContaining({ taskId: offlineId, reason: "paseo_unreachable" }),
    expect.objectContaining({ taskId: unknownId, reason: "paseo_unreachable" }),
  ]));
  expect(JSON.stringify([activity, items, run(refusedId).error, run(unknownId).paseo_unreachable_reason])).not.toContain(connectionPassword);
  await fx.desk.bridge.watch(offlineConnection);
  await fx.desk.engine.reconcileAfterConnect();
  await fx.desk.bridge.drain();
  expect(run(offlineId)).toMatchObject({ status: "running", paseo_agent_id: expect.any(String), paseo_unreachable_at: null });
  expect(attempts).toEqual([refusedId, unknownId, healthyId, offlineId]);
});

it("rolls back the whole batch when the third child's first-stage pool is invalid", async () => {
  const fx = await setup();
  const invalid = await fx.template("Invalid pool", [agentStage]);
  // Simulate a persisted reference to a pool no longer present; template writes reject it.
  fx.desk.store.db.prepare("UPDATE workflow_stages SET resource_claims_json = ? WHERE template_id = ?")
    .run(JSON.stringify([{ poolId: "pool_missing", cost: 1 }]), invalid);
  const before = effects(fx);
  const seen: string[] = [];
  const unsubscribe = fx.desk.store.onTaskChange((ids) => { seen.push(...ids); });
  try {
    const tasks = children(3).map((child, index) => ({ ...child, waitForCompletion: true, ...(index === 2 ? { templateId: invalid } : {}) }));
    const res = await request(fx, { tasks }, "rest");
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("resource_pool_missing");
    expect(effects(fx)).toEqual(before);
    expect(seen).toEqual([]);
  } finally {
    unsubscribe();
  }
});

it("queues behind an existing waiter and advances children in receipt order as slots open", async () => {
  const fx = await setup();
  setProjectConcurrencyPool(fx.desk.store, fx.projectId, 1);
  const existing = await fx.task("Already queued");
  expect((await fx.human("POST", `/api/tasks/${existing}/start`, {})).status).toBe(200);
  const ids = await readIds(await request(fx, { tasks: children(3) }, "rest"), "rest");
  const queued = [existing, ...ids];
  const rows = queued.map((id) => fx.desk.store.tasks.getTask(id)!);
  const firstSeq = rows[0]!.slot_wait_seq!;
  expect(rows.map(({ workflow_state, current_run_id, slot_wait_seq }) => [workflow_state, current_run_id, slot_wait_seq])).toEqual(
    queued.map((_, index) => ["waiting_slot", null, firstSeq + index]),
  );
  let holder = fx.parentId;
  for (const id of queued) {
    const expectedRunId = fx.desk.store.tasks.getTask(holder)!.current_run_id;
    expect((await fx.human("POST", `/api/tasks/${holder}/close`, { reason: "Release slot", expectedRunId })).status).toBe(200);
    await fx.desk.bridge.drain();
    expect(fx.session.creates.at(-1)?.options.env?.FOLIO_TASK_ID).toBe(id);
    holder = id;
  }
  expect(fx.session.creates.map(({ options }) => options.env?.FOLIO_TASK_ID)).toEqual([fx.parentId, ...queued]);
});

it("returns the receipt while workspace placement is still preparing, before any child creation is sent", async () => {
  const fx = await setup();
  const gate = Promise.withResolvers<void>();
  const resolve = CreationWorkspace.prototype.resolveSharedWorkspace;
  const preparing = vi.spyOn(CreationWorkspace.prototype, "resolveSharedWorkspace").mockImplementationOnce(async function (this: CreationWorkspace, ...args) {
    await gate.promise;
    return resolve.apply(this, args);
  });
  const pending = request(fx, { tasks: children(1) }, "mcp");
  let id: string;
  try {
    const receipt = await Promise.race([pending, setImmediate("waiting for workspace")]);
    expect(receipt).toBeInstanceOf(Response);
    id = (await readIds(receipt as Response, "mcp"))[0]!;
    expect(preparing).toHaveBeenCalledOnce();
    expect(fx.desk.store.runs.listStageRuns(id)).toEqual([expect.objectContaining({ status: "starting", spawn_nonce: null })]);
    expect(fx.session.creates).toHaveLength(1);
  } finally {
    gate.resolve();
    await pending;
  }
  await fx.desk.bridge.drain();
  expect(fx.session.creates.at(-1)?.options.env?.FOLIO_TASK_ID).toBe(id);
});

it.each(["none", "held", "due"] as const)("flushes ready work without waiting on Paseo (delay: %s)", async (delivery) => {
  const fx = await setup();
  const upstream = await fx.task("External trigger");
  const park = async (name: string, templateId?: string) => {
    const id = await fx.task(name, templateId);
    expect((await fx.human("POST", `/api/tasks/${id}/start`, {})).status).toBe(200);
    await fx.desk.bridge.drain();
    const runId = fx.desk.store.tasks.getTask(id)!.current_run_id!;
    expect((await agentPost(fx.desk, bindRunToken(fx.desk.store, runId), `/tasks/${id}/stage-wait`, {
      conditions: [{ targetTaskId: upstream, eventType: "task.done" }],
    })).status).toBe(200);
    return { id, runId };
  };
  const waiter = await park("Waiting for trigger");
  const humanTemplate = await fx.template("Human first", [{ name: "Human", kind: "human_only" }]);
  const timerTemplate = await fx.template("Timer first", [{ name: "Timer", kind: "delay", delaySeconds: 3600 }]);
  const tasks = [
    { title: "Needs confirmation", templateId: humanTemplate, waitForCompletion: false },
    { title: "Not yet due", templateId: timerTemplate, waitForCompletion: false },
  ];
  const delay = Promise.withResolvers<void>();
  let offlineWaiter: string | null = null;
  if (delivery !== "none") {
    const offline = await fx.human("POST", "/api/connections", { name: "Offline", url: "ws://127.0.0.1:6768/ws" });
    expect(offline.status).toBe(201);
    const { connection: { id: connectionId } } = await offline.json();
    offlineWaiter = (await park("Waiter on offline host", await fx.template("Offline workflow", [{ ...agentStage, connectionId }]))).id;
    const immediate = await fx.template("Due now", [{ name: "Due", kind: "delay", waitUntil: "2020-01-01T00:00:00Z", autoAdvance: true }]);
    tasks.unshift({ title: "Due now", templateId: immediate, waitForCompletion: false });
    if (delivery === "held") {
      const deliver = fx.desk.engine.deliverStage.bind(fx.desk.engine);
      vi.spyOn(fx.desk.engine, "deliverStage").mockImplementationOnce(async (...args) => {
        await delay.promise;
        return deliver(...args);
      });
    }
  }
  // Commit the upstream event without running its normal follow-up, leaving it for the spawn tail.
  const at = new Date().toISOString();
  fx.desk.store.tasks.updateTask(upstream, { status: "done", completed_at: at, updated_at: at });
  const remote = Promise.withResolvers<void>();
  fx.session.createGate = remote.promise;
  const pending = request(fx, { tasks }, "rest");
  let ids: string[];
  try {
    const receipt = await Promise.race([pending, setImmediate("waiting for tail wake")]);
    expect(receipt).toBeInstanceOf(Response);
    ids = await readIds(receipt as Response, "rest");
    expect(ids.slice(-2).map((id) => fx.desk.store.tasks.getTask(id)?.workflow_state)).toEqual(["waiting_human", "waiting_timer"]);
    const waiting = fx.desk.store.tasks.getTask(waiter.id)!;
    if (delivery === "held") {
      expect(waiting.workflow_state).toBe("waiting_slot");
      expect(fx.desk.store.tasks.getTask(ids[0]!)?.workflow_state).toBe("waiting_timer");
      delay.resolve();
    }
    if (delivery !== "none") {
      await setImmediate();
      expect(fx.desk.store.tasks.getTask(ids[0]!)?.workflow_state).toBe("completed");
    }
    const resumed = fx.desk.store.tasks.getTask(waiter.id)!;
    expect(resumed.workflow_state).toBe("running");
    expect(resumed.current_run_id).not.toBe(waiter.runId);
    expect(fx.desk.engine.isRunLaunching(resumed.current_run_id!)).toBe(true);
    if (offlineWaiter) {
      const task = fx.desk.store.tasks.getTask(offlineWaiter)!;
      expect(task.workflow_state).toBe("blocked");
      expect(fx.desk.store.runs.getStageRun(task.current_run_id!)).toMatchObject({
        status: "starting", spawn_nonce: null, paseo_unreachable_at: expect.any(String),
      });
    }
  } finally {
    delay.resolve();
    remote.resolve();
    await pending;
  }
  await fx.desk.bridge.drain();
  expect(fx.session.creates.filter(({ options }) => options.env?.FOLIO_TASK_ID === waiter.id)).toHaveLength(2);
});

it.each([false, true])("accounts for capacity on the reserved offline run after an immediate timer (pool full: %s)", async (poolFull) => {
  const fx = await setup();
  if (poolFull) setProjectConcurrencyPool(fx.desk.store, fx.projectId, 1);
  const connection = await fx.human("POST", "/api/connections", { name: "Offline", url: "ws://127.0.0.1:6768/ws" });
  expect(connection.status).toBe(201);
  const { connection: { id: connectionId } } = await connection.json();
  const templateId = await fx.template("Immediate timer and offline execution", [
    { name: "Due", kind: "delay", waitUntil: "2020-01-01T00:00:00Z" },
    { ...agentStage, connectionId },
  ]);
  const ids = await readIds(await request(fx, { tasks: [{ title: "Timer child", templateId, waitForCompletion: false }] }, "rest"), "rest");
  await fx.desk.bridge.drain();
  const child = fx.desk.store.tasks.getTask(ids[0]!)!;
  const run = fx.desk.store.runs.getStageRun(child.current_run_id!)!;
  expect(child).toMatchObject(poolFull ? { workflow_state: "waiting_slot", slot_wait_seq: expect.any(Number) } : { workflow_state: "blocked", slot_wait_seq: null });
  expect(run).toMatchObject({ kind: "agent", status: "starting", spawn_nonce: null, paseo_unreachable_at: poolFull ? null : expect.any(String) });
  expect(fx.desk.store.auth.activeRunTokens(run.id)).toHaveLength(poolFull ? 0 : 1);
  expect(fx.session.creates).toHaveLength(1);
});

it("rolls back in-memory deferred admission without disturbing an overlapping wait batch", async () => {
  const fx = await setup();
  const invalid = await fx.template("Invalid pool", [agentStage]);
  fx.desk.store.db.prepare("UPDATE workflow_stages SET resource_claims_json = ? WHERE template_id = ?")
    .run(JSON.stringify([{ poolId: "pool_missing", cost: 1 }]), invalid);
  // Inspect the scheduler's process-local state directly: persisted rows alone cannot detect this leak.
  const engine = fx.desk.engine as unknown as { flows: { scheduling: Scheduling } };
  const scheduling = engine.flows.scheduling;
  const state = scheduling as unknown as { deferredDrain: boolean; pendingWaitActivities: Set<string> };
  const gate = Promise.withResolvers<void>();
  const collecting = Promise.withResolvers<void>();
  const wake = scheduling.wake.bind(scheduling);
  vi.spyOn(scheduling, "wake").mockImplementationOnce(async (...args) => {
    collecting.resolve();
    await gate.promise;
    await wake(...args);
  });
  const batch = fx.desk.engine.wakeTasks([fx.parentId, await fx.task("Overlap")], { deferRemote: true });
  await collecting.promise;
  try {
    const tasks = children(3).map((child, index) => ({ ...child, ...(index === 2 ? { templateId: invalid } : {}) }));
    const reject = async (existing: string[]) => {
      const before = effects(fx);
      const res = await request(fx, { tasks }, "rest");
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe("resource_pool_missing");
      expect(effects(fx)).toEqual(before);
      expect(state.deferredDrain).toBe(existing.length > 0);
      expect([...state.pendingWaitActivities]).toEqual(existing);
    };
    await reject([]);
    const unrelated = await fx.task("Valid overlapping request");
    expect((await fx.human("POST", `/api/tasks/${unrelated}/start`, {})).status).toBe(200);
    await reject([unrelated]);
  } finally {
    gate.resolve();
    await batch;
  }
});

it.each([false, true])("survives a real HTTP disconnect at commit (stop before first send: %s)", async (stopAtCommit) => {
  const fx = await setup();
  const manual = { autoStart: false, tasks: children(2) };
  const manualIds = [
    ...await readIds(await request(fx, manual, "rest"), "rest"),
    ...await readIds(await request(fx, manual, "rest"), "rest"),
  ];
  expect(new Set(manualIds).size).toBe(4); // Independent requests with identical content are not deduplicated.
  const controller = new AbortController();
  let autoIds: string[] = [];
  const unsubscribe = fx.desk.store.onCommit(({ events }) => {
    if (autoIds.length > 0) return;
    autoIds = events.filter(({ type }) => type === "stage.entered").map(({ taskId }) => taskId);
    if (autoIds.length === 0) return;
    if (stopAtCommit) void fx.desk.engine.close(); // Sets stopped before yielding, after COMMIT and before Phase 2.
    controller.abort();
  });
  const handlerFinished = Promise.withResolvers<void>();
  const server = createServer(getRequestListener(async (...args) => {
    try { return await fx.desk.app.fetch(...args); } finally { handlerFinished.resolve(); }
  }));
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Test server has no TCP address");
    const pending = fetch(`http://127.0.0.1:${addr.port}/api/agent/v1/tasks/${fx.parentId}/child-tasks`, {
      method: "POST", headers: { authorization: `Bearer ${fx.token}`, "content-type": "application/json" },
      body: JSON.stringify({ tasks: children(3) }), signal: controller.signal,
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await handlerFinished.promise;
  } finally {
    unsubscribe();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  expect(autoIds).toHaveLength(3);
  expect(fx.desk.store.collaboration.listComments(fx.parentId).some(({ body }) => autoIds.every((id) => body.includes(id)))).toBe(true);
  await fx.desk.bridge.drain();
  const before = autoIds.map((id) => fx.desk.store.runs.listStageRuns(id)[0]!);
  if (stopAtCommit) {
    expect(before).toEqual(autoIds.map(() => expect.objectContaining({ status: "starting", spawn_nonce: null })));
    expect(fx.session.creates).toHaveLength(1);
  } else {
    expect(before).toEqual(autoIds.map(() => expect.objectContaining({ status: "running", paseo_agent_id: expect.any(String) })));
    expect(fx.session.creates).toHaveLength(4);
  }
  await fx.desk.close();
  const restarted = reopen(fx.root, fx.session);
  fx.fixture.desk = restarted;
  await restarted.start();
  await restarted.bridge.drain();
  for (const original of before) {
    const creates = fx.session.creates.filter(({ options }) => options.env?.FOLIO_TASK_ID === original.task_id);
    expect(creates).toHaveLength(1);
    expect(restarted.store.runs.listStageRuns(original.task_id)).toEqual([expect.objectContaining({
      id: original.id, status: "running", paseo_agent_id: creates[0]!.agentId,
    })]);
    expect(restarted.store.auth.activeRunTokens(original.id)).toHaveLength(1);
  }
  for (const id of manualIds) {
    expect(restarted.store.tasks.getTask(id)).toMatchObject({ workflow_state: "idle", worktree_frozen: 0, current_run_id: null, slot_wait_seq: null });
    expect(restarted.store.runs.listStageRuns(id)).toEqual([]);
    expect(restarted.store.db.prepare("SELECT COUNT(*) AS count FROM run_tokens WHERE task_id = ?").get(id)).toEqual({ count: 0 });
  }
  expect(fx.session.creates).toHaveLength(4);
});

it("reconciles a partially sent batch after reopening SQLite without repeating either create", async () => {
  const fx = await setup();
  const create = fx.session.createAgent.bind(fx.session);
  const gate = Promise.withResolvers<void>();
  const attempts: string[] = [];
  const spy = vi.spyOn(fx.session, "createAgent").mockImplementation(async (options) => {
    attempts.push(options.env!.FOLIO_TASK_ID!);
    if (options.title?.includes("Child 2")) throw Object.assign(new Error("Transport closed"), { outcome: "unknown" });
    const agent = await create(options);
    await gate.promise; // The remote directory has the agent, but Folio has no create acknowledgement.
    return agent;
  });
  let present: string;
  let pending: string;
  try {
    const ids = await readIds(await request(fx, { tasks: children(2) }, "mcp"), "mcp");
    const runs = ids.map((id) => fx.desk.store.runs.listStageRuns(id)[0]!);
    await setImmediate();
    expect(attempts).toEqual(ids);
    expect(fx.session.creates.map(({ options }) => options.env?.FOLIO_TASK_ID)).toEqual([fx.parentId, ids[0]]);
    expect(runs.map((run) => fx.desk.store.runs.getStageRun(run.id))).toEqual(ids.map(() => expect.objectContaining({
      status: "starting", spawn_nonce: expect.any(String), paseo_agent_id: null,
    })));
    present = runs[0]!.id;
    pending = runs[1]!.id;
    expect(fx.desk.store.runs.getStageRun(pending)?.paseo_unreachable_at).toBeTruthy();
    await fx.desk.engine.close();
  } finally {
    gate.resolve();
  }
  await fx.desk.bridge.drain();
  await fx.desk.close();
  const nonce = fx.session.creates[1]!.options.labels!["folio.spawn_nonce"];
  const remoteAgentId = fx.session.creates[1]!.agentId;
  fx.session.creationLifecycle = true;
  fx.session.creationSticky = {
    supported: true, error: null,
    snapshot: { kind: "agent", idempotencyKey: "ledger", revision: 1, phase: "failed", workspaceId: null, agentId: null, error: "Lost response", outcomeUnknown: true },
  };
  const restarted = reopen(fx.root, fx.session);
  fx.fixture.desk = restarted;
  await restarted.start();
  await restarted.engine.reconcileAfterConnect();
  const unknown = restarted.store.runs.getStageRun(pending)!;
  await expect.poll(() => restarted.store.runs.getStageRun(pending)?.unreconciled_nonce).toBe(unknown.spawn_nonce);
  expect(fx.session.creationReads).toContain(`${pending}:${unknown.spawn_nonce}`);
  expect(restarted.store.runs.getStageRun(present)).toMatchObject({ status: "running", paseo_agent_id: remoteAgentId, spawn_nonce: nonce });
  expect(restarted.store.runs.getStageRun(pending)).toMatchObject({ status: "starting", paseo_agent_id: null, spawn_nonce: unknown.spawn_nonce });
  expect(restarted.store.auth.activeRunTokens(pending)).toHaveLength(1);
  expect(spy).toHaveBeenCalledTimes(2);
});
