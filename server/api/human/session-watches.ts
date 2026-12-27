import type { Hono } from "hono";
import { httpError } from "../../errors.js";
import { readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

export function mountHumanSessionWatchesApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  app.get("/api/session-watches/grants", (c) => {
    requireHuman(c, opts.store);
    return c.json({ grants: opts.sessionWatches.listGrants() });
  });

  app.post("/api/session-watches/grants", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const connectionId = typeof body.connectionId === "string" ? body.connectionId : "";
    const paseoAgentId = typeof body.paseoAgentId === "string" ? body.paseoAgentId : "";
    const parentTokenId = body.parentTokenId === undefined || body.parentTokenId === null
      ? null
      : typeof body.parentTokenId === "string"
        ? body.parentTokenId
        : (() => {
            throw httpError(400, "bad_field", "field.wrong_type", { label: "parentTokenId" });
          })();
    const expiresAt = body.expiresAt === undefined || body.expiresAt === null
      ? null
      : typeof body.expiresAt === "string"
        ? body.expiresAt
        : (() => {
            throw httpError(400, "bad_field", "field.wrong_type", { label: "expiresAt" });
          })();
    const issued = await opts.sessionWatches.issueGrant({
      connectionId,
      paseoAgentId,
      parentTokenId,
      expiresAt,
    });
    return c.json(issued, 201);
  });

  app.delete("/api/session-watches/grants/:id", (c) => {
    requireHuman(c, opts.store);
    const revoked = opts.sessionWatches.revokeGrant(c.req.param("id"));
    if (!revoked) throw httpError(404, "not_found", "agent.token_invalid");
    return c.json({ ok: true });
  });
}
