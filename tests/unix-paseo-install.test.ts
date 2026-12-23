import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { nodeSupportsPaseoCli, type PaseoTerminal, PaseoPromptInterrupted } from "../cli/paseo-setup.js";
import { provisionUnixPaseo, type UnixCommandRunner } from "../cli/unix-paseo-install.js";

const source = path.resolve(import.meta.dirname, "..");
const hostDesktop = ["/Applications/Paseo.app", "/opt/Paseo", "/usr/bin/Paseo"].some((file) => existsSync(file));
const hostSupportsPaseoCli = nodeSupportsPaseoCli(process.versions.node);
const noConsole: PaseoTerminal = { ask: () => ({ kind: "unavailable" }) };

let root: string;
let env: NodeJS.ProcessEnv;
let prefix: string;
let systemRoot: string;
let calls: { args: string[]; timeoutMs: number; env: NodeJS.ProcessEnv }[];
let run: UnixCommandRunner;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "folio-unix-paseo-"));
  prefix = path.join(root, "npm-global");
  systemRoot = path.join(root, "system");
  const bin = path.join(root, "bin");
  env = { HOME: root, PATH: bin, XDG_DATA_HOME: path.join(root, "xdg") };
  file(path.join(bin, "npm"), "#!/bin/sh\n", 0o755);
  calls = [];
  run = (command, args, options) => {
    calls.push({ args, timeoutMs: options.timeoutMs, env: options.env });
    expect(path.basename(command)).toBe("npm");
    if (args[0] === "prefix" && args[1] === "-g") return { status: 0, stdout: `${prefix}\n` };
    if (args[0] === "install" && args[1] === "-g" && args[2] === "@getpaseo/cli") {
      file(path.join(prefix, "bin", "paseo"), "#!/bin/sh\n", 0o755);
      file(path.join(prefix, "lib", "node_modules", "@getpaseo", "cli", "package.json"), "{}\n", 0o644);
      return { status: 0, stdout: "private npm diagnostic fixture" };
    }
    throw new Error(`unexpected npm ${args.join(" ")}`);
  };
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function file(name: string, value = "fixture", mode = 0o644) {
  mkdirSync(path.dirname(name), { recursive: true });
  writeFileSync(name, value, { mode });
}

function provision(extra: {
  env?: NodeJS.ProcessEnv; platform?: string; nodeVersion?: string; wsl?: boolean; readMounts?: () => string;
  terminal?: PaseoTerminal; npm?: string; cwd?: string;
} = {}) {
  return provisionUnixPaseo({
    env: extra.env ?? env, run, nodeVersion: extra.nodeVersion ?? "24.0.0", platform: extra.platform ?? "darwin",
    cwd: extra.cwd ?? root, systemRoot, wsl: extra.wsl, readMounts: extra.readMounts, terminal: extra.terminal ?? noConsole,
    npm: extra.npm,
  });
}

test("skip wins over explicit install and does not probe", () => {
  file(path.join(root, "bin", "paseo"), "#!/bin/sh\ntouch ran\n", 0o644);
  expect(provision({
    env: { ...env, FOLIO_SKIP_PASEO_SETUP: "1", FOLIO_INSTALL_PASEO: "1" },
    terminal: { ask: () => { throw new Error("prompted"); } },
  })).toEqual({ state: "skipped" });
  expect(calls).toEqual([]);
  expect(existsSync(path.join(root, "ran"))).toBe(false);
});

test("does not install a confirmed absence without consent", () => {
  expect(provision()).toEqual({ state: "no-terminal" });
  expect(calls.map((call) => call.args.join(" "))).toEqual(["prefix -g"]);
  expect(calls[0]?.timeoutMs).toBe(30_000);
});

test("installs only the official CLI after explicit consent and keeps it on rerun", () => {
  expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toEqual({
    state: "installed-cli", npmBin: path.join(prefix, "bin"),
  });
  expect(calls.filter((call) => call.args[0] === "install")).toHaveLength(1);
  expect(calls.find((call) => call.args[0] === "install")?.timeoutMs).toBe(180_000);
  expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toEqual({ state: "present" });
  expect(calls.filter((call) => call.args[0] === "install")).toHaveLength(1);
});

