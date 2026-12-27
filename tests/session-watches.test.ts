import { afterEach, describe, expect, it } from "vitest";
import { FOLIO_SOURCE_AGENT_HEADER } from "@shared/dto/common.js";
import { TOKEN_PRESETS } from "@shared/token-permissions.js";
import { runToolCli } from "../cli/agent-tool.js";
import { reconcileInboxNotificationTasks } from "../server/domain/inbox-reconcile.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { redactSensitiveText } from "../server/redact.js";
import {
  authed,
  bindRunToken,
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
  extraHeaders: Record<string, string> = {},
) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(
  desk: OpenedFolio,
  token: string,
  method: string,
  params: unknown = {},
  extraHeaders: Record<string, string> = {},
) {
  const res = await agentJson(
    desk,
    token,
    "POST",
    "/api/agent/v1/mcp",
    { jsonrpc: "2.0", id: 1, method, params },
    extraHeaders,
  );
  const body = await res.json() as {
    result?: {
      tools?: Array<{ name: string }>;
      content?: Array<{ text?: string }>;
      isError?: boolean;
    };
    error?: { code?: number; message?: string };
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
  return { status: res.status, body, isError: body.result?.isError === true, parsed };
}

async function setupEnv(options?: { session?: FakeSession; serverId?: string }) {
  const session = options?.session ?? new FakeSession();
  session.holdWaits = true;
  session.serverId = options?.serverId ?? "srv_host_1";
  const desk = await boot({ session, sessionWatchRetryDelaysMs: [10, 20, 40] });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connectionId = catalogConnectionFor(desk.store);
  await desk.bridge.watch(connectionId);
  desk.sessionWatches.start();

  const projectRes = await humanJson(desk, auth, "POST", "/api/projects", {
    name: "WatchProj",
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

  const readonlyTokenRes = await humanJson(desk, auth, "POST", "/api/tokens", {
    name: "Readonly Token",
    permissions: [...TOKEN_PRESETS.readonly],
  });
  expect(readonlyTokenRes.status).toBe(201);
  const readonlyToken = (await readonlyTokenRes.json()) as { secret: string; token: { id: string } };

  return { desk, auth, session, connectionId, projectId, adminToken, readonlyToken };
}

async function issueWatchGrant(
  desk: OpenedFolio,
  auth: Auth,
  input: { connectionId: string; paseoAgentId: string; parentTokenId?: string | null; expiresAt?: string | null },
) {
  const res = await humanJson(desk, auth, "POST", "/api/session-watches/grants", input);
  const json = await res.json() as { grant?: { id: string }; secret?: string; error?: { code: string } };
  return { status: res.status, grant: json.grant, secret: json.secret ?? "", error: json.error };
}

const NOW = () => new Date().toISOString();

function patchTask(desk: OpenedFolio, taskId: string, patch: Record<string, unknown>): void {
  desk.store.tasks.updateTask(taskId, { ...patch, updated_at: NOW() });
}

function patchRun(desk: OpenedFolio, runId: string, patch: Record<string, unknown>): void {
  desk.store.runs.updateStageRun(runId, { ...patch, updated_at: NOW() });
}

async function createTaskViaApi(
  desk: OpenedFolio,
  token: string,
  projectId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await agentJson(desk, token, "POST", "/api/agent/v1/tasks", {
    projectId,
    title,
    ...extra,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { task: { id: string } }).task.id;
}

describe("ordinary session task subscriptions", () => {
  it("AC-5 / Gate-1: rejects unverified desk_ tokens, source headers, self-reported agentId, stage tokens, and ineligible sessions; enforces strict least privilege", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken, readonlyToken } = await setupEnv();
    const ordinaryA = "00000000-0000-4000-8000-0000000000a1";
    const ordinaryB = "00000000-0000-4000-8000-0000000000b2";
    const archivedId = "00000000-0000-4000-8000-0000000000c3";
    const backgroundId = "00000000-0000-4000-8000-0000000000d4";
    const stageLabeledId = "00000000-0000-4000-8000-0000000000e5";

    session.agents.push(
      sampleAgent({ id: ordinaryA, title: "Chat A", status: "idle" }),
      sampleAgent({ id: ordinaryB, title: "Chat B", status: "idle" }),
      sampleAgent({ id: archivedId, title: "Archived", status: "idle", archivedAt: "2026-12-27T00:00:00.000Z" }),
      sampleAgent({ id: backgroundId, title: "Background", status: "idle", background: true }),
      sampleAgent({ id: stageLabeledId, title: "Stage", status: "running", labels: { "folio.task_id": "tsk_stage" } }),
    );
    session.emitAgents();

    const taskId = await createTaskViaApi(desk, adminToken.secret, projectId, "Auth guard task");

    // 1. Plain desk_ token with spoofed x-folio-source-agent-id header MUST fail closed (403 session_identity_unverified).
    const spoofRest = await agentJson(
      desk,
      adminToken.secret,
      "POST",
      "/api/agent/v1/session-watches",
      { taskId },
      { [FOLIO_SOURCE_AGENT_HEADER]: ordinaryB },
    );
    expect(spoofRest.status).toBe(403);
    expect(((await spoofRest.json()) as { error: { code: string } }).error.code).toBe("session_identity_unverified");

    const spoofMcp = await mcpCall(
      desk,
      adminToken.secret,
      "tools/call",
      { name: "subscribe_task", arguments: { taskId } },
      { [FOLIO_SOURCE_AGENT_HEADER]: ordinaryB },
    );
    expect(spoofMcp.isError).toBe(true);
    expect(spoofMcp.parsed).toMatchObject({ status: 403, code: "session_identity_unverified" });

    // 2. Grant issuance rejects archived, background, stage-labeled, and missing agents.
    for (const badId of [archivedId, backgroundId, stageLabeledId, "00000000-0000-4000-8000-0000000000ff"]) {
      const issued = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: badId });
      expect(issued.status).toBe(403);
      expect(issued.error?.code).toBe("session_watch_ineligible");
    }

    // 3. Grant issuance rejects a parent token without tasks:read.
    const noReadTokenRes = await humanJson(desk, auth, "POST", "/api/tokens", {
      name: "Events Only",
      permissions: ["events:read"],
    });
    const noReadTokenId = ((await noReadTokenRes.json()) as { token: { id: string } }).token.id;
    const noReadGrant = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: ordinaryA,
      parentTokenId: noReadTokenId,
    });
    expect(noReadGrant.status).toBe(403);

    // 4. Verified grant for Session A exposes ONLY the 3 watch tools, forbids target overrides, and forbids task/workflow mutations.
    const grantA = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: ordinaryA,
      parentTokenId: readonlyToken.token.id,
    });
    expect(grantA.status).toBe(201);
    expect(grantA.secret.startsWith("folio_watch_")).toBe(true);

    const listedTools = await mcpCall(desk, grantA.secret, "tools/list");
    expect(listedTools.body.result?.tools?.map((t) => t.name)).toEqual([
      "subscribe_task",
      "list_task_subscriptions",
      "unsubscribe_task",
    ]);

    // Attempting to impersonate Session B via args.agentId is rejected.
    const overrideAttempt = await mcpCall(desk, grantA.secret, "tools/call", {
      name: "subscribe_task",
      arguments: { taskId, agentId: ordinaryB },
    });
    expect(overrideAttempt.isError).toBe(true);
    expect(overrideAttempt.parsed).toMatchObject({ status: 400, code: "bad_field" });

    // Attempting to access unrelated routes or workflow/approval tools is strictly forbidden.
    const forbiddenTaskList = await agentJson(desk, grantA.secret, "GET", "/api/agent/v1/tasks");
    expect(forbiddenTaskList.status).toBe(403);
    const forbiddenApprove = await mcpCall(desk, grantA.secret, "tools/call", {
      name: "approve_stage",
      arguments: { taskId, stageId: "stg_1" },
    });
    expect(forbiddenApprove.isError).toBe(true);
    expect(forbiddenApprove.parsed).toMatchObject({ status: 403, code: "forbidden" });

    // 5. Stage folio_run_ token cannot subscribe as an ordinary session.
    const stageTaskId = await createTaskViaApi(desk, adminToken.secret, projectId, "Stage task", {
      autoStart: true,
      stages: [{
        name: "Dev",
        position: 0,
        kind: "agent",
        autoAdvance: true,
        promptTemplate: "Do work",
        modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
      }],
    });
    const startedTask = desk.store.tasks.getTask(stageTaskId)!;
    const runToken = bindRunToken(desk.store, startedTask.current_run_id!);
    const runSub = await mcpCall(desk, runToken, "tools/call", {
      name: "subscribe_task",
      arguments: { taskId },
    });
    expect(runSub.isError).toBe(true);
    expect(runSub.parsed).toMatchObject({ status: 403, code: "forbidden" });

    // 6. Redaction covers folio_watch_ tokens (constructed dynamically at runtime).
    const syntheticWatchSecret = ["folio", "watch", "syntheticSample987654321"].join("_");
    expect(redactSensitiveText(`leaked=${syntheticWatchSecret}`)).not.toContain(syntheticWatchSecret);
    expect(redactSensitiveText(`leaked=${syntheticWatchSecret}`)).toContain("[REDACTED]");
  });

  it("AC-1 & AC-2: one session subscribes to and lists two existing tasks via CLI/MCP, two sessions stay isolated, idempotent repeat, immediate attention & terminal outcomes", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken, readonlyToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-000000000101";
    const sessionB = "00000000-0000-4000-8000-000000000102";
    session.agents.push(
      sampleAgent({ id: sessionA, title: "Session A", status: "idle" }),
      sampleAgent({ id: sessionB, title: "Session B", status: "idle" }),
    );
    session.emitAgents();

    // Task 1: CLI/API created unstaged task (not created by plugin)
    const task1 = await createTaskViaApi(desk, adminToken.secret, projectId, "CLI created task");
    // Task 2: Custom workflow already running mid-flight (human stage -> agent stage)
    const task2 = await createTaskViaApi(desk, adminToken.secret, projectId, "Custom workflow task", {
      autoStart: true,
      stages: [
        { name: "Review Gate", position: 0, kind: "human_only", autoAdvance: true, promptTemplate: "Review" },
        {
          name: "Build",
          position: 1,
          kind: "agent",
          autoAdvance: true,
          promptTemplate: "Build",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
      ],
    });
    // Task 3: Already done (unstaged tasks move to awaiting_review then POST /accept); Task 4: Already closed
    const taskDone = await createTaskViaApi(desk, adminToken.secret, projectId, "Already completed task");
    const reviewDone = await humanJson(desk, auth, "PATCH", `/api/tasks/${taskDone}`, { status: "awaiting_review" });
    expect(reviewDone.status).toBe(200);
    const acceptDone = await humanJson(desk, auth, "POST", `/api/tasks/${taskDone}/accept`, {});
    expect(acceptDone.status).toBe(200);
    const taskClosed = await createTaskViaApi(desk, adminToken.secret, projectId, "Already closed task");
    const closeRes = await humanJson(desk, auth, "POST", `/api/tasks/${taskClosed}/close`, { reason: "No longer needed" });
    expect(closeRes.status).toBe(200);

    const grantA = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: sessionA,
      parentTokenId: readonlyToken.token.id,
    });
    const grantB = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: sessionB,
      parentTokenId: readonlyToken.token.id,
    });

    // Exercise via `folio tool call` CLI entry point directly!
    const runCli = async (token: string, argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runToolCli(argv, {
        env: { FOLIO_BASE_URL: "http://localhost", FOLIO_TOKEN: token },
        cwd: "/tmp",
        homedir: "/tmp",
        stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
        stderr: { write: (chunk) => { stderr += String(chunk); return true; } },
        fetchImpl: (input, init) => Promise.resolve(desk.app.request(input, init)),
      });
      return { code, stdout, stderr };
    };

    // Session A subscribes to Task 1 and Task 2 via CLI
    const subA1 = await runCli(grantA.secret, ["call", "subscribe_task", JSON.stringify({ taskId: task1 })]);
    expect(subA1.code, subA1.stderr).toBe(0);
    const parsedA1 = JSON.parse(subA1.stdout) as { subscribed: boolean; created: boolean; progress: { needsAttention: boolean } };
    expect(parsedA1.subscribed).toBe(true);
    expect(parsedA1.created).toBe(true);
    expect(parsedA1.progress.needsAttention).toBe(false);

    // Task 2 is already waiting at human_only stage: immediate subscribe explains what needs attention AND does NOT double-push!
    const subA2 = await runCli(grantA.secret, ["call", "subscribe_task", JSON.stringify({ taskId: task2 })]);
    expect(subA2.code, subA2.stderr).toBe(0);
    const parsedA2 = JSON.parse(subA2.stdout) as { subscribed: boolean; progress: { needsAttention: boolean; attention: { reason: string } | null } };
    expect(parsedA2.subscribed).toBe(true);
    expect(parsedA2.progress.needsAttention).toBe(true);
    expect(parsedA2.progress.attention?.reason).toBe("awaiting_review");
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    // Repeat subscribe is idempotent and does not duplicate reminders
    const repeatA2 = await runCli(grantA.secret, ["call", "subscribe_task", JSON.stringify({ taskId: task2 })]);
    expect(repeatA2.code).toBe(0);
    expect(JSON.parse(repeatA2.stdout)).toMatchObject({ subscribed: true, created: false, alreadySubscribed: true });

    // Session A lists both subscriptions
    const listA = await runCli(grantA.secret, ["call", "list_task_subscriptions"]);
    expect(listA.code).toBe(0);
    const listedA = JSON.parse(listA.stdout) as { subscriptions: Array<{ taskId: string }> };
    expect(listedA.subscriptions.map((s) => s.taskId).sort()).toEqual([task1, task2].sort());

    // Already terminal tasks return result immediately and do NOT stay subscribed
    const subDone = await runCli(grantA.secret, ["call", "subscribe_task", JSON.stringify({ taskId: taskDone })]);
    expect(subDone.code).toBe(0);
    expect(JSON.parse(subDone.stdout)).toMatchObject({ subscribed: false, alreadyTerminal: true, outcome: "completed" });
    const subClosed = await runCli(grantA.secret, ["call", "subscribe_task", JSON.stringify({ taskId: taskClosed })]);
    expect(subClosed.code).toBe(0);
    expect(JSON.parse(subClosed.stdout)).toMatchObject({ subscribed: false, alreadyTerminal: true, outcome: "closed" });

    // Session B subscribes to Task 1 independently; both A and B receive their own completion wake
    const subB1 = await runCli(grantB.secret, ["call", "subscribe_task", JSON.stringify({ taskId: task1 })]);
    expect(subB1.code).toBe(0);

    const reviewTask1 = await humanJson(desk, auth, "PATCH", `/api/tasks/${task1}`, { status: "awaiting_review" });
    expect(reviewTask1.status).toBe(200);
    await desk.sessionWatches.drainOnce();
    const acceptTask1 = await humanJson(desk, auth, "POST", `/api/tasks/${task1}/accept`, {});
    expect(acceptTask1.status).toBe(200);
    await desk.sessionWatches.drainOnce();

    const reviewSendsForTask1 = session.sends.filter((s) => s.text.includes(task1) && s.text.includes("等待人工审阅"));
    expect(reviewSendsForTask1).toHaveLength(2);
    expect(reviewSendsForTask1.map((s) => s.id).sort()).toEqual([sessionA, sessionB].sort());

    const completedSendsForTask1 = session.sends.filter((s) => s.text.includes(task1) && s.text.includes("任务已完成"));
    expect(completedSendsForTask1).toHaveLength(2);
    expect(completedSendsForTask1.map((s) => s.id).sort()).toEqual([sessionA, sessionB].sort());
    for (const sent of [...reviewSendsForTask1, ...completedSendsForTask1]) {
      expect(sent.behavior).toBe("queue");
      expect(sent.text).toContain(`/tasks/${task1}`);
    }

    // Completed task auto-ends watches; Session A still watches Task 2 only.
    const listAAfter = await runCli(grantA.secret, ["call", "list_task_subscriptions"]);
    expect((JSON.parse(listAAfter.stdout) as { subscriptions: Array<{ taskId: string }> }).subscriptions.map((s) => s.taskId)).toEqual([task2]);

    // Session B subscribes to Task 2; Session A unsubscribes Task 2 -> only Session A stops receiving.
    await runCli(grantB.secret, ["call", "subscribe_task", JSON.stringify({ taskId: task2 })]);
    const unsubA2 = await runCli(grantA.secret, ["call", "unsubscribe_task", JSON.stringify({ taskId: task2 })]);
    expect(unsubA2.code).toBe(0);
    expect(JSON.parse(unsubA2.stdout)).toMatchObject({ unsubscribed: true, wasActive: true, taskId: task2 });

    const closeTask2 = await humanJson(desk, auth, "POST", `/api/tasks/${task2}/close`, {
      reason: "Wrapped up",
      expectedRunId: desk.store.tasks.getTask(task2)!.current_run_id,
    });
    expect(closeTask2.status).toBe(200);
    await desk.sessionWatches.drainOnce();

    const closeSends = session.sends.filter((s) => s.text.includes(task2));
    expect(closeSends).toHaveLength(1);
    expect(closeSends[0]!.id).toBe(sessionB);
    expect(closeSends[0]!.behavior).toBe("queue");
  });

  it("AC-3: distinguishes same-run twice awaiting_delivery, keeps watching across recoverable outage/blocked, ignores waiting_slot/waiting_timer/normal progress, and collapses double terminal signals", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-000000000201";
    session.agents.push(sampleAgent({ id: sessionA, title: "Watcher", status: "running" }));
    session.emitAgents();

    const taskId = await createTaskViaApi(desk, adminToken.secret, projectId, "Multi-round workflow", {
      autoStart: true,
      stages: [
        {
          name: "Implement",
          position: 0,
          kind: "agent",
          autoAdvance: true,
          promptTemplate: "Build it",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        },
        {
          name: "Cool Down",
          position: 1,
          kind: "delay",
          delaySeconds: 300,
          autoAdvance: true,
          promptTemplate: "",
        },
      ],
    });
    const grant = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: sessionA });
    const sub = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId } });
    expect(sub.isError).toBe(false);

    const taskBefore = desk.store.tasks.getTask(taskId)!;
    const runId = taskBefore.current_run_id!;

    // 1. Normal queueing (waiting_slot) and normal running progress must NOT wake!
    patchTask(desk, taskId, { workflow_state: "waiting_slot" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    patchTask(desk, taskId, { workflow_state: "running" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    // 2. Temporary Paseo disconnect (paseo_unreachable) notifies once, does NOT end watch, and recovers cleanly.
    patchRun(desk, runId, {
      status: "running",
      paseo_unreachable_at: "2026-12-27T10:15:00.000Z",
      paseo_unreachable_reason: "连接超时。",
    });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(1);
    expect(session.sends[0]!.text).toContain("Paseo 断联待查");
    expect(session.sends[0]!.text).toContain("Implement");
    expect(session.sends[0]!.behavior).toBe("queue");

    // Recover from disconnect -> watch stays active!
    patchRun(desk, runId, {
      status: "running",
      paseo_unreachable_at: null,
      paseo_unreachable_reason: null,
    });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(1);

    // 3. Same run enters awaiting_delivery TWICE with recovery in between -> notifies TWICE!
    patchRun(desk, runId, { status: "awaiting_delivery" });
    patchTask(desk, taskId, { workflow_state: "awaiting_delivery", status: "in_progress" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(2);
    expect(session.sends[1]!.text).toContain("待补交付");

    // Unrelated edit while still awaiting_delivery -> MUST NOT re-notify!
    await humanJson(desk, auth, "PATCH", `/api/tasks/${taskId}`, { title: "Multi-round workflow (renamed)" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(2);

    // Run resumes running (leaves awaiting_delivery), then enters awaiting_delivery a SECOND time on the SAME runId!
    patchRun(desk, runId, { status: "running" });
    patchTask(desk, taskId, { workflow_state: "running" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(2);

    patchRun(desk, runId, { status: "awaiting_delivery" });
    patchTask(desk, taskId, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(3);
    expect(session.sends[2]!.messageId).not.toBe(session.sends[1]!.messageId);

    // 4. Waiting timer even with status='awaiting_review' MUST NOT wake!
    patchRun(desk, runId, { status: "delivered" });
    patchTask(desk, taskId, { status: "awaiting_review", workflow_state: "waiting_timer" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(3);

    // 5. Double terminal signals (task.status_changed -> done + workflow.completed) MUST notify ONCE!
    desk.store.transaction(() => {
      patchTask(desk, taskId, { status: "done", workflow_state: "completed" });
      desk.store.workflow.appendTaskEvent({
        type: "workflow.completed",
        taskId,
        projectId,
        stageId: taskBefore.current_stage_id,
        stageRunId: runId,
        at: NOW(),
        payload: {},
      });
    });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(4);
    expect(session.sends[3]!.text).toContain("任务已完成");
    expect(desk.store.sessionWatches.listActiveWatchesForTask(taskId)).toHaveLength(0);
  });

  it("AC-4: restart recovery suppresses resolved alerts, coalesces superseded alerts, handles unconfirmed receipt without blind resend, and deduplicates legacy plugin wake", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-000000000301";
    session.agents.push(sampleAgent({ id: sessionA, title: "Recovery Chat", status: "idle" }));
    session.emitAgents();

    const grant = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: sessionA });

    // Case A: Offline during awaiting_delivery, then resolved back to running BEFORE restart -> ZERO stale alert!
    const taskResolved = await createTaskViaApi(desk, adminToken.secret, projectId, "Resolved before restart", {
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
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskResolved } });

    // Case B: Offline during awaiting_delivery, then completed BEFORE restart -> ONE completion alert (never stale attention)!
    const taskSuperseded = await createTaskViaApi(desk, adminToken.secret, projectId, "Completed before restart", {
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
    await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskSuperseded } });

    // Simulate Folio offline / server stopped during mutations; preserve running stage agent on restarted host
    const runningStageAgent = session.agents.find((a) => a.id !== sessionA);
    const dataDir = desk.dataDir;
    await desk.close();
    opened.pop();

    // Mutate DB while offline via a fresh Folio instance before start()
    const restartedSession = new FakeSession();
    restartedSession.holdWaits = true;
    restartedSession.serverId = "srv_host_1";
    restartedSession.agents.push(sampleAgent({ id: sessionA, title: "Recovery Chat", status: "idle" }));
    if (runningStageAgent) restartedSession.agents.push({ ...runningStageAgent, status: "running" });
    const desk2 = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
      { opener: () => restartedSession, serveClient: false, sessionWatchRetryDelaysMs: [10, 20] },
    );
    opened.push({ root: dataDir, close: () => desk2.close() });

    const rTask = desk2.store.tasks.getTask(taskResolved)!;
    patchRun(desk2, rTask.current_run_id!, { status: "awaiting_delivery" });
    patchTask(desk2, taskResolved, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk2.store, [taskResolved]);
    // Resolved back to running before recovery delivers!
    patchRun(desk2, rTask.current_run_id!, { status: "running" });
    patchTask(desk2, taskResolved, { workflow_state: "running" });
    reconcileInboxNotificationTasks(desk2.store, [taskResolved]);

    const sTask = desk2.store.tasks.getTask(taskSuperseded)!;
    patchRun(desk2, sTask.current_run_id!, { status: "awaiting_delivery" });
    patchTask(desk2, taskSuperseded, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk2.store, [taskSuperseded]);
    patchRun(desk2, sTask.current_run_id!, { status: "delivered" });
    patchTask(desk2, taskSuperseded, { status: "done", workflow_state: "completed" });
    reconcileInboxNotificationTasks(desk2.store, [taskSuperseded]);

    await desk2.bridge.watch(connectionId);
    desk2.sessionWatches.start();
    await desk2.sessionWatches.drainOnce();

    expect(restartedSession.sends.filter((s) => s.text.includes(taskResolved))).toHaveLength(0);
    const supersededSends = restartedSession.sends.filter((s) => s.text.includes(taskSuperseded));
    expect(supersededSends).toHaveLength(1);
    expect(supersededSends[0]!.text).toContain("任务已完成");

    // Case C: Unknown delivery receipt -> inspectMessageDelivery prevents blind resend!
    const taskUnconfirmed = await createTaskViaApi(desk2, adminToken.secret, projectId, "Unconfirmed delivery");
    await mcpCall(desk2, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskUnconfirmed } });
    restartedSession.sendScript.push(Object.assign(new Error("Transport closed"), { code: "DAEMON_CONNECTION_LOST", outcome: "unknown" }));
    restartedSession.deliveryInspectOverride = () => ({ status: "unknown" });

    patchTask(desk2, taskUnconfirmed, { status: "done", workflow_state: "completed" });
    await desk2.sessionWatches.drainOnce();

    const wRow = desk2.store.sessionWatches.listActiveWatchesForTask(taskUnconfirmed)[0]!;
    expect(wRow.pending_state).toBe("unconfirmed");
    // While inspection returns unknown, draining MUST NOT blind-resend!
    desk2.store.sessionWatches.requeueConnectionPending(connectionId, new Date(Date.now() - 1000).toISOString());
    await desk2.sessionWatches.drainOnce();
    expect(restartedSession.sends.filter((s) => s.text.includes(taskUnconfirmed))).toHaveLength(0);

    // Once inspection confirms messageId is in queue/timeline -> marks completed WITHOUT resending!
    restartedSession.deliveryInspectOverride = () => ({ status: "confirmed", matchedLegacy: false });
    desk2.store.sessionWatches.requeueConnectionPending(connectionId, new Date(Date.now() - 1000).toISOString());
    await desk2.sessionWatches.drainOnce();
    expect(restartedSession.sends.filter((s) => s.text.includes(taskUnconfirmed))).toHaveLength(0);
    expect(desk2.store.sessionWatches.listActiveWatchesForTask(taskUnconfirmed)).toHaveLength(0);

    // Case D: Legacy plugin create-wake already present in Paseo queue -> Folio detects and does NOT double-send!
    restartedSession.deliveryInspectOverride = null;
    const taskLegacy = await createTaskViaApi(desk2, adminToken.secret, projectId, "Legacy wake overlap");
    await mcpCall(desk2, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskLegacy } });
    restartedSession.queuedMessages.set(sessionA, [
      {
        id: `folio-wake:${taskLegacy}:${sessionA}`,
        text: `[Folio 任务已完成] Legacy wake overlap (${taskLegacy})`,
        enqueuedAt: new Date().toISOString(),
      },
    ]);
    patchTask(desk2, taskLegacy, { status: "done", workflow_state: "completed" });
    await desk2.sessionWatches.drainOnce();
    expect(restartedSession.sends.filter((s) => s.text.includes(taskLegacy))).toHaveLength(0);
    expect(desk2.store.sessionWatches.listActiveWatchesForTask(taskLegacy)).toHaveLength(0);
  });

  it("AC-5: revoking parent desk_ token, changing connection endpoint, or archiving session blocks listing and suppresses queued deliveries with zero leakage", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken, readonlyToken } = await setupEnv();
    const sessionRevoke = "00000000-0000-4000-8000-000000000401";
    const sessionArchive = "00000000-0000-4000-8000-000000000402";
    const sessionEndpoint = "00000000-0000-4000-8000-000000000403";
    session.agents.push(
      sampleAgent({ id: sessionRevoke, title: "Revoke Test", status: "idle" }),
      sampleAgent({ id: sessionArchive, title: "Archive Test", status: "idle" }),
      sampleAgent({ id: sessionEndpoint, title: "Endpoint Test", status: "idle" }),
    );
    session.emitAgents();

    const taskSecret = await createTaskViaApi(desk, adminToken.secret, projectId, "Confidential Task Title XYZ");

    const grantRevoke = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: sessionRevoke,
      parentTokenId: readonlyToken.token.id,
    });
    const grantArchive = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: sessionArchive });
    const grantEndpoint = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: sessionEndpoint });

    await mcpCall(desk, grantRevoke.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskSecret } });
    await mcpCall(desk, grantArchive.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskSecret } });
    await mcpCall(desk, grantEndpoint.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: taskSecret } });

    // Gate delivery to simulate queued pending delivery before revocation/archive/endpoint change
    let releaseRefresh!: () => void;
    session.refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });

    // 1. Revoke parent desk_ token
    const delToken = await humanJson(desk, auth, "DELETE", `/api/tokens/${readonlyToken.token.id}`);
    expect(delToken.status).toBe(200);
    // Listing with revoked parent MUST fail 401 and leak ZERO task titles!
    const listRevoked = await agentJson(desk, grantRevoke.secret, "GET", "/api/agent/v1/session-watches");
    expect(listRevoked.status).toBe(401);
    expect(await listRevoked.text()).not.toContain("Confidential Task Title XYZ");

    // 2. Archive sessionArchive on Paseo
    const archivedEntry = session.agents.find((a) => a.id === sessionArchive)!;
    archivedEntry.archivedAt = "2026-12-27T11:00:00.000Z";
    session.emitAgents();

    // 3. Trigger task completion while delivery is gated; bump endpoint_generation on connection for sessionEndpoint!
    patchTask(desk, taskSecret, { status: "done", workflow_state: "completed" });
    // Simulate connection endpoint change before delivery fires
    desk.store.db.prepare("UPDATE connections SET endpoint_generation = endpoint_generation + 1 WHERE id = ?").run(connectionId);
    releaseRefresh();
    session.refreshGate = null;

    await desk.sessionWatches.drainOnce();

    // ZERO notifications sent to any of the 3 invalidated sessions!
    expect(session.sends).toHaveLength(0);

    // Listing for archived or endpoint-changed sessions fails closed and leaks ZERO cached content!
    const listEndpoint = await agentJson(desk, grantEndpoint.secret, "GET", "/api/agent/v1/session-watches");
    expect(listEndpoint.status).toBe(403);
    expect(await listEndpoint.text()).not.toContain("Confidential Task Title XYZ");
  });

  it("AC-1 & AC-4: cancel during in-flight inspection aborts send, and re-subscribe after cancel bumps generation so stale callbacks cannot corrupt new watch", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-000000000501";
    session.agents.push(sampleAgent({ id: sessionA, title: "Race Chat", status: "idle" }));
    session.emitAgents();

    const taskId = await createTaskViaApi(desk, adminToken.secret, projectId, "Cancel race task", {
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
    const grant = await issueWatchGrant(desk, auth, { connectionId, paseoAgentId: sessionA });
    const firstSub = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId } });
    expect((firstSub.parsed as { watch: { watchGeneration: number } }).watch.watchGeneration).toBe(1);

    // Gate inspectLive during delivery, then cancel & re-subscribe while gen 1 is in-flight!
    let releaseRefresh!: () => void;
    session.refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });

    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    patchRun(desk, runId, { status: "awaiting_delivery" });
    patchTask(desk, taskId, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);

    // Cancel while gen-1 delivery is blocked inside inspectLive
    const unsub = await mcpCall(desk, grant.secret, "tools/call", { name: "unsubscribe_task", arguments: { taskId } });
    expect(unsub.parsed).toMatchObject({ unsubscribed: true, wasActive: true, taskId });

    // Release gen-1 inspectLive; gen-1 MUST abort without sending!
    releaseRefresh();
    session.refreshGate = null;
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(0);

    // Re-subscribe increments watchGeneration and receives subsequent completion!
    const secondSub = await mcpCall(desk, grant.secret, "tools/call", { name: "subscribe_task", arguments: { taskId } });
    expect((secondSub.parsed as { watch: { watchGeneration: number } }).watch.watchGeneration).toBe(3);

    patchTask(desk, taskId, { status: "done", workflow_state: "completed" });
    await desk.sessionWatches.drainOnce();
    expect(session.sends).toHaveLength(1);
    expect(session.sends[0]!.text).toContain("任务已完成");
  });

  it("Review [I1] & [I2]: concurrent transition during inspectMessageDelivery never drops M2 or skips M2 dedup, and revoking parent desk_ token immediately revokes watches even with a second active grant", async () => {
    const { desk, auth, session, connectionId, projectId, adminToken, readonlyToken } = await setupEnv();
    const sessionA = "00000000-0000-4000-8000-000000000601";
    session.agents.push(sampleAgent({ id: sessionA, title: "Concurrent Chat", status: "idle" }));
    session.emitAgents();

    const taskId = await createTaskViaApi(desk, adminToken.secret, projectId, "Inspect race task", {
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
    const grantWithParent = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: sessionA,
      parentTokenId: readonlyToken.token.id,
    });
    const grantIndependent = await issueWatchGrant(desk, auth, {
      connectionId,
      paseoAgentId: sessionA,
    });

    await mcpCall(desk, grantWithParent.secret, "tools/call", { name: "subscribe_task", arguments: { taskId } });

    // Gate inspectMessageDelivery for M1 (awaiting_delivery), then complete task (M2) while M1 check is in flight.
    // Even if M1 returns "confirmed", M2 MUST NOT be wiped out; and M2 MUST run its own inspectMessageDelivery!
    const inspectedIds: string[] = [];
    let releaseM1Inspect!: () => void;
    let m1InspectStarted!: () => void;
    const m1StartedPromise = new Promise<void>((resolve) => { m1InspectStarted = resolve; });
    session.deliveryInspectOverride = async (_agentId, options) => {
      inspectedIds.push(options.messageId);
      if (inspectedIds.length === 1) {
        m1InspectStarted();
        await new Promise<void>((resolve) => { releaseM1Inspect = resolve; });
        return { status: "confirmed", matchedLegacy: false };
      }
      return { status: "not_found" };
    };

    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    patchRun(desk, runId, { status: "awaiting_delivery" });
    patchTask(desk, taskId, { workflow_state: "awaiting_delivery" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);

    await m1StartedPromise;
    // Task completes (M2 replaces pending_message_id) while M1's inspectMessageDelivery is still in flight!
    patchRun(desk, runId, { status: "delivered" });
    patchTask(desk, taskId, { status: "done", workflow_state: "completed" });
    reconcileInboxNotificationTasks(desk.store, [taskId]);

    releaseM1Inspect();
    await desk.sessionWatches.drainOnce();

    // M2 was inspected independently and delivered!
    expect(inspectedIds.length).toBeGreaterThanOrEqual(2);
    expect(inspectedIds[1]).not.toBe(inspectedIds[0]);
    expect(session.sends).toHaveLength(1);
    expect(session.sends[0]!.text).toContain("任务已完成");

    // [I2]: Revoking parent desk_ token immediately revokes watches owned by grants referencing that parent token,
    // so even a second independent grant for the same session will NOT list the revoked watch!
    session.deliveryInspectOverride = null;
    const task2 = await createTaskViaApi(desk, adminToken.secret, projectId, "Parent revoke sweep task");
    await mcpCall(desk, grantWithParent.secret, "tools/call", { name: "subscribe_task", arguments: { taskId: task2 } });
    const revokeRes = await humanJson(desk, auth, "DELETE", `/api/tokens/${readonlyToken.token.id}`);
    expect(revokeRes.status).toBe(200);
    const listViaIndependent = await mcpCall(desk, grantIndependent.secret, "tools/call", {
      name: "list_task_subscriptions",
      arguments: {},
    });
    expect(listViaIndependent.isError).toBe(false);
    expect((listViaIndependent.parsed as { subscriptions: unknown[] }).subscriptions).toHaveLength(0);
  });
});
