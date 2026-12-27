import type { Hono } from "hono";
import {
  canApproveHumanStagesOf,
  deriveTokenScope,
  isTokenExpiryPreset,
  isTokenPermission,
  isTokenPresetId,
  normalizeTokenPermissions,
  TOKEN_EXPIRY_MAX_MS,
  TOKEN_EXPIRY_MIN_MS,
  TOKEN_EXPIRY_PRESET_MS,
  TOKEN_PERMISSIONS,
  TOKEN_PRESETS,
  type TokenPermission,
} from "@shared/token-permissions.js";
import { hashToken, newId, newToken } from "../../crypto.js";
import { httpError } from "../../errors.js";
import { text } from "../../http/validate.js";
import { parseUtcExpiry } from "../../share.js";
import { disconnectTokenStreams } from "../../task-event-http.js";
import { presentToken } from "../present.js";
import type { FolioStore } from "../../store/index.js";
import { readBody, requireHuman, type AppEnv } from "./context.js";

function resolveTokenPermissions(body: Record<string, unknown>): TokenPermission[] {
  const hasPermissions = body.permissions !== undefined;
  const hasPreset = body.preset !== undefined;
  if (hasPermissions && hasPreset) {
    throw httpError(400, "bad_field", "token.permissions_conflict");
  }
  if (body.scope !== undefined && body.scope !== "admin") {
    throw httpError(400, "bad_scope", "token.admin_only");
  }
  let resolved: TokenPermission[];
  if (hasPreset) {
    if (!isTokenPresetId(body.preset)) {
      throw httpError(400, "bad_field", "token.preset_invalid");
    }
    resolved = [...TOKEN_PRESETS[body.preset]];
  } else if (hasPermissions) {
    if (!Array.isArray(body.permissions) || body.permissions.length === 0) {
      throw httpError(400, "bad_field", "token.permissions_required");
    }
    const items: TokenPermission[] = [];
    for (const item of body.permissions) {
      if (!isTokenPermission(item)) {
        throw httpError(400, "bad_field", "token.permissions_invalid");
      }
      items.push(item);
    }
    resolved = normalizeTokenPermissions(items);
  } else {
    if (body.canApproveHumanStages !== undefined && body.canApproveHumanStages !== true) {
      throw httpError(400, "bad_field", "token.human_stages");
    }
    resolved = [...TOKEN_PERMISSIONS];
  }
  if (body.scope === "admin" && deriveTokenScope(resolved) !== "admin") {
    throw httpError(400, "bad_scope", "token.scope_mismatch");
  }
  if (body.canApproveHumanStages !== undefined) {
    if (typeof body.canApproveHumanStages !== "boolean") {
      throw httpError(400, "bad_field", "token.human_stages");
    }
    if ((hasPermissions || hasPreset) && body.canApproveHumanStages !== canApproveHumanStagesOf(resolved)) {
      throw httpError(400, "bad_field", "token.human_stages_mismatch");
    }
  }
  return resolved;
}

function resolveTokenExpiry(body: Record<string, unknown>, now: number): string | null {
  const hasPreset = body.expiresPreset !== undefined;
  const hasCustom = body.expiresAt !== undefined;
  if (hasPreset && hasCustom) {
    throw httpError(400, "bad_expiry", "token.expiry_choice");
  }
  if (hasPreset) {
    if (!isTokenExpiryPreset(body.expiresPreset)) {
      throw httpError(400, "bad_expiry", "token.expiry_choice");
    }
    if (body.expiresPreset === "never") return null;
    return new Date(now + TOKEN_EXPIRY_PRESET_MS[body.expiresPreset]).toISOString();
  }
  if (hasCustom) {
    if (typeof body.expiresAt !== "string" || !body.expiresAt.trim()) {
      throw httpError(400, "bad_expiry", "token.expiry_invalid");
    }
    const at = parseUtcExpiry(body.expiresAt);
    if (at === null) {
      throw httpError(400, "bad_expiry", "token.expiry_invalid");
    }
    const delta = at - now;
    if (delta < TOKEN_EXPIRY_MIN_MS || delta > TOKEN_EXPIRY_MAX_MS) {
      throw httpError(400, "bad_expiry", "token.expiry_range");
    }
    return new Date(at).toISOString();
  }
  return null;
}

export function mountHumanTokensApi(app: Hono<AppEnv>, opts: { store: FolioStore }): void {
  app.get("/api/tokens", (c) => {
    requireHuman(c, opts.store);
    const now = Date.now();
    return c.json({ tokens: opts.store.auth.listTokens().map((row) => presentToken(row, now)) });
  });

  app.post("/api/tokens", async (c) => {
    requireHuman(c, opts.store);
    const body = await readBody(c);
    const name = text(body.name, "令牌名", 1, 40);
    const now = Date.now();
    const permissions = resolveTokenPermissions(body);
    const expiresAt = resolveTokenExpiry(body, now);
    const token = newToken();
    const row = {
      id: newId("tok"),
      name,
      token_hash: hashToken(token),
      token_prefix: token.slice(0, 12),
      scope: deriveTokenScope(permissions),
      can_approve_human_stages: (canApproveHumanStagesOf(permissions) ? 1 : 0) as 0 | 1,
      permissions_json: JSON.stringify(permissions),
      expires_at: expiresAt,
      created_at: new Date(now).toISOString(),
      revoked_at: null,
    };
    opts.store.auth.insertToken(row);
    c.header("Cache-Control", "no-store");
    return c.json({ token: presentToken(row, now), secret: token }, 201);
  });

  app.delete("/api/tokens/:id", (c) => {
    requireHuman(c, opts.store);
    const id = c.req.param("id");
    const nowIso = new Date().toISOString();
    opts.store.transaction(() => {
      opts.store.auth.revokeToken(id, nowIso);
      opts.store.sessionWatches.revokeWatchesForParentToken(id, nowIso);
    });
    disconnectTokenStreams(id);
    return c.json({ ok: true });
  });
}
