import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_ATTENTION_RULE, DEFAULT_SOURCE_RULE } from "@shared/paseo-workspace-labels.js";
import { newId } from "../server/crypto.js";
import { normalizeWorkspaceTitle } from "../server/domain/workspace-title-sync.js";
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

async function bootTitleSync(options: { session?: FakeSession } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "folio-ws-title-"));
  const dataDir = path.join(root, "desk");
  const session = options.session ?? new FakeSession();
  // Explicitly leave workspaceLabelsSupported = false to prove title sync is independent!
  const desk = openFolio(
    { DESK_DEMO: "0", DESK_DATA_DIR: dataDir },
    { opener: () => session, waitTimeoutMs: 50, workspaceTitleSyncDebounceMs: 0, workspaceLabelSyncDebounceMs: 0 },
  );
  const passphrase = fixturePassphrase(desk.store);
  opened.push({ root, close: () => desk.close() });
  return { ...desk, root, passphrase, session };
}

async function addLiveConnection(desk: OpenedFolio, id = "con_title"): Promise<string> {
  const now = "2026-12-23T07:00:00.000Z";
  desk.store.connections.insertConnection({
    id,
    name: "宿主机标题",
    url: "ws://127.0.0.1:19992/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 1,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: "srv_title",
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
    title?: string;
    status?: "backlog" | "in_progress" | "awaiting_review" | "blocked" | "done" | "closed";
    closedAt?: string | null;
  } = {},
) {
  const now = "2026-12-23T07:00:00.000Z";
  const projectId = input.projectId ?? desk.store.tasks.listProjects()[0]?.id ?? "prj_default";
  const taskId = newId("tsk");
  desk.store.tasks.insertTask({
    id: taskId,
    project_id: projectId,
    title: input.title ?? "初始任务标题",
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
    workflow_state: input.status === "done" ? "completed" : "running",
    external_ref: null,
    external_url: "",
    external_source_id: null,
    external_namespace: null,
    max_rejects: 3,
    reject_limit_prompt: "",
    archive_agent_on_stage_deliver: 0,
    archive_workspace_on_workflow_complete: 0,
    reuse_stage_agent: 0,
    completed_at: input.status === "done" ? now : null,
    created_at: now,
    updated_at: now,
  });
  if (input.closedAt) {
    desk.store.tasks.updateTask(taskId, { status: "closed", closed_at: input.closedAt, closed_by: "User", close_reason: "done", updated_at: now });
  }
  return { projectId, taskId };
}

function addRun(
  desk: OpenedFolio,
  input: {
    taskId: string;
    position: number;
    connectionId: string;
    workspaceId: string;
    status?: "running" | "delivered";
    createdByFolio?: boolean;
    externalSession?: boolean;
    endpointGeneration?: number;
  },
) {
  const now = `2026-12-23T07:0${input.position}:00.000Z`;
  const stageId = newId("tstg");
  const runId = newId("run");
  desk.store.db.prepare(
    `INSERT INTO task_stages(
       id, task_id, position, name, kind, connection_id, cwd, provider, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'agent', ?, '/work/repo', 'claude/sonnet', ?, ?, ?)`,
  ).run(stageId, input.taskId, input.position, `阶段 ${input.position}`, input.connectionId, input.status === "delivered" ? "delivered" : "active", now, now);
  desk.store.runs.insertStageRun({
    id: runId,
    task_id: input.taskId,
    task_stage_id: stageId,
    attempt: 1,
    kind: "agent",
    status: input.status ?? "running",
    connection_id: input.connectionId,
    paseo_agent_id: `agt_${runId}`,
    paseo_agent_title: "Agent",
    paseo_workspace_id: input.workspaceId,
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
  desk.store.tasks.updateTask(input.taskId, { current_stage_id: stageId, current_run_id: runId, updated_at: now });
  return { stageId, runId };
}

describe("WorkspaceTitleSync", () => {
  it("normalizes line breaks, whitespace, and 160-char UTF-16 limit without prefixes", () => {
    expect(normalizeWorkspaceTitle("  Hello\r\nWorld\u2028Test\t\tFoo  ")).toBe("Hello World Test Foo");
    expect(normalizeWorkspaceTitle("   \n\t  ")).toBe("");
    const longTitle = "A".repeat(200);
    expect(normalizeWorkspaceTitle(longTitle)).toBe("A".repeat(160));
    const emojiEdge = `${"x".repeat(159)}🚀tail`;
    expect(normalizeWorkspaceTitle(emojiEdge)).toBe("x".repeat(159));
  });

  it("syncs initial task title, follows renames, short-circuits unchanged titles, and permanently protects manual Paseo renames", async () => {
    const desk = await bootTitleSync();
    const auth = await login(desk.app, desk.passphrase);
    const connectionId = await addLiveConnection(desk);

    // Disable workspace labels master switch to prove title sync stays independent
    expect((await desk.app.request("http://localhost/api/settings/paseo-workspace-labels", authed(auth, {
      method: "PATCH",
      body: JSON.stringify({ enabled: false, rules: [DEFAULT_SOURCE_RULE, DEFAULT_ATTENTION_RULE], version: 0 }),
    }))).status).toBe(200);

    // Paseo initially has an auto-generated English summary on ws_1
    desk.session.workspaceTitles.set("ws_1", "Auto-generated Paseo summary");
    const { taskId } = seedTask(desk, { title: "  实现工作区\n标题同步  " });
    addRun(desk, { taskId, position: 0, connectionId, workspaceId: "ws_1", createdByFolio: true });
    await desk.workspaceTitleSync.flush();

    expect(desk.session.workspaceTitles.get("ws_1")).toBe("实现工作区 标题同步");
    expect(desk.store.workspaceTitleState.get(connectionId, 0, "ws_1")).toMatchObject({
      task_id: taskId,
      applied_title: "实现工作区 标题同步",
      user_overridden: 0,
    });

    // Repeated reconcile with unchanged title -> ZERO remote RPCs!
    desk.session.workspaceTitleCalls.length = 0;
    desk.workspaceTitleSync.reconcileTask(taskId);
    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitleCalls).toEqual([]);

    // Rename task in Folio while remote title still equals applied_title -> updates remote title
    desk.store.tasks.updateTask(taskId, { title: "更新后的任务标题", updated_at: "2026-12-23T07:05:00.000Z" });
    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitles.get("ws_1")).toBe("更新后的任务标题");
    expect(desk.store.workspaceTitleState.get(connectionId, 0, "ws_1")).toMatchObject({
      applied_title: "更新后的任务标题",
      user_overridden: 0,
    });

    // User manually renames workspace in Paseo -> next Folio rename detects override, sets user_overridden = 1, never overwrites!
    desk.session.workspaceTitles.set("ws_1", "用户手改的标题");
    desk.store.tasks.updateTask(taskId, { title: "第三次任务改名", updated_at: "2026-12-23T07:06:00.000Z" });
    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitles.get("ws_1")).toBe("用户手改的标题");
    expect(desk.store.workspaceTitleState.get(connectionId, 0, "ws_1")).toMatchObject({
      applied_title: "更新后的任务标题",
      user_overridden: 1,
    });

    // Subsequent task renames short-circuit with ZERO remote RPCs once user_overridden === 1
    desk.session.workspaceTitleCalls.length = 0;
    desk.store.tasks.updateTask(taskId, { title: "第四次任务改名", updated_at: "2026-12-23T07:07:00.000Z" });
    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitleCalls).toEqual([]);
    expect(desk.session.workspaceTitles.get("ws_1")).toBe("用户手改的标题");
  });

  it("skips done, closed, external, shared, intruded, and stale-generation workspaces, cleans ledger without clearing remote title, and degrades silently", async () => {
    const desk = await bootTitleSync();
    const connectionId = await addLiveConnection(desk);

    // 1) Done & closed tasks untouched
    desk.session.workspaceTitles.set("ws_done", "Keep Done");
    const tDone = seedTask(desk, { title: "已结单任务", status: "done" });
    addRun(desk, { taskId: tDone.taskId, position: 0, connectionId, workspaceId: "ws_done", status: "delivered", createdByFolio: true });

    desk.session.workspaceTitles.set("ws_closed", "Keep Closed");
    const tClosed = seedTask(desk, { title: "已关闭任务", closedAt: "2026-12-23T07:01:00.000Z" });
    addRun(desk, { taskId: tClosed.taskId, position: 0, connectionId, workspaceId: "ws_closed", status: "delivered", createdByFolio: true });

    // 2) External session untouched
    desk.session.workspaceTitles.set("ws_ext", "Keep External");
    const tExt = seedTask(desk, { title: "外部接管任务" });
    addRun(desk, { taskId: tExt.taskId, position: 0, connectionId, workspaceId: "ws_ext", createdByFolio: false, externalSession: true });

    // 3) Shared workspace untouched
    desk.session.workspaceTitles.set("ws_shared", "Keep Shared");
    const tShA = seedTask(desk, { title: "共享 A" });
    const tShB = seedTask(desk, { title: "共享 B" });
    addRun(desk, { taskId: tShA.taskId, position: 0, connectionId, workspaceId: "ws_shared", createdByFolio: true });
    addRun(desk, { taskId: tShB.taskId, position: 0, connectionId, workspaceId: "ws_shared", createdByFolio: false });

    // 4) Intruded workspace untouched
    desk.session.workspaceTitles.set("ws_intruded", "Keep Intruded");
    const tInt = seedTask(desk, { title: "被侵入任务" });
    addRun(desk, { taskId: tInt.taskId, position: 0, connectionId, workspaceId: "ws_intruded", createdByFolio: true });
    desk.session.agents = [sampleAgent({ id: "agt_outsider", workspaceId: "ws_intruded", labels: {} })];
    desk.session.emitAgents();

    // 5) Stale endpoint_generation untouched
    desk.session.workspaceTitles.set("ws_stale", "Keep Stale");
    const tStale = seedTask(desk, { title: "旧世代任务" });
    addRun(desk, { taskId: tStale.taskId, position: 0, connectionId, workspaceId: "ws_stale", createdByFolio: true, endpointGeneration: 5 });

    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitles.get("ws_done")).toBe("Keep Done");
    expect(desk.session.workspaceTitles.get("ws_closed")).toBe("Keep Closed");
    expect(desk.session.workspaceTitles.get("ws_ext")).toBe("Keep External");
    expect(desk.session.workspaceTitles.get("ws_shared")).toBe("Keep Shared");
    expect(desk.session.workspaceTitles.get("ws_intruded")).toBe("Keep Intruded");
    expect(desk.session.workspaceTitles.get("ws_stale")).toBe("Keep Stale");

    // 6) deleteTask cleans ledger WITHOUT clearing remote title
    const tDel = seedTask(desk, { title: "将被删除的任务" });
    addRun(desk, { taskId: tDel.taskId, position: 0, connectionId, workspaceId: "ws_del", createdByFolio: true });
    await desk.workspaceTitleSync.flush();
    expect(desk.session.workspaceTitles.get("ws_del")).toBe("将被删除的任务");
    expect(desk.store.workspaceTitleState.listByTask(tDel.taskId)).toHaveLength(1);
    desk.session.workspaceTitleCalls.length = 0;
    desk.store.tasks.deleteTask(tDel.taskId);
    await desk.workspaceTitleSync.flush();
    expect(desk.store.workspaceTitleState.listByTask(tDel.taskId)).toEqual([]);
    expect(desk.session.workspaceTitles.get("ws_del")).toBe("将被删除的任务");
    expect(desk.session.workspaceTitleCalls).toEqual([]);

    // 7) endpoint_generation bump and deleteConnection clean ledger
    const tConn = seedTask(desk, { title: "连接清理任务" });
    addRun(desk, { taskId: tConn.taskId, position: 0, connectionId, workspaceId: "ws_conn", createdByFolio: true });
    await desk.workspaceTitleSync.flush();
    expect(desk.store.workspaceTitleState.listByConnection(connectionId).map((r) => r.workspace_id)).toEqual(["ws_conn"]);
    desk.store.connections.updateConnection(connectionId, { endpoint_generation: 1, updated_at: "2026-12-23T07:10:00.000Z" });
    expect(desk.store.workspaceTitleState.listByConnection(connectionId)).toEqual([]);

    const conn2 = await addLiveConnection(desk, "con_title_2");
    const tConn2 = seedTask(desk, { title: "删连接清理任务" });
    addRun(desk, { taskId: tConn2.taskId, position: 0, connectionId: conn2, workspaceId: "ws_conn2", createdByFolio: true });
    await desk.workspaceTitleSync.flush();
    expect(desk.store.workspaceTitleState.listByConnection(conn2)).toHaveLength(1);
    desk.store.connections.deleteConnection(conn2);
    expect(desk.store.workspaceTitleState.listByConnection(conn2)).toEqual([]);

    // 8) Remote failure degrades silently without adding activity noise
    const conn3 = await addLiveConnection(desk, "con_title_3");
    desk.session.failWorkspaceTitleInspect = new Error("transient error");
    const tFail = seedTask(desk, { title: "远端失败降级" });
    addRun(desk, { taskId: tFail.taskId, position: 0, connectionId: conn3, workspaceId: "ws_fail", createdByFolio: true });
    await desk.workspaceTitleSync.flush();
    expect(desk.store.collaboration.listActivity(tFail.taskId)).toEqual([]);
    expect(desk.store.workspaceTitleState.listByTask(tFail.taskId)).toEqual([]);
  });
});
