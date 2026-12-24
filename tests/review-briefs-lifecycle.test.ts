import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewBriefDetailDto } from "@shared/dto/review-brief.js";
import type { InboxItemDto } from "@shared/dto/inbox.js";
import { FolioStore } from "../server/store/index.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function humanJson(
  desk: OpenedFolio,
  auth: { cookie: string; csrf: string },
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentJson(
  desk: OpenedFolio,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown>) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown };
  expect(body.error).toBeUndefined();
  return {
    isError: Boolean(body.result?.isError),
    payload: JSON.parse(body.result!.content![0]!.text) as Record<string, unknown>,
  };
}

async function setupEnv(stages: Array<Record<string, unknown>>) {
  const session = new FakeSession();
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  const projRes = await humanJson(desk, auth, "POST", "/api/projects", {
    name: "Briefs",
    defaultConnectionId: connectionId,
    defaultCwd: "/repo",
  });
  expect(projRes.status).toBe(201);
  const { project } = await projRes.json() as { project: { id: string } };
  const tplRes = await humanJson(desk, auth, "POST", "/api/templates", {
    name: "Two Stage",
    catalogConnectionId: connectionId,
    stages,
  });
  expect(tplRes.status).toBe(201);
  const { template } = await tplRes.json() as { template: { id: string } };
  const tokRes = await humanJson(desk, auth, "POST", "/api/tokens", { name: "Plugin Admin" });
  expect(tokRes.status).toBe(201);
  const { secret: adminToken } = await tokRes.json() as { secret: string };

  const createAndStart = async (title: string) => {
    const tRes = await humanJson(desk, auth, "POST", "/api/tasks", {
      title,
      projectId: project.id,
      templateId: template.id,
    });
    expect(tRes.status).toBe(201);
    const { task } = await tRes.json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    const created = session.creates.at(-1)!;
    const runToken = created.options.env?.FOLIO_TOKEN ?? "";
    expect(runToken).toMatch(/^folio_run_/);
    return { taskId: task.id, runToken, created };
  };

  return { desk, auth, session, connectionId, projectId: project.id, templateId: template.id, adminToken, createAndStart };
}

function sampleBriefBody(overrides: Record<string, unknown> = {}) {
  return {
    kind: "decision",
    title: "Architecture decision brief",
    bottomLine: "Adopt dual-mode review brief approval with strict gating.",
    approvalEffect: "complete_stage",
    sections: [
      { id: "arch", heading: "Architecture", body: "Normalized five tables with atomic decide.", summary: "Schema overview" },
      { id: "risk", heading: "Risks", body: "Concurrency and stale revision checks.", collapsedByDefault: true },
    ],
    decisions: [
      {
        id: "d1",
        prompt: "Approval workflow mode",
        context: "Choose between dual-mode and advance-only.",
        options: [
          { id: "opt_a", label: "Dual mode", description: "Support advance and continue", recommended: true, pros: ["Flexible"], cons: ["More states"] },
          { id: "opt_b", label: "Advance only", pros: ["Simpler"], cons: ["No mid-stage pause"] },
        ],
      },
    ],
    ...overrides,
  };
}

