import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TASK_TYPE_BUILTIN_SEEDS, TASK_TYPE_MAX_COUNT } from "../shared/task-types.js";
import type { TaskTypeDto } from "../shared/dto/task.js";
import { FolioStore } from "../server/store/index.js";
import { ingestExternalEvent } from "../server/domain/events.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { parseDispatchRequest } from "../server/domain/task-dispatch-parse.js";
import { confirmScheduleRunTask, previewScheduleRunTask } from "../server/paseo/schedule-import.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> | void }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function setupApp() {
  const desk = await boot({ session: new FakeSession() });
  opened.push(desk);
  const auth = await login(desk.app, desk.passphrase);
  const tokenRes = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "Admin Token" }),
  }));
  expect(tokenRes.status).toBe(201);
  const adminToken = ((await tokenRes.json()) as { secret: string }).secret;
  return { desk, auth, adminToken };
}

async function humanReq(desk: Awaited<ReturnType<typeof boot>>, auth: { cookie: string; csrf: string }, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, authed(auth, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function agentReq(desk: Awaited<ReturnType<typeof boot>>, token: string, method: string, pathname: string, body?: unknown) {
  return desk.app.request(`http://localhost${pathname}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function mcpCall(desk: Awaited<ReturnType<typeof boot>>, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await agentReq(desk, token, "POST", "/api/agent/v1/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const payload = await res.json() as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
  const text = payload.result?.content?.[0]?.text ?? "{}";
  return { isError: Boolean(payload.result?.isError), body: JSON.parse(text) as Record<string, unknown> };
}

describe("task types catalog and migrations", () => {
  it("seeds the 5 built-in types idempotently and preserves user edits across restarts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-tt-mig-"));
    const dbPath = path.join(root, "desk.sqlite");
    const s1 = new FolioStore(dbPath);
    const initial = s1.taskTypes.list();
    expect(initial.map((r) => ({ id: r.id, key: r.builtin_key, name: r.name, custom: r.is_custom_name, order: r.sort_order }))).toEqual(
      TASK_TYPE_BUILTIN_SEEDS.map((s) => ({ id: s.id, key: s.builtinKey, name: s.zhName, custom: 0, order: s.sortOrder })),
    );
    s1.taskTypes.update("tt_bug", { name: "故障", name_key: "故障", is_custom_name: 1, disabled_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    s1.close();

    const s2 = new FolioStore(dbPath);
    opened.push({ root, close: () => s2.close() });
    const after = s2.taskTypes.list();
    expect(after).toHaveLength(5);
    const bug = after.find((r) => r.id === "tt_bug")!;
    expect(bug.name).toBe("故障");
    expect(bug.is_custom_name).toBe(1);
    expect(bug.disabled_at).toBe("2026-01-01T00:00:00.000Z");
    expect(s2.db.pragma("foreign_key_check")).toEqual([]);
  });

  it("supports create, rename, disable, restore, duplicate collision checks, and enforces 50-item limit without DELETE", async () => {
    const { desk, auth } = await setupApp();

    const listRes = await humanReq(desk, auth, "GET", "/api/task-types");
    expect(listRes.status).toBe(200);
    const initial = ((await listRes.json()) as { taskTypes: TaskTypeDto[] }).taskTypes;
    expect(initial).toHaveLength(5);

    // No DELETE endpoint
    const delRes = await humanReq(desk, auth, "DELETE", "/api/task-types/tt_bug");
    expect([404, 405]).toContain(delRes.status);

    // Name validation
    expect((await humanReq(desk, auth, "POST", "/api/task-types", { name: "   " })).status).toBe(400);
    expect((await humanReq(desk, auth, "POST", "/api/task-types", { name: "a\nb" })).status).toBe(400);
    expect((await humanReq(desk, auth, "POST", "/api/task-types", { name: "x".repeat(33) })).status).toBe(400);

    // Bilingual built-in collision checks while isCustomName === false
    const dupEn = await humanReq(desk, auth, "POST", "/api/task-types", { name: "  bug  " });
    expect(dupEn.status).toBe(409);
    expect(((await dupEn.json()) as { error: { code: string } }).error.code).toBe("duplicate_task_type");

    const dupZh = await humanReq(desk, auth, "POST", "/api/task-types", { name: "缺陷" });
    expect(dupZh.status).toBe(409);

    // Create custom type with whitespace normalization
    const createRes = await humanReq(desk, auth, "POST", "/api/task-types", { name: "  Release   Prep  " });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { taskType: TaskTypeDto }).taskType;
    expect(created.name).toBe("Release Prep");
    expect(created.isCustomName).toBe(true);
    expect(created.enabled).toBe(true);

    // Case-insensitive duplicate blocked
    const dupCustom = await humanReq(desk, auth, "POST", "/api/task-types", { name: "release prep" });
    expect(dupCustom.status).toBe(409);

    // Disable keeps name_key reserved
    const disableRes = await humanReq(desk, auth, "PATCH", `/api/task-types/${created.id}`, { enabled: false });
    expect(disableRes.status).toBe(200);
    expect(((await disableRes.json()) as { taskType: TaskTypeDto }).taskType.enabled).toBe(false);
    expect((await humanReq(desk, auth, "POST", "/api/task-types", { name: "RELEASE PREP" })).status).toBe(409);

    // Restore works
    const restoreRes = await humanReq(desk, auth, "PATCH", `/api/task-types/${created.id}`, { enabled: true });
    expect(restoreRes.status).toBe(200);
    expect(((await restoreRes.json()) as { taskType: TaskTypeDto }).taskType.enabled).toBe(true);

    // Renaming a built-in to its own English default name is allowed and flips isCustomName
    const renameBuiltin = await humanReq(desk, auth, "PATCH", "/api/task-types/tt_bug", { name: "Bug" });
    expect(renameBuiltin.status).toBe(200);
    const bugDto = ((await renameBuiltin.json()) as { taskType: TaskTypeDto }).taskType;
    expect(bugDto.name).toBe("Bug");
    expect(bugDto.isCustomName).toBe(true);

    // Now the old Chinese default name is free since tt_bug is custom-named
    const freedZh = await humanReq(desk, auth, "POST", "/api/task-types", { name: "缺陷" });
    expect(freedZh.status).toBe(201);

    // Empty patch / bad enabled rejected
    expect((await humanReq(desk, auth, "PATCH", `/api/task-types/${created.id}`, {})).status).toBe(400);
    expect((await humanReq(desk, auth, "PATCH", `/api/task-types/${created.id}`, { enabled: "yes" })).status).toBe(400);
    expect((await humanReq(desk, auth, "PATCH", "/api/task-types/tt_missing", { name: "Nope" })).status).toBe(404);

    // Fill to 50 total and confirm 51st fails with 400 task_type_limit
    let count = ((await (await humanReq(desk, auth, "GET", "/api/task-types")).json()) as { taskTypes: TaskTypeDto[] }).taskTypes.length;
    while (count < TASK_TYPE_MAX_COUNT) {
      const r = await humanReq(desk, auth, "POST", "/api/task-types", { name: `Custom ${count + 1}` });
      expect(r.status).toBe(201);
      count += 1;
    }
    const overLimit = await humanReq(desk, auth, "POST", "/api/task-types", { name: "Custom 51" });
    expect(overLimit.status).toBe(400);
    expect(((await overLimit.json()) as { error: { code: string } }).error.code).toBe("task_type_limit");
  });
});

describe("task type assignment, disabled guards, filtering, and permissions", () => {
  it("handles create/patch/clear/disabled preservation/cross-project move/closed lock and filtering", async () => {
    const { desk, auth } = await setupApp();
    const p1Res = await humanReq(desk, auth, "POST", "/api/projects", { name: "P1" });
    const p2Res = await humanReq(desk, auth, "POST", "/api/projects", { name: "P2" });
    const p1 = ((await p1Res.json()) as { project: { id: string } }).project.id;
    const p2 = ((await p2Res.json()) as { project: { id: string } }).project.id;

    // Default unset
    const tNone = ((await (await humanReq(desk, auth, "POST", "/api/tasks", { projectId: p1, title: "Unset" })).json()) as { task: { id: string; taskTypeId: string | null; taskType: unknown } }).task;
    expect(tNone.taskTypeId).toBeNull();
    expect(tNone.taskType).toBeNull();

    // Unknown type rejected
    const badCreate = await humanReq(desk, auth, "POST", "/api/tasks", { projectId: p1, title: "Bad", taskTypeId: "tt_nope" });
    expect(badCreate.status).toBe(400);
    expect(((await badCreate.json()) as { error: { code: string } }).error.code).toBe("bad_task_type");

    // Valid enabled type
    const tBug = ((await (await humanReq(desk, auth, "POST", "/api/tasks", { projectId: p1, title: "Buggy", taskTypeId: "tt_bug" })).json()) as { task: { id: string; taskTypeId: string | null; taskType: { id: string; enabled: boolean } | null } }).task;
    expect(tBug.taskTypeId).toBe("tt_bug");
    expect(tBug.taskType?.enabled).toBe(true);

    // Disable tt_bug
    expect((await humanReq(desk, auth, "PATCH", "/api/task-types/tt_bug", { enabled: false })).status).toBe(200);

    // Cannot newly assign disabled type on create or patch
    const disabledCreate = await humanReq(desk, auth, "POST", "/api/tasks", { projectId: p1, title: "New Bug", taskTypeId: "tt_bug" });
    expect(disabledCreate.status).toBe(400);
    expect(((await disabledCreate.json()) as { error: { code: string } }).error.code).toBe("task_type_disabled");
    const disabledPatch = await humanReq(desk, auth, "PATCH", `/api/tasks/${tNone.id}`, { taskTypeId: "tt_bug" });
    expect(disabledPatch.status).toBe(400);
    expect(((await disabledPatch.json()) as { error: { code: string } }).error.code).toBe("task_type_disabled");

    // Editing other fields on task with disabled type preserves it
    const keepRes = await humanReq(desk, auth, "PATCH", `/api/tasks/${tBug.id}`, { title: "Buggy Renamed" });
    expect(keepRes.status).toBe(200);
    const keptTask = ((await keepRes.json()) as { task: { taskTypeId: string | null; taskType: { enabled: boolean } | null } }).task;
    expect(keptTask.taskTypeId).toBe("tt_bug");
    expect(keptTask.taskType?.enabled).toBe(false);

    // Idempotent save with same disabled ID succeeds
    const idemRes = await humanReq(desk, auth, "PATCH", `/api/tasks/${tBug.id}`, { taskTypeId: "tt_bug" });
    expect(idemRes.status).toBe(200);

    // Cross-project move preserves taskTypeId
    const movedRes = await humanReq(desk, auth, "PATCH", `/api/tasks/${tBug.id}`, { projectId: p2 });
    expect(movedRes.status).toBe(200);
    expect(((await movedRes.json()) as { task: { projectId: string; taskTypeId: string | null } }).task).toMatchObject({ projectId: p2, taskTypeId: "tt_bug" });

    // Filter by none, disabled type, and unknown
    const onlyNone = ((await (await humanReq(desk, auth, "GET", "/api/tasks?taskTypeId=none")).json()) as { tasks: Array<{ id: string }> }).tasks;
    expect(onlyNone.map((t) => t.id)).toEqual([tNone.id]);
    const onlyBug = ((await (await humanReq(desk, auth, "GET", "/api/tasks?taskTypeId=tt_bug")).json()) as { tasks: Array<{ id: string }> }).tasks;
    expect(onlyBug.map((t) => t.id)).toEqual([tBug.id]);
    const badFilter = await humanReq(desk, auth, "GET", "/api/tasks?taskTypeId=tt_missing");
    expect(badFilter.status).toBe(400);

    // Switching away from disabled type and clearing both work
    const switchRes = await humanReq(desk, auth, "PATCH", `/api/tasks/${tBug.id}`, { taskTypeId: "tt_chore" });
    expect(switchRes.status).toBe(200);
    expect(((await switchRes.json()) as { task: { taskTypeId: string | null } }).task.taskTypeId).toBe("tt_chore");
    const clearRes = await humanReq(desk, auth, "PATCH", `/api/tasks/${tBug.id}`, { taskTypeId: null });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { task: { taskTypeId: string | null } }).task.taskTypeId).toBeNull();

    // Closed task is read-only
    await humanReq(desk, auth, "PATCH", `/api/tasks/${tNone.id}`, { taskTypeId: "tt_feature" });
    const closeRes = await humanReq(desk, auth, "POST", `/api/tasks/${tNone.id}/close`, { reason: "No longer needed" });
    expect(closeRes.status).toBe(200);
    const closedPatch = await humanReq(desk, auth, "PATCH", `/api/tasks/${tNone.id}`, { taskTypeId: "tt_chore" });
    expect(closedPatch.status).toBe(409);
  });

  it("enforces read-only stage tokens, MCP tools, context projections, and non-overwriting sources", async () => {
    const { desk, auth, adminToken } = await setupApp();
    const connId = catalogConnectionFor(desk.store);
    const projectRes = await humanReq(desk, auth, "POST", "/api/projects", { name: "Eng", defaultConnectionId: connId, defaultCwd: "/work/eng" });
    const projectId = ((await projectRes.json()) as { project: { id: string } }).project.id;

    // Template with allowAgentEditTask: true
    const tplRes = await humanReq(desk, auth, "POST", "/api/templates", {
      name: "EditTpl",
      catalogConnectionId: connId,
      stages: [{ name: "Work", position: 0, kind: "agent", autoAdvance: true, allowAgentEditTask: true, promptTemplate: "Do it", modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] }],
    });
    const templateId = ((await tplRes.json()) as { template: { id: string } }).template.id;

    const peerRes = await humanReq(desk, auth, "POST", "/api/tasks", { projectId, title: "Peer", taskTypeId: "tt_research" });
    const peerId = ((await peerRes.json()) as { task: { id: string } }).task.id;

    const taskRes = await humanReq(desk, auth, "POST", "/api/tasks", { projectId, title: "Main", templateId, taskTypeId: "tt_feature" });
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    await humanReq(desk, auth, "POST", `/api/tasks/${taskId}/links`, { targetTaskId: peerId, relation: "relates_to" });
    expect((await humanReq(desk, auth, "POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, runId);

    // Stage token can read task types via REST, cannot create/update via REST
    expect((await agentReq(desk, runToken, "GET", "/api/agent/v1/task-types")).status).toBe(200);
    expect((await agentReq(desk, runToken, "POST", "/api/agent/v1/task-types", { name: "Sneaky" })).status).toBe(403);
    expect((await agentReq(desk, runToken, "PATCH", "/api/agent/v1/task-types/tt_bug", { name: "Sneaky" })).status).toBe(403);

    // Stage token writing taskTypeId returns 403 forbidden_field with zero writes (REST & MCP)
    const restDenied = await agentReq(desk, runToken, "PATCH", `/api/agent/v1/tasks/${taskId}`, { title: "Should Not Write", taskTypeId: "tt_chore", reason: "nope" });
    expect(restDenied.status).toBe(403);
    expect(((await restDenied.json()) as { error: { code: string } }).error.code).toBe("forbidden_field");
    expect(desk.store.tasks.getTask(taskId)!.title).toBe("Main");
    expect(desk.store.tasks.getTask(taskId)!.task_type_id).toBe("tt_feature");

    const mcpDenied = await mcpCall(desk, runToken, "update_task", { taskTypeId: "tt_chore", reason: "nope" });
    expect(mcpDenied.isError).toBe(true);
    expect(mcpDenied.body.code).toBe("forbidden_field");
    expect(desk.store.tasks.getTask(taskId)!.task_type_id).toBe("tt_feature");

    // Stage context, default context, and full context include taskTypeId, taskType, and links[].peer
    for (const mode of ["stage", undefined, "full"] as const) {
      const ctx = await mcpCall(desk, runToken, "get_task_context", mode ? { mode } : {});
      expect(ctx.isError).toBe(false);
      expect((ctx.body.task as { taskTypeId: string; taskType: { id: string } }).taskTypeId).toBe("tt_feature");
      expect((ctx.body.task as { taskType: { id: string } }).taskType.id).toBe("tt_feature");
      const firstPeer = ((ctx.body.links as Array<{ peer: { taskTypeId: string; taskType: { id: string } } }>)[0])?.peer;
      expect(firstPeer?.taskTypeId).toBe("tt_research");
      expect(firstPeer?.taskType.id).toBe("tt_research");
      if (mode === "stage") {
        expect((ctx.body.rules as { editableFields: string[] }).editableFields).toEqual(["title", "description", "acceptanceCriteria"]);
      }
    }

    // Admin MCP tools
    const createdType = await mcpCall(desk, adminToken, "create_task_type", { name: "Docs" });
    expect(createdType.isError).toBe(false);
    const docsId = (createdType.body.taskType as TaskTypeDto).id;
    const listed = await mcpCall(desk, adminToken, "list_task_types");
    expect((listed.body.taskTypes as TaskTypeDto[]).some((item) => item.id === docsId)).toBe(true);
    const updatedType = await mcpCall(desk, adminToken, "update_task_type", { taskTypeId: docsId, name: "Documentation", enabled: false });
    expect((updatedType.body.taskType as TaskTypeDto).name).toBe("Documentation");
    expect((updatedType.body.taskType as TaskTypeDto).enabled).toBe(false);

    // Admin MCP list_tasks filters by taskTypeId (disabled allowed)
    await mcpCall(desk, adminToken, "update_task_type", { taskTypeId: docsId, enabled: true });
    const mcpTask = await mcpCall(desk, adminToken, "create_task", { projectId, title: "Write docs", taskTypeId: docsId });
    const mcpTaskId = (mcpTask.body.task as { id: string }).id;
    const filtered = await mcpCall(desk, adminToken, "list_tasks", { taskTypeId: docsId });
    expect((filtered.body.tasks as Array<{ id: string }>).map((t) => t.id)).toEqual([mcpTaskId]);

    // Dispatch rejects taskTypeId
    expect(() => parseDispatchRequest({
      action: "route_project_template",
      reason: "test",
      projectId,
      taskTypeId: "tt_bug",
    }, [])).toThrow();
    expect(() => parseDispatchRequest({
      action: "split",
      reason: "test",
      tasks: [
        { title: "A", taskTypeId: "tt_bug" },
        { title: "B" },
      ],
    }, [])).toThrow();

    // Child tasks default to null
    const spawned = await desk.engine.spawnChildTasks(taskId, { kind: "agent", name: "Admin", allowWorkflowAdmin: true }, {
      autoStart: false,
      tasks: [{ title: "Child 1", templateId, waitForCompletion: false }],
    });
    expect(desk.store.tasks.getTask(spawned.taskIds[0]!)!.task_type_id).toBeNull();

    // External event create defaults to null and merge does not overwrite existing taskTypeId
    const ev1 = await ingestExternalEvent(desk.store, { startWorkflow: async () => {} }, {
      sourceId: null,
      sourceType: "github",
      externalKey: "issue-1",
      deliveryId: "del-1",
      eventType: "issue.opened",
      title: "Issue 1",
      body: "Body",
      projectId,
      templateId: null,
      autoStart: false,
      labels: ["bug"],
      priority: null,
      externalUrl: "",
      author: "octocat",
      payload: {},
    });
    expect(ev1.task?.task_type_id).toBeNull();
    desk.store.tasks.updateTask(ev1.task!.id, { task_type_id: "tt_bug", updated_at: new Date().toISOString() });
    await ingestExternalEvent(desk.store, { startWorkflow: async () => {} }, {
      sourceId: null,
      sourceType: "github",
      externalKey: "issue-1",
      deliveryId: "del-2",
      eventType: "issue.edited",
      title: "Issue 1 Updated",
      body: "Updated body",
      projectId,
      templateId: null,
      autoStart: false,
      labels: ["chore"],
      priority: null,
      externalUrl: "",
      author: "octocat",
      payload: {},
    });
    expect(desk.store.tasks.getTask(ev1.task!.id)!.task_type_id).toBe("tt_bug");

    // Schedule import defaults to null
    const fakeBridge = {
      inspectSchedule: async () => ({
        id: "sch_1",
        connectionId: connId,
        connectionName: "Host",
        name: "Nightly",
        prompt: "Check health",
        enabled: true,
      }),
      scheduleLogs: async () => [{
        id: "srun_1",
        status: "succeeded",
        scheduledFor: "2026-01-01T00:00:00.000Z",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:05:00.000Z",
        output: "All good",
      }],
      knownSecrets: () => [],
    };
    const preview = await previewScheduleRunTask({ store: desk.store, bridge: fakeBridge as never }, connId, "sch_1", "srun_1");
    const imported = await confirmScheduleRunTask(
      { store: desk.store, bridge: fakeBridge as never, buildTaskRow },
      connId,
      "sch_1",
      "srun_1",
      { projectId, title: "From schedule", previewToken: preview.previewToken },
      "Human",
    );
    expect(imported.task.taskTypeId).toBeNull();
  });
});
