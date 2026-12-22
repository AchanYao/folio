import { afterEach, expect, it } from "vitest";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { defaultFaultRules, defaultModelSwitchConfig, type ModelSwitchConfig } from "../shared/model-switch.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ close: () => Promise<void>; root: string }> = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async (desk) => {
    await desk.close();
    await cleanup(desk.root);
  }));
});

async function deskOf(session = new FakeSession()) {
  const desk = await boot({ session });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  return { desk, auth, session };
}

function json(desk: OpenedFolio, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function readConfig(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<ModelSwitchConfig> {
  const response = await json(desk, auth, "GET", "/api/model-switch/config");
  expect(response.status).toBe(200);
  return ((await response.json()) as { config: ModelSwitchConfig }).config;
}

async function agentToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const response = await json(desk, auth, "POST", "/api/tokens", { name: "管家" });
  expect(response.status).toBe(201);
  return ((await response.json()) as { secret: string }).secret;
}

async function runToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const connection = await json(desk, auth, "POST", "/api/connections", { name: "本机", url: "ws://127.0.0.1:6767/ws" });
  const connectionId = ((await connection.json()) as { connection: { id: string } }).connection.id;
  const project = await json(desk, auth, "POST", "/api/projects", { name: "项目", defaultConnectionId: connectionId, defaultCwd: "/work/app" });
  const projectId = ((await project.json()) as { project: { id: string } }).project.id;
  const template = await json(desk, auth, "POST", "/api/templates", {
    name: "人工",
    stages: [{ name: "看", kind: "human_only", position: 0, promptTemplate: "看一眼", autoAdvance: false }],
  });
  expect(template.status).toBe(201);
  const templateId = ((await template.json()) as { template: { id: string } }).template.id;
  const task = await json(desk, auth, "POST", "/api/tasks", { projectId, title: "只读", description: "看", acceptanceCriteria: "看完", templateId });
  const taskId = ((await task.json()) as { task: { id: string } }).task.id;
  bindTaskSnapshot(desk.store, taskId, templateId);
  expect((await json(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
  const runId = desk.store.tasks.getTask(taskId)?.current_run_id;
  if (!runId) throw new Error("missing run");
  return bindRunToken(desk.store, runId);
}

it("persists policy, rules, mappings, and the global chain across a restart", async () => {
  const { desk, auth } = await deskOf();
  const current = await readConfig(desk, auth);
  expect(current).toMatchObject({ version: 0, enabled: true, targetResolutionOrder: "mapping_first", sameProviderMode: "in_place_then_respawn", maxSwitchesPerRun: 5, cooldownSeconds: 0, mappings: [], globalFallbackChain: [] });
  const custom: ModelSwitchConfig["rules"][number] = { id: "msr_keepcustom1", name: "mine", category: "custom", enabled: true, builtin: false, matchType: "keyword", pattern: "special-fault", providerScope: "omp" };
  const next = {
    ...current,
    enabled: false,
    targetResolutionOrder: "stage_first",
    sameProviderMode: "respawn_only",
    maxSwitchesPerRun: 3,
    cooldownSeconds: 12,
    rules: current.rules.map((rule, index) => index === 0 ? { ...rule, enabled: false } : rule).concat(custom),
    mappings: [{ id: "msm_keepcustom1", enabled: true, sourcePattern: "omp/*", targets: [{ provider: "codex/keep-model", modeId: null, thinkingOptionId: null }] }],
    globalFallbackChain: [{ provider: "codex/global-model", modeId: null, thinkingOptionId: null }],
  };
  const saved = await json(desk, auth, "PUT", "/api/model-switch/config", next);
  expect(saved.status).toBe(200);
  const stored = ((await saved.json()) as { config: ModelSwitchConfig }).config;
  expect(stored.version).toBe(1);
  expect(stored.rules.find((rule) => rule.id === "builtin_http_402_balance")).toMatchObject({ enabled: false, pattern: defaultFaultRules()[0]?.pattern });
  const dataDir = desk.dataDir;
  const index = opened.indexOf(desk);
  if (index >= 0) opened.splice(index, 1);
  await desk.close();
  const again = openFolio({ DESK_DEMO: "0", DESK_DATA_DIR: dataDir }, { opener: () => new FakeSession(), waitTimeoutMs: 30 });
  opened.push({ ...again, root: desk.root });
  const reauth = await login(again.app, desk.passphrase);
  const reloaded = await readConfig(again, reauth);
  expect(reloaded).toMatchObject({ version: 1, enabled: false, targetResolutionOrder: "stage_first", sameProviderMode: "respawn_only", maxSwitchesPerRun: 3, cooldownSeconds: 12 });
  expect(reloaded.rules.at(-1)).toMatchObject(custom);
  expect(reloaded.mappings).toEqual(next.mappings);
  expect(reloaded.globalFallbackChain).toEqual(next.globalFallbackChain);
});

it("rejects a stale write, a bad rule, and a bad model without changing the stored config", async () => {
  const { desk, auth } = await deskOf();
  const current = await readConfig(desk, auth);
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", { ...current, version: 4 })).status).toBe(409);
  const before = desk.store.settings.getSetting("model_switch.config.v1");
  const catastrophic = { ...current, rules: current.rules.map((rule) => rule.builtin ? rule : rule).concat({ id: "msr_badregex001", name: "bad", category: "custom", enabled: true, builtin: false, matchType: "regex", pattern: "(a+)+", providerScope: null }) };
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", catastrophic)).status).toBe(400);
  const malformed = { ...current, globalFallbackChain: [{ provider: "not a model", modeId: null, thinkingOptionId: null }] };
  const rejected = await json(desk, auth, "PUT", "/api/model-switch/config", malformed);
  expect(rejected.status).toBe(400);
  expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe("bad_field");
  expect(desk.store.settings.getSetting("model_switch.config.v1")).toBe(before);
  const saved = await json(desk, auth, "PUT", "/api/model-switch/config", current);
  expect(saved.status).toBe(200);
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", current)).status).toBe(409);
});

it("resets built-in rules and keeps custom rules, mappings, the chain, and policy", async () => {
  const { desk, auth } = await deskOf();
  const current = await readConfig(desk, auth);
  const custom = { id: "msr_keepcustom1", name: "mine", category: "custom", enabled: false, builtin: false, matchType: "keyword", pattern: "special-fault", providerScope: null };
  const draft = { ...current, enabled: false, cooldownSeconds: 9, rules: [...current.rules, custom], mappings: [{ id: "msm_keepcustom1", enabled: true, sourcePattern: "omp/a", targets: [{ provider: "omp/b", modeId: null, thinkingOptionId: null }] }], globalFallbackChain: [{ provider: "codex/global-model", modeId: null, thinkingOptionId: null }] };
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", draft)).status).toBe(200);
  const reset = await json(desk, auth, "POST", "/api/model-switch/config/reset-builtins", { version: 1 });
  expect(reset.status).toBe(200);
  const config = ((await reset.json()) as { config: ModelSwitchConfig }).config;
  expect(config.version).toBe(2);
  expect(config.enabled).toBe(false);
  expect(config.cooldownSeconds).toBe(9);
  expect(config.rules.filter((rule) => rule.builtin).map((rule) => [rule.id, rule.enabled, rule.pattern])).toEqual(defaultFaultRules().map((rule) => [rule.id, true, rule.pattern]));
  expect(config.rules.at(-1)).toMatchObject(custom);
  expect(config.mappings).toEqual(draft.mappings);
  expect(config.globalFallbackChain).toEqual(draft.globalFallbackChain);
});

it("diagnoses a draft without writes and redacts the matched excerpt", async () => {
  const { desk, auth } = await deskOf();
  const current = await readConfig(desk, auth);
  desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)").run("omp/cooled", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "cooled");
  const before = desk.store.settings.getSetting("model_switch.config.v1");
  const events = desk.store.db.prepare("SELECT COUNT(*) AS n FROM model_switch_events").get() as { n: number };
  const cooldowns = desk.store.db.prepare("SELECT COUNT(*) AS n FROM model_switch_cooldowns").get() as { n: number };
  const marker = ["desk", "fixture", "quota"].join("_");
  const response = await json(desk, auth, "POST", "/api/model-switch/test", {
    errorText: `special-fault Bearer ${marker}`,
    provider: "omp/a",
    stageCandidates: [{ provider: "omp/a" }, { provider: "omp/b" }],
    draft: { ...current, rules: [{ id: "msr_draftonly01", name: "draft", category: "custom", enabled: true, builtin: false, matchType: "keyword", pattern: `Bearer ${marker}`, providerScope: null }, ...current.rules] },
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain("omp/b");
  expect(body).not.toContain(marker);
  expect(desk.store.settings.getSetting("model_switch.config.v1")).toBe(before);
  expect((desk.store.db.prepare("SELECT COUNT(*) AS n FROM model_switch_events").get() as { n: number }).n).toBe(events.n);
  expect((desk.store.db.prepare("SELECT COUNT(*) AS n FROM model_switch_cooldowns").get() as { n: number }).n).toBe(cooldowns.n);
  expect((await readConfig(desk, auth)).rules.some((rule) => rule.id === "msr_draftonly01")).toBe(false);
});

it("lists switch history by outcome and clears one or all cooldowns", async () => {
  const { desk, auth } = await deskOf();
  const insert = desk.store.db.prepare("INSERT INTO model_switch_events (id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt) VALUES (?, ?, ?, ?, '', ?, NULL, NULL, NULL, NULL, NULL, ?, '')");
  insert.run("mse_switched01", "2026-12-09T00:00:00.000Z", "switched", "tsk_one", "omp/a", "switched");
  insert.run("mse_skipped001", "2026-12-09T00:00:01.000Z", "skipped", "tsk_two", "omp/b", "no_target");
  desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)").run("omp/a", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "a");
  desk.store.db.prepare("INSERT INTO model_switch_cooldowns (provider, failed_at, expires_at, rule_id, reason) VALUES (?, ?, ?, NULL, ?)").run("omp/b", "2026-12-09T00:00:00.000Z", "2999-01-01T00:00:00.000Z", "b");
  const skipped = await json(desk, auth, "GET", "/api/model-switch/events?outcome=skipped");
  expect(await skipped.json()).toMatchObject({ events: [{ id: "mse_skipped001", outcome: "skipped", taskId: "tsk_two" }] });
  expect((await json(desk, auth, "DELETE", "/api/model-switch/cooldowns?provider=omp/a")).status).toBe(200);
  const left = await json(desk, auth, "GET", "/api/model-switch/cooldowns");
  expect(await left.json()).toMatchObject({ cooldowns: [{ provider: "omp/b" }] });
  expect((await json(desk, auth, "DELETE", "/api/model-switch/cooldowns")).status).toBe(200);
  expect(await (await json(desk, auth, "GET", "/api/model-switch/cooldowns")).json()).toEqual({ cooldowns: [] });
});

it("rejects an anonymous caller, a missing CSRF token, a foreign origin, and a stage run token", async () => {
  const session = new FakeSession();
  const { desk, auth } = await deskOf(session);
  expect((await desk.app.request("http://localhost/api/model-switch/config")).status).toBe(401);
  const missing = await desk.app.request("http://localhost/api/model-switch/config", {
    method: "PUT",
    headers: { cookie: auth.cookie, origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify(defaultModelSwitchConfig()),
  });
  expect(missing.status).toBe(403);
  const foreignInit = authed(auth, {
    method: "PUT",
    body: JSON.stringify(await readConfig(desk, auth)),
  });
  (foreignInit.headers as Headers).set("origin", "http://evil.test");
  const foreign = await desk.app.request("http://localhost/api/model-switch/config", foreignInit);
  expect(foreign.status).toBe(403);
  const run = await runToken(desk, auth);
  const denied = await desk.app.request("http://localhost/api/agent/v1/model-switch/config", { headers: { authorization: `Bearer ${run}` } });
  expect(denied.status).toBe(403);
  const listed = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${run}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const names = ((await listed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
  expect(names).not.toContain("get_model_switch_config");
  expect(names).not.toContain("update_model_switch_config");
  expect(names).not.toContain("test_model_switch");
  expect(names).not.toContain("list_model_switch_events");
});

it("hides the tools from stage runs and exposes object schemas to an admin token", async () => {
  const { desk, auth } = await deskOf();
  const secret = await agentToken(desk, auth);
  const run = await runToken(desk, auth);
  const listed = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const tools = ((await listed.json()) as { result: { tools: Array<{ name: string; inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] } }> } }).result.tools;
  for (const name of ["get_model_switch_config", "update_model_switch_config", "test_model_switch", "list_model_switch_events"]) {
    const schema = tools.find((tool) => tool.name === name)?.inputSchema;
    expect(schema).toMatchObject({ type: "object" });
    expect(JSON.stringify(schema)).not.toMatch(/oneOf|anyOf/);
  }
  const listEventsSchema = tools.find((tool) => tool.name === "list_model_switch_events")?.inputSchema;
  expect(listEventsSchema?.properties).toHaveProperty("taskId");
  expect(listEventsSchema?.required ?? []).not.toContain("taskId");

  const insertEvent = desk.store.db.prepare("INSERT INTO model_switch_events (id, created_at, outcome, task_id, stage_name, from_provider, to_provider, source, mode, rule_id, rule_name, reason_code, error_excerpt) VALUES (?, ?, ?, ?, '', ?, NULL, NULL, NULL, NULL, NULL, ?, '')");
  insertEvent.run("mse_mcp_a", "2026-12-09T00:00:00.000Z", "switched", "tsk_alpha", "omp/a", "switched");
  insertEvent.run("mse_mcp_b", "2026-12-09T00:00:01.000Z", "skipped", "tsk_beta", "omp/b", "no_target");
  const mcpCall = async (token: string, id: number, name: string, args: Record<string, unknown>) => {
    const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  };
  const globalAll = await mcpCall(secret, 10, "list_model_switch_events", {});
  expect(globalAll.result.isError).toBeUndefined();
  expect((JSON.parse(globalAll.result.content[0]!.text) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["mse_mcp_b", "mse_mcp_a"]);
  const globalBlank = await mcpCall(secret, 11, "list_model_switch_events", { taskId: "   " });
  expect(globalBlank.result.isError).toBeUndefined();
  expect((JSON.parse(globalBlank.result.content[0]!.text) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["mse_mcp_b", "mse_mcp_a"]);
  const globalByOutcome = await mcpCall(secret, 12, "list_model_switch_events", { outcome: "switched" });
  expect(globalByOutcome.result.isError).toBeUndefined();
  expect((JSON.parse(globalByOutcome.result.content[0]!.text) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["mse_mcp_a"]);
  const filteredByTask = await mcpCall(secret, 13, "list_model_switch_events", { taskId: "tsk_alpha" });
  expect(filteredByTask.result.isError).toBeUndefined();
  expect((JSON.parse(filteredByTask.result.content[0]!.text) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["mse_mcp_a"]);
  const wrongType = await mcpCall(secret, 14, "list_model_switch_events", { taskId: 123 });
  expect(wrongType.result.isError).toBe(true);
  expect(JSON.parse(wrongType.result.content[0]!.text)).toMatchObject({ status: 400, code: "bad_field" });
  const runDenied = await mcpCall(run, 15, "list_model_switch_events", {});
  expect(runDenied.result.isError).toBe(true);
  expect(JSON.parse(runDenied.result.content[0]!.text)).toMatchObject({ status: 403, code: "forbidden" });

  const config = await readConfig(desk, auth);
  const audits = () => (desk.store.db.prepare("SELECT COUNT(*) AS n FROM admin_audit_logs WHERE action = 'model_switch.config_updated'").get() as { n: number }).n;
  expect(audits()).toBe(0);
  expect((await json(desk, auth, "PUT", "/api/model-switch/config", config)).status).toBe(200);
  expect(audits()).toBe(0);
  const updated = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "update_model_switch_config", arguments: { ...(await readConfig(desk, auth)), cooldownSeconds: 4 } } }),
  });
  expect(updated.status).toBe(200);
  const payload = JSON.parse(((await updated.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { config: ModelSwitchConfig };
  expect(payload.config.cooldownSeconds).toBe(4);
  expect(audits()).toBe(1);
  const rest = await desk.app.request("http://localhost/api/agent/v1/model-switch/config", {
    method: "PUT",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ ...payload.config, cooldownSeconds: 5 }),
  });
  expect(rest.status).toBe(200);
  expect(audits()).toBe(2);
  const rows = desk.store.db.prepare("SELECT entry FROM admin_audit_logs WHERE action = 'model_switch.config_updated' ORDER BY rowid").all() as Array<{ entry: string }>;
  expect(rows.map((row) => row.entry)).toEqual(["mcp", "admin_rest"]);
});
