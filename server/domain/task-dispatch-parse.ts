import { httpError } from "../errors.js";
import { optionalNextAction, text } from "../http/validate.js";
import { startWorktreeFromBody, type StartWorktree } from "../project-fields.js";
import { priorityForCreate } from "../priority.js";
import { redactSensitiveText } from "../redact.js";
import type { FolioStore } from "../store/index.js";
import type { WorkflowStageInput } from "../store/templates.js";
import type { TaskPriority } from "@shared/vocab.js";
import { rejectRetiredResourceFields } from "./resource-pools/settings.js";
import { parseStages } from "./templates/stages.js";
import { forbidStageTokenPromptBinding } from "../prompt-templates.js";

export type SplitChildSpec = {
  title: string;
  description: string;
  acceptanceCriteria: string;
  priority: TaskPriority;
  projectId: string | null;
  templateId: string | null;
  stages: WorkflowStageInput[] | null;
  worktree: StartWorktree;
  autoStart: boolean;
};

export type DispatchRequest =
  | { action: "route_project_template"; reason: string; projectId: string; templateId: string | null; worktree: StartWorktree; nextAction?: string }
  | { action: "run_direct"; reason: string; projectId: string | null; stages: WorkflowStageInput[]; worktree: StartWorktree; nextAction?: string }
  | { action: "complete"; reason: string; summary: string }
  | { action: "split"; reason: string; closeParent: boolean; tasks: SplitChildSpec[] };

export function parseDispatchRequest(
  body: Record<string, unknown>,
  knownSecrets: readonly string[],
  stageToken = false,
  store?: FolioStore,
  defaultProjectId?: string | null,
): DispatchRequest {
  rejectRetiredResourceFields(body);
  if (Object.hasOwn(body, "taskTypeId")) {
    throw httpError(400, "bad_field", "service.task_type_dispatch_forbidden");
  }
  const action = body.action;
  if (action !== "route_project_template" && action !== "run_direct" && action !== "complete" && action !== "split") {
    throw httpError(400, "bad_field", "field.required", { label: "action" });
  }
  const reason = redactSensitiveText(text(body.reason, "分发原因", 1, 2000), knownSecrets);
  if (action === "route_project_template") {
    const templateId = blankText(body.templateId, 80);
    const nextAction = optionalNextAction(body.nextAction);
    return {
      action,
      reason,
      projectId: text(body.projectId, "项目", 1, 80),
      templateId,
      worktree: startWorktreeFromBody(body),
      ...(nextAction === undefined ? {} : { nextAction }),
    };
  }
  if (action === "run_direct") {
    if (stageToken && Array.isArray(body.stages)) body.stages.forEach(forbidStageTokenPromptBinding);
    const nextAction = optionalNextAction(body.nextAction);
    const projectId = blankText(body.projectId, 80);
    return {
      action,
      reason,
      projectId,
      stages: parseDispatchStages(body.stages, 1, 5, store, projectId ?? defaultProjectId ?? null),
      worktree: startWorktreeFromBody(body),
      ...(nextAction === undefined ? {} : { nextAction }),
    };
  }
  if (action === "complete") {
    return {
      action,
      reason,
      summary: redactSensitiveText(text(body.summary, "答复结论", 1, 20000), knownSecrets),
    };
  }
  const closeParent = body.closeParent === undefined ? true : booleanOf(body.closeParent, "closeParent");
  const rawTasks = body.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length < 2 || rawTasks.length > 10) {
    throw httpError(400, "bad_field", "dispatch.split_tasks_count");
  }
  if (stageToken) for (const task of rawTasks) {
    if (Array.isArray(task?.stages)) task.stages.forEach(forbidStageTokenPromptBinding);
  }
  const tasks = rawTasks.map((item) => parseSplitChild(item, knownSecrets, store, defaultProjectId));
  return { action, reason, closeParent, tasks };
}

function parseSplitChild(value: unknown, knownSecrets: readonly string[], store?: FolioStore, defaultProjectId?: string | null): SplitChildSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "bad_field", "setup.stage_malformed");
  }
  const record = value as Record<string, unknown>;
  rejectRetiredResourceFields(record);
  if (Object.hasOwn(record, "taskTypeId")) {
    throw httpError(400, "bad_field", "service.task_type_dispatch_forbidden");
  }
  const projectId = blankText(record.projectId, 80);
  const templateId = blankText(record.templateId, 80);
  const stages = record.stages === undefined || record.stages === null
    ? null
    : parseDispatchStages(record.stages, 1, 30, store, projectId ?? defaultProjectId ?? null);
  if (templateId && stages) throw httpError(400, "bad_field", "dispatch.split_stage_template_exclusive");
  return {
    title: text(record.title, "标题", 1, 160),
    description: redactSensitiveText(text(record.description ?? "", "说明", 0, 20000), knownSecrets),
    acceptanceCriteria: text(record.acceptanceCriteria ?? "", "验收标准", 0, 4000),
    priority: priorityForCreate(record.priority),
    projectId,
    templateId,
    stages,
    worktree: startWorktreeFromBody(record),
    autoStart: record.autoStart === undefined ? true : booleanOf(record.autoStart, "autoStart"),
  };
}

function parseDispatchStages(value: unknown, min: number, max: number, store?: FolioStore, projectId?: string | null): WorkflowStageInput[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw httpError(400, "bad_stages", "dispatch.stages_count", { min, max });
  }
  const prepared = value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    rejectRetiredResourceFields(record);
    if (record.allowAgentDispatch === true) {
      throw httpError(403, "future_permission_spread", "stage.future_spread_dispatch");
    }
    if (record.allowAgentSubmitSetupProposal === true) {
      throw httpError(403, "future_permission_spread", "stage.future_spread_setup");
    }
    if (record.allowAgentEditFutureStages === true) {
      throw httpError(403, "future_permission_spread", "stage.future_spread_edit");
    }
    if (record.allowAgentSpawnTasks === true) {
      throw httpError(403, "future_permission_spread", "stage.future_spread_spawn");
    }
    if (record.allowAgentEditTask === true) {
      throw httpError(403, "future_permission_spread", "stage.future_spread_edit_task");
    }
    const kind = record.kind === undefined || record.kind === null || record.kind === "" ? "agent" : record.kind;
    return { ...record, kind };
  });
  return parseStages(prepared, { store, projectId }).map((stage) => ({ ...stage, allow_agent_dispatch: 0 }));
}

function blankText(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label: "字段" });
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw httpError(400, "bad_field", "field.too_long", { label: "字段" });
  return trimmed;
}

function booleanOf(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw httpError(400, "bad_field", "field.must_be_boolean", { label });
  return value;
}