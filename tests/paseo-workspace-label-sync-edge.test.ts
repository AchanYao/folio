import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ATTENTION_RULE, DEFAULT_SOURCE_RULE } from "@shared/paseo-workspace-labels.js";
import { newId } from "../server/crypto.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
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

async function bootSync(options: { session?: FakeSession } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-ws-labels-edge-"));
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

async function addLiveConnection(desk: OpenedFolio, id = "con_live"): Promise<string> {
  const now = "2026-12-21T07:00:00.000Z";
  desk.store.connections.insertConnection({
    id,
    name: "宿主机 A",
    url: "ws://127.0.0.1:19999/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 1,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: "srv_a",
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
    projectId?: string;
    taskId?: string;
    status?: "backlog" | "in_progress" | "awaiting_review" | "blocked" | "done";
    workflowState?: "idle" | "running" | "waiting_dependencies" | "waiting_human" | "waiting_timer" | "awaiting_delivery" | "blocked" | "completed" | "failed";
  } = {},
) {
  const now = "2026-12-21T07:00:00.000Z";
  const projectId = input.projectId ?? desk.store.tasks.listProjects()[0]?.id ?? "prj_default";
  const taskId = input.taskId ?? newId("tsk");
  desk.store.tasks.insertTask({
    id: taskId,
    project_id: projectId,
    title: "边界测试任务",
    description: "",
    status: input.status ?? "in_progress",
    priority: "none",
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

function addStageRun(
  desk: OpenedFolio,
  input: {
    taskId: string;
    position: number;
    runId?: string;
    kind?: "agent" | "human_only" | "delay";
    connectionId?: string | null;
    workspaceId?: string | null;
    agentId?: string | null;
    status?: "starting" | "running" | "waiting_human" | "waiting_timer" | "awaiting_delivery" | "delivered" | "error";
    createdByFolio?: boolean;
    externalSession?: boolean;
    endpointGeneration?: number;
    startedAt?: string;
    setCurrent?: boolean;
  },
) {
  const now = input.startedAt ?? `2026-12-21T07:0${input.position}:00.000Z`;
  const stageId = newId("tstg");
  const runId = input.runId ?? newId("run");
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
    paseo_endpoint_generation: input.endpointGeneration ?? 0,
    provider: "claude/sonnet",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    cwd: "/work/repo",
    wake_at: null,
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
  if (input.externalSession) {
    desk.store.runs.markExternalSession(runId);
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

async function waitForCall(predicate: () => boolean) {
  for (let i = 0; i < 40; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out waiting for FakeSession call");
}

describe("WorkspaceLabelSync lifecycle, race safety & legacy retirement", () => {
  it("prevents orphan ledger resurrection on concurrent deleteTask, retarget, and deleteConnection, and undoes remote mount for deleted task", async () => {
    const desk = await bootSync();
    const connA = await addLiveConnection(desk, "con_race_a");

    // 1) Concurrent deleteTask while setWorkspaceLabel(..., true) is parked
    const tDel = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tDel.taskId, position: 0, connectionId: connA, workspaceId: "ws_race_del", createdByFolio: true });
    const gateDel = Promise.withResolvers<void>();
    desk.session.workspaceLabelSetGate = gateDel.promise;
    const flushDel = desk.workspaceLabelSync.flush();
    await waitForCall(() => desk.session.workspaceLabelCalls.some((c) => c.op === "set" && c.workspaceId === "ws_race_del"));

    desk.store.tasks.deleteTask(tDel.taskId);
    desk.session.workspaceLabelSetGate = null;
    gateDel.resolve();
    await flushDel;
    await desk.workspaceLabelSync.flush();

    expect(desk.store.workspaceLabelState.listByTask(tDel.taskId)).toEqual([]);
    expect(desk.session.workspaceLabels.get("ws_race_del")).toEqual([]);

    // 2) Concurrent retarget (endpoint_generation bump) while setWorkspaceLabel(..., true) is parked
    const tRetarget = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tRetarget.taskId, position: 0, connectionId: connA, workspaceId: "ws_race_retarget", createdByFolio: true });
    const gateRetarget = Promise.withResolvers<void>();
    desk.session.workspaceLabelSetGate = gateRetarget.promise;
    const flushRetarget = desk.workspaceLabelSync.flush();
    await waitForCall(() => desk.session.workspaceLabelCalls.some((c) => c.op === "set" && c.workspaceId === "ws_race_retarget"));

    desk.store.connections.updateConnection(connA, { endpoint_generation: 1, updated_at: "2026-12-21T07:10:00.000Z" });
    desk.session.workspaceLabelSetGate = null;
    gateRetarget.resolve();
    await flushRetarget;

    expect(desk.store.workspaceLabelState.listByConnection(connA)).toEqual([]);

    // 3) Concurrent deleteConnection while setWorkspaceLabel(..., true) is parked
    const connB = await addLiveConnection(desk, "con_race_b");
    const tDelConn = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tDelConn.taskId, position: 0, connectionId: connB, workspaceId: "ws_race_del_conn", createdByFolio: true });
    const gateConn = Promise.withResolvers<void>();
    desk.session.workspaceLabelSetGate = gateConn.promise;
    const flushConn = desk.workspaceLabelSync.flush();
    await waitForCall(() => desk.session.workspaceLabelCalls.some((c) => c.op === "set" && c.workspaceId === "ws_race_del_conn"));

    desk.store.connections.deleteConnection(connB);
    desk.session.workspaceLabelSetGate = null;
    gateConn.resolve();
    await flushConn;

    expect(desk.store.workspaceLabelState.listByConnection(connB)).toEqual([]);
  });

  it("cleans workspace_label_state on HTTP connection retarget and delete, and removes remote Folio labels on deleteTask / deleteProject", async () => {
    const desk = await bootSync();
    const auth = await login(desk.app, desk.passphrase);
    const conn1 = await addLiveConnection(desk, "con_http_1");

    // Mount source label on conn1, then retarget URL via PATCH /api/connections/:id
    const t1 = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: t1.taskId, position: 0, connectionId: conn1, workspaceId: "ws_retarget_http", status: "running", createdByFolio: true });
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.listByConnection(conn1)).toHaveLength(1);

    const retargetRes = await desk.app.request(`http://localhost/api/connections/${conn1}`, authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ url: "ws://127.0.0.1:29999/ws" }),
    }));
    expect(retargetRes.status).toBe(200);
    expect(desk.store.connections.getConnection(conn1)?.endpoint_generation).toBe(1);
    expect(desk.store.workspaceLabelState.listByConnection(conn1)).toEqual([]);

    // DELETE /api/connections/:id cleans ledger rows
    const conn2 = await addLiveConnection(desk, "con_http_2");
    const t2 = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: t2.taskId, position: 0, connectionId: conn2, workspaceId: "ws_del_conn_http", createdByFolio: true });
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.listByConnection(conn2)).toHaveLength(1);

    const delConnRes = await desk.app.request(`http://localhost/api/connections/${conn2}`, authed(auth, { method: "DELETE" }));
    expect(delConnRes.status).toBe(200);
    expect(desk.store.workspaceLabelState.listByConnection(conn2)).toEqual([]);

    // Hard-delete active task removes Folio-mounted remote source label while preserving manual labels
    const conn3 = await addLiveConnection(desk, "con_del_live");
    desk.session.workspaceLabels.set("ws_del_task", ["手工保留"]);
    const tDelTask = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tDelTask.taskId, position: 0, connectionId: conn3, workspaceId: "ws_del_task", status: "running", createdByFolio: true });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_del_task")).toEqual(["手工保留", "Folio"]);

    desk.store.tasks.deleteTask(tDelTask.taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.listByTask(tDelTask.taskId)).toEqual([]);
    expect(desk.session.workspaceLabels.get("ws_del_task")).toEqual(["手工保留"]);

    // Hard-delete project cleans Folio-mounted remote source labels for its tasks atomically
    const projId = newId("prj");
    const now = "2026-12-21T07:00:00.000Z";
    desk.store.tasks.insertProject({ id: projId, name: "临时项目", summary: "", created_at: now, updated_at: now });
    desk.session.workspaceLabels.set("ws_del_proj", ["项目手工"]);
    const tDelProj = seedTask(desk, { projectId: projId, status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tDelProj.taskId, position: 0, connectionId: conn3, workspaceId: "ws_del_proj", status: "running", createdByFolio: true });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_del_proj")).toEqual(["项目手工", "Folio"]);

    desk.store.tasks.deleteProject(projId);
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.listByTask(tDelProj.taskId)).toEqual([]);
    expect(desk.session.workspaceLabels.get("ws_del_proj")).toEqual(["项目手工"]);
  });

  it("safely retires legacy trial slot=attention rows (removes Folio-mounted, preserves manual, cleans archived, respects ownership guards)", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);
    const now = "2026-12-21T07:00:00.000Z";

    // 1) Active exclusive workspace with legacy Folio-mounted attention row -> removes legacy label, keeps Folio + manual
    const tActive = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tActive.taskId, position: 0, connectionId, workspaceId: "ws_leg_active", status: "running", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_leg_active", ["手工", "Folio", "OldAlert"]);
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_active",
      slot: "source",
      task_id: tActive.taskId,
      label_name: "Folio",
      mounted_by_folio: 1,
      attention_cycle_key: null,
      suppressed_cycle_key: null,
      updated_at: now,
    });
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_active",
      slot: "attention",
      task_id: tActive.taskId,
      label_name: "OldAlert",
      mounted_by_folio: 1,
      attention_cycle_key: "legacy_cycle",
      suppressed_cycle_key: null,
      updated_at: now,
    });

    // 2) Done task with legacy Folio-mounted attention row -> removes legacy label, keeps Folio source
    const tDone = seedTask(desk, { status: "done", workflowState: "completed" });
    addStageRun(desk, { taskId: tDone.taskId, position: 0, connectionId, workspaceId: "ws_leg_done", status: "delivered", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_leg_done", ["Folio", "OldAlert"]);
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_done",
      slot: "source",
      task_id: tDone.taskId,
      label_name: "Folio",
      mounted_by_folio: 1,
      attention_cycle_key: null,
      suppressed_cycle_key: null,
      updated_at: now,
    });
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_done",
      slot: "attention",
      task_id: tDone.taskId,
      label_name: "OldAlert",
      mounted_by_folio: 1,
      attention_cycle_key: "legacy_done_cycle",
      suppressed_cycle_key: null,
      updated_at: now,
    });

    // 3) Legacy attention row with mounted_by_folio = 0 (user manual) -> deletes ledger row without touching remote label!
    const tManual = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tManual.taskId, position: 0, connectionId, workspaceId: "ws_leg_manual", status: "running", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_leg_manual", ["Folio", "OldAlert"]);
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_manual",
      slot: "attention",
      task_id: tManual.taskId,
      label_name: "OldAlert",
      mounted_by_folio: 0,
      attention_cycle_key: "legacy_manual_cycle",
      suppressed_cycle_key: null,
      updated_at: now,
    });

    // 4) Legacy attention row on archived/missing workspace -> silently deletes ledger rows
    const tArchived = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tArchived.taskId, position: 0, connectionId, workspaceId: "ws_leg_arch", status: "running", createdByFolio: true });
    desk.session.missingWorkspaces.add("ws_leg_arch");
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_arch",
      slot: "attention",
      task_id: tArchived.taskId,
      label_name: "OldAlert",
      mounted_by_folio: 1,
      attention_cycle_key: "legacy_arch_cycle",
      suppressed_cycle_key: null,
      updated_at: now,
    });

    // 5) Legacy attention row on intruded workspace -> ownership guard blocks remote removal
    const tIntruded = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tIntruded.taskId, position: 0, connectionId, workspaceId: "ws_leg_intruded", status: "running", createdByFolio: true });
    desk.session.workspaceLabels.set("ws_leg_intruded", ["Folio", "OldAlert"]);
    desk.store.workspaceLabelState.upsert({
      connection_id: connectionId,
      endpoint_generation: 0,
      workspace_id: "ws_leg_intruded",
      slot: "attention",
      task_id: tIntruded.taskId,
      label_name: "OldAlert",
      mounted_by_folio: 1,
      attention_cycle_key: "legacy_intruded_cycle",
      suppressed_cycle_key: null,
      updated_at: now,
    });
    desk.session.agents = [
      sampleAgent({ id: "agt_outsider", workspaceId: "ws_leg_intruded", labels: {} }),
    ];
    desk.session.emitAgents();

    desk.workspaceLabelSync.reconcileAll();
    await desk.workspaceLabelSync.flush();

    expect(desk.session.workspaceLabels.get("ws_leg_active")).toEqual(["手工", "Folio"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_leg_active", "attention")).toBeNull();
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_leg_active", "source")).not.toBeNull();

    expect(desk.session.workspaceLabels.get("ws_leg_done")).toEqual(["Folio"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_leg_done", "attention")).toBeNull();
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_leg_done", "source")).not.toBeNull();

    expect(desk.session.workspaceLabels.get("ws_leg_manual")).toEqual(["Folio", "OldAlert"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_leg_manual", "attention")).toBeNull();

    expect(desk.store.workspaceLabelState.listByTask(tArchived.taskId)).toEqual([]);

    expect(desk.session.workspaceLabels.get("ws_leg_intruded")).toEqual(["Folio", "OldAlert"]);
  });

  it("narrows onAgentsUpdate to workspace/archive/taskId changes and handles reconnect, intrusion, manual source, mid-set 404, and unknown capability", async () => {
    const desk = await bootSync();
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await addLiveConnection(desk);

    // 1) Pure status / heartbeat ticks without inbox state changes trigger ZERO workspace label RPCs
    const t1 = seedTask(desk, { status: "in_progress", workflowState: "running" });
    const t2 = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: t1.taskId, position: 0, connectionId, workspaceId: "ws_b1", agentId: "agt_1", status: "running", createdByFolio: true });
    addStageRun(desk, { taskId: t2.taskId, position: 0, connectionId, workspaceId: "ws_b2", agentId: "agt_2", status: "running", createdByFolio: true });
    desk.session.agents = [
      sampleAgent({ id: "agt_1", workspaceId: "ws_b1", status: "running", labels: { "folio.task_id": t1.taskId } }),
      sampleAgent({ id: "agt_2", workspaceId: "ws_b2", status: "running", labels: { "folio.task_id": t2.taskId } }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_b1")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_b2")).toEqual(["Folio"]);

    desk.session.workspaceLabelCalls.length = 0;
    desk.session.agents = [
      sampleAgent({
        id: "agt_1",
        workspaceId: "ws_b1",
        status: "running",
        updatedAt: "2026-12-21T07:09:00.000Z",
        labels: { "folio.task_id": t1.taskId },
      }),
      sampleAgent({ id: "agt_2", workspaceId: "ws_b2", status: "running", updatedAt: "2026-12-21T07:09:00.000Z", labels: { "folio.task_id": t2.taskId } }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabelCalls).toEqual([]);

    // 2) In-process reconnect recovery via unwatch -> watch (no Folio restart)
    desk.session.holdWaits = true;
    await desk.bridge.unwatch(connectionId, false);
    const tReconn = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, {
      taskId: tReconn.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_inproc",
      agentId: "agt_inproc",
      status: "running",
      createdByFolio: true,
    });
    desk.session.agents = [
      ...desk.session.agents,
      sampleAgent({ id: "agt_inproc", workspaceId: "ws_inproc", status: "running", labels: { "folio.task_id": tReconn.taskId } }),
    ];
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_inproc")).toBeUndefined();

    await desk.bridge.watch(connectionId);
    for (let i = 0; i < 40 && desk.store.outboundWebhooks.getInboxState(tReconn.taskId) !== null; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_inproc")).toEqual(["Folio"]);

    // 3) External agent with different folio.task_id blocks; archived outsider does NOT block; mid-lifecycle intrusion halts removal on disable
    const tOtherLabel = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tOtherLabel.taskId, position: 0, connectionId, workspaceId: "ws_other_tid", status: "running", createdByFolio: true });
    const tArchOutsider = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tArchOutsider.taskId, position: 0, connectionId, workspaceId: "ws_arch_out", status: "running", createdByFolio: true });
    const tIntrudeLive = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tIntrudeLive.taskId, position: 0, connectionId, workspaceId: "ws_intrude_live", status: "running", createdByFolio: true });
    desk.session.agents = [
      sampleAgent({ id: "agt_other_tid", workspaceId: "ws_other_tid", labels: { "folio.task_id": "tsk_someone_else" } }),
      sampleAgent({ id: "agt_arch_out", workspaceId: "ws_arch_out", archivedAt: "2026-12-21T07:00:00.000Z", labels: {} }),
      sampleAgent({ id: "agt_live_ok", workspaceId: "ws_intrude_live", labels: { "folio.task_id": tIntrudeLive.taskId } }),
    ];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_other_tid")).toBeUndefined();
    expect(desk.session.workspaceLabels.get("ws_arch_out")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_intrude_live")).toEqual(["Folio"]);

    // Pre-existing manual source label (mounted_by_folio = 0)
    desk.session.workspaceLabels.set("ws_man_src", ["Folio"]);
    const tManSrc = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tManSrc.taskId, position: 0, connectionId, workspaceId: "ws_man_src", status: "running", createdByFolio: true });
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_man_src", "source")?.mounted_by_folio).toBe(0);

    // Intruder enters ws_intrude_live, then disable master switch -> neither intruded workspace nor manual source is removed
    desk.session.agents = [
      ...desk.session.agents,
      sampleAgent({ id: "agt_intruder_new", workspaceId: "ws_intrude_live", labels: {} }),
    ];
    desk.session.emitAgents();

    const patch = (body: Record<string, unknown>) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method: "PATCH",
        body: JSON.stringify(body),
      }));
    expect((await patch({ enabled: false, rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE], version: 0 })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_intrude_live")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_man_src")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabels.get("ws_arch_out")).toEqual([]);

    // Re-enable for mid-set workspace_not_found test
    expect((await patch({ enabled: true, rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE], version: 1 })).status).toBe(200);
    await desk.workspaceLabelSync.flush();

    // 4) setWorkspaceLabel returning found:false mid-apply silently cleans ledger
    const tMid404 = seedTask(desk, { status: "in_progress", workflowState: "running" });
    addStageRun(desk, { taskId: tMid404.taskId, position: 0, connectionId, workspaceId: "ws_mid_404", status: "running", createdByFolio: true });
    const gate404 = Promise.withResolvers<void>();
    desk.session.workspaceLabelSetGate = gate404.promise;
    const flush404 = desk.workspaceLabelSync.flush();
    await waitForCall(() => desk.session.workspaceLabelCalls.some((c) => c.op === "set" && c.workspaceId === "ws_mid_404"));
    desk.session.missingWorkspaces.add("ws_mid_404");
    desk.session.workspaceLabelSetGate = null;
    gate404.resolve();
    await flush404;
    expect(desk.store.workspaceLabelState.listByTask(tMid404.taskId)).toEqual([]);
    expect(desk.store.collaboration.listActivity(tMid404.taskId)).toEqual([]);

    // 5) Unknown capability (workspaceLabelsSupported === null) skips silently with zero calls
    const nullSession = new FakeSession();
    nullSession.workspaceLabelsSupported = null;
    const nullDesk = await bootSync({ session: nullSession });
    const nullConn = await addLiveConnection(nullDesk, "con_null_cap");
    const tNull = seedTask(nullDesk, { status: "in_progress", workflowState: "running" });
    addStageRun(nullDesk, { taskId: tNull.taskId, position: 0, connectionId: nullConn, workspaceId: "ws_null_cap", status: "running", createdByFolio: true });
    await nullDesk.workspaceLabelSync.flush();
    expect(nullSession.workspaceLabelCalls).toEqual([]);
  });
});
