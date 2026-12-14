import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export function readInstalledSdkVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@getpaseo/client");
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(entry), "..", "package.json"), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}
