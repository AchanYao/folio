import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  type PaseoSetupState, type PaseoTerminal, PaseoPromptInterrupted, continueIfAbsent, envValue,
  explainPaseoFailure, nodeSupportsPaseoCli, sanitizeChildEnv, unixControlTerminal,
} from "./paseo-setup.js";

type CommandOptions = { env: NodeJS.ProcessEnv; timeoutMs: number };
export type UnixCommandRunner = (command: string, args: string[], options: CommandOptions) => {
  status: number | null; stdout: string;
};

type Seen = "missing" | "present" | "trace";

export function provisionUnixPaseo({
  env = process.env, run = runCommand, nodeVersion = process.versions.node, platform = process.platform,
  cwd = process.cwd(), systemRoot = "", wsl, readMounts = () => readFileSync("/proc/mounts", "utf8"),
  readVersion = () => readFileSync("/proc/version", "utf8"), terminal, npm,
}: {
  env?: NodeJS.ProcessEnv; run?: UnixCommandRunner; nodeVersion?: string; platform?: string; cwd?: string;
  systemRoot?: string; wsl?: boolean; readMounts?: () => string; readVersion?: () => string;
  terminal?: PaseoTerminal; npm?: string;
} = {}): PaseoSetupState {
  if (envValue(env, "FOLIO_SKIP_PASEO_SETUP") === "1") return { state: "skipped" };
  let phase: "paseo-detect" | "paseo-install" = "paseo-detect";
  let lock: Database.Database | undefined;
  try {
    const useWsl = detectWsl(platform, wsl, env, readVersion);
    const mounts = useWsl ? windowsMountPoints(readMounts()) : [];
    const home = absoluteEnv(env, "HOME");
    const dataDir = folioDataDir(env, home);
    // A complete install is only stat'd. Never exec the binary or read Paseo home contents.
    if (!dataDir) {
      if (scanPresent(env, platform, cwd, systemRoot, home, mounts, useWsl, npm, run)) return { state: "present" };
      throw new Error();
    }
    mkdirSync(dataDir, { recursive: true });
    lock = new Database(path.join(dataDir, "paseo-setup.sqlite"), { timeout: 0 });
    lock.exec("BEGIN EXCLUSIVE");
    const childEnv = sanitizeChildEnv(env);
    let pathDirs: string[] = [];
    let resolvedNpm = "";
    let resolvedPrefix = "";
    const detect = (): "present" | "absent" => {
      pathDirs = pathDirsOf(env, cwd, mounts);
      let trace = false;
      const note = (seen: Seen) => {
        if (seen === "trace") trace = true;
        return seen === "present";
      };
      for (const dir of pathDirs) {
        if (note(classifyExecutable(path.join(dir, "paseo")))) return "present";
      }
      if (home && note(classifyExecutable(path.join(home, ".local", "bin", "paseo")))) return "present";
      if (platform === "darwin") {
        const apps = [rooted(systemRoot, "/Applications/Paseo.app")];
        if (home) apps.push(path.join(home, "Applications", "Paseo.app"));
        for (const app of apps) {
          const kind = macApp(app);
          if (kind === "present") return "present";
          if (kind === "trace") trace = true;
        }
      } else if (platform === "linux") {
        for (const kind of [linuxOpt(rooted(systemRoot, "/opt/Paseo")), linuxUsr(rooted(systemRoot, "/usr/bin/Paseo"))]) {
          if (kind === "present") return "present";
          if (kind === "trace") trace = true;
        }
      } else throw new Error();

      resolvedNpm = resolveNpm(npm, pathDirs, mounts);
      const query = run(resolvedNpm, ["prefix", "-g"], { env: childEnv, timeoutMs: 30_000 });
      resolvedPrefix = query.stdout.trim();
      if (query.status !== 0 || !path.isAbsolute(resolvedPrefix) || /[\r\n]/.test(resolvedPrefix)) throw new Error();
      if (useWsl && isWindowsMount(resolvedPrefix, mounts)) throw new Error();
      const bins = [path.join(resolvedPrefix, "bin", "paseo"), path.join(path.dirname(resolvedNpm), "paseo")];
      if (bins.some((file) => classifyExecutable(file) === "present")) return "present";
      for (const file of bins) if (classifyExecutable(file) === "trace") trace = true;
      const packages = [
        path.join(resolvedPrefix, "lib", "node_modules", "@getpaseo", "cli"),
        path.join(path.dirname(resolvedNpm), "..", "lib", "node_modules", "@getpaseo", "cli"),
      ];
      if (packages.some((dir) => exists(path.normalize(dir)))) trace = true;
      if (!home) trace = true;
      else {
        if (homeTrace(path.join(home, ".paseo"))) trace = true;
        const configured = envValue(env, "PASEO_HOME");
        if (configured && homeTrace(expandUserPath(configured, home, cwd))) trace = true;
      }
      if (trace) throw new Error();
      return "absent";
    };
    return continueIfAbsent({
      env, terminal: terminal ?? unixControlTerminal(), lock, detect,
      install: () => {
        phase = "paseo-install";
        if (!nodeSupportsPaseoCli(nodeVersion)) throw new Error();
        const result = run(resolvedNpm, ["install", "-g", "@getpaseo/cli"], { env: childEnv, timeoutMs: 180_000 });
        const bin = path.join(resolvedPrefix, "bin", "paseo");
        const manifest = path.join(resolvedPrefix, "lib", "node_modules", "@getpaseo", "cli", "package.json");
        if (result.status !== 0 || classifyExecutable(bin) !== "present" || !isRegularFile(manifest)) throw new Error();
        const binDir = path.resolve(path.join(resolvedPrefix, "bin"));
        return pathDirs.some((dir) => path.resolve(dir) === binDir) ? {} : { npmBin: binDir };
      },
    });
  } catch (error) {
    if (error instanceof PaseoPromptInterrupted) throw error;
    throw explainPaseoFailure(phase, error);
  } finally {
    lock?.close();
  }
}

