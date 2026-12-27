import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import { openFolio } from "../server/open.js";
import { UNRECONCILED_SPAWN_KIND } from "../server/domain/workflow/rules.js";
import { FakeSession, catalogConnectionFor, cleanup, fixturePassphrase, login, setProjectConcurrencyPool, upsertResourcePool } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("admin token regular reject hard limit", () => {
  it("allows 5 -> 6 via admin MCP and REST, then blocks 6 and 7 while parking once and keeping admin token usable", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "本机", true);
    const projectId = await makeProject(desk, auth, "上限项目", connectionId, 1);
    const sharedLane = upsertResourcePool(desk.store, { name: "shared-lane", scope: "per_project", capacity: 1, release: "stage" });
    const templateId = await makeTemplate(desk, auth, [
      agentStage("开发", 0, { resourceClaims: [{ poolId: sharedLane.id, cost: 1 }] }),
      agentStage("审查", 1, { defaultRejectPosition: 0 }),
    ], 3);
    const taskId = await makeTask(desk, auth, projectId, "主任务", templateId);
    const queuedTaskId = await makeTask(desk, auth, projectId, "排队任务", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();

    const admin = await issueAdmin(desk, auth, "full-admin");
    const stages = () => desk.store.workflow.listTaskStages(taskId);
    const devId = stages().find((s) => s.position === 0)!.id;
    const reviewId = stages().find((s) => s.position === 1)!.id;

    const firstDevRun = desk.store.tasks.getTask(taskId)!.current_run_id!;
    await desk.engine.deliverStage(taskId, firstDevRun, { kind: "agent", name: "开发 #1", stageRunId: firstDevRun }, { summary: "done" });
    await desk.bridge.drain();

    // Seed auto_reject_count = 5 so next admin send-back reaches 6 (hardLimit = 2 * 3 = 6).
    desk.store.tasks.updateTask(taskId, { auto_reject_count: 5, updated_at: ts() });
    const runAt5 = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const createsBefore6 = session.creates.length;

    const sixth = await mcpCall(desk, admin, "reject_stage", {
      taskId,
      stageId: reviewId,
      targetStageId: devId,
      expectedRunId: runAt5,
      reason: "第 6 次放行",
    });
    expect(toolStatus(sixth)).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(6);
    expect(session.creates.length).toBe(createsBefore6 + 1);

    // Move back to review stage at count = 6.
    const devRun6 = desk.store.tasks.getTask(taskId)!.current_run_id!;
    await desk.engine.deliverStage(taskId, devRun6, { kind: "agent", name: "开发 #2", stageRunId: devRun6 }, { summary: "done again" });
    await desk.bridge.drain();

    // Fill wait queue behind taskId before hitting the reject hard limit.
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${queuedTaskId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(queuedTaskId)?.workflow_state).toBe("waiting_slot");

    const parkedRunId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageToken6 = lastTaskToken(session, taskId);
    const createsBeforeBlock = session.creates.length;
    const eventsBeforeBlock = rejectEventsCount(desk, taskId);

    // Reading context must NOT park the run.
    const ctxBefore = await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`);
    expect(ctxBefore.status).toBe(200);
    expect(desk.store.runs.getStageRun(parkedRunId)?.status).toBe("running");

    // Bogus request flag cannot bypass hard limit.
    const blockedMcp = await mcpCall(desk, admin, "reject_stage", {
      taskId,
      stageId: reviewId,
      targetStageId: devId,
      expectedRunId: parkedRunId,
      reason: "第 7 次应拦截",
      exemptAutoRejectLimit: true,
    });
    expect(toolStatus(blockedMcp)).toBe(409);
    const mcpErrText = JSON.stringify(blockedMcp.result);
    expect(mcpErrText).toContain("auto_reject_limit");
    expect(mcpErrText).not.toMatch(/token is revoked|令牌已失效/i);

    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      auto_reject_count: 6,
      workflow_state: "waiting_human",
      status: "awaiting_review",
      current_stage_id: reviewId,
      current_run_id: parkedRunId,
      next_action: "",
    });
    expect(desk.store.runs.getStageRun(parkedRunId)).toMatchObject({
      status: "waiting_human",
      auto_reject_parked: 1,
      finished_at: null,
    });
    expect(session.creates.length).toBe(createsBeforeBlock + 1); // queuedTaskId took the released slot!
    expect(desk.store.tasks.getTask(queuedTaskId)?.workflow_state).toBe("running");
    expect(rejectEventsCount(desk, taskId)).toBe(eventsBeforeBlock);

    // Stage token revoked; admin token still usable.
    const deadStage = await agentJson(desk, stageToken6, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`);
    expect(deadStage.status).toBe(401);
    const aliveAdmin = await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}`);
    expect(aliveAdmin.status).toBe(200);

    // One system comment + one auto_reject_limited activity.
    const limitComments = () => desk.store.collaboration.listComments(taskId).filter((c) => c.actor_type === "system" && c.body.includes("6/6"));
    const limitActivities = () => desk.store.collaboration.listActivity(taskId).filter((a) => a.kind === "auto_reject_limited");
    expect(limitComments()).toHaveLength(1);
    expect(limitComments()[0]!.body).toContain("本次未打回");
    expect(limitActivities()).toHaveLength(1);
    expect(limitActivities()[0]!.body).toContain("6/6");

    // Retry via REST (same-stage redo & earlier-stage) returns 409 without duplicate comments/activities or spawns.
    const createsAfterPark = session.creates.length;
    const retryRest = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      expectedRunId: parkedRunId,
      reason: "重复重试不应刷屏",
      exemptAutoRejectLimit: true,
    });
    expect(retryRest.status).toBe(409);
    expect(await retryRest.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect(limitComments()).toHaveLength(1);
    expect(limitActivities()).toHaveLength(1);
    expect(session.creates.length).toBe(createsAfterPark);

    // Historical count = 7 is also blocked via REST.
    desk.store.tasks.updateTask(taskId, { auto_reject_count: 7, updated_at: ts() });
    const restAt7 = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      targetStageId: devId,
      expectedRunId: parkedRunId,
      reason: "历史 7 次也拦截",
    });
    expect(restAt7.status).toBe(409);
    expect(await restAt7.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(7);

    // Explicit reset clears to 0 without waking run or reviving old stage token.
    const resetRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/reject-count/reset`, { reason: "人工确认" });
    expect(resetRes.status).toBe(200);
    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      auto_reject_count: 0,
      workflow_state: "waiting_human",
      current_run_id: parkedRunId,
    });
    expect(desk.store.runs.getStageRun(parkedRunId)?.auto_reject_parked).toBe(1);
    expect((await agentJson(desk, stageToken6, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`)).status).toBe(401);

    // After reset, admin reject succeeds from 1 and clears auto_reject_parked on the old run.
    const afterReset = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      targetStageId: devId,
      expectedRunId: parkedRunId,
      reason: "重置后重新打回",
    });
    expect(afterReset.status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);
    expect(desk.store.runs.getStageRun(parkedRunId)).toMatchObject({ status: "rejected", auto_reject_parked: 0 });
  });

  it("parks awaiting_delivery and preserves manual board blocked status, releasing stage-release resource pool", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "本机", true);
    const projectId = await makeProject(desk, auth, "受阻", connectionId, 0);
    const gpuPool = upsertResourcePool(desk.store, { name: "gpu-box", scope: "per_project", capacity: 1, release: "stage" });
    const templateId = await makeTemplate(desk, auth, [
      agentStage("实现", 0, { resourceClaims: [{ poolId: gpuPool.id, cost: 1 }] }),
    ], 1);
    const taskId = await makeTask(desk, auth, projectId, "任务A", templateId);
    const waiterId = await makeTask(desk, auth, projectId, "任务B", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;

    // Park in awaiting_delivery while holding explicit concurrencyKey.
    desk.store.runs.updateStageRun(runId, { status: "awaiting_delivery", updated_at: ts() });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", status: "blocked", auto_reject_count: 2, updated_at: ts() });
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${waiterId}/start`, {})).status).toBe(200);
    expect(desk.store.tasks.getTask(waiterId)?.workflow_state).toBe("waiting_slot");

    const admin = await issueAdmin(desk, auth, "admin");
    const res = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${stageId}/reject`, {
      expectedRunId: runId,
      reason: "超限停靠保留人工受阻",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    await desk.bridge.drain();

    expect(desk.store.tasks.getTask(taskId)).toMatchObject({
      workflow_state: "waiting_human",
      status: "blocked",
      auto_reject_count: 2,
    });
    expect(desk.store.runs.getStageRun(runId)).toMatchObject({
      status: "waiting_human",
      auto_reject_parked: 1,
      finished_at: null,
    });
    // Explicit concurrencyKey bucket released so waiter can launch!
    expect(desk.store.tasks.getTask(waiterId)?.workflow_state).toBe("running");

    // Late running snapshot via Paseo does not wake a parked run.
    const parkedAgentId = desk.store.runs.getStageRun(runId)?.paseo_agent_id;
    const foundAgent = session.agents.find((agent) => agent.id === parkedAgentId);
    if (foundAgent) {
      foundAgent.status = "running";
      session.emitAgents();
    }
    await desk.bridge.drain();
    expect(desk.store.runs.getStageRun(runId)?.status).toBe("waiting_human");
    expect(desk.store.tasks.getTask(taskId)?.workflow_state).toBe("waiting_human");
  });

  it("handles concurrent admin reject calls at hard limit with a single park record", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "本机", true);
    const projectId = await makeProject(desk, auth, "并发", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [agentStage("开发", 0)], 1);
    const taskId = await makeTask(desk, auth, projectId, "并发超限", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    desk.store.tasks.updateTask(taskId, { auto_reject_count: 2, updated_at: ts() });
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stageId = desk.store.tasks.getTask(taskId)!.current_stage_id!;
    const admin = await issueAdmin(desk, auth, "admin");

    const [a, b] = await Promise.all([
      agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${stageId}/reject`, { expectedRunId: runId, reason: "并发 1" }),
      mcpCall(desk, admin, "reject_stage", { taskId, stageId, expectedRunId: runId, reason: "并发 2" }),
    ]);
    expect(a.status).toBe(409);
    expect(toolStatus(b)).toBe(409);
    expect(desk.store.collaboration.listComments(taskId).filter((c) => c.actor_type === "system")).toHaveLength(1);
    expect(desk.store.collaboration.listActivity(taskId).filter((act) => act.kind === "auto_reject_limited")).toHaveLength(1);
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(2);
  });

  it("updates context guidance and availableActions at hard limit across inject=true/false, MCP/REST, and custom prompt", async () => {
    for (const inject of [true, false]) {
      const session = new FakeSession();
      session.holdWaits = true;
      const desk = await boot(session);
      const auth = await login(desk.app, desk.passphrase);
      const connectionId = await connect(desk, auth, `host-${inject}`, inject);
      const projectId = await makeProject(desk, auth, "指引", connectionId, 0);
      const customPrompt = "Keep this custom text verbatim.";
      const templateId = await makeTemplate(desk, auth, [
        agentStage("设计", 0),
        agentStage("实现", 1, { defaultRejectPosition: 0 }),
      ], 1);
      const taskId = await makeTask(desk, auth, projectId, "触顶上下文", templateId);
      expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
      await desk.bridge.drain();
      const firstRun = desk.store.tasks.getTask(taskId)!.current_run_id!;
      await desk.engine.deliverStage(taskId, firstRun, { kind: "agent", name: "设计 #1", stageRunId: firstRun }, { summary: "ok" });
      await desk.bridge.drain();
      desk.store.tasks.updateTask(taskId, { auto_reject_count: 2, updated_at: ts() });

      const admin = await issueAdmin(desk, auth, "admin");
      const restStage = await (await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`)).json() as {
        rules: {
          canReject: boolean;
          defaultRejectStage: { name: string } | null;
          rejectGuidance: string;
          rejectLimitGuidance: string;
          availableActions: Array<{ tool: string }>;
        };
      };
      const mcpStage = toolPayload(await mcpCall(desk, admin, "get_task_context", { taskId, mode: "stage" })) as typeof restStage;
      expect(mcpStage.rules).toEqual(restStage.rules);
      expect(restStage.rules.canReject).toBe(false);
      expect(restStage.rules.defaultRejectStage?.name).toBe("设计");
      expect(restStage.rules.rejectGuidance).toBe("Automatic send-backs have reached the hard limit. Leave the decision to a human.");
      expect(restStage.rules.rejectLimitGuidance).toContain("[IMPORTANT — REJECT THRESHOLD REACHED]");
      expect(restStage.rules.rejectLimitGuidance).toContain("sent back 2 times");
      expect(restStage.rules.rejectLimitGuidance).not.toMatch(/reject_stage|reset_reject_count/);
      expect(restStage.rules.availableActions.map((a) => a.tool)).not.toContain("reject_stage");
      expect(restStage.rules.availableActions.map((a) => a.tool)).not.toContain("reset_reject_count");

      for (const mode of ["", "&mode=full"]) {
        const view = await (await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/context?x=1${mode}`)).json() as {
          rules: { availableActions: Array<{ tool: string }> };
        };
        expect(view.rules.availableActions.map((a) => a.tool)).not.toContain("reject_stage");
        expect(view.rules.availableActions.map((a) => a.tool)).not.toContain("reset_reject_count");
      }

      // Custom prompt retained verbatim when configured.
      desk.store.tasks.updateTask(taskId, { reject_limit_prompt: customPrompt, updated_at: ts() });
      const withCustom = await (await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`)).json() as typeof restStage;
      expect(withCustom.rules.rejectLimitGuidance).toContain(customPrompt);

      // Failed state also hides reject_stage at hard limit.
      const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
      desk.store.runs.updateStageRun(runId, { status: "error", error: "boom", finished_at: ts(), updated_at: ts() });
      desk.store.tasks.updateTask(taskId, { workflow_state: "failed", status: "blocked", updated_at: ts() });
      const failedCtx = await (await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`)).json() as typeof restStage;
      expect(failedCtx.rules.availableActions.map((a) => a.tool)).not.toContain("reject_stage");
      expect(failedCtx.rules.canReject).toBe(false);
    }
  });

  it("exempts human UI rejects and authorized review-brief reject decisions, and protects pending_review briefs and G6 order", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "本机", true);
    const projectId = await makeProject(desk, auth, "豁免与简报", connectionId, 0);
    const templateId = await makeTemplate(desk, auth, [
      agentStage("开发", 0),
      agentStage("审查", 1, { defaultRejectPosition: 0 }),
    ], 1);
    const taskId = await makeTask(desk, auth, projectId, "简报保护", templateId);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const devRun1 = desk.store.tasks.getTask(taskId)!.current_run_id!;
    await desk.engine.deliverStage(taskId, devRun1, { kind: "agent", name: "开发 #1", stageRunId: devRun1 }, { summary: "done" });
    await desk.bridge.drain();

    const stages = desk.store.workflow.listTaskStages(taskId);
    const devId = stages.find((s) => s.position === 0)!.id;
    const reviewId = stages.find((s) => s.position === 1)!.id;
    desk.store.tasks.updateTask(taskId, { auto_reject_count: 2, updated_at: ts() });
    const reviewRun1 = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const reviewStageToken = lastTaskToken(session, taskId);

    // Submit a pending_review brief with continue_stage.
    const submitRes = await agentJson(desk, reviewStageToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      approvalEffect: "continue_stage",
      bottomLine: "Need decision",
      sections: [{ id: "s1", heading: "Options", body: "Please decide." }],
      decisions: [{ id: "d1", prompt: "Pick one", options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
    });
    expect(submitRes.status).toBe(201);
    const { brief } = await submitRes.json() as { brief: { id: string; latestRev: number } };

    // G6 precedence: admin token WITHOUT briefs:decide gets 403 first, zero writes.
    const noBriefAdmin = await issueAdmin(desk, auth, "worker-no-brief", ["tasks:read", "workflow:write"]);
    const g6Blocked = await agentJson(desk, noBriefAdmin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      targetStageId: devId,
      expectedRunId: reviewRun1,
      reason: "无简报权限",
    });
    expect(g6Blocked.status).toBe(403);
    expect(desk.store.runs.getStageRun(reviewRun1)?.auto_reject_parked).toBe(0);

    // Admin WITH briefs:decide gets 409 auto_reject_limit, does NOT park or revoke stage token.
    const fullAdmin = await issueAdmin(desk, auth, "full-admin");
    const adminPendingBlocked = await agentJson(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/stages/${reviewId}/reject`, {
      targetStageId: devId,
      expectedRunId: reviewRun1,
      reason: "待审简报拦截",
    });
    expect(adminPendingBlocked.status).toBe(409);
    expect(await adminPendingBlocked.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect(desk.store.runs.getStageRun(reviewRun1)).toMatchObject({ status: "running", auto_reject_parked: 0 });
    expect(desk.store.reviewBriefs.getBrief(brief.id)?.status).toBe("pending_review");

    // Stage token ALSO gets 409 auto_reject_limit without revoking its token!
    const stagePendingBlocked = await agentJson(desk, reviewStageToken, "POST", `/api/agent/v1/tasks/${taskId}/reject`, {
      targetStageId: devId,
      reason: "阶段令牌待审拦截",
    });
    expect(stagePendingBlocked.status).toBe(409);
    expect(await stagePendingBlocked.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect((await agentJson(desk, reviewStageToken, "GET", `/api/agent/v1/tasks/${taskId}/context?mode=stage`)).status).toBe(200);

    // Approving continue_stage keeps the run active and usable.
    const approveContinue = await agentJson(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: reviewId,
      expectedRunId: reviewRun1,
      expectedRev: brief.latestRev,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "o1" }],
    });
    expect(approveContinue.status).toBe(200);
    expect(desk.store.runs.getStageRun(reviewRun1)?.status).toBe("running");

    // Submit a second brief and reject via authorized admin brief decide -> EXEMPT, increments to 3!
    const submitRes2 = await agentJson(desk, reviewStageToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      approvalEffect: "complete_stage",
      bottomLine: "Need review 2",
      sections: [{ id: "s1", heading: "Summary", body: "Ready." }],
    });
    expect(submitRes2.status).toBe(201);
    const { brief: brief2 } = await submitRes2.json() as { brief: { id: string; latestRev: number } };
    const briefReject = await agentJson(desk, fullAdmin, "POST", `/api/agent/v1/tasks/${taskId}/briefs/${brief2.id}/decide`, {
      action: "reject",
      expectedStageId: reviewId,
      expectedRunId: reviewRun1,
      expectedRev: brief2.latestRev,
      expectedStatus: "pending_review",
      note: "Needs revision",
      targetStageId: devId,
    });
    expect(briefReject.status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(3);

    // Human UI direct reject is ALSO exempt and increments to 4!
    const devRun2 = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const humanReject = await humanJson(desk, auth, "POST", `/api/tasks/${taskId}/stages/${devId}/reject`, {
      expectedRunId: devRun2,
      reason: "人工直打回不受上限限制",
    });
    expect(humanReject.status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(4);
  });

  it("rejects without mutating non-parkable states, preserves error/reconciliation/waits, and enforces reopen/closed rules", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot(session);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await connect(desk, auth, "本机", true);
    const projectId = await makeProject(desk, auth, "边界", connectionId, 0);
    const admin = await issueAdmin(desk, auth, "admin");

    // 1. Failed run preserves error & finished_at.
    const tFail = await makeTask(desk, auth, projectId, "失败保真", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tFail}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const failRun = desk.store.tasks.getTask(tFail)!.current_run_id!;
    const failStage = desk.store.tasks.getTask(tFail)!.current_stage_id!;
    const finishedAt = "2026-12-26T01:02:03.000Z";
    desk.store.runs.updateStageRun(failRun, { status: "error", error: "provider crashed", finished_at: finishedAt, updated_at: ts() });
    desk.store.tasks.updateTask(tFail, { workflow_state: "failed", status: "blocked", auto_reject_count: 2, updated_at: ts() });
    const failRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tFail}/stages/${failStage}/reject`, {
      expectedRunId: failRun,
      reason: "尝试重做失败阶段",
    });
    expect(failRes.status).toBe(409);
    expect(await failRes.json()).toMatchObject({ error: { code: "auto_reject_limit" } });
    expect(desk.store.runs.getStageRun(failRun)).toMatchObject({ status: "error", error: "provider crashed", finished_at: finishedAt, auto_reject_parked: 0 });
    expect(desk.store.tasks.getTask(tFail)).toMatchObject({ workflow_state: "failed", auto_reject_count: 2 });
    expect(desk.store.collaboration.listActivity(tFail).filter((a) => a.kind === "auto_reject_limited")).toHaveLength(0);

    // 2. human_only & delay preserve waiting_human / waiting_timer.
    const tHuman = await makeTask(desk, auth, projectId, "纯人工", await makeTemplate(desk, auth, [{ name: "审批", kind: "human_only", position: 0 }], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tHuman}/start`, {})).status).toBe(200);
    desk.store.tasks.updateTask(tHuman, { auto_reject_count: 2, updated_at: ts() });
    const hRun = desk.store.tasks.getTask(tHuman)!.current_run_id!;
    const hStage = desk.store.tasks.getTask(tHuman)!.current_stage_id!;
    const hRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tHuman}/stages/${hStage}/reject`, { expectedRunId: hRun, reason: "no" });
    expect(hRes.status).toBe(409);
    expect(desk.store.runs.getStageRun(hRun)).toMatchObject({ status: "waiting_human", auto_reject_parked: 0 });

    const tDelay = await makeTask(desk, auth, projectId, "定时", await makeTemplate(desk, auth, [{ name: "等待", kind: "delay", position: 0, delaySeconds: 3600 }], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tDelay}/start`, {})).status).toBe(200);
    desk.store.tasks.updateTask(tDelay, { auto_reject_count: 2, updated_at: ts() });
    const dRun = desk.store.tasks.getTask(tDelay)!.current_run_id!;
    const dStage = desk.store.tasks.getTask(tDelay)!.current_stage_id!;
    const dWake = desk.store.runs.getStageRun(dRun)?.wake_at;
    const dRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tDelay}/stages/${dStage}/reject`, { expectedRunId: dRun, reason: "no" });
    expect(dRes.status).toBe(409);
    expect(desk.store.runs.getStageRun(dRun)).toMatchObject({ status: "waiting_timer", wake_at: dWake, auto_reject_parked: 0 });

    // 2b. waiting_slot and waiting_dependencies (with active stage wait) preserve queues and waits.
    const tSlot = await makeTask(desk, auth, projectId, "排队中", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tSlot}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const slotRun = desk.store.tasks.getTask(tSlot)!.current_run_id!;
    const slotStage = desk.store.tasks.getTask(tSlot)!.current_stage_id!;
    desk.store.tasks.updateTask(tSlot, { workflow_state: "waiting_slot", auto_reject_count: 2, updated_at: ts() });
    const slotRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tSlot}/stages/${slotStage}/reject`, { expectedRunId: slotRun, reason: "no" });
    expect(slotRes.status).toBe(409);
    expect(desk.store.tasks.getTask(tSlot)?.workflow_state).toBe("waiting_slot");

    const tWait = await makeTask(desk, auth, projectId, "订阅等待", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tWait}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const waitRun = desk.store.tasks.getTask(tWait)!.current_run_id!;
    const waitStage = desk.store.tasks.getTask(tWait)!.current_stage_id!;
    const upstreamTask = await makeTask(desk, auth, projectId, "上游", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    const waitToken = lastTaskToken(session, tWait);
    const waitDeclare = await agentJson(desk, waitToken, "POST", `/api/agent/v1/tasks/${tWait}/stage-wait`, {
      reason: "Await upstream",
      conditions: [{ targetTaskId: upstreamTask, eventType: "task.terminal" }],
    });
    expect(waitDeclare.status).toBe(200);
    desk.store.tasks.updateTask(tWait, { auto_reject_count: 2, updated_at: ts() });
    const waitRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tWait}/stages/${waitStage}/reject`, { expectedRunId: waitRun, reason: "no" });
    expect(waitRes.status).toBe(409);
    expect(desk.store.tasks.getTask(tWait)?.workflow_state).toBe("waiting_dependencies");
    expect(desk.store.workflow.activeStageWait(tWait)).not.toBeNull();

    // 3. Unreconciled starting run preserves reconciliation fields.
    const tStart = await makeTask(desk, auth, projectId, "待对账", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tStart}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const sRun = desk.store.tasks.getTask(tStart)!.current_run_id!;
    const sStage = desk.store.tasks.getTask(tStart)!.current_stage_id!;
    desk.store.runs.updateStageRun(sRun, { status: "starting", paseo_agent_id: null, spawn_nonce: "nonce_123", unreconciled_nonce: "nonce_123", error: UNRECONCILED_SPAWN_KIND, updated_at: ts() });
    desk.store.tasks.updateTask(tStart, { workflow_state: "blocked", status: "blocked", auto_reject_count: 2, updated_at: ts() });
    const sRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tStart}/stages/${sStage}/reject`, { expectedRunId: sRun, reason: "no" });
    expect(sRes.status).toBe(409);
    expect(desk.store.runs.getStageRun(sRun)).toMatchObject({ status: "starting", spawn_nonce: "nonce_123", unreconciled_nonce: "nonce_123", auto_reject_parked: 0 });

    // 4. Stale expectedRunId, bad target, and paseo_unreachable take precedence over hard limit.
    const staleRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tStart}/stages/${sStage}/reject`, { expectedRunId: "run_stale", reason: "no" });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({ error: { code: "stale_run" } });

    // Empty reason and invalid target take precedence over hard limit.
    const emptyReasonRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tStart}/stages/${sStage}/reject`, { expectedRunId: sRun, reason: "   " });
    expect(emptyReasonRes.status).toBe(400);
    const badTargetRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tStart}/stages/${sStage}/reject`, { expectedRunId: sRun, targetStageId: "stg_missing", reason: "no" });
    expect(badTargetRes.status).toBe(400);
    expect(await badTargetRes.json()).toMatchObject({ error: { code: "bad_stage" } });

    // Earlier dispatch stage returns 400 bad_stage before hard limit.
    const tDispatch = await makeTask(desk, auth, projectId, "分发后", await makeTemplate(desk, auth, [
      { ...agentStage("分发", 0), allowAgentDispatch: true },
      agentStage("实现", 1),
    ], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tDispatch}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const dispStages = desk.store.workflow.listTaskStages(tDispatch);
    const dispStage0 = dispStages.find((s) => s.position === 0)!;
    const dispStage1 = dispStages.find((s) => s.position === 1)!;
    const dispRun0 = desk.store.tasks.getTask(tDispatch)!.current_run_id!;
    desk.store.db.prepare("UPDATE task_stages SET status = 'delivered', allow_agent_dispatch = 1 WHERE id = ?").run(dispStage0.id);
    desk.store.db.prepare("UPDATE task_stages SET status = 'active' WHERE id = ?").run(dispStage1.id);
    desk.store.runs.updateStageRun(dispRun0, { status: "delivered", updated_at: ts() });
    const fakeRun1 = "run_disp_stage1";
    const nowIso = ts();
    desk.store.runs.insertStageRun({
      id: fakeRun1, task_id: tDispatch, task_stage_id: dispStage1.id, attempt: 1, kind: "agent", status: "running",
      connection_id: connectionId, paseo_agent_id: "agt_disp_1", paseo_agent_title: "t", paseo_workspace_id: null,
      paseo_endpoint_generation: null, provider: "omp/viate/grok-4.7",
      candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null,
      pending_switch_json: null, cwd: "/work/repo", wake_at: null, delivery_summary: null, delivered_by: null,
      last_message: null, error: null, started_at: nowIso, active_running_since: nowIso, finished_at: null, updated_at: nowIso,
      auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(tDispatch, { current_stage_id: dispStage1.id, current_run_id: fakeRun1, workflow_state: "running", auto_reject_count: 2, updated_at: nowIso });
    const dispRejectRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tDispatch}/stages/${dispStage1.id}/reject`, {
      expectedRunId: fakeRun1, targetStageId: dispStage0.id, reason: "no",
    });
    expect(dispRejectRes.status).toBe(400);
    expect(await dispRejectRes.json()).toMatchObject({ error: { code: "bad_stage" } });
    expect(desk.store.runs.getStageRun(fakeRun1)?.auto_reject_parked).toBe(0);

    desk.store.runs.updateStageRun(sRun, { status: "running", paseo_unreachable_at: "2026-12-26T00:00:00.000Z", unreconciled_nonce: null, updated_at: ts() });
    const outageRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tStart}/stages/${sStage}/reject`, { expectedRunId: sRun, reason: "no" });
    expect(outageRes.status).toBe(409);
    expect(await outageRes.json()).toMatchObject({ error: { code: "paseo_unreachable" } });

    // 5. Completed workflow reopen keeps reject_stage in availableActions and restarts count at 1; closed task stays closed.
    const tDone = await makeTask(desk, auth, projectId, "已完成重开", await makeTemplate(desk, auth, [agentStage("执行", 0)], 1));
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${tDone}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const doneRun = desk.store.tasks.getTask(tDone)!.current_run_id!;
    const doneStage = desk.store.tasks.getTask(tDone)!.current_stage_id!;
    await desk.engine.deliverStage(tDone, doneRun, { kind: "agent", name: "执行 #1", stageRunId: doneRun }, { summary: "done" });
    await desk.bridge.drain();
    desk.store.tasks.updateTask(tDone, { auto_reject_count: 5, updated_at: ts() });
    const doneCtx = await (await agentJson(desk, admin, "GET", `/api/agent/v1/tasks/${tDone}/context?mode=stage`)).json() as {
      rules: { availableActions: Array<{ tool: string }> };
    };
    expect(doneCtx.rules.availableActions.map((a) => a.tool)).toContain("reject_stage");
    const reopenRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tDone}/stages/${doneStage}/reject`, {
      expectedRunId: null,
      reason: "重开新周期",
    });
    expect(reopenRes.status).toBe(200);
    await desk.bridge.drain();
    expect(desk.store.tasks.getTask(tDone)).toMatchObject({ status: "in_progress", auto_reject_count: 1 });

    // Close task and confirm reject_stage returns 409 task_closed.
    const openRunAfterReopen = desk.store.tasks.getTask(tDone)!.current_run_id!;
    const closeRes = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tDone}/close`, {
      expectedRunId: openRunAfterReopen,
      reason: "不再做了",
    });
    expect(closeRes.status).toBe(200);
    const closedReject = await agentJson(desk, admin, "POST", `/api/agent/v1/tasks/${tDone}/stages/${doneStage}/reject`, {
      expectedRunId: null,
      reason: "已关闭不能重开",
    });
    expect(closedReject.status).toBe(409);
    expect(await closedReject.json()).toMatchObject({ error: { code: "task_closed" } });
  });
});

