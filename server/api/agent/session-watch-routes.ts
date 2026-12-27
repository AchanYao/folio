import type { Hono } from "hono";
import { FOLIO_SOURCE_AGENT_HEADER, FOLIO_SOURCE_SERVER_HEADER, MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { SessionWatchTargetInput } from "@shared/dto/session-watches.js";
import type { DeskAgentActor, FolioVariables } from "../../actors.js";
import type { SessionWatchService } from "../../domain/session-watches.js";
import { assertExactAllowedKeys } from "../../domain/session-watch-canonical.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";

const SUBSCRIBE_KEYS = new Set(["taskId", "paseoAgentId", "serverId", "connectionId"]);
const TARGET_KEYS = new Set(["paseoAgentId", "serverId", "connectionId"]);

function requireDeskActor(actor: FolioVariables["folioActor"] | undefined): DeskAgentActor {
  if (!actor || actor.kind !== "agent") {
    throw httpError(403, "forbidden", "agent.tool_forbidden");
  }
  return actor;
}

function readTargetFromQuery(query: (key: string) => string | undefined): SessionWatchTargetInput {
  const target: SessionWatchTargetInput = {};
  const paseoAgentId = query("paseoAgentId");
  const serverId = query("serverId");
  const connectionId = query("connectionId");
  if (paseoAgentId !== undefined) target.paseoAgentId = paseoAgentId;
  if (serverId !== undefined) target.serverId = serverId;
  if (connectionId !== undefined) target.connectionId = connectionId;
  return target;
}

function readTargetFromBody(body: Record<string, unknown>): SessionWatchTargetInput {
  const target: SessionWatchTargetInput = {};
  if (body.paseoAgentId !== undefined) target.paseoAgentId = body.paseoAgentId as string;
  if (body.serverId !== undefined) target.serverId = body.serverId as string;
  if (body.connectionId !== undefined) target.connectionId = body.connectionId as string;
  return target;
}

function readSourceHeaders(header: (name: string) => string | undefined): { agentId?: string; serverId?: string } {
  const agentId = header(FOLIO_SOURCE_AGENT_HEADER);
  const serverId = header(FOLIO_SOURCE_SERVER_HEADER);
  return {
    ...(agentId !== undefined ? { agentId } : {}),
    ...(serverId !== undefined ? { serverId } : {}),
  };
}

export function mountAgentSessionWatchRoutes<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: { sessionWatches?: SessionWatchService },
): void {
  // --- Manual subscriptions (3 routes) ---
  app.get("/api/agent/v1/session-watches", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const target = readTargetFromQuery((key) => c.req.query(key));
    const queryKeys = Object.keys(c.req.query());
    for (const key of queryKeys) {
      if (!TARGET_KEYS.has(key)) {
        throw httpError(400, "bad_field", "agent.session_watch_disallowed_field", { field: key });
      }
    }
    const headers = readSourceHeaders((name) => c.req.header(name));
    return c.json(await opts.sessionWatches.listSubscriptions(actor, target, headers));
  });

  app.post("/api/agent/v1/session-watches", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    assertExactAllowedKeys(body, SUBSCRIBE_KEYS);
    const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
    if (!taskId) throw httpError(400, "bad_field", "field.required", { label: "taskId" });
    const target = readTargetFromBody(body);
    const headers = readSourceHeaders((name) => c.req.header(name));
    const result = await opts.sessionWatches.subscribeTask(actor, taskId, target, headers);
    return c.json(result, result.created ? 201 : 200);
  });

  app.delete("/api/agent/v1/session-watches/:taskId", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const queryKeys = Object.keys(c.req.query());
    for (const key of queryKeys) {
      if (!TARGET_KEYS.has(key)) {
        throw httpError(400, "bad_field", "agent.session_watch_disallowed_field", { field: key });
      }
    }
    let target = readTargetFromQuery((key) => c.req.query(key));
    const contentLength = c.req.header("content-length");
    const hasBody = (contentLength && Number(contentLength) > 0) || Boolean(c.req.header("content-type")?.includes("json"));
    if (hasBody) {
      const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
      assertExactAllowedKeys(body, TARGET_KEYS);
      target = { ...target, ...readTargetFromBody(body) };
    }
    const headers = readSourceHeaders((name) => c.req.header(name));
    return c.json(opts.sessionWatches.unsubscribeTask(actor, c.req.param("taskId"), target, headers));
  });

  // --- Creation & Migration Handoff (5 routes) ---
  app.post("/api/agent/v1/session-watch-handoff/watches", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const { status, receipt } = await opts.sessionWatches.handoff.activateCreationWatch(actor, body);
    return c.json(receipt, status as 200 | 201);
  });

  app.post("/api/agent/v1/session-watch-handoff/migrations", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const { status, receipt } = await opts.sessionWatches.handoff.submitMigration(actor, body);
    return c.json(receipt, status as 200 | 201);
  });

  app.get("/api/agent/v1/session-watch-handoff/receipts/:handoffId", (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    c.header("Cache-Control", "no-store");
    return c.json(opts.sessionWatches.handoff.getReceipt(actor, c.req.param("handoffId")));
  });

  app.post("/api/agent/v1/session-watch-handoff/watches/:taskId/cancel", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(opts.sessionWatches.handoff.cancelCreationWatch(actor, c.req.param("taskId"), body));
  });

  app.post("/api/agent/v1/session-watch-handoff/invalidate", async (c) => {
    const actor = requireDeskActor(c.get("folioActor"));
    if (!opts.sessionWatches) throw httpError(500, "internal", "http.internal");
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json(opts.sessionWatches.handoff.invalidateTokenCreation(actor, body));
  });
}
