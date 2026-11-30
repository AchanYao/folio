import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { SDK_PIN } from "@shared/types.js";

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

export function sdkMeta(): { sdkVersion: string; sdkPin: string; sdkOk: boolean } {
  const sdkVersion = readInstalledSdkVersion();
  return { sdkVersion, sdkPin: SDK_PIN, sdkOk: sdkVersion === SDK_PIN };
}
