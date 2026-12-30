import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";
import { openFolio } from "../server/open.js";
import { stageRunUsage } from "../server/domain/task-cost.js";
import { canContinueStatus, matchesReplacementSource, parsePendingSwitch, type PendingSwitch } from "../server/domain/workflow/model-switch-state.js";
import type { ModelSwitchConfig } from "../shared/model-switch.js";
import type { RoleDto } from "../shared/dto/role.js";

const MARKER = "folio-marker-orchid-7741";
const opened: Array<{ close: () => Promise<void>; root: string }> = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (desk) => {
    await desk.close();
    await cleanup(desk.root);
  }));
});

function json(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for provider switch");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function configure(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, patch: (config: ModelSwitchConfig) => void) {
  const current = ((await (await json(desk, auth, "GET", "/api/model-switch/config")).json()) as { config: ModelSwitchConfig }).config;
  patch(current);
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", current)).status).toBe(200);
}

async function start(session: FakeSession, providers: string[], options?: { promptTemplate?: string; rolePrompt?: string }) {
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(connection.status).toBe(201);
  const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const project = await json(desk, auth, "POST", "/api/projects", { name: "切换", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  let roleId: string | undefined;
  if (options?.rolePrompt) {
    const roleResponse = await json(desk, auth, "POST", "/api/roles", { name: "Switch Role", systemPrompt: options.rolePrompt });
    expect(roleResponse.status).toBe(201);
    roleId = ((await roleResponse.json()) as { role: RoleDto }).role.id;
  }
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "切换模板", catalogConnectionId: connectionId,
    stages: [{
      name: "开发", kind: "agent", position: 0, promptTemplate: options?.promptTemplate ?? "开发角色", autoAdvance: true,
      ...(roleId ? { roleId } : {}),
      modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    }],
  });
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  const task = await json(desk, auth, "POST", "/api/tasks", {
    projectId, title: "切换", description: "做完", acceptanceCriteria: "能验收", templateId,
  });
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  expect(session.creates).toHaveLength(1);
  return { desk, auth, taskId, connectionId };
}

async function detail(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    runs: Array<{ id: string; status: string; provider: string | null; candidateIndex: number; error: string | null; paseoAgentId: string | null; fallbackHistory: Array<{ mode: string; toProvider: string; source?: string }> }>;
  }>;
}

/** A terminal 429 leaves the live session idle in error; the provider guard inspects this snapshot. */
function errorSnapshot(session: FakeSession) {
  const agent = session.agents[0];
  if (agent) Object.assign(agent, { status: "error", activeTurn: null, lastError: "429 rate limit", pendingPermissions: [], attentionReason: null });
}

function failQuota(session: FakeSession) {
  errorSnapshot(session);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: "停下前的输出" });
}

it("continues a supported cross-provider switch in the original chat exactly once", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.transcript = [MARKER];
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next", "omp/other"]);
  const agentId = session.agents[0]?.id;
  const workspaceId = session.agents[0]?.workspaceId;
  failQuota(session);
  await until(() => session.providerSwitches.length === 1);
  const run = await detail(desk, auth, taskId);
  expect(session.creates).toHaveLength(1);
  expect(session.sends).toEqual([]);
  expect(session.switches).toEqual([]);
  expect(session.providerSwitches).toHaveLength(1);
  expect(session.providerSwitches[0]?.text).not.toContain(MARKER);
  expect(session.providerHandoff?.included).toContain(MARKER);
  expect(session.providerHandoff?.text).not.toContain(MARKER);
  expect(session.agents[0]?.id).toBe(agentId);
  expect(session.agents[0]?.workspaceId).toBe(workspaceId);
  expect(run.runs[0]).toMatchObject({
    provider: "codex/next", candidateIndex: 1, paseoAgentId: agentId,
    fallbackHistory: [{ mode: "continue", toProvider: "codex/next", source: "stage_candidate" }],
  });
  const firstMessage = session.providerSwitches[0]?.messageId;
  failQuota(session);
  await until(() => session.providerSwitches.length === 2);
  expect(session.creates).toHaveLength(1);
  expect(session.sends).toEqual([]);
  expect(session.providerSwitches[1]?.messageId).not.toBe(firstMessage);
  expect((await detail(desk, auth, taskId)).runs[0]?.fallbackHistory.map((item) => item.toProvider)).toEqual(["codex/next", "omp/other"]);
});

it("does not let same-provider respawn or stage-agent reuse skip the original chat", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  await configure(desk, auth, (config) => { config.sameProviderMode = "respawn_only"; });
  desk.store.db.prepare("UPDATE tasks SET reuse_stage_agent = 1 WHERE id = ?").run(taskId);
  const agentId = session.agents[0]?.id;
  failQuota(session);
  await until(() => session.providerSwitches.length === 1);
  expect(session.creates).toHaveLength(1);
  expect(session.agents.map((agent) => agent.id)).toEqual([agentId]);
  expect((await detail(desk, auth, taskId)).runs[0]?.fallbackHistory[0]?.mode).toBe("continue");
});

