import { isLinkRelation, type LinkRelation } from "@shared/vocab.js";
import type { FolioStore } from "../store/index.js";
import { httpError } from "../errors.js";
import { text } from "../http/validate.js";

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
