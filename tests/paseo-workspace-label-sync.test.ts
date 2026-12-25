import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  WorkspaceLabelAssignmentSetRequestSchema,
  WorkspaceLabelListRequestSchema,
} from "@getpaseo/protocol/messages";
import { DEFAULT_ATTENTION_RULE, DEFAULT_SOURCE_RULE, type PaseoWorkspaceLabelColor } from "@shared/paseo-workspace-labels.js";
import { openLiveSession, type DeskSession } from "../server/paseo/official.js";
import { openFolio, type OpenedFolio } from "../server/open.js";
import { newId } from "../server/crypto.js";
import { authed, cleanup, FakeSession, fixturePassphrase, login, sampleAgent } from "./helpers.js";

const opened: Array<{ root: string; close: () => Promise<void> }> = [];
const sessions: DeskSession[] = [];

afterEach(async () => {
  while (sessions.length) {
    const session = sessions.shift();
    if (session) await session.close().catch(() => undefined);
  }
  while (opened.length) {
    const item = opened.pop();
    if (!item) break;
    await item.close();
    await cleanup(item.root);
  }
});

async function bootSync(options: { session?: FakeSession; now?: () => Date; dataDir?: string; root?: string } = {}) {
  const root = options.root ?? await mkdtemp(path.join(tmpdir(), "folio-ws-labels-"));
  const dataDir = options.dataDir ?? path.join(root, "desk");
  const session = options.session ?? new FakeSession();
  if (options.session === undefined) session.workspaceLabelsSupported = true;
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    {
      opener: () => session,
      waitTimeoutMs: 50,
      now: options.now,
      workspaceLabelSyncDebounceMs: 0,
    },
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

function seedProjectAndTask(
  desk: OpenedFolio,
  input: {
    taskId?: string;
    status?: "backlog" | "in_progress" | "awaiting_review" | "blocked" | "done";
    workflowState?: "idle" | "running" | "waiting_dependencies" | "waiting_human" | "waiting_timer" | "awaiting_delivery" | "blocked" | "completed" | "failed";
    closedAt?: string | null;
  } = {},
) {
  const now = "2026-12-21T07:00:00.000Z";
  const projectId = desk.store.tasks.listProjects()[0]?.id ?? "prj_default";
  const taskId = input.taskId ?? newId("tsk");
  desk.store.tasks.insertTask({
    id: taskId,
    project_id: projectId,
    title: "标签测试任务",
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
  if (input.closedAt) {
    desk.store.tasks.updateTask(taskId, { closed_at: input.closedAt, closed_by: "User", close_reason: "closed", updated_at: now });
  }
  return { projectId, taskId };
}

function addStageAndRun(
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
    externalSession?: boolean;
    endpointGeneration?: number;
    startedAt?: string;
    error?: string | null;
    setCurrent?: boolean;
  },
) {
  const now = input.startedAt ?? `2026-12-21T07:0${input.position}:00.000Z`;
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
    paseo_endpoint_generation: input.endpointGeneration ?? 0,
    provider: "claude/sonnet",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    cwd: "/work/repo",
    wake_at: input.kind === "delay" ? "2026-12-22T07:00:00.000Z" : null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: input.error ?? null,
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

describe("Paseo SDK workspace-label wire adapter", () => {
  it("gates by features.workspaceLabels, preserves existing host label color, and returns found=false on workspace_not_found", async () => {
    const legacy = await mockWorkspaceLabelDaemon({ supported: false });
    const legacySession = openLiveSession({ url: legacy.url, clientId: "folio-ws-legacy", connectTimeoutMs: 3000, reconnect: false });
    sessions.push(legacySession);
    try {
      expect(legacySession.supportsWorkspaceLabels()).toBeNull();
      await legacySession.connect();
      expect(legacySession.supportsWorkspaceLabels()).toBe(false);
      await expect(legacySession.inspectWorkspaceLabels("ws_1")).rejects.toMatchObject({ code: "unsupported" });
      await expect(legacySession.setWorkspaceLabel("ws_1", { name: "Folio", color: "indigo" }, true)).rejects.toMatchObject({ code: "unsupported" });
      expect(legacy.inbound).toEqual([]);
    } finally {
      await legacySession.close();
      await legacy.close();
    }

    const modern = await mockWorkspaceLabelDaemon({
      supported: true,
      catalog: [{ name: "Folio", color: "teal" }],
      workspaces: {
        ws_live: { labels: ["手工标签"], archivingAt: null },
        ws_archiving: { labels: ["Folio"], archivingAt: "2026-12-21T07:00:00.000Z" },
      },
    });
    const session = openLiveSession({ url: modern.url, clientId: "folio-ws-modern", connectTimeoutMs: 3000, reconnect: false });
    sessions.push(session);
    try {
      await session.connect();
      expect(session.supportsWorkspaceLabels()).toBe(true);

      await expect(session.inspectWorkspaceLabels("ws_live")).resolves.toEqual({ found: true, labels: ["手工标签"] });
      await expect(session.inspectWorkspaceLabels("ws_archiving")).resolves.toEqual({ found: false, labels: [] });
      await expect(session.inspectWorkspaceLabels("ws_missing")).resolves.toEqual({ found: false, labels: [] });

      // Existing host label "Folio" (teal) keeps teal even though config asked for indigo
      const assigned = await session.setWorkspaceLabel("ws_live", { name: "  folio ", color: "indigo" }, true);
      expect(assigned).toEqual({
        found: true,
        label: { name: "Folio", color: "teal" },
        workspaceLabels: ["手工标签", "Folio"],
      });
      const listReq = modern.inbound.find((item) => item.type === "workspace.label.list.request");
      const setReq = modern.inbound.find((item) => item.type === "workspace.label.assignment.set.request");
      expect(WorkspaceLabelListRequestSchema.safeParse(listReq).success).toBe(true);
      expect(WorkspaceLabelAssignmentSetRequestSchema.safeParse(setReq).success).toBe(true);
      expect(setReq).toMatchObject({
        workspaceId: "ws_live",
        label: { name: "Folio", color: "teal" },
        assigned: true,
      });

      // Missing workspace -> { found: false } without throwing
      const missing = await session.setWorkspaceLabel("ws_missing", { name: "Folio", color: "indigo" }, true);
      expect(missing).toEqual({ found: false, label: null, workspaceLabels: [] });
    } finally {
      await session.close();
      await modern.close();
    }
  });
});

describe("WorkspaceLabelSync end-to-end rules", () => {
  it("mounts persistent source label on active workspaces, mounts inbox attention on inbox entry and clears it on done/closed while keeping source", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);

    const { taskId } = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    const { runId } = addStageAndRun(desk, {
      taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_1",
      agentId: "agt_1",
      status: "running",
      createdByFolio: true,
    });
    desk.session.agents = [sampleAgent({ id: "agt_1", workspaceId: "ws_1", status: "running", labels: { "folio.task_id": taskId } })];
    desk.session.emitAgents();
    await desk.workspaceLabelSync.flush();

    expect(desk.session.workspaceLabels.get("ws_1")).toEqual(["Folio"]);
    expect(desk.session.workspaceLabelCatalog.find((l) => l.name === "Folio")?.color).toBe("indigo");
    const ledger = desk.store.workspaceLabelState.listByTask(taskId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ slot: "source", label_name: "Folio", mounted_by_folio: 1, attention_cycle_key: null });

    // Enters awaiting_delivery -> reconcileInbox writes inbox_notification_state and mounts "Needs you"
    desk.store.tasks.updateTask(taskId, { status: "in_progress", workflow_state: "awaiting_delivery", updated_at: "2026-12-21T07:03:00.000Z" });
    desk.store.runs.updateStageRun(runId, { status: "awaiting_delivery", updated_at: "2026-12-21T07:03:00.000Z" });
    desk.store.reconcileInbox([taskId]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_1")).toEqual(["Folio", "Needs you"]);
    expect(desk.session.workspaceLabelCatalog.find((l) => l.name === "Needs you")?.color).toBe("pink");

    // Task completes (workspace still unarchived) -> removes dynamic "Needs you", keeps persistent "Folio"
    desk.session.agents = [sampleAgent({ id: "agt_1", workspaceId: "ws_1", status: "idle", labels: { "folio.task_id": taskId } })];
    desk.session.emitAgents();
    desk.store.tasks.updateTask(taskId, { status: "done", workflow_state: "completed", completed_at: "2026-12-21T07:05:00.000Z", updated_at: "2026-12-21T07:05:00.000Z" });
    desk.store.runs.updateStageRun(runId, { status: "delivered", updated_at: "2026-12-21T07:05:00.000Z" });
    desk.store.reconcileInbox([taskId]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_1")).toEqual(["Folio"]);
  });

  it("enforces ownership guards: external sessions, shared tasks, external agents, endpoint generation, and unsupported hosts", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);

    // 1) External session / not created by Folio -> never touched
    const externalTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: externalTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_external",
      agentId: "agt_ext",
      status: "running",
      createdByFolio: false,
      externalSession: true,
    });

    // 2) Workspace shared across two tasks -> never touched
    const sharedA = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    const sharedB = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, { taskId: sharedA.taskId, position: 0, connectionId, workspaceId: "ws_shared", status: "running", createdByFolio: true });
    addStageAndRun(desk, { taskId: sharedB.taskId, position: 0, connectionId, workspaceId: "ws_shared", status: "running", createdByFolio: false });

    // 3) Workspace containing an unarchived non-task Agent -> never touched
    const intruded = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, { taskId: intruded.taskId, position: 0, connectionId, workspaceId: "ws_intruded", agentId: "agt_task", status: "running", createdByFolio: true });
    desk.session.agents = [
      sampleAgent({ id: "agt_task", workspaceId: "ws_intruded", labels: { "folio.task_id": intruded.taskId } }),
      sampleAgent({ id: "agt_outsider", workspaceId: "ws_intruded", labels: {} }),
    ];
    desk.session.emitAgents();

    // 4) Endpoint generation mismatch -> never touched
    const staleGen = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, { taskId: staleGen.taskId, position: 0, connectionId, workspaceId: "ws_stale_gen", status: "running", createdByFolio: true, endpointGeneration: 99 });

    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_external")).toBeUndefined();
    expect(desk.session.workspaceLabels.get("ws_shared")).toBeUndefined();
    expect(desk.session.workspaceLabels.get("ws_intruded")).toBeUndefined();
    expect(desk.session.workspaceLabels.get("ws_stale_gen")).toBeUndefined();

    // 5) Unsupported host -> silent skip, zero calls and zero activity noise
    const oldSession = new FakeSession();
    oldSession.workspaceLabelsSupported = false;
    const oldDesk = await bootSync({ session: oldSession });
    const oldConnId = await addLiveConnection(oldDesk, "con_old");
    const oldTask = seedProjectAndTask(oldDesk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(oldDesk, { taskId: oldTask.taskId, position: 0, connectionId: oldConnId, workspaceId: "ws_old", status: "running", createdByFolio: true });
    await oldDesk.workspaceLabelSync.flush();
    expect(oldSession.workspaceLabelCalls).toEqual([]);
    expect(oldDesk.store.collaboration.listActivity(oldTask.taskId)).toEqual([]);
  });

  it("never deletes manual pre-existing labels and suppresses re-applying after manual removal until renamed", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);

    // Pre-existing manual labels: "手工标签" and manual "Folio"
    desk.session.workspaceLabels.set("ws_manual", ["手工标签", "Folio"]);
    const { taskId } = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_manual",
      status: "running",
      createdByFolio: true,
    });
    await desk.workspaceLabelSync.flush();

    // Recorded pre-existing "Folio" as mounted_by_folio = 0, preserved "手工标签"
    expect(desk.session.workspaceLabels.get("ws_manual")).toEqual(["手工标签", "Folio"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_manual", "source")?.mounted_by_folio).toBe(0);

    // Anti-fight suppression on Folio-mounted source label
    const t2 = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: t2.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_suppress",
      status: "running",
      createdByFolio: true,
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_suppress")).toEqual(["Folio"]);

    // User manually removes "Folio" in Paseo
    desk.session.workspaceLabels.set("ws_suppress", ["用户自建"]);
    desk.workspaceLabelSync.reconcileTask(t2.taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_suppress")).toEqual(["用户自建"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_suppress", "source")?.suppressed_cycle_key).toBe("folio");

    // Repeated reconcile under the same configured name still does not re-apply
    desk.workspaceLabelSync.reconcileTask(t2.taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_suppress")).toEqual(["用户自建"]);
  });

  it("converges on settings rename, disable, archived workspace cleanup, and restart recovery", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);
    const auth = await login(desk.app, desk.passphrase);

    const { taskId } = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_cfg",
      status: "running",
      createdByFolio: true,
    });
    desk.session.workspaceLabels.set("ws_cfg", ["保留手动"]);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_cfg")).toEqual(["保留手动", "Folio"]);

    const patch = (body: Record<string, unknown>) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method: "PATCH",
        body: JSON.stringify(body),
      }));

    // Rename source label via PATCH /api/settings/paseo-workspace-labels
    expect((await patch({
      enabled: true,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Managed", labelColor: "blue" },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 0,
    })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_cfg")).toEqual(["保留手动", "Managed"]);
    expect(desk.store.workspaceLabelState.get(connectionId, 0, "ws_cfg", "source")?.label_name).toBe("Managed");

    // Disable master switch -> removes Folio-mounted source label, keeps "保留手动"
    expect((await patch({
      enabled: false,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Managed", labelColor: "blue" },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 1,
    })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_cfg")).toEqual(["保留手动"]);
    expect(desk.store.workspaceLabelState.listByTask(taskId)).toEqual([]);

    // Re-enable -> mounts again, then archive workspace (workspace_not_found) -> silently clears ledger
    expect((await patch({
      enabled: true,
      rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE],
      version: 2,
    })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_cfg")).toEqual(["保留手动", "Folio"]);

    desk.session.missingWorkspaces.add("ws_cfg");
    desk.workspaceLabelSync.reconcileTask(taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.store.workspaceLabelState.listByTask(taskId)).toEqual([]);
    expect(desk.store.collaboration.listActivity(taskId)).toEqual([]);

    // Offline -> restart recovery
    await desk.bridge.unwatch(connectionId, false);
    const tOffline = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: tOffline.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_reconnect",
      agentId: "agt_reconnect",
      status: "running",
      createdByFolio: true,
      startedAt: new Date().toISOString(),
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_reconnect")).toBeUndefined();

    const dataDir = desk.dataDir;
    const root = desk.root;
    await desk.close();
    const reopenedSession = new FakeSession();
    reopenedSession.workspaceLabelsSupported = true;
    reopenedSession.holdWaits = true;
    reopenedSession.agents = [
      sampleAgent({ id: "agt_reconnect", workspaceId: "ws_reconnect", status: "running", labels: { "folio.task_id": tOffline.taskId } }),
    ];
    const reopened = await bootSync({ session: reopenedSession, dataDir, root });
    await reopened.start();
    // Wait for engine reconnect recovery to clear paseo_unreachable before asserting converged labels
    for (let i = 0; i < 40 && reopened.store.outboundWebhooks.getInboxState(tOffline.taskId) !== null; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await reopened.workspaceLabelSync.flush();
    expect(reopenedSession.workspaceLabels.get("ws_reconnect")).toEqual(["Folio"]);
  });

  it("handles closed tasks, source rename lifting suppression, done-task source disable, zero-workspace human_only, and remote failure degradation", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);
    const auth = await login(desk.app, desk.passphrase);
    const patch = (body: Record<string, unknown>) =>
      desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
        method: "PATCH",
        body: JSON.stringify(body),
      }));

    // 1) Task with only human_only stage (no Folio workspace ever created) -> zero calls
    const humanOnly = seedProjectAndTask(desk, { status: "awaiting_review", workflowState: "waiting_human" });
    addStageAndRun(desk, { taskId: humanOnly.taskId, position: 0, kind: "human_only", status: "waiting_human" });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabelCalls).toEqual([]);

    // 2) Closed task keeps source label if workspace is unarchived
    const closedTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    const closedRun = addStageAndRun(desk, {
      taskId: closedTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_closed",
      status: "running",
      createdByFolio: true,
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_closed")).toEqual(["Folio"]);

    desk.store.tasks.updateTask(closedTask.taskId, {
      status: "closed",
      workflow_state: "closed",
      closed_at: "2026-12-21T07:10:00.000Z",
      closed_by: "User",
      close_reason: "不再需要",
      updated_at: "2026-12-21T07:10:00.000Z",
    });
    desk.store.runs.updateStageRun(closedRun.runId, { status: "delivered", updated_at: "2026-12-21T07:10:00.000Z" });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_closed")).toEqual(["Folio"]);

    // 3) Source manual removal suppressed, then renaming sourceLabelName lifts suppression and updates active + closed workspaces
    const activeTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: activeTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_src_rename",
      status: "running",
      createdByFolio: true,
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_src_rename")).toEqual(["Folio"]);

    desk.session.workspaceLabels.set("ws_src_rename", []);
    desk.workspaceLabelSync.reconcileTask(activeTask.taskId);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_src_rename")).toEqual([]);

    expect((await patch({
      enabled: true,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Antou", labelColor: "sky" },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 0,
    })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_src_rename")).toEqual(["Antou"]);
    expect(desk.session.workspaceLabels.get("ws_closed")).toEqual(["Antou"]);

    // Disabling enabled removes source even on closed/done active workspace
    expect((await patch({
      enabled: false,
      rules: [
        { ...DEFAULT_SOURCE_RULE, labelName: "Antou", labelColor: "sky" },
        DEFAULT_ATTENTION_RULE,
      ],
      version: 1,
    })).status).toBe(200);
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_closed")).toEqual([]);

    // 4) Remote failure degrades silently without mutating task state or inserting activity noise
    expect((await patch({
      enabled: true,
      rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE],
      version: 2,
    })).status).toBe(200);
    desk.session.failWorkspaceLabelInspect = new Error("transient daemon failure");
    const failingTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: failingTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_fail",
      status: "running",
      createdByFolio: true,
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.store.tasks.getTask(failingTask.taskId)?.workflow_state).toBe("running");
    expect(desk.store.collaboration.listActivity(failingTask.taskId)).toEqual([]);
  });

  it("supports Stage 2 workspace reuse, transaction rollback safety, deleteTask cleanup, per-workspace serialization, and non-blocking close", async () => {
    const desk = await bootSync();
    const connectionId = await addLiveConnection(desk);

    // 1) Stage 2 reusing Stage 1's Folio-created workspace (workspace_created_by_folio = 0 on Stage 2)
    const reuseTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: reuseTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_reuse",
      status: "delivered",
      createdByFolio: true,
      startedAt: "2026-12-21T07:01:00.000Z",
    });
    addStageAndRun(desk, {
      taskId: reuseTask.taskId,
      position: 1,
      connectionId,
      workspaceId: "ws_reuse",
      status: "running",
      createdByFolio: false,
      startedAt: "2026-12-21T07:02:00.000Z",
    });
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_reuse")).toEqual(["Folio"]);

    // 2) Transaction rollback safety: a rolled-back update must NOT fire workspace label sync
    const rollbackTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    const callsBeforeRollback = desk.session.workspaceLabelCalls.length;
    expect(() => desk.store.transaction(() => {
      addStageAndRun(desk, {
        taskId: rollbackTask.taskId,
        position: 0,
        connectionId,
        workspaceId: "ws_rolled_back",
        status: "running",
        createdByFolio: true,
      });
      throw new Error("force rollback");
    })).toThrow("force rollback");
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabelCalls.length).toBe(callsBeforeRollback);
    expect(desk.session.workspaceLabels.get("ws_rolled_back")).toBeUndefined();

    // 3) deleteTask removes ledger rows for that task
    expect(desk.store.workspaceLabelState.listByTask(reuseTask.taskId).length).toBe(1);
    desk.store.tasks.deleteTask(reuseTask.taskId);
    expect(desk.store.workspaceLabelState.listByTask(reuseTask.taskId)).toEqual([]);

    // 4) Per-workspace serialization & trailing rerun coalescing using workspaceLabelInspectGate
    const serialTask = seedProjectAndTask(desk, { status: "in_progress", workflowState: "running" });
    addStageAndRun(desk, {
      taskId: serialTask.taskId,
      position: 0,
      connectionId,
      workspaceId: "ws_serial",
      status: "running",
      createdByFolio: true,
    });
    const gate = Promise.withResolvers<void>();
    desk.session.workspaceLabelInspectGate = gate.promise;
    const flush1 = desk.workspaceLabelSync.flush();
    for (let i = 0; i < 20; i += 1) {
      if (desk.session.workspaceLabelCalls.some((c) => c.workspaceId === "ws_serial")) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const inspectCountWhileGated = desk.session.workspaceLabelCalls.filter((c) => c.workspaceId === "ws_serial" && c.op === "inspect").length;
    expect(inspectCountWhileGated).toBe(1);

    desk.workspaceLabelSync.reconcileTask(serialTask.taskId);
    await new Promise((r) => setTimeout(r, 15));
    expect(desk.session.workspaceLabelCalls.filter((c) => c.workspaceId === "ws_serial" && c.op === "inspect").length).toBe(1);

    desk.session.workspaceLabelInspectGate = null;
    gate.resolve();
    await flush1;
    await desk.workspaceLabelSync.flush();
    expect(desk.session.workspaceLabels.get("ws_serial")).toEqual(["Folio"]);

    // 5) close() aborts an in-flight hung inspect immediately instead of stalling 10s
    const hangGate = Promise.withResolvers<void>();
    desk.session.workspaceLabelInspectGate = hangGate.promise;
    desk.workspaceLabelSync.reconcileTask(serialTask.taskId);
    await new Promise((r) => setTimeout(r, 15));
    const startedClose = Date.now();
    await desk.close();
    expect(Date.now() - startedClose).toBeLessThan(2000);
    hangGate.resolve();
  });
});

