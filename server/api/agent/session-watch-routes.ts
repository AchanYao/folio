import type { Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { SESSION_WATCH_TOKEN_PREFIX } from "@shared/dto/session-watches.js";
import type { FolioVariables, SessionWatchActor } from "../../actors.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { assertNoDisallowedWatchFields, requireSessionWatchActor } from "./mcp-session-watch-schemas.js";

const SESSION_WATCH_ALLOWED_ROUTES = new Set([
  "POST /api/agent/v1/mcp",
  "GET /api/agent/v1/session-watches",
  "POST /api/agent/v1/session-watches",
  "DELETE /api/agent/v1/session-watches/:taskId",
]);

export function assertSessionWatchRouteAllowed(method: string, matchedPath: string | undefined): void {
  const key = matchedPath ? `${method.toUpperCase()} ${matchedPath}` : "";
  if (!SESSION_WATCH_ALLOWED_ROUTES.has(key)) {
    throw httpError(403, "forbidden", "agent.tool_forbidden");
  }
}

export function authenticateSessionWatchBearer(
  service: SessionWatchService | undefined,
  rawToken: string,
  method: string,
  matchedPath: string | undefined,
): SessionWatchActor | null {
  if (!rawToken.startsWith(SESSION_WATCH_TOKEN_PREFIX)) return null;
  if (!service) throw httpError(401, "agent_auth", "agent.token_invalid");
  const actor = service.authenticateWatchToken(rawToken);
  assertSessionWatchRouteAllowed(method, matchedPath);
  return actor;
}

export function mountAgentSessionWatchRoutes<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: { sessionWatches?: SessionWatchService },
): void {
  app.get("/api/agent/v1/session-watches", async (c) => {
    const actor = requireSessionWatchActor(c.get("folioWatchActor"), c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    return c.json(await opts.sessionWatches.listSubscriptions(actor));
  });

  app.post("/api/agent/v1/session-watches", async (c) => {
    const actor = requireSessionWatchActor(c.get("folioWatchActor"), c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    assertNoDisallowedWatchFields(body, ["taskId"]);
    const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const result = await opts.sessionWatches.subscribeTask(actor, taskId);
    return c.json(result, result.created ? 201 : 200);
  });

  app.delete("/api/agent/v1/session-watches/:taskId", (c) => {
    const actor = requireSessionWatchActor(c.get("folioWatchActor"), c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    return c.json(opts.sessionWatches.unsubscribeTask(actor, c.req.param("taskId")));
  });
}
