import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/types.js";
import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import type { DeskStore } from "./store/index.js";
import { HttpError } from "./errors.js";
import { readJsonObject } from "./http-body.js";
import {
  clearModelSwitchCooldowns,
  diagnoseModelSwitch,
  listModelSwitchCooldowns,
  listModelSwitchEvents,
  readModelSwitchConfig,
  resetModelSwitchBuiltins,
  saveModelSwitchConfig,
} from "./model-switch.js";

type Audit = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

export function mountHumanModelSwitchApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: { store: DeskStore; secrets: () => Iterable<string | null | undefined> },
  human: (c: Context<E>) => { name: string },
): void {
  mount(app, "/api/model-switch", opts, (c) => {
    human(c);
    return undefined;
  });
}

export function mountAgentModelSwitchApi<E extends { Variables: object }>(
  app: Hono<E>,
  opts: { store: DeskStore; secrets: () => Iterable<string | null | undefined> },
  admin: (c: Context<E>) => { name: string; tokenId: string },
): void {
  mount(app, "/api/agent/v1/model-switch", opts, (c) => {
    const actor = admin(c);
    return { actorType: "agent", actorName: actor.name, actorTokenId: actor.tokenId, entry: "admin_rest" };
  });
}

function mount<E extends { Variables: object }>(
  app: Hono<E>,
  base: string,
  opts: { store: DeskStore; secrets: () => Iterable<string | null | undefined> },
  actor: (c: Context<E>) => Audit | undefined,
): void {
  app.get(`${base}/config`, (c) => {
    actor(c);
    return c.json({ config: readModelSwitchConfig(opts.store) });
  });
  app.put(`${base}/config`, async (c) => {
    const audit = actor(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json({ config: saveModelSwitchConfig(opts.store, versionOf(body), body, new Date().toISOString(), audit) });
  });
  app.post(`${base}/config/reset-builtins`, async (c) => {
    const audit = actor(c);
    const body = await readJsonObject(c.req.raw, MAX_JSON_BYTES);
    return c.json({ config: resetModelSwitchBuiltins(opts.store, versionOf(body), new Date().toISOString(), audit) });
  });
  app.post(`${base}/test`, async (c) => {
    actor(c);
    const before = opts.store.settings.getSetting("model_switch.config.v1");
    const decision = diagnoseModelSwitch(opts.store, await readJsonObject(c.req.raw, MAX_JSON_BYTES), opts.secrets());
    if (opts.store.settings.getSetting("model_switch.config.v1") !== before) {
      throw new HttpError(500, "internal", "诊断接口不应写入配置。");
    }
    return c.json({ decision });
  });
  app.get(`${base}/events`, (c) => {
    actor(c);
    const limit = c.req.query("limit");
    return c.json({
      events: listModelSwitchEvents(opts.store, {
        outcome: c.req.query("outcome") ?? "",
        taskId: c.req.query("taskId") ?? "",
        limit: limit == null || limit === "" ? undefined : Number(limit),
      }),
    });
  });
  app.get(`${base}/cooldowns`, (c) => {
    actor(c);
    return c.json({ cooldowns: listModelSwitchCooldowns(opts.store, new Date().toISOString()) });
  });
  app.delete(`${base}/cooldowns`, (c) => {
    const audit = actor(c);
    const provider = c.req.query("provider")?.trim() ?? "";
    const removed = clearModelSwitchCooldowns(opts.store, provider || null, audit);
    return c.json({ removed });
  });
}

function versionOf(body: Record<string, unknown>): number {
  const version = body.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new HttpError(400, "bad_field", "配置版本必须是非负整数。", undefined, "Configuration version must be a non-negative integer.");
  }
  return version;
}
