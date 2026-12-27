import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { rejectHardLimit } from "@shared/reject-policy.js";
import type { AgentUsageDto, NormalizedAgent } from "@shared/dto/connection.js";
import { computeProjectInsights } from "../server/domain/insights.js";
import type { SettledTurnIdentity, SettledTurnUsageProof } from "../server/domain/ports/paseo.js";
import { openUsageRange, readUsageSegments, stageRunUsage } from "../server/domain/task-cost.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const initial = { inputTokens: null, cachedInputTokens: null, outputTokens: null, totalCostUsd: null,
  contextWindowUsedTokens: 16, contextWindowMaxTokens: 100 } satisfies AgentUsageDto;
const settled = { ...initial, inputTokens: 100, cachedInputTokens: 24, outputTokens: 8, totalCostUsd: 0 };
const owner = { kind: "human", name: "Owner" } as const;

class SettlementSession extends FakeSession {
  tailTurn = "first";
  tailMessageId?: string;
  proofs = 0;
  proofGate?: Promise<void>;
  proofFailure?: Error;

  override async verifySettledTurnUsage(_agentId: string, _snapshot: NormalizedAgent, identity: SettledTurnIdentity): Promise<SettledTurnUsageProof> {
    this.proofs++;
    const tailTurn = this.tailTurn;
    await this.proofGate;
    if (this.proofFailure) throw this.proofFailure;
    const verified = identity.kind === "turn" ? identity.turnId === tailTurn
      : identity.kind === "reuse_message" && identity.messageId === this.tailMessageId && identity.previousTurnId !== tailTurn;
    return { kind: verified ? "verified" : "invalidated" };
  }
}

const opened: Array<OpenedFolio & { root: string }> = [];
afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

const agentStage = { name: "Implement", kind: "agent", provider: "codex/gpt", autoAdvance: true };
const reviewStage = { name: "Review", kind: "human_only" };

