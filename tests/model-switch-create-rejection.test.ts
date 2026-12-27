import { afterEach, expect, it } from "vitest";
import { activeRunningTaskCount, authed, bindTaskSnapshot, boot, cleanup, FakeSession, login, setProjectConcurrencyPool } from "./helpers.js";
import type { ModelSwitchConfig } from "../shared/model-switch.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { WorkflowEngine } from "../server/domain/workflow/engine.js";

const opened: Array<{ close: () => Promise<void>; root: string }> = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (desk) => {
    await desk.close();
    await cleanup(desk.root);
  }));
});

function json(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function until(ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for workflow");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function configure(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, patch: (config: ModelSwitchConfig) => void) {
  const current = ((await (await json(desk, auth, "GET", "/api/model-switch/config")).json()) as { config: ModelSwitchConfig }).config;
  patch(current);
  const saved = await json(desk, auth, "PUT", "/api/model-switch/config", current);
  expect(saved.status).toBe(200);
}

/** Script createAgent calls in order; `"ok"` delegates to the real fake create. */
function scriptCreates(session: FakeSession, steps: Array<Error | "ok">): string[] {
  const original = session.createAgent.bind(session);
  const attempts: string[] = [];
  let index = 0;
  session.createAgent = async (options) => {
    attempts.push(options.provider);
    const step = steps[index] ?? "ok";
    index += 1;
    if (step instanceof Error) throw step;
    return original(options);
  };
  return attempts;
}

async function setup(session: FakeSession, providers: string[], options?: { maxConcurrency?: number; configure?: (config: ModelSwitchConfig) => void }) {
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(connection.status).toBe(201);
  const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const project = await json(desk, auth, "POST", "/api/projects", {
    name: "创建期切换", defaultConnectionId: connectionId, defaultCwd: "/work/app",
  });
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  if ((options?.maxConcurrency ?? 0) > 0) setProjectConcurrencyPool(desk.store, projectId, options!.maxConcurrency!);
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "创建期切换模板",
    catalogConnectionId: connectionId,
    stages: [{
      name: "开发", kind: "agent", position: 0, promptTemplate: "开发角色", autoAdvance: true,
      modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    }],
  });
  expect(template.status).toBe(201);
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  if (options?.configure) await configure(desk, auth, options.configure);
  return { desk, auth, projectId, templateId, connectionId };
}

async function makeTask(ctx: Awaited<ReturnType<typeof setup>>, title = "创建期切换") {
  const task = await json(ctx.desk, ctx.auth, "POST", "/api/tasks", {
    projectId: ctx.projectId, title, description: "做完", acceptanceCriteria: "能验收", templateId: ctx.templateId,
  });
  expect(task.status).toBe(201);
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(ctx.desk.store, taskId, ctx.templateId);
  return taskId;
}

async function startTask(ctx: Awaited<ReturnType<typeof setup>>, taskId: string) {
  const started = await json(ctx.desk, ctx.auth, "POST", `/api/tasks/${taskId}/start`, {});
  expect(started.status).toBe(200);
}

function runOf(desk: Awaited<ReturnType<typeof boot>>, taskId: string): StageRunRow {
  const runId = desk.store.tasks.getTask(taskId)?.current_run_id ?? "";
  const run = desk.store.runs.getStageRun(runId);
  if (!run) throw new Error(`missing run for ${taskId}`);
  return run;
}

function history(desk: Awaited<ReturnType<typeof boot>>, taskId: string) {
  try {
    return JSON.parse(runOf(desk, taskId).fallback_history_json) as Array<Record<string, unknown>>;
  } catch {
    return [];
  }
}

function events(desk: Awaited<ReturnType<typeof boot>>, taskId: string) {
  return desk.store.db.prepare(
    "SELECT outcome, from_provider, to_provider, rule_id, reason_code, mode, source FROM model_switch_events WHERE task_id = ? ORDER BY rowid",
  ).all(taskId) as Array<{
    outcome: string;
    from_provider: string;
    to_provider: string | null;
    rule_id: string | null;
    reason_code: string;
    mode: string | null;
    source: string | null;
  }>;
}

