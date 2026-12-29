import type { Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { FolioVariables } from "../../actors.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { readRedactor } from "../../read-redact.js";
import { workflowActorFromAgent } from "../../task-event-http.js";
import { presentAttachSession } from "../present.js";
import { parseAttachSessionBody } from "../shared/attach-session.js";
import type { AdminOptions } from "./admin.js";

export function mountAgentAttachRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.post("/api/agent/v1/tasks/:id/attach-session", async (c) => {
    const actor = c.get("folioActor");
    if (actor.kind !== "agent") throw httpError(403, "admin_required", "agent.admin_only");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const input = parseAttachSessionBody(body);
    const result = await opts.engine.attachExternalSession(
      c.req.param("id"),
      workflowActorFromAgent(actor),
      input,
    );
    return c.json(presentAttachSession(result, readRedactor(opts.store)), 201);
  });
}
