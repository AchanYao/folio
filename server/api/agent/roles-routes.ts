import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { DeskAgentActor, FolioVariables } from "../../actors.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import { createRole, deleteRole, getRoleReferences, presentRole, updateRole } from "../../roles.js";
import type { AdminOptions } from "./admin.js";

export function mountAgentRoleRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  app.get("/api/agent/v1/roles", (c) => {
    requireAdmin(c);
    return c.json({ roles: opts.store.roles.listRoles().map(presentRole) });
  });

  app.get("/api/agent/v1/roles/:id", (c) => {
    requireAdmin(c);
    const row = opts.store.roles.getRole(c.req.param("id"));
    if (!row) throw httpError(404, "not_found", "role.not_found");
    return c.json({ role: presentRole(row) });
  });

  app.get("/api/agent/v1/roles/:id/references", (c) => {
    requireAdmin(c);
    return c.json(getRoleReferences(opts.store, c.req.param("id")));
  });

  app.post("/api/agent/v1/roles", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const role = createRole(opts.store, body, {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "admin_rest",
    });
    return c.json({ role }, 201);
  });

  app.patch("/api/agent/v1/roles/:id", async (c) => {
    const actor = requireAdmin(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    const role = updateRole(opts.store, c.req.param("id"), body, {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "admin_rest",
    });
    return c.json({ role });
  });

  app.delete("/api/agent/v1/roles/:id", (c) => {
    const actor = requireAdmin(c);
    return c.json(deleteRole(opts.store, c.req.param("id"), {
      actorType: "agent",
      actorName: actor.name,
      actorTokenId: actor.tokenId,
      entry: "admin_rest",
    }));
  });
}

function requireAdmin<E extends { Variables: FolioVariables }>(c: Context<E>): DeskAgentActor {
  const actor = c.get("folioActor");
  if (actor.kind !== "agent") throw httpError(403, "forbidden", "agent.admin_only");
  return actor;
}
