import { afterEach, expect, it } from "vitest";
import {
  ACCOUNT_DISABLED_COOLDOWN_SECONDS,
  channelCooldownKey,
  cooldownPolicyForMatch,
  decideModelSwitch,
  defaultFaultRules,
  defaultModelSwitchConfig,
  isProviderCooled,
  regexIssue,
  type DecideInput,
  type FaultRule,
  type ModelSwitchConfig,
  type ModelSwitchDecision,
} from "../shared/model-switch.js";
import type { ModelCandidate } from "../shared/dto/connection.js";
import { authed, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";
import type { OpenedFolio } from "../server/open.js";

const opened: Array<{ close: () => Promise<void>; root: string }> = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (desk) => {
    await desk.close();
    await cleanup(desk.root);
  }));
});

const accountDisabled = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";
const upstream404 = "NOT_FOUND (code 404): Requested entity was not found.";
const resourceExhausted = "RESOURCE_EXHAUSTED (code 8): upstream backend exhausted";

function candidate(provider: string): ModelCandidate {
  return { provider, modeId: null, thinkingOptionId: null };
}

function decide(patch: Partial<DecideInput> & Pick<DecideInput, "errorText" | "current">) {
  return decideModelSwitch({
    config: defaultModelSwitchConfig(),
    stageCandidates: [],
    candidateIndex: 0,
    history: [],
    cooledProviders: [],
    ...patch,
  });
}

