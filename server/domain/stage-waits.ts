import { STAGE_WAIT_EVENT_TYPES, type StageWaitBlockedReason, type StageWaitDto, type StageWaitEventType } from "@shared/dto/workflow.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow, StageWaitConditionRow, StageWaitRow } from "../store/workflow.js";
import type { TaskLinkRow, TaskRow } from "../store/tasks.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";
import { workflowAlreadyDone } from "./workflow/rules.js";

const MAX_CONDITIONS = 20;
const MAX_REASON = 2000;

type WaitConditionInput = {
  targetTaskId: string;
  eventType: StageWaitEventType;
  targetStageId: string | null;
};

type ParsedStageWait = {
  reason: string;
  conditions: WaitConditionInput[];
};

export function parseStageWaitBody(body: Record<string, unknown>, secrets: readonly string[]): ParsedStageWait {
  const rawConditions = body.conditions;
  if (!Array.isArray(rawConditions) || rawConditions.length < 1 || rawConditions.length > MAX_CONDITIONS) {
    throw httpError(400, "bad_field", "stage.wait_conditions_count");
  }
  const reason = body.reason === undefined || body.reason === null ? "" : textReason(body.reason);
  const conditions = rawConditions.map((item) => parseCondition(item));
  const terminalsByTarget = new Map<string, Set<StageWaitEventType>>();
  for (const condition of conditions) {
    if (condition.eventType !== "task.done" && condition.eventType !== "task.closed") continue;
    const seen = terminalsByTarget.get(condition.targetTaskId) ?? new Set<StageWaitEventType>();
    seen.add(condition.eventType);
    if (seen.has("task.done") && seen.has("task.closed")) {
      throw httpError(400, "bad_field", "stage.wait_terminal_conflict");
    }
    terminalsByTarget.set(condition.targetTaskId, seen);
  }
  return { reason: redactSensitiveText(reason, secrets), conditions };
}

function dependencyWouldCycle(
  store: FolioStore,
  edges: Array<{ upstreamId: string; downstreamId: string }>,
): boolean {
  const next = new Map<string, string[]>();
  const add = (from: string, to: string) => {
    const list = next.get(from) ?? [];
    list.push(to);
    next.set(from, list);
  };
  for (const link of store.tasks.listBlockLinks()) {
    if (blockStillOpen(store, link)) add(link.source_task_id, link.target_task_id);
  }
  for (const edge of store.workflow.listActiveWaitEdges()) add(edge.upstreamId, edge.downstreamId);
  for (const edge of edges) add(edge.upstreamId, edge.downstreamId);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const walk = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const child of next.get(id) ?? []) {
      if (walk(child)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const id of next.keys()) {
    if (walk(id)) return true;
  }
  return false;
}

type RegisteredCondition = {
  row: StageWaitConditionRow;
  already: boolean;
  trigger: StageWaitDto["conditions"][number] | null;
};

function assessCondition(store: FolioStore, condition: WaitConditionInput, at: string): RegisteredCondition {
  const target = store.tasks.getTask(condition.targetTaskId);
  if (!target) throw httpError(404, "not_found", "stage.wait_target_missing");
  const stage = condition.targetStageId ? store.workflow.getActiveTaskStage(condition.targetStageId) : null;
  if (condition.targetStageId && (!stage || stage.task_id !== target.id)) {
    throw httpError(400, "bad_stage", "stage.wait_stage_not_owned");
  }
  const rowBase = {
    id: newId("wcond"),
    wait_id: "",
    target_task_id: target.id,
    target_title: target.title,
    target_stage_id: condition.targetStageId,
    event_type: condition.eventType,
    satisfied_at: null as string | null,
    event_seq: null as number | null,
    event_at: null as string | null,
    summary_json: null as string | null,
  };
  const done = workflowAlreadyDone(target);
  const closed = isTaskClosed(target);
  const already = condition.eventType === "stage.rejected"
    ? false
    : condition.eventType === "task.done"
      ? done
      : condition.eventType === "task.closed"
        ? closed
        : condition.eventType === "task.terminal"
          ? done || closed
          : condition.eventType === "stage.delivered"
            ? stage?.status === "delivered"
            : stage?.status === "active" || stage?.status === "delivered";
  if (!already) {
    if (condition.eventType === "task.closed" && done) {
      throw httpError(409, "wait_condition_impossible", "stage.wait_target_already_done");
    }
    if (condition.eventType !== "task.closed" && condition.eventType !== "task.terminal" && closed) {
      throw httpError(409, "wait_condition_impossible", "stage.wait_target_already_closed");
    }
    return { row: rowBase, already: false, trigger: null };
  }
  const outcome = condition.eventType === "task.terminal" ? (closed ? "closed" : "done") : undefined;
  const summary = minimalSummary(target, stage, condition, null, at, outcome);
  return {
    already: true,
    trigger: toConditionDto(store, { ...rowBase, satisfied_at: at, summary_json: JSON.stringify(summary) }, null),
    row: { ...rowBase, satisfied_at: at, event_at: at, summary_json: JSON.stringify(summary) },
  };
}

