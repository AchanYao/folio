import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { TaskPriority, TaskStatus, WorkflowState } from "@shared/vocab.js";
import { buildInbox } from "../server/domain/inbox.js";
import {
  INBOX_LEDGER_SEEDED_SETTING,
  reconcileAllInboxNotifications,
  reconcileInboxNotificationTasks,
  seedInboxNotificationLedgerIfNeeded,
} from "../server/domain/inbox-reconcile.js";
import {
  CREATE_RETRY_EXHAUSTED,
  UNRECONCILED_SPAWN_KIND,
  UNRECONCILED_UNKNOWN_OUTCOME_BODY,
  UNRECONCILED_UNSUPPORTED_BODY,
} from "../server/domain/workflow/rules.js";
import { FolioStore } from "../server/store/index.js";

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

function explainDetails(db: Database.Database, sql: string, ...args: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(" | ");
}

function makeFallbackStore(store: FolioStore): FolioStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "inbox") return undefined;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function insertProject(store: FolioStore, id: string, name = `Project ${id}`, ts = "2026-12-20T00:00:00.000Z"): void {
  store.tasks.insertProject({ id, name, summary: "", created_at: ts, updated_at: ts });
}

function insertTask(
  store: FolioStore,
  input: {
    id: string;
    projectId: string;
    title?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    workflowState?: WorkflowState;
    templateId?: string | null;
    currentStageId?: string | null;
    currentRunId?: string | null;
    maxRejects?: number;
    autoRejectCount?: number;
    closedAt?: string | null;
    createdAt?: string;
    updatedAt?: string;
    description?: string;
  },
): void {
  const createdAt = input.createdAt ?? "2026-12-20T00:00:00.000Z";
  const updatedAt = input.updatedAt ?? createdAt;
  store.tasks.insertTask({
    id: input.id,
    project_id: input.projectId,
    title: input.title ?? input.id,
    description: input.description ?? "",
    status: input.status ?? "backlog",
    priority: input.priority ?? "none",
    owner_type: "human",
    owner_name: "User",
    owner_agent_key: null,
    reviewer_name: "User",
    next_action: "",
    acceptance_criteria: "",
    template_id: input.templateId ?? null,
    current_stage_id: input.currentStageId ?? null,
    workflow_state: input.workflowState ?? "idle",
    max_rejects: input.maxRejects ?? 3,
    created_at: createdAt,
    updated_at: updatedAt,
  });
  if (input.currentRunId !== undefined || input.autoRejectCount !== undefined || input.closedAt !== undefined) {
    store.db.prepare(
      "UPDATE tasks SET current_run_id = ?, auto_reject_count = ?, closed_at = ? WHERE id = ?",
    ).run(input.currentRunId ?? null, input.autoRejectCount ?? 0, input.closedAt ?? null, input.id);
  }
}

