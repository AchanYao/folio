import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ScheduleImportedTaskDto, ScheduleRunDto, ScheduleRunTaskPreviewDto, ScheduleRunTaskResultDto } from "@shared/dto/schedules.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { ScheduleRunImportTask } from "../store/schedule-imports.js";
import type { TaskRow } from "../store/tasks.js";
import { assertProjectActive } from "../default-project.js";
import { HttpError, httpError } from "../errors.js";
import { presentTask } from "../api/present.js";
import type { PaseoBridge } from "./bridge.js";
import { redactScheduleText } from "./schedule-view.js";
import {
  assembleScheduleImportDraft,
  SCHEDULE_IMPORT_DESCRIPTION_MAX,
  SCHEDULE_IMPORT_TITLE_MAX,
  type ScheduleImportTruncation,
  scheduleImportExternalRef,
} from "./schedule-task-draft.js";

type ImportOptions = { store: FolioStore; bridge: PaseoBridge };

export type ScheduleTaskRowInput = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  owner_name: string;
  reviewer_name: string;
  created_at: string;
  updated_at: string;
  external_ref: string;
};

const TRUNCATION_NOTE = /\[已截断\] 原脱敏输出 (\d+) 个字符，保留 (\d+) 个字符。$/;
const previewKey = randomBytes(32);

export function attachImportedTasks(store: FolioStore, connectionId: string, scheduleId: string, runs: ScheduleRunDto[]): ScheduleRunDto[] {
  const imported = store.scheduleImports.listScheduleRunImports(connectionId, scheduleId);
  if (imported.length === 0) return runs;
  const byRun = new Map(imported.map((row) => [row.run_id, row]));
  return runs.map((run) => {
    const row = byRun.get(run.id);
    return row ? { ...run, importedTask: toImported(row) } : run;
  });
}

export async function previewScheduleRunTask(
  opts: ImportOptions,
  connectionId: string,
  scheduleId: string,
  runId: string,
): Promise<ScheduleRunTaskPreviewDto> {
  const existing = opts.store.scheduleImports.getScheduleRunImport(connectionId, scheduleId, runId);
  if (existing) return previewExisting(opts.store, connectionId, scheduleId, runId, existing, opts.bridge.knownSecrets());
  const loaded = await loadImportableRun(opts.bridge, connectionId, scheduleId, runId);
  return {
    existingTask: null,
    source: loaded.source,
    draft: { title: loaded.draft.title, description: loaded.draft.description },
    truncation: loaded.draft.truncation,
    previewToken: previewTokenFor(connectionId, scheduleId, runId, loaded.draft.description),
  };
}