export function buildWaitRows(
  store: FolioStore,
  task: TaskRow,
  stage: TaskStageRow,
  runId: string,
  parsed: ParsedStageWait,
  at: string,
): { wait: StageWaitRow; conditions: StageWaitConditionRow[]; triggers: StageWaitDto["conditions"]; already: boolean } {
  const createdAfterSeq = store.workflow.maxTaskEventSeq();
  const assessed = parsed.conditions.map((condition) => assessCondition(store, condition, at));
  const edges = assessed.filter((item) => !item.already).map((item) => ({ upstreamId: item.row.target_task_id, downstreamId: task.id }));
  if (dependencyWouldCycle(store, edges)) {
    throw httpError(400, "link_cycle", "stage.wait_cycle");
  }
  const waitId = newId("wait");
  const conditions = assessed.map((item) => ({ ...item.row, wait_id: waitId }));
  const already = assessed.every((item) => item.already);
  const wait: StageWaitRow = {
    id: waitId,
    task_id: task.id,
    task_stage_id: stage.id,
    stage_run_id: runId,
    reason: parsed.reason,
    status: already ? "satisfied" : "active",
    created_after_seq: createdAfterSeq,
    resumed_run_id: null,
    created_at: at,
    updated_at: at,
    satisfied_at: already ? at : null,
    canceled_at: null,
  };
  return {
    wait,
    conditions,
    triggers: assessed.flatMap((item) => item.trigger ? [item.trigger] : []),
    already,
  };
}

export type StageWaitLookup = {
  getTask(taskId: string): Pick<TaskRow, "id" | "title" | "status" | "workflow_state"> | null;
  getTaskStage(stageId: string): Pick<TaskStageRow, "id" | "task_id" | "name" | "archived_at"> | null;
  getActiveTaskStage(stageId: string): Pick<TaskStageRow, "id" | "task_id" | "name" | "archived_at"> | null;
  getActiveWait(taskId: string): StageWaitRow | null;
  getConditions(waitId: string): StageWaitConditionRow[];
};

export function presentStageWait(
  store: FolioStore,
  wait: StageWaitRow,
  lookup?: Partial<StageWaitLookup>,
): StageWaitDto {
  const rows = lookup?.getConditions ? lookup.getConditions(wait.id) : store.workflow.stageWaitConditions(wait.id);
  const conditions = rows.map((row) => {
    const blockedReason = conditionBlockedReason(store, row, lookup);
    return toConditionDto(store, row, blockedReason, lookup);
  });
  return {
    id: wait.id,
    reason: wait.reason,
    conditions,
    blocked: conditions.some((condition) => condition.blocked),
  };
}

export function blockedStageWait(
  store: FolioStore,
  taskId: string,
  lookup?: Partial<StageWaitLookup>,
): StageWaitDto | null {
  const wait = lookup?.getActiveWait ? lookup.getActiveWait(taskId) : store.workflow.activeStageWait(taskId);
  if (!wait) return null;
  const presented = presentStageWait(store, wait, lookup);
  return presented.blocked ? presented : null;
}

export function waitResumeText(store: FolioStore, runId: string): string | null {
  const wait = store.workflow.stageWaitForRun(runId);
  if (!wait || wait.status !== "satisfied") return null;
  const lines = store.workflow.stageWaitConditions(wait.id).map((row) => {
    const summary = parseSummary(row.summary_json);
    const isTerminal = row.event_type === "task.terminal";
    const outcome = isTerminal && (summary.outcome === "done" || summary.outcome === "closed")
      ? ` (${summary.outcome})`
      : "";
    const stageId = isTerminal ? "-" : (summary.targetStageId ?? row.target_stage_id ?? "-");
    const stageLabel = !isTerminal && summary.stageName ? `(${summary.stageName}) ` : "";
    return `- ${summary.eventType ?? row.event_type}${outcome} task ${summary.targetTaskId ?? row.target_task_id} stage ${stageId} ${stageLabel}seq ${summary.eventSeq ?? row.event_seq ?? "-"} at ${summary.at ?? row.event_at ?? row.satisfied_at ?? ""}`;
  });
  return [
    "This stage was waiting and can continue now.",
    wait.reason ? `Reason: ${wait.reason}` : "",
    ...lines,
    "Continue the current stage. The summary above is only the milestone that woke this stage.",
  ].filter(Boolean).join("\n");
}

