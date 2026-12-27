import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "@shared/share-link.js";
import type { OpenedFolio } from "../server/open.js";
import {
  authed,
  bindRunToken,
  boot,
  catalogConnectionFor,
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

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  const text = body.result?.content?.[0]?.text ?? "";
  return { isError: Boolean(body.result?.isError), parsed: text ? JSON.parse(text) as Record<string, unknown> : null };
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

describe("retired fields, permissions, active-stage freeze, delete guards, and share zero-leakage", () => {
  it("rejects all retired legacy concurrency fields with 400 resource_field_retired while keeping zero-limit v1 share imports working", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = (await (await req(desk, auth, "POST", "/api/tokens", { name: "admin" })).json() as { secret: string }).secret;

    const conRes = await req(desk, auth, "POST", "/api/connections", { name: "Host", url: "ws://127.0.0.1:6767/ws" });
    const hostId = (await conRes.json() as { connection: { id: string } }).connection.id;
    const prjRes = await req(desk, auth, "POST", "/api/projects", { name: "P1", defaultConnectionId: hostId, defaultCwd: "/work/p1" });
    const projectId = (await prjRes.json() as { project: { id: string } }).project.id;

    // 1) Project REST + Agent REST + MCP reject retired keys (camelCase & snake_case).
    for (const badBody of [
      { name: "X", maxConcurrency: 2 },
      { name: "X", max_concurrency: 2 },
      { name: "X", expectedMaxConcurrency: 0 },
      { name: "X", expected_max_concurrency: 0 },
    ]) {
      const r1 = await req(desk, auth, "POST", "/api/projects", badBody);
      expect(r1.status).toBe(400);
      expect((await r1.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
      const r2 = await agentReq(desk, admin, "PATCH", `/api/agent/v1/projects/${projectId}`, badBody);
      expect(r2.status).toBe(400);
      expect((await r2.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
    }

    const mcpLegacy = await mcpCall(desk, admin, "create_project", { name: "Bad", maxConcurrency: 1 });
    expect(mcpLegacy.isError).toBe(true);
    expect(mcpLegacy.parsed?.code ?? (mcpLegacy.parsed?.error as { code?: string } | undefined)?.code).toBe("resource_field_retired");

    // 2) Template REST rejects stage maxConcurrency / concurrencyKey / snake_case aliases.
    for (const badStage of [
      agentStage("S", 0, { maxConcurrency: 1 }),
      agentStage("S", 0, { max_concurrency: 1 }),
      agentStage("S", 0, { concurrencyKey: "ship" }),
      agentStage("S", 0, { concurrency_key: "ship" }),
    ]) {
      const r = await req(desk, auth, "POST", "/api/templates", {
        name: "BadTpl",
        catalogConnectionId: catalogConnectionFor(desk.store),
        stages: [badStage],
      });
      expect(r.status).toBe(400);
      expect((await r.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
    }

    // 3) Template share import: zero-limit v1 share (omitted or null legacy fields) succeeds; non-null legacy field rejects with 400 resource_field_retired!
    const seedTpl = await req(desk, auth, "POST", "/api/templates", {
      name: "导出基准",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [agentStage("开发", 0)],
    });
    expect(seedTpl.status).toBe(201);
    const seedTplId = (await seedTpl.json() as { template: { id: string } }).template.id;
    const exported = await req(desk, auth, "POST", `/api/templates/${seedTplId}/export`);
    expect(exported.status).toBe(200);
    const baseShare = await exported.json() as { template: { name: string; stages: Array<Record<string, unknown>> } };

    const zeroLegacyShare = {
      ...baseShare,
      template: {
        ...baseShare.template,
        name: "旧零限流导入",
        stages: [{ ...baseShare.template.stages[0], maxConcurrency: null, concurrencyKey: null }],
      },
    };
    const okPreview = await req(desk, auth, "POST", "/api/templates/import/preview", zeroLegacyShare);
    expect(okPreview.status, await okPreview.clone().text()).toBe(200);

    const legacyNonNullShare = {
      ...baseShare,
      template: {
        ...baseShare.template,
        name: "旧非零限流导入",
        stages: [{ ...baseShare.template.stages[0], maxConcurrency: 1, concurrencyKey: "ship" }],
      },
    };
    const badPreview = await req(desk, auth, "POST", "/api/templates/import/preview", legacyNonNullShare);
    expect(badPreview.status).toBe(400);
    expect((await badPreview.json() as { error: { code: string } }).error.code).toBe("resource_field_retired");
  });

  it("enforces fine-grained config:write authority, active stage freeze, cross-project move guard, delete guards, and share zero leakage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);

    const conRes = await req(desk, auth, "POST", "/api/connections", { name: "Mac", url: "ws://127.0.0.1:6767/ws" });
    const hostId = (await conRes.json() as { connection: { id: string } }).connection.id;
    expect((await req(desk, auth, "POST", `/api/connections/${hostId}/watch`, {})).status).toBe(200);

    const p1 = (await (await req(desk, auth, "POST", "/api/projects", { name: "P1", defaultConnectionId: hostId, defaultCwd: "/work/p1" })).json() as { project: { id: string } }).project.id;
    const p2 = (await (await req(desk, auth, "POST", "/api/projects", { name: "P2", defaultConnectionId: hostId, defaultCwd: "/work/p2" })).json() as { project: { id: string } }).project.id;

    const deployPool = upsertResourcePool(desk.store, { name: "内部机密部署池", scope: "global", capacity: 1, release: "stage" });
    const projectPool = upsertResourcePool(desk.store, { name: "项目配额P1", scope: "project", targetId: p1, capacity: 2, release: "run" });

    const tplRes = await req(desk, auth, "POST", "/api/templates", {
      name: "部署模板",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        agentStage("执行", 0, { hostWeight: 2, resourceClaims: [{ poolId: deployPool.id, cost: 1 }], allowAgentEditFutureStages: true }),
        agentStage("后续", 1, { hostWeight: 1 }),
      ],
    });
    expect(tplRes.status).toBe(201);
    const tplId = (await tplRes.json() as { template: { id: string } }).template.id;

    const taskId = (await (await req(desk, auth, "POST", "/api/tasks", { title: "权限测试", projectId: p1, templateId: tplId })).json() as { task: { id: string } }).task.id;
    expect((await req(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const stages = desk.store.workflow.listTaskStages(taskId);
    const activeStage = stages[0]!;
    const futureStage = stages[1]!;

    // 1) folio_run_ cannot mutate resource pools or future stage hostWeight/resourceClaims!
    const runToken = bindRunToken(desk.store, runId);
    expect((await agentReq(desk, runToken, "PATCH", "/api/agent/v1/settings/scheduling", { schedulingPolicy: "earlier_first", version: 2 })).status).toBe(403);
    const runPatchRes = await agentReq(desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: activeStage.id,
      expectedRunId: runId,
      reason: "尝试修改权重",
      ops: [{ op: "update_stage", stageId: futureStage.id, fields: { hostWeight: 3 } }],
    });
    expect(runPatchRes.status).toBe(403);

    // 2) Fine-grained token with only tasks:write (no config:write) gets 403 on stage hostWeight/resourceClaims mutation!
    const tasksOnlyRes = await req(desk, auth, "POST", "/api/tokens", {
      name: "tasks-only",
      permissions: ["tasks:read", "tasks:write"],
    });
    expect(tasksOnlyRes.status).toBe(201);
    const tasksOnlyToken = (await tasksOnlyRes.json() as { secret: string }).secret;
    const deniedWeight = await agentReq(desk, tasksOnlyToken, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: activeStage.id,
      expectedRunId: runId,
      reason: "无 config:write 修改权重",
      ops: [{ op: "update_stage", stageId: futureStage.id, fields: { hostWeight: 2 } }],
    });
    expect(deniedWeight.status).toBe(403);

    // 3) Admin token CAN edit future pending stage hostWeight, but CANNOT edit active running stage (409)!
    const admin = (await (await req(desk, auth, "POST", "/api/tokens", { name: "admin" })).json() as { secret: string }).secret;
    const okFuture = await agentReq(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: activeStage.id,
      expectedRunId: runId,
      reason: "管理员调整未开始阶段权重",
      ops: [{ op: "update_stage", stageId: futureStage.id, fields: { hostWeight: 2 } }],
    });
    expect(okFuture.status, await okFuture.clone().text()).toBe(200);

    const activeFrozen = await agentReq(desk, admin, "POST", `/api/agent/v1/tasks/${taskId}/workflow/patch`, {
      expectedStageId: activeStage.id,
      expectedRunId: runId,
      reason: "尝试修改进行中阶段权重",
      ops: [{ op: "update_stage", stageId: activeStage.id, fields: { hostWeight: 3 } }],
    });
    expect(activeFrozen.status).toBe(409);

    // 4) Moving a task across projects while holding active resources returns 409 resource_claim_active!
    const moveRes = await req(desk, auth, "PATCH", `/api/tasks/${taskId}`, { projectId: p2, keepBoundWorkflow: true });
    expect(moveRes.status).toBe(409);
    expect((await moveRes.json() as { error: { code: string } }).error.code).toBe("resource_claim_active");

    // 5) Delete guards: pool referenced/held -> 409 resource_pool_in_use; project referenced by pool -> 409 resource_pool_in_use!
    const settingsNow = await (await req(desk, auth, "GET", "/api/settings/scheduling")).json() as { version: number; schedulingPolicy: string; resourcePools: Array<{ id: string }> };
    const delDeployPool = await req(desk, auth, "PATCH", "/api/settings/scheduling", {
      schedulingPolicy: settingsNow.schedulingPolicy,
      version: settingsNow.version,
      resourcePools: settingsNow.resourcePools.filter((p) => p.id !== deployPool.id),
    });
    expect(delDeployPool.status).toBe(409);
    expect((await delDeployPool.json() as { error: { code: string } }).error.code).toBe("resource_pool_in_use");

    const delProject = await req(desk, auth, "DELETE", `/api/projects/${p1}`);
    expect(delProject.status).toBe(409);
    expect((await delProject.json() as { error: { code: string } }).error.code).toBe("resource_pool_in_use");

    // 6) Read-only share leaks ZERO resource pool names, claims, or slotWait details!
    const shareRes = await req(desk, auth, "POST", `/api/tasks/${taskId}/shares`, { preset: "1h", includeWorkflow: true });
    expect(shareRes.status).toBe(201);
    const shareToken = (await shareRes.json() as { token: string }).token;
    const shareView = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } });
    expect(shareView.status).toBe(200);
    const shareText = JSON.stringify(await shareView.json());
    expect(shareText).not.toContain("内部机密部署池");
    expect(shareText).not.toContain("项目配额P1");
    expect(shareText).not.toContain("resourceClaims");
    expect(shareText).not.toContain("slotWait");
    expect(shareText).not.toContain("stageResources");
    expect(shareText).not.toContain("resourceResume");
    expect(projectPool.id).toBeTruthy();
  });
});
