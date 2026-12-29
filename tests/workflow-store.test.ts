import { afterEach, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "@shared/default-project.js";
import type { StageWaitEventType } from "@shared/dto/workflow.js";
import { FolioStore } from "../server/store/index.js";
import { buildTaskRow } from "../server/domain/tasks/factory.js";
import { StageRunsStore, isUnreconciledRun } from "../server/store/stage-runs.js";
import { STANDARD_TEMPLATE_ID, TemplatesStore, seedStandardWorkflowTemplate } from "../server/store/templates.js";
import { WorkflowStore } from "../server/store/workflow.js";
import type { TaskEventDto } from "../server/store/task-events.js";
import type { WorkflowStageInput, WorkflowTemplateRow } from "../server/store/templates.js";
import { activeRunningTaskCount } from "./helpers.js";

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

it("stores and presents redacted event payloads and pages matching events by sequence", () => {
  const store = desk();
  task(store);
  task(store, "tsk_2");
  const secret = "configured-fixture-value";
  store.setKnownSecrets(() => [secret]);
  const payload = { nested: { items: [secret, { message: "Bearer sample-credential" }, 7, true, null] }, label: "public" };
  const redacted = { nested: { items: ["[REDACTED]", { message: "Bearer [REDACTED]" }, 7, true, null] }, label: "public" };
  const first = store.workflow.appendTaskEvent({
    type: "task.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, stageId: "stg_1", stageRunId: "run_1", at: now, payload,
  });
  expect(first).toEqual({
    seq: 1, id: expect.stringMatching(/^evt_/), type: "task.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID,
    stageId: "stg_1", stageRunId: "run_1", at: now, payload: redacted,
  });
  const row = store.db.prepare("SELECT payload_json FROM task_events WHERE seq = ?").get(first.seq) as { payload_json: string };
  expect(JSON.parse(row.payload_json)).toEqual(redacted);
  expect(payload.nested.items[0]).toBe(secret);

  store.workflow.appendTaskEvent({ type: "task.created", taskId: "tsk_2", projectId: DEFAULT_PROJECT_ID, at: now });
  store.workflow.appendTaskEvent({ type: "comment.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, at: now });
  const last = store.workflow.appendTaskEvent({ type: "task.created", taskId: "tsk_1", projectId: DEFAULT_PROJECT_ID, at: now });
  const filter = { taskId: "tsk_1", types: ["task.created"], limit: 1 };
  expect(last).toMatchObject({ stageId: null, stageRunId: null, payload: {} });
  expect(store.workflow.maxTaskEventSeq()).toBe(last.seq);
  expect(store.workflow.listTaskEvents({ ...filter, afterSeq: 0 })).toEqual({ events: [first], nextAfterSeq: first.seq, hasMore: true });
  expect(store.workflow.listTaskEvents({ ...filter, afterSeq: first.seq })).toEqual({ events: [last], nextAfterSeq: last.seq, hasMore: false });
  expect(store.workflow.listTaskEvents({ ...filter, afterSeq: last.seq })).toEqual({ events: [], nextAfterSeq: last.seq, hasMore: false });
});

function waitFixture() {
  const store = desk();
  task(store);
  task(store, "tsk_2");
  store.templates.insertWorkflowTemplate(template(), [stage(0, "开发"), stage(1, "验收")]);
  store.workflow.bindTaskTemplate("tsk_1", "tpl_1", now);
  store.workflow.bindTaskTemplate("tsk_2", "tpl_1", now);
  const stages = store.workflow.listTaskStages("tsk_2");
  run(store);
  const batches: Array<{ events: TaskEventDto[]; readyTaskIds: string[] }> = [];
  store.onCommit((batch) => batches.push(batch));
  return { store, batches, targetStage: stages[0]!, otherStage: stages[1]! };
}

function waitFor(store: FolioStore, id: string, conditions: Array<{ type: StageWaitEventType; stageId?: string }>, afterSeq = 0) {
  store.workflow.insertStageWait({
    id, task_id: "tsk_1", task_stage_id: store.runs.getStageRun("run_1")!.task_stage_id, stage_run_id: "run_1",
    reason: "blocked", status: "active", created_after_seq: afterSeq, resumed_run_id: null, created_at: now, updated_at: now,
    satisfied_at: null, canceled_at: null,
  }, conditions.map(({ type, stageId }, index) => ({
    id: `${id}_${index}`, wait_id: id, target_task_id: "tsk_2", target_title: "上游", target_stage_id: stageId ?? null,
    event_type: type, satisfied_at: null, event_seq: null, event_at: null, summary_json: null,
  })));
}

it("merges successful nested event frames after commit and discards rolled-back events and wakeups", () => {
  const { store, batches, targetStage } = waitFixture();
  waitFor(store, "wait_1", [{ type: "stage.delivered", stageId: targetStage.id }]);
  const input = { taskId: "tsk_2", projectId: DEFAULT_PROJECT_ID, at: now, stageId: targetStage.id };
  const deliver = () => store.workflow.appendTaskEvent({ ...input, type: "stage.delivered" });
  const list = () => store.workflow.listTaskEvents({ afterSeq: 0, limit: 10 });
  const deliveries: Array<{ inTransaction: boolean; waiting: boolean }> = [];
  store.onCommit(() => deliveries.push({ inTransaction: store.db.inTransaction, waiting: store.workflow.hasUnsatisfiedStageWait("tsk_1") }));

  expect(() => store.transaction(() => {
    const event = store.transaction(deliver);
    expect(list().events).toEqual([event]);
    expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(false);
    expect(batches).toEqual([]);
    throw new Error("rollback outer");
  })).toThrow("rollback outer");
  expect(list()).toEqual({ events: [], nextAfterSeq: 0, hasMore: false });
  expect(store.workflow.maxTaskEventSeq()).toBe(0);
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(true);
  expect(batches).toEqual([]);

  const nonMatching = store.transaction(() => {
    const event = store.workflow.appendTaskEvent({ ...input, type: "stage.entered" });
    expect(() => store.transaction(() => {
      deliver();
      expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(false);
      throw new Error("rollback inner");
    })).toThrow("rollback inner");
    expect(batches).toEqual([]);
    return event;
  });
  expect(list().events).toEqual([nonMatching]);
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(true);
  const firstBatch = { events: [nonMatching], readyTaskIds: [] };
  expect(batches).toEqual([firstBatch]);

  const committed = store.transaction(() => {
    const first = store.workflow.appendTaskEvent({ ...input, type: "comment.created" });
    const second = store.transaction(deliver);
    const third = store.workflow.appendTaskEvent({ ...input, type: "task.status_changed", payload: { to: "done" } });
    expect(batches).toEqual([firstBatch]);
    return [first, second, third];
  });
  expect(list().events).toEqual([nonMatching, ...committed]);
  expect(batches).toEqual([firstBatch, { events: committed, readyTaskIds: ["tsk_1"] }]);
  expect(deliveries).toEqual([{ inTransaction: false, waiting: true }, { inTransaction: false, waiting: false }]);
});

it.each<{
  wait: StageWaitEventType;
  event: string;
  stage?: "exact" | "any";
  to?: "done" | "closed";
  outcome?: "done" | "closed";
}>([
  { wait: "stage.entered", event: "stage.entered", stage: "exact" },
  { wait: "stage.delivered", event: "stage.delivered", stage: "exact" },
  { wait: "stage.rejected", event: "stage.rejected", stage: "exact" },
  { wait: "stage.rejected", event: "stage.rejected", stage: "any" },
  { wait: "task.done", event: "workflow.completed" },
  { wait: "task.done", event: "task.status_changed", to: "done" },
  { wait: "task.closed", event: "task.closed" },
  { wait: "task.closed", event: "task.status_changed", to: "closed" },
  { wait: "task.terminal", event: "workflow.completed", outcome: "done" },
  { wait: "task.terminal", event: "task.closed", outcome: "closed" },
  { wait: "task.terminal", event: "task.status_changed", to: "done", outcome: "done" },
  { wait: "task.terminal", event: "task.status_changed", to: "closed", outcome: "closed" },
])("matches $wait from $event (stage=$stage, status=$to) once, beyond its cursor", ({ wait, event, stage, to, outcome }) => {
  const { store, batches, targetStage, otherStage } = waitFixture();
  const eventStage = stage === "exact" ? targetStage : stage === "any" ? otherStage : null;
  waitFor(store, "wait_1", [{ type: wait, stageId: stage === "exact" ? targetStage.id : undefined }], 1);
  const input = { type: event, taskId: "tsk_2", projectId: DEFAULT_PROJECT_ID, at: now, stageId: eventStage?.id, payload: to ? { to } : {} };
  const atCursor = store.workflow.appendTaskEvent(input);
  expect(atCursor.seq).toBe(1);
  store.workflow.appendTaskEvent({ ...input, taskId: "tsk_1" });
  store.workflow.appendTaskEvent({ ...input, type: "comment.created" });
  if (stage === "exact") store.workflow.appendTaskEvent({ ...input, stageId: otherStage.id });
  if (wait === "task.done" || wait === "task.closed") {
    const opposite = wait === "task.done" ? "closed" : "done";
    store.workflow.appendTaskEvent({ ...input, type: opposite === "done" ? "workflow.completed" : "task.closed" });
    store.workflow.appendTaskEvent({ ...input, type: "task.status_changed", payload: { to: opposite } });
  }
  if (to) {
    store.setKnownSecrets(() => [to]);
    const redacted = store.workflow.appendTaskEvent(input);
    expect(redacted.payload).toEqual({ to: "[REDACTED]" });
    store.setKnownSecrets(() => []);
  }
  expect(batches.flatMap((batch) => batch.readyTaskIds)).toEqual([]);
  expect(store.workflow.stageWaitConditions("wait_1")[0]).toMatchObject({ satisfied_at: null, event_seq: null, summary_json: null });

  const matched = store.workflow.appendTaskEvent(input);
  expect(batches.at(-1)).toEqual({ events: [matched], readyTaskIds: ["tsk_1"] });
  store.workflow.appendTaskEvent({ ...input, at: "2026-12-01T00:01:00.000Z" });
  expect(batches.at(-1)?.readyTaskIds).toEqual([]);
  expect(store.workflow.hasUnsatisfiedStageWait("tsk_1")).toBe(false);
  expect(store.workflow.activeWaitFullySatisfied("tsk_1")).toBe(true);
  const condition = store.workflow.stageWaitConditions("wait_1")[0]!;
  expect(condition).toMatchObject({ satisfied_at: now, event_at: now, event_seq: matched.seq });
  expect(JSON.parse(condition.summary_json!)).toEqual({
    targetTaskId: "tsk_2", targetStageId: stage === "exact" ? targetStage.id : null, stageName: eventStage?.name ?? null,
    eventType: wait, eventSeq: matched.seq, at: now, ...(outcome ? { outcome } : {}),
  });
});

it.each(["done", "closed"] as const)("refreshes wait conditions from %s snapshots without fabricating an event", (status) => {
  const { store, batches, targetStage } = waitFixture();
  const taskType = status === "done" ? "task.done" : "task.closed";
  waitFor(store, "wait_1", [
    { type: "stage.entered", stageId: targetStage.id }, { type: "stage.delivered", stageId: targetStage.id },
    { type: taskType }, { type: "task.terminal" },
  ]);
  const stageAt = "2026-12-01T00:01:00.000Z";
  const taskAt = "2026-12-01T00:02:00.000Z";
  const refreshAt = "2026-12-01T00:03:00.000Z";
  store.workflow.refreshStageWaitStates(now);
  expect(store.workflow.stageWaitConditions("wait_1").map((row) => row.satisfied_at)).toEqual([null, null, null, null]);
  store.workflow.updateTaskStage(targetStage.id, { status: "delivered", updated_at: stageAt });
  store.workflow.refreshStageWaitStates(stageAt);
  expect(store.workflow.stageWaitConditions("wait_1").map((row) => row.satisfied_at)).toEqual([stageAt, stageAt, null, null]);
  expect(batches).toEqual([]);

  // Model a preexisting snapshot; TasksStore.updateTask emits and matches a status event itself.
  store.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, taskAt, "tsk_2");
  store.workflow.refreshStageWaitStates(refreshAt);
  expect(batches).toEqual([{ events: [], readyTaskIds: ["tsk_1"] }]);
  expect(store.workflow.listTaskEvents({ afterSeq: 0, limit: 1 }).events).toEqual([]);
  expect(store.workflow.stageWaitConditions("wait_1").map((row) => [row.satisfied_at, row.event_at, row.event_seq])).toEqual([
    [stageAt, stageAt, null], [stageAt, stageAt, null], [refreshAt, taskAt, null], [refreshAt, taskAt, null],
  ]);
  const terminal = store.workflow.stageWaitConditions("wait_1")[3]!;
  expect(JSON.parse(terminal.summary_json!)).toEqual({
    targetTaskId: "tsk_2", targetStageId: null, stageName: null, eventType: "task.terminal", eventSeq: null, at: taskAt, outcome: status,
  });

  store.workflow.markStageWait("wait_1", "satisfied", refreshAt);
  waitFor(store, "wait_2", [{ type: "stage.rejected", stageId: targetStage.id }]);
  store.workflow.refreshStageWaitStates(refreshAt);
  expect(store.workflow.stageWaitConditions("wait_2")[0]).toMatchObject({ satisfied_at: null, event_seq: null, summary_json: null });
  expect(batches).toHaveLength(1);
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

  // An unreconciled spawn holds no run admission until it is reconciled.
  expect(activeRunningTaskCount(store, DEFAULT_PROJECT_ID)).toBe(0);
  expect(store.resources.listOpenResourceEntries()).toHaveLength(1);

  store.runs.updateStageRun("run_1", { status: "running", updated_at: now });
  expect(activeRunningTaskCount(store, DEFAULT_PROJECT_ID)).toBe(1);
  expect(activeRunningTaskCount(store, DEFAULT_PROJECT_ID, "tsk_1")).toBe(0);
  expect(store.runs.taskHistoryCounts("tsk_1")).toEqual({ commentsTotal: 1, runsTotal: 1 });
});

it("seeds the standard template through the templates store", () => {
  const store = desk();
  expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: true });
  expect(seedStandardWorkflowTemplate(store.templates)).toEqual({ id: STANDARD_TEMPLATE_ID, created: false });
  expect(store.templates.listWorkflowStages(STANDARD_TEMPLATE_ID).map((row) => row.name))
    .toEqual(["需求澄清", "方案设计", "开发实现", "独立审查", "人工验收"]);
});
