import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STANDARD_TEMPLATE_ID, seedStandardWorkflowTemplate } from "../server/store/templates.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import type { ResourcePoolDto, SchedulingSettingsDto, SlotWaitDto, StageResourceReadoutDto } from "@shared/resource-pools.js";
import {
  authed,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  fixturePassphrase,
  login,
  setProjectConcurrencyPool,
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

async function setupEnv(hostCount = 1) {
  const sessions: FakeSession[] = [];
  let idx = 0;
  const root = mkdtempSync(path.join(tmpdir(), "folio-rp-adm-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") },
    {
      opener: () => {
        const s = new FakeSession();
        s.holdWaits = true;
        s.serverId = `srv_host_${++idx}`;
        sessions.push(s);
        return s;
      },
      waitTimeoutMs: 30,
      timerPollMs: 0,
    },
  );
  opened.push({ root, close: () => desk.close() });
  const auth = await login(desk.app, fixturePassphrase(desk.store));
  const connections: string[] = [];
  for (let i = 0; i < hostCount; i += 1) {
    const res = await req(desk, auth, "POST", "/api/connections", {
      name: `Host-${i + 1}`,
      url: `ws://127.0.0.1:${6800 + i}/ws`,
      password: "secret-pass-value",
    });
    expect(res.status).toBe(201);
    const id = (await res.json() as { connection: { id: string } }).connection.id;
    expect((await req(desk, auth, "POST", `/api/connections/${id}/watch`, {})).status).toBe(200);
    connections.push(id);
  }
  return { desk, auth, sessions, connections };
}

