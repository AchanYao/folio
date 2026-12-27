import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import type { StageRunRow } from "../server/store/stage-runs.js";
import { authed, catalogConnectionFor, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const tempDirs: string[] = [];
const openStores: FolioStore[] = [];
const openedFolios: OpenedFolio[] = [];

function createTempDir(prefix = "folio-stage-diff-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openedFolios.length > 0) {
    await openedFolios.pop()!.close();
  }
  while (openStores.length > 0) {
    openStores.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

type CapturedStageRunUpdate = {
  sql: string;
  columns: string[];
  params: unknown[];
};

function parseUpdateColumns(sql: string): string[] {
  const match = sql.match(/UPDATE\s+stage_runs\s+SET\s+([\s\S]+?)\s+WHERE\s+id\s*=\s*\?/i);
  if (!match) return [];
  return match[1]!
    .split(",")
    .map((part) => part.trim().split(/\s*=\s*/)[0]!.trim())
    .filter(Boolean);
}

function spyStageRunUpdates(store: FolioStore) {
  const updates: CapturedStageRunUpdate[] = [];
  const taskChangeEvents: string[][] = [];
  const origPrepare = store.db.prepare.bind(store.db);

  store.db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (!/^\s*UPDATE\s+stage_runs\b/i.test(sql)) return stmt;
    return new Proxy(stmt, {
      get(target, prop) {
        if (prop === "run") {
          return (...params: unknown[]) => {
            updates.push({ sql, columns: parseUpdateColumns(sql), params });
            return target.run(...params);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as typeof store.db.prepare;

  const unsubscribe = store.onTaskChange((taskIds) => {
    taskChangeEvents.push([...taskIds]);
  });

  return {
    updates,
    taskChangeEvents,
    reset() {
      updates.length = 0;
      taskChangeEvents.length = 0;
    },
    unsubscribe,
  };
}

function createFileStore(): FolioStore {
  const dbFile = path.join(createTempDir(), "desk.sqlite");
  const store = new FolioStore(dbFile);
  openStores.push(store);
  store.tasks.ensureDefaultProject();
  return store;
}

function seedRun(
  store: FolioStore,
  opts: {
    taskId?: string;
    stageId?: string;
    runId?: string;
    status?: StageRunRow["status"];
    overrides?: Partial<StageRunRow>;
  } = {},
): { taskId: string; stageId: string; runId: string; now: string } {
  const now = "2026-12-27T16:00:00.000Z";
  const taskId = opts.taskId ?? "tsk_diff_1";
  const stageId = opts.stageId ?? "tstg_diff_1";
  const runId = opts.runId ?? "run_diff_1";
  const status = opts.status ?? "running";

  store.transaction(() => {
    store.tasks.insertTask(buildTaskRow({
      id: taskId,
      project_id: DEFAULT_PROJECT_ID,
      title: `Task ${taskId}`,
      owner_name: "Owner",
      reviewer_name: "Reviewer",
      status: "in_progress",
      workflow_state: "running",
      current_stage_id: stageId,
      current_run_id: runId,
      created_at: now,
      updated_at: now,
    }));
    store.db.prepare(`INSERT INTO task_stages(id, task_id, position, name, kind, created_at, updated_at)
      VALUES (?, ?, 0, 'Develop', 'agent', ?, ?)`).run(stageId, taskId, now, now);
    store.runs.insertStageRun({
      id: runId,
      task_id: taskId,
      task_stage_id: stageId,
      attempt: 1,
      kind: "agent",
      status,
      connection_id: "conn_1",
      paseo_agent_id: "agt_1",
      paseo_agent_title: "Agent 1",
      paseo_workspace_id: "ws_1",
      paseo_endpoint_generation: 1,
      provider: "codex/gpt-5",
      candidate_index: 1,
      fallback_history_json: "[]",
      spawn_nonce: "nonce_1",
      unreconciled_nonce: status === "starting" ? "nonce_1" : null,
      pending_switch_json: null,
      rejection_json: null,
      cwd: "/tmp/repo",
      wake_at: null,
      delivery_summary: null,
      delivered_by: null,
      last_message: "hello world",
      error: "minor warning",
      started_at: now,
      active_running_since: now,
      finished_at: null,
      updated_at: now,
      auto_reject_parked: 0,
      role_id: "role_1",
      role_name: "Engineer",
      role_version: 2,
      role_prompt_hash: "hash_role",
      role_prompt_delivery: "native",
    });
    if (opts.overrides) {
      const entries = Object.entries(opts.overrides);
      if (entries.length > 0) {
        const setSql = entries.map(([col]) => `${col} = ?`).join(", ");
        store.db.prepare(`UPDATE stage_runs SET ${setSql} WHERE id = ?`).run(...entries.map(([, val]) => val), runId);
      }
    }
  });

  return { taskId, stageId, runId, now };
}

describe("StageRunsStore.updateStageRun incremental diff writes", () => {
  it("skips SQL UPDATE and task-change notification when nothing changed (duplicate input)", () => {
    const store = createFileStore();
    const { runId, now } = seedRun(store, {
      overrides: {
        usage_json: '{"usage_segments":[]}',
        shared_prompt_id: "sp_1",
        shared_prompt_name: "Shared",
        shared_prompt_version: 3,
      },
    });
    const spy = spyStageRunUpdates(store);
    const before = store.runs.getStageRun(runId)!;

    store.runs.updateStageRun(runId, {
      status: before.status,
      last_message: before.last_message,
      usage_json: before.usage_json,
      updated_at: now,
    });

    expect(spy.updates).toHaveLength(0);
    expect(spy.taskChangeEvents).toHaveLength(0);
    expect(store.runs.getStageRun(runId)).toEqual(before);
  });

  it("writes only updated_at when only timestamp changes, and only usage_json when timestamp stays the same", () => {
    const store = createFileStore();
    const { taskId, runId } = seedRun(store, {
      overrides: {
        usage_json: '{"usage_segments":[{"segmentSeq":0}]}',
      },
    });
    const spy = spyStageRunUpdates(store);
    const before = store.runs.getStageRun(runId)!;

    // 1. Only updated_at changes
    const later = "2026-12-27T16:01:00.000Z";
    store.runs.updateStageRun(runId, { updated_at: later });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["updated_at"]);
    expect(spy.updates[0]!.params).toEqual([later, runId]);
    expect(spy.taskChangeEvents).toEqual([[taskId]]);
    const afterTime = store.runs.getStageRun(runId)!;
    expect(afterTime).toEqual({ ...before, updated_at: later });

    // 2. Same updated_at, only usage_json changes
    spy.reset();
    const nextUsage = '{"usage_segments":[{"segmentSeq":0,"latest":{"inputTokens":42}}]}';
    store.runs.updateStageRun(runId, { usage_json: nextUsage, updated_at: later });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["usage_json"]);
    expect(spy.updates[0]!.params).toEqual([nextUsage, runId]);
    expect(spy.taskChangeEvents).toEqual([[taskId]]);
    const afterUsage = store.runs.getStageRun(runId)!;
    expect(afterUsage).toEqual({ ...afterTime, usage_json: nextUsage });
  });

  it("handles explicit null, legal 0, empty string, undefined passthrough, and rejects extra non-writable keys", () => {
    const store = createFileStore();
    const { taskId, runId, now } = seedRun(store, {
      overrides: {
        create_retry_count: 2,
        workspace_created_by_folio: 1,
        workspace_restore_suggested: 1,
        timeout_escalation_count: 3,
        timeout_source: "stage",
        timeout_effective_seconds: 600,
        shared_prompt_id: "sp_1",
        shared_prompt_name: "Shared",
        shared_prompt_version: 2,
        pending_stage_prompt: "keep-pending-prompt",
      },
    });
    const spy = spyStageRunUpdates(store);

    // Clear nullable columns to null, reset numeric columns to legal 0, set empty string, pass undefined, and inject disallowed keys
    const runtimePatch = {
      last_message: "",
      error: null,
      candidate_index: 0,
      create_retry_count: 0,
      paseo_endpoint_generation: 0,
      workspace_created_by_folio: 0,
      workspace_restore_suggested: 0,
      timeout_escalation_count: 0,
      timeout_source: null,
      timeout_effective_seconds: null,
      shared_prompt_id: null,
      shared_prompt_name: null,
      shared_prompt_version: null,
      provider: undefined,
      updated_at: now,
      // Runtime-injected disallowed keys must never touch SQL or protected columns:
      external_session: 1,
      pending_stage_prompt: "hijacked",
      task_id: "tsk_other",
      "status = 'error', id": "bad",
    } as unknown as Parameters<typeof store.runs.updateStageRun>[1];

    store.runs.updateStageRun(runId, runtimePatch);

    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual([
      "candidate_index",
      "create_retry_count",
      "paseo_endpoint_generation",
      "last_message",
      "error",
      "workspace_created_by_folio",
      "workspace_restore_suggested",
      "timeout_escalation_count",
      "timeout_source",
      "timeout_effective_seconds",
      "shared_prompt_id",
      "shared_prompt_name",
      "shared_prompt_version",
    ]);
    expect(spy.taskChangeEvents).toEqual([[taskId]]);

    const after = store.runs.getStageRun(runId)!;
    expect(after.last_message).toBe("");
    expect(after.error).toBeNull();
    expect(after.candidate_index).toBe(0);
    expect(after.create_retry_count).toBe(0);
    expect(after.paseo_endpoint_generation).toBe(0);
    expect(after.workspace_created_by_folio).toBe(0);
    expect(after.workspace_restore_suggested).toBe(0);
    expect(after.timeout_escalation_count).toBe(0);
    expect(after.timeout_source).toBeNull();
    expect(after.timeout_effective_seconds).toBeNull();
    expect(after.shared_prompt_id).toBeNull();
    expect(after.shared_prompt_name).toBeNull();
    expect(after.shared_prompt_version).toBeNull();
    // Preserved unpassed/undefined & protected columns:
    expect(after.provider).toBe("codex/gpt-5");
    expect(after.external_session).toBe(0);
    expect(after.pending_stage_prompt).toBe("keep-pending-prompt");
    expect(after.task_id).toBe(taskId);

    // Explicit null on paseo_endpoint_generation (from 0 -> null) must not be dropped
    spy.reset();
    store.runs.updateStageRun(runId, { paseo_endpoint_generation: null, updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["paseo_endpoint_generation"]);
    expect(store.runs.getStageRun(runId)!.paseo_endpoint_generation).toBeNull();
  });

  it("resets agent-bound counters and collection bit on agent replacement, while preserving them when agent stays the same", () => {
    const store = createFileStore();
    const { taskId, runId, now } = seedRun(store, {
      status: "awaiting_delivery",
      overrides: {
        paseo_agent_id: "agt_old",
        paseo_runtime_collected: 1,
        interrupted_resume_count: 2,
        interrupted_resume_snapshot_at: "2026-12-27T15:55:00.000Z",
        runtime_interrupted_json: '{"reason":"unsafe_tool"}',
        shared_prompt_id: "sp_keep",
        shared_prompt_name: "Keep Prompt",
        shared_prompt_version: 4,
      },
    });
    const spy = spyStageRunUpdates(store);

    // Same agent ID: preserves paseo_runtime_collected and interrupted_resume_count
    store.runs.updateStageRun(runId, {
      paseo_agent_id: "agt_old",
      last_message: "same-agent-msg",
      updated_at: now,
    });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["last_message"]);
    let row = store.runs.getStageRun(runId)!;
    expect(row.paseo_runtime_collected).toBe(1);
    expect(row.interrupted_resume_count).toBe(2);
    expect(row.runtime_interrupted_json).toBe('{"reason":"unsafe_tool"}');

    // Agent replaced: resets interrupted_resume_*, runtime_interrupted_json, and forces paseo_runtime_collected = 0 even if patch passes 1
    spy.reset();
    store.runs.updateStageRun(runId, {
      paseo_agent_id: "agt_new",
      paseo_runtime_collected: 1,
      updated_at: now,
    });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual([
      "paseo_agent_id",
      "runtime_interrupted_json",
      "interrupted_resume_count",
      "interrupted_resume_snapshot_at",
      "paseo_runtime_collected",
    ]);
    expect(spy.taskChangeEvents).toEqual([[taskId]]);
    row = store.runs.getStageRun(runId)!;
    expect(row.paseo_agent_id).toBe("agt_new");
    expect(row.interrupted_resume_count).toBe(0);
    expect(row.interrupted_resume_snapshot_at).toBeNull();
    expect(row.runtime_interrupted_json).toBeNull();
    expect(row.paseo_runtime_collected).toBe(0);
    expect(row.shared_prompt_id).toBe("sp_keep");
    expect(row.shared_prompt_name).toBe("Keep Prompt");
    expect(row.shared_prompt_version).toBe(4);
  });

  it("enforces all derived status/parking link rules and writes only changed + derived-cleared columns", () => {
    const store = createFileStore();
    const { runId, now } = seedRun(store, {
      status: "starting",
      overrides: {
        spawn_nonce: "nonce_1",
        unreconciled_nonce: "nonce_1",
        reuse_dispatch_json: '{"agentId":"agt_1"}',
        paseo_unreachable_at: "2026-12-27T15:50:00.000Z",
        paseo_unreachable_reason: "offline",
        outage_delivery_blocked_at: "2026-12-27T15:51:00.000Z",
        runtime_interrupted_json: '{"reason":"interrupted"}',
        timeout_escalated_at: "2026-12-27T15:52:00.000Z",
        timeout_snoozed_until: "2026-12-27T16:30:00.000Z",
        resource_resume_json: '{"phase":"queued"}',
      },
    });
    const spy = spyStageRunUpdates(store);

    // 1. Staying starting with mismatched spawn_nonce clears unreconciled_nonce, and non-running clears timeout_escalated_at
    store.runs.updateStageRun(runId, { spawn_nonce: "nonce_2", updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["spawn_nonce", "unreconciled_nonce", "timeout_escalated_at"]);
    let row = store.runs.getStageRun(runId)!;
    expect(row.unreconciled_nonce).toBeNull();
    expect(row.timeout_escalated_at).toBeNull();
    expect(row.reuse_dispatch_json).toBe('{"agentId":"agt_1"}');

    // 2. starting -> running clears reuse_dispatch_json & runtime_interrupted_json, keeps paseo_unreachable_* & timeout_snoozed_until & resource_resume_json
    spy.reset();
    store.runs.updateStageRun(runId, { status: "running", updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["status", "reuse_dispatch_json", "runtime_interrupted_json"]);
    row = store.runs.getStageRun(runId)!;
    expect(row.reuse_dispatch_json).toBeNull();
    expect(row.runtime_interrupted_json).toBeNull();
    expect(row.paseo_unreachable_at).toBe("2026-12-27T15:50:00.000Z");
    expect(row.timeout_snoozed_until).toBe("2026-12-27T16:30:00.000Z");
    expect(row.resource_resume_json).toBe('{"phase":"queued"}');

    // 3. running -> awaiting_delivery clears paseo_unreachable_*, timeout_snoozed_until; keeps resource_resume_json & outage_delivery_blocked_at
    spy.reset();
    store.runs.updateStageRun(runId, { status: "awaiting_delivery", updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual([
      "status",
      "paseo_unreachable_at",
      "paseo_unreachable_reason",
      "timeout_snoozed_until",
    ]);
    row = store.runs.getStageRun(runId)!;
    expect(row.paseo_unreachable_at).toBeNull();
    expect(row.paseo_unreachable_reason).toBeNull();
    expect(row.timeout_snoozed_until).toBeNull();
    expect(row.resource_resume_json).toBe('{"phase":"queued"}');
    expect(row.outage_delivery_blocked_at).toBe("2026-12-27T15:51:00.000Z");

    // 4. awaiting_delivery -> delivered (terminal) clears outage_delivery_blocked_at & resource_resume_json
    spy.reset();
    store.runs.updateStageRun(runId, { status: "delivered", updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual([
      "status",
      "outage_delivery_blocked_at",
      "resource_resume_json",
    ]);
    row = store.runs.getStageRun(runId)!;
    expect(row.outage_delivery_blocked_at).toBeNull();
    expect(row.resource_resume_json).toBeNull();

    // 5. Dirty-row self-heal: stale derived value already in DB is cleaned even if patch matches updated_at
    store.db.prepare("UPDATE stage_runs SET reuse_dispatch_json = '{\"agentId\":\"stale\"}' WHERE id = ?").run(runId);
    spy.reset();
    store.runs.updateStageRun(runId, { updated_at: now });
    expect(spy.updates).toHaveLength(1);
    expect(spy.updates[0]!.columns).toEqual(["reuse_dispatch_json"]);
    expect(store.runs.getStageRun(runId)!.reuse_dispatch_json).toBeNull();
  });

  it("handles missing rows, nested transaction deduplication/order, no-op transactions, and rollbacks", () => {
    const store = createFileStore();
    const runA = seedRun(store, { taskId: "tsk_a", stageId: "tstg_a", runId: "run_a" });
    const runB = seedRun(store, { taskId: "tsk_b", stageId: "tstg_b", runId: "run_b" });
    const spy = spyStageRunUpdates(store);

    // Non-existent run ID: 0 updates, 0 notifications
    store.runs.updateStageRun("run_missing", { last_message: "ghost", updated_at: runA.now });
    expect(spy.updates).toHaveLength(0);
    expect(spy.taskChangeEvents).toHaveLength(0);

    // Transaction with ONLY no-op updates: 0 SQL updates, 0 notifications
    store.transaction(() => {
      store.runs.updateStageRun(runA.runId, { last_message: "hello world", updated_at: runA.now });
      store.runs.updateStageRun(runB.runId, { updated_at: runB.now });
    });
    expect(spy.updates).toHaveLength(0);
    expect(spy.taskChangeEvents).toHaveLength(0);

    // Nested transactions: deduplicated per task in order, flushed once on outermost commit
    store.transaction(() => {
      store.runs.updateStageRun(runA.runId, { last_message: "a-1", updated_at: runA.now });
      store.transaction(() => {
        store.runs.updateStageRun(runB.runId, { last_message: "b-1", updated_at: runB.now });
        store.runs.updateStageRun(runA.runId, { last_message: "a-2", updated_at: runA.now });
      });
      // Still inside outer tx: no notification yet
      expect(spy.taskChangeEvents).toHaveLength(0);
    });
    expect(spy.updates).toHaveLength(3);
    expect(spy.taskChangeEvents).toEqual([["tsk_a", "tsk_b"]]);
    expect(store.runs.getStageRun(runA.runId)!.last_message).toBe("a-2");
    expect(store.runs.getStageRun(runB.runId)!.last_message).toBe("b-1");

    // Rolled-back transaction: no notification, DB state preserved
    spy.reset();
    expect(() => {
      store.transaction(() => {
        store.runs.updateStageRun(runA.runId, { last_message: "should-rollback", updated_at: "2026-12-27T16:10:00.000Z" });
        throw new Error("boom");
      });
    }).toThrow("boom");
    expect(spy.taskChangeEvents).toHaveLength(0);
    expect(store.runs.getStageRun(runA.runId)!.last_message).toBe("a-2");
    expect(store.runs.getStageRun(runA.runId)!.updated_at).toBe(runA.now);
  });

  it("preserves interleaved partial updates and workflow lifecycle invariants (stale receipts, reject/re-enter, disconnect/recover, close)", async () => {
    const dir = createTempDir("folio-wf-diff-");
    const session = new FakeSession();
    session.holdWaits = true;
    const desk = openFolio(
      { DESK_DEMO: "0", DESK_DATA_DIR: dir, FOLIO_AGENT_BASE_URL: "http://folio.test" },
      { opener: () => session, waitTimeoutMs: 30, timerPollMs: 0 },
    );
    openedFolios.push(desk);
    const passphrase = fixturePassphrase(desk.store);
    const auth = await login(desk.app, passphrase);
    const req = (method: string, urlPath: string, body?: unknown) =>
      Promise.resolve(desk.app.request(`http://localhost${urlPath}`, authed(auth, {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      })));

    const connRes = await req("POST", "/api/connections", { name: "Local", url: "ws://127.0.0.1:6767/ws" });
    expect(connRes.status).toBe(201);
    const { connection } = await connRes.json() as { connection: { id: string } };
    expect((await req("POST", `/api/connections/${connection.id}/watch`, {})).status).toBe(200);

    const projRes = await req("POST", "/api/projects", {
      name: "Diff Project",
      defaultConnectionId: connection.id,
      defaultCwd: "/tmp/repo",
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json() as { project: { id: string } };

    const tplRes = await req("POST", "/api/templates", {
      name: "Diff Workflow",
      catalogConnectionId: catalogConnectionFor(desk.store),
      stages: [
        { name: "Stage 1", kind: "agent", position: 0, promptTemplate: "Do work", modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }], autoAdvance: true, isolateWorkspace: false },
        { name: "Stage 2", kind: "agent", position: 1, promptTemplate: "Review work", modelCandidates: [{ provider: "omp/viate/grok-4.7", modeId: null, thinkingOptionId: null }], autoAdvance: true, isolateWorkspace: false },
      ],
    });
    expect(tplRes.status).toBe(201);
    const { template } = await tplRes.json() as { template: { id: string } };

    const created = await req("POST", "/api/tasks", {
      projectId: project.id,
      title: "Lifecycle diff check",
      templateId: template.id,
    });
    expect(created.status).toBe(201);
    const { task: createdTask } = await created.json() as { task: { id: string } };
    const taskId = createdTask.id;

    expect((await req("POST", `/api/tasks/${taskId}/start`, {})).status).toBe(200);
    for (let i = 0; i < 40 && !desk.store.tasks.getTask(taskId)?.current_run_id; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 40 && desk.store.runs.getStageRun(desk.store.tasks.getTask(taskId)!.current_run_id!)?.status !== "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const spy = spyStageRunUpdates(desk.store);
    const task1 = desk.store.tasks.getTask(taskId)!;
    const run1Id = task1.current_run_id!;
    const run1 = desk.store.runs.getStageRun(run1Id)!;
    expect(run1.status).toBe("running");

    // 1. Interleaved partial updates (usage only -> message only -> duplicate no-op)
    spy.reset();
    const usageJson = JSON.stringify({
      usage_segments: [{
        paseoAgentId: run1.paseo_agent_id,
        endpoint: `${run1.connection_id}:${run1.paseo_endpoint_generation ?? 0}`,
        segmentSeq: 0,
        baseline: null,
        baselineIncomplete: false,
        latest: { inputTokens: 120, cachedInputTokens: 10, outputTokens: 40, totalCostUsd: 0.02, contextWindowUsedTokens: 500, contextWindowMaxTokens: 100000 },
        snapshotUpdatedAt: "2026-12-27T16:02:00.000Z",
        observedAt: "2026-12-27T16:02:00.000Z",
      }],
    });
    desk.store.runs.updateStageRun(run1Id, { usage_json: usageJson, updated_at: run1.updated_at });
    desk.store.runs.updateStageRun(run1Id, { last_message: "halfway done", updated_at: "2026-12-27T16:02:05.000Z" });
    desk.store.runs.updateStageRun(run1Id, { last_message: "halfway done", updated_at: "2026-12-27T16:02:05.000Z" });

    expect(spy.updates.map((u) => u.columns)).toEqual([["usage_json"], ["last_message", "updated_at"]]);
    expect(spy.taskChangeEvents).toEqual([[taskId], [taskId]]);
    const afterInterleaved = desk.store.runs.getStageRun(run1Id)!;
    expect(afterInterleaved.usage_json).toBe(usageJson);
    expect(afterInterleaved.last_message).toBe("halfway done");

    // 2. Disconnect & reconnect recovery
    session.state = { status: "disconnected", reason: "Transport closed (code 1006)" };
    await desk.bridge.pollOnce(connection.id);
    await new Promise((r) => setTimeout(r, 30));
    expect(desk.store.runs.getStageRun(run1Id)!.paseo_unreachable_at).toBeTruthy();
    session.state = { status: "connected" };
    await desk.bridge.pollOnce(connection.id);
    if (run1.paseo_agent_id) {
      session.agents = [sampleAgent({ id: run1.paseo_agent_id, status: "running", cwd: "/tmp/repo" })];
      session.emitAgents();
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(desk.store.runs.getStageRun(run1Id)!.status).toBe("running");
    expect(desk.store.runs.getStageRun(run1Id)!.paseo_unreachable_at).toBeNull();

    // 3. Deliver stage 1 -> advances to stage 2; stale receipt for stage 1 cannot regress stage 1
    const token1 = session.creates[0]?.options.env?.FOLIO_TOKEN ?? "";
    expect(token1).toBeTruthy();
    const deliverRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deliver_stage", arguments: { summary: "Stage 1 done" } } }),
    });
    expect(deliverRes.status).toBe(200);
    for (let i = 0; i < 40 && session.creates.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const task2 = desk.store.tasks.getTask(taskId)!;
    const run2Id = task2.current_run_id!;
    expect(run2Id).not.toBe(run1Id);
    expect(desk.store.runs.getStageRun(run1Id)!.status).toBe("delivered");

    // Emit stale wait receipt + idle snapshot for old stage 1 agent: must not regress stage 1, write to run1, or spawn duplicate run
    spy.reset();
    const createsBeforeStale = session.creates.length;
    session.releaseWait({ status: "idle", error: null, lastMessage: "stale receipt after delivery" });
    if (run1.paseo_agent_id) {
      session.agents = session.agents.map((agent) =>
        agent.id === run1.paseo_agent_id ? { ...agent, status: "idle" } : agent,
      );
      session.emitAgents();
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(desk.store.runs.getStageRun(run1Id)!.status).toBe("delivered");
    expect(session.creates.length).toBe(createsBeforeStale);
    expect(spy.updates.filter((u) => u.params.at(-1) === run1Id)).toHaveLength(0);

    // 4. Reject stage 2 back to stage 1 -> re-enters stage 1 cleanly
    const token2 = session.creates[1]?.options.env?.FOLIO_TOKEN ?? "";
    expect(token2).toBeTruthy();
    const rejectRes = await desk.app.request("http://localhost/api/agent/v1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "reject_stage", arguments: { targetStageId: task1.current_stage_id, reason: "Rework needed" } } }),
    });
    expect(rejectRes.status).toBe(200);
    for (let i = 0; i < 40 && desk.store.tasks.getTask(taskId)!.current_stage_id !== task1.current_stage_id; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const task3 = desk.store.tasks.getTask(taskId)!;
    expect(task3.current_stage_id).toBe(task1.current_stage_id);
    expect(desk.store.runs.getStageRun(run2Id)!.status).toBe("rejected");
    expect(desk.store.runs.getStageRun(task3.current_run_id!)!.attempt).toBe(2);

    // 5. Close task cleanly
    const closeRes = await req("POST", `/api/tasks/${taskId}/close`, {
      reason: "Done testing",
      expectedRunId: task3.current_run_id,
    });
    expect(closeRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(desk.store.tasks.getTask(taskId)!.status).toBe("closed");
    expect(desk.store.runs.getStageRun(task3.current_run_id!)!.status).toBe("canceled");
  });
});
