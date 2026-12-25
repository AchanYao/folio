import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../server/crypto.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { readTimeoutPolicy, saveTimeoutPolicy, TIMEOUT_POLICY_SETTING_KEY } from "../server/timeout-settings.js";
import { buildOutboundEventEnvelope } from "../server/domain/outbound-webhooks-payload.js";
import { readLiveTimeoutDiagnosticSnapshot, readTimelineForTimeoutDiagnostic } from "../server/paseo/timeout-diagnostics.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const tempDirs: string[] = [];
const opened: OpenedFolio[] = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
  while (tempDirs.length > 0) await cleanup(tempDirs.pop()!);
});

function makeDir(prefix = "folio-timeout-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function secretValue(): string {
  return ["sk", "proj", "timeout", "diag", "9876543210"].join("-");
}

async function createAuthedApp(extras?: Parameters<typeof openFolio>[1], envOverrides?: Record<string, string>) {
  const baseDir = makeDir("folio-timeout-");
  const isDemo = envOverrides?.DESK_DEMO === "1";
  const dir = isDemo ? path.join(baseDir, "demo") : baseDir;
  if (isDemo) mkdirSync(dir, { recursive: true });
  const folio = openFolio({ DESK_DATA_DIR: dir, ...envOverrides }, extras);
  opened.push(folio);
  let auth: { cookie: string; csrf: string };
  if (isDemo) {
    const res = await folio.app.request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ passphrase: "demo" }),
    });
    const body = (await res.json()) as { csrf?: string };
    const cookie = res.headers.get("set-cookie")?.split(";")[0];
    if (!res.ok || !body.csrf || !cookie) {
      // Fall back to direct session row when demo passphrase differs.
      const sesId = newId("ses");
      const csrf = "csrf-demo-fallback";
      folio.store.auth.insertSession({
        id: sesId,
        csrf,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
      auth = { cookie: `folio_session=${sesId}`, csrf };
    } else {
      auth = { cookie, csrf: body.csrf };
    }
  } else {
    const pass = fixturePassphrase(folio.store);
    auth = await login(folio.app, pass);
  }
  const tokenRes = await folio.app.request(
    "http://localhost/api/tokens",
    authed(auth, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", scope: "admin" }),
    }),
  );
  const tokenBody = (await tokenRes.json()) as { secret: string };
  return { folio, auth, adminToken: tokenBody.secret };
}

function createRunningTask(
  folio: OpenedFolio,
  opts: {
    timeoutSeconds: number | null;
    nowIso: string;
    activeRunningSince?: string;
    connectionId?: string;
    endpointGeneration?: number;
    agentId?: string;
  },
) {
  const projectId = folio.store.tasks.listProjects()[0]!.id;
  const taskId = newId("tsk");
  const stageId = newId("tstg");
  const runId = newId("run");
  folio.store.tasks.insertTask({
    id: taskId,
    project_id: projectId,
    title: "Timeout test task",
    description: "",
    status: "in_progress",
    priority: "none",
    owner_type: "human",
    owner_name: "Owner",
    owner_agent_key: null,
    reviewer_name: "",
    next_action: "",
    acceptance_criteria: "",
    template_id: null,
    current_stage_id: null,
    workflow_state: "running",
    external_ref: null,
    external_url: "",
    external_source_id: null,
    max_rejects: 3,
    reject_limit_prompt: "",
    task_type_id: null,
    created_at: opts.nowIso,
    updated_at: opts.nowIso,
    completed_at: null,
    worktree_enabled: null,
    worktree_base: null,
  });
  folio.store.db.prepare(`INSERT INTO task_stages(
    id, task_id, source_stage_id, previous_agent_stage_id, position, name, kind, prompt_template,
    connection_id, cwd, provider, mode_id, thinking_option_id, model_candidates_json,
    isolate_workspace, auto_advance, delay_seconds, timeout_seconds, timeout_escalation,
    wait_until, wait_until_time, wait_timezone, default_reject_position,
    allow_agent_edit_task, allow_agent_spawn_tasks, allow_agent_edit_future_stages,
    allow_agent_submit_setup_proposal, allow_agent_dispatch, max_concurrency, concurrency_key,
    role_id, status, carried_workspace_run_id, created_at, updated_at, archived_at
  ) VALUES (?, ?, NULL, NULL, 0, 'Build', 'agent', '', ?, '/tmp/work', 'codex/gpt', NULL, NULL, '[]',
    0, 1, NULL, ?, ?, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, NULL, NULL, NULL, 'active', NULL, ?, ?, NULL)`).run(
    stageId,
    taskId,
    opts.connectionId ?? null,
    opts.timeoutSeconds,
    opts.timeoutSeconds === null ? null : "inbox",
    opts.nowIso,
    opts.nowIso,
  );
  folio.store.runs.insertStageRun({
    id: runId,
    task_id: taskId,
    task_stage_id: stageId,
    attempt: 1,
    kind: "agent",
    status: "running",
    connection_id: opts.connectionId ?? null,
    paseo_agent_id: opts.agentId ?? null,
    paseo_agent_title: null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: opts.endpointGeneration ?? null,
    provider: "codex/gpt",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    cwd: "/tmp/work",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: opts.nowIso,
    active_running_since: opts.activeRunningSince ?? opts.nowIso,
    finished_at: null,
    updated_at: opts.nowIso,
    auto_reject_parked: 0,
  });
  folio.store.tasks.updateTask(taskId, {
    current_stage_id: stageId,
    current_run_id: runId,
    workflow_state: "running",
    updated_at: opts.nowIso,
  });
  return { taskId, stageId, runId };
}

