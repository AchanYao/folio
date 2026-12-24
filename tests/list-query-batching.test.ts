import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TASK_STATUSES, type TaskStatus } from "@shared/vocab.js";
import type { TaskCurrentAgentDto, TaskDto } from "@shared/dto/task.js";
import type { ProjectDto } from "@shared/dto/task.js";
import { resolveListedCurrentAgents } from "../server/paseo/current-agent.js";
import { FolioStore } from "../server/store/index.js";
import { authed, boot, catalogConnectionFor, cleanup, login } from "./helpers.js";

const tempRoots: string[] = [];
const desks: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (desks.length) {
    const desk = desks.pop()!;
    await desk.close();
    await cleanup(desk.root);
  }
  while (tempRoots.length) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

type ListedTask = TaskDto & {
  currentStageName: string | null;
  currentStageKind: string | null;
  currentStagePosition: number | null;
  stageCount: number;
  linkCount: number;
  currentRunUnreconciled: boolean;
  waitingOn?: Array<{ taskId: string; title: string; unlockStageName: string | null }>;
  currentAgent: TaskCurrentAgentDto | null;
};

function countSelects<T>(store: FolioStore, fn: () => T): { result: T; selects: number } {
  let selects = 0;
  const spy = vi.spyOn(store.observability, "observeDbQuery").mockImplementation((meta, durationMs) => {
    if (meta.op === "select") selects += 1;
    void durationMs;
  });
  try {
    return { result: fn(), selects };
  } finally {
    spy.mockRestore();
  }
}

async function countSelectsAsync<T>(store: FolioStore, fn: () => Promise<T>): Promise<{ result: T; selects: number }> {
  let selects = 0;
  const spy = vi.spyOn(store.observability, "observeDbQuery").mockImplementation((meta, durationMs) => {
    if (meta.op === "select") selects += 1;
    void durationMs;
  });
  try {
    return { result: await fn(), selects };
  } finally {
    spy.mockRestore();
  }
}

