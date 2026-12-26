import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ATTENTION_RULE, DEFAULT_SOURCE_RULE } from "@shared/paseo-workspace-labels.js";
import { newId } from "../server/crypto.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { FolioStore } from "../server/store/index.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];

afterEach(async () => {
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function bootDynamic(options: { session?: FakeSession } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-ws-dynamic-"));
  const dataDir = path.join(root, "desk");
  const session = options.session ?? new FakeSession();
  if (options.session === undefined) {
    session.workspaceLabelsSupported = true;
    session.holdWaits = true;
  }
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    { opener: () => session, waitTimeoutMs: 50, workspaceLabelSyncDebounceMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  opened.push({ root, close: () => desk.close() });
  return { ...desk, root, passphrase, session };
}

async function addLiveConnection(desk: OpenedFolio, id = "con_dyn"): Promise<string> {
  const now = "2026-12-23T07:00:00.000Z";
  desk.store.connections.insertConnection({
    id,
    name: "宿主机动态",
    url: "ws://127.0.0.1:19991/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 1,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: "srv_dyn",
    endpoint_generation: 0,
    created_at: now,
    updated_at: now,
  });
  await desk.bridge.watch(id);
  return id;
}

function seedTask(
  desk: OpenedFolio,
  input: {
    status?: "backlog" | "in_progress" | "awaiting_review" | "blocked" | "done";
    workflowState?: "idle" | "running" | "waiting_dependencies" | "waiting_human" | "waiting_timer" | "awaiting_delivery" | "blocked" | "completed" | "failed";
    priority?: "urgent" | "high" | "medium" | "low" | "none";
    taskTypeId?: string | null;
  } = {},
) {
  const now = "2026-12-23T07:00:00.000Z";
  const projectId = desk.store.tasks.listProjects()[0]?.id ?? "prj_default";
  const taskId = newId("tsk");
  desk.store.tasks.insertTask({
    id: taskId,
    project_id: projectId,
    title: "动态标签测试",
    description: "",
    status: input.status ?? "in_progress",
    priority: input.priority ?? "none",
    task_type_id: input.taskTypeId ?? null,
    owner_type: "human",
    owner_name: "User",
    owner_agent_key: null,
    reviewer_name: "",
    next_action: "",
    acceptance_criteria: "",
    template_id: null,
    current_stage_id: null,
    workflow_state: input.workflowState ?? "running",
    external_ref: null,
    external_url: "",
    external_source_id: null,
    external_namespace: null,
    max_rejects: 3,
    reject_limit_prompt: "",
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    completed_at: null,
    created_at: now,
    updated_at: now,
  });
  return { projectId, taskId };
}

function addRun(
  desk: OpenedFolio,
  input: {
    taskId: string;
    position: number;
    kind?: "agent" | "human_only" | "delay";
    connectionId?: string | null;
    workspaceId?: string | null;
    agentId?: string | null;
    status?: "starting" | "running" | "waiting_human" | "waiting_timer" | "awaiting_delivery" | "delivered" | "error";
    createdByFolio?: boolean;
    startedAt?: string;
    setCurrent?: boolean;
  },
) {
  const now = input.startedAt ?? `2026-12-23T07:0${input.position}:00.000Z`;
  const stageId = newId("tstg");
  const runId = newId("run");
  desk.store.db.prepare(
    `INSERT INTO task_stages(
       id, task_id, position, name, kind, connection_id, cwd, provider, delay_seconds, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, '/work/repo', 'claude/sonnet', ?, ?, ?, ?)`,
  ).run(
    stageId,
    input.taskId,
    input.position,
    `阶段 ${input.position}`,
    input.kind ?? "agent",
    input.connectionId ?? null,
    input.kind === "delay" ? 3600 : null,
    input.status === "delivered" ? "delivered" : "active",
    now,
    now,
  );
  desk.store.runs.insertStageRun({
    id: runId,
    task_id: input.taskId,
    task_stage_id: stageId,
    attempt: 1,
    kind: input.kind ?? "agent",
    status: input.status ?? "running",
    connection_id: input.connectionId ?? null,
    paseo_agent_id: input.agentId ?? null,
    paseo_agent_title: "Agent",
    paseo_workspace_id: input.workspaceId ?? null,
    paseo_endpoint_generation: 0,
    provider: "claude/sonnet",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    cwd: "/work/repo",
    wake_at: input.kind === "delay" ? "2026-12-24T07:00:00.000Z" : null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
  });
  if (input.createdByFolio) {
    desk.store.runs.updateStageRun(runId, { workspace_created_by_folio: 1, updated_at: now });
  }
  if (input.setCurrent !== false) {
    desk.store.tasks.updateTask(input.taskId, {
      current_stage_id: stageId,
      current_run_id: runId,
      updated_at: now,
    });
  }
  return { stageId, runId };
}

describe("Event-driven dynamic workspace label rules & migration", () => {
  it("mounts inbox_attention only on the responsible workspace, falls back on human_only, moves on switch, and respects same-cycle suppression", async () => {
    const desk = await bootDynamic();
    const connectionId = await addLiveConnection(desk);

    const { taskId } = seedTask(desk, { status: "in_progress", workflowState: "running" });
    const run1 = addRun(desk, {
      taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_stage1",
      agentId: "agt_s1",
      status: "running",
      createdByFolio: true,
      startedAt: "2026-12-23T07:01:00.000Z",
    });
    desk.session.agents = [
      sampleAgent({ id: "agt_s1", workspaceId: "ws_stage1", status: "running", labels: { "folio.task_id": taskId } }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage1")).toEqual(["Folio"]);

    // 1) Permission observation triggers inbox_reconcile -> noteTaskChange -> mounts "Needs you" on ws_stage1
    desk.session.agents = [
      sampleAgent({
        id: "agt_s1",
        workspaceId: "ws_stage1",
        status: "running",
        labels: { "folio.task_id": taskId },
        pendingPermissions: [{ id: "perm_1", name: "bash", kind: "exec", title: "Approve", description: null }],
      }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage1")).toEqual(["Folio", "Needs you"]);

    // Manual removal in same inbox cycle suppresses re-applying
    desk.session.workspaceLabels.set("ws_stage1", ["Folio"]);
    desk.workspaceLabelSync.reconcileTask(taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage1")).toEqual(["Folio"]);

    // Permission clears -> leaves inbox -> clears attention ledger row
    desk.session.agents = [
      sampleAgent({ id: "agt_s1", workspaceId: "ws_stage1", status: "running", labels: { "folio.task_id": taskId } }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_stage1", "attention")).toBeNull();

    // 2) Stage 2 creates a second workspace ws_stage2 and enters awaiting_delivery -> ONLY ws_stage2 gets "Needs you"
    desk.store.runs.updateStageRun(run1.runId, { status: "delivered", updated_at: "2026-12-23T07:02:00.000Z" });
    const run2 = addRun(desk, {
      taskId,
      position: 1,
      connectionId,
      workspaceId: "ws_stage2",
      agentId: "agt_s2",
      status: "awaiting_delivery",
      createdByFolio: true,
      startedAt: "2026-12-23T07:03:00.000Z",
    });
    desk.store.tasks.updateTask(taskId, { workflow_state: "awaiting_delivery", updated_at: "2026-12-23T07:03:00.000Z" });
    desk.store.reconcileInbox([taskId]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage1")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_stage2")).toEqual(["Folio", "Needs you"]);

    // 3) Stage 3 is human_only (no workspace) waiting_human -> falls back to latest exclusive agent workspace ws_stage2
    desk.store.runs.updateStageRun(run2.runId, { status: "delivered", updated_at: "2026-12-23T07:04:00.000Z" });
    addRun(desk, {
      taskId,
      position: 2,
      kind: "human_only",
      status: "waiting_human",
      startedAt: "2026-12-23T07:05:00.000Z",
    });
    desk.store.tasks.updateTask(taskId, { status: "awaiting_review", workflow_state: "waiting_human", updated_at: "2026-12-23T07:05:00.000Z" });
    desk.store.reconcileInbox([taskId]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage1")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_stage2")).toEqual(["Folio", "Needs you"]);

    // 4) Stage 4 creates ws_stage4 and enters awaiting_delivery -> moves "Needs you" off ws_stage2 onto ws_stage4
    addRun(desk, {
      taskId,
      position: 3,
      connectionId,
      workspaceId: "ws_stage4",
      agentId: "agt_s4",
      status: "awaiting_delivery",
      createdByFolio: true,
      startedAt: "2026-12-23T07:06:00.000Z",
    });
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: "2026-12-23T07:06:00.000Z" });
    desk.store.reconcileInbox([taskId]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_stage2")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_stage4")).toEqual(["Folio", "Needs you"]);
  });

  it("syncs task_type, priority, and workflow_state rules, cleans up orphan slots on rule delete, and transfers names without flicker", async () => {
    const desk = await bootDynamic();
    const connectionId = await addLiveConnection(desk);
    const auth = await login(desk.app, desk.passphrase);
    const patch = (body: Record<string, unknown>) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method: "PATCH",
        body: JSON.stringify(body),
      }));

    // Configure custom rules for task_type (tt_bug), priority (urgent), workflow_state (waiting_timer)
    const save1 = await patch({
      enabled: true,
      rules: [
        DEFAULT_SOURCE_RULE,
        DEFAULT_ATTENTION_RULE,
        { id: "wlr_bug", builtin: false, enabled: true, labelName: "Bug", labelColor: "red", trigger: { kind: "task_type", taskTypeId: "tt_bug" } },
        { id: "wlr_urgent", builtin: false, enabled: true, labelName: "Urgent", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
        { id: "wlr_timer", builtin: false, enabled: true, labelName: "Timed wait", labelColor: "violet", trigger: { kind: "workflow_state", workflowState: "waiting_timer" } },
      ],
      version: 0,
    });
    expect(save1.status).toBe(200);

    const { taskId } = seedTask(desk, { status: "in_progress", workflowState: "waiting_timer", priority: "urgent", taskTypeId: "tt_bug" });
    addRun(desk, { taskId, position: 0, connectionId, workspaceId: "ws_dyn", status: "waiting_timer", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_dyn", ["UserManual"]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_dyn")).toEqual(["UserManual", "Folio", "Bug", "Urgent", "Timed wait"]);

    // Change priority & workflow_state -> removes Urgent & Timed wait, keeps Folio + Bug + UserManual
    desk.store.tasks.updateTask(taskId, { priority: "low", workflow_state: "running", updated_at: "2026-12-23T07:10:00.000Z" });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_dyn")).toEqual(["UserManual", "Folio", "Bug"]);

    // Same-workspace label name swap: swap "Folio" <-> "Bug" across source and wlr_bug -> ZERO remote setWorkspaceLabel calls!
    desk.session.workspaceLabelCalls.length = 0;
    const swapRes = await patch({
      enabled: true,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Bug" },
        DEFAULT_ATTENTION_RULE,
        { id: "wlr_bug", builtin: false, enabled: true, labelName: "Folio", labelColor: "indigo", trigger: { kind: "task_type", taskTypeId: "tt_bug" } },
        { id: "wlr_urgent", builtin: false, enabled: true, labelName: "Urgent", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
      ],
      version: 1,
    });
    expect(swapRes.status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_dyn")).toEqual(["UserManual", "Folio", "Bug"]);
    expect(desk.session.workspaceLabelCalls.filter((c) => c.op === "set")).toEqual([]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_dyn", "source")).toMatchObject({ label_name: "Bug", mounted_by_folio: 1 });
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_dyn", "wlr_bug")).toMatchObject({ label_name: "Folio", mounted_by_folio: 1 });

    // Delete wlr_bug rule -> orphan slot retired, removes "Folio" (mounted by wlr_bug), preserves "Bug" (source) and "UserManual"
    const delRuleRes = await patch({
      enabled: true,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Bug" },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 2,
    });
    expect(delRuleRes.status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_dyn")).toEqual(["UserManual", "Bug"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_dyn", "wlr_bug")).toBeNull();
  });

  it("persists transferred label ownership before executing Phase 2 remote RPCs so partial failures never lose ownership", async () => {
    const desk = await bootDynamic();
    const connectionId = await addLiveConnection(desk, "con_transfer_fail");
    const auth = await login(desk.app, desk.passphrase);
    const patch = (body: Record<string, unknown>) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method: "PATCH",
        body: JSON.stringify(body),
      }));

    const save1 = await patch({
      enabled: true,
      rules: [
        DEFAULT_SOURCE_RULE,
        DEFAULT_ATTENTION_RULE,
        { id: "wlr_bug", builtin: false, enabled: true, labelName: "Bug", labelColor: "red", trigger: { kind: "task_type", taskTypeId: "tt_bug" } },
        { id: "wlr_urgent", builtin: false, enabled: true, labelName: "Urgent", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
      ],
      version: 0,
    });
    expect(save1.status).toBe(200);

    const { taskId } = seedTask(desk, { status: "in_progress", workflowState: "running", priority: "urgent", taskTypeId: "tt_bug" });
    addRun(desk, { taskId, position: 0, connectionId, workspaceId: "ws_fail_transfer", status: "running", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_fail_transfer", []);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_fail_transfer")).toEqual(["Folio", "Bug", "Urgent"]);

    // Rename wlr_bug -> "NewLabel" (precedes wlr_urgent in plans, needs remote mount RPC) and transfer "Bug" -> wlr_urgent.
    // Inject a one-shot RPC failure when mounting "NewLabel".
    const origSet = desk.bridge.setWorkspaceLabel.bind(desk.bridge);
    let failedOnce = false;
    const spy = vi.spyOn(desk.bridge, "setWorkspaceLabel").mockImplementation(async (connId, wsId, label, enabled, gen) => {
      if (enabled && label.name === "NewLabel" && !failedOnce) {
        failedOnce = true;
        throw new Error("simulated transient RPC timeout");
      }
      return origSet(connId, wsId, label, enabled, gen);
    });

    const save2 = await patch({
      enabled: true,
      rules: [
        DEFAULT_SOURCE_RULE,
        DEFAULT_ATTENTION_RULE,
        { id: "wlr_bug", builtin: false, enabled: true, labelName: "NewLabel", labelColor: "violet", trigger: { kind: "task_type", taskTypeId: "tt_bug" } },
        { id: "wlr_urgent", builtin: false, enabled: true, labelName: "Bug", labelColor: "orange", trigger: { kind: "priority", priority: "urgent" } },
      ],
      version: 1,
    });
    expect(save2.status).toBe(200);
    await desk.workspaceLabelSync.flush();
    spy.mockRestore();

    // Even though mounting "NewLabel" failed mid-Phase 2, wlr_urgent MUST already own "Bug" (mounted_by_folio = 1).
    expect(failedOnce).toBe(true);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_fail_transfer", "wlr_urgent")).toMatchObject({
      label_name: "Bug",
      mounted_by_folio: 1,
    });

    // When priority drops to low, Folio still removes "Bug" cleanly instead of treating it as a manual user label.
    desk.store.tasks.updateTask(taskId, { priority: "low", updated_at: "2026-12-23T07:15:00.000Z" });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_fail_transfer")).toEqual(["Folio", "NewLabel"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_fail_transfer", "wlr_urgent")).toBeNull();
  });

  it("migrates legacy CHECK(slot IN ('source', 'attention')) table losslessly and stays idempotent on reopen", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "folio-mig021-"));
    const dbFile = path.join(root, "desk.sqlite");
    opened.push({ root, close: async () => undefined });

    // Create a legacy database table with the old restricted CHECK constraint and existing rows
    const raw = new Database(dbFile);
    raw.exec(`
      CREATE TABLE paseo_workspace_label_state (
        connection_id TEXT NOT NULL,
        endpoint_generation INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        slot TEXT NOT NULL CHECK(slot IN ('source', 'attention')),
        task_id TEXT NOT NULL,
        label_name TEXT NOT NULL,
        mounted_by_folio INTEGER NOT NULL DEFAULT 0 CHECK(mounted_by_folio IN (0, 1)),
        attention_cycle_key TEXT,
        suppressed_cycle_key TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, endpoint_generation, workspace_id, slot)
      );
      INSERT INTO paseo_workspace_label_state VALUES
        ('con_1', 0, 'ws_1', 'source', 'tsk_1', 'Folio', 1, NULL, NULL, '2026-12-21T00:00:00.000Z'),
        ('con_1', 0, 'ws_1', 'attention', 'tsk_1', 'Needs you', 1, 'cyc_1', NULL, '2026-12-21T00:00:00.000Z');
    `);
    raw.close();

    // Open FolioStore -> runs migration 021
    const store1 = new FolioStore(dbFile);
    try {
      expect(store1.workspaceLabelState.listAll()).toHaveLength(2);
      // Arbitrary dynamic slot ID now accepted!
      store1.workspaceLabelState.upsert({
        connection_id: "con_1",
        endpoint_generation: 0,
        workspace_id: "ws_1",
        slot: "wlr_custom_1",
        task_id: "tsk_1",
        label_name: "Bug",
        mounted_by_folio: 1,
        attention_cycle_key: "wlr_custom_1:bug",
        suppressed_cycle_key: null,
        updated_at: "2026-12-23T00:00:00.000Z",
      });
      // paseo_workspace_title_state table exists and works!
      store1.workspaceTitleState.upsert({
        connection_id: "con_1",
        endpoint_generation: 0,
        workspace_id: "ws_1",
        task_id: "tsk_1",
        applied_title: "Migrated Task",
        user_overridden: 0,
        updated_at: "2026-12-23T00:00:00.000Z",
      });
    } finally {
      store1.close();
    }

    // Reopen FolioStore -> idempotent, preserves all 3 label rows + 1 title row
    const store2 = new FolioStore(dbFile);
    try {
      expect(store2.workspaceLabelState.listAll()).toHaveLength(3);
      expect(store2.workspaceTitleState.get("con_1", 0, "ws_1")?.applied_title).toBe("Migrated Task");
    } finally {
      store2.close();
    }
  });
});
