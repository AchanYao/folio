import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

type CommandOptions = { env: NodeJS.ProcessEnv; timeoutMs: number; verbatim?: boolean };
export type WindowsCommandRunner = (command: string, args: string[], options: CommandOptions) => {
  status: number | null; stdout: string;
};

export function provisionWindowsPaseo({ env = process.env, run = runCommand, nodeVersion = process.versions.node,
  npm = undefined }: { env?: NodeJS.ProcessEnv; run?: WindowsCommandRunner; nodeVersion?: string; npm?: string } = {}):
  { state: "present" } | { state: "installed-cli"; npmBin?: string } {
  let phase = "paseo-detect";
  let lock: Database.Database | undefined;
  try {
    const user = envValue(env, "USERPROFILE") || homedir();
    const local = envValue(env, "LOCALAPPDATA");
    const roaming = envValue(env, "APPDATA");
    if (!local || !roaming || !path.isAbsolute(local) || !path.isAbsolute(roaming)) throw new Error();
    const entries = (envValue(env, "PATH") ?? "").split(";")
      .map((entry) => expand(entry.trim().replace(/^"(.*)"$/, "$1"), env))
      .filter(Boolean).map((entry) => path.resolve(entry));
    const lockDir = path.join(local, "Folio");
    mkdirSync(lockDir, { recursive: true });
    // Same lock for all Folio installs of this Windows user, even across npm prefixes.
    lock = new Database(path.join(lockDir, "paseo-setup.sqlite"), { timeout: 0 });
    lock.exec("BEGIN EXCLUSIVE");

    const defaultHome = path.join(user, ".paseo");
    const configuredHome = envValue(env, "PASEO_HOME");
    const targetHome = configuredHome ? path.resolve(expand(configuredHome, env).replace(/^~(?=[\\/]|$)/, () => user)) : defaultHome;
    const desktop = path.join(local, "Programs", "Paseo");
    const jump = path.join(user, ".local", "bin", "paseo.cmd");
    const roamingNpm = path.join(roaming, "npm");
    const candidates = (dirs: string[]) => dirs.flatMap((dir) => ["paseo.cmd", "paseo.exe", "paseo"].map((name) => path.join(dir, name)));
    const knownCommands = [...candidates([...entries, roamingNpm]), jump];
    if (knownCommands.some(isFile) || (isFile(path.join(desktop, "Paseo.exe")) &&
        isFile(path.join(desktop, "resources", "bin", "paseo.cmd")))) return { state: "present" };

    npm ??= entries.map((dir) => path.join(dir, "npm.cmd")).find(isFile);
    if (!npm) throw new Error();
    const childEnv = { ...env };
    // Neither the registry process nor npm needs Folio/Paseo credentials.
    for (const key of Object.keys(childEnv)) {
      if (/^(?:PSModulePath|FOLIO_TOKEN|DESK_TOKEN|(?:FOLIO_)?PASEO_PASSWORD|PASEO_LOCAL_CREDENTIAL)$/i.test(key)) delete childEnv[key];
    }
    const invokeNpm = (args: string[], timeoutMs: number) => {
      const key = "FOLIO_NPM_COMMAND";
      return run(path.join(envValue(env, "SystemRoot") || "C:\\Windows", "System32", "cmd.exe"),
        ["/d", "/v:off", "/s", "/c", `""%${key}%" ${args.map((arg) => `"${arg}"`).join(" ")}"`],
        { env: { ...childEnv, [key]: npm }, timeoutMs, verbatim: true });
    };
    const query = invokeNpm(["prefix", "-g"], 30_000);
    const prefix = query.stdout.trim();
    if (query.status !== 0 || !path.isAbsolute(prefix) || /[\r\n]/.test(prefix)) throw new Error();
    const npmCommands = candidates([prefix, path.dirname(npm)]);
    if (npmCommands.some(isFile)) return { state: "present" };
    const packageRoot = (dir: string) => path.join(dir, "node_modules", "@getpaseo", "cli");
    const registry = run(path.join(envValue(env, "SystemRoot") || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(registryScript, "utf16le").toString("base64")],
      { env: childEnv, timeoutMs: 15_000 });
    if (registry.status !== 0 || !["absent", "installed"].includes(registry.stdout.trim())) throw new Error();
    if (registry.stdout.trim() === "installed") return { state: "present" };
    // Check traces only after looking for a complete installation. A populated
    // home is normal for an existing CLI or Desktop; never read its contents.
    if ([desktop, ...knownCommands, ...npmCommands, ...[prefix, path.dirname(npm), roamingNpm].map(packageRoot)].some(exists) ||
        [defaultHome, targetHome].some(hasHomeTraces)) throw new Error();

    phase = "paseo-install";
    const [major, minor] = nodeVersion.split(".").map(Number);
    if (!(major === 24 || major >= 26 || (major === 22 && minor >= 16))) throw new Error();
    const result = invokeNpm(["install", "-g", "@getpaseo/cli"], 180_000);
    if (result.status !== 0 || !isFile(path.join(prefix, "paseo.cmd")) || !isFile(path.join(packageRoot(prefix), "package.json"))) {
      throw new Error();
    }
    const onPath = entries.some((entry) => path.relative(entry.toLowerCase(), prefix.toLowerCase()) === "");
    return onPath ? { state: "installed-cli" } : { state: "installed-cli", npmBin: prefix };
  } catch (error) {
    if (error instanceof Database.SqliteError && error.code === "SQLITE_BUSY") {
      throw new Error("paseo-detect: Another Folio installer is checking Paseo. Wait for it to finish and retry.", { cause: error });
    }
    if (phase === "paseo-install") {
      throw new Error("paseo-install: Could not install @getpaseo/cli. Use Node.js 22.16+ on 22.x, 24.x, or 26+; check npm network and permissions, then install manually if missing.", { cause: error });
    }
    throw new Error("paseo-detect: Could not confirm that Paseo is missing; nothing was installed. Check Paseo Desktop, the npm global prefix, and PASEO_HOME, or retry with FOLIO_SKIP_PASEO_SETUP=1.", { cause: error });
  } finally {
    lock?.close();
  }
}