it("keeps the stage cursor when a mapping continues across providers", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, auth, taskId } = await start(session, ["omp/a", "omp/c"]);
  await configure(desk, auth, (config) => {
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "codex/b", modeId: null, thinkingOptionId: null }] }];
  });
  failQuota(session);
  await until(async () => (await detail(desk, auth, taskId)).runs[0]?.provider === "codex/b");
  expect(session.creates).toHaveLength(1);
  expect((await detail(desk, auth, taskId)).runs[0]).toMatchObject({
    candidateIndex: 0, fallbackHistory: [{ mode: "continue", source: "mapping", toProvider: "codex/b" }],
  });
});

it("still respawns on a host that does not advertise provider switching", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(() => session.creates.length === 2);
  expect(session.providerSwitches).toEqual([]);
  expect((await detail(desk, auth, taskId)).runs[0]?.fallbackHistory[0]?.mode).toBe("respawn");
});

it.each(["reject", "busy", "permission"] as const)("does not create another agent when the supported switch is %s", async (script) => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = [script];
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  const agentId = session.agents[0]?.id;
  failQuota(session);
  await until(async () => ((await detail(desk, auth, taskId)).runs[0]?.error ?? "").includes("未另建代理"));
  expect(session.creates).toHaveLength(1);
  expect(session.providerSwitches).toHaveLength(1);
  expect(session.agents.map((agent) => agent.id)).toEqual([agentId]);
  expect((await detail(desk, auth, taskId)).runs[0]?.fallbackHistory).toEqual([]);
});

it("sends the continuation once when the switch landed but the first turn never started", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["accepted-idle"];
  session.idleOpener = { messageId: "previous-prompt" };
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(() => session.sends.length === 1);
  expect(session.providerSwitches).toHaveLength(1);
  expect(session.sends[0]?.messageId).toBe(session.providerSwitches[0]?.messageId);
  expect(session.creates).toHaveLength(1);
  expect((await detail(desk, auth, taskId)).runs[0]).toMatchObject({ provider: "codex/next", fallbackHistory: [{ mode: "continue" }] });
});

it("does not send again when a lost continuation receipt is followed by an idle target", async () => {
  const finished = new FakeSession();
  finished.providerSwitchSupported = true;
  finished.providerSwitchScript = ["unknown-finished"];
  const done = await start(finished, ["antigravity/claude", "codex/next"]);
  failQuota(finished);
  await until(() => {
    const run = done.desk.store.runs.listStageRuns(done.taskId)[0];
    return finished.providerSwitches.length === 1 && (finished.sends.length > 0
      || (run?.provider === "codex/next" && run.pending_switch_json == null)
      || (run?.error ?? "").includes("待核实"));
  });
  expect(finished.sends).toEqual([]);
  expect(finished.creates).toHaveLength(1);
  expect(finished.providerSwitches).toHaveLength(1);

  const gap = new FakeSession();
  gap.providerSwitchSupported = true;
  gap.providerSwitchScript = ["unknown-idle"];
  gap.openingPromptUnknown = true;
  const lost = await start(gap, ["antigravity/claude", "codex/next"]);
  failQuota(gap);
  await until(() => gap.providerSwitches.length === 1 && ((lost.desk.store.runs.listStageRuns(lost.taskId)[0]?.error ?? "").includes("待核实") || gap.sends.length > 0));
  expect(gap.sends).toEqual([]);
  expect(gap.creates).toHaveLength(1);
  expect(lost.desk.store.runs.listStageRuns(lost.taskId)[0]?.error ?? "").toContain("待核实");
});

it("does not treat another live turn as the continuation, and sends once only when the opener is a different message", async () => {
  const human = new FakeSession();
  human.providerSwitchSupported = true;
  human.providerSwitchScript = ["unknown-human"];
  const other = await start(human, ["antigravity/claude", "codex/next"]);
  failQuota(human);
  await until(() => human.providerSwitches.length === 1 && (human.sends.length > 0 || (other.desk.store.runs.listStageRuns(other.taskId)[0]?.error ?? "").includes("待核实")));
  expect(human.sends).toEqual([]);
  expect(human.creates).toHaveLength(1);
  expect(other.desk.store.runs.listStageRuns(other.taskId)[0]?.error ?? "").toContain("待核实");

  const idle = new FakeSession();
  idle.providerSwitchSupported = true;
  idle.providerSwitchScript = ["unknown-idle"];
  idle.idleOpener = { messageId: "previous-prompt" };
  const unstarted = await start(idle, ["antigravity/claude", "codex/next"]);
  failQuota(idle);
  await until(() => idle.sends.length === 1);
  expect(idle.sends[0]?.messageId).toBe(idle.providerSwitches[0]?.messageId);
  expect(idle.creates).toHaveLength(1);
  expect(idle.providerSwitches).toHaveLength(1);
  expect((await detail(unstarted.desk, unstarted.auth, unstarted.taskId)).runs[0]?.provider).toBe("codex/next");
});

it("parks instead of resending when a human turn replaced the pre-switch opener", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["unknown-idle"];
  session.idleOpener = { messageId: "previous-prompt" };
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  session.onProviderSwitchFinished = () => { session.idleOpener = { messageId: "human-turn" }; };
  failQuota(session);
  await until(() => (desk.store.runs.listStageRuns(taskId)[0]?.error ?? "").includes("待核实"));
  expect(session.sends).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect(session.providerSwitches).toHaveLength(1);
});

it("does not send when no pre-switch opener was captured", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["accepted-idle"];
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(() => (desk.store.runs.listStageRuns(taskId)[0]?.error ?? "").includes("待核实"));
  expect(session.sends).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect(session.providerSwitches).toHaveLength(1);
});