function ts(): string {
  return new Date().toISOString();
}

async function issueAdmin(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  name: string,
  permissions?: string[],
): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/tokens", {
    name,
    ...(permissions ? { permissions } : {}),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

function lastTaskToken(session: FakeSession, taskId: string): string {
  return session.creates.filter((item) => item.options.env?.FOLIO_TASK_ID === taskId).at(-1)?.options.env?.FOLIO_TOKEN ?? "";
}

function rejectEventsCount(desk: OpenedFolio, taskId: string): number {
  return (desk.store.db.prepare("SELECT COUNT(*) AS count FROM task_events WHERE task_id = ? AND type = 'stage.rejected'").get(taskId) as { count: number }).count;
}

function agentStage(name: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    kind: "agent",
    position,
    modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
    autoAdvance: true,
    ...extra,
  };
}

async function boot(session: FakeSession): Promise<OpenedFolio & { root: string; passphrase: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-admin-reject-"));
  const dataDir = path.join(root, "desk");
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
    { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  const row = { ...desk, root, passphrase };
  opened.push(row);
  return row;
}

async function connect(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, injectFolioMcp: boolean): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/connections", { name, url: "ws://127.0.0.1:6767/ws", injectFolioMcp });
  expect(res.status).toBe(201);
  const { connection } = await res.json() as { connection: { id: string } };
  expect((await humanJson(desk, auth, "POST", `/api/connections/${connection.id}/watch`, {})).status).toBe(200);
  return connection.id;
}