function explainDetails(db: Database.Database, sql: string, ...args: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

function insertProject(store: FolioStore, id: string, name: string, ts = "2026-12-20T00:00:00.000Z"): void {
  store.tasks.insertProject({ id, name, summary: "", created_at: ts, updated_at: ts });
}

function insertTask(
  store: FolioStore,
  input: {
    id: string;
    projectId: string;
    title: string;
    status?: TaskStatus;
    workflowState?: "idle" | "running" | "waiting_dependencies" | "completed" | "closed";
    currentStageId?: string | null;
    ts?: string;
  },
): void {
  const ts = input.ts ?? "2026-12-20T00:00:00.000Z";
  store.tasks.insertTask({
    id: input.id,
    project_id: input.projectId,
    title: input.title,
    description: `description for ${input.id}`,
    status: input.status ?? "backlog",
    owner_type: "human",
    owner_name: "负责人",
    owner_agent_key: null,
    reviewer_name: "负责人",
    next_action: "",
    acceptance_criteria: "criteria",
    workflow_state: input.workflowState ?? "idle",
    current_stage_id: input.currentStageId ?? null,
    created_at: ts,
    updated_at: ts,
  });
}

function insertStage(
  store: FolioStore,
  input: {
    id: string;
    taskId: string;
    position: number;
    name: string;
    kind?: "agent" | "human_only" | "delay";
    status?: "pending" | "active" | "delivered" | "skipped";
    archivedAt?: string | null;
  },
): void {
  const ts = "2026-12-20T00:00:00.000Z";
  store.db.prepare(
    `INSERT INTO task_stages(
       id, task_id, source_stage_id, position, name, kind, prompt_template,
       model_candidates_json, isolate_workspace, auto_advance, status, archived_at, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, ?, ?, '[]', 0, 1, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.taskId,
    input.position,
    input.name,
    input.kind ?? "agent",
    "x".repeat(4000),
    input.status ?? "pending",
    input.archivedAt ?? null,
    ts,
    ts,
  );
}

function insertRun(
  store: FolioStore,
  input: {
    id: string;
    taskId: string;
    stageId: string;
    status: "starting" | "running" | "delivered";
    connectionId?: string | null;
    agentId?: string | null;
    provider?: string | null;
    spawnNonce?: string | null;
    unreconciledNonce?: string | null;
    endpointGeneration?: number;
  },
): void {
  const ts = "2026-12-20T00:00:00.000Z";
  store.runs.insertStageRun({
    id: input.id,
    task_id: input.taskId,
    task_stage_id: input.stageId,
    attempt: 1,
    kind: "agent",
    status: input.status,
    connection_id: input.connectionId ?? null,
    paseo_agent_id: input.agentId ?? null,
    paseo_agent_title: null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: input.endpointGeneration ?? 0,
    provider: input.provider ?? "antigravity/gemini-helium",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: input.spawnNonce ?? null,
    unreconciled_nonce: input.unreconciledNonce ?? null,
    pending_switch_json: null,
    cwd: "/tmp/repo",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: ts,
    finished_at: null,
    updated_at: ts,
    auto_reject_parked: 0,
  });
}

function emptyCounts(): Record<TaskStatus, number> {
  return Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>;
}

describe("covering indexes and query plans", () => {
  it("creates covering indexes on a fresh database and hits them in query plans", () => {
    const store = new FolioStore(":memory:");
    try {
      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>)
        .map((row) => row.name);
      expect(indexes).toContain("idx_tasks_project_status");
      expect(indexes).toContain("idx_task_stages_active_summary");

      const groupAllPlan = explainDetails(
        store.db,
        "SELECT project_id, status, COUNT(*) AS count FROM tasks GROUP BY project_id, status",
      );
      expect(groupAllPlan).toContain("COVERING INDEX idx_tasks_project_status");

      const groupOnePlan = explainDetails(
        store.db,
        "SELECT status, COUNT(*) AS count FROM tasks WHERE project_id = ? GROUP BY status",
        "prj_1",
      );
      expect(groupOnePlan).toContain("COVERING INDEX idx_tasks_project_status");

      const stageSummaryPlan = explainDetails(
        store.db,
        "SELECT id, task_id, position, name, kind FROM task_stages WHERE archived_at IS NULL AND task_id IN (?, ?)",
        "tsk_1",
        "tsk_2",
      );
      expect(stageSummaryPlan).toContain("COVERING INDEX idx_task_stages_active_summary");
    } finally {
      store.close();
    }
  });

  it("creates covering indexes after legacy stage table rebuild", () => {
    const root = mkdtempSync(path.join(tmpdir(), "folio-legacy-idx-"));
    tempRoots.push(root);
    const file = path.join(root, "desk.sqlite");
    const raw = new Database(file);
    raw.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE workflow_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        owner_type TEXT NOT NULL, owner_name TEXT NOT NULL DEFAULT '', owner_agent_key TEXT,
        reviewer_name TEXT NOT NULL DEFAULT '', next_action TEXT NOT NULL DEFAULT '',
        acceptance_criteria TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE workflow_stages (
        id TEXT PRIMARY KEY, template_id TEXT NOT NULL REFERENCES workflow_templates(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
        prompt_template TEXT NOT NULL DEFAULT '', model_candidates_json TEXT NOT NULL DEFAULT '[]',
        isolate_workspace INTEGER NOT NULL DEFAULT 0, auto_advance INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_stages (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_stage_id TEXT, position INTEGER NOT NULL, name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
        prompt_template TEXT NOT NULL DEFAULT '', model_candidates_json TEXT NOT NULL DEFAULT '[]',
        isolate_workspace INTEGER NOT NULL DEFAULT 0, auto_advance INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE stage_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        task_stage_id TEXT NOT NULL REFERENCES task_stages(id) ON DELETE CASCADE,
        attempt INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('agent_auto', 'agent_human', 'human_only')),
        status TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `);
    raw.close();

    const store = new FolioStore(file);
    try {
      const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>)
        .map((row) => row.name);
      expect(indexes).toContain("idx_tasks_project_status");
      expect(indexes).toContain("idx_task_stages_active_summary");
      const stageSummaryPlan = explainDetails(
        store.db,
        "SELECT id, task_id, position, name, kind FROM task_stages WHERE archived_at IS NULL AND task_id IN (?)",
        "tsk_1",
      );
      expect(stageSummaryPlan).toContain("COVERING INDEX idx_task_stages_active_summary");
    } finally {
      store.close();
    }
  });
});

