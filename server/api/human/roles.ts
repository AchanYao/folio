import type { Hono } from "hono";
import { httpError } from "../../errors.js";
import { createRole, deleteRole, getRoleReferences, presentRole, updateRole } from "../../roles.js";
import { readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

export function mountHumanRolesApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  app.get("/api/roles", (c) => {
    requireHuman(c, opts.store);
    return c.json({ roles: opts.store.roles.listRoles().map(presentRole) });
  });

  app.get("/api/roles/:id", (c) => {
    requireHuman(c, opts.store);
    const row = opts.store.roles.getRole(c.req.param("id"));
    if (!row) throw httpError(404, "not_found", "role.not_found");
    return c.json({ role: presentRole(row) });
  });

  app.get("/api/roles/:id/references", (c) => {
    requireHuman(c, opts.store);
    return c.json(getRoleReferences(opts.store, c.req.param("id")));
  });

  app.post("/api/roles", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const role = createRole(opts.store, body, {
      actorType: "human",
      actorName: actor.name,
      actorTokenId: null,
      entry: "human_rest",
    });
    return c.json({ role }, 201);
  });

  app.patch("/api/roles/:id", async (c) => {
    const actor = requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const role = updateRole(opts.store, c.req.param("id"), body, {
      actorType: "human",
      actorName: actor.name,
      actorTokenId: null,
      entry: "human_rest",
    });
    return c.json({ role });
  });

  app.delete("/api/roles/:id", (c) => {
    const actor = requireHuman(c, opts.store);
    return c.json(deleteRole(opts.store, c.req.param("id"), {
      actorType: "human",
      actorName: actor.name,
      actorTokenId: null,
      entry: "human_rest",
    }));
  });
}
