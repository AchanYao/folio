import type { Hono } from "hono";
import { displayNameIssue } from "@shared/human-identity.js";
import { buildInbox } from "../../domain/inbox.js";
import { httpError } from "../../errors.js";
import { humanName } from "../../human-name.js";
import { LEGACY_LANGUAGE } from "../../i18n.js";
import { readFreeSessionSettings, saveFreeSessionSettings } from "../../free-session-settings.js";
import { readPaseoWorkspaceLabelSettings, savePaseoWorkspaceLabelSettings } from "../../paseo-workspace-label-settings.js";
import { presentSchedulingSettings, saveSchedulingSettings } from "../../scheduling-settings.js";
import { readTimeoutPolicy, saveTimeoutPolicy } from "../../timeout-settings.js";
import { readDispatchConfig, saveDispatchConfig } from "../../dispatch-settings.js";
import { readBody, requireHuman, type AppEnv, type FolioAppOptions } from "./context.js";
import { buildTaskPermissionContext } from "./permission-context.js";

function profileName(value: unknown): string {
  if (typeof value !== "string") {
    throw httpError(400, "bad_field", "settings.name_type");
  }
  const issue = displayNameIssue(value);
  if (issue === "empty") throw httpError(400, "bad_field", "settings.name_empty");
  if (issue === "long") throw httpError(400, "bad_field", "settings.name_long");
  if (issue === "control") {
    throw httpError(400, "bad_field", "settings.name_control");
  }
  return value.trim();
}

export function mountHumanSettingsApi(
  app: Hono<AppEnv>,
  opts: Pick<FolioAppOptions, "store" | "engine" | "bridge" | "demo" | "paseoWebBaseUrl" | "onPaseoWorkspaceLabelsSaved">,
): void {
  app.get("/api/profile", (c) => {
    requireHuman(c, opts.store);
    return c.json({ humanName: humanName(opts.store) });
  });

  app.patch("/api/profile", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = profileName(body.name);
    opts.store.settings.setSetting("human_name", name);
    return c.json({ humanName: name });
  });

  app.get("/api/settings/scheduling", (c) => {
    requireHuman(c, opts.store);
    return c.json(presentSchedulingSettings(opts.store));
  });

  app.patch("/api/settings/scheduling", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    saveSchedulingSettings(opts.store, body, new Date().toISOString());
    await opts.engine.noteSchedulingChanged();
    return c.json(presentSchedulingSettings(opts.store));
  });

  app.get("/api/settings/timeout", (c) => {
    requireHuman(c, opts.store);
    return c.json(readTimeoutPolicy(opts.store));
  });

  app.patch("/api/settings/timeout", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    return c.json(saveTimeoutPolicy(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/settings/free-sessions", (c) => {
    requireHuman(c, opts.store);
    return c.json(readFreeSessionSettings(opts.store));
  });

  app.patch("/api/settings/free-sessions", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    return c.json(saveFreeSessionSettings(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/settings/paseo-workspace-labels", (c) => {
    requireHuman(c, opts.store);
    return c.json(readPaseoWorkspaceLabelSettings(opts.store));
  });

  app.patch("/api/settings/paseo-workspace-labels", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const saved = savePaseoWorkspaceLabelSettings(opts.store, body, new Date().toISOString());
    opts.onPaseoWorkspaceLabelsSaved?.();
    return c.json(saved);
  });

  app.get("/api/settings/dispatch", (c) => {
    requireHuman(c, opts.store);
    return c.json(readDispatchConfig(opts.store));
  });

  app.patch("/api/settings/dispatch", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    return c.json(saveDispatchConfig(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/inbox", (c) => {
    requireHuman(c, opts.store);
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    const items = buildInbox(opts.store, language.explicit ? language.language : undefined).map((item) =>
      item.reason === "permission"
        ? { ...item, permissionContext: buildTaskPermissionContext(opts, item.taskId) }
        : item,
    );
    return c.json({ items });
  });
}