test.each(["0", "true", "yes", ""])("does not treat FOLIO_INSTALL_PASEO=%j as consent", (value) => {
  expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: value } })).toEqual({ state: "no-terminal" });
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
});

test.each([
  ["y", "yes"], ["Y", "yes"], ["yes", "yes"], ["YES", "yes"], ["  yes  ", "yes"],
  ["", "no"], ["n", "no"], ["no", "no"], ["NO", "no"], ["maybe", "no"], ["yess", "no"], ["yes please", "no"],
])("terminal answer %j %s", (text, effect) => {
  const result = provision({ terminal: line(text) });
  if (effect === "yes") expect(result).toEqual({ state: "installed-cli", npmBin: path.join(prefix, "bin") });
  else {
    expect(result).toEqual({ state: "declined" });
    expect(calls.some((call) => call.args[0] === "install")).toBe(false);
  }
});

test("EOF declines and Ctrl+C does not install", () => {
  expect(provision({ terminal: { ask: () => ({ kind: "eof" }) } })).toEqual({ state: "declined" });
  expect(() => provision({ terminal: { ask: () => ({ kind: "interrupt" }) } })).toThrow(PaseoPromptInterrupted);
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
});

test.each([
  ["path", () => file(path.join(root, "bin", "paseo"), "#!/bin/sh\ntouch ran\n", 0o755)],
  ["local bin", () => file(path.join(root, ".local", "bin", "paseo"), "keep", 0o755)],
  ["npm prefix", () => file(path.join(prefix, "bin", "paseo"), "keep", 0o755)],
  ["beside npm", () => file(path.join(root, "bin", "paseo"), "keep", 0o755)],
  ["macos app", () => macApp(path.join(systemRoot, "Applications", "Paseo.app"))],
  ["home app", () => macApp(path.join(root, "Applications", "Paseo.app"))],
  ["zero byte", () => file(path.join(root, "bin", "paseo"), "", 0o755)],
])("keeps an existing darwin %s install without running it", (_kind, stage) => {
  stage();
  file(path.join(root, ".paseo", "config.json"), "do-not-read");
  env.FOLIO_INSTALL_PASEO = "1";
  env.PASEO_HOME = path.join(root, "custom-home");
  file(path.join(env.PASEO_HOME, "paseo.pid"), "{");
  expect(provision({ env, nodeVersion: "22.15.0" })).toEqual({ state: "present" });
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
  expect(existsSync(path.join(root, "ran"))).toBe(false);
  expect(readFileSync(path.join(root, ".paseo", "config.json"), "utf8")).toBe("do-not-read");
});

test.each(["opt", "usr bin"])("keeps a complete linux %s install", (kind) => {
  if (kind === "opt") linuxOpt(path.join(systemRoot, "opt", "Paseo"));
  else {
    linuxOpt(path.join(root, "bundle"));
    mkdirSync(path.join(systemRoot, "usr", "bin"), { recursive: true });
    symlinkSync(path.join(root, "bundle", "Paseo"), path.join(systemRoot, "usr", "bin", "Paseo"));
  }
  expect(provision({ platform: "linux", env: { ...env, FOLIO_INSTALL_PASEO: "1" }, nodeVersion: "22.14.0" })).toEqual({ state: "present" });
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
});

test("a symlink to an executable paseo is present and is not executed", () => {
  const target = path.join(root, "real-paseo");
  file(target, "#!/bin/sh\ntouch ran\n", 0o755);
  symlinkSync(target, path.join(root, "bin", "paseo"));
  expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toEqual({ state: "present" });
  expect(readFileSync(target, "utf8")).toBe("#!/bin/sh\ntouch ran\n");
  expect(existsSync(path.join(root, "ran"))).toBe(false);
});