function runCommand(command: string, args: string[], options: CommandOptions) {
  const { status, stdout } = spawnSync(command, args, { encoding: "utf8", windowsHide: true,
    windowsVerbatimArguments: options.verbatim, timeout: options.timeoutMs, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
  return { status, stdout: stdout ?? "" };
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const name = Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  return name ? env[name] : undefined;
}

function expand(text: string, env: NodeJS.ProcessEnv) {
  return text.replace(/%([^%]+)%/g, (match, name: string) => envValue(env, name) ?? match);
}

function isFile(file: string) {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function exists(file: string) {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function hasHomeTraces(home: string) {
  const stat = lstatSync(home, { throwIfNoEntry: false });
  return !!stat && (!stat.isDirectory() || readdirSync(home).length > 0);
}

const registryScript = String.raw`
$ErrorActionPreference = 'Stop'
$trace = $false
foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
  foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)) {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    try {
      $root = $base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall')
      if ($null -eq $root) { continue }
      try {
        foreach ($name in $root.GetSubKeyNames()) {
          $item = $root.OpenSubKey($name)
          if ($null -eq $item) { throw 'Uninstall registry changed during detection.' }
          try {
            if ($name -eq 'sh.paseo.desktop' -or $item.GetValue('DisplayName') -match '\bPaseo\b') {
              $trace = $true
              $directory = ([string]$item.GetValue('InstallLocation')).Trim().Trim('"')
              if (-not $directory) {
                $icon = ([string]$item.GetValue('DisplayIcon')).Trim() -replace ',\s*-?\d+$', ''
                $icon = $icon.Trim().Trim('"')
                if ($icon -match '\.exe$') { $directory = [IO.Path]::GetDirectoryName($icon) }
              }
              if ($directory -match '^(?:[a-z]:[\\/]|\\\\)' -and
                  [IO.File]::Exists((Join-Path $directory 'Paseo.exe')) -and
                  [IO.File]::Exists((Join-Path $directory 'resources\bin\paseo.cmd'))) {
                [Console]::WriteLine('installed'); return
              }
            }
          } finally { $item.Dispose() }
        }
      } finally { $root.Dispose() }
    } finally { $base.Dispose() }
  }
}
if ($trace) { [Console]::WriteLine('trace') } else { [Console]::WriteLine('absent') }
`;