function insertStage(
  store: FolioStore,
  input: {
    id: string;
    taskId: string;
    position: number;
    name?: string;
    kind?: "agent" | "human_only" | "delay";
    status?: "pending" | "active" | "delivered" | "skipped";
    timeoutEscalation?: "inbox" | "inbox_and_notify" | null;
    archivedAt?: string | null;
  },
): void {
  const ts = "2026-12-20T00:00:00.000Z";
  store.db.prepare(
    `INSERT INTO task_stages(
       id, task_id, source_stage_id, position, name, kind, prompt_template,
       model_candidates_json, isolate_workspace, auto_advance, timeout_escalation,
       status, archived_at, created_at, updated_at
     ) VALUES (?, ?, NULL, ?, ?, ?, ?, '[]', 0, 1, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.taskId,
    input.position,
    input.name ?? `Stage ${input.position}`,
    input.kind ?? "agent",
    "p".repeat(1000),
    input.timeoutEscalation ?? null,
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
    kind?: "agent" | "human_only" | "delay";
    status: "starting" | "running" | "waiting_human" | "awaiting_delivery" | "error";
    connectionId?: string | null;
    agentId?: string | null;
    agentTitle?: string | null;
    endpointGeneration?: number;
    spawnNonce?: string | null;
    unreconciledNonce?: string | null;
    error?: string | null;
    sessionFailure?: "archived" | "missing" | "not_resumable" | "invalid_workspace" | null;
    unreachableAt?: string | null;
    unreachableReason?: string | null;
    runtimeInterruptedJson?: string | null;
    timeoutEscalatedAt?: string | null;
    timeoutEscalationCount?: number;
    autoRejectParked?: number;
    startedAt?: string;
    finishedAt?: string | null;
    updatedAt?: string;
  },
): void {
  const startedAt = input.startedAt ?? "2026-12-20T01:00:00.000Z";
  const updatedAt = input.updatedAt ?? startedAt;
  store.runs.insertStageRun({
    id: input.id,
    task_id: input.taskId,
    task_stage_id: input.stageId,
    attempt: 1,
    kind: input.kind ?? "agent",
    status: input.status,
    connection_id: input.connectionId ?? null,
    paseo_agent_id: input.agentId ?? null,
    paseo_agent_title: input.agentTitle ?? null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: input.endpointGeneration ?? 0,
    provider: "antigravity/gemini-helium",
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: input.spawnNonce ?? null,
    unreconciled_nonce: input.unreconciledNonce ?? null,
    pending_switch_json: null,
    cwd: "/tmp/repo",
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: "m".repeat(500),
    error: input.error ?? null,
    started_at: startedAt,
    finished_at: input.finishedAt ?? null,
    updated_at: updatedAt,
    auto_reject_parked: input.autoRejectParked ?? 0,
  });
  if (
    input.sessionFailure !== undefined
    || input.unreachableAt !== undefined
    || input.unreachableReason !== undefined
    || input.runtimeInterruptedJson !== undefined
    || input.timeoutEscalatedAt !== undefined
    || input.timeoutEscalationCount !== undefined
  ) {
    store.db.prepare(
      `UPDATE stage_runs
          SET paseo_session_failure = ?,
              paseo_unreachable_at = ?,
              paseo_unreachable_reason = ?,
              runtime_interrupted_json = ?,
              timeout_escalated_at = ?,
              timeout_escalation_count = ?
        WHERE id = ?`,
    ).run(
      input.sessionFailure ?? null,
      input.unreachableAt ?? null,
      input.unreachableReason ?? null,
      input.runtimeInterruptedJson ?? null,
      input.timeoutEscalatedAt ?? null,
      input.timeoutEscalationCount ?? 0,
      input.id,
    );
  }
}

function insertDispatch(
  store: FolioStore,
  input: {
    id: string;
    taskId: string;
    state: "permission" | "unknown" | "timeout" | "error" | "turn_finished" | "running";
    agentTitle?: string;
    createdAt: string;
    updatedAt?: string;
  },
): void {
  store.tasks.insertDispatch({
    id: input.id,
    task_id: input.taskId,
    connection_id: "con_1",
    agent_id: `agt_${input.id}`,
    agent_title: input.agentTitle ?? `Agent ${input.id}`,
    idempotency_key: `idem_${input.id}`,
    message_id: `msg_${input.id}`,
    prompt: "x".repeat(500),
    state: input.state,
    paseo_status: null,
    last_message: null,
    error: null,
    allow_interrupt: 0,
    created_at: input.createdAt,
    updated_at: input.updatedAt ?? input.createdAt,
  });
}

function insertActivity(store: FolioStore, id: string, taskId: string, kind: string, createdAt: string, body = ""): void {
  store.collaboration.insertActivity({
    id,
    task_id: taskId,
    actor_type: "system",
    actor_name: "Folio",
    kind,
    body,
    created_at: createdAt,
  });
}

function insertReviewBrief(
  store: FolioStore,
  input: {
    id: string;
    taskId: string;
    stageId: string | null;
    status: "pending_review" | "revision_requested";
    rev?: number;
    updatedAt: string;
    title?: string;
    bottomLine?: string;
    openAnnotations?: number;
    addressedAnnotations?: number;
  },
): void {
  const rev = input.rev ?? 1;
  store.reviewBriefs.insertBrief({
    id: input.id,
    task_id: input.taskId,
    task_stage_id: input.stageId,
    kind: "decision",
    latest_rev: rev,
    next_annotation_seq: 1 + (input.openAnnotations ?? 0) + (input.addressedAnnotations ?? 0),
    status: input.status,
    active_run_id: null,
    approval_effect: "complete_stage",
    created_at: input.updatedAt,
    updated_at: input.updatedAt,
  });
  store.reviewBriefs.insertRevision({
    brief_id: input.id,
    rev,
    task_id: input.taskId,
    stage_run_id: null,
    approval_effect: "complete_stage",
    title: input.title ?? `Brief ${input.id}`,
    bottom_line: input.bottomLine ?? `Summary for ${input.id}`,
    sections_json: JSON.stringify([{ id: "s1", heading: "H1", body: "b".repeat(1000) }]),
    decisions_json: JSON.stringify([{ id: "d1", prompt: "Pick", options: [{ id: "o1", label: "A", pros: [], cons: [] }, { id: "o2", label: "B", pros: [], cons: [] }] }]),
    attachment_ids_json: null,
    change_summary: "",
    addressed_annotation_ids_json: "[]",
    outcome: null,
    outcome_by: null,
    outcome_at: null,
    outcome_note: "",
    outcome_comment_id: null,
    actor_type: "agent",
    actor_name: "Agent",
    created_at: input.updatedAt,
  });
  for (let i = 0; i < (input.openAnnotations ?? 0); i += 1) {
    store.reviewBriefs.insertAnnotation({
      id: `${input.id}_ao_${i}`,
      brief_id: input.id,
      task_id: input.taskId,
      short_id: `a${i + 1}`,
      rev,
      anchor_type: "section",
      section_id: "s1",
      section_heading: "H1",
      quote: "",
      body: "open note",
      status: "open",
      submitted_mode: "ask",
      submitted_comment_id: null,
      addressed_in_rev: null,
      addressed_at: null,
      addressed_by: null,
      actor_type: "human",
      actor_name: "User",
      created_at: input.updatedAt,
      updated_at: input.updatedAt,
    });
  }
  for (let i = 0; i < (input.addressedAnnotations ?? 0); i += 1) {
    store.reviewBriefs.insertAnnotation({
      id: `${input.id}_ad_${i}`,
      brief_id: input.id,
      task_id: input.taskId,
      short_id: `a${10 + i}`,
      rev,
      anchor_type: "section",
      section_id: "s1",
      section_heading: "H1",
      quote: "",
      body: "addressed note",
      status: "addressed",
      submitted_mode: "reject",
      submitted_comment_id: null,
      addressed_in_rev: rev,
      addressed_at: input.updatedAt,
      addressed_by: "Agent",
      actor_type: "human",
      actor_name: "User",
      created_at: input.updatedAt,
      updated_at: input.updatedAt,
    });
  }
}

function seedAllReasonsFixture(store: FolioStore): void {
  insertProject(store, "prj_inbox", "Folio");
  insertProject(store, "prj_other", "Other");
  store.connections.insertConnection({
    id: "con_1",
    name: "Mac",
    url: "ws://127.0.0.1:9/ws",
    transport: "direct",
    relay_security: null,
    watch_enabled: 0,
    inject_folio_mcp: 1,
    system_prompt: "",
    server_id: "srv_1",
    endpoint_generation: 2,
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
  });

  // Closed & done upstream tasks for dependency/wait cases.
  insertTask(store, { id: "tsk_up_closed_1", projectId: "prj_other", title: "Closed Upstream 1", status: "closed", workflowState: "closed", closedAt: "2026-12-20T02:00:00.000Z" });
  insertTask(store, { id: "tsk_up_closed_2", projectId: "prj_other", title: "Closed Upstream 2", status: "closed", workflowState: "closed", closedAt: "2026-12-20T01:30:00.000Z" });
  insertTask(store, { id: "tsk_up_done", projectId: "prj_other", title: "Done Upstream", status: "done", workflowState: "completed" });
  insertTask(store, { id: "tsk_up_open", projectId: "prj_other", title: "Open Upstream", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_up_open_arch", taskId: "tsk_up_open", position: 0, name: "Archived Stage", archivedAt: "2026-12-20T01:00:00.000Z" });
  insertStage(store, { id: "stg_up_open_live", taskId: "tsk_up_open", position: 1, name: "Live Stage", status: "delivered" });

  // 1. upstream_closed (with two closed upstreams, earliest closed_at wins waitingSince)
  insertTask(store, { id: "tsk_r_upstream_closed", projectId: "prj_inbox", title: "Upstream closed", status: "in_progress", priority: "urgent", workflowState: "waiting_dependencies", createdAt: "2026-12-20T01:00:00.000Z" });
  store.tasks.insertTaskLink({ id: "lnk_uc_1", source_task_id: "tsk_up_closed_1", target_task_id: "tsk_r_upstream_closed", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T01:01:00.000Z" });
  store.tasks.insertTaskLink({ id: "lnk_uc_2", source_task_id: "tsk_up_closed_2", target_task_id: "tsk_r_upstream_closed", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T01:02:00.000Z" });

  // 2. stage_wait_blocked covering target_done, target_closed, target_deleted, stage_missing
  insertTask(store, { id: "tsk_r_wait_blocked", projectId: "prj_inbox", title: "Wait blocked", status: "in_progress", priority: "high", workflowState: "waiting_dependencies", createdAt: "2026-12-20T01:05:00.000Z" });
  insertStage(store, { id: "stg_wb", taskId: "tsk_r_wait_blocked", position: 0, name: "Wait Stage", status: "active" });
  store.tasks.updateTask("tsk_r_wait_blocked", { current_stage_id: "stg_wb", updated_at: "2026-12-20T01:05:00.000Z" });
  store.workflow.insertStageWait(
    {
      id: "wait_1",
      task_id: "tsk_r_wait_blocked",
      task_stage_id: "stg_wb",
      stage_run_id: "run_wb_prev",
      reason: "blocked wait",
      status: "active",
      created_after_seq: 0,
      resumed_run_id: null,
      created_at: "2026-12-20T02:10:00.000Z",
      updated_at: "2026-12-20T02:15:00.000Z",
      satisfied_at: null,
      canceled_at: null,
    },
    [
      { id: "wc_1", wait_id: "wait_1", target_task_id: "tsk_up_done", target_title: "Done Upstream", target_stage_id: null, event_type: "task.closed", satisfied_at: null, event_seq: null, event_at: null, summary_json: null },
      { id: "wc_2", wait_id: "wait_1", target_task_id: "tsk_up_closed_1", target_title: "Closed Upstream 1", target_stage_id: null, event_type: "task.done", satisfied_at: null, event_seq: null, event_at: null, summary_json: null },
      { id: "wc_3", wait_id: "wait_1", target_task_id: "tsk_deleted_xyz", target_title: "Deleted Target", target_stage_id: null, event_type: "task.done", satisfied_at: null, event_seq: null, event_at: null, summary_json: null },
      { id: "wc_4", wait_id: "wait_1", target_task_id: "tsk_up_open", target_title: "Open Upstream", target_stage_id: "stg_up_open_arch", event_type: "stage.delivered", satisfied_at: null, event_seq: null, event_at: null, summary_json: null },
      { id: "wc_5", wait_id: "wait_1", target_task_id: "tsk_up_open", target_title: "Open Upstream", target_stage_id: "stg_up_open_live", event_type: "stage.delivered", satisfied_at: "2026-12-20T02:11:00.000Z", event_seq: 1, event_at: "2026-12-20T02:11:00.000Z", summary_json: null },
    ],
  );

  // 3. paseo_unreachable (known Chinese reason + custom reason)
  insertTask(store, { id: "tsk_r_outage_known", projectId: "prj_inbox", title: "Outage known", status: "blocked", workflowState: "blocked" });
  insertStage(store, { id: "stg_outage_1", taskId: "tsk_r_outage_known", position: 0, name: "Run", status: "active" });
  insertRun(store, {
    id: "run_outage_1", taskId: "tsk_r_outage_known", stageId: "stg_outage_1", status: "running",
    unreachableAt: "2026-12-20T03:00:00.000Z", unreachableReason: "与 Paseo 通信中断：连接超时。",
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_outage_1", "run_outage_1", "tsk_r_outage_known");

  insertTask(store, { id: "tsk_r_outage_custom", projectId: "prj_inbox", title: "Outage custom", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_outage_2", taskId: "tsk_r_outage_custom", position: 0, name: "Run", status: "active" });
  insertRun(store, {
    id: "run_outage_2", taskId: "tsk_r_outage_custom", stageId: "stg_outage_2", status: "starting",
    unreachableAt: "2026-12-20T03:01:00.000Z", unreachableReason: "transport 1006",
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_outage_2", "run_outage_2", "tsk_r_outage_custom");

  // 4. permission: (a) observedPermissions, (b) dispatch only, (c) dispatch + observedPermissions together (cycleKey nuance!), (d) workflow_state blocked
  insertTask(store, { id: "tsk_r_perm_obs", projectId: "prj_inbox", title: "Perm obs", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_po", taskId: "tsk_r_perm_obs", position: 0, name: "Build", status: "active" });
  insertRun(store, {
    id: "run_po", taskId: "tsk_r_perm_obs", stageId: "stg_po", status: "running",
    connectionId: "con_1", agentId: "agt_po", agentTitle: "Builder", endpointGeneration: 2,
    startedAt: "2026-12-20T01:00:00.000Z",
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_po", "run_po", "tsk_r_perm_obs");
  store.db.prepare("INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)").run(
    "con_1", "agt_po", JSON.stringify({ pendingPermissions: [{ title: "Approve shell" }] }), "2026-12-20T03:10:00.000Z",
  );
  insertActivity(store, "act_po_1", "tsk_r_perm_obs", "permission", "2026-12-20T03:05:00.000Z");

  insertTask(store, { id: "tsk_r_perm_disp", projectId: "prj_inbox", title: "Perm disp", status: "in_progress", workflowState: "idle" });
  insertDispatch(store, { id: "dsp_p1", taskId: "tsk_r_perm_disp", state: "permission", agentTitle: "Helper 1", createdAt: "2026-12-20T03:20:00.000Z", updatedAt: "2026-12-20T03:25:00.000Z" });
  insertDispatch(store, { id: "dsp_p2", taskId: "tsk_r_perm_disp", state: "permission", agentTitle: "Helper 2", createdAt: "2026-12-20T03:21:00.000Z", updatedAt: "2026-12-20T03:22:00.000Z" });

  // Both dispatch permission AND observedPermissions: workflowPermission wins cycleKey!
  insertTask(store, { id: "tsk_r_perm_both", projectId: "prj_inbox", title: "Perm both", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_pb", taskId: "tsk_r_perm_both", position: 0, name: "Both", status: "active" });
  insertRun(store, {
    id: "run_pb", taskId: "tsk_r_perm_both", stageId: "stg_pb", status: "running",
    connectionId: "con_1", agentId: "agt_pb", endpointGeneration: 2,
    startedAt: "2026-12-20T01:00:00.000Z",
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_pb", "run_pb", "tsk_r_perm_both");
  store.db.prepare("INSERT INTO agent_observations(connection_id, agent_id, payload_json, observed_at) VALUES (?, ?, ?, ?)").run(
    "con_1", "agt_pb", JSON.stringify({ pendingPermissions: [{ title: "Need approval" }] }), "2026-12-20T03:10:00.000Z",
  );
  insertDispatch(store, { id: "dsp_pb", taskId: "tsk_r_perm_both", state: "permission", agentTitle: "Helper Both", createdAt: "2026-12-20T03:11:00.000Z" });

  // 5. stage_timeout
  insertTask(store, { id: "tsk_r_timeout", projectId: "prj_inbox", title: "Timeout", status: "in_progress", priority: "medium", workflowState: "running" });
  insertStage(store, { id: "stg_to", taskId: "tsk_r_timeout", position: 0, name: "Slow", timeoutEscalation: "inbox_and_notify", status: "active" });
  insertRun(store, {
    id: "run_to", taskId: "tsk_r_timeout", stageId: "stg_to", status: "running",
    timeoutEscalatedAt: "2026-12-20T04:00:00.000Z", timeoutEscalationCount: 2,
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_to", "run_to", "tsk_r_timeout");

  // 6. blocked (manual board block)
  insertTask(store, { id: "tsk_r_blocked", projectId: "prj_inbox", title: "Blocked", status: "blocked", workflowState: "idle" });
  insertActivity(store, "act_blk", "tsk_r_blocked", "human_blocked", "2026-12-20T04:10:00.000Z");

  // 7. needs_check: dispatch error + 3 unreconciled_nonce body variants
  insertTask(store, { id: "tsk_r_nc_disp", projectId: "prj_inbox", title: "NC dispatch", status: "in_progress", workflowState: "idle" });
  insertDispatch(store, { id: "dsp_nc", taskId: "tsk_r_nc_disp", state: "timeout", agentTitle: "Timeout Agent", createdAt: "2026-12-20T04:20:00.000Z" });

  const ncVariants: Array<[string, string]> = [
    ["tsk_r_nc_unknown", UNRECONCILED_UNKNOWN_OUTCOME_BODY],
    ["tsk_r_nc_unsup", UNRECONCILED_UNSUPPORTED_BODY],
    ["tsk_r_nc_other", "other message"],
  ];
  for (const [tid, body] of ncVariants) {
    insertTask(store, { id: tid, projectId: "prj_inbox", title: tid, status: "in_progress", workflowState: "running" });
    insertStage(store, { id: `stg_${tid}`, taskId: tid, position: 0, name: "Launch", status: "active" });
    insertRun(store, {
      id: `run_${tid}`, taskId: tid, stageId: `stg_${tid}`, status: "starting",
      spawnNonce: "n1", unreconciledNonce: "n1", startedAt: "2026-12-20T04:25:00.000Z",
    });
    store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run(`stg_${tid}`, `run_${tid}`, tid);
    insertActivity(store, `act_${tid}`, tid, UNRECONCILED_SPAWN_KIND, "2026-12-20T04:26:00.000Z", body);
  }

  // 8. workflow_failed: sessionFailure, CREATE_RETRY_EXHAUSTED, generic
  insertTask(store, { id: "tsk_r_fail_sess", projectId: "prj_inbox", title: "Fail session", status: "blocked", workflowState: "failed" });
  insertStage(store, { id: "stg_fs", taskId: "tsk_r_fail_sess", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_fs", taskId: "tsk_r_fail_sess", stageId: "stg_fs", status: "error", sessionFailure: "archived", finishedAt: "2026-12-20T04:30:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_fs", "run_fs", "tsk_r_fail_sess");

  insertTask(store, { id: "tsk_r_fail_retry", projectId: "prj_inbox", title: "Fail retry", status: "blocked", workflowState: "failed" });
  insertStage(store, { id: "stg_fr", taskId: "tsk_r_fail_retry", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_fr", taskId: "tsk_r_fail_retry", stageId: "stg_fr", status: "error", error: `${CREATE_RETRY_EXHAUSTED} extra`, finishedAt: "2026-12-20T04:31:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_fr", "run_fr", "tsk_r_fail_retry");

  insertTask(store, { id: "tsk_r_fail_gen", projectId: "prj_inbox", title: "Fail generic", status: "blocked", workflowState: "failed" });
  insertStage(store, { id: "stg_fg", taskId: "tsk_r_fail_gen", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_fg", taskId: "tsk_r_fail_gen", stageId: "stg_fg", status: "error", error: "boom", finishedAt: "2026-12-20T04:32:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_fg", "run_fg", "tsk_r_fail_gen");

  // 9. execution_error
  insertTask(store, { id: "tsk_r_exec_err", projectId: "prj_inbox", title: "Exec err", status: "in_progress", workflowState: "awaiting_delivery" });
  insertStage(store, { id: "stg_ee", taskId: "tsk_r_exec_err", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_ee", taskId: "tsk_r_exec_err", stageId: "stg_ee", status: "awaiting_delivery", error: "disk full", startedAt: "2026-12-20T04:35:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_ee", "run_ee", "tsk_r_exec_err");
  insertActivity(store, "act_ee", "tsk_r_exec_err", "execution_error", "2026-12-20T04:36:00.000Z");

  // 10. runtime_interrupted (valid JSON + invalid JSON fallback)
  insertTask(store, { id: "tsk_r_ri_json", projectId: "prj_inbox", title: "RI json", status: "in_progress", workflowState: "awaiting_delivery" });
  insertStage(store, { id: "stg_ri1", taskId: "tsk_r_ri_json", position: 0, name: "Dev", status: "active" });
  insertRun(store, {
    id: "run_ri1", taskId: "tsk_r_ri_json", stageId: "stg_ri1", status: "awaiting_delivery",
    runtimeInterruptedJson: JSON.stringify({ cause: "unsafe_tool", toolName: "edit_file", detail: "write", attempts: 1, maxAttempts: 2, at: "2026-12-20T04:40:00.000Z" }),
    startedAt: "2026-12-20T04:38:00.000Z",
  });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_ri1", "run_ri1", "tsk_r_ri_json");
  insertActivity(store, "act_ri1", "tsk_r_ri_json", "runtime_interrupted_resume_failed", "2026-12-20T04:41:00.000Z");

  insertTask(store, { id: "tsk_r_ri_bad", projectId: "prj_inbox", title: "RI bad", status: "in_progress", workflowState: "awaiting_delivery" });
  insertStage(store, { id: "stg_ri2", taskId: "tsk_r_ri_bad", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_ri2", taskId: "tsk_r_ri_bad", stageId: "stg_ri2", status: "awaiting_delivery", runtimeInterruptedJson: "{broken" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_ri2", "run_ri2", "tsk_r_ri_bad");

  // 11. awaiting_delivery (normal + legacy agent waiting_human)
  insertTask(store, { id: "tsk_r_ad", projectId: "prj_inbox", title: "Awaiting delivery", status: "in_progress", workflowState: "awaiting_delivery" });
  insertStage(store, { id: "stg_ad", taskId: "tsk_r_ad", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_ad", taskId: "tsk_r_ad", stageId: "stg_ad", status: "awaiting_delivery", startedAt: "2026-12-20T04:45:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_ad", "run_ad", "tsk_r_ad");
  insertActivity(store, "act_ad", "tsk_r_ad", "paseo_runtime_collected", "2026-12-20T04:46:00.000Z");

  insertTask(store, { id: "tsk_r_ad_legacy", projectId: "prj_inbox", title: "Legacy idle", status: "awaiting_review", workflowState: "waiting_human" });
  insertStage(store, { id: "stg_adl", taskId: "tsk_r_ad_legacy", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_adl", taskId: "tsk_r_ad_legacy", stageId: "stg_adl", status: "waiting_human", autoRejectParked: 0 });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_adl", "run_adl", "tsk_r_ad_legacy");

  // 12. awaiting_review variants: pendingBrief, deliveredFinal (open & gated), parked hard/soft, human_only, unstaged turn_finished
  insertTask(store, { id: "tsk_r_rev_brief", projectId: "prj_inbox", title: "Pending brief", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_rb", taskId: "tsk_r_rev_brief", position: 0, name: "Design", status: "active" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ? WHERE id = ?").run("stg_rb", "tsk_r_rev_brief");
  insertReviewBrief(store, { id: "brf_1", taskId: "tsk_r_rev_brief", stageId: "stg_rb", status: "pending_review", updatedAt: "2026-12-20T05:00:00.000Z", openAnnotations: 2, addressedAnnotations: 1 });

  insertTask(store, { id: "tsk_r_rev_final_ok", projectId: "prj_inbox", title: "Final delivered OK", status: "awaiting_review", workflowState: "waiting_human" });
  insertStage(store, { id: "stg_rf0", taskId: "tsk_r_rev_final_ok", position: 0, name: "Prep", status: "delivered" });
  insertStage(store, { id: "stg_rf1", taskId: "tsk_r_rev_final_ok", position: 1, name: "Final", status: "delivered" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ? WHERE id = ?").run("stg_rf1", "tsk_r_rev_final_ok");
  insertActivity(store, "act_rfok", "tsk_r_rev_final_ok", "stage_delivered", "2026-12-20T05:05:00.000Z");

  insertTask(store, { id: "tsk_r_rev_final_prop", projectId: "prj_inbox", title: "Final gated by proposal", status: "awaiting_review", workflowState: "waiting_human" });
  insertStage(store, { id: "stg_rfp", taskId: "tsk_r_rev_final_prop", position: 0, name: "Final", status: "delivered" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ? WHERE id = ?").run("stg_rfp", "tsk_r_rev_final_prop");
  store.setupProposals.insertSetupProposal({
    id: "prop_1", task_id: "tsk_r_rev_final_prop", revision: 1, stage_run_id: null, status: "pending_confirmation",
    summary: "s", payload_json: "{}", selection_json: null, results_json: null,
    submitted_by_type: "agent", submitted_by_name: "A", applied_by_name: null, applied_at: null,
    created_at: "2026-12-20T05:06:00.000Z", updated_at: "2026-12-20T05:06:00.000Z",
  });

  insertTask(store, { id: "tsk_r_rev_final_brf", projectId: "prj_inbox", title: "Final gated by brief", status: "awaiting_review", workflowState: "waiting_human" });
  insertStage(store, { id: "stg_rfb", taskId: "tsk_r_rev_final_brf", position: 0, name: "Final", status: "delivered" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ? WHERE id = ?").run("stg_rfb", "tsk_r_rev_final_brf");
  insertReviewBrief(store, { id: "brf_rev", taskId: "tsk_r_rev_final_brf", stageId: "stg_rfb", status: "revision_requested", updatedAt: "2026-12-20T05:07:00.000Z" });

  insertTask(store, { id: "tsk_r_rev_parked", projectId: "prj_inbox", title: "Parked hard", status: "awaiting_review", workflowState: "waiting_human", maxRejects: 2, autoRejectCount: 4 });
  insertStage(store, { id: "stg_rp", taskId: "tsk_r_rev_parked", position: 0, name: "Review", status: "active" });
  insertRun(store, { id: "run_rp", taskId: "tsk_r_rev_parked", stageId: "stg_rp", status: "waiting_human", autoRejectParked: 1, startedAt: "2026-12-20T05:00:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_rp", "run_rp", "tsk_r_rev_parked");
  insertActivity(store, "act_rp", "tsk_r_rev_parked", "auto_reject_limited", "2026-12-20T05:08:00.000Z");

  insertTask(store, { id: "tsk_r_rev_human", projectId: "prj_inbox", title: "Human stage", status: "awaiting_review", workflowState: "waiting_human", maxRejects: 2, autoRejectCount: 2 });
  insertStage(store, { id: "stg_rh", taskId: "tsk_r_rev_human", position: 0, name: "Approve", kind: "human_only", status: "active" });
  insertRun(store, { id: "run_rh", taskId: "tsk_r_rev_human", stageId: "stg_rh", kind: "human_only", status: "waiting_human", startedAt: "2026-12-20T05:09:00.000Z" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_rh", "run_rh", "tsk_r_rev_human");

  insertTask(store, { id: "tsk_r_rev_unstaged", projectId: "prj_inbox", title: "Unstaged", status: "awaiting_review", workflowState: "idle" });
  insertDispatch(store, { id: "dsp_tf_old", taskId: "tsk_r_rev_unstaged", state: "turn_finished", createdAt: "2026-12-20T05:10:00.000Z", updatedAt: "2026-12-20T05:10:00.000Z" });
  insertDispatch(store, { id: "dsp_tf_new", taskId: "tsk_r_rev_unstaged", state: "turn_finished", createdAt: "2026-12-20T05:12:00.000Z", updatedAt: "2026-12-20T05:15:00.000Z" });

  // Downstream blocked impact (> 3 dependents to test sort + slice(0, 3), including one satisfied and one done)
  for (let i = 1; i <= 4; i += 1) {
    const depId = `tsk_dep_${i}`;
    insertTask(store, { id: depId, projectId: "prj_other", title: `Dep ${i}`, status: "backlog", createdAt: `2026-12-20T06:0${5 - i}:00.000Z` });
    store.tasks.insertTaskLink({ id: `lnk_dep_${i}`, source_task_id: "tsk_r_rev_human", target_task_id: depId, relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T06:00:00.000Z" });
  }
  insertTask(store, { id: "tsk_dep_done", projectId: "prj_other", title: "Dep done", status: "done", workflowState: "completed" });
  store.tasks.insertTaskLink({ id: "lnk_dep_done", source_task_id: "tsk_r_rev_human", target_task_id: "tsk_dep_done", relation: "blocks", unlock_stage_id: null, created_by: "test", created_at: "2026-12-20T06:00:00.000Z" });

  // Active task NOT in inbox (normal running task)
  insertTask(store, { id: "tsk_normal_running", projectId: "prj_inbox", title: "Normal running", status: "in_progress", workflowState: "running" });
  insertStage(store, { id: "stg_nr", taskId: "tsk_normal_running", position: 0, name: "Dev", status: "active" });
  insertRun(store, { id: "run_nr", taskId: "tsk_normal_running", stageId: "stg_nr", status: "running" });
  store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_nr", "run_nr", "tsk_normal_running");

  // Also test waiting_timer (must NOT appear in inbox)
  insertTask(store, { id: "tsk_timer", projectId: "prj_inbox", title: "Timer", status: "awaiting_review", workflowState: "waiting_timer" });

  // Add a task with unlock_stage_id on outgoing block (archived stage doesn't satisfy)
  insertTask(store, { id: "tsk_dep_arch", projectId: "prj_other", title: "Dep arch", status: "backlog", createdAt: "2026-12-20T06:00:00.000Z" });
  insertStage(store, { id: "stg_rh_unlock", taskId: "tsk_r_rev_human", position: 1, name: "Unlock Arch", status: "delivered", archivedAt: "2026-12-20T05:00:00.000Z" });
  store.tasks.insertTaskLink({ id: "lnk_dep_arch", source_task_id: "tsk_r_rev_human", target_task_id: "tsk_dep_arch", relation: "blocks", unlock_stage_id: "stg_rh_unlock", created_by: "test", created_at: "2026-12-20T06:01:00.000Z" });
}

describe("inbox query plans and batching", () => {
  it("uses idx_tasks_status without SCAN tasks or temp b-tree and indexes batched lookups", () => {
    const store = new FolioStore(":memory:");
    try {
      const activePlan = explainDetails(
        store.db,
        `SELECT t.id, t.project_id, p.name AS project_name, t.title, t.status, t.priority,
                t.template_id, t.current_stage_id, t.current_run_id, t.workflow_state,
                t.closed_at, t.created_at, t.updated_at, t.max_rejects, t.auto_reject_count
           FROM tasks t
           JOIN projects p ON p.id = t.project_id
          WHERE t.status IN (?, ?, ?, ?)`,
        "backlog",
        "in_progress",
        "blocked",
        "awaiting_review",
      );
      expect(activePlan).toContain("INDEX idx_tasks_status");
      expect(activePlan).not.toContain("SCAN t");
      expect(activePlan).not.toContain("USE TEMP B-TREE");

      const stagesPlan = explainDetails(
        store.db,
        "SELECT id, task_id, position, name, kind, status, timeout_escalation, archived_at FROM task_stages WHERE task_id IN (?, ?) AND archived_at IS NULL ORDER BY position ASC",
        "t1",
        "t2",
      );
      expect(stagesPlan).toContain("INDEX idx_task_stages_task");

      const briefsPlan = explainDetails(
        store.db,
        "SELECT * FROM task_review_briefs WHERE task_id IN (?, ?) AND status IN ('pending_review', 'revision_requested') ORDER BY updated_at DESC, rowid DESC",
        "t1",
        "t2",
      );
      expect(briefsPlan).toContain("INDEX idx_review_briefs_task");

      const inLinksPlan = explainDetails(
        store.db,
        "SELECT * FROM task_links WHERE target_task_id IN (?, ?) AND relation = 'blocks' ORDER BY created_at ASC",
        "t1",
        "t2",
      );
      expect(inLinksPlan).toContain("INDEX idx_task_links_target");

      const outLinksPlan = explainDetails(
        store.db,
        "SELECT * FROM task_links WHERE source_task_id IN (?, ?) AND relation = 'blocks' ORDER BY created_at ASC",
        "t1",
        "t2",
      );
      expect(outLinksPlan).toContain("INDEX idx_task_links_source");

      const waitsPlan = explainDetails(
        store.db,
        "SELECT * FROM stage_waits WHERE task_id IN (?, ?) AND status = 'active' ORDER BY created_at DESC, rowid DESC",
        "t1",
        "t2",
      );
      expect(waitsPlan).toContain("INDEX idx_stage_waits_task_status");

      const activityPlan = explainDetails(
        store.db,
        "SELECT task_id, kind, created_at FROM activity WHERE task_id IN (?, ?) AND kind IN (?, ?) ORDER BY created_at DESC",
        "t1",
        "t2",
        "execution_error",
        "awaiting_delivery",
      );
      expect(activityPlan).toContain("INDEX idx_activity_task");

      const proposalsPlan = explainDetails(
        store.db,
        "SELECT task_id, status FROM task_setup_proposals WHERE task_id IN (?, ?) ORDER BY task_id ASC, revision DESC",
        "t1",
        "t2",
      );
      expect(proposalsPlan).toContain("INDEX idx_task_setup_proposals_task");
    } finally {
      store.close();
    }
  });

  it("matches single-row fallback byte-for-byte across all 12 reasons, tiebreaks, and languages", () => {
    const store = new FolioStore(":memory:");
    try {
      seedAllReasonsFixture(store);
      const fallback = makeFallbackStore(store);

      for (const language of [undefined, "zh-CN", "en"] as const) {
        for (const includeTranslations of [true, false]) {
          const batched = buildInbox(store, language, { includeTranslations });
          const single = buildInbox(fallback, language, { includeTranslations });
          expect(batched).toEqual(single);
          expect(batched.length).toBeGreaterThanOrEqual(20);
        }
      }

      const reasons = new Set(buildInbox(store).map((item) => item.reason));
      expect(reasons).toEqual(new Set([
        "upstream_closed",
        "stage_wait_blocked",
        "paseo_unreachable",
        "permission",
        "stage_timeout",
        "blocked",
        "needs_check",
        "workflow_failed",
        "execution_error",
        "runtime_interrupted",
        "awaiting_delivery",
        "awaiting_review",
      ]));
    } finally {
      store.close();
    }
  });

  it("runs constant O(1) SELECTs regardless of historical terminal task count and skips empty work", () => {
    const store = new FolioStore(":memory:");
    try {
      insertProject(store, "prj_hist", "History");
      for (let i = 0; i < 320; i += 1) {
        insertTask(store, {
          id: `tsk_hist_${String(i).padStart(3, "0")}`,
          projectId: "prj_hist",
          title: `Hist ${i}`,
          status: i % 2 === 0 ? "done" : "closed",
          workflowState: i % 2 === 0 ? "completed" : "closed",
          description: "d".repeat(2000),
        });
      }

      // 0 active tasks: 1 SELECT only!
      const empty = countSelects(store, () => buildInbox(store));
      expect(empty.result).toEqual([]);
      expect(empty.selects).toBe(1);

      // Seed active tasks covering all 12 reasons.
      seedAllReasonsFixture(store);
      const with320 = countSelects(store, () => buildInbox(store, "en", { includeTranslations: true }));
      const legacy = countSelects(store, () => buildInbox(makeFallbackStore(store), "en", { includeTranslations: true }));
      expect(with320.result).toEqual(legacy.result);
      // All 12 reasons + every optional branch active simultaneously: <= 20 SELECTs (vs >250 N+1).
      expect(with320.selects).toBeLessThanOrEqual(20);
      expect(with320.selects * 10).toBeLessThan(legacy.selects);

      // Add another 300 terminal tasks: SELECT count must NOT increase at all!
      for (let i = 320; i < 620; i += 1) {
        insertTask(store, {
          id: `tsk_hist_${String(i).padStart(3, "0")}`,
          projectId: "prj_hist",
          title: `Hist ${i}`,
          status: i % 2 === 0 ? "done" : "closed",
          workflowState: i % 2 === 0 ? "completed" : "closed",
          description: "d".repeat(2000),
        });
      }
      const with620 = countSelects(store, () => buildInbox(store, "en", { includeTranslations: true }));
      expect(with620.selects).toBe(with320.selects);
      expect(with620.result).toEqual(with320.result);
    } finally {
      store.close();
    }
  });

  it("uses minimal SELECTs on typical active workloads with zero waiting/brief/proposal overhead", () => {
    const store = new FolioStore(":memory:");
    try {
      insertProject(store, "prj_typ", "Typical");
      for (let i = 0; i < 300; i += 1) {
        insertTask(store, {
          id: `tsk_done_${i}`,
          projectId: "prj_typ",
          status: i % 2 === 0 ? "done" : "closed",
          workflowState: i % 2 === 0 ? "completed" : "closed",
        });
      }
      for (let i = 0; i < 20; i += 1) {
        insertTask(store, { id: `tsk_backlog_${i}`, projectId: "prj_typ", status: "backlog", workflowState: "idle" });
      }
      insertTask(store, { id: "tsk_run_ok", projectId: "prj_typ", status: "in_progress", workflowState: "running" });
      insertStage(store, { id: "stg_run_ok", taskId: "tsk_run_ok", position: 0, name: "Dev", status: "active" });
      insertRun(store, { id: "run_ok", taskId: "tsk_run_ok", stageId: "stg_run_ok", status: "running" });
      store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_run_ok", "run_ok", "tsk_run_ok");
      const typicalNoHit = countSelects(store, () => buildInbox(store));
      expect(typicalNoHit.result).toEqual([]);
      // Active tasks + dispatches + runs + live briefs = 4 SELECTs when inbox is empty!
      expect(typicalNoHit.selects).toBeLessThanOrEqual(4);

      insertTask(store, { id: "tsk_wait_human", projectId: "prj_typ", status: "awaiting_review", workflowState: "waiting_human" });
      insertStage(store, { id: "stg_wh", taskId: "tsk_wait_human", position: 0, name: "Review", kind: "human_only", status: "active" });
      insertRun(store, { id: "run_wh", taskId: "tsk_wait_human", stageId: "stg_wh", kind: "human_only", status: "waiting_human" });
      store.db.prepare("UPDATE tasks SET current_stage_id = ?, current_run_id = ? WHERE id = ?").run("stg_wh", "run_wh", "tsk_wait_human");
      const typicalOneHit = countSelects(store, () => buildInbox(store));
      expect(typicalOneHit.result).toHaveLength(1);
      // Adds active stages + outgoing links + activity times (<= 7 SELECTs total)!
      expect(typicalOneHit.selects).toBeLessThanOrEqual(7);
      expect(typicalOneHit.result).toEqual(buildInbox(makeFallbackStore(store)));
    } finally {
      store.close();
    }
  });

  it("batches seedInboxNotificationLedgerIfNeeded, reconcileAllInboxNotifications, and multi-task reconcileInboxNotificationTasks identically", () => {
    const batchedStore = new FolioStore(":memory:");
    const legacyStore = new FolioStore(":memory:");
    try {
      for (const s of [batchedStore, legacyStore]) {
        insertProject(s, "prj_hist", "History");
        for (let i = 0; i < 200; i += 1) {
          insertTask(s, {
            id: `tsk_hist_${i}`,
            projectId: "prj_hist",
            status: i % 2 === 0 ? "done" : "closed",
            workflowState: i % 2 === 0 ? "completed" : "closed",
          });
        }
        seedAllReasonsFixture(s);
        // Add stale ledger entries for done/closed historical tasks.
        s.outboundWebhooks.upsertInboxState({
          task_id: "tsk_hist_0",
          reason: "awaiting_review",
          run_id: null,
          cycle_key: "old",
          updated_at: "2026-12-19T00:00:00.000Z",
        });
        // Simulate an orphaned ledger row (e.g., from legacy data before FK cascade).
        s.db.pragma("foreign_keys = OFF");
        s.outboundWebhooks.upsertInboxState({
          task_id: "tsk_ghost_deleted",
          reason: "permission",
          run_id: "run_old",
          cycle_key: "old",
          updated_at: "2026-12-19T00:00:00.000Z",
        });
        s.db.pragma("foreign_keys = ON");
      }

      const now = "2026-12-20T07:00:00.000Z";
      const batchedSeed = countSelects(batchedStore, () => seedInboxNotificationLedgerIfNeeded(batchedStore, now));
      const legacySeed = countSelects(legacyStore, () => seedInboxNotificationLedgerIfNeeded(makeFallbackStore(legacyStore), now));
      expect(batchedSeed.result).toBe(true);
      expect(legacySeed.result).toBe(true);
      expect(batchedSeed.selects).toBeLessThanOrEqual(20);
      expect(batchedSeed.selects * 4).toBeLessThan(legacySeed.selects);

      expect(batchedStore.outboundWebhooks.listInboxStateTaskIds()).not.toContain("tsk_hist_0");
      expect(batchedStore.outboundWebhooks.listInboxStateTaskIds()).not.toContain("tsk_ghost_deleted");
      // Legacy seedInboxNotificationLedgerIfNeeded only iterates tasks, leaving orphaned ledger rows
      // until reconcileAllInboxNotifications runs; non-orphan entries must match identically.
      expect(batchedStore.outboundWebhooks.listInboxStateTaskIds().sort()).toEqual(
        legacyStore.outboundWebhooks.listInboxStateTaskIds().filter((id) => id !== "tsk_ghost_deleted").sort(),
      );
      expect(batchedStore.settings.getSetting(INBOX_LEDGER_SEEDED_SETTING)).toBe("1");

      // Reconcile all with a stale ledger entry + run_id change (noteTaskChange fired, no duplicate inbox.entered!)
      const batchedChanges: string[] = [];
      const legacyChanges: string[] = [];
      batchedStore.onTaskChange((ids) => batchedChanges.push(...ids));
      legacyStore.onTaskChange((ids) => legacyChanges.push(...ids));

      for (const s of [batchedStore, legacyStore]) {
        s.outboundWebhooks.upsertInboxState({
          task_id: "tsk_hist_1",
          reason: "blocked",
          run_id: null,
          cycle_key: "old",
          updated_at: "2026-12-19T00:00:00.000Z",
        });
        // Same reason & cycle_key, different run_id -> should update ledger + noteTaskChange, NOT emit inbox.entered
        const permState = s.outboundWebhooks.getInboxState("tsk_r_perm_obs")!;
        s.outboundWebhooks.upsertInboxState({ ...permState, run_id: "run_previous" });
        // New task entering inbox -> emit inbox.entered
        insertTask(s, { id: "tsk_new_blocked", projectId: "prj_inbox", status: "blocked", workflowState: "idle" });
      }

      const batchedAll = countSelects(batchedStore, () => reconcileAllInboxNotifications(batchedStore, "2026-12-20T07:05:00.000Z"));
      const legacyAll = countSelects(legacyStore, () => reconcileAllInboxNotifications(makeFallbackStore(legacyStore), "2026-12-20T07:05:00.000Z"));
      expect(batchedAll.selects).toBeLessThanOrEqual(25);
      expect(batchedAll.selects * 4).toBeLessThan(legacyAll.selects);

      expect(batchedStore.outboundWebhooks.listInboxStateTaskIds().sort()).toEqual(
        legacyStore.outboundWebhooks.listInboxStateTaskIds().sort(),
      );
      expect(batchedChanges.sort()).toEqual(
        legacyChanges.filter((id) => id !== "tsk_ghost_deleted").sort(),
      );
      expect(batchedChanges).toContain("tsk_hist_1");
      expect(batchedChanges).toContain("tsk_r_perm_obs");
      expect(batchedChanges).toContain("tsk_new_blocked");

      const batchedEvents = batchedStore.workflow.listTaskEvents({ afterSeq: 0, types: ["inbox.entered"], limit: 100 }).events.map((e) => ({ taskId: e.taskId, stageId: e.stageId, stageRunId: e.stageRunId, payload: e.payload }));
      const legacyEvents = legacyStore.workflow.listTaskEvents({ afterSeq: 0, types: ["inbox.entered"], limit: 100 }).events.map((e) => ({ taskId: e.taskId, stageId: e.stageId, stageRunId: e.stageRunId, payload: e.payload }));
      expect(batchedEvents).toEqual(legacyEvents);
      expect(batchedEvents.map((e) => e.taskId)).toEqual(["tsk_new_blocked"]);

      // Direct multi-task reconcileInboxNotificationTasks with stage_timeout (must NOT emit inbox.entered)
      for (const s of [batchedStore, legacyStore]) {
        s.outboundWebhooks.deleteInboxState("tsk_r_timeout");
        s.outboundWebhooks.deleteInboxState("tsk_r_blocked");
      }
      reconcileInboxNotificationTasks(batchedStore, ["tsk_r_timeout", "tsk_r_blocked", "tsk_missing_id"], { now: "2026-12-20T07:10:00.000Z" });
      reconcileInboxNotificationTasks(makeFallbackStore(legacyStore), ["tsk_r_timeout", "tsk_r_blocked", "tsk_missing_id"], { now: "2026-12-20T07:10:00.000Z" });
      const bAfter = batchedStore.workflow.listTaskEvents({ afterSeq: 0, types: ["inbox.entered"], limit: 100 }).events.map((e) => e.taskId).sort();
      const lAfter = legacyStore.workflow.listTaskEvents({ afterSeq: 0, types: ["inbox.entered"], limit: 100 }).events.map((e) => e.taskId).sort();
      expect(bAfter).toEqual(lAfter);
      expect(bAfter).toEqual(["tsk_new_blocked", "tsk_r_blocked"]);
    } finally {
      batchedStore.close();
      legacyStore.close();
    }
  });

  it("handles more than 500 active tasks across SQL IN chunks without hitting bind limits", () => {
    const store = new FolioStore(":memory:");
    try {
      insertProject(store, "prj_chunk", "Chunk");
      for (let i = 0; i < 520; i += 1) {
        insertTask(store, {
          id: `tsk_c_${String(i).padStart(3, "0")}`,
          projectId: "prj_chunk",
          title: `Task ${i}`,
          status: "blocked",
          workflowState: "idle",
        });
      }
      const batched = buildInbox(store);
      const legacy = buildInbox(makeFallbackStore(store));
      expect(batched).toHaveLength(520);
      expect(batched).toEqual(legacy);
    } finally {
      store.close();
    }
  });
});
