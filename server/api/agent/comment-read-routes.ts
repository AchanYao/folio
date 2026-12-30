import type { Hono } from "hono";
import type { FolioVariables } from "../../actors.js";
import type { FolioStore } from "../../store/index.js";
import { readTaskComments } from "./ops.js";

function listQuery(query: Record<string, string>) {
  const { limit, beforeId, full, kind, status, scope, onlyOpen } = query;
  return { limit, beforeId, full, kind, status, scope, onlyOpen };
}

export function mountAgentCommentReadRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, store: FolioStore): void {
  app.get("/api/agent/v1/tasks/:id/comments", (c) => {
    return c.json(readTaskComments(store, c.get("folioActor"), c.req.param("id"), listQuery(c.req.query())));
  });
  app.get("/api/agent/v1/tasks/:id/comments/:commentId", (c) => {
    return c.json(readTaskComments(store, c.get("folioActor"), c.req.param("id"), { commentId: c.req.param("commentId") }));
  });
  app.get("/api/agent/v1/tasks/:id/linked/:linkedTaskId/comments", (c) => {
    return c.json(readTaskComments(store, c.get("folioActor"), c.req.param("id"), {
      linkedTaskId: c.req.param("linkedTaskId"), ...listQuery(c.req.query()),
    }));
  });
  app.get("/api/agent/v1/tasks/:id/linked/:linkedTaskId/comments/:commentId", (c) => {
    return c.json(readTaskComments(store, c.get("folioActor"), c.req.param("id"), {
      linkedTaskId: c.req.param("linkedTaskId"), commentId: c.req.param("commentId"),
    }));
  });
}
