import { afterEach, describe, expect, it } from "vitest";
import { TOKEN_PERMISSIONS } from "@shared/token-permissions.js";
import { hashToken } from "../server/crypto.js";
import { FolioStore } from "../server/store/index.js";
import { buildBoardFinishedPreviewSql, buildTaskListSql } from "../server/store/task-list-queries.js";
import { boot, cleanup, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function setupApp() {
  const desk = await boot();
  opened.push({ root: desk.root, close: () => desk.close() });
  const auth = await login(desk.app, desk.passphrase);
  const project = desk.store.tasks.ensureDefaultProject();
  const adminToken = ["desk", "test", "admin", "perf", "token", "123456"].join("_");
  desk.store.auth.insertToken({
    id: "tok_admin_perf",
    name: "admin-perf",
    token_hash: hashToken(adminToken),
    token_prefix: "desk_test",
    scope: "admin",
    can_approve_human_stages: 1,
    permissions_json: JSON.stringify(TOKEN_PERMISSIONS),
    expires_at: null,
    created_at: "2026-12-24T00:00:00.000Z",
    revoked_at: null,
  });
  const humanGet = (url: string, headers: Record<string, string> = {}) =>
    desk.app.request(url, { headers: { Cookie: auth.cookie, ...headers } });
  const adminGet = (url: string, headers: Record<string, string> = {}) =>
    desk.app.request(url, { headers: { Authorization: `Bearer ${adminToken}`, ...headers } });
  return { desk, store: desk.store, auth, project, humanGet, adminGet };
}

function explain(store: FolioStore, sql: string, ...args: unknown[]): string {
  const rows = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

function seedTask(
  store: FolioStore,
  projectId: string,
  overrides: {
    id: string;
    title: string;
    description?: string;
    acceptance_criteria?: string;
    reject_limit_prompt?: string;
    status?: "backlog" | "in_progress" | "blocked" | "awaiting_review" | "done" | "closed";
    priority?: "urgent" | "high" | "medium" | "low" | "none";
    updated_at: string;
    completed_at?: string | null;
    closed_at?: string | null;
  },
) {
  store.tasks.insertTask({
    id: overrides.id,
    project_id: projectId,
    title: overrides.title,
    description: overrides.description ?? "",
    acceptance_criteria: overrides.acceptance_criteria ?? "",
    reject_limit_prompt: overrides.reject_limit_prompt ?? "",
    status: overrides.status ?? "backlog",
    priority: overrides.priority ?? "none",
    owner_type: "human",
    owner_name: "Owner",
    owner_agent_key: null,
    reviewer_name: "",
    next_action: "",
    created_at: overrides.updated_at,
    updated_at: overrides.updated_at,
    completed_at: overrides.completed_at ?? null,
  });
  if (overrides.status === "closed" && overrides.closed_at !== undefined) {
    store.db.prepare("UPDATE tasks SET closed_at = ? WHERE id = ?").run(overrides.closed_at, overrides.id);
  }
  if (overrides.status === "done" && overrides.completed_at !== undefined) {
    store.db.prepare("UPDATE tasks SET completed_at = ? WHERE id = ?").run(overrides.completed_at, overrides.id);
  }
}

describe("task list read indexes, SQL pushdown, human APIs, and SSE tail mode", () => {
  it("uses the 6 read indexes with zero temp B-Tree sorts on common task list plans without ANALYZE", ({ onTestFinished }) => {
    const store = new FolioStore(":memory:");
    onTestFinished(() => store.close());
    const project = store.tasks.ensureDefaultProject();
    store.tasks.insertProject({
      id: "prj_second",
      name: "Second Project",
      summary: "",
      created_at: "2026-12-24T00:00:00.000Z",
      updated_at: "2026-12-24T00:00:00.000Z",
    });
    // Mirror a freshly-migrated/new DB with no sqlite_stat1 (no ANALYZE) and realistic status distribution.
    for (let i = 0; i < 120; i += 1) {
      const ts = `2026-12-${String((i % 20) + 1).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:00:00.000Z`;
      const targetProject = i % 2 === 0 ? project.id : "prj_second";
      const status = i < 50 ? "done" : i < 100 ? "closed" : "in_progress";
      seedTask(store, targetProject, {
        id: `tsk_idx_${String(i).padStart(3, "0")}`,
        title: `Task ${i}`,
        status,
        updated_at: ts,
        completed_at: status === "done" ? ts : null,
        closed_at: status === "closed" ? ts : null,
      });
    }

    expect(store.db.prepare("SELECT name FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    const allQuery = buildTaskListSql({ summary: true, sort: "updated" });
    const allPlan = explain(store, allQuery.sql, ...allQuery.args);
    expect(allPlan).toContain("idx_tasks_updated_at");
    expect(allPlan).not.toContain("TEMP B-TREE");

    const projectQuery = buildTaskListSql({ summary: true, projectId: project.id, sort: "updated" });
    const projectPlan = explain(store, projectQuery.sql, ...projectQuery.args);
    expect(projectPlan).toContain("idx_tasks_project_updated_at");
    expect(projectPlan).not.toContain("TEMP B-TREE");

    const statusQuery = buildTaskListSql({ summary: true, status: "in_progress", sort: "updated" });
    const statusPlan = explain(store, statusQuery.sql, ...statusQuery.args);
    expect(statusPlan).toContain("idx_tasks_status_updated_at");
    expect(statusPlan).not.toContain("TEMP B-TREE");

    const activeQuery = buildTaskListSql({ summary: true, activeOnly: true, sort: "updated" });
    const activePlan = explain(store, activeQuery.sql, ...activeQuery.args);
    expect(activePlan).toContain("idx_tasks_active_updated_at");
    expect(activePlan).not.toContain("TEMP B-TREE");

    const donePlan = explain(store, buildBoardFinishedPreviewSql("done", { summary: true }), 5);
    expect(donePlan).toContain("idx_tasks_done_finished");
    expect(donePlan).not.toContain("TEMP B-TREE");

    const closedPlan = explain(store, buildBoardFinishedPreviewSql("closed", { summary: true }), 5);
    expect(closedPlan).toContain("idx_tasks_closed_finished");
    expect(closedPlan).not.toContain("TEMP B-TREE");
  });

  it("supports summary, layered board slice, pagination, sorting, search-in-description, and 400 validation on GET /api/tasks", async () => {
    const { store, project, humanGet, adminGet } = await setupApp();
    seedTask(store, project.id, {
      id: "tsk_act_1",
      title: "Active Low",
      description: "needle-in-body-only",
      acceptance_criteria: "must omit in summary",
      reject_limit_prompt: "prompt text",
      status: "in_progress",
      priority: "low",
      updated_at: "2026-12-24T05:00:00.000Z",
    });
    seedTask(store, project.id, {
      id: "tsk_act_2",
      title: "Active Urgent",
      status: "backlog",
      priority: "urgent",
      updated_at: "2026-12-24T04:00:00.000Z",
    });
    for (let i = 1; i <= 4; i += 1) {
      seedTask(store, project.id, {
        id: `tsk_done_${i}`,
        title: `Done ${i}`,
        status: "done",
        updated_at: `2026-12-24T0${i}:00:00.000Z`,
        completed_at: `2026-12-24T0${i}:30:00.000Z`,
      });
    }
    for (let i = 1; i <= 3; i += 1) {
      seedTask(store, project.id, {
        id: `tsk_closed_${i}`,
        title: `Closed ${i}`,
        status: "closed",
        updated_at: `2026-12-24T0${i}:10:00.000Z`,
        closed_at: `2026-12-24T0${i}:45:00.000Z`,
      });
    }
    seedTask(store, project.id, {
      id: "tsk_done_blank",
      title: "Done Blank",
      status: "done",
      updated_at: "2026-12-24T09:00:00.000Z",
      completed_at: null,
    });

    // Default compatibility: returns only { tasks } with full fields.
    const defaultRes = await humanGet("/api/tasks");
    expect(defaultRes.status).toBe(200);
    const defaultJson = await defaultRes.json() as Record<string, unknown>;
    expect(Object.keys(defaultJson)).toEqual(["tasks"]);
    const defaultTasks = defaultJson.tasks as Array<Record<string, unknown>>;
    expect(defaultTasks).toHaveLength(10);
    const act1Full = defaultTasks.find((item) => item.id === "tsk_act_1")!;
    expect(act1Full.description).toBe("needle-in-body-only");
    expect(act1Full.acceptanceCriteria).toBe("must omit in summary");
    expect(act1Full.rejectLimitPrompt).toBe("prompt text");

    // Summary omits large text fields while still matching q in description.
    const searchRes = await humanGet("/api/tasks?q=needle-in-body-only&summary=true&limit=8");
    expect(searchRes.status).toBe(200);
    const searchJson = await searchRes.json() as { tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean };
    expect(searchJson.total).toBe(1);
    expect(searchJson.hasMore).toBe(false);
    expect(searchJson.tasks).toHaveLength(1);
    expect(Object.hasOwn(searchJson.tasks[0]!, "description")).toBe(false);
    expect(Object.hasOwn(searchJson.tasks[0]!, "acceptanceCriteria")).toBe(false);
    expect(Object.hasOwn(searchJson.tasks[0]!, "rejectLimitPrompt")).toBe(false);

    // Layered board query with finishedLimit=5.
    const boardRes = await humanGet("/api/tasks?summary=true&finishedLimit=5&sort=updated");
    expect(boardRes.status).toBe(200);
    const boardJson = await boardRes.json() as {
      tasks: Array<{ id: string }>;
      total: number;
      activeCount: number;
      finishedTotal: number;
      hasMoreFinished: boolean;
    };
    expect(boardJson.total).toBe(10);
    expect(boardJson.activeCount).toBe(2);
    expect(boardJson.finishedTotal).toBe(8);
    expect(boardJson.hasMoreFinished).toBe(true);
    expect(boardJson.tasks.map((item) => item.id)).toEqual([
      "tsk_act_1",
      "tsk_act_2",
      "tsk_done_4",
      "tsk_closed_3",
      "tsk_done_3",
      "tsk_closed_2",
      "tsk_done_2",
    ]);

    // finishedLimit=0 returns only active tasks + accurate counts.
    const boardZero = await (await humanGet("/api/tasks?summary=true&finishedLimit=0")).json() as {
      tasks: Array<{ id: string }>;
      activeCount: number;
      finishedTotal: number;
      hasMoreFinished: boolean;
    };
    expect(boardZero.tasks.map((item) => item.id)).toEqual(["tsk_act_1", "tsk_act_2"]);
    expect(boardZero.activeCount).toBe(2);
    expect(boardZero.finishedTotal).toBe(8);
    expect(boardZero.hasMoreFinished).toBe(true);

    // Pagination + sort=finished puts blank finish time last.
    const finPage = await (await humanGet("/api/tasks?summary=true&finishedOnly=true&limit=2&offset=6")).json() as {
      tasks: Array<{ id: string }>;
      total: number;
      hasMore: boolean;
    };
    expect(finPage.total).toBe(8);
    expect(finPage.hasMore).toBe(false);
    expect(finPage.tasks.map((item) => item.id)).toEqual(["tsk_done_1", "tsk_done_blank"]);

    // status + activeOnly intersection returns empty.
    const intersect = await (await humanGet("/api/tasks?status=done&activeOnly=true")).json() as { tasks: unknown[] };
    expect(intersect.tasks).toEqual([]);

    // sort=priority aligns with compareTaskPriority.
    const prio = await (await humanGet("/api/tasks?activeOnly=true&sort=priority")).json() as { tasks: Array<{ id: string }> };
    expect(prio.tasks.map((item) => item.id)).toEqual(["tsk_act_2", "tsk_act_1"]);

    // Agent REST summary + limit uses SQL pushdown cleanly.
    const agentRes = await adminGet("/api/agent/v1/tasks?summary=true&activeOnly=true&limit=1");
    expect(agentRes.status).toBe(200);
    const agentJson = await agentRes.json() as { tasks: Array<Record<string, unknown>>; total: number; hasMore: boolean };
    expect(agentJson.total).toBe(2);
    expect(agentJson.hasMore).toBe(true);
    expect(agentJson.tasks[0]?.id).toBe("tsk_act_1");
    expect(Object.hasOwn(agentJson.tasks[0]!, "description")).toBe(false);

    // Invalid params and conflicting combinations -> 400 bad_field.
    const badUrls = [
      "/api/tasks?summary=maybe",
      "/api/tasks?activeOnly=2",
      "/api/tasks?finishedOnly=",
      "/api/tasks?activeOnly=true&finishedOnly=true",
      "/api/tasks?offset=0",
      "/api/tasks?finishedLimit=5&activeOnly=true",
      "/api/tasks?finishedLimit=5&finishedOnly=true",
      "/api/tasks?finishedLimit=5&limit=5",
      "/api/tasks?finishedLimit=5&offset=0",
      "/api/tasks?finishedLimit=5&status=done",
      "/api/tasks?finishedLimit=51",
      "/api/tasks?finishedLimit=-1",
      "/api/tasks?limit=0",
      "/api/tasks?limit=201",
      "/api/tasks?sort=title",
    ];
    for (const badUrl of badUrls) {
      const res = await humanGet(badUrl);
      expect(res.status, badUrl).toBe(400);
      const body = await res.json() as { error: { code: string } };
      expect(body.error.code, badUrl).toBe("bad_field");
    }
  });

  it("prunes agents and modelCatalog on GET /api/connections while keeping accurate fleetSummary", async () => {
    const { desk, auth, humanGet } = await setupApp();
    desk.session.agents = [
      sampleAgent({ id: "ag_root", status: "running", activeTurn: { turnId: "t1", startedAt: "2026-12-24T01:00:00.000Z" } }),
      sampleAgent({ id: "ag_child", parentAgentId: "ag_root", status: "error", requiresAttention: true, attentionReason: "error" }),
      sampleAgent({ id: "ag_closed", status: "closed" }),
    ];
    const createRes = await desk.app.request("/api/connections", {
      method: "POST",
      headers: { Cookie: auth.cookie, "x-desk-csrf": auth.csrf, "content-type": "application/json" },
      body: JSON.stringify({ name: "Fleet Host", url: "ws://127.0.0.1:6767/ws" }),
    });
    expect(createRes.status).toBe(201);
    const { connection } = await createRes.json() as { connection: { id: string } };
    desk.session.catalog = {
      providers: [{ id: "openai", label: "OpenAI", enabled: true, status: "ready", modes: [], models: [{ id: "gpt-5", label: "GPT-5" }] }],
      workspaces: [],
    };
    const watchRes = await desk.app.request(`/api/connections/${connection.id}/watch`, {
      method: "POST",
      headers: { Cookie: auth.cookie, "x-desk-csrf": auth.csrf },
    });
    expect(watchRes.status).toBe(200);
    const catalogRes = await humanGet(`/api/connections/${connection.id}/catalog`);
    expect(catalogRes.status).toBe(200);

    const full = await (await humanGet("/api/connections")).json() as {
      connections: Array<{ id: string; agents: Array<{ id: string }>; modelCatalog: unknown; fleetSummary: Record<string, unknown> }>;
    };
    const hostFull = full.connections.find((item) => item.id === connection.id)!;
    expect(hostFull.agents).toHaveLength(3);
    expect(hostFull.modelCatalog).not.toBeNull();
    expect(hostFull.fleetSummary).toEqual({
      total: 3,
      active: 2,
      running: 1,
      attention: 1,
      hasCriticalAttention: true,
      treeCount: 1,
    });

    const min = await (await humanGet("/api/connections?includeAgents=false&includeModelCatalog=false")).json() as {
      connections: Array<{ id: string; agents: unknown[]; modelCatalog: unknown; fleetSummary: Record<string, unknown> }>;
    };
    const hostMin = min.connections.find((item) => item.id === connection.id)!;
    expect(hostMin.agents).toEqual([]);
    expect(hostMin.modelCatalog).toBeNull();
    expect(hostMin.fleetSummary).toEqual(hostFull.fleetSummary);

    const activeOnly = await (await humanGet("/api/connections?includeClosedAgents=false&includeModelCatalog=false")).json() as {
      connections: Array<{ id: string; agents: Array<{ id: string }>; modelCatalog: unknown; fleetSummary: Record<string, unknown> }>;
    };
    const hostActive = activeOnly.connections.find((item) => item.id === connection.id)!;
    expect(hostActive.agents.map((agent) => agent.id).sort()).toEqual(["ag_child", "ag_root"]);
    expect(hostActive.modelCatalog).toBeNull();
    expect(hostActive.fleetSummary.total).toBe(3);

    for (const badUrl of [
      "/api/connections?includeAgents=yes",
      "/api/connections?includeClosedAgents=2",
      "/api/connections?includeModelCatalog=",
    ]) {
      const res = await humanGet(badUrl);
      expect(res.status, badUrl).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe("bad_field");
    }
  });

  it("supports SSE tail=1, immediate connected flush, X-Accel-Buffering: no, and cursor precedence", async () => {
    const { store, project, humanGet, adminGet } = await setupApp();
    store.workflow.appendTaskEvent({
      type: "task.status_changed",
      taskId: "tsk_hist_1",
      projectId: project.id,
      at: "2026-12-24T00:00:01.000Z",
      payload: { from: "backlog", to: "in_progress" },
    });
    const evt2 = store.workflow.appendTaskEvent({
      type: "task.status_changed",
      taskId: "tsk_hist_2",
      projectId: project.id,
      at: "2026-12-24T00:00:02.000Z",
      payload: { from: "in_progress", to: "done" },
    });

    for (const [label, res] of [
      ["human", await humanGet("/api/task-events/stream?tail=maybe")],
      ["admin", await adminGet("/api/agent/v1/task-events/stream?tail=")],
    ] as const) {
      expect(res.status, label).toBe(400);
      expect((await res.json() as { error: { code: string } }).error.code).toBe("bad_field");
    }

    // tail=1 skips history and flushes ": connected\n\n" immediately.
    const res = await humanGet("/api/task-events/stream?tail=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toContain(": connected\n\n");

    const liveEvt = store.workflow.appendTaskEvent({
      type: "task.status_changed",
      taskId: "tsk_live_1",
      projectId: project.id,
      at: "2026-12-24T00:00:03.000Z",
      payload: { from: "backlog", to: "in_progress" },
    });
    const second = await reader.read();
    const secondText = decoder.decode(second.value);
    expect(secondText).toContain(`id: ${liveEvt.seq}`);
    expect(secondText).toContain("tsk_live_1");
    expect(secondText).not.toContain("tsk_hist_1");
    await reader.cancel();

    // Last-Event-ID takes precedence over tail=1.
    const resumeRes = await adminGet("/api/agent/v1/task-events/stream?tail=1", { "Last-Event-ID": String(evt2.seq) });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.headers.get("x-accel-buffering")).toBe("no");
    const resumeReader = resumeRes.body!.getReader();
    let resumeText = "";
    while (!resumeText.includes("tsk_live_1")) {
      const chunk = await resumeReader.read();
      if (chunk.done) break;
      resumeText += decoder.decode(chunk.value);
    }
    expect(resumeText).toContain("tsk_live_1");
    expect(resumeText).not.toContain("tsk_hist_2");
    await resumeReader.cancel();

    // afterSeq takes highest precedence over both tail=1 and Last-Event-ID.
    const afterRes = await humanGet("/api/task-events/stream?tail=1&afterSeq=0", { "Last-Event-ID": String(liveEvt.seq) });
    const afterReader = afterRes.body!.getReader();
    let afterText = "";
    while (!afterText.includes("tsk_hist_1")) {
      const chunk = await afterReader.read();
      if (chunk.done) break;
      afterText += decoder.decode(chunk.value);
    }
    expect(afterText).toContain("tsk_hist_1");
    await afterReader.cancel();
  });
});
