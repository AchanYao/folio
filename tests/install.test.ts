import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

const exec = promisify(execFile);
const posixTest = test.skipIf(process.platform !== "darwin" && process.platform !== "linux");
const source = path.resolve(import.meta.dirname, "..");
const shell = process.env.PATH ?? "";
let root: string;
let cwd: string;
let install: string;
let bin: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "folio-install-")));
  cwd = path.join(root, "outside");
  install = path.join(root, "app #1");
  bin = path.join(root, "commands #1");
  mkdirSync(cwd);
  mkdirSync(bin);
  env = { ...process.env, HOME: root, PATH: shell, FOLIO_SOURCE_DIR: source, FOLIO_INSTALL_DIR: install,
    FOLIO_BIN_DIR: bin, DESK_DATA_DIR: path.join(root, "private-site"), DESK_BIND: "127.0.0.1", DESK_DEMO: "0" };
});

afterEach(async () => {
  try {
    if (existsSync(path.join(install, "app"))) await run(path.join(bin, "folio"), ["stop"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function run(file: string, args: string[] = []) {
  try {
    return { code: 0, ...await exec(file, args, { cwd, env, timeout: 90_000 }) };
  } catch (error) {
    const result = error as { code: number; stdout: string; stderr: string };
    return { code: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

posixTest("refuses unmanaged commands in the target directory without replacing or executing them", async () => {
  const marker = path.join(cwd, "ran-unknown");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  for (const name of ["folio", "folioctl"]) {
    const conflict = path.join(bin, name);
    writeFileSync(conflict, program, { mode: 0o755 });
    const refused = await run("bash", [path.join(source, "scripts/install.sh")]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(conflict);
    expect(refused.stderr).toContain("FOLIO_BIN_DIR");
    expect(readFileSync(conflict, "utf8")).toBe(program);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(install, "app"))).toBe(false);
    rmSync(conflict);
  }
  const conflict = path.join(bin, "folio");
  symlinkSync(path.join(root, "missing-other-program"), conflict);
  const refused = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(conflict);
  expect(readlinkSync(conflict)).toBe(path.join(root, "missing-other-program"));
});

posixTest.each(["relative # directory", "-"])("resolves the literal PATH entry %j from the caller's directory", async (entry) => {
  const dir = path.join(cwd, entry);
  mkdirSync(dir);
  const external = path.join(dir, "folio");
  const program = Buffer.from('#!/bin/sh\ntouch ran-unknown\n');
  writeFileSync(external, program, { mode: 0o755 });
  const previous = path.join(root, "previous directory");
  mkdirSync(previous);
  writeFileSync(path.join(previous, "folio"), program, { mode: 0o755 });
  env.OLDPWD = previous;
  env.PATH = `${entry}:${shell}`;

  const lookup = await run("bash", ["--noprofile", "--norc", "-c", "type -P folio"]);
  expect(lookup.code, lookup.stderr).toBe(0);
  expect(lookup.stdout.trim()).toBe(`${entry}/folio`);

  const result = await run("bash", [path.join(source, "scripts/install.sh")]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain(`another folio is on PATH: ${external}\n`);
  expect(result.stderr).toContain(`First executable folio on this PATH: ${external}\n`);
  expect(result.stderr).not.toContain(previous);
  expect(result.stderr).toContain("FOLIO_BIN_DIR");
  expect(result.stdout).toContain(path.join(bin, "folio"));
  expect(result.stdout).not.toContain("export PATH=");
  expect(readFileSync(external)).toEqual(program);
  expect(readFileSync(path.join(previous, "folio"))).toEqual(program);
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
}, 120_000);

posixTest("installs alongside a PATH conflict and upgrades while preserving a running site", async () => {
  const external = path.join(cwd, "folio");
  const program = '#!/bin/sh\ntouch ran-unknown\n';
  writeFileSync(external, program, { mode: 0o755 });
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
  expect((await run(path.join(bin, "folioctl"), ["--help"])).stdout).toContain("folioctl upload");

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
    for (const [file, ...prefix] of [[command, "attachment"], [path.join(bin, "folioctl")]] as const) {
      const upload = await run(file, [...prefix, "upload", "tsk_fixture", "upload #1.txt"]);
      expect(upload.code, upload.stderr).toBe(0);
      expect(JSON.parse(upload.stdout)).toMatchObject({ attachment: { id: "att_fixture", sizeBytes: payload.length } });
      const downloaded = await run(file, [...prefix, "download", "tsk_fixture", "att_fixture", "-o", "-"]);
      expect(downloaded.code, downloaded.stderr).toBe(0);
      expect(downloaded.stdout).toBe(payload);
    }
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
  const start = await run(command, ["start", "--port", port]);
  expect(start.code, start.stderr).toBe(0);
  const initial = await run(command, ["status"]);
  expect(initial.code).toBe(0);
  const current = path.join(install, "app");
  const release = readlinkSync(current);
  const passfile = path.join(env.DESK_DATA_DIR!, "owner-passphrase.txt");
  const passphrase = readFileSync(passfile);
  // A different spelling of the managed directory is not an external install.
  const alias = path.join(cwd, "bin alias");
  symlinkSync(bin, alias);
  env.PATH = `bin alias::${shell}`;
  const upgrade = await run("bash", args);
  expect(upgrade.code, upgrade.stderr).toBe(0);
  expect(upgrade.stderr).toContain(`another folio is on PATH: ${external}\n`);
  expect(readlinkSync(current)).not.toBe(release);
  expect((await run(command, ["status"])).stdout).toBe(initial.stdout);
  expect(await (await fetch(`${origin}/health`)).json()).toMatchObject({ ok: true });
  expect((await run(command, ["stop"])).code).toBe(0);
  expect((await run(command, ["start", "--port", port])).code).toBe(0);
  expect(readFileSync(passfile)).toEqual(passphrase);
  expect(existsSync(path.join(cwd, "ran-unknown"))).toBe(false);
}, 120_000);
