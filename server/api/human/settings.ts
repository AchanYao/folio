import type { Hono } from "hono";
import { displayNameIssue } from "@shared/human-identity.js";
import { buildInbox } from "../../domain/inbox.js";
import { HttpError } from "../../errors.js";
import { humanName } from "../../human-name.js";
import { LEGACY_LANGUAGE } from "../../i18n.js";
import { readSchedulingSettings, saveSchedulingSettings } from "../../scheduling-settings.js";
import type { DeskStore } from "../../store/index.js";
import { readBody, requireHuman, type AppEnv } from "./context.js";

function profileName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "bad_field", "显示名需要是文字。", undefined, "Display name must be text.");
  }
  const issue = displayNameIssue(value);
  if (issue === "empty") throw new HttpError(400, "bad_field", "显示名不能为空。", undefined, "Display name cannot be empty.");
  if (issue === "long") throw new HttpError(400, "bad_field", "显示名太长。", undefined, "Display name is too long.");
  if (issue === "control") {
    throw new HttpError(400, "bad_field", "显示名不能包含换行或控制字符。", undefined, "Display name cannot contain line breaks or control characters.");
  }
  return value.trim();
}

export function mountHumanSettingsApi(app: Hono<AppEnv>, opts: { store: DeskStore }): void {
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
    return c.json(readSchedulingSettings(opts.store));
  });

  app.patch("/api/settings/scheduling", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    return c.json(saveSchedulingSettings(opts.store, body, new Date().toISOString()));
  });

  app.get("/api/inbox", (c) => {
    requireHuman(c, opts.store);
    const language = c.get("requestLanguage") ?? LEGACY_LANGUAGE;
    return c.json({ items: buildInbox(opts.store, language.explicit ? language.language : undefined) });
  });
}