test.each([
  ["dangling path entry", () => symlinkSync(path.join(root, "missing"), path.join(root, "bin", "paseo"))],
  ["directory", () => mkdirSync(path.join(root, "bin", "paseo"))],
  ["not executable", () => file(path.join(root, "bin", "paseo"), "keep", 0o644)],
  ["local bin dangling", () => {
    const link = path.join(root, ".local", "bin", "paseo");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(path.join(root, "missing"), link);
  }],
  ["npm package", () => mkdirSync(path.join(prefix, "lib", "node_modules", "@getpaseo", "cli"), { recursive: true })],
  ["sibling package", () => mkdirSync(path.join(root, "lib", "node_modules", "@getpaseo", "cli"), { recursive: true })],
  ["incomplete mac app", () => mkdirSync(path.join(systemRoot, "Applications", "Paseo.app", "Contents"), { recursive: true })],
  ["nonempty home", () => file(path.join(root, ".paseo", "paseo.pid"), "{")],
  ["nonempty PASEO_HOME", () => { env.PASEO_HOME = path.join(root, "elsewhere"); file(path.join(env.PASEO_HOME, "server-id"), "x"); }],
  ["tilde PASEO_HOME", () => { env.PASEO_HOME = "~/tilde-home"; file(path.join(root, "tilde-home", "server-id"), "x"); }],
  ["PASEO_HOME file", () => { env.PASEO_HOME = path.join(root, "not-a-dir"); file(env.PASEO_HOME, "x"); }],
  ["home symlink", () => { const empty = path.join(root, "empty-dir"); mkdirSync(empty); symlinkSync(empty, path.join(root, ".paseo")); }],
  ["prefix failure", () => { run = failing("prefix"); }],
  ["npm missing", () => rmSync(path.join(root, "bin", "npm"))],
  ["prefix not absolute", () => { run = (_command, args) => args[0] === "prefix" ? { status: 0, stdout: "relative\n" } : { status: 0, stdout: "" }; }],
])("does not install when darwin %s prevents confirming absence", (_kind, stage) => {
  stage();
  expect(() => provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/paseo-detect/);
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
});

test("an empty Paseo home is not a trace", () => {
  mkdirSync(path.join(root, ".paseo"));
  env.PASEO_HOME = path.join(root, "also-empty");
  mkdirSync(env.PASEO_HOME);
  expect(provision()).toEqual({ state: "no-terminal" });
});

