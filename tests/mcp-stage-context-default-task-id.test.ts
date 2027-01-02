import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_CONTEXT_RUN_HEADER, FOLIO_CONTEXT_TASK_HEADER } from "../shared/dto/common.js";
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
  readonlyToken: string;
};

async function createFixture(): Promise<TestFixture> {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connRes = await human(desk, auth, "POST", "/api/connections", {
    name: "Mac-Uninjected",
    url: "ws://127.0.0.1:6767/ws",
    injectFolioMcp: false,
  });
  expect(connRes.status).toBe(201);
  const connectionId = ((await connRes.json()) as { connection: { id: string } }).connection.id;
  expect((await human(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const projRes = await human(desk, auth, "POST", "/api/projects", {
    name: "默认任务编号项目",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(projRes.status).toBe(201);
  const projectId = ((await projRes.json()) as { project: { id: string } }).project.id;
  const adminRes = await human(desk, auth, "POST", "/api/tokens", { name: "Full-Admin" });
  expect(adminRes.status).toBe(201);
  const adminToken = ((await adminRes.json()) as { secret: string }).secret;
  const roRes = await human(desk, auth, "POST", "/api/tokens", { name: "Readonly", preset: "readonly" });
  expect(roRes.status).toBe(201);
  const readonlyToken = ((await roRes.json()) as { secret: string }).secret;
  return { desk, auth, session, connectionId, projectId, adminToken, readonlyToken };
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

async function createTaskWithStages(
  f: TestFixture,
  title: string,
  stages: Array<Record<string, unknown>>,
) {
  const tplRes = await human(f.desk, f.auth, "POST", "/api/templates", {
    name: `tpl-${title}-${Date.now()}-${Math.random()}`,
    catalogConnectionId: f.connectionId,
    stages,
  });
  expect(tplRes.status).toBe(201);
  const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;
  const taskRes = await human(f.desk, f.auth, "POST", "/api/tasks", {
    projectId: f.projectId,
    title,
    templateId,
  });
  expect(taskRes.status).toBe(201);
  const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
  const startRes = await human(f.desk, f.auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(startRes.status).toBe(200);
  const task = f.desk.store.tasks.getTask(taskId)!;
  return { taskId, templateId, runId: task.current_run_id!, stageId: task.current_stage_id! };
}

function human(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return Promise.resolve(desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })));
}

async function rawMcp(
  desk: OpenedFolio,
  token: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const response = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  expect(response.status).toBe(200);
  const rpc = await response.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{ name: string; inputSchema: { properties?: Record<string, { description?: string }>; required?: string[] } }> };
    error?: { code?: number; message?: string };
  };
  const parsed = rpc.result?.content?.[0]?.text ? JSON.parse(rpc.result.content[0].text) as Record<string, unknown> : {};
  return { isError: rpc.result?.isError === true, parsed, rpc };
}

function callMcp(
  desk: OpenedFolio,
  token: string,
  name: string,
  args: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return rawMcp(desk, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, extraHeaders);
}

function headersFor(taskId: string, runId: string): Record<string, string> {
  return {
    [FOLIO_CONTEXT_TASK_HEADER]: taskId,
    [FOLIO_CONTEXT_RUN_HEADER]: runId,
  };
}

function bindAgent(f: TestFixture, runId: string, agentId: string, generation = 0, updatedAt = "2026-12-26T01:00:00.000Z") {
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
    startedAt: string;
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
    paseo_endpoint_generation: 0,
    provider: "omp/viate/grok-4.7",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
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
}

const READ_ONLY_ALLOWLIST = [
  "get_task_context",
  "get_task_comments",
  "get_stage_runs",
  "get_linked_task",
  "get_review_brief",
  "get_setup_context",
  "list_setup_history",
  "read_setup_history_session",
  "get_dispatch_context",
] as const;

const STRONG_ANCHOR_ALLOWLIST = [
  "update_comment_status",
  "wait_for_task_events",
  "dispatch_task",
  "reject_stage",
  "patch_task_workflow",
  "deliver_stage",
  "submit_review_brief",
] as const;

const FORBIDDEN_ATTRIBUTION_TOOLS = ["add_comment", "add_evidence"] as const;

const FORBIDDEN_OTHER_TOOLS = [
  "submit_setup_proposal",
  "spawn_child_tasks",
  "add_artifact",
  "update_task",
  "close_task",
  "start_workflow",
  "attach_session",
  "approve_stage",
  "reset_reject_count",
  "link_tasks",
  "unlink_tasks",
  "preview_task_template_migration",
  "migrate_task_template",
  "cancel_stage_wait",
] as const;

describe("MCP stage context default taskId and anti-cross-task boundaries", () => {
  it("defaults taskId for all 9 read-only allowlisted tools and preserves dispatch gate", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "主任务", [
      agentStage("实现", 0, { allowAgentSubmitSetupProposal: true }),
      agentStage("评审", 1),
    ]);
    const b = await createTaskWithStages(f, "关联任务", [agentStage("实现", 0)]);
    const d = await createTaskWithStages(f, "分发任务", [agentStage("分发", 0, { allowAgentDispatch: true })]);

    expect((await callMcp(f.desk, f.adminToken, "link_tasks", {
      taskId: a.taskId,
      targetTaskId: b.taskId,
      relation: "relates_to",
    })).isError).toBe(false);

    const briefRes = await callMcp(f.desk, f.adminToken, "submit_review_brief", {
      taskId: a.taskId,
      bottomLine: "需要确认",
      sections: [{ heading: "说明", body: "细节" }],
      approvalEffect: "continue_stage",
    });
    expect(briefRes.isError).toBe(false);

    const aHeaders = headersFor(a.taskId, a.runId);

    const ctx = await callMcp(f.desk, f.adminToken, "get_task_context", { mode: "stage" }, aHeaders);
    expect(ctx.isError).toBe(false);
    expect((ctx.parsed.task as { id: string }).id).toBe(a.taskId);

    const comments = await callMcp(f.desk, f.adminToken, "get_task_comments", {}, aHeaders);
    expect(comments.isError).toBe(false);

    const runs = await callMcp(f.desk, f.adminToken, "get_stage_runs", {}, aHeaders);
    expect(runs.isError).toBe(false);

    const linked = await callMcp(f.desk, f.adminToken, "get_linked_task", { linkedTaskId: b.taskId }, aHeaders);
    expect(linked.isError).toBe(false);
    expect((linked.parsed.task as { id: string }).id).toBe(b.taskId);

    const brief = await callMcp(f.desk, f.adminToken, "get_review_brief", {}, aHeaders);
    expect(brief.isError).toBe(false);
    expect((brief.parsed.brief as { taskId: string }).taskId).toBe(a.taskId);

    const setupCtx = await callMcp(f.desk, f.adminToken, "get_setup_context", {}, aHeaders);
    expect(setupCtx.isError).toBe(false);

    const setupHistory = await callMcp(f.desk, f.adminToken, "list_setup_history", {}, aHeaders);
    expect(setupHistory.isError).toBe(false);

    // read_setup_history_session defaults taskId (reaches task scope check rather than missing taskId)
    const readSession = await callMcp(f.desk, f.adminToken, "read_setup_history_session", {
      connectionId: f.connectionId,
      agentId: "agt_missing",
    }, aHeaders);
    expect(String(readSession.parsed.message)).not.toContain("taskId");

    // Non-dispatch stage hitting get_dispatch_context without taskId is denied AFTER taskId resolution
    const nonDispatch = await callMcp(f.desk, f.adminToken, "get_dispatch_context", {}, aHeaders);
    expect(nonDispatch.isError).toBe(true);
    expect(nonDispatch.parsed).toMatchObject({ status: 403, code: "dispatch_disabled" });

    // Dispatch stage succeeds without taskId
    const dispatchCtx = await callMcp(f.desk, f.adminToken, "get_dispatch_context", {}, headersFor(d.taskId, d.runId));
    expect(dispatchCtx.isError).toBe(false);
  });

  it("defaults taskId for all 7 strong-anchor write tools and enforces expectedRunId anchors", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "写入锚点任务", [
      agentStage("阶段1", 0),
      agentStage("阶段2", 1),
    ]);
    const b = await createTaskWithStages(f, "等待目标", [agentStage("阶段1", 0)]);
    const d = await createTaskWithStages(f, "可分发任务", [agentStage("分发", 0, { allowAgentDispatch: true })]);
    const aHeaders = headersFor(a.taskId, a.runId);
    const aStages = f.desk.store.workflow.listTaskStages(a.taskId);

    // 1. update_comment_status
    const comment = await callMcp(f.desk, f.adminToken, "add_comment", {
      taskId: a.taskId,
      body: "待确认问题",
      kind: "question",
    }, aHeaders);
    expect(comment.isError).toBe(false);
    const commentId = (comment.parsed.comment as { id: string }).id;
    const statusRes = await callMcp(f.desk, f.adminToken, "update_comment_status", {
      commentId,
      status: "addressed",
    }, aHeaders);
    expect(statusRes.isError).toBe(false);
    expect((statusRes.parsed.comment as { status: string }).status).toBe("addressed");

    // 2. Expected-run anchored tools reject null / blank / omitted expectedRunId when taskId is omitted
    for (const [tool, extra] of [
      ["patch_task_workflow", { ops: [{ op: "update_stage", stageId: aStages[1]!.id, name: "新名" }], reason: "改名", expectedStageId: a.stageId }],
      ["reject_stage", { stageId: a.stageId, reason: "打回" }],
      ["wait_for_task_events", { conditions: [{ targetTaskId: b.taskId, eventType: "task.done" }] }],
      ["dispatch_task", { action: "complete", reason: "完结", summary: "直接完成" }],
    ] as Array<[string, Record<string, unknown>]>) {
      for (const badExpected of [undefined, null, "", "   ", 123]) {
        const payload = badExpected === undefined ? extra : { ...extra, expectedRunId: badExpected };
        const res = await callMcp(
          f.desk,
          f.adminToken,
          tool,
          payload,
          tool === "dispatch_task" ? headersFor(d.taskId, d.runId) : aHeaders,
        );
        expect(res.isError, `${tool} expectedRunId=${JSON.stringify(badExpected)}`).toBe(true);
        expect(res.parsed, `${tool} expectedRunId=${JSON.stringify(badExpected)}`).toMatchObject({ status: 400, code: "bad_field" });
        expect(String(res.parsed.message)).toContain("Pass taskId explicitly.");
      }
    }

    // 3. patch_task_workflow succeeds with non-empty expectedRunId
    const patched = await callMcp(f.desk, f.adminToken, "patch_task_workflow", {
      ops: [{ op: "update_stage", stageId: aStages[1]!.id, fields: { name: "阶段2-已改" } }],
      reason: "测试回退",
      expectedStageId: a.stageId,
      expectedRunId: a.runId,
    }, aHeaders);
    expect(patched.isError).toBe(false);

    // 4. reject_stage succeeds with non-empty expectedRunId
    const rejected = await callMcp(f.desk, f.adminToken, "reject_stage", {
      stageId: a.stageId,
      reason: "重跑本阶段",
      expectedRunId: a.runId,
    }, aHeaders);
    expect(rejected.isError).toBe(false);
    const rerunId = f.desk.store.tasks.getTask(a.taskId)!.current_run_id!;
    expect(rerunId).not.toBe(a.runId);

    // 5. wait_for_task_events succeeds with non-empty expectedRunId
    const waitRes = await callMcp(f.desk, f.adminToken, "wait_for_task_events", {
      expectedRunId: rerunId,
      reason: "等目标任务",
      conditions: [{ targetTaskId: b.taskId, eventType: "task.done" }],
    }, headersFor(a.taskId, rerunId));
    expect(waitRes.isError).toBe(false);

    // 6. dispatch_task succeeds with non-empty expectedRunId
    const dispatched = await callMcp(f.desk, f.adminToken, "dispatch_task", {
      expectedRunId: d.runId,
      action: "complete",
      reason: "直接答复",
      summary: "已完成",
    }, headersFor(d.taskId, d.runId));
    expect(dispatched.isError).toBe(false);
  });

  it("normalizes confirmed reuse runs for deliver_stage/submit_review_brief and blocks stale sessions with 409", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "复用交付", [
      agentStage("实现", 0),
      agentStage("审查", 1),
    ]);
    bindAgent(f, a.runId, "paseo_reused_agent");

    // Confirmed same-session reuse run_2 on the same logical stage
    insertSyntheticRun(f, {
      id: "run_reused_stage1",
      taskId: a.taskId,
      stageId: a.stageId,
      attempt: 2,
      status: "running",
      agentId: "paseo_reused_agent",
      startedAt: "2026-12-26T01:05:00.000Z",
    });
    f.desk.store.tasks.updateTask(a.taskId, {
      current_run_id: "run_reused_stage1",
      updated_at: "2026-12-26T01:05:00.000Z",
    });

    const staleHeaders = headersFor(a.taskId, a.runId);

    // Explicit null / blank / non-string stageRunId rejected with 400 bad_field
    for (const badRun of [null, "", "   ", 42]) {
      const delBad = await callMcp(f.desk, f.adminToken, "deliver_stage", { summary: "x", stageRunId: badRun }, staleHeaders);
      expect(delBad.isError).toBe(true);
      expect(delBad.parsed).toMatchObject({ status: 400, code: "bad_field" });

      const brfBad = await callMcp(f.desk, f.adminToken, "submit_review_brief", {
        stageRunId: badRun,
        bottomLine: "待审",
        sections: [{ heading: "节", body: "内容" }],
        approvalEffect: "continue_stage",
      }, staleHeaders);
      expect(brfBad.isError).toBe(true);
      expect(brfBad.parsed).toMatchObject({ status: 400, code: "bad_field" });
    }

    // submit_review_brief normalizes run_1 -> run_reused_stage1
    const briefOk = await callMcp(f.desk, f.adminToken, "submit_review_brief", {
      bottomLine: "待确认",
      sections: [{ heading: "方案", body: "详情" }],
      approvalEffect: "continue_stage",
    }, staleHeaders);
    expect(briefOk.isError).toBe(false);
    expect((briefOk.parsed.brief as { activeRunId: string }).activeRunId).toBe("run_reused_stage1");

    // Approve brief so deliver_stage can proceed
    const briefId = (briefOk.parsed.brief as { id: string }).id;
    const decide = await human(f.desk, f.auth, "POST", `/api/tasks/${a.taskId}/briefs/${briefId}/decide`, {
      action: "approve",
      expectedStageId: a.stageId,
      expectedRunId: "run_reused_stage1",
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [],
    });
    expect(decide.status).toBe(200);

    // deliver_stage normalizes run_1 -> run_reused_stage1 and advances to stage 2
    const delivered = await callMcp(f.desk, f.adminToken, "deliver_stage", { summary: "完成阶段1" }, staleHeaders);
    expect(delivered.isError).toBe(false);
    const afterStage1 = f.desk.store.tasks.getTask(a.taskId)!;
    expect(afterStage1.current_stage_id).not.toBe(a.stageId);
    const stage2RunId = afterStage1.current_run_id!;

    // Old stage-1 headers MUST return 409 for BOTH deliver_stage and submit_review_brief (zero mutation)
    const staleDeliver = await callMcp(f.desk, f.adminToken, "deliver_stage", { summary: "误交付阶段2" }, staleHeaders);
    expect(staleDeliver.isError).toBe(true);
    expect(staleDeliver.parsed).toMatchObject({ status: 409, code: "not_current" });

    const staleBrief = await callMcp(f.desk, f.adminToken, "submit_review_brief", {
      bottomLine: "误暂停阶段2",
      sections: [{ heading: "方案", body: "详情" }],
      approvalEffect: "continue_stage",
    }, staleHeaders);
    expect(staleBrief.isError).toBe(true);
    expect(staleBrief.parsed).toMatchObject({ status: 409, code: "not_current" });

    expect(f.desk.store.tasks.getTask(a.taskId)!.current_run_id).toBe(stage2RunId);

    // When current_run_id is null (paused / no open run), stale headers MUST return 409 not_current
    f.desk.store.tasks.updateTask(a.taskId, {
      current_run_id: null,
      updated_at: "2026-12-26T01:10:00.000Z",
    });
    const pausedDeliver = await callMcp(f.desk, f.adminToken, "deliver_stage", { summary: "无当前运行误交付" }, staleHeaders);
    expect(pausedDeliver.isError).toBe(true);
    expect(pausedDeliver.parsed).toMatchObject({ status: 409, code: "not_current" });
  });

  it("rejects omitted taskId on explicit-only tools under stage headers and leaves global filters unfiltered", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "任务A", [agentStage("阶段1", 0)]);
    const b = await createTaskWithStages(f, "任务B", [agentStage("阶段1", 0)]);
    const aHeaders = headersFor(a.taskId, a.runId);
    const beforeComments = f.desk.store.collaboration.listComments(a.taskId).length;
    const beforeArtifacts = f.desk.store.collaboration.listArtifacts(a.taskId).length;

    for (const tool of FORBIDDEN_ATTRIBUTION_TOOLS) {
      const args = tool === "add_comment" ? { body: "漏传taskId" } : { kind: "note", title: "漏传taskId" };
      const res = await callMcp(f.desk, f.adminToken, tool, args, aHeaders);
      expect(res.isError, tool).toBe(true);
      expect(res.parsed, tool).toMatchObject({ status: 400, code: "bad_field" });
      expect(String(res.parsed.message)).toContain("even in a stage context");
      expect(String(res.parsed.message)).toContain("Pass taskId explicitly");
      expect(String(res.parsed.message)).toContain("stageRunId: null");
    }

    for (const tool of FORBIDDEN_OTHER_TOOLS) {
      const res = await callMcp(f.desk, f.adminToken, tool, {}, aHeaders);
      expect(res.isError, tool).toBe(true);
      expect(res.parsed, tool).toMatchObject({ status: 400, code: "bad_field" });
      expect(String(res.parsed.message)).toBe(`taskId cannot be omitted for ${tool}. Pass taskId explicitly.`);
    }

    expect(f.desk.store.collaboration.listComments(a.taskId)).toHaveLength(beforeComments);
    expect(f.desk.store.collaboration.listArtifacts(a.taskId)).toHaveLength(beforeArtifacts);

    // Global optional filter tools continue returning across ALL tasks
    for (const filter of [{}, { taskId: null }, { taskId: " " }]) {
      const events = await callMcp(f.desk, f.adminToken, "list_task_events", { limit: 100, ...filter }, aHeaders);
      expect(events.isError).toBe(false);
      expect((events.parsed.events as Array<{ taskId: string }>).map((item) => item.taskId)).toEqual(
        expect.arrayContaining([a.taskId, b.taskId]),
      );
    }
    const scoped = await callMcp(f.desk, f.adminToken, "list_task_events", { limit: 100, taskId: b.taskId }, aHeaders);
    expect(scoped.isError).toBe(false);
    expect(new Set((scoped.parsed.events as Array<{ taskId: string }>).map((item) => item.taskId))).toEqual(new Set([b.taskId]));

    const switchEvents = await callMcp(f.desk, f.adminToken, "list_model_switch_events", {}, aHeaders);
    expect(switchEvents.isError).toBe(false);
  });

  it("enforces explicit precedence, malformed/conflicting headers, non-object args, auth order, and run-token invariants", async () => {
    const f = await createFixture();
    const a = await createTaskWithStages(f, "任务A", [agentStage("阶段1", 0)]);
    const b = await createTaskWithStages(f, "任务B", [agentStage("阶段1", 0)]);
    const aHeaders = headersFor(a.taskId, a.runId);

    // 1. Explicit other taskId wins and preserves cross-task attribution guard
    const otherCtx = await callMcp(f.desk, f.adminToken, "get_task_context", { taskId: b.taskId, mode: "stage" }, aHeaders);
    expect(otherCtx.isError).toBe(false);
    expect((otherCtx.parsed.task as { id: string }).id).toBe(b.taskId);

    const crossComment = await callMcp(f.desk, f.adminToken, "add_comment", { taskId: b.taskId, body: "跨单" }, aHeaders);
    expect(crossComment.isError).toBe(true);
    expect(crossComment.parsed).toMatchObject({ status: 400, code: "bad_field" });
    expect(String(crossComment.parsed.message)).toContain("stageRunId");

    // 2. Explicit empty / whitespace / null / non-string taskId never falls back
    for (const badTaskId of ["", "   ", null, 123]) {
      const res = await callMcp(f.desk, f.adminToken, "get_task_context", { taskId: badTaskId }, aHeaders);
      expect(res.isError, JSON.stringify(badTaskId)).toBe(true);
      expect(res.parsed).toMatchObject({ status: 400, code: "bad_field" });
    }

    // 3. Incomplete, blank, >80 char, foreign, source*-only, and conflicting contexts -> 400
    for (const [args, headers, expectedMessage] of [
      [{}, {}, "taskId cannot be empty."],
      [{ sourceTaskId: a.taskId, sourceStageRunId: a.runId }, {}, "taskId cannot be empty."],
      [{}, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId }, "Stage context is invalid"],
      [{}, { [FOLIO_CONTEXT_RUN_HEADER]: a.runId }, "Stage context is invalid"],
      [{}, { [FOLIO_CONTEXT_TASK_HEADER]: "   ", [FOLIO_CONTEXT_RUN_HEADER]: a.runId }, "Stage context is invalid"],
      [{}, { [FOLIO_CONTEXT_TASK_HEADER]: "x".repeat(81), [FOLIO_CONTEXT_RUN_HEADER]: a.runId }, "Stage context is invalid"],
      [{}, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId, [FOLIO_CONTEXT_RUN_HEADER]: b.runId }, "Stage context is invalid"],
      [{}, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId, [FOLIO_CONTEXT_RUN_HEADER]: "run_missing" }, "Stage context is invalid"],
      [{ sourceTaskId: b.taskId, sourceStageRunId: b.runId }, aHeaders, "Stage context is invalid"],
      [{ sourceTaskId: a.taskId }, aHeaders, "Stage context is invalid"],
    ] as Array<[Record<string, unknown>, Record<string, string>, string]>) {
      const res = await callMcp(f.desk, f.adminToken, "get_task_context", args, headers);
      expect(res.isError, JSON.stringify({ args, headers })).toBe(true);
      expect(res.parsed).toMatchObject({ status: 400, code: "bad_field" });
      expect(String(res.parsed.message)).toContain(expectedMessage);
    }

    // 4. Non-object params.arguments rejected with 400 bad_field (not silently coerced to {})
    for (const badArgs of [null, [], "str", 42, true]) {
      const res = await callMcp(f.desk, f.adminToken, "get_task_context", badArgs, aHeaders);
      expect(res.isError, JSON.stringify(badArgs)).toBe(true);
      expect(res.parsed).toMatchObject({ status: 400, code: "bad_field" });
    }

    // 5. Auth runs before context parsing (readonly calling deliver_stage gets 403 even with invalid headers)
    const denied = await callMcp(f.desk, f.readonlyToken, "deliver_stage", {}, { [FOLIO_CONTEXT_TASK_HEADER]: a.taskId });
    expect(denied.isError).toBe(true);
    expect(denied.parsed).toMatchObject({ status: 403 });

    // 6. folio_run_ ignores context headers and works unchanged
    const runToken = bindRunToken(f.desk.store, a.runId);
    const runCtx = await callMcp(f.desk, runToken, "get_task_context", { mode: "stage" }, headersFor(b.taskId, b.runId));
    expect(runCtx.isError).toBe(false);
    expect((runCtx.parsed.task as { id: string }).id).toBe(a.taskId);

    // 7. tools/list keeps required: taskId for desk_ and mentions paired headers only for the 16 allowlisted tools
    const listed = await rawMcp(f.desk, f.adminToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools = listed.rpc.result?.tools ?? [];
    for (const name of [...READ_ONLY_ALLOWLIST, ...STRONG_ANCHOR_ALLOWLIST]) {
      const tool = tools.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      if (name === "get_dispatch_context") {
        expect(tool?.inputSchema.required ?? [], name).not.toContain("taskId");
      } else {
        expect(tool?.inputSchema.required ?? [], name).toContain("taskId");
      }
      expect(tool?.inputSchema.properties?.taskId?.description ?? "", name).toContain("x-folio-task-id");
    }
    for (const name of [...FORBIDDEN_ATTRIBUTION_TOOLS, ...FORBIDDEN_OTHER_TOOLS]) {
      const tool = tools.find((item) => item.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool?.inputSchema.required ?? [], name).toContain("taskId");
      expect(tool?.inputSchema.properties?.taskId?.description ?? "", name).not.toContain("x-folio-task-id");
    }
  });
});
