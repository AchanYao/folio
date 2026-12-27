import type { Context, Env, Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import { readJsonObject } from "../../http-body.js";
import { createPromptTemplate, deletePromptTemplate, getPromptTemplate, getPromptTemplateReferences, presentPromptTemplate, updatePromptTemplate, type PromptTemplateActor } from "../../prompt-templates.js";
import type { FolioStore } from "../../store/index.js";

export function mountPromptTemplateRoutes<E extends Env>(
  app: Hono<E>, prefix: string, store: FolioStore, authorize: (c: Context<E>) => PromptTemplateActor,
): void {
  app.get(prefix, (c) => {
    authorize(c);
    return c.json({ promptTemplates: store.promptTemplates.list().map(presentPromptTemplate) });
  });
  app.get(`${prefix}/:id`, (c) => {
    authorize(c);
    return c.json({ promptTemplate: getPromptTemplate(store, c.req.param("id")) });
  });
  app.get(`${prefix}/:id/references`, (c) => {
    authorize(c);
    return c.json(getPromptTemplateReferences(store, c.req.param("id")));
  });
  app.post(prefix, async (c) => {
    const actor = authorize(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json({ promptTemplate: createPromptTemplate(store, body, actor) }, 201);
  });
  app.patch(`${prefix}/:id`, async (c) => {
    const actor = authorize(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json({ promptTemplate: updatePromptTemplate(store, c.req.param("id"), body, actor) });
  });
  app.delete(`${prefix}/:id`, (c) => c.json(deletePromptTemplate(store, c.req.param("id"), authorize(c))));
}