function ruleOf(id: string): FaultRule {
  const rule = defaultFaultRules().find((item) => item.id === id);
  if (!rule) throw new Error(`missing builtin ${id}`);
  return rule;
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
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

async function start(session: FakeSession, providers: string[]) {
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

function cooldowns(desk: Awaited<ReturnType<typeof boot>>) {
  return desk.store.db.prepare("SELECT provider, failed_at, expires_at, rule_id FROM model_switch_cooldowns").all() as Array<{ provider: string; failed_at: string; expires_at: string; rule_id: string | null }>;
}

it("ships the seven built-ins in stable order with valid patterns and new categories", () => {
  const rules = defaultFaultRules();
  expect(rules.map((rule) => rule.id)).toEqual([
    "builtin_http_402_balance",
    "builtin_third_party_quota",
    "builtin_rate_limit_429",
    "builtin_overloaded_529",
    "builtin_account_disabled",
    "builtin_upstream_404_model",
    "builtin_acp_session_config",
  ]);
  expect(rules.map((rule) => rule.category)).toEqual([
    "balance_exhausted", "quota_exhausted", "rate_limit", "overloaded", "account_disabled", "model_unavailable", "model_unavailable",
  ]);
  for (const rule of rules) {
    expect(rule.builtin).toBe(true);
    expect(rule.enabled).toBe(true);
    expect(regexIssue(rule.pattern), rule.id).toBeNull();
  }
});

it("matches RESOURCE_EXHAUSTED without 429 or quota words", () => {
  expect(decide({ errorText: resourceExhausted, current: candidate("omp/a") })).toMatchObject({
    action: "skip", reason: "no_target", match: { ruleId: "builtin_rate_limit_429", category: "rate_limit" },
  });
  expect(decide({ errorText: "resource exhausted", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_rate_limit_429" },
  });
  expect(decide({ errorText: "RESOURCE-EXHAUSTED", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_rate_limit_429" },
  });
});

it("matches account disabled and upstream 404 faults without widening ordinary errors", () => {
  expect(decide({ errorText: accountDisabled, current: candidate("antigravity/a") })).toMatchObject({
    match: { ruleId: "builtin_account_disabled", category: "account_disabled" },
  });
  expect(decide({
    errorText: `${accountDisabled}\nSubmit Appeal: https://example.test/appeal`,
    current: candidate("antigravity/a"),
  })).toMatchObject({ match: { ruleId: "builtin_account_disabled" } });
  expect(decide({ errorText: "Your account has been suspended", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_account_disabled" },
  });
  expect(decide({ errorText: "This service is disabled", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_account_disabled" },
  });
  expect(decide({ errorText: "Your account was disabled", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_account_disabled" },
  });

  expect(decide({ errorText: upstream404, current: candidate("antigravity-pro/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model", category: "model_unavailable" },
  });
  expect(decide({ errorText: "model_not_found", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model" },
  });
  expect(decide({ errorText: "The model gemini-4-neon does not exist.", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model" },
  });
  expect(decide({ errorText: "Model gemini-4-neon does not exist.", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model" },
  });
  expect(decide({ errorText: "model: gemini-4-neon does not exist", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model" },
  });
  expect(decide({ errorText: 'OMP RPC process exited with code 1 and signal null\nModel "viate/grok-4.7" not found', current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_upstream_404_model" },
  });
  expect(decide({ errorText: "ACP session does not expose model configuration", current: candidate("antigravity-pro/gemini-4-hydrogen") })).toMatchObject({
    match: { ruleId: "builtin_acp_session_config", category: "model_unavailable" },
  });
  expect(decide({ errorText: "ACP provider dsh did not initialize", current: candidate("dsh/agent") })).toMatchObject({
    match: { ruleId: "builtin_acp_session_config" },
  });
  expect(decide({ errorText: "ACP model configuration missing", current: candidate("omp/a") })).toMatchObject({
    match: { ruleId: "builtin_acp_session_config" },
  });

  for (const errorText of [
    "401 unauthorized",
    "403 forbidden",
    "400 bad request",
    "disk full",
    "feature is disabled",
    "Terms of Service updated",
    "404 Not Found",
    "HTTP 404: /api/users",
    "ENOENT: no such file or directory",
    "user not found",
  ]) {
    expect(decide({ errorText, current: candidate("omp/a"), stageCandidates: [candidate("omp/a"), candidate("omp/b")] }).action, errorText).toBe("ignore");
  }
});

it("derives channel cooldown keys and policies for account disabled faults", () => {
  expect(ACCOUNT_DISABLED_COOLDOWN_SECONDS).toBe(1800);
  expect(channelCooldownKey("antigravity/gemini-4-neon")).toBe("antigravity/*");
  expect(channelCooldownKey("omp/viate/grok-4.7")).toBe("omp/viate/*");
  expect(channelCooldownKey("plain")).toBe("plain");

  expect(cooldownPolicyForMatch({ category: "account_disabled" }, "antigravity/gemini-4-neon", 0)).toEqual({
    provider: "antigravity/*", seconds: 1800,
  });
  expect(cooldownPolicyForMatch({ category: "account_disabled" }, "antigravity/gemini-4-neon", 60)).toEqual({
    provider: "antigravity/*", seconds: 1800,
  });
  expect(cooldownPolicyForMatch({ category: "account_disabled" }, "antigravity/gemini-4-neon", 3600)).toEqual({
    provider: "antigravity/*", seconds: 3600,
  });
  expect(cooldownPolicyForMatch({ category: "rate_limit" }, "omp/a", 0)).toBeNull();
  expect(cooldownPolicyForMatch({ category: "rate_limit" }, "omp/a", 45)).toEqual({ provider: "omp/a", seconds: 45 });
  expect(cooldownPolicyForMatch({ category: "account_disabled" }, "", 0)).toBeNull();
});

it("matches wildcard channel cooldowns without matching sibling prefixes", () => {
  expect(isProviderCooled(["antigravity/*"], "antigravity/gemini-4-hydrogen")).toBe(true);
  expect(isProviderCooled(["antigravity/*"], "antigravity-pro/gemini-4-neon")).toBe(false);
  expect(isProviderCooled(["omp/viate/*"], "omp/viate/grok-4.7")).toBe(true);
  expect(isProviderCooled(["omp/viate/*"], "omp/cursor/grok-4.7")).toBe(false);
  expect(isProviderCooled(["omp/a"], "omp/a")).toBe(true);
  expect(isProviderCooled(["omp/a"], "omp/b")).toBe(false);
});

it("skips other models on the disabled channel in the same decision", () => {
  const stage = [candidate("antigravity/gemini-4-neon"), candidate("antigravity/claude"), candidate("omp/viate/gemini-4-neon")];
  const decision = decide({ errorText: accountDisabled, current: stage[0]!, stageCandidates: stage });
  expect(decision).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_account_disabled" },
    target: { provider: "omp/viate/gemini-4-neon" },
    skipped: [{ provider: "antigravity/claude", source: "stage_candidate", reason: "cooldown" }],
  });
  expect(decide({
    errorText: accountDisabled,
    current: stage[0]!,
    stageCandidates: [stage[0]!, stage[1]!],
  })).toMatchObject({ action: "skip", reason: "all_targets_in_cooldown", match: { ruleId: "builtin_account_disabled" } });
  expect(decide({
    errorText: accountDisabled,
    current: stage[0]!,
    stageCandidates: [stage[0]!, candidate("antigravity-pro/gemini-4-neon")],
  })).toMatchObject({ action: "switch", target: { provider: "antigravity-pro/gemini-4-neon" } });
});

it("upgrades a legacy four-rule config without losing custom rules, policy, mappings, or the chain", async () => {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const oldFour = defaultFaultRules().slice(0, 4).map((rule) => {
    if (rule.id === "builtin_http_402_balance") return { ...rule, enabled: false };
    if (rule.id === "builtin_rate_limit_429") {
      return { ...rule, pattern: String.raw`\b429\b|rate[\s_-]*limit|too many requests|usage limit|limit exceeded` };
    }
    return rule;
  });
  const custom: FaultRule = {
    id: "msr_keepcustom1", name: "mine", category: "custom", enabled: true, builtin: false,
    matchType: "keyword", pattern: "special-fault", providerScope: "omp",
  };
  const legacy = {
    version: 7,
    updatedAt: "2026-12-01T00:00:00.000Z",
    enabled: false,
    targetResolutionOrder: "stage_first",
    sameProviderMode: "respawn_only",
    maxSwitchesPerRun: 3,
    cooldownSeconds: 0,
    rules: [...oldFour, custom],
    mappings: [{ id: "msm_keepcustom1", enabled: true, sourcePattern: "omp/*", targets: [candidate("codex/keep-model")] }],
    globalFallbackChain: [candidate("codex/global-model")],
  };
  desk.store.settings.setSetting("model_switch.config.v1", JSON.stringify(legacy));

  const response = await json(desk, auth, "GET", "/api/model-switch/config");
  expect(response.status).toBe(200);
  const config = ((await response.json()) as { config: ModelSwitchConfig }).config;
  expect(config).toMatchObject({
    version: 7,
    updatedAt: "2026-12-01T00:00:00.000Z",
    enabled: false,
    targetResolutionOrder: "stage_first",
    sameProviderMode: "respawn_only",
    maxSwitchesPerRun: 3,
    cooldownSeconds: 0,
    mappings: legacy.mappings,
    globalFallbackChain: legacy.globalFallbackChain,
  });
  expect(config.rules.map((rule) => rule.id)).toEqual([
    ...oldFour.map((rule) => rule.id),
    "builtin_account_disabled",
    "builtin_upstream_404_model",
    "builtin_acp_session_config",
    "msr_keepcustom1",
  ]);
  expect(config.rules.find((rule) => rule.id === "builtin_http_402_balance")?.enabled).toBe(false);
  expect(config.rules.find((rule) => rule.id === "builtin_rate_limit_429")?.pattern).toBe(ruleOf("builtin_rate_limit_429").pattern);
  expect(config.rules.at(-1)).toEqual(custom);

  const deleted = await json(desk, auth, "PUT", "/api/model-switch/config", {
    ...config, rules: config.rules.filter((rule) => rule.id !== "builtin_account_disabled"),
  });
  expect(deleted.status).toBe(400);
  expect(((await deleted.json()) as { error: { code: string } }).error.code).toBe("bad_field");

  const reset = await json(desk, auth, "POST", "/api/model-switch/config/reset-builtins", { version: 7 });
  expect(reset.status).toBe(200);
  const restored = ((await reset.json()) as { config: ModelSwitchConfig }).config;
  expect(restored.version).toBe(8);
  expect(restored.enabled).toBe(false);
  expect(restored.cooldownSeconds).toBe(0);
  expect(restored.rules.filter((rule) => rule.builtin).map((rule) => [rule.id, rule.enabled, rule.pattern]))
    .toEqual(defaultFaultRules().map((rule) => [rule.id, true, rule.pattern]));
  expect(restored.rules.at(-1)).toEqual(custom);
  expect(restored.mappings).toEqual(legacy.mappings);
  expect(restored.globalFallbackChain).toEqual(legacy.globalFallbackChain);
});

it("diagnoses the three new fault classes and rejects generic 404 in the sandbox", async () => {
  const desk = await boot();
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  async function diagnose(body: unknown): Promise<ModelSwitchDecision> {
    const response = await json(desk, auth, "POST", "/api/model-switch/test", body);
    expect(response.status).toBe(200);
    return ((await response.json()) as { decision: ModelSwitchDecision }).decision;
  }

  const disabled = await diagnose({
    errorText: accountDisabled,
    provider: "antigravity/gemini-4-neon",
    stageCandidates: [
      { provider: "antigravity/gemini-4-neon", modeId: null, thinkingOptionId: null },
      { provider: "antigravity/claude", modeId: null, thinkingOptionId: null },
      { provider: "omp/viate/gemini-4-neon", modeId: null, thinkingOptionId: null },
    ],
    candidateIndex: 0,
  });
  expect(disabled).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_account_disabled", category: "account_disabled" },
    target: { provider: "omp/viate/gemini-4-neon" },
  });
  if (disabled.action === "switch") {
    expect(disabled.skipped).toContainEqual(expect.objectContaining({ provider: "antigravity/claude", reason: "cooldown" }));
  }

  expect(await diagnose({
    errorText: resourceExhausted,
    provider: "omp/viate/grok-4.7",
    stageCandidates: [
      { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
      { provider: "omp/cursor/grok-4.7", modeId: null, thinkingOptionId: null },
    ],
    candidateIndex: 0,
  })).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_rate_limit_429", category: "rate_limit" },
    target: { provider: "omp/cursor/grok-4.7" },
  });

  expect(await diagnose({
    errorText: `\n⚠ ${upstream404}\n`,
    provider: "antigravity-pro/gemini-4-neon",
    stageCandidates: [
      { provider: "antigravity-pro/gemini-4-neon", modeId: null, thinkingOptionId: null },
      { provider: "omp/viate/gemini-4-neon", modeId: null, thinkingOptionId: null },
    ],
    candidateIndex: 0,
  })).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_upstream_404_model", category: "model_unavailable" },
    target: { provider: "omp/viate/gemini-4-neon" },
  });

  expect(await diagnose({
    errorText: "ACP session does not expose model configuration",
    provider: "antigravity-pro/gemini-4-hydrogen",
    stageCandidates: [
      { provider: "antigravity-pro/gemini-4-hydrogen", modeId: null, thinkingOptionId: null },
      { provider: "omp/viate/deepseek-v4.1-flash", modeId: null, thinkingOptionId: null },
    ],
    candidateIndex: 0,
  })).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_acp_session_config", category: "model_unavailable" },
    target: { provider: "omp/viate/deepseek-v4.1-flash" },
  });

  expect(await diagnose({
    errorText: 'Model "viate/grok-4.7" not found',
    provider: "omp/viate/grok-4.7",
    stageCandidates: [
      { provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null },
      { provider: "omp/cursor/grok-4.7", modeId: null, thinkingOptionId: null },
    ],
    candidateIndex: 0,
  })).toMatchObject({
    action: "switch",
    match: { ruleId: "builtin_upstream_404_model", category: "model_unavailable" },
    target: { provider: "omp/cursor/grok-4.7" },
  });

  expect(await diagnose({
    errorText: "404 Not Found",
    provider: "omp/a",
    stageCandidates: [{ provider: "omp/a" }, { provider: "omp/b" }],
    candidateIndex: 0,
  })).toEqual({ action: "ignore" });
});

it("applies the 30 minute channel cooldown for account disabled at cooldownSeconds 0 and survives later switches", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["antigravity/gemini-4-neon", "antigravity/claude", "omp/viate/gemini-4-neon"]);
  session.releaseWait({ status: "error", error: `${accountDisabled}\nSubmit Appeal: https://example.test/appeal`, lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).runs[0]?.fallbackHistory.length === 1);
  const detail = await load(desk, auth, taskId);
  expect(detail.runs[0]?.fallbackHistory[0]).toMatchObject({
    toProvider: "omp/viate/gemini-4-neon",
    source: "stage_candidate",
    ruleId: "builtin_account_disabled",
  });
  expect(session.creates).toHaveLength(2);
  const rows = cooldowns(desk);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ provider: "antigravity/*", rule_id: "builtin_account_disabled" });
  expect(Date.parse(rows[0]!.expires_at) - Date.parse(rows[0]!.failed_at)).toBe(ACCOUNT_DISABLED_COOLDOWN_SECONDS * 1000);

  const listed = await json(desk, auth, "GET", "/api/model-switch/cooldowns");
  expect(await listed.json()).toMatchObject({ cooldowns: [{ provider: "antigravity/*", ruleId: "builtin_account_disabled" }] });

  await configure(desk, auth, (config) => {
    config.mappings = [{ id: "msm_back000001", enabled: true, sourcePattern: "omp/viate/gemini-4-neon", targets: [candidate("antigravity/gemini-4-hydrogen")] }];
  });
  session.releaseWait({ status: "error", error: resourceExhausted, lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).task.workflowState !== "running");
  const parked = await load(desk, auth, taskId);
  expect(parked.runs[0]?.error ?? "").toContain("候选模型都在冷却中");
  expect(session.creates).toHaveLength(2);

  const cleared = await json(desk, auth, "DELETE", "/api/model-switch/cooldowns?provider=antigravity%2F*");
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({ removed: 1 });
  expect(cooldowns(desk)).toEqual([]);
});

