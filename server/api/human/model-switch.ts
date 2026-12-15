import type { Hono } from "hono";
import type { DeskStore } from "../../store/index.js";
import { mountModelSwitchRoutes } from "../shared/model-switch.js";
import { requireHuman, type AppEnv } from "./context.js";

export function mountHumanModelSwitchApi(
  app: Hono<AppEnv>,
  opts: { store: DeskStore; secrets: () => Iterable<string | null | undefined> },
): void {
  mountModelSwitchRoutes(app, "/api/model-switch", opts, (c) => {
    requireHuman(c, opts.store);
    return undefined;
  });
}