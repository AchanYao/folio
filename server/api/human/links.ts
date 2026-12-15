import type { Hono } from "hono";
import type { LinkStageDto, TaskLinkDto } from "@shared/dto/task.js";
import { newId } from "../../crypto.js";
import { isTaskLinkDuplicate, relationOf, unlockOf } from "../../domain/task-links.js";
import { blocksWouldCycle, isBlockSatisfied } from "../../domain/workflow/rules.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { HttpError, httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { presentTaskLink } from "../present.js";
import type { FolioStore } from "../../store/index.js";
import type { TaskLinkRow } from "../../store/tasks.js";
import { readStrictBody, requireHuman, requireTask, type AppEnv } from "./context.js";

export function linkStages(store: FolioStore, taskId: string): LinkStageDto[] {
  return store.workflow.listTaskStages(taskId).map(({ id, position, name }) => ({ id, position, name }));
}

export function presentHumanTaskLink(store: FolioStore, row: TaskLinkRow, taskId: string): TaskLinkDto {
  const link = presentTaskLink(store, row, taskId);
  if (row.relation === "blocks") {
    link.satisfied = isBlockSatisfied(store, row);
    link.sourceStages = linkStages(store, row.source_task_id);
  }
  return link;
}

export function mountHumanLinksApi(app: Hono<AppEnv>, opts: { store: FolioStore; engine: WorkflowEngine }): void {
  app.post("/api/tasks/:id/links", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const body = await readStrictBody(c);
    const peerId = text(body.targetTaskId, "关联任务", 1, 80);
    if (peerId === task.id) throw httpError(400, "self_link", "link.self");
    if (!opts.store.tasks.getTask(peerId)) throw httpError(404, "not_found", "link.target_missing");
    const relation = relationOf(text(body.relation, "关联类型", 1, 40));
    const { direction = "outgoing" } = body;
    if (direction !== "outgoing" && (direction !== "incoming" || relation !== "blocks")) {
      throw httpError(400, "bad_link_direction", "link.bad_direction");
    }
    const [sourceId, targetId] = direction === "incoming" ? [peerId, task.id] : [task.id, peerId];
    const unlockStageId = unlockOf(opts.store, relation, sourceId, body.unlockStageId);
    if (relation === "blocks" && blocksWouldCycle(opts.store, sourceId, targetId)) {
      throw httpError(400, "link_cycle", "link.cycle");
    }
    const row = {
      id: newId("lnk"),
      source_task_id: sourceId,
      target_task_id: targetId,
      relation,
      unlock_stage_id: unlockStageId,
      created_by: actor.name,
      created_at: new Date().toISOString(),
    };
    try {
      opts.store.tasks.insertTaskLink(row);
    } catch (error) {
      if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
      throw error;
    }
    return c.json({ link: presentHumanTaskLink(opts.store, row, task.id) }, 201);
  });

  app.delete("/api/tasks/:id/links/:linkId", async (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const link = opts.store.tasks.getTaskLink(c.req.param("linkId"));
    if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
      throw httpError(404, "not_found", "link.not_found");
    }
    const downstream = link.relation === "blocks" ? link.target_task_id : null;
    opts.store.tasks.deleteTaskLink(link.id);
    if (downstream) await opts.engine.wakeTasks([downstream]);
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/links/:linkId", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const current = opts.store.tasks.getTaskLink(c.req.param("linkId"));
    if (!current || (current.source_task_id !== task.id && current.target_task_id !== task.id)) {
      throw httpError(404, "not_found", "link.not_found");
    }
    const unlockOnly = body.relation === undefined && body.unlockStageId !== undefined;
    const relation = unlockOnly ? current.relation : relationOf(text(body.relation, "关联类型", 1, 40));
    if (unlockOnly && relation !== "blocks") {
      throw httpError(400, "bad_unlock_stage", "link.unlock_requires_blocking");
    }
    const unlockStageId = unlockOf(
      opts.store,
      relation,
      current.source_task_id,
      body.unlockStageId === undefined ? (relation === current.relation ? current.unlock_stage_id : null) : body.unlockStageId,
    );
    if (relation === "blocks" && blocksWouldCycle(opts.store, current.source_task_id, current.target_task_id, current.id)) {
      throw httpError(400, "link_cycle", "link.cycle");
    }
    try {
      const updated = opts.store.tasks.updateOwnedTaskLink(task.id, c.req.param("linkId"), relation, unlockStageId);
      if (!updated) throw httpError(404, "not_found", "link.not_found");
      if (current.relation === "blocks" || updated.relation === "blocks") await opts.engine.wakeTasks([updated.target_task_id]);
      return c.json({ link: presentHumanTaskLink(opts.store, updated, task.id) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (isTaskLinkDuplicate(error)) throw httpError(409, "duplicate_link", "link.duplicate");
      throw error;
    }
  });
}