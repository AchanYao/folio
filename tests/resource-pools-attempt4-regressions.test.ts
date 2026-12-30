import { afterEach, describe, expect, it } from "vitest";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { parsePendingSwitch, type PendingSwitch } from "../server/domain/workflow/model-switch-state.js";
import { readModelSwitchConfig, saveModelSwitchConfig } from "../server/model-switch.js";
import type { OpenedFolio } from "../server/open.js";
import {
  authed,
  bindRunToken,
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

async function agentReq(desk: OpenedFolio, token: string, method: string, urlPath: string, body?: unknown) {
  const payload = withStoredVersion(desk.store, method, urlPath, body);
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

function parsedResume(json: string | null | undefined) {
  const parsed = parseResourceResumeJson(json);
  expect(parsed.ok).toBe(true);
  return parsed.ok ? parsed.resume : null;
}

function agentStage(name: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    kind: "agent",
    position,
    promptTemplate: `${name} instructions`,
    autoAdvance: true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

async function settle(rounds = 8, ms = 15): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

async function setupBase(hostCapacity = 6) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_main";
  session.creationLifecycle = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const hostId = (await (await req(desk, auth, "POST", "/api/connections", {
    name: "Mac Studio",
    url: "ws://127.0.0.1:6767/ws",
  })).json() as { connection: { id: string } }).connection.id;
  await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {});
  upsertResourcePool(desk.store, {
    name: "Mac Studio",
    scope: "host",
    targetId: hostId,
    capacity: hostCapacity,
    release: "run",
  });
  const projectId = (await (await req(desk, auth, "POST", "/api/projects", {
    name: "Atlas",
    defaultConnectionId: hostId,
    defaultCwd: "/work/atlas",
  })).json() as { project: { id: string } }).project.id;
  return { desk, auth, session, hostId, projectId };
}

describe("Attempt 4 send-back regression suite (#C17 R3-B1, R3-B2, and Polish #2/#3/#4)", () => {
  it("R3-B1 + Polish #3: provider-continue never auto-resends on unknown, settles unknown on openingPrompt proof, clears pending_switch_json on reconcile/rejection, preserves outage block on parkContinue, and aligns intent messageId", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(6);
    session.providerSwitchSupported = true;
    saveModelSwitchConfig(desk.store, readModelSwitchConfig(desk.store).version, {
      ...readModelSwitchConfig(desk.store),
      enabled: true,
      sameProviderMode: "in_place_only",
      crossProviderMode: "continue_first",
      globalFallbackChain: [{ provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null }],
    }, new Date().toISOString());

    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Cross Provider Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, {
        hostWeight: 2,
        modelCandidates: [
          { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
          { provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null },
        ],
      })],
    })).json() as { template: { id: string } }).template.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Continue Unknown Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await settle();
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    const now = new Date().toISOString();
    const connGen = desk.store.connections.getConnection(hostId)!.endpoint_generation;
    const msgId = `switch-model:${run.id}:c0:h0:turn_u1`;

    const pendingContinue: PendingSwitch = {
      nonce: msgId,
      messageId: msgId,
      targetCandidateIndex: 1,
      targetProvider: "codex/gpt-6.1-sol",
      targetModeId: null,
      targetThinkingOptionId: null,
      newTokenId: "",
      newTokenHash: "",
      reason: "429 rate limit",
      lastMessage: null,
      oldAgentId: run.paseo_agent_id!,
      transport: "continue",
      phase: "armed",
      resumed: false,
      fromModeId: null,
      fromThinkingOptionId: null,
      toModeId: null,
      toThinkingOptionId: null,
      source: "stage_candidate",
      ruleId: "rate_limit",
      ruleName: "限流",
    };
    const unknownResume = {
      kind: "switch_model" as const,
      messageId: msgId,
      sourceRef: "turn_u1",
      connectionId: hostId,
      endpointGeneration: connGen,
      agentId: run.paseo_agent_id!,
      phase: "unknown" as const,
      updatedAt: now,
      unknownSince: now,
    };
    desk.store.runs.updateStageRun(run.id, {
      status: "awaiting_delivery",
      pending_switch_json: JSON.stringify(pendingContinue),
      resource_resume_json: JSON.stringify(unknownResume),
      updated_at: now,
    });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: now });

    const modelSwitch = (desk.engine as unknown as {
      flows: { modelSwitch: {
        settleObservedProviderContinue(r: unknown, a: unknown, p: PendingSwitch): Promise<void>;
        handleFailure(input: unknown): Promise<void>;
      } };
    }).flows.modelSwitch;

    // 1) Agent is on target provider & idle, but openingPrompt does NOT match msgId:
    //    MUST NOT auto-resend bridge.send, MUST NOT spam model_switch_failed, MUST stay unknown!
    const targetIdleAgent = sampleAgent({
      id: run.paseo_agent_id!,
      provider: "codex/gpt-6.1-sol",
      status: "idle",
      cwd: "/work/atlas",
      labels: { "folio.task_id": taskId },
    });
    session.agents = session.agents.map((a) => (a.id === run.paseo_agent_id ? targetIdleAgent : a));
    session.emitAgents();
    session.idleOpener = { messageId: "some-other-prompt" };
    const sendsBefore = session.sends.length;
    const failedActsBefore = desk.store.collaboration.listActivity(taskId).filter((a) => a.kind === "model_switch_failed").length;

    await modelSwitch.settleObservedProviderContinue(desk.store.runs.getStageRun(run.id)!, targetIdleAgent, pendingContinue);
    expect(session.sends).toHaveLength(sendsBefore);
    expect(desk.store.collaboration.listActivity(taskId).filter((a) => a.kind === "model_switch_failed")).toHaveLength(failedActsBefore);
    expect(parsedResume(desk.store.runs.getStageRun(run.id)!.resource_resume_json)?.phase).toBe("unknown");
    expect(desk.store.runs.getStageRun(run.id)?.status).toBe("awaiting_delivery");

    // 2) Human reconciles unknown as not_sent -> MUST clear BOTH resource_resume_json AND matching continue pending_switch_json!
    const reconciled = await desk.engine.reconcileUnknownResume(taskId, "Owner", {
      expectedRunId: run.id,
      messageId: msgId,
      expectedUpdatedAt: now,
      outcome: "not_sent",
      reason: "Confirmed never sent",
    });
    expect(reconciled.outcome).toBe("not_sent");
    expect(desk.store.runs.getStageRun(run.id)?.resource_resume_json).toBeNull();
    expect(desk.store.runs.getStageRun(run.id)?.pending_switch_json).toBeNull();

    // 3) When openingPrompt DOES prove msgId was consumed during unknown -> settles resource_resume_json=null,
    //    clears pending_switch_json=null, and resumes run to running (no orphaned unknown on running!).
    desk.store.runs.updateStageRun(run.id, {
      status: "awaiting_delivery",
      provider: "omp/viate/grok-4.7",
      candidate_index: 0,
      fallback_history_json: "[]",
      pending_switch_json: JSON.stringify(pendingContinue),
      resource_resume_json: JSON.stringify(unknownResume),
      updated_at: now,
    });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: now });
    session.idleOpener = { messageId: msgId };
    await modelSwitch.settleObservedProviderContinue(desk.store.runs.getStageRun(run.id)!, targetIdleAgent, pendingContinue);
    const afterProof = desk.store.runs.getStageRun(run.id)!;
    expect(afterProof.status).toBe("running");
    expect(afterProof.provider).toBe("codex/gpt-6.1-sol");
    expect(afterProof.resource_resume_json).toBeNull();
    expect(afterProof.pending_switch_json).toBeNull();
    session.idleOpener = null;

    // 4) Polish #3: Pre-existing unsent `intent` pending_switch_json aligns messageId with preferredMessageId,
    //    AND when switchAgentProvider rejects (`accepted: false`), clears pending_switch_json & preserves outage_delivery_blocked_at!
    const oldIntent: PendingSwitch = { ...pendingContinue, phase: "intent", nonce: "stale_msg_id", messageId: "stale_msg_id" };
    const outageAt = "2026-12-26T12:00:00.000Z";
    desk.store.runs.updateStageRun(run.id, {
      status: "awaiting_delivery",
      provider: "omp/viate/grok-4.7",
      candidate_index: 0,
      fallback_history_json: "[]",
      pending_switch_json: JSON.stringify(oldIntent),
      resource_resume_json: null,
      outage_delivery_blocked_at: outageAt,
      updated_at: now,
    });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: now });
    // Authoritative source-session snapshot for replayed intent admission.
    const sourceAgent = sampleAgent({
      id: run.paseo_agent_id!,
      provider: "omp/viate/grok-4.7",
      status: "error",
      lastError: "429 rate limit exceeded",
      activeTurn: null,
      cwd: "/work/atlas",
      labels: { "folio.task_id": taskId },
      workspaceId: run.paseo_workspace_id ?? "workspace_1",
    });
    session.agents = session.agents.map((agent) => (agent.id === run.paseo_agent_id ? sourceAgent : agent));
    let capturedSwitchMsgId: string | null = null;
    const origSwitchProvider = session.switchAgentProvider.bind(session);
    session.switchAgentProvider = async (_agentId, options) => {
      capturedSwitchMsgId = options.messageId;
      session.agents = session.agents.map((agent) => agent.id === run.paseo_agent_id
        ? { ...agent, status: "idle", lastError: null } : agent);
      return { accepted: false, reason: "agent busy", agent: null, deliveryStatus: null };
    };
    const sendsBeforeReject = session.sends.length;
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(run.id)!,
      ticket: null,
      stage: desk.store.workflow.listTaskStages(taskId)[0]!,
      errorText: "429 rate limit exceeded",
      observedError: "429 rate limit exceeded",
      lastMessage: null,
      safeLastMessage: null,
      turnId: "turn_align_reject",
    });
    session.switchAgentProvider = origSwitchProvider;
    await settle(10);

    // Verify intent messageId was aligned to deterministic resumeRecord.messageId!
    expect(capturedSwitchMsgId).toBe(`switch-model:${run.id}:c0:h0:turn_align_reject`);
    // Rejection cleared stale pending_switch_json AND preserved outage_delivery_blocked_at so recheckDeferredConflict dispatched outage wake!
    expect(parsePendingSwitch(desk.store.runs.getStageRun(run.id)!.pending_switch_json)).toBeNull();
    expect(session.sends.slice(sendsBeforeReject).some((s) => s.messageId.startsWith(`outage-deliver-retry:${run.id}:`))).toBe(true);
  });

  it("R3-B2: requeueCreateRetry schedules exponential backoff on transient online RPC failure and recovers via creation-recovery even when paseo_unreachable_at is null", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(3);
    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Retry Backoff Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Backoff Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    const now = new Date().toISOString();
    desk.store.workflow.bindTaskTemplate(taskId, tpl, now);
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    const runId = "run_backoff_rpc";
    const connGen = desk.store.connections.getConnection(hostId)!.endpoint_generation;
    desk.store.runs.insertStageRun({
      id: runId, task_id: taskId, task_stage_id: stage.id, attempt: 1, candidate_index: 0,
      kind: "agent", status: "starting", connection_id: hostId, cwd: "/work/atlas", provider: "omp/viate/grok-4.7",
      paseo_endpoint_generation: connGen, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null,
      fallback_history_json: "[]", spawn_nonce: "nonce_rpc_1", unreconciled_nonce: "nonce_rpc_1",
      pending_switch_json: null, rejection_json: null, wake_at: null, delivery_summary: "", delivered_by: null,
      last_message: null, error: null, started_at: now, active_running_since: null, finished_at: null,
      updated_at: now, auto_reject_parked: 0,
    });
    // Seed an active run token (matching real lost-create state where original token is still open)
    bindRunToken(desk.store, runId);
    desk.store.runs.updateStageRun(runId, {
      paseo_unreachable_at: null,
      resource_resume_json: JSON.stringify({
        kind: "create_retry",
        messageId: `create-retry:${runId}:nonce_rpc_1`,
        sourceRef: "nonce_rpc_1",
        connectionId: hostId,
        endpointGeneration: connGen,
        agentId: null,
        phase: "queued",
        updatedAt: now,
      }),
      updated_at: now,
    });
    desk.store.tasks.updateTask(taskId, {
      status: "in_progress",
      workflow_state: "running",
      current_stage_id: stage.id,
      current_run_id: runId,
      slot_wait_seq: 1,
      updated_at: now,
    });

    // Fail the FIRST two listAgents calls (transient online RPC failures while paseo_unreachable_at is null!),
    // then let subsequent calls succeed. Backoff timer + creation-recovery MUST recover without manual intervention!
    let listFailuresRemaining = 2;
    const origList = session.listAgents.bind(session);
    session.listAgents = async (options) => {
      if (!options?.includeArchived && listFailuresRemaining > 0) {
        listFailuresRemaining -= 1;
        throw new Error("transient daemon rpc timeout");
      }
      return origList(options);
    };

    // Kick initial drain -> hits transient RPC error -> requeues with exponential backoff (NOT tight spin, NOT permanent stall!)
    await desk.engine.drainWaitingSlots(projectId);
    // Immediately after first failure, run is back in phase="queued" (not stuck in sending) and still online (paseo_unreachable_at === null)
    expect(parsedResume(desk.store.runs.getStageRun(runId)?.resource_resume_json)?.phase).toBe("queued");
    expect(desk.store.runs.getStageRun(runId)?.paseo_unreachable_at).toBeNull();

    // Wait for exponential backoff retries (25ms -> 50ms -> 100ms) to fire recoverStarting -> drain -> createAgent!
    for (let i = 0; i < 30; i += 1) {
      if (desk.store.runs.getStageRun(runId)?.paseo_agent_id) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    session.listAgents = origList;

    const recovered = desk.store.runs.getStageRun(runId)!;
    expect(recovered.paseo_agent_id).toBeTruthy();
    expect(recovered.spawn_nonce).not.toBe("nonce_rpc_1");
    expect(recovered.resource_resume_json).toBeNull();
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("running");

    // Also verify non-unreachable early exit (`holdForRecovery(..., false)` / `paseo_unreachable_at === null` during spawnAgent):
    // runCreateRetryWithSafetyNet requeues with backoff, recoverStarting does NOT clearRetry prematurely, and recovers once unblocked!
    const close1 = await req(desk, auth, "POST", `/api/tasks/${taskId}/close`, {
      reason: "free host",
      expectedRunId: runId,
    });
    expect(close1.status).toBe(200);
    await settle();
    const task2Id = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Early Exit Backoff", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    desk.store.workflow.bindTaskTemplate(task2Id, tpl, now);
    const stage2 = desk.store.workflow.listTaskStages(task2Id)[0]!;
    const run2Id = "run_backoff_early_exit";
    desk.store.runs.insertStageRun({
      id: run2Id, task_id: task2Id, task_stage_id: stage2.id, attempt: 1, candidate_index: 0,
      kind: "agent", status: "starting", connection_id: hostId, cwd: "/work/atlas", provider: "omp/viate/grok-4.7",
      paseo_endpoint_generation: connGen, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null,
      fallback_history_json: "[]", spawn_nonce: "nonce_early_1", unreconciled_nonce: "nonce_early_1",
      pending_switch_json: null, rejection_json: null, wake_at: null, delivery_summary: "", delivered_by: null,
      last_message: null, error: null, started_at: now, active_running_since: null, finished_at: null,
      updated_at: now, auto_reject_parked: 0,
    });
    bindRunToken(desk.store, run2Id);
    desk.store.runs.updateStageRun(run2Id, {
      paseo_unreachable_at: null,
      resource_resume_json: JSON.stringify({
        kind: "create_retry",
        messageId: `create-retry:${run2Id}:nonce_early_1`,
        sourceRef: "nonce_early_1",
        connectionId: hostId,
        endpointGeneration: connGen,
        agentId: null,
        phase: "queued",
        updatedAt: now,
      }),
      updated_at: now,
    });
    desk.store.tasks.updateTask(task2Id, {
      status: "in_progress",
      workflow_state: "running",
      current_stage_id: stage2.id,
      current_run_id: run2Id,
      slot_wait_seq: 2,
      updated_at: now,
    });

    // Simulate non-unreachable early exit on first spawnAgent attempt (leaves spawn_nonce unchanged & paseo_unreachable_at === null)
    const creationFlow = (desk.engine as unknown as {
      flows: { creation: { spawnAgent(r: unknown, t: string, countRetry?: boolean): Promise<void> } };
    }).flows.creation;
    const origSpawn = creationFlow.spawnAgent.bind(creationFlow);
    let skipFirstSpawn = true;
    creationFlow.spawnAgent = async (r, t, countRetry) => {
      if (skipFirstSpawn) {
        skipFirstSpawn = false;
        return;
      }
      return origSpawn(r, t, countRetry);
    };

    await desk.engine.drainWaitingSlots(projectId);
    expect(parsedResume(desk.store.runs.getStageRun(run2Id)?.resource_resume_json)?.phase).toBe("queued");
    expect(desk.store.runs.getStageRun(run2Id)?.paseo_unreachable_at).toBeNull();

    for (let i = 0; i < 30; i += 1) {
      if (desk.store.runs.getStageRun(run2Id)?.paseo_agent_id) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    creationFlow.spawnAgent = origSpawn;
    expect(desk.store.runs.getStageRun(run2Id)?.paseo_agent_id).toBeTruthy();
    expect(desk.store.runs.getStageRun(run2Id)?.resource_resume_json).toBeNull();
  });

  it("Polish #2 & #4: in_place accepted ACK settles unknown on cross-generation disconnect (not not_sent), and unprotected template custom start succeeds even when project has a project auto-pool", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(6);

    // Polish #4: Add a project-scoped auto-pool to Atlas, create an UNPROTECTED template and a PROTECTED workflow-pool template.
    upsertResourcePool(desk.store, {
      name: "Atlas Project Auto Pool",
      scope: "project",
      targetId: projectId,
      capacity: 2,
      release: "run",
    });
    const plainTplId = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Plain Unprotected Template",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Plain Work", 0)],
    })).json() as { template: { id: string } }).template.id;
    const wfProtectedTplId = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Workflow Pool Template",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Protected Work", 0)],
    })).json() as { template: { id: string } }).template.id;
    upsertResourcePool(desk.store, {
      name: "Workflow Auto Pool",
      scope: "workflow",
      targetId: wfProtectedTplId,
      capacity: 1,
      release: "run",
    });

    const tokRes = await req(desk, auth, "POST", "/api/tokens", {
      name: "Workflow No Config",
      permissions: ["tasks:read", "tasks:write", "workflow:write"],
    });
    expect(tokRes.status).toBe(201);
    const noConfigToken = (await tokRes.json() as { secret: string }).secret;

    // Task bound to UNPROTECTED template in a project WITH a project auto-pool:
    // custom start with plain stages MUST succeed (200, NOT false 403)!
    const plainTaskId = (await (await req(desk, auth, "POST", "/api/tasks", {
      title: "Plain Template Custom Start",
      projectId,
      templateId: plainTplId,
    })).json() as { task: { id: string } }).task.id;
    const plainCustomStart = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${plainTaskId}/start`, {
      stages: [agentStage("Custom Plain", 0)],
    });
    expect(plainCustomStart.status, await plainCustomStart.clone().text()).toBe(200);

    // Task bound to WORKFLOW-POOL protected template: custom start without config:write MUST still return 403!
    const wfTaskId = (await (await req(desk, auth, "POST", "/api/tasks", {
      title: "Workflow Pool Custom Start",
      projectId,
      templateId: wfProtectedTplId,
    })).json() as { task: { id: string } }).task.id;
    const wfCustomStart = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${wfTaskId}/start`, {
      stages: [agentStage("Strip Workflow Pool", 0)],
    });
    expect(wfCustomStart.status).toBe(403);

    // Polish #2: in_place send returns "accepted" while connection generation bumps mid-flight -> settles "unknown" (NOT "not_sent")!
    saveModelSwitchConfig(desk.store, readModelSwitchConfig(desk.store).version, {
      ...readModelSwitchConfig(desk.store),
      enabled: true,
      sameProviderMode: "in_place_only",
      globalFallbackChain: [{ provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null }],
    }, new Date().toISOString());
    const switchTplId = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "InPlace ACK Gen Flip",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Switch", 0, {
        modelCandidates: [
          { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
          { provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null },
        ],
      })],
    })).json() as { template: { id: string } }).template.id;
    const switchTaskId = (await (await req(desk, auth, "POST", "/api/tasks", {
      title: "InPlace CrossGen ACK",
      projectId,
      templateId: switchTplId,
    })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${switchTaskId}/start`, {})).status).toBe(200);
    await settle();
    const sRun = desk.store.runs.getStageRun(desk.store.tasks.getTask(switchTaskId)!.current_run_id!)!;
    const now = new Date().toISOString();
    desk.store.runs.updateStageRun(sRun.id, { status: "awaiting_delivery", resource_resume_json: null, updated_at: now });
    desk.store.tasks.updateTask(switchTaskId, { workflow_state: "awaiting_delivery", updated_at: now });

    // Capture current observation generation, then simulate endpoint retarget right during bridge.send ACK!
    const origSend = session.send.bind(session);
    session.send = async (agentId, text, options) => {
      await origSend(agentId, text, options);
      // Endpoint generation bumps right as ACK arrives!
      desk.store.db.prepare("UPDATE connections SET endpoint_generation = endpoint_generation + 1 WHERE id = ?").run(hostId);
    };
    const modelSwitch = (desk.engine as unknown as {
      flows: { modelSwitch: { handleFailure(input: unknown): Promise<void> } };
    }).flows.modelSwitch;
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(sRun.id)!,
      ticket: null,
      stage: desk.store.workflow.listTaskStages(switchTaskId)[0]!,
      errorText: "429 rate limit exceeded",
      observedError: "429 rate limit exceeded",
      lastMessage: null,
      safeLastMessage: null,
      turnId: "turn_ack_retarget",
    });
    session.send = origSend;

    // MUST settle to "unknown" (preserving run reservation for human check, NEVER wiped to "not_sent")!
    expect(parsedResume(desk.store.runs.getStageRun(sRun.id)?.resource_resume_json)?.phase).toBe("unknown");
  });
});
