/** Exact pre-session-watch 12-permission set (frozen for one-time legacy upgrade matching). */
export const LEGACY_12_TOKEN_PERMISSIONS = [
  "tasks:read",
  "tasks:write",
  "tasks:delete",
  "workflow:write",
  "workflow:approve_human",
  "briefs:decide",
  "tasks:accept",
  "events:read",
  "events:ingest",
  "config:read",
  "config:write",
  "setup_history:read",
] as const;

export const TOKEN_PERMISSIONS = [
  "tasks:read",
  "tasks:write",
  "tasks:delete",
  "session_watches:write",
  "workflow:write",
  "workflow:approve_human",
  "briefs:decide",
  "tasks:accept",
  "events:read",
  "events:ingest",
  "config:read",
  "config:write",
  "setup_history:read",
] as const;

export type TokenPermission = (typeof TOKEN_PERMISSIONS)[number];

export type TokenScope = "admin" | "scoped";

export type TokenStatus = "active" | "expired" | "revoked";

export type TokenPermissionModuleId = "tasks" | "workflow" | "approvals" | "events" | "config";

export type TokenPermissionRisk = "standard" | "high";

export type TokenPermissionMeta = {
  id: TokenPermission;
  module: TokenPermissionModuleId;
  risk: TokenPermissionRisk;
  implies?: readonly TokenPermission[];
};

export const TOKEN_PERMISSION_CATALOG: readonly TokenPermissionMeta[] = [
  { id: "tasks:read", module: "tasks", risk: "standard" },
  { id: "tasks:write", module: "tasks", risk: "standard", implies: ["tasks:read"] },
  { id: "tasks:delete", module: "tasks", risk: "high" },
  { id: "session_watches:write", module: "tasks", risk: "high" },
  { id: "workflow:write", module: "workflow", risk: "standard" },
  { id: "workflow:approve_human", module: "approvals", risk: "high" },
  { id: "briefs:decide", module: "approvals", risk: "high" },
  { id: "tasks:accept", module: "approvals", risk: "high" },
  { id: "events:read", module: "events", risk: "standard" },
  { id: "events:ingest", module: "events", risk: "standard" },
  { id: "config:read", module: "config", risk: "standard" },
  { id: "config:write", module: "config", risk: "high", implies: ["config:read"] },
  { id: "setup_history:read", module: "config", risk: "high" },
] as const;

export const TOKEN_PERMISSION_MODULES: readonly {
  id: TokenPermissionModuleId;
  permissions: readonly TokenPermission[];
}[] = [
  { id: "tasks", permissions: ["tasks:read", "tasks:write", "tasks:delete", "session_watches:write"] },
  { id: "workflow", permissions: ["workflow:write"] },
  { id: "approvals", permissions: ["workflow:approve_human", "briefs:decide", "tasks:accept"] },
  { id: "events", permissions: ["events:read", "events:ingest"] },
  { id: "config", permissions: ["config:read", "config:write", "setup_history:read"] },
] as const;

export const HIGH_RISK_TOKEN_PERMISSIONS: readonly TokenPermission[] = TOKEN_PERMISSION_CATALOG
  .filter((item) => item.risk === "high")
  .map((item) => item.id);

export const TOKEN_PERMISSION_IMPLIES: Readonly<Partial<Record<TokenPermission, readonly TokenPermission[]>>> = {
  "tasks:write": ["tasks:read"],
  "config:write": ["config:read"],
};

export const TOKEN_PRESET_IDS = ["readonly", "worker", "paseo_plugin", "full_admin"] as const;

export type TokenPresetId = (typeof TOKEN_PRESET_IDS)[number];

export const TOKEN_PRESETS: Readonly<Record<TokenPresetId, readonly TokenPermission[]>> = {
  readonly: ["tasks:read", "events:read", "config:read"],
  worker: ["tasks:read", "tasks:write", "workflow:write", "events:read", "config:read"],
  paseo_plugin: [
    "tasks:read",
    "tasks:write",
    "session_watches:write",
    "workflow:write",
    "workflow:approve_human",
    "briefs:decide",
    "tasks:accept",
    "events:read",
    "config:read",
  ],
  full_admin: [...TOKEN_PERMISSIONS],
};

export const TOKEN_EXPIRY_PRESETS = ["7d", "30d", "90d", "365d", "never"] as const;

