import { readFileSync } from "node:fs";

let cachedAppVersion: string | undefined;

export function readAppVersion(): string {
  if (cachedAppVersion !== undefined) return cachedAppVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    const version = typeof pkg.version === "string" ? pkg.version.trim() : "";
    cachedAppVersion = version || "unknown";
  } catch {
    cachedAppVersion = "unknown";
  }
  return cachedAppVersion;
}