function runCommand(command: string, args: string[], options: CommandOptions) {
  const result = spawnSync(command, args, {
    encoding: "utf8", timeout: options.timeoutMs, env: options.env, stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout ?? "" };
}

function scanPresent(env: NodeJS.ProcessEnv, platform: string, cwd: string, systemRoot: string, home: string | undefined,
  mounts: string[], useWsl: boolean, npm: string | undefined, run: UnixCommandRunner): boolean {
  const dirs = pathDirsOf(env, cwd, mounts);
  if (dirs.some((dir) => classifyExecutable(path.join(dir, "paseo")) === "present")) return true;
  if (home && classifyExecutable(path.join(home, ".local", "bin", "paseo")) === "present") return true;
  if (platform === "darwin") {
    const apps = [rooted(systemRoot, "/Applications/Paseo.app")];
    if (home) apps.push(path.join(home, "Applications", "Paseo.app"));
    if (apps.some((app) => macApp(app) === "present")) return true;
  } else if (platform === "linux") {
    if (linuxOpt(rooted(systemRoot, "/opt/Paseo")) === "present" || linuxUsr(rooted(systemRoot, "/usr/bin/Paseo")) === "present") return true;
  }
  try {
    const npmPath = resolveNpm(npm, dirs, mounts);
    const query = run(npmPath, ["prefix", "-g"], { env: sanitizeChildEnv(env), timeoutMs: 30_000 });
    const prefix = query.stdout.trim();
    if (query.status !== 0 || !path.isAbsolute(prefix) || /[\r\n]/.test(prefix)) return false;
    if (useWsl && isWindowsMount(prefix, mounts)) return false;
    return [path.join(prefix, "bin", "paseo"), path.join(path.dirname(npmPath), "paseo")]
      .some((file) => classifyExecutable(file) === "present");
  } catch {
    return false;
  }
}

function folioDataDir(env: NodeJS.ProcessEnv, home: string | undefined): string | undefined {
  const xdg = envValue(env, "XDG_DATA_HOME");
  if (xdg) return path.isAbsolute(xdg) ? path.join(xdg, "folio") : undefined;
  return home ? path.join(home, ".local", "share", "folio") : undefined;
}

function absoluteEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = envValue(env, key);
  return value && path.isAbsolute(value) ? value : undefined;
}

