import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { DeskAgentActor, FolioVariables } from "../../actors.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { readTimeoutPolicy, saveTimeoutPolicy } from "../../timeout-settings.js";
import type { AdminOptions } from "./admin.js";

export function mountAgentTimeoutRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.get("/api/agent/v1/settings/timeout", (c) => {
    requireAdmin(c);
    return c.json(readTimeoutPolicy(opts.store));
  });

  app.patch("/api/agent/v1/settings/timeout", async (c) => {
    requireAdmin(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(saveTimeoutPolicy(opts.store, body, new Date().toISOString()));
  });
}

function requireAdmin<E extends { Variables: FolioVariables }>(c: Context<E>): DeskAgentActor {
  const actor = c.get("folioActor");
  if (actor.kind !== "agent") throw httpError(403, "admin_required", "agent.admin_only");
  return actor;
}
