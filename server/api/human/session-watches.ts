import type { Hono } from "hono";
import { httpError } from "../../errors.js";
import { readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

/**
 * Human-only cutover control plane for migrating legacy v1 session watches.
 * Legacy `/api/session-watches/grants*` routes are retired (404).
 */
export function mountHumanSessionWatchesApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  app.get("/api/session-watches/cutovers", (c) => {
    requireHuman(c, opts.store);
    return c.json({ cutovers: opts.sessionWatches.handoff.listCutovers() });
  });

  app.post("/api/session-watches/cutovers", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const cutover = await opts.sessionWatches.handoff.createCutover(body);
    return c.json({ cutover }, 201);
  });

  app.delete("/api/session-watches/cutovers/:id", (c) => {
    requireHuman(c, opts.store);
    const revoked = opts.sessionWatches.handoff.revokeCutover(c.req.param("id"));
    if (!revoked) throw httpError(404, "not_found", "agent.session_watch_cutover_not_found");
    return c.json({ ok: true });
  });
}
