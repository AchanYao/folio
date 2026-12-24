export const INSTALL_ISOLATED_ENV_KEYS = [
  "PASEO_HOME",
  "XDG_DATA_HOME",
  "FOLIO_INSTALL_PASEO",
  "FOLIO_CLI_ONLY",
] as const;

/**
 * Returns a copy of baseEnv with install-sensitive host keys removed
 * case-insensitively, then applies defined overrides.
 *
 * Call offlineInstallEnv(process.env) before passing its result as overrides
 * so offline cache discovery still reads the unstripped host environment.
 */
export function isolateInstallEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
  extraStripKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const blocked = new Set(
    [...INSTALL_ISOLATED_ENV_KEYS, ...extraStripKeys, ...Object.keys(overrides)].map((key) => key.toLowerCase()),
  );
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!blocked.has(key.toLowerCase())) next[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) next[key] = value;
  }
  return next;
}