function conditionBlockedReason(
  store: FolioStore,
  row: StageWaitConditionRow,
  lookup?: Partial<StageWaitLookup>,
): StageWaitBlockedReason | null {
  if (row.satisfied_at) return null;
  const target = lookup?.getTask ? lookup.getTask(row.target_task_id) : store.tasks.getTask(row.target_task_id);
  if (!target) return "target_deleted";
  if (row.event_type === "task.terminal") return null;
  if (row.event_type === "task.closed") return workflowAlreadyDone(target) ? "target_done" : null;
  if (isTaskClosed(target)) return "target_closed";
  if (!row.target_stage_id) return null;
  const stage = lookup?.getActiveTaskStage
    ? lookup.getActiveTaskStage(row.target_stage_id)
    : store.workflow.getActiveTaskStage(row.target_stage_id);
  return !stage || stage.task_id !== target.id ? "stage_missing" : null;
}

function toConditionDto(
  store: FolioStore,
  row: StageWaitConditionRow,
  blockedReason: StageWaitBlockedReason | null,
  lookup?: Partial<StageWaitLookup>,
): StageWaitDto["conditions"][number] {
  const target = lookup?.getTask ? lookup.getTask(row.target_task_id) : store.tasks.getTask(row.target_task_id);
  const stage = row.target_stage_id
    ? (lookup?.getTaskStage ? lookup.getTaskStage(row.target_stage_id) : store.workflow.getTaskStage(row.target_stage_id))
    : null;
  const summary = parseSummary(row.summary_json);
  const storedTitle = row.target_title.trim();
  const isTerminal = row.event_type === "task.terminal";
  const outcome = isTerminal && row.satisfied_at != null && (summary.outcome === "done" || summary.outcome === "closed")
    ? summary.outcome
    : undefined;
  return {
    targetTaskId: row.target_task_id,
    targetTitle: target?.title ?? (storedTitle || row.target_task_id),
    targetStageId: row.target_stage_id,
    stageName: isTerminal ? null : typeof summary.stageName === "string" ? summary.stageName : stage?.name ?? null,
    eventType: row.event_type as StageWaitEventType,
    satisfied: row.satisfied_at != null,
    blocked: blockedReason !== null,
    blockedReason,
    ...(outcome ? { outcome } : {}),
  };
}

function minimalSummary(
  target: TaskRow,
  stage: TaskStageRow | null,
  condition: WaitConditionInput,
  eventSeq: number | null,
  at: string,
  outcome?: "done" | "closed",
) {
  return {
    targetTaskId: target.id,
    targetStageId: condition.targetStageId,
    stageName: condition.eventType === "task.terminal" ? null : stage?.name ?? null,
    eventType: condition.eventType,
    eventSeq,
    at,
    ...(outcome ? { outcome } : {}),
  };
}

function parseSummary(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseCondition(value: unknown): WaitConditionInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "stage.wait_condition_malformed");
  }
  const record = value as Record<string, unknown>;
  const eventType = record.eventType;
  if (typeof eventType !== "string" || !STAGE_WAIT_EVENT_TYPES.includes(eventType as StageWaitEventType)) {
    throw httpError(400, "bad_field", "stage.wait_event_unsupported");
  }
  const targetTaskId = requiredId(record.targetTaskId, "目标任务");
  const stageEvents = eventType === "stage.delivered" || eventType === "stage.entered";
  const targetStageId = record.targetStageId == null || record.targetStageId === "" ? null : requiredId(record.targetStageId, "目标阶段");
  if (stageEvents && !targetStageId) {
    throw httpError(400, "bad_field", "stage.wait_stage_required");
  }
  if ((eventType === "task.done" || eventType === "task.closed" || eventType === "task.terminal") && targetStageId) {
    throw httpError(400, "bad_field", "stage.wait_task_level_no_stage");
  }
  return { targetTaskId, eventType: eventType as StageWaitEventType, targetStageId };
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 80) {
    throw httpError(400, "bad_field", "stage.wait_id_invalid", { label });
  }
  return value.trim();
}

function textReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length > MAX_REASON) {
    throw httpError(400, "bad_field", "stage.wait_reason_too_long");
  }
  return value.trim();
}

function blockStillOpen(store: FolioStore, link: TaskLinkRow): boolean {
  if (link.relation !== "blocks") return false;
  const source = store.tasks.getTask(link.source_task_id);
  if (!source || source.status === "done") return false;
  if (!link.unlock_stage_id) return true;
  const stage = store.workflow.getActiveTaskStage(link.unlock_stage_id);
  return !(stage?.task_id === source.id && stage.status === "delivered");
}
