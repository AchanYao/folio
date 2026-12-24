import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { WorkspaceLabelSync } from "../server/domain/workspace-label-sync.js";
import { WorkspaceTitleSync } from "../server/domain/workspace-title-sync.js";
import type { WorkspaceLabelSyncPaseoPort, WorkspaceTitleSyncPaseoPort } from "../server/domain/ports/paseo.js";
import { FolioStore } from "../server/store/index.js";
import { savePaseoWorkspaceLabelSettings } from "../server/paseo-workspace-label-settings.js";
import { cleanup } from "./helpers.js";

const roots: string[] = [];
const stores: FolioStore[] = [];

afterEach(async () => {
  while (stores.length) stores.pop()?.close();
  while (roots.length) await cleanup(roots.pop()!);
});

async function makeStore(): Promise<FolioStore> {
  const root = await mkdtemp(path.join(tmpdir(), "folio-ws-deblock-"));
  roots.push(root);
  const store = new FolioStore(path.join(root, "desk.sqlite"));
  stores.push(store);
  store.tasks.ensureDefaultProject();
  const now = new Date().toISOString();
  store.connections.insertConnection({
    id: "con_1",
    name: "Host 1",
    url: "ws://127.0.0.1:6767/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 1,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: "srv_1",
    endpoint_generation: 1,
    created_at: now,
    updated_at: now,
  });
  return store;
}

function seedTaskWithWorkspace(
  store: FolioStore,
  input: {
    id: string;
    title: string;
    status: "in_progress" | "done" | "closed";
    workflowState: "running" | "completed" | "closed";
    workspaceId: string;
    createdByFolio?: 0 | 1;
    externalSession?: 0 | 1;
  },
): void {
  const now = new Date().toISOString();
  store.tasks.insertTask(buildTaskRow({
    id: input.id,
    project_id: DEFAULT_PROJECT_ID,
    title: input.title,
    owner_name: "人",
    reviewer_name: "人",
    status: input.status,
    workflow_state: input.workflowState,
    created_at: now,
    updated_at: now,
  }));
  const stageId = `stg_${input.id}`;
  store.transaction(() => {
    store.workflow.insertCustomTaskStages(input.id, [{
      position: 0,
      name: "执行",
      kind: "agent",
      prompt_template: "",
      connection_id: "con_1",
      cwd: "/work/app",
      provider: "codex/gpt-5",
      mode_id: null,
      thinking_option_id: null,
      model_candidates_json: "[]",
      isolate_workspace: 0,
      delay_seconds: null,
      wait_until: null,
      wait_until_time: null,
      wait_timezone: null,
      auto_advance: 1,
      default_reject_position: null,
      allow_agent_edit_task: 0,
      allow_agent_spawn_tasks: 0,
      allow_agent_edit_future_stages: 0,
      allow_agent_submit_setup_proposal: 0,
      allow_agent_dispatch: 0,
    }], now);
  });
  const actualStageId = store.workflow.listTaskStages(input.id)[0]!.id;
  store.runs.insertStageRun({
    id: `run_${stageId}`,
    task_id: input.id,
    task_stage_id: actualStageId,
    attempt: 1,
    kind: "agent",
    status: input.status === "in_progress" ? "running" : "delivered",
    connection_id: "con_1",
    paseo_agent_id: `agt_${input.id}`,
    paseo_agent_title: null,
    paseo_workspace_id: input.workspaceId,
    paseo_endpoint_generation: 1,
    provider: "codex/gpt-5",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: null,
    unreconciled_nonce: null,
    pending_switch_json: null,
    rejection_json: null,
    cwd: "/work/app",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: input.status === "in_progress" ? null : now,
    updated_at: now,
    auto_reject_parked: 0,
  });
  store.db.prepare("UPDATE stage_runs SET workspace_created_by_folio = ?, external_session = ? WHERE id = ?")
    .run(input.createdByFolio ?? 1, input.externalSession ?? 0, `run_${stageId}`);
}

