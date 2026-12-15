import { isLinkRelation, type LinkRelation } from "@shared/vocab.js";
import type { DeskStore } from "../store/index.js";
import { HttpError } from "../errors.js";
import { text } from "../http/validate.js";

export function isTaskLinkDuplicate(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (String(error.code) !== "SQLITE_CONSTRAINT_UNIQUE") return false;
  const message = error instanceof Error ? error.message : "";
  return message.includes("task_links.source_task_id") && message.includes("task_links.relation");
}

export function relationOf(value: string): LinkRelation {
  if (isLinkRelation(value)) return value;
  throw new HttpError(400, "bad_relation", "关联类型只能是 relates_to、blocks 或 parent_of。");
}

export function unlockOf(store: DeskStore, relation: LinkRelation, sourceTaskId: string, value: unknown): string | null {
  if (value == null || value === "") {
    if (relation !== "blocks") return null;
    return null;
  }
  if (relation !== "blocks") throw new HttpError(400, "bad_unlock_stage", "只有阻塞关联可以指定解锁阶段。");
  const id = text(value, "解锁阶段", 1, 80);
  const stage = store.workflow.getActiveTaskStage(id);
  if (!stage || stage.task_id !== sourceTaskId) {
    throw new HttpError(400, "bad_unlock_stage", "解锁阶段必须属于上游任务。");
  }
  return id;
}
