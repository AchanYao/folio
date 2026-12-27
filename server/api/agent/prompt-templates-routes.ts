import type { Context, Hono } from "hono";
import type { DeskAgentActor, FolioVariables } from "../../actors.js";
import { httpError } from "../../errors.js";
import { mountPromptTemplateRoutes } from "../shared/prompt-templates.js";
import type { AdminOptions } from "./admin.js";

export function mountAgentPromptTemplateRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  mountPromptTemplateRoutes(app, "/api/agent/v1/prompt-templates", opts.store, (c) => {
    const actor = requireAdmin(c);
    return { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "admin_rest", tokenPermissions: actor.permissionSet };
  });
}

function requireAdmin<E extends { Variables: FolioVariables }>(c: Context<E>): DeskAgentActor {
  const actor = c.get("folioActor");
  if (actor.kind !== "agent") throw httpError(403, "forbidden", "agent.admin_only");
  return actor;
}