async function makeProject(desk: OpenedFolio, auth: { cookie: string; csrf: string }, name: string, connectionId: string, maxConcurrency: number): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/projects", {
    name,
    summary: "",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/repo",
  });
  expect(res.status).toBe(201);
  const projectId = ((await res.json()) as { project: { id: string } }).project.id;
  if (maxConcurrency > 0) setProjectConcurrencyPool(desk.store, projectId, maxConcurrency);
  return projectId;
}

async function makeTemplate(desk: OpenedFolio, auth: { cookie: string; csrf: string }, stages: Array<Record<string, unknown>>, maxRejects: number): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/templates", {
    name: `tpl-${Math.random().toString(36).slice(2, 8)}`,
    maxRejects,
    reuseStageAgent: false,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { template: { id: string } }).template.id;
}

async function makeTask(desk: OpenedFolio, auth: { cookie: string; csrf: string }, projectId: string, title: string, templateId: string): Promise<string> {
  const res = await humanJson(desk, auth, "POST", "/api/tasks", { projectId, title, templateId });
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: { id: string } }).task.id;
}

function humanJson(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, urlPath: string, body?: unknown) {
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      cookie: auth.cookie,
      "x-desk-csrf": auth.csrf,
      origin: "http://localhost",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function agentJson(desk: OpenedFolio, token: string, method: string, urlPath: string, body?: unknown) {
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  return await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number; message: string } };
}

function toolStatus(reply: { result?: { isError?: boolean; content?: Array<{ text: string }> } }): number {
  const text = reply.result?.content?.[0]?.text ?? "";
  if (!reply.result?.isError) return 200;
  try {
    const parsed = JSON.parse(text) as { status?: number };
    if (typeof parsed.status === "number") return parsed.status;
  } catch { /* fall through */ }
  const match = /\b(400|401|403|404|409|500)\b/.exec(text);
  return match ? Number(match[1]) : 500;
}

function toolPayload(reply: { result?: { isError?: boolean; content?: Array<{ text: string }> } }): unknown {
  expect(reply.result?.isError).not.toBe(true);
  return JSON.parse(reply.result?.content?.[0]?.text ?? "{}");
}
