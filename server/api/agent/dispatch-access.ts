import type { FolioActor } from "../../actors.js";
import { mapConnectionPhase, type DispatchConnectionStatus } from "../../domain/task-dispatch-context.js";
import { OPEN_RUN_STATUS } from "../../domain/workflow/rules.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";

export function runDispatchAllowed(store: FolioStore, actor: FolioActor): boolean {
  if (actor.kind !== "run") return false;
  const task = store.tasks.getTask(actor.taskId);
  const run = store.runs.getStageRun(actor.stageRunId);
  if (!task || !run || run.task_id !== task.id || task.current_run_id !== run.id) return false;
  return openDispatchStage(store, task, run);
}

export function assertDispatchRunActor(store: FolioStore, actor: FolioActor): void {
  if (!runDispatchAllowed(store, actor)) {
    throw httpError(403, "dispatch_disabled", "agent.dispatch_stage_disabled");
  }
}

export function adminDispatchAllowed(store: FolioStore, taskId: string): boolean {
  const task = store.tasks.getTask(taskId);
  if (!task) return false;
  const run = task.current_run_id ? store.runs.getStageRun(task.current_run_id) : null;
  if (!run) return false;
  return openDispatchStage(store, task, run);
}

function openDispatchStage(store: FolioStore, task: { id: string; closed_at: string | null; status: string; workflow_state: string }, run: { id: string; task_id: string; task_stage_id: string; status: string }): boolean {
  if (task.closed_at || task.status === "closed" || task.status === "done" || task.workflow_state === "completed") return false;
  if (run.task_id !== task.id || OPEN_RUN_STATUS[run.status] !== true) return false;
  const freshTask = store.tasks.getTask(task.id);
  const stageId = freshTask?.current_stage_id;
  const stage = stageId ? store.workflow.getActiveTaskStage(stageId) : null;
  if (!stage || stage.task_id !== task.id || stage.kind !== "agent" || stage.allow_agent_dispatch !== 1 || run.task_stage_id !== stage.id) return false;
  return !store.workflow.listTaskStages(task.id).some((item) => item.position > stage.position);
}

export function assertDispatchAdminActor(store: FolioStore, taskId: string): void {
  if (!adminDispatchAllowed(store, taskId)) {
    throw httpError(403, "dispatch_disabled", "agent.dispatch_stage_disabled");
  }
}

export function dispatchConnectionStatus(bridge: { viewOne(id: string): { connection: string } }): (connectionId: string) => DispatchConnectionStatus {
  return (connectionId) => {
    try {
      return mapConnectionPhase(bridge.viewOne(connectionId).connection);
    } catch {
      return "unknown";
    }
  };
}