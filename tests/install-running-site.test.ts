// Own file so the three real npm ci/build installs start with the suite
// instead of waiting behind the fixture install cases in one worker.
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { isolateInstallEnv } from "./install-isolated-env.js";
import { offlineInstallEnv } from "./install-offline-env.js";

const exec = promisify(execFile);
const unsupportedPlatform = process.platform !== "darwin" && process.platform !== "linux";
const posixTest = test.skipIf(unsupportedPlatform);
const source = path.resolve(import.meta.dirname, "..");
const shell = process.env.PATH ?? "";
let root: string;
let cwd: string;
let install: string;
let bin: string;
let env: NodeJS.ProcessEnv;
let stopRequired: boolean;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-install-")));
  cwd = path.join(root, "outside");
  install = path.join(root, "app #1");
  bin = path.join(root, "commands #1");
  mkdirSync(cwd);
  mkdirSync(bin);
  stopRequired = false;
  env = isolateInstallEnv(process.env, {
    ...offlineInstallEnv(process.env),
    HOME: root,
    PATH: shell,
    FOLIO_SOURCE_DIR: source,
    FOLIO_INSTALL_DIR: install,
    FOLIO_BIN_DIR: bin,
    DESK_DATA_DIR: path.join(root, "private-site"),
    DESK_BIND: "127.0.0.1",
    DESK_DEMO: "0",
    FOLIO_SKIP_PASEO_SETUP: "1",
  });
});

