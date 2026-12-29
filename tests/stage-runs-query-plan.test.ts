import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { NormalizedAgent } from "@shared/dto/connection.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { CreationRecoveryFlow } from "../server/domain/workflow/creation-recovery.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { catalogConnectionFor, cleanup, FakeSession, sampleAgent } from "./helpers.js";

const opened: Array<{ close: () => void | Promise<void>; root?: string }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    if (item.root) await cleanup(item.root);
  }
});

type PlanRow = { detail: string };

function explainPlan(prepare: FolioStore["db"]["prepare"], sql: string, params: unknown[] = []): string[] {
  return (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as PlanRow[]).map((row) => row.detail);
}

function captureExplainPlans(db: FolioStore["db"], fn: () => void): Array<{ sql: string; details: string[] }> {
  const captured: Array<{ sql: string; details: string[] }> = [];
  const originalPrepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((source: string) => {
    const stmt = originalPrepare(source);
    if (!source.trimStart().toUpperCase().startsWith("SELECT")) return stmt;
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "pluck") return (...args: [toggle?: boolean]) => {
          target.pluck(...args);
          return receiver;
        };
        if (prop === "all" || prop === "get") {
          const method = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown;
          return (...params: unknown[]) => {
            captured.push({ sql: source, details: explainPlan(originalPrepare, source, params) });
            return method.apply(target, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }) as typeof db.prepare);
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return captured;
}

function selectCount(store: FolioStore): number {
  const snapshot = store.observability.registry.snapshot();
  return snapshot["folio_db_queries_total"]?.series.find((entry) => entry.labels.op === "select")?.value ?? 0;
}

function makeStore(file = ":memory:", root?: string): FolioStore {
  const store = new FolioStore(file);
  opened.push({ root, close: () => store.close() });
  store.tasks.ensureDefaultProject();
  return store;
}

function ensureConnection(store: FolioStore, id = "con_1", endpointGeneration = 1): void {
  if (store.connections.getConnection(id)) return;
  const now = "2026-12-01T00:00:00.000Z";
  store.db.prepare(
    `INSERT INTO connections(id, name, url, endpoint_generation, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, id, "ws://127.0.0.1:41234", endpointGeneration, now, now);
}

function seedTaskWithStage(store: FolioStore, taskId: string, stageId: string, options?: {
  timeoutSeconds?: number | null;
  workflowState?: Parameters<typeof buildTaskRow>[0]["workflow_state"];
  status?: "backlog" | "in_progress" | "done" | "closed" | "blocked" | "awaiting_review";
}): void {
  const now = "2026-12-01T00:00:00.000Z";
  const row = buildTaskRow({
    id: taskId,
    project_id: DEFAULT_PROJECT_ID,
    title: taskId,
    description: "",
    acceptance_criteria: "",
    priority: "medium",
    status: options?.status ?? "in_progress",
    owner_name: "tester",
    reviewer_name: "reviewer",
    next_action: "",
    workflow_state: options?.workflowState ?? "idle",
    created_at: now,
    updated_at: now,
  });
  store.tasks.insertTask(row);
  store.db.prepare(
    `INSERT INTO task_stages(
       id, task_id, position, name, kind, prompt_template, auto_advance, timeout_seconds, created_at, updated_at
     ) VALUES (?, ?, 0, 'Stage 0', 'agent', '', 1, ?, ?, ?)`,
  ).run(stageId, taskId, options?.timeoutSeconds ?? null, now, now);
}

function insertRun(
  store: FolioStore,
  overrides: Partial<StageRunRow> & Pick<StageRunRow, "id" | "task_id" | "task_stage_id">,
): StageRunRow {
  const now = overrides.started_at ?? "2026-12-01T00:00:00.000Z";
  const row: StageRunRow = {
    id: overrides.id,
    task_id: overrides.task_id,
    task_stage_id: overrides.task_stage_id,
    attempt: overrides.attempt ?? 1,
    kind: overrides.kind ?? "agent",
    status: overrides.status ?? "delivered",
    connection_id: overrides.connection_id ?? "con_1",
    paseo_agent_id: overrides.paseo_agent_id ?? null,
    paseo_agent_title: overrides.paseo_agent_title ?? null,
    paseo_workspace_id: overrides.paseo_workspace_id ?? null,
    paseo_endpoint_generation: overrides.paseo_endpoint_generation ?? 1,
    workspace_created_by_folio: 0,
    workspace_creation_nonce: null,
    workspace_creation_cwd: null,
    provider: overrides.provider ?? "codex/gpt-5",
    candidate_index: overrides.candidate_index ?? 0,
    fallback_history_json: "[]",
    spawn_nonce: overrides.spawn_nonce ?? null,
    unreconciled_nonce: overrides.unreconciled_nonce ?? null,
    create_retry_count: 0,
    pending_switch_json: overrides.pending_switch_json ?? null,
    rejection_json: null,
    reuse_dispatch_json: overrides.reuse_dispatch_json ?? null,
    cwd: overrides.cwd ?? "/repo",
    wake_at: overrides.wake_at ?? null,
    delivery_summary: overrides.delivery_summary ?? null,
    delivered_by: overrides.delivered_by ?? null,
    last_message: overrides.last_message ?? null,
    error: overrides.error ?? null,
    started_at: now,
    finished_at: overrides.finished_at ?? (overrides.status === "delivered" ? now : null),
    updated_at: overrides.updated_at ?? now,
    auto_reject_parked: overrides.auto_reject_parked ?? 0,
  };
  store.runs.insertStageRun(row);
  if (overrides.workspace_created_by_folio !== undefined || overrides.external_session !== undefined) {
    store.db.prepare("UPDATE stage_runs SET workspace_created_by_folio = ?, external_session = ? WHERE id = ?")
      .run(overrides.workspace_created_by_folio ?? 0, overrides.external_session ?? 0, row.id);
  }
  if (overrides.reuse_dispatch_json !== undefined) {
    store.runs.updateStageRun(row.id, { reuse_dispatch_json: overrides.reuse_dispatch_json, updated_at: row.updated_at });
  }
  if (overrides.timeout_escalated_at !== undefined) {
    store.runs.updateStageRun(row.id, { timeout_escalated_at: overrides.timeout_escalated_at, updated_at: row.updated_at });
  }
  if (overrides.timeout_snoozed_until !== undefined) {
    store.runs.updateStageRun(row.id, { timeout_snoozed_until: overrides.timeout_snoozed_until, updated_at: row.updated_at });
  }
  if (overrides.paseo_unreachable_at !== undefined) {
    store.runs.updateStageRun(row.id, { paseo_unreachable_at: overrides.paseo_unreachable_at, updated_at: row.updated_at });
  }
  return row;
}

function seedHistory(store: FolioStore, deliveredCount: number, connectionId = "con_1", startIndex = 0): void {
  ensureConnection(store, connectionId);
  for (let i = startIndex; i < startIndex + deliveredCount; i += 1) {
    const taskId = `tsk_hist_${i}`;
    const stageId = `tstg_hist_${i}`;
    seedTaskWithStage(store, taskId, stageId, { status: "done", workflowState: "completed" });
    insertRun(store, {
      id: `run_hist_${i}`,
      task_id: taskId,
      task_stage_id: stageId,
      status: "delivered",
      connection_id: connectionId,
      paseo_agent_id: `agt_hist_${i}`,
      paseo_workspace_id: `ws_hist_${i}`,
      spawn_nonce: `nonce_hist_${i}`,
      delivery_summary: `summary ${i} `.repeat(20),
    });
  }
}

function assertPlans(store: FolioStore): void {
  const indexNames = new Set(
    (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stage_runs'").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  expect(indexNames.has("idx_stage_runs_delivered_backfill")).toBe(true);
  expect(indexNames.has("idx_stage_runs_open_connection")).toBe(true);

  const deliveredAllPlans = captureExplainPlans(store.db, () => {
    store.runs.listDeliveredRunsPendingBackfill("con_1");
  });
  expect(deliveredAllPlans.length).toBeGreaterThan(0);
  expect(deliveredAllPlans[0]?.details.join("\n")).toContain("idx_stage_runs_delivered_backfill");

  const deliveredNoncePlans = captureExplainPlans(store.db, () => {
    store.runs.listDeliveredRunsPendingBackfill("con_1", ["nonce_a", "nonce_b"]);
  });
  expect(deliveredNoncePlans.length).toBeGreaterThan(0);
  expect(deliveredNoncePlans[0]?.details.join("\n")).toContain("idx_stage_runs_delivered_backfill");

  const startingPlans = captureExplainPlans(store.db, () => {
    store.runs.listUnboundStartingRunsForConnection("con_1");
  });
  expect(startingPlans.length).toBeGreaterThan(0);
  expect(startingPlans[0]?.details.join("\n")).toContain("idx_stage_runs_open_connection");
  expect(startingPlans[0]?.details.join("\n")).not.toContain("idx_stage_runs_open_agent");

  const openPlans = captureExplainPlans(store.db, () => {
    store.runs.listOpenCurrentRunsForConnection("con_1");
  });
  expect(openPlans.length).toBeGreaterThan(0);
  expect(openPlans[0]?.details.join("\n")).toContain("idx_stage_runs_open_connection");
  expect(openPlans[0]?.details.join("\n")).not.toContain("idx_stage_runs_open_agent");

  const currentForAgentPlans = captureExplainPlans(store.db, () => {
    store.runs.currentRunForAgent("con_1", "agt_1");
  });
  expect(currentForAgentPlans.length).toBeGreaterThan(0);
  expect(currentForAgentPlans[0]?.details.join("\n")).toContain("idx_stage_runs_open_connection");
  expect(currentForAgentPlans[0]?.details.join("\n")).not.toContain("idx_stage_runs_open_agent");

  const openBindingsPlans = captureExplainPlans(store.db, () => {
    store.runs.openStageBindings("con_1", 1);
  });
  expect(openBindingsPlans.length).toBeGreaterThan(0);
  expect(openBindingsPlans[0]?.details.join("\n")).toContain("idx_stage_runs_open_connection");
  expect(openBindingsPlans[0]?.details.join("\n")).not.toContain("idx_stage_runs_open_agent");

  const timeoutPlans = captureExplainPlans(store.db, () => {
    store.runs.listStageTimeoutCandidates("2099-01-01T00:00:00.000Z");
  });
  expect(timeoutPlans.length).toBeGreaterThan(0);
  const timeoutPlanText = timeoutPlans[0]?.details.join("\n") ?? "";
  expect(timeoutPlanText).toContain("idx_stage_runs_timer");
  expect(timeoutPlanText).not.toMatch(/\bSCAN t\b/);
}

describe("stage_runs partial indexes and query plans", () => {
  it("looks up workspace runs by active task with and without planner statistics", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-workspace-plan-"));
    const store = makeStore(path.join(root, "desk.sqlite"), root);
    const { db } = store;
    const active = Array.from({ length: 50 }, (_, i) => `tsk_live_${i}`);
    const insertHistoryRun = db.prepare(`INSERT INTO stage_runs
      (id, task_id, task_stage_id, attempt, kind, status, connection_id, paseo_workspace_id, workspace_created_by_folio, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'agent', 'delivered', 'con_1', ?, 1, '2026-12-01', '2026-12-01')`);
    store.transaction(() => {
      ensureConnection(store);
      ensureConnection(store, "con_2");
      // Concentrate the historical runs on the host whose ready event triggers the lookup.
      for (let i = 0; i < 500; i += 1) {
        const task = `tsk_history_${i}`;
        const stage = `stage_${task}`;
        seedTaskWithStage(store, task, stage, { status: i % 2 ? "closed" : "done" });
        for (let attempt = 1; attempt <= 10; attempt += 1) {
          const id = `run_history_${i}_${attempt}`;
          insertHistoryRun.run(id, task, stage, attempt, `ws_${id}`);
        }
      }
      for (const id of active) {
        seedTaskWithStage(store, id, `stage_${id}`);
        insertRun(store, { id: `run_${id}`, task_id: id, task_stage_id: `stage_${id}`, paseo_workspace_id: `ws_${id}`, workspace_created_by_folio: 1 });
      }
      seedTaskWithStage(store, "tsk_cross_host", "stage_cross", { status: "blocked", workflowState: "waiting_dependencies" });
      insertRun(store, { id: "run_cross_1", task_id: "tsk_cross_host", task_stage_id: "stage_cross", paseo_workspace_id: "ws_cross_1", workspace_created_by_folio: 1, external_session: 1 });
      insertRun(store, { id: "run_cross_2", task_id: "tsk_cross_host", task_stage_id: "stage_cross", attempt: 2, connection_id: "con_2", paseo_workspace_id: "ws_cross_2", workspace_created_by_folio: 1 });
    });

    const cases = [
      [undefined, [...active, "tsk_cross_host"]],
      ["con_1", active],
    ] as const;
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    for (const hasStats of [false, true]) {
      if (hasStats) {
        store.optimizeStatistics("startup");
        expect(db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_stage_runs_task'").get()).toBeDefined();
      }
      for (const [connection, expected] of cases) {
        const captured = captureExplainPlans(db, () => {
          expect(store.runs.listActiveTaskIdsWithWorkspace(connection).sort()).toEqual([...expected].sort());
        });
        expect(captured, `statistics=${hasStats}, connection=${connection}`).toHaveLength(1);
        const { details } = captured[0]!;
        expect(details.filter((detail) => /^(?:SCAN|SEARCH|USE TEMP B-TREE)\b/.test(detail))).toEqual([
          expect.stringMatching(/^SCAN \w+ USING (?:COVERING )?INDEX idx_tasks_active_updated_at\b/),
          expect.stringMatching(/^SEARCH \w+(?: EXISTS)? USING (?:COVERING )?INDEX idx_stage_runs_task \(task_id=\?\)/),
        ]);
      }
    }
  });

  it("keeps the previous workspace-sync candidate set across task and run states", () => {
    const store = makeStore();
    ensureConnection(store);
    ensureConnection(store, "con_2");
    const addRun = (taskId: string, attempt: number, overrides: Partial<StageRunRow> = {}) => insertRun(store, {
      id: `run_${taskId}_${attempt}`, task_id: taskId, task_stage_id: `stage_${taskId}`, attempt,
      paseo_workspace_id: `ws_${taskId}`, workspace_created_by_folio: 1, ...overrides,
    });
    seedTaskWithStage(store, "waiting", "stage_waiting", { status: "awaiting_review", workflowState: "waiting_human" });
    addRun("waiting", 1, { status: "waiting_human" });
    addRun("waiting", 2, { status: "awaiting_delivery" });
    seedTaskWithStage(store, "returned", "stage_returned", { workflowState: "running" });
    addRun("returned", 1, { status: "rejected", paseo_endpoint_generation: 0 });
    addRun("returned", 2, { status: "running", paseo_workspace_id: null });
    seedTaskWithStage(store, "blocked", "stage_blocked", { status: "blocked", workflowState: "waiting_dependencies" });
    addRun("blocked", 1, { workspace_created_by_folio: 0 });
    addRun("blocked", 2, { connection_id: "con_2", status: "error" });
    seedTaskWithStage(store, "failed", "stage_failed", { status: "blocked", workflowState: "failed" });
    addRun("failed", 1, { status: "error" });
    seedTaskWithStage(store, "ineligible", "stage_ineligible", { status: "backlog" });
    addRun("ineligible", 1, { paseo_workspace_id: "" });
    addRun("ineligible", 2, { external_session: 1 });
    addRun("ineligible", 3, { workspace_created_by_folio: 0 });
    seedTaskWithStage(store, "no_runs", "stage_no_runs");
    seedTaskWithStage(store, "done", "stage_done", { status: "done" });
    addRun("done", 1);
    seedTaskWithStage(store, "closed", "stage_closed", { status: "closed" });
    addRun("closed", 1);

    const all = ["blocked", "failed", "returned", "waiting"];
    for (const [host, expected] of [
      [undefined, all], ["", all], ["con_1", ["failed", "returned", "waiting"]], ["con_2", ["blocked"]], ["missing", []],
    ] as const) {
      const actual = store.runs.listActiveTaskIdsWithWorkspace(host);
      expect(new Set(actual).size).toBe(actual.length);
      expect(actual.sort()).toEqual(expected);
    }
  });

  it("uses expected indexes on a fresh database populated with history", () => {
    const store = makeStore();
    seedHistory(store, 200);
    assertPlans(store);
  });

  it("adds partial indexes on an upgraded legacy database and uses expected plans", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-stage-runs-upgrade-"));
    const dbFile = path.join(root, "desk.sqlite");
    const initial = new FolioStore(dbFile);
    initial.tasks.ensureDefaultProject();
    seedHistory(initial, 120);
    initial.db.exec("DROP INDEX IF EXISTS idx_stage_runs_delivered_backfill");
    initial.db.exec("DROP INDEX IF EXISTS idx_stage_runs_open_connection");
    initial.close();

    const upgraded = new FolioStore(dbFile);
    opened.push({ root, close: () => upgraded.close() });
    assertPlans(upgraded);
  });
});

describe("stage_runs targeted query semantics", () => {
  it("filters pending delivered backfill rows and chunks spawnNonces beyond 500", () => {
    const store = makeStore();
    seedHistory(store, 50);
    seedTaskWithStage(store, "tsk_miss_ws", "tstg_miss_ws", { status: "done", workflowState: "completed" });
    insertRun(store, {
      id: "run_miss_ws",
      task_id: "tsk_miss_ws",
      task_stage_id: "tstg_miss_ws",
      status: "delivered",
      paseo_agent_id: "agt_miss_ws",
      paseo_workspace_id: null,
      spawn_nonce: "nonce_miss_ws",
    });

    seedTaskWithStage(store, "tsk_miss_both", "tstg_miss_both", { status: "done", workflowState: "completed" });
    insertRun(store, {
      id: "run_miss_both",
      task_id: "tsk_miss_both",
      task_stage_id: "tstg_miss_both",
      status: "delivered",
      paseo_agent_id: "",
      paseo_workspace_id: "",
      spawn_nonce: "nonce_miss_both",
    });

    seedTaskWithStage(store, "tsk_no_nonce", "tstg_no_nonce", { status: "done", workflowState: "completed" });
    insertRun(store, {
      id: "run_no_nonce",
      task_id: "tsk_no_nonce",
      task_stage_id: "tstg_no_nonce",
      status: "delivered",
      paseo_agent_id: null,
      paseo_workspace_id: null,
      spawn_nonce: null,
    });

    seedTaskWithStage(store, "tsk_other_con", "tstg_other_con", { status: "done", workflowState: "completed" });
    ensureConnection(store, "con_2");
    insertRun(store, {
      id: "run_other_con",
      task_id: "tsk_other_con",
      task_stage_id: "tstg_other_con",
      status: "delivered",
      connection_id: "con_2",
      paseo_agent_id: null,
      paseo_workspace_id: null,
      spawn_nonce: "nonce_other_con",
    });

    expect(store.runs.listDeliveredRunsPendingBackfill("con_1").map((row) => row.id).sort())
      .toEqual(["run_miss_both", "run_miss_ws"]);

    const beforeEmpty = selectCount(store);
    expect(store.runs.listDeliveredRunsPendingBackfill("con_1", [])).toEqual([]);
    expect(store.runs.listDeliveredRunsPendingBackfill("con_1", ["", ""])).toEqual([]);
    expect(selectCount(store)).toBe(beforeEmpty);

    const manyNonces = Array.from({ length: 1_050 }, (_, idx) => `noise_${idx}`);
    manyNonces[0] = "nonce_miss_ws";
    manyNonces[750] = "nonce_miss_both";
    manyNonces[1_049] = "nonce_miss_ws"; // duplicate should be deduplicated
    expect(store.runs.listDeliveredRunsPendingBackfill("con_1", manyNonces).map((row) => row.id).sort())
      .toEqual(["run_miss_both", "run_miss_ws"]);
  });

  it("returns only current unbound non-reuse starting runs and orders open runs by started_at DESC, id DESC", () => {
    const store = makeStore();
    ensureConnection(store, "con_1");

    // Current unbound starting run (should be returned)
    seedTaskWithStage(store, "tsk_s1", "tstg_s1", { workflowState: "running" });
    insertRun(store, {
      id: "run_s1",
      task_id: "tsk_s1",
      task_stage_id: "tstg_s1",
      status: "starting",
      paseo_agent_id: null,
      spawn_nonce: "nonce_s1",
      started_at: "2026-12-01T00:01:00.000Z",
    });
    store.tasks.updateTask("tsk_s1", { current_run_id: "run_s1", current_stage_id: "tstg_s1", updated_at: "2026-12-01T00:01:00.000Z" });

    // Non-current starting run (should be skipped)
    seedTaskWithStage(store, "tsk_s2", "tstg_s2", { workflowState: "running" });
    insertRun(store, {
      id: "run_s2_old",
      task_id: "tsk_s2",
      task_stage_id: "tstg_s2",
      status: "starting",
      paseo_agent_id: null,
      started_at: "2026-12-01T00:00:00.000Z",
    });
    insertRun(store, {
      id: "run_s2_cur",
      task_id: "tsk_s2",
      task_stage_id: "tstg_s2",
      attempt: 2,
      status: "running",
      paseo_agent_id: "agt_shared",
      started_at: "2026-12-01T00:02:00.000Z",
    });
    store.tasks.updateTask("tsk_s2", { current_run_id: "run_s2_cur", current_stage_id: "tstg_s2", updated_at: "2026-12-01T00:02:00.000Z" });

    // Reuse dispatch starting run (should be skipped)
    seedTaskWithStage(store, "tsk_s3", "tstg_s3", { workflowState: "running" });
    insertRun(store, {
      id: "run_s3_reuse",
      task_id: "tsk_s3",
      task_stage_id: "tstg_s3",
      status: "starting",
      paseo_agent_id: null,
      reuse_dispatch_json: JSON.stringify({ agentId: "agt_reused" }),
      started_at: "2026-12-01T00:03:00.000Z",
    });
    store.tasks.updateTask("tsk_s3", { current_run_id: "run_s3_reuse", current_stage_id: "tstg_s3", updated_at: "2026-12-01T00:03:00.000Z" });

    // Second open run sharing agt_shared with newer started_at (and tie-break id DESC)
    seedTaskWithStage(store, "tsk_s4", "tstg_s4", { workflowState: "running" });
    insertRun(store, {
      id: "run_s4_a",
      task_id: "tsk_s4",
      task_stage_id: "tstg_s4",
      status: "running",
      paseo_agent_id: "agt_shared",
      started_at: "2026-12-01T00:04:00.000Z",
    });
    store.tasks.updateTask("tsk_s4", { current_run_id: "run_s4_a", current_stage_id: "tstg_s4", updated_at: "2026-12-01T00:04:00.000Z" });

    seedTaskWithStage(store, "tsk_s5", "tstg_s5", { workflowState: "running" });
    insertRun(store, {
      id: "run_s5_b",
      task_id: "tsk_s5",
      task_stage_id: "tstg_s5",
      status: "running",
      paseo_agent_id: "agt_shared",
      started_at: "2026-12-01T00:04:00.000Z",
    });
    store.tasks.updateTask("tsk_s5", { current_run_id: "run_s5_b", current_stage_id: "tstg_s5", updated_at: "2026-12-01T00:04:00.000Z" });

    expect(store.runs.listUnboundStartingRunsForConnection("con_1").map((row) => row.id)).toEqual(["run_s1"]);
    const openRuns = store.runs.listOpenCurrentRunsForConnection("con_1");
    expect(openRuns.map((row) => row.id)).toEqual(["run_s5_b", "run_s4_a", "run_s3_reuse", "run_s2_cur", "run_s1"]);
    expect(store.runs.currentRunForAgent("con_1", "agt_shared")?.id).toBe(
      openRuns.find((row) => row.paseo_agent_id === "agt_shared")?.id,
    );
  });

  it("claimDirectoryStarts skips DB reads on empty directory, skips launching starting runs, and keeps first spawn_nonce match", () => {
    const store = makeStore();
    ensureConnection(store, "con_1");
    seedTaskWithStage(store, "tsk_s_launch", "tstg_s_launch", { status: "in_progress", workflowState: "running" });
    insertRun(store, {
      id: "run_s_launch",
      task_id: "tsk_s_launch",
      task_stage_id: "tstg_s_launch",
      status: "starting",
      paseo_agent_id: null,
      spawn_nonce: "nonce_launching",
    });
    store.tasks.updateTask("tsk_s_launch", { current_run_id: "run_s_launch", current_stage_id: "tstg_s_launch", updated_at: "2026-12-01T00:00:00.000Z" });
    seedTaskWithStage(store, "tsk_d1", "tstg_d1", { status: "in_progress", workflowState: "running" });
    insertRun(store, {
      id: "run_d1",
      task_id: "tsk_d1",
      task_stage_id: "tstg_d1",
      status: "delivered",
      paseo_agent_id: null,
      paseo_workspace_id: null,
      spawn_nonce: "nonce_dup",
    });

    const adopted: string[] = [];
    const backfilled: Array<{ runId: string; agentId: string }> = [];
    const flow = new CreationRecoveryFlow({
      store,
      bridge: {} as never,
      observations: {} as never,
      directoryRetryMs: 100,
      missingStartRetries: 1,
      host: {
        isLaunching: (runId: string) => runId === "run_s_launch",
        bindStartedAgent: (run: StageRunRow, agentId: string) => {
          adopted.push(`${run.id}:${agentId}`);
          return true;
        },
        backfillDeliveredSpawn: (expected: StageRunRow, found: NormalizedAgent) => {
          backfilled.push({ runId: expected.id, agentId: found.id });
          return true;
        },
      } as never,
    });

    const beforeEmpty = selectCount(store);
    flow.claimDirectoryStarts("con_1", []);
    expect(selectCount(store)).toBe(beforeEmpty);

    const launching = sampleAgent({ id: "agt_launching", labels: { "folio.spawn_nonce": "nonce_launching" } });
    const first = sampleAgent({ id: "agt_first", labels: { "folio.spawn_nonce": "nonce_dup" } });
    const second = sampleAgent({ id: "agt_second", labels: { "folio.spawn_nonce": "nonce_dup" } });
    flow.claimDirectoryStarts("con_1", [launching, first, second]);
    expect(backfilled).toEqual([{ runId: "run_d1", agentId: "agt_first" }]);
    expect(adopted).toEqual([]);
  });

  it("listStageTimeoutCandidates still returns only eligible overdue running agent runs", () => {
    const store = makeStore();
    ensureConnection(store, "con_1");
    const addCandidate = (id: string, opts: {
      timeoutSeconds: number | null;
      startedAt: string;
      status?: StageRunRow["status"];
      workflowState?: "running" | "blocked";
      escalatedAt?: string | null;
      snoozedUntil?: string | null;
      unreachableAt?: string | null;
      autoRejectParked?: number;
      current?: boolean;
    }) => {
      seedTaskWithStage(store, `tsk_${id}`, `tstg_${id}`, {
        timeoutSeconds: opts.timeoutSeconds,
        workflowState: opts.workflowState ?? "running",
      });
      insertRun(store, {
        id: `run_${id}`,
        task_id: `tsk_${id}`,
        task_stage_id: `tstg_${id}`,
        status: opts.status ?? "running",
        started_at: opts.startedAt,
        timeout_escalated_at: opts.escalatedAt ?? null,
        timeout_snoozed_until: opts.snoozedUntil ?? null,
        paseo_unreachable_at: opts.unreachableAt ?? null,
        auto_reject_parked: opts.autoRejectParked ?? 0,
      });
      if (opts.current !== false) {
        store.tasks.updateTask(`tsk_${id}`, { current_run_id: `run_${id}`, current_stage_id: `tstg_${id}`, updated_at: opts.startedAt });
      }
    };

    addCandidate("due", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z" });
    addCandidate("not_due", { timeoutSeconds: 600, startedAt: "2026-12-01T00:00:00.000Z" });
    addCandidate("escalated", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z", escalatedAt: "2026-12-01T00:02:00.000Z" });
    addCandidate("snoozed", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z", snoozedUntil: "2026-12-01T00:10:00.000Z" });
    addCandidate("unreachable", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z", unreachableAt: "2026-12-01T00:01:30.000Z" });
    addCandidate("parked", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z", autoRejectParked: 1 });
    addCandidate("stale", { timeoutSeconds: 60, startedAt: "2026-12-01T00:00:00.000Z", current: false });

    expect(store.runs.listStageTimeoutCandidates("2026-12-01T00:05:00.000Z").map((row) => row.id))
      .toEqual(["run_due"]);
  });
});

describe("onAgents directory sync query scaling and behavior", () => {
  async function openDesk(): Promise<{ desk: OpenedFolio; session: FakeSession; connectionId: string }> {
    const root = await mkdtemp(path.join(tmpdir(), "folio-onagents-scale-"));
    const session = new FakeSession();
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: path.join(root, "desk") },
      { opener: () => session, waitTimeoutMs: 30, observationFlushMs: 500 },
    );
    opened.push({ root, close: () => desk.close() });
    const connectionId = catalogConnectionFor(desk.store);
    await desk.bridge.watch(connectionId);
    return { desk, session, connectionId };
  }

  function pushDirectory(session: FakeSession, agents: NormalizedAgent[]): void {
    session.agents = agents;
    session.emitAgents();
  }

  it("keeps SELECT count O(1) regardless of historical delivered rows and unrelated directory agents", async () => {
    const { desk, session, connectionId } = await openDesk();
    const conn = desk.store.connections.getConnection(connectionId)!;

    // One active running task on this connection
    seedTaskWithStage(desk.store, "tsk_live", "tstg_live", { workflowState: "running" });
    insertRun(desk.store, {
      id: "run_live",
      task_id: "tsk_live",
      task_stage_id: "tstg_live",
      status: "running",
      connection_id: connectionId,
      paseo_agent_id: "agt_live",
      paseo_workspace_id: "ws_live",
      paseo_endpoint_generation: conn.endpoint_generation,
      started_at: "2026-12-01T00:00:00.000Z",
    });
    desk.store.tasks.updateTask("tsk_live", { current_run_id: "run_live", current_stage_id: "tstg_live", updated_at: "2026-12-01T00:00:00.000Z" });

    seedHistory(desk.store, 20, connectionId);
    const smallAgents = [
      sampleAgent({ id: "agt_live", workspaceId: "ws_live", status: "running", updatedAt: "2026-12-01T00:01:00.000Z" }),
      ...Array.from({ length: 5 }, (_, i) => sampleAgent({ id: `agt_noise_${i}`, status: "idle" })),
    ];
    // Warm up observation snapshot so second push exercises onAgents without diff writes.
    pushDirectory(session, smallAgents);
    const smallBefore = selectCount(desk.store);
    pushDirectory(session, smallAgents);
    const smallDelta = selectCount(desk.store) - smallBefore;

    seedHistory(desk.store, 200, connectionId, 20);
    const largeAgents = [
      sampleAgent({ id: "agt_live", workspaceId: "ws_live", status: "running", updatedAt: "2026-12-01T00:01:00.000Z" }),
      ...Array.from({ length: 55 }, (_, i) => sampleAgent({ id: `agt_noise_${i}`, status: "idle" })),
    ];
    pushDirectory(session, largeAgents);
    const largeBefore = selectCount(desk.store);
    pushDirectory(session, largeAgents);
    const largeDelta = selectCount(desk.store) - largeBefore;

    expect(smallDelta).toBeLessThanOrEqual(15);
    expect(largeDelta).toBe(smallDelta);
  });

  it("backfills delivered metadata, captures usage, and requests live check when active agent disappears", async () => {
    const { desk, session, connectionId } = await openDesk();
    const conn = desk.store.connections.getConnection(connectionId)!;

    // Delivered run missing workspace id
    seedTaskWithStage(desk.store, "tsk_bf_ws", "tstg_bf_ws", { status: "in_progress", workflowState: "running" });
    insertRun(desk.store, {
      id: "run_bf_ws",
      task_id: "tsk_bf_ws",
      task_stage_id: "tstg_bf_ws",
      status: "delivered",
      connection_id: connectionId,
      paseo_agent_id: "agt_bf_ws",
      paseo_workspace_id: null,
      paseo_endpoint_generation: conn.endpoint_generation,
      spawn_nonce: "nonce_bf_ws",
    });

    // Delivered run missing both agent and workspace id
    seedTaskWithStage(desk.store, "tsk_bf_both", "tstg_bf_both", { status: "in_progress", workflowState: "running" });
    insertRun(desk.store, {
      id: "run_bf_both",
      task_id: "tsk_bf_both",
      task_stage_id: "tstg_bf_both",
      status: "delivered",
      connection_id: connectionId,
      paseo_agent_id: null,
      paseo_workspace_id: null,
      paseo_endpoint_generation: conn.endpoint_generation,
      spawn_nonce: "nonce_bf_both",
    });

    // Active running task for usage capture + disappearance live check
    seedTaskWithStage(desk.store, "tsk_active", "tstg_active", { workflowState: "running" });
    insertRun(desk.store, {
      id: "run_active",
      task_id: "tsk_active",
      task_stage_id: "tstg_active",
      status: "running",
      connection_id: connectionId,
      paseo_agent_id: "agt_active",
      paseo_workspace_id: "ws_active",
      paseo_endpoint_generation: conn.endpoint_generation,
      started_at: "2026-12-01T00:00:00.000Z",
    });
    desk.store.tasks.updateTask("tsk_active", { current_run_id: "run_active", current_stage_id: "tstg_active", updated_at: "2026-12-01T00:00:00.000Z" });

    pushDirectory(session, [
      sampleAgent({
        id: "agt_bf_ws",
        workspaceId: "ws_backfilled_1",
        labels: { "folio.spawn_nonce": "nonce_bf_ws" },
      }),
      sampleAgent({
        id: "agt_bf_both",
        workspaceId: "ws_backfilled_2",
        labels: { "folio.spawn_nonce": "nonce_bf_both" },
      }),
      sampleAgent({
        id: "agt_active",
        workspaceId: "ws_active",
        status: "running",
        updatedAt: "2026-12-01T00:05:00.000Z",
        lastUsage: {
          inputTokens: 120,
          cachedInputTokens: 20,
          outputTokens: 30,
          totalCostUsd: 0.01,
          contextWindowUsedTokens: null,
          contextWindowMaxTokens: null,
        },
      }),
    ]);

    expect(desk.store.runs.getStageRun("run_bf_ws")?.paseo_workspace_id).toBe("ws_backfilled_1");
    expect(desk.store.runs.getStageRun("run_bf_both")?.paseo_agent_id).toBe("agt_bf_both");
    expect(desk.store.runs.getStageRun("run_bf_both")?.paseo_workspace_id).toBe("ws_backfilled_2");
    const usageHistory = JSON.parse(desk.store.runs.getStageRun("run_active")?.usage_json ?? "null") as {
      usage_segments?: Array<{ latest?: { inputTokens?: number } }>;
    } | null;
    expect(usageHistory?.usage_segments?.[0]?.latest?.inputTokens).toBe(120);

    let refreshBefore = session.refreshCalls;
    pushDirectory(session, [sampleAgent({ id: "agt_active", workspaceId: "ws_active", status: "closed" })]);
    await vi.waitFor(() => {
      expect(session.refreshCalls).toBeGreaterThan(refreshBefore);
    });

    refreshBefore = session.refreshCalls;
    pushDirectory(session, [sampleAgent({ id: "agt_active", workspaceId: "ws_active", archivedAt: "2026-12-01T00:06:00.000Z" })]);
    await vi.waitFor(() => {
      expect(session.refreshCalls).toBeGreaterThan(refreshBefore);
    });

    refreshBefore = session.refreshCalls;
    pushDirectory(session, []);
    await vi.waitFor(() => {
      expect(session.refreshCalls).toBeGreaterThan(refreshBefore);
    });
  });
});