describe("timeout active running clock, retired triage, and inline diagnostics", () => {
  it("tracks active_running_since separately from started_at across awaiting_delivery wake and permission recovery", async () => {
    let nowMs = Date.parse("2026-12-25T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const { folio } = await createAuthedApp({ now: clock, timerPollMs: 0 });

    const { taskId, stageId, runId } = createRunningTask(folio, {
      timeoutSeconds: null,
      nowIso: new Date(nowMs).toISOString(),
    });
    expect(folio.store.runs.getStageRun(runId)?.active_running_since).toBe("2026-12-25T00:00:00.000Z");

    // 1. Run 10m, park awaiting_delivery with an existing snooze -> snooze must be cleared.
    nowMs += 10 * 60_000;
    folio.store.runs.updateStageRun(runId, {
      timeout_snoozed_until: new Date(nowMs + 30 * 60_000).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    });
    folio.store.runs.updateStageRun(runId, { status: "awaiting_delivery", updated_at: new Date(nowMs).toISOString() });
    folio.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: new Date(nowMs).toISOString() });
    expect(folio.store.runs.getStageRun(runId)?.timeout_snoozed_until).toBeNull();
    expect(folio.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeNull();

    // 2. Stay parked for 8h, then human reply wakes agent -> active clock restarts at wake time.
    nowMs += 8 * 3600_000;
    const wakeIso = new Date(nowMs).toISOString();
    const runAtWake = folio.store.runs.getStageRun(runId)!;
    const terminal = (folio.engine as unknown as {
      flows: { observationsCommit: { terminal: { resumeRun: (r: typeof runAtWake, follow?: boolean) => void } } };
    }).flows.observationsCommit.terminal;
    terminal.resumeRun(runAtWake, false);

    const resumed = folio.store.runs.getStageRun(runId)!;
    expect(resumed.started_at).toBe("2026-12-25T00:00:00.000Z");
    expect(resumed.active_running_since).toBe(wakeIso);

    // 1s and 59m after wake: must NOT trigger timeout.
    nowMs += 1_000;
    await folio.engine.processDueTimers(new Date(nowMs));
    expect(folio.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeNull();

    nowMs += 59 * 60_000 - 1_000;
    await folio.engine.processDueTimers(new Date(nowMs));
    expect(folio.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeNull();

    // 60m after wake: triggers timeout with site_default and ~3600s elapsed (NOT ~9h).
    nowMs += 60_000;
    await folio.engine.processDueTimers(new Date(nowMs));
    const escalated = folio.store.runs.getStageRun(runId)!;
    expect(escalated.timeout_escalated_at).toBe(new Date(nowMs).toISOString());
    expect(escalated.timeout_source).toBe("site_default");
    expect(escalated.timeout_effective_seconds).toBe(3600);
    expect(folio.store.tasks.listTasks({}).length).toBe(1);

    const act = folio.store.collaboration.listActivity(taskId).find((row) => row.kind === "stage_timeout_escalated");
    expect(act?.body).toContain("3600");
    expect(act?.body).not.toContain("33000");

    // 3. Snooze works and does NOT reset active_running_since.
    await folio.engine.snoozeTimeout(taskId, stageId, { kind: "human", name: "Owner" }, { expectedRunId: runId });
    const snoozed = folio.store.runs.getStageRun(runId)!;
    expect(snoozed.timeout_escalated_at).toBeNull();
    expect(snoozed.timeout_snoozed_until).toBe(new Date(nowMs + 3600_000).toISOString());
    expect(snoozed.active_running_since).toBe(wakeIso);

    // 4. Permission block lifted via resumeRun resets active_running_since.
    nowMs += 20 * 60_000;
    folio.store.tasks.updateTask(taskId, { workflow_state: "blocked", updated_at: new Date(nowMs).toISOString() });
    nowMs += 40 * 60_000;
    terminal.resumeRun(folio.store.runs.getStageRun(runId)!, false);
    const afterPerm = folio.store.runs.getStageRun(runId)!;
    expect(afterPerm.active_running_since).toBe(new Date(nowMs).toISOString());
    expect(afterPerm.timeout_snoozed_until).toBeNull();
  });

  it("shifts active_running_since and unexpired snooze on outage recovery without letting follow-up resumeRun wipe it", async () => {
    let nowMs = Date.parse("2026-12-25T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const { folio } = await createAuthedApp({ now: clock, timerPollMs: 0 });
    const { taskId, runId } = createRunningTask(folio, {
      timeoutSeconds: 3600,
      nowIso: new Date(nowMs).toISOString(),
    });
    const terminal = (folio.engine as unknown as {
      flows: {
        observationsCommit: {
          terminal: {
            clearUnreachable: (r: NonNullable<ReturnType<typeof folio.store.runs.getStageRun>>, outcome: string) => void;
            silenceUnreachable: (r: NonNullable<ReturnType<typeof folio.store.runs.getStageRun>>) => void;
            resumeRun: (r: NonNullable<ReturnType<typeof folio.store.runs.getStageRun>>, follow?: boolean) => void;
          };
        };
      };
    }).flows.observationsCommit.terminal;

    // Active 20m, snoozed until +80m from start, then unreachable for 8h.
    nowMs += 20 * 60_000;
    const unreachableAt = new Date(nowMs).toISOString();
    const snoozedAt = new Date(nowMs + 60 * 60_000).toISOString();
    folio.store.runs.updateStageRun(runId, {
      paseo_unreachable_at: unreachableAt,
      timeout_snoozed_until: snoozedAt,
      updated_at: unreachableAt,
    });
    folio.store.tasks.updateTask(taskId, { workflow_state: "blocked", updated_at: unreachableAt });

    // Reconnect after 8h sleep.
    nowMs += 8 * 3600_000;
    const staleBeforeClear = folio.store.runs.getStageRun(runId)!;
    terminal.clearUnreachable(staleBeforeClear, "recovered");
    // Follow-up resumeRun with stale snapshot must NOT overwrite the shifted clock.
    terminal.resumeRun(staleBeforeClear, false);

    const recovered = folio.store.runs.getStageRun(runId)!;
    expect(recovered.active_running_since).toBe("2026-12-25T08:00:00.000Z");
    expect(recovered.timeout_snoozed_until).toBe("2026-12-25T09:20:00.000Z");

    nowMs += 1_000;
    await folio.engine.processDueTimers(new Date(nowMs));
    expect(folio.store.runs.getStageRun(runId)?.timeout_escalated_at).toBeNull();

    // silenceUnreachable path shifts clock too.
    nowMs += 10 * 60_000;
    const secondOutage = new Date(nowMs).toISOString();
    folio.store.runs.updateStageRun(runId, { paseo_unreachable_at: secondOutage, updated_at: secondOutage });
    folio.store.tasks.updateTask(taskId, { workflow_state: "blocked", updated_at: secondOutage });
    nowMs += 30 * 60_000;
    terminal.silenceUnreachable(folio.store.runs.getStageRun(runId)!);
    expect(folio.store.runs.getStageRun(runId)?.active_running_since).toBe("2026-12-25T08:30:00.000Z");
  });

  it("drops timeout_triage_runs on migration while keeping historical tasks, ignores legacy policy keys on read, and rejects retired fields on write", async () => {
    const dbDir = makeDir("folio-mig-");
    const store = new FolioStore(path.join(dbDir, "desk.sqlite"));
    try {
      const cols = store.db.prepare("PRAGMA table_info(stage_runs)").all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "active_running_since")).toBe(true);
      const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'timeout_triage_runs'").all();
      expect(tables).toHaveLength(0);
    } finally {
      store.close();
    }

    const { folio, auth, adminToken } = await createAuthedApp({ timerPollMs: 0 });
    folio.store.settings.setSetting(
      TIMEOUT_POLICY_SETTING_KEY,
      JSON.stringify({ defaultTimeoutSeconds: 7200, triageEnabled: false, triagePromptTemplate: "old prompt", version: 3, updatedAt: "2026-12-25T00:00:00.000Z" }),
    );
    const read = readTimeoutPolicy(folio.store);
    expect(read).toEqual({ defaultTimeoutSeconds: 7200, version: 3, updatedAt: "2026-12-25T00:00:00.000Z" });
    expect("triageEnabled" in read).toBe(false);
    expect("triagePromptTemplate" in read).toBe(false);

    // Human PATCH rejects retired fields with 400 and zero write.
    const humanReject = await folio.app.request(
      "http://localhost/api/settings/timeout",
      authed(auth, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultTimeoutSeconds: 1800, triageEnabled: true, version: 3 }),
      }),
    );
    expect(humanReject.status).toBe(400);
    expect(readTimeoutPolicy(folio.store).version).toBe(3);

    // Admin REST PATCH rejects triagePromptTemplate with 400.
    const adminReject = await folio.app.request("http://localhost/api/agent/v1/settings/timeout", {
      method: "PATCH",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ defaultTimeoutSeconds: 1800, triagePromptTemplate: "", version: 3 }),
    });
    expect(adminReject.status).toBe(400);
    expect(readTimeoutPolicy(folio.store).version).toBe(3);

    // Clean save writes only the 3 keys.
    const saved = saveTimeoutPolicy(folio.store, { defaultTimeoutSeconds: null, version: 3 }, "2026-12-25T01:00:00.000Z");
    expect(saved).toEqual({ defaultTimeoutSeconds: null, version: 4, updatedAt: "2026-12-25T01:00:00.000Z" });
    const rawStored = JSON.parse(folio.store.settings.getSetting(TIMEOUT_POLICY_SETTING_KEY)!) as Record<string, unknown>;
    expect(Object.keys(rawStored).sort()).toEqual(["defaultTimeoutSeconds", "updatedAt", "version"]);
  });

  it("serves human-only redacted inline timeout diagnostics with auth guards, bounded timeout, and graceful degradation", async () => {
    const secret = secretValue();
    const session = new FakeSession();
    const agent = sampleAgent({ id: "agt_diag", cwd: "/tmp/work", status: "running", updatedAt: "2026-12-25T04:55:00.000Z" });
    session.agents.push(agent);
    const items: Array<{ type?: string; text?: string; name?: string; status?: string; detail?: Record<string, unknown>; timestamp?: string | null }> = [];
    for (let i = 0; i < 10; i++) {
      items.push({
        type: "tool_call",
        name: `tool_${i}`,
        status: i === 9 ? "running" : "completed",
        detail: { type: "shell", command: `echo ${secret} ${"x".repeat(300)} ${i}` },
        timestamp: `2026-12-25T04:5${i % 10}:00.000Z`,
      });
    }
    items.push({ type: "user_message", text: "USER SECRET PROMPT", timestamp: "2026-12-25T04:50:00.000Z" });
    items.push({ type: "assistant_message", text: `Progress 1 ${secret}`, timestamp: "2026-12-25T04:56:00.000Z" });
    items.push({ type: "assistant_message", text: "Progress 2", timestamp: "2026-12-25T04:57:00.000Z" });
    items.push({ type: "assistant_message", text: `Progress 3 ${"y".repeat(300)}`, timestamp: "2026-12-25T04:58:00.000Z" });
    session.timelineItems.set("agt_diag", items);

    const { folio, auth, adminToken } = await createAuthedApp({
      opener: () => session,
      timerPollMs: 0,
      timeoutDiagnosticTimeoutMs: 50,
    });
    folio.store.connections.insertConnection({
      id: "con_diag",
      name: "Local",
      url: "http://127.0.0.1:9999",
      transport: "direct",
      relay_security: "plain",
      watch_enabled: 1,
      inject_folio_mcp: 1,
      system_prompt: "",
      server_id: "srv_1",
      endpoint_generation: 1,
      created_at: "2026-12-25T00:00:00.000Z",
      updated_at: "2026-12-25T00:00:00.000Z",
    });
    folio.secrets.set("con_diag", secret);
    await folio.bridge.restoreWatches();

    const { taskId, stageId, runId } = createRunningTask(folio, {
      timeoutSeconds: 3600,
      connectionId: "con_diag",
      endpointGeneration: 1,
      agentId: "agt_diag",
      nowIso: "2026-12-25T00:00:00.000Z",
      activeRunningSince: "2026-12-25T04:00:00.000Z",
    });
    folio.store.runs.updateStageRun(runId, {
      timeout_escalated_at: "2026-12-25T05:00:00.000Z",
      timeout_escalation_count: 1,
      timeout_source: "stage",
      timeout_effective_seconds: 3600,
      updated_at: "2026-12-25T05:00:00.000Z",
    });

    const diagPath = `http://localhost/api/tasks/${taskId}/stages/${stageId}/timeout/diagnostics?runId=${runId}`;

    // Unauthenticated & Bearer token rejected with 401.
    expect((await folio.app.request(diagPath)).status).toBe(401);
    expect((await folio.app.request(diagPath, { headers: { authorization: `Bearer ${adminToken}` } })).status).toBe(401);

    // Wrong runId -> 409 stale_run.
    const stale = await folio.app.request(
      `http://localhost/api/tasks/${taskId}/stages/${stageId}/timeout/diagnostics?runId=run_other`,
      { headers: { cookie: auth.cookie } },
    );
    expect(stale.status).toBe(409);

    // Valid human request -> 200 redacted & bounded.
    const okRes = await folio.app.request(diagPath, { headers: { cookie: auth.cookie } });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    const okJson = await okRes.json() as {
      available: boolean;
      reason: string | null;
      diagnostic: {
        agentStatus: string;
        toolCalls: Array<{ name: string; summary: string }>;
        assistantSnippets: Array<{ text: string }>;
        elapsedSeconds: number | null;
      };
    };
    expect(okJson.available).toBe(true);
    expect(okJson.reason).toBeNull();
    expect(okJson.diagnostic.agentStatus).toBe("running");
    expect(okJson.diagnostic.toolCalls).toHaveLength(8);
    expect(okJson.diagnostic.assistantSnippets).toHaveLength(2);
    expect(okJson.diagnostic.toolCalls[7].name).toBe("tool_9");
    expect(JSON.stringify(okJson)).not.toContain(secret);
    expect(JSON.stringify(okJson)).not.toContain("USER SECRET PROMPT");
    for (const call of okJson.diagnostic.toolCalls) expect(call.summary.length).toBeLessThanOrEqual(240);
    for (const snippet of okJson.diagnostic.assistantSnippets) expect(snippet.text.length).toBeLessThanOrEqual(240);

    // Outbound webhook payload contains zero diagnostic fields.
    const event = {
      id: "evt_diag",
      seq: 1,
      type: "stage.timeout_escalated" as const,
      taskId,
      projectId: folio.store.tasks.getTask(taskId)!.project_id,
      stageId,
      stageRunId: runId,
      at: "2026-12-25T05:00:00.000Z",
      payload: { stageName: "Build", timeoutSeconds: 3600, escalationCount: 1, mode: "inbox" },
    };
    const webhookPayload = buildOutboundEventEnvelope(
      folio.store,
      "dlv_1",
      { id: "wh_test", name: "Test" } as Parameters<typeof buildOutboundEventEnvelope>[2],
      event,
      "stage.timeout_escalated",
      [secret],
    );
    expect(JSON.stringify(webhookPayload)).not.toContain("toolCalls");
    expect(JSON.stringify(webhookPayload)).not.toContain("assistantSnippets");
    expect(JSON.stringify(webhookPayload)).not.toContain(secret);

    // Timeout graceful degradation -> 200 unavailable.
    session.readTimeoutDiagnosticTimeline = () => new Promise(() => undefined);
    const timedOutRes = await folio.app.request(diagPath, { headers: { cookie: auth.cookie } });
    expect(timedOutRes.status).toBe(200);
    expect(await timedOutRes.json()).toEqual({ available: false, reason: "unavailable", diagnostic: null });

    // Offline graceful degradation -> 200 connection_offline.
    await folio.bridge.shutdown();
    const offlineRes = await folio.app.request(diagPath, { headers: { cookie: auth.cookie } });
    expect(offlineRes.status).toBe(200);
    expect(await offlineRes.json()).toEqual({ available: false, reason: "connection_offline", diagnostic: null });

    // Missing task -> 404.
    expect((await folio.app.request(`http://localhost/api/tasks/tsk_missing/stages/${stageId}/timeout/diagnostics`, { headers: { cookie: auth.cookie } })).status).toBe(404);

    // Not escalated -> 409 timeout_not_active.
    folio.store.runs.updateStageRun(runId, { timeout_escalated_at: null, updated_at: "2026-12-25T05:01:00.000Z" });
    expect((await folio.app.request(diagPath, { headers: { cookie: auth.cookie } })).status).toBe(409);
  });

  it("redacts knownSecrets before 240-char clipping across tool_call and assistant_message boundaries", async () => {
    const boundarySecret = ["MYSECRET", "VALUE", "AT", "BOUNDARY", "1234567890"].join("_");
    const prefix = boundarySecret.slice(0, 12);
    const agent = sampleAgent({ id: "agt_boundary", cwd: "/tmp/work", status: "running", updatedAt: "2026-12-25T04:55:00.000Z" });
    const projection = await readTimelineForTimeoutDiagnostic(
      {
        async refetch() {
          return {
            agentId: "agt_boundary",
            agent: { ...agent, pendingPermissions: [] },
            entries: [
              {
                item: {
                  type: "tool_call",
                  name: `${"n".repeat(225)}${boundarySecret}_tail`,
                  status: "running",
                  detail: { type: "shell", command: `${"a".repeat(225)}${boundarySecret}_end` },
                  timestamp: "2026-12-25T04:55:00.000Z",
                },
                timestamp: "2026-12-25T04:55:00.000Z",
              },
              {
                item: {
                  type: "assistant_message",
                  text: `${"b".repeat(225)}${boundarySecret}_msg`,
                  timestamp: "2026-12-25T04:56:00.000Z",
                },
                timestamp: "2026-12-25T04:56:00.000Z",
              },
            ],
          };
        },
      },
      "agt_boundary",
    );
    expect(projection).not.toBeNull();
    const handle = {
      session: { readTimeoutDiagnosticTimeline: async () => projection },
      epoch: 1,
      watchGen: 1,
      endpointGeneration: 1,
    };
    const response = await readLiveTimeoutDiagnosticSnapshot({
      agentId: "agt_boundary",
      activeRunningSince: "2026-12-25T04:00:00.000Z",
      now: new Date("2026-12-25T05:00:00.000Z"),
      expectedEndpointGeneration: 1,
      getLiveHandle: () => handle,
      knownSecrets: () => [boundarySecret],
    });
    expect(response.available).toBe(true);
    if (!response.available) return;
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(boundarySecret);
    expect(serialized).not.toContain(prefix);
    expect(response.diagnostic.toolCalls[0].name.length).toBeLessThanOrEqual(240);
    expect(response.diagnostic.toolCalls[0].summary.length).toBeLessThanOrEqual(240);
    expect(response.diagnostic.assistantSnippets[0].text.length).toBeLessThanOrEqual(240);
    expect(response.diagnostic.toolCalls[0].summary).toContain("[REDACTED]");
    expect(response.diagnostic.assistantSnippets[0].text).toContain("[REDACTED]");
  });

  it("resets active_running_since when a pending permission is approved during a host outage", async () => {
    let nowMs = Date.parse("2026-12-25T00:00:00.000Z");
    const clock = () => new Date(nowMs);
    const session = new FakeSession();
    const { folio } = await createAuthedApp({ opener: () => session, now: clock, timerPollMs: 0 });
    folio.store.connections.insertConnection({
      id: "con_perm_outage",
      name: "Local",
      url: "http://127.0.0.1:19998",
      transport: "direct",
      relay_security: "plain",
      watch_enabled: 1,
      inject_folio_mcp: 1,
      system_prompt: "",
      server_id: "srv_perm",
      endpoint_generation: 1,
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    });
    session.agents = [];
    await folio.bridge.watch("con_perm_outage");
    const { taskId, runId } = createRunningTask(folio, {
      timeoutSeconds: 3600,
      connectionId: "con_perm_outage",
      endpointGeneration: 1,
      agentId: "agt_perm_outage",
      nowIso: new Date(nowMs).toISOString(),
    });

    // T0+10m: permission pending persisted in observation, workflow blocked.
    nowMs += 10 * 60_000;
    const permAgent = sampleAgent({
      id: "agt_perm_outage",
      cwd: "/tmp/work",
      status: "running",
      pendingPermissions: [{ id: "p1", name: "shell", kind: "tool", title: "Run shell", description: null }],
    });
    folio.store.connections.syncObservations("con_perm_outage", {
      upserts: [{
        connection_id: "con_perm_outage",
        agent_id: "agt_perm_outage",
        payload_json: JSON.stringify(permAgent),
        observed_at: new Date(nowMs).toISOString(),
      }],
      deleteAgentIds: [],
    });
    folio.store.tasks.updateTask(taskId, { workflow_state: "blocked", updated_at: new Date(nowMs).toISOString() });

    // T0+20m: host goes unreachable while waiting on permission.
    nowMs += 10 * 60_000;
    folio.store.runs.updateStageRun(runId, {
      paseo_unreachable_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    });

    // T0+2h: host reconnects and permission has been resolved (pendingPermissions: []).
    nowMs = Date.parse("2026-12-25T02:00:00.000Z");
    const reconnectIso = new Date(nowMs).toISOString();
    const resolvedAgent = sampleAgent({
      id: "agt_perm_outage",
      cwd: "/tmp/work",
      status: "running",
      pendingPermissions: [],
      updatedAt: reconnectIso,
    });
    session.agents = [resolvedAgent];
    const commit = (folio.engine as unknown as {
      flows: {
        observationsCommit: {
          commitCheck: (obs: {
            kind: "check";
            ticket: {
              runId: string;
              connectionId: string;
              agentId: string;
              endpointGeneration: number;
              candidateIndex: number;
              turnGeneration: number;
              generation: number;
              token: number;
            };
            answer: { ok: true; value: typeof resolvedAgent };
          }) => Promise<void>;
        };
      };
    }).flows.observationsCommit;
    await commit.commitCheck({
      kind: "check",
      ticket: {
        runId,
        connectionId: "con_perm_outage",
        agentId: "agt_perm_outage",
        endpointGeneration: 1,
        candidateIndex: 0,
        turnGeneration: 0,
        generation: 1,
        token: 1,
      },
      answer: { ok: true, value: resolvedAgent },
    });

    const after = folio.store.runs.getStageRun(runId)!;
    // Must reset to reconnectIso (T0+2h), NOT shift from T0+0m by outageMs (T0+1h40m).
    expect(after.active_running_since).toBe(reconnectIso);
    expect(after.paseo_unreachable_at).toBeNull();
  });

  it("upgrades a legacy DB with timeout_triage_runs rows idempotently while keeping historical tasks", () => {
    const dbDir = makeDir("folio-upgrade-");
    const store = new FolioStore(path.join(dbDir, "desk.sqlite"));
    try {
      const nowIso = "2026-12-25T00:00:00.000Z";
      const projectId = newId("prj");
      store.tasks.insertProject({
        id: projectId,
        name: "Legacy",
        summary: "",
        default_template_id: null,
        default_connection_id: null,
        default_cwd: "",
        max_concurrency: 0,
        worktree_base: null,
        worktree_enabled: 1,
        default_model_candidates_json: "[]",
        default_prompt_template: "",
        created_at: nowIso,
        updated_at: nowIso,
      });
      const triageTaskId = newId("tsk");
      store.tasks.insertTask({
        id: triageTaskId,
        project_id: projectId,
        title: "Legacy triage task",
        description: "",
        status: "closed",
        priority: "none",
        owner_type: "human",
        owner_name: "Owner",
        owner_agent_key: null,
        reviewer_name: "",
        next_action: "",
        acceptance_criteria: "",
        template_id: null,
        current_stage_id: null,
        workflow_state: "closed",
        external_ref: null,
        external_url: "",
        external_source_id: null,
        max_rejects: 3,
        reject_limit_prompt: "",
        task_type_id: null,
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
        worktree_enabled: null,
        worktree_base: null,
      });
      const sourceTaskId = newId("tsk");
      const sourceStageId = newId("tstg");
      const sourceRunId = newId("run");
      store.tasks.insertTask({
        id: sourceTaskId,
        project_id: projectId,
        title: "Source task",
        description: "",
        status: "in_progress",
        priority: "none",
        owner_type: "human",
        owner_name: "Owner",
        owner_agent_key: null,
        reviewer_name: "",
        next_action: "",
        acceptance_criteria: "",
        template_id: null,
        current_stage_id: null,
        workflow_state: "running",
        external_ref: null,
        external_url: "",
        external_source_id: null,
        max_rejects: 3,
        reject_limit_prompt: "",
        task_type_id: null,
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: null,
        worktree_enabled: null,
        worktree_base: null,
      });
      store.db.prepare(`INSERT INTO task_stages(
        id, task_id, position, name, kind, status, created_at, updated_at
      ) VALUES (?, ?, 0, 'Build', 'agent', 'active', ?, ?)`).run(sourceStageId, sourceTaskId, nowIso, nowIso);
      store.runs.insertStageRun({
        id: sourceRunId,
        task_id: sourceTaskId,
        task_stage_id: sourceStageId,
        attempt: 1,
        kind: "agent",
        status: "running",
        connection_id: null,
        paseo_agent_id: null,
        paseo_agent_title: null,
        paseo_workspace_id: null,
        paseo_endpoint_generation: null,
        provider: "codex/gpt",
        candidate_index: 0,
        fallback_history_json: "[]",
        spawn_nonce: null,
        unreconciled_nonce: null,
        pending_switch_json: null,
        cwd: "/tmp/work",
        wake_at: null,
        delivery_summary: null,
        delivered_by: null,
        last_message: null,
        error: null,
        started_at: nowIso,
        finished_at: null,
        updated_at: nowIso,
        auto_reject_parked: 0,
      });
      store.db.exec(`
        CREATE TABLE IF NOT EXISTS timeout_triage_runs (
          id TEXT PRIMARY KEY,
          source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          source_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
          source_run_id TEXT NOT NULL REFERENCES stage_runs(id) ON DELETE CASCADE,
          escalation_count INTEGER NOT NULL,
          source_timeout_source TEXT NOT NULL CHECK(source_timeout_source IN ('stage', 'site_default')),
          triage_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'launching', 'running', 'delivered', 'failed', 'skipped', 'canceled')),
          skip_reason TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(source_run_id, escalation_count)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_timeout_triage_task
          ON timeout_triage_runs(triage_task_id) WHERE triage_task_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_timeout_triage_status
          ON timeout_triage_runs(status);
        CREATE INDEX IF NOT EXISTS idx_timeout_triage_source
          ON timeout_triage_runs(source_task_id, created_at DESC);
      `);
      store.db.prepare(
        `INSERT INTO timeout_triage_runs(
          id, source_task_id, source_stage_id, source_run_id, escalation_count,
          source_timeout_source, triage_task_id, status, skip_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 1, 'site_default', ?, 'delivered', NULL, ?, ?)`,
      ).run("trg_legacy", sourceTaskId, sourceStageId, sourceRunId, triageTaskId, nowIso, nowIso);
    } finally {
      store.close();
    }
    const reopened1 = new FolioStore(path.join(dbDir, "desk.sqlite"));
    reopened1.close();
    const reopened2 = new FolioStore(path.join(dbDir, "desk.sqlite"));
    try {
      const tableCount = reopened2.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'timeout_triage_runs'").get() as { n: number };
      const idxCount = reopened2.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_timeout_triage%'").get() as { n: number };
      expect(tableCount.n).toBe(0);
      expect(idxCount.n).toBe(0);
      const taskRow = reopened2.db.prepare("SELECT title FROM tasks WHERE title = 'Legacy triage task'").get() as { title: string } | undefined;
      expect(taskRow?.title).toBe("Legacy triage task");
    } finally {
      reopened2.close();
    }
  });

  it("returns demo_mode when DESK_DEMO=1", async () => {
    const { folio, auth } = await createAuthedApp({ timerPollMs: 0 }, { DESK_DEMO: "1" });
    const { taskId, stageId, runId } = createRunningTask(folio, {
      timeoutSeconds: 3600,
      nowIso: "2026-12-25T00:00:00.000Z",
    });
    folio.store.runs.updateStageRun(runId, {
      timeout_escalated_at: "2026-12-25T01:00:00.000Z",
      timeout_escalation_count: 1,
      timeout_source: "stage",
      timeout_effective_seconds: 3600,
      updated_at: "2026-12-25T01:00:00.000Z",
    });
    const res = await folio.app.request(
      `http://localhost/api/tasks/${taskId}/stages/${stageId}/timeout/diagnostics?runId=${runId}`,
      { headers: { cookie: auth.cookie } },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: false, reason: "demo_mode", diagnostic: null });
  });
});