async function mockWorkspaceLabelDaemon(config: {
  supported: boolean;
  catalog?: Array<{ name: string; color: PaseoWorkspaceLabelColor }>;
  workspaces?: Record<string, { labels: string[]; archivingAt: string | null }>;
}) {
  const inbound: Array<Record<string, unknown>> = [];
  const catalog = [...(config.catalog ?? [])];
  const workspaces = new Map(Object.entries(config.workspaces ?? {}).map(([id, ws]) => [id, { labels: [...ws.labels], archivingAt: ws.archivingAt }]));
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });

  sockets.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const envelope = JSON.parse(String(raw)) as Record<string, unknown>;
      if (envelope.type === "hello") {
        socket.send(JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              protocolVersion: 1,
              serverId: "srv_ws_label_test",
              features: {
                workspaceMultiplicity: true,
                backgroundWorkspaces: true,
                ...(config.supported ? { workspaceLabels: true } : {}),
              },
            },
          },
        }));
        return;
      }
      if (envelope.type === "ping") {
        const payload = (envelope.payload ?? {}) as { requestId?: string };
        socket.send(JSON.stringify({
          type: "pong",
          payload: { requestId: payload.requestId ?? "ping", serverReceivedAt: Date.now(), serverSentAt: Date.now() },
        }));
        return;
      }
      if (envelope.type !== "session" || !envelope.message || typeof envelope.message !== "object") return;
      const inner = envelope.message as Record<string, unknown>;
      inbound.push(inner);
      const requestId = typeof inner.requestId === "string" ? inner.requestId : "req";
      const send = (message: unknown) => setTimeout(() => socket.send(JSON.stringify({ type: "session", message })), 5);

      if (inner.type === "fetch_workspaces_request") {
        const filter = (inner.filter ?? {}) as { query?: string };
        const entries = [...workspaces.entries()]
          .filter(([id]) => !filter.query || id === filter.query)
          .map(([id, ws]) => ({
            id,
            projectId: "proj_1",
            projectDisplayName: "Repo",
            projectRootPath: "/work/repo",
            workspaceDirectory: `/work/repo/.paseo/worktrees/${id}`,
            projectKind: "git",
            workspaceKind: "worktree",
            name: id,
            labels: ws.labels,
            archivingAt: ws.archivingAt,
            status: "running",
            statusEnteredAt: null,
            activityAt: null,
            scripts: [],
          }));
        send({
          type: "fetch_workspaces_response",
          payload: { requestId, entries, pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } },
        });
        return;
      }

      if (inner.type === "workspace.label.list.request") {
        send({
          type: "workspace.label.list.response",
          payload: {
            requestId,
            labels: catalog,
            sync: { mode: "snapshot", generation: "gen_1", headSeq: 1, removals: [] },
          },
        });
        return;
      }

      if (inner.type === "workspace.label.assignment.set.request") {
        const workspaceId = String(inner.workspaceId ?? "");
        const ws = workspaces.get(workspaceId);
        if (!ws || ws.archivingAt) {
          send({
            type: "rpc_error",
            payload: {
              requestId,
              requestType: "workspace.label.assignment.set.request",
              code: "workspace_not_found",
              error: `Workspace not found: ${workspaceId}`,
            },
          });
          return;
        }
        const label = inner.label as { name: string; color: PaseoWorkspaceLabelColor };
        const assigned = Boolean(inner.assigned);
        const key = label.name.replace(/\s+/g, " ").trim().toLowerCase();
        const existing = catalog.find((item) => item.name.replace(/\s+/g, " ").trim().toLowerCase() === key);
        const effective = existing ?? label;
        if (!existing) catalog.push(effective);
        ws.labels = ws.labels.filter((item) => item.replace(/\s+/g, " ").trim().toLowerCase() !== key);
        if (assigned) ws.labels.push(effective.name);
        send({
          type: "workspace.label.assignment.set.response",
          payload: { requestId, label: effective, workspaceLabels: [...ws.labels] },
        });
      }
    });
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("failed to bind");
  return {
    url: `ws://127.0.0.1:${address.port}/ws`,
    inbound,
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      http.closeAllConnections?.();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
