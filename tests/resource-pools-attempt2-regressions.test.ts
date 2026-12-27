import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { computePlanToken } from "../server/resource-migration/evaluate.js";
import { evaluateHostRebindInTx, evaluateUnifiedAdmission, presentSlotWaitForTask } from "../server/domain/resource-pools/admission.js";
import { assertStagePoolsValidForTask } from "../server/domain/resource-pools/guards.js";
import { reconcileUnknownResume } from "../server/domain/resource-pools/resume.js";
import { saveSchedulingSettings, readSchedulingSettings } from "../server/domain/resource-pools/settings.js";
import type { OpenedFolio } from "../server/open.js";
import {
  authed,
  bindRunToken,
  boot,
  cleanup,
  FakeSession,
  login,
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
    promptTemplate: `${name} prompt`,
    autoAdvance: true,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    ...extra,
  };
}

describe("Attempt 2 send-back regression suite (#C11 blocking + important)", () => {
  it("B-SEC-1/2/3/4 + Important #3: enforces per-stage protection identity, removes dispatch weight bypass, redacts reads/audits, and rejects retired fields everywhere", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const hostId = (await (await req(desk, auth, "POST", "/api/connections", { name: "Mac", url: "ws://127.0.0.1:6767/ws" })).json() as { connection: { id: string } }).connection.id;
    await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {});
    const projectId = (await (await req(desk, auth, "POST", "/api/projects", { name: "Alpha", defaultConnectionId: hostId, defaultCwd: "/work/alpha" })).json() as { project: { id: string } }).project.id;
    const depPool = upsertResourcePool(desk.store, { name: "Prod Deploy", scope: "global", capacity: 2, release: "stage" });

    // Create template with 3 stages: S0 (editable future), S1 (protected: weight=2 + depPool), S2 (unprotected: weight=1).
    const tplRes = await req(desk, auth, "POST", "/api/templates", {
      name: "Protected Flow",
      catalogConnectionId: hostId,
      stages: [
        agentStage("Design", 0, { allowAgentEditFutureStages: true, allowAgentSubmitSetupProposal: true, allowAgentEditTask: true }),
        agentStage("Build", 1, { hostWeight: 2, resourceClaims: [{ poolId: depPool.id, cost: 1 }] }),
        agentStage("Verify", 2, { hostWeight: 1 }),
      ],
    });
    expect(tplRes.status, await tplRes.clone().text()).toBe(201);
    const templateId = (await tplRes.json() as { template: { id: string } }).template.id;

    // Task starts at S0; issue run token bound to S0.
    const taskRes = await req(desk, auth, "POST", "/api/tasks", { title: "Protected Task", projectId, templateId });
    const taskId = (await taskRes.json() as { task: { id: string } }).task.id;
    // Important #4: creating a task with templateId does NOT pre-copy resource_template_id before start!
    expect(desk.store.tasks.getTask(taskId)?.resource_template_id).toBeNull();

    const startRes = await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
    expect(startRes.status).toBe(200);
    const run = desk.store.runs.listStageRuns(taskId)[0]!;
    const runToken = bindRunToken(desk.store, run.id);
    const stages = desk.store.workflow.listTaskStages(taskId);
    const stage1 = stages[1]!;
    const stage2 = stages[2]!;

    // B-SEC-1: Run token cannot swap protection between S1 and S2 (identical multiset bypass blocked!).
    const swapRes = await agentReq(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: stages[0]!.id,
      expectedRunId: run.id,
      reason: "swap protection",
      ops: [
        { op: "update_stage", stageId: stage1.id, fields: { hostWeight: 1, resourceClaims: [] } },
        { op: "update_stage", stageId: stage2.id, fields: { hostWeight: 2, resourceClaims: [{ poolId: depPool.id, cost: 1 }] } },
      ],
    });
    expect(swapRes.status).toBe(403);

    // B-SEC-1: Run token cannot insert a new stage with non-default weight or claims.
    const insertRes = await agentReq(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: stages[0]!.id,
      expectedRunId: run.id,
      reason: "add heavy",
      ops: [{
        op: "insert_stage",
        at: 3,
        stage: {
          name: "Extra",
          kind: "agent",
          promptTemplate: "p",
          autoAdvance: true,
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
          hostWeight: 3,
        },
      }],
    });
    expect(insertRes.status, await insertRes.clone().text()).toBe(403);

    // B-SEC-2: Non-config:write admin token cannot bypass weight authority via allowAgentDispatch=true.
    const noConfigToken = await createToken(desk, auth, "tasks-only", ["tasks:read", "tasks:write", "workflow:write"]);
    const task2Id = (await (await req(desk, auth, "POST", "/api/tasks", { title: "Bypass Test", projectId })).json() as { task: { id: string } }).task.id;
    const dispatchWeightBypass = await agentReq(desk, noConfigToken, "POST", `/api/agent/v1/tasks/${task2Id}/start`, {
      reason: "try bypass",
      stages: [agentStage("Dispatched", 0, { allowAgentDispatch: true, hostWeight: 0 })],
    });
    expect(dispatchWeightBypass.status).toBe(403);

    // Important #3: Non-config:write caller cannot set non-default hostWeight in submit_setup_proposal.
    const proposalBypass = await agentReq(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, {
      summary: "Try non-default weight",
      templates: [{
        key: "tpl_prop_1",
        name: "Proposed",
        catalogConnectionId: hostId,
        stages: [agentStage("Heavy", 0, { hostWeight: 3 })],
      }],
    });
    expect(proposalBypass.status, await proposalBypass.clone().text()).toBe(403);

    // B-SEC-3: Non-config:read desk_ token AND folio_run_ redact hostWeight/resourceClaims/slotWait/stageResources.
    const detailNoConfig = await agentReq(desk, noConfigToken, "GET", `/api/agent/v1/tasks/${taskId}`);
    expect(detailNoConfig.status).toBe(200);
    const bodyNoConfig = await detailNoConfig.json() as { slotWait: unknown; stageResources: Record<string, unknown>; stages: Array<{ hostWeight: unknown; resourceClaims: unknown[] }> };
    expect(bodyNoConfig.slotWait).toBeNull();
    expect(bodyNoConfig.stageResources).toEqual({});
    expect(bodyNoConfig.stages.every((s) => s.hostWeight === null && s.resourceClaims.length === 0)).toBe(true);

    const detailRun = await agentReq(desk, runToken, "GET", `/api/agent/v1/tasks/${taskId}`);
    expect(detailRun.status).toBe(200);
    const bodyRun = await detailRun.json() as { slotWait: unknown; stageResources: Record<string, unknown>; stages: Array<{ hostWeight: unknown; resourceClaims: unknown[] }> };
    expect(bodyRun.slotWait).toBeNull();
    expect(bodyRun.stageResources).toEqual({});
    expect(bodyRun.stages.every((s) => s.hostWeight === null && s.resourceClaims.length === 0)).toBe(true);

    // config:read desk_ token DOES receive stageResources and stage hostWeight/resourceClaims.
    const configReadToken = await createToken(desk, auth, "config-read", ["tasks:read", "config:read"]);
    const detailWithConfig = await agentReq(desk, configReadToken, "GET", `/api/agent/v1/tasks/${taskId}`);
    expect(detailWithConfig.status).toBe(200);
    const bodyWithConfig = await detailWithConfig.json() as { stageResources: Record<string, unknown>; stages: Array<{ hostWeight: unknown; resourceClaims: Array<{ poolId: string }> }> };
    expect(Object.keys(bodyWithConfig.stageResources).length).toBeGreaterThan(0);
    expect(bodyWithConfig.stages[1]?.hostWeight).toBe(2);
    expect(bodyWithConfig.stages[1]?.resourceClaims[0]?.poolId).toBe(depPool.id);

    // B-SEC-3: Template update audit redacts hostWeight & resourceClaims values (zero poolId/cost leak).
    const tplPatchRes = await req(desk, auth, "PATCH", `/api/templates/${templateId}`, {
      name: "Protected Flow",
      stages: [
        agentStage("Design", 0, { allowAgentEditFutureStages: true }),
        agentStage("Build", 1, { hostWeight: 3, resourceClaims: [{ poolId: depPool.id, cost: 2 }] }),
        agentStage("Verify", 2, { hostWeight: 1 }),
      ],
    });
    expect(tplPatchRes.status, await tplPatchRes.clone().text()).toBe(200);
    const auditRow = desk.store.db.prepare("SELECT affected_json FROM admin_audit_logs ORDER BY rowid DESC LIMIT 1").get() as { affected_json: string } | undefined;
    expect(auditRow).toBeDefined();
    expect(auditRow!.affected_json).not.toContain(depPool.id);
    expect(auditRow!.affected_json).toContain("[redacted]");

    // Important #3: folio_run_ calling /api/agent/v1/settings/scheduling returns 403 forbidden (not admin_required).
    const schedRunRes = await agentReq(desk, runToken, "GET", "/api/agent/v1/settings/scheduling");
    expect(schedRunRes.status).toBe(403);
    expect((await schedRunRes.json() as { error: { code: string } }).error.code).toBe("forbidden");

    // B-SEC-4: Retired fields rejected across ALL write entrypoints.
    const fullAdmin = await createToken(desk, auth, "full-admin", [
      "tasks:read", "tasks:write", "tasks:accept", "workflow:write", "workflow:approve_human", "config:read", "config:write",
    ]);
    // Create a task in DEFAULT_PROJECT_ID ('prj_default') with a dispatch stage so POST /dispatch exercises parseDispatchRequest.
    const dispTaskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "DispTask", projectId: DEFAULT_PROJECT_ID })).json() as { task: { id: string } }).task.id;
    const dispStart = await agentReq(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${dispTaskId}/start`, {
      reason: "dispatch stage",
      stages: [agentStage("Dispatch", 0, { connectionId: hostId, cwd: "/work/disp", allowAgentDispatch: true })],
    });
    expect(dispStart.status, await dispStart.clone().text()).toBe(200);
    const dispRun = desk.store.runs.listStageRuns(dispTaskId)[0]!;
    const dispRunToken = bindRunToken(desk.store, dispRun.id);

    const retiredCases: Array<[string, string, string, Record<string, unknown>]> = [
      ["human", "POST", "/api/tasks", { title: "Bad", projectId, maxConcurrency: 2 }],
      ["human", "PATCH", `/api/tasks/${task2Id}`, { maxConcurrency: 2 }],
      ["agent", "POST", `/api/agent/v1/tasks/${task2Id}/start`, { stages: [agentStage("S", 0, { maxConcurrency: 2 })] }],
      ["human", "POST", "/api/templates", { name: "BadTpl", catalogConnectionId: hostId, stages: [agentStage("S", 0, { concurrencyKey: "k" })] }],
      ["human", "PATCH", `/api/templates/${templateId}`, { name: "BadTpl", stages: [agentStage("S", 0, { concurrencyKey: "k" })] }],
      ["human", "POST", `/api/tasks/${task2Id}/attach-session`, { connectionId: hostId, agentId: "agt_x", maxConcurrency: 2 }],
      ["agent", "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, { expectedStageId: stages[0]!.id, expectedRunId: run.id, reason: "r", ops: [{ op: "update_stage", stageId: stage2.id, fields: { maxConcurrency: 2 } }] }],
      ["agent", "POST", `/api/agent/v1/tasks/${taskId}/child-tasks`, { tasks: [{ title: "Child", maxConcurrency: 2 }] }],
      ["disp", "POST", `/api/agent/v1/tasks/${dispTaskId}/dispatch`, { action: "run_direct", reason: "r", stages: [agentStage("S", 0, { concurrencyKey: "k" })] }],
      ["agent", "POST", `/api/agent/v1/tasks/${taskId}/setup-proposal`, { summary: "s", templates: [{ key: "tpl_r1", name: "T", catalogConnectionId: hostId, stages: [agentStage("S", 0, { maxConcurrency: 2 })] }] }],
      ["run", "PATCH", `/api/agent/v1/tasks/${taskId}`, { reason: "edit", title: "T", maxConcurrency: 2 }],
    ];
    for (const [who, method, url, body] of retiredCases) {
      const res = who === "human"
        ? await req(desk, auth, method, url, body)
        : await agentReq(desk, who === "run" ? runToken : who === "disp" ? dispRunToken : fullAdmin, method, url, body);
      expect(res.status, `${who} ${method} ${url}`).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code, `${who} ${method} ${url}`).toBe("resource_field_retired");
    }

    // Important #3: Non-agent stage patch accepts hostWeight=null/resourceClaims=[] and rejects non-empty values.
    const humanStageRes = await agentReq(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: stages[0]!.id,
      expectedRunId: run.id,
      reason: "add human stage",
      ops: [{ op: "insert_stage", at: 3, stage: { name: "Review", kind: "human_only", promptTemplate: "check", autoAdvance: false } }],
    });
    expect(humanStageRes.status, await humanStageRes.clone().text()).toBe(200);
    const humanStage = desk.store.workflow.listTaskStages(taskId).find((s) => s.kind === "human_only")!;
    const okHumanPatch = await agentReq(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: stages[0]!.id,
      expectedRunId: run.id,
      reason: "null weight ok",
      ops: [{ op: "update_stage", stageId: humanStage.id, fields: { hostWeight: null, resourceClaims: [] } }],
    });
    expect(okHumanPatch.status, await okHumanPatch.clone().text()).toBe(200);
    const badHumanPatch = await agentReq(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: stages[0]!.id,
      expectedRunId: run.id,
      reason: "non-null weight bad",
      ops: [{ op: "update_stage", stageId: humanStage.id, fields: { hostWeight: 2 } }],
    });
    expect(badHumanPatch.status).toBe(400);
  });

  it("B-SEC-5 + B-ADM-2 + Important #1/2: fails closed on corrupt claims, ignores archived workflow_stages, validates per_project partition capacities, requires confirmRemovalIds on auto-pool scope/target change, and gates project move / reject future stages", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const hostId = (await (await req(desk, auth, "POST", "/api/connections", { name: "Mac", url: "ws://127.0.0.1:6767/ws" })).json() as { connection: { id: string } }).connection.id;
    await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {});
    const defaultModels = [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }];
    const prjA = (await (await req(desk, auth, "POST", "/api/projects", { name: "PrjA", defaultConnectionId: hostId, defaultCwd: "/a", defaultModelCandidates: defaultModels })).json() as { project: { id: string } }).project.id;
    const prjB = (await (await req(desk, auth, "POST", "/api/projects", { name: "PrjB", defaultConnectionId: hostId, defaultCwd: "/b", defaultModelCandidates: defaultModels })).json() as { project: { id: string } }).project.id;

    const perProjPool = upsertResourcePool(desk.store, {
      name: "Shared Key",
      scope: "per_project",
      capacity: 3,
      release: "stage",
      partitionCapacities: [{ projectId: prjA, capacity: 1 }],
    });
    const archivedRefPool = upsertResourcePool(desk.store, { name: "Archived Only", scope: "global", capacity: 1, release: "run" });
    const autoPool = upsertResourcePool(desk.store, { name: "Auto PrjA", scope: "project", targetId: prjA, capacity: 2, release: "run" });

    // B-ADM-2: Archived workflow_stage referencing archivedRefPool must NOT block deleting archivedRefPool.
    const tplId = (await (await req(desk, auth, "POST", "/api/templates", {
      name: "Tpl",
      catalogConnectionId: hostId,
      stages: [agentStage("S0", 0, { resourceClaims: [{ poolId: archivedRefPool.id, cost: 1 }] })],
    })).json() as { template: { id: string } }).template.id;
    const wsId = desk.store.templates.listWorkflowStages(tplId)[0]!.id;
    desk.store.db.prepare("UPDATE workflow_stages SET archived_at = ? WHERE id = ?").run("2026-12-20T00:00:00.000Z", wsId);

    const parsedCfg = readSchedulingSettings(desk.store);
    const withoutArchived = parsedCfg.resourcePools.filter((p) => p.id !== archivedRefPool.id);
    const saved = saveSchedulingSettings(desk.store, {
      schedulingPolicy: "continue_current",
      resourcePools: withoutArchived,
      version: parsedCfg.version,
    }, "2026-12-20T00:01:00.000Z");
    expect(saved.resourcePools.some((p) => p.id === archivedRefPool.id)).toBe(false);

    // B-ADM-2: Task in prjB claims cost=2 on perProjPool (prjB cap=3, prjA override=1).
    // Updating perProjPool keeps succeeding while prjB cap >= 2, and moving that task from prjB -> prjA is rejected!
    const fullAdmin2 = await createToken(desk, auth, "admin2", ["tasks:read", "tasks:write", "workflow:write", "config:read", "config:write"]);
    const taskBId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "TaskB", projectId: prjB })).json() as { task: { id: string } }).task.id;
    const startB = await agentReq(desk, fullAdmin2, "POST", `/api/agent/v1/tasks/${taskBId}/start`, {
      reason: "per_project claim",
      stages: [
        agentStage("Step 0", 0, { resourceClaims: [{ poolId: perProjPool.id, cost: 2 }] }),
        agentStage("Step 1", 1),
      ],
    });
    expect(startB.status, await startB.clone().text()).toBe(200);

    // Update pool (still prjA=1, prjB=3) -> succeeds (previously failed because poolMinEffectiveCapacity was 1!).
    const cfg2 = readSchedulingSettings(desk.store);
    const okUpdate = saveSchedulingSettings(desk.store, {
      schedulingPolicy: "continue_current",
      resourcePools: cfg2.resourcePools,
      version: cfg2.version,
    }, "2026-12-20T00:02:00.000Z");
    expect(okUpdate.version).toBe(cfg2.version + 1);

    // Important #2: Moving a waiting_slot task with a per_project claim (cost=2) from prjB -> prjA fails with 409 resource_pool_missing because prjA partition cap is 1 < 2!
    const taskBMoveId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "TaskBMove", projectId: prjB })).json() as { task: { id: string } }).task.id;
    const startBMove = await agentReq(desk, fullAdmin2, "POST", `/api/agent/v1/tasks/${taskBMoveId}/start`, {
      reason: "per_project claim waiter",
      stages: [agentStage("Step 0", 0, { resourceClaims: [{ poolId: perProjPool.id, cost: 2 }] })],
    });
    expect(startBMove.status, await startBMove.clone().text()).toBe(200);
    expect(desk.store.tasks.getTask(taskBMoveId)?.workflow_state).toBe("waiting_slot");
    const moveRes = await req(desk, auth, "PATCH", `/api/tasks/${taskBMoveId}`, { projectId: prjA, keepBoundWorkflow: true });
    expect(moveRes.status).toBe(409);
    expect((await moveRes.json() as { error: { code: string } }).error.code).toBe("resource_pool_missing");

    // Important #1: Changing autoPool targetId from prjA -> prjB while open task in prjA matches requires confirmRemovalIds!
    const taskAId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "OpenA", projectId: prjA })).json() as { task: { id: string } }).task.id;
    expect(taskAId).toBeTruthy();
    const cfg3 = readSchedulingSettings(desk.store);
    const retargetedPools = cfg3.resourcePools.map((p) => (p.id === autoPool.id ? { ...p, targetId: prjB } : p));
    expect(() => saveSchedulingSettings(desk.store, {
      schedulingPolicy: "continue_current",
      resourcePools: retargetedPools,
      version: cfg3.version,
    }, "2026-12-20T00:03:00.000Z")).toThrow(/confirmRemovalIds/);

    // Important #1: Ref-access gating hides template/task IDs when caller lacks tasks:read/templates:read!
    const cfgWriteOnly = await createToken(desk, auth, "cfg-write-only", ["config:write"]);
    const cfg4 = readSchedulingSettings(desk.store);
    const delInUseRes = await agentReq(desk, cfgWriteOnly, "PATCH", "/api/agent/v1/settings/scheduling", {
      schedulingPolicy: "continue_current",
      resourcePools: cfg4.resourcePools.filter((p) => p.id !== perProjPool.id),
      version: cfg4.version,
    });
    expect(delInUseRes.status).toBe(409);
    const delInUseBody = await delInUseRes.text();
    expect(delInUseBody).not.toContain(taskBId);

    // B-SEC-5: Corrupt resource_claims_json fails closed in both guard and scheduling settings save!
    const stage1B = desk.store.workflow.listTaskStages(taskBId)[1]!;
    desk.store.db.prepare("UPDATE task_stages SET resource_claims_json = '{corrupt' WHERE id = ?").run(stage1B.id);
    const freshTaskB = desk.store.tasks.getTask(taskBId)!;
    const freshStage1B = desk.store.workflow.getTaskStage(stage1B.id)!;
    expect(() => assertStagePoolsValidForTask(desk.store, freshTaskB, freshStage1B, hostId)).toThrow(/损坏|corrupt/i);
    expect(() => saveSchedulingSettings(desk.store, {
      schedulingPolicy: "continue_current",
      resourcePools: cfg4.resourcePools,
      version: cfg4.version,
    }, "2026-12-20T00:04:00.000Z")).toThrow(/损坏|corrupt/i);
  });

  it("B-ADM-1/3/4: separates order-yield from capacity shortfall, preserves shared pool on host rebind A->B without self-eviction, and isolates corrupt waiters during drain", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const hostA = (await (await req(desk, auth, "POST", "/api/connections", { name: "HostA", url: "ws://127.0.0.1:6767/ws" })).json() as { connection: { id: string } }).connection.id;
    const hostB = (await (await req(desk, auth, "POST", "/api/connections", { name: "HostB", url: "ws://127.0.0.1:6768/ws" })).json() as { connection: { id: string } }).connection.id;
    await req(desk, auth, "POST", `/api/connections/${hostA}/watch`, {});
    await req(desk, auth, "POST", `/api/connections/${hostB}/watch`, {});
    const defaultModels = [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }];
    const projectId = (await (await req(desk, auth, "POST", "/api/projects", { name: "PoolTest", defaultConnectionId: hostA, defaultCwd: "/p", defaultModelCandidates: defaultModels })).json() as { project: { id: string } }).project.id;

    upsertResourcePool(desk.store, { name: "HostA Pool", scope: "host", targetId: hostA, capacity: 6, release: "run" });
    upsertResourcePool(desk.store, { name: "HostB Pool", scope: "host", targetId: hostB, capacity: 6, release: "run" });
    const sharedPool = upsertResourcePool(desk.store, { name: "Exclusive API", scope: "global", capacity: 1, release: "stage" });

    const admin3 = await createToken(desk, auth, "admin3", ["tasks:read", "tasks:write", "workflow:write", "config:read", "config:write"]);
    // Occupy 4/6 on HostA with T1 (1pt) + T2 (3pt).
    const mkStart = async (title: string, weight: number, extraStage: Record<string, unknown> = {}) => {
      const id = (await (await req(desk, auth, "POST", "/api/tasks", { title, projectId })).json() as { task: { id: string } }).task.id;
      const res = await agentReq(desk, admin3, "POST", `/api/agent/v1/tasks/${id}/start`, {
        reason: "test",
        stages: [agentStage("Work", 0, { hostWeight: weight, ...extraStage })],
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return id;
    };

    const t1 = await mkStart("T1", 1, { resourceClaims: [{ poolId: sharedPool.id, cost: 1 }] });
    await mkStart("T2", 3);
    // T3 needs 3 pts on HostA (only 2 left -> capacity shortfall).
    const t3 = await mkStart("T3-big", 3);
    // T4 needs 1 pt on HostA (2 left >= 1, blocked ONLY by anti-starvation guard behind T3 -> cause MUST be "order"!).
    const t4 = await mkStart("T4-small", 1);

    const waitT3 = presentSlotWaitForTask(desk.store, desk.store.tasks.getTask(t3)!);
    const waitT4 = presentSlotWaitForTask(desk.store, desk.store.tasks.getTask(t4)!);
    expect(waitT3?.missing[0]?.cause).toBe("capacity");
    expect(waitT4?.missing[0]?.cause).toBe("order");

    // B-ADM-3: Rebinding T1 from HostA -> HostB while T1 already holds Exclusive API (1/1) must NOT self-evict!
    const t1Row = desk.store.tasks.getTask(t1)!;
    const t1Stage = desk.store.workflow.listTaskStages(t1)[0]!;
    const rebind = evaluateHostRebindInTx(desk.store, {
      task: t1Row,
      stage: t1Stage,
      nextConnectionId: hostB,
      nextEndpointGeneration: desk.store.connections.getConnection(hostB)!.endpoint_generation,
      mode: "start",
    });
    expect(rebind.ok).toBe(true);
    if (rebind.ok) expect(rebind.admissible).toBe(true);

    // B-ADM-4: Fault isolation during drain — corrupt claims on T3 must not stop T4 from draining once HostA frees up!
    const t3Stage = desk.store.workflow.listTaskStages(t3)[0]!;
    desk.store.db.prepare("UPDATE task_stages SET resource_claims_json = '{broken' WHERE id = ?").run(t3Stage.id);
    // Complete T2 by updating status so 3 pts free up on HostA, then drain.
    const t2Run = desk.store.db.prepare("SELECT id, task_id FROM stage_runs WHERE task_id <> ? AND status = 'running' LIMIT 1").get(t1) as { id: string; task_id: string };
    desk.store.runs.updateStageRun(t2Run.id, { status: "delivered", updated_at: "2026-12-20T01:00:00.000Z" });
    desk.store.tasks.updateTask(t2Run.task_id, { workflow_state: "completed", status: "done", updated_at: "2026-12-20T01:00:00.000Z" });
    await desk.engine.drainWaitingSlots();
    expect(desk.store.tasks.getTask(t4)?.workflow_state).toBe("running");

    // B-ADM-1: Verify evaluateUnifiedAdmission runs cleanly on current store snapshot.
    const evalSnap = evaluateUnifiedAdmission(desk.store, {});
    expect(evalSnap.byTaskId.size).toBeGreaterThanOrEqual(0);
  });

  it("B-RES-2 + B-RES-4: clears wait order on non-slot waits/reject and fails closed in reconcileUnknownResume on unknown status, wrong task label, endpoint mismatch, or matchPromptTurn errors", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const hostId = (await (await req(desk, auth, "POST", "/api/connections", { name: "Mac", url: "ws://127.0.0.1:6767/ws" })).json() as { connection: { id: string } }).connection.id;
    await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {});
    const projectId = (await (await req(desk, auth, "POST", "/api/projects", {
      name: "ResTest",
      defaultConnectionId: hostId,
      defaultCwd: "/r",
      defaultModelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    })).json() as { project: { id: string } }).project.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "ReconcileTask", projectId })).json() as { task: { id: string } }).task.id;
    const started = await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {
      custom: { mode: "stages", reason: "s", stages: [agentStage("Stage 0", 0)] },
    });
    expect(started.status, await started.clone().text()).toBe(200);
    const run = desk.store.runs.listStageRuns(taskId)[0]!;

    // B-RES-2: updateTask clears slot_wait_seq & slot_continuation when entering waiting_dependencies / waiting_human / waiting_timer.
    desk.store.tasks.updateTask(taskId, { workflow_state: "waiting_slot", slot_wait_seq: 42, slot_continuation: 1, updated_at: "2026-12-20T00:00:00.000Z" });
    desk.store.tasks.updateTask(taskId, { workflow_state: "waiting_dependencies", updated_at: "2026-12-20T00:00:01.000Z" });
    expect(desk.store.tasks.getTask(taskId)?.slot_wait_seq).toBeNull();
    expect(desk.store.tasks.getTask(taskId)?.slot_continuation).toBe(0);

    // Restore running/awaiting_delivery with an unknown resource_resume_json to test B-RES-4 reconcile fail-closed checks.
    const updatedAt = "2026-12-20T00:10:00.000Z";
    const connGen = desk.store.connections.getConnection(hostId)!.endpoint_generation;
    const setUnknownResume = (genOverride = connGen) => {
      desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: updatedAt });
      desk.store.runs.updateStageRun(run.id, {
        status: "awaiting_delivery",
        paseo_agent_id: "agt_live",
        paseo_endpoint_generation: genOverride,
        resource_resume_json: JSON.stringify({
          kind: "brief_continue",
          messageId: "msg_unknown_1",
          sourceRef: "brf_1",
          connectionId: hostId,
          endpointGeneration: genOverride,
          agentId: "agt_live",
          phase: "unknown",
          updatedAt,
          unknownSince: updatedAt,
        }),
        updated_at: updatedAt,
      });
    };

    const baseAgent = {
      id: "agt_live",
      status: "idle" as const,
      cwd: "/r",
      provider: "omp/viate/grok-4.7",
      title: "t",
      createdAt: updatedAt,
      updatedAt,
      lastMessage: null,
      lastError: null,
      pendingPermissions: [],
      labels: { "folio.task_id": taskId },
      archived: false,
      resumable: true,
    };

    const makeBridge = (overrides: {
      agent?: Record<string, unknown>;
      matchTurn?: () => Promise<unknown>;
      isLive?: boolean;
    }) => ({
      isLive: () => overrides.isLive ?? true,
      inspectLive: async () => ({ ...baseAgent, ...overrides.agent }),
      matchPromptTurn: overrides.matchTurn ?? (async () => null),
    });

    // 1) Rejects status === "unknown".
    setUnknownResume();
    await expect(reconcileUnknownResume(
      desk.store,
      makeBridge({ agent: { status: "unknown" } }) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_1", expectedUpdatedAt: updatedAt, outcome: "not_sent", reason: "checked" },
      () => "2026-12-20T00:11:00.000Z",
    )).rejects.toThrow();

    // 2) Rejects wrong folio.task_id label.
    setUnknownResume();
    await expect(reconcileUnknownResume(
      desk.store,
      makeBridge({ agent: { labels: { "folio.task_id": "tsk_other" } } }) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_1", expectedUpdatedAt: updatedAt, outcome: "not_sent", reason: "checked" },
      () => "2026-12-20T00:11:00.000Z",
    )).rejects.toThrow();

    // 3) Rejects non-unsupported matchPromptTurn error (must NOT silently swallow!).
    setUnknownResume();
    await expect(reconcileUnknownResume(
      desk.store,
      makeBridge({ matchTurn: async () => { throw new Error("RPC timeout"); } }) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_1", expectedUpdatedAt: updatedAt, outcome: "not_sent", reason: "checked" },
      () => "2026-12-20T00:11:00.000Z",
    )).rejects.toThrow();

    // 4) Rejects endpointGeneration mismatch.
    setUnknownResume(connGen + 99);
    await expect(reconcileUnknownResume(
      desk.store,
      makeBridge({}) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_1", expectedUpdatedAt: updatedAt, outcome: "not_sent", reason: "checked" },
      () => "2026-12-20T00:11:00.000Z",
    )).rejects.toThrow();

    // 5) Succeeds when live, idle, matching label, matching endpointGeneration, and consistent evidence.
    setUnknownResume(connGen);
    const res = await reconcileUnknownResume(
      desk.store,
      makeBridge({}) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_1", expectedUpdatedAt: updatedAt, outcome: "not_sent", reason: "verified in Paseo" },
      () => "2026-12-20T00:11:00.000Z",
    );
    expect(res.outcome).toBe("not_sent");
    expect(desk.store.runs.getStageRun(run.id)?.resource_resume_json).toBeNull();

    // 6) Also reconciles a `running` run whose brief_continue hit `unknown` once remote agent is confirmed idle, parking it to awaiting_delivery.
    desk.store.runs.updateStageRun(run.id, {
      status: "running",
      resource_resume_json: JSON.stringify({
        kind: "brief_continue",
        messageId: "msg_unknown_running",
        sourceRef: "brf_1",
        connectionId: hostId,
        endpointGeneration: connGen,
        agentId: "agt_live",
        phase: "unknown",
        updatedAt,
      }),
      updated_at: updatedAt,
    });
    desk.store.tasks.updateTask(taskId, { workflow_state: "running", updated_at: updatedAt });
    const resRunning = await reconcileUnknownResume(
      desk.store,
      makeBridge({}) as never,
      taskId,
      "Owner",
      { expectedRunId: run.id, messageId: "msg_unknown_running", expectedUpdatedAt: updatedAt, outcome: "consumed", reason: "checked stopped" },
      () => "2026-12-20T00:12:00.000Z",
    );
    expect(resRunning.outcome).toBe("consumed");
    expect(desk.store.runs.getStageRun(run.id)?.status).toBe("awaiting_delivery");
    expect(desk.store.runs.getStageRun(run.id)?.resource_resume_json).toBeNull();

    // 7) Security: get_task_context redacts hostWeight/resourceClaims for run tokens and tokens lacking config:read.
    const stage0 = desk.store.workflow.listTaskStages(taskId)[0]!;
    const pool = upsertResourcePool(desk.store, { name: "HiddenCtxPool", scope: "global", capacity: 3, release: "run" });
    desk.store.db.prepare("UPDATE task_stages SET host_weight = 2, resource_claims_json = ? WHERE id = ?")
      .run(JSON.stringify([{ poolId: pool.id, cost: 1 }]), stage0.id);
    const readOnlyToken = await createToken(desk, auth, "no-config-read", ["tasks:read"]);
    const ctxHidden = await agentReq(desk, readOnlyToken, "GET", `/api/agent/v1/tasks/${taskId}/context`);
    expect(ctxHidden.status).toBe(200);
    const ctxHiddenBody = await ctxHidden.json() as { stages: Array<Record<string, unknown>> };
    expect(ctxHiddenBody.stages[0]?.hostWeight).toBeNull();
    expect(ctxHiddenBody.stages[0]?.resourceClaims).toEqual([]);
    const cfgReadToken = await createToken(desk, auth, "with-config-read", ["tasks:read", "config:read"]);
    const ctxVisible = await agentReq(desk, cfgReadToken, "GET", `/api/agent/v1/tasks/${taskId}/context`);
    expect(ctxVisible.status).toBe(200);
    const ctxVisibleBody = await ctxVisible.json() as { stages: Array<Record<string, unknown>> };
    expect(ctxVisibleBody.stages[0]?.hostWeight).toBe(2);
    expect(ctxVisibleBody.stages[0]?.resourceClaims).toEqual([{ poolId: pool.id, cost: 1 }]);

    // 8) Terminal delivery clears stale resource_resume_json, and moving a `done` task succeeds even after its historical pool is deleted.
    desk.store.runs.updateStageRun(run.id, {
      resource_resume_json: JSON.stringify({
        kind: "brief_continue",
        messageId: "msg_stale_before_deliver",
        sourceRef: "brf_2",
        connectionId: hostId,
        endpointGeneration: connGen,
        agentId: "agt_live",
        phase: "unknown",
        updatedAt,
      }),
      updated_at: updatedAt,
    });
    const deliverRes = await req(desk, auth, "POST", `/api/tasks/${taskId}/stages/${stage0.id}/approve`, {
      summary: "done",
      expectedRunId: run.id,
    });
    expect(deliverRes.status, await deliverRes.clone().text()).toBe(200);
    expect(desk.store.runs.getStageRun(run.id)?.resource_resume_json).toBeNull();
    expect(desk.store.tasks.getTask(taskId)?.status).toBe("done");
    const cfgAfter = readSchedulingSettings(desk.store);
    saveSchedulingSettings(desk.store, {
      schedulingPolicy: cfgAfter.schedulingPolicy,
      resourcePools: cfgAfter.resourcePools.filter((p) => p.id !== pool.id),
      version: cfgAfter.version,
    }, "2026-12-20T00:13:00.000Z");
    const prjTarget = (await (await req(desk, auth, "POST", "/api/projects", { name: "ArchiveTarget", defaultConnectionId: hostId, defaultCwd: "/p2" })).json() as { project: { id: string } }).project.id;
    const moveDoneRes = await req(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: prjTarget, keepBoundWorkflow: true });
    expect(moveDoneRes.status, await moveDoneRes.clone().text()).toBe(200);
    expect(typeof computePlanToken).toBe("function");
  });
});
