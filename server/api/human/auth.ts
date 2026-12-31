import type { Hono } from "hono";
import { deleteCookie } from "hono/cookie";
import { verifySecret } from "../../crypto.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { humanName } from "../../human-name.js";
import { ownerHashKey } from "../../site-passphrase.js";
import type { FolioStore } from "../../store/index.js";
import {
  COOKIE,
  assertCsrf,
  assertOrigin,
  createSession,
  readBody,
  readSession,
  sessionRequired,
  setSessionCookie,
  type AppEnv,
} from "./context.js";

export function mountHumanAuthApi(
  app: Hono<AppEnv>,
  opts: { store: FolioStore; demo: boolean; onSessionDeleted?: (sessionId: string) => void },
): void {
  app.post("/api/auth/login", async (c) => {
    assertOrigin(c);
    const body = await readBody(c);
    const hash = opts.store.settings.getSetting(ownerHashKey);
    if (!opts.demo && !hash) throw httpError(400, "auth_not_required", "auth.passphrase_disabled");
    const passphrase = text(body.passphrase, "口令", 1, 200);
    const badPassphrase = httpError(401, "bad_passphrase", "auth.bad_passphrase", undefined, {
      hintKey: opts.demo ? "hint.demo_passphrase" : "hint.check_passphrase",
    });
    if (!hash || !verifySecret(passphrase, hash)) throw badPassphrase;
    const session = opts.store.transaction(() => {
      // Recheck after taking the SQLite writer lock: a concurrent CLI rotation must win.
      const current = opts.store.settings.getSetting(ownerHashKey);
      if (current !== hash) throw badPassphrase;
      return createSession(opts.store);
    });
    setSessionCookie(c, session.id);
    return c.json({ csrf: session.csrf, humanName: humanName(opts.store) });
  });

  app.post("/api/auth/logout", (c) => {
    const session = readSession(c, opts.store);
    if (session) {
      assertOrigin(c);
      assertCsrf(c, session.csrf);
      opts.store.auth.deleteSession(session.id);
      opts.onSessionDeleted?.(session.id);
    }
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/auth/me", (c) => {
    const authRequired = opts.demo || Boolean(opts.store.settings.getSetting(ownerHashKey));
    const existing = readSession(c, opts.store);
    if (existing) return c.json({ humanName: humanName(opts.store), csrf: existing.csrf, demo: opts.demo, authRequired });
    // Hono routes HEAD through the GET handler. Only an actual GET can bootstrap a session.
    if (authRequired || c.req.method !== "GET") throw sessionRequired();
    const session = opts.store.transaction(() => {
      if (opts.store.settings.getSetting(ownerHashKey)) throw sessionRequired();
      return createSession(opts.store);
    });
    setSessionCookie(c, session.id);
    return c.json({ humanName: humanName(opts.store), csrf: session.csrf, demo: false, authRequired: false });
  });
}