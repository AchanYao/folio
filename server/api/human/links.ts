import type { Hono } from "hono";
import type { LinkStageDto, TaskLinkDto } from "@shared/dto/task.js";
import { createTaskLink, updateTaskLink } from "../../domain/task-links.js";
import { isBlockSatisfied } from "../../domain/workflow/rules.js";
import type { WorkflowEngine } from "../../domain/workflow/engine.js";
import { httpError } from "../../errors.js";
import { presentTaskLink } from "../present.js";
import { reconcileInboxNotificationTasks } from "../../domain/inbox-reconcile.js";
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
    const row = opts.store.transaction(() => {
      const created = createTaskLink(opts.store, actor.name, task.id, body, { allowIncoming: true });
      if (created.relation === "blocks") reconcileInboxNotificationTasks(opts.store, [created.target_task_id]);
      return created;
    });
    if (row.relation === "blocks" && opts.store.tasks.getTask(row.target_task_id)?.workflow_state === "waiting_slot") {
      await opts.engine.drainWaitingSlots(undefined, { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] slot", error instanceof Error ? error.name : "error");
      });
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
    opts.store.transaction(() => {
      opts.store.tasks.deleteTaskLink(link.id);
      if (downstream) reconcileInboxNotificationTasks(opts.store, [downstream]);
    });
    if (downstream) {
      await opts.engine.wakeTasks([downstream], { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] wake", error instanceof Error ? error.name : "error");
      });
    }
    return c.json({ ok: true });
  });

  app.patch("/api/tasks/:id/links/:linkId", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const task = requireTask(opts.store, c.req.param("id"));
    const { previous, updated } = opts.store.transaction(() => {
      const changed = updateTaskLink(opts.store, task.id, c.req.param("linkId"), body, { allowUnlockOnly: true });
      if (changed.previous.relation === "blocks" || changed.updated.relation === "blocks") {
        reconcileInboxNotificationTasks(opts.store, [changed.updated.target_task_id]);
      }
      return changed;
    });
    if (previous.relation === "blocks" || updated.relation === "blocks") {
      await opts.engine.wakeTasks([updated.target_task_id], { deferRemote: true }).catch((error: unknown) => {
        console.error("[folio] wake", error instanceof Error ? error.name : "error");
      });
      if (updated.relation === "blocks" && opts.store.tasks.getTask(updated.target_task_id)?.workflow_state === "waiting_slot") {
        await opts.engine.drainWaitingSlots(undefined, { deferRemote: true }).catch((error: unknown) => {
          console.error("[folio] slot", error instanceof Error ? error.name : "error");
        });
      }
    }
    return c.json({ link: presentHumanTaskLink(opts.store, updated, task.id) });
  });
}