it("parks a permission found after the switch instead of creating another agent", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["unknown-permission"];
  const parked = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(() => parked.desk.store.collaboration.listActivity(parked.taskId).some((row) => row.kind === "permission"));
  expect(session.sends).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect(session.providerSwitches).toHaveLength(1);
});

it("does not repeat a switch whose delivery is unknown, then records it once the same agent is on the target", async () => {
  const unknown = new FakeSession();
  unknown.providerSwitchSupported = true;
  unknown.providerSwitchScript = ["unknown"];
  const first = await start(unknown, ["antigravity/claude", "codex/next"]);
  failQuota(unknown);
  await until(async () => ((await detail(first.desk, first.auth, first.taskId)).runs[0]?.error ?? "").includes("待核实"));
  expect(unknown.providerSwitches).toHaveLength(1);
  expect(unknown.creates).toHaveLength(1);

  const landed = new FakeSession();
  landed.providerSwitchSupported = true;
  landed.providerSwitchScript = ["unknown-landed"];
  const second = await start(landed, ["antigravity/claude", "codex/next"]);
  failQuota(landed);
  await until(async () => (await detail(second.desk, second.auth, second.taskId)).runs[0]?.provider === "codex/next");
  expect(landed.providerSwitches).toHaveLength(1);
  expect(landed.creates).toHaveLength(1);
  expect(landed.sends).toEqual([]);
});

it("retries a switch that was confirmed not sent, and does not send while the handshake is unknown", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["not_sent"];
  const retried = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(() => session.providerSwitches.length === 1);
  expect(session.creates).toHaveLength(1);
  expect((await detail(retried.desk, retried.auth, retried.taskId)).runs[0]?.provider).toBe("codex/next");

  const unknownHost = new FakeSession();
  unknownHost.providerSwitchSupported = null;
  const waiting = await start(unknownHost, ["antigravity/claude", "codex/next"]);
  failQuota(unknownHost);
  await until(() => waiting.desk.store.runs.getStageRun(waiting.desk.store.runs.listStageRuns(waiting.taskId)[0]?.id ?? "")?.paseo_unreachable_at != null);
  expect(unknownHost.providerSwitches).toEqual([]);
  expect(unknownHost.creates).toHaveLength(1);
  expect(parsePendingSwitch(waiting.desk.store.runs.listStageRuns(waiting.taskId)[0]?.pending_switch_json ?? null)).toMatchObject({
    transport: "continue", phase: "intent",
  });
});

it("retries an unsent switch after the connection generation changes instead of parking it", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["not_sent"];
  const gate = Promise.withResolvers<void>();
  session.providerSwitchGate = gate.promise;
  const entered = Promise.withResolvers<void>();
  session.providerSwitchStarted = entered.resolve;
  const started = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await entered.promise;
  session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
  await started.desk.bridge.pollOnce(started.connectionId);
  gate.resolve();
  await until(() => {
    const pending = parsePendingSwitch(started.desk.store.runs.listStageRuns(started.taskId)[0]?.pending_switch_json ?? null);
    return pending?.phase === "intent";
  });
  expect(started.desk.store.runs.listStageRuns(started.taskId)[0]?.error ?? "").not.toContain("待核实");
  expect(session.creates).toHaveLength(1);
  const retryGate = Promise.withResolvers<void>();
  session.providerSwitchGate = retryGate.promise;
  const retryEntered = Promise.withResolvers<void>();
  session.providerSwitchStarted = retryEntered.resolve;
  session.state = { status: "connected" };
  await started.desk.bridge.pollOnce(started.connectionId);
  await retryEntered.promise;
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
  const mid = started.desk.store.runs.listStageRuns(started.taskId)[0]!;
  expect(mid.error ?? "").not.toContain("待核实");
  expect(parsePendingSwitch(mid.pending_switch_json ?? null)?.phase).toBe("armed");
  retryGate.resolve();
  await until(() => started.desk.store.runs.listStageRuns(started.taskId)[0]?.provider === "codex/next");
  expect(session.providerSwitches).toHaveLength(1);
  expect(session.sends).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect(started.desk.store.runs.listStageRuns(started.taskId)[0]?.error ?? "").not.toContain("待核实");
});

