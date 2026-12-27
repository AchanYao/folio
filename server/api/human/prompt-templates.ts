import type { Hono } from "hono";
import { httpError } from "../../errors.js";
import { mountPromptTemplateRoutes } from "../shared/prompt-templates.js";
import { requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

export function mountHumanPromptTemplatesApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  mountPromptTemplateRoutes(app, "/api/prompt-templates", opts.store, (c) => {
    if (/^Bearer\s+folio_run_/i.test(c.req.header("authorization") ?? "")) throw httpError(403, "forbidden", "agent.admin_only");
    const actor = requireHuman(c, opts.store);
    return { actorType: "human", actorName: actor.name, actorTokenId: null, entry: "human_rest" };
  });
}
