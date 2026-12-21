/**
 * Cross-layer environment aliases and the frozen local default.
 * No Node, `process`, or server runtime: callers pass an env record.
 *
 * Three reads stay separate on purpose:
 * - `definedEnv` keeps an empty string (server config).
 * - `truthyEnv` skips only falsy strings (legacy desk CLI and stdio MCP).
 * - `trimmedEnv` skips blank strings (attachment CLI). It never fills the default URL.
 */

/** Default `DESK_PORT`. Frozen contract: do not change this value. */
export const DEFAULT_PORT = 47321;

/** `http://127.0.0.1:<port>` with no trailing slash. */
export function loopbackHttpOrigin(port: string | number = DEFAULT_PORT): string {
  return `http://127.0.0.1:${port}`;
}

export const DEFAULT_BASE_URL = loopbackHttpOrigin();

export type EnvSource = Readonly<Record<string, string | undefined>>;

/** Canonical name, then the legacy alias. Order is the fallback order. */
export const BASE_URL_ENV_NAMES = ["FOLIO_BASE_URL", "DESK_URL"] as const;
export const TOKEN_ENV_NAMES = ["FOLIO_TOKEN", "DESK_TOKEN"] as const;

/** Either non-blank value marks an injected stage. */
export const STAGE_CONTEXT_ENV_NAMES = ["FOLIO_TASK_ID", "FOLIO_STAGE_RUN_ID"] as const;

/** Injected stage credentials. Legacy `DESK_*` names are not aliases here. */
const STAGE_BASE_URL_ENV_NAMES = ["FOLIO_BASE_URL"] as const;
const STAGE_TOKEN_ENV_NAMES = ["FOLIO_TOKEN"] as const;

/** First present value, including `""`. A missing name does not count. */
export function definedEnv(env: EnvSource, names: readonly string[]): string | undefined {
  for (const name of names) {
    if (env[name] !== undefined) return env[name];
  }
  return undefined;
}

/** First truthy value. `""` falls through; whitespace does not. */
export function truthyEnv(env: EnvSource, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  return undefined;
}

/** First trim-non-empty value. Blank text is missing and does not stop the walk. */
export function trimmedEnv(env: EnvSource, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * Base URL for `cli/desk.ts` and stdio MCP.
 * An empty `FOLIO_BASE_URL` falls through to `DESK_URL`, then `DEFAULT_BASE_URL`.
 * Strips one trailing slash. Does not trim. Does not require http(s).
 */
export function legacyCliBaseUrl(env: EnvSource): string {
  return (truthyEnv(env, BASE_URL_ENV_NAMES) ?? DEFAULT_BASE_URL).replace(/\/$/, "");
}

/** Token for `cli/desk.ts` and stdio MCP. An empty canonical name falls through. Missing is `""`. */
export function legacyCliToken(env: EnvSource): string {
  return truthyEnv(env, TOKEN_ENV_NAMES) ?? "";
}

/** Attachment CLI outside a stage. No default URL. */
export function attachmentEnvBaseUrl(env: EnvSource): string | undefined {
  return trimmedEnv(env, BASE_URL_ENV_NAMES);
}

export function attachmentEnvToken(env: EnvSource): string | undefined {
  return trimmedEnv(env, TOKEN_ENV_NAMES);
}

export function stageInjectedBaseUrl(env: EnvSource): string | undefined {
  return trimmedEnv(env, STAGE_BASE_URL_ENV_NAMES);
}

export function stageInjectedToken(env: EnvSource): string | undefined {
  return trimmedEnv(env, STAGE_TOKEN_ENV_NAMES);
}

export function hasStageContext(env: EnvSource): boolean {
  return trimmedEnv(env, STAGE_CONTEXT_ENV_NAMES) !== undefined;
}

/** Deprecation warning when the legacy desk CLI / stdio MCP actually reads DESK_URL or DESK_TOKEN. */
export function legacyCliEnvWarning(env: EnvSource): string | null {
  if (hasStageContext(env)) return null;
  return legacyEnvWarningMessage(
    !truthyEnv(env, ["FOLIO_BASE_URL"]) && truthyEnv(env, ["DESK_URL"]) !== undefined,
    !truthyEnv(env, ["FOLIO_TOKEN"]) && truthyEnv(env, ["DESK_TOKEN"]) !== undefined,
  );
}

/** Deprecation warning when the attachment CLI outside a stage actually reads DESK_URL or DESK_TOKEN. */
export function legacyAttachmentEnvWarning(env: EnvSource): string | null {
  if (hasStageContext(env)) return null;
  return legacyEnvWarningMessage(
    trimmedEnv(env, ["FOLIO_BASE_URL"]) === undefined && trimmedEnv(env, ["DESK_URL"]) !== undefined,
    trimmedEnv(env, ["FOLIO_TOKEN"]) === undefined && trimmedEnv(env, ["DESK_TOKEN"]) !== undefined,
  );
}

function legacyEnvWarningMessage(base: boolean, token: boolean): string | null {
  if (!base && !token) return null;
  const legacy = [base ? "DESK_URL" : "", token ? "DESK_TOKEN" : ""].filter(Boolean).join(", ");
  const modern = [base ? "FOLIO_BASE_URL" : "", token ? "FOLIO_TOKEN" : ""].filter(Boolean).join(", ");
  return `Deprecation warning (deprecated): reading deprecated environment variable(s) ${legacy}. Use ${modern} (or ~/.config/folio/config.json) instead. Aliases will be removed after at least one release cycle.`;
}
