import type { FolioActor } from "../../actors.js";
import { assertStageRunCurrent } from "../../domain/stage-run-guard.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskRow } from "../../store/tasks.js";
import { assertClientTokenStillActive, requireTokenPermissions } from "../../token-auth.js";

export function requireTaskAccess(store: FolioStore, id: string, actor: FolioActor): TaskRow {
  const task = store.tasks.getTask(id);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  if (actor.kind === "run" && actor.taskId !== task.id) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
  return task;
}

export function requireLinkedTaskAccess(store: FolioStore, actor: FolioActor, taskId: string, linkedTaskId: string): TaskRow {
  if (actor.kind === "run") {
    if (actor.taskId !== taskId) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    assertStageRunCurrent(store, taskId, actor.stageRunId, actor.tokenId);
  } else {
    requireTokenPermissions(assertClientTokenStillActive(store, actor.tokenId), "tasks:read");
    requireTaskAccess(store, taskId, actor);
  }
  if (linkedTaskId === taskId || !store.tasks.listTaskLinks(taskId).some((link) => link.source_task_id === linkedTaskId || link.target_task_id === linkedTaskId)) {
    throw httpError(403, "not_linked", "agent.task_not_linked");
  }
  const task = store.tasks.getTask(linkedTaskId);
  if (!task) throw httpError(404, "not_found", "task.not_found");
  return task;
}