it("does not record a cooldown for account disabled while automatic switching is disabled", async () => {
  const session = new FakeSession();
  const { desk, auth, taskId } = await start(session, ["antigravity/gemini-4-neon", "omp/viate/gemini-4-neon"]);
  await configure(desk, auth, (config) => { config.enabled = false; });
  session.releaseWait({ status: "error", error: accountDisabled, lastMessage: null });
  await until(async () => (await load(desk, auth, taskId)).task.workflowState !== "running");
  expect(session.creates).toHaveLength(1);
  expect(session.switches).toEqual([]);
  expect(cooldowns(desk)).toEqual([]);
  expect((await load(desk, auth, taskId)).runs[0]?.error ?? "").toContain("自动切模型已关闭");
});

it("switches in place on RESOURCE_EXHAUSTED and respawns on an upstream 404", async () => {
  const resource = new FakeSession();
  const first = await start(resource, ["omp/viate/grok-4.7", "omp/cursor/grok-4.7"]);
  resource.releaseWait({ status: "error", error: resourceExhausted, lastMessage: null });
  await until(async () => (await load(first.desk, first.auth, first.taskId)).runs[0]?.candidateIndex === 1);
  expect((await load(first.desk, first.auth, first.taskId)).runs[0]?.fallbackHistory[0]).toMatchObject({
    mode: "in_place",
    toProvider: "omp/cursor/grok-4.7",
    source: "stage_candidate",
    ruleId: "builtin_rate_limit_429",
  });
  expect(resource.creates).toHaveLength(1);
  expect(cooldowns(first.desk)).toEqual([]);

  const missing = new FakeSession();
  const second = await start(missing, ["antigravity-pro/gemini-4-neon", "omp/viate/gemini-4-neon"]);
  missing.releaseWait({ status: "error", error: `\n⚠ ${upstream404}\n`, lastMessage: null });
  await until(() => missing.creates.length === 2);
  await until(async () => (await load(second.desk, second.auth, second.taskId)).runs[0]?.fallbackHistory.length === 1);
  expect((await load(second.desk, second.auth, second.taskId)).runs[0]?.fallbackHistory[0]).toMatchObject({
    mode: "respawn",
    toProvider: "omp/viate/gemini-4-neon",
    ruleId: "builtin_upstream_404_model",
  });
});

