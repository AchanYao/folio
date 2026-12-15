import type { StageWaitDto } from "@shared/dto/workflow.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow, StageWaitConditionRow, StageWaitRow } from "../store/workflow.js";
import type { TaskLinkRow, TaskRow } from "../store/tasks.js";
import { httpError } from "../errors.js";
import { redactSensitiveText } from "../redact.js";
import { isTaskClosed } from "./task-closure.js";
import { STAGE_WAIT_EVENT_TYPES, type StageWaitEventType } from "./task-events.js";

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
  if (condition.eventType === "stage.rejected") {
    return { row: rowBase, already: false, trigger: null };
  }
  const already = condition.eventType === "task.done"
    ? target.status === "done"
    : condition.eventType === "task.closed"
      ? target.status === "closed"
      : condition.eventType === "stage.delivered"
        ? stage?.status === "delivered"
        : stage?.status === "active" || stage?.status === "delivered";
  if (!already) return { row: rowBase, already: false, trigger: null };
  const summary = minimalSummary(target, stage, condition, null, at);
  return {
    already: true,
    trigger: toConditionDto(store, { ...rowBase, satisfied_at: at, summary_json: JSON.stringify(summary) }, false),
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

export function presentStageWait(store: FolioStore, wait: StageWaitRow): StageWaitDto {
  const conditions = store.workflow.stageWaitConditions(wait.id).map((row) => {
    const blocked = conditionBlocked(store, row);
    return toConditionDto(store, row, blocked);
  });
  return {
    id: wait.id,
    reason: wait.reason,
    conditions,
    blocked: conditions.some((condition) => condition.blocked),
  };
}

export function blockedStageWait(store: FolioStore, taskId: string): StageWaitDto | null {
  const wait = store.workflow.activeStageWait(taskId);
  if (!wait) return null;
  const presented = presentStageWait(store, wait);
  return presented.blocked ? presented : null;
}

export function waitResumeText(store: FolioStore, runId: string): string | null {
  const wait = store.workflow.stageWaitForRun(runId);
  if (!wait || wait.status !== "satisfied") return null;
  const lines = store.workflow.stageWaitConditions(wait.id).map((row) => {
    const summary = parseSummary(row.summary_json);
    return `- ${summary.eventType ?? row.event_type} task ${summary.targetTaskId ?? row.target_task_id} stage ${summary.targetStageId ?? row.target_stage_id ?? "-"} ${summary.stageName ? `(${summary.stageName}) ` : ""}seq ${summary.eventSeq ?? row.event_seq ?? "-"} at ${summary.at ?? row.event_at ?? row.satisfied_at ?? ""}`;
  });
  return [
    "This stage was waiting and can continue now.",
    wait.reason ? `Reason: ${wait.reason}` : "",
    ...lines,
    "Continue the current stage. The summary above is only the milestone that woke this stage.",
  ].filter(Boolean).join("\n");
}

function conditionBlocked(store: FolioStore, row: StageWaitConditionRow): boolean {
  if (row.satisfied_at) return false;
  const target = store.tasks.getTask(row.target_task_id);
  if (!target) return true;
  if (row.event_type === "task.closed") return false;
  if (isTaskClosed(target)) return true;
  if (!row.target_stage_id) return false;
  const stage = store.workflow.getActiveTaskStage(row.target_stage_id);
  return !stage || stage.task_id !== target.id;
}

function toConditionDto(store: FolioStore, row: StageWaitConditionRow, blocked: boolean): StageWaitDto["conditions"][number] {
  const target = store.tasks.getTask(row.target_task_id);
  const stage = row.target_stage_id ? store.workflow.getTaskStage(row.target_stage_id) : null;
  const summary = parseSummary(row.summary_json);
  const storedTitle = row.target_title.trim();
  return {
    targetTaskId: row.target_task_id,
    targetTitle: target?.title ?? (storedTitle || row.target_task_id),
    targetStageId: row.target_stage_id,
    stageName: typeof summary.stageName === "string" ? summary.stageName : stage?.name ?? null,
    eventType: row.event_type as StageWaitEventType,
    satisfied: row.satisfied_at != null,
    blocked,
  };
}

function minimalSummary(target: TaskRow, stage: TaskStageRow | null, condition: WaitConditionInput, eventSeq: number | null, at: string) {
  return {
    targetTaskId: target.id,
    targetStageId: condition.targetStageId,
    stageName: stage?.name ?? null,
    eventType: condition.eventType,
    eventSeq,
    at,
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
  if ((eventType === "task.done" || eventType === "task.closed") && targetStageId) {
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
