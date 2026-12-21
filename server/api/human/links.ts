import type { Hono } from "hono";
import type { LinkStageDto, TaskLinkDto } from "@shared/dto/task.js";
import { createTaskLink, updateTaskLink } from "../../domain/task-links.js";
import { isBlockSatisfied } from "../../domain/workflow/rules.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { httpError } from "../../errors.js";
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
    const row = createTaskLink(opts.store, actor.name, task.id, body, { allowIncoming: true });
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
    const { previous, updated } = updateTaskLink(opts.store, task.id, c.req.param("linkId"), body, { allowUnlockOnly: true });
    if (previous.relation === "blocks" || updated.relation === "blocks") {
      await opts.engine.wakeTasks([updated.target_task_id]);
    }
    return c.json({ link: presentHumanTaskLink(opts.store, updated, task.id) });
  });
}