describe("workspace label and title sync deblocking", () => {
  it("lists only active folio-owned non-external workspace tasks", async () => {
    const store = await makeStore();
    seedTaskWithWorkspace(store, { id: "tsk_active", title: "Active", status: "in_progress", workflowState: "running", workspaceId: "ws_active" });
    seedTaskWithWorkspace(store, { id: "tsk_done", title: "Done", status: "done", workflowState: "completed", workspaceId: "ws_done" });
    seedTaskWithWorkspace(store, { id: "tsk_closed", title: "Closed", status: "closed", workflowState: "closed", workspaceId: "ws_closed" });
    seedTaskWithWorkspace(store, { id: "tsk_ext", title: "External", status: "in_progress", workflowState: "running", workspaceId: "ws_ext", externalSession: 1 });
    seedTaskWithWorkspace(store, { id: "tsk_foreign", title: "Foreign", status: "in_progress", workflowState: "running", workspaceId: "ws_foreign", createdByFolio: 0 });

    expect(store.runs.listActiveTaskIdsWithWorkspace()).toEqual(["tsk_active"]);
    expect(store.runs.listActiveTaskIdsWithWorkspace("con_1")).toEqual(["tsk_active"]);
    expect(store.runs.listActiveTaskIdsWithWorkspace("con_other")).toEqual([]);
  });

  it("skips historical terminal tasks while preserving active mounts and terminal ledger cleanup", async () => {
    const store = await makeStore();
    savePaseoWorkspaceLabelSettings(store, {
      version: 0,
      enabled: true,
      rules: [
        {
          id: "source",
          enabled: true,
          labelName: "Folio-New",
          labelColor: "indigo",
          trigger: { kind: "source" },
        },
        {
          id: "attention",
          enabled: false,
          labelName: "需关注",
          labelColor: "amber",
          trigger: { kind: "inbox_attention" },
        },
      ],
    }, new Date().toISOString());

    // 100 terminal historical tasks with NO ledger rows
    for (let i = 0; i < 100; i += 1) {
      seedTaskWithWorkspace(store, {
        id: `tsk_hist_${i}`,
        title: `Historical ${i}`,
        status: i % 2 === 0 ? "done" : "closed",
        workflowState: i % 2 === 0 ? "completed" : "closed",
        workspaceId: `ws_hist_${i}`,
      });
    }
    // 1 terminal task WITH an existing ledger row for a renamed source label
    seedTaskWithWorkspace(store, {
      id: "tsk_ledger_done",
      title: "Done with ledger",
      status: "done",
      workflowState: "completed",
      workspaceId: "ws_ledger_done",
    });
    store.workspaceLabelState.upsert({
      connection_id: "con_1",
      endpoint_generation: 1,
      workspace_id: "ws_ledger_done",
      slot: "source",
      task_id: "tsk_ledger_done",
      label_name: "Folio-Old",
      mounted_by_folio: 1,
      attention_cycle_key: null,
      suppressed_cycle_key: null,
      updated_at: new Date().toISOString(),
    });
    // 1 active task
    seedTaskWithWorkspace(store, {
      id: "tsk_live",
      title: "Live active task",
      status: "in_progress",
      workflowState: "running",
      workspaceId: "ws_live",
    });

    const listRunsSpy = vi.spyOn(store.runs, "listStageRuns");
    const inspectedLabels: string[] = [];
    const setLabels: Array<{ workspaceId: string; name: string; assigned: boolean }> = [];
    const labelBridge: WorkspaceLabelSyncPaseoPort = {
      isLive: () => true,
      workflowConnectionState: () => ({ phase: "connected", ready: true, error: null, errorCode: null, reason: null, retryAttempt: 0 }),
      supportsWorkspaceLabels: () => true,
      cachedAgents: () => [
        { id: "agt_tsk_live", workspaceId: "ws_live", status: "running", labels: { "folio.task_id": "tsk_live" } },
        { id: "agt_tsk_ledger_done", workspaceId: "ws_ledger_done", status: "idle", labels: { "folio.task_id": "tsk_ledger_done" } },
      ] as unknown as ReturnType<WorkspaceLabelSyncPaseoPort["cachedAgents"]>,
      inspectWorkspaceLabels: async (_conn, wsId) => {
        inspectedLabels.push(wsId);
        return { found: true, labels: wsId === "ws_ledger_done" ? ["Folio-Old"] : [] };
      },
      setWorkspaceLabel: async (_conn, wsId, spec, assigned) => {
        setLabels.push({ workspaceId: wsId, name: spec.name, assigned });
        return { found: true, label: spec, workspaceLabels: assigned ? [spec.name] : [] };
      },
      onWorkflowConnectionState: () => () => undefined,
      onAgentsUpdate: () => () => undefined,
      track: () => undefined,
      knownSecrets: () => [],
    };
    const labelSync = new WorkspaceLabelSync(store, labelBridge, { debounceMs: 0 });
    try {
      labelSync.reconcileAll();
      await labelSync.flush();
      expect(inspectedLabels.sort()).toEqual(["ws_ledger_done", "ws_live"]);
      expect(setLabels).toContainEqual({ workspaceId: "ws_live", name: "Folio-New", assigned: true });
      expect(setLabels).toContainEqual({ workspaceId: "ws_ledger_done", name: "Folio-Old", assigned: false });
      expect(setLabels).toContainEqual({ workspaceId: "ws_ledger_done", name: "Folio-New", assigned: true });
      const histLookups = listRunsSpy.mock.calls.filter(([id]) => String(id).startsWith("tsk_hist_"));
      expect(histLookups).toHaveLength(0);

      // Reconcile connection also skips historical terminal tasks
      listRunsSpy.mockClear();
      inspectedLabels.length = 0;
      labelSync.reconcileConnection("con_1");
      await labelSync.flush();
      expect(listRunsSpy.mock.calls.filter(([id]) => String(id).startsWith("tsk_hist_"))).toHaveLength(0);
    } finally {
      await labelSync.close();
    }

    // WorkspaceTitleSync skips all terminal tasks (even with ledger rows) and syncs active titles
    const titleListRunsSpy = vi.spyOn(store.runs, "listStageRuns");
    titleListRunsSpy.mockClear();
    const setTitles: Array<{ workspaceId: string; title: string }> = [];
    const titleBridge: WorkspaceTitleSyncPaseoPort = {
      isLive: () => true,
      workflowConnectionState: () => ({ phase: "connected", ready: true, error: null, errorCode: null, reason: null, retryAttempt: 0 }),
      cachedAgents: () => [
        { id: "agt_tsk_live", workspaceId: "ws_live", status: "running", labels: { "folio.task_id": "tsk_live" } },
      ] as unknown as ReturnType<WorkspaceTitleSyncPaseoPort["cachedAgents"]>,
      inspectWorkspaceTitle: async () => ({ found: true, title: "Old" }),
      setWorkspaceTitle: async (_conn, wsId, title) => {
        setTitles.push({ workspaceId: wsId, title });
        return { found: true, title };
      },
      onWorkflowConnectionState: () => () => undefined,
      onAgentsUpdate: () => () => undefined,
      track: () => undefined,
      knownSecrets: () => [],
    };
    const titleSync = new WorkspaceTitleSync(store, titleBridge, { debounceMs: 0 });
    try {
      titleSync.reconcileConnection("con_1");
      await titleSync.flush();
      expect(setTitles).toEqual([{ workspaceId: "ws_live", title: "Live active task" }]);
      expect(titleListRunsSpy.mock.calls.filter(([id]) => String(id).startsWith("tsk_hist_"))).toHaveLength(0);
      expect(titleListRunsSpy.mock.calls.filter(([id]) => id === "tsk_ledger_done")).toHaveLength(0);
    } finally {
      await titleSync.close();
    }
  });

  it("chunks large active target dispatches across ticks and drains completely on flush and close", async () => {
    const store = await makeStore();
    for (let i = 0; i < 40; i += 1) {
      seedTaskWithWorkspace(store, {
        id: `tsk_many_${i}`,
        title: `Task ${i}`,
        status: "in_progress",
        workflowState: "running",
        workspaceId: `ws_many_${i}`,
      });
    }
    const touched: string[] = [];
    const titleBridge: WorkspaceTitleSyncPaseoPort = {
      isLive: () => true,
      workflowConnectionState: () => ({ phase: "connected", ready: true, error: null, errorCode: null, reason: null, retryAttempt: 0 }),
      cachedAgents: () => Array.from({ length: 40 }, (_, i) => ({
        id: `agt_tsk_many_${i}`,
        workspaceId: `ws_many_${i}`,
        status: "running",
        labels: { "folio.task_id": `tsk_many_${i}` },
      })) as unknown as ReturnType<WorkspaceTitleSyncPaseoPort["cachedAgents"]>,
      inspectWorkspaceTitle: async () => ({ found: true, title: "" }),
      setWorkspaceTitle: async (_conn, wsId) => {
        touched.push(wsId);
        return { found: true, title: "ok" };
      },
      onWorkflowConnectionState: () => () => undefined,
      onAgentsUpdate: () => () => undefined,
      track: () => undefined,
      knownSecrets: () => [],
    };
    const titleSync = new WorkspaceTitleSync(store, titleBridge, { debounceMs: 0 });
    try {
      titleSync.reconcileAll();
      await titleSync.flush();
      expect(touched).toHaveLength(40);
    } finally {
      await titleSync.close();
    }
  });
});
