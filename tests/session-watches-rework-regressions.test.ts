import { afterEach, describe, expect, it } from "vitest";
import { TOKEN_PRESETS } from "@shared/token-permissions.js";
import { runToolCli } from "../cli/agent-tool.js";
import { reconcileInboxNotificationTasks } from "../server/domain/inbox-reconcile.js";
import { coordinatedWatchMessageId } from "../server/domain/session-watch-messages.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import {
  authed,
  boot,
  catalogConnectionFor,
  cleanup,
  FakeSession,
  login,
  sampleAgent,
} from "./helpers.js";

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

async function humanJson(desk: OpenedFolio, auth: Auth, method: string, pathname: string, body?: unknown) {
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
) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: OpenedFolio, token: string, method: string, params: unknown = {}) {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });
  const body = await res.json() as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  const text = body.result?.content?.[0]?.text ?? "";
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, isError: body.result?.isError === true, parsed };
}

async function setupEnv(options?: { session?: FakeSession; serverId?: string | null }) {
  const session = options?.session ?? new FakeSession();
  session.holdWaits = true;
  session.serverId = options && "serverId" in options ? (options.serverId ?? null) : "srv_host_a";
  const desk = await boot({ session, sessionWatchRetryDelaysMs: [10, 20, 40] });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  desk.sessionWatches.start();

  const projectRes = await humanJson(desk, auth, "POST", "/api/projects", {
    name: "WatchReworkProj",
    defaultConnectionId: connectionId,
    defaultCwd: "/work/app",
  });
  expect(projectRes.status).toBe(201);
  const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;

  const adminTokenRes = await humanJson(desk, auth, "POST", "/api/tokens", {
    name: "Admin Token",
    permissions: [...TOKEN_PRESETS.full_admin],
  });
  expect(adminTokenRes.status).toBe(201);
  const adminToken = (await adminTokenRes.json()) as { secret: string; token: { id: string } };

  return { desk, auth, session, connectionId, projectId, adminToken };
}

async function issueGrant(
  desk: OpenedFolio,
  auth: Auth,
  input: { connectionId: string; paseoAgentId: string; parentTokenId?: string | null },
) {
  const res = await humanJson(desk, auth, "POST", "/api/session-watches/grants", input);
  const json = await res.json() as { grant?: { id: string; serverId: string; paseoAgentId: string }; secret?: string; error?: { code: string } };
  return { status: res.status, grant: json.grant, secret: json.secret ?? "", error: json.error };
}

const NOW = () => new Date().toISOString();

function patchTask(desk: OpenedFolio, taskId: string, patch: Record<string, unknown>): void {
  desk.store.tasks.updateTask(taskId, { ...patch, updated_at: NOW() });
}

function patchRun(desk: OpenedFolio, runId: string, patch: Record<string, unknown>): void {
  desk.store.runs.updateStageRun(runId, { ...patch, updated_at: NOW() });
}

async function createTask(
  desk: OpenedFolio,
  token: string,
  projectId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/tasks", { projectId, title, ...extra });
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: { id: string } }).task.id;
}

