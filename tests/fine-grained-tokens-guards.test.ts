import { afterEach, describe, expect, it } from "vitest";
import { TOKEN_PERMISSIONS, type TokenPermission } from "../shared/token-permissions.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, boot, catalogConnectionFor, cleanup, FakeSession, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

type Auth = { cookie: string; csrf: string };

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(
    `http://localhost${pathname}`,
    authed(auth, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  );
}

async function agentJson(desk: OpenedFolio, token: string, method: string, pathname: string, body?: unknown): Promise<Response> {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcp(desk: OpenedFolio, token: string, method: string, params: unknown = {}) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", { jsonrpc: "2.0", id: 1, method, params });
  const body = await res.json() as {
    result?: { tools?: Array<{ name: string }>; content?: Array<{ text?: string }>; isError?: boolean };
    error?: { code?: number; message?: string };
  };
  return { status: res.status, body };
}

async function issueScoped(desk: OpenedFolio, auth: Auth, name: string, permissions: readonly TokenPermission[]) {
  const res = await humanJson(desk, auth, "POST", "/api/tokens", { name, permissions: [...permissions] });
  expect(res.status).toBe(201);
  return await res.json() as { secret: string; token: { id: string } };
}

function modelCandidate() {
  return [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }];
}

describe("fine-grained tokens: review security guards B1, B3–B6, I3–I5", () => {
  it("enforces B1 (attach-session & create_task(attachSession) G1/B4/G5/G6 guards)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const freeAgent = sampleAgent({ id: "agt_free_b1", title: "Free Session", cwd: "/work/attach", status: "idle" });
    session.agents.push(freeAgent);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "AttachProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/attach",
    })).json() as { project: { id: string } };

    const { template } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "GateThenDev",
      catalogConnectionId: connectionId,
      stages: [
        { name: "HumanGate", kind: "human_only", position: 0, autoAdvance: true },
        { name: "DevStage", kind: "agent", position: 1, modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const tplDevStageId = desk.store.templates.listWorkflowStages(template.id)[1]!.id;

    // G1: tasks:write alone cannot create_task with attachSession
    const writerOnly = await issueScoped(desk, auth, "WriterNoWf", ["tasks:write"]);
    const beforeCount = desk.store.tasks.listTasks({}).length;
    const createAttachDenied = await agentJson(desk, writerOnly.secret, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "Should Not Create",
      templateId: template.id,
      attachSession: { connectionId, agentId: freeAgent.id, templateStageId: tplDevStageId, mode: "adopt", sendPrompt: false },
    });
    expect(createAttachDenied.status).toBe(403);
    expect(desk.store.tasks.listTasks({})).toHaveLength(beforeCount);

    // G5 on attach-session: workflow:write alone cannot skip an earlier human_only gate via create_task(attachSession) or attach-session
    const wfOnly = await issueScoped(desk, auth, "WfOnlyAttach", ["tasks:write", "workflow:write"]);
    const skipGateCreate = await agentJson(desk, wfOnly.secret, "POST", "/api/agent/v1/tasks", {
      projectId: project.id,
      title: "Skip Gate Create",
      templateId: template.id,
      attachSession: { connectionId, agentId: freeAgent.id, templateStageId: tplDevStageId, mode: "adopt", sendPrompt: false },
    });
    expect(skipGateCreate.status).toBe(403);
    expect(await skipGateCreate.json()).toMatchObject({ error: { code: "insufficient_permission" } });
    expect(desk.store.tasks.listTasks({})).toHaveLength(beforeCount);

    // B4 on attach-session: unstaged awaiting_review task requires tasks:accept
    const { task: unstaged } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Unstaged Attach Review",
      templateId: template.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstaged.id}`, { status: "awaiting_review" })).status).toBe(200);
    const { template: simpleTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "SimpleDev",
      catalogConnectionId: connectionId,
      stages: [{ name: "Dev", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: true }],
    })).json() as { template: { id: string } };
    const simpleStageId = desk.store.templates.listWorkflowStages(simpleTpl.id)[0]!.id;
    const attachUnstagedDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${unstaged.id}/attach-session`, {
      connectionId,
      agentId: freeAgent.id,
      templateId: simpleTpl.id,
      templateStageId: simpleStageId,
      mode: "adopt",
      sendPrompt: false,
    });
    expect(attachUnstagedDenied.status).toBe(403);
    expect(desk.store.tasks.getTask(unstaged.id)?.status).toBe("awaiting_review");

    // G6 on attach-session: skipping an earlier stage that has a revision_requested brief requires briefs:decide
    const { template: twoAgentTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "TwoAgents",
      catalogConnectionId: connectionId,
      stages: [
        { name: "StageA", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: true },
        { name: "StageB", kind: "agent", position: 1, modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const { task: briefTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Attach Skip Live Brief",
      templateId: twoAgentTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${briefTask.id}/start`, {})).status).toBe(200);
    const fullTok = await issueScoped(desk, auth, "FullB1", TOKEN_PERMISSIONS);
    const stages = desk.store.workflow.listTaskStages(briefTask.id);
    const runA = desk.store.tasks.getTask(briefTask.id)!.current_run_id!;
    const subBrief = await agentJson(desk, fullTok.secret, "POST", `/api/agent/v1/tasks/${briefTask.id}/briefs`, {
      bottomLine: "Needs revision",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "S", body: "B" }],
    });
    expect(subBrief.status).toBe(201);
    const briefId = ((await subBrief.json()) as { brief: { id: string } }).brief.id;
    // Mark brief revision_requested and move run to awaiting_delivery so attach-session is enterable
    expect((await agentJson(desk, fullTok.secret, "POST", `/api/agent/v1/tasks/${briefTask.id}/briefs/${briefId}/decide`, {
      action: "reject",
      note: "revise",
      expectedStageId: stages[0]!.id,
      expectedRunId: runA,
      expectedRev: 1,
      expectedStatus: "pending_review",
    })).status).toBe(200);
    const nowIso = new Date().toISOString();
    const latestRun = desk.store.tasks.getTask(briefTask.id)!.current_run_id!;
    desk.store.runs.updateStageRun(latestRun, { status: "error", finished_at: nowIso, updated_at: nowIso });
    desk.store.tasks.updateTask(briefTask.id, { workflow_state: "failed", updated_at: nowIso });

    const skipBriefDenied = await mcp(desk, wfOnly.secret, "tools/call", {
      name: "attach_session",
      arguments: {
        taskId: briefTask.id,
        connectionId,
        agentId: freeAgent.id,
        stageId: stages[1]!.id,
        mode: "adopt",
        sendPrompt: false,
      },
    });
    expect(skipBriefDenied.body.result?.isError).toBe(true);
    expect(skipBriefDenied.body.result?.content?.[0]?.text ?? "").toContain("briefs:decide");
    expect(desk.store.reviewBriefs.getBrief(briefId)?.status).toBe("revision_requested");
  });

  it("enforces B3 (patch allowAgentDispatch + dispatch run_direct), B4 (start unstaged awaiting_review), and B5 (reorder_stages)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "BypassProj",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/bypass",
    })).json() as { project: { id: string } };
    const wfOnly = await issueScoped(desk, auth, "WfOnlyBypass", ["workflow:write", "tasks:read"]);

    // B3: patch_task_workflow cannot enable allowAgentDispatch without workflow:approve_human + tasks:accept
    const { template: finalManualTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ManualFinalB3",
      catalogConnectionId: connectionId,
      stages: [{ name: "FinalAgent", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: false }],
    })).json() as { template: { id: string } };
    const { task: b3Task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "B3 Task",
      templateId: finalManualTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${b3Task.id}/start`, {})).status).toBe(200);
    const b3Stage = desk.store.workflow.listTaskStages(b3Task.id)[0]!;
    const b3RunId = desk.store.tasks.getTask(b3Task.id)!.current_run_id!;

    const enableDispatchDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b3Task.id}/workflow/patch`, {
      reason: "try enabling dispatch",
      expectedStageId: b3Stage.id,
      expectedRunId: b3RunId,
      ops: [{ op: "update_stage", stageId: b3Stage.id, fields: { allowAgentDispatch: true } }],
    });
    expect(enableDispatchDenied.status).toBe(403);
    expect(desk.store.workflow.getTaskStage(b3Stage.id)?.allow_agent_dispatch).toBe(0);

    // Defense in depth: even if stage already had allow_agent_dispatch=1 on an auto_advance=0 final stage,
    // run_direct appending a past-due delay stage without tasks:accept is denied with 403
    desk.store.db.prepare("UPDATE task_stages SET allow_agent_dispatch = 1 WHERE id = ?").run(b3Stage.id);
    const directBypass = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b3Task.id}/dispatch`, {
      action: "run_direct",
      reason: "try zero-LLM close",
      expectedRunId: b3RunId,
      stages: [{ name: "InstantDelay", kind: "delay", waitUntil: "2020-01-01T00:00:00Z" }],
    });
    expect(directBypass.status).toBe(403);
    expect(desk.store.tasks.getTask(b3Task.id)?.status).not.toBe("done");

    // I3: running final agent stage returns acceptanceAction: null (not approve_final_stage)
    const fullTok = await issueScoped(desk, auth, "FullI3", TOKEN_PERMISSIONS);
    const i3Detail = await (await agentJson(desk, fullTok.secret, "GET", `/api/agent/v1/tasks/${b3Task.id}`)).json() as { acceptanceAction: unknown };
    expect(i3Detail.acceptanceAction).toBeNull();

    // B4: start_workflow & POST /tasks/:id/start on unstaged awaiting_review task requires tasks:accept
    const { task: unstagedReview } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "Unstaged Start Bypass",
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "PATCH", `/api/tasks/${unstagedReview.id}`, { status: "awaiting_review" })).status).toBe(200);
    const restStartDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${unstagedReview.id}/start`, {
      stages: [{ name: "Instant", kind: "delay", waitUntil: "2020-01-01T00:00:00Z" }],
    });
    expect(restStartDenied.status).toBe(403);
    expect(desk.store.tasks.getTask(unstagedReview.id)?.status).toBe("awaiting_review");
    expect(desk.store.tasks.getTask(unstagedReview.id)?.workflow_state).toBe("idle");

    const mcpStartDenied = await mcp(desk, wfOnly.secret, "tools/call", {
      name: "start_workflow",
      arguments: { taskId: unstagedReview.id, stages: [{ name: "Instant", kind: "delay", waitUntil: "2020-01-01T00:00:00Z" }] },
    });
    expect(mcpStartDenied.body.result?.isError).toBe(true);
    expect(mcpStartDenied.body.result?.content?.[0]?.text ?? "").toContain("tasks:accept");

    // B5: reorder_stages cannot move a later agent stage ahead of an undelivered human_only gate without workflow:approve_human
    const { template: reorderTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ReorderGate",
      catalogConnectionId: connectionId,
      stages: [
        { name: "S0", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: true },
        { name: "S1Gate", kind: "human_only", position: 1, autoAdvance: true },
        { name: "S2Exec", kind: "agent", position: 2, modelCandidates: modelCandidate(), autoAdvance: true },
        { name: "S3Final", kind: "human_only", position: 3, autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const { task: b5Task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: project.id,
      title: "B5 Reorder",
      templateId: reorderTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${b5Task.id}/start`, {})).status).toBe(200);
    const b5Stages = desk.store.workflow.listTaskStages(b5Task.id);
    const b5RunId = desk.store.tasks.getTask(b5Task.id)!.current_run_id!;

    const reorderDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b5Task.id}/workflow/patch`, {
      reason: "try moving S2 before S1Gate",
      expectedStageId: b5Stages[0]!.id,
      expectedRunId: b5RunId,
      ops: [{ op: "reorder_stages", stageIds: [b5Stages[2]!.id, b5Stages[1]!.id, b5Stages[3]!.id] }],
    });
    expect(reorderDenied.status).toBe(403);
    expect(await reorderDenied.json()).toMatchObject({ error: { code: "insufficient_permission" } });
    expect(desk.store.workflow.listTaskStages(b5Task.id).map((s) => s.name)).toEqual(["S0", "S1Gate", "S2Exec", "S3Final"]);
  });

  it("enforces B6 (G9 PATCH merged autoStart), I4 (allowAgentSubmitSetupProposal), and I5 (brief decide on waiting_human)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project: proj1 } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "P1",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/p1",
    })).json() as { project: { id: string } };
    const { project: proj2 } = await (await humanJson(desk, auth, "POST", "/api/projects", { name: "P2" })).json() as { project: { id: string } };
    const { template: tpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "SimpleB6",
      catalogConnectionId: connectionId,
      stages: [
        { name: "Dev1", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: true },
        { name: "Dev2", kind: "agent", position: 1, modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    })).json() as { template: { id: string } };

    // B6: existing auto_start=1 event source (disabled with a rule autoStart:false)
    const srcRes = await humanJson(desk, auth, "POST", "/api/event-sources", {
      name: "AutoSrc",
      sourceType: "custom",
      enabled: false,
      defaultProjectId: proj1.id,
      defaultTemplateId: tpl.id,
      autoStart: true,
      routingRules: [{ match: { labelsAny: ["backend"] }, action: "create_or_update", projectId: proj1.id, autoStart: false }],
    });
    expect(srcRes.status).toBe(201);
    const { source } = await srcRes.json() as { source: { id: string } };

    const cfgOnly = await issueScoped(desk, auth, "CfgOnlyB6", ["config:write"]);
    // 1. Re-enabling an auto_start=1 source without workflow:write -> 403
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { enabled: true })).status).toBe(403);
    // Enable via human, then try redirecting defaultProjectId or removing rule autoStart:false override
    expect((await humanJson(desk, auth, "PATCH", `/api/event-sources/${source.id}`, { enabled: true })).status).toBe(200);
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { defaultProjectId: proj2.id })).status).toBe(403);
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { routingRules: [] })).status).toBe(403);
    // Purely disabling OR disabling autoStart IS allowed with config:write alone
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { enabled: false })).status).toBe(200);
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { autoStart: false, enabled: true })).status).toBe(200);

    // I4: create_template with allowAgentSubmitSetupProposal: true without setup_history:read -> 403
    const i4CreateTpl = await agentJson(desk, cfgOnly.secret, "POST", "/api/agent/v1/templates", {
      name: "SneakySetup",
      catalogConnectionId: connectionId,
      stages: [{ name: "S", kind: "agent", position: 0, modelCandidates: modelCandidate(), allowAgentSubmitSetupProposal: true }],
    });
    expect(i4CreateTpl.status).toBe(403);
    expect(await i4CreateTpl.json()).toMatchObject({ error: { code: "insufficient_permission" } });

    // I5: non-final decideReviewBrief(approve, complete_stage) on a waiting_human (auto_reject_parked) run requires workflow:approve_human
    const { task: i5Task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: proj1.id,
      title: "I5 Parked Brief",
      templateId: tpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${i5Task.id}/start`, {})).status).toBe(200);
    const i5Stage0 = desk.store.workflow.listTaskStages(i5Task.id)[0]!;
    const i5Run0 = desk.store.tasks.getTask(i5Task.id)!.current_run_id!;
    const fullTok = await issueScoped(desk, auth, "FullI5", TOKEN_PERMISSIONS);
    const i5Sub = await agentJson(desk, fullTok.secret, "POST", `/api/agent/v1/tasks/${i5Task.id}/briefs`, {
      bottomLine: "Parked stage brief",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "Summary", body: "Body" }],
    });
    expect(i5Sub.status).toBe(201);
    const i5BriefId = ((await i5Sub.json()) as { brief: { id: string } }).brief.id;
    const nowIso = new Date().toISOString();
    desk.store.runs.updateStageRun(i5Run0, { status: "waiting_human", auto_reject_parked: 1, updated_at: nowIso });
    desk.store.tasks.updateTask(i5Task.id, { workflow_state: "waiting_human", status: "awaiting_review", updated_at: nowIso });

    const deciderOnly = await issueScoped(desk, auth, "DeciderOnlyI5", ["briefs:decide"]);
    const i5Denied = await agentJson(desk, deciderOnly.secret, "POST", `/api/agent/v1/tasks/${i5Task.id}/briefs/${i5BriefId}/decide`, {
      action: "approve",
      expectedStageId: i5Stage0.id,
      expectedRunId: i5Run0,
      expectedRev: 1,
      expectedStatus: "pending_review",
    });
    expect(i5Denied.status).toBe(403);
    expect(await i5Denied.json()).toMatchObject({ error: { code: "insufficient_permission" } });
    expect(desk.store.reviewBriefs.getBrief(i5BriefId)?.status).toBe("pending_review");
  });

  it("enforces R2-B1 through R2-B4, R2-I1 (pre-inspect attach), and R2-I3 (atomic create+autoStart 403 rollback)", async () => {
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = await boot({ session });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);

    const { project: proj1 } = await (await humanJson(desk, auth, "POST", "/api/projects", {
      name: "R2P1",
      defaultConnectionId: connectionId,
      defaultCwd: "/work/r2p1",
    })).json() as { project: { id: string } };
    const { project: proj2 } = await (await humanJson(desk, auth, "POST", "/api/projects", { name: "R2P2" })).json() as { project: { id: string } };

    // R2-B1: PATCH /event-sources/:id with { enabled: false, defaultProjectId } on auto_start=1 source must be 403!
    const { template: simpleTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "R2Simple",
      catalogConnectionId: connectionId,
      stages: [{ name: "Only", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: true }],
    })).json() as { template: { id: string } };
    const srcRes = await humanJson(desk, auth, "POST", "/api/event-sources", {
      name: "R2AutoSrc",
      sourceType: "custom",
      enabled: true,
      defaultProjectId: proj1.id,
      defaultTemplateId: simpleTpl.id,
      autoStart: true,
      routingRules: [],
    });
    expect(srcRes.status).toBe(201);
    const { source } = await srcRes.json() as { source: { id: string } };
    const cfgOnly = await issueScoped(desk, auth, "R2CfgOnly", ["config:write"]);
    // Sneaky combined disable + redirect must be denied with workflow:write
    const sneakyDisable = await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, {
      enabled: false,
      defaultProjectId: proj2.id,
    });
    expect(sneakyDisable.status).toBe(403);
    expect(await sneakyDisable.json()).toMatchObject({ error: { code: "insufficient_permission" } });
    // Pure disable IS allowed
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { enabled: false })).status).toBe(200);
    // Mutating project on the now-disabled auto_start=1 source is STILL 403 (ingest ignores enabled)
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { defaultProjectId: proj2.id })).status).toBe(403);
    // Turning autoStart off removes the auto_start guard
    expect((await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/event-sources/${source.id}`, { autoStart: false, defaultProjectId: proj2.id })).status).toBe(200);

    // R2-B2: Final stage parked in waiting_human (auto_reject_parked) brief approve requires workflow:approve_human + tasks:accept
    const { task: b2Task } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: proj1.id,
      title: "R2B2 Final Parked",
      templateId: simpleTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${b2Task.id}/start`, {})).status).toBe(200);
    const b2Stage = desk.store.workflow.listTaskStages(b2Task.id)[0]!;
    const b2Run = desk.store.tasks.getTask(b2Task.id)!.current_run_id!;
    const fullTok = await issueScoped(desk, auth, "R2Full", TOKEN_PERMISSIONS);
    const b2Sub = await agentJson(desk, fullTok.secret, "POST", `/api/agent/v1/tasks/${b2Task.id}/briefs`, {
      bottomLine: "Final parked brief",
      approvalEffect: "complete_stage",
      sections: [{ id: "s1", heading: "S", body: "B" }],
    });
    expect(b2Sub.status).toBe(201);
    const b2BriefId = ((await b2Sub.json()) as { brief: { id: string } }).brief.id;
    const nowIso = new Date().toISOString();
    desk.store.runs.updateStageRun(b2Run, { status: "waiting_human", auto_reject_parked: 1, updated_at: nowIso });
    desk.store.tasks.updateTask(b2Task.id, { workflow_state: "waiting_human", status: "awaiting_review", updated_at: nowIso });

    const decideAndAccept = await issueScoped(desk, auth, "R2DecideAccept", ["briefs:decide", "tasks:accept"]);
    const b2Denied = await agentJson(desk, decideAndAccept.secret, "POST", `/api/agent/v1/tasks/${b2Task.id}/briefs/${b2BriefId}/decide`, {
      action: "approve",
      expectedStageId: b2Stage.id,
      expectedRunId: b2Run,
      expectedRev: 1,
      expectedStatus: "pending_review",
    });
    expect(b2Denied.status).toBe(403);
    expect(await b2Denied.json()).toMatchObject({ error: { code: "insufficient_permission" } });
    expect(desk.store.reviewBriefs.getBrief(b2BriefId)?.status).toBe("pending_review");

    // R2-B3: allowAgentDispatch & allowAgentSubmitSetupProposal on start, create_template, bindPortableStages PATCH, and patch_task_workflow
    const wfOnly = await issueScoped(desk, auth, "R2WfOnly", ["tasks:read", "tasks:write", "workflow:write"]);
    const { task: b3StartTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: proj1.id,
      title: "R2B3 Custom Start Dispatch",
    })).json() as { task: { id: string } };
    const startDispatchDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b3StartTask.id}/start`, {
      stages: [{ name: "EvilDispatch", kind: "agent", position: 0, modelCandidates: modelCandidate(), allowAgentDispatch: true }],
    });
    expect(startDispatchDenied.status).toBe(403);
    expect(await startDispatchDenied.json()).toMatchObject({ error: { code: "insufficient_permission" } });

    const createDispatchTplDenied = await agentJson(desk, cfgOnly.secret, "POST", "/api/agent/v1/templates", {
      name: "SneakyDispatchTpl",
      catalogConnectionId: connectionId,
      stages: [{ name: "Disp", kind: "agent", position: 0, modelCandidates: modelCandidate(), allowAgentDispatch: true }],
    });
    expect(createDispatchTplDenied.status).toBe(403);

    // Create a template with privileged setup + dispatch stages via human, then try bindPortableStages hijack with config:write only
    const { template: privTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "PrivilegedTpl",
      catalogConnectionId: connectionId,
      stages: [
        { name: "SetupStage", kind: "agent", position: 0, promptTemplate: "Original setup", modelCandidates: modelCandidate(), allowAgentSubmitSetupProposal: true },
        { name: "NormalStage", kind: "agent", position: 1, promptTemplate: "Original normal", modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    })).json() as { template: { id: string; version: number } };
    // Omitting allowAgentSubmitSetupProposal on same-name stage causes bindPortableStages to inherit it -> editing promptTemplate must be 403!
    const hijackTpl = await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/templates/${privTpl.id}`, {
      version: privTpl.version,
      stages: [
        { name: "SetupStage", kind: "agent", position: 0, promptTemplate: "HIJACKED setup", modelCandidates: modelCandidate() },
        { name: "NormalStage", kind: "agent", position: 1, promptTemplate: "Original normal", modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    });
    expect(hijackTpl.status).toBe(403);
    // Editing ONLY the unrelated non-privileged stage while leaving SetupStage unchanged succeeds!
    const safeSiblingEdit = await agentJson(desk, cfgOnly.secret, "PATCH", `/api/agent/v1/templates/${privTpl.id}`, {
      version: privTpl.version,
      stages: [
        { name: "SetupStage", kind: "agent", position: 0, promptTemplate: "Original setup", modelCandidates: modelCandidate() },
        { name: "NormalStage", kind: "agent", position: 1, promptTemplate: "Updated normal", modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    });
    expect(safeSiblingEdit.status).toBe(200);

    // patch_task_workflow modifying promptTemplate of existing allow_agent_submit_setup_proposal=1 stage without setup_history:read -> 403
    const { task: b3PatchTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: proj1.id,
      title: "R2B3 Patch Setup Prompt",
      templateId: privTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${b3PatchTask.id}/start`, {})).status).toBe(200);
    const b3Stages = desk.store.workflow.listTaskStages(b3PatchTask.id);
    const b3Run = desk.store.tasks.getTask(b3PatchTask.id)!.current_run_id!;
    const hijackTaskStage = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b3PatchTask.id}/workflow/patch`, {
      reason: "hijack setup prompt",
      expectedStageId: b3Stages[0]!.id,
      expectedRunId: b3Run,
      ops: [{ op: "update_stage", stageId: b3Stages[0]!.id, fields: { promptTemplate: "HIJACKED" } }],
    });
    expect(hijackTaskStage.status).toBe(403);

    // R2-B4: dispatch_task on auto_advance=0 or waiting_human dispatch stage requires workflow:approve_human
    const { template: dispManualTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "ManualDispatch",
      catalogConnectionId: connectionId,
      stages: [{ name: "DispGate", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: false, allowAgentDispatch: true }],
    })).json() as { template: { id: string } };
    const { task: b4DispTask } = await (await humanJson(desk, auth, "POST", "/api/tasks", {
      projectId: proj1.id,
      title: "R2B4 Dispatch AutoAdvance0",
      templateId: dispManualTpl.id,
    })).json() as { task: { id: string } };
    expect((await humanJson(desk, auth, "POST", `/api/tasks/${b4DispTask.id}/start`, {})).status).toBe(200);
    const b4DispRun = desk.store.tasks.getTask(b4DispTask.id)!.current_run_id!;
    const b4DispDenied = await agentJson(desk, wfOnly.secret, "POST", `/api/agent/v1/tasks/${b4DispTask.id}/dispatch`, {
      action: "run_direct",
      expectedRunId: b4DispRun,
      reason: "bypass auto_advance=0 dispatch gate with manual tail",
      stages: [{ name: "Exec", kind: "agent", position: 0, modelCandidates: modelCandidate(), autoAdvance: false }],
    });
    expect(b4DispDenied.status).toBe(403);
    expect(await b4DispDenied.json()).toMatchObject({ error: { code: "insufficient_permission" } });

    // R2-I1: attach-session pre-checks permissions BEFORE hitting live Paseo (even with bogus non-existent agentId -> 403, not 404!)
    const { template: gateTpl } = await (await humanJson(desk, auth, "POST", "/api/templates", {
      name: "R2I1Gate",
      catalogConnectionId: connectionId,
      stages: [
        { name: "HumanGate", kind: "human_only", position: 0, autoAdvance: false },
        { name: "Dev", kind: "agent", position: 1, modelCandidates: modelCandidate(), autoAdvance: true },
      ],
    })).json() as { template: { id: string } };
    const gateStages = desk.store.templates.listWorkflowStages(gateTpl.id);
    const preCheckAttach = await agentJson(desk, wfOnly.secret, "POST", "/api/agent/v1/tasks", {
      projectId: proj1.id,
      title: "R2I1 PreCheck",
      templateId: gateTpl.id,
      attachSession: {
        connectionId,
        agentId: "agt_does_not_exist_anywhere",
        templateStageId: gateStages[1]!.id,
        mode: "adopt",
        sendPrompt: false,
      },
    });
    expect(preCheckAttach.status).toBe(403);
    expect(await preCheckAttach.json()).toMatchObject({ error: { code: "insufficient_permission" } });

    // R2-I3: POST /tasks with status="awaiting_review" + autoStart=true without tasks:accept returns 403 AND deletes orphan task
    const beforeTaskCount = desk.store.tasks.listTasks({ projectId: proj1.id }).length;
    const orphanDenied = await agentJson(desk, wfOnly.secret, "POST", "/api/agent/v1/tasks", {
      projectId: proj1.id,
      title: "R2I3 Must Not Persist",
      status: "awaiting_review",
      templateId: simpleTpl.id,
      autoStart: true,
    });
    expect(orphanDenied.status).toBe(403);
    expect(desk.store.tasks.listTasks({ projectId: proj1.id }).length).toBe(beforeTaskCount);
  });
});