it("keeps the pre-switch total when counters continue and adds a reset range instead of dropping it", async () => {
  const continued = new FakeSession();
  continued.providerSwitchSupported = true;
  continued.nextUsageScope = "scope-a";
  const first = await start(continued, ["antigravity/claude", "codex/next"]);
  const usage = { cachedInputTokens: null, contextWindowUsedTokens: 100, contextWindowMaxTokens: 1000 };
  errorSnapshot(continued);
  continued.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...usage, inputTokens: 1000, outputTokens: 10, totalCostUsd: 1 }, usageUpdatedAt: "2026-12-13T00:00:00.000Z" });
  await until(() => continued.providerSwitches.length === 1);
  continued.releaseWait({ status: "timeout", error: null, lastMessage: null, lastUsage: { ...usage, inputTokens: 1200, outputTokens: 12, totalCostUsd: 1.2, contextWindowUsedTokens: 80 }, usageUpdatedAt: "2026-12-13T00:00:02.000Z" });
  await until(() => stageRunUsage(first.desk.store.runs.listStageRuns(first.taskId)[0]!)?.inputTokens === 1200);
  expect(stageRunUsage(first.desk.store.runs.listStageRuns(first.taskId)[0]!)?.totalCostUsd).toBeCloseTo(1.2);

  const reset = new FakeSession();
  reset.providerSwitchSupported = true;
  reset.nextUsageScope = "scope-a";
  const second = await start(reset, ["antigravity/claude", "codex/next"]);
  errorSnapshot(reset);
  reset.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...usage, inputTokens: 1000, outputTokens: 10, totalCostUsd: 1 }, usageUpdatedAt: "2026-12-13T00:00:00.000Z" });
  await until(() => reset.providerSwitches.length === 1);
  reset.releaseWait({ status: "timeout", error: null, lastMessage: null, lastUsage: { ...usage, inputTokens: 40, outputTokens: 4, totalCostUsd: 0.2, contextWindowUsedTokens: 20 }, usageUpdatedAt: "2026-12-13T00:00:03.000Z" });
  await until(() => stageRunUsage(second.desk.store.runs.listStageRuns(second.taskId)[0]!)?.inputTokens === 1040);
  expect(stageRunUsage(second.desk.store.runs.listStageRuns(second.taskId)[0]!)?.totalCostUsd).toBeCloseTo(1.2);
});

it("keeps earlier ranges when a later reset is not smaller and when the same run switches twice", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next", "omp/other"]);
  const base = { cachedInputTokens: null, contextWindowUsedTokens: 10, contextWindowMaxTokens: 1000 };
  errorSnapshot(session);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...base, inputTokens: 1000, outputTokens: 10, totalCostUsd: 1 }, usageUpdatedAt: "2026-12-13T00:00:00.000Z", usageScopeKey: "scope-a" });
  await until(() => session.providerSwitches.length === 1);
  errorSnapshot(session);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...base, inputTokens: 1500, outputTokens: 15, totalCostUsd: 1.5 }, usageUpdatedAt: "2026-12-13T00:00:02.000Z", usageScopeKey: "scope-b" });
  await until(() => session.providerSwitches.length === 2 && stageRunUsage(desk.store.runs.listStageRuns(taskId)[0]!)?.inputTokens === 2500);
  session.releaseWait({ status: "timeout", error: null, lastMessage: null, lastUsage: { ...base, inputTokens: 40, outputTokens: 4, totalCostUsd: 0.2 }, usageUpdatedAt: "2026-12-13T00:00:04.000Z", usageScopeKey: "scope-c" });
  await until(() => stageRunUsage(desk.store.runs.listStageRuns(taskId)[0]!)?.inputTokens === 2540);
  expect(stageRunUsage(desk.store.runs.listStageRuns(taskId)[0]!)?.totalCostUsd).toBeCloseTo(2.7);
  expect(session.creates).toHaveLength(1);
});

it("keeps a second-switch continuation on the scope that produced the carry when the cache is older", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next", "omp/other"]);
  const agent = session.agents[0];
  if (!agent) throw new Error("missing agent");
  agent.usageScopeKey = "scope-a";
  session.emitAgents();
  const base = { cachedInputTokens: null, contextWindowUsedTokens: 10, contextWindowMaxTokens: 1000 };
  const tokens = () => stageRunUsage(desk.store.runs.listStageRuns(taskId)[0]!)?.inputTokens;
  errorSnapshot(session);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...base, inputTokens: 1000, outputTokens: 10, totalCostUsd: 1 }, usageUpdatedAt: "2026-12-13T00:00:00.000Z", usageScopeKey: "scope-a" });
  await until(() => session.providerSwitches.length === 1);
  expect(session.agents[0]?.usageScopeKey).toBe("scope-a");
  session.emitAgents();
  errorSnapshot(session);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null, lastUsage: { ...base, inputTokens: 1500, outputTokens: 15, totalCostUsd: 1.5 }, usageUpdatedAt: "2026-12-13T00:00:02.000Z", usageScopeKey: "scope-b" });
  await until(() => session.providerSwitches.length === 2 && tokens() === 2500);
  expect(session.agents[0]?.usageScopeKey).toBe("scope-a");
  session.releaseWait({ status: "timeout", error: null, lastMessage: null, lastUsage: { ...base, inputTokens: 1700, outputTokens: 17, totalCostUsd: 1.7 }, usageUpdatedAt: "2026-12-13T00:00:04.000Z", usageScopeKey: "scope-b" });
  await until(() => {
    const reported = tokens();
    return reported != null && reported !== 2500;
  });
  expect(tokens()).toBe(2700);
  expect(stageRunUsage(desk.store.runs.listStageRuns(taskId)[0]!)?.totalCostUsd).toBeCloseTo(2.7);
  expect(session.creates).toHaveLength(1);
});

it("does not store a switch that turns cross-provider continuation off", async () => {
  const session = new FakeSession();
  const { desk, auth } = await start(session, ["omp/a", "omp/b"]);
  const current = ((await (await json(desk, auth, "GET", "/api/model-switch/config")).json()) as { config: ModelSwitchConfig }).config;
  const saved = await json(desk, auth, "PUT", "/api/model-switch/config", { ...current, sameProviderMode: "respawn_only", crossProviderMode: "off" });
  expect(saved.status).toBe(200);
  const body = await saved.json() as { config: ModelSwitchConfig & { crossProviderMode?: string } };
  expect(body.config.sameProviderMode).toBe("respawn_only");
  expect(body.config.crossProviderMode).toBeUndefined();
});