async function createProject(desk: OpenedFolio, auth: Auth, name: string, connectionId: string) {
  const res = await req(desk, auth, "POST", "/api/projects", {
    name,
    defaultConnectionId: connectionId,
    defaultCwd: "/work/repo",
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json() as { project: { id: string } }).project.id;
}

async function createTemplate(
  desk: OpenedFolio,
  auth: Auth,
  name: string,
  stages: Array<Record<string, unknown>>,
) {
  const res = await req(desk, auth, "POST", "/api/templates", {
    name,
    catalogConnectionId: catalogConnectionFor(desk.store),
    stages,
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

async function deliverCurrent(desk: OpenedFolio, auth: Auth, taskId: string) {
  const task = desk.store.tasks.getTask(taskId)!;
  const res = await req(desk, auth, "POST", `/api/tasks/${taskId}/stages/${task.current_stage_id}/approve`, {
    summary: "done",
    expectedRunId: task.current_run_id,
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function taskDetail(desk: OpenedFolio, auth: Auth, taskId: string) {
  const res = await req(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(res.status).toBe(200);
  return await res.json() as {
    task: { workflowState: string };
    slotWait: SlotWaitDto | null;
    stageResources: Record<string, StageResourceReadoutDto>;
  };
}

describe("unified resource pools admission and anti-starvation (AC 1, AC 2, AC 5, AC 6)", () => {
  it("AC 1: allows two 3-pt jobs from the same project on a 6-pt host and auto-matches project/workflow pools without per-stage repetition", async () => {
    const { desk, auth, connections } = await setupEnv(1);
    const hostId = connections[0]!;
    upsertResourcePool(desk.store, { name: "Mac Studio", scope: "host", targetId: hostId, capacity: 6, release: "run" });

    const prjA = await createProject(desk, auth, "Atlas", hostId);
    const heavyTpl = await createTemplate(desk, auth, "重构建", [agentStage("重测试", 0, { hostWeight: 3 })]);

    // No anti-overload project cap -> both 3-pt tasks from Atlas run concurrently on 6-pt host.
    const t1 = await createAndStart(desk, auth, prjA, heavyTpl, "重测-1");
    const t2 = await createAndStart(desk, auth, prjA, heavyTpl, "重测-2");
    expect(desk.store.tasks.getTask(t1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(t2)?.workflow_state).toBe("running");

    // Third task exceeds 6-pt host -> waits with capacity shortfall.
    const t3 = await createAndStart(desk, auth, prjA, heavyTpl, "重测-3");
    expect(desk.store.tasks.getTask(t3)?.workflow_state).toBe("waiting_slot");

    await deliverCurrent(desk, auth, t1);
    await deliverCurrent(desk, auth, t2);
    await deliverCurrent(desk, auth, t3);

    // Real business quota: project auto pool (cap 1) + workflow auto pool (cap 1) apply automatically with zero stage claims.
    const prjB = await createProject(desk, auth, "ExternalReview", hostId);
    setProjectConcurrencyPool(desk.store, prjB, 1, { name: "外部审校" });
    const plainTpl = await createTemplate(desk, auth, "标准流", [agentStage("初审", 0), agentStage("终审", 1)]);
    const wfTpl = await createTemplate(desk, auth, "校对流", [agentStage("校对", 0)]);
    upsertResourcePool(desk.store, { name: "校对服务", scope: "workflow", targetId: wfTpl, capacity: 1, release: "run" });

    const b1 = await createAndStart(desk, auth, prjB, plainTpl, "审校-1");
    const b2 = await createAndStart(desk, auth, prjB, plainTpl, "审校-2");
    expect(desk.store.tasks.getTask(b1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(b2)?.workflow_state).toBe("waiting_slot");

    const w1 = await createAndStart(desk, auth, prjA, wfTpl, "校对-1");
    const w2 = await createAndStart(desk, auth, prjA, wfTpl, "校对-2");
    expect(desk.store.tasks.getTask(w1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(w2)?.workflow_state).toBe("waiting_slot");
  });

  it("AC 2: enforces cross-project 6-pt host admission, atomic all-or-nothing locks, non-blocking unrelated hosts/0-pt/dispatch, and 0-pt shared GPU pool", async () => {
    const { desk, auth, connections } = await setupEnv(2);
    const [hostA, hostB] = connections as [string, string];
    const hostPoolA = upsertResourcePool(desk.store, { name: "Mac-A", scope: "host", targetId: hostA, capacity: 6, release: "run" });
    const deployPool = upsertResourcePool(desk.store, { name: "生产部署", scope: "global", capacity: 1, release: "stage" });
    const gpuPool = upsertResourcePool(desk.store, { name: "云端显卡", scope: "global", capacity: 1, release: "run" });

    const p1 = await createProject(desk, auth, "P1", hostA);
    const p2 = await createProject(desk, auth, "P2", hostA);
    const p3 = await createProject(desk, auth, "P3", hostA);
    const pB = await createProject(desk, auth, "PB", hostB);

    const heavy3 = await createTemplate(desk, auth, "重测试", [agentStage("重测", 0, { hostWeight: 3 })]);
    const heavyDeploy = await createTemplate(desk, auth, "重测并部署", [
      agentStage("重测部署", 0, { hostWeight: 3, resourceClaims: [{ poolId: deployPool.id, cost: 1 }] }),
    ]);
    const lightDeploy = await createTemplate(desk, auth, "轻部署", [
      agentStage("轻部署", 0, { hostWeight: 0, resourceClaims: [{ poolId: deployPool.id, cost: 1 }] }),
    ]);
    const zeroResearch = await createTemplate(desk, auth, "轻调研", [agentStage("调研", 0, { hostWeight: 0 })]);
    const cloudGpu = await createTemplate(desk, auth, "云评测", [
      agentStage("评测", 0, { hostWeight: 0, resourceClaims: [{ poolId: gpuPool.id, cost: 1 }] }),
    ]);
    const hostBWork = await createTemplate(desk, auth, "B机任务", [agentStage("执行B", 0, { hostWeight: 3 })]);

    // 3 projects × 3 pts on 6-pt hostA -> admits 2, queues 3rd (atomic: queued task holds 0 on deployPool!).
    const t1 = await createAndStart(desk, auth, p1, heavy3, "P1重测");
    const t2 = await createAndStart(desk, auth, p2, heavy3, "P2重测");
    const t3 = await createAndStart(desk, auth, p3, heavyDeploy, "P3重测部署");
    expect(desk.store.tasks.getTask(t1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(t2)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(t3)?.workflow_state).toBe("waiting_slot");

    // Because t3 is queued and holds 0 on deployPool, a 0-pt deploy task can still acquire deployPool!
    const dLight = await createAndStart(desk, auth, p1, lightDeploy, "零点轻部署");
    expect(desk.store.tasks.getTask(dLight)?.workflow_state).toBe("running");

    // While hostA is full (6/6), another hostB task and a 0-pt research task on hostA proceed immediately.
    const tB = await createAndStart(desk, auth, pB, hostBWork, "HostB任务");
    const tZero = await createAndStart(desk, auth, p1, zeroResearch, "零点调研");
    expect(desk.store.tasks.getTask(tB)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(tZero)?.workflow_state).toBe("running");

    // Two 0-pt cloud jobs competing for 1-cap GPU pool admit 1 and queue 1.
    const g1 = await createAndStart(desk, auth, p1, cloudGpu, "云GPU-1");
    const g2 = await createAndStart(desk, auth, p2, cloudGpu, "云GPU-2");
    expect(desk.store.tasks.getTask(g1)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(g2)?.workflow_state).toBe("waiting_slot");

    // Verify Settings poolUsage readout reflects exact live usage.
    const settingsRes = await req(desk, auth, "GET", "/api/settings/scheduling");
    const settings = await settingsRes.json() as SchedulingSettingsDto;
    expect(settings.poolUsage?.find((u) => u.poolId === hostPoolA.id)).toMatchObject({ capacity: 6, used: 6, remaining: 0 });
    expect(settings.poolUsage?.find((u) => u.poolId === deployPool.id)).toMatchObject({ capacity: 1, used: 1, remaining: 0 });
    expect(settings.poolUsage?.find((u) => u.poolId === gpuPool.id)).toMatchObject({ capacity: 1, used: 1, remaining: 0 });

    // Reverse atomic check: free hostA by delivering t1 & t2, keep deployPool held by dLight -> t3 stays queued AND holds 0 on hostA!
    await deliverCurrent(desk, auth, t1);
    await deliverCurrent(desk, auth, t2);
    expect(desk.store.tasks.getTask(t3)?.workflow_state).toBe("waiting_slot");
    const settingsAfter = await (await req(desk, auth, "GET", "/api/settings/scheduling")).json() as SchedulingSettingsDto;
    expect(settingsAfter.poolUsage?.find((u) => u.poolId === hostPoolA.id)).toMatchObject({ used: 0, remaining: 6 });
  });

  it("AC 5: enforces anti-starvation barrier so 1-pt tasks and continuations do not starve a waiting 3-pt task, exposes shortfall vs order yield, and supports over-budget capacity reduction", async () => {
    const { desk, auth, connections } = await setupEnv(1);
    const hostId = connections[0]!;
    const hostPool = upsertResourcePool(desk.store, { name: "Mac Studio", scope: "host", targetId: hostId, capacity: 6, release: "run" });
    const project = await createProject(desk, auth, "Atlas", hostId);

    const w3 = await createTemplate(desk, auth, "重3", [agentStage("重3", 0, { hostWeight: 3 })]);
    const w2 = await createTemplate(desk, auth, "中2", [agentStage("中2", 0, { hostWeight: 2 })]);
    const w1 = await createTemplate(desk, auth, "轻1", [agentStage("轻1", 0, { hostWeight: 1 })]);
    const twoStep1 = await createTemplate(desk, auth, "两步1", [agentStage("步1", 0, { hostWeight: 1 }), agentStage("步2", 1, { hostWeight: 1 })]);

    // Occupy 5/6 pts (3 + 2), leaving 1 pt free on bottleneck host.
    const r3 = await createAndStart(desk, auth, project, w3, "占3");
    const r2 = await createAndStart(desk, auth, project, w2, "占2");
    expect(desk.store.tasks.getTask(r3)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(r2)?.workflow_state).toBe("running");

    // Queue a 3-pt task -> shortfall on Mac Studio (need 3, remaining 1).
    const bigWaiter = await createAndStart(desk, auth, project, w3, "等3点");
    expect(desk.store.tasks.getTask(bigWaiter)?.workflow_state).toBe("waiting_slot");
    const bigDetail = await taskDetail(desk, auth, bigWaiter);
    expect(bigDetail.slotWait?.mode).toBe("start");
    expect(bigDetail.slotWait?.missing[0]).toMatchObject({
      poolId: hostPool.id,
      required: 3,
      remaining: 1,
      cause: "capacity",
    });

    // Arriving 1-pt task sees 1 pt free, BUT must yield behind bigWaiter on Mac Studio (anti-starvation, cause === "order")!
    const smallNew = await createAndStart(desk, auth, project, w1, "后到1点");
    expect(desk.store.tasks.getTask(smallNew)?.workflow_state).toBe("waiting_slot");
    const smallDetail = await taskDetail(desk, auth, smallNew);
    expect(smallDetail.slotWait?.missing[0]).toMatchObject({
      poolId: hostPool.id,
      required: 1,
      remaining: 1,
      cause: "order",
    });

    // Lowering hostPool capacity below current usage (6 -> 3 while 5 used) never preempts running tasks!
    const currentSettings = await (await req(desk, auth, "GET", "/api/settings/scheduling")).json() as SchedulingSettingsDto;
    const shrinkRes = await req(desk, auth, "PATCH", "/api/settings/scheduling", {
      schedulingPolicy: currentSettings.schedulingPolicy,
      version: currentSettings.version,
      resourcePools: currentSettings.resourcePools.map((p: ResourcePoolDto) => (p.id === hostPool.id ? { ...p, capacity: 3 } : p)),
    });
    expect(shrinkRes.status).toBe(200);
    const shrunk = await shrinkRes.json() as SchedulingSettingsDto;
    expect(shrunk.poolUsage?.find((u) => u.poolId === hostPool.id)).toMatchObject({ capacity: 3, used: 5, remaining: 0 });
    expect(desk.store.tasks.getTask(r3)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(r2)?.workflow_state).toBe("running");

    // Even when r2 delivers (usage 5 -> 3), 0 remaining so bigWaiter still waits; when r3 delivers (usage 3 -> 0), bigWaiter gets admitted first!
    await deliverCurrent(desk, auth, r2);
    expect(desk.store.tasks.getTask(bigWaiter)?.workflow_state).toBe("waiting_slot");
    await deliverCurrent(desk, auth, r3);
    expect(desk.store.tasks.getTask(bigWaiter)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(smallNew)?.workflow_state).toBe("waiting_slot");

    // Verify continuation anti-starvation: raise hostPool back to 6, deliver bigWaiter, check continuation vs queued big task.
    const s2 = await (await req(desk, auth, "GET", "/api/settings/scheduling")).json() as SchedulingSettingsDto;
    expect((await req(desk, auth, "PATCH", "/api/settings/scheduling", {
      schedulingPolicy: "continue_current",
      version: s2.version,
      resourcePools: s2.resourcePools.map((p: ResourcePoolDto) => (p.id === hostPool.id ? { ...p, capacity: 4 } : p)),
    })).status).toBe(200);
    await deliverCurrent(desk, auth, bigWaiter);
    await deliverCurrent(desk, auth, smallNew);

    // Start 1-pt two-step task + 2-pt task (3/4 used, 1 remaining), then queue a 3-pt task.
    const contTask = await createAndStart(desk, auth, project, twoStep1, "续跑1点");
    const hold2 = await createAndStart(desk, auth, project, w2, "占2点");
    const wait3 = await createAndStart(desk, auth, project, w3, "挡路3点");
    expect(desk.store.tasks.getTask(wait3)?.workflow_state).toBe("waiting_slot");
    // Deliver step 1 of contTask -> now 2/4 used (2 remaining), wait3 still needs 3 and has earlier wait seq -> contTask step 2 MUST yield to wait3!
    await deliverCurrent(desk, auth, contTask);
    expect(desk.store.tasks.getTask(contTask)?.workflow_state).toBe("waiting_slot");
    const contDetail = await taskDetail(desk, auth, contTask);
    expect(contDetail.slotWait?.missing[0]?.cause).toBe("order");
    // Deliver hold2 -> 0/4 used -> wait3 (3 pts) + contTask (1 pt) both fit (3 + 1 = 4) and run!
    await deliverCurrent(desk, auth, hold2);
    expect(desk.store.tasks.getTask(wait3)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(contTask)?.workflow_state).toBe("running");
  });

  it("AC 6: allows only hostWeight 0|1|2|3 (default 1) and standard workflow template requires <20% manual non-default weight overrides", async () => {
    const { desk, auth, connections } = await setupEnv(1);
    const hostId = connections[0]!;
    expect(hostId).toBeTruthy();

    for (const badWeight of [-1, 4, 1.5, "2", true]) {
      const res = await req(desk, auth, "POST", "/api/templates", {
        name: `非法-${String(badWeight)}`,
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [agentStage("阶段", 0, { hostWeight: badWeight })],
      });
      expect(res.status).toBe(400);
    }

    // Seed built-in standard template and audit non-default weight ratio across all agent stages (excluding non-agent & dispatch).
    seedStandardWorkflowTemplate(desk.store.templates);
    const templates = desk.store.templates.listWorkflowTemplates();
    const standard = templates.find((item) => item.id === STANDARD_TEMPLATE_ID);
    expect(standard).toBeDefined();

    let totalAgentStages = 0;
    let nonDefaultWeightStages = 0;
    for (const tpl of templates) {
      for (const stage of desk.store.templates.listWorkflowStages(tpl.id)) {
        if (stage.kind !== "agent") continue;
        if (stage.allow_agent_dispatch === 1) continue;
        totalAgentStages += 1;
        const effective = stage.host_weight ?? 1;
        if (effective !== 1) nonDefaultWeightStages += 1;
      }
    }
    expect(totalAgentStages).toBeGreaterThan(0);
    expect(nonDefaultWeightStages / totalAgentStages).toBeLessThan(0.2);
  });
});