function cooldowns(desk: Awaited<ReturnType<typeof boot>>) {
  return desk.store.db.prepare("SELECT provider, failed_at, expires_at, rule_id FROM model_switch_cooldowns").all() as Array<{
    provider: string;
    failed_at: string;
    expires_at: string;
    rule_id: string | null;
  }>;
}

function activities(desk: Awaited<ReturnType<typeof boot>>, taskId: string) {
  return desk.store.db.prepare("SELECT kind, body FROM activity WHERE task_id = ?").all(taskId) as Array<{ kind: string; body: string }>;
}

it.each([
  ["ACP session config", new Error("ACP session does not expose model configuration"), "builtin_acp_session_config"],
  ["quoted model not found", new Error('OMP RPC process exited with code 1 and signal null\nModel "viate/grok-4.7" not found'), "builtin_upstream_404_model"],
])("switches candidates when the first create is rejected for %s", async (_name, error, ruleId) => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [error, "ok"]);
  const ctx = await setup(session, ["antigravity-pro/gemini-4-hydrogen", "omp/viate/deepseek-v4.1-flash"], {
    configure: (config) => { config.cooldownSeconds = 45; },
  });
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "omp/viate/deepseek-v4.1-flash" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["antigravity-pro/gemini-4-hydrogen", "omp/viate/deepseek-v4.1-flash"]);
  expect(session.creates).toHaveLength(1);
  const run = runOf(ctx.desk, taskId);
  expect(run).toMatchObject({
    provider: "omp/viate/deepseek-v4.1-flash",
    candidate_index: 1,
    pending_switch_json: null,
  });
  expect(JSON.parse(run.fallback_history_json)).toEqual([
    expect.objectContaining({
      fromProvider: "antigravity-pro/gemini-4-hydrogen",
      toProvider: "omp/viate/deepseek-v4.1-flash",
      mode: "respawn",
      ruleId,
      source: "stage_candidate",
    }),
  ]);
  expect(events(ctx.desk, taskId)).toContainEqual(expect.objectContaining({
    outcome: "switched",
    from_provider: "antigravity-pro/gemini-4-hydrogen",
    to_provider: "omp/viate/deepseek-v4.1-flash",
    rule_id: ruleId,
    mode: "respawn",
  }));
  expect(cooldowns(ctx.desk)).toEqual([
    expect.objectContaining({ provider: "antigravity-pro/gemini-4-hydrogen", rule_id: ruleId }),
  ]);
  expect(Date.parse(cooldowns(ctx.desk)[0]!.expires_at) - Date.parse(cooldowns(ctx.desk)[0]!.failed_at)).toBe(45_000);
  expect(activeRunningTaskCount(ctx.desk.store, ctx.projectId)).toBe(1);
  expect(ctx.desk.store.auth.activeRunTokens(run.id)).toHaveLength(1);
});

it("applies the 30 minute channel cooldown for account-disabled create rejections", async () => {
  const session = new FakeSession();
  scriptCreates(session, [new Error("This service has been disabled in this account for violation of Terms of Service."), "ok"]);
  const ctx = await setup(session, ["antigravity/gemini-4-neon", "antigravity/claude", "omp/viate/gemini-4-neon"], {
    configure: (config) => { config.cooldownSeconds = 0; },
  });
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "omp/viate/gemini-4-neon" && runOf(ctx.desk, taskId).status === "running");
  expect(runOf(ctx.desk, taskId).candidate_index).toBe(2);
  expect(cooldowns(ctx.desk)).toEqual([
    expect.objectContaining({ provider: "antigravity/*", rule_id: "builtin_account_disabled" }),
  ]);
  expect(Date.parse(cooldowns(ctx.desk)[0]!.expires_at) - Date.parse(cooldowns(ctx.desk)[0]!.failed_at)).toBe(30 * 60 * 1000);
  expect(JSON.parse(runOf(ctx.desk, taskId).fallback_history_json)).toEqual([
    expect.objectContaining({ toProvider: "omp/viate/gemini-4-neon", source: "stage_candidate" }),
  ]);
});

