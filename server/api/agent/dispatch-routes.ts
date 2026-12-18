import type { Context, Hono } from "hono";
import type { DeskAgentActor, FolioActor, FolioVariables } from "../../actors.js";
import { dispatchContext } from "../../domain/task-dispatch-context.js";
import { readDispatchConfig, saveDispatchConfig } from "../../dispatch-settings.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { presentTask } from "../present.js";
import type { AdminOptions } from "./admin.js";
import { assertDispatchAdminActor, assertDispatchRunActor, dispatchConnectionStatus } from "./dispatch-access.js";

export function mountAgentDispatchRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.get("/api/agent/v1/settings/dispatch", (c) => {
    requireAdmin(c);
    return c.json(readDispatchConfig(opts.store));
  });

  app.patch("/api/agent/v1/settings/dispatch", async (c) => {
    requireAdmin(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(saveDispatchConfig(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/agent/v1/tasks/:id/dispatch/context", (c) => {
    const actor = c.get("folioActor");
    const taskId = c.req.param("id");
    gateDispatchActor(opts.store, actor, taskId);
    return c.json(dispatchContext(opts.store, dispatchConnectionStatus(opts.bridge)));
  });

  app.post("/api/agent/v1/tasks/:id/dispatch", async (c) => {
    const actor = c.get("folioActor");
    const taskId = c.req.param("id");
    gateDispatchActor(opts.store, actor, taskId);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const workflowActor = actor.kind === "run"
      ? { kind: "agent" as const, name: actor.name, stageRunId: actor.stageRunId, tokenId: actor.tokenId }
      : { kind: "agent" as const, name: actor.name, allowWorkflowAdmin: true, tokenId: actor.tokenId };
    const result = await opts.engine.dispatchTask(taskId, workflowActor, body);
    return c.json({ ...result, task: presentTask(result.task) });
  });
}

function gateDispatchActor(store: AdminOptions["store"], actor: FolioActor, taskId: string): void {
  if (actor.kind === "run") {
    if (actor.taskId !== taskId) throw httpError(403, "forbidden", "agent.stage_token_access_own_task");
    assertDispatchRunActor(store, actor);
    return;
  }
  assertDispatchAdminActor(store, taskId);
}

function requireAdmin<E extends { Variables: FolioVariables }>(c: Context<E>): DeskAgentActor {
  const actor = c.get("folioActor");
  if (actor.kind !== "agent") throw httpError(403, "admin_required", "agent.admin_only");
  return actor;
}