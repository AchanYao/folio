import type { Hono } from "hono";
import { computeProjectInsights, parseInsightsParams } from "../../domain/insights.js";
import { requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

export function mountHumanInsightsApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  app.get("/api/insights", (c) => {
    requireHuman(c, opts.store);
    const params = parseInsightsParams({
      days: c.req.query("days"),
      projectId: c.req.query("projectId"),
      includeArchived: c.req.query("includeArchived"),
    });
    return c.json(computeProjectInsights(opts.store, params));
  });
}
