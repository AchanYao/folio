import type { ChildTaskProgressDto, TaskParentRefDto } from "@shared/dto/task.js";
import { isLinkRelation, TASK_STATUSES, type LinkRelation, type TaskStatus } from "@shared/vocab.js";
import { newId } from "../crypto.js";
import type { FolioStore } from "../store/index.js";
import type { TaskLinkRow } from "../store/tasks.js";
import { HttpError, httpError } from "../errors.js";
import { text } from "../http/validate.js";
import { isTaskClosed } from "./task-closure.js";
import { blocksWouldCycle } from "./workflow/rules.js";

export function isTaskLinkDuplicate(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (String(error.code) !== "SQLITE_CONSTRAINT_UNIQUE") return false;
  const message = error instanceof Error ? error.message : "";
  return message.includes("task_links.source_task_id") && message.includes("task_links.relation");
}

export function relationOf(value: string): LinkRelation {
  if (isLinkRelation(value)) return value;
  throw httpError(400, "bad_relation", "link.relation_invalid");
}

export function unlockOf(store: FolioStore, relation: LinkRelation, sourceTaskId: string, value: unknown): string | null {
  if (value == null || value === "") {
    if (relation !== "blocks") return null;
    return null;
  }
  if (relation !== "blocks") throw httpError(400, "bad_unlock_stage", "link.unlock_requires_blocking");
  const id = text(value, "解锁阶段", 1, 80);
  const stage = store.workflow.getActiveTaskStage(id);
  if (!stage || stage.task_id !== sourceTaskId) {
    throw httpError(400, "bad_unlock_stage", "link.unlock_stage_source");
  }
  return id;
}

export function parentWouldCycle(store: FolioStore, sourceId: string, targetId: string, ignoreLinkId?: string): boolean {
  if (sourceId === targetId) return true;
  const next = new Map<string, string[]>();
  for (const link of store.tasks.listLinksByRelation("parent_of")) {
    if (link.id === ignoreLinkId) continue;
    const list = next.get(link.source_task_id) ?? [];
    list.push(link.target_task_id);
    next.set(link.source_task_id, list);
  }
  const seen = new Set<string>();
  const stack = [targetId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    if (id === sourceId) return true;
    seen.add(id);
    for (const child of next.get(id) ?? []) stack.push(child);
  }
  return false;
}

function assertLinkAcyclic(
  store: FolioStore,
  relation: LinkRelation,
  sourceId: string,
  targetId: string,
  ignoreLinkId?: string,
): void {
  if (relation === "blocks" && blocksWouldCycle(store, sourceId, targetId, ignoreLinkId)) {
    throw httpError(400, "link_cycle", "link.cycle");
  }
  if (relation === "parent_of" && parentWouldCycle(store, sourceId, targetId, ignoreLinkId)) {
    throw httpError(400, "link_cycle", "link.parent_cycle");
  }
}

export function createTaskLink(
  store: FolioStore,
  actorName: string,
  taskId: string,
  body: Record<string, unknown>,
  opts: { allowIncoming: boolean },
): TaskLinkRow {
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    const peerId = text(body.targetTaskId, "关联任务", 1, 80);
    if (peerId === task.id) throw httpError(400, "self_link", "link.self");
    if (!store.tasks.getTask(peerId)) throw httpError(404, "not_found", "link.target_missing");
    const relation = relationOf(text(body.relation, "关联类型", 1, 40));
    let sourceId = task.id;
    let targetId = peerId;
    if (opts.allowIncoming) {
      const { direction = "outgoing" } = body;
      const canReverse = relation === "blocks" || relation === "parent_of";
      if (direction !== "outgoing" && (direction !== "incoming" || !canReverse)) {
        throw httpError(400, "bad_link_direction", "link.bad_direction");
      }
      if (direction === "incoming") {
        sourceId = peerId;
        targetId = task.id;
      }
    }
    const unlockStageId = unlockOf(store, relation, sourceId, body.unlockStageId);
    assertLinkAcyclic(store, relation, sourceId, targetId);
    const row: TaskLinkRow = {
      id: newId("lnk"),
      source_task_id: sourceId,
      target_task_id: targetId,
      relation,
      unlock_stage_id: unlockStageId,
      created_by: actorName,
      created_at: new Date().toISOString(),
    };
    try {
      store.tasks.insertTaskLink(row);
    } catch (error) {
      if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
      throw error;
    }
    return row;
  });
}

export function updateTaskLink(
  store: FolioStore,
  taskId: string,
  linkId: string,
  body: Record<string, unknown>,
  opts: { allowUnlockOnly: boolean },
): { previous: TaskLinkRow; updated: TaskLinkRow } {
  return store.transaction(() => {
    const task = store.tasks.getTask(taskId);
    if (!task) throw httpError(404, "not_found", "task.not_found");
    const current = store.tasks.getTaskLink(linkId);
    if (!current || (current.source_task_id !== task.id && current.target_task_id !== task.id)) {
      throw httpError(404, "not_found", "link.not_found");
    }
    const unlockOnly = opts.allowUnlockOnly && body.relation === undefined && body.unlockStageId !== undefined;
    const relation = unlockOnly ? current.relation : relationOf(text(body.relation, "关联类型", 1, 40));
    if (unlockOnly && relation !== "blocks") {
      throw httpError(400, "bad_unlock_stage", "link.unlock_requires_blocking");
    }
    const nextUnlockInput = body.unlockStageId === undefined
      ? (relation === current.relation ? current.unlock_stage_id : null)
      : body.unlockStageId;
    const unlockStageId = unlockOf(store, relation, current.source_task_id, nextUnlockInput);
    assertLinkAcyclic(store, relation, current.source_task_id, current.target_task_id, current.id);
    try {
      const updated = store.tasks.updateOwnedTaskLink(task.id, linkId, relation, unlockStageId);
      if (!updated) throw httpError(404, "not_found", "link.not_found");
      return { previous: current, updated };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
      throw error;
    }
  });
}

export function summarizeTaskHierarchy(
  store: FolioStore,
  taskId: string,
  links?: TaskLinkRow[],
): { parents: TaskParentRefDto[]; childProgress: ChildTaskProgressDto | null } {
  const rows = links ?? store.tasks.listTaskLinks(taskId);
  const parents: TaskParentRefDto[] = [];
  const byStatus = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<TaskStatus, number>;
  let total = 0;
  let done = 0;
  let open = 0;
  let closed = 0;
  for (const row of rows) {
    if (row.relation !== "parent_of") continue;
    if (row.target_task_id === taskId) {
      const parent = store.tasks.getTask(row.source_task_id);
      if (!parent) continue;
      const stage = parent.current_stage_id ? store.workflow.getTaskStage(parent.current_stage_id) : null;
      parents.push({
        id: parent.id,
        title: parent.title,
        projectId: parent.project_id,
        projectName: parent.project_name ?? "",
        status: parent.status,
        workflowState: parent.workflow_state,
        currentStageName: stage?.name ?? null,
      });
    } else if (row.source_task_id === taskId) {
      const child = store.tasks.getTask(row.target_task_id);
      if (!child) continue;
      total += 1;
      if (isTaskClosed(child)) {
        closed += 1;
        byStatus.closed += 1;
      } else if (child.status === "done" || child.workflow_state === "completed") {
        done += 1;
        byStatus.done += 1;
      } else {
        open += 1;
        byStatus[child.status] += 1;
      }
    }
  }
  return {
    parents,
    childProgress: total === 0 ? null : { total, done, open, closed, byStatus },
  };
}
