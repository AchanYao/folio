import { afterEach, expect, it } from "vitest";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";
import type { ModelSwitchConfig } from "../shared/model-switch.js";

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

async function start(session: FakeSession, providers: string[], beforeStart?: (desk: Awaited<ReturnType<typeof boot>>) => void) {
  session.holdWaits = true;
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const connection = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  expect(connection.status).toBe(201);
  const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
  expect((await json(desk, auth, "POST", `/api/connections/${connectionId}/watch`, {})).status).toBe(200);
  const project = await json(desk, auth, "POST", "/api/projects", { name: "切换", defaultConnectionId: connectionId, defaultCwd: "/work/app", maxConcurrency: 0 });
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "切换模板",
    catalogConnectionId: connectionId,
    stages: [{
      name: "开发", kind: "agent", position: 0, promptTemplate: "开发角色", autoAdvance: true,
      modelCandidates: providers.map((provider) => ({ provider, modeId: null, thinkingOptionId: null })),
    }],
  });
  expect(template.status).toBe(201);
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  const task = await json(desk, auth, "POST", "/api/tasks", {
    projectId, title: "切换", description: "做完", acceptanceCriteria: "能验收", templateId,
  });
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  beforeStart?.(desk);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  expect(session.creates).toHaveLength(1);
  return { desk, auth, taskId };
}

async function load(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, taskId: string) {
  const response = await json(desk, auth, "GET", `/api/tasks/${taskId}`);
  expect(response.status).toBe(200);
  return response.json() as Promise<{
    task: { workflowState: string };
    runs: Array<{ provider: string | null; candidateIndex: number; error: string | null; fallbackHistory: Array<{ mode: string; toProvider: string; source?: string; ruleId?: string | null }> }>;
  }>;
}

function activity(desk: Awaited<ReturnType<typeof boot>>, taskId: string) {
  return desk.store.db.prepare("SELECT kind, body FROM activity WHERE task_id = ?").all(taskId) as Array<{ kind: string; body: string }>;
}

it("switches in place on a 402 balance error and records the rule", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
  session.releaseWait({ status: "error", error: "402 Grok Build usage balance exhausted (stopReason=error, model=viate/grok-4.7)", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.candidateIndex === 1);
  const detail = await load(desk, auth, taskId);
  expect(detail.runs[0]?.fallbackHistory[0]).toMatchObject({ mode: "in_place", toProvider: "omp/cursor/grok-4.7", source: "stage_candidate", ruleId: "builtin_http_402_balance" });
  expect(session.creates).toHaveLength(1);
  const events = desk.store.db.prepare("SELECT outcome, rule_id, source FROM model_switch_events WHERE task_id = ?").all(taskId) as Array<{ outcome: string; rule_id: string; source: string }>;
  expect(events).toContainEqual({ outcome: "switched", rule_id: "builtin_http_402_balance", source: "stage_candidate" });
});

it("respawns across providers for a third-party quota error", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["antigravity/claude", "gemini/pro"]);
  session.releaseWait({ status: "error", error: "Third-party quota reached. Please switch to Gemini models.", lastMessage: null });
  await until(() => session.creates.length === 2);
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.fallbackHistory.length === 1);
  expect(session.switches).toEqual([]);
  expect((await load(desk, auth, taskId)).runs[0]?.fallbackHistory[0]).toMatchObject({ mode: "respawn", toProvider: "gemini/pro", ruleId: "builtin_third_party_quota" });
});

