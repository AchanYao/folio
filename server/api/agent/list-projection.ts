import type { ScheduleTargetDto } from "@shared/dto/schedules.js";
import type { TaskDto } from "@shared/dto/task.js";
import type { WorkflowTemplateDto } from "@shared/dto/workflow.js";
import { isTaskStatus } from "@shared/vocab.js";
import type { FolioActor } from "../../actors.js";
import { httpError } from "../../errors.js";
import type { PaseoBridge } from "../../paseo/bridge.js";
import { parsePriorityFilter } from "../../priority.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskStageListSummary } from "../../store/task-list-queries.js";
import type { TaskRow } from "../../store/tasks.js";
import { parseTaskTypeFilter } from "../../task-types.js";
import { presentTask, presentTaskSummary, presentTemplates } from "../present.js";
import { listVisibleTasks } from "./ops.js";

export type QueryInputMode = "mcp" | "rest";

export type TemplateListQuery = {
  templateId?: string;
  summary: boolean;
  includePrompts: boolean;
};

export type ScheduleListQuery = {
  connectionId?: string;
  summary: boolean;
  includePrompts: boolean;
};

export type TaskListQuery = {
  projectId?: string;
  status?: string;
  q?: string;
  priority?: string;
  taskTypeId?: string;
  summary: boolean;
  activeOnly: boolean;
  limit?: number;
};

export function parseQueryBoolean(
  raw: Record<string, unknown>,
  field: string,
  mode: QueryInputMode,
): boolean | undefined {
  if (!Object.hasOwn(raw, field) || raw[field] === undefined) return undefined;
  const value = raw[field];
  if (mode === "mcp") {
    if (typeof value === "boolean") return value;
  } else {
    if (value === "true" || value === "1") return true;
    if (value === "false" || value === "0") return false;
  }
  throw httpError(400, "bad_field", "agent.query_boolean_field", { field });
}

export function parseQueryId(raw: Record<string, unknown>, field: string): string | undefined {
  if (!Object.hasOwn(raw, field) || raw[field] === undefined) return undefined;
  const value = raw[field];
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "agent.query_id_required", { field });
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw httpError(400, "bad_field", "agent.query_id_required", { field });
  }
  return trimmed;
}

export function parseTaskListLimit(raw: Record<string, unknown>, mode: QueryInputMode): number | undefined {
  if (!Object.hasOwn(raw, "limit") || raw.limit === undefined) return undefined;
  const value = raw.limit;
  if (mode === "mcp") {
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 200) {
      return value;
    }
  } else if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (parsed >= 1 && parsed <= 200) return parsed;
  }
  throw httpError(400, "bad_field", "agent.task_limit_range");
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function parseTemplateListQuery(raw: Record<string, unknown>, mode: QueryInputMode): TemplateListQuery {
  const templateId = parseQueryId(raw, "templateId");
  const summary = parseQueryBoolean(raw, "summary", mode) ?? false;
  const includePrompts = parseQueryBoolean(raw, "includePrompts", mode) ?? !summary;
  return { templateId, summary, includePrompts };
}

export function queryAgentTemplates(store: FolioStore, raw: Record<string, unknown>, mode: QueryInputMode) {
  const query = parseTemplateListQuery(raw, mode);
  const rows = query.templateId !== undefined
    ? (() => {
        const single = store.templates.getWorkflowTemplate(query.templateId);
        return single ? [single] : [];
      })()
    : store.templates.listWorkflowTemplates();
  return {
    templates: presentTemplates(store, rows).map((dto) => projectTemplate(dto, query)),
  };
}

