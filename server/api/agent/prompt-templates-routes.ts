import type { Hono } from "hono";
import type { FolioVariables } from "../../actors.js";
import { mountPromptTemplateRoutes } from "../shared/prompt-templates.js";
import type { AdminOptions } from "./admin.js";
import { requireClientActor } from "./permissions.js";

export function mountAgentPromptTemplateRoutes<E extends { Variables: FolioVariables }>(app: Hono<E>, opts: AdminOptions): void {
  mountPromptTemplateRoutes(app, "/api/agent/v1/prompt-templates", opts.store, (c) => {
    const actor = requireClientActor(c.get("folioActor"));
    return { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "admin_rest", tokenPermissions: actor.permissionSet };
  });
}