it("redacts handoff secrets from a cross-provider continuation without dropping same-provider output", async () => {
  const secret = "folio-fixture-json-pw";
  const quoted = JSON.stringify({ password: secret, step: "keep working" });
  const escaped = JSON.stringify({ token: `pre ${secret} "tail` });
  const lastMessage = `${quoted}\n${escaped}`;
  const crossed = new FakeSession();
  crossed.providerSwitchSupported = true;
  crossed.providerSwitchScript = ["accepted-idle"];
  crossed.idleOpener = { messageId: "previous-prompt" };
  const first = await start(crossed, ["antigravity/claude", "codex/next"]);
  errorSnapshot(crossed);
  crossed.releaseWait({ status: "error", error: "429 rate limit", lastMessage });
  await until(() => crossed.sends.length === 1);
  expect(crossed.providerSwitches[0]?.text).not.toContain(secret);
  expect(crossed.providerSwitches[0]?.text).toContain("keep working");
  expect(crossed.sends[0]?.text).not.toContain(secret);
  expect(crossed.sends[0]?.text).toContain("keep working");
  expect(first.desk.store.runs.listStageRuns(first.taskId)[0]?.pending_switch_json ?? "").not.toContain(secret);

  const same = new FakeSession();
  same.providerSwitchSupported = true;
  const second = await start(same, ["omp/a", "omp/b"]);
  same.releaseWait({ status: "error", error: "429 rate limit", lastMessage });
  await until(() => same.sends.length === 1);
  expect(same.providerSwitches).toEqual([]);
  expect(same.sends[0]?.text).toContain("keep working");
  expect((await detail(second.desk, second.auth, second.taskId)).runs[0]?.fallbackHistory[0]?.mode).toBe("in_place");
});

it("ignores a provider-switch receipt from an old endpoint or an earlier connection", async () => {
  const retargeted = new FakeSession();
  retargeted.providerSwitchSupported = true;
  retargeted.providerSwitchScript = ["accept-detached"];
  const retargetGate = Promise.withResolvers<void>();
  retargeted.providerSwitchGate = retargetGate.promise;
  const retargetEntered = Promise.withResolvers<void>();
  retargeted.providerSwitchStarted = retargetEntered.resolve;
  const moved = await start(retargeted, ["antigravity/claude", "codex/next"]);
  failQuota(retargeted);
  await retargetEntered.promise;
  expect((await json(moved.desk, moved.auth, "PATCH", `/api/connections/${moved.connectionId}`, { url: "ws://127.0.0.1:6768/ws" })).status).toBe(200);
  retargetGate.resolve();
  await until(() => {
    const run = moved.desk.store.runs.listStageRuns(moved.taskId)[0];
    return retargeted.providerSwitches.length === 1 && (run?.paseo_unreachable_at != null || run?.provider !== "antigravity/claude" || retargeted.sends.length > 0);
  });
  const movedRun = moved.desk.store.runs.listStageRuns(moved.taskId)[0]!;
  expect(movedRun.provider).toBe("antigravity/claude");
  expect(JSON.parse(movedRun.fallback_history_json || "[]")).toEqual([]);
  expect(JSON.parse(movedRun.pending_switch_json ?? "null")?.transport).toBe("continue");
  expect(retargeted.sends).toEqual([]);
  expect(retargeted.creates).toHaveLength(1);

  const reconnected = new FakeSession();
  reconnected.providerSwitchSupported = true;
  reconnected.providerSwitchScript = ["accept-detached"];
  const reconnectGate = Promise.withResolvers<void>();
  reconnected.providerSwitchGate = reconnectGate.promise;
  const reconnectEntered = Promise.withResolvers<void>();
  reconnected.providerSwitchStarted = reconnectEntered.resolve;
  const reconnectFinished = Promise.withResolvers<void>();
  reconnected.onProviderSwitchFinished = reconnectFinished.resolve;
  const held = await start(reconnected, ["antigravity/claude", "codex/next"]);
  failQuota(reconnected);
  await reconnectEntered.promise;
  reconnected.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
  await held.desk.bridge.pollOnce(held.connectionId);
  reconnected.state = { status: "connected" };
  await held.desk.bridge.pollOnce(held.connectionId);
  reconnectGate.resolve();
  await reconnectFinished.promise;
  await Promise.resolve();
  const heldRun = held.desk.store.runs.listStageRuns(held.taskId)[0]!;
  expect(heldRun.provider).toBe("antigravity/claude");
  expect(JSON.parse(heldRun.fallback_history_json || "[]")).toEqual([]);
  expect(JSON.parse(heldRun.pending_switch_json ?? "null")?.transport).toBe("continue");
  expect(reconnected.sends).toEqual([]);
  expect(reconnected.creates).toHaveLength(1);
});