afterEach(async () => {
  try {
    if (stopRequired) await run(path.join(bin, "folio"), ["stop"], 20_000);
  } finally {
    // Releases retain their own production builds and dependency trees.
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

async function run(file: string, args: string[] = [], timeout = 90_000) {
  try {
    return { code: 0, ...await exec(file, args, { cwd, env, timeout }) };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

posixTest("installs alongside a PATH conflict and upgrades while preserving a running site", async () => {
  const external = path.join(cwd, "folio");
  const externalRetired = path.join(cwd, "folioctl");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  writeFileSync(external, program, { mode: 0o755 });
  writeFileSync(externalRetired, program, { mode: 0o755 });
  const profile = path.join(root, ".zshrc");
  writeFileSync(profile, "# keep this profile\n");
  // An empty leading PATH entry searches the non-source working directory.
  env.PATH = `:${shell}`;
  const lookup = await run("bash", ["--noprofile", "--norc", "-c", "type -P folio"]);
  expect(lookup.code, lookup.stderr).toBe(0);
  expect(path.resolve(cwd, lookup.stdout.trim())).toBe(external);
  const args = [path.join(source, "scripts/install.sh")];
  const first = await run("bash", args);
  expect(first.code, first.stderr).toBe(0);
  expect(first.stdout).toContain("Paseo installation check was skipped.");
  const command = path.join(bin, "folio");
  expect(first.stdout + first.stderr).toContain(external);
  expect(first.stdout).toContain(command);
  expect(first.stdout + first.stderr).toContain("FOLIO_BIN_DIR");
  expect(first.stdout).not.toContain("export PATH=");
  expect(readFileSync(external, "utf8")).toBe(program);
  expect(readFileSync(profile, "utf8")).toBe("# keep this profile\n");
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
  expect((await run(command, ["--help"])).stdout).toContain("folio attachment upload");
  expect((await run(command, ["attachment", "--help"])).stdout).toContain("folio attachment download");
  expect(first.stdout).not.toContain("folioctl");
  expect(readdirSync(bin)).toEqual(["folio"]);

  const payload = "installed-client-fixture";
  writeFileSync(path.join(cwd, "upload #1.txt"), payload);
  const remote = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer isolated-install-fixture") {
      res.writeHead(401).end();
    } else if (req.method === "POST") {
      req.resume();
      req.on("end", () => res.writeHead(201).end(JSON.stringify({ attachment: {
        id: "att_fixture", filename: "upload #1.txt", sizeBytes: payload.length, sha256: "abc",
      } })));
    } else {
      res.writeHead(200, { "content-length": payload.length }).end(payload);
    }
  }).listen(0, "127.0.0.1");
  try {
    await once(remote, "listening");
    const address = remote.address();
    if (!address || typeof address === "string") throw new Error("attachment fixture did not bind");
    Object.assign(env, { FOLIO_BASE_URL: `http://127.0.0.1:${address.port}`, FOLIO_TOKEN: "isolated-install-fixture",
      FOLIO_TASK_ID: "tsk_fixture" });
    const upload = await run(command, ["attachment", "upload", "tsk_fixture", "upload #1.txt"]);
    expect(upload.code, upload.stderr).toBe(0);
    expect(JSON.parse(upload.stdout)).toMatchObject({ attachment: { id: "att_fixture", sizeBytes: payload.length } });
    const downloaded = await run(command, ["attachment", "download", "tsk_fixture", "att_fixture", "-o", "-"]);
    expect(downloaded.code, downloaded.stderr).toBe(0);
    expect(downloaded.stdout).toBe(payload);
    expect(existsSync(env.DESK_DATA_DIR!)).toBe(false);
  } finally {
    remote.close();
    await once(remote, "close");
  }

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("fixture port unavailable");
  probe.close();
  await once(probe, "close");
  const port = String(address.port);
  const origin = `http://127.0.0.1:${port}`;
  stopRequired = true;
  const start = await run(command, ["start", "--port", port]);
  expect(start.code, start.stderr).toBe(0);
  expect(await (await fetch(`${origin}/api/auth/me`)).json()).toMatchObject({ authRequired: false });
  const passfile = path.join(env.DESK_DATA_DIR!, "owner-passphrase.txt");
  expect(existsSync(passfile)).toBe(false);
  const passphrase = "isolated installer passphrase";
  const set = spawnSync(command, ["passphrase", "set", "--stdin"], { cwd, env, input: `${passphrase}\n`, encoding: "utf8" });
  expect(set.status, set.stderr).toBe(0);
  const initial = await run(command, ["status"]);
  expect(initial.code).toBe(0);
  const current = path.join(install, "app");
  const release = readlinkSync(current);
  const legacy = path.join(bin, "folioctl");
  const legacyTarget = path.join(current, "cli", "folioctl");
  writeFileSync(path.join(release, "cli", "folioctl"), program, { mode: 0o755 });
  symlinkSync(legacyTarget, legacy);
  const failBin = path.join(root, "broken commands");
  mkdirSync(failBin);
  writeFileSync(path.join(failBin, "npm"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  env.PATH = `${failBin}:${shell}`;
  const failed = await run("bash", args);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("Build failed");
  expect(readlinkSync(current)).toBe(release);
  expect(readlinkSync(legacy)).toBe(legacyTarget);
  // A different spelling of the managed directory is not an external install.
  const alias = path.join(cwd, "bin alias");
  symlinkSync(bin, alias);
  env.PATH = `bin alias::${shell}`;
  const upgrade = await run("bash", args);
  expect(upgrade.code, upgrade.stderr).toBe(0);
  expect(upgrade.stderr).toContain(`another folio is on PATH: ${external}\n`);
  expect(readlinkSync(current)).not.toBe(release);
  expect(readdirSync(bin)).toEqual(["folio"]);
  expect(existsSync(path.join(release, "cli", "folioctl"))).toBe(true);
  const active = readlinkSync(current);
  const repeat = await run("bash", args);
  expect(repeat.code, repeat.stderr).toBe(0);
  expect(readlinkSync(current)).not.toBe(active);
  expect(readdirSync(bin)).toEqual(["folio"]);
  expect((await run(command, ["status"])).stdout).toBe(initial.stdout);
  expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ ok: true });
  expect((await run(command, ["stop"])).code).toBe(0);
  expect((await run(command, ["start", "--port", port])).code).toBe(0);
  expect(existsSync(passfile)).toBe(false);
  expect((await fetch(`${origin}/api/auth/me`)).status).toBe(401);
  expect((await fetch(`${origin}/api/auth/login`, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ passphrase }),
  })).status).toBe(200);
  expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ ok: true });
  expect((await run(command, ["stop"])).code).toBe(0);
  stopRequired = false;
  expect(readFileSync(externalRetired, "utf8")).toBe(program);
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
}, 120_000);
