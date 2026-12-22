import type { Hono } from "hono";
import { createTaskType, updateTaskType } from "../../task-types.js";
import { presentTaskType } from "../present.js";
import { readStrictBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";

export function mountHumanTaskTypesApi(app: Hono<AppEnv>, opts: FolioAppOptions): void {
  app.get("/api/task-types", (c) => {
    requireHuman(c, opts.store);
    return c.json({ taskTypes: opts.store.taskTypes.list().map(presentTaskType) });
  });

  app.post("/api/task-types", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const row = createTaskType(opts.store, body);
    return c.json({ taskType: presentTaskType(row) }, 201);
  });

  app.patch("/api/task-types/:id", async (c) => {
    requireHuman(c, opts.store);
    const body = await readStrictBody(c);
    const row = updateTaskType(opts.store, c.req.param("id"), body);
    return c.json({ taskType: presentTaskType(row) });
  });
}
