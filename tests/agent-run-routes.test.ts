import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DeskAgentActor, FolioActor } from "../server/actors.js";
import { AGENT_ROUTE_POLICIES, assertAgentRouteAuthorized, requireClientActor } from "../server/api/agent/permissions.js";
import { hashToken, newId } from "../server/crypto.js";
import { HttpError } from "../server/errors.js";
import type { OpenedFolio } from "../server/open.js";
import type { TaskStageRow } from "../server/store/workflow.js";
import { renderError, type ErrorKey, type ErrorParams } from "../shared/errors.js";
import { TOKEN_PERMISSIONS, type TokenPermission } from "../shared/token-permissions.js";
import { authed, bindRunToken, bindTaskSnapshot, boot, catalogConnectionFor, cleanup, type FakeSession, login, sampleAgent } from "./helpers.js";

const BASE = "/api/agent/v1";
const MISSING = "tsk_missing_probe";
const PING = { jsonrpc: "2.0", id: 1, method: "ping" };
const PONG = { jsonrpc: "2.0", id: 1, result: {} };
const MODEL = { provider: "omp/test-model", modeId: null, thinkingOptionId: null };
const ACTOR_NAME = "Baseline stage actor";
const CHILD = { title: "Baseline child", waitForCompletion: false };
const DISPATCH = { action: "complete", reason: "Answer directly", summary: "Dispatch answer" };

type Denial = { kind: "deny"; status: 403; code: string; errorKey: ErrorKey };
type AllPermissions = { kind: "all"; permissions: readonly TokenPermission[] };
const deny = (code: string, errorKey: ErrorKey): Denial => ({ kind: "deny", status: 403, code, errorKey });
const admin = deny("admin_required", "agent.admin_only");
const adminForbidden = deny("forbidden", "agent.admin_only");
const watchForbidden = deny("forbidden", "agent.tool_forbidden");
const doneForbidden = deny("human_accept_required", "agent.no_done_route");
const runEvents = deny("forbidden", "agent.stage_token_events");
const allow = { kind: "allow" } as const;
const handler = { kind: "handler" } as const;
const all = (...permissions: TokenPermission[]): AllPermissions => ({ kind: "all", permissions });
const any = { kind: "any", permissions: ["workflow:write", "workflow:approve_human"] } as const;
const forbidden = { kind: "forbidden" } as const;
const tasksRead = all("tasks:read");
const tasksWrite = all("tasks:write");
const configRead = all("config:read");
const configWrite = all("config:write");
const workflowWrite = all("workflow:write");
const taskConfigRead = all("tasks:read", "config:read");
const setupHistoryRead = all("tasks:read", "config:read", "setup_history:read");
const briefsDecide = all("briefs:decide");
const tasksAccept = all("tasks:accept");
const eventsRead = all("events:read");
const watchWrite = all("session_watches:write");

type Failure = { status: number; code: string; errorKey: ErrorKey; params?: ErrorParams };
type Probe = { status: number; body?: unknown; error?: Failure; activeDispatch?: boolean };
type ClientPolicy = AllPermissions | typeof any | typeof forbidden | { kind: "self_introspect" | "mcp" };
type RunPolicy = Denial | typeof allow | typeof handler;
const failure = (status: number, code: string, errorKey: ErrorKey, params?: ErrorParams): Failure => ({ status, code, errorKey, params });
const fails = (error: Failure, body?: unknown): Probe => ({ status: error.status, error, body });
const missing = (key: ErrorKey, body?: unknown) => fails(failure(404, "not_found", key), body);
const bad = (key: ErrorKey, body?: unknown) => fails(failure(400, "bad_field", key), body);
const created = (body: unknown): Probe => ({ status: 201, body });
const taskMissing = missing("task.not_found");
const templateMissing = missing("template.not_found");
const roleMissing = missing("role.not_found");
const watchUnverified = bad("agent.session_identity_unverified");
const promptMissing = missing("prompt_template.not_found");
const badField = (key: "field.required" | "field.wrong_type", label: string, body?: unknown) => fails(failure(400, "bad_field", key, { label }), body);
const commentForbidden = deny("forbidden", "comment.field_forbidden");
const runOnlyReject = deny("forbidden", "agent.auto_send_back_run_only");
const ownTask = deny("forbidden", "agent.stage_token_access_own_task");
const tokenInvalid = failure(401, "agent_auth", "agent.token_invalid");
const runEnded = failure(409, "not_active", "workflow.run_ended");
const spawnDisabled = deny("agent_spawn_disabled", "workflow.child_spawn_disabled");
const workflowPatchProbe = { expectedStageId: null, expectedRunId: null, reason: "Probe", ops: [{ op: "remove_stage", stageId: "tstg_missing" }] };

function route(key: string, client: ClientPolicy, run: RunPolicy, probe: Probe = { status: 200 }) {
  const [method, path] = key.split(" ", 2) as [string, string];
  return { key: `${method} ${BASE}${path}`, method, path: `${BASE}${path}`, client, run, probe };
}

