import type { Hono } from "hono";
import type { LinkStageDto, TaskLinkDto } from "@shared/types.js";
import { newId } from "../../crypto.js";
import { isTaskLinkDuplicate, relationOf, unlockOf } from "../../domain/task-links.js";
import { blocksWouldCycle, isBlockSatisfied } from "../../domain/workflow/rules.js";
import type { WorkflowEngine } from "../../domain/workflow.js";
import { HttpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { presentTaskLink } from "../../present.js";
import type { DeskStore } from "../../store/index.js";
import type { TaskLinkRow } from "../../store/tasks.js";
import { readStrictBody, requireHuman, requireTask, type AppEnv } from "./context.js";

export function linkStages(store: DeskStore, taskId: string): LinkStageDto[] {
  return store.workflow.listTaskStages(taskId).map(({ id, position, name }) => ({ id, position, name }));
}

export function presentHumanTaskLink(store: DeskStore, row: TaskLinkRow, taskId: string): TaskLinkDto {
  const link = presentTaskLink(store, row, taskId);
  if (row.relation === "blocks") {
    link.satisfied = isBlockSatisfied(store, row);
    link.sourceStages = linkStages(store, row.source_task_id);
  }
  return link;
}

export function mountHumanLinksApi(app: Hono<AppEnv>, opts: { store: DeskStore; engine: WorkflowEngine }): void {
  app.post("/api/tasks/:id/links", async (c) => {
    const actor = requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const body = await readStrictBody(c);
    const peerId = text(body.targetTaskId, "关联任务", 1, 80);
    if (peerId === task.id) throw new HttpError(400, "self_link", "任务不能关联自己。");
    if (!opts.store.tasks.getTask(peerId)) throw new HttpError(404, "not_found", "要关联的任务不存在。");
    const relation = relationOf(text(body.relation, "关联类型", 1, 40));
    const { direction = "outgoing" } = body;
    if (direction !== "outgoing" && (direction !== "incoming" || relation !== "blocks")) {
      throw new HttpError(400, "bad_link_direction", "关联方向无效；只有阻塞关联支持反向添加。");
    }
    const [sourceId, targetId] = direction === "incoming" ? [peerId, task.id] : [task.id, peerId];
    const unlockStageId = unlockOf(opts.store, relation, sourceId, body.unlockStageId);
    if (relation === "blocks" && blocksWouldCycle(opts.store, sourceId, targetId)) {
      throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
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
      if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
      throw error;
    }
    return c.json({ link: presentHumanTaskLink(opts.store, row, task.id) }, 201);
  });

  app.delete("/api/tasks/:id/links/:linkId", async (c) => {
    requireHuman(c, opts.store);
    const task = requireTask(opts.store, c.req.param("id"));
    const link = opts.store.tasks.getTaskLink(c.req.param("linkId"));
    if (!link || (link.source_task_id !== task.id && link.target_task_id !== task.id)) {
      throw new HttpError(404, "not_found", "关联不存在。");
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
      throw new HttpError(404, "not_found", "关联不存在。");
    }
    const unlockOnly = body.relation === undefined && body.unlockStageId !== undefined;
    const relation = unlockOnly ? current.relation : relationOf(text(body.relation, "关联类型", 1, 40));
    if (unlockOnly && relation !== "blocks") {
      throw new HttpError(400, "bad_unlock_stage", "只有阻塞关联可以指定解锁阶段。");
    }
    const unlockStageId = unlockOf(
      opts.store,
      relation,
      current.source_task_id,
      body.unlockStageId === undefined ? (relation === current.relation ? current.unlock_stage_id : null) : body.unlockStageId,
    );
    if (relation === "blocks" && blocksWouldCycle(opts.store, current.source_task_id, current.target_task_id, current.id)) {
      throw new HttpError(400, "link_cycle", "阻塞关联不能成环。");
    }
    try {
      const updated = opts.store.tasks.updateOwnedTaskLink(task.id, c.req.param("linkId"), relation, unlockStageId);
      if (!updated) throw new HttpError(404, "not_found", "关联不存在。");
      if (current.relation === "blocks" || updated.relation === "blocks") await opts.engine.wakeTasks([updated.target_task_id]);
      return c.json({ link: presentHumanTaskLink(opts.store, updated, task.id) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (isTaskLinkDuplicate(error)) throw new HttpError(409, "duplicate_link", "这条关联已经存在。");
      throw error;
    }
  });
}