it("verifies an unknown switch after restart without sending it again", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["unknown"];
  const first = await start(session, ["antigravity/claude", "codex/next"]);
  failQuota(session);
  await until(async () => ((await detail(first.desk, first.auth, first.taskId)).runs[0]?.error ?? "").includes("待核实"));
  const root = first.desk.root;
  opened.splice(opened.findIndex((item) => item.root === root), 1);
  await first.desk.close();
  const second = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") }, { opener: () => session, waitTimeoutMs: 30 });
  opened.push({ close: () => second.close(), root });
  await second.start();
  expect(session.providerSwitches).toHaveLength(1);
  expect(session.creates).toHaveLength(1);
});

it("respawns instead of continuing when the stage prompt changed after the session confirmation", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  const run = desk.store.runs.listStageRuns(taskId)[0]!;
  desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("开发角色 ", run.task_stage_id);
  failQuota(session);
  await until(async () => (await detail(desk, auth, taskId)).runs[0]?.provider === "codex/next" && session.creates.length === 2);
  expect(session.providerSwitches).toEqual([]);
  expect((await detail(desk, auth, taskId)).runs[0]?.fallbackHistory[0]?.mode).toBe("respawn");
  const respawned = session.creates[1]?.options;
  expect(respawned?.prompt).not.toContain("开发角色");
  expect(respawned?.systemPrompt).toContain("<stage-instructions>\n开发角色 \n</stage-instructions>");
});

it.each([
  { label: "native -> unknown/fallback target", providers: ["antigravity/claude", "gemini/pro"], continueSwitch: false, delivery: "prompt_fallback" },
  { label: "fallback -> native target", providers: ["copilot/a", "codex/b"], continueSwitch: false, delivery: "native" },
  { label: "fallback -> fallback target", providers: ["copilot/a", "cursor/b"], continueSwitch: false, delivery: "prompt_fallback" },
  { label: "native -> native target", providers: ["antigravity/claude", "codex/b"], continueSwitch: true, delivery: "native" },
] as const)("429 cross-provider matrix with stage instructions: $label", async ({ providers, continueSwitch, delivery }) => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, taskId } = await start(session, [...providers]);
  failQuota(session);
  const expectedCreates = continueSwitch ? 1 : 2;
  await until(() => session.creates.length === expectedCreates && desk.store.runs.listStageRuns(taskId)[0]?.provider === providers[1]);
  const run = desk.store.runs.listStageRuns(taskId)[0]!;
  expect(run.candidate_index).toBe(1);
  if (continueSwitch) {
    expect(session.providerSwitches).toHaveLength(1);
    expect(JSON.parse(run.fallback_history_json)).toMatchObject([{ mode: "continue" }]);
  } else {
    expect(session.providerSwitches).toEqual([]);
    expect(JSON.parse(run.fallback_history_json)).toMatchObject([{ mode: "respawn" }]);
    const created = session.creates[1]?.options;
    if (delivery === "native") {
      expect(created?.systemPrompt).toContain("<stage-instructions>\n开发角色\n</stage-instructions>");
      expect(created?.prompt).not.toContain("开发角色");
    } else {
      expect(created?.systemPrompt ?? "").not.toContain("开发角色");
      expect(created?.prompt).toContain("Stage instructions:\n开发角色");
    }
  }
});

it("continues when both confirmed and current stage prompts are empty regardless of target provider", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, taskId } = await start(session, ["antigravity/claude", "gemini/pro"], { promptTemplate: "" });
  failQuota(session);
  await until(() => session.providerSwitches.length === 1);
  expect(session.creates).toHaveLength(1);
  expect(desk.store.runs.listStageRuns(taskId)[0]?.provider).toBe("gemini/pro");
});

it.each([
  { providers: ["antigravity/claude", "codex/next"], continueSwitch: true },
  { providers: ["antigravity/claude", "gemini/pro"], continueSwitch: false },
] as const)("keeps role and stage instructions across a provider switch ($providers)", async ({ providers, continueSwitch }) => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  const { desk, taskId } = await start(session, [...providers], { rolePrompt: "ROLE RULES" });
  expect(session.creates[0]?.options.systemPrompt).toContain("ROLE RULES");
  expect(session.creates[0]?.options.systemPrompt).toContain("<stage-instructions>\n开发角色\n</stage-instructions>");
  failQuota(session);
  await until(() => session.creates.length === (continueSwitch ? 1 : 2) && desk.store.runs.listStageRuns(taskId)[0]?.provider === providers[1]);
  if (continueSwitch) {
    expect(session.providerSwitches).toHaveLength(1);
  } else {
    expect(session.providerSwitches).toEqual([]);
    const created = session.creates[1]?.options;
    expect(created?.systemPrompt ?? "").not.toContain("ROLE RULES");
    expect(created?.prompt).toContain("ROLE RULES");
    expect(created?.prompt).toContain("Stage instructions:\n开发角色");
  }
});

