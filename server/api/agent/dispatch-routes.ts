import type { Hono } from "hono";
import type { FolioActor, FolioVariables } from "../../actors.js";
import { dispatchContext } from "../../domain/task-dispatch-context.js";
import { readDispatchConfig, saveDispatchConfig } from "../../dispatch-settings.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { readRedactor, redactLabelSync } from "../../read-redact.js";
import { responseFinished } from "../../response-finished.js";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { presentTask } from "../present.js";
import type { AdminOptions } from "./admin.js";
import { assertDispatchAdminActor, assertDispatchRunActor, dispatchConnectionStatus } from "./dispatch-access.js";
import { requireClientActor } from "./permissions.js";
import { workflowActorFromAgent } from "../../task-event-http.js";

export function mountAgentDispatchRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.get("/api/agent/v1/settings/dispatch", (c) => {
    return c.json(readDispatchConfig(opts.store));
  });

  app.patch("/api/agent/v1/settings/dispatch", async (c) => {
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(saveDispatchConfig(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/agent/v1/dispatch/context", (c) => {
    return c.json(dispatchContext(opts.store, dispatchConnectionStatus(opts.bridge)));
  });

  app.post("/api/agent/v1/tasks/dispatch-from-session", async (c) => {
    const actor = requireClientActor(c.get("folioActor"));
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const result = await opts.engine.dispatchFromSession(actor, workflowActorFromAgent(actor), body, {
      responseFinished: responseFinished(c.env),
    });
    const redactor = readRedactor(opts.store);
    return c.json(
      {
        ...result,
        task: presentTask(result.task),
        labelSync: redactLabelSync(result.labelSync, redactor),
      },
      result.replayed ? 200 : 201,
    );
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
    const result = await opts.engine.dispatchTask(taskId, workflowActorFromAgent(actor), body, responseFinished(c.env));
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