it("does not switch on auth, idle, permission, or stage timeout", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["omp/a", "omp/b"]);
  session.releaseWait({ status: "error", error: "401 unauthorized", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).task.workflowState !== "running");
  expect(session.switches).toEqual([]);
  expect(session.creates).toHaveLength(1);
  expect((await load(desk, auth, taskId)).runs[0]?.error ?? "").not.toContain("命中规则");

  const idle = new FakeSession();
  const parked = await start(idle, ["omp/a", "omp/b"]);
  idle.releaseWait({ status: "idle", error: null, lastMessage: "停下" });
  await until(async () => (await load(parked.desk, parked.auth, parked.taskId)).task.workflowState !== "running");
  expect(idle.switches).toEqual([]);

  const permission = new FakeSession();
  const blocked = await start(permission, ["omp/a", "omp/b"]);
  permission.releaseWait({ status: "permission", error: "need access", lastMessage: null });
  await until(async () => (await load(blocked.desk, blocked.auth, blocked.taskId)).task.workflowState !== "running");
  expect(permission.switches).toEqual([]);

  const timeout = new FakeSession();
  const waiting = await start(timeout, ["omp/a", "omp/b"]);
  timeout.releaseWait({ status: "timeout", error: "429 rate limit", lastMessage: null });
  await until(() => activity(waiting.desk, waiting.taskId).some((item) => item.kind === "stage_timeout"));
  expect(timeout.switches).toEqual([]);
  expect(timeout.creates).toHaveLength(1);
});

it("uses a mapping before the remaining stage candidate, then still keeps that candidate", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["omp/a", "omp/c"]);
  await configure(desk, auth, (config) => {
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "omp/b", modeId: null, thinkingOptionId: null }] }];
  });
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.provider === "omp/b");
  expect((await load(desk, auth, taskId)).runs[0]).toMatchObject({ candidateIndex: 0, fallbackHistory: [{ source: "mapping", toProvider: "omp/b" }] });
  session.releaseWait({ status: "error", error: "429 too many requests", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.provider === "omp/c");
  expect((await load(desk, auth, taskId)).runs[0]?.candidateIndex).toBe(1);
});

it("prefers the stage candidate when stage resolution comes first", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["omp/a", "omp/b"]);
  await configure(desk, auth, (config) => {
    config.targetResolutionOrder = "stage_first";
    config.mappings = [{ id: "msm_exact00001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "codex/c", modeId: null, thinkingOptionId: null }] }];
  });
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.candidateIndex === 1);
  expect(session.creates).toHaveLength(1);
  expect((await load(desk, auth, taskId)).runs[0]?.provider).toBe("omp/b");
});

it("follows the same-provider mode and does not respawn after an in-place rejection when that is forbidden", async () => {
  const respawn = new FakeSession();
  const first = await start(respawn, ["omp/a", "omp/b"]);
  await configure(first.desk, first.auth, (config) => { config.sameProviderMode = "respawn_only"; });
  respawn.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(() => respawn.creates.length === 2);
  expect(respawn.switches).toEqual([]);

  const rejected = new FakeSession();
  rejected.failSwitch = true;
  const second = await start(rejected, ["omp/a", "omp/b"]);
  await configure(second.desk, second.auth, (config) => { config.sameProviderMode = "in_place_only"; });
  rejected.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(second.desk, second.auth, second.taskId)).task.workflowState !== "running");
  expect(rejected.creates).toHaveLength(1);
  expect(rejected.switches).toHaveLength(1);
  expect((await load(second.desk, second.auth, second.taskId)).runs[0]?.error ?? "").toContain("不允许重建");
  expect(activity(second.desk, second.taskId).some((item) => item.kind === "model_switch_failed")).toBe(true);
  const failed = second.desk.store.db.prepare("SELECT outcome, reason_code FROM model_switch_events WHERE task_id = ?").all(second.taskId) as Array<{ outcome: string; reason_code: string }>;
  expect(failed).toContainEqual({ outcome: "failed", reason_code: "in_place_rejected" });
});

it("does not return to a model this run already failed", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["omp/a", "omp/b"]);
  session.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.provider === "omp/b");
  await configure(desk, auth, (config) => {
    config.mappings = [{ id: "msm_back000001", enabled: true, sourcePattern: "omp/b", targets: [{ provider: "omp/a", modeId: null, thinkingOptionId: null }] }];
  });
  session.releaseWait({ status: "error", error: "429 too many requests", lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).task.workflowState !== "running");
  expect(session.switches).toHaveLength(1);
  expect((await load(desk, auth, taskId)).runs[0]?.error ?? "").toContain("没有可切换的目标模型");
});

