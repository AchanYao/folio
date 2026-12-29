import type { Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { FolioVariables } from "../../actors.js";
import { readJsonObject } from "../../http-body.js";
import { readTimeoutPolicy, saveTimeoutPolicy } from "../../timeout-settings.js";
import type { AdminOptions } from "./admin.js";

export function mountAgentTimeoutRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.get("/api/agent/v1/settings/timeout", (c) => {
    return c.json(readTimeoutPolicy(opts.store));
  });

  app.patch("/api/agent/v1/settings/timeout", async (c) => {
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(saveTimeoutPolicy(opts.store, body, new Date().toISOString()));
  });
}
