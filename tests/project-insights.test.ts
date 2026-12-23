import { afterEach, describe, expect, it } from "vitest";
import type { InsightsResponseDto } from "../shared/dto/insights.js";
import { MODEL_SWITCH_EVENT_LIMIT } from "../shared/model-switch.js";
import { computeProjectInsights, percentile } from "../server/domain/insights.js";
import { newId } from "../server/crypto.js";
import type { OpenedFolio } from "../server/open.js";
import { authed, bindRunToken, boot, catalogConnectionFor, cleanup, FakeSession, login } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

const NOW = new Date("2026-12-23T12:00:00.000Z");

function hoursBefore(hours: number): string {
  return new Date(NOW.getTime() - hours * 3_600_000).toISOString();
}

function daysBefore(days: number): string {
  return new Date(NOW.getTime() - days * 86_400_000).toISOString();
}

async function createAdminToken(desk: OpenedFolio, auth: { cookie: string; csrf: string }): Promise<string> {
  const res = await desk.app.request("http://localhost/api/tokens", authed(auth, {
    method: "POST",
    body: JSON.stringify({ name: "insights-admin" }),
  }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { secret: string }).secret;
}

describe("project quality insights aggregation and APIs", () => {
  it("computes linear-interpolated percentiles and returns null for empty arrays", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([42], 0.9)).toBe(42);
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([10, 20, 30, 40], 0.9)).toBeCloseTo(37, 6);
    expect(percentile([0.1, 0.2, 0.4, 0.8], 0.25)).toBeCloseTo(0.175, 6);
  });

  it("returns null for zero-denominator rates, percentiles, and unreported telemetry on an empty database", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    desk.store.tasks.ensureDefaultProject();

    const result = computeProjectInsights(desk.store, { days: 30, projectId: null, includeArchived: false }, NOW);
    expect(result.throughput).toEqual({
      createdCount: 0,
      completedCount: 0,
      closedCount: 0,
      terminalCount: 0,
      closeRate: null,
      currentActiveCount: 0,
    });
    expect(result.cycle.wallClockMs).toEqual({ medianMs: null, p90Ms: null, sampleSize: 0 });
    expect(result.cycle.activeRunMs).toEqual({ medianMs: null, p90Ms: null, sampleSize: 0 });
    expect(result.cycle.flowEfficiency).toEqual({ median: null, p25: null, sampleSize: 0 });
    expect(result.quality).toEqual({
      workflowCompletedCount: 0,
      firstPassCount: 0,
      firstPassRate: null,
      avgRejectsPerCompletedTask: null,
      windowRejectCount: 0,
      windowRejectedTaskCount: 0,
      rejectionsByStage: [],
    });
    expect(result.telemetry).toEqual({
      totalAgentRuns: 0,
      tokenReportedRuns: 0,
      costReportedRuns: 0,
      contextReportedRuns: 0,
      tokenCoverageRate: null,
      costCoverageRate: null,
      contextCoverageRate: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      totalCostUsd: null,
      contextRatioMedian: null,
      contextRatioMax: null,
    });
    expect(result.modelSwitches.truncated).toBe(false);
    expect(result.modelSwitches.retentionLimit).toBe(MODEL_SWITCH_EVENT_LIMIT);
  });

  it("aggregates throughput, cycle, cross-window FPY, stage rejections, reused-session net usage, and archived scopes accurately", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const db = desk.store.db;

    const pActive = newId("prj");
    const pArchived = newId("prj");
    const nowIso = NOW.toISOString();
    desk.store.tasks.insertProject({ id: pActive, name: "Alpha", summary: "", created_at: daysBefore(60), updated_at: nowIso });
    desk.store.tasks.insertProject({ id: pArchived, name: "Beta Legacy", summary: "", created_at: daysBefore(60), updated_at: nowIso });
    db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(daysBefore(1), pArchived);

    const insertTask = db.prepare(`
      INSERT INTO tasks(
        id, project_id, title, description, status, priority, owner_type, owner_name, reviewer_name,
        next_action, acceptance_criteria, workflow_state, completed_at, closed_at, created_at, updated_at
      ) VALUES (?, ?, ?, '', ?, 'none', 'human', 'Owner', 'Owner', '', '', ?, ?, ?, ?, ?)
    `);
    const insertStage = db.prepare(`
      INSERT INTO task_stages(id, task_id, position, name, kind, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'delivered', ?, ?)
    `);
    const insertRun = db.prepare(`
      INSERT INTO stage_runs(
        id, task_id, task_stage_id, attempt, kind, status, usage_json, fallback_history_json,
        started_at, finished_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Task 1 (Alpha): completed 10h ago, created 20h ago (wallClock = 10h).
    // Two reused-session agent runs with baselineIncomplete=true on run 2 -> must NOT double-count (net max = 1000 input, $1.50)!
    // Active run ms = 2h + 1h = 3h -> flow efficiency = 0.3
    const t1 = newId("tsk");
    insertTask.run(t1, pActive, "T1 clean", "done", "completed", hoursBefore(10), null, hoursBefore(20), hoursBefore(10));
    const t1s0 = newId("tstg");
    const t1s1 = newId("tstg");
    insertStage.run(t1s0, t1, 0, "Build", "agent", hoursBefore(20), hoursBefore(10));
    insertStage.run(t1s1, t1, 1, "Review", "agent", hoursBefore(20), hoursBefore(10));
    const reusedRun1Usage = JSON.stringify({
      usage_segments: [{
        paseoAgentId: "agt_shared",
        endpoint: "con_1:0",
        segmentSeq: 0,
        baseline: null,
        baselineIncomplete: false,
        latest: { inputTokens: 600, cachedInputTokens: 100, outputTokens: 200, totalCostUsd: 0.9, contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 100_000 },
        snapshotUpdatedAt: hoursBefore(17),
        observedAt: hoursBefore(17),
      }],
    });
    const reusedRun2Usage = JSON.stringify({
      usage_segments: [{
        paseoAgentId: "agt_shared",
        endpoint: "con_1:0",
        segmentSeq: 0,
        baseline: null,
        baselineIncomplete: true,
        latest: { inputTokens: 1000, cachedInputTokens: 150, outputTokens: 350, totalCostUsd: 1.5, contextWindowUsedTokens: 80_000, contextWindowMaxTokens: 100_000 },
        snapshotUpdatedAt: hoursBefore(11),
        observedAt: hoursBefore(11),
      }],
    });
    insertRun.run(newId("run"), t1, t1s0, 1, "agent", "delivered", reusedRun1Usage, "[]", hoursBefore(19), hoursBefore(17), hoursBefore(17));
    insertRun.run(
      newId("run"), t1, t1s1, 1, "agent", "delivered", reusedRun2Usage,
      JSON.stringify([{ fromProvider: "p/a", toProvider: "p/b", reason: "rate_limit", switchedAt: hoursBefore(12), mode: "respawn" }]),
      hoursBefore(12), hoursBefore(11), hoursBefore(11),
    );

    // Task 2 (Alpha): completed 5h ago, created 45 days ago (wallClock = 45d - 5h).
    // Had a historical rejection 40 days ago (OUTSIDE 30d window!) -> still counts against FPY!
    // Plus a window rejection 6h ago on stage "Review" (position 1) -> counts in windowRejectCount & rejectionsByStage.
    const t2 = newId("tsk");
    insertTask.run(t2, pActive, "T2 rejected", "done", "completed", hoursBefore(5), null, daysBefore(45), hoursBefore(5));
    const t2s0 = newId("tstg");
    const t2s1 = newId("tstg");
    insertStage.run(t2s0, t2, 0, "Build", "agent", daysBefore(45), hoursBefore(5));
    insertStage.run(t2s1, t2, 1, " Review ", "agent", daysBefore(45), hoursBefore(5));
    // Old rejection outside 30d window
    insertRun.run(newId("run"), t2, t2s0, 1, "agent", "rejected", null, "[]", daysBefore(41), daysBefore(40), daysBefore(40));
    // Window rejection with no usage reported (tests partial coverage!)
    insertRun.run(newId("run"), t2, t2s1, 1, "agent", "rejected", null, "[]", hoursBefore(8), hoursBefore(6), hoursBefore(6));
    // Final delivered run (token only, no cost)
    const tokenOnlyUsage = JSON.stringify({
      usage_segments: [{
        paseoAgentId: "agt_t2",
        endpoint: "con_1:0",
        segmentSeq: 0,
        baseline: null,
        baselineIncomplete: false,
        latest: { inputTokens: 500, cachedInputTokens: null, outputTokens: 100, totalCostUsd: null, contextWindowUsedTokens: null, contextWindowMaxTokens: null },
        snapshotUpdatedAt: hoursBefore(5),
        observedAt: hoursBefore(5),
      }],
    });
    insertRun.run(newId("run"), t2, t2s1, 2, "agent", "delivered", tokenOnlyUsage, "[]", hoursBefore(6), hoursBefore(5), hoursBefore(5));

    // Task 3 (Alpha): unstaged completed task (NO stage_runs!) -> counts in completedCount & wallClock, NOT workflowCompletedCount or activeRunMs/flowEfficiency!
    const t3 = newId("tsk");
    insertTask.run(t3, pActive, "T3 manual", "done", "completed", hoursBefore(2), null, hoursBefore(4), hoursBefore(2));

    // Task 4 (Alpha): closed task in window
    const t4 = newId("tsk");
    insertTask.run(t4, pActive, "T4 closed", "closed", "closed", null, hoursBefore(3), hoursBefore(15), hoursBefore(3));

    // Task 5 (Alpha): active in-progress task
    const t5 = newId("tsk");
    insertTask.run(t5, pActive, "T5 open", "in_progress", "running", null, null, hoursBefore(1), hoursBefore(1));

    // Task 6 (Beta Legacy - archived): completed in window with 1 unnamed-stage rejection
    const t6 = newId("tsk");
    insertTask.run(t6, pArchived, "T6 archived done", "done", "completed", hoursBefore(12), null, hoursBefore(24), hoursBefore(12));
    const t6s0 = newId("tstg");
    insertStage.run(t6s0, t6, 0, "   ", "agent", hoursBefore(24), hoursBefore(12));
    insertRun.run(newId("run"), t6, t6s0, 1, "agent", "rejected", null, "[]", hoursBefore(20), hoursBefore(18), hoursBefore(18));

    // Model switch events for Alpha
    db.prepare(`
      INSERT INTO model_switch_events(id, created_at, outcome, task_id, stage_name, from_provider, to_provider, reason_code, error_excerpt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId("mse"), hoursBefore(12), "switched", t1, "Review", "viate/grok-4.7", "codex/gpt-6.3", "rate_limit", "TOP_SECRET_EXCERPT_NEVER_RETURN");
    db.prepare(`
      INSERT INTO model_switch_events(id, created_at, outcome, task_id, stage_name, from_provider, to_provider, reason_code, error_excerpt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId("mse"), hoursBefore(11), "failed", t1, "Review", "viate/grok-4.7", null, "quota_exhausted", "ANOTHER_SECRET_EXCERPT");

    // 1) Active-only portfolio (30d): excludes Beta Legacy
    const active30 = computeProjectInsights(desk.store, { days: 30, projectId: null, includeArchived: false }, NOW);
    expect(active30.scope.includeArchived).toBe(false);
    expect(active30.projects.some((p) => p.projectId === pArchived)).toBe(false);

    // Alpha: created in 30d = T1, T3, T4, T5 (T2 created 45d ago) = 4
    expect(active30.throughput.createdCount).toBe(4);
    expect(active30.throughput.completedCount).toBe(3); // T1, T2, T3
    expect(active30.throughput.closedCount).toBe(1); // T4
    expect(active30.throughput.terminalCount).toBe(4);
    expect(active30.throughput.closeRate).toBeCloseTo(0.25, 6);
    expect(active30.throughput.currentActiveCount).toBe(1); // T5

    // Cycle: wallClock sample = 3 (T1, T2, T3); activeRun & flowEfficiency sample = 2 (T1, T2 — T3 excluded!)
    expect(active30.cycle.wallClockMs.sampleSize).toBe(3);
    expect(active30.cycle.activeRunMs.sampleSize).toBe(2);
    expect(active30.cycle.flowEfficiency.sampleSize).toBe(2);

    // Quality: workflowCompleted = 2 (T1, T2). T1 has 0 rejects, T2 has 2 lifetime rejects (1 outside + 1 inside window) -> FPY = 1/2 = 0.5, avgRejects = 2/2 = 1.0!
    expect(active30.quality.workflowCompletedCount).toBe(2);
    expect(active30.quality.firstPassCount).toBe(1);
    expect(active30.quality.firstPassRate).toBeCloseTo(0.5, 6);
    expect(active30.quality.avgRejectsPerCompletedTask).toBeCloseTo(1.0, 6);
    expect(active30.quality.windowRejectCount).toBe(1);
    expect(active30.quality.windowRejectedTaskCount).toBe(1);
    expect(active30.quality.rejectionsByStage).toEqual([
      { stageName: "Review", rejectCount: 1, share: 1, affectedTaskCount: 1, avgPosition: 1 },
    ]);

    // Telemetry: 4 window agent runs (T1 r1, T1 r2, T2 r1-window, T2 r2-window).
    // Token reported: 3/4 = 0.75; Cost reported: 2/4 = 0.5; Context reported: 2/4 = 0.5
    // Reused session dedup: T1 net input = 1000 (not 1600!), plus T2 500 = 1500; net cost = 1.5 (not 2.4!)
    expect(active30.telemetry.totalAgentRuns).toBe(4);
    expect(active30.telemetry.tokenReportedRuns).toBe(3);
    expect(active30.telemetry.costReportedRuns).toBe(2);
    expect(active30.telemetry.contextReportedRuns).toBe(2);
    expect(active30.telemetry.tokenCoverageRate).toBeCloseTo(0.75, 6);
    expect(active30.telemetry.costCoverageRate).toBeCloseTo(0.5, 6);
    expect(active30.telemetry.contextCoverageRate).toBeCloseTo(0.5, 6);
    expect(active30.telemetry.inputTokens).toBe(1500);
    expect(active30.telemetry.outputTokens).toBe(450);
    expect(active30.telemetry.totalCostUsd).toBeCloseTo(1.5, 6);
    expect(active30.telemetry.contextRatioMedian).toBeCloseTo(0.65, 6);
    expect(active30.telemetry.contextRatioMax).toBeCloseTo(0.8, 6);

    // Model switches & secret redaction check
    expect(active30.modelSwitches.totalEvents).toBe(2);
    expect(active30.modelSwitches.switchedCount).toBe(1);
    expect(active30.modelSwitches.failedCount).toBe(1);
    expect(active30.modelSwitches.runsWithFallbackCount).toBe(1);
    expect(JSON.stringify(active30)).not.toContain("TOP_SECRET_EXCERPT");

    // 2) Portfolio with includeArchived=true includes Beta Legacy
    const all30 = computeProjectInsights(desk.store, { days: 30, projectId: null, includeArchived: true }, NOW);
    expect(all30.throughput.completedCount).toBe(4);
    expect(all30.projects.some((p) => p.projectId === pArchived && p.archivedAt !== null)).toBe(true);

    // 3) Explicit archived projectId works even with includeArchived=false & maps blank stage name to "(unnamed)"
    const archivedSingle = computeProjectInsights(desk.store, { days: 30, projectId: pArchived, includeArchived: false }, NOW);
    expect(archivedSingle.scope.projectId).toBe(pArchived);
    expect(archivedSingle.scope.includeArchived).toBe(true);
    expect(archivedSingle.throughput.completedCount).toBe(1);
    expect(archivedSingle.quality.rejectionsByStage).toEqual([
      { stageName: "(unnamed)", rejectCount: 1, share: 1, affectedTaskCount: 1, avgPosition: 0 },
    ]);
    // Beta Legacy had 0 cost reported -> totalCostUsd MUST be null, not 0
    expect(archivedSingle.telemetry.totalCostUsd).toBeNull();
  });

  it("marks modelSwitches.truncated when global event table hits 500 rows with oldest after window start", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const db = desk.store.db;
    const proj = desk.store.tasks.ensureDefaultProject();
    const taskId = newId("tsk");
    db.prepare(`
      INSERT INTO tasks(id, project_id, title, description, status, owner_type, owner_name, reviewer_name, created_at, updated_at)
      VALUES (?, ?, 'Switch Load', '', 'in_progress', 'human', 'Owner', 'Owner', ?, ?)
    `).run(taskId, proj.id, daysBefore(10), daysBefore(10));

    const insertEvent = db.prepare(`
      INSERT INTO model_switch_events(id, created_at, outcome, task_id, stage_name, from_provider, to_provider, reason_code, error_excerpt)
      VALUES (?, ?, 'switched', ?, 'Build', 'p/a', 'p/b', 'rate_limit', '')
    `);
    const insertMany = db.transaction(() => {
      for (let i = 0; i < MODEL_SWITCH_EVENT_LIMIT; i += 1) {
        const ts = new Date(NOW.getTime() - (MODEL_SWITCH_EVENT_LIMIT - i) * 60_000).toISOString();
        insertEvent.run(newId("mse"), ts, taskId);
      }
    });
    insertMany();

    const result30 = computeProjectInsights(desk.store, { days: 30, projectId: null, includeArchived: false }, NOW);
    expect(result30.modelSwitches.retentionLimit).toBe(500);
    expect(result30.modelSwitches.truncated).toBe(true);
    expect(result30.modelSwitches.totalEvents).toBe(500);
  });

  it("exposes human REST, admin REST, and MCP get_project_metrics with auth, validation, and English-only MCP schemas", async () => {
    const desk = await boot({ session: new FakeSession() });
    opened.push(desk);
    const auth = await login(desk.app, desk.passphrase);
    const admin = await createAdminToken(desk, auth);
    const connectionId = catalogConnectionFor(desk.store);

    // Human REST validation
    expect((await desk.app.request("http://localhost/api/insights?days=14", authed(auth))).status).toBe(400);
    expect((await desk.app.request("http://localhost/api/insights?includeArchived=nope", authed(auth))).status).toBe(400);
    expect((await desk.app.request("http://localhost/api/insights?projectId=prj_missing", authed(auth))).status).toBe(404);

    const humanOk = await desk.app.request("http://localhost/api/insights?days=7", authed(auth));
    expect(humanOk.status).toBe(200);
    const humanBody = (await humanOk.json()) as InsightsResponseDto;
    expect(humanBody.window.days).toBe(7);

    // Admin REST OK
    const adminOk = await desk.app.request("http://localhost/api/agent/v1/insights?days=90", {
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(adminOk.status).toBe(200);
    expect(((await adminOk.json()) as InsightsResponseDto).window.days).toBe(90);

    // Stage run token forbidden on GET /api/agent/v1/insights
    const tplRes = await desk.app.request("http://localhost/api/templates", authed(auth, {
      method: "POST",
      body: JSON.stringify({
        name: "Auth Check",
        catalogConnectionId: connectionId,
        stages: [{ name: "Run", position: 0, kind: "agent", autoAdvance: true, promptTemplate: "go", modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }] }],
      }),
    }));
    const tplId = ((await tplRes.json()) as { template: { id: string } }).template.id;
    const pRes = await desk.app.request("http://localhost/api/projects", authed(auth, {
      method: "POST",
      body: JSON.stringify({ name: "Run Scope Proj", defaultConnectionId: connectionId, defaultCwd: "/work/run" }),
    }));
    const projId = ((await pRes.json()) as { project: { id: string } }).project.id;
    const taskRes = await desk.app.request("http://localhost/api/tasks", authed(auth, {
      method: "POST",
      body: JSON.stringify({ projectId: projId, title: "Stage Auth Task", templateId: tplId }),
    }));
    const taskId = ((await taskRes.json()) as { task: { id: string } }).task.id;
    await desk.app.request(`http://localhost/api/tasks/${taskId}/start`, authed(auth, { method: "POST", body: "{}" }));
    const runToken = bindRunToken(desk.store, desk.store.tasks.getTask(taskId)!.current_run_id!);

    const runDenied = await desk.app.request("http://localhost/api/agent/v1/insights", {
      headers: { authorization: `Bearer ${runToken}` },
    });
    expect(runDenied.status).toBe(403);

    // MCP get_project_metrics call + §91 English-only schema check
    const mcpCall = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_project_metrics", arguments: { days: 30, includeArchived: true } } }),
    });
    expect(mcpCall.status).toBe(200);
    const mcpPayload = (await mcpCall.json()) as { result: { content: Array<{ text: string }> } };
    expect((JSON.parse(mcpPayload.result.content[0]!.text) as InsightsResponseDto).window.days).toBe(30);

    const mcpList = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const tools = ((await mcpList.json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> } }).result.tools;
    for (const toolName of ["get_project_metrics", "list_projects", "update_project"]) {
      const tool = tools.find((item) => item.name === toolName);
      expect(tool, toolName).toBeTruthy();
      expect(/[\u4e00-\u9fff]/.test(JSON.stringify(tool)), `${toolName} must be pure English`).toBe(false);
    }

    // Verify rejected-runs range predicate avoids full table/index SCAN
    const joinPlan = desk.store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT t.project_id, sr.task_id, ts.name, ts.position
         FROM stage_runs sr
         INNER JOIN tasks t ON t.id = sr.task_id
         INNER JOIN task_stages ts ON ts.id = sr.task_stage_id
         WHERE sr.status = 'rejected'
           AND sr.finished_at >= ? AND sr.finished_at <= ?
           AND t.project_id IN (?)`,
      )
      .all("2026-11-23T00:00:00.000Z", "2026-12-23T00:00:00.000Z", projId) as Array<{ detail: string }>;
    expect(joinPlan.length).toBeGreaterThan(0);
    expect(joinPlan.every((row) => !/\bSCAN\b/i.test(row.detail))).toBe(true);
  });
});