function projectTemplate(dto: WorkflowTemplateDto, query: TemplateListQuery) {
  if (!query.summary && query.includePrompts) return dto;
  if (!query.summary) {
    const { rejectLimitPrompt, stages, ...rest } = dto;
    return {
      ...rest,
      rejectLimitPromptLength: rejectLimitPrompt.length,
      stages: stages.map(({ promptTemplate, ...stageRest }) => ({
        ...stageRest,
        promptTemplateLength: promptTemplate.length,
      })),
    };
  }
  return {
    id: dto.id,
    name: dto.name,
    description: dto.description,
    version: dto.version,
    catalogConnectionId: dto.catalogConnectionId,
    maxRejects: dto.maxRejects,
    ...(query.includePrompts
      ? { rejectLimitPrompt: dto.rejectLimitPrompt }
      : { rejectLimitPromptLength: dto.rejectLimitPrompt.length }),
    archiveAgentOnStageDeliver: dto.archiveAgentOnStageDeliver,
    archiveWorkspaceOnWorkflowComplete: dto.archiveWorkspaceOnWorkflowComplete,
    reuseStageAgent: dto.reuseStageAgent,
    stageCount: dto.stages.length,
    updatedAt: dto.updatedAt,
    stages: dto.stages.map((stage) => ({
      id: stage.id,
      position: stage.position,
      name: stage.name,
      kind: stage.kind,
      provider: stage.provider,
      connectionId: stage.connectionId,
      autoAdvance: stage.autoAdvance,
      isolateWorkspace: stage.isolateWorkspace,
      ...(query.includePrompts
        ? { promptTemplate: stage.promptTemplate }
        : { promptTemplateLength: stage.promptTemplate.length }),
    })),
  };
}

export function parseScheduleListQuery(raw: Record<string, unknown>, mode: QueryInputMode): ScheduleListQuery {
  const summary = parseQueryBoolean(raw, "summary", mode) ?? false;
  const includePrompts = parseQueryBoolean(raw, "includePrompts", mode) ?? !summary;
  const connectionId = optionalString(raw.connectionId);
  return { connectionId, summary, includePrompts };
}

export async function queryAgentSchedules(
  store: FolioStore,
  bridge: PaseoBridge,
  raw: Record<string, unknown>,
  mode: QueryInputMode,
) {
  const query = parseScheduleListQuery(raw, mode);
  const row = query.connectionId ? store.connections.getConnection(query.connectionId) : null;
  if (mode === "rest" && query.connectionId && !row) {
    throw httpError(404, "not_found", "connection.not_found");
  }
  if (row && row.driver_type !== "paseo") throw httpError(400, "unsupported_driver_capability", "connection.unsupported_driver_capability");
  const hosts = await bridge.listAllSchedules(query.connectionId, "en");
  if (!query.summary && query.includePrompts) return { hosts };
  return {
    hosts: hosts.map((host) => ({
      ...host,
      schedules: host.schedules.map((schedule) => {
        const target = projectScheduleTarget(schedule.target, query.includePrompts);
        if (!query.summary) {
          const { prompt, target: _target, ...rest } = schedule;
          void _target;
          return {
            ...rest,
            target,
            promptLength: prompt.length,
          };
        }
        return {
          id: schedule.id,
          connectionId: schedule.connectionId,
          connectionName: schedule.connectionName,
          name: schedule.name,
          status: schedule.status,
          cadence: schedule.cadence,
          target,
          ...(query.includePrompts
            ? { prompt: schedule.prompt }
            : { promptLength: schedule.prompt.length }),
          promptRedacted: schedule.promptRedacted,
          nextRunAt: schedule.nextRunAt,
          lastRunAt: schedule.lastRunAt,
          updatedAt: schedule.updatedAt,
        };
      }),
    })),
  };
}

function projectScheduleTarget(target: ScheduleTargetDto, includePrompts: boolean): Record<string, unknown> | ScheduleTargetDto {
  if (includePrompts || target.type !== "new-agent") return target;
  if (typeof target.config.systemPrompt !== "string") return target;
  const { systemPrompt, ...configRest } = target.config;
  return {
    ...target,
    config: {
      ...configRest,
      systemPromptLength: systemPrompt.length,
    },
  };
}