it("uses mappings, then remaining stage candidates, and respawns even when sameProviderMode is in_place_only", async () => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [new Error("429 rate limit"), new Error("Third-party quota reached"), "ok"]);
  const ctx = await setup(session, ["omp/a", "omp/c"], {
    configure: (config) => {
      config.sameProviderMode = "in_place_only";
      config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "omp/b", modeId: null, thinkingOptionId: null }] }];
    },
  });
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "omp/c" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["omp/a", "omp/b", "omp/c"]);
  expect(runOf(ctx.desk, taskId)).toMatchObject({ provider: "omp/c", candidate_index: 1, pending_switch_json: null });
  expect(history(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ fromProvider: "omp/a", toProvider: "omp/b", source: "mapping", mode: "respawn" }),
    expect.objectContaining({ fromProvider: "omp/b", toProvider: "omp/c", source: "stage_candidate", mode: "respawn" }),
  ]);
  expect(session.switches).toEqual([]);
  expect(events(ctx.desk, taskId)).toContainEqual(expect.objectContaining({
    outcome: "failed",
    from_provider: "omp/a",
    to_provider: "omp/b",
    reason_code: "create_rejected",
    mode: "respawn",
  }));
});

it("uses the global fallback chain and continues after an intermediate create rejection", async () => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [new Error("ACP provider dsh did not initialize"), "ok"]);
  const ctx = await setup(session, ["omp/a"], {
    configure: (config) => {
      config.globalFallbackChain = [{ provider: "codex/fallback", modeId: null, thinkingOptionId: null }];
    },
  });
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "codex/fallback" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["omp/a", "codex/fallback"]);
  expect(runOf(ctx.desk, taskId).candidate_index).toBe(0);
  expect(history(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ fromProvider: "omp/a", toProvider: "codex/fallback", source: "global_fallback", mode: "respawn", ruleId: "builtin_acp_session_config" }),
  ]);
});

it("chains multiple create rejections, records the failed intermediate hop, and leaves no orphan run state", async () => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [
    new Error("ACP session does not expose model configuration"),
    new Error('Model "viate/grok-4.7" not found'),
    "ok",
  ]);
  const ctx = await setup(session, ["antigravity-pro/a", "omp/viate/b", "codex/c"]);
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "codex/c" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["antigravity-pro/a", "omp/viate/b", "codex/c"]);
  expect(session.creates).toHaveLength(1);
  expect(history(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ fromProvider: "antigravity-pro/a", toProvider: "omp/viate/b", ruleId: "builtin_acp_session_config" }),
    expect.objectContaining({ fromProvider: "omp/viate/b", toProvider: "codex/c", ruleId: "builtin_upstream_404_model" }),
  ]);
  expect(events(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ outcome: "failed", from_provider: "antigravity-pro/a", to_provider: "omp/viate/b", reason_code: "create_rejected" }),
    expect.objectContaining({ outcome: "switched", from_provider: "omp/viate/b", to_provider: "codex/c" }),
  ]);
  const run = runOf(ctx.desk, taskId);
  expect(run).toMatchObject({ status: "running", candidate_index: 2, pending_switch_json: null });
  expect(run.spawn_nonce).toBeTruthy();
  expect(ctx.desk.store.runs.listStageRuns(taskId)).toHaveLength(1);
  expect(activeRunningTaskCount(ctx.desk.store, ctx.projectId)).toBe(1);
  expect(ctx.desk.store.auth.activeRunTokens(run.id)).toHaveLength(1);
});

it("continues switching when a runtime respawn replacement create is rejected", async () => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [
    "ok",
    new Error("ACP session does not expose model configuration"),
    "ok",
  ]);
  const ctx = await setup(session, ["antigravity/a", "omp/b", "codex/c"]);
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).status === "running");
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => runOf(ctx.desk, taskId).provider === "codex/c" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["antigravity/a", "omp/b", "codex/c"]);
  expect(history(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ fromProvider: "antigravity/a", toProvider: "omp/b", mode: "respawn" }),
    expect.objectContaining({ fromProvider: "omp/b", toProvider: "codex/c", mode: "respawn" }),
  ]);
  expect(events(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ outcome: "failed", from_provider: "antigravity/a", to_provider: "omp/b", reason_code: "create_rejected" }),
    expect.objectContaining({ outcome: "switched", from_provider: "omp/b", to_provider: "codex/c" }),
  ]);
  expect(runOf(ctx.desk, taskId)).toMatchObject({ candidate_index: 2, pending_switch_json: null });
});

