import { afterEach, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import { FolioStore } from "../server/store/index.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { StageRunsStore, isUnreconciledRun } from "../server/store/stage-runs.js";
import { STANDARD_TEMPLATE_ID, TemplatesStore, seedStandardWorkflowTemplate } from "../server/store/templates.js";
import { WorkflowStore } from "../server/store/workflow.js";
import type { TaskEventDto } from "../server/domain/task-events.js";
import type { WorkflowStageInput, WorkflowTemplateRow } from "../server/store/templates.js";

const open: FolioStore[] = [];
const now = "2026-12-01T00:00:00.000Z";

afterEach(() => {
  while (open.length) open.pop()?.close();
});

function desk(): FolioStore {
  const store = new FolioStore(":memory:");
  open.push(store);
  store.tasks.ensureDefaultProject();
  return store;
}

const removedFromDesk = [
  "activeStageWait",
  "activeWaitFullySatisfied",
  "appendTaskEvent",
  "bindSatisfiedWaitRun",
  "bindTaskTemplate",
  "cancelActiveStageWaits",
  "clearPendingStagePrompt",
  "confirmPendingStagePrompt",
  "countRunChildren",
  "countRunningTasks",
  "currentRunForAgent",
  "deleteWorkflowTemplate",
  "getActiveTaskStage",
  "getStageRun",
  "getTaskStage",
  "getWorkflowTemplate",
  "hasUnsatisfiedStageWait",
  "insertCustomTaskStages",
  "insertRunChild",
  "insertStageRun",
  "insertStageWait",
  "insertTaskWithTemplate",
  "insertWorkflowTemplate",
  "insertWorkflowTemplateIfAbsent",
  "latestBoundStageAgent",
  "latestConfirmedStagePrompt",
  "latestStageAgent",
  "listActiveWaitEdges",
  "listArchivedTaskStages",
  "listDueTimerStageRuns",
  "listRemovedWorkflowStageIds",
  "listStageRuns",
  "listStageRunsByStatus",
  "listStageSlotOccupants",
  "listStageTimeoutCandidates",
  "listTaskEvents",
  "listTaskStages",
  "listWorkflowStages",
  "listWorkflowTemplates",
  "markExternalSession",
  "markStageWait",
  "maxStageAttempt",
  "maxTaskEventSeq",
  "openStageBindings",
  "patchTaskStageEnv",
  "patchTaskStagePolicy",
  "previewWorkflowTemplateReferences",
  "refreshStageWaitStates",
  "requireTaskTemplate",
  "resetTaskStagesFrom",
  "runningRunForAgent",
  "setPendingStagePrompt",
  "stageWaitConditions",
  "stageWaitForRun",
  "taskHasStages",
  "taskHistoryCounts",
  "updateActiveStagePrompt",
  "updateStageRun",
  "updateTaskStage",
  "updateWorkflowTemplate",
  "workspaceUsedByOtherTask",
  "writeWorkflowPatch",
] as const;

function template(id = "tpl_1"): Omit<WorkflowTemplateRow, "archive_agent_on_stage_deliver" | "archive_workspace_on_workflow_complete" | "reuse_stage_agent"> {
  return {
    id,
    name: id,
    description: "",
    catalog_connection_id: null,
    max_rejects: 3,
    reject_limit_prompt: "",
    version: 0,
    created_at: now,
    updated_at: now,
  };
}

function stage(position: number, name: string, kind: WorkflowStageInput["kind"] = "agent"): WorkflowStageInput {
  return {
    position,
    name,
    kind,
    prompt_template: "",
    connection_id: null,
    cwd: null,
    provider: null,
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
  };
}

function task(store: FolioStore, id = "tsk_1") {
  store.tasks.insertTask(buildTaskRow({
    id, project_id: DEFAULT_PROJECT_ID, title: id, owner_name: "人", reviewer_name: "人", created_at: now, updated_at: now,
  }));
}

function run(store: FolioStore, overrides: Partial<Parameters<FolioStore["runs"]["insertStageRun"]>[0]> = {}) {
  const stageId = overrides.task_stage_id ?? store.workflow.listTaskStages("tsk_1")[0]!.id;
  store.runs.insertStageRun({
    id: "run_1",
    task_id: "tsk_1",
    task_stage_id: stageId,
    attempt: 1,
    kind: "agent",
    status: "starting",
    connection_id: "con_1",
    paseo_agent_id: null,
    paseo_agent_title: null,
    paseo_workspace_id: null,
    paseo_endpoint_generation: 1,
    provider: null,
    candidate_index: 0,
    fallback_history_json: "[]",
    spawn_nonce: "nonce_1",
    unreconciled_nonce: "nonce_1",
    pending_switch_json: null,
    cwd: null,
    wake_at: null,
    delivery_summary: null,
    delivered_by: null,
    last_message: null,
    error: null,
    started_at: now,
    finished_at: null,
    updated_at: now,
    auto_reject_parked: 0,
    ...overrides,
  });
}

it("keeps workflow templates, stages, runs, and waits on the mounted stores", () => {
  const store = desk();
  for (const name of removedFromDesk) expect(name in store).toBe(false);
  expect(store.templates).toBeInstanceOf(TemplatesStore);
  expect(store.workflow).toBeInstanceOf(WorkflowStore);
  expect(store.runs).toBeInstanceOf(StageRunsStore);

  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发"), stage(1, "验收", "human_only")]);
  expect(store.templates.getWorkflowTemplate("tpl_1")?.name).toBe("tpl_1");
  expect(store.templates.listWorkflowStages("tpl_1").map((row) => row.name)).toEqual(["开发", "验收"]);
  expect(store.templates.listWorkflowTemplates().map((row) => row.id)).toEqual(["tpl_1"]);

  // A save keeps an archived tombstone for every stage it drops, so a later recreate is not a rename.
  const kept = store.templates.listWorkflowStages("tpl_1")[0]!;
  store.templates.updateWorkflowTemplate("tpl_1", {
    name: "改名",
    updated_at: now,
    stages: [{ ...stage(0, "开发", "agent"), id: kept.id }],
  });
  expect(store.templates.getWorkflowTemplate("tpl_1")?.name).toBe("改名");
  expect(store.templates.listWorkflowStages("tpl_1").map((row) => row.id)).toEqual([kept.id]);
  expect(store.templates.listRemovedWorkflowStageIds("tpl_1")).toHaveLength(1);
  expect(store.templates.updateWorkflowTemplate("tpl_missing", { updated_at: now })).toBeNull();

  expect(store.templates.insertWorkflowTemplateIfAbsent(template(), [stage(0, "开发")])).toBe(false);
  expect(store.templates.insertWorkflowTemplateIfAbsent(template("tpl_2"), [])).toBe(true);
});

it("requires a template with stages and snapshots its stages onto the task", () => {
  const store = desk();
  task(store);
  expect(() => store.workflow.requireTaskTemplate("tpl_missing")).toThrow(/流程模板不存在/);
  store.templates.insertWorkflowTemplate(template("tpl_empty"), []);
  expect(() => store.workflow.requireTaskTemplate("tpl_empty")).toThrow(/没有可用阶段/);

  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发"), stage(1, "验收", "human_only")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  const snapshot = store.workflow.listTaskStages("tsk_1");
  expect(snapshot.map((row) => [row.name, row.status])).toEqual([["开发", "pending"], ["验收", "pending"]]);
  expect(store.workflow.taskHasStages("tsk_1")).toBe(true);
  expect(store.workflow.getActiveTaskStage(snapshot[0]!.id)?.name).toBe("开发");

  store.workflow.updateTaskStage(snapshot[0]!.id, { status: "delivered", updated_at: now });
  store.workflow.resetTaskStagesFrom("tsk_1", 1, now);
  expect(store.workflow.listTaskStages("tsk_1").map((row) => row.status)).toEqual(["delivered", "pending"]);
  store.workflow.updateTaskStage("stg_missing", { status: "delivered", updated_at: now });

  // Custom stages are only legal inside the caller's transaction and stay detached from any template.
  expect(() => store.workflow.insertCustomTaskStages("tsk_1", [stage(0, "临时")], now)).toThrow(/open transaction/);
  expect(() => store.workflow.writeWorkflowPatch({
    taskId: "tsk_1", timestamp: now, updates: [], archiveIds: [], inserts: [], layout: [], policy: null,
  })).toThrow(/open transaction/);
});

it("normalizes stage runs on insert and update", () => {
  const store = desk();
  task(store);
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  run(store);

  expect(isUnreconciledRun(store.runs.getStageRun("run_1"))).toBe(true);
  store.runs.updateStageRun("run_1", { status: "running", updated_at: now });
  const running = store.runs.getStageRun("run_1");
  expect(running).toMatchObject({ status: "running", unreconciled_nonce: null, reuse_dispatch_json: null });
  expect(isUnreconciledRun(running)).toBe(false);

  store.runs.setPendingStagePrompt("run_1", "提示");
  expect(store.runs.getStageRun("run_1")?.pending_stage_prompt).toBe("提示");
  store.runs.confirmPendingStagePrompt("run_1", now, { connectionId: "con_1", endpointGeneration: 1, agentId: "agt_1" });
  expect(store.runs.getStageRun("run_1")?.pending_stage_prompt).toBeNull();
  expect(store.runs.latestConfirmedStagePrompt({
    taskId: "tsk_1", stageIds: [store.runs.getStageRun("run_1")!.task_stage_id],
    connectionId: "con_1", endpointGeneration: 1, agentId: "agt_1",
  })).toBe("提示");

  store.runs.updateStageRun("run_1", { status: "running", timeout_escalated_at: now, updated_at: now });
  expect(store.runs.getStageRun("run_1")?.timeout_escalated_at).toBe(now);
  store.runs.updateStageRun("run_1", { status: "running", auto_reject_parked: 1, updated_at: now });
  expect(store.runs.getStageRun("run_1")).toMatchObject({ timeout_escalated_at: null, timeout_snoozed_until: null });
  store.runs.updateStageRun("run_missing", { status: "running", updated_at: now });
  expect(store.runs.listStageRuns("tsk_1").map((row) => row.id)).toEqual(["run_1"]);
  expect(store.workflow.maxStageAttempt(store.runs.getStageRun("run_1")!.task_stage_id)).toBe(1);
});

it("finds due timers, agent bindings, and workspace reuse", () => {
  const store = desk();
  task(store);
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  run(store, { status: "waiting_timer", wake_at: "2026-12-01T01:00:00.000Z" });

  expect(store.runs.listDueTimerStageRuns(now)).toEqual([]);
  expect(store.runs.listDueTimerStageRuns("2026-12-01T02:00:00.000Z").map((row) => row.id)).toEqual(["run_1"]);
  expect(store.runs.listStageRunsByStatus(["waiting_timer"]).map((row) => row.id)).toEqual(["run_1"]);

  store.runs.updateStageRun("run_1", {
    status: "running", paseo_agent_id: "agt_1", paseo_workspace_id: "wsp_1", updated_at: now,
  });
  store.tasks.updateTask("tsk_1", { current_run_id: "run_1", workflow_state: "running", updated_at: now });
  expect(store.runs.runningRunForAgent("agt_1")?.id).toBe("run_1");
  expect(store.runs.currentRunForAgent("con_1", "agt_1")?.id).toBe("run_1");
  expect(store.runs.currentRunForAgent("con_other", "agt_1")).toBeNull();

  task(store, "tsk_2");
  expect(store.runs.workspaceUsedByOtherTask("tsk_2", "con_1", 1, "wsp_1")).toBe(true);
  expect(store.runs.workspaceUsedByOtherTask("tsk_1", "con_1", 1, "wsp_1")).toBe(false);
  expect(store.runs.workspaceUsedByOtherTask("tsk_2", "con_1", 2, "wsp_1")).toBe(false);

  store.runs.insertRunChild("run_1", "tsk_2", now);
  expect(store.runs.countRunChildren("run_1")).toBe(1);
});

it("tracks stage waits and their satisfied resume run", () => {
  const store = desk();
  task(store);
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  const stageId = store.workflow.listTaskStages("tsk_1")[0]!.id;
  run(store);

  store.workflow.insertStageWait({
    id: "wait_1", task_id: "tsk_1", task_stage_id: stageId, stage_run_id: "run_1", reason: "blocked",
    status: "active", created_after_seq: 0, resumed_run_id: null, created_at: now, updated_at: now,
    satisfied_at: null, canceled_at: null,
  }, [{
    id: "waitc_1", wait_id: "wait_1", target_task_id: "tsk_2", target_title: "上游", target_stage_id: null,
    event_type: "task.done", satisfied_at: null, event_seq: null, event_at: null, summary_json: null,
  }]);

  expect(store.workflow.activeStageWait("tsk_1")?.id).toBe("wait_1");
  expect(store.workflow.stageWaitConditions("wait_1").map((row) => row.target_task_id)).toEqual(["tsk_2"]);
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(true);
  expect(store.workflow.activeWaitFullySatisfied("tsk_1")).toBe(false);
  expect(store.workflow.listActiveWaitEdges()).toEqual([{ upstreamId: "tsk_2", downstreamId: "tsk_1" }]);

  store.workflow.markStageWait("wait_1", "satisfied", now);
  expect(store.workflow.activeStageWait("tsk_1")).toBeNull();
  store.workflow.bindSatisfiedWaitRun("tsk_1", stageId, "run_2");
  expect(store.workflow.stageWaitForRun("run_2")?.id).toBe("wait_1");

  store.workflow.cancelActiveStageWaits("tsk_1", now);
  expect(store.workflow.listActiveWaitEdges()).toEqual([]);
  expect(store.workflow.activeWaitFullySatisfied("tsk_1")).toBe(false);
});

it("hands a workflow store a caller transaction so stage writes and rows commit together", () => {
  const store = desk();
  task(store);
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  const direct: WorkflowStore = store.workflow;
  store.transaction(() => {
    direct.insertCustomTaskStages("tsk_1", [stage(0, "临时")], now);
    expect(direct.listTaskStages("tsk_1")).toHaveLength(1);
  });
  expect(direct.listTaskStages("tsk_1").map((row) => [row.name, row.source_stage_id])).toEqual([["临时", null]]);
});

it("appends task events through the workflow store with redaction and commit batching", () => {
  const store = desk();
  task(store);
  store.setKnownSecrets(() => ["sk_live_42"]);
  const batches: Array<{ events: TaskEventDto[]; readyTaskIds: string[] }> = [];
  const off = store.onCommit((batch) => batches.push(batch));

  const first = store.workflow.appendTaskEvent({
    type: "task.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, at: now, payload: { token: "sk_live_42" },
  });
  expect(first.seq).toBeGreaterThan(0);
  expect(JSON.stringify(first.payload)).not.toContain("sk_live_42");
  expect(batches).toHaveLength(1);
  expect(batches[0]!.events.map((event) => event.id)).toEqual([first.id]);

  // Inside a caller transaction the event waits in the commit layer and flushes as one batch.
  store.transaction(() => {
    store.workflow.appendTaskEvent({ type: "comment.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, at: now });
    store.workflow.appendTaskEvent({ type: "stage.delivered", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, at: now });
    expect(batches).toHaveLength(1);
  });
  expect(batches).toHaveLength(2);
  expect(batches[1]!.events).toHaveLength(2);
  expect(store.workflow.maxTaskEventSeq()).toBe(3);
  expect(store.workflow.listTaskEvents({ taskId: "tsk_1", afterSeq: 0, limit: 10 }).events).toHaveLength(3);
  expect(store.workflow.listTaskEvents({ taskId: "tsk_1", types: ["comment.created"], afterSeq: 0, limit: 10 }).events).toHaveLength(1);
  off();
});

it("satisfies and refreshes downstream stage waits from the workflow store", () => {
  const store = desk();
  task(store);
  task(store, "tsk_2");
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  const stageId = store.workflow.listTaskStages("tsk_1")[0]!.id;
  run(store);
  store.workflow.insertStageWait({
    id: "wait_1", task_id: "tsk_1", task_stage_id: stageId, stage_run_id: "run_1", reason: "blocked",
    status: "active", created_after_seq: 0, resumed_run_id: null, created_at: now, updated_at: now,
    satisfied_at: null, canceled_at: null,
  }, [{
    id: "waitc_1", wait_id: "wait_1", target_task_id: "tsk_2", target_title: "上游", target_stage_id: null,
    event_type: "task.done", satisfied_at: null, event_seq: null, event_at: null, summary_json: null,
  }]);
  const batches: Array<{ events: TaskEventDto[]; readyTaskIds: string[] }> = [];
  store.onCommit((batch) => batches.push(batch));

  store.workflow.appendTaskEvent({ type: "task.status_changed", taskId: "tsk_2", projectId: DEFAULT_PROJECT_ID, at: now, payload: { to: "done" } });
  expect(batches[0]!.readyTaskIds).toContain("tsk_1");
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(false);

  // A wait whose condition state changed without an event is picked up by the refresh sweep.
  store.tasks.updateTask("tsk_2", { status: "done", updated_at: now });
  store.workflow.appendTaskEvent({ type: "task.created", taskId: "tsk_2", projectId: DEFAULT_PROJECT_ID, at: now });
  store.workflow.insertStageWait({
    id: "wait_2", task_id: "tsk_1", task_stage_id: stageId, stage_run_id: "run_1", reason: "blocked",
    status: "active", created_after_seq: 0, resumed_run_id: null, created_at: now, updated_at: now,
    satisfied_at: null, canceled_at: null,
  }, [{
    id: "waitc_2", wait_id: "wait_2", target_task_id: "tsk_2", target_title: "上游", target_stage_id: null,
    event_type: "task.done", satisfied_at: null, event_seq: null, event_at: null, summary_json: null,
  }]);
  store.workflow.refreshStageWaitStates(now);
  expect(batches.at(-1)!.readyTaskIds).toContain("tsk_1");
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(false);
  expect(store.workflow.activeWaitFullySatisfied("tsk_1")).toBe(true);
  expect(store.workflow.stageWaitConditions("wait_2").every((row) => row.satisfied_at === now)).toBe(true);
});

it("counts stage slots and task history from the run store", () => {
  const store = desk();
  task(store);
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  const stageId = store.workflow.listTaskStages("tsk_1")[0]!.id;
  store.collaboration.insertComment({
    id: "cmt_1", task_id: "tsk_1", stage_run_id: null, actor_type: "human", actor_name: "人", body: "hi", created_at: now,
  });
  run(store);
  store.tasks.updateTask("tsk_1", { current_stage_id: stageId, current_run_id: "run_1", workflow_state: "running", updated_at: now });

  // An unreconciled spawn holds no project slot until it is reconciled.
  expect(store.runs.countRunningTasks(DEFAULT_PROJECT_ID)).toBe(0);
  expect(store.runs.listStageSlotOccupants(DEFAULT_PROJECT_ID)).toEqual([]);

  store.runs.updateStageRun("run_1", { status: "running", updated_at: now });
  expect(store.runs.countRunningTasks(DEFAULT_PROJECT_ID)).toBe(1);
  expect(store.runs.countRunningTasks(DEFAULT_PROJECT_ID, "tsk_1")).toBe(0);
  expect(store.runs.listStageSlotOccupants(DEFAULT_PROJECT_ID)).toEqual([{
    task_id: "tsk_1", stage_id: stageId, source_stage_id: store.templates.listWorkflowStages("tpl_1")[0]!.id,
    kind: "agent", max_concurrency: null, concurrency_key: null,
  }]);
  expect(store.runs.taskHistoryCounts("tsk_1")).toEqual({ commentsTotal: 1, runsTotal: 1 });
});

it("seeds the standard template through the templates store", () => {
  const store = desk();
  expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: true });
  expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: false });
  expect(store.templates.listWorkflowStages(STANDARD_TEMPLATE_ID).map((row) => row.name))
    .toEqual(["需求澄清", "方案设计", "开发实现", "独立审查", "人工验收"]);
});
