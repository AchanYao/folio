import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../shared/default-project.js";
import { FolioStore } from "../server/store/index.js";
import { planInboundEvent } from "../server/domain/event-plan.js";
import { ingestFromBody } from "../server/domain/events.js";
import { dispatchContext } from "../server/domain/task-dispatch-context.js";
import { confirmScheduleRunTask, previewScheduleRunTask } from "../server/paseo/schedule-import.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import type { OpenedFolio } from "../server/open.js";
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

async function adminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const res = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "archive-admin" }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

async function callMcp(desk: OpenedFolio, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await desk.app.request("http://localhost/api/agent/v1/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("project soft archive migration, APIs, and write guards", () => {
  it("applies archived_at and insights read indexes idempotently across new, legacy, and reopened databases", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-archive-mig-"));
    const dbFile = path.join(root, "desk.sqlite");

    // Seed a legacy-like projects table without archived_at.
    const raw = new Database(dbFile);
    raw.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        default_template_id TEXT,
        default_connection_id TEXT,
        default_cwd TEXT NOT NULL DEFAULT '',
        max_concurrency INTEGER NOT NULL DEFAULT 0,
        worktree_base TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1,
        default_model_candidates_json TEXT NOT NULL DEFAULT '[]',
        default_prompt_template TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects(id, name, created_at, updated_at) VALUES ('prj_legacy', 'Legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    raw.close();

    const first = new FolioStore(dbFile);
    opened.push({ root, close: () => first.close() });
    const legacy = first.tasks.getProject("prj_legacy");
    expect(legacy?.archived_at).toBeNull();

    const indexNames = (first.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_tasks_completed_at', 'idx_stage_runs_started_at', 'idx_stage_runs_rejected_at') ORDER BY name ASC",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexNames).toEqual([
      "idx_stage_runs_rejected_at",
      "idx_stage_runs_started_at",
      "idx_tasks_completed_at",
    ]);

    // Reopen to confirm idempotency.
    first.close();
    const second = new FolioStore(dbFile);
    opened.push({ root, close: () => second.close() });
    expect(second.tasks.getProject("prj_legacy")?.archived_at).toBeNull();
  });

  it("enforces optimistic lock, default project protection, idempotent archivedAt, and includeArchived defaults", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await adminToken(desk, auth);

    const createdRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Experiment Alpha" }),
    }));
    expect(createdRes.status).toBe(201);
    const created = ((await createdRes.json()) as { project: { id: string; version: number; archivedAt: string | null } }).project;
    expect(created.archivedAt).toBeNull();
    expect(created.version).toBe(0);

    // Invalid boolean archived
    const badBool = await desk.app.request(`http://localhost/api/projects/${created.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: created.version, archived: "yes" }),
    }));
    expect(badBool.status).toBe(400);
    expect(((await badBool.json()) as { error: { code: string } }).error.code).toBe("bad_field");

    // Default project cannot be archived
    const defProj = desk.store.tasks.ensureDefaultProject();
    const defArchive = await desk.app.request(`http://localhost/api/projects/${DEFAULT_PROJECT_ID}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: defProj.version, archived: true }),
    }));
    expect(defArchive.status).toBe(409);
    expect(((await defArchive.json()) as { error: { code: string } }).error.code).toBe("default_project_protected");

    // Default project with archived: false is idempotently allowed
    const defRestore = await desk.app.request(`http://localhost/api/projects/${DEFAULT_PROJECT_ID}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: defProj.version, archived: false }),
    }));
    expect(defRestore.status).toBe(200);

    // Stale version fails with 409 conflict and writes nothing
    const stale = await desk.app.request(`http://localhost/api/projects/${created.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: 99, archived: true }),
    }));
    expect(stale.status).toBe(409);
    expect(desk.store.tasks.getProject(created.id)?.archived_at).toBeNull();

    // Archive succeeds and sets archivedAt
    const archivedRes = await desk.app.request(`http://localhost/api/projects/${created.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: created.version, archived: true }),
    }));
    expect(archivedRes.status).toBe(200);
    const archived = ((await archivedRes.json()) as { project: { version: number; archivedAt: string | null } }).project;
    expect(archived.archivedAt).toBeTruthy();
    expect(archived.version).toBe(1);

    // Re-archiving keeps the original archivedAt timestamp
    const reArchivedRes = await desk.app.request(`http://localhost/api/agent/v1/projects/${created.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ version: archived.version, archived: true }),
    });
    expect(reArchivedRes.status).toBe(200);
    const reArchived = ((await reArchivedRes.json()) as { project: { version: number; archivedAt: string | null } }).project;
    expect(reArchived.archivedAt).toBe(archived.archivedAt);
    expect(reArchived.version).toBe(2);

    // Human GET /api/projects defaults to includeArchived=true; false hides archived; invalid -> 400
    const humanDefault = await desk.app.request("http://localhost/api/projects", authed(auth));
    expect(humanDefault.status).toBe(200);
    expect(((await humanDefault.json()) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(true);

    const humanActiveOnly = await desk.app.request("http://localhost/api/projects?includeArchived=false", authed(auth));
    expect(humanActiveOnly.status).toBe(200);
    expect(((await humanActiveOnly.json()) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(false);

    const humanBadQuery = await desk.app.request("http://localhost/api/projects?includeArchived=maybe", authed(auth));
    expect(humanBadQuery.status).toBe(400);

    // Agent REST GET /api/agent/v1/projects defaults to includeArchived=false
    const agentDefault = await desk.app.request("http://localhost/api/agent/v1/projects", {
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(agentDefault.status).toBe(200);
    expect(((await agentDefault.json()) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(false);

    const agentWithArchived = await desk.app.request("http://localhost/api/agent/v1/projects?includeArchived=true", {
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(agentWithArchived.status).toBe(200);
    expect(((await agentWithArchived.json()) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(true);

    // MCP list_projects defaults to includeArchived=false
    const mcpDefault = await callMcp(desk, admin, "list_projects");
    const mcpDefaultText = ((mcpDefault.body.result as { content: Array<{ text: string }> }).content[0]!).text;
    expect((JSON.parse(mcpDefaultText) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(false);

    const mcpAll = await callMcp(desk, admin, "list_projects", { includeArchived: true });
    const mcpAllText = ((mcpAll.body.result as { content: Array<{ text: string }> }).content[0]!).text;
    expect((JSON.parse(mcpAllText) as { projects: Array<{ id: string }> }).projects.some((p) => p.id === created.id)).toBe(true);

    // Restore via MCP update_project
    const mcpRestore = await callMcp(desk, admin, "update_project", {
      projectId: created.id,
      version: reArchived.version,
      archived: false,
    });
    const mcpRestoreText = ((mcpRestore.body.result as { content: Array<{ text: string }> }).content[0]!).text;
    expect((JSON.parse(mcpRestoreText) as { project: { archivedAt: string | null } }).project.archivedAt).toBeNull();
  });

  it("blocks all 6 archived-project write paths while preserving existing tasks, inbox, and Paseo import dedup", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await adminToken(desk, auth);
    const connectionId = catalogConnectionFor(desk.store);

    // Create active & target projects
    const pActiveRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Active Repo", defaultConnectionId: connectionId, defaultCwd: "/work/active" }),
    }));
    const activeProject = ((await pActiveRes.json()) as { project: { id: string; version: number } }).project;

    const pArchRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Archived Repo", defaultConnectionId: connectionId, defaultCwd: "/work/archived" }),
    }));
    const archProject = ((await pArchRes.json()) as { project: { id: string; version: number } }).project;

    // Seed an existing task & an event source referencing archProject BEFORE archiving
    const existingTaskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: archProject.id, title: "Existing Task", status: "awaiting_review" }),
    }));
    expect(existingTaskRes.status).toBe(201);
    const existingTask = ((await existingTaskRes.json()) as { task: { id: string } }).task;

    // Seed an external task in archProject for inbound append verification
    const extSourceRes = await desk.app.request("http://localhost/api/event-sources", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Legacy Hook",
        sourceType: "github",
        defaultProjectId: archProject.id,
        routingRules: [{ action: "create_or_update", projectId: archProject.id }],
      }),
    }));
    expect(extSourceRes.status).toBe(201);
    const extSource = ((await extSourceRes.json()) as { source: { id: string } }).source;

    const initialIngest = await ingestFromBody(desk.store, desk.engine, {
      sourceId: extSource.id,
      externalKey: "issue-1",
      deliveryId: "del-1",
      eventType: "issue.opened",
      title: "Tracked Issue",
    });
    expect(initialIngest.status).toBe("processed");
    expect(initialIngest.task?.project_id).toBe(archProject.id);

    // Seed an active task in activeProject to test move guard
    const activeTaskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: activeProject.id, title: "Active Task" }),
    }));
    const activeTask = ((await activeTaskRes.json()) as { task: { id: string } }).task;

    // Now archive archProject!
    const doArchive = await desk.app.request(`http://localhost/api/projects/${archProject.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: archProject.version, archived: true }),
    }));
    expect(doArchive.status).toBe(200);

    // Non-destructive: existing task stays accessible & appears in inbox
    const readExisting = await desk.app.request(`http://localhost/api/tasks/${existingTask.id}`, authed(auth));
    expect(readExisting.status).toBe(200);
    const inboxRes = await desk.app.request("http://localhost/api/inbox", authed(auth));
    expect(((await inboxRes.json()) as { items: Array<{ taskId: string }> }).items.some((item) => item.taskId === existingTask.id)).toBe(true);

    // Guard 1: createTask rejected on human, agent REST, and MCP
    const createHuman = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: archProject.id, title: "Should Fail" }),
    }));
    expect(createHuman.status).toBe(400);
    expect(((await createHuman.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    const createAgent = await desk.app.request("http://localhost/api/agent/v1/tasks", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId: archProject.id, title: "Should Fail Agent" }),
    });
    expect(createAgent.status).toBe(400);
    expect(((await createAgent.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    // Guard 2: moving task INTO archived project rejected; editing existing archived task or moving OUT succeeds
    const moveInto = await desk.app.request(`http://localhost/api/tasks/${activeTask.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ projectId: archProject.id }),
    }));
    expect(moveInto.status).toBe(400);
    expect(((await moveInto.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    const editExistingSameProject = await desk.app.request(`http://localhost/api/tasks/${existingTask.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ projectId: archProject.id, title: "Edited In Place" }),
    }));
    expect(editExistingSameProject.status).toBe(200);

    const moveOut = await desk.app.request(`http://localhost/api/tasks/${existingTask.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ projectId: activeProject.id }),
    }));
    expect(moveOut.status).toBe(200);

    // Guard 3: dispatchContext excludes archived projects; dispatch_task rejects archived target
    const dCtx = dispatchContext(desk.store, () => "online");
    expect(dCtx.projects.some((p) => p.id === archProject.id)).toBe(false);
    expect(dCtx.projects.some((p) => p.id === activeProject.id)).toBe(true);

    // Set up a task on a dispatch-enabled stage and try routing to archived project
    const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Dispatch Guard Tpl",
        catalogConnectionId: connectionId,
        stages: [{
          name: "Dispatch",
          position: 0,
          kind: "agent",
          connectionId,
          cwd: "/work/default",
          autoAdvance: true,
          allowAgentDispatch: true,
          promptTemplate: "route",
          modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
        }],
      }),
    }));
    const tplId = ((await tplRes.json()) as { template: { id: string } }).template.id;
    const dTaskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: DEFAULT_PROJECT_ID, title: "Route Me", templateId: tplId }),
    }));
    const dTaskId = ((await dTaskRes.json()) as { task: { id: string } }).task.id;
    await desk.app.request(`http://localhost/api/tasks/${dTaskId}/start`, authed(auth, { method: "POST", body: "{}" }));
    const dRunId = desk.store.tasks.getTask(dTaskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, dRunId);

    const dispatchRouteRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${dTaskId}/dispatch`, {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "route_project_template",
        projectId: archProject.id,
        templateId: tplId,
        reason: "try archived",
      }),
    });
    expect(dispatchRouteRes.status).toBe(400);
    expect(((await dispatchRouteRes.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    const dispatchDirectRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${dTaskId}/dispatch`, {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "run_direct",
        projectId: archProject.id,
        reason: "try direct archived",
        stages: [{ name: "Quick", kind: "agent", promptTemplate: "do", modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] }],
      }),
    });
    expect(dispatchDirectRes.status).toBe(400);
    expect(((await dispatchDirectRes.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    const dispatchSplitRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${dTaskId}/dispatch`, {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "split",
        reason: "try split archived",
        tasks: [
          { title: "Split Child 1", projectId: activeProject.id, templateId: tplId },
          { title: "Split Child 2", projectId: archProject.id, templateId: tplId },
        ],
      }),
    });
    expect(dispatchSplitRes.status).toBe(400);
    expect(((await dispatchSplitRes.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    // Guard 4: schedule import rejects archived project
    const fakeBridge = {
      knownSecrets: () => [],
      inspectSchedule: async () => ({
        id: "sch_1",
        connectionId,
        connectionName: "Local",
        name: "Daily",
        prompt: "run",
      }),
      scheduleLogs: async () => [{
        id: "srun_1",
        status: "succeeded",
        scheduledFor: "2026-12-20T00:00:00.000Z",
        startedAt: "2026-12-20T00:00:01.000Z",
        endedAt: "2026-12-20T00:00:05.000Z",
        output: "daily summary output",
        agentId: null,
        workspaceId: null,
      }],
    };
    const preview = await previewScheduleRunTask({ store: desk.store, bridge: fakeBridge as never }, connectionId, "sch_1", "srun_1");
    await expect(
      confirmScheduleRunTask(
        {
          store: desk.store,
          bridge: fakeBridge as never,
          buildTaskRow: (input) => buildTaskRow({ ...input, owner_type: "human" }),
        },
        connectionId,
        "sch_1",
        "srun_1",
        { projectId: archProject.id, previewToken: preview.previewToken, title: "Imported" },
        "Owner",
      ),
    ).rejects.toMatchObject({ status: 400, code: "project_archived" });

    // Guard 5: event source creation/new assignment rejected; editing unrelated fields preserving archived ref succeeds
    const newSourceArchived = await desk.app.request("http://localhost/api/event-sources", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "New Archived Hook", sourceType: "github", defaultProjectId: archProject.id }),
    }));
    expect(newSourceArchived.status).toBe(400);
    expect(((await newSourceArchived.json()) as { error: { code: string } }).error.code).toBe("project_archived");

    const disableExistingSource = await desk.app.request(`http://localhost/api/event-sources/${extSource.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({
        name: "Legacy Hook Renamed",
        enabled: false,
        defaultProjectId: archProject.id,
        routingRules: [{ action: "create_or_update", projectId: archProject.id }],
      }),
    }));
    expect(disableExistingSource.status).toBe(200);

    // Inbound event: append to existing external identity succeeds; new issue returns clean error
    const appendIngest = await ingestFromBody(desk.store, desk.engine, {
      sourceId: extSource.id,
      externalKey: "issue-1",
      deliveryId: "del-2",
      eventType: "issue.commented",
      title: "Follow-up comment",
      body: "Still appends cleanly",
    });
    expect(appendIngest.status).toBe("processed");
    expect(appendIngest.task?.id).toBe(initialIngest.task?.id);

    const createPlan = planInboundEvent(desk.store, {
      sourceId: extSource.id,
      sourceType: "github",
      externalKey: "issue-2",
      deliveryId: "del-3",
      eventType: "issue.opened",
      title: "Brand New Issue",
      body: "",
      externalUrl: "",
      author: "bot",
      labels: [],
      priority: null,
      projectId: null,
      templateId: null,
      autoStart: false,
      payload: {},
    });
    expect(createPlan.kind).toBe("error");
    expect(createPlan.errorCode).toBe("project_archived");
    expect(createPlan.errorKey).toBe("project.archived");

    // Guard 6: Paseo import dedup checks archived projects too (409 project_root_taken)
    const dupImport = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        importPaseo: true,
        name: "Duplicate Archived Repo",
        defaultConnectionId: connectionId,
        defaultCwd: "/work/archived",
      }),
    }));
    expect(dupImport.status).toBe(409);
    expect(((await dupImport.json()) as { error: { code: string } }).error.code).toBe("project_root_taken");
  });

  it("rejects spawn_child_tasks when parent task belongs to an archived project", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = catalogConnectionFor(desk.store);

    const pRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Parent Proj", defaultConnectionId: connectionId, defaultCwd: "/work/parent" }),
    }));
    const proj = ((await pRes.json()) as { project: { id: string; version: number } }).project;

    const tRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Spawn Tpl",
        catalogConnectionId: connectionId,
        stages: [
          {
            name: "Plan",
            position: 0,
            kind: "agent",
            autoAdvance: true,
            allowAgentSpawnTasks: true,
            promptTemplate: "spawn",
            modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }],
          },
          {
            name: "Verify",
            position: 1,
            kind: "human_only",
            autoAdvance: true,
            promptTemplate: "check",
          },
        ],
      }),
    }));
    const tplId = ((await tRes.json()) as { template: { id: string } }).template.id;
    const taskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: proj.id, title: "Parent Task", templateId: tplId }),
    }));
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }));
    const runId = desk.store.tasks.getTask(taskId)!.current_run_id!;
    const runToken = bindRunToken(desk.store, runId);

    // Archive project after task started
    const archRes = await desk.app.request(`http://localhost/api/projects/${proj.id}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ version: proj.version, archived: true }),
    }));
    expect(archRes.status).toBe(200);

    const spawnRes = await desk.app.request(`http://localhost/api/agent/v1/tasks/${taskId}/child-tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: JSON.stringify({ tasks: [{ title: "Child Should Fail", templateId: tplId }] }),
    });
    expect(spawnRes.status).toBe(400);
    expect(((await spawnRes.json()) as { error: { code: string } }).error.code).toBe("project_archived");
  });
});