describe("batched project and task list APIs", () => {
  async function startDesk() {
    const desk = await boot();
    desks.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const req = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, authed(auth, {
      method,
      body: data === undefined ? undefined : JSON.stringify(data),
    }));
    const tokenRes = await req("POST", "/api/tokens", { name: "batch-test", scope: "admin" });
    const token = (await tokenRes.json() as { secret: string }).secret;
    const agentReq = (method: string, route: string, data?: unknown) => desk.app.request(`http://localhost${route}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(data !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
    const mcpCall = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await agentReq("POST", "/api/agent/v1/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { result?: { content?: Array<{ text: string }> }; error?: unknown };
      expect(body.error).toBeUndefined();
      return JSON.parse(body.result!.content![0]!.text);
    };
    return { desk, req, agentReq, mcpCall };
  }

  it("keeps project list SELECT count O(1) across human REST, agent REST, and MCP while matching counts", async () => {
    const { desk, req, agentReq, mcpCall } = await startDesk();

    insertProject(desk.store, "prj_small_1", "Small 1");
    insertProject(desk.store, "prj_small_2", "Small 2");
    insertTask(desk.store, { id: "tsk_s1", projectId: "prj_small_1", title: "S1", status: "backlog" });
    insertTask(desk.store, { id: "tsk_s2", projectId: "prj_small_1", title: "S2", status: "in_progress" });
    insertTask(desk.store, { id: "tsk_s3", projectId: "prj_small_1", title: "S3", status: "in_progress" });
    insertTask(desk.store, { id: "tsk_s4", projectId: "prj_small_1", title: "S4", status: "done" });
    insertTask(desk.store, { id: "tsk_s5", projectId: "prj_small_1", title: "S5", status: "closed" });

    const smallHuman = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    const smallAgent = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    const smallMcp = await countSelectsAsync(desk.store, async () => {
      const payload = await mcpCall("list_projects") as { projects: ProjectDto[] };
      return payload.projects;
    });

    const p1 = smallHuman.result.find((p) => p.id === "prj_small_1")!;
    const p2 = smallHuman.result.find((p) => p.id === "prj_small_2")!;
    expect(p1.counts).toEqual({
      ...emptyCounts(),
      backlog: 1,
      in_progress: 2,
      done: 1,
      closed: 1,
    });
    expect(p2.counts).toEqual(emptyCounts());

    for (let p = 0; p < 28; p += 1) {
      const projectId = `prj_scale_${p}`;
      insertProject(desk.store, projectId, `Scale ${p}`);
      for (let t = 0; t < 3; t += 1) {
        const status = TASK_STATUSES[(p + t) % TASK_STATUSES.length]!;
        insertTask(desk.store, { id: `tsk_sc_${p}_${t}`, projectId, title: `T${p}-${t}`, status });
      }
    }

    const largeHuman = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    const largeAgent = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    const largeMcp = await countSelectsAsync(desk.store, async () => {
      const payload = await mcpCall("list_projects") as { projects: ProjectDto[] };
      return payload.projects;
    });

    expect(largeHuman.selects).toBe(smallHuman.selects);
    expect(largeAgent.selects).toBe(smallAgent.selects);
    expect(largeMcp.selects).toBe(smallMcp.selects);
    expect(largeHuman.result.length).toBeGreaterThanOrEqual(30);

    const patched = await countSelectsAsync(desk.store, async () => {
      const res = await req("PATCH", "/api/projects/prj_small_1", { summary: "updated", version: 0 });
      expect(res.status).toBe(200);
      return (await res.json() as { project: ProjectDto }).project;
    });
    expect(patched.result.counts).toEqual(p1.counts);
    const created = await req("POST", "/api/projects", { name: "Brand New" });
    expect(created.status).toBe(201);
    const createdProject = (await created.json() as { project: ProjectDto }).project;
    expect(createdProject.counts).toEqual(emptyCounts());
    expect(createdProject.defaultTemplateStages).toEqual([]);

    // Projects with defaultTemplateId return defaultTemplateStages in O(1) SELECTs.
    const tplRes = await req("POST", "/api/templates", {
      name: "批量模板",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        { name: "方案", kind: "agent", provider: "codex/gpt", isolateWorkspace: true, autoAdvance: false },
        { name: "开发", kind: "agent", provider: "codex/gpt", autoAdvance: true },
      ],
    });
    expect(tplRes.status).toBe(201);
    const tpl = (await tplRes.json() as { template: { id: string; stages: Array<{ id: string }> } }).template;
    const setDefaultTemplate = desk.store.db.prepare("UPDATE projects SET default_template_id = ? WHERE id = ?");
    setDefaultTemplate.run(tpl.id, "prj_small_1");
    const withOneTpl = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    expect(withOneTpl.result.find((p) => p.id === "prj_small_1")?.defaultTemplateStages).toEqual([
      { id: tpl.stages[0]!.id, position: 0, name: "方案", kind: "agent", isolateWorkspace: true, autoAdvance: false },
      { id: tpl.stages[1]!.id, position: 1, name: "开发", kind: "agent", isolateWorkspace: false, autoAdvance: true },
    ]);
    for (let p = 0; p < 28; p += 1) {
      setDefaultTemplate.run(tpl.id, `prj_scale_${p}`);
    }
    const withManyTpl = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    expect(withManyTpl.selects).toBe(withOneTpl.selects);
    const mcpProjects = await countSelectsAsync(desk.store, async () => {
      const payload = await mcpCall("list_projects") as { projects: ProjectDto[] };
      return payload.projects;
    });
    expect(mcpProjects.result.find((p) => p.id === "prj_scale_0")?.defaultTemplateStages).toEqual(
      withOneTpl.result.find((p) => p.id === "prj_small_1")?.defaultTemplateStages,
    );

    // B5: 501 distinct defaultTemplateIds still execute a SINGLE batch stage SQL (no 500-chunk split).
    const ts = "2026-12-20T00:00:00.000Z";
    const insertTpl = desk.store.db.prepare(
      `INSERT INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt, created_at, updated_at)
       VALUES (?, ?, '', NULL, 3, '', ?, ?)`,
    );
    const insertTplStage = desk.store.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'agent', ?, '[]', ?, ?, ?, ?)`,
    );
    desk.store.transaction(() => {
      for (let i = 0; i < 501; i += 1) {
        const tid = `tpl_distinct_${i}`;
        const pid = `prj_distinct_${i}`;
        insertTpl.run(tid, `Distinct ${i}`, ts, ts);
        insertTplStage.run(`${tid}_s0`, tid, 0, `Stage0-${i}`, `prompt-${i}`, 1, 0, ts, ts);
        insertTplStage.run(`${tid}_s1`, tid, 1, `Stage1-${i}`, `prompt2-${i}`, 0, 1, ts, ts);
        insertProject(desk.store, pid, `DistinctP ${i}`, ts);
        setDefaultTemplate.run(tid, pid);
      }
    });
    const distinct501Agent = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/projects");
      expect(res.status).toBe(200);
      return (await res.json() as { projects: ProjectDto[] }).projects;
    });
    expect(distinct501Agent.selects).toBe(withOneTpl.selects);
    const lastDistinct = distinct501Agent.result.find((p) => p.id === "prj_distinct_500");
    expect(lastDistinct?.defaultTemplateStages).toEqual([
      { id: "tpl_distinct_500_s0", position: 0, name: "Stage0-500", kind: "agent", isolateWorkspace: true, autoAdvance: false },
      { id: "tpl_distinct_500_s1", position: 1, name: "Stage1-500", kind: "agent", isolateWorkspace: false, autoAdvance: true },
    ]);
  });

  it("keeps template list SELECT count O(1) across human REST, agent REST, and MCP while preserving summary and prompt omission", async () => {
    const { desk, req, agentReq, mcpCall } = await startDesk();
    const ts = "2026-12-20T00:00:00.000Z";
    const insertTpl = desk.store.db.prepare(
      `INSERT INTO workflow_templates(id, name, description, catalog_connection_id, max_rejects, reject_limit_prompt, created_at, updated_at)
       VALUES (?, ?, '', NULL, 3, 'limit prompt', ?, ?)`,
    );
    const insertTplStage = desk.store.db.prepare(
      `INSERT INTO workflow_stages(id, template_id, position, name, kind, prompt_template, model_candidates_json, isolate_workspace, auto_advance, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'agent', ?, '[]', ?, ?, ?, ?)`,
    );
    const seedTemplates = (from: number, count: number) => {
      desk.store.transaction(() => {
        for (let i = from; i < from + count; i += 1) {
          const tid = `tpl_batch_${i}`;
          insertTpl.run(tid, `Template ${i}`, ts, ts);
          insertTplStage.run(`${tid}_s0`, tid, 0, `First ${i}`, `Long prompt A ${i}`, 1, 0, ts, ts);
          insertTplStage.run(`${tid}_s1`, tid, 1, `Second ${i}`, `Long prompt B ${i}`, 0, 1, ts, ts);
        }
      });
    };

    seedTemplates(0, 2);
    const smallMcpSummary = await countSelectsAsync(desk.store, async () =>
      (await mcpCall("list_templates", { summary: true })) as { templates: Array<{ id: string; stageCount: number; stages: Array<{ id: string; position: number; name: string; promptTemplate?: string; promptTemplateLength: number }> }> },
    );
    const smallAgentRest = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/templates");
      expect(res.status).toBe(200);
      return (await res.json()) as { templates: Array<{ id: string; stages: Array<{ id: string; position: number }> }> };
    });
    const smallHuman = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/templates");
      expect(res.status).toBe(200);
      return (await res.json()) as { templates: Array<{ id: string; stages: Array<{ id: string; position: number }> }> };
    });

    seedTemplates(2, 12);
    const largeMcpSummary = await countSelectsAsync(desk.store, async () =>
      (await mcpCall("list_templates", { summary: true })) as { templates: Array<{ id: string; stageCount: number; stages: Array<{ id: string; position: number; name: string; promptTemplate?: string; promptTemplateLength: number }> }> },
    );
    const largeAgentRest = await countSelectsAsync(desk.store, async () => {
      const res = await agentReq("GET", "/api/agent/v1/templates");
      expect(res.status).toBe(200);
      return (await res.json()) as { templates: Array<{ id: string; stages: Array<{ id: string; position: number }> }> };
    });
    const largeHuman = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/templates");
      expect(res.status).toBe(200);
      return (await res.json()) as { templates: Array<{ id: string; stages: Array<{ id: string; position: number }> }> };
    });

    expect(largeMcpSummary.selects).toBe(smallMcpSummary.selects);
    expect(largeAgentRest.selects).toBe(smallAgentRest.selects);
    expect(largeHuman.selects).toBe(smallHuman.selects);
    expect(largeMcpSummary.result.templates.length).toBeGreaterThanOrEqual(14);
    const sample = largeMcpSummary.result.templates.find((t) => t.id === "tpl_batch_13")!;
    expect(sample.stageCount).toBe(2);
    expect(sample.stages.map((s) => [s.id, s.position, s.name])).toEqual([
      ["tpl_batch_13_s0", 0, "First 13"],
      ["tpl_batch_13_s1", 1, "Second 13"],
    ]);
    expect(sample.stages[0]).not.toHaveProperty("promptTemplate");
    expect(sample.stages[0]!.promptTemplateLength).toBe("Long prompt A 13".length);
  });

  it("keeps GET /api/tasks SELECT count O(1) within a chunk and preserves all edge semantics", async () => {
    const { desk, req } = await startDesk();

    const connA = catalogConnectionFor(desk.store);
    const now = new Date().toISOString();
    const connB = "con_beta_batch02";
    desk.store.connections.insertConnection({
      id: connB,
      name: "Mac",
      url: "ws://127.0.0.1:9/ws",
      transport: "direct",
      relay_security: null,
      watch_enabled: 0,
      inject_folio_mcp: 1, system_prompt: "",
      server_id: null,
      endpoint_generation: 0,
      created_at: now,
      updated_at: now,
    });
    desk.store.connections.updateConnection(connA, { name: "Mac", updated_at: now });
    desk.session.state = { status: "connected" };
    desk.session.serverId = "srv_alpha";
    await desk.bridge.watch(connA);
    desk.session.serverId = "srv_beta";
    await desk.bridge.watch(connB);
    desk.session.agents = [
      {
        id: "agt_a", title: "Alpha", provider: "antigravity", model: "gemini-helium", cwd: "/tmp/a",
        status: "running", activeTurn: null, pendingPermissions: [], attentionReason: null,
        requiresAttention: false, lastError: null, archivedAt: null, updatedAt: now, background: false, workspaceId: null,
      },
      {
        id: "agt_b", title: "Beta", provider: "antigravity", model: "gemini-helium", cwd: "/tmp/b",
        status: "running", activeTurn: null, pendingPermissions: [], attentionReason: null,
        requiresAttention: false, lastError: null, archivedAt: null, updatedAt: now, background: false, workspaceId: null,
      },
    ];
    desk.session.emitAgents();

    insertProject(desk.store, "prj_a", "Project A");
    insertProject(desk.store, "prj_b", "Project B");

    const seedRichTask = (id: string, projectId: string, connId: string, agentId: string, ts: string) => {
      insertTask(desk.store, {
        id,
        projectId,
        title: `Task ${id}`,
        status: "in_progress",
        workflowState: "running",
        ts,
      });
      insertStage(desk.store, { id: `${id}_stg_0`, taskId: id, position: 0, name: "Stage 0", status: "delivered" });
      insertStage(desk.store, { id: `${id}_stg_1`, taskId: id, position: 1, name: "Stage 1", status: "active" });
      insertStage(desk.store, { id: `${id}_stg_arch`, taskId: id, position: 2, name: "Archived", archivedAt: ts });
      insertRun(desk.store, { id: `${id}_run`, taskId: id, stageId: `${id}_stg_1`, status: "running", connectionId: connId, agentId });
      desk.store.tasks.updateTask(id, { current_stage_id: `${id}_stg_1`, current_run_id: `${id}_run`, updated_at: ts });
    };

    seedRichTask("tsk_1", "prj_a", connA, "agt_a", "2026-12-20T01:00:00.000Z");
    seedRichTask("tsk_2", "prj_a", connB, "agt_b", "2026-12-20T01:01:00.000Z");

    // Cross-project upstream tasks for waiting_dependencies semantics.
    insertTask(desk.store, { id: "tsk_up_open", projectId: "prj_b", title: "Upstream Open", status: "in_progress" });
    insertStage(desk.store, { id: "stg_up_arch", taskId: "tsk_up_open", position: 0, name: "Archived Unlock", status: "delivered", archivedAt: "2026-12-20T00:00:00.000Z" });
    insertTask(desk.store, { id: "tsk_up_done", projectId: "prj_b", title: "Upstream Done", status: "done" });
    insertTask(desk.store, { id: "tsk_up_stage_ok", projectId: "prj_b", title: "Upstream Stage OK", status: "in_progress" });
    insertStage(desk.store, { id: "stg_up_ok", taskId: "tsk_up_stage_ok", position: 0, name: "Delivered Unlock", status: "delivered" });
    insertTask(desk.store, { id: "tsk_up_later", projectId: "prj_b", title: "Upstream Later", status: "in_progress" });

    insertTask(desk.store, { id: "tsk_wait_arch", projectId: "prj_a", title: "Waiting Archived", status: "backlog", workflowState: "waiting_dependencies" });
    insertTask(desk.store, { id: "tsk_wait_empty", projectId: "prj_a", title: "Waiting Empty", status: "backlog", workflowState: "waiting_dependencies" });
    insertTask(desk.store, { id: "tsk_unrec", projectId: "prj_a", title: "Unreconciled", status: "backlog", workflowState: "idle" });
    insertStage(desk.store, { id: "stg_unrec", taskId: "tsk_unrec", position: 0, name: "Launch", status: "active" });
    insertRun(desk.store, { id: "run_unrec", taskId: "tsk_unrec", stageId: "stg_unrec", status: "starting", spawnNonce: "n1", unreconciledNonce: "n1" });
    desk.store.tasks.updateTask("tsk_unrec", { current_stage_id: "stg_unrec", current_run_id: "run_unrec", updated_at: "2026-12-20T01:02:00.000Z" });

    desk.store.tasks.insertTaskLink({ id: "lnk_1", source_task_id: "tsk_up_open", target_task_id: "tsk_wait_arch", relation: "blocks", unlock_stage_id: "stg_up_arch", created_by: "test", created_at: "2026-12-20T00:01:00.000Z" });
    desk.store.tasks.insertTaskLink({ id: "lnk_2", source_task_id: "tsk_up_later", target_task_id: "tsk_wait_arch", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T00:02:00.000Z" });
    desk.store.tasks.insertTaskLink({ id: "lnk_3", source_task_id: "tsk_up_done", target_task_id: "tsk_wait_arch", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T00:03:00.000Z" });
    desk.store.tasks.insertTaskLink({ id: "lnk_4", source_task_id: "tsk_up_stage_ok", target_task_id: "tsk_wait_arch", relation: "blocks", unlock_stage_id: "stg_up_ok", created_by: "test", created_at: "2026-12-20T00:04:00.000Z" });
    desk.store.tasks.insertTaskLink({ id: "lnk_5", source_task_id: "tsk_up_done", target_task_id: "tsk_wait_empty", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T00:05:00.000Z" });
    desk.store.tasks.insertTaskLink({ id: "lnk_rel", source_task_id: "tsk_1", target_task_id: "tsk_2", relation: "relates_to", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T00:06:00.000Z" });

    // Empty result performs no extra batch queries.
    const emptyRes = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/tasks?status=closed");
      expect(res.status).toBe(200);
      return (await res.json() as { tasks: ListedTask[] }).tasks;
    });
    expect(emptyRes.result).toEqual([]);
    expect(emptyRes.selects).toBeLessThanOrEqual(3); // session + listTasks only

    const smallList = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/tasks");
      expect(res.status).toBe(200);
      return (await res.json() as { tasks: ListedTask[] }).tasks;
    });

    const byId = new Map(smallList.result.map((t) => [t.id, t]));
    expect(byId.get("tsk_1")).toMatchObject({
      currentStageName: "Stage 1",
      currentStageKind: "agent",
      currentStagePosition: 2,
      stageCount: 2,
      linkCount: 1,
      currentRunUnreconciled: false,
      currentAgent: {
        state: "running",
        hostName: `Mac · ${connA.slice(-4)}`,
        connectionId: connA,
      },
    });
    expect(byId.get("tsk_1")).not.toHaveProperty("waitingOn");
    expect(byId.get("tsk_2")?.currentAgent?.hostName).toBe(`Mac · ${connB.slice(-4)}`);
    expect(byId.get("tsk_wait_empty")?.waitingOn).toEqual([]);
    expect(byId.get("tsk_unrec")?.currentRunUnreconciled).toBe(true);

    // Filtered list where upstream tasks (prj_b) are not in the returned page.
    const filteredRes = await req("GET", "/api/tasks?projectId=prj_a");
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json() as { tasks: ListedTask[] }).tasks;
    const waitArch = filtered.find((t) => t.id === "tsk_wait_arch")!;
    expect(waitArch.linkCount).toBe(4);
    expect(waitArch.waitingOn).toEqual([
      { taskId: "tsk_up_open", title: "Upstream Open", unlockStageName: "Archived Unlock" },
      { taskId: "tsk_up_later", title: "Upstream Later", unlockStageName: null },
    ]);

    // Scale tasks within single chunk (<= 500) and verify SELECT count stays constant.
    for (let i = 0; i < 60; i += 1) {
      const id = `tsk_bulk_${i}`;
      seedRichTask(id, "prj_a", connA, "agt_a", `2026-12-20T02:${String(i).padStart(2, "0")}:00.000Z`);
      desk.store.tasks.insertTaskLink({
        id: `lnk_bulk_${i}`,
        source_task_id: id,
        target_task_id: i > 0 ? `tsk_bulk_${i - 1}` : "tsk_up_open",
        relation: "relates_to",
        unlock_stage_id: null,
        created_by: "test",
        created_at: `2026-12-20T02:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }
    const mediumList = await countSelectsAsync(desk.store, async () => {
      const res = await req("GET", "/api/tasks");
      expect(res.status).toBe(200);
      return (await res.json() as { tasks: ListedTask[] }).tasks;
    });
    expect(mediumList.result.length).toBe(smallList.result.length + 60);
    expect(mediumList.selects).toBe(smallList.selects);

    // Direct call compatibility for resolveListedCurrentAgents without passing currentRuns.
    const row1 = desk.store.tasks.getTask("tsk_1")!;
    const row2 = desk.store.tasks.getTask("tsk_2")!;
    const direct = resolveListedCurrentAgents(desk.store, [row1, row2], {
      observe: (cid, aid, gen) => desk.bridge.observeBoundAgent(cid, aid, gen),
      webBaseUrl: "https://app.paseo.sh",
      secrets: [],
    });
    expect(direct.get("tsk_1")?.hostName).toBe(`Mac · ${connA.slice(-4)}`);
    expect(direct.get("tsk_2")?.hostName).toBe(`Mac · ${connB.slice(-4)}`);
  });

  it("chunks batched queries cleanly past 500 tasks without exceeding bind limits or double-counting cross-chunk links", async () => {
    const { desk, req } = await startDesk();
    insertProject(desk.store, "prj_chunk", "Chunk");
    const total = 520;
    for (let i = 0; i < total; i += 1) {
      const id = `tsk_ch_${String(i).padStart(3, "0")}`;
      insertTask(desk.store, { id, projectId: "prj_chunk", title: id, status: "backlog" });
      insertStage(desk.store, { id: `${id}_stg`, taskId: id, position: 0, name: "Only", status: "active" });
      desk.store.tasks.updateTask(id, { current_stage_id: `${id}_stg`, updated_at: "2026-12-20T00:00:00.000Z" });
    }
    // Cross-chunk link between task 000 and task 515.
    desk.store.tasks.insertTaskLink({
      id: "lnk_cross_chunk",
      source_task_id: "tsk_ch_000",
      target_task_id: "tsk_ch_515",
      relation: "relates_to",
      unlock_stage_id: null,
      created_by: "test",
      created_at: "2026-12-20T00:01:00.000Z",
    });

    const res = await req("GET", "/api/tasks");
    expect(res.status).toBe(200);
    const { tasks } = await res.json() as { tasks: ListedTask[] };
    expect(tasks).toHaveLength(total);
    const t0 = tasks.find((t) => t.id === "tsk_ch_000")!;
    const t515 = tasks.find((t) => t.id === "tsk_ch_515")!;
    expect(t0.linkCount).toBe(1);
    expect(t515.linkCount).toBe(1);
    expect(t0.stageCount).toBe(1);
    expect(t515.currentStageName).toBe("Only");

    const { selects } = countSelects(desk.store, () => {
      return desk.store.tasks.countTaskStatusesByProject();
    });
    expect(selects).toBe(1);
  });
});