export function parseTaskListQuery(raw: Record<string, unknown>, mode: QueryInputMode): TaskListQuery {
  const summary = parseQueryBoolean(raw, "summary", mode) ?? false;
  const activeOnly = parseQueryBoolean(raw, "activeOnly", mode) ?? false;
  const limit = parseTaskListLimit(raw, mode);
  return {
    projectId: optionalString(raw.projectId),
    status: optionalString(raw.status),
    q: optionalString(raw.q),
    priority: optionalString(raw.priority),
    taskTypeId: optionalString(raw.taskTypeId),
    summary,
    activeOnly,
    limit,
  };
}

export function queryAgentTasks(
  store: FolioStore,
  actor: FolioActor,
  raw: Record<string, unknown>,
  mode: QueryInputMode,
) {
  const query = parseTaskListQuery(raw, mode);
  if (actor.kind === "agent") {
    if (query.status && !isTaskStatus(query.status)) throw httpError(400, "bad_status", "task.unknown_status");
    const filter = {
      projectId: query.projectId,
      status: query.status,
      activeOnly: query.activeOnly || undefined,
      q: query.q,
      priority: parsePriorityFilter(query.priority),
      taskTypeId: parseTaskTypeFilter(store, query.taskTypeId),
      summary: query.summary,
    };
    const total = query.limit === undefined ? undefined : store.tasks.countTasksMatching(filter);
    const sliced = store.tasks.listTasks({
      ...filter,
      ...(query.limit === undefined ? {} : { limit: query.limit, offset: 0 }),
    });
    const currentStageByTask = loadCurrentStagesByTask(store, sliced);
    const tasks = sliced.map((row) => projectTask(row, query.summary, currentStageByTask.get(row.id) ?? null));
    if (total === undefined) return { tasks };
    return {
      tasks,
      total,
      hasMore: total > sliced.length,
    };
  }
  const rows: TaskRow[] = listVisibleTasks(store, actor, {}).filter((task) => !query.activeOnly || (task.status !== "done" && task.status !== "closed"));
  const sliced = query.limit === undefined ? rows : rows.slice(0, query.limit);
  const currentStageByTask = loadCurrentStagesByTask(store, sliced);
  const tasks = sliced.map((row) => projectTask(row, query.summary, currentStageByTask.get(row.id) ?? null));
  if (query.limit === undefined) {
    return { tasks };
  }
  const total = rows.length;
  return {
    tasks,
    total,
    hasMore: total > sliced.length,
  };
}

function loadCurrentStagesByTask(store: FolioStore, rows: readonly TaskRow[]): Map<string, TaskStageListSummary> {
  const byTask = new Map<string, TaskStageListSummary>();
  const taskById = new Map<string, TaskRow>();
  const taskIds: string[] = [];
  for (const row of rows) {
    if (!row.current_stage_id) continue;
    taskById.set(row.id, row);
    taskIds.push(row.id);
  }
  if (taskIds.length === 0) return byTask;
  for (const stage of store.workflow.listActiveTaskStageSummaries(taskIds)) {
    const owner = taskById.get(stage.task_id);
    if (owner && owner.current_stage_id === stage.id) {
      byTask.set(stage.task_id, stage);
    }
  }
  return byTask;
}

function projectTask(
  row: TaskRow,
  summary: boolean,
  currentStage: TaskStageListSummary | null,
): TaskDto | Record<string, unknown> {
  const currentStageName = currentStage?.name ?? null;
  const currentStageKind = currentStage?.kind ?? null;
  if (!summary) {
    const dto = presentTask(row);
    return {
      ...dto,
      currentStageName,
      currentStageKind,
    };
  }
  const dto = presentTaskSummary(row);
  return {
    id: dto.id,
    projectId: dto.projectId,
    projectName: dto.projectName,
    title: dto.title,
    status: dto.status,
    priority: dto.priority,
    taskTypeId: dto.taskTypeId,
    taskType: dto.taskType,
    workflowState: dto.workflowState,
    currentStageId: dto.currentStageId,
    currentStageName,
    currentStageKind,
    currentRunId: dto.currentRunId,
    templateId: dto.templateId,
    nextAction: dto.nextAction,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
    completedAt: dto.completedAt,
    closedAt: dto.closedAt,
  };
}