test.each(["opt", "usr bin"])("a partial linux %s install is not absence", (kind) => {
  if (kind === "opt") mkdirSync(path.join(systemRoot, "opt", "Paseo"), { recursive: true });
  else {
    mkdirSync(path.join(systemRoot, "usr", "bin"), { recursive: true });
    symlinkSync(path.join(root, "missing-paseo"), path.join(systemRoot, "usr", "bin", "Paseo"));
  }
  expect(() => provision({ platform: "linux", env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/paseo-detect/);
});

test("linux does not treat a mac app as installed, and darwin does not treat /opt/Paseo as installed", () => {
  macApp(path.join(systemRoot, "Applications", "Paseo.app"));
  expect(provision({ platform: "linux" })).toEqual({ state: "no-terminal" });
  rmSync(path.join(systemRoot, "Applications"), { recursive: true, force: true });
  linuxOpt(path.join(systemRoot, "opt", "Paseo"));
  expect(provision({ platform: "darwin", env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toEqual({
    state: "installed-cli", npmBin: path.join(prefix, "bin"),
  });
});

test("WSL ignores Windows mounts for both presence and traces", () => {
  const mount = path.join(root, "mnt", "c");
  const windowsBin = path.join(mount, "npm");
  const linuxBin = path.join(root, "linux-bin");
  file(path.join(windowsBin, "paseo"), "windows", 0o644);
  file(path.join(linuxBin, "npm"), "#!/bin/sh\n", 0o755);
  env.PATH = `${windowsBin}${path.delimiter}${linuxBin}`;
  env.WSL_DISTRO_NAME = "Ubuntu";
  const readMounts = () => `C:\\134 ${mount} 9p rw,aname=drvfs;path=C:\\ 0 0\n`;
  expect(provision({ platform: "linux", wsl: true, readMounts })).toEqual({ state: "no-terminal" });
  chmodSync(path.join(windowsBin, "paseo"), 0o755);
  expect(provision({ platform: "linux", wsl: true, readMounts, env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toEqual({
    state: "installed-cli", npmBin: path.join(prefix, "bin"),
  });
});

test("a npm prefix on a WSL Windows mount cannot confirm absence", () => {
  const mount = path.join(root, "mnt", "c");
  run = (_command, args) => args[0] === "prefix" ? { status: 0, stdout: `${mount}\n` } : { status: 0, stdout: "" };
  expect(() => provision({
    platform: "linux", wsl: true, readMounts: () => `drvfs ${mount} 9p rw,aname=drvfs 0 0\n`,
    env: { ...env, FOLIO_INSTALL_PASEO: "1" },
  })).toThrow(/paseo-detect/);
});

test("PATH entry '-' is literal and an empty entry is the working directory", () => {
  const literal = path.join(root, "-");
  file(path.join(literal, "paseo"), "literal", 0o755);
  env.PATH = `-`;
  env.OLDPWD = path.join(root, "old");
  file(path.join(env.OLDPWD, "paseo"), "old", 0o755);
  expect(provision({ cwd: root })).toEqual({ state: "present" });
  env.PATH = `:`;
  file(path.join(root, "paseo"), "cwd", 0o755);
  expect(provision({ cwd: root, env })).toEqual({ state: "present" });
});

test("checks the Node floor only when installation was accepted", () => {
  expect(provision({ nodeVersion: "22.15.0" })).toEqual({ state: "no-terminal" });
  expect(provision({ nodeVersion: "22.15.0", terminal: line("n") })).toEqual({ state: "declined" });
  for (const version of ["22.15.0", "23.0.0", "25.1.0"]) {
    expect(() => provision({ nodeVersion: version, env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/paseo-install/);
  }
  for (const version of ["22.16.0", "24.0.0", "26.0.0"]) {
    rmSync(path.join(prefix, "bin", "paseo"), { force: true });
    rmSync(path.join(prefix, "lib"), { recursive: true, force: true });
    expect(provision({ nodeVersion: version, env: { ...env, FOLIO_INSTALL_PASEO: "1" } }).state).toBe("installed-cli");
  }
});

test("a failed npm install is paseo-install and does not echo npm output", () => {
  const sensitive = "private npm diagnostic fixture";
  const failure = () => provision({
    env: { ...env, FOLIO_INSTALL_PASEO: "1", FOLIO_TOKEN: "leak-token" },
    terminal: noConsole,
  });
  run = (_command, args, options) => {
    expect(options.env.FOLIO_TOKEN).toBeUndefined();
    if (args[0] === "install") return { status: 1, stdout: sensitive };
    return { status: 0, stdout: `${prefix}\n` };
  };
  expect(failure).toThrow(/paseo-install/);
  expect(failure).not.toThrow(sensitive);
});

test("npm receives no Folio or Paseo secrets", () => {
  Object.assign(env, {
    FOLIO_TOKEN: "leak-token", DESK_TOKEN: "leak-desk", PASEO_PASSWORD: "leak-pw",
    FOLIO_PASEO_PASSWORD: "leak-folio-pw", PASEO_LOCAL_CREDENTIAL: "leak-cred", OTHER_PASEO_PASSWORD_X: "leak-other",
    FOLIO_INSTALL_PASEO: "1",
  });
  provision({ env });
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.env.FOLIO_TOKEN).toBeUndefined();
    expect(call.env.DESK_TOKEN).toBeUndefined();
    expect(call.env.PASEO_PASSWORD).toBeUndefined();
    expect(call.env.FOLIO_PASEO_PASSWORD).toBeUndefined();
    expect(call.env.PASEO_LOCAL_CREDENTIAL).toBeUndefined();
    expect(call.env.OTHER_PASEO_PASSWORD_X).toBeUndefined();
  }
});

test("the prompt releases the user lock and a later yes rechecks", () => {
  const terminal: PaseoTerminal = { ask: () => {
    expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } }).state).toBe("installed-cli");
    return { kind: "line", text: "y" };
  } };
  expect(provision({ terminal }).state).toBe("present");
  expect(calls.filter((call) => call.args[0] === "install")).toHaveLength(1);
});

test("two install roots cannot npm install -g at the same time", () => {
  let nested = false;
  run = (_command, args, options) => {
    if (args[0] === "install" && !nested) {
      nested = true;
      expect(() => provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/another Folio installer/i);
      nested = false;
    }
    calls.push({ args, timeoutMs: options.timeoutMs, env: options.env });
    if (args[0] === "prefix") return { status: 0, stdout: `${prefix}\n` };
    file(path.join(prefix, "bin", "paseo"), "#!/bin/sh\n", 0o755);
    file(path.join(prefix, "lib", "node_modules", "@getpaseo", "cli", "package.json"), "{}\n", 0o644);
    return { status: 0, stdout: "" };
  };
  expect(provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } }).state).toBe("installed-cli");
});

test("invalid HOME still honors a PATH install and otherwise refuses", () => {
  delete env.HOME;
  delete env.XDG_DATA_HOME;
  file(path.join(root, "bin", "paseo"), "keep", 0o755);
  expect(provision()).toEqual({ state: "present" });
  rmSync(path.join(root, "bin", "paseo"));
  expect(() => provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/paseo-detect/);
});

test("a relative XDG_DATA_HOME is not a place to take the lock", () => {
  env.XDG_DATA_HOME = "relative-data";
  expect(() => provision({ env: { ...env, FOLIO_INSTALL_PASEO: "1" } })).toThrow(/paseo-detect/);
  expect(calls.some((call) => call.args[0] === "install")).toBe(false);
});

test.skipIf(hostDesktop)("real terminal: piped yes without a tty does not install", () => {
  const outcome = runCli({ mode: "setsid", stdin: "y\n" });
  expect(outcome.status).toBe(0);
  expect(outcome.stdout).toContain("no terminal");
  expect(outcome.stdout).toContain("FOLIO_INSTALL_PASEO=1");
  expect(outcome.stdout).not.toContain("leak-token");
  expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("install -g");
}, 25_000);

test.skipIf(hostDesktop)("real terminal: the controlling terminal, not stdin, decides", () => {
  const declined = runCli({ mode: "pty", answer: "n\n", stdin: "y\n" });
  expect(declined.status, declined.stdout).toBe(0);
  expect(declined.stdout).toContain("[y/N]");
  expect(declined.stdout).toContain("was not installed");
  expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("install -g");
  rmSync(path.join(root, "npm-log"));
  const accepted = runCli({ mode: "pty", answer: "  YES \n" });
  if (hostSupportsPaseoCli) {
    expect(accepted.status, accepted.stdout).toBe(0);
    expect(accepted.stdout).toContain("Installed the official Paseo CLI");
    expect(accepted.stdout).toContain(path.join(prefix, "bin"));
    expect(readFileSync(path.join(root, "npm-log"), "utf8")).toContain("install -g");
  } else {
    expect(accepted.status, accepted.stdout + accepted.stderr).toBe(1);
    expect(accepted.stdout + accepted.stderr).toContain("paseo-install");
    expect(accepted.stdout + accepted.stderr).toContain("22.16+");
    expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("install -g");
  }
  expect(accepted.stdout).not.toContain("leak-token");
}, 25_000);

test.skipIf(hostDesktop)("real terminal: Ctrl+C cancels without installing", () => {
  const outcome = runCli({ mode: "int", answer: "" });
  expect(outcome.status).toBe(130);
  expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("install -g");
}, 25_000);

test.skipIf(hostDesktop)("FOLIO_INSTALL_PASEO=1 installs without a terminal", () => {
  const outcome = runCli({ mode: "setsid", stdin: "n\n", env: { FOLIO_INSTALL_PASEO: "1" } });
  if (hostSupportsPaseoCli) {
    expect(outcome.status, outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("Installed the official Paseo CLI");
    expect(readFileSync(path.join(root, "npm-log"), "utf8")).toContain("install -g");
  } else {
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(1);
    expect(outcome.stdout + outcome.stderr).toContain("paseo-install");
    expect(outcome.stdout + outcome.stderr).toContain("22.16+");
    expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("install -g");
  }
  expect(outcome.stdout).not.toContain("[y/N]");
  expect(readFileSync(path.join(root, "npm-log"), "utf8")).not.toContain("leaked");
}, 25_000);

function line(text: string): PaseoTerminal {
  return { ask: (prompt) => {
    expect(prompt).toContain("[y/N]");
    expect(prompt).toContain("npm install -g @getpaseo/cli");
    return { kind: "line", text };
  } };
}

function macApp(app: string) {
  file(path.join(app, "Contents", "MacOS", "Paseo"), "desktop", 0o755);
  file(path.join(app, "Contents", "Resources", "bin", "paseo"), "cli", 0o755);
}

function linuxOpt(rootDir: string) {
  file(path.join(rootDir, "Paseo"), "desktop", 0o755);
  file(path.join(rootDir, "resources", "bin", "paseo"), "cli", 0o755);
}

function failing(kind: string): UnixCommandRunner {
  return (_command, args) => args[0] === kind ? { status: 1, stdout: "hidden" } : { status: 0, stdout: `${prefix}\n` };
}

function runCli(options: { mode: "setsid" | "pty" | "int"; stdin?: string; answer?: string; env?: NodeJS.ProcessEnv }) {
  const log = path.join(root, "npm-log");
  const tools = path.join(root, "tools");
  const npm = path.join(tools, "npm");
  mkdirSync(tools, { recursive: true });
  writeFileSync(npm, `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(log)}
if [ "$1" = prefix ]; then printf '%s\\n' ${shellQuote(prefix)}; exit 0; fi
if [ "$1" = install ]; then
  if [ -n "\${FOLIO_TOKEN-}\${DESK_TOKEN-}\${PASEO_PASSWORD-}\${FOLIO_PASEO_PASSWORD-}\${PASEO_LOCAL_CREDENTIAL-}" ]; then printf 'leaked\\n' >> ${shellQuote(log)}; fi
  mkdir -p ${shellQuote(path.join(prefix, "bin"))} ${shellQuote(path.join(prefix, "lib", "node_modules", "@getpaseo", "cli"))}
  printf '#!/bin/sh\\n' > ${shellQuote(path.join(prefix, "bin", "paseo"))}
  chmod 755 ${shellQuote(path.join(prefix, "bin", "paseo"))}
  printf '{}\\n' > ${shellQuote(path.join(prefix, "lib", "node_modules", "@getpaseo", "cli", "package.json"))}
  exit 0
fi
exit 1
`, { mode: 0o755 });
  const childEnv = {
    HOME: root, PATH: `${tools}${path.delimiter}/bin${path.delimiter}/usr/bin`, XDG_DATA_HOME: path.join(root, "xdg"),
    FOLIO_TOKEN: "leak-token", PASEO_PASSWORD: "leak-pw", FOLIO_PASEO_PASSWORD: "leak-folio-pw",
    PASEO_LOCAL_CREDENTIAL: "leak-cred", ...options.env,
  };
  const script = options.mode === "setsid" ? SETSID_PY : PTY_PY;
  const args = options.mode === "setsid"
    ? [process.execPath, "--import", "tsx", path.join(source, "cli", "paseo-install.ts")]
    : [options.mode, options.answer ?? "", process.execPath, "--import", "tsx", path.join(source, "cli", "paseo-install.ts")];
  const python = process.env.FOLIO_TEST_PYTHON ?? "/usr/bin/python3";
  const result = spawnSync(python, ["-c", script, ...args], {
    cwd: source, env: childEnv, encoding: "utf8", input: options.stdin, timeout: 20_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SETSID_PY = `
import os, sys
os.setsid()
os.execvpe(sys.argv[1], sys.argv[1:], os.environ)
`;

const PTY_PY = `
import os, pty, select, signal, sys
mode, answer = sys.argv[1], sys.argv[2].encode()
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(sys.argv[3], sys.argv[3:], os.environ)
output = bytearray()
sent = False
while True:
    ready, _, _ = select.select([fd], [], [], 20)
    if not ready:
        try: os.killpg(pid, signal.SIGKILL)
        except OSError: pass
        sys.stderr.write("timed out waiting for the Paseo prompt\\n")
        sys.exit(124)
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    output += chunk
    if sent or b"[y/N]" not in output: continue
    sent = True
    if mode == "int": os.killpg(pid, signal.SIGINT)
    else: os.write(fd, answer)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(output)
if os.WIFEXITED(status): sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status): sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`;