it("stops at the per-run switch limit after a failed intermediate create", async () => {
  const session = new FakeSession();
  const attempts = scriptCreates(session, [new Error("ACP session does not expose model configuration"), new Error("429 rate limit"), "ok"]);
  const ctx = await setup(session, ["omp/a", "omp/b", "omp/c"], {
    configure: (config) => { config.maxSwitchesPerRun = 1; },
  });
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).status === "error");
  expect(attempts).toEqual(["omp/a", "omp/b"]);
  const run = runOf(ctx.desk, taskId);
  expect(run.error ?? "").toContain("已达本次运行自动切换上限");
  expect(run.pending_switch_json).toBeNull();
  expect(run.spawn_nonce).toBeNull();
  expect(events(ctx.desk, taskId)).toContainEqual(expect.objectContaining({
    outcome: "skipped",
    reason_code: "max_switches_reached",
  }));
  expect(activities(ctx.desk, taskId)).toContainEqual(expect.objectContaining({ kind: "model_switch_skipped" }));
  expect(activeRunningTaskCount(ctx.desk.store, ctx.projectId)).toBe(0);
});

it("fails with skipped events when switching is disabled or all targets are cooling down", async () => {
  const disabled = new FakeSession();
  const disabledAttempts = scriptCreates(disabled, [new Error("ACP session does not expose model configuration"), "ok"]);
  const first = await setup(disabled, ["omp/a", "omp/b"], { configure: (config) => { config.enabled = false; } });
  const disabledTask = await makeTask(first);
  await startTask(first, disabledTask);
  await until(() => runOf(first.desk, disabledTask).status === "error");
  expect(disabledAttempts).toEqual(["omp/a"]);
  expect(runOf(first.desk, disabledTask).error ?? "").toContain("自动切模型已关闭");
  expect(runOf(first.desk, disabledTask).pending_switch_json).toBeNull();
  expect(events(first.desk, disabledTask)).toContainEqual(expect.objectContaining({ outcome: "skipped", reason_code: "disabled" }));
  expect(cooldowns(first.desk)).toEqual([]);

  const cooled = new FakeSession();
  const cooledAttempts = scriptCreates(cooled, [new Error("ACP session does not expose model configuration"), "ok"]);
  const second = await setup(cooled, ["omp/a", "omp/b"]);
  second.desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)")
    .run("omp/b", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "cooled");
  const cooledTask = await makeTask(second);
  await startTask(second, cooledTask);
  await until(() => runOf(second.desk, cooledTask).status === "error");
  expect(cooledAttempts).toEqual(["omp/a"]);
  expect(runOf(second.desk, cooledTask).error ?? "").toContain("候选模型都在冷却中");
  expect(runOf(second.desk, cooledTask).pending_switch_json).toBeNull();
  expect(events(second.desk, cooledTask)).toContainEqual(expect.objectContaining({ outcome: "skipped", reason_code: "all_targets_in_cooldown" }));
});

