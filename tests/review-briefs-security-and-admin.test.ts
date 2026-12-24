import { afterEach, describe, expect, it } from "vitest";
import { SHARE_HEADER } from "@shared/share-link.js";
import type { ReviewBriefDetailDto } from "@shared/dto/review-brief.js";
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

describe("review briefs security, §37 admin REST acceptance, and zero-leakage (AC-4)", () => {
  it("enforces §37 admin REST acceptance & reject-unstaged while blocking folio_run_ and /done, and exposes /health capabilities", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    // /health capabilities
    const healthRes = await desk.app.request("http://localhost/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      capabilities: { reviewBriefs: 1, adminAccept: true },
    });

    const { secret: adminToken } = await (await humanJson(desk, auth, "POST", "/api/tokens", { name: "Paseo Plugin" })).json() as { secret: string };

    // MCP tools/list MUST NOT include accept_task
    const mcpListRes = await agentJson(desk, adminToken, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const mcpListBody = await mcpListRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(mcpListBody.result.tools.map((t) => t.name)).not.toContain("accept_task");
    expect(mcpListBody.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["submit_review_brief", "get_review_brief"]));

    // Unstaged task: admin reject-unstaged resets acceptance checks, then admin accept completes with actor_type='agent'
    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "AdminAccept",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { task: unstaged } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Unstaged task",
      projectId: project.id,
      acceptanceCriteria: "- [ ] Criterion one",
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstaged.id}`, { status: "awaiting_review" })).status).toBe(200);
    const detail0 = await (await humanJson(desk, auth, "GET", `/api/tasks/${unstaged.id}`)).json() as {
      acceptanceChecklist: Array<{ itemKey: string }>;
      acceptanceChecklistRevision: number;
    };
    const itemKey = detail0.acceptanceChecklist[0]!.itemKey;
    expect((await humanJson(desk, auth, "PUT", `/api/tasks/${unstaged.id}/acceptance-checks/${itemKey}`, {
      checked: true,
      expectedRevision: detail0.acceptanceChecklistRevision,
    })).status).toBe(200);

    // /done stays 403
    expect((await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/done`, {})).status).toBe(403);

    // reject-unstaged moves back to in_progress and clears acceptance checks
    const rejUnstaged = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/reject-unstaged`, {
      note: "Needs more verification",
    });
    expect(rejUnstaged.status).toBe(200);
    expect(desk.store.tasks.getTask(unstaged.id)?.status).toBe("in_progress");
    expect(desk.store.collaboration.listAcceptanceChecks(unstaged.id)).toHaveLength(0);

    // Back to awaiting_review -> admin accept succeeds with actor_type='agent' & actor_name='Paseo Plugin'
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstaged.id}`, { status: "awaiting_review" })).status).toBe(200);
    const accUnstaged = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${unstaged.id}/accept`, {});
    expect(accUnstaged.status).toBe(200);
    expect(desk.store.tasks.getTask(unstaged.id)?.status).toBe("done");
    const accAct = desk.store.collaboration.listActivity(unstaged.id).find((a) => a.kind === "accepted");
    expect(accAct?.actor_type).toBe("agent");
    expect(accAct?.actor_name).toBe("Paseo Plugin");

    // Staged final auto_advance=0 task: agent delivers, admin accepts via REST
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "Manual Final",
      catalogConnectionId: connectionId,
      stages: [{ name: "Final", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: false }],
    })).json() as { template: { id: string } };
    const { task: staged } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Final manual gate",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, staged.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${staged.id}/start`, {})).status).toBe(200);
    const runToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const runId = desk.store.tasks.getTask(staged.id)!.current_run_id!;

    // Submit brief and check folio_run_ is strictly forbidden from decide, annotation patch, accept, reject-unstaged
    const subRes = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${staged.id}/briefs`, {
      bottomLine: "Final stage decision",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "Overview", body: "Ready to ship" }],
    });
    expect(subRes.status).toBe(201);
    const { brief } = await subRes.json() as { brief: ReviewBriefDetailDto };
    const stageId = desk.store.tasks.getTask(staged.id)!.current_stage_id!;

    expect((await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${staged.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stageId,
      expectedRunId: runId,
      expectedRev: 1,
      expectedStatus: "pending_review",
    })).status).toBe(403);
    expect((await agentJson(desk, runToken, "PATCH", `/api/agent/v1/tasks/${staged.id}/briefs/${brief.id}/annotations/a1`, {
      status: "addressed",
    })).status).toBe(403);
    expect((await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${staged.id}/accept`, { expectedRunId: runId })).status).toBe(403);
    expect((await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${staged.id}/reject-unstaged`, { note: "no" })).status).toBe(403);

    // Admin REST decide completes the final stage directly and records agent attribution
    const adminDecide = await agentJson(desk, adminToken, "POST", `/api/agent/v1/tasks/${staged.id}/briefs/${brief.id}/decide`, {
      action: "approve",
      expectedStageId: stageId,
      expectedRunId: runId,
      expectedRev: 1,
      expectedStatus: "pending_review",
    });
    expect(adminDecide.status).toBe(200);
    expect(desk.store.tasks.getTask(staged.id)?.status).toBe("done");
    expect(desk.store.tasks.getTask(staged.id)?.workflow_state).toBe("completed");
    const approvedAct = desk.store.collaboration.listActivity(staged.id).find((a) => a.kind === "review_brief_approved");
    expect(approvedAct?.actor_type).toBe("agent");
    expect(approvedAct?.actor_name).toBe("Paseo Plugin");
  });

  it("prevents brief/annotation/decision leakage across /api/share, outbound webhooks, delivery_summary, reject reason, and get_linked_task", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { secret: adminToken } = await (await humanJson(desk, auth, "POST", "/api/tokens", { name: "Admin" })).json() as { secret: string };
    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "LeakCheck",
      defaultConnectionId: connectionId,
      defaultCwd: "/repo",
    })).json() as { project: { id: string } };
    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "Single",
      catalogConnectionId: connectionId,
      stages: [{ name: "Review", kind: "agent", provider: "omp/viate/grok-4.7", autoAdvance: true }],
    })).json() as { template: { id: string } };

    const { task: mainTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Secret Brief Task",
      projectId: project.id,
      templateId: template.id,
    })).json() as { task: { id: string } };
    const { task: peerTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      title: "Linked Peer Task",
      projectId: project.id,
    })).json() as { task: { id: string } };
    bindTaskSnapshot(desk.store, mainTask.id, template.id);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${peerTask.id}/links`, {
      targetTaskId: mainTask.id,
      relation: "relates_to",
    })).status).toBe(201);
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${mainTask.id}/start`, {})).status).toBe(200);
    const runToken = session.creates.at(-1)!.options.env!.FOLIO_TOKEN!;
    const stageId = desk.store.tasks.getTask(mainTask.id)!.current_stage_id!;
    const runId1 = desk.store.tasks.getTask(mainTask.id)!.current_run_id!;

    const SECRET_BOTTOM = "CONFIDENTIAL_BOTTOM_LINE_MARKER";
    const SECRET_SECTION = "CONFIDENTIAL_SECTION_BODY_MARKER";
    const SECRET_OPTION = "CONFIDENTIAL_OPTION_CHOICE_MARKER";
    const SECRET_NOTE = "CONFIDENTIAL_CHOICE_NOTE_MARKER";
    const SECRET_QUOTE = "CONFIDENTIAL_EXCERPT_QUOTE_MARKER";
    const SECRET_ANNOTATION = "CONFIDENTIAL_ANNOTATION_BODY_MARKER";

    // Submit brief
    const subRes = await agentJson(desk, runToken, "POST", `/api/agent/v1/tasks/${mainTask.id}/briefs`, {
      bottomLine: SECRET_BOTTOM,
      approvalEffect: "complete_stage",
      sections: [{ id: "sec1", heading: "Private Sec", body: `Details with ${SECRET_SECTION} and ${SECRET_QUOTE}` }],
      decisions: [{
        id: "d1",
        prompt: "Pick secret option",
        options: [
          { id: "o1", label: SECRET_OPTION, recommended: true },
          { id: "o2", label: "Alt" },
        ],
      }],
    });
    expect(subRes.status).toBe(201);
    const { brief } = await subRes.json() as { brief: ReviewBriefDetailDto };

    // Verify get_task_context(mode: "stage") returns bounded reviewBrief + readMore.brief without section body
    const stageCtxRes = await agentJson(desk, runToken, "GET", `/api/agent/v1/tasks/${mainTask.id}/context?mode=stage`);
    expect(stageCtxRes.status).toBe(200);
    const stageCtx = await stageCtxRes.json() as { reviewBrief: { id: string; bottomLine: string } | null; readMore: { brief?: string } };
    expect(stageCtx.reviewBrief?.id).toBe(brief.id);
    expect(stageCtx.readMore.brief).toBe("get_review_brief");
    expect(JSON.stringify(stageCtx)).not.toContain(SECRET_SECTION);

    // Reject with confidential annotation + choice note
    const rejRes = await humanJson(desk, auth, "POST", `/api/tasks/${mainTask.id}/briefs/${brief.id}/decide`, {
      action: "reject",
      expectedStageId: stageId,
      expectedRunId: runId1,
      expectedRev: 1,
      expectedStatus: "pending_review",
      choices: [{ decisionId: "d1", optionId: "o1", note: SECRET_NOTE }],
      annotations: [{ anchorType: "excerpt", sectionId: "sec1", quote: SECRET_QUOTE, body: SECRET_ANNOTATION }],
      note: SECRET_NOTE,
    });
    expect(rejRes.status).toBe(200);

    // Verify stage_run.delivery_summary and task_events contain ZERO confidential brief/annotation text
    const run1After = desk.store.runs.getStageRun(runId1)!;
    expect(run1After.delivery_summary ?? "").not.toContain(SECRET_ANNOTATION);
    expect(run1After.delivery_summary ?? "").not.toContain(SECRET_QUOTE);
    expect(run1After.delivery_summary ?? "").not.toContain(SECRET_NOTE);
    const allEventsJson = JSON.stringify(desk.store.workflow.listTaskEvents({ taskId: mainTask.id, afterSeq: 0, limit: 100 }));
    for (const marker of [SECRET_BOTTOM, SECRET_SECTION, SECRET_OPTION, SECRET_NOTE, SECRET_QUOTE, SECRET_ANNOTATION]) {
      expect(allEventsJson).not.toContain(marker);
    }

    // Verify GET /api/share filters out brief and internal_brief_id audit comments completely
    const shareCreate = await humanJson(desk, auth, "POST", `/api/tasks/${mainTask.id}/shares`, {
      preset: "1h",
      includeComments: true,
      includeWorkflow: true,
    });
    expect(shareCreate.status).toBe(201);
    const { token: shareToken } = await shareCreate.json() as { token: string };
    const shareRes = await desk.app.request("http://localhost/api/share", {
      headers: { [SHARE_HEADER]: shareToken },
    });
    expect(shareRes.status).toBe(200);
    const shareText = await shareRes.text();
    for (const marker of [SECRET_BOTTOM, SECRET_SECTION, SECRET_OPTION, SECRET_NOTE, SECRET_QUOTE, SECRET_ANNOTATION, brief.id]) {
      expect(shareText).not.toContain(marker);
    }

    // Verify get_linked_task filters out brief and internal_brief_id comments
    const linkedRes = await agentJson(desk, adminToken, "POST", "/api/agent/v1/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_linked_task", arguments: { taskId: peerTask.id, linkedTaskId: mainTask.id, mode: "full" } },
    });
    const linkedText = await linkedRes.text();
    for (const marker of [SECRET_BOTTOM, SECRET_SECTION, SECRET_OPTION, SECRET_NOTE, SECRET_QUOTE, SECRET_ANNOTATION, brief.id]) {
      expect(linkedText).not.toContain(marker);
    }

    // Verify GET /api/agent/v1/tasks/:id includes plugin alignment fields without Paseo workspace URLs/secrets
    const agentDetailRes = await agentJson(desk, adminToken, "GET", `/api/agent/v1/tasks/${mainTask.id}`);
    expect(agentDetailRes.status).toBe(200);
    const agentDetail = await agentDetailRes.json() as Record<string, unknown>;
    expect(agentDetail).toHaveProperty("acceptanceAction");
    expect(agentDetail).toHaveProperty("stageStopReason");
    expect(agentDetail).toHaveProperty("setupProposal");
    expect(agentDetail).toHaveProperty("activeBrief");
    expect(agentDetail).toHaveProperty("briefs");
    expect(agentDetail).not.toHaveProperty("currentWorkspace");
    const runs = agentDetail.runs as Array<Record<string, unknown>>;
    expect(runs[0]).not.toHaveProperty("paseoAgentUrl");
  });
});
