import type { Context, Hono } from "hono";
import type { FolioActor } from "../../actors.js";
import { computeProjectInsights, parseIncludeArchivedFlag, parseInsightsParams } from "../../domain/insights.js";
import { httpError } from "../../errors.js";
import type { FolioStore } from "../../store/index.js";

type FolioVariables = { folioActor: FolioActor };

export function parseAgentProjectsIncludeArchived(raw: string | undefined): boolean {
  return parseIncludeArchivedFlag(raw, false);
}

export function mountAgentInsightsRoutes<E extends { Variables: FolioVariables }>(
  app: Hono<E>,
  opts: { store: FolioStore },
): void {
  app.get("/api/agent/v1/insights", (c: Context<E>) => {
    const actor = c.get("folioActor");
    if (actor.kind !== "agent") throw httpError(403, "forbidden", "agent.admin_only");
    const params = parseInsightsParams({
      days: c.req.query("days"),
      projectId: c.req.query("projectId"),
      includeArchived: c.req.query("includeArchived"),
    });
    return c.json(computeProjectInsights(opts.store, params));
  });
}
