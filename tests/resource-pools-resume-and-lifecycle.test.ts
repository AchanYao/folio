import { afterEach, describe, expect, it } from "vitest";
import type { OpenedFolio } from "../server/open.js";
import type { ResourceResumeDto, SlotWaitDto } from "@shared/resource-pools.js";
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
  return desk.app.request(`http://localhost${urlPath}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function setupEnv(hostCapacity = 6) {
  const session = new FakeSession();
  session.holdWaits = true;
  session.serverId = "srv_main";
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const conRes = await req(desk, auth, "POST", "/api/connections", {
    name: "Mac Studio",
    url: "ws://127.0.0.1:6767/ws",
    password: "pass-value",
  });
  expect(conRes.status).toBe(201);
  const hostId = (await conRes.json() as { connection: { id: string } }).connection.id;
  expect((await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {})).status).toBe(200);
  const hostPool = upsertResourcePool(desk.store, {
    name: "Mac Studio",
    scope: "host",
    targetId: hostId,
    capacity: hostCapacity,
    release: "run",
  });
  const deployPool = upsertResourcePool(desk.store, {
    name: "生产部署",
    scope: "global",
    capacity: 1,
    release: "stage",
  });
  const prjRes = await req(desk, auth, "POST", "/api/projects", {
    name: "Atlas",
    defaultConnectionId: hostId,
    defaultCwd: "/work/atlas",
  });
  expect(prjRes.status).toBe(201);
  const projectId = (await prjRes.json() as { project: { id: string } }).project.id;
  return { desk, auth, session, hostId, hostPool, deployPool, projectId };
}

async function makeTemplate(desk: OpenedFolio, auth: Auth, name: string, stages: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  const res = await req(desk, auth, "POST", "/api/templates", {
    name,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
    ...extra,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json() as { template: { id: string } }).template.id;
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

async function createAndStart(desk: OpenedFolio, auth: Auth, projectId: string, templateId: string, title: string) {
  const created = await req(desk, auth, "POST", "/api/tasks", { title, projectId, templateId });
  expect(created.status).toBe(201);
  const taskId = (await created.json() as { task: { id: string } }).task.id;
  const started = await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status, await started.clone().text()).toBe(200);
  return taskId;
}

describe("resource resume priority, awaiting_delivery split locks, and lifecycle safety (AC 3, AC 4)", () => {
  it("AC 3: awaiting_delivery frees host run weight while retaining stage deploy lock; resume checks only missing delta and preempts an earlier queued start waiter", async () => {
    const { desk, auth, session, hostPool, deployPool, projectId } = await setupEnv(4);
    const deployTpl = await makeTemplate(desk, auth, "发布流", [
      agentStage("部署", 0, { hostWeight: 2, resourceClaims: [{ poolId: deployPool.id, cost: 1 }] }),
    ]);
    const heavyTpl = await makeTemplate(desk, auth, "重任务", [
      agentStage("重跑", 0, { hostWeight: 2 }),
    ]);

    // Task A starts: holds Mac Studio (2/4) + 生产部署 (1/1).
    const taskA = await createAndStart(desk, auth, projectId, deployTpl, "任务A-部署");
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const agentA = runA.paseo_agent_id!;
    const runTokenA = bindRunToken(desk.store, runA.id);

    // Submit a continue_stage review brief so A waits for human approval in awaiting_delivery.
    const briefRes = await agentReq(desk, runTokenA, "POST", `/api/agent/v1/tasks/${taskA}/briefs`, {
      kind: "decision",
      approvalEffect: "continue_stage",
      title: "确认发布范围",
      bottomLine: "请拍板后继续部署",
      sections: [{ id: "scope", heading: "范围", body: "切换导出服务" }],
      decisions: [{ id: "d1", prompt: "是否发布", options: [{ id: "yes", label: "发布" }, { id: "no", label: "暂缓" }] }],
    });
    expect(briefRes.status, await briefRes.clone().text()).toBe(201);
    const briefId = (await briefRes.json() as { brief: { id: string } }).brief.id;

    // A's turn finishes -> enters awaiting_delivery: releases Mac Studio (2 -> 0), keeps 生产部署 (1/1)!
    session.agents = session.agents.map((a) => (a.id === agentA ? { ...a, status: "idle", waitingOn: 0 } : a));
    session.emitAgents();
    session.releaseWait({ status: "idle", error: null, lastMessage: "waiting for brief decision" });
    await settle();
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("awaiting_delivery");

    // Because A freed Mac Studio (0/4), two 2-pt heavy tasks (H1, H2) fill Mac Studio to 4/4!
    const h1 = await createAndStart(desk, auth, projectId, heavyTpl, "占满-1");
    const h2 = await createAndStart(desk, auth, projectId, heavyTpl, "占满-2");
    expect(desk.store.tasks.getTask(h1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(h2)?.workflow_state).toBe("running");

    // Task B (earlier queued start waiter needing 2 pts on Mac Studio) queues BEFORE A approves!
    const taskB = await createAndStart(desk, auth, projectId, heavyTpl, "早排队-B");
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    // Human approves A's continue_stage brief while Mac Studio is full (4/4):
    // -> approval commits, continuation returns queued, A holds 生产部署 (1) & misses only Mac Studio (2) (NO double-deduct of deployPool!).
    const decideRes = await req(desk, auth, "POST", `/api/tasks/${taskA}/briefs/${briefId}/decide`, {
      action: "approve",
      expectedStageId: runA.task_stage_id,
      expectedRunId: runA.id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "yes" }],
      idempotencyKey: "idem_brief_1",
    });
    expect(decideRes.status, await decideRes.clone().text()).toBe(200);
    const decideBody = await decideRes.json() as { continuation?: { status: string } };
    expect(decideBody.continuation?.status).toBe("queued");

    const detailA = await (await req(desk, auth, "GET", `/api/tasks/${taskA}`)).json() as {
      slotWait: SlotWaitDto | null;
      resourceResume: ResourceResumeDto | null;
    };
    expect(detailA.resourceResume?.phase).toBe("queued");
    expect(detailA.slotWait?.mode).toBe("resume");
    expect(detailA.slotWait?.held.map((h) => h.poolId)).toEqual([deployPool.id]);
    expect(detailA.slotWait?.missing.map((m) => m.poolId)).toEqual([hostPool.id]);

    // While A has pending resume, posting an @comment notification returns skipped(reason: "resume_pending").
    const cmtRes = await req(desk, auth, "POST", `/api/tasks/${taskA}/comments`, {
      body: "补充一句",
      notifyStageIds: [runA.task_stage_id],
    });
    expect(cmtRes.status).toBe(201);
    const cmtBody = await cmtRes.json() as { comment: { notifications?: Array<{ status: string; reason?: string }> } };
    expect(cmtBody.comment.notifications?.[0]).toMatchObject({ status: "skipped", reason: "resume_pending" });

    // H1 delivers (frees 2 pts on Mac Studio): lock-holder A MUST resume BEFORE earlier queued waiter B!
    const runH1 = desk.store.tasks.getTask(h1)!.current_run_id!;
    expect((await req(desk, auth, "POST", `/api/tasks/${h1}/stages/${desk.store.tasks.getTask(h1)!.current_stage_id}/approve`, {
      summary: "h1 done",
      expectedRunId: runH1,
    })).status).toBe(200);
    await settle();

    expect(session.sends.some((s) => s.id === agentA)).toBe(true);
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    // Once A delivers, both Mac Studio (2) and 生产部署 (1) free, so B auto-fills immediately!
    expect((await req(desk, auth, "POST", `/api/tasks/${taskA}/stages/${runA.task_stage_id}/approve`, {
      summary: "deployed",
      expectedRunId: runA.id,
    })).status).toBe(200);
    await settle();
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");
  });

  it("AC 4: releases both run and stage locks during wait_for_task_events, re-applies on wake, and reconciles unknown resume delivery safely", async () => {
    const { desk, auth, session, deployPool, projectId } = await setupEnv(4);
    const depTpl = await makeTemplate(desk, auth, "上游", [agentStage("上游执行", 0, { hostWeight: 0 })]);
    const deployTpl = await makeTemplate(desk, auth, "需部署", [
      agentStage("部署", 0, { hostWeight: 2, resourceClaims: [{ poolId: deployPool.id, cost: 1 }] }),
    ], { reuseStageAgent: false });

    const upstream = await createAndStart(desk, auth, projectId, depTpl, "上游任务");
    const taskA = await createAndStart(desk, auth, projectId, deployTpl, "等待事件-A");
    const taskB = await createAndStart(desk, auth, projectId, deployTpl, "同锁-B");
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("waiting_slot");

    // A enters wait_for_task_events on upstream and finishes its turn -> releases BOTH Mac Studio and stage-release 生产部署, so B starts!
    const runA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const tokenA = bindRunToken(desk.store, runA.id);
    const waitRes = await agentReq(desk, tokenA, "POST", `/api/agent/v1/tasks/${taskA}/stage-wait`, {
      reason: "等待上游完成",
      conditions: [{ targetTaskId: upstream, eventType: "task.done" }],
    });
    expect(waitRes.status, await waitRes.clone().text()).toBe(200);
    session.agents = session.agents.map((a) => (a.id === runA.paseo_agent_id ? { ...a, status: "idle", waitingOn: 0 } : a));
    session.emitAgents();
    await settle();
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");

    // Upstream completes -> A wakes, but B holds 生产部署, so A queues cleanly without double-running!
    const upTask = desk.store.tasks.getTask(upstream)!;
    expect((await req(desk, auth, "POST", `/api/tasks/${upstream}/stages/${upTask.current_stage_id}/approve`, {
      summary: "up done",
      expectedRunId: upTask.current_run_id,
    })).status).toBe(200);
    await settle();
    expect(desk.store.tasks.getTask(taskB)?.workflow_state).toBe("running");

    // Deliver B -> frees deployPool + host -> A resumes!
    const bTask = desk.store.tasks.getTask(taskB)!;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskB}/stages/${bTask.current_stage_id}/approve`, {
      summary: "b done",
      expectedRunId: bTask.current_run_id,
    })).status).toBe(200);
    await settle();
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("running");

    // Now simulate unknown resume outcome on A (note: A resumed on a new run after wait_for_task_events!).
    const resumedRunA = desk.store.runs.getStageRun(desk.store.tasks.getTask(taskA)!.current_run_id!)!;
    const agentA = resumedRunA.paseo_agent_id!;
    const resumedTokenA = bindRunToken(desk.store, resumedRunA.id);
    const briefRes = await agentReq(desk, resumedTokenA, "POST", `/api/agent/v1/tasks/${taskA}/briefs`, {
      kind: "decision",
      approvalEffect: "continue_stage",
      title: "确认二次发布",
      bottomLine: "二次确认",
      sections: [{ id: "s1", heading: "详情", body: "内容" }],
      decisions: [{ id: "d1", prompt: "继续", options: [{ id: "ok", label: "继续" }, { id: "hold", label: "暂缓" }] }],
    });
    expect(briefRes.status, await briefRes.clone().text()).toBe(201);
    const briefId = (await briefRes.json() as { brief: { id: string } }).brief.id;

    session.agents = session.agents.map((a) => (a.id === agentA ? { ...a, status: "idle", waitingOn: 0 } : a));
    session.emitAgents();
    while (session.pendingWaitCount() > 0) {
      session.releaseWait({ status: "idle", error: null, lastMessage: "ready" });
    }
    await settle();
    expect(desk.store.tasks.getTask(taskA)?.workflow_state).toBe("awaiting_delivery");

    // Next send throws unconfirmed transport error -> resume enters phase "unknown" (never auto-resends!).
    session.failSend = Object.assign(new Error("Transport closed"), { code: "transport_closed" });
    const decide2 = await req(desk, auth, "POST", `/api/tasks/${taskA}/briefs/${briefId}/decide`, {
      action: "approve",
      expectedStageId: resumedRunA.task_stage_id,
      expectedRunId: resumedRunA.id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "ok" }],
      idempotencyKey: "idem_brief_2",
    });
    expect(decide2.status, await decide2.clone().text()).toBe(200);
    await settle();
    session.failSend = null;

    const unknownDetail = await (await req(desk, auth, "GET", `/api/tasks/${taskA}`)).json() as {
      resourceResume: ResourceResumeDto | null;
    };
    expect(unknownDetail.resourceResume).toMatchObject({
      phase: "unknown",
      canReconcile: true,
      blockReason: null,
    });

    // If agent is currently running, reconcile refuses with 409!
    session.agents = session.agents.map((a) => (a.id === agentA ? sampleAgent({ id: agentA, status: "running", cwd: "/work/atlas" }) : a));
    const whileRunning = await req(desk, auth, "POST", `/api/tasks/${taskA}/resource-resume/reconcile`, {
      expectedRunId: resumedRunA.id,
      messageId: unknownDetail.resourceResume!.messageId,
      expectedUpdatedAt: unknownDetail.resourceResume!.updatedAt,
      outcome: "not_sent",
      reason: "检查中",
    });
    expect(whileRunning.status).toBe(409);

    // Once agent is confirmed idle and prompt not in timeline, "not_sent" reconciles cleanly and clears unknown phase!
    session.agents = session.agents.map((a) => (a.id === agentA ? sampleAgent({ id: agentA, status: "idle", cwd: "/work/atlas" }) : a));
    const reconciled = await req(desk, auth, "POST", `/api/tasks/${taskA}/resource-resume/reconcile`, {
      expectedRunId: resumedRunA.id,
      messageId: unknownDetail.resourceResume!.messageId,
      expectedUpdatedAt: unknownDetail.resourceResume!.updatedAt,
      outcome: "not_sent",
      reason: "已在 Paseo 核对时间线，未收到恢复指令",
    });
    expect(reconciled.status, await reconciled.clone().text()).toBe(200);
    const afterReconcile = await (await req(desk, auth, "GET", `/api/tasks/${taskA}`)).json() as {
      resourceResume: ResourceResumeDto | null;
    };
    expect(afterReconcile.resourceResume).toBeNull();
  });
});