export type TokenExpiryPreset = (typeof TOKEN_EXPIRY_PRESETS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;

export const TOKEN_EXPIRY_MIN_MS = DAY_MS;
export const TOKEN_EXPIRY_MAX_MS = 365 * DAY_MS;
export const TOKEN_EXPIRING_SOON_MS = 7 * DAY_MS;

export const TOKEN_EXPIRY_PRESET_MS: Readonly<Record<Exclude<TokenExpiryPreset, "never">, number>> = {
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
  "90d": 90 * DAY_MS,
  "365d": 365 * DAY_MS,
};

const PERMISSION_ORDER = new Map<string, number>(TOKEN_PERMISSIONS.map((permission, index) => [permission, index]));
const HIGH_RISK_SET = new Set<TokenPermission>(HIGH_RISK_TOKEN_PERMISSIONS);

export function isTokenPermission(value: unknown): value is TokenPermission {
  return typeof value === "string" && PERMISSION_ORDER.has(value);
}

export function isTokenPresetId(value: unknown): value is TokenPresetId {
  return typeof value === "string" && Object.hasOwn(TOKEN_PRESETS, value);
}

export function isTokenExpiryPreset(value: unknown): value is TokenExpiryPreset {
  return typeof value === "string" && (TOKEN_EXPIRY_PRESETS as readonly string[]).includes(value);
}

export function isHighRiskPermission(permission: TokenPermission): boolean {
  return HIGH_RISK_SET.has(permission);
}

export function normalizeTokenPermissions(raw: readonly TokenPermission[]): TokenPermission[] {
  const unique = new Set<TokenPermission>();
  for (const item of raw) {
    if (PERMISSION_ORDER.has(item)) unique.add(item);
  }
  return [...unique].sort((left, right) => (PERMISSION_ORDER.get(left) ?? 0) - (PERMISSION_ORDER.get(right) ?? 0));
}

export function expandImpliedPermissions(raw: readonly TokenPermission[]): TokenPermission[] {
  const expanded = new Set<TokenPermission>();
  for (const item of raw) {
    if (!PERMISSION_ORDER.has(item)) continue;
    expanded.add(item);
    for (const implied of TOKEN_PERMISSION_IMPLIES[item] ?? []) expanded.add(implied);
  }
  return normalizeTokenPermissions([...expanded]);
}

export function lockedImpliedBy(selected: ReadonlySet<TokenPermission>, permission: TokenPermission): TokenPermission | null {
  for (const [source, implied] of Object.entries(TOKEN_PERMISSION_IMPLIES) as Array<[TokenPermission, readonly TokenPermission[]]>) {
    if (selected.has(source) && implied.includes(permission)) return source;
  }
  return null;
}

/** Fail-closed parser for persisted agent_tokens.permissions_json. Returns null on missing, malformed, empty, or unknown entries. */
export function parseStoredTokenPermissions(json: string | null | undefined): TokenPermission[] | null {
  if (typeof json !== "string" || json.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const collected: TokenPermission[] = [];
  for (const item of parsed) {
    if (!isTokenPermission(item)) return null;
    collected.push(item);
  }
  return normalizeTokenPermissions(collected);
}

export function deriveTokenScope(permissions: readonly TokenPermission[]): TokenScope {
  const normalized = normalizeTokenPermissions(permissions);
  return normalized.length === TOKEN_PERMISSIONS.length ? "admin" : "scoped";
}

export function canApproveHumanStagesOf(permissions: readonly TokenPermission[]): boolean {
  return permissions.includes("workflow:approve_human");
}

export function matchTokenPreset(permissions: readonly TokenPermission[]): TokenPresetId | null {
  const normalized = normalizeTokenPermissions(permissions);
  for (const presetId of TOKEN_PRESET_IDS) {
    const preset = TOKEN_PRESETS[presetId];
    if (preset.length === normalized.length && preset.every((perm, index) => normalized[index] === perm)) {
      return presetId;
    }
  }
  return null;
}

export function isTokenExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return true;
  return now >= parsed;
}

export function isTokenExpiringSoon(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return false;
  const remaining = parsed - now;
  return remaining > 0 && remaining <= TOKEN_EXPIRING_SOON_MS;
}

export function deriveTokenStatus(
  token: { revokedAt: string | null; expiresAt: string | null },
  now = Date.now(),
): TokenStatus {
  if (token.revokedAt !== null) return "revoked";
  if (isTokenExpired(token.expiresAt, now)) return "expired";
  return "active";
}
