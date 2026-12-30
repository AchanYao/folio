import { afterEach, describe, expect, it } from "vitest";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { parsePendingSwitch } from "../server/domain/workflow/model-switch-state.js";
import { computeUsageSnapshot } from "../server/domain/resource-pools/demand.js";
import type { OpenedFolio } from "../server/open.js";
import {
  authed,
  boot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  login,
  sampleAgent,
  upsertResourcePool,
  withStoredVersion,
} from "./helpers.js";

const opened: Array<{ root: string; close(): Promise<void> }> = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
});

type Auth = { cookie: string; csrf: string };

async function req(desk: OpenedFolio, auth: Auth, method: string, urlPath: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, urlPath, body);
  return desk.app.request(`http://localhost${urlPath}`, authed(auth, {
    method,
    ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  }));
}

async function settle(rounds = 8, ms = 15): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(ready: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function parsedResume(raw: string | null | undefined) {
  const parsed = parseResourceResumeJson(raw);
  expect(parsed.ok).toBe(true);
  return parsed.ok ? parsed.resume : null;
}

async function setupEnv(options: { hostCapacity?: number; hostWeight?: number; providers?: string[] } = {}) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_inv5";
  session.providerSwitchSupported = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const conRes = await req(desk, auth, "POST", "/api/connections", { name: "Host Main", url: "ws://127.0.0.1:6767/ws" });
  expect(conRes.status).toBe(201);
  const hostId = (await conRes.json() as { connection: { id: string } }).connection.id;
  expect((await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {})).status).toBe(200);
  const hostPool = upsertResourcePool(desk.store, {
    name: "Host Pool",
    scope: "host",
    targetId: hostId,
    capacity: options.hostCapacity ?? 4,
    release: "run",
  });
  const projectId = (await (await req(desk, auth, "POST", "/api/projects", {
    name: "Inv5Project",
    defaultConnectionId: hostId,
    defaultCwd: "/work/inv5",
  })).json() as { project: { id: string } }).project.id;
  const providers = options.providers ?? ["antigravity/claude", "codex/gpt-6.1-sol"];
  const templateId = (await (await req(desk, auth, "POST", "/api/templates", {
    name: "Inv5Flow",
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages: [{
      name: "Impl",
      kind: "agent",
      position: 0,
      hostWeight: options.hostWeight ?? 1,
      promptTemplate: "Do work",
      modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
      autoAdvance: true,
    }],
  })).json() as { template: { id: string } }).template.id;
  return { desk, session, auth, hostId, hostPool, projectId, templateId };
}

type Fixture = Awaited<ReturnType<typeof setupEnv>>;

