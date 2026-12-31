import type { Hono } from "hono";
import type { HumanPermissionProxy } from "../../paseo/permission-proxy.js";
import type { FolioStore } from "../../store/index.js";
import { readStrictBody, requireStrictHumanSession, type AppEnv } from "./context.js";

export function mountHumanPermissionsApi(
  app: Hono<AppEnv>,
  opts: { store: FolioStore },
  proxy: HumanPermissionProxy,
): void {
  app.post("/api/tasks/:id/permissions/:requestId/challenge", async (c) => {
    const actor = requireStrictHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const body = await readStrictBody(c);
    const result = await proxy.createChallenge({
      sessionId: actor.sessionId,
      taskId: c.req.param("id"),
      requestId: c.req.param("requestId"),
      body,
    });
    return c.json(result, 200);
  });

  app.post("/api/tasks/:id/permissions/:requestId/respond", async (c) => {
    const actor = requireStrictHumanSession(c, opts.store);
    c.header("Cache-Control", "no-store");
    const body = await readStrictBody(c);
    const result = await proxy.respond({
      sessionId: actor.sessionId,
      actorName: actor.name,
      taskId: c.req.param("id"),
      requestId: c.req.param("requestId"),
      body,
    });
    return c.json(result, result.outcome === "resolved" ? 200 : 202);
  });
}