it("keeps stage instructions out of the 80-record handoff window for native continuation and respawns fallback runs", async () => {
  const native = new FakeSession();
  native.providerSwitchSupported = true;
  native.transcript = ["开发角色", ...Array.from({ length: 80 }, (_, index) => `window message ${index}`)];
  const first = await start(native, ["antigravity/claude", "codex/next"]);
  expect(native.creates[0]?.options.systemPrompt).toContain("<stage-instructions>\n开发角色\n</stage-instructions>");
  expect(native.creates[0]?.options.prompt).not.toContain("开发角色");
  failQuota(native);
  await until(() => native.providerSwitches.length === 1);
  expect(native.providerHandoff?.included).toHaveLength(80);
  expect(native.providerHandoff?.included).not.toContain("开发角色");
  expect(native.providerSwitches[0]?.text).not.toContain("开发角色");
  expect(native.creates).toHaveLength(1);
  expect(first.desk.store.runs.listStageRuns(first.taskId)[0]?.provider).toBe("codex/next");

  const fallback = new FakeSession();
  fallback.providerSwitchSupported = true;
  const second = await start(fallback, ["copilot/a", "codex/next"]);
  expect(fallback.creates[0]?.options.prompt).toContain("Stage instructions:\n开发角色");
  expect(fallback.creates[0]?.options.systemPrompt ?? "").not.toContain("开发角色");
  fallback.transcript = [fallback.creates[0]!.options.prompt!, ...native.transcript.slice(-80)];
  failQuota(fallback);
  await until(() => fallback.creates.length === 2 && second.desk.store.runs.listStageRuns(second.taskId)[0]?.provider === "codex/next");
  expect(fallback.providerSwitches).toEqual([]);
  expect(fallback.creates[1]?.options.systemPrompt).toContain("<stage-instructions>\n开发角色\n</stage-instructions>");
  expect(fallback.creates[1]?.options.prompt).not.toContain("开发角色");
});

it("retains the continue intent while the handshake is unknown, then replaces it atomically when the prompt became incompatible", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = null;
  const { desk, taskId, connectionId } = await start(session, ["antigravity/claude", "codex/next"]);
  const run = desk.store.runs.listStageRuns(taskId)[0]!;
  failQuota(session);
  await until(() => desk.store.runs.getStageRun(run.id)?.paseo_unreachable_at != null);
  expect(parsePendingSwitch(desk.store.runs.getStageRun(run.id)?.pending_switch_json ?? null)).toMatchObject({
    transport: "continue", phase: "intent",
  });
  desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("改过的正文", run.task_stage_id);
  session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
  await desk.bridge.pollOnce(connectionId);
  session.providerSwitchSupported = true;
  session.state = { status: "connected" };
  await desk.bridge.pollOnce(connectionId);
  await until(() => session.creates.length === 2);
  expect(session.providerSwitches).toEqual([]);
  const after = desk.store.runs.listStageRuns(taskId)[0]!;
  expect(after.provider).toBe("codex/next");
  expect(JSON.parse(after.fallback_history_json)).toMatchObject([{ mode: "respawn" }]);
});

it("fails closed to armed for a legacy continue plan without a valid phase", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = null;
  const { desk, taskId, connectionId } = await start(session, ["antigravity/claude", "codex/next"]);
  const run = desk.store.runs.listStageRuns(taskId)[0]!;
  failQuota(session);
  await until(() => desk.store.runs.getStageRun(run.id)?.paseo_unreachable_at != null);
  const pending = JSON.parse(desk.store.runs.getStageRun(run.id)!.pending_switch_json!) as Record<string, unknown>;
  delete pending.phase;
  desk.store.runs.updateStageRun(run.id, { pending_switch_json: JSON.stringify(pending), updated_at: new Date().toISOString() });
  expect(parsePendingSwitch(JSON.stringify(pending))?.phase).toBe("armed");
  session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
  await desk.bridge.pollOnce(connectionId);
  session.providerSwitchSupported = true;
  session.state = { status: "connected" };
  await desk.bridge.pollOnce(connectionId);
  await until(() => (desk.store.runs.getStageRun(run.id)?.error ?? "").includes("待核实") || desk.store.runs.getStageRun(run.id)?.pending_switch_json == null);
  expect(session.providerSwitches).toEqual([]);
  expect(session.creates).toHaveLength(1);
});

it("withholds the continuation when compatibility flips inside the provider switch", async () => {
  const session = new FakeSession();
  session.providerSwitchSupported = true;
  session.providerSwitchScript = ["unknown-idle"];
  session.idleOpener = { messageId: "previous-prompt" };
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  const run = desk.store.runs.listStageRuns(taskId)[0]!;
  session.providerSwitchStarted = () => {
    desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("改过的正文", run.task_stage_id);
    desk.store.runs.updateStageRun(run.id, {
      outage_delivery_blocked_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
  };
  failQuota(session);
  await until(() => (desk.store.runs.getStageRun(run.id)?.error ?? "").includes("待核实"));
  await desk.bridge.drain();
  const after = desk.store.runs.getStageRun(run.id)!;
  expect(session.sends).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect(after.pending_switch_json).toBeNull();
  expect(after.resource_resume_json).toBeNull();
  expect(after.outage_delivery_blocked_at).toBeNull();
  expect(after.error ?? "").toContain("待核实");
  expect(session.providerSwitches).toHaveLength(1);
  expect(after.provider).toBe("codex/next");
  expect(desk.store.collaboration.listActivity(taskId).map((row) => row.kind)).not.toContain("outage_delivery_resumed");
});

it("does not switch while the source session is busy or waiting on permission", async () => {
  const busy = new FakeSession();
  busy.providerSwitchSupported = true;
  const busyRun = await start(busy, ["antigravity/claude", "codex/next"]);
  busy.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => parsePendingSwitch(busyRun.desk.store.runs.listStageRuns(busyRun.taskId)[0]?.pending_switch_json ?? null)?.phase === "intent");
  expect(busy.providerSwitches).toEqual([]);
  expect(busy.creates).toHaveLength(1);

  const permitted = new FakeSession();
  permitted.providerSwitchSupported = true;
  const permittedRun = await start(permitted, ["antigravity/claude", "codex/next"]);
  Object.assign(permitted.agents[0]!, {
    status: "error", activeTurn: null,
    pendingPermissions: [{ id: "perm_1", name: "shell", kind: "exec", title: "需要人处理权限", description: null }],
    attentionReason: "permission",
  });
  permitted.emitAgents();
  permitted.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => permittedRun.desk.store.collaboration.listActivity(permittedRun.taskId).some((row) => row.kind === "permission"));
  expect(permitted.providerSwitches).toEqual([]);
  expect(permitted.creates).toHaveLength(1);
});