async function startTask(ctx: Fixture, title: string) {
  const taskId = (await (await req(ctx.desk, ctx.auth, "POST", "/api/tasks", {
    projectId: ctx.projectId, title, templateId: ctx.templateId,
  })).json() as { task: { id: string } }).task.id;
  expect((await req(ctx.desk, ctx.auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const runId = ctx.desk.store.tasks.getTask(taskId)!.current_run_id!;
  return { taskId, runId, run: ctx.desk.store.runs.getStageRun(runId)! };
}

function seedContinueState(
  ctx: Fixture,
  input: {
    taskId: string;
    runId: string;
    pendingId: string;
    resumeId: string;
    pendingPhase?: "intent" | "armed" | "landed";
    resumePhase?: "queued" | "sending" | "unknown";
    slotWaitSeq?: number | null;
    outageBlockedAt?: string | null;
    preSwitchOpenerId?: string | null;
    provider?: string;
    candidateIndex?: number;
  },
) {
  const run = ctx.desk.store.runs.getStageRun(input.runId)!;
  const conn = ctx.desk.store.connections.getConnection(ctx.hostId)!;
  const now = new Date().toISOString();
  const agentId = run.paseo_agent_id!;
  const pending = {
    nonce: input.pendingId,
    messageId: input.pendingId,
    targetCandidateIndex: 1,
    targetProvider: "codex/gpt-6.1-sol",
    targetModeId: null,
    targetThinkingOptionId: null,
    newTokenId: "",
    newTokenHash: "",
    reason: "429 rate limit",
    lastMessage: null,
    oldAgentId: agentId,
    transport: "continue",
    phase: input.pendingPhase ?? "intent",
    resumed: false,
    ...(input.preSwitchOpenerId !== undefined ? { preSwitchOpenerId: input.preSwitchOpenerId } : {}),
    fromModeId: null,
    fromThinkingOptionId: null,
    toModeId: null,
    toThinkingOptionId: null,
    source: "stage_candidate",
    ruleId: "builtin_http_429",
    ruleName: "限流",
  };
  const resume = {
    kind: "switch_model" as const,
    messageId: input.resumeId,
    sourceRef: "turn_u1",
    connectionId: ctx.hostId,
    endpointGeneration: conn.endpoint_generation,
    agentId,
    phase: input.resumePhase ?? "queued",
    updatedAt: now,
    ...(input.resumePhase === "unknown" ? { unknownSince: now } : {}),
    meta: { switchReason: "429 rate limit" },
  };
  ctx.desk.store.runs.updateStageRun(input.runId, {
    status: "awaiting_delivery",
    provider: input.provider ?? "antigravity/claude",
    candidate_index: input.candidateIndex ?? 0,
    fallback_history_json: "[]",
    error: "429 rate limit",
    pending_switch_json: JSON.stringify(pending),
    resource_resume_json: JSON.stringify(resume),
    ...(input.outageBlockedAt ? { outage_delivery_blocked_at: input.outageBlockedAt } : {}),
    updated_at: now,
  });
  ctx.desk.store.tasks.updateTask(input.taskId, {
    workflow_state: "awaiting_delivery",
    ...(input.slotWaitSeq != null ? { slot_wait_seq: input.slotWaitSeq } : {}),
    updated_at: now,
  });
  return { pending, resume, agentId, connGen: conn.endpoint_generation, now };
}

type ResourceFlow = {
  claimQueuedInTx(taskId: string, runId: string, eligibility: unknown, now: string): { record: { messageId: string; phase: string } } | null;
  dispatchClaimedResume(claimed: unknown): Promise<void>;
  recoverSendingResumesOnStartup(): Promise<void>;
  onObservedAgentState(run: unknown, agent: unknown): Promise<void>;
};

function resourceFlow(ctx: Fixture): ResourceFlow {
  return (ctx.desk.engine as unknown as { flows: { resourceResume: ResourceFlow } }).flows.resourceResume;
}

describe("INV-5 resource/observation ownership and external turn occupancy", () => {
  it("aligns an unsent continue intent id to the claimed resume record in the claim transaction", async () => {
    const ctx = await setupEnv({ hostWeight: 0 });
    const { taskId, runId } = await startTask(ctx, "Align Claim");
    seedContinueState(ctx, { taskId, runId, pendingId: "intent-A", resumeId: "resume-B", resumePhase: "queued", slotWaitSeq: 7 });
    const flow = resourceFlow(ctx);
    const claimed = ctx.desk.store.transaction(() => flow.claimQueuedInTx(
      taskId, runId, ctx.desk.engine.slotWaitEligibility(), new Date().toISOString(),
    ));
    expect(claimed?.record.messageId).toBe("resume-B");
    const after = ctx.desk.store.runs.getStageRun(runId)!;
    const pending = parsePendingSwitch(after.pending_switch_json);
    expect(pending).toMatchObject({ transport: "continue", phase: "intent", messageId: "resume-B", nonce: "resume-B" });
    expect(parsedResume(after.resource_resume_json)).toMatchObject({ phase: "sending", messageId: "resume-B" });
  });

  it("never aligns armed or landed continue plans during a claim", async () => {
    const ctx = await setupEnv({ hostWeight: 0 });
    const armed = await startTask(ctx, "Armed Claim");
    seedContinueState(ctx, { taskId: armed.taskId, runId: armed.runId, pendingId: "intent-A", resumeId: "resume-B", pendingPhase: "armed" });
    const flow = resourceFlow(ctx);
    const claimed = ctx.desk.store.transaction(() => flow.claimQueuedInTx(
      armed.taskId, armed.runId, ctx.desk.engine.slotWaitEligibility(), new Date().toISOString(),
    ));
    expect(claimed?.record.messageId).toBe("resume-B");
    expect(parsePendingSwitch(ctx.desk.store.runs.getStageRun(armed.runId)!.pending_switch_json)).toMatchObject({
      transport: "continue", phase: "armed", messageId: "intent-A", nonce: "intent-A",
    });
  });

  it("requeues a same-endpoint legacy intent(A)+sending(B) on startup as queued aligned to B, never unknown", async () => {
    const ctx = await setupEnv({ hostCapacity: 6, hostWeight: 3 });
    const target = await startTask(ctx, "Legacy Target");
    await startTask(ctx, "Capacity Blocker");
    upsertResourcePool(ctx.desk.store, {
      id: ctx.hostPool.id, name: "Host Pool", scope: "host", targetId: ctx.hostId, capacity: 3, release: "run",
    });
    seedContinueState(ctx, {
      taskId: target.taskId, runId: target.runId, pendingId: "intent-A", resumeId: "resume-B", resumePhase: "sending", slotWaitSeq: 12,
    });
    await resourceFlow(ctx).recoverSendingResumesOnStartup();
    await settle();
    const after = ctx.desk.store.runs.getStageRun(target.runId)!;
    expect(parsedResume(after.resource_resume_json)).toMatchObject({ phase: "queued", messageId: "resume-B" });
    expect(parsePendingSwitch(after.pending_switch_json)).toMatchObject({
      transport: "continue", phase: "intent", messageId: "resume-B", nonce: "resume-B",
    });
    expect(after.status).toBe("awaiting_delivery");
    expect(ctx.desk.store.tasks.getTask(target.taskId)?.slot_wait_seq).toBe(12);
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(2);
  });

  it("never downgrades unknown resumes to queued or aligns their intent ids on startup", async () => {
    const ctx = await setupEnv({ hostWeight: 0 });
    const unknown = await startTask(ctx, "Unknown Resume");
    seedContinueState(ctx, {
      taskId: unknown.taskId, runId: unknown.runId, pendingId: "intent-A", resumeId: "resume-B", resumePhase: "unknown",
    });
    await resourceFlow(ctx).recoverSendingResumesOnStartup();
    await settle();
    const after = ctx.desk.store.runs.getStageRun(unknown.runId)!;
    expect(parsedResume(after.resource_resume_json)).toMatchObject({ phase: "unknown", messageId: "resume-B" });
    expect(parsePendingSwitch(after.pending_switch_json)).toMatchObject({ phase: "intent", messageId: "intent-A", nonce: "intent-A" });
  });

  it("occupies the run pool during an external live turn, suppresses queued switch dispatch, and restores the original queue order on idle", async () => {
    const ctx = await setupEnv({ hostCapacity: 4, hostWeight: 1 });
    const { taskId, runId } = await startTask(ctx, "External Turn");
    const seeded = seedContinueState(ctx, {
      taskId, runId, pendingId: "intent-A", resumeId: "resume-B", resumePhase: "queued", slotWaitSeq: 9,
    });
    const flow = resourceFlow(ctx);
    const now = new Date().toISOString();
    const liveAgent = sampleAgent({
      id: seeded.agentId,
      provider: "antigravity/claude",
      status: "running",
      activeTurn: { turnId: "human-turn", startedAt: now },
      updatedAt: now,
      cwd: "/work/inv5",
    });
    ctx.session.agents = [liveAgent];
    await flow.onObservedAgentState(ctx.desk.store.runs.getStageRun(runId)!, liveAgent);
    const occupied = ctx.desk.store.runs.getStageRun(runId)!;
    expect(occupied.status).toBe("running");
    expect(ctx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");
    expect(occupied.pending_switch_json).toBe(JSON.stringify(seeded.pending));
    expect(occupied.pending_switch_json).toContain("intent-A");
    expect(parsedResume(occupied.resource_resume_json)).toMatchObject({ phase: "queued", messageId: "resume-B" });
    expect(ctx.desk.store.tasks.getTask(taskId)?.slot_wait_seq).toBe(9);
    expect(computeUsageSnapshot(ctx.desk.store).holdingsByTaskId.get(taskId)?.holdRun).toBe(true);

    await ctx.desk.engine.drainWaitingSlots(ctx.projectId);
    await settle();
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.desk.store.runs.getStageRun(runId)?.candidate_index).toBe(0);
    expect(parsedResume(ctx.desk.store.runs.getStageRun(runId)?.resource_resume_json)).toMatchObject({ phase: "queued" });

    const idleAgent = sampleAgent({
      id: seeded.agentId,
      provider: "antigravity/claude",
      status: "idle",
      activeTurn: null,
      updatedAt: new Date().toISOString(),
      cwd: "/work/inv5",
    });
    ctx.session.agents = [idleAgent];
    await flow.onObservedAgentState(ctx.desk.store.runs.getStageRun(runId)!, idleAgent);
    await until(() => ctx.session.providerSwitches.length === 1, "queued continue dispatch after idle");
    expect(ctx.session.providerSwitches[0]?.messageId).toBe("resume-B");
    const settled = ctx.desk.store.runs.getStageRun(runId)!;
    expect(settled.provider).toBe("codex/gpt-6.1-sol");
    expect(settled.candidate_index).toBe(1);
    expect(settled.pending_switch_json).toBeNull();
    expect(settled.resource_resume_json).toBeNull();
    expect(JSON.parse(settled.fallback_history_json)).toEqual([
      expect.objectContaining({ mode: "continue", toProvider: "codex/gpt-6.1-sol" }),
    ]);
  });

  it("settles an exact queued intent receipt proof atomically through the provider owner without sending or dispatching", async () => {
    const ctx = await setupEnv({ hostCapacity: 3, hostWeight: 3 });
    const { taskId, runId } = await startTask(ctx, "Queued Proof");
    const seeded = seedContinueState(ctx, {
      taskId, runId, pendingId: "resume-B", resumeId: "resume-B", resumePhase: "queued", slotWaitSeq: 5,
    });
    const targetAgent = sampleAgent({
      id: seeded.agentId,
      provider: "codex/gpt-6.1-sol",
      status: "idle",
      activeTurn: null,
      updatedAt: new Date().toISOString(),
      cwd: "/work/inv5",
      labels: { "folio.task_id": taskId },
      workspaceId: ctx.desk.store.runs.getStageRun(runId)?.paseo_workspace_id ?? "workspace_1",
    });
    ctx.session.agents = [targetAgent];
    ctx.session.idleOpener = { messageId: "resume-B" };
    await resourceFlow(ctx).onObservedAgentState(ctx.desk.store.runs.getStageRun(runId)!, targetAgent);
    await settle();
    const after = ctx.desk.store.runs.getStageRun(runId)!;
    expect(after.provider).toBe("codex/gpt-6.1-sol");
    expect(after.candidate_index).toBe(1);
    expect(after.pending_switch_json).toBeNull();
    expect(after.resource_resume_json).toBeNull();
    expect(JSON.parse(after.fallback_history_json)).toEqual([
      expect.objectContaining({ mode: "continue", toProvider: "codex/gpt-6.1-sol" }),
    ]);
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.providerSwitches).toHaveLength(0);
  });

  it("withheld settlement clears pending, resource, and outage block without sending, respawning, or waking a deferred conflict", async () => {
    const ctx = await setupEnv({ hostCapacity: 4, hostWeight: 1 });
    const { taskId, runId, run } = await startTask(ctx, "Withheld");
    ctx.desk.store.db.prepare("UPDATE task_stages SET prompt_template = ? WHERE id = ?").run("Changed instructions", run.task_stage_id);
    const outageAt = "2026-12-26T12:00:00.000Z";
    const seeded = seedContinueState(ctx, {
      taskId,
      runId,
      pendingId: "resume-B",
      resumeId: "resume-B",
      pendingPhase: "landed",
      resumePhase: "sending",
      outageBlockedAt: outageAt,
      preSwitchOpenerId: "previous-prompt",
      provider: "codex/gpt-6.1-sol",
      candidateIndex: 1,
      slotWaitSeq: 21,
    });
    ctx.desk.store.tasks.updateTask(taskId, { slot_continuation: 1, updated_at: seeded.now });
    const targetAgent = sampleAgent({
      id: seeded.agentId,
      provider: "codex/gpt-6.1-sol",
      status: "idle",
      activeTurn: null,
      updatedAt: new Date().toISOString(),
      cwd: "/work/inv5",
      labels: { "folio.task_id": taskId },
      workspaceId: ctx.desk.store.runs.getStageRun(runId)?.paseo_workspace_id ?? "workspace_1",
    });
    ctx.session.agents = [targetAgent];
    ctx.session.idleOpener = { messageId: "previous-prompt" };
    ctx.session.emitAgents();
    await until(() => ctx.desk.store.runs.getStageRun(runId)?.pending_switch_json == null, "withheld settlement");
    await settle();
    const after = ctx.desk.store.runs.getStageRun(runId)!;
    expect(after.resource_resume_json).toBeNull();
    expect(after.pending_switch_json).toBeNull();
    expect(after.outage_delivery_blocked_at).toBeNull();
    expect(ctx.desk.store.tasks.getTask(taskId)).toMatchObject({ slot_wait_seq: null, slot_continuation: 0 });
    expect(after.status).toBe("awaiting_delivery");
    expect(after.error ?? "").toContain("未另建代理");
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);
    expect(ctx.desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "outage_delivery_resumed")).toBe(false);

    const events = ctx.desk.store.db.prepare("SELECT outcome, reason_code FROM model_switch_events WHERE task_id = ?").all(taskId) as Array<{ outcome: string; reason_code: string }>;
    expect(events).toContainEqual(expect.objectContaining({ outcome: "failed", reason_code: "provider_switch_unverified" }));
  });

  it("keeps a claimed continue switch's intent and wait order while the source is busy, then re-admits it after a source error observation", async () => {
    const ctx = await setupEnv({ hostWeight: 1 });
    const { taskId, runId } = await startTask(ctx, "Busy Claimed Switch");
    const seeded = seedContinueState(ctx, {
      taskId, runId, pendingId: "intent-A", resumeId: "resume-B", resumePhase: "queued", slotWaitSeq: 11,
    });
    const flow = resourceFlow(ctx);
    const claimed = ctx.desk.store.transaction(() => flow.claimQueuedInTx(
      taskId, runId, ctx.desk.engine.slotWaitEligibility(), new Date().toISOString(),
    ));
    if (!claimed) throw new Error("expected queued continue switch claim");
    expect(claimed.record).toMatchObject({ phase: "sending", messageId: "resume-B" });
    expect(ctx.desk.store.tasks.getTask(taskId)?.slot_wait_seq).toBe(11);

    const now = new Date().toISOString();
    const busyAgent = sampleAgent({
      id: seeded.agentId,
      provider: "antigravity/claude",
      status: "running",
      activeTurn: { turnId: "external-turn", startedAt: now },
      updatedAt: now,
      cwd: "/work/inv5",
    });
    ctx.session.agents = [busyAgent];
    await flow.dispatchClaimedResume(claimed);
    await settle();

    const busy = ctx.desk.store.runs.getStageRun(runId)!;
    expect(busy.status).toBe("running");
    expect(ctx.desk.store.tasks.getTask(taskId)).toMatchObject({ workflow_state: "running", slot_wait_seq: 11 });
    expect(parsePendingSwitch(busy.pending_switch_json)).toMatchObject({
      transport: "continue", phase: "intent", messageId: "resume-B", nonce: "resume-B",
    });
    expect(parsedResume(busy.resource_resume_json)).toMatchObject({ phase: "queued", messageId: "resume-B" });
    expect(computeUsageSnapshot(ctx.desk.store).holdingsByTaskId.get(taskId)?.holdRun).toBe(true);
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);

    const errorAgent = sampleAgent({
      id: seeded.agentId,
      provider: "antigravity/claude",
      status: "error",
      activeTurn: null,
      lastError: "429 rate limit",
      updatedAt: new Date().toISOString(),
      cwd: "/work/inv5",
    });
    ctx.session.agents = [errorAgent];
    ctx.session.emitAgents();
    await until(() => ctx.session.providerSwitches.length === 1 && ctx.desk.store.runs.getStageRun(runId)?.pending_switch_json == null, "queued continue dispatch after source error");
    const settled = ctx.desk.store.runs.getStageRun(runId)!;
    expect(ctx.session.providerSwitches[0]).toMatchObject({ provider: "codex/gpt-6.1-sol", messageId: "resume-B" });
    expect(settled.provider).toBe("codex/gpt-6.1-sol");
    expect(settled.candidate_index).toBe(1);
    expect(settled.pending_switch_json).toBeNull();
    expect(settled.resource_resume_json).toBeNull();
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);
  });

  it("preserves a persisted continue switch plan when the authoritative source awaits permissions", async () => {
    const ctx = await setupEnv({ hostWeight: 1 });
    const { taskId, runId } = await startTask(ctx, "Permission Claimed Switch");
    const seeded = seedContinueState(ctx, {
      taskId, runId, pendingId: "intent-perm-A", resumeId: "resume-perm-B", resumePhase: "queued", slotWaitSeq: 17,
    });
    const flow = resourceFlow(ctx);
    const claimed = ctx.desk.store.transaction(() => flow.claimQueuedInTx(
      taskId, runId, ctx.desk.engine.slotWaitEligibility(), new Date().toISOString(),
    ));
    if (!claimed) throw new Error("expected queued continue switch claim");

    const now = new Date().toISOString();
    const permissionAgent = sampleAgent({
      id: seeded.agentId,
      provider: "antigravity/claude",
      status: "error",
      activeTurn: null,
      pendingPermissions: [{ id: "perm_switch_recovery", name: "shell", kind: "exec", title: "需要人处理权限", description: null }],
      attentionReason: "permission",
      updatedAt: now,
      cwd: "/work/inv5",
    });
    ctx.session.agents = [permissionAgent];
    await flow.dispatchClaimedResume(claimed);
    await settle();

    const after = ctx.desk.store.runs.getStageRun(runId)!;
    expect(parsePendingSwitch(after.pending_switch_json)).toMatchObject({
      transport: "continue", phase: "intent", messageId: "resume-perm-B", nonce: "resume-perm-B",
    });
    expect(ctx.desk.store.tasks.getTask(taskId)?.workflow_state).toBe("blocked");
    expect(ctx.desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "permission")).toBe(true);
    expect(parsedResume(after.resource_resume_json)).toMatchObject({ phase: "queued", messageId: "resume-perm-B" });
    expect(ctx.desk.store.tasks.getTask(taskId)?.slot_wait_seq).toBe(17);
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);

    const released = { ...permissionAgent, pendingPermissions: [], attentionReason: null };
    ctx.session.agents = [released];
    ctx.session.emitAgents();
    await until(() => ctx.desk.store.runs.getStageRun(runId)?.pending_switch_json == null, "permission release and switch admission");
    expect(ctx.session.providerSwitches).toHaveLength(1);
    expect(ctx.session.providerSwitches[0]).toMatchObject({ provider: "codex/gpt-6.1-sol", messageId: "resume-perm-B" });
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);
  });

  it("settles a resumed landed continue switch as not_sent when bridge.send definitely did not send, without an unknown", async () => {
    const ctx = await setupEnv({ hostWeight: 1 });
    const { taskId, runId } = await startTask(ctx, "Resumed Landed Continue");
    const seeded = seedContinueState(ctx, {
      taskId,
      runId,
      pendingId: "resume-landed",
      resumeId: "resume-landed",
      pendingPhase: "landed",
      resumePhase: "sending",
      preSwitchOpenerId: "previous-prompt",
      provider: "codex/gpt-6.1-sol",
      candidateIndex: 1,
      slotWaitSeq: 23,
    });
    const run = ctx.desk.store.runs.getStageRun(runId)!;
    const targetAgent = sampleAgent({
      id: seeded.agentId,
      provider: "codex/gpt-6.1-sol",
      status: "idle",
      activeTurn: null,
      updatedAt: new Date().toISOString(),
      cwd: "/work/inv5",
      labels: { "folio.task_id": taskId },
      workspaceId: run.paseo_workspace_id ?? "workspace_1",
    });
    ctx.session.agents = [targetAgent];
    ctx.session.idleOpener = { messageId: "previous-prompt" };
    let sendAttempts = 0;
    ctx.session.onSendStarted = () => { sendAttempts += 1; };
    ctx.session.failSend = Object.assign(new Error("Transport not connected"), { code: "not_live" });

    await resourceFlow(ctx).recoverSendingResumesOnStartup();
    await settle();

    const after = ctx.desk.store.runs.getStageRun(runId)!;
    expect(sendAttempts).toBe(1);
    expect(after.resource_resume_json).toBeNull();
    expect(parsedResume(after.resource_resume_json)).toBeNull();
    expect(after.pending_switch_json).toBeNull();
    expect(ctx.session.sends).toHaveLength(0);
    expect(ctx.session.providerSwitches).toHaveLength(0);
    expect(ctx.session.creates).toHaveLength(1);
    expect(ctx.desk.store.collaboration.listActivity(taskId).some((row) => row.kind === "outage_delivery_resumed")).toBe(false);
  });
});
