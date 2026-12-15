import { stageAdmission, stageBucket, type StageConcurrencyFields } from "@shared/stage-concurrency.js";
import type { SlotWaitDto } from "@shared/dto/workflow.js";
import type { FolioStore } from "../store/index.js";
import type { TaskStageRow } from "../store/workflow.js";
import type { TaskRow } from "../store/tasks.js";
import { readSchedulingPolicy } from "../scheduling-settings.js";

function fieldsOf(stage: Pick<TaskStageRow, "id" | "kind" | "source_stage_id" | "max_concurrency" | "concurrency_key">): StageConcurrencyFields {
  return {
    kind: stage.kind,
    id: stage.id,
    sourceStageId: stage.source_stage_id,
    maxConcurrency: stage.max_concurrency,
    concurrencyKey: stage.concurrency_key,
  };
}

/** Live reason a task is sitting in `waiting_slot`. Null when it is not. */
export function presentSlotWait(store: FolioStore, task: TaskRow): SlotWaitDto | null {
  if (task.workflow_state !== "waiting_slot") return null;
  const project = store.tasks.getProject(task.project_id);
  if (!project) return null;
  const stage = task.current_stage_id ? store.workflow.getActiveTaskStage(task.current_stage_id) ?? store.workflow.getTaskStage(task.current_stage_id) : null;
  const running = store.runs.countRunningTasks(project.id, task.id);
  if (project.max_concurrency > 0 && running >= project.max_concurrency) {
    return { reason: "project_limit", limit: project.max_concurrency, concurrencyKey: null, activeCount: running };
  }
  const mine = stage ? stageBucket(fieldsOf(stage)) : null;
  const occupants = store.runs.listStageSlotOccupants(project.id, task.id).map((row) => ({
    kind: row.kind,
    id: row.stage_id,
    sourceStageId: row.source_stage_id,
    maxConcurrency: row.max_concurrency,
    concurrencyKey: row.concurrency_key,
  }));
  if (stage && mine) {
    const admission = stageAdmission(fieldsOf(stage), occupants);
    if (!admission.ok) {
      const blockingLimit = Number.isFinite(admission.minActiveLimit) ? Math.min(mine.limit, admission.minActiveLimit) : mine.limit;
      return {
        reason: mine.concurrencyKey ? "concurrency_key" : "stage_limit",
        limit: blockingLimit,
        concurrencyKey: mine.concurrencyKey,
        activeCount: admission.activeCount,
      };
    }
  }
  const bucketCount = stage && mine ? stageAdmission(fieldsOf(stage), occupants).activeCount : running;
  if (readSchedulingPolicy(store) === "earlier_first") {
    return {
      reason: "earlier_first",
      limit: project.max_concurrency > 0 ? project.max_concurrency : mine?.limit ?? null,
      concurrencyKey: project.max_concurrency > 0 ? null : mine?.concurrencyKey ?? null,
      activeCount: project.max_concurrency > 0 ? running : bucketCount,
    };
  }
  return { reason: "project_limit", limit: project.max_concurrency > 0 ? project.max_concurrency : null, concurrencyKey: null, activeCount: running };
}

export async function drainTaskProjects(
  engine: { drainWaitingSlots(projectId: string): Promise<void> },
  store: FolioStore,
  taskIds: Iterable<string>,
): Promise<void> {
  const projects = new Set<string>();
  for (const id of taskIds) {
    const task = store.tasks.getTask(id);
    if (task) projects.add(task.project_id);
  }
  for (const projectId of projects) await engine.drainWaitingSlots(projectId);
}