async function setup(stages: object[] = [agentStage], policy: object = { reuseStageAgent: true }, leadIn = false, usage: AgentUsageDto | null = initial) {
  const start = Date.now();
  let elapsed = 0;
  const advance = (ms: number) => { elapsed += ms; };
  const now = () => new Date(start + elapsed);
  const session = new SettlementSession();
  session.holdWaits = true;
  const desk = await boot({ session, now });
  opened.push(desk);
  const { app, bridge, store, engine } = desk;
  const connectionId = catalogConnectionFor(store);
  await bridge.watch(connectionId);
  const auth = await login(app, desk.passphrase);
  const request = (method: string, path: string, body?: object) => app.request(`http://localhost/api${path}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const create = async (path: string, body: object) => {
    const response = await request("POST", path, body);
    expect(response.status).toBe(201);
    return response.json();
  };
  const { project } = await create("/projects", { name: "Usage", defaultConnectionId: connectionId, defaultCwd: "/repo" });
  const { template } = await create("/templates", { name: "Usage", catalogConnectionId: connectionId, ...policy, stages });
  const { task } = await create("/tasks", { title: "Measure usage", projectId: project.id, templateId: template.id });
  const taskId: string = task.id;
  await engine.startWorkflow(taskId, owner);
  const run = (id = store.tasks.getTask(taskId)!.current_run_id!) => store.runs.getStageRun(id)!;
  if (leadIn) {
    await engine.deliverStage(taskId, run().id, owner, { summary: "Preparation complete" });
    await bridge.drain();
  }
  const first = run();
  const agentId = first.paseo_agent_id!;
  const publish = (patch: Partial<NormalizedAgent>, emit = true) => {
    session.agents = session.agents.map((agent) => agent.id === agentId ? { ...agent, updatedAt: now().toISOString(), ...patch } : agent);
    if (emit) session.emitAgents();
  };
  publish({ activeTurn: { turnId: "first", startedAt: now().toISOString() }, lastUsage: usage, usageScopeKey: "scope" });
  const deliver = () => engine.deliverStage(taskId, first.id, owner, { summary: "Finished" });
  const reject = () => engine.rejectStage(taskId, first.task_stage_id, owner, { reason: "Retry", expectedRunId: run().id });
  const token = session.creates.find((creation) => creation.agentId === agentId)!.options.env!.FOLIO_TOKEN!;
  const tool = (name: string, args: object) => app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const metrics = () => computeProjectInsights(store, { projectId: project.id, days: 7, includeArchived: false }, now()).telemetry;
  return { ...desk, session, connectionId, request, taskId, first, agentId, run, publish, advance, deliver, reject, tool, metrics, now };
}

it("records same-turn usage 17 seconds after the final delivery, without touching the completed run", async () => {
  const f = await setup();
  await f.deliver();
  const completed = f.store.tasks.getTask(f.taskId);
  const before = f.run(f.first.id);
  expect(completed).toMatchObject({ status: "done", workflow_state: "completed", current_run_id: null });
  expect(stageRunUsage(before)).toMatchObject(initial);
  expect(f.metrics()).toMatchObject({ totalAgentRuns: 1, tokenReportedRuns: 0, costReportedRuns: 0, totalCostUsd: null });

  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await expect.poll(() => stageRunUsage(f.run(f.first.id))).toMatchObject(settled);

  const after = f.run(f.first.id);
  expect(after).toEqual({ ...before, usage_json: after.usage_json });
  expect(f.store.tasks.getTask(f.taskId)).toEqual(completed);
});

it("accepts the first bill in a known scope even if no usage was reported before delivery", async () => {
  const f = await setup([agentStage], {}, false, null);
  await f.deliver();
  expect(stageRunUsage(f.run(f.first.id))).toBeNull();
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  const run = f.run(f.first.id);
  expect(stageRunUsage(run)).toMatchObject(settled);
  expect(readUsageSegments(run.usage_json)).toEqual([expect.objectContaining({ usageScopeKey: "scope" })]);
});

it("checks the specific continuation opener when only the previous turn is cached at delivery", async () => {
  const f = await setup();
  f.store.runs.updateStageRun(f.first.id, { reuse_baseline_json: JSON.stringify({ turnId: "first", messageId: "resume-opener" }), updated_at: f.first.updated_at });
  await f.deliver();
  f.advance(17_000);
  f.session.tailTurn = "continued";
  f.session.tailMessageId = "resume-opener";
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(settled);
});

it.each(["delivery", "reject", "token reject", "dispatch", "brief"] as const)("settles the original agent after %s while another agent is active", async (exit) => {
  const stages = exit === "dispatch" ? [{ ...agentStage, allowAgentDispatch: true }]
    : [agentStage, { ...agentStage, name: "Next", defaultRejectPosition: 0 }];
  const f = await setup(stages, { reuseStageAgent: false }, exit === "token reject");
  if (exit === "delivery") await f.deliver();
  if (exit === "reject") await f.reject();
  if (exit === "token reject") {
    const result = await f.tool("reject_stage", { reason: "Retry" });
    expect(result.status).toBe(200);
    expect((await result.json()).result?.isError).not.toBe(true);
  }
  if (exit === "dispatch") {
    const result = await f.tool("dispatch_task", {
      action: "run_direct", reason: "Next", stages: [{ name: "Next", provider: "codex/gpt" }],
    });
    expect(result.status).toBe(200);
    expect((await result.json()).result?.isError).not.toBe(true);
  }
  if (exit === "brief") {
    const submitted = await f.tool("submit_review_brief", { bottomLine: "Ready", approvalEffect: "complete_stage",
      sections: [{ heading: "Result", body: "Prepared" }] });
    expect(submitted.status).toBe(200);
    const { brief } = JSON.parse((await submitted.json()).result.content[0].text);
    const approved = await f.request("POST", `/tasks/${f.taskId}/briefs/${brief.id}/decide`, { action: "approve",
      expectedStageId: f.first.task_stage_id, expectedRunId: f.first.id, expectedRev: brief.rev, expectedStatus: "pending_review" });
    expect(approved.status).toBe(200);
  }
  await f.bridge.drain();
  const active = f.run();
  expect(active.paseo_agent_id).not.toBe(f.agentId);
  const original = f.run(f.first.id);
  expect(original.status).toBe(exit.includes("reject") ? "rejected" : "delivered");
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  const after = f.run(f.first.id);
  expect(stageRunUsage(after)).toMatchObject(settled);
  expect(after).toEqual({ ...original, usage_json: after.usage_json });
  expect(f.run()).toEqual(active);
});

it.each(["directory", "inspect", "between turns"] as const)("uses exactly one baseline for same-agent reuse (%s)", async (source) => {
  const f = await setup([agentStage, reviewStage]);
  await f.deliver();
  await f.bridge.drain();
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled }, source !== "inspect");
  await f.bridge.drain();
  if (source === "between turns") {
    f.advance(1000);
    f.session.tailTurn = "independent";
    f.publish({ lastUsage: { ...settled, inputTokens: 105 } }, false);
  }
  await f.reject();
  await f.bridge.drain();
  const second = f.run();
  expect(second.paseo_agent_id).toBe(f.agentId);
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(settled);
  expect(readUsageSegments(second.usage_json).at(-1)?.baseline?.inputTokens).toBe(source === "between turns" ? 105 : 100);
  expect(readUsageSegments(second.usage_json).at(-1)?.usageScopeKey).toBe("scope");

  f.advance(1000);
  f.session.tailTurn = "second";
  f.publish({ status: "running", activeTurn: { turnId: "second", startedAt: f.now().toISOString() } });
  expect(stageRunUsage(f.run(second.id))).toMatchObject({ inputTokens: 0 });
  await f.engine.deliverStage(f.taskId, second.id, owner, { summary: "Second" });
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: { ...settled, inputTokens: 145, cachedInputTokens: 30, outputTokens: 10 } });
  await f.bridge.drain();
  const total = source === "between turns" ? 140 : 145;
  const detail = await (await f.request("GET", `/tasks/${f.taskId}`)).json();
  expect(detail.runs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: f.first.id, usage: expect.objectContaining({ inputTokens: 100 }) }),
    expect.objectContaining({ id: second.id, usage: expect.objectContaining({ inputTokens: total - 100 }) }),
  ]));
  expect(detail.costSummary).toMatchObject({ inputTokens: total, cachedInputTokens: 30, outputTokens: 10, totalCostUsd: 0,
    usageCoverage: { totalAgentRuns: 2, reportedTokenRuns: 2, reportedCostRuns: 2 } });
  expect(f.metrics()).toMatchObject({ inputTokens: total, cachedInputTokens: 30, outputTokens: 10, totalCostUsd: 0,
    totalAgentRuns: 2, tokenReportedRuns: 2, costReportedRuns: 2 });
});

it.each([59_999, 60_000])("uses the strict local deadline (%i ms)", async (ms) => {
  const f = await setup();
  await f.deliver();
  f.advance(ms);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  expect(stageRunUsage(f.run(f.first.id))?.inputTokens).toBe(ms < 60_000 ? 100 : null);
});

it.each(["directory", "old wait"] as const)("does not let a %s receipt charge a later turn that has already gone idle", async (source) => {
  const f = await setup();
  await f.deliver();
  f.advance(17_000);
  f.session.tailTurn = "new turn";
  const refreshes = f.session.refreshCalls;
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled }, source === "directory");
  if (source === "old wait") {
    f.session.releaseWait({ status: "idle", error: null, lastMessage: null, lastUsage: settled, usageUpdatedAt: f.now().toISOString() });
    await expect.poll(() => f.session.refreshCalls).toBeGreaterThan(refreshes);
  }
  await f.bridge.drain();
  expect(f.session.proofs).toBe(1);
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
  f.session.tailTurn = "first";
  f.publish({});
  await f.bridge.drain();
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
});

it.each(["archived", "directory removal", "new turn", "scope", "segment", "deadline", "close task", "delete task", "endpoint", "disconnect", "shutdown"] as const)("rejects proof already in flight on %s", async (boundary) => {
  const f = await setup([agentStage, reviewStage]);
  await f.deliver();
  await f.bridge.drain();
  const proof = Promise.withResolvers<void>();
  f.session.proofGate = proof.promise;
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await expect.poll(() => f.session.proofs).toBe(1);
  if (boundary === "archived") f.publish({ archivedAt: f.now().toISOString() });
  if (boundary === "directory removal") {
    f.session.agents = f.session.agents.filter((agent) => agent.id !== f.agentId);
    f.session.emitAgents();
  }
  if (boundary === "new turn") f.publish({ status: "running", activeTurn: { turnId: "unrelated", startedAt: f.now().toISOString() } });
  if (boundary === "scope") f.publish({ usageScopeKey: "different" });
  if (boundary === "segment") {
    const current = f.run(f.first.id);
    f.store.runs.updateStageRun(current.id, { usage_json: openUsageRange(current, "scope"), updated_at: current.updated_at });
  }
  if (boundary === "deadline") f.advance(43_000);
  if (boundary === "close task") await f.engine.closeTask(f.taskId, owner, { reason: "Close", expectedRunId: f.run().id });
  if (boundary === "delete task") f.store.tasks.deleteTask(f.taskId);
  if (boundary === "endpoint") f.store.connections.updateConnection(f.connectionId, { endpoint_generation: 1, updated_at: f.now().toISOString() });
  if (boundary === "disconnect") {
    f.session.state = { status: "disconnected" };
    f.bridge.sampleWorkflowConnection(f.connectionId);
  }
  if (boundary === "shutdown") await f.engine.close();
  proof.resolve();
  await f.bridge.drain();
  if (boundary === "delete task") expect(f.store.runs.getStageRun(f.first.id)).toBeNull();
  else expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
});

it.each(["wait first", "directory first"] as const)("retains a wait hint during proof when a cached duplicate arrives (%s)", async (order) => {
  const f = await setup();
  await f.deliver();
  const proof = Promise.withResolvers<void>();
  f.session.proofGate = proof.promise;
  f.advance(17_000);
  const partial = { ...initial, inputTokens: 100 };
  f.publish({ status: "idle", activeTurn: null, lastUsage: partial });
  await expect.poll(() => f.session.proofs).toBe(1);
  if (order === "directory first") f.session.emitAgents();
  f.session.releaseWait({ status: "idle", error: null, lastMessage: null, lastUsage: settled, usageUpdatedAt: f.now().toISOString() });
  await setImmediate();
  if (order === "wait first") f.session.emitAgents();
  f.advance(1000);
  f.publish({ lastUsage: settled }, false);
  proof.resolve();
  await f.bridge.drain();
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(settled);
});

it("invalidates an outstanding proof before reuse sends, without waiting for it", async () => {
  const f = await setup([agentStage, reviewStage]);
  await f.deliver();
  await f.bridge.drain();
  const proof = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  f.session.proofGate = proof.promise;
  f.session.sendGate = sending.promise;
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await expect.poll(() => f.session.proofs).toBe(1);
  f.publish({ lastUsage: initial }, false);
  let started = false;
  f.session.onSendStarted = () => { started = true; };
  try {
    await f.reject();
    await expect.poll(() => started).toBe(true);
    proof.resolve();
    await setImmediate();
    expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
  } finally {
    proof.resolve();
    sending.resolve();
  }
  await f.bridge.drain();
  expect(f.run().paseo_agent_id).toBe(f.agentId);
});

it("drops outstanding proof when reuse finds a confirmed archive by live inspection only", async () => {
  const f = await setup([agentStage, reviewStage]);
  await f.deliver();
  await f.bridge.drain();
  const proof = Promise.withResolvers<void>();
  const creating = Promise.withResolvers<void>();
  f.session.proofGate = proof.promise;
  f.session.createGate = creating.promise;
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await expect.poll(() => f.session.proofs).toBe(1);
  f.publish({ archivedAt: f.now().toISOString() }, false);
  const refreshes = f.session.refreshCalls;
  try {
    await f.reject();
    await expect.poll(() => f.session.refreshCalls).toBeGreaterThan(refreshes);
    proof.resolve();
    await setImmediate();
    expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
  } finally {
    proof.resolve();
    creating.resolve();
  }
  await f.bridge.drain();
  expect(f.run().paseo_agent_id).not.toBe(f.agentId);
});

it("does not enroll a rejection parked at the hard limit", async () => {
  const f = await setup([agentStage, { ...agentStage, name: "Next", defaultRejectPosition: 0 }], { reuseStageAgent: false }, true);
  const task = f.store.tasks.getTask(f.taskId)!;
  f.store.tasks.updateTask(task.id, { auto_reject_count: rejectHardLimit(task.max_rejects), updated_at: task.updated_at });
  const response = await f.tool("reject_stage", { reason: "Retry" });
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain("auto_reject_limit");
  expect(f.run()).toMatchObject({ id: f.first.id, status: "waiting_human", auto_reject_parked: 1 });
  f.advance(17_000);
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  expect(f.session.proofs).toBe(0);
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);
});

it("isolates RPC failure and retains totals from each successful partial settlement", async () => {
  const f = await setup();
  await f.deliver();
  f.advance(17_000);
  f.session.proofFailure = new Error("RPC failed");
  f.publish({ status: "idle", activeTurn: null, lastUsage: settled });
  await f.bridge.drain();
  expect(stageRunUsage(f.run(f.first.id))).toMatchObject(initial);

  const proof = Promise.withResolvers<void>();
  f.session.proofFailure = undefined;
  f.session.proofGate = proof.promise;
  f.publish({ lastUsage: { ...initial, inputTokens: 100, totalCostUsd: 0 } });
  await expect.poll(() => f.session.proofs).toBe(2);
  f.advance(1000);
  f.publish({ lastUsage: { ...initial, cachedInputTokens: 24, outputTokens: 8, contextWindowUsedTokens: 4 } });
  proof.resolve();
  await f.bridge.drain();
  const updated = f.run(f.first.id);
  expect(stageRunUsage(updated)).toMatchObject({ ...settled, contextWindowUsedTokens: 4 });
  f.publish({ updatedAt: f.first.started_at, lastUsage: { ...settled, inputTokens: 99, contextWindowUsedTokens: 90 } });
  f.publish({ lastUsage: settled });
  await setImmediate();
  await f.bridge.drain();
  expect(f.session.proofs).toBe(3);
  expect(f.run(f.first.id)).toEqual(updated);
});