describe("session watches rework regressions", () => {
  it("B1: rejects title/prefix aliases on grant issuance, subscribe, list, and delivery so recipient can never redirect to another agent", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    session.resolveByTitle = true;

    const agentA = "00000000-0000-4000-8000-00000000aa01";
    const agentB = "00000000-0000-4000-8000-00000000bb02";
    session.agents.push(
      sampleAgent({ id: agentA, title: "Shared Title", status: "idle" }),
      sampleAgent({ id: agentB, title: "Other Chat", status: "idle" }),
    );
    session.emitAgents();

    // Issuing by title alias or prefix alias MUST be rejected!
    const byTitle = await issueGrant(desk, auth, { connectionId, paseoAgentId: "Shared Title" });
    expect(byTitle.status).toBe(403);
    expect(byTitle.error?.code).toBe("session_watch_ineligible");

    const byPrefix = await issueGrant(desk, auth, { connectionId, paseoAgentId: agentA.slice(0, 12) });
    expect(byPrefix.status).toBe(403);
    expect(byPrefix.error?.code).toBe("session_watch_ineligible");

    // Exact canonical ID succeeds and binds strictly to agentA.
    const exact = await issueGrant(desk, auth, { connectionId, paseoAgentId: agentA });
    expect(exact.status).toBe(201);
    expect(exact.grant?.paseoAgentId).toBe(agentA);

    const taskId = await createTask(desk, adminToken.secret, projectId, "Alias target task");
    const sub = await mcpCall(desk, exact.secret, "tools/call", { name: "subscribe_task", arguments: { taskId } });
    expect(sub.isError).toBe(false);

    // If agentA disappears and agentB adopts agentA's old title, list and delivery MUST reject instead of redirecting to agentB!
    session.agents = [sampleAgent({ id: agentB, title: "Shared Title", status: "idle" })];
    session.emitAgents();

    const listAfter = await agentJson(desk, exact.secret, "GET", "/api/agent/v1/session-watches");
    expect(listAfter.status).toBe(403);

    patchTask(desk, taskId, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);
  });

  it("B2: isolates watches by real serverId, refuses delivery when live serverId is missing, and re-verifies archive/stage/revoke races after async inspectMessageDelivery", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv({ serverId: "srv_host_a" });
    const sharedAgentId = "00000000-0000-4000-8000-00000000cc01";
    session.agents.push(sampleAgent({ id: sharedAgentId, title: "Host Chat", status: "idle" }));
    session.emitAgents();

    const taskA = await createTask(desk, adminToken.secret, projectId, "Host A Confidential Task");
    const grantA = await issueGrant(desk, auth, { connectionId, paseoAgentId: sharedAgentId });
    expect(grantA.status).toBe(201);
    expect(grantA.grant?.serverId).toBe("srv_host_a");

    const subA = await mcpCall(desk, grantA.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskA } });
    expect(subA.isError).toBe(false);

    // Empty live serverId MUST refuse sending and NOT drop the watch prematurely.
    session.serverId = null;
    patchTask(desk, taskA, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    // Restore task to running & live serverId to srv_host_a, then switch real host to srv_host_b
    // while keeping connectionId, endpoint_generation, and paseoAgentId IDENTICAL!
    patchTask(desk, taskA, { status: "in_progress", workflow_state: "running" });
    session.serverId = "srv_host_b";
    desk.store.connections.updateConnection(connectionId, { server_id: "srv_host_b", updated_at: NOW() });

    const grantB = await issueGrant(desk, auth, { connectionId, paseoAgentId: sharedAgentId });
    expect(grantB.status).toBe(201);
    expect(grantB.grant?.serverId).toBe("srv_host_b");

    // Host B MUST NOT see or cancel Host A's watch!
    const listB = await mcpCall(desk, grantB.secret, "tools/call", { name: "list_task_subscriptions", arguments: {} });
    expect(listB.isError).toBe(false);
    expect((listB.parsed as { subscriptions: unknown[] }).subscriptions).toHaveLength(0);

    const unsubB = await mcpCall(desk, grantB.secret, "tools/call", { name: "unsubscribe_task", arguments: { taskId: taskA } });
    expect(unsubB.isError).toBe(false);
    expect(unsubB.parsed).toMatchObject({ unsubscribed: true, wasActive: false, taskId: taskA });

    // Host A's grant MUST be rejected with endpoint_changed.
    const listA = await agentJson(desk, grantA.secret, "GET", "/api/agent/v1/session-watches");
    expect(listA.status).toBe(403);

    // Post-async race: archive during inspectMessageDelivery (before returning not_found) MUST abort send!
    const taskArchiveRace = await createTask(desk, adminToken.secret, projectId, "Archive race task");
    await mcpCall(desk, grantB.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskArchiveRace } });
    session.deliveryInspectOverride = async () => {
      const target = session.agents.find((a) => a.id === sharedAgentId)!;
      target.archivedAt = NOW();
      session.emitAgents();
      return { status: "not_found" };
    };
    patchTask(desk, taskArchiveRace, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    // Post-async race: binding recipient to a stage_run during inspectMessageDelivery MUST abort send!
    const agentStageRace = "00000000-0000-4000-8000-00000000cc02";
    session.agents.push(sampleAgent({ id: agentStageRace, title: "Soon Stage", status: "idle" }));
    session.emitAgents();
    const grantStageRace = await issueGrant(desk, auth, { connectionId, paseoAgentId: agentStageRace });
    const taskStageRace = await createTask(desk, adminToken.secret, projectId, "Stage bind race task", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Go",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grantStageRace.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskStageRace } });
    const runId = desk.store.tasks.getTask(taskStageRace)!.current_run_id!;
    session.deliveryInspectOverride = async () => {
      patchRun(desk, runId, { connection_id: connectionId, paseo_agent_id: agentStageRace });
      return { status: "not_found" };
    };
    patchTask(desk, taskStageRace, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);
  });

  it("B3: coordinates legacy blocked->done without swallowing completion, prevents 5s round-2 swallow, and deduplicates reverse/simultaneous races", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    session.enforceReceiptConflict = true;
    const sessionA = "00000000-0000-4000-8000-00000000dd01";
    session.agents.push(sampleAgent({ id: sessionA, title: "Legacy Coord Chat", status: "idle" }));
    session.emitAgents();
    const grant = await issueGrant(desk, auth, { connectionId, paseoAgentId: sessionA });

    // Case 1: Legacy plugin already sent blocked with folio-wake:<taskId>:<agentId>, then blocked -> in_progress -> done!
    const taskBlockedDone = await createTask(desk, adminToken.secret, projectId, "Blocked then done task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskBlockedDone } });

    // Preset legacy blocked wake (as if legacy plugin delivered it as soon as blocked entered)
    session.timelineMessageIds.set(sessionA, [{
      clientMessageId: `folio-wake:${taskBlockedDone}:${sessionA}`,
      text: `[Folio 任务已阻塞] Blocked then done task (${taskBlockedDone})`,
      timestamp: new Date(Date.now() + 250).toISOString(),
    }]);
    patchTask(desk, taskBlockedDone, { status: "blocked", workflow_state: "blocked" });
    reconcileInboxNotificationTasks(desk.store, [taskBlockedDone]);
    await desk.sessionWatches.drainOnce();
    // Folio recognized legacy blocked wake -> 0 duplicate blocked sends!
    expect(session.sends.filter((s) => s.text.includes(taskBlockedDone))).toHaveLength(0);

    // Recover blocked -> in_progress -> done
    patchTask(desk, taskBlockedDone, { status: "in_progress", workflow_state: "running" });
    reconcileInboxNotificationTasks(desk.store, [taskBlockedDone]);
    patchTask(desk, taskBlockedDone, { status: "done", workflow_state: "completed", completed_at: new Date(Date.now() + 500).toISOString() });
    reconcileInboxNotificationTasks(desk.store, [taskBlockedDone]);
    await desk.sessionWatches.drainOnce();
    // Folio MUST detect folio-wake slot was occupied by blocked, switch to folio-watch:..., and deliver completion!
    const doneSends = session.sends.filter((s) => s.text.includes(taskBlockedDone));
    expect(doneSends).toHaveLength(1);
    expect(doneSends[0]!.text).toContain("任务已完成");
    expect(doneSends[0]!.messageId).toMatch(/^folio-watch:/);

    // Case 2: Previous round folio-wake-human within 5s MUST NOT swallow round 2!
    const taskReenter = await createTask(desk, adminToken.secret, projectId, "Fast reenter task", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Go",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskReenter } });
    const reRunId = desk.store.tasks.getTask(taskReenter)!.current_run_id!;

    // Round 1 enters at T0 (after subscribe) and legacy sends human wake at T0+10ms
    const t0 = Date.now() + 100;
    const listA = session.timelineMessageIds.get(sessionA) ?? [];
    listA.push({
      clientMessageId: `folio-wake-human:${taskReenter}:${sessionA}:e1-deadbeef`,
      text: `[Folio 任务等待人工] Fast reenter task (${taskReenter})\n关注原因：待补交付（awaiting_delivery）`,
      timestamp: new Date(t0 + 10).toISOString(),
    });
    session.timelineMessageIds.set(sessionA, listA);
    patchRun(desk, reRunId, { status: "awaiting_delivery" });
    patchTask(desk, taskReenter, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskReenter], { now: new Date(t0).toISOString() });
    await desk.sessionWatches.drainOnce();
    expect(session.sends.filter((s) => s.text.includes(taskReenter))).toHaveLength(0);

    // Recover and re-enter round 2 within 2 seconds (< 5s!)
    patchRun(desk, reRunId, { status: "running" });
    patchTask(desk, taskReenter, { workflow_state: "running" });
    reconcileInboxNotificationTasks(desk.store, [taskReenter], { now: new Date(t0 + 500).toISOString() });
    patchRun(desk, reRunId, { status: "awaiting_delivery" });
    patchTask(desk, taskReenter, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskReenter], { now: new Date(t0 + 1_500).toISOString() });
    await desk.sessionWatches.drainOnce();
    expect(session.sends.filter((s) => s.text.includes(taskReenter))).toHaveLength(1);

    // Case 3: Reverse order (Folio sends completed FIRST -> legacy plugin sends same folio-wake ID -> Paseo rejects conflict, 1 total message!)
    const taskReverse = await createTask(desk, adminToken.secret, projectId, "Reverse order task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskReverse } });
    patchTask(desk, taskReverse, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();

    const reverseSends = session.sends.filter((s) => s.text.includes(taskReverse));
    expect(reverseSends).toHaveLength(1);
    expect(reverseSends[0]!.messageId).toBe(`folio-wake:${taskReverse}:${sessionA}`);

    await expect(session.send(sessionA, `[Folio 任务已完成] Reverse order task (${taskReverse})`, {
      messageId: `folio-wake:${taskReverse}:${sessionA}`,
      activeTurnBehavior: "queue",
    })).rejects.toThrow(/agent_request_key_conflict/);
    expect(session.sends.filter((s) => s.text.includes(taskReverse))).toHaveLength(1);

    // Case 4: Reverse order for episode-1 human attention coordinated ID!
    const taskHumanRev = await createTask(desk, adminToken.secret, projectId, "Human reverse task", {
      autoStart: true,
      stages: [{
        name: "Review",
        position: 0,
        kind: "agent",
        autoAdvance: false,
        promptTemplate: "Review",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskHumanRev } });
    const revTaskRow = desk.store.tasks.getTask(taskHumanRev)!;
    patchRun(desk, revTaskRow.current_run_id!, { status: "awaiting_delivery" });
    patchTask(desk, taskHumanRev, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskHumanRev]);
    await desk.sessionWatches.drainOnce();

    const expectedHumanId = coordinatedWatchMessageId({
      taskId: taskHumanRev,
      paseoAgentId: sessionA,
      kind: "attention",
      reason: "awaiting_delivery",
      round: 1,
      stageId: revTaskRow.current_stage_id,
      stageName: "Review",
      runId: revTaskRow.current_run_id,
    });
    expect(expectedHumanId).toMatch(/^folio-wake-human:/);
    const humanRevSends = session.sends.filter((s) => s.text.includes(taskHumanRev));
    expect(humanRevSends).toHaveLength(1);
    expect(humanRevSends[0]!.messageId).toBe(expectedHumanId);
    await expect(session.send(sessionA, `[Folio 任务等待人工] Human reverse task (${taskHumanRev})`, {
      messageId: expectedHumanId!,
      activeTurnBehavior: "queue",
    })).rejects.toThrow(/agent_request_key_conflict/);

    // Case 5: Simultaneous race (legacy wins before Folio's send -> Folio gets agent_request_key_conflict -> confirms legacy with 0 extra sends!)
    const taskSimul = await createTask(desk, adminToken.secret, projectId, "Simultaneous race task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskSimul } });
    let injectedLegacy = false;
    session.onSendStarted = () => {
      if (injectedLegacy) return;
      injectedLegacy = true;
      const items = session.timelineMessageIds.get(sessionA) ?? [];
      items.push({
        clientMessageId: `folio-wake:${taskSimul}:${sessionA}`,
        text: `[Folio 任务已完成] Simultaneous race task (${taskSimul})`,
        timestamp: new Date(Date.now() + 200).toISOString(),
      });
      session.timelineMessageIds.set(sessionA, items);
    };
    patchTask(desk, taskSimul, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    session.onSendStarted = null;
    expect(session.sends.filter((s) => s.text.includes(taskSimul))).toHaveLength(0);
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskSimul)).toHaveLength(0);

    // Case 6 (B3-key-conflict-loop regression): Older occupied folio-wake outside timeline window ->
    // inspectMessageDelivery returns not_found, send() throws agent_request_key_conflict ->
    // MUST switch to unique folio-watch:... and deliver once without tight looping!
    const taskOldConflict = await createTask(desk, adminToken.secret, projectId, "Off-window conflict task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskOldConflict } });
    session.deliveryInspectOverride = () => ({ status: "not_found" });
    session.sendScript.push(Object.assign(new Error("agent_request_key_conflict"), { code: "agent_request_key_conflict" }));
    patchTask(desk, taskOldConflict, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    session.deliveryInspectOverride = null;
    const conflictSends = session.sends.filter((s) => s.text.includes(taskOldConflict));
    expect(conflictSends).toHaveLength(1);
    expect(conflictSends[0]!.messageId).toMatch(/^folio-watch:/);
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskOldConflict)).toHaveLength(0);
  });

  it("B4: preserves unconfirmed across offline/reconnect, supersedes unconfirmed attention on done, avoids stale completion on reopen, and paginates >200 events", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-00000000ee01";
    session.agents.push(sampleAgent({ id: sessionA, title: "Receipt Chat", status: "idle" }));
    session.emitAgents();
    const grant = await issueGrant(desk, auth, { connectionId, paseoAgentId: sessionA });

    // Case 1: send throws outcome=unknown -> next retry offline -> MUST STAY unconfirmed -> reconnect with unknown inspection -> 0 sends!
    const taskOffline = await createTask(desk, adminToken.secret, projectId, "Offline unconfirmed task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskOffline } });
    session.sendScript.push(Object.assign(new Error("Lost socket"), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" }));
    session.deliveryInspectOverride = () => ({ status: "unknown" });

    patchTask(desk, taskOffline, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskOffline)[0]!.pending_state).toBe("unconfirmed");

    // Go offline and attempt retry -> MUST stay unconfirmed (never downgrade to retry)!
    session.state = { status: "disconnected" };
    desk.store.sessionWatches.requeueConnectionPending(connectionId, new Date(Date.now() - 1000).toISOString());
    await desk.sessionWatches.drainOnce();
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskOffline)[0]!.pending_state).toBe("unconfirmed");

    // Reconnect cleanly while inspection still returns unknown -> MUST NOT blind-resend!
    await desk.bridge.watch(connectionId);
    desk.store.sessionWatches.requeueConnectionPending(connectionId, new Date(Date.now() - 1000).toISOString());
    await desk.sessionWatches.drainOnce();
    expect(session.sends.filter((s) => s.text.includes(taskOffline))).toHaveLength(0);
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskOffline)[0]!.pending_state).toBe("unconfirmed");

    // Case 2: Stuck unconfirmed old attention MUST NOT block subsequent done!
    const taskBlockedDone = await createTask(desk, adminToken.secret, projectId, "Unconfirmed attention then done", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Go",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    const sub2 = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskBlockedDone } });
    expect(sub2.isError).toBe(false);
    const runId2 = desk.store.tasks.getTask(taskBlockedDone)!.current_run_id!;
    session.sendScript.push(Object.assign(new Error("Timeout"), { code: "TIMEOUT", outcome: "unknown" }));
    patchRun(desk, runId2, { status: "awaiting_delivery" });
    patchTask(desk, taskBlockedDone, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskBlockedDone]);
    await desk.sessionWatches.drainOnce();
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskBlockedDone)[0]!.pending_state).toBe("unconfirmed");

    // Now task completes while attention inspection keeps returning unknown -> done supersedes & delivers!
    session.deliveryInspectOverride = () => ({ status: "not_found" });
    patchRun(desk, runId2, { status: "delivered", delivery_summary: "完成回归修复" });
    patchTask(desk, taskBlockedDone, { status: "done", workflow_state: "completed" });
    reconcileInboxNotificationTasks(desk.store, [taskBlockedDone]);
    await desk.sessionWatches.drainOnce();
    const supersedes = session.sends.filter((s) => s.text.includes(taskBlockedDone));
    expect(supersedes).toHaveLength(1);
    expect(supersedes[0]!.text).toContain("任务已完成");
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskBlockedDone)).toHaveLength(0);

    // Case 3: Completed with unconfirmed receipt, then reopened to in_progress -> not_found MUST NOT send "任务已完成" or archive watch!
    session.deliveryInspectOverride = null;
    const taskReopen = await createTask(desk, adminToken.secret, projectId, "Reopen after unconfirmed done");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskReopen } });
    session.sendScript.push(Object.assign(new Error("Timeout"), { code: "TIMEOUT", outcome: "unknown" }));
    patchTask(desk, taskReopen, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskReopen)[0]!.pending_state).toBe("unconfirmed");

    // Reopen directly in DB (even before reconcile runs) and drain -> MUST NOT send stale completion!
    desk.store.db.prepare("UPDATE tasks SET status = 'in_progress', workflow_state = 'running', completed_at = NULL WHERE id = ?").run(taskReopen);
    desk.store.sessionWatches.requeueConnectionPending(connectionId, new Date(Date.now() - 1000).toISOString());
    await desk.sessionWatches.drainOnce();
    expect(session.sends.filter((s) => s.text.includes(taskReopen))).toHaveLength(0);
    const activeAfterReopen = desk.store.sessionWatches.listActiveWatchesForTask(taskReopen);
    expect(activeAfterReopen).toHaveLength(1);
    expect(activeAfterReopen[0]!.pending_state).toBe("idle");

    // Case 3b (B4-unconfirmed-refining regression): Unconfirmed round 1 receiving a new inbox.entered for
    // the same cycleKey MUST advance to round 2 with a distinct folio-watch:... ID instead of resetting e1 to queued!
    const taskUnconfirmedRefine = await createTask(desk, adminToken.secret, projectId, "Unconfirmed refine task", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Go",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskUnconfirmedRefine } });
    const refRunId = desk.store.tasks.getTask(taskUnconfirmedRefine)!.current_run_id!;
    session.deliveryInspectOverride = () => ({ status: "unknown" });
    session.sendScript.push(Object.assign(new Error("Timeout"), { code: "TIMEOUT", outcome: "unknown" }));
    patchRun(desk, refRunId, { status: "awaiting_delivery" });
    patchTask(desk, taskUnconfirmedRefine, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskUnconfirmedRefine]);
    await desk.sessionWatches.drainOnce();
    const beforeRefine = desk.store.sessionWatches.listActiveWatchesForTask(taskUnconfirmedRefine)[0]!;
    expect(beforeRefine.pending_state).toBe("unconfirmed");
    expect(beforeRefine.pending_round).toBe(1);
    const prevMsgId = beforeRefine.pending_message_id!;

    // Append a new inbox.entered event for the same cycleKey while round 1 is still unconfirmed
    desk.store.workflow.appendTaskEvent({
      type: "inbox.entered",
      taskId: taskUnconfirmedRefine,
      projectId,
      stageId: desk.store.tasks.getTask(taskUnconfirmedRefine)!.current_stage_id,
      stageRunId: refRunId,
      at: NOW(),
      payload: { reason: "awaiting_delivery" },
    });
    desk.sessionWatches.reconcileTask(taskUnconfirmedRefine);
    const afterRefine = desk.store.sessionWatches.listActiveWatchesForTask(taskUnconfirmedRefine)[0]!;
    expect(afterRefine.pending_round).toBe(2);
    expect(afterRefine.pending_message_id).not.toBe(prevMsgId);
    expect(afterRefine.pending_message_id).toMatch(/^folio-watch:/);
    session.deliveryInspectOverride = null;

    // Case 4: > 200 task events recovery across restart!
    const taskMany = await createTask(desk, adminToken.secret, projectId, "Many events task");
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskMany } });
    const dataDir = desk.dataDir;
    await desk.close();
    opened.pop();

    const session2 = new FakeSession();
    session2.holdWaits = true;
    session2.serverId = "srv_host_a";
    session2.agents.push(sampleAgent({ id: sessionA, title: "Receipt Chat", status: "idle" }));
    const desk2 = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
      { opener: () => session2, serveClient: false, sessionWatchRetryDelaysMs: [10, 20] },
    );
    opened.push({ root: dataDir, close: () => desk2.close() });

    desk2.store.transaction(() => {
      for (let i = 0; i < 230; i += 1) {
        desk2.store.workflow.appendTaskEvent({
          type: "comment.added",
          taskId: taskMany,
          projectId,
          stageId: null,
          stageRunId: null,
          at: NOW(),
          payload: { index: i },
        });
      }
      desk2.store.tasks.updateTask(taskMany, { status: "done", workflow_state: "completed", updated_at: NOW() });
    });
    await desk2.bridge.watch(connectionId);
    desk2.sessionWatches.start();
    await desk2.sessionWatches.drainOnce();
    expect(session2.sends.filter((s) => s.text.includes(taskMany))).toHaveLength(1);
    expect(desk2.store.sessionWatches.listActiveWatchesForTask(taskMany)).toHaveLength(0);
  });

  it("B5 + CLI: surfaces redacted/capped completion delivery summary, coalesces repeat subscribe with paused pending alert, and supports real CLI create_task -> subscribe_task", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-00000000ff01";
    session.agents.push(sampleAgent({ id: sessionA, title: "Summary Chat", status: "idle" }));
    session.emitAgents();
    const grant = await issueGrant(desk, auth, { connectionId, paseoAgentId: sessionA });

    // B5-a: Real delivery summary (redacted & length-capped) on BOTH push AND initial subscribe read!
    const fakeSecret = ["desk", "secret", "value", "1234567890abcdef"].join("_");
    const longBody = `部署验证通过，核心指标提升 42%，包含敏感凭据 ${fakeSecret} ${"x".repeat(420)}`;
    const taskWithSummary = await createTask(desk, adminToken.secret, projectId, "Summary task", {
      autoStart: true,
      stages: [{
        name: "Release",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Release",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskWithSummary } });
    const sumRunId = desk.store.tasks.getTask(taskWithSummary)!.current_run_id!;
    patchRun(desk, sumRunId, { status: "delivered", delivery_summary: longBody });
    patchTask(desk, taskWithSummary, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();

    const pushMsg = session.sends.find((s) => s.text.includes(taskWithSummary))!;
    expect(pushMsg.text).toContain("部署验证通过，核心指标提升 42%");
    expect(pushMsg.text).not.toContain(fakeSecret);
    expect(pushMsg.text).toContain("…");

    // Initial subscribe on already-completed task returns the same redacted, capped result summary!
    const initialDone = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskWithSummary } });
    const doneProgress = (initialDone.parsed as { alreadyTerminal: boolean; progress: { summary: string } });
    expect(doneProgress.alreadyTerminal).toBe(true);
    expect(doneProgress.progress.summary).toContain("部署验证通过，核心指标提升 42%");
    expect(doneProgress.progress.summary).not.toContain(fakeSecret);

    // Fallback when delivery_summary is absent
    const taskNoSummary = await createTask(desk, adminToken.secret, projectId, "No summary done");
    patchTask(desk, taskNoSummary, { status: "done", workflow_state: "completed" });
    const initialFallback = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskNoSummary } });
    expect((initialFallback.parsed as { progress: { summary: string } }).progress.summary).toBe("任务已完成。");

    // B5-b: Repeat subscribe while pending attention is paused inside inspectMessageDelivery MUST coalesce (0 duplicate push) and still notify next round!
    const taskRepeat = await createTask(desk, adminToken.secret, projectId, "Repeat subscribe task", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Go",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskRepeat } });
    const repRunId = desk.store.tasks.getTask(taskRepeat)!.current_run_id!;

    let releaseInspect!: () => void;
    let inspectEntered!: () => void;
    const inspectStarted = new Promise<void>((resolve) => { inspectEntered = resolve; });
    session.deliveryInspectOverride = async () => {
      inspectEntered();
      await new Promise<void>((resolve) => { releaseInspect = resolve; });
      return { status: "not_found" };
    };

    patchRun(desk, repRunId, { status: "awaiting_delivery" });
    patchTask(desk, taskRepeat, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskRepeat]);

    await inspectStarted;
    // Repeat subscribe gets needsAttention=true immediately and atomically aligns the pending same-round alert!
    const repeatSub = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskRepeat } });
    expect((repeatSub.parsed as { alreadySubscribed: boolean; progress: { needsAttention: boolean } })).toMatchObject({
      alreadySubscribed: true,
      progress: { needsAttention: true },
    });

    releaseInspect();
    session.deliveryInspectOverride = null;
    await desk.sessionWatches.drainOnce();
    // 0 duplicate push for the round already returned by repeat subscribe!
    expect(session.sends.filter((s) => s.text.includes(taskRepeat))).toHaveLength(0);

    // Recover and re-enter a NEW round -> MUST notify once!
    patchRun(desk, repRunId, { status: "running" });
    patchTask(desk, taskRepeat, { workflow_state: "running" });
    reconcileInboxNotificationTasks(desk.store, [taskRepeat]);
    patchRun(desk, repRunId, { status: "awaiting_delivery" });
    patchTask(desk, taskRepeat, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskRepeat]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends.filter((s) => s.text.includes(taskRepeat))).toHaveLength(1);

    // Real CLI create_task -> subscribe_task -> list_task_subscriptions + help text accuracy
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(desk.app.request(url, init));
    };
    const runCli = async (argv: string[], token: string) => {
      let stdout = "";
      let stderr = "";
      const code = await runToolCli(argv, {
        env: { FOLIO_BASE_URL: "http://localhost", FOLIO_TOKEN: token },
        cwd: "/tmp",
        homedir: "/tmp",
        stdout: { write: (chunk) => { stdout += chunk; } },
        stderr: { write: (chunk) => { stderr += chunk; } },
        fetchImpl,
      });
      return { code, stdout, stderr };
    };

    const help = await runCli(["--help"], grant.secret);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("folio_run_ / folio_watch_");

    const cliCreated = await runCli(
      ["call", "create_task", JSON.stringify({ projectId, title: "Real CLI Created Task" })],
      adminToken.secret,
    );
    expect(cliCreated.code).toBe(0);
    const createdTaskId = (JSON.parse(cliCreated.stdout) as { task: { id: string } }).task.id;

    const cliSub = await runCli(["call", "subscribe_task", JSON.stringify({ taskId: createdTaskId })], grant.secret);
    expect(cliSub.code).toBe(0);
    expect(JSON.parse(cliSub.stdout)).toMatchObject({ subscribed: true, created: true });

    const cliList = await runCli(["call", "list_task_subscriptions", "{}"], grant.secret);
    expect(cliList.code).toBe(0);
    const listedIds = (JSON.parse(cliList.stdout) as { subscriptions: Array<{ taskId: string }> }).subscriptions.map((s) => s.taskId);
    expect(listedIds).toContain(createdTaskId);
  });
});