it("exposes exact continue status and replacement source CAS predicates", async () => {
  const session = new FakeSession();
  const { desk, taskId } = await start(session, ["antigravity/claude", "codex/next"]);
  const base = desk.store.runs.listStageRuns(taskId)[0]!;
  expect(canContinueStatus(base)).toBe(true);
  expect(canContinueStatus({ ...base, status: "error", resource_resume_json: null })).toBe(false);
  expect(canContinueStatus({ ...base, status: "awaiting_delivery", resource_resume_json: null })).toBe(false);
  const resume = (patch?: Record<string, unknown>) => JSON.stringify({
    kind: "switch_model", messageId: "msg_a", sourceRef: null, connectionId: base.connection_id,
    endpointGeneration: base.paseo_endpoint_generation ?? 0, agentId: base.paseo_agent_id,
    phase: "sending", updatedAt: new Date().toISOString(), ...patch,
  });
  expect(canContinueStatus({ ...base, status: "awaiting_delivery", resource_resume_json: resume() }, "msg_a")).toBe(true);
  expect(canContinueStatus({ ...base, status: "awaiting_delivery", resource_resume_json: resume() }, "msg_b")).toBe(false);
  expect(canContinueStatus({ ...base, status: "awaiting_delivery", resource_resume_json: resume({ phase: "unknown" }) }, "msg_a")).toBe(false);
  expect(canContinueStatus({ ...base, status: "awaiting_delivery", resource_resume_json: resume({ kind: "outage" }) }, "msg_a")).toBe(false);

  const continuePlan = (patch?: Partial<PendingSwitch>) => JSON.stringify({
    nonce: "msg_a", messageId: "msg_a", targetCandidateIndex: 1, targetProvider: "codex/next",
    targetModeId: null, targetThinkingOptionId: null, newTokenId: "", newTokenHash: "", reason: "r",
    lastMessage: null, oldAgentId: base.paseo_agent_id, transport: "continue", phase: "intent", resumed: false,
    source: "stage_candidate", ruleId: null, ruleName: null, fromModeId: null, fromThinkingOptionId: null,
    toModeId: null, toThinkingOptionId: null, ...patch,
  });
  expect(matchesReplacementSource(base, base)).toBe(true);
  expect(matchesReplacementSource({ ...base, candidate_index: base.candidate_index + 1 }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, paseo_agent_id: "agt_other" }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, connection_id: "con_other" }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, paseo_endpoint_generation: (base.paseo_endpoint_generation ?? 0) + 1 }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume() }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume() }, base, "msg_a")).toBe(true);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume() }, base, "msg_b")).toBe(false);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume({ connectionId: "con_other" }) }, base, "msg_a")).toBe(false);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume({ agentId: "agt_other" }) }, base, "msg_a")).toBe(false);
  expect(matchesReplacementSource({ ...base, resource_resume_json: resume({ phase: "unknown" }) }, base, "msg_a")).toBe(false);
  expect(matchesReplacementSource({ ...base, pending_switch_json: continuePlan() }, base, null, "msg_a")).toBe(true);
  expect(matchesReplacementSource({ ...base, pending_switch_json: continuePlan() }, base)).toBe(false);
  expect(matchesReplacementSource({ ...base, pending_switch_json: continuePlan() }, base, null, "msg_b")).toBe(false);
  expect(matchesReplacementSource({ ...base, pending_switch_json: continuePlan({ phase: "armed" }) }, base, null, "msg_a")).toBe(false);
  expect(matchesReplacementSource({ ...base, pending_switch_json: continuePlan({ phase: "landed" }) }, base, null, "msg_a")).toBe(false);
  expect(matchesReplacementSource(base, base, null, "msg_a")).toBe(false);
  expect(matchesReplacementSource({ ...base, pending_switch_json: JSON.stringify({ nonce: "n", targetCandidateIndex: 1, targetProvider: "codex/next", newTokenId: "tok" }) }, base)).toBe(true);
  const legacyPlan = JSON.parse(continuePlan()) as Record<string, unknown>;
  delete legacyPlan.phase;
  expect(parsePendingSwitch(JSON.stringify(legacyPlan))?.phase).toBe("armed");
  expect(parsePendingSwitch(JSON.stringify({ ...legacyPlan, phase: "legacy-bogus" }))?.phase).toBe("armed");
  expect(parsePendingSwitch(JSON.stringify({ ...JSON.parse(continuePlan()), preSwitchOpenerId: "previous-prompt" }))?.preSwitchOpenerId).toBe("previous-prompt");
});