describe("review briefs lifecycle (AC-1, AC-2, AC-3)", () => {
  it("runs idempotent migration with clean foreign_key_check, enforces 128 KiB/counts/redaction, and preserves v1/v2 history", async () => {
    const env = await setupEnv([
      { name: "Setup", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true, allowAgentSubmitSetupProposal: true },
      { name: "Impl", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
    ]);
    const dbFile = path.join(env.desk.root, "desk.sqlite");
    const reopened = new FolioStore(dbFile);
    expect(reopened.db.pragma("foreign_key_check")).toEqual([]);
    reopened.close();

    const { taskId, runToken } = await env.createAndStart("Size and redaction test");

    // Exceeds 128 KiB serialized limit -> 400 brief_too_large
    const hugeSections = Array.from({ length: 8 }, (_, idx) => ({
      heading: `Section ${idx + 1}`,
      body: "x".repeat(18000),
    }));
    const tooLarge = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      bottomLine: "Too large brief",
      approvalEffect: "complete_stage",
      sections: hugeSections,
    });
    expect(tooLarge.status).toBe(400);
    expect(((await tooLarge.json()) as { error: { code: string } }).error.code).toBe("brief_too_large");

    // >20 sections -> 400 bad_field
    const tooManySections = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      bottomLine: "Too many sections",
      approvalEffect: "complete_stage",
      sections: Array.from({ length: 21 }, (_, idx) => ({ heading: `S${idx}`, body: "ok" })),
    });
    expect(tooManySections.status).toBe(400);

    // >10 decisions -> 400 bad_field
    const tooManyDecisions = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      bottomLine: "Too many decisions",
      approvalEffect: "complete_stage",
      sections: [{ heading: "S1", body: "ok" }],
      decisions: Array.from({ length: 11 }, (_, idx) => ({
        prompt: `D${idx}`,
        options: [{ label: "A" }, { label: "B" }],
      })),
    });
    expect(tooManyDecisions.status).toBe(400);

    // >8 options -> 400 bad_field
    const tooManyOptions = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, {
      bottomLine: "Too many options",
      approvalEffect: "complete_stage",
      sections: [{ heading: "S1", body: "ok" }],
      decisions: [{ prompt: "D1", options: Array.from({ length: 9 }, (_, idx) => ({ label: `O${idx}` })) }],
    });
    expect(tooManyOptions.status).toBe(400);

    // Sensitive stage redacts secrets built at runtime
    const runtimeSecret = ["folio", "run", "RuntimeSecretValue99887766"].join("_");
    const submitted = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, sampleBriefBody({
      bottomLine: `Conclusion with ${runtimeSecret}`,
      approvalEffect: "continue_stage",
      sections: [{ id: "s1", heading: "Sec", body: `Body containing ${runtimeSecret}` }],
    }));
    expect(submitted.status).toBe(201);
    const { brief: v1 } = await submitted.json() as { brief: ReviewBriefDetailDto };
    expect(v1.rev).toBe(1);
    expect(v1.revision.bottomLine).not.toContain(runtimeSecret);
    expect(v1.revision.sections[0]!.body).not.toContain(runtimeSecret);

    // Approve v1 (continue_stage), then submit v2 on same stage: v1 choices remain intact
    const taskBefore = env.desk.store.tasks.getTask(taskId)!;
    const approveV1 = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${v1.id}/decide`, {
      action: "approve",
      expectedStageId: taskBefore.current_stage_id,
      expectedRunId: taskBefore.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "k-approve-v1",
      choices: [{ decisionId: "d1", optionId: "opt_a", note: "Keep v1 note" }],
    });
    expect(approveV1.status).toBe(200);

    const submitV2 = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, sampleBriefBody({
      title: "Architecture v2",
      approvalEffect: "complete_stage",
      changeSummary: "Second pass",
    }));
    expect(submitV2.status).toBe(201);
    const { brief: v2 } = await submitV2.json() as { brief: ReviewBriefDetailDto };
    expect(v2.id).toBe(v1.id);
    expect(v2.rev).toBe(2);

    // Re-read historical v1: choices and outcome stay untouched
    const histRes = await humanJson(env.desk, env.auth, "GET", `/api/tasks/${taskId}/briefs/${v1.id}?rev=1`);
    expect(histRes.status).toBe(200);
    const { brief: histV1 } = await histRes.json() as { brief: ReviewBriefDetailDto };
    expect(histV1.revision.outcome).toBe("approved");
    expect(histV1.revision.choices).toEqual([expect.objectContaining({ decisionId: "d1", optionId: "opt_a", note: "Keep v1 note" })]);
  });

  it("holds stage undelivered, never unlocks blocks early, enforces all bypass gates, and supports complete_stage & continue_stage", async () => {
    const env = await setupEnv([
      { name: "Design", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true, allowAgentEditFutureStages: true, allowAgentSubmitSetupProposal: true },
      { name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
    ]);
    const { taskId: upstreamId, runToken, created } = await env.createAndStart("Upstream with brief");
    const preapproved = ((created.options.toolPolicy as { preapproved?: Array<{ tool?: string }> } | undefined)?.preapproved ?? []).map((item) => item.tool);
    expect(preapproved).toEqual(expect.arrayContaining(["submit_review_brief", "get_review_brief"]));

    const upstreamStages = env.desk.store.workflow.listTaskStages(upstreamId);
    const stage0 = upstreamStages[0]!;
    const stage1 = upstreamStages[1]!;

    // Create downstream task blocked by upstream stage0 delivery
    const downRes = await humanJson(env.desk, env.auth, "POST", "/api/tasks", {
      title: "Downstream task",
      projectId: env.projectId,
      templateId: env.templateId,
    });
    const { task: downTask } = await downRes.json() as { task: { id: string } };
    bindTaskSnapshot(env.desk.store, downTask.id, env.templateId);
    expect((await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/links`, {
      targetTaskId: downTask.id,
      relation: "blocks",
      unlockStageId: stage0.id,
    })).status).toBe(201);
    expect((await humanJson(env.desk, env.auth, "POST", `/api/tasks/${downTask.id}/start`, {})).status).toBe(200);
    expect(env.desk.store.tasks.getTask(downTask.id)?.workflow_state).toBe("waiting_dependencies");

    // Submit pending review brief via MCP
    const mcpSubmit = await mcpCall(env.desk, runToken, "submit_review_brief", sampleBriefBody({
      approvalEffect: "complete_stage",
    }));
    expect(mcpSubmit.isError).toBe(false);
    const brief = mcpSubmit.payload.brief as ReviewBriefDetailDto;
    expect(brief.status).toBe("pending_review");
    expect(String(mcpSubmit.payload.guidance)).toContain("Stop this turn immediately");

    // Stage MUST NOT be delivered, run token still valid, downstream STILL waiting_dependencies
    expect(env.desk.store.workflow.getTaskStage(stage0.id)?.status).toBe("active");
    expect(env.desk.store.tasks.getTask(downTask.id)?.workflow_state).toBe("waiting_dependencies");
    const eventsBefore = env.desk.store.workflow.listTaskEvents({ taskId: upstreamId, afterSeq: 0, limit: 100 });
    expect(eventsBefore.events.some((e) => e.type === "stage.delivered")).toBe(false);

    // Inbox includes task with reason awaiting_review and briefSummary
    const inboxRes = await humanJson(env.desk, env.auth, "GET", "/api/inbox");
    const { items } = await inboxRes.json() as { items: InboxItemDto[] };
    const inboxRow = items.find((item) => item.taskId === upstreamId);
    expect(inboxRow?.reason).toBe("awaiting_review");
    expect(inboxRow?.briefSummary?.id).toBe(brief.id);
    expect(inboxRow?.briefSummary?.bottomLine).toContain("dual-mode");
    expect(inboxRow?.currentStageId).toBe(stage0.id);

    // Bypass gates: deliver_stage, approve_stage, accept, submit_setup_proposal, patch_task_workflow(current) -> 409 review_brief_pending
    const deliverBlocked = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${upstreamId}/deliver`, { summary: "skip" });
    expect(deliverBlocked.status).toBe(409);
    expect(((await deliverBlocked.json()) as { error: { code: string } }).error.code).toBe("review_brief_pending");

    const curRunId = env.desk.store.tasks.getTask(upstreamId)!.current_run_id!;
    const approveBlocked = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/stages/${stage0.id}/approve`, {
      summary: "bypass",
      expectedRunId: curRunId,
    });
    expect(approveBlocked.status).toBe(409);
    expect(((await approveBlocked.json()) as { error: { code: string } }).error.code).toBe("review_brief_pending");

    const acceptBlocked = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/accept`, { expectedRunId: curRunId });
    expect(acceptBlocked.status).toBe(409);
    expect(((await acceptBlocked.json()) as { error: { code: string } }).error.code).toBe("review_brief_pending");

    const setupBlocked = await agentJson(env.desk, runToken, "POST", `/api/agent/v1/tasks/${upstreamId}/setup-proposal`, {
      templates: [{ key: "t1", name: "T1", stages: [{ name: "S1", kind: "human_only" }] }],
    });
    expect(setupBlocked.status).toBe(409);
    expect(((await setupBlocked.json()) as { error: { code: string } }).error.code).toBe("review_brief_pending");

    const patchBlocked = await agentJson(env.desk, env.adminToken, "POST", `/api/agent/v1/tasks/${upstreamId}/workflow/patch`, {
      expectedStageId: stage0.id,
      expectedRunId: curRunId,
      reason: "mutate current",
      ops: [{ op: "update_stage", stageId: stage0.id, fields: { name: "Renamed" } }],
    });
    expect(patchBlocked.status).toBe(409);
    expect(((await patchBlocked.json()) as { error: { code: string } }).error.code).toBe("review_brief_pending");

    // Incomplete decisions -> 400 decisions_incomplete
    const incomplete = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stage0.id,
      expectedRunId: curRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [],
    });
    expect(incomplete.status).toBe(400);
    expect(((await incomplete.json()) as { error: { code: string } }).error.code).toBe("decisions_incomplete");

    // Approve complete_stage -> advances to stage1 AND unlocks downstream task
    const approved = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stage0.id,
      expectedRunId: curRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "k-approve-stage0",
      choices: [{ decisionId: "d1", optionId: "opt_a", note: "Ship dual mode" }],
    });
    expect(approved.status).toBe(200);
    expect(env.desk.store.workflow.getTaskStage(stage0.id)?.status).toBe("delivered");
    expect(env.desk.store.tasks.getTask(upstreamId)?.current_stage_id).toBe(stage1.id);

    // Wait briefly for async dependent wake
    await new Promise((r) => setTimeout(r, 50));
    expect(env.desk.store.tasks.getTask(downTask.id)?.workflow_state).not.toBe("waiting_dependencies");

    // Idempotent replay with same key & payload returns 200 without duplicating state
    const replayed = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stage0.id,
      expectedRunId: curRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "k-approve-stage0",
      choices: [{ decisionId: "d1", optionId: "opt_a", note: "Ship dual mode" }],
    });
    expect(replayed.status).toBe(200);

    // Same key with different payload -> 409 idempotency_conflict
    const conflict = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${upstreamId}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stage0.id,
      expectedRunId: curRunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "k-approve-stage0",
      choices: [{ decisionId: "d1", optionId: "opt_b", note: "Different" }],
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe("idempotency_conflict");

    // Stage 1: deliver_stage.brief rejects decisions/approvalEffect, accepts informational brief
    const stage1Created = env.session.creates.find((item) => item.options.env?.FOLIO_TASK_ID === upstreamId && item.options.env?.FOLIO_STAGE_RUN_ID !== curRunId)!;
    const stage1Token = stage1Created.options.env!.FOLIO_TOKEN!;
    const badInfo = await agentJson(env.desk, stage1Token, "POST", `/api/agent/v1/tasks/${upstreamId}/deliver`, {
      summary: "done",
      brief: sampleBriefBody(),
    });
    expect(badInfo.status).toBe(400);

    const okInfo = await agentJson(env.desk, stage1Token, "POST", `/api/agent/v1/tasks/${upstreamId}/deliver`, {
      summary: "Final build delivered",
      brief: {
        kind: "handoff",
        bottomLine: "Implementation verified and ready.",
        sections: [{ heading: "Summary", body: "All tests pass." }],
      },
    });
    expect(okInfo.status).toBe(200);
    expect(env.desk.store.tasks.getTask(upstreamId)?.status).toBe("done");
    expect(env.desk.store.tasks.getTask(upstreamId)?.workflow_state).toBe("completed");
  });

  it("handles reject with annotations, revision_required gate, v2 resolution, earlier-stage supersede, ask receipts, and continue_stage wakeup", async () => {
    const env = await setupEnv([
      { name: "Stage 0", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
      { name: "Stage 1", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true },
    ]);
    const { taskId, runToken: s0Token } = await env.createAndStart("Multi-round brief");
    const stages = env.desk.store.workflow.listTaskStages(taskId);
    const stage0 = stages[0]!;
    const stage1 = stages[1]!;

    // Stage 0 submits continue_stage brief -> ask (dispatched) -> approve continue_stage (dispatched) -> deliver_stage
    const s0BriefRes = await agentJson(env.desk, s0Token, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, sampleBriefBody({
      approvalEffect: "continue_stage",
    }));
    expect(s0BriefRes.status).toBe(201);
    const { brief: s0Brief } = await s0BriefRes.json() as { brief: ReviewBriefDetailDto };
    const s0RunId = env.desk.store.tasks.getTask(taskId)!.current_run_id!;

    // Ask while pending_review: does NOT change status or auto_reject_count, dispatches targeted reminder
    const askRes = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s0Brief.id}/decide`, {
      action: "ask",
      expectedStageId: stage0.id,
      expectedRunId: s0RunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      annotations: [{ anchorType: "section", sectionId: "arch", body: "Clarify index?" }],
      note: "Quick question",
      notifyCurrentRun: true,
    });
    expect(askRes.status).toBe(200);
    const askBody = await askRes.json() as { brief: ReviewBriefDetailDto; notification?: { status: string }; createdAnnotations: Array<{ shortId: string; id: string }> };
    expect(askBody.brief.status).toBe("pending_review");
    expect(askBody.notification?.status).toBe("dispatched");
    expect(askBody.createdAnnotations[0]?.shortId).toBe("a1");
    expect(env.desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(0);
    // Sent prompt must NOT contain sensitive annotation body
    const sentAsk = env.session.sends.at(-1)!;
    const s0AgentId = env.desk.store.runs.getStageRun(s0RunId)!.paseo_agent_id!;
    expect(sentAsk.id).toBe(s0AgentId);
    expect(sentAsk.text).not.toContain("Clarify index?");
    expect(sentAsk.text).not.toContain("Quick question");

    // Approve continue_stage: lifts gate, keeps stage open, dispatches wakeup
    const contRes = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s0Brief.id}/decide`, {
      action: "approve",
      expectedStageId: stage0.id,
      expectedRunId: s0RunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "opt_a" }],
    });
    expect(contRes.status).toBe(200);
    const contBody = await contRes.json() as { brief: ReviewBriefDetailDto; continuation?: { status: string } };
    expect(contBody.brief.status).toBe("approved");
    expect(contBody.continuation?.status).toBe("dispatched");
    expect(env.desk.store.workflow.getTaskStage(stage0.id)?.status).toBe("active");

    // Stage 0 can now deliver normally to reach Stage 1
    expect((await agentJson(env.desk, s0Token, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "Stage 0 complete" })).status).toBe(200);
    expect(env.desk.store.tasks.getTask(taskId)?.current_stage_id).toBe(stage1.id);

    // Stage 1 submits v1 brief -> rejected same-stage with 2 annotations (a1, a2)
    const s1Created = env.session.creates.at(-1)!;
    const s1Token = s1Created.options.env!.FOLIO_TOKEN!;
    const s1Run1 = env.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const s1Submit = await agentJson(env.desk, s1Token, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, sampleBriefBody({
      approvalEffect: "complete_stage",
    }));
    expect(s1Submit.status).toBe(201);
    const { brief: s1BriefV1 } = await s1Submit.json() as { brief: ReviewBriefDetailDto };

    const rejectRes = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s1BriefV1.id}/decide`, {
      action: "reject",
      expectedStageId: stage1.id,
      expectedRunId: s1Run1,
      expectedRev: 1,
      expectedStatus: "pending_review",
      annotations: [
        { anchorType: "section", sectionId: "arch", body: "Fix table index" },
        { anchorType: "excerpt", sectionId: "risk", quote: "stale revision checks", body: "Add conflict test" },
      ],
      note: "Please address both items",
    });
    expect(rejectRes.status).toBe(200);
    const rejectBody = await rejectRes.json() as { brief: ReviewBriefDetailDto; createdAnnotations: Array<{ shortId: string; id: string }> };
    expect(rejectBody.brief.status).toBe("revision_requested");
    expect(rejectBody.createdAnnotations.map((a) => a.shortId)).toEqual(["a1", "a2"]);
    expect(env.desk.store.tasks.getTask(taskId)?.auto_reject_count).toBe(1);

    // Stage 1 reran -> plain deliver_stage MUST fail with 409 review_brief_revision_required
    const s1RerunCreated = env.session.creates.at(-1)!;
    const s1RerunToken = s1RerunCreated.options.env!.FOLIO_TOKEN!;
    const skipDeliver = await agentJson(env.desk, s1RerunToken, "POST", `/api/agent/v1/tasks/${taskId}/deliver`, { summary: "skip v2" });
    expect(skipDeliver.status).toBe(409);
    expect(((await skipDeliver.json()) as { error: { code: string } }).error.code).toBe("review_brief_revision_required");

    // Submit v2 addressing a1 only
    const v2Res = await agentJson(env.desk, s1RerunToken, "POST", `/api/agent/v1/tasks/${taskId}/briefs`, sampleBriefBody({
      approvalEffect: "complete_stage",
      changeSummary: "Resolved a1",
      addressedAnnotationIds: ["a1"],
    }));
    expect(v2Res.status).toBe(201);
    const { brief: s1BriefV2 } = await v2Res.json() as { brief: ReviewBriefDetailDto };
    expect(s1BriefV2.rev).toBe(2);
    expect(s1BriefV2.annotations.find((a) => a.shortId === "a1")?.status).toBe("addressed");
    expect(s1BriefV2.annotations.find((a) => a.shortId === "a1")?.addressedInRev).toBe(2);
    expect(s1BriefV2.annotations.find((a) => a.shortId === "a2")?.status).toBe("open");

    // Manual reopen of a1 via PATCH annotations (even on historical rev 1)
    const a1Id = s1BriefV2.annotations.find((a) => a.shortId === "a1")!.id;
    const reopen = await humanJson(env.desk, env.auth, "PATCH", `/api/tasks/${taskId}/briefs/${s1BriefV2.id}/annotations/${a1Id}`, {
      status: "open",
    });
    expect(reopen.status).toBe(200);
    expect(((await reopen.json()) as { annotation: { status: string } }).annotation.status).toBe("open");

    // Stale rev (1 instead of 2) -> 409 stale_brief
    const s1Run2 = env.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const staleRev = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s1BriefV2.id}/decide`, {
      action: "approve",
      expectedStageId: stage1.id,
      expectedRunId: s1Run2,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "opt_a" }],
    });
    expect(staleRev.status).toBe(409);

    // Earlier-stage reject targeting Stage 0 supersedes Stage 1's brief without polluting Stage 0's approved brief
    const earlierReject = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s1BriefV2.id}/decide`, {
      action: "reject",
      expectedStageId: stage1.id,
      expectedRunId: s1Run2,
      expectedRev: 2,
      expectedStatus: "pending_review",
      targetStageId: stage0.id,
      note: "Revisit stage 0",
    });
    expect(earlierReject.status).toBe(200);
    expect(env.desk.store.reviewBriefs.getBrief(s1BriefV2.id)?.status).toBe("superseded");
    expect(env.desk.store.reviewBriefs.getBrief(s0Brief.id)?.status).toBe("approved");
    expect(env.desk.store.tasks.getTask(taskId)?.current_stage_id).toBe(stage0.id);

    // Ask on archived agent returns skipped(archived) receipt honestly
    const archivedAgent = env.session.agents.find((a) => a.id === s0AgentId)!;
    archivedAgent.archivedAt = new Date().toISOString();
    const s0Rerun = env.desk.store.tasks.getTask(taskId)!.current_run_id!;
    const askArchived = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s0Brief.id}/decide`, {
      action: "ask",
      expectedStageId: stage0.id,
      expectedRunId: s0Rerun,
      expectedRev: 1,
      expectedStatus: "approved",
      note: "Follow up on archived run",
      notifyCurrentRun: true,
    });
    expect(askArchived.status).toBe(200);
    const askArchivedBody = await askArchived.json() as { notification?: { status: string; reason?: string } };
    expect(askArchivedBody.notification).toMatchObject({ status: "skipped", reason: "archived" });

    // When host is offline without marking current run unreachable (e.g., idle awaiting_delivery), ask returns skipped(offline)
    archivedAgent.archivedAt = null;
    env.desk.store.runs.updateStageRun(s0Rerun, { status: "awaiting_delivery", updated_at: new Date().toISOString() });
    env.desk.bridge.unwatch(env.connectionId);
    const askOffline = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s0Brief.id}/decide`, {
      action: "ask",
      expectedStageId: stage0.id,
      expectedRunId: s0Rerun,
      expectedRev: 1,
      expectedStatus: "approved",
      note: "Follow up while offline",
      notifyCurrentRun: true,
    });
    expect(askOffline.status).toBe(200);
    expect(((await askOffline.json()) as { notification?: { status: string; reason?: string } }).notification).toMatchObject({
      status: "skipped",
      reason: "offline",
    });

    // When current run has paseo_unreachable_at, decide returns 409 paseo_unreachable
    env.desk.store.runs.updateStageRun(s0Rerun, {
      status: "running",
      paseo_unreachable_at: new Date().toISOString(),
      paseo_unreachable_reason: "offline",
      updated_at: new Date().toISOString(),
    });
    const askUnreachable = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/briefs/${s0Brief.id}/decide`, {
      action: "ask",
      expectedStageId: stage0.id,
      expectedRunId: s0Rerun,
      expectedRev: 1,
      expectedStatus: "approved",
      note: "Blocked while unreachable",
    });
    expect(askUnreachable.status).toBe(409);
    expect(((await askUnreachable.json()) as { error: { code: string } }).error.code).toBe("paseo_unreachable");
    env.desk.store.runs.updateStageRun(s0Rerun, { paseo_unreachable_at: null, paseo_unreachable_reason: null, updated_at: new Date().toISOString() });

    // Direct closeTask safely supersedes open review brief
    const closeRes = await humanJson(env.desk, env.auth, "POST", `/api/tasks/${taskId}/close`, {
      expectedRunId: s0Rerun,
      reason: "No longer needed",
    });
    expect(closeRes.status).toBe(200);
    expect(env.desk.store.tasks.getTask(taskId)?.status).toBe("closed");
  });
});