function detectWsl(platform: string, wsl: boolean | undefined, env: NodeJS.ProcessEnv, readVersion: () => string): boolean {
  if (platform !== "linux") return false;
  if (typeof wsl === "boolean") return wsl;
  if ((envValue(env, "WSL_DISTRO_NAME") ?? "").length > 0 || (envValue(env, "WSL_INTEROP") ?? "").length > 0) return true;
  try {
    return /microsoft|wsl/i.test(readVersion());
  } catch {
    return false;
  }
}

function pathDirsOf(env: NodeJS.ProcessEnv, cwd: string, mounts: string[]): string[] {
  return (envValue(env, "PATH") ?? "").split(path.delimiter).flatMap((entry) => {
    const dir = entry.startsWith("/") ? path.resolve(entry) : entry === "" ? cwd : path.resolve(cwd, entry);
    return isWindowsMount(dir, mounts) ? [] : [dir];
  });
}

function resolveNpm(npm: string | undefined, dirs: string[], mounts: string[]): string {
  if (npm) {
    if (classifyExecutable(npm) !== "present" || isWindowsMount(path.dirname(npm), mounts)) throw new Error();
    return npm;
  }
  const found = dirs.map((dir) => path.join(dir, "npm")).find((file) => classifyExecutable(file) === "present");
  if (!found) throw new Error();
  return found;
}

function rooted(systemRoot: string, abs: string): string {
  if (!systemRoot) return abs;
  return path.join(systemRoot, abs.replace(/^\/+/, ""));
}

function macApp(app: string): Seen {
  if (!exists(app)) return "missing";
  const executable = classifyExecutable(path.join(app, "Contents", "MacOS", "Paseo")) === "present"
    && classifyExecutable(path.join(app, "Contents", "Resources", "bin", "paseo")) === "present";
  return executable ? "present" : "trace";
}

function linuxOpt(root: string): Seen {
  if (!exists(root)) return "missing";
  const executable = classifyExecutable(path.join(root, "Paseo")) === "present"
    && classifyExecutable(path.join(root, "resources", "bin", "paseo")) === "present";
  return executable ? "present" : "trace";
}

function linuxUsr(command: string): Seen {
  if (!exists(command)) return "missing";
  try {
    const real = realpathSync(command);
    const st = statSync(real);
    if (st.isFile() && (st.mode & 0o111) !== 0 && classifyExecutable(path.join(path.dirname(real), "resources", "bin", "paseo")) === "present") {
      return "present";
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  return "trace";
}

function classifyExecutable(file: string): Seen {
  if (!exists(file)) return "missing";
  try {
    const st = statSync(file);
    if (st.isFile() && (st.mode & 0o111) !== 0) return "present";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  return "trace";
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function exists(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function homeTrace(target: string): boolean {
  const listed = lstatSync(target, { throwIfNoEntry: false });
  if (!listed) return false;
  if (listed.isSymbolicLink() || !listed.isDirectory()) return true;
  return readdirSync(target).length > 0;
}

function expandUserPath(value: string, home: string, cwd: string): string {
  const text = value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
  return path.resolve(cwd, text);
}

function windowsMountPoints(table: string): string[] {
  const points: string[] = [];
  for (const raw of table.split("\n")) {
    const fields = raw.trim().split(" ");
    if (fields.length < 4) continue;
    const spec = unescapeMount(fields[0] ?? "");
    const point = unescapeMount(fields[1] ?? "");
    const type = fields[2] ?? "";
    const options = fields.slice(3).join(" ");
    if (type === "drvfs" || (type === "9p" && /drvfs/i.test(`${spec} ${options}`))) points.push(point);
  }
  return points;
}

function unescapeMount(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function isWindowsMount(dir: string, mounts: string[]): boolean {
  const target = stripSlash(path.resolve(dir));
  return mounts.some((mount) => {
    const base = stripSlash(path.resolve(mount));
    return target === base || target.startsWith(`${base}/`);
  });
}

function stripSlash(dir: string): string {
  return dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