export async function confirmScheduleRunTask(
  opts: ImportOptions & { buildTaskRow: (input: ScheduleTaskRowInput) => TaskRow },
  connectionId: string,
  scheduleId: string,
  runId: string,
  body: Record<string, unknown>,
  actorName: string,
): Promise<ScheduleRunTaskResultDto & { created: boolean }> {
  const existing = opts.store.scheduleImports.getScheduleRunImport(connectionId, scheduleId, runId);
  if (existing) return { created: false, deduplicated: true, task: savedTask(opts.store, existing.task_id) };
  const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
  if (!projectId) throw httpError(400, "bad_project", "service.project_required");
  const initialProject = opts.store.tasks.getProject(projectId);
  if (!initialProject) throw httpError(400, "bad_project", "service.project_required");
  assertProjectActive(initialProject);
  const loaded = await loadImportableRun(opts.bridge, connectionId, scheduleId, runId);
  const previewToken = typeof body.previewToken === "string" ? body.previewToken : "";
  if (!previewToken) throw httpError(400, "preview_required", "paseo.preview_required");
  if (!samePreviewToken(previewTokenFor(connectionId, scheduleId, runId, loaded.draft.description), previewToken)) {
    throw httpError(409, "preview_stale", "paseo.preview_stale");
  }
  const title = body.title === undefined ? loaded.draft.title : readTitle(body.title);
  const now = new Date().toISOString();
  const taskId = newId("tsk");
  let createdId: string;
  let created: boolean;
  try {
    const outcome = opts.store.transaction(() => {
      const again = opts.store.scheduleImports.getScheduleRunImport(connectionId, scheduleId, runId);
      if (again) return { created: false, taskId: again.task_id };
      const freshProject = opts.store.tasks.getProject(projectId);
      if (!freshProject) throw httpError(400, "bad_project", "paseo.project_gone");
      assertProjectActive(freshProject);
      if (!opts.store.tasks.touchProject(projectId, now)) throw httpError(400, "bad_project", "paseo.project_gone");
      opts.store.tasks.insertTask(opts.buildTaskRow({
        id: taskId,
        project_id: projectId,
        title,
        description: loaded.draft.description,
        owner_name: actorName,
        reviewer_name: actorName,
        created_at: now,
        updated_at: now,
        external_ref: scheduleImportExternalRef(connectionId, scheduleId, runId),
      }));
      opts.store.collaboration.insertActivity({
        id: newId("act"),
        task_id: taskId,
        actor_type: "human",
        actor_name: actorName,
        kind: "created",
        body: "从定时运行建立了待办。",
        created_at: now,
      });
      opts.store.scheduleImports.insertScheduleRunImport({
        connection_id: connectionId,
        schedule_id: scheduleId,
        run_id: runId,
        task_id: taskId,
        created_at: now,
      });
      return { created: true, taskId };
    });
    created = outcome.created;
    createdId = outcome.taskId;
  } catch (error) {
    if (!isImportConflict(error)) throw error;
    const again = opts.store.scheduleImports.getScheduleRunImport(connectionId, scheduleId, runId);
    if (!again) throw error;
    created = false;
    createdId = again.task_id;
  }
  return { created, deduplicated: !created, task: savedTask(opts.store, createdId) };
}

async function loadImportableRun(bridge: PaseoBridge, connectionId: string, scheduleId: string, runId: string) {
  let schedule;
  let runs;
  try {
    schedule = await bridge.inspectSchedule(connectionId, scheduleId);
    runs = await bridge.scheduleLogs(connectionId, scheduleId);
  } catch (error) {
    throw importReadError(error);
  }
  if (schedule.id !== scheduleId || schedule.connectionId !== connectionId) {
    throw httpError(409, "source_mismatch", "paseo.source_mismatch");
  }
  const run = runs.find((item) => item.id === runId && item.id.trim().length > 0);
  if (!run) throw httpError(404, "not_found", "paseo.run_not_found");
  if (run.status !== "succeeded") throw httpError(409, "run_not_importable", "paseo.run_not_succeeded");
  const output = run.output ?? "";
  if (output.trim().length === 0) throw httpError(409, "run_not_importable", "paseo.run_output_empty");
  const secrets = bridge.knownSecrets();
  const shown = (value: string) => redactScheduleText(value, secrets);
  requireExactSource(connectionId, "宿主机", secrets);
  requireExactSource(scheduleId, "定时任务", secrets);
  requireExactSource(runId, "运行", secrets);
  requireExactSource(run.scheduledFor, "触发时间", secrets);
  requireExactSource(run.startedAt, "开始时间", secrets);
  if (run.endedAt) requireExactSource(run.endedAt, "结束时间", secrets);
  const draft = assembleScheduleImportDraft({
    connectionId: schedule.connectionId,
    connectionName: shown(schedule.connectionName),
    scheduleId: schedule.id,
    scheduleName: schedule.name == null ? null : shown(schedule.name),
    prompt: shown(schedule.prompt),
    runId: run.id,
    scheduledFor: run.scheduledFor,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    agentId: run.agentId ? shown(run.agentId) : null,
    workspaceId: run.workspaceId ? shown(run.workspaceId) : null,
    output: shown(output),
  });
  if (draft.description.length > SCHEDULE_IMPORT_DESCRIPTION_MAX) {
    throw httpError(409, "run_not_importable", "paseo.run_source_too_long");
  }
  return {
    draft,
    source: {
      connectionId: schedule.connectionId,
      connectionName: shown(schedule.connectionName),
      scheduleId: schedule.id,
      scheduleName: schedule.name == null ? null : shown(schedule.name),
      runId: run.id,
      status: run.status,
      scheduledFor: run.scheduledFor,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      agentId: run.agentId ? shown(run.agentId) : null,
      workspaceId: run.workspaceId ? shown(run.workspaceId) : null,
    },
  };
}

