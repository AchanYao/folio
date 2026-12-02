import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { provisionWindowsPaseo, type WindowsCommandRunner } from "../cli/windows-paseo-install.js";

let root: string;
let env: NodeJS.ProcessEnv;
let prefix: string;
let calls: string[];
let run: WindowsCommandRunner;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "folio-paseo #&() "));
  prefix = path.join(root, "npm-global");
  env = { Path: path.join(root, "tools"), USERPROFILE: root, LOCALAPPDATA: path.join(root, "local"),
    APPDATA: path.join(root, "roaming"), PASEO_HOME: path.join(root, "paseo-home") };
  file(path.join(env.Path!, "npm.cmd"));
  calls = [];
  run = (command, args) => {
    const line = args.join(" ");
    calls.push(line);
    if (path.basename(command) === "powershell.exe") return { status: 0, stdout: "absent" };
    if (line.endsWith('"prefix" "-g""')) return { status: 0, stdout: prefix + "\r\n" };
    if (line.endsWith('"install" "-g" "@getpaseo/cli""')) {
      file(path.join(prefix, "paseo.cmd"));
      file(path.join(prefix, "node_modules", "@getpaseo", "cli", "package.json"));
      return { status: 0, stdout: "private npm diagnostic fixture" };
    }
    throw new Error("Unexpected subprocess");
  };
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function file(name: string, value = "fixture") {
  mkdirSync(path.dirname(name), { recursive: true });
  writeFileSync(name, value);
}

function provision(runner = run, nodeVersion = "24.0.0") {
  return provisionWindowsPaseo({ env, run: runner, nodeVersion });
}

test("installs only the official CLI when absent and does not execute it, including on rerun", () => {
  expect(provision()).toEqual({ state: "installed-cli", npmBin: prefix });
  expect(provision()).toEqual({ state: "present" });
  expect(calls.filter((line) => /"install"/.test(line))).toHaveLength(1);
  expect(calls).toHaveLength(4); // prefix, registry, install, then prefix finds the shim
});

test.each(["path", "roaming npm", "global npm off PATH", "desktop", "desktop shim", "desktop from registry"])("keeps existing %s without running it or opening Folio data", (kind) => {
  if (kind === "path") file(path.join(env.Path!, "paseo.exe"));
  if (kind === "roaming npm") file(path.join(env.APPDATA!, "npm", "paseo.cmd"));
  if (kind === "global npm off PATH") file(path.join(prefix, "paseo.cmd"));
  if (kind === "desktop shim") file(path.join(root, ".local", "bin", "paseo.cmd"));
  if (kind === "desktop") {
    const desktop = path.join(env.LOCALAPPDATA!, "Programs", "Paseo");
    file(path.join(desktop, "Paseo.exe"));
    file(path.join(desktop, "resources", "bin", "paseo.cmd"));
  }
  const config = path.join(env.PASEO_HOME!, "config.json");
  const pidfile = path.join(env.PASEO_HOME!, "paseo.pid");
  file(config, "unreadable configuration fixture");
  file(pidfile, "{");
  env.DESK_DATA_DIR = path.join(root, "daily");
  const secrets = path.join(env.DESK_DATA_DIR, "secrets.json");
  const pending = path.join(env.DESK_DATA_DIR, ".folio-paseo-pending.json");
  file(secrets, "legacy site snapshot");
  file(pending, "obsolete request");
  const runner: WindowsCommandRunner = (command, args, options) => kind === "desktop from registry" && path.basename(command) === "powershell.exe"
    ? { status: 0, stdout: "installed" } : run(command, args, options);
  expect(provision(runner)).toEqual({ state: "present" });
  expect(calls.some((line) => /install|daemon/.test(line))).toBe(false);
  expect(readFileSync(config, "utf8")).toBe("unreadable configuration fixture");
  expect(readFileSync(pidfile, "utf8")).toBe("{");
  expect(readFileSync(secrets, "utf8")).toBe("legacy site snapshot");
  expect(readFileSync(pending, "utf8")).toBe("obsolete request");
});

test.each(["pid", "default home", "desktop", "npm package", "broken shim", "registry trace", "registry failure", "prefix failure"])(
  "does not install when %s prevents confirming absence", (kind) => {
    if (kind === "pid") file(path.join(env.PASEO_HOME!, "paseo.pid"), "{");
    if (kind === "default home") file(path.join(root, ".paseo", "server-id"));
    if (kind === "desktop") mkdirSync(path.join(env.LOCALAPPDATA!, "Programs", "Paseo", "resources"), { recursive: true });
    if (kind === "npm package") mkdirSync(path.join(prefix, "node_modules", "@getpaseo", "cli"), { recursive: true });
    if (kind === "broken shim") mkdirSync(path.join(env.Path!, "paseo.cmd"), { recursive: true });
    const runner: WindowsCommandRunner = (command, args, options) => {
      if (args.some((arg) => arg.includes('"install"'))) throw new Error("unexpected global write");
      if (kind === "registry trace" && path.basename(command) === "powershell.exe") return { status: 0, stdout: "trace" };
      if (kind === "registry failure" && path.basename(command) === "powershell.exe") return { status: 1, stdout: "" };
      if (kind === "prefix failure" && args.some((arg) => arg.includes('"prefix"'))) return { status: 1, stdout: "" };
      return run(command, args, options);
    };
    expect(() => provision(runner)).toThrow(/paseo-detect/);
  },
);

test("checks the Node floor only when a global installation is needed", () => {
  expect(() => provision(run, "22.15.0")).toThrow(/paseo-install/);
  expect(calls.some((line) => /"install"/.test(line))).toBe(false);
  file(path.join(env.Path!, "paseo.cmd"));
  expect(provision(run, "22.15.0")).toEqual({ state: "present" });
});

test("a failed npm install is reported without surfacing npm's output", () => {
  const sensitive = "private npm diagnostic fixture";
  const failure = () => provision((command, args, options) => args.some((arg) => arg.includes('"install"'))
    ? { status: 1, stdout: sensitive } : run(command, args, options));
  expect(failure).toThrow(/paseo-install/);
  expect(failure).not.toThrow(sensitive);
});

test("different Folio roots cannot both install into a missing global prefix", () => {
  const competing = vi.fn(run);
  const result = provision((command, args, options) => {
    if (args.some((arg) => arg.includes('"install"'))) {
      expect(() => provisionWindowsPaseo({ env: { ...env, FOLIO_INSTALL_DIR: path.join(root, "second") }, run: competing }))
        .toThrow(/another Folio installer/i);
    }
    return run(command, args, options);
  });
  expect(result.state).toBe("installed-cli");
  expect(competing).not.toHaveBeenCalled();
});