it("does not switch for generic 404 errors or idle turns that quote the new fault text", async () => {
  const generic = new FakeSession();
  const first = await start(generic, ["omp/a", "omp/b"]);
  generic.releaseWait({ status: "error", error: "HTTP 404: /api/users", lastMessage: null });
  await until(async () => (await load(first.desk, first.auth, first.taskId)).task.workflowState !== "running");
  expect(generic.switches).toEqual([]);
  expect(generic.creates).toHaveLength(1);
  expect((await load(first.desk, first.auth, first.taskId)).runs[0]?.error ?? "").not.toContain("命中规则");

  const idle = new FakeSession();
  const second = await start(idle, ["antigravity/gemini-4-neon", "omp/viate/gemini-4-neon"]);
  idle.releaseWait({
    status: "idle",
    error: null,
    lastMessage: `分析结论：${accountDisabled}\n${upstream404}\n${resourceExhausted}`,
  });
  await until(async () => (await load(second.desk, second.auth, second.taskId)).task.workflowState !== "running");
  expect(idle.switches).toEqual([]);
  expect(idle.creates).toHaveLength(1);
  expect((await load(second.desk, second.auth, second.taskId)).runs[0]?.fallbackHistory).toEqual([]);
  expect(cooldowns(second.desk)).toEqual([]);
});
