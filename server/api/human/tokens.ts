import type { Hono } from "hono";
import { hashToken, newId, newToken } from "../../crypto.js";
import { HttpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { presentToken } from "../../present.js";
import type { DeskStore } from "../../store/index.js";
import { readBody, requireHuman, type AppEnv } from "./context.js";

export function mountHumanTokensApi(app: Hono<AppEnv>, opts: { store: DeskStore }): void {
  app.get("/api/tokens", (c) => {
    requireHuman(c, opts.store);
    return c.json({ tokens: opts.store.auth.listTokens().map(presentToken) });
  });

  app.post("/api/tokens", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = text(body.name, "令牌名", 1, 40);
    if (body.scope !== undefined && body.scope !== "admin") {
      throw new HttpError(400, "bad_scope", "客户端令牌只支持 admin 权限。");
    }
    if (body.canApproveHumanStages !== undefined && body.canApproveHumanStages !== true) {
      throw new HttpError(400, "bad_field", "客户端令牌必须能够代过纯人工阶段。");
    }
    const token = newToken();
    const row = {
      id: newId("tok"),
      name,
      token_hash: hashToken(token),
      token_prefix: token.slice(0, 12),
      scope: "admin" as const,
      can_approve_human_stages: 1 as const,
      created_at: new Date().toISOString(),
      revoked_at: null,
    };
    opts.store.auth.insertToken(row);
    c.header("Cache-Control", "no-store");
    return c.json({ token: presentToken(row), secret: token }, 201);
  });

  app.delete("/api/tokens/:id", (c) => {
    requireHuman(c, opts.store);
    opts.store.auth.revokeToken(c.req.param("id"), new Date().toISOString());
    return c.json({ ok: true });
  });
}