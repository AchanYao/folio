import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_CONTEXT_RUN_HEADER, FOLIO_CONTEXT_TASK_HEADER } from "../shared/dto/common.js";
import { callTool as callStdioTool, toolEnvFromProcess, type ToolEnv } from "../cli/mcp-tools.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type TestFixture = {
  desk: OpenedFolio & { root: string };
  auth: { cookie: string; csrf: string };
  session: FakeSession;
  connectionId: string;
  projectId: string;
  adminToken: string;
};

async function createFixture(options: { injectFolioMcp?: boolean } = {}): Promise<TestFixture> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connRes = await human(desk, auth, "POST", "/api/connections", {
    name: "Mac-Uninjected",
    url: "ws://127.0.0.1:6767/ws",
    injectFolioMcp: options.injectFolioMcp ?? false,
  });
  expect(connRes.status).toBe(201);
  const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
  expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const projRes = await human(desk, auth, "POST", "/api/projects", {
    name: "归属项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(projRes.status).toBe(201);
  const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
  const tokRes = await human(desk, auth, "POST", "/api/tokens", { name: "Admin-CLI" });
  expect(tokRes.status).toBe(201);
  const adminToken = ((await tokRes.json()) as { secret: string }).secret;
  return { desk, auth, session, connectionId, projectId, adminToken };
}

async function createTaskWithStages(
  f: TestFixture,
  title: string,
  stages: Array<Record<string, unknown>>,
  extraTemplate: Record<string, unknown> = {},
) {
  const tplRes = await human(f.desk, f.auth, "POST", "/api/templates", {
    name: `tpl-${title}-${Date.now()}-${Math.random()}`,
    catalogConnectionId: f.connectionId,
    stages,
    ...extraTemplate,
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
  const taskRes = await human(f.desk, f.auth, "POST", "/api/tasks", {
    projectId: f.projectId,
    title,
    templateId,
    acceptanceCriteria: "1. Verify attribution",
  });
  expect(taskRes.status).toBe(201);
  const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
  const startRes = await human(f.desk, f.auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(startRes.status).toBe(200);
  const task = f.desk.store.tasks.getTask(taskId)!;
  const runId = task.current_run_id!;
  const stageId = task.current_stage_id!;
  return { taskId, templateId, runId, stageId };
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

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function agentRest(
  desk: OpenedFolio,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const response = await desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await response.json() as Record<string, unknown>;
  return { status: response.status, json };
}

async function agentMcp(
  desk: OpenedFolio,
  token: string,
  name: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const rpc = await response.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { code?: number; message?: string };
  };
  const text = rpc.result?.content?.[0]?.text ?? "{}";
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return { isError: rpc.result?.isError === true, parsed, rpc };
}

function bindAgent(f: TestFixture, runId: string, agentId: string, generation = 0, updatedAt = "2026-12-21T09:00:00.000Z") {
  f.desk.store.runs.updateStageRun(runId, {
    status: "running",
    paseo_agent_id: agentId,
    paseo_endpoint_generation: generation,
    updated_at: updatedAt,
  });
}

function insertSyntheticRun(
  f: TestFixture,
  input: {
    id: string;
    taskId: string;
    stageId: string;
    attempt: number;
    status: "starting" | "running" | "delivered";
    agentId: string | null;
    generation?: number;
    startedAt: string;
    reuseDispatchJson?: string | null;
    pendingSwitchJson?: string | null;
    spawnNonce?: string | null;
    unreconciledNonce?: string | null;
  },
) {
  f.desk.store.runs.insertStageRun({
    id: input.id,
    task_id: input.taskId,
    task_stage_id: input.stageId,
    attempt: input.attempt,
    kind: "agent",
    status: input.status,
    connection_id: f.connectionId,
    paseo_agent_id: input.agentId,
    paseo_agent_title: "Synthetic",
    paseo_workspace_id: null,
    paseo_endpoint_generation: input.generation ?? 0,
    provider: "omp/viate/grok-4.7",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: input.spawnNonce ?? null,
    unreconciled_nonce: input.unreconciledNonce ?? null,
    pending_switch_json: input.pendingSwitchJson ?? null,
    cwd: "/work/app",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: input.startedAt,
    finished_at: input.status === "delivered" ? input.startedAt : null,
    updated_at: input.startedAt,
    auto_reject_parked: 0,
  });
  if (input.reuseDispatchJson) {
    f.desk.store.runs.updateStageRun(input.id, {
      reuse_dispatch_json: input.reuseDispatchJson,
      updated_at: input.startedAt,
    });
  }
}

describe("admin stage attribution passthrough and validation", () => {
  it("automatically attributes same-task comments, scoped comments, evidence, and redacts setup/dispatch secrets", async () => {
    const f = await createFixture();
    const { taskId, runId, stageId } = await createTaskWithStages(f, "自动归属", [
      agentStage("实现", 0, { allowAgentSubmitSetupProposal: true }),
      { name: "观察窗", kind: "delay", position: 1, delaySeconds: 3600, autoAdvance: true },
    ]);
    bindAgent(f, runId, "paseo_agent_1");
    const secretLike = ["sk", "_", "test", "_", "demoSecretValue1234"].join("");
    const contextHeaders = {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: runId,
    };

    // 1. MCP via HTTP headers (no manual stageRunId or scopeStageId)
    const viaHeader = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: `结论带密钥 ${secretLike}`,
      summary: `摘要 ${secretLike}`,
      kind: "review",
      scope: "stage",
      items: [{ text: `条目 ${secretLike}` }],
      idempotencyKey: "idem-auto-header",
    }, contextHeaders);
    expect(viaHeader.isError).toBe(false);
    const headerComment = viaHeader.parsed.comment as {
      id: string;
      stageRunId: string | null;
      scope: string;
      scopeStageId: string | null;
      body: string;
      summary: string;
      items: Array<{ text: string }>;
    };
    expect(headerComment.stageRunId).toBe(runId);
    expect(headerComment.scope).toBe("stage");
    expect(headerComment.scopeStageId).toBe(stageId);
    expect(headerComment.body).not.toContain(secretLike);
    expect(headerComment.summary).not.toContain(secretLike);
    expect(headerComment.items[0]?.text).not.toContain(secretLike);

    // Idempotent replay keeps the saved comment and attribution
    const replayed = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "不同的正文也应命中幂等",
      kind: "review",
      scope: "stage",
      idempotencyKey: "idem-auto-header",
    }, contextHeaders);
    expect(replayed.isError).toBe(false);
    expect((replayed.parsed.comment as { id: string; stageRunId: string }).id).toBe(headerComment.id);
    expect((replayed.parsed.comment as { id: string; stageRunId: string }).stageRunId).toBe(runId);

    // get_task_comments populates paseoAgentId and hostName from attributed run
    const listedComments = await agentMcp(f.desk, f.adminToken, "get_task_comments", { taskId, full: true });
    expect(listedComments.isError).toBe(false);
    const found = (listedComments.parsed.comments as Array<{ id: string; paseoAgentId: string | null; hostName: string | null }>)
      .find((item) => item.id === headerComment.id);
    expect(found).toMatchObject({ paseoAgentId: "paseo_agent_1", hostName: "Mac-Uninjected" });

    // 2. REST via sourceTaskId/sourceStageRunId body fields
    const viaBody = await agentRest(f.desk, f.adminToken, "POST", `/api/agent/v1/tasks/${taskId}/comments`, {
      body: "REST 透传评论",
      kind: "note",
      scope: "task",
      sourceTaskId: taskId,
      sourceStageRunId: runId,
    });
    expect(viaBody.status).toBe(201);
    expect((viaBody.json.comment as { stageRunId: string | null; scopeStageId: string | null })).toMatchObject({
      stageRunId: runId,
      scopeStageId: null,
    });

    // 3. Evidence via MCP header and REST source fields
    const evMcp = await agentMcp(f.desk, f.adminToken, "add_evidence", {
      taskId,
      kind: "check",
      title: "Header evidence",
      status: "pass",
    }, contextHeaders);
    expect(evMcp.isError).toBe(false);
    expect(evMcp.parsed.evidence).toMatchObject({
      stageRunId: runId,
      taskStageId: stageId,
      stageName: "实现",
      runAttempt: 1,
    });

    const evRest = await agentRest(f.desk, f.adminToken, "POST", `/api/agent/v1/tasks/${taskId}/evidences`, {
      kind: "review",
      title: "Body evidence",
      sourceTaskId: taskId,
      sourceStageRunId: runId,
    });
    expect(evRest.status).toBe(201);
    expect(evRest.json.evidence).toMatchObject({
      stageRunId: runId,
      taskStageId: stageId,
      stageName: "实现",
      runAttempt: 1,
    });

    // 4. Advance task to delay stage; old session context still attributes accurately to run 1
    const delivered = await agentMcp(f.desk, f.adminToken, "deliver_stage", { taskId, stageRunId: runId, summary: "完成" });
    expect(delivered.isError).toBe(false);
    const afterTask = f.desk.store.tasks.getTask(taskId)!;
    expect(afterTask.current_stage_id).not.toBe(stageId);

    const lateReply = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "观察窗期间被唤醒回复原阶段",
      kind: "note",
      scope: "stage",
    }, contextHeaders);
    expect(lateReply.isError).toBe(false);
    expect(lateReply.parsed.comment).toMatchObject({ stageRunId: runId, scopeStageId: stageId });

    // 5. stdio MCP client forwards FOLIO_TASK_ID / FOLIO_STAGE_RUN_ID headers per instance
    const stdioEnv: ToolEnv = {
      ...toolEnvFromProcess({
        FOLIO_BASE_URL: "http://localhost",
        FOLIO_TOKEN: f.adminToken,
        FOLIO_TASK_ID: taskId,
        FOLIO_STAGE_RUN_ID: runId,
      }),
      fetchImpl: (input, init) => Promise.resolve(f.desk.app.request(input as string | URL | Request, init)),
    };
    const stdioOut = JSON.parse(await callStdioTool("add_comment", {
      taskId,
      body: "来自 stdio MCP 透传",
      scope: "stage",
    }, stdioEnv)) as { comment: { stageRunId: string; scopeStageId: string } };
    expect(stdioOut.comment).toMatchObject({ stageRunId: runId, scopeStageId: stageId });
  });

  it("normalizes confirmed same-session reuse runs without jumping across sessions or unconfirmed dispatches", async () => {
    const f = await createFixture();
    const { taskId, runId: run1, stageId } = await createTaskWithStages(f, "复用归一化", [
      agentStage("审查", 0),
    ]);
    bindAgent(f, run1, "paseo_shared_agent", 0, "2026-12-21T09:00:00.000Z");

    // Confirmed reused run_2 on the same agent/connection/generation/stage
    insertSyntheticRun(f, {
      id: "run_reused_2",
      taskId,
      stageId,
      attempt: 2,
      status: "running",
      agentId: "paseo_shared_agent",
      startedAt: "2026-12-21T09:05:00.000Z",
    });
    // Unconfirmed starting run_3 with reuse_dispatch_json must be ignored
    insertSyntheticRun(f, {
      id: "run_unconfirmed_3",
      taskId,
      stageId,
      attempt: 3,
      status: "starting",
      agentId: "paseo_shared_agent",
      startedAt: "2026-12-21T09:06:00.000Z",
      reuseDispatchJson: JSON.stringify({ agentId: "paseo_shared_agent" }),
    });
    // Different agent run_4 must be ignored
    insertSyntheticRun(f, {
      id: "run_other_agent_4",
      taskId,
      stageId,
      attempt: 4,
      status: "running",
      agentId: "paseo_other_agent",
      startedAt: "2026-12-21T09:07:00.000Z",
    });
    f.desk.store.tasks.updateTask(taskId, { current_run_id: "run_other_agent_4", updated_at: "2026-12-21T09:07:00.000Z" });

    // Implicit context pointing at run1 resolves to confirmed reused run_reused_2 (NOT run_unconfirmed_3 or run_other_agent_4)
    const normalized = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "旧 env 写入应归一化到 run_reused_2",
      scope: "stage",
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: run1,
    });
    expect(normalized.isError).toBe(false);
    expect(normalized.parsed.comment).toMatchObject({ stageRunId: "run_reused_2", scopeStageId: stageId });

    // Explicit stageRunId is NEVER rewritten by reuse normalization
    const explicitOld = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "显式补录 run1",
      stageRunId: run1,
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: run1,
    });
    expect(explicitOld.isError).toBe(false);
    expect((explicitOld.parsed.comment as { stageRunId: string }).stageRunId).toBe(run1);

    // Non-reused run_other_agent_4 keeps itself
    const nonReused = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "新会话保持自身",
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: "run_other_agent_4",
    });
    expect(nonReused.isError).toBe(false);
    expect((nonReused.parsed.comment as { stageRunId: string }).stageRunId).toBe("run_other_agent_4");

    // Unreconciled and pending_switch runs on the same agent must be excluded
    insertSyntheticRun(f, {
      id: "run_unreconciled_5",
      taskId,
      stageId,
      attempt: 5,
      status: "starting",
      agentId: "paseo_shared_agent",
      startedAt: "2026-12-21T09:08:00.000Z",
      spawnNonce: "nonce_u5",
      unreconciledNonce: "nonce_u5",
    });
    insertSyntheticRun(f, {
      id: "run_pending_switch_6",
      taskId,
      stageId,
      attempt: 6,
      status: "running",
      agentId: "paseo_shared_agent",
      startedAt: "2026-12-21T09:09:00.000Z",
      pendingSwitchJson: JSON.stringify({ phase: "armed" }),
    });
    const stillRun2 = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "忽略未对账和切换中的运行",
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: run1,
    });
    expect(stillRun2.isError).toBe(false);
    expect((stillRun2.parsed.comment as { stageRunId: string }).stageRunId).toBe("run_reused_2");

    // Cross-stage lineage via previous_agent_stage_id normalizes to the migrated stage's confirmed run
    f.desk.store.db.prepare(
      `INSERT INTO task_stages(
         id, task_id, source_stage_id, position, name, kind, prompt_template,
         model_candidates_json, isolate_workspace, auto_advance,
         allow_agent_edit_task, allow_agent_spawn_tasks, allow_agent_edit_future_stages,
         allow_agent_submit_setup_proposal, allow_agent_dispatch, status,
         previous_agent_stage_id, created_at, updated_at
       ) VALUES (?, ?, NULL, 1, '审查v2', 'agent', '', '[]', 0, 1, 0, 0, 0, 0, 0, 'active', ?, ?, ?)`,
    ).run("stg_migrated_2", taskId, stageId, "2026-12-21T09:10:00.000Z", "2026-12-21T09:10:00.000Z");
    insertSyntheticRun(f, {
      id: "run_migrated_7",
      taskId,
      stageId: "stg_migrated_2",
      attempt: 7,
      status: "running",
      agentId: "paseo_shared_agent",
      startedAt: "2026-12-21T09:11:00.000Z",
    });
    const migrated = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: "跨迁移链归一化",
      scope: "stage",
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: run1,
    });
    expect(migrated.isError).toBe(false);
    expect(migrated.parsed.comment).toMatchObject({ stageRunId: "run_migrated_7", scopeStageId: "stg_migrated_2" });
  });

  it("redacts comments attributed to an allowAgentDispatch stage", async () => {
    const f = await createFixture();
    const { taskId, runId } = await createTaskWithStages(f, "分发脱敏", [
      agentStage("分发", 0, { allowAgentDispatch: true }),
    ]);
    const secretLike = ["sk", "_", "live", "_", "dispatchSecret5678"].join("");
    const res = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId,
      body: `分发评论 ${secretLike}`,
      summary: `分发摘要 ${secretLike}`,
    }, {
      [FOLIO_CONTEXT_TASK_HEADER]: taskId,
      [FOLIO_CONTEXT_RUN_HEADER]: runId,
    });
    expect(res.isError).toBe(false);
    const comment = res.parsed.comment as { stageRunId: string; body: string; summary: string };
    expect(comment.stageRunId).toBe(runId);
    expect(comment.body).not.toContain(secretLike);
    expect(comment.summary).not.toContain(secretLike);
  });

  it("enforces cross-task, cross-stage, conflict, incomplete, no-context, and stage-token boundaries", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "任务A", [agentStage("阶段1", 0), agentStage("阶段2", 1)]);
    const b = await createTaskWithStages(f, "任务B", [agentStage("阶段X", 0)]);
    const bStages = f.desk.store.workflow.listTaskStages(b.taskId);
    const aStages = f.desk.store.workflow.listTaskStages(a.taskId);
    const aStage1 = aStages[0]!.id;
    const aStage2 = aStages[1]!.id;
    const bStageX = bStages[0]!.id;
    const aHeaders = { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId, [FOLIO_CONTEXT_RUN_HEADER]: a.runId };

    // 1. Cross-task without explicit stageRunId -> 400 bad_field
    const crossTaskComment = await agentMcp(f.desk, f.adminToken, "add_comment", { taskId: b.taskId, body: "跨任务" }, aHeaders);
    expect(crossTaskComment.isError).toBe(true);
    expect(crossTaskComment.parsed).toMatchObject({ status: 400, code: "bad_field" });
    expect(String(crossTaskComment.parsed.message)).toContain("stageRunId");

    const crossTaskEvidence = await agentMcp(f.desk, f.adminToken, "add_evidence", {
      taskId: b.taskId, kind: "note", title: "跨任务证据",
    }, aHeaders);
    expect(crossTaskEvidence.isError).toBe(true);
    expect(crossTaskEvidence.parsed).toMatchObject({ status: 400, code: "bad_field" });

    // Cross-task with explicit stageRunId: null + scope: "stage" without scopeStageId -> 400
    const crossNullMissingScope = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId: b.taskId, body: "缺阶段", stageRunId: null, scope: "stage",
    }, aHeaders);
    expect(crossNullMissingScope.isError).toBe(true);
    expect(crossNullMissingScope.parsed).toMatchObject({ status: 400, code: "bad_field" });

    // Cross-task with explicit stageRunId: null (task scope or explicit scopeStageId) -> ok
    const crossNullOk = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId: b.taskId, body: "显式不归属", stageRunId: null, scope: "stage", scopeStageId: bStageX,
    }, aHeaders);
    expect(crossNullOk.isError).toBe(false);
    expect(crossNullOk.parsed.comment).toMatchObject({ stageRunId: null, scope: "stage", scopeStageId: bStageX });

    // Cross-task with explicit target runId -> ok
    const crossRunOk = await agentMcp(f.desk, f.adminToken, "add_evidence", {
      taskId: b.taskId, kind: "note", title: "显式归属", stageRunId: b.runId,
    }, aHeaders);
    expect(crossRunOk.isError).toBe(false);
    expect(crossRunOk.parsed.evidence).toMatchObject({ stageRunId: b.runId, taskStageId: bStageX });

    // 2. Same-task cross-stage comment without explicit stageRunId -> 400 bad_field
    const crossStage = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId: a.taskId, body: "跨阶段评论", scope: "stage", scopeStageId: aStage2,
    }, aHeaders);
    expect(crossStage.isError).toBe(true);
    expect(crossStage.parsed).toMatchObject({ status: 400, code: "bad_field" });
    expect(String(crossStage.parsed.message)).toContain("stageRunId");

    // Same-task cross-stage with explicit stageRunId: null -> ok
    const crossStageExplicit = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId: a.taskId, body: "跨阶段显式不归属", scope: "stage", scopeStageId: aStage2, stageRunId: null,
    }, aHeaders);
    expect(crossStageExplicit.isError).toBe(false);
    expect(crossStageExplicit.parsed.comment).toMatchObject({ stageRunId: null, scope: "stage", scopeStageId: aStage2 });

    // 3. Incomplete context, header/body conflict, blank value, and cross-task sourceStageRunId -> 400 without existence leak
    for (const [args, headers] of [
      [{ taskId: a.taskId, body: "缺 run" }, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId }],
      [{ taskId: a.taskId, body: "缺 task" }, { [FOLIO_CONTEXT_RUN_HEADER]: a.runId }],
      [{ taskId: a.taskId, body: "半头半体", sourceStageRunId: a.runId }, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId }],
      [{ taskId: a.taskId, body: "空白" }, { [FOLIO_CONTEXT_TASK_HEADER]: "   ", [FOLIO_CONTEXT_RUN_HEADER]: a.runId }],
      [{ taskId: a.taskId, body: "超长", sourceTaskId: "x".repeat(81), sourceStageRunId: a.runId }, {}],
      [{ taskId: a.taskId, body: "null sourceTaskId", sourceTaskId: null, sourceStageRunId: a.runId }, {}],
      [{ taskId: a.taskId, body: "头体冲突", sourceTaskId: b.taskId }, aHeaders],
      [{ taskId: a.taskId, body: "运行冲突", sourceStageRunId: b.runId }, aHeaders],
      [{ taskId: a.taskId, body: "跨任务run", sourceTaskId: a.taskId, sourceStageRunId: b.runId }, {}],
      [{ taskId: a.taskId, body: "跨任务run带显式null", stageRunId: null, sourceTaskId: a.taskId, sourceStageRunId: b.runId }, {}],
      [{ taskId: a.taskId, body: "不存在run", sourceTaskId: a.taskId, sourceStageRunId: "run_missing" }, {}],
      [{ taskId: a.taskId, body: "不存在run带显式run", stageRunId: a.runId, sourceTaskId: a.taskId, sourceStageRunId: "run_missing" }, {}],
    ] as Array<[Record<string, unknown>, Record<string, string>]>) {
      const res = await agentMcp(f.desk, f.adminToken, "add_comment", args, headers);
      expect(res.isError, JSON.stringify({ args, headers })).toBe(true);
      expect(res.parsed).toMatchObject({ status: 400, code: "bad_field" });
    }

    // 4. External call without any context stays unattributed (even though task A is running uninjected)
    const externalComment = await agentMcp(f.desk, f.adminToken, "add_comment", { taskId: a.taskId, body: "外部评论" });
    expect(externalComment.isError).toBe(false);
    expect(externalComment.parsed.comment).toMatchObject({ stageRunId: null, scopeStageId: null });

    const externalEvidence = await agentMcp(f.desk, f.adminToken, "add_evidence", {
      taskId: a.taskId, kind: "note", title: "外部证据",
    });
    expect(externalEvidence.isError).toBe(false);
    expect(externalEvidence.parsed.evidence).toMatchObject({ stageRunId: null, taskStageId: null });

    // No context + scope: "stage" without scopeStageId -> 400
    const orphanStageComment = await agentMcp(f.desk, f.adminToken, "add_comment", {
      taskId: a.taskId, body: "无上下文阶段评论", scope: "stage",
    });
    expect(orphanStageComment.isError).toBe(true);
    expect(orphanStageComment.parsed).toMatchObject({ status: 400, code: "bad_field" });

    // 5. Stage token (folio_run_) ignores HTTP headers and enforces 403 on mismatched or null args
    const runToken = bindRunToken(f.desk.store, a.runId);
    const runOk = await agentMcp(f.desk, runToken, "add_comment", {
      body: "阶段令牌忽略外部头",
      scope: "stage",
    }, { [FOLIO_CONTEXT_TASK_HEADER]: b.taskId, [FOLIO_CONTEXT_RUN_HEADER]: b.runId });
    expect(runOk.isError).toBe(false);
    expect(runOk.parsed.comment).toMatchObject({ stageRunId: a.runId, scopeStageId: aStage1 });

    for (const [tool, badArgs] of [
      ["add_comment", { body: "null run", stageRunId: null }],
      ["add_comment", { body: "wrong run", stageRunId: b.runId }],
      ["add_comment", { body: "wrong source run", sourceStageRunId: b.runId }],
      ["add_comment", { body: "wrong source task", sourceTaskId: b.taskId }],
      ["add_evidence", { kind: "note", title: "null run", stageRunId: null }],
      ["add_evidence", { kind: "note", title: "wrong source run", sourceStageRunId: b.runId }],
      ["add_evidence", { kind: "note", title: "wrong source task", sourceTaskId: b.taskId }],
    ] as Array<[string, Record<string, unknown>]>) {
      const denied = await agentMcp(f.desk, runToken, tool, badArgs);
      expect(denied.isError, `${tool} ${JSON.stringify(badArgs)}`).toBe(true);
      expect(denied.parsed).toMatchObject({ status: 403, code: "forbidden" });
    }
  });
});