// Independent caller contract. HTTP probes below exercise these rows;
// mounted routes supply the actual key set, never the expected policies.
const routes = [
  route("GET /token", { kind: "self_introspect" }, adminForbidden),
  route("POST /mcp", { kind: "mcp" }, allow, { status: 200, body: PING }),
  route("DELETE /tasks/:id/comments/:commentId", forbidden, handler, fails(commentForbidden)),
  route("POST /tasks/:id/done", forbidden, doneForbidden, fails(doneForbidden)),
  route("POST /tasks/:id/reject", forbidden, allow, fails(runOnlyReject)),
  route("GET /session-watches", watchWrite, watchForbidden, watchUnverified),
  route("POST /session-watches", watchWrite, watchForbidden, badField("field.required", "taskId")),
  route("DELETE /session-watches/:taskId", watchWrite, watchForbidden, watchUnverified),
  route("POST /session-watch-handoff/watches", watchWrite, watchForbidden, badField("field.wrong_type", "handoffId")),
  route("POST /session-watch-handoff/migrations", watchWrite, watchForbidden, badField("field.wrong_type", "handoffId")),
  route("GET /session-watch-handoff/receipts/:handoffId", watchWrite, watchForbidden, missing("agent.session_watch_handoff_not_found")),
  route("POST /session-watch-handoff/watches/:taskId/cancel", watchWrite, watchForbidden, badField("field.wrong_type", "cancelId")),
  route("POST /session-watch-handoff/invalidate", watchWrite, watchForbidden, badField("field.wrong_type", "invalidateId")),

  route("GET /inbox", tasksRead, admin),
  route("GET /insights", tasksRead, adminForbidden),
  route("GET /task-events", tasksRead, runEvents),
  route("GET /task-events/stream", tasksRead, runEvents),
  route("GET /tasks", tasksRead, allow),
  route("GET /tasks/:id", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/attachments/:attId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/briefs", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/briefs/:briefId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/comments", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/comments/:commentId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/context", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/evidences", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/linked/:linkedTaskId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/linked/:linkedTaskId/attachments/:attId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/linked/:linkedTaskId/comments", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/linked/:linkedTaskId/comments/:commentId", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/runs", tasksRead, allow, taskMissing),
  route("GET /tasks/:id/runs/:runId", tasksRead, allow, taskMissing),
  route("POST /tasks", tasksWrite, admin, created({ title: "Scoped task" })),
  route("PATCH /tasks/:id", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/comments", tasksWrite, allow, taskMissing),
  route("PATCH /tasks/:id/comments/:commentId", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/attachments", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/artifacts", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/evidences", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/briefs", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/links", tasksWrite, admin, taskMissing),
  route("PATCH /tasks/:id/links/:linkId", tasksWrite, admin, taskMissing),
  route("DELETE /tasks/:id/links/:linkId", tasksWrite, admin, taskMissing),
  route("POST /tasks/:id/child-tasks", tasksWrite, allow, taskMissing),
  route("POST /tasks/:id/progress", tasksWrite, allow, missing("task.not_found", { note: "Scoped progress" })),
  route("POST /tasks/:id/submit", tasksWrite, allow, taskMissing),
  route("DELETE /tasks/:id", all("tasks:delete"), admin, taskMissing),

  route("POST /tasks/:id/start", workflowWrite, adminForbidden, taskMissing),
  route("POST /tasks/:id/attach-session", workflowWrite, admin, fails(failure(400, "send_prompt_unsupported", "task.send_prompt_unsupported"), { sendPrompt: true })),
  route("POST /tasks/:id/deliver", any, allow, taskMissing),
  route("POST /tasks/:id/stages/:stageId/approve", any, admin, taskMissing),
  route("POST /tasks/:id/stages/:stageId/reject", workflowWrite, admin, taskMissing),
  route("POST /tasks/:id/reject-count/reset", workflowWrite, admin, missing("task.not_found", { reason: "Probe" })),
  route("POST /tasks/:id/workflow/patch", workflowWrite, allow, missing("task.not_found", workflowPatchProbe)),
  route("POST /tasks/:id/template-migration", workflowWrite, adminForbidden, missing("task.not_found", { planToken: "missing" })),
  route("POST /tasks/:id/stage-wait", workflowWrite, allow, bad("stage.wait_conditions_count")),
  route("POST /tasks/:id/stage-wait/cancel", workflowWrite, admin, taskMissing),
  route("POST /tasks/:id/dispatch", workflowWrite, allow, { ...fails(failure(400, "bad_field", "field.required", { label: "action" })), activeDispatch: true }),
  route("POST /tasks/:id/close", workflowWrite, adminForbidden, missing("task.not_found", { reason: "Probe" })),
  route("POST /tasks/:id/setup-proposal", workflowWrite, allow, taskMissing),
  route("POST /setup-task", all("tasks:write", "workflow:write"), admin, bad("agent.language_invalid", { language: "invalid" })),
  route("POST /tasks/dispatch-from-session", all("tasks:write", "workflow:write"), admin, badField("field.wrong_type", "action")),

  route("POST /tasks/:id/briefs/:briefId/decide", briefsDecide, deny("forbidden", "review_brief.decide_forbidden"), bad("review_brief.bad_action")),
  route("PATCH /tasks/:id/briefs/:briefId/annotations/:annId", briefsDecide, deny("forbidden", "review_brief.annotation_update_forbidden"), bad("review_brief.bad_annotation_status")),
  route("POST /tasks/:id/accept", tasksAccept, deny("human_accept_required", "review_brief.admin_accept_run_forbidden"), taskMissing),
  route("POST /tasks/:id/reject-unstaged", tasksAccept, deny("forbidden", "review_brief.admin_reject_unstaged_run_forbidden"), missing("task.not_found", { note: "Probe" })),
  route("GET /event-sources", eventsRead, admin),
  route("GET /events", eventsRead, admin),
  route("POST /events/dry-run", eventsRead, deny("forbidden", "event.stage_token_dry_run"), fails(failure(400, "bad_event", "event.source_type_required"))),
  route("POST /events/ingest", all("events:ingest"), admin, fails(failure(400, "bad_source", "event.source_not_found"), { sourceId: "src_missing" })),
  route("POST /event-sources", configWrite, admin, created({ name: "Scoped source", sourceType: "baseline" })),
  route("PATCH /event-sources/:id", configWrite, admin, missing("event.source_not_found")),
  route("DELETE /event-sources/:id", configWrite, admin, missing("event.source_not_found")),

  route("GET /projects", configRead, admin),
  route("GET /templates", configRead, admin),
  route("GET /templates/:id", configRead, adminForbidden, templateMissing),
  route("GET /templates/:id/audits", configRead, adminForbidden, templateMissing),
  route("GET /roles", configRead, adminForbidden),
  route("GET /roles/:id", configRead, adminForbidden, roleMissing),
  route("GET /prompt-templates", configRead, adminForbidden),
  route("GET /prompt-templates/:id", configRead, adminForbidden, promptMissing),
  route("GET /prompt-templates/:id/references", taskConfigRead, adminForbidden, promptMissing),
  route("POST /prompt-templates", configWrite, adminForbidden, created({ name: "Scoped prompt", content: "Verify the result" })),
  route("PATCH /prompt-templates/:id", configWrite, adminForbidden, missing("prompt_template.not_found", { version: 0, content: "Verify the result" })),
  route("DELETE /prompt-templates/:id", configWrite, adminForbidden, promptMissing),
  route("GET /task-types", configRead, allow),
  route("GET /connections", configRead, admin),
  route("GET /connections/:id/catalog", configRead, admin, missing("connection.not_found")),
  route("GET /schedules", configRead, admin),
  route("GET /settings/scheduling", configRead, adminForbidden),
  route("GET /settings/timeout", configRead, admin),
  route("GET /settings/dispatch", configRead, admin),
  route("GET /dispatch/context", configRead, admin),
  route("GET /model-switch/config", configRead, admin),
  route("GET /model-switch/cooldowns", configRead, admin),
  route("GET /model-switch/events", configRead, admin),
  route("POST /model-switch/test", configRead, admin, { status: 200, body: { provider: MODEL.provider, errorText: "Test diagnostic" } }),

  route("GET /tasks/:id/template-migration/preview", taskConfigRead, adminForbidden, taskMissing),
  route("GET /tasks/:id/dispatch/context", taskConfigRead, allow, { status: 200, activeDispatch: true }),
  route("GET /tasks/:id/setup-proposal/context", taskConfigRead, allow, taskMissing),
  route("GET /roles/:id/references", taskConfigRead, adminForbidden, roleMissing),
  route("GET /templates/:id/references", taskConfigRead, adminForbidden, templateMissing),
  route("POST /projects", configWrite, admin, created({ name: "Scoped project" })),
  route("PATCH /projects/:id", configWrite, admin, missing("project.not_found", { version: 0 })),
  route("DELETE /projects/:id", all("config:write", "tasks:delete"), admin, missing("project.not_found")),
  route("POST /templates", configWrite, admin, created({ name: "Scoped template", stages: [{ name: "Human", kind: "human_only", position: 0 }] })),
  route("POST /templates/seed-defaults", configWrite, admin, { status: 201 }),
  route("PATCH /templates/:id", configWrite, admin, missing("template.not_found", { version: 0 })),
  route("DELETE /templates/:id", configWrite, adminForbidden, templateMissing),
  route("POST /roles", configWrite, adminForbidden, created({ name: "Scoped role", systemPrompt: "Audit this change" })),
  route("PATCH /roles/:id", configWrite, adminForbidden, missing("role.not_found", { version: 0, name: "Probe" })),
  route("DELETE /roles/:id", configWrite, adminForbidden, roleMissing),
  route("POST /task-types", configWrite, admin, created({ name: "Scoped task type" })),
  route("PATCH /task-types/:id", configWrite, admin, missing("service.task_type_not_found", { enabled: true })),
  route("PATCH /settings/scheduling", configWrite, adminForbidden, bad("service.scheduling_policy_invalid")),
  route("PATCH /settings/timeout", configWrite, admin, { status: 200, body: { version: 0 } }),
  route("PATCH /settings/dispatch", configWrite, admin, { status: 200, body: { version: 0 } }),
  route("PUT /model-switch/config", configWrite, admin, bad("model_switch.config_version")),
  route("POST /model-switch/config/reset-builtins", configWrite, admin, { status: 200, body: { version: 0 } }),
  route("DELETE /model-switch/cooldowns", configWrite, admin),
  route("POST /tasks/:id/setup-proposal/history/sessions", setupHistoryRead, allow, taskMissing),
  route("POST /tasks/:id/setup-proposal/history/session", setupHistoryRead, allow, taskMissing),
];

type Desk = OpenedFolio & { root: string; passphrase: string; session: FakeSession };
type Fixture = {
  desk: Desk;
  host: string;
  human(method: string, path: string, body: unknown): Promise<Response> | Response;
  token(name: string, permissions?: readonly TokenPermission[]): Promise<string>;
  task(title: string, extra?: Record<string, unknown>): Promise<string>;
};
type OpenRun = {
  id: string;
  stage: TaskStageRow;
  stages: TaskStageRow[];
  runId: string;
  templateId: string;
  credential: string;
  request(method: string, suffix?: string, body?: unknown): Promise<Response> | Response;
};
const opened: Desk[] = [];

async function closeDesks(desks: Desk[]) {
  while (desks.length) {
    const desk = desks.pop()!;
    try { await desk.close(); } finally { await cleanup(desk.root); }
  }
}
afterEach(() => closeDesks(opened));

async function fixture(desks = opened): Promise<Fixture> {
  const desk = await boot();
  desks.push(desk);
  desk.session.holdWaits = true;
  desk.session.serverId = "baseline-host";
  const auth = await login(desk.app, desk.passphrase);
  const host = catalogConnectionFor(desk.store);
  await desk.bridge.watch(host);
  const human = (method: string, path: string, body: unknown) => desk.app.request(`http://localhost${path}`, authed(auth, { method, body: JSON.stringify(body) }));
  async function token(name: string, permissions?: readonly TokenPermission[]) {
    return (await json<{ secret: string }>(await human("POST", "/api/tokens", { name, permissions }), 201)).secret;
  }
  async function task(title: string, extra: Record<string, unknown> = {}) {
    return (await json<{ task: { id: string } }>(await human("POST", "/api/tasks", { title, ...extra }), 201)).task.id;
  }
  return { desk, host, human, token, task };
}

function agent(desk: Desk, token: string | undefined, method: string, path: string, body?: unknown, signal?: AbortSignal) {
  const headers = new Headers(token === undefined ? {} : { authorization: `Bearer ${token}` });
  if (body !== undefined && !(body instanceof FormData)) headers.set("content-type", "application/json");
  return desk.app.request(`http://localhost${path}`, {
    method, headers, signal,
    ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
  });
}

async function json<T = unknown>(response: Response, status: number, label?: string): Promise<T> {
  const body = await response.json() as T;
  expect(response.status, label ?? JSON.stringify(body)).toBe(status);
  return body;
}

function errorPayload(expected: Failure) {
  return { code: expected.code, message: renderError(expected.errorKey, "en", expected.params) };
}

async function expectError(response: Response, expected: Failure, label?: string) {
  expect(await json(response, expected.status, label), label).toMatchObject({ error: errorPayload(expected) });
}

function concrete(path: string, id = MISSING) {
  return path.replace(/:id\b/g, id).replace(/:\w+/g, "missing_probe");
}

function probeRequest(desk: Desk, credential: string, row: typeof routes[number], body: unknown = row.probe.body, id = MISSING, signal?: AbortSignal) {
  const input = row.method === "GET" || row.method === "DELETE" ? undefined : body ?? {};
  return agent(desk, credential, row.method, concrete(row.path, id), input, signal);
}

async function openRun(f: Fixture, title: string, options: { flags?: Record<string, unknown>; second?: "agent" | "human_only"; current?: 0 | 1; description?: string } = {}): Promise<OpenRun> {
  const agentStage = { kind: "agent", connectionId: f.host, cwd: "/work/baseline", modelCandidates: [MODEL], autoAdvance: true };
  const stages = [{ ...agentStage, name: "First", position: 0, ...options.flags }];
  const second = options.second === "agent" ? { ...agentStage, name: "Second", position: 1 }
    : options.second === "human_only" ? { name: "Second", kind: "human_only", position: 1 } : null;
  const { template } = await json<{ template: { id: string } }>(await f.human("POST", "/api/templates", {
    name: title, catalogConnectionId: f.host, stages: second ? [...stages, second] : stages,
  }), 201);
  const id = await f.task(title, { description: options.description ?? "", templateId: template.id });
  const { store } = f.desk;
  bindTaskSnapshot(store, id, template.id);
  const taskStages = store.workflow.listTaskStages(id);
  const stage = taskStages[options.current ?? 0]!;
  const now = new Date().toISOString();
  const runId = newId("run");
  store.runs.insertStageRun({
    id: runId, task_id: id, task_stage_id: stage.id, attempt: 1, kind: "agent", status: "running",
    connection_id: f.host, paseo_agent_id: null, paseo_agent_title: null, paseo_workspace_id: null, paseo_endpoint_generation: 0,
    provider: MODEL.provider, candidate_index: 0, fallback_history_json: "[]", spawn_nonce: null, unreconciled_nonce: null,
    pending_switch_json: null, cwd: "/work/baseline", wake_at: null, delivery_summary: null, delivered_by: null, last_message: null,
    error: null, started_at: now, finished_at: null, updated_at: now, auto_reject_parked: 0,
  });
  store.db.prepare("UPDATE task_stages SET status = 'active' WHERE id = ?").run(stage.id);
  store.tasks.updateTask(id, { status: "in_progress", workflow_state: "running", current_stage_id: stage.id, current_run_id: runId, updated_at: now });
  const credential = bindRunToken(store, runId, ACTOR_NAME);
  const request = (method: string, suffix = "", body?: unknown) => agent(f.desk, credential, method, `${BASE}/tasks/${id}${suffix}`, body);
  return { id, stage, stages: taskStages, runId, templateId: template.id, credential, request };
}

function installNextRun(desk: Desk, runId: string) {
  const run = desk.store.runs.getStageRun(runId)!;
  const replacement = { ...run, id: newId("run"), attempt: run.attempt + 1 };
  desk.store.runs.insertStageRun(replacement);
  desk.store.tasks.updateTask(run.task_id, { current_run_id: replacement.id, updated_at: new Date().toISOString() });
}

function revoke(desk: Desk, token: string) {
  const row = desk.store.auth.findRunTokenByHash(hashToken(token))!;
  desk.store.auth.revokeRunToken(row.id, new Date().toISOString());
}

describe("122 mounted Agent route contracts", () => {
  let f: Fixture;
  let run: OpenRun;
  let dispatch: OpenRun;
  const desks: Desk[] = [];
  const credentials = new Map<string, Promise<string>>();

  beforeAll(async () => {
    // Keep this store for the read-only matrix plus isolated scoped probes; the
    // per-test fixtures below own the mutating stage lifecycles.
    f = await fixture(desks);
    run = await openRun(f, "Matrix stage");
    dispatch = await openRun(f, "Matrix dispatch", { flags: { allowAgentDispatch: true } });
  });

  afterAll(() => closeDesks(desks));

  it("matches the frozen truth bijectively, excluding only the auth middleware", () => {
    const mounted = f.desk.app.routes.filter(({ path }) => path.startsWith("/api/agent/"));
    const middleware = mounted.filter(({ method, path }) => method === "ALL" && path === `${BASE}/*`);
    const actual = mounted.filter((entry) => !middleware.includes(entry)).map(({ method, path }) => `${method} ${path}`);
    expect(middleware.map(({ method, path }) => `${method} ${path}`)).toEqual([`ALL ${BASE}/*`]);
    expect(actual.sort()).toEqual(routes.map(({ key }) => key).sort());
    expect(new Set(actual).size).toBe(122);
    expect(routes.filter(({ run }) => run.kind === "allow")).toHaveLength(37);
    expect(routes.filter(({ run }) => run.kind === "handler")).toHaveLength(1);
    expect(routes.filter(({ run }) => run === admin)).toHaveLength(44);
    expect(routes.filter(({ run }) => run === adminForbidden)).toHaveLength(24);
    expect(routes.filter(({ run }) => run.kind === "deny")).toHaveLength(84);
    expect(routes.filter(({ client }) => client.kind === "all")).toHaveLength(115);
    expect(routes.filter(({ client }) => client.kind === "any")).toHaveLength(2);
    expect(routes.filter(({ client }) => client.kind === "forbidden")).toHaveLength(3);
  });

  it.each(routes.flatMap((row) => row.run.kind === "deny" ? [{ row, key: row.key, error: row.run }] : []))("denies run: $key", async ({ row, error }) => {
    await expectError(await probeRequest(f.desk, run.credential, row, {}, run.id), error, row.key);
  });

  function credential(permissions: readonly TokenPermission[]) {
    const key = [...permissions].sort().join("+");
    let value = credentials.get(key);
    if (!value) {
      value = f.token(`Matrix ${credentials.size + 1}`, permissions);
      credentials.set(key, value);
    }
    return value;
  }

  it.each(routes.flatMap((row) => row.client.kind === "all" ? [{ row, key: row.key, permissions: row.client.permissions }] : []))("requires each listed client permission and reaches handler with minimum: $key", async ({ row, permissions }) => {
    for (const absent of permissions) {
      const scoped = await credential(TOKEN_PERMISSIONS.filter((permission) => permission !== absent));
      await expectError(await probeRequest(f.desk, scoped, row), failure(403, "insufficient_permission", "agent.insufficient_permission", { permissions: absent }), `${row.key} without ${absent}`);
    }
    const control = new AbortController();
    try {
      const response = await probeRequest(f.desk, await credential(permissions), row, undefined, row.probe.activeDispatch ? dispatch.id : MISSING, control.signal);
      if (row.probe.error) {
        await expectError(response, row.probe.error, row.key);
      } else if (row.path === `${BASE}/task-events/stream`) {
        expect(response.status, row.key).toBe(200);
        expect(response.headers.get("content-type")).toMatch(/^text\/event-stream\b/);
      } else {
        await json(response, row.probe.status, row.key);
      }
    } finally { control.abort(); }
  });

  it.each(routes.filter(({ client }) => client.kind !== "all"))("preserves the special client admission rule: $key", async (row) => {
    const scoped = await credential(["events:read"]);
    if (row.client.kind === "any") {
      await expectError(await probeRequest(f.desk, scoped, row), failure(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "workflow:write, workflow:approve_human" }));
      for (const permission of row.client.permissions) {
        await expectError(await probeRequest(f.desk, await credential([permission]), row), taskMissing.error!);
      }
    } else if (row.client.kind === "forbidden") {
      for (const token of [await credential(TOKEN_PERMISSIONS), scoped]) {
        await expectError(await probeRequest(f.desk, token, row), row.probe.error!);
      }
    } else if (row.client.kind === "mcp") {
      expect(await json(await probeRequest(f.desk, scoped, row), 200)).toEqual(PONG);
    } else {
      expect(await json(await probeRequest(f.desk, scoped, row), 200)).toMatchObject({ kind: "client", scope: "scoped", permissions: ["events:read"] });
    }
  });
});

describe("run-token handlers: reads, task ownership and mutations", () => {
  it("returns only its own task, preserving detail and compact context ordering", async () => {
    const f = await fixture();
    const run = await openRun(f, "Visible to its run");
    const peer = await f.task("Not visible to this run");
    const { desk } = f;
    expect(await json(await agent(desk, run.credential, "POST", `${BASE}/mcp`, PING), 200)).toEqual(PONG);
    const list = await json<{ tasks: { id: string }[] }>(await agent(desk, run.credential, "GET", `${BASE}/tasks`), 200);
    expect(list.tasks.map(({ id }) => id)).toEqual([run.id]);
    expect(await json(await run.request("GET"), 200)).toMatchObject({ task: { id: run.id }, acceptanceAction: null });
    await expectError(await agent(desk, run.credential, "GET", `${BASE}/tasks/${peer}`), ownTask);
    const context = await json(await run.request("GET", "/context?mode=stage"), 200);
    expect(context).toMatchObject({ task: { id: run.id }, currentRun: { id: run.runId }, rules: {
      deliverableStatuses: ["running", "waiting_human", "waiting_timer", "awaiting_delivery", "starting"],
    } });
    const types = await json<{ taskTypes: { id: string }[] }>(await agent(desk, run.credential, "GET", `${BASE}/task-types`), 200);
    expect(types.taskTypes.length).toBeGreaterThan(0);
    await expectError(await agent(desk, run.credential, "POST", `${BASE}/task-types`, { name: "Denied type" }), admin);
    await expectError(await agent(desk, run.credential, "PATCH", `${BASE}/task-types/${types.taskTypes[0]!.id}`, { name: "Denied rename" }), admin);
  });

  it("lists only the evidence persisted for the current run's task", async () => {
    const f = await fixture();
    const run = await openRun(f, "Evidence within the run");
    expect(await json(await run.request("GET", "/evidences"), 200)).toEqual({ evidences: [] });
    const evidence = await json<{ evidence: { id: string } }>(await run.request("POST", "/evidences", { kind: "check", title: "Baseline check", status: "pass" }), 201);
    expect(await json(await run.request("GET", "/evidences"), 200)).toMatchObject({ evidences: [{ id: evidence.evidence.id, title: "Baseline check", status: "pass", stageRunId: run.runId }] });
  });

  it("lists, updates and retrieves the run's comment, but not a missing comment", async () => {
    const f = await fixture();
    const run = await openRun(f, "Comments within the run");
    expect(await json(await run.request("GET", "/comments"), 200)).toMatchObject({ comments: [], total: 0, hasMore: false, nextBeforeId: null });
    const note = await json<{ comment: { id: string } }>(await run.request("POST", "/comments", { body: "Track this", kind: "question", status: "open" }), 201);
    expect(await json(await run.request("GET", "/comments"), 200)).toMatchObject({ comments: [{ id: note.comment.id, body: "Track this", actorName: ACTOR_NAME }], total: 1 });
    const commentPath = `/comments/${note.comment.id}`;
    expect(await json(await run.request("PATCH", commentPath, { status: "addressed" }), 200)).toMatchObject({ comment: { id: note.comment.id, status: "addressed", body: "Track this" } });
    expect(await json(await run.request("GET", commentPath), 200)).toMatchObject({ comment: { id: note.comment.id, status: "addressed", stageRunId: run.runId } });
    await expectError(await run.request("GET", "/comments/cmt_missing"), missing("comment.not_found").error!);
  });

  it("returns run history and a 404 for a missing run", async () => {
    const f = await fixture();
    const run = await openRun(f, "Run history");
    expect(await json(await run.request("GET", "/runs"), 200)).toMatchObject({ runs: [{ id: run.runId, status: "running" }], total: 1 });
    expect(await json(await run.request("GET", `/runs/${run.runId}`), 200)).toMatchObject({ run: { id: run.runId, status: "running" } });
    await expectError(await run.request("GET", "/runs/run_missing"), missing("stage_run.not_found").error!);
  });

  it("creates an artifact with the authenticated stage actor", async () => {
    const f = await fixture();
    const run = await openRun(f, "Artifact within the run");
    expect(await json(await run.request("POST", "/artifacts", { label: "Evidence report", href: "https://example.test/report" }), 201)).toMatchObject({ artifact: { label: "Evidence report", href: "https://example.test/report", createdBy: ACTOR_NAME } });
  });

  it("submits a review brief without requiring other collaboration records", async () => {
    const f = await fixture();
    const run = await openRun(f, "Review within the run");
    expect(await json(await run.request("GET", "/briefs"), 200)).toEqual({ briefs: [], activeBrief: null });
    const brief = await json<{ brief: { id: string } }>(await run.request("POST", "/briefs", {
      approvalEffect: "continue_stage", bottomLine: "Keep the review attached to this run", sections: [{ heading: "Evidence", body: "Baseline report" }],
    }), 201);
    expect(await json(await run.request("GET", "/briefs"), 200)).toMatchObject({ briefs: [{ id: brief.brief.id, status: "pending_review" }] });
    expect(await json(await run.request("GET", `/briefs/${brief.brief.id}`), 200)).toMatchObject({ brief: { id: brief.brief.id, status: "pending_review" } });
    await expectError(await run.request("GET", "/briefs/brf_missing"), missing("review_brief.not_found").error!);
  });

  it("checks task existence and ownership before rejecting a run's DELETE comment", async () => {
    const f = await fixture();
    const run = await openRun(f, "Comment owner");
    const peer = await f.task("Other comment owner");
    const { comment } = await json<{ comment: { id: string } }>(await run.request("POST", "/comments", { body: "Comment stays" }), 201);
    const remove = (credential: string, taskId: string) => agent(f.desk, credential, "DELETE", `${BASE}/tasks/${taskId}/comments/${comment.id}`);
    await expectError(await remove(run.credential, MISSING), taskMissing.error!);
    await expectError(await remove(run.credential, peer), ownTask);
    await expectError(await remove(run.credential, run.id), commentForbidden);
    for (const token of [await f.token("Full client"), await f.token("Scoped client", ["tasks:read"])]) {
      await expectError(await remove(token, MISSING), commentForbidden);
      await expectError(await remove(token, run.id), commentForbidden);
    }
    expect(await json(await run.request("GET", `/comments/${comment.id}`), 200)).toMatchObject({ comment: { body: "Comment stays" } });
  });

  it("streams original attachment bytes only from the own task or an explicitly linked task", async () => {
    const f = await fixture();
    const run = await openRun(f, "Attachment owner");
    const peer = await openRun(f, "Attachment peer");
    const ownBytes = Uint8Array.of(0, 13, 10, 128, 255);
    const linkedBytes = Uint8Array.of(255, 10, 13, 128, 0);
    const upload = async (owner: OpenRun, bytes: Uint8Array<ArrayBuffer>) => {
      const body = new FormData();
      body.set("file", new Blob([bytes], { type: "application/octet-stream" }), "payload.bin");
      const { attachment } = await json<{ attachment: { id: string } }>(await owner.request("POST", "/attachments", body), 201);
      return attachment.id;
    };
    const own = await upload(run, ownBytes);
    const linked = await upload(peer, linkedBytes);
    const peerPath = `/linked/${peer.id}`;
    await expectError(await run.request("GET", peerPath), deny("not_linked", "agent.task_not_linked"));
    await expectError(await run.request("GET", `${peerPath}/attachments/${linked}`), deny("not_linked", "agent.task_not_linked"));
    await json(await f.human("POST", `/api/tasks/${run.id}/links`, { targetTaskId: peer.id, relation: "relates_to" }), 201);
    expect(await json(await run.request("GET", peerPath), 200)).toMatchObject({ task: { id: peer.id } });
    for (const [path, bytes] of [[`/attachments/${own}`, ownBytes], [`${peerPath}/attachments/${linked}`, linkedBytes]] as const) {
      const response = await run.request("GET", path);
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }
    await expectError(await run.request("GET", `/attachments/${linked}`), missing("attachment.not_found").error!);
    await expectError(await agent(f.desk, run.credential, "GET", `${BASE}/tasks/${peer.id}/attachments/${linked}`), ownTask);
    await expectError(await run.request("GET", `${peerPath}/attachments/${own}`), missing("attachment.not_found").error!);
  });

  it("keeps the legacy progress deprecation and forbids completion through progress", async () => {
    const f = await fixture();
    const run = await openRun(f, "Legacy workflow entry");
    const progress = await run.request("POST", "/progress", { note: "Still working", nextAction: "Verify" });
    expect(progress.headers.get("deprecation")).toBe("true");
    expect(await json(progress, 200)).toMatchObject({ task: { status: "in_progress", nextAction: "Verify" } });
    await expectError(await run.request("POST", "/progress", { note: "Should not complete", status: "done" }), deny("human_accept_required", "agent.status_forbidden"));
    expect(f.desk.store.tasks.getTask(run.id)).toMatchObject({ status: "in_progress", current_run_id: run.runId });
  });

  it("rejects legacy submit on a workflow-managed task", async () => {
    const f = await fixture();
    const run = await openRun(f, "Legacy workflow submit");
    await expectError(await run.request("POST", "/submit", { note: "Should use deliver" }), failure(409, "workflow_managed", "agent.legacy_submit_workflow"));
    expect(f.desk.store.tasks.getTask(run.id)).toMatchObject({ status: "in_progress", current_run_id: run.runId });
  });

  it("waits and delivers through independent open runs", async () => {
    const f = await fixture();
    const waiter = await openRun(f, "Waiter");
    const delivery = await openRun(f, "Delivery");
    const target = await f.task("Dependency");
    expect(await json(await waiter.request("POST", "/stage-wait", { conditions: [{ targetTaskId: target, eventType: "task.done" }] }), 200)).toMatchObject({
      waited: true, status: "waiting", remoteStopped: false, stageId: waiter.stage.id,
    });
    expect(f.desk.store.tasks.getTask(waiter.id)).toMatchObject({ workflow_state: "waiting_dependencies", current_run_id: null });
    expect(await json(await delivery.request("POST", "/deliver", { summary: "Done by the run" }), 200)).toMatchObject({ task: { status: "done", workflowState: "completed" } });
    await expectError(await delivery.request("GET"), tokenInvalid);
  });
});

describe("run-token handlers: stage-specific authorization", () => {
  it("gates all four setup endpoints, including the separate history body permission", async () => {
    const f = await fixture();
    const disabled = await openRun(f, "Setup disabled");
    const description = "- 允许读取历史会话：是";
    const enabled = await openRun(f, "Setup enabled", { flags: { allowAgentSubmitSetupProposal: true }, second: "human_only", description });
    const now = new Date().toISOString();
    f.desk.session.historyRecords = [{
      agent: sampleAgent({ id: "agt_baseline_history", title: "Historical session", cwd: "/work/history", updatedAt: now, provider: "omp", model: "test-model" }),
      project: { projectName: "History", rootPath: "/work/history" },
    }];
    f.desk.session.timelineItems.set("agt_baseline_history", [
      { type: "user_message", text: "Original prompt", timestamp: now },
      { type: "assistant_message", text: "Original answer", timestamp: now },
    ]);
    const readHistory = { connectionId: f.host, agentId: "agt_baseline_history" };
    const proposal = { summary: "A setup proposal", templates: [{ key: "flow", name: "Suggested flow", stages: [{ name: "Confirm", kind: "human_only", position: 0 }] }] };
    const endpoints = [
      ["GET", "/setup-proposal/context", undefined],
      ["POST", "/setup-proposal/history/sessions", {}],
      ["POST", "/setup-proposal/history/session", readHistory],
      ["POST", "/setup-proposal", proposal],
    ] as const;
    for (const [method, path, body] of endpoints) {
      await expectError(await disabled.request(method, path, body), deny("setup_proposal_disabled", "agent.setup_stage_disabled"));
      await expectError(await agent(f.desk, enabled.credential, method, `${BASE}/tasks/${disabled.id}${path}`, body), deny("forbidden", "agent.setup_token_forbidden"));
    }
    expect(await json(await enabled.request("GET", "/setup-proposal/context"), 200)).toMatchObject({ setupProposal: null, connections: [{ id: f.host }] });
    expect(await json(await enabled.request("POST", "/setup-proposal/history/sessions", {}), 200)).toMatchObject({ sessions: [{ agentId: "agt_baseline_history" }], summary: { total: 1 } });
    await expectError(await enabled.request("POST", "/setup-proposal/history/session", readHistory), deny("setup_history_body_disabled", "setup.history_bodies_disabled"));
    f.desk.store.tasks.updateTask(enabled.id, { description: `${description}\n- 读取会话正文：是`, updated_at: new Date().toISOString() });
    expect(await json(await enabled.request("POST", "/setup-proposal/history/session", readHistory), 200)).toMatchObject({ entries: [
      { role: "user", text: "Original prompt" }, { role: "assistant", text: "Original answer" },
    ], truncated: false });
    expect(await json(await enabled.request("POST", "/setup-proposal", proposal), 201)).toMatchObject({ setupProposal: {
      taskId: enabled.id, status: "pending_confirmation", revision: 1, submittedByName: ACTOR_NAME,
    } });
  });

  it("gates dispatch context and completion by own open dispatch stage", async () => {
    const f = await fixture();
    const disabled = await openRun(f, "Dispatch disabled");
    const enabled = await openRun(f, "Dispatch enabled", { flags: { allowAgentDispatch: true } });
    for (const [method, path, body] of [["GET", "/dispatch/context", undefined], ["POST", "/dispatch", DISPATCH]] as const) {
      await expectError(await disabled.request(method, path, body), deny("dispatch_disabled", "agent.dispatch_stage_disabled"));
      await expectError(await agent(f.desk, enabled.credential, method, `${BASE}/tasks/${disabled.id}${path}`, body), ownTask);
    }
    expect(await json(await enabled.request("GET", "/dispatch/context"), 200)).toMatchObject({ connections: [{ id: f.host, status: "online" }] });
    expect(await json(await enabled.request("POST", "/dispatch", DISPATCH), 200)).toMatchObject({ action: "complete", task: { id: enabled.id, status: "done", workflowState: "completed" } });
  });

  it("applies content edits, future-stage patches and child creation only with their own stage permissions", async () => {
    const f = await fixture();
    const disabled = await openRun(f, "Dynamic permissions off", { second: "human_only" });
    const edit = await openRun(f, "Content edit on", { flags: { allowAgentEditTask: true } });
    const patch = await openRun(f, "Future patch on", { flags: { allowAgentEditFutureStages: true }, second: "human_only" });
    const spawn = await openRun(f, "Child spawn on", { flags: { allowAgentSpawnTasks: true } });
    const editing = { description: "Edited content", reason: "Clarify the request" };
    const patching = (run: OpenRun) => ({
      ...workflowPatchProbe, expectedStageId: run.stage.id, expectedRunId: run.runId,
      ops: [{ op: "update_stage", stageId: run.stages[1]!.id, fields: { promptTemplate: "Review verified changes" } }],
    });
    const spawning = { autoStart: false, tasks: [{ ...CHILD, templateId: spawn.templateId }] };
    await expectError(await disabled.request("PATCH", "", editing), deny("agent_edit_task_disabled", "workflow.content_edit_disabled"));
    await expectError(await agent(f.desk, edit.credential, "PATCH", `${BASE}/tasks/${disabled.id}`, editing), ownTask);
    const result = await json<{ revisionCommentId: string }>(await edit.request("PATCH", "", editing), 200);
    expect(result).toMatchObject({ task: { id: edit.id, description: editing.description }, changedFields: ["description"] });
    expect(f.desk.store.collaboration.getComment(result.revisionCommentId)).toMatchObject({ actor_name: ACTOR_NAME, stage_run_id: edit.runId });

    await expectError(await disabled.request("POST", "/workflow/patch", patching(disabled)), deny("agent_edit_future_disabled", "stage.future_edit_disabled"));
    await expectError(await agent(f.desk, patch.credential, "POST", `${BASE}/tasks/${disabled.id}/workflow/patch`, patching(disabled)), deny("forbidden", "agent.stage_token_modify_own_task"));
    expect(await json(await patch.request("POST", "/workflow/patch", patching(patch)), 200)).toMatchObject({
      stages: [{ id: patch.stage.id }, { id: patch.stages[1]!.id, promptTemplate: "Review verified changes" }],
    });

    await expectError(await disabled.request("POST", "/child-tasks", spawning), spawnDisabled);
    await expectError(await agent(f.desk, spawn.credential, "POST", `${BASE}/tasks/${disabled.id}/child-tasks`, spawning), ownTask);
    const child = await json<{ taskIds: string[] }>(await spawn.request("POST", "/child-tasks", spawning), 201);
    expect(child.taskIds).toEqual([expect.any(String)]);
    expect(f.desk.store.tasks.getTask(child.taskIds[0]!)).toMatchObject({ title: CHILD.title, workflow_state: "idle" });
    expect(f.desk.store.tasks.listTaskLinks(spawn.id)).toEqual([expect.objectContaining({ relation: "parent_of", source_task_id: spawn.id, target_task_id: child.taskIds[0] })]);
  });

  it("keeps run send-back separate from management rejection and requires an earlier target", async () => {
    const f = await fixture();
    const run = await openRun(f, "Reject to earlier stage", { second: "agent", current: 1 });
    const peer = await f.task("Cannot send back peer");
    const reason = { reason: "Return to previous stage" };
    await expectError(await run.request("POST", "/reject", reason), failure(400, "reject_target_required", "workflow.reject_target_required"));
    await expectError(await run.request("POST", "/reject", { ...reason, targetStageId: run.stage.id }), failure(400, "bad_stage", "workflow.reject_target_earlier_only"));
    await expectError(await agent(f.desk, run.credential, "POST", `${BASE}/tasks/${peer}/reject`, reason), ownTask);
    await expectError(await agent(f.desk, await f.token("Management rejection"), "POST", `${BASE}/tasks/${run.id}/reject`, reason), runOnlyReject);
    await expectError(await run.request("POST", `/stages/${run.stage.id}/reject`, reason), admin);
    expect(await json(await run.request("POST", "/reject", { ...reason, targetStageId: run.stages[0]!.id }), 200)).toMatchObject({ task: { id: run.id, currentStageId: run.stages[0]!.id, autoRejectCount: 1 } });
    await expectError(await run.request("GET"), tokenInvalid);
  });
});

async function requestWhileBodyHeld(desk: Desk, token: string, path: string, contentType: string, payload: string, change: () => void) {
  const pulled = Promise.withResolvers<void>();
  let pullSeen = false;
  let release!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { release = () => { controller.enqueue(new TextEncoder().encode(payload)); controller.close(); }; },
    pull() { pullSeen = true; pulled.resolve(); },
  }, { highWaterMark: 0 });
  const request = new Request(`http://localhost${path}`, {
    method: "POST", body, duplex: "half", headers: { authorization: `Bearer ${token}`, "content-type": contentType },
  } as RequestInit);
  expect(pullSeen).toBe(false);
  const pending = Promise.resolve(desk.app.request(request));
  try {
    await Promise.race([pulled.promise, pending.then((response) => { throw new Error(`${path} responded before reading body: HTTP ${response.status}`); })]);
    change();
  } finally { release(); }
  return pending;
}