function previewExisting(
  store: FolioStore,
  connectionId: string,
  scheduleId: string,
  runId: string,
  existing: ScheduleRunImportTask,
  secrets: readonly string[],
): ScheduleRunTaskPreviewDto {
  const task = savedTask(store, existing.task_id);
  const connection = store.connections.getConnection(connectionId);
  const connectionName = redactScheduleText(connection?.name ?? connectionId, secrets);
  return {
    existingTask: toImported(existing),
    source: {
      connectionId,
      connectionName,
      scheduleId,
      scheduleName: null,
      runId,
      status: null,
      scheduledFor: null,
      startedAt: null,
      endedAt: null,
      agentId: null,
      workspaceId: null,
    },
    draft: { title: task.title, description: task.description },
    truncation: truncationFromSaved(task.description),
    previewToken: null,
  };
}

function truncationFromSaved(description: string): ScheduleImportTruncation {
  const match = TRUNCATION_NOTE.exec(description);
  if (!match) {
    return {
      truncated: false,
      originalOutputLength: description.length,
      savedOutputLength: description.length,
      maxDescriptionLength: SCHEDULE_IMPORT_DESCRIPTION_MAX,
    };
  }
  return {
    truncated: true,
    originalOutputLength: Number(match[1]),
    savedOutputLength: Number(match[2]),
    maxDescriptionLength: SCHEDULE_IMPORT_DESCRIPTION_MAX,
  };
}

function previewTokenFor(connectionId: string, scheduleId: string, runId: string, description: string): string {
  return createHmac("sha256", previewKey).update(JSON.stringify({ connectionId, scheduleId, runId, description })).digest("base64url");
}

function samePreviewToken(expected: string, given: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(given);
  return left.length === right.length && timingSafeEqual(left, right);
}

function requireExactSource(value: string, label: string, secrets: readonly string[]): void {
  if (redactScheduleText(value, secrets) !== value) {
    throw httpError(409, "source_unsafe", "paseo.source_unsafe", { label });
  }
}

function savedTask(store: FolioStore, taskId: string): ScheduleRunTaskResultDto["task"] {
  const task = store.tasks.getTask(taskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return presentTask(task);
}

function toImported(row: ScheduleRunImportTask): ScheduleImportedTaskDto {
  return {
    id: row.task_id,
    title: row.title,
    projectId: row.project_id,
    projectName: row.project_name,
    status: row.status,
    workflowState: row.workflow_state,
  };
}

function readTitle(value: unknown): string {
  if (typeof value !== "string") throw httpError(400, "bad_field", "field.must_be_text", { label: "标题" });
  const title = value.trim();
  if (title.length < 1) throw httpError(400, "bad_field", "field.required", { label: "标题" });
  if (title.length > SCHEDULE_IMPORT_TITLE_MAX) throw httpError(400, "bad_field", "field.too_long", { label: "标题" });
  return title;
}

function importReadError(error: unknown): HttpError {
  if (error instanceof HttpError) {
    if (error.status === 504 || error.code === "schedule_timeout" || /timeout|timed out/i.test(error.message)) {
      return httpError(504, "schedule_timeout", "paseo.run_read_timeout");
    }
    return error;
  }
  return httpError(502, "paseo_unavailable", "paseo.run_read_failed");
}

function isImportConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  const message = error instanceof Error ? error.message : "";
  return code.startsWith("SQLITE_CONSTRAINT") && message.includes("schedule_run_imports");
}
