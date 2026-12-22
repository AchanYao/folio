import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { newId } from "../server/crypto.js";
import { performAttachExternalSession } from "../server/domain/attach-session.js";
import { dispatchTask } from "../server/domain/dispatch.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";

const dirs: string[] = [];
const opened: OpenedFolio[] = [];

afterEach(async () => {
  for (const desk of opened.splice(0)) await desk.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = "folio-ob-inbox-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("outbound webhook inbox reconciliation & E2 timeout mutex", () => {
  it("seeds pre-existing inbox items silently on first upgrade without emitting historical inbox.entered", async () => {
    const dataDir = makeDir();
    const first = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    const now = "2026-12-21T01:00:00.000Z";
    // Simulate a pre-upgrade DB: clear seeded flag & state, insert an awaiting_review task directly.
    first.store.db.prepare("DELETE FROM settings WHERE key = 'inbox_event_ledger_seeded'").run();
    first.store.db.prepare("DELETE FROM inbox_notification_state").run();
    first.store.db.prepare("DELETE FROM task_events").run();
    first.store.tasks.insertTask(buildTaskRow({
      id: "tsk_legacy_review",
      project_id: DEFAULT_PROJECT_ID,
      title: "Legacy awaiting review",
      status: "awaiting_review",
      owner_name: "",
      reviewer_name: "",
      created_at: now,
      updated_at: now,
    }));
    await first.close();

    // Re-open (first upgrade): must seed inbox_notification_state silently and emit 0 inbox.entered events.
    const upgraded = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(upgraded);
    expect(upgraded.store.settings.getSetting("inbox_event_ledger_seeded")).toBe("1");
    expect(upgraded.store.outboundWebhooks.getInboxState("tsk_legacy_review")?.reason).toBe("awaiting_review");
    const events = upgraded.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] });
    expect(events.events).toHaveLength(0);

    // Restart again: still 0 duplicate inbox.entered events.
    await upgraded.close();
    opened.pop();
    const restarted = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(restarted);
    const eventsAfterRestart = restarted.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] });
    expect(eventsAfterRestart.events).toHaveLength(0);
  });

  it("enforces E2 timeout mutex, snooze re-escalation, observation permission escalation, upstream_closed, stage_wait_blocked, and dedup on edits", async () => {
    const dataDir = makeDir();
    let clockMs = Date.parse("2026-12-21T02:00:00.000Z");
    const desk = openFolio(
      { DESK_DATA_DIR: dataDir, DESK_PORT: "0" },
      { now: () => new Date(clockMs), timerPollMs: 60_000 },
    );
    opened.push(desk);

    const nowIso = new Date(clockMs).toISOString();
    desk.store.connections.insertConnection({
      id: "con_1",
      name: "Local",
      url: "ws://127.0.0.1:9999",
      transport: "direct",
      relay_security: null,
      watch_enabled: 0,
      inject_folio_mcp: 0,
      system_prompt: "",
      server_id: null,
      endpoint_generation: 1,
      created_at: nowIso,
      updated_at: nowIso,
    });
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_timeout_1",
      project_id: DEFAULT_PROJECT_ID,
      title: "Timeout test task",
      description: "Secret body must never leak",
      status: "in_progress",
      owner_name: "",
      reviewer_name: "",
      workflow_state: "running",
      current_stage_id: "tstg_1",
      current_run_id: "run_1",
      created_at: nowIso,
      updated_at: nowIso,
    }));
    desk.store.db.prepare(
      `INSERT INTO task_stages(
        id, task_id, source_stage_id, position, name, kind, prompt_template, auto_advance,
        provider, mode_id, thinking_option_id, model_candidates_json, timeout_seconds, timeout_escalation,
        connection_id, cwd, status, created_at, updated_at
      ) VALUES ('tstg_1', 'tsk_timeout_1', NULL, 0, 'Develop', 'agent', 'Work', 1,
        'codex/gpt', NULL, NULL, '[]', 300, 'inbox_and_notify', 'con_1', '/tmp', 'active', ?, ?)`,
    ).run(nowIso, nowIso);
    desk.store.db.prepare(
      `INSERT INTO stage_runs(
        id, task_id, task_stage_id, attempt, kind, status, connection_id, cwd,
        paseo_agent_id, paseo_endpoint_generation, started_at, updated_at
      ) VALUES ('run_1', 'tsk_timeout_1', 'tstg_1', 1, 'agent', 'running', 'con_1', '/tmp',
        'agt_1', 1, ?, ?)`,
    ).run(nowIso, nowIso);
    desk.store.tasks.updateTask("tsk_timeout_1", { current_run_id: "run_1", updated_at: nowIso });

    // Advance 310s and sweep timers: should emit stage.timeout_escalated in task_events, NOT inbox.entered!
    clockMs += 310_000;
    await desk.engine.processDueTimers(new Date(clockMs));

    const timeoutEvents = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["stage.timeout_escalated"] });
    const inboxEvents1 = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] });
    expect(timeoutEvents.events).toHaveLength(1);
    expect(timeoutEvents.events[0]!.payload).toMatchObject({
      stageName: "Develop",
      timeoutSeconds: 300,
      escalationCount: 1,
      mode: "inbox_and_notify",
    });
    expect(inboxEvents1.events).toHaveLength(0);
    expect(desk.store.outboundWebhooks.getInboxState("tsk_timeout_1")?.reason).toBe("stage_timeout");

    // Snooze clears inbox_notification_state; advancing past snooze re-triggers stage.timeout_escalated with count 2.
    await desk.engine.snoozeTimeout("tsk_timeout_1", "tstg_1", { kind: "human", name: "Owner" }, {
      expectedRunId: "run_1",
      extendSeconds: 300,
    });
    expect(desk.store.outboundWebhooks.getInboxState("tsk_timeout_1")).toBeNull();

    clockMs += 310_000;
    await desk.engine.processDueTimers(new Date(clockMs));
    const timeoutEvents2 = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["stage.timeout_escalated"] });
    expect(timeoutEvents2.events).toHaveLength(2);
    expect(timeoutEvents2.events[1]!.payload).toMatchObject({ escalationCount: 2 });
    expect(desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] }).events).toHaveLength(0);

    // Observation adds pending permission -> escalates from stage_timeout to permission -> emits inbox.entered!
    const obsAt = new Date(clockMs).toISOString();
    desk.store.connections.syncObservations("con_1", {
      upserts: [{
        connection_id: "con_1",
        agent_id: "agt_1",
        payload_json: JSON.stringify({
          id: "agt_1",
          status: "running",
          pendingPermissions: [{ id: "perm_1", toolName: "bash" }],
        }),
        observed_at: obsAt,
      }],
      deleteAgentIds: [],
    });
    const inboxAfterPerm = desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] });
    expect(inboxAfterPerm.events).toHaveLength(1);
    expect(inboxAfterPerm.events[0]!.payload).toMatchObject({
      reason: "permission",
      previousReason: "stage_timeout",
    });

    // Editing unrelated fields (title) while staying in same (permission, cycle_key) does NOT re-emit!
    desk.store.transaction(() => {
      desk.store.tasks.updateTask("tsk_timeout_1", { title: "Renamed task", updated_at: obsAt });
      desk.store.reconcileInbox(["tsk_timeout_1"], { now: obsAt });
    });
    expect(desk.store.workflow.listTaskEvents({ afterSeq: 0, limit: 50, types: ["inbox.entered"] }).events).toHaveLength(1);

    // Upstream close reconciles downstream waiting_dependencies task into upstream_closed in the same tx!
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_up",
      project_id: DEFAULT_PROJECT_ID,
      title: "Upstream",
      status: "in_progress",
      owner_name: "",
      reviewer_name: "",
      created_at: obsAt,
      updated_at: obsAt,
    }));
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_down",
      project_id: DEFAULT_PROJECT_ID,
      title: "Downstream",
      status: "in_progress",
      owner_name: "",
      reviewer_name: "",
      workflow_state: "waiting_dependencies",
      created_at: obsAt,
      updated_at: obsAt,
    }));
    desk.store.tasks.insertTaskLink({
      id: "lnk_up_down",
      source_task_id: "tsk_up",
      target_task_id: "tsk_down",
      relation: "blocks",
      unlock_stage_id: null,
      created_by: "Owner",
      created_at: obsAt,
    });

    await desk.engine.closeTask("tsk_up", { kind: "human", name: "Owner" }, { reason: "Canceled upstream" });
    const downInboxEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: "tsk_down",
      types: ["inbox.entered"],
    });
    expect(downInboxEvents.events).toHaveLength(1);
    expect(downInboxEvents.events[0]!.payload).toMatchObject({ reason: "upstream_closed" });

    // Deleting a stage_wait target task reconciles the waiting task into stage_wait_blocked!
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_wait_target",
      project_id: DEFAULT_PROJECT_ID,
      title: "Target",
      status: "in_progress",
      owner_name: "",
      reviewer_name: "",
      created_at: obsAt,
      updated_at: obsAt,
    }));
    desk.store.tasks.insertTask(buildTaskRow({
      id: "tsk_waiter",
      project_id: DEFAULT_PROJECT_ID,
      title: "Waiter",
      status: "in_progress",
      owner_name: "",
      reviewer_name: "",
      workflow_state: "waiting_dependencies",
      current_stage_id: "tstg_w1",
      created_at: obsAt,
      updated_at: obsAt,
    }));
    desk.store.db.prepare(
      `INSERT INTO task_stages(
        id, task_id, source_stage_id, position, name, kind, prompt_template, auto_advance,
        provider, mode_id, thinking_option_id, model_candidates_json, timeout_seconds, timeout_escalation,
        connection_id, cwd, status, created_at, updated_at
      ) VALUES ('tstg_w1', 'tsk_waiter', NULL, 0, 'WaitStage', 'agent', 'Work', 1,
        'codex/gpt', NULL, NULL, '[]', NULL, 'inbox', 'con_1', '/tmp', 'active', ?, ?)`,
    ).run(obsAt, obsAt);
    desk.store.db.prepare(
      `INSERT INTO stage_runs(
        id, task_id, task_stage_id, attempt, kind, status, connection_id, cwd, started_at, updated_at
      ) VALUES ('run_w1', 'tsk_waiter', 'tstg_w1', 1, 'agent', 'canceled', 'con_1', '/tmp', ?, ?)`,
    ).run(obsAt, obsAt);
    desk.store.db.prepare(
      `INSERT INTO stage_waits(id, task_id, task_stage_id, stage_run_id, status, reason, created_after_seq, created_at, updated_at)
       VALUES ('wait_1', 'tsk_waiter', 'tstg_w1', 'run_w1', 'active', 'Need target', 0, ?, ?)`,
    ).run(obsAt, obsAt);
    desk.store.db.prepare(
      `INSERT INTO stage_wait_conditions(id, wait_id, target_task_id, target_title, target_stage_id, event_type)
       VALUES ('wcond_1', 'wait_1', 'tsk_wait_target', 'Target', NULL, 'task.done')`,
    ).run();

    desk.store.tasks.deleteTask("tsk_wait_target");
    const waiterEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: "tsk_waiter",
      types: ["inbox.entered"],
    });
    expect(waiterEvents.events).toHaveLength(1);
    expect(waiterEvents.events[0]!.payload).toMatchObject({ reason: "stage_wait_blocked" });
  });

  it("emits inbox.entered on createTask(status='blocked') and startWorkflow with an already-closed upstream", async () => {
    const dataDir = makeDir();
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(desk);
    const me = await desk.app.request("http://127.0.0.1:47321/api/auth/me");
    const cookie = (me.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await me.json()) as { csrf: string };
    const headers = { cookie, "x-desk-csrf": csrf, origin: "http://127.0.0.1:47321", "content-type": "application/json" };

    // 1. createTask directly in blocked status -> immediately emits inbox.entered(reason='blocked').
    const blockedRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Born blocked", status: "blocked" }),
    });
    expect(blockedRes.status).toBe(201);
    const blockedTask = ((await blockedRes.json()) as { task: { id: string } }).task;
    const blockedEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: blockedTask.id,
      types: ["inbox.entered"],
    });
    expect(blockedEvents.events).toHaveLength(1);
    expect(blockedEvents.events[0]!.payload).toMatchObject({ reason: "blocked" });

    // 2. startWorkflow when blocked by an already-closed upstream -> immediately emits inbox.entered(reason='upstream_closed').
    const upRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Already closed upstream" }),
    });
    const upTask = ((await upRes.json()) as { task: { id: string } }).task;
    await desk.engine.closeTask(upTask.id, { kind: "human", name: "Owner" }, { reason: "Won't do" });

    const tplRes = await desk.app.request("http://127.0.0.1:47321/api/templates", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Human Review Only",
        stages: [{ name: "Review", kind: "human_only", promptTemplate: "Check it" }],
      }),
    });
    expect(tplRes.status).toBe(201);
    const tpl = ((await tplRes.json()) as { template: { id: string } }).template;

    const downRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Starts blocked by closed upstream" }),
    });
    const downTask = ((await downRes.json()) as { task: { id: string } }).task;
    const linkRes = await desk.app.request(`http://127.0.0.1:47321/api/tasks/${downTask.id}/links`, {
      method: "POST",
      headers,
      body: JSON.stringify({ targetTaskId: upTask.id, relation: "blocks", direction: "incoming" }),
    });
    expect(linkRes.status).toBe(201);

    await desk.engine.startWorkflow(downTask.id, { kind: "human", name: "Owner" }, { templateId: tpl.id });
    const startBlockedEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: downTask.id,
      types: ["inbox.entered"],
    });
    expect(startBlockedEvents.events).toHaveLength(1);
    expect(startBlockedEvents.events[0]!.payload).toMatchObject({ reason: "upstream_closed" });
  });

  it("B4 & I2: emits single inbox.entered on legacy dispatch error, reconciles attach-session and /submit, and preserves previousReason on failSession", async () => {
    const dataDir = makeDir();
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(desk);
    const now = "2026-12-21T08:00:00.000Z";
    const me = await desk.app.request("http://127.0.0.1:47321/api/auth/me");
    const cookie = (me.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await me.json()) as { csrf: string };
    const headers = { cookie, "x-desk-csrf": csrf, origin: "http://127.0.0.1:47321", "content-type": "application/json" };

    // 1. Legacy dispatch error produces ONLY ONE inbox.entered (reason='blocked'), not two.
    desk.store.connections.insertConnection({
      id: "con_legacy",
      name: "Legacy Host",
      url: "ws://127.0.0.1:9998",
      transport: "direct",
      relay_security: null,
      watch_enabled: 1,
      inject_folio_mcp: 0,
      system_prompt: "",
      server_id: null,
      endpoint_generation: 1,
      created_at: now,
      updated_at: now,
    });
    const t1Res = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Legacy dispatch error task" }),
    });
    const t1 = ((await t1Res.json()) as { task: { id: string } }).task;
    desk.store.tasks.insertAssociation({
      id: newId("assoc"),
      task_id: t1.id,
      connection_id: "con_legacy",
      agent_id: "ag_legacy_1",
      agent_title: "Legacy Agent",
      created_at: now,
    });
    const legacyAgent = {
      id: "ag_legacy_1",
      title: "Legacy Agent",
      status: "idle" as const,
      provider: "codex",
      model: null,
      cwd: "/tmp",
      attentionReason: null,
      requiresAttention: false,
      background: false,
      pendingPermissions: [],
      lastMessage: null,
      lastError: null,
      updatedAt: now,
      createdAt: now,
      archivedAt: null,
      activeTurn: null,
      workspaceId: null,
      profileId: null,
      modeId: null,
      thinkingOptionId: null,
      usage: null,
    };
    let resolveWait!: () => void;
    const waitDone = new Promise<void>((r) => { resolveWait = r; });
    await dispatchTask({
      store: desk.store,
      bridge: {
        isLive: () => true,
        inspect: async () => legacyAgent,
        send: async () => {},
        wait: async () => {
          setTimeout(resolveWait, 0);
          return { status: "error", error: "boom", lastMessage: null };
        },
        track: (p) => { void p; },
      },
      taskId: t1.id,
      connectionId: "con_legacy",
      agentId: "ag_legacy_1",
      idempotencyKey: "idem_legacy_err",
      allowInterrupt: false,
      apiBase: "http://127.0.0.1:47321",
      actorName: "Owner",
      waitTimeoutMs: 5_000,
    });
    await waitDone;
    await new Promise((r) => setTimeout(r, 20));
    const legacyEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: t1.id,
      types: ["inbox.entered"],
    });
    expect(legacyEvents.events).toHaveLength(1);
    expect(legacyEvents.events[0]!.payload).toMatchObject({ reason: "blocked" });

    // 2. performAttachExternalSession emits inbox.entered(reason='awaiting_delivery').
    desk.store.connections.insertConnection({
      id: "con_att",
      name: "Attach Host",
      url: "ws://127.0.0.1:9999",
      transport: "direct",
      relay_security: null,
      watch_enabled: 1,
      inject_folio_mcp: 0,
      system_prompt: "",
      server_id: null,
      endpoint_generation: 1,
      created_at: now,
      updated_at: now,
    });
    const t2Res = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Attached session task" }),
    });
    const t2 = ((await t2Res.json()) as { task: { id: string } }).task;
    const stageId = newId("tstg");
    desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, connection_id, cwd, provider, prompt_template, status, created_at, updated_at)
       VALUES (?, ?, 0, 'Implement', 'agent', 'con_att', '/tmp', 'codex', 'Do it', 'pending', ?, ?)`,
    ).run(stageId, t2.id, now, now);
    await performAttachExternalSession(
      {
        store: desk.store,
        ready: () => true,
        inspect: async () => ({
          ok: true,
          value: {
            id: "ag_ext_1",
            title: "External Session",
            status: "idle",
            provider: "codex",
            model: null,
            cwd: "/tmp",
            attentionReason: null,
            requiresAttention: false,
            background: false,
            pendingPermissions: [],
            lastMessage: null,
            lastError: null,
            updatedAt: now,
            createdAt: now,
            archivedAt: null,
            activeTurn: null,
            workspaceId: null,
            profileId: null,
            modeId: null,
            thinkingOptionId: null,
            usage: null,
          },
        }),
        stamp: () => now,
      },
      t2.id,
      { kind: "human", name: "Owner" },
      { connectionId: "con_att", agentId: "ag_ext_1", stageId, sendPrompt: false },
    );
    const attachEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: t2.id,
      types: ["inbox.entered"],
    });
    expect(attachEvents.events).toHaveLength(1);
    expect(attachEvents.events[0]!.payload).toMatchObject({ reason: "awaiting_delivery" });

    // 3. Deprecated POST /api/agent/v1/tasks/:id/submit emits inbox.entered(reason='awaiting_review').
    const tokenRes = await desk.app.request("http://127.0.0.1:47321/api/tokens", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Legacy Submit Admin", scope: "admin" }),
    });
    const adminToken = ((await tokenRes.json()) as { secret: string }).secret;
    const t3Res = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Legacy submit task" }),
    });
    const t3 = ((await t3Res.json()) as { task: { id: string } }).task;
    const submitRes = await desk.app.request(`http://127.0.0.1:47321/api/agent/v1/tasks/${t3.id}/submit`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ note: "Ready for review" }),
    });
    expect(submitRes.status).toBe(200);
    const submitEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: t3.id,
      types: ["inbox.entered"],
    });
    expect(submitEvents.events).toHaveLength(1);
    expect(submitEvents.events[0]!.payload).toMatchObject({ reason: "awaiting_review" });

    // 4. failSession on an unreachable run preserves previousReason='paseo_unreachable' with no transient 'blocked'.
    const t4Res = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Unreachable then failed" }),
    });
    const t4 = ((await t4Res.json()) as { task: { id: string } }).task;
    const st4 = newId("tstg");
    const run4 = newId("run");
    desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, connection_id, cwd, provider, prompt_template, status, created_at, updated_at)
       VALUES (?, ?, 0, 'Build', 'agent', 'con_att', '/tmp', 'codex', 'Build', 'active', ?, ?)`,
    ).run(st4, t4.id, now, now);
    desk.store.runs.insertStageRun({
      id: run4,
      task_id: t4.id,
      task_stage_id: st4,
      attempt: 1,
      kind: "agent",
      status: "running",
      connection_id: "con_att",
      paseo_agent_id: "ag_unreach_4",
      paseo_agent_title: "Agent 4",
      paseo_workspace_id: null,
      paseo_endpoint_generation: 1,
      provider: "codex",
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: null,
      reuse_baseline_json: null,
      pending_switch_json: null,
      rejection_json: null,
      cwd: "/tmp",
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(t4.id, {
      current_stage_id: st4,
      current_run_id: run4,
      workflow_state: "running",
      status: "blocked",
      updated_at: now,
    });
    const terminalCommit = (desk.engine as unknown as {
      flows: {
        observationsCommit: {
          terminal: {
            markUnreachable: (run: unknown, reason: string) => void;
            failSession: (run: unknown, reason: "invalid_workspace", error?: string) => void;
          };
        };
      };
    }).flows.observationsCommit.terminal;
    terminalCommit.markUnreachable(desk.store.runs.getStageRun(run4)!, "Connection dropped");
    terminalCommit.failSession(desk.store.runs.getStageRun(run4)!, "invalid_workspace", "Workspace missing");
    const t4Events = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: t4.id,
      types: ["inbox.entered"],
    });
    expect(t4Events.events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ reason: "paseo_unreachable" }),
      expect.objectContaining({ reason: "workflow_failed", previousReason: "paseo_unreachable" }),
    ]);
  });

  it("R2-B1 & R2-B2: create-switch restores workflow_state without false permission alert and confirmReuse emits no ghost needs_check", async () => {
    const dataDir = makeDir();
    const desk = openFolio({ DESK_DATA_DIR: dataDir, DESK_PORT: "0" });
    opened.push(desk);
    const now = "2026-12-21T09:00:00.000Z";
    const me = await desk.app.request("http://127.0.0.1:47321/api/auth/me");
    const cookie = (me.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrf } = (await me.json()) as { csrf: string };
    const headers = { cookie, "x-desk-csrf": csrf, origin: "http://127.0.0.1:47321", "content-type": "application/json" };

    desk.store.connections.insertConnection({
      id: "con_r2",
      name: "R2 Host",
      url: "ws://127.0.0.1:9997",
      transport: "direct",
      relay_security: null,
      watch_enabled: 1,
      inject_folio_mcp: 0,
      system_prompt: "",
      server_id: null,
      endpoint_generation: 1,
      created_at: now,
      updated_at: now,
    });

    const flows = (desk.engine as unknown as {
      flows: {
        observationsCommit: { terminal: { markUnreachable: (run: unknown, reason: string) => void } };
        creation: { createSwitch: { handleRejected: (run: unknown, reason: string) => boolean } };
        agentReuse: { confirmReuse: (run: unknown, dispatch: unknown, online: boolean, admitted?: boolean) => void };
      };
    }).flows;

    // R2-B1: create-switch clears paseo_unreachable_at and restores tasks.workflow_state = 'running' (no false 'permission').
    const tSwRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "R2-B1 switch task" }),
    });
    const tSw = ((await tSwRes.json()) as { task: { id: string } }).task;
    const stSw = newId("tstg");
    const runSw = newId("run");
    desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, connection_id, cwd, provider, model_candidates_json, prompt_template, status, created_at, updated_at)
       VALUES (?, ?, 0, 'Code', 'agent', 'con_r2', '/tmp', 'codex', ?, 'Work', 'active', ?, ?)`,
    ).run(stSw, tSw.id, JSON.stringify([{ provider: "codex" }, { provider: "claude" }]), now, now);
    desk.store.runs.insertStageRun({
      id: runSw,
      task_id: tSw.id,
      task_stage_id: stSw,
      attempt: 1,
      kind: "agent",
      status: "starting",
      connection_id: "con_r2",
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: 1,
      provider: "codex",
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: "nonce_r2_sw",
      unreconciled_nonce: null,
      reuse_baseline_json: null,
      pending_switch_json: null,
      rejection_json: null,
      cwd: "/tmp",
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(tSw.id, {
      current_stage_id: stSw,
      current_run_id: runSw,
      workflow_state: "running",
      status: "in_progress",
      updated_at: now,
    });
    flows.observationsCommit.terminal.markUnreachable(desk.store.runs.getStageRun(runSw)!, "Lost connection");
    const handled = flows.creation.createSwitch.handleRejected(desk.store.runs.getStageRun(runSw)!, "429 rate limit exceeded");
    expect(handled).toBe(true);
    expect(desk.store.tasks.getTask(tSw.id)?.workflow_state).toBe("running");
    expect(desk.store.tasks.getTask(tSw.id)?.status).toBe("in_progress");
    expect(desk.store.outboundWebhooks.getInboxState(tSw.id)).toBeNull();
    const swEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: tSw.id,
      types: ["inbox.entered"],
    });
    expect(swEvents.events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ reason: "paseo_unreachable" }),
    ]);

    // R2-B2: confirmReuse on an unreachable+unreconciled run emits NO ghost inbox.entered(reason='needs_check').
    const tReRes = await desk.app.request("http://127.0.0.1:47321/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "R2-B2 reuse task" }),
    });
    const tRe = ((await tReRes.json()) as { task: { id: string } }).task;
    const stRe = newId("tstg");
    const runRe = newId("run");
    desk.store.db.prepare(
      `INSERT INTO task_stages(id, task_id, position, name, kind, connection_id, cwd, provider, prompt_template, status, created_at, updated_at)
       VALUES (?, ?, 0, 'Review', 'agent', 'con_r2', '/tmp', 'codex', 'Review', 'active', ?, ?)`,
    ).run(stRe, tRe.id, now, now);
    desk.store.runs.insertStageRun({
      id: runRe,
      task_id: tRe.id,
      task_stage_id: stRe,
      attempt: 1,
      kind: "agent",
      status: "starting",
      connection_id: "con_r2",
      paseo_agent_id: null,
      paseo_agent_title: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: 1,
      provider: "codex",
      candidate_index: 0,
      fallback_history_json: "[]",
      spawn_nonce: null,
      unreconciled_nonce: "nonce_reuse_r2",
      reuse_baseline_json: null,
      pending_switch_json: null,
      rejection_json: null,
      cwd: "/tmp",
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: null,
      error: null,
      started_at: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
    });
    desk.store.tasks.updateTask(tRe.id, {
      current_stage_id: stRe,
      current_run_id: runRe,
      workflow_state: "running",
      status: "in_progress",
      updated_at: now,
    });
    flows.observationsCommit.terminal.markUnreachable(desk.store.runs.getStageRun(runRe)!, "Socket closed");
    flows.agentReuse.confirmReuse(
      desk.store.runs.getStageRun(runRe)!,
      { agentId: "ag_reuse_r2", title: "Reused Agent", workspaceId: null, cwd: "/tmp", baseline: { turnId: null, messageCount: 0 } },
      true,
      true,
    );
    const updatedReRun = desk.store.runs.getStageRun(runRe)!;
    expect(updatedReRun.status).toBe("running");
    expect(updatedReRun.unreconciled_nonce).toBeNull();
    expect(updatedReRun.paseo_unreachable_at).toBeNull();
    expect(desk.store.outboundWebhooks.getInboxState(tRe.id)).toBeNull();
    const reEvents = desk.store.workflow.listTaskEvents({
      afterSeq: 0,
      limit: 50,
      taskId: tRe.id,
      types: ["inbox.entered"],
    });
    expect(reEvents.events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ reason: "paseo_unreachable" }),
    ]);
  });
});
