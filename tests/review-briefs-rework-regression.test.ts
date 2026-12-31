import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewBriefDetailDto } from "../shared/dto/review-brief.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { SHARE_HEADER } from "@shared/share-link.js";
import {
  authed,
  bindTaskSnapshot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  fixturePassphrase,
  login,
} from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

async function boot(session: FakeSession) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-brief-rework-"));
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: root, FOLIO_BASE_URL: "http://folio.test" },
    { opener: () => session, serveClient: false },
  );
  opened.push({ root, close: () => desk.close() });
  return { desk, passphrase: fixturePassphrase(desk.store) };
}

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
  return {
    isError: Boolean(body.result?.isError),
    text: body.result?.content?.[0]?.text ?? "",
    payload: body.result?.isError ? null : JSON.parse(body.result!.content![0]!.text) as Record<string, unknown>,
  };
}

function briefBody(overrides: Record<string, unknown> = {}) {
  return {
    kind: "decision",
    title: "Rework verification brief",
    bottomLine: "Verify review brief gating, persistence, and resume semantics.",
    approvalEffect: "complete_stage",
    sections: [
      { id: "sec_a", heading: "Section A", body: "Body A" },
      { id: "sec_b", heading: "Section B", body: "Body B" },
    ],
    decisions: [
      {
        id: "dec_1",
        prompt: "Choose strategy",
        options: [
          { id: "opt_1", label: "Option 1", recommended: true, pros: ["Safe"], cons: ["None"] },
          { id: "opt_2", label: "Option 2", pros: ["Fast"], cons: ["Risk"] },
        ],
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

describe("review briefs rework regressions (B1-B4, I1-I3, I5)", () => {
  it("B1: persists ask-only note (pending & historical) readable via get_review_brief with zero leakage", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "AskProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "OneStage",
      catalogConnectionId: connectionId,
      stages: [{ name: "Plan", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: false }],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Ask persistence task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    const { task: peer } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Linked peer",
      projectId: project.id,
    })).json() as { task: { id: string } };
    await humanJson(desk, auth, "POST", `/api/tasks/${peer.id}/links`, { targetTaskId: task.id, relation: "relates_to" });

    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const runToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const currentTask = desk.store.tasks.getTask(task.id)!;

    const sub = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    expect(sub.status).toBe(201);
    const { brief } = await sub.json() as { brief: ReviewBriefDetailDto };

    const SECRET_ASK_NOTE = "ASK_ONLY_COLD_START_QUESTION_9173";
    const askRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "ask",
      expectedStageId: currentTask.current_stage_id,
      expectedRunId: currentTask.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: SECRET_ASK_NOTE,
      notifyCurrentRun: true,
    });
    expect(askRes.status).toBe(200);
    const askBody = await askRes.json() as { brief: ReviewBriefDetailDto; createdAnnotations: Array<{ body: string; submittedMode: string; shortId: string }> };
    expect(askBody.createdAnnotations).toHaveLength(1);
    expect(askBody.createdAnnotations[0]).toMatchObject({ body: SECRET_ASK_NOTE, submittedMode: "ask" });

    // Agent reads back via MCP get_review_brief and sees the persisted note + openAnnotationRefs in stage context
    const readBack = await mcpCall(desk, runToken, "get_review_brief", { briefId: brief.id });
    expect(readBack.isError).toBe(false);
    const readBrief = readBack.payload!.brief as ReviewBriefDetailDto;
    expect(readBrief.annotations.some((a) => a.body === SECRET_ASK_NOTE && a.submittedMode === "ask")).toBe(true);
    expect(readBrief.openAnnotationCount).toBe(1);

    const ctxRes = await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${task.id}/context?mode=stage`);
    const ctxJson = await ctxRes.json() as { reviewBrief?: { openAnnotationCount: number; openAnnotationRefs: string[] } };
    expect(ctxJson.reviewBrief?.openAnnotationCount).toBe(1);
    expect(ctxJson.reviewBrief?.openAnnotationRefs).toContain(askBody.createdAnnotations[0]!.shortId);

    // Zero leakage: Paseo reminder, /api/share, task_events, and get_linked_task must NOT contain SECRET_ASK_NOTE
    const sentPrompt = session.sends.at(-1)?.text ?? "";
    expect(sentPrompt).not.toContain(SECRET_ASK_NOTE);
    const shareRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/shares`, {
      preset: "1h",
      includeComments: true,
      includeWorkflow: true,
    });
    const { token: shareToken } = await shareRes.json() as { token: string };
    const shareView = await desk.app.request("http://localhost/api/share", { headers: { [SHARE_HEADER]: shareToken } });
    expect(await shareView.text()).not.toContain(SECRET_ASK_NOTE);
    const eventsText = JSON.stringify(desk.store.workflow.listTaskEvents({ taskId: task.id, afterSeq: 0, limit: 100 }));
    expect(eventsText).not.toContain(SECRET_ASK_NOTE);

    // Approve continue_stage, then submit historical follow-up ask with note-only -> also persisted
    const appRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: currentTask.current_stage_id,
      expectedRunId: currentTask.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    });
    expect(appRes.status).toBe(200);
    const HIST_ASK = "HISTORICAL_FOLLOWUP_NOTE_8821";
    const histAsk = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "ask",
      expectedStageId: currentTask.current_stage_id,
      expectedRunId: currentTask.current_run_id,
      expectedRev: 1,
      expectedStatus: "approved",
      note: HIST_ASK,
      notifyCurrentRun: false,
    });
    expect(histAsk.status).toBe(200);
    const readAfter = await mcpCall(desk, runToken, "get_review_brief", { briefId: brief.id });
    expect((readAfter.payload!.brief as ReviewBriefDetailDto).annotations.some((a) => a.body === HIST_ASK)).toBe(true);
  });

  it("B2: continue_stage wakeup does not write comment_turn_dispatches and lets ObservationsCommit resume awaiting_delivery to running", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "ResumeProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ResumeTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Dev", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Continue resume task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();

    const created = session.creates.at(-1)!;
    const runToken = created.options.env!.FOLIO_TOKEN!;
    const runId = desk.store.tasks.getTask(task.id)!.current_run_id!;
    const stageId = desk.store.tasks.getTask(task.id)!.current_stage_id!;

    // Submit continue_stage brief, then agent finishes turn and parks in awaiting_delivery
    const sub = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    expect(sub.status).toBe(201);
    const { brief } = await sub.json() as { brief: ReviewBriefDetailDto };

    // Simulate agent parking idle -> awaiting_delivery
    const parkedAgent = session.agents.find((a) => a.id === created.agentId)!;
    parkedAgent.status = "idle";
    parkedAgent.updatedAt = new Date(Date.now() + 1000).toISOString();
    session.releaseWait({ status: "idle", lastMessage: "Waiting for brief approval", error: null });
    await vi.waitFor(() => expect(desk.store.runs.getStageRun(runId)?.status).toBe("awaiting_delivery"));
    expect(desk.store.tasks.getTask(task.id)?.workflow_state).toBe("awaiting_delivery");

    // Send an ask first so comment_turn_dispatches is non-empty (arming needsCommentTurnProof on this run!)
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "ask",
      expectedStageId: stageId,
      expectedRunId: runId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: "Check edge case",
      notifyCurrentRun: true,
    })).status).toBe(200);
    const sentAsk = session.sends.at(-1)!;
    expect(desk.store.collaboration.hasCommentTurnDispatch(desk.store.runs.getStageRun(runId)!, sentAsk.messageId)).toBe(true);

    const inboxEventsBefore = desk.store.workflow.listTaskEvents({ taskId: task.id, afterSeq: 0, limit: 100 })
      .events.filter((e) => e.type === "inbox.entered").length;

    // Approve continue_stage -> dispatches wakeup WITHOUT writing comment_turn_dispatches or premature awaiting_delivery inbox event
    const appRes = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stageId,
      expectedRunId: runId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    });
    expect(appRes.status).toBe(200);
    const appJson = await appRes.json() as { continuation?: { status: string } };
    expect(appJson.continuation?.status).toBe("dispatched");

    const sentContinue = session.sends.at(-1)!;
    expect(sentContinue.messageId).toContain(`brief-continue:${brief.id}:v1:${runId}`);
    expect(desk.store.collaboration.hasCommentTurnDispatch(desk.store.runs.getStageRun(runId)!, sentContinue.messageId)).toBe(false);

    const inboxEventsAfter = desk.store.workflow.listTaskEvents({ taskId: task.id, afterSeq: 0, limit: 100 })
      .events.filter((e) => e.type === "inbox.entered").length;
    expect(inboxEventsAfter).toBe(inboxEventsBefore);

    // Now Paseo reports the session running the brief-continue turn -> ObservationsCommit verifies openingPrompt & resumes to running!
    const resumedAt = new Date(Date.now() + 5000).toISOString();
    session.submittedPrompts.push({ agentId: created.agentId, clientMessageId: sentContinue.messageId, turnId: "turn_continue_1" });
    parkedAgent.status = "running";
    parkedAgent.activeTurn = { turnId: "turn_continue_1", startedAt: resumedAt };
    parkedAgent.updatedAt = resumedAt;
    session.emitAgents();
    await vi.waitFor(() => expect(desk.store.runs.getStageRun(runId)?.status).toBe("running"));
    expect(desk.store.tasks.getTask(task.id)?.workflow_state).toBe("running");
  });

  it("B3 & I2: validates exact expectedRev inside transaction, rejects cross-actor/action idempotency reuse & invalid action payloads", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);
    const { secret: adminToken } = await (await humanJson(desk, auth, "POST", "/api/tokens", { name: "Admin" })).json() as { secret: string };

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "ToctouProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ToctouTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Plan", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true }],
    })).json() as { template: { id: string } };
    const { task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "TOCTOU brief",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, task.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const runToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const current = desk.store.tasks.getTask(task.id)!;

    const v1Res = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    const { brief } = await v1Res.json() as { brief: ReviewBriefDetailDto };

    // Non-existent expectedRev=2 while only v1 exists must return 409 stale_brief (never fall back to v1)
    const futureRev = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: current.current_stage_id,
      expectedRunId: current.current_run_id,
      expectedRev: 2,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    });
    expect(futureRev.status).toBe(409);
    expect((await futureRev.json() as { error: { code: string } }).error.code).toBe("stale_brief");

    // I2: ask with choices rejected 400; >100 addressedAnnotationIds rejected 400; approve with invalid anchor rejected 400
    const appWithBadAnn = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: current.current_stage_id,
      expectedRunId: current.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
      annotations: [{ anchorType: "section", sectionId: "sec_missing", body: "Invalid section anchor" }],
    });
    expect(appWithBadAnn.status).toBe(400);

    const askWithChoices = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "ask",
      expectedStageId: current.current_stage_id,
      expectedRunId: current.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: "Question",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    });
    expect(askWithChoices.status).toBe(400);

    const tooManyAddressed = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
      addressedAnnotationIds: Array.from({ length: 101 }, (_, i) => `a${i + 1}`),
    }));
    expect(tooManyAddressed.status).toBe(400);

    // Commit v1 ask with idempotencyKey -> different actor reusing same key must get 409 idempotency_conflict
    const idemPayload = {
      action: "ask",
      expectedStageId: current.current_stage_id,
      expectedRunId: current.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      note: "First ask",
      idempotencyKey: "same-key-cross-actor",
      notifyCurrentRun: false,
    };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, idemPayload)).status).toBe(200);
    // Same actor replay -> 200
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, idemPayload)).status).toBe(200);
    // Different actor (admin token) with same idempotencyKey -> 409 idempotency_conflict
    const crossActor = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs/${brief.id}/decide`, idemPayload);
    expect(crossActor.status).toBe(409);
    expect((await crossActor.json() as { error: { code: string } }).error.code).toBe("idempotency_conflict");

    // Submit v2 with different decision IDs -> deciding v2 with v1's dec_1 fails 400
    const v2Res = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${task.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
      decisions: [
        {
          id: "dec_v2_only",
          prompt: "New V2 decision",
          options: [
            { id: "opt_v2_a", label: "V2 A" },
            { id: "opt_v2_b", label: "V2 B" },
          ],
        },
      ],
    }));
    expect(v2Res.status).toBe(201);
    const staleChoice = await humanJson(desk, auth, "POST", `/api/tasks/${task.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: current.current_stage_id,
      expectedRunId: current.current_run_id,
      expectedRev: 2,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    });
    expect(staleChoice.status).toBe(400);
  });

  it("B4 & I3: enforces gates on dispatch_task, wait_for_task_events, dispatch complete_stage, template migration, and paseo_unreachable priority", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "DispatchTarget",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template: dispTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "DispatchTpl",
      catalogConnectionId: connectionId,
      stages: [
        { name: "Triage", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: false, allowAgentDispatch: true },
      ],
    })).json() as { template: { id: string } };
    const { task: dTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Dispatch gated task",
      projectId: project.id,
      templateId: dispTpl.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, dTask.id, dispTpl.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${dTask.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const dRunToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const dCurrent = desk.store.tasks.getTask(dTask.id)!;

    // Dispatch stage CANNOT submit approvalEffect: complete_stage
    const badComplete = await agentJson(desk, dRunToken, "POST", `/api/agent/v1/tasks/${dTask.id}/briefs`, briefBody({
      approvalEffect: "complete_stage",
    }));
    expect(badComplete.status).toBe(400);

    // Dispatch stage CAN submit continue_stage brief -> blocks dispatch_task & wait_for_task_events & template migration
    const okCont = await agentJson(desk, dRunToken, "POST", `/api/agent/v1/tasks/${dTask.id}/briefs`, briefBody({
      approvalEffect: "continue_stage",
    }));
    expect(okCont.status).toBe(201);
    const { brief: dBrief } = await okCont.json() as { brief: ReviewBriefDetailDto };

    // availableActions must NOT advertise dispatch_task while pending_review
    const dCtx = await (await agentJson(desk, dRunToken, "GET", `/api/agent/v1/tasks/${dTask.id}/context?mode=stage`)).json() as {
      rules: { availableActions: Array<{ tool: string }> };
    };
    expect(dCtx.rules.availableActions.some((a) => a.tool === "dispatch_task")).toBe(false);

    // dispatch_task blocked with 409 review_brief_pending
    const dispBlocked = await agentJson(desk, dRunToken, "POST", `/api/agent/v1/tasks/${dTask.id}/dispatch`, {
      action: "complete",
      reason: "Try bypass",
      summary: "Bypass",
    });
    expect(dispBlocked.status).toBe(409);
    expect((await dispBlocked.json() as { error: { code: string } }).error.code).toBe("review_brief_pending");

    // wait_for_task_events blocked with 409 review_brief_pending
    const { task: otherTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Wait target",
      projectId: project.id,
    })).json() as { task: { id: string } };
    const waitBlocked = await agentJson(desk, dRunToken, "POST", `/api/agent/v1/tasks/${dTask.id}/stage-wait`, {
      reason: "Try wait while brief pending",
      conditions: [{ targetTaskId: otherTask.id, eventType: "task.done" }],
    });
    expect(waitBlocked.status).toBe(409);
    expect((await waitBlocked.json() as { error: { code: string } }).error.code).toBe("review_brief_pending");

    // Template migration preview blocked with review_brief_pending
    const migPreview = await humanJson(desk, auth, "POST", `/api/tasks/${dTask.id}/template-migration/preview`, {});
    expect(migPreview.status).toBe(200);
    const previewJson = await migPreview.json() as { canMigrate: boolean; blockingReasons: Array<{ code: string }> };
    expect(previewJson.canMigrate).toBe(false);
    expect(previewJson.blockingReasons.some((r) => r.code === "review_brief_pending")).toBe(true);

    // paseo_unreachable takes precedence over review_brief_pending on /accept and /approve
    desk.store.runs.updateStageRun(dCurrent.current_run_id!, {
      paseo_unreachable_at: new Date().toISOString(),
      paseo_unreachable_reason: "offline",
      updated_at: new Date().toISOString(),
    });
    const unreachApprove = await humanJson(desk, auth, "POST", `/api/tasks/${dTask.id}/stages/${dCurrent.current_stage_id}/approve`, {
      expectedRunId: dCurrent.current_run_id,
      summary: "Approve while unreachable",
    });
    expect(unreachApprove.status).toBe(409);
    expect((await unreachApprove.json() as { error: { code: string } }).error.code).toBe("paseo_unreachable");
    desk.store.runs.updateStageRun(dCurrent.current_run_id!, {
      paseo_unreachable_at: null,
      paseo_unreachable_reason: null,
      updated_at: new Date().toISOString(),
    });

    // Approve continue_stage -> split with closeParent=true succeeds
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${dTask.id}/briefs/${dBrief.id}/decide`, {
      action: "approve",
      expectedStageId: dCurrent.current_stage_id,
      expectedRunId: dCurrent.current_run_id,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    })).status).toBe(200);

    const splitOk = await agentJson(desk, dRunToken, "POST", `/api/agent/v1/tasks/${dTask.id}/dispatch`, {
      action: "split",
      reason: "Split after brief approval",
      closeParent: true,
      tasks: [
        { title: "Child 1", projectId: project.id, autoStart: false },
        { title: "Child 2", projectId: project.id, autoStart: false },
      ],
    });
    expect(splitOk.status).toBe(200);
    expect(desk.store.tasks.getTask(dTask.id)?.status).toBe("closed");
  });

  it("I1 & I5: enforces human strict JSON/CSRF/Origin, final auto_advance=0 admin /accept, folio_run_ cross-task guards, query/MCP strict validation, and reject-unstaged boundaries", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const { desk, passphrase } = await boot(session);
    const auth = await login(desk.app, passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);
    const { secret: adminToken } = await (await humanJson(desk, auth, "POST", "/api/tokens", { name: "PluginAdmin" })).json() as { secret: string };

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "EdgeProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ManualFinalTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Build", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: false }],
    })).json() as { template: { id: string } };

    // Task 1: final stage auto_advance=0 -> delivered -> waiting_human -> admin REST /accept completes with actor_type="agent"
    const { task: t1 } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Final manual accept task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    const { task: t2 } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Second task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };

    bindTaskSnapshot(desk.store, t1.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${t1.id}/start`, {})).status).toBe(200);
    await desk.bridge.drain();
    const t1RunToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const t1RunId = desk.store.tasks.getTask(t1.id)!.current_run_id!;

    // folio_run_ cross-task brief read/submit & mismatched stageRunId -> 403
    expect((await agentJson(desk, t1RunToken, "GET", `/api/agent/v1/tasks/${t2.id}/briefs`)).status).toBe(403);
    expect((await agentJson(desk, t1RunToken, "POST", `/api/agent/v1/tasks/${t2.id}/briefs`, briefBody())).status).toBe(403);
    expect((await agentJson(desk, t1RunToken, "POST", `/api/agent/v1/tasks/${t1.id}/briefs`, briefBody({ stageRunId: "run_other" }))).status).toBe(403);

    // Submit brief to test human strict JSON + CSRF/Origin + query/MCP param validation
    const sub = await agentJson(desk, t1RunToken, "POST", `/api/agent/v1/tasks/${t1.id}/briefs`, briefBody({ approvalEffect: "continue_stage" }));
    const { brief } = await sub.json() as { brief: ReviewBriefDetailDto };

    // Human malformed JSON -> 400 bad_json
    const badJson = await desk.app.request(`http://localhost/api/tasks/${t1.id}/briefs/${brief.id}/decide`, {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        "x-desk-csrf": auth.csrf,
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);
    expect((await badJson.json() as { error: { code: string } }).error.code).toBe("bad_json");

    // Human missing CSRF & bad Origin -> 403
    const noCsrf = await desk.app.request(`http://localhost/api/tasks/${t1.id}/briefs/${brief.id}/decide`, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
      body: "{}",
    });
    expect(noCsrf.status).toBe(403);
    const badOrigin = await desk.app.request(`http://localhost/api/tasks/${t1.id}/briefs/${brief.id}/decide`, {
      method: "POST",
      headers: { cookie: auth.cookie, "x-desk-csrf": auth.csrf, origin: "http://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(badOrigin.status).toBe(403);

    // Query & MCP strict validation for rev & annotationFilter
    expect((await humanJson(desk, auth, "GET", `/api/tasks/${t1.id}/briefs/${brief.id}?rev=0`)).status).toBe(400);
    expect((await humanJson(desk, auth, "GET", `/api/tasks/${t1.id}/briefs/${brief.id}?rev=99999999999999999999`)).status).toBe(400);
    expect((await humanJson(desk, auth, "GET", `/api/tasks/${t1.id}/briefs/${brief.id}?annotationFilter=bogus`)).status).toBe(400);
    const mcpBadRev = await mcpCall(desk, t1RunToken, "get_review_brief", { briefId: brief.id, rev: "1" });
    expect(mcpBadRev.isError).toBe(true);
    const mcpBadFilter = await mcpCall(desk, t1RunToken, "get_review_brief", { briefId: brief.id, annotationFilter: "bogus" });
    expect(mcpBadFilter.isError).toBe(true);

    // Approve continue_stage, deliver final auto_advance=0 stage -> waiting_human -> admin REST /accept completes workflow!
    const t1Now = desk.store.tasks.getTask(t1.id)!;
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${t1.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: t1Now.current_stage_id,
      expectedRunId: t1RunId,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "dec_1", optionId: "opt_1" }],
    })).status).toBe(200);
    expect((await agentJson(desk, t1RunToken, "POST", `/api/agent/v1/tasks/${t1.id}/deliver`, { summary: "Done final stage" })).status).toBe(200);
    expect(desk.store.tasks.getTask(t1.id)?.workflow_state).toBe("waiting_human");
    expect(desk.store.tasks.getTask(t1.id)?.status).toBe("awaiting_review");

    const finalAccept = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${t1.id}/accept`, {
      expectedRunId: desk.store.tasks.getTask(t1.id)!.current_run_id,
    });
    expect(finalAccept.status).toBe(200);
    expect(desk.store.tasks.getTask(t1.id)?.status).toBe("done");
    expect(desk.store.tasks.getTask(t1.id)?.workflow_state).toBe("completed");
    expect(desk.store.collaboration.listActivity(t1.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "accepted", actor_type: "agent", actor_name: "PluginAdmin" }),
    ]));

    // reject-unstaged boundaries: empty note 400, staged task 409, backlog unstaged 409, awaiting_review unstaged 200
    const { task: unstaged } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Unstaged boundary task",
      projectId: project.id,
    })).json() as { task: { id: string } };
    expect((await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/reject-unstaged`, { note: "   " })).status).toBe(400);
    expect((await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/reject-unstaged`, { note: "Premature" })).status).toBe(409);
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstaged.id}`, { status: "awaiting_review" })).status).toBe(200);
    const rejOk = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/reject-unstaged`, { note: "Fix formatting" });
    expect(rejOk.status).toBe(200);
    expect(desk.store.tasks.getTask(unstaged.id)?.status).toBe("in_progress");
  });
});
