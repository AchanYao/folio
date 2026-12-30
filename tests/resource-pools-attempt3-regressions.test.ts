import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { paseoTestDrivers } from "./execution-engine-fixture.js";
import { parseResourceResumeJson } from "@shared/resource-pools.js";
import { evaluateUnifiedAdmission } from "../server/domain/resource-pools/admission.js";
import { presentResourceResumeForTask } from "../server/domain/resource-pools/resume.js";
import { saveSchedulingSettings, readSchedulingSettings } from "../server/domain/resource-pools/settings.js";
import { buildInbox } from "../server/domain/inbox.js";
import { readModelSwitchConfig, saveModelSwitchConfig } from "../server/model-switch.js";
import { RESOURCE_MIGRATION_SETTING_KEY } from "../server/store/settings.js";
import { applyResourceMigration } from "../server/resource-migration/apply.js";
import { previewResourceMigration } from "../server/resource-migration/evaluate.js";
import { dispatchQueuedCreateRetry } from "../server/domain/workflow/resource-resume-senders.js";
import { admitModelSwitchInTx } from "../server/domain/workflow/model-switch-resume.js";
import { FolioStore } from "../server/store/index.js";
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
const tempDirs: string[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) {
    await desk.close();
    await cleanup(desk.root);
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

async function createToken(desk: OpenedFolio, auth: Auth, name: string, permissions: string[]): Promise<string> {
  const res = await req(desk, auth, "POST", "/api/tokens", { name, permissions });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json() as { secret: string }).secret;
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

function parsedResume(json: string | null | undefined) {
  const parsed = parseResourceResumeJson(json);
  expect(parsed.ok).toBe(true);
  return parsed.ok ? parsed.resume : null;
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function setupBase(hostCapacity = 3, policy: "continue_current" | "earlier_first" = "continue_current") {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_main";
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const hostId = (await (await req(desk, auth, "POST", "/api/connections", {
    name: "Mac Studio",
    url: "ws://127.0.0.1:6767/ws",
  })).json() as { connection: { id: string } }).connection.id;
  await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {});
  const hostPool = upsertResourcePool(desk.store, {
    name: "Mac Studio",
    scope: "host",
    targetId: hostId,
    capacity: hostCapacity,
    release: "run",
  });
  if (policy !== "continue_current") {
    const cur = readSchedulingSettings(desk.store);
    saveSchedulingSettings(desk.store, { schedulingPolicy: policy, version: cur.version }, new Date().toISOString());
  }
  const projectId = (await (await req(desk, auth, "POST", "/api/projects", {
    name: "Atlas",
    defaultConnectionId: hostId,
    defaultCwd: "/work/atlas",
  })).json() as { project: { id: string } }).project.id;
  return { desk, auth, session, hostId, hostPool, projectId };
}

describe("Attempt 3 send-back regression suite (#C14 R2-B1..B6 + Important #1..#5)", () => {
  it("R2-B1a: stage_waits + earlier_first batch fairness stops Task A continuation from jumping ahead of older stage_waits waiter Task B", async () => {
    const { desk, auth, session, projectId } = await setupBase(3, "earlier_first");
    const tplA = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Flow A",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        agentStage("S0", 0, { hostWeight: 3 }),
        agentStage("S1", 1, { hostWeight: 3 }),
      ],
    })).json() as { template: { id: string } }).template.id;
    const tplB = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Flow B",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Waiter", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    // Create Task B FIRST (older created_at), then Task A (newer created_at).
    const taskB = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Older Waiter B", projectId, templateId: tplB })).json() as { task: { id: string } }).task.id;
    const taskA = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Newer Producer A", projectId, templateId: tplA })).json() as { task: { id: string } }).task.id;
    desk.store.db.prepare("UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(taskB);
    desk.store.db.prepare("UPDATE tasks SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(taskA);

    // Start Task A (runs S0, uses 3/3) and bind Task B into active stage_waits on A's S0 stage.delivered.
    expect((await req(desk, auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await settle();
    const stageA0 = desk.store.workflow.listTaskStages(taskA)[0]!;
    const runA0 = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    // Start Task B briefly then have it wait_for_task_events on A's S0 delivery.
    // Free capacity momentarily to start B or bind B's template and wait via API.
    const curCfg = readSchedulingSettings(desk.store);
    saveSchedulingSettings(desk.store, {
      schedulingPolicy: curCfg.schedulingPolicy,
      version: curCfg.version,
      resourcePools: curCfg.resourcePools.map((p) => ({ ...p, capacity: 6 })),
    }, new Date().toISOString());
    expect((await req(desk, auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    await settle();
    const runB0 = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskB)!.current_run_id!)!;
    const tokenB = bindRunToken(desk.store, runB0.id);
    const waitRes = await agentReq(desk, tokenB, "POST", `/api/agent/v1/tasks/${taskB}/stage-wait`, {
      reason: "wait for A S0",
      conditions: [{ targetTaskId: taskA, eventType: "stage.delivered", targetStageId: stageA0.id }],
    });
    expect(waitRes.status, await waitRes.clone().text()).toBe(200);
    // Idle Task B's agent so it transitions from running -> waiting_dependencies!
    session.agents = session.agents.map((a) => (a.id === runB0.paseo_agent_id ? { ...a, status: "idle", waitingOn: 0 } : a));
    session.emitAgents();
    while (session.pendingWaitCount() > 0) {
      session.releaseWait({ status: "idle", error: null, lastMessage: "waiting" });
    }
    await settle(10);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_dependencies");

    // Restore host capacity to 3 so only ONE of (Task A S1, Task B) can run at once.
    const cfg2 = readSchedulingSettings(desk.store);
    saveSchedulingSettings(desk.store, {
      schedulingPolicy: cfg2.schedulingPolicy,
      version: cfg2.version,
      resourcePools: cfg2.resourcePools.map((p) => ({ ...p, capacity: 3 })),
    }, new Date().toISOString());

    // Deliver A S0 -> unlocks B via stage_waits AND advances A to S1 in the same batch.
    const tokenA = bindRunToken(desk.store, runA0.id);
    const deliverRes = await agentReq(desk, tokenA, "POST", `/api/agent/v1/tasks/${taskA}/deliver`, {
      stageRunId: runA0.id,
      summary: "S0 done",
    });
    expect(deliverRes.status, await deliverRes.clone().text()).toBe(200);
    await settle(12);

    // Under earlier_first, older Task B must win the 3-pt host and newer Task A S1 must wait!
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("waiting_slot");
  });

  it("R2-B1b: immediately-due delay successor reserves unlockBatchSeq for blocks dependent under earlier_first", async () => {
    const { desk, auth, projectId } = await setupBase(3, "earlier_first");
    const tplA = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Delay Flow A",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        agentStage("S0", 0, { hostWeight: 3 }),
        { name: "D1", kind: "delay", position: 1, waitUntil: "2020-01-01T00:00:00.000Z", autoAdvance: true },
        agentStage("S2", 2, { hostWeight: 3 }),
      ],
    })).json() as { template: { id: string } }).template.id;
    const tplB = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Blocked Flow B",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Run B", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    const taskB = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Older Blocked B", projectId, templateId: tplB })).json() as { task: { id: string } }).task.id;
    const taskA = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Newer Delay A", projectId, templateId: tplA })).json() as { task: { id: string } }).task.id;
    desk.store.db.prepare("UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(taskB);
    desk.store.db.prepare("UPDATE tasks SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(taskA);

    expect((await req(desk, auth, "POST", `/api/tasks/${taskA}/start`, {})).status).toBe(200);
    await settle();
    const stageA0 = desk.store.workflow.listTaskStages(taskA)[0]!;
    const runA0 = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;

    // Link A blocks B until A's S0 is delivered, then start B (parks in waiting_dependencies).
    const linkRes = await req(desk, auth, "POST", `/api/tasks/${taskA}/links`, {
      targetTaskId: taskB,
      relation: "blocks",
      unlockStageId: stageA0.id,
    });
    expect(linkRes.status, await linkRes.clone().text()).toBe(201);
    expect((await req(desk, auth, "POST", `/api/tasks/${taskB}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_dependencies");

    // Deliver A S0 -> immediately-due delay D1 auto-delivers into S2, sharing unlockBatchSeq with B.
    const tokenA = bindRunToken(desk.store, runA0.id);
    const deliverRes = await agentReq(desk, tokenA, "POST", `/api/agent/v1/tasks/${taskA}/deliver`, {
      stageRunId: runA0.id,
      summary: "S0 delivered before 0s delay",
    });
    expect(deliverRes.status, await deliverRes.clone().text()).toBe(200);
    await settle(14);

    // Older Task B wins the 3-pt host; Task A S2 waits in waiting_slot.
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("waiting_slot");
  });

  it("Important #1 + #3: admission marks realRem>=need && simRem<need as cause=order while still guarding later small tasks, and drain isolates broken queued stages", async () => {
    const { desk, auth, hostId, projectId } = await setupBase(6, "earlier_first");
    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Weights",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    // Seed 3 waiting_slot tasks with zero live runs (realRem = 6):
    // T1 (seq 1, need 4 via custom weight? Use host cap 4: T1 need 3, T2 need 3, T3 need 1 -> realRem=4).
    const cfg = readSchedulingSettings(desk.store);
    saveSchedulingSettings(desk.store, {
      schedulingPolicy: cfg.schedulingPolicy,
      version: cfg.version,
      resourcePools: cfg.resourcePools.map((p) => ({ ...p, capacity: 4 })),
    }, new Date().toISOString());

    const makeWaiting = async (title: string, weight: number, seq: number) => {
      const id = (await (await req(desk, auth, "POST", "/api/tasks", { title, projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
      const now = new Date().toISOString();
      desk.store.workflow.bindTaskTemplate(id, tpl, now);
      const stage = desk.store.workflow.listTaskStages(id)[0]!;
      desk.store.db.prepare("UPDATE task_stages SET host_weight = ? WHERE id = ?").run(weight, stage.id);
      desk.store.tasks.updateTask(id, { workflow_state: "waiting_slot", current_stage_id: stage.id, slot_wait_seq: seq, updated_at: now });
      return id;
    };

    const t1 = await makeWaiting("T1-admissible-3", 3, 1);
    const t2 = await makeWaiting("T2-order-yield-3", 3, 2);
    const t3 = await makeWaiting("T3-small-1", 1, 3);

    const evalRes = evaluateUnifiedAdmission(desk.store, {
      eligibility: {
        isConnectionReady: () => true,
        isHumanBlocked: () => false,
        hasUnmetBlocks: () => false,
        hasPendingBrief: () => false,
        hasPendingPermissions: () => false,
        maxCreateRetries: 2,
      },
    });
    expect(evalRes.byTaskId.get(t1)?.admissible).toBe(true);
    // T2 has realRem=4 >= 3, simRem=1 < 3 -> cause MUST be "order" (not contradictory "capacity")!
    const eval2 = evalRes.byTaskId.get(t2)!;
    expect(eval2.admissible).toBe(false);
    expect(eval2.missing[0]?.cause).toBe("order");
    // T2 STILL guarded the host pool so T3 (need 1 <= simRem 1) cannot jump ahead of T2!
    const eval3 = evalRes.byTaskId.get(t3)!;
    expect(eval3.admissible).toBe(false);
    expect(eval3.missing[0]?.cause).toBe("order");

    // Important #3: an unclaimable waiting_slot task (missing stage) must NOT abort drain or starve later tasks.
    const brokenTask = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Broken", projectId })).json() as { task: { id: string } }).task.id;
    desk.store.tasks.updateTask(brokenTask, {
      workflow_state: "waiting_slot",
      slot_wait_seq: 0,
      current_stage_id: "tstg_nonexistent",
      updated_at: new Date().toISOString(),
    });
    // Drain should skip brokenTask (seq 0) and launch T1 (seq 1) cleanly on hostId.
    await desk.engine.drainWaitingSlots(projectId);
    await settle();
    expect(desk.store.tasks.getTask(t1)?.workflow_state).toBe("running");
    expect(desk.store.runs.listStageRuns(t1)[0]?.connection_id).toBe(hostId);

    // Important #2: dispatch_task clears stale slot_wait_seq/slot_continuation before materializing next stage!
    const dispTpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Dispatch Clear",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Triage", 0, { hostWeight: 0, allowAgentDispatch: true })],
    })).json() as { template: { id: string } }).template.id;
    const dispTaskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Dispatch Stale Seq", projectId, templateId: dispTpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${dispTaskId}/start`, {})).status).toBe(200);
    await settle();
    const dispRunId = desk.store.tasks.getTask(dispTaskId)!.current_run_id!;
    desk.store.tasks.updateTask(dispTaskId, { slot_wait_seq: 99, slot_continuation: 1, updated_at: new Date().toISOString() });
    const dispToken = bindRunToken(desk.store, dispRunId);
    const dispRes = await agentReq(desk, dispToken, "POST", `/api/agent/v1/tasks/${dispTaskId}/dispatch`, {
      expectedRunId: dispRunId,
      action: "run_direct",
      reason: "dispatch with stale seq",
      projectId,
      stages: [agentStage("Direct", 0)],
    });
    expect(dispRes.status, await dispRes.clone().text()).toBe(200);
    // Stale slot_wait_seq=99 and slot_continuation=1 were cleared before materializing (fresh wait seq assigned instead of 99)!
    expect(desk.store.tasks.getTask(dispTaskId)?.slot_wait_seq).not.toBe(99);
    expect(desk.store.tasks.getTask(dispTaskId)?.slot_continuation).toBe(0);
  });

  it("R2-B2: create_retry restores workflow_state from blocked on queue, holds sending during immediate retry, queues cross-host rebind as create_retry, adopts live directory hit, clears unreconciled_nonce on ledger snapshot, and drains on silenceUnreachable", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(3, "continue_current");
    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Retry Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    // 1) Occupy host capacity (3/3) with Blocker task.
    const blockerId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Blocker", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${blockerId}/start`, {})).status).toBe(200);
    await settle();

    // Create task R in disconnected starting state (workflow_state = "blocked", paseo_unreachable_at set, spawn_nonce set).
    const retryTaskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Retry Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    const now = new Date().toISOString();
    desk.store.workflow.bindTaskTemplate(retryTaskId, tpl, now);
    const retryStage = desk.store.workflow.listTaskStages(retryTaskId)[0]!;
    const retryRunId = "run_retry_test";
    desk.store.runs.insertStageRun({
      id: retryRunId,
      task_id: retryTaskId,
      task_stage_id: retryStage.id,
      attempt: 1,
      candidate_index: 0,
      kind: "agent",
      status: "starting",
      connection_id: hostId,
      cwd: "/work/atlas",
      provider: "omp/viate/grok-4.7",
      paseo_endpoint_generation: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      fallback_history_json: "[]",
      spawn_nonce: "nonce_lost_1",
      unreconciled_nonce: null,
      pending_switch_json: null,
      rejection_json: null,
      wake_at: null,
      delivery_summary: "",
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      active_running_since: null,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    desk.store.runs.updateStageRun(retryRunId, {
      paseo_unreachable_at: now,
      paseo_unreachable_reason: "与 Paseo 通信中断：断联",
      updated_at: now,
    });
    desk.store.tasks.updateTask(retryTaskId, {
      status: "blocked",
      workflow_state: "blocked",
      current_stage_id: retryStage.id,
      current_run_id: retryRunId,
      updated_at: now,
    });

    // R2-B2a: requestCreateRetry while host is full -> queues create_retry AND restores workflow_state="running" (no bogus permission inbox!).
    const resumeFlow = (desk.engine as unknown as {
      flows: {
        resourceResume: { requestCreateRetry(run: unknown): Promise<void> };
        observationsCommit: { silenceUnreachable(run: unknown): void };
      };
    }).flows.resourceResume;
    await resumeFlow.requestCreateRetry(desk.store.runs.getStageRun(retryRunId)!);

    const taskAfterQueue = desk.store.tasks.getTask(retryTaskId)!;
    const runAfterQueue = desk.store.runs.getStageRun(retryRunId)!;
    expect(taskAfterQueue.workflow_state).toBe("running");
    expect(taskAfterQueue.status).toBe("in_progress");
    expect(runAfterQueue.paseo_unreachable_at).toBeNull();
    expect(runAfterQueue.unreconciled_nonce).toBe("nonce_lost_1");
    expect(parsedResume(runAfterQueue.resource_resume_json)?.phase).toBe("queued");
    const inboxItems = buildInbox(desk.store).filter((item) => item.taskId === retryTaskId);
    expect(inboxItems.some((item) => item.reason === "permission")).toBe(false);

    // R2-B2d: Mark unreachable again while queued, free Blocker, then silenceUnreachable -> MUST trigger slot drain!
    desk.store.runs.updateStageRun(retryRunId, { paseo_unreachable_at: now, paseo_unreachable_reason: "outage", updated_at: now });
    desk.store.tasks.updateTask(retryTaskId, { status: "blocked", workflow_state: "blocked", updated_at: now });
    // Close Blocker to free capacity
    const closeBlocker = await req(desk, auth, "POST", `/api/tasks/${blockerId}/close`, {
      reason: "done",
      expectedRunId: desk.store.tasks.getTask(blockerId)!.current_run_id,
    });
    expect(closeBlocker.status, await closeBlocker.clone().text()).toBe(200);
    await settle();
    // Still blocked until silenceUnreachable clears it
    expect(desk.store.tasks.getTask(retryTaskId)?.workflow_state).toBe("blocked");

    // R2-B2c (directory hit): Put an agent matching spawn_nonce into live directory, then call dispatchQueuedCreateRetry directly
    // to verify adoptMatchedStart is called directly (not reconcileMissingSpawn which fails when ledger evicted!).
    const liveHit = sampleAgent({ id: "agt_found_live", status: "running", labels: { "folio.spawn_nonce": "nonce_lost_1", "folio.run_id": retryRunId, "folio.task_id": retryTaskId } });
    const adoptSpy = vi.fn().mockReturnValue(true);
    const reconcileMissingSpy = vi.fn();
    const drainSpy = vi.fn();
    await dispatchQueuedCreateRetry({
      store: desk.store,
      drivers: paseoTestDrivers(desk.bridge),
      bridge: {
        ...desk.bridge,
        listAgentsLive: async () => [liveHit],
        inspectCreation: async () => ({ supported: true, snapshot: null }),
      } as never,
      observations: { ready: () => true, retry: () => undefined, clearRetry: () => undefined } as never,
      host: {
        stopped: () => false,
        stamp: () => new Date().toISOString(),
        adoptMatchedStart: adoptSpy,
        reconcileMissingSpawn: reconcileMissingSpy,
        scheduleSlotDrain: drainSpy,
        recheckDeferredConflict: () => undefined,
      } as never,
    }, desk.store.runs.getStageRun(retryRunId)!, retryStage, desk.store.tasks.getTask(retryTaskId)!, parsedResume(runAfterQueue.resource_resume_json)!);
    expect(adoptSpy).toHaveBeenCalledTimes(1);
    expect(reconcileMissingSpy).not.toHaveBeenCalled();

    // R2-B2c (ledger non-absent snapshot): inspectCreation returns in_progress snapshot -> MUST clear unreconciled_nonce!
    const sendingRecord = { ...parsedResume(runAfterQueue.resource_resume_json)!, phase: "sending" as const };
    desk.store.runs.updateStageRun(retryRunId, {
      unreconciled_nonce: "nonce_lost_1",
      resource_resume_json: JSON.stringify(sendingRecord),
      updated_at: new Date().toISOString(),
    });
    const reconcileSpy2 = vi.fn();
    await dispatchQueuedCreateRetry({
      store: desk.store,
      drivers: paseoTestDrivers(desk.bridge),
      bridge: {
        ...desk.bridge,
        listAgentsLive: async () => [],
        inspectCreation: async () => ({
          supported: true,
          snapshot: { phase: "workspace_ready", key: `${retryRunId}:nonce_lost_1` },
        }),
      } as never,
      observations: { ready: () => true, retry: () => undefined, clearRetry: () => undefined } as never,
      host: {
        stopped: () => false,
        stamp: () => new Date().toISOString(),
        adoptMatchedStart: () => false,
        reconcileMissingSpawn: reconcileSpy2,
        scheduleSlotDrain: () => undefined,
        recheckDeferredConflict: () => undefined,
      } as never,
    }, desk.store.runs.getStageRun(retryRunId)!, retryStage, desk.store.tasks.getTask(retryTaskId)!, sendingRecord);
    expect(reconcileSpy2).toHaveBeenCalledTimes(1);
    expect(desk.store.runs.getStageRun(retryRunId)?.unreconciled_nonce).toBeNull();
    expect(desk.store.runs.getStageRun(retryRunId)?.resource_resume_json).toBeNull();

    // R2-B2d: silenceUnreachable schedules slot drain for queued create_retry!
    session.creationLifecycle = true;
    const queuedRec = { ...sendingRecord, phase: "queued" as const };
    desk.store.runs.updateStageRun(retryRunId, {
      unreconciled_nonce: "nonce_lost_1",
      resource_resume_json: JSON.stringify(queuedRec),
      paseo_unreachable_at: now,
      paseo_unreachable_reason: "outage",
      updated_at: now,
    });
    desk.store.tasks.updateTask(retryTaskId, { workflow_state: "blocked", status: "blocked", updated_at: now });
    session.creationScript = [];
    const obsCommit = (desk.engine as unknown as { flows: { observationsCommit: { silenceUnreachable(run: unknown): void } } }).flows.observationsCommit;
    obsCommit.silenceUnreachable(desk.store.runs.getStageRun(retryRunId)!);
    await settle(10);
    // Drained and retried: spawn_nonce changed (or agent bound) and no longer blocked!
    const afterSilence = desk.store.runs.getStageRun(retryRunId)!;
    expect(desk.store.tasks.getTask(retryTaskId)?.workflow_state).toBe("running");
    expect(afterSilence.paseo_unreachable_at).toBeNull();
    expect(afterSilence.spawn_nonce !== "nonce_lost_1" || afterSilence.paseo_agent_id !== null).toBe(true);
    // Once agent bound, resource_resume_json and slot_wait_seq are cleared!
    expect(afterSilence.resource_resume_json).toBeNull();
    expect(desk.store.tasks.getTask(retryTaskId)?.slot_wait_seq).toBeNull();

    // R2-B2b: immediate requestCreateRetry when capacity IS available writes phase="sending" atomically while spawn is in flight!
    const closeRetryTask = await req(desk, auth, "POST", `/api/tasks/${retryTaskId}/close`, {
      reason: "free host",
      expectedRunId: desk.store.tasks.getTask(retryTaskId)!.current_run_id,
    });
    expect(closeRetryTask.status, await closeRetryTask.clone().text()).toBe(200);
    await settle();
    const immTaskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Immediate Retry Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    desk.store.workflow.bindTaskTemplate(immTaskId, tpl, now);
    const immStage = desk.store.workflow.listTaskStages(immTaskId)[0]!;
    const immRunId = "run_imm_retry";
    desk.store.runs.insertStageRun({
      id: immRunId, task_id: immTaskId, task_stage_id: immStage.id, attempt: 1, candidate_index: 0,
      kind: "agent", status: "starting", connection_id: hostId, cwd: "/work/atlas", provider: "omp/viate/grok-4.7",
      paseo_endpoint_generation: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, fallback_history_json: "[]",
      spawn_nonce: "nonce_imm_1", unreconciled_nonce: null, pending_switch_json: null, rejection_json: null,
      wake_at: null, delivery_summary: "", delivered_by: null, last_message: null, error: null,
      started_at: now, active_running_since: null, finished_at: null, updated_at: now, auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(immTaskId, { status: "blocked", workflow_state: "blocked", current_stage_id: immStage.id, current_run_id: immRunId, updated_at: now });
    const createGate = Promise.withResolvers<void>();
    session.createGate = createGate.promise;
    const immPromise = resumeFlow.requestCreateRetry(desk.store.runs.getStageRun(immRunId)!);
    // Synchronously after requestCreateRetry's admission tx (before spawnAgent arms fresh nonce): phase="sending" + unreconciled_nonce!
    const immediateSending = desk.store.runs.getStageRun(immRunId)!;
    expect(desk.store.tasks.getTask(immTaskId)?.workflow_state).toBe("running");
    expect(parsedResume(immediateSending.resource_resume_json)?.phase).toBe("sending");
    expect(immediateSending.unreconciled_nonce).toBe("nonce_imm_1");
    await settle(4);
    // Once spawnAgent arms the fresh nonce (still paused on createGate), reservation transfers seamlessly to starting(unreconciled_nonce=null)!
    const midRun = desk.store.runs.getStageRun(immRunId)!;
    expect(midRun.spawn_nonce).not.toBe("nonce_imm_1");
    expect(midRun.unreconciled_nonce).toBeNull();
    expect(midRun.resource_resume_json).toBeNull();
    createGate.resolve();
    session.createGate = null;
    await immPromise;
    await settle(6);
    expect(desk.store.runs.getStageRun(immRunId)?.paseo_agent_id).toBeTruthy();
    expect(desk.store.runs.getStageRun(immRunId)?.resource_resume_json).toBeNull();

    // Unsupported creation ledger must NOT spin-loop requeueCreateRetry -> settles not_sent & delegates to reconcileMissingSpawn!
    const unsupportedReconcileSpy = vi.fn();
    desk.store.runs.updateStageRun(retryRunId, {
      paseo_agent_id: null,
      status: "starting",
      spawn_nonce: "nonce_unsup_1",
      unreconciled_nonce: "nonce_unsup_1",
      resource_resume_json: JSON.stringify({ ...sendingRecord, messageId: "create-retry:unsup", phase: "sending" as const }),
      updated_at: now,
    });
    desk.store.tasks.updateTask(retryTaskId, { status: "in_progress", workflow_state: "running", current_run_id: retryRunId, updated_at: now });
    await dispatchQueuedCreateRetry({
      store: desk.store,
      drivers: paseoTestDrivers(desk.bridge),
      bridge: {
        ...desk.bridge,
        listAgentsLive: async () => [],
        inspectCreation: async () => ({ supported: false }),
      } as never,
      observations: { ready: () => true, retry: () => undefined, clearRetry: () => undefined } as never,
      host: {
        stopped: () => false,
        stamp: () => new Date().toISOString(),
        adoptMatchedStart: () => false,
        reconcileMissingSpawn: unsupportedReconcileSpy,
        scheduleSlotDrain: () => undefined,
        recheckDeferredConflict: () => undefined,
      } as never,
    }, desk.store.runs.getStageRun(retryRunId)!, retryStage, desk.store.tasks.getTask(retryTaskId)!, { ...sendingRecord, messageId: "create-retry:unsup", phase: "sending" });
    expect(unsupportedReconcileSpy).toHaveBeenCalledTimes(1);
    expect(desk.store.runs.getStageRun(retryRunId)?.resource_resume_json).toBeNull();
    // Close immTaskId & retryTaskId cleanly before cross-host rebind check
    desk.store.tasks.updateTask(retryTaskId, { status: "closed", workflow_state: "closed", current_run_id: null, updated_at: now });
    desk.store.runs.updateStageRun(retryRunId, { status: "canceled", updated_at: now });

    // R2-B2b (cross-host rebind shortfall): when countRetry rebinds to a full host B, it MUST queue create_retry (not waiting_slot with non-null spawn_nonce)!
    session.serverId = "srv_host_b";
    const hostBId = (await (await req(desk, auth, "POST", "/api/connections", {
      name: "Host B",
      url: "ws://127.0.0.1:6768/ws",
    })).json() as { connection: { id: string } }).connection.id;
    await req(desk, auth, "POST", `/api/connections/${hostBId}/watch`, {});
    desk.store.db.prepare("UPDATE connections SET server_id = 'srv_host_b' WHERE id = ?").run(hostBId);
    upsertResourcePool(desk.store, {
      name: "Host B",
      scope: "host",
      targetId: hostBId,
      capacity: 3,
      release: "run",
    });
    // Fill Host B (3/3) with a running task
    const tplHostB = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Host B Flow",
      catalogConnectionId: hostBId,
      stages: [agentStage("Work B", 0, { hostWeight: 3, connectionId: hostBId })],
    })).json() as { template: { id: string } }).template.id;
    const fillerB = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Host B Filler", projectId, templateId: tplHostB })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${fillerB}/start`, {})).status).toBe(200);
    await settle();
    // Create a starting run on hostId with spawn_nonce and call rebindPendingSwitchHostInTx(countRetry=true) to full hostBId
    const rebindTaskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Rebind Retry Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    desk.store.workflow.bindTaskTemplate(rebindTaskId, tpl, now);
    const rebindStage = desk.store.workflow.listTaskStages(rebindTaskId)[0]!;
    const rebindRunId = "run_rebind_retry";
    desk.store.runs.insertStageRun({
      id: rebindRunId, task_id: rebindTaskId, task_stage_id: rebindStage.id, attempt: 1, candidate_index: 0,
      kind: "agent", status: "starting", connection_id: hostId, cwd: "/work/atlas", provider: "omp/viate/grok-4.7",
      paseo_endpoint_generation: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, fallback_history_json: "[]",
      spawn_nonce: "nonce_rebind_1", unreconciled_nonce: null, pending_switch_json: null, rejection_json: null,
      wake_at: null, delivery_summary: "", delivered_by: null, last_message: null, error: null,
      started_at: now, active_running_since: null, finished_at: null, updated_at: now, auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(rebindTaskId, { status: "blocked", workflow_state: "blocked", current_stage_id: rebindStage.id, current_run_id: rebindRunId, updated_at: now });
    const { rebindPendingSwitchHostInTx } = await import("../server/domain/workflow/model-switch-resume.js");
    const rebindOutcome = rebindPendingSwitchHostInTx(
      {
        store: desk.store,
        stamp: () => now,
        eligibility: () => desk.engine.slotWaitEligibility(),
        humanBlockHeld: () => false,
        clearDeferredToken: () => undefined,
        activity: () => undefined,
      },
      desk.store.runs.getStageRun(rebindRunId)!,
      desk.store.tasks.getTask(rebindTaskId)!,
      rebindStage,
      { mode: "reuse", workspaceId: "ws_b", connectionId: hostBId, endpointGeneration: desk.store.connections.getConnection(hostBId)!.endpoint_generation },
      hostBId,
      desk.store.connections.getConnection(hostBId)!.endpoint_generation,
      true,
    );
    expect(rebindOutcome).toBe("queued");
    // Must stay workflow_state="running" (NOT waiting_slot with non-null spawn_nonce) and queue create_retry on hostBId!
    expect(desk.store.tasks.getTask(rebindTaskId)?.workflow_state).toBe("running");
    const afterRebindRun = desk.store.runs.getStageRun(rebindRunId)!;
    expect(afterRebindRun.connection_id).toBe(hostBId);
    expect(afterRebindRun.unreconciled_nonce).toBe("nonce_rebind_1");
    expect(parsedResume(afterRebindRun.resource_resume_json)).toMatchObject({
      kind: "create_retry",
      phase: "queued",
      connectionId: hostBId,
    });
  });

  it("R2-B3 + Important #4: requestOutageDeliveryWake conflict returns true (preserving outage_delivery_blocked_at) and bound starting unknown resume is reconcilable", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(3, "continue_current");
    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Outage Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, { hostWeight: 3 })],
    })).json() as { template: { id: string } }).template.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Outage Conflict Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await settle();
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    const now = new Date().toISOString();

    // Set both an existing unknown brief_continue intent AND outage_delivery_blocked_at.
    const existingIntent = {
      kind: "brief_continue" as const,
      messageId: "brief-continue:brf_1:v1:" + run.id,
      sourceRef: "brf_1",
      connectionId: hostId,
      endpointGeneration: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      agentId: run.paseo_agent_id!,
      phase: "unknown" as const,
      updatedAt: now,
      unknownSince: now,
    };
    desk.store.runs.updateStageRun(run.id, {
      outage_delivery_blocked_at: now,
      resource_resume_json: JSON.stringify(existingIntent),
      updated_at: now,
    });

    const resumeFlow = (desk.engine as unknown as {
      flows: { resourceResume: { requestOutageDeliveryWake(r: unknown, collected: boolean): Promise<boolean> } };
    }).flows.resourceResume;

    // R2-B3: conflict MUST return true so caller does NOT call parkIdle and wipe outage_delivery_blocked_at!
    const handled = await resumeFlow.requestOutageDeliveryWake(desk.store.runs.getStageRun(run.id)!, false);
    expect(handled).toBe(true);
    expect(desk.store.runs.getStageRun(run.id)?.outage_delivery_blocked_at).toBe(now);

    // Important #4: Bound starting run with phase="unknown" is consistently accepted by BOTH presentResourceResumeForTask and reconcileUnknownResume!
    desk.store.runs.updateStageRun(run.id, { status: "starting", updated_at: now });
    session.agents = session.agents.filter((a) => a.id !== run.paseo_agent_id);
    session.agents.push(sampleAgent({
      id: run.paseo_agent_id!,
      status: "idle",
      cwd: "/work/atlas",
      labels: { "folio.task_id": taskId },
    }));
    session.emitAgents();
    await settle(4);
    const presented = presentResourceResumeForTask(desk.store, desk.bridge, desk.store.tasks.getTask(taskId)!, desk.store.runs.getStageRun(run.id)!);
    expect(presented?.canReconcile).toBe(true);
    // Reconcile via engine (which also runs recheckDeferredConflict for the still-preserved outage_delivery_blocked_at!).
    const reconciled = await desk.engine.reconcileUnknownResume(taskId, "Owner", {
      expectedRunId: run.id,
      messageId: existingIntent.messageId,
      expectedUpdatedAt: existingIntent.updatedAt,
      outcome: "not_sent",
      reason: "Verified stopped in Paseo",
    });
    expect(reconciled.outcome).toBe("not_sent");
    await settle(8);
    // After conflict clears, recheckDeferredConflict automatically wakes the preserved outage_delivery_blocked_at!
    expect(session.sends.some((s) => s.id === run.paseo_agent_id)).toBe(true);
    expect(desk.store.runs.getStageRun(run.id)?.outage_delivery_blocked_at).toBeNull();

    // Important #4: Deferred interrupted conflict re-evaluates once conflicting brief_continue settles!
    const closeTask1 = await req(desk, auth, "POST", `/api/tasks/${taskId}/close`, {
      reason: "done",
      expectedRunId: desk.store.tasks.getTask(taskId)!.current_run_id,
    });
    expect(closeTask1.status, await closeTask1.clone().text()).toBe(200);
    await settle();
    const task2Id = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Interrupted Deferred Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${task2Id}/start`, {})).status).toBe(200);
    await settle();
    expect(desk.store.tasks.getTask(task2Id)?.workflow_state).toBe("running");
    const run2 = desk.store.runs.getStageRun(desk.store.tasks.getTask(task2Id)!.current_run_id!)!;
    const conflictBrief = {
      kind: "brief_continue" as const,
      messageId: "brief-continue:brf_int:v1:" + run2.id,
      sourceRef: "brf_int",
      connectionId: hostId,
      endpointGeneration: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      agentId: run2.paseo_agent_id!,
      phase: "unknown" as const,
      updatedAt: now,
      unknownSince: now,
    };
    desk.store.runs.updateStageRun(run2.id, { resource_resume_json: JSON.stringify(conflictBrief), updated_at: now });
    const closedAgent = sampleAgent({
      id: run2.paseo_agent_id!,
      status: "closed",
      resumable: true,
      cwd: "/work/atlas",
      updatedAt: "2026-12-26T10:00:00.000Z",
      labels: { "folio.task_id": task2Id },
    });
    session.agents = session.agents.map((a) => (a.id === run2.paseo_agent_id ? closedAgent : a));
    session.emitAgents();
    const resumeFlowFull = (desk.engine as unknown as {
      flows: { resourceResume: { requestInterruptedResume(r: unknown, a: unknown): Promise<void> } };
    }).flows.resourceResume;
    await resumeFlowFull.requestInterruptedResume(desk.store.runs.getStageRun(run2.id)!, closedAgent);
    // Run parked to awaiting_delivery + paseo_runtime_collected=1 while original brief_continue stays intact!
    expect(desk.store.runs.getStageRun(run2.id)?.status).toBe("awaiting_delivery");
    expect(desk.store.runs.getStageRun(run2.id)?.paseo_runtime_collected).toBe(1);
    expect(parsedResume(desk.store.runs.getStageRun(run2.id)!.resource_resume_json)?.messageId).toBe(conflictBrief.messageId);
    // Now human reconciles brief_continue as not_sent -> recheckDeferredConflict auto-resumes the deferred interrupted session!
    const sendsBefore = session.sends.length;
    await desk.engine.reconcileUnknownResume(task2Id, "Owner", {
      expectedRunId: run2.id,
      messageId: conflictBrief.messageId,
      expectedUpdatedAt: conflictBrief.updatedAt,
      outcome: "not_sent",
      reason: "Brief continue never sent",
    });
    await settle(10);
    expect(session.sends.length).toBeGreaterThan(sendsBefore);
    expect(session.sends.at(-1)?.messageId).toContain(`runtime-interrupted-resume:${run2.id}:1:`);
  });

  it("R2-B4: switch_model generates deterministic messageId, redacts secrets before 400-char slice, refuses to overwrite human brief_continue when running, and settles unknown on send disconnect", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(6, "continue_current");
    const secretVal = ["sk", "switch", "boundary", "token", "9876543210abcdef123456"].join("-");
    desk.secrets.set("test_boundary_secret", secretVal);
    const baseSwitchCfg = readModelSwitchConfig(desk.store);
    saveModelSwitchConfig(desk.store, baseSwitchCfg.version, {
      ...baseSwitchCfg,
      enabled: true,
      sameProviderMode: "in_place_only",
      globalFallbackChain: [{ provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null }],
    }, new Date().toISOString());

    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Switch Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Work", 0, {
        hostWeight: 2,
        modelCandidates: [
          { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
          { provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null },
        ],
      })],
    })).json() as { template: { id: string } }).template.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Switch Task", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await settle();
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    const now = new Date().toISOString();

    // R2-B4c: When run is running AND has a human brief_continue intent, admitModelSwitchInTx MUST return conflict_running (never overwrite)!
    const briefIntent = {
      kind: "brief_continue" as const,
      messageId: "brief-continue:brf_keep:v1:" + run.id,
      sourceRef: "brf_keep",
      connectionId: hostId,
      endpointGeneration: desk.store.connections.getConnection(hostId)!.endpoint_generation,
      agentId: run.paseo_agent_id!,
      phase: "queued" as const,
      updatedAt: now,
    };
    desk.store.runs.updateStageRun(run.id, { resource_resume_json: JSON.stringify(briefIntent), updated_at: now });
    const conflictResult = admitModelSwitchInTx({
      store: desk.store,
      stamp: () => now,
      knownSecrets: () => [secretVal],
      eligibility: () => desk.engine.slotWaitEligibility(),
    }, desk.store.runs.getStageRun(run.id)!, null, "429 rate limit exceeded");
    expect(conflictResult.kind).toBe("conflict_running");
    expect(parsedResume(desk.store.runs.getStageRun(run.id)!.resource_resume_json)?.messageId).toBe(briefIntent.messageId);

    // R2-B4d: Parked run with turnId=null gets deterministic messageId AND redacts a secret straddling byte 400 BEFORE slicing!
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", resource_resume_json: null, updated_at: now });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: now });
    const paddedSecret = `${"x".repeat(390)}${secretVal}`;
    const admit1 = admitModelSwitchInTx({
      store: desk.store,
      stamp: () => "2026-12-26T01:00:00.000Z",
      knownSecrets: () => [secretVal],
      eligibility: () => desk.engine.slotWaitEligibility(),
    }, desk.store.runs.getStageRun(run.id)!, null, paddedSecret);
    expect(admit1.kind).toBe("proceed");
    if (admit1.kind === "proceed") {
      expect(admit1.record?.messageId).toBe(`switch-model:${run.id}:c0:h0:no-turn`);
      expect(admit1.record?.meta?.switchReason).not.toContain("sk-switch");
      expect(admit1.record?.meta?.switchReason).not.toContain(secretVal.slice(0, 10));
    }
    // Same source re-admitted with a different clock timestamp produces the exact same deterministic messageId (replayed -> skip).
    const admit2 = admitModelSwitchInTx({
      store: desk.store,
      stamp: () => "2026-12-26T02:00:00.000Z",
      knownSecrets: () => [secretVal],
      eligibility: () => desk.engine.slotWaitEligibility(),
    }, desk.store.runs.getStageRun(run.id)!, null, paddedSecret);
    expect(admit2.kind).toBe("skip");

    // R2-B4a: in_place send returning unknown on disconnect settles to phase="unknown", NOT "not_sent"!
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", resource_resume_json: null, updated_at: now });
    session.failSend = Object.assign(new Error("Transport closed during send"), { code: "transport_closed" });
    const modelSwitch = (desk.engine as unknown as {
      flows: { modelSwitch: { handleFailure(input: unknown): Promise<void> } };
    }).flows.modelSwitch;
    const stage = desk.store.workflow.listTaskStages(taskId)[0]!;
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(run.id)!,
      ticket: null,
      stage,
      errorText: "429 rate limit exceeded",
      observedError: "429 rate limit exceeded",
      lastMessage: null,
      safeLastMessage: null,
      turnId: "turn_disc_1",
    });
    session.failSend = null;
    const afterUnknown = parsedResume(desk.store.runs.getStageRun(run.id)!.resource_resume_json);
    expect(afterUnknown?.phase).toBe("unknown");
    // Run was NOT prematurely flipped to "running" before send confirmed!
    expect(desk.store.runs.getStageRun(run.id)?.status).toBe("awaiting_delivery");

    // R2-B4b: respawn placement="unverified" on parked awaiting_delivery run MUST NOT flip run.status to "running"!
    const tplRespawn = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Respawn 2-Stage",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        agentStage("S0", 0, { hostWeight: 1, isolateWorkspace: true }),
        agentStage("S1", 1, {
          hostWeight: 2,
          modelCandidates: [
            { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
            { provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null },
          ],
        }),
      ],
    })).json() as { template: { id: string } }).template.id;
    saveModelSwitchConfig(desk.store, readModelSwitchConfig(desk.store).version, {
      ...readModelSwitchConfig(desk.store),
      enabled: true,
      sameProviderMode: "respawn_only",
      globalFallbackChain: [{ provider: "omp/viate/grok-4.7-alt", modeId: null, thinkingOptionId: null }],
    }, new Date().toISOString());
    const taskRespawn = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Respawn Unverified", projectId, templateId: tplRespawn })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskRespawn}/start`, {})).status).toBe(200);
    await settle();
    // Deliver S0 (without workspace id on S0's run) and enter S1
    const s0RunId = desk.store.tasks.getTask(taskRespawn)!.current_run_id!;
    const s0StageId = desk.store.tasks.getTask(taskRespawn)!.current_stage_id!;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskRespawn}/stages/${s0StageId}/approve`, { summary: "s0", expectedRunId: s0RunId })).status).toBe(200);
    await settle();
    const s1Run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskRespawn)!.current_run_id!)!;
    const s1Stage = desk.store.workflow.getTaskStage(s1Run.task_stage_id)!;
    // Clear paseo_workspace_id on S0 and S1, park S1 in awaiting_delivery, and make inspect fail -> resolveSharedWorkspace returns "unverified"!
    desk.store.runs.updateStageRun(s0RunId, { paseo_workspace_id: null, updated_at: now });
    desk.store.runs.updateStageRun(s1Run.id, { status: "awaiting_delivery", paseo_workspace_id: null, resource_resume_json: null, updated_at: now });
    desk.store.tasks.updateTask(taskRespawn, { workflow_state: "awaiting_delivery", updated_at: now });
    const origRefresh = session.refreshAgent.bind(session);
    session.refreshAgent = async () => { throw new Error("temporary inspect outage"); };
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(s1Run.id)!,
      ticket: null,
      stage: s1Stage,
      errorText: "429 rate limit exceeded",
      observedError: "429 rate limit exceeded",
      lastMessage: null,
      safeLastMessage: null,
      turnId: "turn_respawn_unverified_1",
    });
    session.refreshAgent = origRefresh;
    // Must stay awaiting_delivery (NOT orphaned in running) and resource_resume_json cleared!
    expect(desk.store.runs.getStageRun(s1Run.id)?.status).toBe("awaiting_delivery");
    expect(desk.store.runs.getStageRun(s1Run.id)?.resource_resume_json).toBeNull();

    // R2-B4b (cross-provider continue): provider-continue reuses resumeRecord.messageId and keeps awaiting_delivery on unknown!
    session.providerSwitchSupported = true;
    saveModelSwitchConfig(desk.store, readModelSwitchConfig(desk.store).version, {
      ...readModelSwitchConfig(desk.store),
      enabled: true,
      sameProviderMode: "in_place_only",
      crossProviderMode: "continue_first",
      globalFallbackChain: [{ provider: "codex/gpt-6.1-sol", modeId: null, thinkingOptionId: null }],
    }, new Date().toISOString());
    desk.store.runs.updateStageRun(run.id, { status: "awaiting_delivery", resource_resume_json: null, updated_at: now });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: now });
    const sendsBeforeContinue = session.sends.length;
    await modelSwitch.handleFailure({
      run: desk.store.runs.getStageRun(run.id)!,
      ticket: null,
      stage: desk.store.workflow.listTaskStages(taskId)[0]!,
      errorText: "429 rate limit exceeded",
      observedError: "429 rate limit exceeded",
      lastMessage: null,
      safeLastMessage: null,
      turnId: "turn_cross_1",
    });
    // Verify provider-continue reused the deterministic switch-model messageId!
    const lastSent = session.sends.slice(sendsBeforeContinue).at(-1);
    expect(lastSent?.messageId).toBe(`switch-model:${run.id}:c0:h0:turn_cross_1`);
    expect(desk.store.runs.getStageRun(run.id)?.status).toBe("running");
  });

  it("R2-B5 + Important #5: redacts setupProposal resources without config:read, blocks capacity oracle before DB lookup across 4 write entrypoints, guards protected template custom start, and rejects retired fields on migration endpoints", async () => {
    const { desk, auth, hostId, projectId } = await setupBase(6, "continue_current");
    const secretPool = upsertResourcePool(desk.store, {
      name: "Secret GPU",
      scope: "global",
      capacity: 7,
      release: "run",
    });
    const tplRes = await req(desk, auth, "POST", "/api/templates", {
      name: "Setup & Protected Flow",
      catalogConnectionId: hostId,
      stages: [
        agentStage("S0", 0, {
          allowAgentSubmitSetupProposal: true,
          allowAgentEditFutureStages: true,
          allowAgentDispatch: true,
        }),
        agentStage("Protected S1", 1, {
          hostWeight: 3,
          resourceClaims: [{ poolId: secretPool.id, cost: 2 }],
        }),
      ],
    });
    expect(tplRes.status).toBe(201);
    const tplId = (await tplRes.json() as { template: { id: string } }).template.id;

    // Create two admin tokens: one WITH config:read+config:write, one WITHOUT config:read/config:write.
    const noConfigToken = await createToken(desk, auth, "No Config", ["tasks:read", "tasks:write", "workflow:write"]);
    const fullConfigToken = await createToken(desk, auth, "Full Config", ["tasks:read", "tasks:write", "workflow:write", "config:read", "config:write"]);

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Oracle Task", projectId, templateId: tplId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await settle();
    const stages = desk.store.workflow.listTaskStages(taskId);
    const run = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)!;
    const runToken = bindRunToken(desk.store, run.id);

    // Full-config token submits a setup proposal containing a template with hostWeight=2 and secretPool claim.
    const submitFull = await agentReq(desk, fullConfigToken, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      summary: "Seed setup",
      templates: [{
        key: "tpl_prop",
        name: "Proposed Flow",
        catalogConnectionId: hostId,
        stages: [agentStage("Heavy", 0, { hostWeight: 2, resourceClaims: [{ poolId: secretPool.id, cost: 2 }] })],
      }],
      projects: [],
    });
    expect(submitFull.status, await submitFull.clone().text()).toBe(201);
    const fullProp = (await submitFull.json() as { setupProposal: { templates: Array<{ stages: Array<{ hostWeight: number | null; resourceClaims: unknown[] }> }> } }).setupProposal;
    expect(fullProp.templates[0]!.stages[0]!.hostWeight).toBe(2);
    expect(fullProp.templates[0]!.stages[0]!.resourceClaims).toHaveLength(1);

    // R2-B5a: Without config:read (both desk_ without config:read AND folio_run_), setupProposal MUST redact hostWeight/resourceClaims!
    const runCtxRes = await agentReq(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}/setup-proposal/context`);
    expect(runCtxRes.status).toBe(200);
    const runCtxBody = await runCtxRes.json() as { setupProposal: { templates: Array<{ stages: Array<{ hostWeight: number | null; resourceClaims: unknown[] }> }> } };
    expect(runCtxBody.setupProposal.templates[0]!.stages[0]!.hostWeight).toBeNull();
    expect(runCtxBody.setupProposal.templates[0]!.stages[0]!.resourceClaims).toEqual([]);

    for (const tok of [noConfigToken, runToken]) {
      const detailRes = await agentReq(desk, tok, "GET", `/api/agent/v1/tasks/${taskId}`);
      expect(detailRes.status).toBe(200);
      const detailBody = await detailRes.json() as { setupProposal: { templates: Array<{ stages: Array<{ hostWeight: number | null; resourceClaims: unknown[] }> }> } };
      expect(detailBody.setupProposal.templates[0]!.stages[0]!.hostWeight).toBeNull();
      expect(detailBody.setupProposal.templates[0]!.stages[0]!.resourceClaims).toEqual([]);
    }

    // R2-B5b: Capacity oracle probe — real pool vs nonexistent pool with cost=100 MUST BOTH return 403 (never 400 revealing max=7 or existence)!
    for (const probePoolId of [secretPool.id, "rpl_does_not_exist"]) {
      // 1) setup-proposal
      const propProbe = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
        summary: "probe",
        templates: [{
          key: "probe",
          name: "Probe",
          catalogConnectionId: hostId,
          stages: [agentStage("Probe", 0, { resourceClaims: [{ poolId: probePoolId, cost: 100 }] })],
        }],
        projects: [],
      });
      expect(propProbe.status).toBe(403);
      expect(await propProbe.text()).not.toContain("7");

      // 2) patch_task_workflow
      const patchProbe = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
        expectedStageId: stages[0]!.id,
        expectedRunId: run.id,
        reason: "probe",
        ops: [{ op: "update_stage", stageId: stages[1]!.id, fields: { resourceClaims: [{ poolId: probePoolId, cost: 100 }] } }],
      });
      expect(patchProbe.status).toBe(403);
      expect(await patchProbe.text()).not.toContain("7");

      // 3) startTask with custom stages
      const idleId = (await (await req(desk, auth, "POST", "/api/tasks", { title: `Idle ${probePoolId}`, projectId })).json() as { task: { id: string } }).task.id;
      const startProbe = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${idleId}/start`, {
        stages: [agentStage("Probe", 0, { resourceClaims: [{ poolId: probePoolId, cost: 100 }] })],
      });
      expect(startProbe.status).toBe(403);
      expect(await startProbe.text()).not.toContain("7");

      // 4) dispatch_task run_direct
      const dispatchProbe = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${taskId}/dispatch`, {
        expectedRunId: run.id,
        action: "run_direct",
        reason: "probe",
        projectId,
        stages: [agentStage("Probe", 0, { resourceClaims: [{ poolId: probePoolId, cost: 100 }] })],
      });
      expect(dispatchProbe.status).toBe(403);
      expect(await dispatchProbe.text()).not.toContain("7");
    }

    // Important #5: Starting an idle task already bound to a protected template with plain custom stages without config:write -> 403!
    const protectedIdleId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Bound Protected", projectId, templateId: tplId })).json() as { task: { id: string } }).task.id;
    const customBypassRes = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${protectedIdleId}/start`, {
      stages: [agentStage("Stripped", 0, { hostWeight: 1, resourceClaims: [] })],
    });
    expect(customBypassRes.status).toBe(403);

    // Important #5: Retired fields rejected on template-migration endpoints (agent REST, human REST, batch migration)!
    const migAgentRes = await agentReq(desk, fullConfigToken, "POST", `/api/agent/v1/tasks/${taskId}/template-migration`, {
      planToken: "tok",
      maxConcurrency: 2,
    });
    expect(migAgentRes.status).toBe(400);
    expect((await migAgentRes.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");

    const migHumanRes = await req(desk, auth, "POST", `/api/tasks/${taskId}/template-migration`, {
      planToken: "tok",
      concurrencyKey: "legacy",
    });
    expect(migHumanRes.status).toBe(400);
    expect((await migHumanRes.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");

    const migBatchRes = await req(desk, auth, "POST", `/api/templates/${tplId}/task-migration`, {
      entries: [{ taskId, planToken: "tok", maxConcurrency: 1 }],
    });
    expect(migBatchRes.status).toBe(400);
    expect((await migBatchRes.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
  });

  it("R2-B6 + Important #5: migration handles omitted/malformed manifest fields without TypeError, does not resurrect deleted workflow_stages cap, catches corrupt claims on workflow_stages/non-running task_stages, and detects heterogeneous templateCapacity vs task_stage limit", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "folio-r2b6-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "desk.sqlite");
    const store = new FolioStore(dbPath);
    const now = "2026-12-20T00:00:00.000Z";

    store.connections.insertConnection({
      id: "con_1", name: "Mac", url: "ws://127.0.0.1:6767/ws", transport: "direct", relay_security: null,
      watch_enabled: 1, inject_folio_mcp: 1, system_prompt: "", server_id: null, endpoint_generation: 1,
      sort_order: 0, created_at: now, updated_at: now,
    });
    store.tasks.insertProject({
      id: "prj_1", name: "P1", summary: "", default_template_id: null, default_connection_id: "con_1",
      default_cwd: "/work/p1", worktree_base: null, worktree_enabled: 1, created_at: now, updated_at: now,
    });
    store.templates.insertWorkflowTemplate({
      id: "tpl_1", name: "Flow", description: "", catalog_connection_id: "con_1", max_rejects: 3, reject_limit_prompt: "",
      archive_agent_on_stage_deliver: 0, archive_workspace_on_workflow_complete: 0, reuse_stage_agent: 1,
      version: 0, created_at: now, updated_at: now,
    }, [
      {
        position: 0, name: "DeletedCapStage", kind: "agent", prompt_template: "p", connection_id: null, cwd: null,
        provider: "omp/viate/grok-4.7", mode_id: null, thinking_option_id: null,
        model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, wait_until: null, wait_until_time: null,
        wait_timezone: null, auto_advance: 1, default_reject_position: null, allow_agent_edit_task: 0,
        allow_agent_spawn_tasks: 0, allow_agent_edit_future_stages: 0, allow_agent_submit_setup_proposal: 0,
      },
      {
        position: 1, name: "HeteroStage", kind: "agent", prompt_template: "p2", connection_id: null, cwd: null,
        provider: "omp/viate/grok-4.7", mode_id: null, thinking_option_id: null,
        model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, wait_until: null, wait_until_time: null,
        wait_timezone: null, auto_advance: 1, default_reject_position: null, allow_agent_edit_task: 0,
        allow_agent_spawn_tasks: 0, allow_agent_edit_future_stages: 0, allow_agent_submit_setup_proposal: 0,
      },
    ]);
    const [wsDeletedCap, wsHetero] = store.templates.listWorkflowStages("tpl_1");
    // wsDeletedCap has NULL max_concurrency (deleted on template!), wsHetero has max_concurrency = 2.
    store.db.prepare("UPDATE workflow_stages SET max_concurrency = NULL WHERE id = ?").run(wsDeletedCap!.id);
    store.db.prepare("UPDATE workflow_stages SET max_concurrency = 2 WHERE id = ?").run(wsHetero!.id);
    store.db.prepare("UPDATE projects SET max_concurrency = 2 WHERE id = 'prj_1'").run();

    // Seed an open task whose snapshots have max_concurrency=3 on wsDeletedCap (old snapshot) and max_concurrency=4 on wsHetero (differs from template 2!).
    store.db.prepare(`
      INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, next_action, acceptance_criteria, created_at, updated_at, template_id, workflow_state)
      VALUES ('tsk_1', 'prj_1', 'Legacy Task', '', 'in_progress', 'human', 'Owner', 'Owner', '', '', ?, ?, 'tpl_1', 'idle')
    `).run(now, now);
    store.db.prepare(`
      INSERT INTO task_stages(id, task_id, source_stage_id, position, name, kind, prompt_template, auto_advance, max_concurrency, created_at, updated_at)
      VALUES ('ts_deleted_cap', 'tsk_1', ?, 0, 'DeletedCapStage', 'agent', 'p', 1, 3, ?, ?),
             ('ts_hetero', 'tsk_1', ?, 1, 'HeteroStage', 'agent', 'p2', 1, 4, ?, ?)
    `).run(wsDeletedCap!.id, now, now, wsHetero!.id, now, now);
    store.db.prepare("DELETE FROM settings WHERE key = ?").run(RESOURCE_MIGRATION_SETTING_KEY);
    store.close();

    // Important #5 (migration): wsHetero (templateCapacity=2) vs ts_hetero (4) in prj_1 MUST emit heterogeneous_stage_limit!
    const basePreview = previewResourceMigration(dbPath);
    expect(basePreview.conflicts.some((c) => c.code === "heterogeneous_stage_limit" && c.source === `stage_cap:${wsHetero!.id}`)).toBe(true);

    // R2-B6a: Malformed manifest (non-array decisions/hosts/pools, top-level array, whitespace poolRef) must NOT throw TypeError!
    const malformed1 = previewResourceMigration(dbPath, {
      sourceVersion: basePreview.sourceVersion,
      decisions: "bad" as unknown as never[],
      pools: 123 as unknown as never[],
      hosts: {} as unknown as never[],
    });
    expect(malformed1.conflicts.some((c) => c.code === "invalid_manifest")).toBe(true);
    const malformed2 = previewResourceMigration(dbPath, [] as unknown as Record<string, unknown>);
    expect(malformed2.conflicts.some((c) => c.code === "invalid_manifest")).toBe(true);
    const whitespaceRef = previewResourceMigration(dbPath, {
      sourceVersion: basePreview.sourceVersion,
      decisions: [],
      pools: [{ poolRef: "   ", name: "Bad", scope: "global", capacity: 2, release: "run" }],
      hosts: [],
    });
    expect(whitespaceRef.conflicts.some((c) => c.code === "invalid_manifest" && c.source === "manifest:pools")).toBe(true);

    // R2-B6b: Apply with wsDeletedCap bound -> MUST update ts_deleted_cap WITHOUT resurrecting a claim on wsDeletedCap!
    const manifestWithBind = {
      sourceVersion: basePreview.sourceVersion,
      planToken: "",
      pools: [
        { poolRef: "p_del", name: "Old Snapshot Cap", scope: "per_project" as const, targetId: null, capacity: 3, release: "run" as const },
        { poolRef: "p_het", name: "Hetero Cap", scope: "per_project" as const, targetId: null, capacity: 2, release: "run" as const },
      ],
      decisions: [
        { source: "project_cap:prj_1", action: "remove" as const },
        { source: `stage_cap:${wsDeletedCap!.id}`, action: "bind" as const, poolRef: "p_del" },
        { source: `stage_cap:${wsHetero!.id}`, action: "bind" as const, poolRef: "p_het" },
      ],
      hosts: [{ connectionId: "con_1", unbounded: true }],
    };
    const tokenBind = previewResourceMigration(dbPath, manifestWithBind).planToken;
    manifestWithBind.planToken = tokenBind;
    const backup1 = path.join(dir, "backup1.sqlite");
    const applied1 = await applyResourceMigration({ dbPath, manifest: manifestWithBind, backupPath: backup1, createBackup: true });
    expect(applied1.status).toBe("applied");

    const verifyStore = new FolioStore(dbPath);
    const wsDeletedRow = verifyStore.db.prepare("SELECT resource_claims_json FROM workflow_stages WHERE id = ?").get(wsDeletedCap!.id) as { resource_claims_json: string };
    const tsDeletedRow = verifyStore.db.prepare("SELECT resource_claims_json FROM task_stages WHERE id = 'ts_deleted_cap'").get() as { resource_claims_json: string };
    const wsHeteroRow = verifyStore.db.prepare("SELECT resource_claims_json FROM workflow_stages WHERE id = ?").get(wsHetero!.id) as { resource_claims_json: string };
    // Deleted template cap MUST remain empty ("[]"), NOT resurrected!
    expect(JSON.parse(wsDeletedRow.resource_claims_json)).toEqual([]);
    // Legacy task_stage snapshot IS bound, and wsHetero (which had max_concurrency=2) IS bound!
    expect(JSON.parse(tsDeletedRow.resource_claims_json)).toHaveLength(1);
    expect(JSON.parse(wsHeteroRow.resource_claims_json)).toHaveLength(1);
    verifyStore.close();

    // R2-B6a (omitted pools) + Important #5 (corrupt workflow_stage claims): test on a fresh DB!
    const db2Path = path.join(dir, "desk2.sqlite");
    const store2 = new FolioStore(db2Path);
    store2.connections.insertConnection({
      id: "con_1", name: "Mac", url: "ws://127.0.0.1:6767/ws", transport: "direct", relay_security: null,
      watch_enabled: 1, inject_folio_mcp: 1, system_prompt: "", server_id: null, endpoint_generation: 1,
      sort_order: 0, created_at: now, updated_at: now,
    });
    store2.tasks.insertProject({
      id: "prj_1", name: "P1", summary: "", default_template_id: null, default_connection_id: "con_1",
      default_cwd: "/work/p1", worktree_base: null, worktree_enabled: 1, created_at: now, updated_at: now,
    });
    store2.db.prepare("UPDATE projects SET max_concurrency = 2 WHERE id = 'prj_1'").run();
    store2.templates.insertWorkflowTemplate({
      id: "tpl_corrupt", name: "Corrupt", description: "", catalog_connection_id: "con_1", max_rejects: 3, reject_limit_prompt: "",
      archive_agent_on_stage_deliver: 0, archive_workspace_on_workflow_complete: 0, reuse_stage_agent: 1,
      version: 0, created_at: now, updated_at: now,
    }, [{
      position: 0, name: "BadClaims", kind: "agent", prompt_template: "p", connection_id: null, cwd: null,
      provider: "omp/viate/grok-4.7", mode_id: null, thinking_option_id: null,
      model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, wait_until: null, wait_until_time: null,
      wait_timezone: null, auto_advance: 1, default_reject_position: null, allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0, allow_agent_edit_future_stages: 0, allow_agent_submit_setup_proposal: 0,
    }]);
    const badWsId = store2.templates.listWorkflowStages("tpl_corrupt")[0]!.id;
    store2.db.prepare("UPDATE workflow_stages SET resource_claims_json = '{corrupt' WHERE id = ?").run(badWsId);
    store2.db.prepare("DELETE FROM settings WHERE key = ?").run(RESOURCE_MIGRATION_SETTING_KEY);
    store2.close();

    // Preview detects corrupt workflow_stages claims even before apply!
    const corruptPreview = previewResourceMigration(db2Path);
    expect(corruptPreview.conflicts.some((c) => c.source === `workflow_stage:${badWsId}`)).toBe(true);

    // Fix corrupt JSON, then apply manifest WITH OMITTED `pools` -> succeeds without TypeError!
    const fixStore2 = new FolioStore(db2Path);
    fixStore2.db.prepare("UPDATE workflow_stages SET resource_claims_json = '[]' WHERE id = ?").run(badWsId);
    fixStore2.close();

    const p2 = previewResourceMigration(db2Path);
    const omittedPoolsManifest = {
      sourceVersion: p2.sourceVersion,
      planToken: "",
      decisions: [{ source: "project_cap:prj_1", action: "remove" as const }],
      hosts: [{ connectionId: "con_1", unbounded: true }],
    } as unknown as Parameters<typeof applyResourceMigration>[0]["manifest"];
    omittedPoolsManifest!.planToken = previewResourceMigration(db2Path, omittedPoolsManifest).planToken;
    const applied2 = await applyResourceMigration({
      dbPath: db2Path,
      manifest: omittedPoolsManifest,
      backupPath: path.join(dir, "backup2.sqlite"),
      createBackup: true,
    });
    expect(applied2.status).toBe("applied");
    expect(applied2.createdPools).toEqual([]);

    // Code Reviewer Blocking #2: zero legacy sources + corrupt resource_claims_json MUST fail closed with 409 (never auto_empty)!
    const db3Path = path.join(dir, "desk3.sqlite");
    const store3 = new FolioStore(db3Path);
    store3.connections.insertConnection({
      id: "con_1", name: "Mac", url: "ws://127.0.0.1:6767/ws", transport: "direct", relay_security: null,
      watch_enabled: 1, inject_folio_mcp: 1, system_prompt: "", server_id: null, endpoint_generation: 1,
      sort_order: 0, created_at: now, updated_at: now,
    });
    store3.templates.insertWorkflowTemplate({
      id: "tpl_zero", name: "ZeroLegacy", description: "", catalog_connection_id: "con_1", max_rejects: 3, reject_limit_prompt: "",
      archive_agent_on_stage_deliver: 0, archive_workspace_on_workflow_complete: 0, reuse_stage_agent: 1,
      version: 0, created_at: now, updated_at: now,
    }, [{
      position: 0, name: "ZeroBad", kind: "agent", prompt_template: "p", connection_id: null, cwd: null,
      provider: "omp/viate/grok-4.7", mode_id: null, thinking_option_id: null,
      model_candidates_json: "[]", isolate_workspace: 0, delay_seconds: null, wait_until: null, wait_until_time: null,
      wait_timezone: null, auto_advance: 1, default_reject_position: null, allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0, allow_agent_edit_future_stages: 0, allow_agent_submit_setup_proposal: 0,
    }]);
    const zeroWsId = store3.templates.listWorkflowStages("tpl_zero")[0]!.id;
    store3.db.prepare("UPDATE workflow_stages SET resource_claims_json = '{bad' WHERE id = ?").run(zeroWsId);
    store3.db.prepare("DELETE FROM settings WHERE key = ?").run(RESOURCE_MIGRATION_SETTING_KEY);
    store3.close();

    const zeroPreview = previewResourceMigration(db3Path);
    expect(zeroPreview.sources).toHaveLength(0);
    expect(zeroPreview.summary.unresolvedConflictsCount).toBeGreaterThan(0);
    await expect(applyResourceMigration({
      dbPath: db3Path,
      manifest: null,
      backupPath: path.join(dir, "backup3.sqlite"),
      createBackup: false,
    })).rejects.toMatchObject({ status: 409, code: "resource_pool_missing" });
  });

  it("Code Review Blocking #1 & Important #3: failed drain candidate keeps active stage holdings (no 2/1 over-allocation) and resume-failure park preserves outage_delivery_blocked_at", async () => {
    const { desk, auth, session, hostId, projectId } = await setupBase(6, "continue_current");
    const stagePool = upsertResourcePool(desk.store, {
      name: "Exclusive Deploy Lock",
      scope: "global",
      capacity: 1,
      release: "stage",
    });
    const tpl = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Lock Flow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("Deploy", 0, { hostWeight: 1, resourceClaims: [{ poolId: stagePool.id, cost: 1 }] })],
    })).json() as { template: { id: string } }).template.id;

    // Task X holds exclusive stagePool (1/1) in awaiting_delivery with an exhausted queued interrupted resume.
    const taskX = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Holder X", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    const taskY = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Waiter Y", projectId, templateId: tpl })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskX}/start`, {})).status).toBe(200);
    await settle();
    const runX = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskX)!.current_run_id!)!;
    const now = new Date().toISOString();
    // Park X in awaiting_delivery (still holds stagePool 1/1!) with queued interrupted resume whose retry count is exhausted.
    desk.store.runs.updateStageRun(runX.id, {
      status: "awaiting_delivery",
      interrupted_resume_count: 10,
      resource_resume_json: JSON.stringify({
        kind: "interrupted",
        messageId: `runtime-interrupted-resume:${runX.id}:11:${now}`,
        sourceRef: now,
        connectionId: hostId,
        endpointGeneration: desk.store.connections.getConnection(hostId)!.endpoint_generation,
        agentId: runX.paseo_agent_id!,
        phase: "queued",
        updatedAt: now,
      }),
      updated_at: now,
    });
    desk.store.tasks.updateTask(taskX, { workflow_state: "awaiting_delivery", slot_wait_seq: 1, updated_at: now });
    // Start Task Y -> enters waiting_slot needing stagePool (1/1).
    expect((await req(desk, auth, "POST", `/api/tasks/${taskY}/start`, {})).status).toBe(200);
    await settle();
    expect(desk.store.tasks.getTask(taskY)?.workflow_state).toBe("waiting_slot");

    // Drain: X fails claimQueuedInTx (exhausted interrupted limit -> added to failed), but X STILL holds stagePool 1/1!
    // Y MUST remain waiting_slot (never over-allocate stagePool 2/1)!
    await desk.engine.drainWaitingSlots(projectId);
    await settle();
    expect(desk.store.runs.getStageRun(runX.id)?.resource_resume_json).toBeNull();
    expect(desk.store.runs.getStageRun(runX.id)?.status).toBe("awaiting_delivery");
    expect(desk.store.tasks.getTask(taskY)?.workflow_state).toBe("waiting_slot");

    // Important #3: When sendInterruptedPayload fails with rejected while outage_delivery_blocked_at is preserved,
    // parkInterrupted MUST preserve outage_delivery_blocked_at so recheckDeferredConflict wakes the outage delivery!
    const sendsBefore = session.sends.length;
    const outageAt = "2026-12-26T11:00:00.000Z";
    desk.store.runs.updateStageRun(runX.id, {
      status: "awaiting_delivery",
      interrupted_resume_count: 0,
      outage_delivery_blocked_at: outageAt,
      resource_resume_json: JSON.stringify({
        kind: "interrupted",
        messageId: `runtime-interrupted-resume:${runX.id}:1:${now}`,
        sourceRef: now,
        connectionId: hostId,
        endpointGeneration: desk.store.connections.getConnection(hostId)!.endpoint_generation,
        agentId: runX.paseo_agent_id!,
        phase: "sending",
        updatedAt: now,
      }),
      updated_at: now,
    });
    session.agents = session.agents.map((a) => (a.id === runX.paseo_agent_id ? { ...a, status: "idle", waitingOn: 0 } : a));
    session.emitAgents();
    // Fail ONLY the interrupted send with a rejected error; allow the subsequent outage wake send to succeed!
    let failOnce = true;
    const origSend = session.send.bind(session);
    session.send = async (agentId, text, options) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error("rejected interrupted prompt"), { code: "rejected" });
      }
      return origSend(agentId, text, options);
    };
    const { sendInterruptedPayload } = await import("../server/domain/workflow/resource-resume-senders.js");
    const rFlow = (desk.engine as unknown as {
      flows: { resourceResume: { deps: Parameters<typeof sendInterruptedPayload>[0] } };
    }).flows.resourceResume;
    const rec = parsedResume(desk.store.runs.getStageRun(runX.id)!.resource_resume_json)!;
    await sendInterruptedPayload(rFlow.deps, desk.store.runs.getStageRun(runX.id)!, rec, 1, rFlow.deps.host.turnGenerationOf(runX.id));
    await settle(10);
    session.send = origSend;
    // Outage wake MUST have been dispatched after interrupted failed (proving parkInterrupted preserved outage_delivery_blocked_at)!
    const newSends = session.sends.slice(sendsBefore);
    expect(newSends.some((s) => s.messageId.startsWith(`outage-deliver-retry:${runX.id}:`))).toBe(true);
  });
});