it("does not switch on non-model create rejections or unsent/unknown creation outcomes", async () => {
  const badRequest = new FakeSession();
  const badAttempts = scriptCreates(badRequest, [new Error("400 bad request: invalid parameters"), "ok"]);
  const first = await setup(badRequest, ["omp/a", "omp/b"]);
  const badTask = await makeTask(first);
  await startTask(first, badTask);
  await until(() => runOf(first.desk, badTask).status === "error");
  expect(badAttempts).toEqual(["omp/a"]);
  expect(runOf(first.desk, badTask).error ?? "").toContain("400 bad request");
  expect(runOf(first.desk, badTask).pending_switch_json).toBeNull();
  expect(events(first.desk, badTask)).toEqual([]);
  expect(cooldowns(first.desk)).toEqual([]);

  const notSent = new FakeSession();
  const notSentAttempts = scriptCreates(notSent, [
    Object.assign(new Error("offline"), { code: "DAEMON_NOT_CONNECTED" }),
    Object.assign(new Error("offline"), { code: "DAEMON_NOT_CONNECTED" }),
    "ok",
  ]);
  const second = await setup(notSent, ["omp/a", "omp/b"]);
  const notSentTask = await makeTask(second);
  await startTask(second, notSentTask);
  await until(() => runOf(second.desk, notSentTask).status === "running");
  expect(notSentAttempts.length).toBeGreaterThanOrEqual(2);
  expect(notSentAttempts.every((provider) => provider === "omp/a")).toBe(true);
  expect(runOf(second.desk, notSentTask).provider).toBe("omp/a");
  expect(events(second.desk, notSentTask)).toEqual([]);

  const unknown = new FakeSession();
  const unknownAttempts = scriptCreates(unknown, [new Error("Transport closed (code 1006)")]);
  const third = await setup(unknown, ["omp/a", "omp/b"]);
  const unknownTask = await makeTask(third);
  await startTask(third, unknownTask);
  await until(() => Boolean(unknownAttempts.length >= 1 && runOf(third.desk, unknownTask).paseo_unreachable_at));
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(unknownAttempts).toEqual(["omp/a"]);
  expect(runOf(third.desk, unknownTask).pending_switch_json).toBeNull();
  expect(events(third.desk, unknownTask)).toEqual([]);
});

it("switches after the creation ledger confirms a failed create, but not when the outcome is unknown", async () => {
  const session = new FakeSession();
  session.serverId = "srv_test";
  session.creationLifecycle = true;
  session.createdWorkspaceId = "ws_real";
  const attempts = scriptCreates(session, [
    new Error("Transport closed (code 1006)"),
    "ok",
  ]);
  session.creationSticky = {
    supported: true,
    error: null,
    snapshot: {
      kind: "agent",
      idempotencyKey: "ledger",
      revision: 1,
      phase: "failed",
      workspaceId: "ws_from_failed_ledger",
      agentId: null,
      error: 'Model "viate/grok-4.7" not found',
      outcomeUnknown: false,
    },
  };
  const ctx = await setup(session, ["omp/a", "omp/b"]);
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).provider === "omp/b" && runOf(ctx.desk, taskId).status === "running");
  expect(attempts).toEqual(["omp/a", "omp/b"]);
  expect(session.creates).toHaveLength(1);
  expect(session.creates[0]?.options.provider).toBe("omp/b");
  expect(session.creates[0]?.options.workspaceId).toBeUndefined();
  const run = runOf(ctx.desk, taskId);
  expect(run.paseo_workspace_id).toBe("ws_real");
  expect(history(ctx.desk, taskId)).toEqual([
    expect.objectContaining({ fromProvider: "omp/a", toProvider: "omp/b", ruleId: "builtin_upstream_404_model", mode: "respawn" }),
  ]);
  expect(events(ctx.desk, taskId)).toContainEqual(expect.objectContaining({
    outcome: "switched",
    from_provider: "omp/a",
    to_provider: "omp/b",
  }));

  const unknown = new FakeSession();
  unknown.serverId = "srv_test";
  unknown.creationLifecycle = true;
  const unknownAttempts = scriptCreates(unknown, [new Error("Transport closed (code 1006)")]);
  unknown.creationSticky = {
    supported: true,
    error: null,
    snapshot: {
      kind: "agent",
      idempotencyKey: "ledger",
      revision: 1,
      phase: "failed",
      workspaceId: "ws1",
      agentId: null,
      error: "429 rate limit",
      outcomeUnknown: true,
    },
  };
  const held = await setup(unknown, ["omp/a", "omp/b"]);
  const heldTask = await makeTask(held);
  await startTask(held, heldTask);
  await until(() => unknownAttempts.length >= 1 && Boolean(runOf(held.desk, heldTask).paseo_unreachable_at));
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(unknownAttempts).toEqual(["omp/a"]);
  expect(runOf(held.desk, heldTask)).toMatchObject({ status: "starting", paseo_agent_id: null, pending_switch_json: null });
  expect(events(held.desk, heldTask)).toEqual([]);
  expect(cooldowns(held.desk)).toEqual([]);
});