describe("Agent middleware order and post-body authorization", () => {
  it("returns MCP method rejection first, then authenticates and checks run currentness before route policy", async () => {
    const f = await fixture();
    const run = await openRun(f, "Authentication ordering");
    const client = await f.token("Valid client");
    const { desk } = f;
    const inbox = (token?: string) => agent(desk, token, "GET", `${BASE}/inbox`);
    const unmapped = (token: string) => agent(desk, token, "GET", `${BASE}/baseline-no-such-route`);
    const method = await agent(desk, undefined, "GET", `${BASE}/mcp`);
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("POST");
    expect(await method.text()).toBe("");
    await expectError(await inbox(), failure(401, "agent_auth", "agent.auth_required"));
    await expectError(await inbox("folio_run_invalid"), tokenInvalid);
    await expectError(await inbox("desk_invalid"), tokenInvalid);
    await expectError(await inbox(run.credential), admin);
    expect((await unmapped(run.credential)).status).toBe(404);
    expect((await unmapped(client)).status).toBe(404);

    const revoked = await openRun(f, "Revoked token");
    revoke(desk, revoked.credential);
    await expectError(await inbox(revoked.credential), tokenInvalid);
    const ended = await openRun(f, "Ended but still current");
    desk.store.runs.updateStageRun(ended.runId, { status: "delivered", updated_at: new Date().toISOString() });
    await expectError(await inbox(ended.credential), runEnded);
    installNextRun(desk, run.runId);
    await expectError(await inbox(run.credential), tokenInvalid);

    const watchAgent = sampleAgent({ id: "00000000-0000-4000-8000-000000000042" });
    desk.session.agents = [watchAgent];
    const watch = await f.token("Watch-only client", ["session_watches:write"]);
    const watchPath = `${BASE}/session-watches?paseoAgentId=${watchAgent.id}&connectionId=${f.host}`;
    expect(await json(await agent(desk, watch, "GET", watchPath), 200)).toMatchObject({ subscriptions: [] });
    await expectError(await inbox(watch), failure(403, "insufficient_permission", "agent.insufficient_permission", { permissions: "tasks:read" }));
    expect((await unmapped(watch)).status).toBe(404);
    await expectError(await agent(desk, "folio_watch_retired_fixture", "GET", watchPath), tokenInvalid);
  });

  const races = [
    { name: "replacement open run", error: tokenInvalid, change: (desk: Desk, run: OpenRun) => installNextRun(desk, run.runId) },
    { name: "revoked run token", error: tokenInvalid, change: (desk: Desk, run: OpenRun) => revoke(desk, run.credential) },
    { name: "ended current run", error: failure(409, "not_active", "workflow.child_agent_stage_only"), change: (desk: Desk, run: OpenRun) => desk.store.runs.updateStageRun(run.runId, { status: "delivered", updated_at: new Date().toISOString() }) },
    { name: "disabled stage permission", error: spawnDisabled, change: (desk: Desk, run: OpenRun) => desk.store.db.prepare("UPDATE task_stages SET allow_agent_spawn_tasks = 0 WHERE id = ?").run(run.stage.id) },
  ];

  it("rechecks run currentness after streaming an attachment body", async () => {
    const f = await fixture();
    const run = await openRun(f, "Attachment revocation after authentication");
    const path = `${BASE}/tasks/${run.id}/attachments`;
    const boundary = "baseline-attachment";
    const body = [
      `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="note.txt"',
      "Content-Type: text/plain", "", "This upload must not persist", `--${boundary}--`, "",
    ].join("\r\n");
    const response = await requestWhileBodyHeld(f.desk, run.credential, path, `multipart/form-data; boundary=${boundary}`, body, () => revoke(f.desk, run.credential));
    await expectError(response, tokenInvalid);
    expect(f.desk.store.collaboration.listAttachments(run.id)).toEqual([]);
  });

  it.each(races)("MCP spawn has no effect after auth and before body release: $name", async ({ change, error }) => {
    const f = await fixture();
    const run = await openRun(f, "MCP spawn race", { flags: { allowAgentSpawnTasks: true } });
    const { desk } = f;
    const effects = () => ({
      tasks: desk.store.tasks.listTasks({}).map(({ id }) => id).sort(),
      links: desk.store.tasks.listTaskLinks(run.id), children: desk.store.runs.countRunChildren(run.runId),
      comments: desk.store.collaboration.listComments(run.id), activities: desk.store.collaboration.listActivity(run.id),
      launchedAgents: desk.session.creates.length,
    });
    const before = effects();
    const payload = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {
      name: "spawn_child_tasks", arguments: { autoStart: false, tasks: [{ ...CHILD, templateId: run.templateId }] },
    } };
    const http = await requestWhileBodyHeld(desk, run.credential, `${BASE}/mcp`, "application/json", JSON.stringify(payload), () => change(desk, run));
    const response = await json<{ result: { content: { type: string; text: string }[] } }>(http, 200);
    expect(response).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true, content: [{ type: "text", text: expect.any(String) }] } });
    expect(JSON.parse(response.result.content[0]!.text)).toMatchObject({ status: error.status, ...errorPayload(error) });
    expect(effects()).toEqual(before);
  });
});

const runActor: FolioActor = { kind: "run", taskId: "tsk_probe", stageRunId: "run_probe", tokenId: "tok_probe", name: ACTOR_NAME };

function clientActor(permissions: readonly TokenPermission[]): DeskAgentActor {
  return {
    kind: "agent", scope: "scoped", name: "Probe client", tokenId: "tok_client", tokenPrefix: "desk_probe",
    permissions, permissionSet: new Set(permissions), canApproveHumanStages: permissions.includes("workflow:approve_human"),
    createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null,
  };
}

function expectAdmissionError(check: () => unknown, expected: Failure, label: string) {
  expect(check, label).toThrow(expect.objectContaining({
    constructor: HttpError, status: expected.status, code: expected.code, errorKey: expected.errorKey,
    ...(expected.params ? { errorParams: expected.params } : {}),
  }));
}

function verifyCentralizedRunAdmission(expectedRoutes: typeof routes) {
  for (const { key, method, path, run } of expectedRoutes) {
    const authorize = () => assertAgentRouteAuthorized(runActor, method, path);
    if (run.kind === "deny") expectAdmissionError(authorize, run, key);
    else expect(authorize, key).not.toThrow();
  }
}

describe("centralized Agent admission (independent of route handlers)", () => {
  it("enforces all 120 run entries with their exact denials", () => {
    verifyCentralizedRunAdmission(routes);
  });

  it("enforces every client entry at minimum privilege and with each required permission missing", () => {
    for (const { key, method, path, client } of routes) {
      const authorize = (permissions: readonly TokenPermission[]) => assertAgentRouteAuthorized(clientActor(permissions), method, path);
      const insufficient = (permissions: string) => failure(403, "insufficient_permission", "agent.insufficient_permission", { permissions });
      if (client.kind === "all") {
        for (const absent of client.permissions) {
          expectAdmissionError(() => authorize(TOKEN_PERMISSIONS.filter((permission) => permission !== absent)), insufficient(absent), `${key} without ${absent}`);
        }
        expect(() => authorize(client.permissions), key).not.toThrow();
      } else if (client.kind === "any") {
        expectAdmissionError(() => authorize([]), insufficient(client.permissions.join(", ")), key);
        for (const permission of client.permissions) expect(() => authorize([permission]), `${key} with ${permission}`).not.toThrow();
      } else {
        expect(() => authorize([]), key).not.toThrow();
      }
    }
  });

  it("matches both classifications and client permission sets for every route key", () => {
    expect(Object.keys(AGENT_ROUTE_POLICIES).sort()).toEqual(routes.map(({ key }) => key).sort());
    for (const { key, client, run } of routes) {
      const actual = AGENT_ROUTE_POLICIES[key]!;
      expect(actual.client.kind, `${key} client`).toBe(client.kind);
      expect(actual.run.kind, `${key} run`).toBe(run.kind);
      if ("permissions" in client && "permissions" in actual.client) {
        expect(new Set(actual.client.permissions), `${key} permissions`).toEqual(new Set(client.permissions));
      }
    }
  });

  it("narrows a client actor without elevating its permissions and rejects other identities", () => {
    const client = clientActor(["tasks:read"]);
    expect(requireClientActor(client)).toBe(client);
    for (const actor of [runActor, undefined]) {
      expectAdmissionError(() => requireClientActor(actor), adminForbidden, actor?.kind ?? "missing actor");
    }
  });

  it.each([`POST ${BASE}/tasks/:id/done`, `POST ${BASE}/events/dry-run`, `GET ${BASE}/insights`])(
    "detects false run admission hidden by the downstream 403: %s", async (key) => {
      const row = routes.find((entry) => entry.key === key);
      if (row?.run.kind !== "deny") throw new Error(`Expected a frozen denial for ${key}`);
      const f = await fixture();
      const run = await openRun(f, `Masked denial ${key}`);
      // Mutate only this process's row so the real middleware sees the same fault as the direct check.
      const mutable: Record<string, (typeof AGENT_ROUTE_POLICIES)[string]> = AGENT_ROUTE_POLICIES;
      const original = mutable[key]!;
      try {
        mutable[key] = { ...original, run: allow };
        await expectError(await probeRequest(f.desk, run.credential, row, {}, run.id), row.run, key);
        expect(() => verifyCentralizedRunAdmission(routes)).toThrow(key);
      } finally {
        mutable[key] = original;
      }
      verifyCentralizedRunAdmission(routes);
    },
  );
});
