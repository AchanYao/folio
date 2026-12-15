import type { Context, Hono } from "hono";
import { MAX_JSON_BYTES } from "@shared/dto/common.js";
import type { AdminAuditEntry, HumanAgentActorType } from "@shared/vocab.js";
import type { FolioStore } from "../../store/index.js";
import { httpError } from "../../errors.js";
import { readJsonObject } from "../../http-body.js";
import {
  clearModelSwitchCooldowns,
  diagnoseModelSwitch,
  listModelSwitchCooldowns,
  listModelSwitchEvents,
  readModelSwitchConfig,
  resetModelSwitchBuiltins,
  saveModelSwitchConfig,
} from "../../model-switch.js";

type Audit = {
  actorType: HumanAgentActorType;
  actorName: string;
  actorTokenId: string | null;
  entry: AdminAuditEntry;
};

export function mountModelSwitchRoutes<E extends { Variables: object }>(
  app: Hono<E>,
  base: string,
  opts: { store: FolioStore; secrets: () => Iterable<string | null | undefined> },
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
      throw httpError(500, "internal", "model_switch.diagnostic_write");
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
    throw httpError(400, "bad_field", "model_switch.config_version");
  }
  return version;
}