it("releases the concurrency slot and wakes a queued task when a create switch is skipped", async () => {
  const session = new FakeSession();
  const { promise: gate, resolve: releaseCreate } = Promise.withResolvers<void>();
  let blocked = false;
  const original = session.createAgent.bind(session);
  let calls = 0;
  session.createAgent = async (options) => {
    calls += 1;
    if (!blocked) {
      blocked = true;
      await gate;
      throw new Error("ACP session does not expose model configuration");
    }
    return original(options);
  };
  const ctx = await setup(session, ["omp/a"], { maxConcurrency: 1 });
  const firstTask = await makeTask(ctx, "占槽任务");
  const secondTask = await makeTask(ctx, "等待任务");
  const firstStart = json(ctx.desk, ctx.auth, "POST", `/api/tasks/${firstTask}/start`, {});
  await until(() => calls === 1);
  expect(runOf(ctx.desk, firstTask).status).toBe("starting");
  expect(activeRunningTaskCount(ctx.desk.store, ctx.projectId)).toBe(1);
  await startTask(ctx, secondTask);
  expect(ctx.desk.store.tasks.getTask(secondTask)?.workflow_state).toBe("waiting_slot");
  releaseCreate();
  expect((await firstStart).status).toBe(200);
  await until(() => runOf(ctx.desk, firstTask).status === "error" && runOf(ctx.desk, secondTask).status === "running");
  expect(calls).toBe(2);
  expect(runOf(ctx.desk, firstTask).error ?? "").toContain("没有可切换的目标模型");
  expect(runOf(ctx.desk, firstTask).pending_switch_json).toBeNull();
  expect(runOf(ctx.desk, secondTask)).toMatchObject({ provider: "omp/a", status: "running", pending_switch_json: null });
  expect(activeRunningTaskCount(ctx.desk.store, ctx.projectId)).toBe(1);
});

it("resumes an armed pending creation switch after a restart", async () => {
  const session = new FakeSession();
  scriptCreates(session, ["ok", "ok"]);
  const ctx = await setup(session, ["omp/a", "omp/b"]);
  const taskId = await makeTask(ctx);
  await startTask(ctx, taskId);
  await until(() => runOf(ctx.desk, taskId).status === "running");
  const run = runOf(ctx.desk, taskId);
  await ctx.desk.engine.close();
  ctx.desk.store.runs.updateStageRun(run.id, {
    status: "starting",
    paseo_agent_id: null,
    spawn_nonce: null,
    workspace_creation_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: JSON.stringify({
      nonce: "",
      targetCandidateIndex: 1,
      targetProvider: "omp/b",
      targetModeId: null,
      targetThinkingOptionId: null,
      newTokenId: "",
      newTokenHash: "",
      reason: "ACP session does not expose model configuration",
      lastMessage: null,
      oldAgentId: null,
      transport: "respawn",
      source: "stage_candidate",
      ruleId: "builtin_acp_session_config",
      ruleName: "ACP / provider startup config",
      fromModeId: null,
      fromThinkingOptionId: null,
      toModeId: null,
      toThinkingOptionId: null,
    }),
    updated_at: new Date().toISOString(),
  });
  const engine = new WorkflowEngine(ctx.desk.store, ctx.desk.bridge, "http://folio.test", 30, { timerPollMs: 0, directoryRetryMs: 5 });
  try {
    await engine.start();
    await until(() => runOf(ctx.desk, taskId).provider === "omp/b" && runOf(ctx.desk, taskId).status === "running");
    expect(history(ctx.desk, taskId)).toEqual([
      expect.objectContaining({ fromProvider: "omp/a", toProvider: "omp/b", mode: "respawn", ruleId: "builtin_acp_session_config" }),
    ]);
    expect(runOf(ctx.desk, taskId)).toMatchObject({ candidate_index: 1, pending_switch_json: null });
  } finally {
    await engine.close();
  }
});