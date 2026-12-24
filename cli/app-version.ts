import { readFileSync } from "node:fs";

function readPackageJson(url: URL): { found: true; name?: unknown; version?: unknown } | { found: false } {
  try {
    const parsed = JSON.parse(readFileSync(url, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { found: true };
    }
    const pkg = parsed as { name?: unknown; version?: unknown };
    return { found: true, name: pkg.name, version: pkg.version };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { found: false };
    }
    return { found: true };
  }
}

function normalizedVersion(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "unknown";
}

/**
 * Read the Folio version without importing server modules.
 * Prefers `../package.json` (source `cli/folio.ts` and installed `<release>/cli/folio.mjs`).
 * Only when `../package.json` is missing does it fall back to `../../package.json`
 * with `name === "folio"` (direct `node cli/dist/folio-thin.mjs`).
 */
export function readCliAppVersion(metaUrl: string | URL = import.meta.url): string {
  const primary = readPackageJson(new URL("../package.json", metaUrl));
  if (primary.found) return normalizedVersion(primary.version);
  const fallback = readPackageJson(new URL("../../package.json", metaUrl));
  if (fallback.found && fallback.name === "folio") return normalizedVersion(fallback.version);
  return "unknown";
}