it("parks at the run limit, while disabled, and when every target is cooling down", async () => {
  const limited = new FakeSession();
  const first = await start(limited, ["omp/a", "omp/b", "omp/c"]);
  await configure(first.desk, first.auth, (config) => { config.maxSwitchesPerRun = 1; });
  limited.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(first.desk, first.auth, first.taskId)).runs[0]?.candidateIndex === 1);
  limited.releaseWait({ status: "error", error: "429 too many requests", lastMessage: null });
  await until(async () => (await load(first.desk, first.auth, first.taskId)).task.workflowState !== "running");
  expect(limited.switches).toHaveLength(1);
  expect((await load(first.desk, first.auth, first.taskId)).runs[0]?.error ?? "").toContain("已达本次运行自动切换上限");
  expect(activity(first.desk, first.taskId).some((item) => item.kind === "model_switch_skipped")).toBe(true);

  const disabled = new FakeSession();
  const second = await start(disabled, ["omp/a", "omp/b"]);
  await configure(second.desk, second.auth, (config) => { config.enabled = false; });
  disabled.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(second.desk, second.auth, second.taskId)).task.workflowState !== "running");
  expect(disabled.switches).toEqual([]);
  expect((await load(second.desk, second.auth, second.taskId)).runs[0]?.error ?? "").toContain("自动切模型已关闭");

  const cooled = new FakeSession();
  const third = await start(cooled, ["omp/a"]);
  await configure(third.desk, third.auth, (config) => {
    config.mappings = [{ id: "msm_cool000001", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "omp/b", modeId: null, thinkingOptionId: null }] }];
  });
  third.desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)").run("omp/b", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "cooled");
  cooled.releaseWait({ status: "error", error: "429 rate limit", lastMessage: null });
  await until(async () => (await load(third.desk, third.auth, third.taskId)).task.workflowState !== "running");
  expect(cooled.switches).toEqual([]);
  expect((await load(third.desk, third.auth, third.taskId)).runs[0]?.error ?? "").toContain("候选模型都在冷却中");
});

it("still starts at the first stage candidate while a cooldown exists", async () => {
  const session = new FakeSession();
  await start(session, ["omp/a", "omp/b"], (desk) => {
    desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)").run("omp/a", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "cooled");
  });
  expect(session.creates[0]?.options.provider).toBe("omp/a");
});

it("switches on a scoped custom rule and leaves an out-of-scope provider parked", async () => {
  const matched = new FakeSession();
  const first = await start(matched, ["antigravity/gemini", "antigravity/other"]);
  await configure(first.desk, first.auth, (config) => {
    config.rules.unshift({ id: "msr_customscope1", name: "scoped", category: "custom", enabled: true, builtin: false, matchType: "keyword", pattern: "special-fault", providerScope: "antigravity" });
  });
  matched.releaseWait({ status: "error", error: "special-fault", lastMessage: null });
  await until(async () => (await load(first.desk, first.auth, first.taskId)).runs[0]?.provider === "antigravity/other");
  expect((await load(first.desk, first.auth, first.taskId)).runs[0]?.fallbackHistory[0]?.ruleId).toBe("msr_customscope1");

  const missed = new FakeSession();
  const second = await start(missed, ["omp/a", "omp/b"]);
  await configure(second.desk, second.auth, (config) => {
    config.rules.unshift({ id: "msr_customscope1", name: "scoped", category: "custom", enabled: true, builtin: false, matchType: "keyword", pattern: "special-fault", providerScope: "antigravity" });
  });
  missed.releaseWait({ status: "error", error: "special-fault", lastMessage: null });
  await until(async () => (await load(second.desk, second.auth, second.taskId)).task.workflowState !== "running");
  expect(missed.switches).toEqual([]);
  expect((await load(second.desk, second.auth, second.taskId)).runs[0]?.error ?? "").not.toContain("命中规则");
});
