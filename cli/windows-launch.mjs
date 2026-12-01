import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";

// The installer binds this launcher to its install directory, even when the
// bin directory is elsewhere. No script-encoding or shell quoting of paths.
const installDir = Buffer.from("__FOLIO_INSTALL_DIR_BASE64__", "base64").toString("utf8");

try {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "folio" && command !== "folioctl") throw new Error();
  const release = readFileSync(path.join(installDir, "current"), "utf8").trim();
  if (!/^release\.[0-9a-f]{32}$/.test(release)) throw new Error();
  const root = path.join(installDir, "releases", release);
  // The console sends Ctrl+C to both processes. Let the managed CLI, not the
  // launcher, decide when the foreground child has finished its shutdown.
  process.on("SIGINT", () => {});
  const child = spawn(process.execPath, [path.join(root, "cli", `${command}.mjs`), ...args], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, TSX_TSCONFIG_PATH: path.join(root, "tsconfig.json") },
  });
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
} catch {
  console.error("[folio] Unable to launch the active Folio release. Rerun the Windows installer.");
  process.exitCode = 1;
}
